# AGENTS.md — Rp-plugin

Extension for the [Pi](https://github.com/earendil-works/pi) coding agent (`@j3pf/pi-rp`) and companion cross-platform desktop daemon (`rp-host`). Connects native Pi sessions and bridged external agents (Antigravity/AGY, Claude Code, Codex, OpenCode) to the RemotePi mobile app over a central relay or Direct Mode (`/rp serve`) with bidirectional `enc1` end-to-end sealing (ECDH P-256 + HKDF-SHA256 + AES-256-GCM).

## Tech Stack & Architecture

- **Runtime**: Node.js >= 22.19, TypeScript (`tsc -p tsconfig.build.json`), Vitest.
- **Target OS**: Linux (`systemd --user` with linger), macOS (`launchd`), Windows (Task Scheduler XML with `conhost.exe --headless`).

### Component Map

| Area | Modules | Responsibility |
|---|---|---|
| **`src/extension/`** | `index.ts`, `runtime.ts`, `connection.ts`, `commands.ts`, `config.ts`, `compat.ts`, `environment.ts`, `host-autostart.ts`, `forwarder.ts`, `snapshot.ts`, `status.ts`, `attachments.ts`, `inbound.ts` | Pi lifecycle hooks (including `session_shutdown` Direct Mode teardown), WS + HTTP long-poll transport (`agent.devices.update` live sync, `armDirectoryWait`, inbound E2E unsealing & fast `rejected` ack, `tryRecoverSealFailure`), `/rp` commands (`/rp pair` uploads machine `pubkey`), host UI detection (`gentle-desktop`, `gentle-server`, `terminal`), event forwarding, snapshots, inbound delivery (`delivery/`), and dialog/question mirroring (`prompts/`). |
| **`src/extension/` (v2 & telemetry)** | `direct.ts`, `pair.ts`, `sealing.ts`, `desktop-rpc.ts`, `gentle-control.ts`, `subagents.ts`, `todos.ts`, `comm.ts`, `osc7501.ts` | Direct Mode `/rp serve` bootstrap and v2 QR URI builder, bidirectional `enc1` sealing (`prompt.open` incl. questionnaire & `PromptContext` fields, `agent.hello.openPrompts`; inbound `user.message.text` & `prompt.answer` + `pendingAnswers`, fail-closed downgrade & `agent.control` / `agent.history.earlier` pinning latch) & device pin/re-pair state, Gentle Control Plane (`agent.control` owner-service bridge + `desktop-rpc/v1` via `/gentle:desktop` strictly gated by `pi.getCommands()` for Profiles v2 `get_profile_editor`/`save_profile` [stripping `confirmation`], jobs, secret-filtered session changes/diffs, subagent threads, background subagents policy, update status, `desktopRpcAvailable`, `modelRegistry` `list_models`/`set_model` + `thinkingLevelMap`, and honest `get_queue` `canEdit: false`), pre-compaction `buildEarlierHistoryEntries` over `getBranch()`, Gentle Shell Desktop/Server (`prewarm()` skip, `ui.editor` mirror, `gentle_ui` 64 KiB budget on both `tool_execution_update` and `tool_execution_end`, `gentle-agents` widget tracking), `SubagentTracker`, gentle-pi todo sync, `CommTracker` (Agent Mesh), and OSC 7501 terminal status emission. |
| **`src/host/` (core & tools)** | `main.ts`, `config.ts`, `connection.ts`, `manager.ts`, `runner.ts`, `service.ts`, `validate.ts`, `git.ts`, `quota.ts`, `files.ts`, `file-export.ts`, `memory.ts`, `workspaces.ts`, `agy-catalog.ts`, `gentle-shell-server.ts`, `terminal.ts`, `tunnel.ts` | `rp-host` CLI/daemon (`agy-statusline` tee + `disposeGentleServerHolds()` shutdown), relay `/ws/host` RPC dispatch, OS autostart, hardened `rexServer` sanitization (`sanitizeRexServer`), `gentle-shell-desktop`/`gentle-shell-server` launcher aliases, structural `buildLauncherArgs` (`continueLast`, AGY flags without shell injection), git diff/discard & `.rp-worktrees/` management, bundled `@j3pf/piquota` v0.17.0 polling (typed sparklines, burn rate, pace, spend, `resetCredits`, provenance, recommendation, `unlimited` windows), bounded file browser (`host.files.list`/`host.file.read`), 25 MiB file export (`host.file_export`, incl. strictly confined AGY Brain raster artifacts), Engram persistent memory browser (`host.memory.query`), AGY v1.6.4+ catalog & confined top-level Brain artifacts (`host.agy_catalog`, `host.agy_artifacts`, `compactAgyConversations`), Gentle Shell Desktop workspace discovery (`gsd workspace list --json` / `workspaces.json` with warm cache in `host.dirs`), `gentle-shell-server stdio` v0.1.39+ bridge (`hello` v1 handshake, `host.gentle_sessions` `list` preserving `closed: true` + `capabilities`, `wake`/`undo` via `attach`, wake-free redaction-gated `details`, `close_asleep`, TTL-bounded persistent `hold`, single-session `restart_if_idle` draining stale frames + `host.gentle_bots`), live terminal snapshot/input (`host.term.*`), and localhost dev-server HTTP tunnel (`host.tunnel.http.*`). |
| **`src/host/backends/`** | `types.ts`, `herdr.ts`, `rex.ts`, `tmux.ts`, `windows.ts`, `agy-acp.ts` | Session spawn/kill backends (`HerdrBackend`, `RexBackend`, tmux, Windows Terminal / console) plus opt-in `AgyAcpBackend` / `AgyAcpSession` (`agy acp --stdio` JSON-RPC 2.0, always enforcing `--dangerously-skip-permissions=false` and `shell: false`, full `enc1` sealing, `rename_session`/`compact_conversations`, and confined Brain `agent.history.earlier`). |
| **`src/host/bridge/` & transcripts** | `herdr-bridge.ts`, `agy-transcript.ts`, `claude-transcript.ts`, `codex-transcript.ts`, `bridge/multiplexer.ts`, `bridge/rex-adapter.ts`, `bridge/herdr-discovery.ts`, `bridge/transcript-reader.ts`, `bridge/earlier-history.ts`, `bridge/external-metadata.ts`, `bridge/agy-hooks.ts`, `bridge/agy-statusline.ts`, `bridge/agy-server-client.ts`, `bridge/claude-hooks.ts`, `bridge/gate-server.ts`, `bridge/agy-ask-question.ts`, `bridge/agy-normalize.ts`, `bridge/agy-paths.ts` | External agent bridging (`HerdrAdapter`, `RexAdapter` with OSC 7501 `rp:progress` & raw pre-`stripAnsi` OSC 9;4 propagation), bidirectional `enc1` sealing + `machine.key` pin reload in `BridgedAgentSession`, `AgentTranscriptReader` + stateless reverse-chunk `earlier-history.ts` pager (`off:<byteStart>:<eid>` anchored mid-line cursors, `findTranscriptOffsetBeforeTail`, `redactContent`, 180 KB cap) across AGY (`update_steps` todos, `ERROR_MESSAGE`, `schedule`, `swarm`/`run_workflow`), Claude Code, and Codex (plus OpenCode terminal fallback), AGY `statusLine` (`stack_with_default: true`) & loopback-only `AgyServerClient`, AGY & Claude Code `PreToolUse` (`gate.agyTools` + HMAC-signed `overwrite` editable approvals + `Stop`/`SessionStart` lifecycle hooks) over `AgyGateServer` IPC, and AGY `ask_question` mirroring. |
| **`src/host/serve/`** | `index.ts`, `relay.ts`, `supervisor.ts`, `tunnel.ts` | Direct Mode embedded `single-host` relay stack (`rp-host serve` / `/rp serve`): port reuse + `strictPort`, pinned-cert HTTPS `/healthz` probes, and supervised tunnel providers (`cloudflared`, `cloudflare-named`, `tailscale`, `tailscale-serve`, `lan`, `none`). |
| **`src/shared/`** | `protocol.ts`, `http.ts`, `platform.ts`, `util.ts`, `path-guard.ts`, `e2e/{directory,identity,seal}.ts`, `media-upload.ts` | Wire protocol v1/v2 types, proxy-aware HTTP/WS helpers, OS paths, bounded LRU/atomic-write utilities, path confinement & secret path denylist (`isInside`/`isBlockedSecretPath`), standalone P-256 `enc1` E2E sealing, and `AgentMediaUploader` (`agent_media` inline image uploads to `POST /v1/blobs`). |

## Sibling Repositories & Cross-Repo Contracts

- **Relay & Canonical Protocol ([`J3pf/Rp-relay`](https://github.com/J3pf/Rp-relay), sibling `../Rp-relay`)**: Canonical source for wire schemas and fixtures (`docs/PROTOCOLO.md`, `docs/PROTOCOLO-V2.md`, `packages/protocol/`). Keep `src/shared/protocol.ts` and `src/shared/e2e/` wire-compatible and regenerate/verify `test/fixtures/protocol/*.json` via `npm run fixtures` and `test/contract.test.ts`.
- **Mobile Client ([`J3pf/Rp-app`](https://github.com/J3pf/Rp-app), sibling `../Rp-app`)**: Android & iOS Compose Multiplatform app consuming agent streams, `enc1` sealed envelopes, `activeTask`, `gitDirty`, context usage (`contextTokens`/`contextWindow`/`contextPercent`), subagents, todos, Agent Mesh `CommEvent`, `piquota` quotas, inline `image_ref` media, and `host.*` RPCs.
- **Distribution**: Distributed via Git refs (`git:github.com/J3pf/Rp-plugin@vX.Y.Z`) and GitHub Releases rather than public npm. Neither `@j3pf/pi-rp` nor `@j3pf/rp-relay` is published on npm.

## Commands

```bash
# Install dependencies
npm install

# Typecheck without emitting files
npm run typecheck

# Build extension and host daemon (updates committed dist/)
npm run build

# Verify committed dist/ is fresh and clean against src/
npm run dist:check

# Run full verification gate (typecheck + build + unit tests)
npm run check

# Run full test suite
npm test

# Run unit tests only (excludes tmux/TUI/RPC e2e suites)
npm run test:unit

# Regenerate protocol contract fixtures
npm run fixtures
```

## Boundaries & Non-Obvious Conventions

1. **Path Traversal, Root Confinement & Secret Filtering**:
   - Every host filesystem and media path MUST resolve via `realpathSync` and stay confined inside authorized roots using Windows case-safe checks (`isInside` / `resolveWithinRoots` in `src/host/validate.ts`, `isInsideRoot` in `src/shared/media-upload.ts`).
   - This confinement applies across `git.ts` (`host.git_diff`, `host.git_discard`, `.rp-worktrees/` creation on `host.spawn` with `worktree`, and `host.worktree.remove`), `files.ts` (`host.files.list`, `host.file.read`), `file-export.ts` (`host.file_export`, plus dedicated AGY Brain top-level raster artifact allowlist), `agy-catalog.ts` (`host.agy_artifacts` top-level Brain `.md`/`.mdx`/images only, rejecting `scratch/`, symlinks & `O_NOFOLLOW`), `bridge/earlier-history.ts` (never accepts client paths; strictly confined `transcriptPath` with symlink rejection, 180 KB cap & stateless read), `memory.ts` (`host.memory.query` `cwd`), `workspaces.ts` (`gsd` / `workspaces.json` roots), `gentle-shell-server.ts` (`hello` v1 handshake, `restart_if_idle` server-resolved `cwd` + `bot_create` `cwd` confinement + 16-hex `saved_id` validation + `details` refused under `redactContent` + `child.stdin`/`stdout`/`stderr` error listeners + SIGKILL escalation), `gentle-control.ts` (`get_changes`/`get_change_diff` relative-path & `isBlockedSecretPath` filtering + 512 KiB subagent thread cap + `save_profile` stripping `confirmation`), and `media-upload.ts` (`AgentMediaUploader`).
   - `desktop-rpc.ts` (`DesktopRpcBridge.call`) MUST verify `hasDesktopRpcCommand(pi)` (`pi.getCommands()` contains extension command `gentle:desktop`) before calling `pi.sendUserMessage`, failing closed (`null`) on pre-v0.1.37 or plain Pi sessions so raw JSON payloads are never sent to the LLM.
   - `AgyAcpBackend` (`src/host/backends/agy-acp.ts`) MUST always pass `--dangerously-skip-permissions=false` and spawn with `shell: false`; `AgyServerClient` (`src/host/bridge/agy-server-client.ts`) is strictly loopback-only (`127.0.0.1`/`::1`).
   - Enforce `isBlockedSecretPath` (denylisting `.env*`, SSH/GPG/AWS/Docker/Git/RP/Pi directories, keystores, `.pem`/`.key`, etc.) and `O_NOFOLLOW` + `dev`/`ino` TOCTOU checks on file export and media uploads.
   - `host.worktree.remove` MUST only remove linked git worktrees located directly under a `.rp-worktrees/` directory inside `cfg.roots`, refusing dirty worktrees unless `force: true`.
   - `tunnel.ts` MUST bind only to loopback (`127.0.0.1`/`::1`), allow only actively discovered dev ports, and strip sensitive headers (`authorization`, `cookie`, `set-cookie`).
   - Respect `redactContent`: disable file browsing/reading/export, Engram memory queries, workspace discovery, Gentle Control actions (`agent.control`), terminal capture/input, tunnel proxying, and diff bodies when enabled.
   - **Engram HTTP prerequisite**: `memory.ts` (`host.memory.query`) talks to Engram's HTTP API (`ENGRAM_URL` or `http://127.0.0.1:7437`, enforcing loopback-only `http:` or `https:`, no credentials/query/hash, `redirect: "error"`, 512 KiB response cap, fail-closed project scoping). Because `engram mcp` uses stdio and opens no port, the host needs `engram run -d` or `engram serve 7437` (e.g., `engram-http.service`) running for mobile memory browsing.
2. **Bidirectional E2E `enc1` & Fail-Closed Invariants** (`src/extension/sealing.ts`, `src/extension/connection.ts`, `src/extension/runtime.ts`, `src/host/herdr-bridge.ts`):
   - **Crypto**: ECDH P-256 + HKDF-SHA256 (`rp-e2e-v1`) + AES-256-GCM (never X25519). Manual `/rp pair` uploads the machine `pubkey` from `machine.key`.
   - **Outbound scope**: Seals `prompt.open` (`title`, `message`, `context.{happening,done,risk,recommendation,ifUnanswered}`, `options[].label`, questionnaire `questions[].question`, `questions[].header`, `questions[].options[].label`, `sealedFor`, per-device `push` bodies) and `agent.hello.openPrompts` across native Pi (`Runtime`), bridged external agents (`BridgedAgentSession` — AGY, Claude Code, Codex, OpenCode, Rex), and `AgyAcpSession`. `agent.event`, `agent.snapshot`, and `prompt.resolved` are NOT sealed.
   - **Inbound scope**: Unseals `user.message.text` and `prompt.answer` (`answer.text`, `answer.answers[].text`, top-level `text`, and `agent.welcome` `pendingAnswers`), failing closed on plaintext downgrade when E2E is pinned, on active pin issues, or while awaiting directory settlement; also gates `agent.control` and `agent.history.earlier` (`Connection.checkInboundControlAllowed`) when sealing/pinning is blocked. On inbound `user.message` decrypt failure, emit `user.message.ack` with `disposition: "rejected"` (`error: "e2e_unseal_failed"` or `null`) immediately so mobile fails fast instead of timing out.
   - **Live directory & pin reload**: Handle `agent.devices.update` live broadcasts and enforce bounded fail-closed waiting (`armDirectoryWait`, default 3 s) when pins exist and the directory has not settled. `tryRecoverSealFailure()` reloads `devicePins` from `machine.key` when `hasIssues` (`sealer.issues().length > 0`, zero hot-path I/O) and re-arms same-session `/rp device re-pair <deviceId>` across both native Pi and bridged sessions without restarting `rp-host`.
3. **Direct Mode (`/rp serve` & `rp-host serve`) Transport & Lifecycle Invariants** (`src/host/serve/`, `src/extension/commands.ts`, `src/extension/index.ts`):
   - **Supported `--tunnel` providers**: `cloudflared` (quick tunnel with `onUrlChange` live restart updates), `cloudflare-named` (`--tunnel-token` / `RP_SERVE_TUNNEL_TOKEN` passed env-only via `TUNNEL_TOKEN`, never argv or logs + `--public-url` + auto `strictPort`), `tailscale` (Funnel with scoped `--https=443 off` teardown and `reset` fallback), `tailscale-serve` (private tailnet HTTPS, stable URL, no public internet exposure), `lan` (`0.0.0.0` bind, optional `--tls-cert`/`--tls-key` for release HTTPS + SHA-256 certificate-pinned loopback `/healthz` probe), and `none` (loopback-only).
   - **Lifecycle & config restore**: Tear down the active stack (`stopActiveDirect()`) cleanly on `session_shutdown`, repeated `/rp serve`, `/rp pair`, `/rp off`, `/rp unpair`, and mid-flight startup errors, restoring `previousRelay` in `config.json` automatically.
   - **Port & CLI precedence**: Reuse persisted `preferredPort` unless `--port` is passed; enforce `strictPort` on explicit `--port` or `cloudflare-named` with `preferredPort`. Explicit CLI `--tunnel` must override an invalid `RP_SERVE_TUNNEL` env var. Keep relay install hints pointing to GitHub Releases (`J3pf/Rp-relay/releases`) / `--relay-path` / `RP_RELAY_PATH` (never npm).
4. **Daemon Resilience, Sanitization & Non-Blocking Execution**:
   - Extension hooks must never block or crash the user's interactive Pi terminal session if the relay or `rp-host` daemon is offline.
   - Background service installation or repair checks are throttled (at most once every 10 minutes).
   - `sanitizeRexServer` (`src/host/config.ts`) MUST validate `rexServer` (<=128 chars, no leading `-`, no whitespace/control chars) before passing `-S <server>` to `rex`.
   - `installClaudeHooks` (`src/host/bridge/claude-hooks.ts`) MUST preserve all existing `~/.claude/settings.json` keys and non-RP hooks, and refuse to clobber malformed JSON.
5. **Payload & Patch Limits**:
   - Keep git diffs, file listings/reads, terminal captures (32 KiB tail), file exports (25 MiB), and inline media uploads (12 MiB raw read, 5 MiB upload cap, >500 KB optional downscale) strictly bounded.
6. **Configuration & Secrets**:
   - Never commit `host.json`, `config.json`, or `machine.key` containing private tokens, keys, or local directory paths.
7. **Committed `dist/`**:
   - Pi installs git packages with `--omit=dev` and runs no build step, so `dist/` is versioned and `bin/rp-host.mjs` imports it.
   - Always run `npm run build` and keep `dist/` in sync with any change under `src/`; `test/dist-entry.test.ts` checks launcher presence, that every `src/**/*.ts` has a compiled `dist/**/*.js`, and that no orphan `dist/**/*.js` exists without a corresponding `src/**/*.ts`. Use `npm run dist:check` (or `npm run check`) to verify compiled freshness (`npm run build && git diff --exit-code -- dist`).

## Verification Before Turn End

Always run the full verification chain and ensure all suites pass (and `dist/` is rebuilt whenever `src/` changes):

```bash
npm run typecheck && npm run build && npm test
```
