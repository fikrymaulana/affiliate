# Product Scoring — Model v1

Implements PRD §7. The score is a **prioritization heuristic, not a sales prediction**. It is stored with every input it used, so any score can be recomputed and audited (`product_scores.inputs`, `as_of`, `model_version`).

## Inputs

A product is scored from its **latest observation only**: price, commission rate/fixed amount, review count, rating, availability, observation time. Nothing else is read; no value is estimated.

## Components

| Component | Weight | v1 method | Unknown when |
|---|---|---|---|
| Demand | 25 | `25 × log10(reviews + 1)`: 10 reviews → 25, 100 → 50, 1,000 → 75, 10,000+ → 100 | no review count |
| Commission | 20 | commission per sale (`rate × price + fixed`) vs a market target: IDR 20,000 / USD 2.00 = 100 | no commission terms, or a rate without a price |
| Demonstration | 20 | not computed in v1 (needs human or model judgement) | always |
| Price / friction | 15 | linear, lower is better: 100 at ≤ IDR 50,000 / USD 10, 0 at ≥ IDR 1,000,000 / USD 100 | no price |
| Competition | 10 | not computed in v1 (no lawful data source) | always |
| Seller reliability | 10 | rating 3★ → 0, 5★ → 100, times availability (limited ×0.5, unavailable/discontinued ×0) | no rating and availability not disqualifying |

All parameters live in `scoring_models.normalization` for `v1` (migration 007). Changing a parameter means a **new model version**, so existing scores stay reproducible.

## Total and confidence

- **Total** = Σ (weight × component score) / 100 over **known** components. Unknown components contribute **0**: missing data can never raise a score, and a product with more verified facts ranks above one with fewer.
- **Confidence** = share of the weight that was known (0–100). In v1 the maximum is **70**, since demonstration and competition are never known.
- Evidence older than the market's **freshness window** (`markets.freshness_hours`, default 72 h, editable via `PATCH /markets/{code}`) halves confidence.

## How scores are used

- `GET /v1/scores?market=…` ranks the latest score per product (`minConfidence` filters).
- The campaign planner (`POST /campaigns/{id}/plan`) proposes products only if all of these hold:
  - evidence is fresh
  - confidence ≥ `minConfidence` (default 40)
  - the product is buyable, not ineligible or restricted, and not rejected or archived
  - its niche is active and not policy-restricted

  It ranks them by total, takes at most `maxPerNiche` per niche (default 3), and writes `proposed` rows with a rationale. **Selection is always a person's decision**, and products already selected, excluded or retired are never changed.

## Known limits (candidates for v2)

- The commission target saturates easily when prices are high; tune it on real imported data.
- Demand uses the review count only, not momentum (growth between observations).
- Demonstration and competition need a verified source before they can be scored.
