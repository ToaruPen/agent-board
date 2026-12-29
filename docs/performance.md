# Performance and cost model

This project treats cost as a bounded systems problem. Every hot path has a numeric cap. The caps live in one module, `src/shared/perf.ts`. The sender and the Worker import the same values. A unit test asserts that both sides agree.

## Budget table

| Surface | Cap | Value |
| --- | --- | ---: |
| Spool total size | `spoolMaxBytes` | 10,485,760 bytes |
| Spool files | `spoolMaxFiles` | 128 files |
| One spool file | `spoolMaxFileBytes` | 1,048,576 bytes |
| Tool coalescing window | `toolCoalesceMs` | 3,000 ms |
| Daemon poll floor | `daemonPollMs` | 1,000 ms |
| Events per ingest request | `ingestMaxEvents` | 50 |
| Ingest request size | `ingestMaxBytes` | 131,072 bytes |
| Daemon batch events | `daemonBatchMaxEvents` | 50 |
| Daemon batch size | `daemonBatchMaxBytes` | 120,000 bytes |
| Events per session in the Durable Object | `eventsPerSessionCap` | 200 |
| Events in total | `eventsGlobalCap` | 10,000 |
| Session rows in total | `sessionsGlobalCap` | 1,000 |
| Ended sessions in board snapshot | `boardEndedCap` | 100 |
| Runs per session | `runsPerSessionCap` | 50 |
| Runs in total | `runsGlobalCap` | 5,000 |
| Runs read API default / max limit | `runsDefaultLimit` / `runsMaxLimit` | 200 / 500 |
| Pull request rows in total | `pullsGlobalCap` | 200 |
| GitHub PR poll interval | `githubPollIntervalMs` | 120,000 ms |
| GitHub PR poll timeout | `githubExecTimeoutMs` | 10,000 ms |
| GitHub PR targets per poll | `githubMaxTargets` | 10 |
| Queue poll cadence (active / idle) | `queueActivePollMs` / `queueIdlePollMs` | 2,000 ms / 10,000 ms |
| Queue keepalive interval | `queueKeepaliveMs` | 60,000 ms |
| Queue snapshot job cap | `queueSnapshotJobCap` | 100 |
| Queue job history global cap | `queueJobsGlobalCap` | 50,000 |
| Queue sources global cap | `queueSourcesGlobalCap` | 100 |
| T3 poll interval | `t3PollIntervalMs` | 60,000 ms |
| T3 project / thread / show / source caps | `t3MaxProjects` / `t3MaxThreadsPerMachine` / `t3MaxShowsPerPoll` / `t3SourcesGlobalCap` | 20 / 200 / 15 / 100 |
| Last seen session write throttle | `lastSeenWriteThrottleMs` | 30,000 ms |
| Heartbeat interval | `heartbeatIntervalMs` | 60,000 ms |
| Heartbeat write throttle | `heartbeatWriteThrottleMs` | 30,000 ms |
| Retry attempts | `retryMaxAttempts` | 5 |
| Retry base delay | `retryBaseMs` | 1,000 ms |
| Retry delay cap | `retryMaxMs` | 30,000 ms |
| Retry jitter cap | `retryJitterMs` | 250 ms |
| Event retention | `eventRetentionDays` | 7 days |
| Ended session retention | `sessionRetentionDays` | 30 days |
| Read API page size | `readMaxLimit` | 100 |
| MCP page size | `mcpMaxLimit` | 100 |
| Recent events page size | `recentEventsMaxLimit` | 200 |
| Dialogue command execution cap | `dialogueExecTimeoutMs` | 900,000 ms |
| Dialogue command expiry | `dialogueExpiryMs` | 86,400,000 ms |
| Dialogue held re-offer fallback | `dialogueHeldRetryMs` | 300,000 ms |
| Dialogue message size | `dialogueMessageMaxChars` | 2,000 chars |
| Dialogue result request size | `dialogueResultMaxBytes` | 65,536 bytes |
| Dialogue messages kept per thread | `dialogueThreadCap` | 100 |

## Write rules

