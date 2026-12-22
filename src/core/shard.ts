// Profile-independent drug data ("shards"): one drug strength's products grouped
// into distinct formulations. Contains no clinical rules, so the public data
// pipeline can use it without the app's ingredient rules.

import type { Ingredient, Label } from './types';

export interface LabelSource {
  setid: string;
  labeler: string;
  version?: string;
  effectiveTime?: string;
  publishedDate?: string;
}

/** One distinct formulation, as stored in a precomputed shard. */
export interface ShardFormulation {
  form: string;
  ingredients: Ingredient[]; // actives + inactives of one representative product
  labelers: string[]; // distinct company names on the labels
  labelCount: number;
  setid: string; // example DailyMed label
  /** NDC product code ("00093-5057") → company on that label, for matching a scanned bottle. */
  codes?: Record<string, string>;
  /** Per-product evidence. Older snapshots have only an example set ID. */
  sources?: Record<string, LabelSource[]>;
}

export interface DrugShard {
  v: 1;
  rxcui: string;
  name: string;
  builtAt: string; // ISO date
  labelsFound: number;
  labelsMatched: number; // labels with at least one product of this exact strength/form
  labelsFailed: number;
  ambiguousCodes?: string[];
  formulations: ShardFormulation[];
}

export const inactiveNames = (ingredients: Ingredient[]) =>
  [...new Set(ingredients.filter((i) => i.role === 'inactive').map((i) => i.name))].sort();

/**
 * Group the products of one drug concept (identified by its NDC product codes)
 * into distinct formulations. Pure: used by buildShard and the full-index pipeline.
 */
export function shardFromLabels(
  rxcui: string,
  name: string,
  labels: (Label | null)[],
  codes: Set<string>,
  stats: { labelsFound: number; labelsFailed: number },
): DrugShard {
  const groups = new Map<string, ShardFormulation>();
  const labelsPerGroup = new Map<string, Set<string>>();
  let matched = 0;

  const owners = new Map<string, Set<string>>();
  for (const label of [...labels].sort((a, b) => (a?.setid ?? '').localeCompare(b?.setid ?? ''))) {
    if (!label) continue;
    const products = label.products.filter((p) => codes.has(p.ndcProduct));
    if (products.length === 0) continue;
    matched++;
    // A label's "own" labeler code: the one most of its products use (repackagers sometimes list the source NDC too).
    const prefixCounts = new Map<string, number>();
    for (const p of label.products) prefixCounts.set(p.ndcProduct.slice(0, 5), (prefixCounts.get(p.ndcProduct.slice(0, 5)) ?? 0) + 1);
    const ownPrefix = [...prefixCounts].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))[0]?.[0];

    for (const product of products) {
      // Different active substances, UNII codes and text-only lists must not collapse.
      const signature = JSON.stringify([product.form, product.ingredients.map(i =>
        JSON.stringify([i.role, i.name, i.unii, !!i.fromText])).sort()]);
      let group = groups.get(signature);
      if (!group) {
        group = { form: product.form, ingredients: product.ingredients, labelers: [], labelCount: 0, setid: label.setid, codes: {}, sources: {} };
        groups.set(signature, group);
      }
      if (label.labeler && !group.labelers.includes(label.labeler)) group.labelers.push(label.labeler);
      const code = product.ndcProduct;
      const sources = group.sources![code] ??= [];
      if (!sources.some(s => s.setid === label.setid && s.version === label.version)) {
        sources.push({ setid: label.setid, labeler: label.labeler, version: label.version,
          effectiveTime: label.effectiveTime, publishedDate: label.publishedDate || undefined });
      }
      const own = owners.get(signature) ?? new Set<string>();
      if (!(code in group.codes!) || (!own.has(code) && code.startsWith(ownPrefix ?? '-'))) {
        group.codes![code] = label.labeler ?? '';
        if (code.startsWith(ownPrefix ?? '-')) own.add(code);
      }
      owners.set(signature, own);
      const seen = labelsPerGroup.get(signature) ?? new Set<string>();
      seen.add(label.setid);
      labelsPerGroup.set(signature, seen);
      group.labelCount = seen.size;
    }
  }

  return {
    v: 1,
    rxcui,
    name,
    builtAt: new Date().toISOString().slice(0, 10),
    labelsFound: stats.labelsFound,
    labelsMatched: matched,
    labelsFailed: stats.labelsFailed,
    formulations: [...groups.values()],
  };
}

/** Searchable list of drugs → strengths (catalog.json). */
export interface CatalogStrength {
  rxcui: string;
  name: string; // RxNorm name, e.g. "atorvastatin 20 MG Oral Tablet"
  label?: string; // display override, e.g. to tell same-strength auto-injectors apart
}

export interface CatalogDrug {
  name: string; // display name, e.g. "Atorvastatin"
  brands: string[];
  strengths: CatalogStrength[];
}

export interface DrugCatalog {
  v: 1;
  builtAt: string;
  drugs: CatalogDrug[];
  conflicts?: NdcConflicts;
}

export interface NdcConflicts {
  concepts: Record<string, string[]>; // product code found in more than one RxNorm concept
  repeated: string[]; // multiple formulations within one concept
  affected: string[]; // concepts whose aggregate category counts need verification
}

/** Build this from every shard before publishing a product lookup table. */
export class ProductIndex {
  readonly codes = new Map<string, string>();
  private concepts = new Map<string, Set<string>>();
  private repeated = new Set<string>();
  private affected = new Set<string>();

  add(shard: DrugShard) {
    const seen = new Set<string>();
    for (const f of shard.formulations) for (const code of Object.keys(f.codes ?? {})) {
      if (seen.has(code)) {
        this.repeated.add(code);
        this.affected.add(shard.rxcui);
      }
      seen.add(code);
      const previous = this.codes.get(code);
      if (previous && previous !== shard.rxcui) {
        const ids = this.concepts.get(code) ?? new Set<string>();
        if (previous !== 'ambiguous') {
          this.affected.add(previous);
          ids.add(previous);
        }
        ids.add(shard.rxcui);
        this.concepts.set(code, ids);
        this.affected.add(shard.rxcui);
        this.codes.set(code, 'ambiguous');
      } else this.codes.set(code, shard.rxcui);
    }
  }

  conflicts(): NdcConflicts {
    return {
      concepts: Object.fromEntries([...this.concepts.keys()].sort().map(code => [code, [...this.concepts.get(code)!].sort()])),
      repeated: [...this.repeated].sort(),
      affected: [...this.affected].sort(),
    };
  }
}
