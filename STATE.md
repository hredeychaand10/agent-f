# STATE

The agent updates this file at the end of every task. Keep it under 60 lines.

## Tasks
| Task | Name | Status |
|---|---|---|
| S0 | Spike: verify SDK calls | done |
| M0 | Foundation | done |
| M1 | Contracts and auth | done |
| M2 | Event pipeline | done |
| M3 | Commands and tasks | done |
| M4 | Dashboard | done |
| M5 | Claude Code adapter and runner | todo |
| M6 | Approvals and policy | todo |
| M7 | OpenCode adapter | todo |
| M8 | MCP gateway | todo |
| M9 | Voice | todo |
| M10 | Hardening and release acceptance | todo |

## Current
 M4 done (M3, M2, M1 done)

## Checkpoint
M2 connector, event queue, WebSocket routes, presence, retention, and load emitter implemented; review fixes applied and `scripts/verify` passes with local PostgreSQL. The remaining 20-producer load acceptance is for M10.

M3 commands and tasks implemented: REST POST /agents/{id}/tasks, /messages, /interrupt (operator role; 409 offline + agent_busy); command delivery over connector socket with at-least-once semantics, 10s ack timeout (agenthub_command_ack_seconds metric), adapter dedups repeated commandIds (last 1,000); task lifecycle driven by events (queued/running/succeeded/failed/cancelled; interrupt-before-start => cancelled); test-only EchoAdapter in packages/connector/test (never imported from src); integration tests cover start/message/interrupt/busy/offline/ack-timeout/repeated-command/audit. scripts/verify PASS.

M4 dashboard implemented with React/Vite/Tailwind, fleet, live event detail, command controls, and admin agents/credentials/policies/audit screens. `scripts/verify` passes with PostgreSQL configured. Live hub `/healthz` and `/readyz` pass, login works for the admin account, Fleet and Admin render, agent creation and credential creation work, policies and audit load, and the 360 px Fleet view has no horizontal overflow. Review fixes add audit actor attribution, duplicate-name `409` handling, unknown-agent `404` handling, and the specified Caddy assets. Real EchoAdapter command delivery and 30-second network-cut acceptance remain for M10 acceptance; Docker runtime is deferred.

## Decisions
- M4 adds lucide-react for accessible, recognizable dashboard control icons.
- Docker is deferred. Local PostgreSQL is used (DATABASE_URL and TEST_DATABASE_URL in .env, see docs/LOCAL.md). Compose and Docker files stay unchanged until M10.
- OpenCode adapter (M7) should spawn `opencode serve` and connect via `@opencode/client` (network client), not `@opencode/sdk` in-process, matching spec 10.3's start-serve→poll-health→connect flow.
- Auth for OpenCode 2.x is Basic `opencode:${OPENCODE_PASSWORD}`; health endpoint is `/api/info`; interrupt uses `session.interrupt` (not `session.abort`).
- M1 changed: shared zod schemas + fixtures for AgentEvent, Command/CommandResult, dashboard/connector frames, problem+json (18 contract tests).
- M1 changed: hub auth — argon2id (64 MiB, 3 passes, 1 lane), TOTP AES-256-GCM, __Host-ah_session cookie (30m idle / 12h absolute), X-CSRF-Token, lockout after 5 failures in 15 min.
- M1 changed: REST auth, /me, agents CRUD, credentials (ahc_/ahm_, SHA-256 hash, shown once, 90 days), roles; audit rows; CLI create-admin prints TOTP URI.

## Spec deviations
- OpenCode adapter (spec 10.3): spec 10.3 was written against an older SDK (`@opencode-ai/sdk`, `createOpencodeClient`, Bearer password, `/api/health`, `session.abort`). The installed OpenCode is 2.x (CLI 2.4.4; `@opencode/sdk` 2.5.1 / `@opencode/client` 2.5.1). Verified against a real `OPENCODE_PASSWORD=spike-pass opencode serve --hostname 127.0.0.1 --port 41000`:
  - Auth is Basic auth `opencode:${OPENCODE_PASSWORD}`, not Bearer token in `Authorization`. Env var is `OPENCODE_PASSWORD` (generated and printed if unset), not `OPENCODE_SERVER_PASSWORD`.
  - Health/liveness endpoint is `GET /api/info` (returns JSON `{version,pid,capabilities}`), not `/api/health`. `/api/health` returns the SPA HTML / 401.
  - `session.create({location:{directory}})` returns HTTP 500 (spec lists `cwd` as an option). `session.create({})` works.
  - `session.prompt({sessionID,text})` works. `session.interrupt({sessionID})` works (spec says `session.abort` — method does not exist).
  - `event.subscribe({types})` exists but times out: no events flow without an active agent/model (no API key configured), so execution/permission events could not be observed live.
  - `permission.reply({sessionID,requestID,decision})` exists but `requestID` must start with "per"; a real permission request requires a tool call, which needs a model/API key.
  - Event types available (from SDK types, not observed live): `session.idle`, `session.execution.started`, `permission.asked`, `permission.replied`, `session.text.started/delta/ended`.
  - Adapter should SPAWN `opencode serve` (spec 10.3 start() starts the child process) and connect via `@opencode/client` network client; `@opencode/sdk` in-process is an alternative but does not match the start-serve→poll-health→connect flow.
  - Exact spec text changes:
    - 10.3 item 1: `OPENCODE_SERVER_PASSWORD` → `OPENCODE_PASSWORD` (generated and printed if unset).
    - 10.3 item 2: health endpoint `/api/health` → `/api/info`; poll until it returns JSON `{version,...}`.
    - 10.3 item 3: "sends the server password in the `Authorization` header" → "uses Basic auth with username `opencode` and the server password".
    - 10.3 item 4: `session.create` options `cwd` → `location.directory`; note that passing `location.directory` returns 500 against serve 2.4.4, so the adapter must omit it or handle the error.
    - 10.3 item 5: `event.subscribe()` — add that events require a configured model/API key; add `session.interrupt` (not `session.abort`) for interrupt.
    - 10.3 item 6: permission response call → `permission.reply({sessionID,requestID,decision})`, `requestID` prefixed with "per".
    - 10.3 item 7: `interrupt()` calls `session.abort` → `interrupt()` calls `session.interrupt()`.
- Spec 14.5 (runner): `EXTRA_NPM: opencode-ai` — the `opencode` binary is provided by `@opencode/cli`; verify whether `opencode-ai` installs the CLI or whether this should be `@opencode/cli`.
- Spec 14.6: "The runner image pins one version of the `opencode` CLI." → add the pinned version (observed 2.4.4) so contract tests run against a fixed version.
- Spec 17.1 (integration): "one real OpenCode agent" → document that the OpenCode agent connects via Basic auth `opencode:${OPENCODE_PASSWORD}` to `opencode serve` on a free port 41000-41999, health checked at `/api/info`.
- M1: allowed PORT/METRICS_PORT = 0 (ephemeral test ports) though schema default is min 1; session store is in-memory for M1 (persist in later milestone).
- M2 (7.1/9.2/11.3): add HubOfflineEvent with source `hub` and `agentSeq: null`; dashboard events accept it; producer sequencing remains unchanged.

## Blocked
Docker runtime is deferred. Full Playwright acceptance with a live EchoAdapter, 30-second network-cut recovery, and axe-core results remain unverified. The remaining 20-producer load acceptance is for M10.