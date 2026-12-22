# Alpha-Gal Rx drug data

This repository builds the drug-ingredient index used by the Alpha-Gal Rx app, from free public U.S. government data:

- **DailyMed** (National Library of Medicine): FDA drug labels, including inactive ingredients
- **RxNorm** (National Library of Medicine): drug names, strengths, brand versions and NDC product codes

A scheduled job refreshes it monthly and publishes it at `https://alphagalreader.github.io/alphagalrx-data/v1/`:

| File | Contents |
|---|---|
| `catalog.json` | Drugs and their strengths, for search |
| `shards/<rxcui>.json` | One drug strength: its products grouped into distinct formulations, with ingredients and the companies that sell them |

The data lists label contents only. It contains no medical judgments and is **not medical advice**. Ingredient sources are usually not stated on labels.

## Running the pipeline

```bash
npm ci
npm run labels      # first run: parse DailyMed bulk releases (~2.5 hours)
npm run rxnorm      # RxNorm codes and brands (~45 minutes)
npm run build       # build pipeline-data/dist
npm run check       # sanity checks
```

## Product matching and revisions

For each product code, `formulations[].sources[code]` carries DailyMed set IDs, labelers and available revision metadata. The older formulation-level set ID is only an example. Historical parsed labels may retain the version without an effective date. A labeler does not necessarily manufacture an excipient or know its origin.

The catalog and `ndcConflicts.json` identify ambiguous product codes. In `ndc/<labeler>.json`, a product shared by multiple RxNorm concepts returns the literal string `ambiguous`. Clients must withhold a specific match for those codes. A product may also have several formulations within one concept. Check the per-product list before presenting a specific bottle.

Before publishing, run the full build and checks on current inputs in staging. Verify lookup, missing-metadata behavior and conflict handling in every client consuming this feed, including older releases. Retain the prior Pages artifact for rollback. A successful local replay of older input files does not authorize a public refresh.