- The daemon coalesces tool pulses by session and actor. One merged event carries the latest tool name and the summed pulse count.
- The daemon sends many events in one request. It never sends one request per tool pulse.
- State changing events flush pending tool pulses first and then flush at once.
- The Durable Object writes a session row once per changed session per ingest batch.
- A session row does not change only because time passed. A last seen update writes at most once per 30 seconds per session.
- WebSocket messages go out only for changed session rows, machine online/offline or spool empty/non-empty transitions, changed pulls/queues/T3 reports, and compact `{ "type": "observed" }` freshness updates when a queue or T3 report advances only its observation time (without carrying jobs, threads, or consuming `board_seq`). A machine row is pushed when its heartbeat recency crosses 120 seconds (detected on heartbeat and ingest traffic and by a Durable Object alarm), when its enabled features change, or when its spool crosses between empty and non-empty (including during the 30-second heartbeat write throttle). There is no per heartbeat broadcast and no periodic full board broadcast.
- The board page opens one WebSocket. It refetches only after a sequence gap. Its one second timer updates elapsed text in the page and makes no network request.
- MCP and read API calls use bounded limits. Session reads use the session primary key. Session lists use the machine and time index.
- Retention pruning deletes rows across all lifecycles by age (and prunes runs, queue sources/jobs/coverage, T3 sources/threads, and terminal dialogue messages on the same 30-day session retention schedule). It does not hide rows or fake `"ended"`. Pending dialogue deadlines (expiry and running timeouts) are also swept from the Durable Object alarm and retention prune without requiring a machine heartbeat.
- Cap enforcement uses SQLite `AFTER INSERT` / `AFTER DELETE` triggers on `events`, `runs`, `sessions`, and `queue_jobs` that maintain counts in `meta` and `session_stats`, paired with indexed ascending range deletes (`ORDER BY ... ASC LIMIT excess`) instead of `COUNT(*)` and `NOT IN` table scans. Because triggers live in SQLite, writes or deletes from an older Worker during a rollback keep the counts accurate too, and a normal Durable Object wake reads 1 row (`counter_triggers_v1`). At full caps (10,000 events, 5,000 runs, 1,000 sessions), ingest work scales with the batch size (`O(excess)`) rather than the table size (`O(N)`).
- Queue wait statistics aggregate directly over the covering index `queue_jobs_stats (sort_at, machine_id, source_id, lane, outcome, wait_ms)` for the exact `[from, to]` window (no hourly rounding or rollup double-counting). Rows are retained for 30 days up to a hard cap of 50,000 (`truncated_before` is reported when the cap evicts rows inside a requested window), and large queries (`>= 1,000` rows) are cached for 10 seconds (invalidated on queue writes or prune).
- T3 thread diffing compares the sender's raw timestamps so network latency jitter does not trigger spurious `t3_threads` writes, POSTs whose `sent_at` differs from receive time by more than 24 hours are acknowledged and dropped, and per-machine clock alignment tracks the smallest `received_at - sent_at` in a 10-minute window alongside the daemon's `(stream, seq, sent_at)` sequence (persisting `machine_clocks` on >=500 ms changes, 5-minute window rotations, stream changes, or clock step-backs rather than per heartbeat).
- The WebSocket snapshot carries every active session (bounded by `sessionsGlobalCap`) plus the newest 100 ended sessions (`boardEndedCap`). Live updates broadcast only the `N` sessions changed in a batch (`N x C` WebSocket messages).
- The default logger level is warn. Tool pulses do not log per event.

## Cost model

These are estimates. They are derived from the caps in this repo. They are not a Cloudflare invoice forecast. Cloudflare prices and free allowances change, so the model counts operations instead of money.

Definitions for one session hour:

- `S` is the number of state changing events.
- `T` is the number of raw tool pulses.
- `W` is the active seconds in the hour.
- `C` is the number of connected board pages.
- Coalesced tool batches are at most `ceil(W / 3)` for a continuously active session, because the coalescing window is 3 seconds. A state changing event can flush a pending batch early, so a safer upper bound is `ceil(W / 3) + S`.

### Normal session

