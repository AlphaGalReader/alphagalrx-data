// Stage 3: build the app's drug index from stages 1–2.
// Usage: npx tsx scripts/pipeline/3-build.ts
//
// Output (pipeline-data/dist/):
//   catalog.json          searchable list of drugs → strengths (bundled in the app)
//   shards/<rxcui>.json   one small file per drug strength, downloaded on demand
//   ndc/<labeler>.json    NDC product code → strength, one file per labeler code, for scanned bottles
//   stats.json            coverage numbers for sanity checks

import { gzipSync } from 'node:zlib';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { ProductIndex, shardFromLabels, type CatalogDrug, type DrugCatalog, type DrugShard } from '../../src/core/shard';
import { loadLabel } from './1-labels';
import { DIST, MAPPING_JSON, progress, readJson, RXNORM_JSON, writeJson, type MappingFile, type RxnormFile } from './common';

/**
 * Ingredient part of an RxNorm name, used to group strengths under one drug:
 *   "atorvastatin 20 MG Oral Tablet"                         → "atorvastatin"
 *   "0.3 ML epinephrine 1 MG/ML Auto-Injector"               → "epinephrine"
 *   "amlodipine 5 MG / benazepril hydrochloride 10 MG Oral…" → "amlodipine / benazepril hydrochloride"
 */
export function ingredientOf(name: string): string {
  const cleaned = name
    .replace(/^NDA\d+\s+/, '')
    .replace(/^[\d.]+\s+(ML|HR|MG|ACTUAT|CM2|G)\s+/i, '') // leading package/duration quantity
    .replace(/^(Once-Daily|Extended Release|Abuse-Deterrent)\s+/i, '');
  const parts = cleaned.split(' / ').map((seg) => seg.split(/\s+(?=[\d.]+\s*(MG|MCG|UNT|ML|%|MEQ|MMOL|G\b|IU|ACTUAT|BAU|AU|PNU|MG\/ML))/i)[0]);
  return parts.map((p) => p.trim().toLowerCase()).join(' / ');
}

const display = (ingredient: string) => ingredient.replace(/(^|\/\s)([a-z])/g, (_, p, c) => p + c.toUpperCase());

/** Order strengths the way patients look for them: pills first, auto-injectors before IV products. */
function formRank(name: string): number {
  const modified = /Release|Disintegrating|Chewable/.test(name) ? 0.5 : 0; // plain tablets before delayed-release etc.
  if (/ Oral Tablet$/.test(name)) return 0 + modified;
  if (/ Oral Capsule$/.test(name)) return 1 + modified;
  if (/Auto-Injector/.test(name)) return 2;
  if (/Oral/.test(name)) return 3;
  if (/Inject/.test(name)) return 4;
  return 5;
}

/** "NDA019430 0.3 ML epinephrine 0.5 MG/ML Auto-Injector" → "EpiPen 0.15 mg auto-injector" */
function autoInjectorLabel(name: string, brandByNda: Map<string, string>): string | undefined {
  const m = name.match(/^(NDA\d+) ([\d.]+) ML .* ([\d.]+) MG\/ML Auto-Injector$/);
  if (!m) return undefined;
  const dose = +(parseFloat(m[2]) * parseFloat(m[3])).toFixed(3);
  return `${brandByNda.get(m[1]) ?? 'Generic'} ${dose} mg auto-injector`;
}

