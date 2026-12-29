# Agent Board

Agent Board is a live board for coding agent sessions. It collects session events from Claude Code and Codex running on several machines. It shows how many agents are working and where, what each one does, how long its current run has lasted, and who is waiting for what. Agents can query the same state through MCP tools.

## What it does

- Collects hook events from Claude Code and Codex through one small sender per machine.
- Stores live session state in one Cloudflare Durable Object.
- Pushes changes to an open board page over WebSocket.
- Counts distinct working agents: working sessions plus their working subagents. Monitors, shells and other background tasks are listed but never counted.
- Shows two separate times for each agent: time since its current run started, and time since it last moved.
- Groups worktrees of one repository into one project, and nests subagents and launched sessions under their parent.
- Keeps finished runs as history, with a timeline by project and a list per session.
- Shows the pull request and CI state of a session's branch when `gh` reporting is turned on.
- Marks what it cannot confirm: offline machines, silent runs, guessed projects, and runs without a reported end. The rules are in `docs/live-board.md` (Japanese).
- Shows the job queue of each machine apart from the agents: running and waiting builds and tests, reserved and free slots, why a job waits, and wait statistics. Off by default.
- Lists T3 Code threads and sends them instructions through the `t3 thread` command. Off by default.
- Answers agent queries through read only MCP tools.
- Carries operator messages to sessions, store and forward. A message posted on the board rides the machine daemon's next heartbeat, runs as one resume turn only when the session is idle or ended, and the reply lands back in the session thread. Every delivery state change is audit logged in the Durable Object. A separate thread addresses the operator's own assistant, served by a token authenticated inbox API.
- Keeps working after a network outage. The sender spools events on disk and the daemon replays them. The server deduplicates by event id.

## What it does not do

- It does not start or stop sessions, and it never interrupts a running turn. Dialogue delivery waits until a session is idle or ended.
- It does not assign tasks on its own. It only carries messages the operator writes.
- It does not read or upload transcripts.
- It does not guarantee capture. Hooks are best effort and a user can disable them.
- It is not a trace or cost analytics platform.

## Architecture

```text
Each machine                          Cloudflare
+-----------------------+             +-------------------------------+
| Claude Code hooks     |             | One Worker                    |
| Codex hooks           |  HTTPS      |  POST /api/ingest             |
|        |              +-----------> |  GET  /api/sessions           |
| hook shim appends to  |  per        |  GET  /api/sessions/:id       |
| a spool file          |  machine    |  WS   /api/stream             |
|        |              |  token    |  POST /mcp                    |
| daemon flushes spool  +-----------> |        |                      |
| daemon sends heartbeat|             | Board Durable Object          |
+-----------------------+             |  SQLite live store            |
                                      |  monotonic board sequence     |
People open the board page            +-------------------------------+
Agents query the MCP endpoint
```

State has five dimensions. Lifecycle is active, ended, or failed. Activity is running, idle, or unknown. Attention is a flag for needs approval, needs input, or elicitation, with the event that set it. Actors are the parent session and its subagents. A run is one turn, from a prompt to its Stop.

## Quickstart on your own Cloudflare account

You need a Cloudflare account, Node 22 or later, and `just`.

1. Clone this repo and run `npm install`.
2. Replace every `REPLACE_ME` placeholder in `wrangler.toml` with your own values in your private deployment copy. The committed file carries placeholders only.
3. Create the board with `npx wrangler deploy` after `npx wrangler login`, or use the deploy workflow described in `docs/deployment.md`.
4. Put a Cloudflare Access application in front of the board hostname. Keep the hostname out of public material.
5. Add one ingest token per machine. The Worker stores a hash only. See `SECURITY.md` for issue and rotation steps.
6. Add one MCP bearer token for agent clients.
7. On each machine, create `~/.agent-board/config.json` from `config.example.json`. Put the machine token in `~/.agent-board/token` with mode 600. The config file holds no token.
8. Install the hook snippets below and run `just doctor` on that machine.

## Hook setup

Claude Code reads `~/.claude/settings.json`. Add a command hook for each event that runs the installed shim.