Assume 10 turns, 120 tool pulses, 900 active seconds, and 30 state changing events in one hour.

Without coalescing:

- Ingest requests if a naive sender posted each event: `120 + 30 = 150`.
- Session writes if each event wrote a row: up to 150.
- Stored events: 150.
- WebSocket messages: up to `150 x C`.

With this design:

- Tool batches: at most `ceil(900 / 3) + 30 = 330`, but the actual batch count cannot exceed the number of tool pulses. The tighter bound is `min(120, 330) = 120`. In practice pulses cluster inside tool runs, so a 3 second window usually merges several pulses. The measured local flood test is the evidence for the implemented path, not this arithmetic.
- Ingest requests: at most one request per batch of merged tool events plus state events, chunked at 50 events. For 30 state events and up to 120 merged tool events, the request bound is `ceil(150 / 50) = 3` if all events are ready in one flush, and at most 150 requests in the worst timing case where every event arrives alone. The design target is the clustered case. The flood test proves the clustered bound.
- Session writes: one per changed session per batch. A batch that contains one session writes that session once.
- Stored events: one per merged tool event plus one per state event. The per session ring caps this at 200.
- WebSocket messages: one per changed session row per batch, times `C`. No change means no message.

### Heavy tool call session

Assume 3,600 tool pulses in one hour, continuous activity, and 60 state changing events.

Without coalescing:

- Ingest requests in a naive per event sender: 3,660.
- Session writes: up to 3,660.
- Stored events before any cap: 3,660.
- WebSocket messages: up to `3,660 x C`.

With this design:

- Coalesced tool batches: at most `ceil(3600 / 3) + 60 = 1,260`. This is a reduction factor of about 2.9 against 3,660 events, before batching.
- Ingest requests: batches are chunked at 50 events, but timing still decides how many flushes occur. The flush count bound is the coalesced batch count plus state flushes, at most about 1,320 requests in the worst timing case. A burst that arrives inside one daemon cycle sends as one event after coalescing, as the flood test shows.
- Session writes: at most one per changed session per ingest request. The absolute worst case follows the request count. The normal clustered case is far lower.
- Stored events: capped at 200 for this session. Older events are deleted as new ones arrive.
- WebSocket messages: only changed rows. A merged pulse that changes the pulse count is a change. A repeated pulse with no state change and no count change is not broadcast. Machine rows are pushed only on online/offline transitions (heartbeat recency crossing 120 seconds), detected on heartbeat and ingest traffic and by a Durable Object alarm. There is no per heartbeat broadcast.

The honest summary is that coalescing bounds bursts and the ring bounds storage. Timing can still spread work across an hour. No design that reports live state can make a continuously changing session cost zero. This design keeps the cost proportional to visible changes, with a hard storage ceiling.

### Heartbeats

One machine sends at most one heartbeat per 60 seconds. That is 60 requests per machine hour. The server writes a machine row at most once per 30 seconds, and a 60 second interval means the normal case writes once per heartbeat. A fleet of 4 machines sends at most 240 heartbeat requests per hour in total.

### Dialogue

Dialogue adds no requests of its own on the delivery path. Pending commands ride the existing heartbeat response, so an idle board with no commands costs exactly what heartbeats already cost. A command that runs produces at most three small result posts (running, then one terminal state), plus one Durable Object write per state change and one audit row per state change. A held command is re-offered only when the session state changes or after the 300 second fallback, so a busy session does not cause a retry loop. Message storage is bounded by the per thread cap of 100, and terminal state messages are pruned with the ended session retention.

The real cost of a delivered command is not Cloudflare operations. It is one CLI resume turn on the target machine, billed to that machine's CLI account at whatever that turn consumes. That cost is the operator's reason for posting the message, and it is stated here plainly so nobody mistakes dialogue for a free channel.

## Measured proof

`npm run perf` runs the local proof. It fires 200 rapid tool pulses through the compiled hook and daemon into the local Worker. It reports hook latency percentiles, ingest request count, Durable Object session writes, event writes, broadcasts, `sqlRowsRead`, and spool and event window checks. `just check` also covers coalescing, batching, write on change, throttling, spool caps, event ring caps, run caps, 1,000-session snapshots, and bounded broadcasts in unit tests.

