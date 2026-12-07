# Cache

The cache is derived data: it holds what ProjectPulse extracted from Claude Code transcripts and handoff files, so that later refreshes read only what changed. It is plain JSON, written atomically, safe to delete while the transcripts still exist.

## Layout on disk

Under `<data dir>/cache/` (the data directory is resolved as described in [`CONFIGURATION.md`](CONFIGURATION.md)):

```
cache/
  manifest.json         schema version, timestamps, counts, per-file cursors, partition list and hashes
  usage/YYYY-MM.json    de-duplicated usage events of one month (usage/unknown.json for events without a valid timestamp)
  sessions.json         per-file session metadata and handoff-write evidence
  handoffs.json         per project root: fingerprint, handoffs, activities
  errors.json           collection errors (file, byte offset, reason; never content)
  lock                  cross-process lock file (pid, token, heartbeat)
```

Outside `cache/`, the data directory also holds `server.json` while a server runs and the optional `pricing.override.json`.

Every partition file carries `schemaVersion` (currently `1`). The manifest contains:

- `schemaVersion`, `createdAt`, `updatedAt`, `pricingVersion`, `ttlSeconds`;
- `lastRefresh` (`startedAt`, `finishedAt`, `status` `ok` or `partial`, `records`, `errors`) and `counts` (events, sessions, handoffs, activities, projects);
- `files`: one entry per transcript file, keyed by the first 16 hex characters of the SHA-1 of its path, with `path`, `kind` (`session` or `subagent`), `sessionId`, `agentId`, optional `subagentType`, `size`, `mtimeMs`, `offset`, `headHash` and `status` (`ok`, `missing`, `truncated` or `corrupt`);
- `partitions` (`usage`: the list of months, `other`: `sessions`, `handoffs`, `errors`) and `partitionHashes`.

Costs are not stored; see [`PRICING.md`](PRICING.md).

## Writing: partitions first, manifest last

1. Only **dirty** partitions are serialized (those touched by the refresh); for a rebuild, all of them. A partition whose serialized hash equals what is already on disk is not rewritten.
2. Each file is written with `writeFileAtomic`: a temporary file in the same directory (`<name>.<pid>.<random>.tmp`), `fsync`, then `rename` over the target. On Windows, transient `EPERM`/`EBUSY`/`EACCES` errors from antivirus or indexers are retried (up to 8 times with a growing delay). On failure the temporary file is removed and the previous content stays.
3. The **manifest is written last**. Until then readers still see the old manifest, which refers to the old partition hashes.
4. After a successful commit, usage partitions no longer listed and leftover `*.tmp` files are removed (best effort).

## Partition integrity hashes

The manifest stores the SHA-1 of the exact text of every partition. On load, each partition is read, hashed and compared. A missing file, a hash mismatch, invalid JSON or a different `schemaVersion` makes the **whole cache read as empty** instead of mixing generations, and the next refresh rebuilds it. Reasons are `missing` (no manifest), `corrupt` (manifest unreadable), `schema` and `partition`. A reader that hits `corrupt` or `partition` retries up to three times with short pauses (40, 80, 120 ms), because a writer may be mid-commit.

The manifest alone can be read cheaply (`peekManifest`) to serve `/api/status` without loading the partitions.

## Incremental reading

For each transcript the manifest keeps a cursor, and the provider decides per refresh:

- **offset**: bytes consumed up to the last complete newline. An unterminated final line is not consumed; it is picked up on the next cycle, once the writer finishes it.
- **head hash**: SHA-1 of the first 4096 bytes (or of the whole file when smaller). It detects a file that was replaced or rewritten.
- **unchanged**: the file size equals the stored offset and the head hash matches; nothing is read.
- **grown**: size is larger than the offset and the head hash matches; only `[offset, size)` is read.
- **truncated**: size is smaller than the offset, or the head hash differs; every event, metadata item, evidence record and error derived from that file is dropped and the file is re-read from byte 0.
- **missing**: the file is gone; by default (`keepMissing: true`) its status becomes `missing` and its cached events stay.

