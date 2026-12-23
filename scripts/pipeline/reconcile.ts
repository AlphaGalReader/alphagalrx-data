// Recover missing monitored products, never transfer source labels to repackagers.
// Run against an unpublished build. A failed check leaves the previous feed live.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseSpl } from '../../src/core/spl';
import { shardFromLabels, type DrugCatalog, type DrugShard } from '../../src/core/shard';
import { DIST, readJson, writeJson, fetchText } from './common';

export const monitored = readJson<{name:string; id:string; codes:string[]}[]>(join(__dirname, 'monitored.json'));
const normal = (name:string) => name.replace(/\s+\[[^\]]+\]$/, '').trim().toLowerCase();

export function packageIds(xml:string, code:string) {
  const out = new Set<string>();
  for (const m of xml.matchAll(/<code\b[^>]*\bcode="(\d{4,5})-(\d{3,4})-(\d{1,2})"[^>]*>/g)) {
    if (!m[0].includes('codeSystem="2.16.840.1.113883.6.69"') || m[1].length+m[2].length+m[3].length!==10) continue;
    if (m[1].padStart(5,'0')+'-'+m[2].padStart(4,'0') === code) out.add(code.replace('-','')+m[3].padStart(2,'0'));
  }
  return [...out];
}

export function activeConcept(json:string, ndc:string, names:Map<string,string[]>) {
  const s = JSON.parse(json).ndcStatus;
  assert(s?.ndc11 === ndc && s.status === 'ACTIVE' && s.active === 'YES' &&
    s.rxnormNdc === 'YES' && s.conceptStatus === 'ACTIVE', 'Inactive or unresolved package '+ndc);
  const ids = names.get(normal(s.conceptName));
  assert(ids?.length === 1, 'Strength or dosage form unresolved '+ndc);
  return ids[0];
}

export async function reconcile(dir= DIST, get=fetchText) {
  const catalog = readJson<DrugCatalog>(join(dir,'catalog.json'));
  const names = new Map<string,string[]>();
  for (const s of catalog.drugs.flatMap(d=>d.strengths)) {
    const key = normal(s.name);
    names.set(key,[...(names.get(key) ?? []),s.rxcui]);
  }
  const statsFile = join(dir,'stats.json');
  const stats = readJson<{ndcCodes:number;ndcLabelers:number}>(statsFile);
  let added = 0;
  for (const {name,id,codes} of monitored) for (const code of codes) {
    const [prefix,product] = code.split('-');
    const index = join(dir,'ndc',prefix+'.json');
    const table = existsSync(index) ? readJson<Record<string,string>>(index) : {};
    if (table[product]) continue; // Includes ambiguous records. Never overwrite.
    const xml = await get('https://dailymed.nlm.nih.gov/dailymed/services/v2/spls/'+id+'.xml');
    assert.equal(xml.split(/<component\b/,1)[0].match(/<setId\b[^>]*\broot="([^"]+)"/)?.[1]?.toLowerCase(),id);
    const label = parseSpl(xml,{setid:id,title:'',publishedDate:''});
    const matches = label.products.filter(p=>p.ndcProduct===code);
    assert(matches.length===1 && label.labeler && label.version && matches[0].form &&
      matches[0].ingredients.some(i=>i.role==='active') && matches[0].ingredients.some(i=>i.role==='inactive') &&
      !matches[0].ingredients.some(i=>i.fromText), 'Incomplete or ambiguous SPL '+code);
    const packages = packageIds(xml,code);
    const concepts = new Set<string>();
    for (const ndc of packages) {
      const reply = await get('https://rxnav.nlm.nih.gov/REST/ndcstatus.json?ndc='+ndc);
      concepts.add(activeConcept(reply,ndc,names));
    }
    assert.equal(concepts.size,1,'Package evidence missing or conflicting '+code);
    const rxcui = [...concepts][0];
    const file = join(dir,'shards',rxcui+'.json');
    const shard = readJson<DrugShard>(file);
    assert(shard.rxcui===rxcui && shard.builtAt===catalog.builtAt);
    const active = (items:typeof matches[0]['ingredients']) =>
      items.filter(i=>i.role==='active').map(i=>i.unii||i.name).sort().join('|');
    assert(shard.formulations.some(f=>active(f.ingredients)===active(matches[0].ingredients)), 'Active mismatch '+code);
    assert(!shard.formulations.some(f=>f.codes?.[code]!==undefined || Object.values(f.sources??{}).some(ss=>ss.some(s=>s.setid===id))), 'Existing label needs review '+code);
    const fresh = shardFromLabels(rxcui,shard.name,[label],new Set([code]),{labelsFound:1,labelsFailed:0});
    assert.equal(fresh.formulations.length,1);
    shard.formulations.push(fresh.formulations[0]);
    shard.labelsFound++;
    shard.labelsMatched++;
    const group = catalog.drugs.find(d=>d.strengths.some(s=>s.rxcui===rxcui))!;
    if (!group.brands.includes(name) && !name.includes(' injection')) group.brands.push(name);
    table[product]=rxcui;
    if (!existsSync(index)) stats.ndcLabelers++;
    stats.ndcCodes++;
    writeJson(file,shard);
    writeJson(index,table);
    added++;
    console.log('Recovered',name,code,packages,rxcui,label.version);
  }
  if (added) {
    writeJson(join(dir,'catalog.json'),catalog);
    writeJson(statsFile,stats);
  }
  return added;
}
if(require.main===module) void reconcile();
