# Pricing and cost

## What a cost means here

Every monetary value in ProjectPulse is an **API-equivalent estimate**: token counts multiplied by a published per-model price. The code tags every result with `kind: 'api_equivalent'`; there is no other kind.

| Concept | Meaning | In ProjectPulse |
|---|---|---|
| API-equivalent | What the same tokens would cost at public API list prices. | Yes, this is the only number shown. |
| Billed | What an API account was actually charged (discounts, batch pricing, credits, taxes, other tools on the same key). | No. Not read from anywhere. |
| Subscription | What you pay for a Claude Pro/Max plan, a flat fee unrelated to token counts. | No. For subscribers, the estimate is not what they paid. |

Costs are also not a quality or productivity measure.

## Price table schema

`data/pricing/pricing.v1.json` and the optional override file share one format: an object with a `models` array. USD per **million** tokens.

```json
{
  "models": [
    {
      "match": "claude-haiku-5-5",
      "matchType": "prefix",
      "price": {
        "input": 0.1, "output": 0.5, "cacheRead": 0.01, "cacheWrite5m": 0.125, "cacheWrite1h": 0.2,
        "webSearchPerRequest": 0.01,
        "longContext": {
          "thresholdTokens": 100000,
          "price": { "input": 0.5, "output": 2.5, "cacheRead": 0.05, "cacheWrite5m": 0.625, "cacheWrite1h": 1.0 }
        }
      },
      "provenance": "free text: where the price came from"
    }
  ]
}
```

| Field | Required | Rule |
|---|---|---|
| `match` | yes | Non-empty string, the model id or an id prefix. |
| `matchType` | yes | `exact` or `prefix`. |
| `provenance` | yes | String; documents the source of the numbers. |
| `price.input`, `output`, `cacheRead`, `cacheWrite5m`, `cacheWrite1h` | yes | Finite numbers >= 0. 5-minute and 1-hour cache writes are priced separately. |
| `price.webSearchPerRequest` | no | Finite number >= 0, USD per web-search request (not per million). The example value above is illustrative; bundled entries do not set it. |
| `price.longContext` | no | `{ thresholdTokens, price }`: `thresholdTokens` a positive number and `price` carrying the same five required fields. |

### Per-request long-context tier

When `longContext` is present, the tier is decided **per request** from the whole prompt: `input + cacheRead + cacheWrite5m + cacheWrite1h`. If that sum is strictly greater than `thresholdTokens`, the entire request is priced with `longContext.price`; otherwise with the base price. Output tokens are priced at the tier chosen by the prompt length. In the bundled table only `claude-haiku-5-5` has a tier (threshold 100,000 tokens).

## Cost calculation

`calculateCost(event, table)` in `src/pricing/cost-calculator.mjs`:

```
usd = ( input * p.input + output * p.output + cacheRead * p.cacheRead
      + cacheWrite5m * p.cacheWrite5m + cacheWrite1h * p.cacheWrite1h ) / 1e6
      + webSearch * p.webSearchPerRequest      (only if the price has webSearchPerRequest)
```

- `thinking` tokens are **not** added: they are already part of `output` (checked against `cost-state`).
- Sums over many events use Kahan summation in `aggregateCost`; values are rounded only when presented.

## Versioning

- The file's own `version: "pricing.v1"` field is informational. The effective table version is computed: `pricing.v1@<first 12 hex chars of the SHA-256 of the canonical JSON of {currency, models}>`, after merging and sorting by `match`. Any change to any price, including an override, changes the version.
- The version is stored in the cache manifest (`pricingVersion`) and returned by `/api/status` (`pricing.version`) and in every cost object.
- Costs are not stored in the cache. When the table version changes, the in-memory dataset is rebuilt from cached token counts on the next request; no transcript is rescanned.

## Override and merge rules