Handoff roots use a different mechanism: a fingerprint of file names, modification times and sizes of the `*.md` files in `docs/handoffs`. A root is re-parsed only when its fingerprint changes.

## TTL and cache states

`ttlSeconds` (default 60) is the freshness window. `Engine.status().cache` is one of:

| State | Meaning |
|---|---|
| `empty` | No usable manifest (first run, unreadable or invalid cache). |
| `fresh` | Last successful update is within the TTL. |
| `stale` | Older than the TTL; the next data request triggers a background refresh. |
| `refreshing` | A refresh is running in this process, or another process holds a live lock. |

Data routes (`/api/projects`, `/api/timeline`, `/api/usage`, `/api/stats`, `/api/filters`, `/api/handoff/:id`) call a non-blocking freshness check and answer from the current cache immediately; the response header `X-ProjectPulse-Cache` carries the state. A refresh also runs on `POST /api/refresh` and from the CLI.

## Lock and concurrency

- The lock is a file created exclusively (`wx`) holding pid, a random token, `startedAt` and a heartbeat that the owner refreshes every `max(200 ms, ttl/4)` (the lock TTL is `max(ttlSeconds, 5 s)`).
- A lock is **stale** when its owner pid is dead or its heartbeat is older than twice the lock TTL. A stale lock is taken over, but only if it is still the same lock that was inspected.
- An unreadable lock file is judged by its modification time so a half-written lock is not stolen at once.
- The lock is released on completion and on process exit.
- Several dashboards or CLI runs therefore share one refresher. Callers that may wait poll for up to 120 s; a caller that waited and finds a newer cache returns without refreshing. Within one process, concurrent refresh calls are coalesced.
- Readers never take the lock.

## Rebuild

`node src/cli.mjs rebuild` and `POST /api/rebuild` start from an empty state, reprocess every transcript that exists and rewrite all partitions under the same lock. They never delete the old cache before the new one is ready. **Rebuild discards cached history for transcripts that no longer exist**, so it cannot recover usage older than Claude Code's retention (see [`DATA-SOURCES.md`](DATA-SOURCES.md)).

## Failure behaviour

- A refresh that throws leaves the previous valid cache on disk and in memory untouched. `status().refresh` shows `{ state: 'failed', error }` with a sanitized message (no paths, no quoted fragments).
- A file that fails to scan makes the run `partial` and is recorded as `scan_failed`; the other files are committed.
- A crash between partition writes and the manifest write is detected on the next load by the hash check, and the cache is rebuilt.
- Stored collection errors are capped at 1000; a total counter keeps counting.

## Size and memory

Measured on the maintainer's machine with `scripts/engine-real.mjs` (read-only over the real Claude Code directory, temporary data directory, aggregates only), on 2026-12-07, Node on Windows 11:

| Measure | Value |
|---|---|
| Transcript files | 1,913 (about 10.0 GB read; 10,258 MB) |
| Unique usage events after de-duplication | 125,600 |
| Cold refresh (empty cache) | about 16 s |
| Warm refresh (nothing changed) | about 1.1 s, 0.0 MB read |
| Dataset load from cache in a new process | about 1.7 s |
| Cache size on disk | 79.5 MB |
| Peak resident memory of the measuring process | about 858 MB |

Figures vary with disk, antivirus and data volume. The cache grows with the number of de-duplicated events and handoff text, not with the transcript size. Memory is dominated by the in-memory event list and handoff data (the whole dataset is held in memory).

## When SQLite would be reconsidered

JSON was chosen to keep zero runtime dependencies and no native binaries (`node:sqlite` was experimental in Node 20 and `better-sqlite3` needs a per-platform binary). The planned triggers to reassess are a cache above about 200 MB, or queries above about 300 ms on a large dataset. The measured cache (79.5 MB) is below the size trigger. A query benchmark exists (`tests/stats/perf.test.mjs`, 150,000 generated events). Persistence is isolated behind `CacheStore`, so a replacement would be local to `src/cache/` and `Engine`.