```json
{
  "hooks": {
    "SessionStart": [{ "hooks": [{ "type": "command", "command": "~/.agent-board/bin/send" }] }],
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "~/.agent-board/bin/send" }] }],
    "PreToolUse": [{ "hooks": [{ "type": "command", "command": "~/.agent-board/bin/send" }] }],
    "PostToolUse": [{ "hooks": [{ "type": "command", "command": "~/.agent-board/bin/send" }] }],
    "PostToolUseFailure": [{ "hooks": [{ "type": "command", "command": "~/.agent-board/bin/send" }] }],
    "PermissionRequest": [{ "hooks": [{ "type": "command", "command": "~/.agent-board/bin/send" }] }],
    "Notification": [{ "hooks": [{ "type": "command", "command": "~/.agent-board/bin/send" }] }],
    "SubagentStart": [{ "hooks": [{ "type": "command", "command": "~/.agent-board/bin/send" }] }],
    "SubagentStop": [{ "hooks": [{ "type": "command", "command": "~/.agent-board/bin/send" }] }],
    "Interrupt": [{ "hooks": [{ "type": "command", "command": "~/.agent-board/bin/send" }] }],
    "Stop": [{ "hooks": [{ "type": "command", "command": "~/.agent-board/bin/send" }] }],
    "StopFailure": [{ "hooks": [{ "type": "command", "command": "~/.agent-board/bin/send" }] }],
    "SessionEnd": [{ "hooks": [{ "type": "command", "command": "~/.agent-board/bin/send" }] }]
  }
}
```

Codex reads `~/.codex/hooks.json` with the same shim command. It has no `Notification`, `StopFailure` or `PostToolUseFailure` event. Codex asks for a trust review of new or changed hooks. Review the shim once and keep the command string stable. Templates live in `docs/hooks/claude-settings.example.json` and `docs/hooks/codex-hooks.example.json`.

Machines with older senders keep working. They do not report the repository, branch, model, T3 Code thread or launching session, so the board guesses the project from the folder name and says so.

### Pull requests and CI

Set `"github_enabled": true` in `~/.agent-board/config.json` to let the daemon run `gh pr list` for the branches of recently active sessions. It uses the `gh` login of that machine, asks at most once every two minutes, and is off by default. Pull request titles are then stored on the board.

### Job queues

Add the queues the daemon may read to `~/.agent-board/config.json`:

```json
{ "queues": [{ "adapter": "goccha-places" }] }
```

`goccha-places` reads the ticket files of `tools/places.py` in goccha-v2. It only reads: it takes no lock and removes nothing. Slots are reservations, not CPU use. A job leaves the machine as a label from a fixed list, such as `cargo test`, never as a command line.

### T3 Code

Set `"t3_enabled": true` on a machine that runs T3 Code. The board then lists the threads of recently active projects and of the paths in `"t3_projects"`, and can send instructions or start a thread. A busy thread gets the message as its next turn. Nothing is interrupted. A thread that waits for an answer gets no message: open it in T3 Code to answer.

The board shows the reply of the run it started, for up to 12 hours. A message is handed to T3 Code once and never resent on its own.

Anyone who can open the board can then instruct agents on that machine. Keep the board behind Cloudflare Access.

The shim appends one line to a spool file and exits. A daemon flushes the spool and sends a heartbeat. Run the daemon under launchd, systemd, or a Windows service on each machine.

## MCP usage

Point an MCP client at the board endpoint with its own bearer token.

```text
POST https://REPLACE_ME.example.com/mcp
Authorization: Bearer REPLACE_ME
```

Tools are read only.

- `get_board_summary` returns the working agent counts per machine and project, and who waits for what.
- `list_sessions` returns current session rows. It accepts optional machine, project and state filters.
- `list_runs` returns finished runs, newest first.
- `get_machine_queues` returns job queues with wait statistics and coverage.
- `list_t3_threads` returns the T3 Code threads the machines report.
- `get_session` returns one session by id, with its subagent rollup.
- `get_recent_events` returns recent events for one session, newest last.

## Security model

Three auth planes stay separate.