- The bundled table is loaded first, then `<data dir>/pricing.override.json`.
- Merge key is `match`: an override entry **replaces the whole bundled entry** with the same `match` (no field-level merge); entries with a new `match` are added.
- Each entry is validated. An invalid entry (or an override whose `models` is not an array, or invalid JSON) is skipped and reported as an issue; the rest of the file still applies. Issues appear in the dataset errors with source `pricing`.
- A missing override file is normal and silent.

### Lookup

1. An `exact` entry equal to the model id wins.
2. Otherwise the **longest** `prefix` entry that the model id starts with, subject to a boundary rule: when the prefix ends in a letter or digit, the next character of the model id must not be a letter or digit. So `claude-opus-5-5` matches `claude-opus-5-5-20261001` but not `claude-opus-5-50`.
3. No match means the model is unknown.

## Unknown models

A model with no entry gets `costUsd: null` and `costState: 'unknown_price'`. It is **never** reported as `$0`.

- Tokens and request counts of unknown-price events are still included in every total.
- Money sums include only priced events. A money value is `null` when there are requests but none is priced.
- `unpricedRequests` and `coverage` (priced requests divided by all requests) are reported in KPIs, in `/api/status` (`pricing.coverage`, `pricing.unpricedByModel`), and the UI shows a coverage warning when `unpricedRequests > 0`.
- To price a model, add it to `pricing.override.json`.

## Bundled prices and how they were obtained

The bundled table has six prefix entries: `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-fable-5-1`, `claude-fable-5-2`, `claude-opus-4-8` and `claude-haiku-5-5`. Each entry's `provenance` states its source. Two sources were used, both on 2026-12-07:

1. **The official pricing page** (`https://platform.claude.com/docs/en/about-claude/pricing`), read once. No data is sent anywhere.
2. **A regression against `cost-state` records.** Claude Code writes `cost-state` lines into its own transcripts with the cost it computed per model. Least-squares fitting over 46 sessions recovered the Opus 5.5 and Sonnet 5.5 prices (relative error 0.02% and 0.00%), and they were then confirmed against the official page. The Fable entries were verified against `cost-state` to within 0.001% on one session each. Opus 4.8 had no `cost-state` sessions and Haiku 5.5 cannot be checked against `cost-state` (its totals include internal calls absent from transcripts and carry no per-request prompt length), so those two rest on the official page alone.

`cost-state` is used as a regression check, never as a source of costs: it exists in only a small share of transcripts.

### Calibration script

`src/pricing/calibrate.mjs` exports `calibrate(costStates)`, which fits per-model prices by least squares (normal equations, Gauss elimination). It proposes prices only when all of these hold, and otherwise returns `reliable: false` with a reason:

- at least 8 samples;
- every core column (input, output, cache read, 5m write, 1h write) varies across samples;
- the columns are not collinear;
- no negative coefficient;
- relative error below 0.5% (sum of absolute errors over sum of real costs).

It does not model the long-context tier and never writes anything.

### Verify script

`node scripts/verify-pricing.mjs` reads the maintainer's real transcripts, collects `cost-state` records (de-duplicated by session id), and prints for each model the real cost, the cost computed with the current table and the relative error. For models with a long-context tier it prints the two bounds (all requests at the base tier, all at the long tier) and checks that the real cost lies between them, because aggregates carry no per-request prompt length. It then prints calibration proposals. It prints aggregates only, never paths or content, and writes nothing. It reads top-level session files only (not sub-agent files) and looks for an override in `<CLAUDE_CONFIG_DIR or ~/.claude>/pricing.override.json`.

## Web-search caveat

Claude Code records web-search requests per response (`server_tool_use.web_search_requests`) and ProjectPulse stores them as `webSearch`. The official page lists a per-request web-search fee, but **the bundled table does not set `webSearchPerRequest`**, so web-search requests are not priced and costs are slightly understated for sessions that used web search. A price can be added per model with `webSearchPerRequest` in an override entry. `aggregateCost` returns the number of unpriced web-search requests (`uncostedWebSearch`); that figure is not shown in the dashboard today.
