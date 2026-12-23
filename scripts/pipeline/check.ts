// Sanity checks on a freshly built index. Fails (exit 1) so a broken monthly
// build is never published to patients. Uses only raw label data (no clinical
// rules), so it also runs in the public data repository.
// Usage: npx tsx scripts/pipeline/check.ts

import { isDeepStrictEqual } from 'node:util';
import { ProductIndex } from '../../src/core/shard';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DrugCatalog, DrugShard } from '../../src/core/shard';
import { DIST as defaultDir, readJson } from './common';
import { monitored } from './reconcile';
const DIST = process.argv[2] || defaultDir;
const pendingLabels = new Set(monitored.flatMap(m=>m.codes.map(c=>m.id+'/'+c)));

const problems: string[] = [];
const expect = (ok: boolean, message: string) => {
  if (!ok) problems.push(message);
};

const shard = (rxcui: string): DrugShard | null => {
  const file = join(DIST, 'shards', `${rxcui}.json`);
  return existsSync(file) ? readJson<DrugShard>(file) : null;
};
const contains = (s: DrugShard | null, pattern: RegExp, role?: 'active' | 'inactive') =>
  !!s?.formulations.some((f) => f.ingredients.some((i) => (!role || i.role === role) && pattern.test(i.name)));

const catalog = readJson<DrugCatalog>(join(DIST, 'catalog.json'));
const strengths = catalog.drugs.reduce((n, d) => n + d.strengths.length, 0);
expect(catalog.drugs.length > 3000, `only ${catalog.drugs.length} drugs in catalog`);
expect(strengths > 10000, `only ${strengths} strengths in catalog`);

// Known answers, checked every month.
const atorva = shard('617310'); // atorvastatin 20 MG Oral Tablet
expect(!!atorva && atorva.formulations.length > 20, 'atorvastatin 20 mg missing or too few formulations');
expect(
  !!atorva?.formulations.some((f) => f.labelers.some((l) => /viatris|pfizer|parke/i.test(l))),
  'atorvastatin 20 mg is missing the Lipitor (brand) label',
);
expect(contains(shard('198051'), /\bGELATIN\b/, 'inactive'), 'omeprazole 20 mg capsules should include gelatin formulations');

const heparin = catalog.drugs.find((d) => d.name.toLowerCase().startsWith('heparin sodium, porcine'));
expect(!!heparin && contains(shard(heparin.strengths[0].rxcui), /HEPARIN/, 'active'), 'heparin data missing');

expect(!!shard('1870207'), 'EpiPen 0.3 mg missing'); // NDA019430 0.3 ML epinephrine 1 MG/ML Auto-Injector

// Validate all product evidence and collisions before the monthly Pages upload.
const index = new ProductIndex();
let revisions = 0;
let links = 0;
const included = new Set<string>();
for (const strength of catalog.drugs.flatMap(d => d.strengths)) {
  const id = strength.rxcui;
  if (included.has(id)) throw new Error(`Duplicate strength ${id}`);
  included.add(id);
  const row = shard(id);
  if (!row || row.rxcui !== id || row.builtAt !== catalog.builtAt) {
    problems.push(`Missing, mismatched or stale record for ${id}`);
    continue;
  }
  index.add(row);
  const codes = new Set<string>();
  for (const f of row.formulations) {
    for (const code of Object.keys(f.codes ?? {})) {
      codes.add(code);
      const sources = f.sources?.[code] ?? [];
      expect(sources.length > 0 && sources.every(s => !!s.setid && typeof s.labeler === 'string'),
        `Missing label evidence for ${id} / ${code}`);
      expect(sources.some(s => s.labeler === f.codes?.[code]), `Unattributed labeler for ${id} / ${code}`);
      expect(sources.every(s => !s.version || /^\d+$/.test(s.version)), `Malformed label version for ${id} / ${code}`);
      for(const source of sources) {
        if (source.version && f.ingredients.some(i=>i.role==='active')) pendingLabels.delete(source.setid+'/'+code);
      }
      links++;
      if (sources.some(s => s.version || s.effectiveTime)) revisions++;
    }
    for (const code of Object.keys(f.sources ?? {})) expect(Object.hasOwn(f.codes ?? {}, code), `Orphan label for ${id} / ${code}`);
  }
  const ambiguous = [...codes].filter(code => catalog.conflicts?.concepts[code]).sort();
  expect(isDeepStrictEqual(ambiguous, row.ambiguousCodes ?? []), `Conflicts missing for ${id}`);
}
for (const key of pendingLabels) problems.push('Monitored label or product missing '+key);
for (const [code, id] of [['61269-0509','966527'],['61269-0518','966522']]) {
  expect(index.codes.get(code)===id, 'Incorrect Pulmicort strength '+code);
  const form = shard(id)?.formulations.find(f=>f.codes?.[code] !== undefined);
  expect(!!form && form.ingredients.some(i=>i.role==='active' && i.name==='BUDESONIDE') &&
    form.ingredients.some(i=>i.role==='inactive' && /^LACTOSE\b/.test(i.name)), 'Pulmicort ingredients need review '+code);
}
const conflicts = index.conflicts();
expect(isDeepStrictEqual(conflicts, catalog.conflicts), 'Catalog conflict metadata mismatch');
expect(isDeepStrictEqual(conflicts, readJson(join(DIST, 'ndcConflicts.json'))), 'Bundled conflict file mismatch');
expect(index.codes.size > 100000, `Only ${index.codes.size} product codes in index`);
expect(links > 0 && revisions / links > 0.99, 'Revision evidence below 99% of product/formulation pairs');
const pendingCodes = new Map(index.codes);
for (const file of readdirSync(join(DIST, 'ndc')).filter(name => name.endsWith('.json'))) {
  const group = readJson<Record<string,string>>(join(DIST, 'ndc', file));
  for (const [suffix, id] of Object.entries(group)) {
    const code = file.slice(0, -5) + '-' + suffix;
    expect(pendingCodes.get(code) === id, `Index mismatch for ${code}`);
    pendingCodes.delete(code);
  }
}
expect(pendingCodes.size === 0, `Index missing ${pendingCodes.size} products`);
console.log(`${index.codes.size} codes, ${links} product/formulation pairs, ${revisions} with revision evidence`);

if (problems.length) {
  console.error(`❌ Index check failed:\n- ${problems.slice(0, 20).join('\n- ')}`);
  process.exit(1);
}
console.log(`✅ Index check passed: ${catalog.drugs.length} drugs, ${strengths} strengths.`);
