# KahveDrop: Gemini Decisions API (`gemini-decision-1`) calibration, 6 Dec 2026

**Result: Across 250 active staging coffees (`176 public`, `68 hidden`, and all `6` manual hides from `data/corrections.json`), `gemini-decision-1` caught 5 of 6 poetic branded blends from `data/corrections.json` at `0.98–1.00` confidence, flagged 2 genuine non-single-origin leaks currently listed as `public` with 0 false positives, and achieved 100.0% roast agreement (23/23) and 98.0% process agreement (99/101) while filling +17 missing attributes at `attrMin = 0.90`.**

## Architecture

`scrapers/src/v2/decisions.ts` evaluates 6 closed-set questions (`product_type`, `roast_level`, `process_family`, `is_decaf`, `brew_filter`, `brew_espresso`) in a single `POST /v1beta/decisions` forward pass (**0 output tokens**).

- **Zero D1 schema migration:** triage results are cached in `coffee_feature_values` under `feature = 'decisions_triage'`, `source_type = 'RULE_INFERRED'`, `version = 'v2-decisions-1'`, keyed by a 12-char SHA-1 hash of the product text. Unchanged coffees hit the D1 cache on subsequent nightly runs with **0 API calls** and **0 D1 feature writes**.
- **Conservative visibility tightening:** only hides a `public` product when `product_type !== 'single_origin_coffee'`, `confidence >= 0.90`, and `P(single_origin_coffee) <= 0.05`. Never overrides `coffees.visibility_override` (`data/corrections.json`).
- **Truthful gap-filling:** every attribute question includes an explicit `unstated` option. Decisions only adds `roast_classification`, `process_family`, `is_decaf`, or `brew_compatibility` when both `rawMetadata` and existing `RULE_INFERRED` features lack a value and confidence `>= 0.90`. `MANUAL` rows always win.
- **Fail-safe & opt-in:** disabled by default unless `REFRESH_DECISIONS=1` and `GEMINI_API_KEY` are set; any API error or safety block leaves the parser's output untouched and never fails a roaster crawl.

## Benchmark setup

Exported all 1,177 active coffees from `coffeedb-v2-staging` once (`810 public`, `367 hidden`) and evaluated a deterministic stratified sample of **250 coffees** (`scripts/v2-benchmark-decisions.mts --sample 250 --seed 20261206`):

- **Evaluated:** 250 ok, 0 blocked, 0 failed
- **Latency:** p50 **264 ms**, p90 **407 ms**, mean **293 ms**
- **Token usage:** 410,222 input tokens (avg **1,641 tokens/coffee**), **0 output tokens**
- **Estimated paid cost (@ \$0.10 / 1M input tokens):** **\$0.0410** (**\$0.00016 / coffee**; ~\$0.19 for a full one-time 1,177-coffee pass, <\$0.003/night incrementally; \$0 on AI Studio free tier)

## Manual hide recall (`data/corrections.json`)

| Coffee | Roaster | Predicted type | Confidence | `P(single_origin)` | Auto-hide @ `0.90` |
|---|---|---|---:|---:|---|
| Feels Like Summer | Homestead Coffee | `blend_coffee` | 0.99 | 0.00 | Yes |
| MORNING JOY KG | Cup of Joy | `blend_coffee` | 0.99 | 0.00 | Yes |
| ESPRESSO NO: III | Kimma Coffee Roasters | `blend_coffee` | 1.00 | 0.00 | Yes |
| Rezerv No:1 | Orkun Üstel | `blend_coffee` | 1.00 | 0.00 | Yes |
| Koşucu Kahvesi Kronotrop x Adidas Runners | Kronotrop | `blend_coffee` | 0.98 | 0.01 | Yes |
| AUTOMAT | Montag Coffee Roasters | `single_origin_coffee` | 0.59 | 0.59 | No |

## Public catalog hide sweep (`singleOriginMax = 0.05`)

| `hideMin` | Public flagged | % of public (176) | Manual hides caught |
|---:|---:|---:|---:|
| 0.80 | 2 | 1.1% | 5 / 6 (83.3%) |
| 0.85 | 2 | 1.1% | 5 / 6 (83.3%) |
| **0.90 (default)** | **2** | **1.1%** | **5 / 6 (83.3%)** |
| 0.95 | 1 | 0.6% | 5 / 6 (83.3%) |
| 0.98 | 1 | 0.6% | 5 / 6 (83.3%) |

Both currently `public` items flagged at `hideMin = 0.90` are genuine non-single-origin leaks (0 false positives):
1. `petra-ile-tanisma-paketi-d66a10f13f26` — **Petra Coffee: Petra ile Tanışma Paketi** → `sample_or_multipack` (`1.00`, `pSingle = 0.00`)
2. `turk-kahvesi-18515c499302` — **Kimma Coffee Roasters: TÜRK KAHVESİ** → `turkish_coffee` (`0.92`, `pSingle = 0.01`; slipped past regex due to decomposed Unicode `I + U+0307`)

Decisions also surfaced 7 currently `hidden` coffees scored as `single_origin_coffee` at `>= 0.98` confidence (audit-only; not auto-unhidden): `Rwanda La Gitesi` (Sezy), `Rwanda Cyato` and `Colombia La Loma` (Parsa), `Nicaragua San Ramon Washed` (Molecule), `Café Abyssinia / Etiopía` (Old Java), and `CHALATENANGO` / `MATAZANO` (Montag).

## Attribute agreement & gap-fill sweep (176 `public` coffees)

| `attrMin` | Roast agreement | Roast gap-fill | Process agreement | Process gap-fill | Decaf gap-fill | Brew gap-fill |
|---:|---:|---:|---:|---:|---:|---:|
| 0.80 | 23 / 23 (100.0%) | +9 | 116 / 119 (97.5%) | +5 | +0 | +8 |
| 0.85 | 23 / 23 (100.0%) | +8 | 108 / 110 (98.2%) | +5 | +0 | +6 |
| **0.90 (default)** | **23 / 23 (100.0%)** | **+8** | **99 / 101 (98.0%)** | **+5** | **+0** | **+4** |
| 0.95 | 23 / 23 (100.0%) | +6 | 86 / 87 (98.9%) | +5 | +0 | +4 |

## How to enable

In `.github/workflows/scrape.yml`, the `Refresh all active roasters` step reads `GEMINI_API_KEY` (repo secret) and `REFRESH_DECISIONS` (repo variable). Once merged to `main`:
1. Add repository secret `GEMINI_API_KEY`.
2. Set repository variable `REFRESH_DECISIONS=1` (optional overrides: `DECISIONS_HIDE_MIN`, `DECISIONS_SINGLE_ORIGIN_MAX`, `DECISIONS_ATTR_MIN`, `DECISIONS_CONCURRENCY`, `DECISIONS_TPM`).
