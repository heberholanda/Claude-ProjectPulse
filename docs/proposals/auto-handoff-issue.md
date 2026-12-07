# Issue opened on obie/auto-handoff: https://github.com/obie/auto-handoff/issues/2

This file keeps the text that was posted on 2026-12-07 with the maintainer's approval. Discussion and any follow-up happen in the issue.

**Title:** Optional session metadata (session id, model, trigger) in handoff front matter

**Body:**

Hi, and thanks for auto-handoff. It solves a real cost problem, and the handoff files are a useful record of how a project evolved.

I am building a local dashboard, [ProjectPulse](https://github.com/heberholanda/Claude-ProjectPulse), that turns those handoff files into a timeline and relates each one to the token usage behind it. It depends on auto-handoff and never modifies its files.

The one thing that is hard today is knowing **which session wrote a given handoff**. The note has no machine-readable link to its session, so a reader has to infer it: from the `Write` tool call in a transcript (only while the transcript still exists), or from the file-name timestamp (minute precision, local time, ambiguous when sessions overlap).

**Idea (fully optional and backward compatible):** since the mod already starts the command with `$.command.run({ command, args })`, it could pass a few values the engine knows, and the skill could copy them into front matter:

```markdown
---
session_id: <id>
model: <model id>
trigger: idle        # idle | manual
written_at: 2026-12-07T01:36:00-05:00
---
```

- Values come from the engine, not from the model, so no extra tool calls.
- Consumers that ignore front matter see an ordinary Markdown file; existing handoffs are unchanged.
- `written_at` with a UTC offset removes the ambiguity of the `HHMM` in the file name.

Questions: is passing the values through `args` the right channel? Is `trigger` useful? Would you want a `format: 1` marker?

I am happy to send a PR if you think this fits the plugin, or to drop the idea if it does not. ProjectPulse works without it; this would only make the attribution exact instead of inferred.
