// Superlogical Rex multiplexer adapter: discovery via `rex ls` / `block ls` / `process` + OSC 7501 `program_status`,
// real-time updates via `rex events --all --json`, and input/capture/close via `rex send` / `send-key` / `capture` / `block close`.
import { spawn as nodeSpawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import path from "node:path";
import type { Readable } from "node:stream";
import type { AgentStatus } from "../../shared/protocol.ts";
import { SAFE_CONV_ID_RE } from "../../shared/util.ts";
import type { Runner } from "../runner.ts";
import type { HerdrDiscoveredAgent } from "./herdr-discovery.ts";
import type { MultiplexerAdapter, MultiplexerListResult, MultiplexerPromptResult } from "./multiplexer.ts";

export interface RexProcessEntry {
  pid?: number;
  name?: string;
  path?: string;
  invoked_path?: string;
  argv0?: string;
  cwd?: string;
}

export interface RexProcessInfo {
  last_exit?: unknown;
  child?: RexProcessEntry | null;
  foreground?: RexProcessEntry | null;
  home?: string;
}

export interface RexProgramStatusRecord {
  id?: string;
  state: string;
  kind?: string;
  progress?: number | null;
  app?: string;
  effective_app?: string;
  title?: string;
  msg?: string;
  updated_at?: string;
  owner?: { pid: number; name: string } | null;
}

export interface RexEventsChild extends EventEmitter {
  stdout: Readable | null;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export interface RexAdapterOptions {
  runner: Runner;
  rexServer?: string | null;
  spawnEvents?: (cmd: string, args: string[]) => RexEventsChild;
}

const KNOWN_EXTERNAL_AGENTS: Record<string, string> = {
  claude: "claude",
  "claude-code": "claude",
  codex: "codex",
  agy: "agy",
  antigravity: "agy",
  "antigravity-cli": "agy",
  opencode: "opencode",
  gemini: "gemini",
  copilot: "copilot",
  "cursor-agent": "cursor-agent",
};

const SKIPPED_BINARIES = new Set(["pi", "gentle-shell", "bash", "zsh", "fish", "sh", "dash", "ash", "tcsh", "csh", "pwsh", "powershell", "cmd"]);

const RELEVANT_REX_EVENT_TYPES = new Set([
  "session_created",
  "session_destroyed",
  "session_label_changed",
  "block_created",
  "block_closed",
  "block_label_changed",
  "program_status_changed",
  "child_exited",
  "terminal.child_exited",
  "title_changed",
  "pwd_changed",
]);

function normalizeBinaryToken(raw: string | undefined | null): string {
  if (!raw) return "";
  const trimmed = raw.trim().replace(/^-+/, "");
  if (!trimmed) return "";
  return path.basename(trimmed).replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase();
}

export function detectRexAgentKind(
  proc: RexProcessInfo | null,
  records: readonly RexProgramStatusRecord[],
  blockLabel?: string | null,
): string | null {
  const procTokens = [
    normalizeBinaryToken(proc?.foreground?.name),
    normalizeBinaryToken(proc?.foreground?.argv0),
    normalizeBinaryToken(proc?.foreground?.path),
    normalizeBinaryToken(proc?.foreground?.invoked_path),
    normalizeBinaryToken(proc?.child?.name),
    normalizeBinaryToken(proc?.child?.argv0),
    normalizeBinaryToken(proc?.child?.path),
    normalizeBinaryToken(proc?.child?.invoked_path),
  ].filter(Boolean);

  if (procTokens.some((t) => t === "pi" || t === "gentle-shell")) {
    return null;
  }

  for (const rec of records) {
    const appTok = normalizeBinaryToken(rec.effective_app || rec.app);
    if (appTok === "pi" || appTok === "gentle-shell") return null;
    if (appTok && KNOWN_EXTERNAL_AGENTS[appTok]) return KNOWN_EXTERNAL_AGENTS[appTok]!;
  }

  for (const tok of procTokens) {
    if (KNOWN_EXTERNAL_AGENTS[tok]) return KNOWN_EXTERNAL_AGENTS[tok]!;
  }

  const labelTok = normalizeBinaryToken(blockLabel);
  if (labelTok && !SKIPPED_BINARIES.has(labelTok) && KNOWN_EXTERNAL_AGENTS[labelTok]) {
    // Only trust label when a foreground/child process is still alive (not a bare shell prompt)
    if (procTokens.length > 0 && !procTokens.every((t) => SKIPPED_BINARIES.has(t))) {
      return KNOWN_EXTERNAL_AGENTS[labelTok]!;
    }
  }

  return null;
}

function statusPriority(state: string): number {
  switch (state.toLowerCase()) {
    case "blocked":
      return 5;
    case "working":
      return 4;
    case "error":
      return 3;
    case "done":
      return 2;
    default:
      return 1;
  }
}

function mapOscState(state: string): AgentStatus {
  switch (state.toLowerCase()) {
    case "working":
      return "working";
    case "blocked":
      return "waiting_input";
    case "done":
      return "done";
    case "error":
      return "error";
    default:
      return "idle";
  }
}

export function mapRexProgramStatus(records: readonly RexProgramStatusRecord[]): {
  status: AgentStatus;
  title: string | null;
  stateChangeSeq: number;
} {
  if (!records.length) return { status: "idle", title: null, stateChangeSeq: 0 };

  let best = records[0]!;
  let maxTs = 0;
  for (const rec of records) {
    const ts = rec.updated_at ? Date.parse(rec.updated_at) : 0;
    if (Number.isFinite(ts) && ts > maxTs) maxTs = ts;
    const pRec = statusPriority(rec.state);
    const pBest = statusPriority(best.state);
    if (pRec > pBest || (pRec === pBest && ts >= (best.updated_at ? Date.parse(best.updated_at) || 0 : 0))) {
      best = rec;
    }
  }

  const title = (best.msg || best.title || "").trim() || null;
  return {
    status: mapOscState(best.state),
    title,
    stateChangeSeq: maxTs > 0 ? Math.floor(maxTs) : records.length,
  };
}

export function mapRexKey(key: string): string {
  const lower = key.trim().toLowerCase();
  if (lower === "enter" || lower === "return") return "enter";
  if (lower === "esc" || lower === "escape") return "escape";
  if (lower === "c-c" || lower === "ctrl+c") return "ctrl+c";
  if (lower === "tab") return "tab";
  if (lower === "space") return "space";
  if (lower === "down" || lower === "up" || lower === "left" || lower === "right") return lower;
  return lower;
}

function extractConversationId(...candidates: Array<string | null | undefined>): string | null {
  for (const raw of candidates) {
    if (!raw) continue;
    const m = /--conversation\s+([A-Za-z0-9_-]{8,128})/.exec(raw);
    if (m?.[1] && SAFE_CONV_ID_RE.test(m[1])) return m[1];
  }
  return null;
}

function parseJsonSafe<T>(stdout: string): T | null {
  try {
    return JSON.parse(stdout) as T;
  } catch {
    return null;
  }
}

export class RexAdapter implements MultiplexerAdapter {
  readonly name = "rex";
  readonly session: string | null;
  private runner: Runner;
  private spawnEventsFn: (cmd: string, args: string[]) => RexEventsChild;
  private blockSessionMap = new Map<string, string>();

  constructor(opts: RexAdapterOptions) {
    this.runner = opts.runner;
    this.session = opts.rexServer ?? null;
    this.spawnEventsFn =
      opts.spawnEvents ??
      ((cmd, args) =>
        nodeSpawn(cmd, args, {
          stdio: ["ignore", "pipe", "ignore"],
          windowsHide: true,
        }) as RexEventsChild);
  }

  private serverArgs(): string[] {
    return this.session ? ["-S", this.session] : [];
  }

  private scopeArgs(paneId: string): string[] {
    const sid = this.blockSessionMap.get(paneId);
    return sid ? ["-s", sid, "-b", paneId] : ["-b", paneId];
  }

  async listAgents(): Promise<MultiplexerListResult> {
    const lsRes = await this.runner("rex", [...this.serverArgs(), "--autostart=false", "ls", "--json"], {
      timeoutMs: 5_000,
    });
    if (lsRes.code !== 0) {
      const detail = (lsRes.stderr || lsRes.stdout || "").trim().slice(0, 200);
      return { ok: false, code: lsRes.code, detail };
    }
    const lsParsed = parseJsonSafe<{ sessions?: Array<{ session_id?: string; label?: string }> }>(lsRes.stdout);
    if (!lsParsed || typeof lsParsed !== "object") {
      return { ok: false, detail: "invalid JSON from rex ls" };
    }
    const sessions = Array.isArray(lsParsed.sessions) ? lsParsed.sessions : [];
    const nextBlockSessionMap = new Map<string, string>();
    const discovered: HerdrDiscoveredAgent[] = [];

    for (const s of sessions) {
      const sessionId = typeof s?.session_id === "string" ? s.session_id : "";
      if (!sessionId || sessionId.startsWith("-")) continue;
      const sessionLabel = typeof s?.label === "string" ? s.label : null;
      const blkRes = await this.runner("rex", [...this.serverArgs(), "block", "ls", "-s", sessionId, "--json"], {
        timeoutMs: 5_000,
      });
      if (blkRes.code !== 0) continue;
      const blkParsed = parseJsonSafe<{
        blocks?: Array<{
          block_id?: string;
          label?: string;
          creator_name?: string;
          window_id?: string;
        }>;
      }>(blkRes.stdout);
      const blocks = Array.isArray(blkParsed?.blocks) ? blkParsed.blocks : [];
      const terminalBlocks = blocks.filter(
        (b) => typeof b?.block_id === "string" && b.block_id && !b.block_id.startsWith("-") && b.creator_name === "com.superlogical.terminal",
      );

      const inspected = await Promise.all(
        terminalBlocks.map(async (blk) => {
          const blockId = blk.block_id!;
          nextBlockSessionMap.set(blockId, sessionId);
          const [procRes, statusRes] = await Promise.all([
            this.runner("rex", [...this.serverArgs(), "block", "call", "-s", sessionId, "-b", blockId, "process"], {
              timeoutMs: 3_000,
            }),
            this.runner("rex", [...this.serverArgs(), "block", "call", "-s", sessionId, "-b", blockId, "program_status"], {
              timeoutMs: 3_000,
            }),
          ]);
          const proc = procRes.code === 0 ? parseJsonSafe<RexProcessInfo>(procRes.stdout) : null;
          if (proc && proc.last_exit !== null && proc.last_exit !== undefined && !proc.foreground) return null;
          const statusObj =
            statusRes.code === 0 ? parseJsonSafe<{ records?: RexProgramStatusRecord[] }>(statusRes.stdout) : null;
          const records = Array.isArray(statusObj?.records) ? statusObj.records : [];
          const agent = detectRexAgentKind(proc, records, blk.label);
          if (!agent) return null;
          const mapped = mapRexProgramStatus(records);
          const cwd = proc?.foreground?.cwd || proc?.child?.cwd || process.cwd();
          const title = mapped.title || (typeof blk.label === "string" && blk.label !== "shell" ? blk.label : sessionLabel);
          const convId = extractConversationId(title, blk.label, sessionLabel);
          return {
            agent,
            sessionId: convId,
            status: mapped.status,
            cwd,
            paneId: blockId,
            tabId: typeof blk.window_id === "string" ? blk.window_id : null,
            workspaceId: sessionId,
            title,
            stateChangeSeq: mapped.stateChangeSeq,
          } satisfies HerdrDiscoveredAgent;
        }),
      );

      for (const item of inspected) {
        if (item) discovered.push(item);
      }
    }

    this.blockSessionMap = nextBlockSessionMap;
    return { ok: true, agents: discovered };
  }

  private isValidPaneId(paneId: string): boolean {
    return !!paneId && !paneId.startsWith("-");
  }

  async deliverPrompt(paneId: string, text: string): Promise<MultiplexerPromptResult> {
    if (!this.isValidPaneId(paneId)) return { ok: false, error: "unavailable" };
    const sent = await this.sendText(paneId, text, 10_000);
    if (!sent) return { ok: false, error: "unavailable" };
    const entered = await this.sendKeys(paneId, ["enter"], 5_000);
    if (!entered) return { ok: false, error: "unavailable" };
    return { ok: true };
  }

  async sendText(paneId: string, text: string, timeoutMs = 5_000): Promise<boolean> {
    if (!this.isValidPaneId(paneId)) return false;
    const res = await this.runner("rex", [...this.serverArgs(), "send", ...this.scopeArgs(paneId), "--", text], {
      timeoutMs,
    });
    return res.code === 0;
  }

  async sendKeys(paneId: string, keys: readonly string[], timeoutMs = 5_000): Promise<boolean> {
    if (!this.isValidPaneId(paneId)) return false;
    if (!keys.length) return true;
    const mapped = keys.map(mapRexKey);
    const res = await this.runner("rex", [...this.serverArgs(), "send-key", ...this.scopeArgs(paneId), ...mapped], {
      timeoutMs,
    });
    return res.code === 0;
  }

  async capturePane(paneId: string, lines = 60): Promise<string | null> {
    if (!this.isValidPaneId(paneId)) return null;
    const res = await this.runner(
      "rex",
      [...this.serverArgs(), "capture", ...this.scopeArgs(paneId), "--trim", "--unwrap"],
      { timeoutMs: 3_000 },
    );
    if (res.code !== 0) return null;
    const allLines = res.stdout.replace(/\r?\n$/, "").split(/\r?\n/);
    return allLines.slice(-Math.max(1, lines)).join("\n");
  }

  async closePane(paneId: string): Promise<boolean> {
    if (!this.isValidPaneId(paneId)) return false;
    const sid = this.blockSessionMap.get(paneId);
    const args = [
      ...this.serverArgs(),
      "block",
      "close",
      ...(sid ? ["-s", sid] : []),
      "--",
      paneId,
    ];
    const res = await this.runner("rex", args, {
      timeoutMs: 5_000,
    });
    return res.code === 0;
  }

  subscribe(onChange: () => void): () => void {
    let closed = false;
    let buf = "";
    let child: RexEventsChild | null = null;
    try {
      child = this.spawnEventsFn("rex", [...this.serverArgs(), "--autostart=false", "events", "--all", "--json"]);
    } catch {
      return () => {};
    }

    child.on("error", () => {
      /* Keep error handler attached across teardown so async ENOENT never crashes rp-host */
    });
    child.stdout?.on("error", () => {
      /* Ignore stream errors during teardown */
    });

    const onData = (chunk: Buffer | string) => {
      if (closed) return;
      buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          const ev = parseJsonSafe<{ type?: string; event?: string }>(line);
          const evType = ev?.type || ev?.event;
          if (!evType || RELEVANT_REX_EVENT_TYPES.has(evType)) {
            onChange();
          }
        }
        nl = buf.indexOf("\n");
      }
      if (buf.length > 64 * 1024) buf = "";
    };
    child.stdout?.on("data", onData);

    return () => {
      closed = true;
      try {
        child?.stdout?.removeListener("data", onData);
        child?.kill("SIGTERM");
      } catch {
        /* ignore */
      }
      child = null;
    };
  }
}