- People reach the board page and the read API through Cloudflare Access.
- Machines send events with a per machine token. The Worker stores a hash and derives the machine from the token. A leaked token can only forge its own machine. Each token can be revoked on its own.
- Agents query MCP with a separate bearer token checked in the Worker.

Secrets never enter this repo. `just check` runs secretlint over the whole tree and a canary test that proves a planted dummy secret fails the check. See `SECURITY.md`.

## Privacy

What leaves a machine:

- The event name, the session and subagent ids, the turn id, the agent kind, the model name, and the full working directory path from each hook payload.
- The repository name, the `owner/name` and host of its origin remote without credentials, the branch, and whether the checkout is a worktree.
- Three identifiers from environment variables, when present: `T3CODE_THREAD_ID`, and the session id a CLI inherits from the session that launched it (`CLAUDE_CODE_SESSION_ID` or `CODEX_THREAD_ID`).
- The type and number of background tasks. Their commands and descriptions do not leave the machine.
- With `queues` only: lane sizes, and per job its label, slots, times and checkout folder name.
- With `t3_enabled` only: thread titles, states, models, links, folders and project names, and the replies to instructions sent from the board.
- With `github_enabled` only: number, title, state, review and check counts of the pull request of an active branch.
- The first prompt, truncated, used as the session title.
- Each later prompt and the last assistant message, truncated to the limit in `src/shared/limits.ts`.
- Tool names and tool pulse counts. Tool arguments and tool results do not leave the machine.
- A heartbeat with the machine id, the sender version, and the spool depth.

What never leaves a machine:

- Transcripts.
- File contents.
- Tool arguments and tool results.
- Tokens, other than the machine token sent in a request header to the board endpoint itself.
- Any other environment variable.

Stored data sits in the hub behind Cloudflare Access. It never enters this public repo. Retention defaults are 7 days for events and 30 days for ended sessions. Both values are configurable in `wrangler.toml`.

## Limitations

- Hook capture is best effort. A CLI update, a disabled hook, or a killed process can drop an event.
- Subagents reuse the parent session id. The board separates them only when an event carries an agent id.
- Only Claude Code and Codex report through hooks. Other agents, such as Gemini or Antigravity, appear only as T3 Code threads.
- `t3 thread list` leaves out threads that another thread delegated.
- Job history starts when the daemon starts to watch. Jobs that begin and end between two looks are missed.
- The time since a run started is not working time. It includes waits and silent periods.
- The Windows Codex app may not fire file based hooks. This repo ships an isolated transcript watcher interface for that case. See `docs/deployment.md`.
- Machine clocks can skew. The server receive time is the ordering truth.
- The board shows the last known state. A silent machine may be offline or may have a broken sender. The heartbeat row separates those cases, and a stale heartbeat marks the machine offline.

## Performance and cost

Cost stays bounded by design. The spool has byte, file count, and per file caps. The daemon coalesces tool pulses over a 3 second window and sends batches of up to 50 events. The Durable Object writes a session row once per changed session per batch, throttles last seen writes to one per 30 seconds, and keeps at most 200 events per session and 10,000 events in total. WebSocket updates go out only for changed rows. Heartbeats run every 60 seconds and write at most once per 30 seconds per machine. Retries back off up to a 30 second cap and dead letter after 5 attempts. Every cap lives in `src/shared/perf.ts`. The full budget table and cost model are in `docs/performance.md`. Run `just perf` for the measured local proof.

## Development

- `just check` runs format check, lint, typecheck, knip, ast-grep with rule tests, secretlint with its canary, and unit tests.
- `just demo` opens a local board with synthetic live agents at `http://127.0.0.1:8799`. It needs no account and never touches `~/.agent-board`.
- `just e2e` runs the Worker locally and drives it with the real sender and daemon using synthesized fixtures.
- `just doctor` reports hook presence, spool depth, sender version, last successful post, and config location on one machine.

## Roadmap

- Per machine rollout guides for macOS and Windows services.
- Optional reconciliation against local session listings.
- Machine resource usage and jobs outside pull request checks.
- Alerts after the attention flag has a proven track record.

## License

MIT. See `LICENSE`.
