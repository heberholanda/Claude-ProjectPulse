# Local HTTP API and UI contract

Served by `src/server` on `127.0.0.1`. Every route requires the session cookie (see `docs/PLAN.md` §3.5). JSON only, except static files. The client never sends file paths: only opaque ids.

All `GET` data routes accept the **same filter query string** (`Filters` in `src/types.d.ts`): repeatable `project`, `repo`, `branch`, `agent`, `session`, `model`, `category`, `status`; `period` (`today|7|14|30|90|all|custom`), `from`, `to`, `costMin`, `costMax`, `q`. Money is `number | null` in USD (`null` = unknown price, never rendered as `$0`). Every cost is an **API-equivalent estimate**.

| Route | Method | Response |
|---|---|---|
| `/api/status` | GET | `EngineStatus` + `{ pricing: { version, coverage, unpricedByModel }, doctor }` |
| `/api/refresh` | POST | starts an incremental refresh (no-op if one is running) → `EngineStatus` |
| `/api/rebuild` | POST | drops the cache and reprocesses everything → `EngineStatus` |
| `/api/filters` | GET | option lists: `projects[{id,name}]`, `repos`, `branches`, `agents[{id,label}]`, `sessions[{id,title,projectId,startTs}]`, `models`, `categories`, `statuses` |
| `/api/projects` | GET | `[{ id, name, rootPaths, gitRemote?, branches, firstTs, lastTs, sessions, agents, handoffs, activities, tokens:{input,output,cacheRead,cacheWrite,requests}, costUsd, unpricedRequests, recent:[card] }]` |
| `/api/timeline` | GET | `{ total, days:[{ date, items:[card] }] }`, newest first |
| `/api/handoff/:id` | GET | `{ id, title, ts, projectId, projectName, relPath, parseStatus, html, raw, activities:[card], attribution }` — `html` is sanitized server-side; `raw` is the original Markdown (shown escaped) |
| `/api/usage` | GET | see below |
| `/api/stats` | GET | see below |

`card` = `{ id, handoffId, title, summary, category, categoryConfidence, status?, ts, projectId, projectName, sessionId?, agent?, model?, files[], attribution:{confidence, evidence[]}, tokens?:{...}, costUsd: number|null, costBasis:'incremental'|'unattributed' }`.

`/api/usage` → `{ kpis:{ costUsd, unpricedRequests, coverage, totalTokens, input, output, cacheRead, cacheWrite, requests, activeSessions, activeAgents, avgDailyCostUsd, avgSessionCostUsd, cacheHitRatio }, previous:{ same kpis for the previous period of equal length }, daily:[{ date, costUsd, input, output, cacheRead, cacheWrite, requests }], byModel:[{ model, costUsd, tokens, requests, priced }], byProject:[...], byAgent:[...], topSessions:[{ sessionId, title, projectName, costUsd, tokens, requests }], cacheEfficiency:{ daily:[{date, ratio}], overall } }`.

`/api/stats` → `{ kpis:{ activeProjects, sessions, agents, subagents, handoffs, activities, avgSessionMinutes, avgCostPerProjectUsd, avgCostPerActivityUsd }, categories:[{ category, count }], byHour:[24 counts], byWeekday:[7 counts, Mon first], calendar:[{ date, count }], sessionsPerDay:[{date,count}], models:[{ model, requests, share }], compare:{ projects:[...], agents:[...], models:[...] }, trend:[{ date, requests, costUsd }] }`. Stats are **activity and resource-use** metrics, never productivity or quality scores.

## UI modules (`ui/`, plain ES modules, no build, no external requests)

```
ui/index.html            shell, loads app.js as <script type=module>
ui/styles.css            design tokens from the prototype (light default, dark via body.dark)
ui/app.js                router (#/projects|usage|stats), filters (URL + localStorage), status bar, theme
ui/icons.js              inline SVG icon paths (Font Awesome Free, CC BY 4.0) -> icon(name)
ui/charts.js             SVG charts: line, bars, stacked bars, donut, heatmap, calendar
ui/views/projects.js     timeline + detail side panel
ui/views/usage.js        usage and costs
ui/views/stats.js        stats
```
A view module exports `async function render(container, ctx)` and `function destroy()`. `ctx = { api(path, params), filters /*current Filters*/, onFilters(cb), icon(name, size?), fmt:{ usd, int, date, dateTime, pct, compact }, theme(), navigate(route) }`. A view must re-render when filters change and must show the cost label "API-equivalent estimate" next to money, "—" for `null`, and a coverage warning when `unpricedRequests > 0`.
