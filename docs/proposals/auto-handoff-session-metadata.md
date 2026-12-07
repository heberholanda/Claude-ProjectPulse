# Draft proposal: optional session metadata in Auto Handoff notes

**Status: draft, not sent.** This is a local design note. Nothing here has been proposed to the Auto Handoff maintainers, and the installed copy of Auto Handoff is never modified by ProjectPulse. Opening an upstream issue or pull request requires the maintainer's explicit go-ahead.

## Problem

Auto Handoff writes `docs/handoffs/<timestamp>-<slug>.md` with no machine-readable link to the session that produced it. Tools that want to relate a note to the work behind it (for example ProjectPulse, to show the incremental token usage of that work) have to infer the session:

1. best case: find the `Write` tool call that created the file in a session transcript (confidence `high`, but only while the transcript still exists);
2. otherwise: guess from the project and the time window (`medium`/`low`), which is ambiguous when sessions overlap.

## Proposal

Pass the session identity to the handoff command and let the skill record it as optional front matter.

The mod already controls the invocation: `$.command.run({ command, args })`. It could append metadata to `args`, for example:

```
auto-handoff:handoff session=<session id> model=<model id> trigger=idle
```

and the skill would start the file with:

```markdown
---
session_id: 0f3c1c9e-0000-0000-0000-000000000000
model: claude-sonnet-5-5
trigger: idle        # idle | manual
written_at: 2026-12-07T01:36:00-05:00
---
# <title>
...
```

Properties:

- **Backward compatible.** Front matter is optional; consumers that ignore it see an ordinary Markdown file. Existing handoffs are unchanged.
- **No extra model work.** Values come from the engine (`$.session.id()`), not from the model, and the skill only copies them. No additional tool calls, so no extra cost on a warm cache.
- **Better timestamps.** `written_at` with a UTC offset removes the local-time ambiguity of the `HHMM` in the file name.

## Open questions for the maintainers

1. Is `args` the right channel, or should the skill read the values from the environment?
2. Should `trigger` distinguish idle-triggered handoffs from manual ones?
3. Is a version marker (`format: 1`) worth adding so consumers can detect the layout?

## What ProjectPulse does without this

Nothing depends on it. The correlator already works from transcript evidence. If front matter is present and carries a `session_id`, the correlator can raise the confidence to `exact`; the hook for that is documented in `docs/ATTRIBUTION.md` once the docs are in.
