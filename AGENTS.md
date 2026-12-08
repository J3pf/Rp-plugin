# AGENTS.md — Rp-plugin

Extension for the [Pi](https://github.com/earendil-works/pi) coding agent (`@j3pf/pi-rp`) and companion cross-platform desktop daemon (`rp-host`). Connects native Pi sessions and bridged external agents (Antigravity/AGY, Claude Code, Codex, OpenCode) to the RemotePi mobile app over a central relay or Direct Mode (`/rp serve`) with optional `enc1` end-to-end sealing.

## Tech Stack & Architecture

- **Runtime**: Node.js >= 22.19, TypeScript (`tsc -p tsconfig.build.json`), Vitest.
- **Target OS**: Linux (`systemd --user` with linger), macOS (`launchd`), Windows (Task Scheduler XML with `conhost.exe --headless`).

### Component Map

| Area | Modules | Responsibility |
|---|---|---|
| **`src/extension/`** | `index.ts`, `runtime.ts`, `connection.ts`, `commands.ts`, `config.ts`, `compat.ts`, `host-autostart.ts`, `forwarder.ts`, `snapshot.ts`, `status.ts`, `attachments.ts`, `inbound.ts` | Pi lifecycle hooks, WS + HTTP long-poll transport, `/rp` commands, event forwarding, snapshots, inbound delivery (`delivery/`), and dialog/question mirroring (`prompts/`). |
| **`src/extension/` (v2 & telemetry)** | `direct.ts`, `sealing.ts`, `gentle-control.ts`, `subagents.ts`, `todos.ts`, `comm.ts`, `osc7501.ts` | Direct Mode `/rp serve` bootstrap and v2 QR URI builder, `enc1` outbound sealing & device pin/re-pair state, Gentle Control Plane (`agent.control` owner-service bridge for permissions, RDD review mode, profiles, sessions & subagent cancel), Gentle Shell Desktop (`prewarm()` skip, `ui.editor` mirror, `gentle_ui` 64 KiB budget, `gentle-agents` widget tracking), `SubagentTracker`, gentle-pi todo sync, `CommTracker` (Agent Mesh), and OSC 7501 terminal status emission. |
| **`src/host/` (core & tools)** | `main.ts`, `config.ts`, `connection.ts`, `manager.ts`, `runner.ts`, `service.ts`, `validate.ts`, `git.ts`, `quota.ts`, `files.ts`, `file-export.ts`, `memory.ts`, `workspaces.ts`, `terminal.ts`, `tunnel.ts` | `rp-host` CLI/daemon, relay `/ws/host` RPC dispatch, OS autostart, git diff/discard & `.rp-worktrees/` management, `piquota` polling, bounded file browser (`host.files.list`/`host.file.read`), 25 MiB file export (`host.file_export`), Engram persistent memory browser (`host.memory.query`), Gentle Shell Desktop workspace discovery (`gsd workspace list --json` / `workspaces.json` with warm cache in `host.dirs`), live terminal snapshot/input (`host.term.*`), and localhost dev-server HTTP tunnel (`host.tunnel.http.*`). |
| **`src/host/backends/`** | `types.ts`, `herdr.ts`, `rex.ts`, `tmux.ts`, `windows.ts` | Session spawn/kill backends (`HerdrBackend`, `RexBackend`, tmux, Windows Terminal / console). |
| **`src/host/bridge/` & transcripts** | `herdr-bridge.ts`, `agy-transcript.ts`, `claude-transcript.ts`, `codex-transcript.ts`, `bridge/multiplexer.ts`, `bridge/rex-adapter.ts`, `bridge/herdr-discovery.ts`, `bridge/transcript-reader.ts`, `bridge/external-metadata.ts`, `bridge/agy-hooks.ts`, `bridge/claude-hooks.ts`, `bridge/gate-server.ts`, `bridge/agy-ask-question.ts`, `bridge/agy-normalize.ts`, `bridge/agy-paths.ts` | External agent bridging (`HerdrAdapter`, `RexAdapter`), `AgentTranscriptReader` contract with structured JSONL readers (`AgyTranscriptReader`, `ClaudeTranscriptReader`, `CodexTranscriptReader`) and terminal-only fallback (OpenCode), AGY & Claude Code `PreToolUse` mobile gate hooks (`~/.claude/settings.json` installer preserves non-RP hooks) over `AgyGateServer` IPC, and AGY `ask_question` mirroring. |
| **`src/host/serve/`** | `index.ts`, `relay.ts`, `supervisor.ts`, `tunnel.ts` | Direct Mode embedded `single-host` relay stack (`rp-host serve` / `/rp serve`): loopback port allocation, supervised relay & tunnel child processes (`cloudflared`, `tailscale` Funnel, `none`). |
| **`src/shared/`** | `protocol.ts`, `http.ts`, `platform.ts`, `util.ts`, `e2e/{directory,identity,seal}.ts`, `media-upload.ts` | Wire protocol v1/v2 types, proxy-aware HTTP/WS helpers, OS paths, bounded LRU/atomic-write utilities, standalone P-256 `enc1` E2E sealing, and `AgentMediaUploader` (`agent_media` inline image uploads to `POST /v1/blobs`). |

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
   - This confinement applies across `git.ts` (`host.git_diff`, `host.git_discard`, `.rp-worktrees/` creation on `host.spawn` with `worktree`, and `host.worktree.remove`), `files.ts` (`host.files.list`, `host.file.read`), `file-export.ts` (`host.file_export`), `memory.ts` (`host.memory.query` `cwd`), `workspaces.ts` (`gsd` / `workspaces.json` roots), and `media-upload.ts` (`AgentMediaUploader`).
   - Enforce `isBlockedSecretPath` (denylisting `.env*`, SSH/GPG/AWS/Docker/Git/RP/Pi directories, keystores, `.pem`/`.key`, etc.) and `O_NOFOLLOW` + `dev`/`ino` TOCTOU checks on file export and media uploads.
   - `host.worktree.remove` MUST only remove linked git worktrees located directly under a `.rp-worktrees/` directory inside `cfg.roots`, refusing dirty worktrees unless `force: true`.
   - `tunnel.ts` MUST bind only to loopback (`127.0.0.1`/`::1`), allow only actively discovered dev ports, and strip sensitive headers (`authorization`, `cookie`, `set-cookie`).
   - Respect `redactContent`: disable file browsing/reading/export, Engram memory queries, workspace discovery, Gentle Control actions (`agent.control`), terminal capture/input, tunnel proxying, and diff bodies when enabled.
   - **Engram HTTP prerequisite**: `memory.ts` (`host.memory.query`) talks to Engram's HTTP API (`ENGRAM_URL` or `http://127.0.0.1:7437`, enforcing loopback-only `http:` or `https:`, no credentials/query/hash, `redirect: "error"`, 512 KiB response cap, fail-closed project scoping). Because `engram mcp` uses stdio and opens no port, the host needs `engram run -d` or `engram serve 7437` (e.g., `engram-http.service`) running for mobile memory browsing.
2. **Daemon Resilience & Non-Blocking Execution**:
   - Extension hooks must never block or crash the user's interactive Pi terminal session if the relay or `rp-host` daemon is offline.
   - Background service installation or repair checks are throttled (at most once every 10 minutes).
   - `installClaudeHooks` (`src/host/bridge/claude-hooks.ts`) MUST preserve all existing `~/.claude/settings.json` keys and non-RP hooks, and refuse to clobber malformed JSON.
3. **Payload & Patch Limits**:
   - Keep git diffs, file listings/reads, terminal captures (32 KiB tail), file exports (25 MiB), and inline media uploads (12 MiB raw read, 5 MiB upload cap, >500 KB optional downscale) strictly bounded.
4. **Configuration & Secrets**:
   - Never commit `host.json`, `config.json`, or `machine.key` containing private tokens, keys, or local directory paths.
5. **Committed `dist/`**:
   - Pi installs git packages with `--omit=dev` and runs no build step, so `dist/` is versioned and `bin/rp-host.mjs` imports it.
   - Always run `npm run build` and keep `dist/` in sync with any change under `src/`; `test/dist-entry.test.ts` fails if built modules are missing or out of sync.

## Verification Before Turn End

Always run the full verification chain and ensure all suites pass (and `dist/` is rebuilt whenever `src/` changes):

```bash
npm run typecheck && npm run build && npm test
```
