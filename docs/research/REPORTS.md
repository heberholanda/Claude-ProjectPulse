# Phase 0 Reports

Evidence legend: **[V]** verified in a local file · **[D]** official documentation (code.claude.com, 2026-12-07) · **[H]** hypothesis · **[?]** undocumented.

## 1. Auto Handoff (obie/auto-handoff)

- Installed version: 0.1.0, commit `b69214c1`, MIT license (© 2026 Obie Fernandez). Marketplace `auto-handoff`, GitHub source `obie/auto-handoff`. [V]
- Files: `.claude-plugin/plugin.json`, `hooks/hooks.json` (`{ "modules": ["./register.ts"] }`), `hooks/register.ts`, `skills/handoff/SKILL.md`, `types/index.d.ts`, `tests/auto-handoff.test.ts`. [V]
- Events used: `session.start`, `prompt.submit`, `command.run`, `turn.start`, `turn.complete`, `session.end`. State kept in `$.state` (`idleSince`, `isDone`). Timer via `$.clock.after`. Action: `$.command.run({command, args})`. [V]
- Behavior rules: only main-conversation turns (`agentId === undefined`) arm the timer; a subagent finishing does not count; one handoff per absence; if the timer fires more than 10% late relative to the wait (the machine slept) the handoff is skipped because the cache has already gone cold. [V]
- Configuration (`userConfig`): `minutes` (50), `command` (`auto-handoff:handoff`). In the environment: `pluginConfigs["auto-handoff@auto-handoff"].options.minutes = 50`. [V]
- Output: `docs/handoffs/<YYYY-MM-DD-HHMM>-<slug>.md` at the project root, written by the `handoff` skill (`allowed-tools: Write(docs/handoffs/**) …`). The timestamp comes from `date +%Y-%m-%d-%H%M`, i.e. **local time, no time zone**. [V]
- Content structure: free-form title, sections `Goal, Status, Decisions, Dead ends, Files, Verification, Next steps, Open questions`, any of which is omitted if empty. No frontmatter, no session id, no model, no tokens. [V]
- Project/session/agent identification: **none** in the file. The project is the folder the file lives in. [V]
- Real handoffs were found in several of the maintainer's local projects (not named here). [V]
- Stability: the README calls the hooks API "early access" and tested on 2.1.289; the current documentation calls the same thing *mods* and says they are enabled by default since 2.1.287. [V][D]
- **Not modified.** Read-only.

## 2. Ponytail (DietrichGebert/ponytail 5.3.2)

- MIT license (© DietrichGebert). [V]
- Button integration: `plugin.json → hooks: ["./hooks/claude-codex-hooks.json", "./hooks/claude-band.json"]`; `claude-band.json → modules: ["./band/register.tsx"]`. [V]
- Slot: `on('ui.render', { component: 'AbovePrompt' }, …)`. Compact: level, cost, last cost, time, reuse, tests and the buttons **Review · Audit · Board · Details**. Expanded: cost/tokens/time/reuse/tests columns, and level buttons + Copy. [V]
- Cooperation with other mods: `const below = await next(e)` and it stacks its own output below that of the others (`Box flexDirection="column"`). [V]
- Hiding: file `~/.claude/.ponytail-band` containing `off`. [V]
- Board: `writeBoard` regenerates `board.html` from the CSVs in `~/.config/ponytail/band/*.csv` and `openBoard` opens it via `cmd /c start` (Windows), `open` (macOS) or `xdg-open`. **No server.** [V]
- Usage collection: `$.session.usage()` (session cost in USD, `startedAt`), `turn.complete → e.usage` (tokens; a subagent adds tokens but not cost), `grep` over the transcript for the title and main model. No price table of its own. [V]
- Optional webhook (`webhookUrl`, sensitive `webhookToken`) — **the only data egress path; off by default.** [V]
- Limitations the code admits: Windows without `grep` ⇒ transcripts > 4 MiB are not read; ledger under `~/.config`; level flag shared between sessions. [V]
- Official API to reproduce it: **yes** — mods [D]. `Button` accepts `label`, `plain`, `variant`, `onPress`. [V]

## 3. Claude Code data sources

See `PLAN.md §1.5`. Additional points:

| Item | Detail |
|---|---|
| Official doc | `sessions.md`: path `~/.claude/projects/<project>/<session-id>.jsonl`, `<project>` = cwd with non-alphanumerics → `-`; **internal structure is unstable**; `cleanupPeriodDays` defaults to 30. [D] |
| Official alternatives | `claude -p --output-format json` (`session_id`, usage, cost), `transcript_path` in hooks, Agent SDK, mods (`$.session.usage()`, `turn.complete`). [D] |
| Record types seen | `assistant, user, system, attachment, queue-operation, ai-title, last-prompt, mode, permission-mode, session-owner, cost-state, tools-used, file-history-snapshot/delta, api-request, api-request-blob, api-request-shape, atis-latch`. [V] |
| Useful fields | `sessionId, uuid, parentUuid, isSidechain, timestamp, cwd, gitBranch, version, entrypoint, requestId, message.{id,model,usage,stop_reason}, effort, promptCacheRequested, ai-title.aiTitle` (session title). [V] |
| Sample | An 8.4 MB session, 2,850 lines, 776 `assistant`, 310 `api-request` (telemetry containing prompts — **ignore**), 2 `cost-state` with `totalCostUSD` and `modelUsage`. [V] |
| `cost-state` | `totalCostUSD`, `totalAPIDuration`, `totalToolDuration`, `totalLinesAdded/Removed`, `totalDuration`, `startTime`, `modelUsage{model:{inputTokens, outputTokens, thinkingTokens, cacheRead…, cacheCreation5m/1h, webSearchRequests, costUSD}}`, `hasUnknownModelCost`. **`hasUnknownModelCost` confirms that Claude Code itself treats an unknown price as a gap.** [V] |
| Session duration | `cost-state.totalDuration` or `max(timestamp) − min(timestamp)`; idle time would inflate the latter ⇒ prefer active time (sum of the intervals below an idle threshold). [H] |
| Compactions | `system` records with a `subtype`; confirm exact names in Phase 2. [H] |
| Tool calls | `content[].type == "tool_use"` in `assistant`; `tools-used`. [V] |
| Projects | 28 folders in `~/.claude/projects` (measured on the maintainer's machine), including system folders and Claude Desktop (scratch) folders. 11 GB. [V] |

## 4. Dependency mechanism

See `PLAN.md §1.4`. Source: https://code.claude.com/docs/en/plugins/dependencies.md. **Unconfirmed** items: the minimum Claude Code version for `allowCrossMarketplaceDependenciesOn`; exact error messages (troubleshooting page not read).

## 5. Integration of the three buttons

See `PLAN.md §1.6`. Sources: `plugins/mods/reference.md#render-sites`, `plugins/mods/interface.md`, local types `claude-code.d.ts` (31,969 lines; `AbovePrompt` at ~L15741; `Pane` at ~L16118). The **status line slot is not a mod slot** [D]; `$.ui.status(text)` writes a line below the prompt.

## 14. Licenses and dependencies

| Component | License | Use | Note |
|---|---|---|---|
| obie/auto-handoff 0.1.0 | MIT | plugin dependency (we do not copy code) | — |
| Ponytail 5.3.2 | MIT | **reference**; we may adapt excerpts with attribution | keep the copyright notice if copying |
| Maintainer's earlier private dashboard | owned by the maintainer | reference | — |
| Font Awesome Free 5.15.4 (icon artwork) | **CC BY 4.0** | SVG icons of the prototype | Requires attribution: keep a comment in the HTML + `NOTICE`. FA code is MIT/SIL OFL for fonts — we use neither FA fonts nor CSS. |
| Node.js | MIT | server runtime | ≥ 20 |
| TypeScript | Apache-2.0 | dev | — |
| `node:test`, `node:http`, `node:fs` | (Node) | runtime/test | zero runtime deps |
| In-house Markdown renderer | project | — | alternative: bundled `marked` (MIT) + `DOMPurify` (Apache-2.0/MPL-2.0) |
| Playwright (optional, dev) | Apache-2.0 | visual testing | dev only |

Proposed license for ProjectPulse: **MIT** (compatible with all the dependencies above). Maintainer's decision.