### Durable Object SQLite `rowsRead` at full caps (before vs after)

Measured in local `workerd` Durable Object SQLite (`SqlStorageCursor.rowsRead` via Miniflare) at full caps: 10,000 stored events (50 sessions x 200), 1,000 stored sessions (500 active, 500 ended), and 5,000 stored runs (100 sessions x 50).

Workload: 1 ingest batch of 10 events across 5 touched sessions closing 5 runs:

- Before (`COUNT(*)` x2 + `NOT IN` scan per session and globally + `OFFSET 5000` on runs): **148,615 rows read** per ingest batch.
- After (SQLite triggers maintaining `meta` + `session_stats` counters + indexed ascending range deletes): **306 rows read** per ingest batch (~485x reduction); normal Durable Object wake reads **1 row** (`counter_triggers_v1`).
- Single-event, single-session ingest at full caps after optimization: **27 rows read**.

### Queue statistics SQL aggregate `rowsRead` at 50,000 rows (`workerd`)

Measured in local `workerd` Durable Object SQLite (`SqlStorageCursor.rowsRead` via Miniflare) with 50,000 `queue_jobs` rows spread across 29 days using covering index `queue_jobs_stats (sort_at, machine_id, source_id, lane, outcome, wait_ms)`:

- 30-day window (`hours=720`, 50,000 matching rows): **100,002 rows read** (50,000 covering-index entries + 50,000 temp B-tree `GROUP BY` entries, 0 main-table reads), **28 ms** cold.
- Repeated 30-day query within the 10-second cache window: **0 rows read**, **<1 ms**.
- 24-hour window (`hours=24`, 862 matching rows out of 50,000): **1,726 rows read**.

### Snapshot and broadcast bounds at 1,000 sessions

Measured against `SqlBoardBackend` (`node:sqlite`) at 1,000 stored sessions:

- 500 active + 500 ended sessions -> board snapshot carries 600 rows (all 500 active + 100 newest ended), **494 KB**, **7.1 ms**.
- 1,000 active sessions -> board snapshot carries 1,000 rows, **766 KB**, **2.9 ms**.
- Changing `N = 3` sessions out of 1,000 with `C = 2` connected WebSockets emits exactly `3 x 2 = 6` broadcast messages.

### Hook latency and filesystem `RepoRef` cost

Measured with `dist/hook.bundle.mjs` on macOS (Node 25.7):

- Isolated filesystem `readRepoRef` on a linked Git worktree (no `git` subprocess): **p50 0.074 ms**, **p95 0.130 ms**.
- End-to-end bundled hook invocation without `cwd` vs with a Git worktree `cwd`: **p50 79.1 ms / p95 87.1 ms** vs **p50 78.4 ms / p95 84.7 ms** (within Node startup noise).

### Queue and T3 polling CPU costs

- `GocchaPlacesAdapter.read` with 10 live tickets (stat-cached readdir + stat, no `flock`): **0.087 ms CPU / poll** (0.078 ms wall), **0.0043% CPU** at 2 s active cadence (plus occasional `lsof` at most every 30 s on macOS for tickets >= 15 s old, or `/proc/locks` on Linux).
- `t3 thread list --json` and `t3 thread show --messages 1 --json` on macOS: **258.1 ms** and **229.7 ms** wall (~0.25 s CPU each), polled every 60 s across deduplicated projects with `show` bounded to `t3MaxShowsPerPoll = 15` (running/waiting/hook-linked/tracked-command threads only): ~0.4%–1.5% average CPU for typical 1–3 active projects.

Reference VM baseline (2026-11-15, 1.5 shared CPUs):

- 200 rapid tool pulses became 1 ingest request, 1 stored event, and 1 session write.
- A direct flood of 250 stored events for one session left the event window at exactly 200.
- Bundled hook latency was p50 91.3 ms and p95 108.2 ms (empty Node script p95 95.8 ms). The perf script asserts p95 under 150 ms.