function main() {
  const builtAt = new Date().toISOString().slice(0, 10);
  const mapping = readJson<MappingFile>(MAPPING_JSON);
  const rxnorm = readJson<RxnormFile>(RXNORM_JSON);
  rmSync(join(DIST, 'shards'), { recursive: true, force: true });
  rmSync(join(DIST, 'ndc'), { recursive: true, force: true });
  const products = new ProductIndex();
  const ndcIndex = new Map<string, Record<string, string>>(); // labeler code → product code → rxcui

  // Brand for each FDA application number, e.g. NDA019430 → EpiPen.
  const brandByNda = new Map<string, string>();
  for (const info of Object.values(rxnorm.scd)) {
    for (const b of info.brands) {
      const m = b.name.match(/^(NDA\d+) .*\[([^\]]+)\]$/);
      if (m) brandByNda.set(m[1], m[2] === 'Epipen' ? 'EpiPen' : m[2]);
    }
  }

  const groups = new Map<string, CatalogDrug>();
  const scds = Object.keys(rxnorm.scd);
  const started = Date.now();
  let written = 0;
  let totalBytes = 0;
  let totalGz = 0;
  let noLabels = 0;

  scds.forEach((rxcui, i) => {
    const info = rxnorm.scd[rxcui];
    const setids = new Set([rxcui, ...info.brands.map((b) => b.rxcui)].flatMap((c) => mapping.rxcuiSetids[c] ?? []));
    const labels = [...setids].map(loadLabel);
    const shard = shardFromLabels(rxcui, info.name, labels, new Set(info.codes), {
      labelsFound: setids.size,
      labelsFailed: labels.filter((l) => !l).length,
    });
    if (shard.labelsMatched === 0) {
      noLabels++;
      return;
    }

    shard.builtAt = builtAt; // Pin the entire snapshot even if the build crosses midnight UTC.
    products.add(shard);

    const file = join(DIST, 'shards', `${rxcui}.json`);
    writeJson(file, shard);
    const raw = readFileSync(file);
    totalBytes += raw.length;
    totalGz += gzipSync(raw).length;
    written++;

    const ingredient = ingredientOf(info.name);
    const drug = groups.get(ingredient) ?? { name: display(ingredient), brands: [], strengths: [] };
    for (const b of info.brands) {
      const raw = b.name.match(/\[([^\]]+)\]$/)?.[1]?.replace(/\s+Reformulated.*$/, '');
      const brand = raw === 'Epipen' ? 'EpiPen' : raw;
      if (brand && !drug.brands.includes(brand)) drug.brands.push(brand);
    }
    const label = autoInjectorLabel(info.name, brandByNda);
    drug.strengths.push({ rxcui, name: info.name, ...(label ? { label } : {}) });
    groups.set(ingredient, drug);

    if ((i + 1) % 2000 === 0) progress('shards', i + 1, scds.length, started);
  });

  const drugs = [...groups.values()].sort((a, b) => a.name.localeCompare(b.name));
  for (const d of drugs) {
    d.brands.sort();
    d.strengths.sort((a, b) => formRank(a.name) - formRank(b.name) || a.name.localeCompare(b.name, undefined, { numeric: true }));
  }
  for (const [code, id] of products.codes) {
    const [labeler, product] = code.split('-');
    const entry = ndcIndex.get(labeler) ?? {};
    entry[product] = id;
    ndcIndex.set(labeler, entry);
  }
  const conflicts = products.conflicts();
  // Embed cross-concept conflicts too, so a new shard remains conservative
  // even when a device still has the previous catalog or lookup table.
  for (const id of conflicts.affected) {
    const file = join(DIST, 'shards', `${id}.json`);
    const shard = readJson<DrugShard>(file);
    const codes = new Set(shard.formulations.flatMap(f => Object.keys(f.codes ?? {})));
    const ambiguousCodes = [...codes].filter(c => products.codes.get(c) === 'ambiguous').sort();
    if (!ambiguousCodes.length) continue;
    const before = readFileSync(file);
    writeJson(file, { ...shard, ambiguousCodes });
    const after = readFileSync(file);
    totalBytes += after.length - before.length;
    totalGz += gzipSync(after).length - gzipSync(before).length;
  }
  writeJson(join(DIST, 'ndcConflicts.json'), conflicts);
  let ndcCodes = 0;
  for (const [labeler, entry] of ndcIndex) {
    writeJson(join(DIST, 'ndc', `${labeler}.json`), entry);
    ndcCodes += Object.keys(entry).length;
  }

  const catalog: DrugCatalog = { v: 1, builtAt, drugs, conflicts };
  writeJson(join(DIST, 'catalog.json'), catalog);
  const catalogBytes = readFileSync(join(DIST, 'catalog.json'));

  const stats = {
    builtAt: catalog.builtAt,
    mappingDate: mapping.builtAt,
    rxnormDate: rxnorm.builtAt,
    drugs: drugs.length,
    strengths: written,
    strengthsWithoutLabels: noLabels,
    shardsMB: +(totalBytes / 1e6).toFixed(1),
    shardsGzippedMB: +(totalGz / 1e6).toFixed(1),
    ndcLabelers: ndcIndex.size,
    ndcCodes,
    multiConceptCodes: Object.keys(conflicts.concepts).length,
    multiFormulationCodes: conflicts.repeated.length,
    catalogKB: Math.round(catalogBytes.length / 1024),
    catalogGzippedKB: Math.round(gzipSync(catalogBytes).length / 1024),
  };
  writeJson(join(DIST, 'stats.json'), stats);
  console.log(stats);
}

if (require.main === module) main();
