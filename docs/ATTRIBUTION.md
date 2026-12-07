# Attribution: correlating handoffs with usage

Handoff files carry no session id, model or cost. ProjectPulse therefore **infers** which session produced each handoff, then assigns to that handoff the usage incurred since the previous handoff of the same session. The implementation is `src/correlation/correlator.mjs` (`correlate`), called from `buildDataset`. The result is an estimate with an explicit confidence level, not an accounting record.

## Step 1: find the session of each handoff

Evidence is tried in this order and the first that applies wins.

| Confidence | Evidence | Anchor time |
|---|---|---|
| `high` | A `Write` or `Edit` tool call recorded in a transcript whose `file_path` equals the handoff's absolute path, or ends with `/` plus its project-relative path (compared lower-cased, with `/` separators). If several calls match, the earliest is used. | The timestamp of that tool call. |
| `medium` | No write evidence, and exactly one session of the same project has a time span (first to last event) that contains the handoff time, with 60 seconds of tolerance on each side. | The handoff time (see below). |
| `low` | No write evidence and more than one such session. The session whose last event is closest to the handoff time is picked. | The handoff time. |
| `unattributed` | No evidence and no covering session. | None. |

The attribution keeps a human-readable `evidence` list, for example `tool_use Write/Edit of <relPath> in session <id>`, `file time within the window of the only project session`, `<n> concurrent sessions; picked the one that ended closest`, or `no project session covers the file time`.

Handoff time comes from the file name in local time (see [`DATA-SOURCES.md`](DATA-SOURCES.md)). Because the name has minute precision, the real instant may fall up to 59 seconds later, so for `minute` precision the anchor is the named minute plus 59.999 seconds. Handoffs with `day` precision use 12:00 local time of that day, without tolerance on the anchor; when that is the only evidence the result is inevitably imprecise.

A candidate session must belong to the handoff's project, unless the project or the session has no project id.

## Step 2: incremental windows

Usage events are grouped by session id (main agent and sub-agents of one session together) and sorted by time. Within one session, the attributed handoffs are sorted by anchor time. Each handoff receives the events in the half-open window:

```
( previous anchor , this anchor ]
```

The first handoff's window starts just before the session's first event. The window is stored on the attribution (`window.fromTs`, `window.toTs`). The usage sum holds `input`, `output`, `cacheRead`, `cacheWrite` (5-minute plus 1-hour), `requests`, `usd`, `unpricedRequests` and the list of `models`.

Events after the last handoff of a session ("work still in progress"), and every event of a session with no attributed handoff, go to **unassigned**.

A handoff with `unattributed` confidence receives no usage; its activity cards show `costBasis: 'unattributed'` and a `null` cost.

## Invariants

- **Nothing is counted twice and nothing is lost:** attributed requests plus unassigned requests equal the total number of events, and attributed cost plus unassigned cost equals the total cost (to floating-point precision). `reconcileDataset` (and `reconcile` in the correlator) checks this; a test enforces it. On the maintainer's real data the check passes with a cost delta around 1e-10 USD.
- Unattributed consumption is **shown, never hidden**.
- Unknown prices are counted in `unpricedRequests` and contribute no cost; a handoff whose requests are all unpriced has a `null` cost, not `0`.
- Several activity cards of one handoff all show the handoff's cost (the cost is per handoff, not per card). Averages per activity count each handoff's cost once.
- The result is deterministic: identical inputs give identical attributions.

## Known limits

- **Handoffs are not receipts.** A handoff is attributed everything the session did since the previous handoff, including work unrelated to what the handoff describes.
- **Medium and low are guesses based on time.** If several sessions ran in the same project at once, `low` picks the one that ended closest, which can be wrong. A `low` attribution can mis-assign cost to a handoff, though the totals still reconcile.
- **High evidence needs the transcript.** Once Claude Code deletes a transcript (`cleanupPeriodDays`), new refreshes cannot rediscover the write evidence; evidence already cached is kept (see [`CACHE.md`](CACHE.md)).
- **Evidence matching is path-based.** A `Write`/`Edit` is only recorded when the path contains `handoffs` and ends in `.md`; handoffs created by another tool, in another folder layout, or without a tool call have no high evidence. Edits of an old handoff later in the same session do not move the anchor, because only the earliest matching call is used.
- **Sessions are matched by session id only.** Sub-agent events count toward the session's windows; the agent that wrote the handoff is not used.
- **A handoff written after the session ended** (for example, by hand) can only be `medium`, `low` or `unattributed`, and a handoff whose time falls outside every session span is `unattributed`.
- **Clock and zone assumptions.** Name times are interpreted in the machine's local time zone; moving a project between zones or editing a name changes the inferred time.
- **Cost is API-equivalent** and subject to the price table caveats in [`PRICING.md`](PRICING.md).
- A planned improvement, not implemented, is a proposal to Auto Handoff for optional session metadata in handoff front matter (raised upstream in [obie/auto-handoff#2](https://github.com/obie/auto-handoff/issues/2)).
