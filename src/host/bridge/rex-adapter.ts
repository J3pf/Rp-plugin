// Superlogical Rex multiplexer adapter: discovery via `rex ls` / `block ls` / `process` + OSC 7501 `program_status`,
// real-time updates via `rex events --all --json`, and input/capture/close via `rex send` / `send-key` / `capture` / `block close`.
import { spawn as nodeSpawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import type { AgentStatus } from "../../shared/protocol.ts";
import { SAFE_CONV_ID_RE } from "../../shared/util.ts";
import { sanitizeRexServer } from "../config.ts";
import type { Runner } from "../runner.ts";
import { normalizeProgress, type DiscoveredDevPort, type HerdrDiscoveredAgent } from "./herdr-discovery.ts";
import type { MultiplexerAdapter, MultiplexerListResult, MultiplexerPromptResult } from "./multiplexer.ts";

const CAPTURE_TAIL_BYTES = 32_768;
const INSPECT_CONCURRENCY = 6;
const DEFAULT_EVENT_RECONNECT_BASE_MS = 5_000;
const MAX_EVENT_RECONNECT_MS = 60_000;
const RUNTIME_WRAPPERS = new Set(["node", "nodejs", "bun", "deno", "python", "python3", "uv", "ruby", "env"]);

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
  /** Absent until the process has actually started; a failed spawn never gets one. */
  readonly pid?: number;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export interface RexAdapterOptions {
  runner: Runner;
  rexServer?: string | null;
  spawnEvents?: (cmd: string, args: string[]) => RexEventsChild;
  readCmdline?: (pid: number) => string[] | null;
  eventReconnectBaseMs?: number;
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
  cursor: "cursor",
  "cursor-agent": "cursor",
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
  "ports_changed",
  "terminal.ports_changed",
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

const VALUE_TAKING_FLAGS = new Set([
  "--conversation",
  "-e",
  "--eval",
  "-r",
  "--require",
  "--import",
  "--loader",
  "--conditions",
  "-C",
  "--cwd",
  "-f",
  "--file",
  "-m",
  "-c",
  "-o",
  "--output",
  "-p",
  "--print",
]);

function extractCmdlineExecTokens(cmdline?: readonly string[] | null): string[] {
  if (!Array.isArray(cmdline) || cmdline.length === 0) return [];
  const out: string[] = [];
  for (let i = 0; i < cmdline.length && out.length < 3; i++) {
    const raw = cmdline[i]!;
    if (!raw) continue;
    if (raw.startsWith("-")) {
      // Only skip the following token for known value-taking flags without `=`
      if (!raw.includes("=") && VALUE_TAKING_FLAGS.has(raw)) {
        i++;
      }
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(raw)) continue;
    const tok = normalizeBinaryToken(raw);
    if (tok) out.push(tok);
  }
  return out;
}

export function detectRexAgentKind(
  proc: RexProcessInfo | null,
  records: readonly RexProgramStatusRecord[],
  blockLabel?: string | null,
  cmdline?: readonly string[] | readonly (readonly string[])[] | null,
): string | null {
  const cmdlines: readonly (readonly string[])[] =
    !Array.isArray(cmdline) || cmdline.length === 0
      ? []
      : Array.isArray(cmdline[0])
        ? (cmdline as readonly (readonly string[])[])
        : [cmdline as readonly string[]];
  const cmdTokens = cmdlines.flatMap((c) => extractCmdlineExecTokens(c));
  const procTokens = [
    normalizeBinaryToken(proc?.foreground?.name),
    normalizeBinaryToken(proc?.foreground?.argv0),
    normalizeBinaryToken(proc?.foreground?.path),
    normalizeBinaryToken(proc?.foreground?.invoked_path),
    normalizeBinaryToken(proc?.child?.name),
    normalizeBinaryToken(proc?.child?.argv0),
    normalizeBinaryToken(proc?.child?.path),
    normalizeBinaryToken(proc?.child?.invoked_path),
    ...cmdTokens,
  ].filter(Boolean);

  if (procTokens.some((t) => t === "pi" || t === "gentle-shell")) {
    return null;
  }

  for (const rec of records) {
    if (!rec || typeof rec !== "object") continue;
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

function defaultReadLinuxCmdline(pid: number): string[] | null {
  if (process.platform !== "linux" || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    const raw = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
    const parts = raw.split("\0").filter(Boolean);
    return parts.length ? parts : null;
  } catch {
    return null;
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await fn(items[idx]!);
    }
  });
  await Promise.all(workers);
  return results;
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

export interface RexPortEntry {
  port?: number;
  address?: string;
  protocol?: string;
  pid?: number;
  first_seen_at?: string;
}

export interface RexPortProcessEntry {
  pid?: number;
  name?: string;
  script?: string;
  argv0?: string;
  cwd?: string;
}

export interface RexPortsResponse {
  status?: string;
  ports?: RexPortEntry[];
  processes?: RexPortProcessEntry[];
}

function resolveRexPortLabel(proc: RexPortProcessEntry | undefined): string | null {
  if (!proc) return null;
  const rawScript = typeof proc.script === "string" ? path.basename(proc.script.trim()) : "";
  const cleanScript = rawScript.replace(/\.(?:m?js|cjs|ts|mts|cts|py|rb|sh|exe|cmd|bat)$/i, "");
  const rawName = normalizeBinaryToken(proc.name || proc.argv0);
  const candidate =
    rawName && !RUNTIME_WRAPPERS.has(rawName)
      ? rawName
      : cleanScript && cleanScript !== "index" && cleanScript !== "main" && cleanScript !== "server"
        ? cleanScript
        : rawName || cleanScript;
  const sanitized = candidate.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 32);
  return sanitized || null;
}

export function parseRexPortsResponse(raw: unknown): DiscoveredDevPort[] {
  if (!raw || typeof raw !== "object") return [];
  const obj = raw as RexPortsResponse;
  if (!Array.isArray(obj.ports) || obj.ports.length === 0) return [];
  const procByPid = new Map<number, RexPortProcessEntry>();
  if (Array.isArray(obj.processes)) {
    for (const p of obj.processes) {
      if (typeof p?.pid === "number" && Number.isInteger(p.pid) && p.pid > 0) {
        procByPid.set(p.pid, p);
      }
    }
  }
  const seen = new Set<number>();
  const out: DiscoveredDevPort[] = [];
  for (const entry of obj.ports) {
    const port = entry?.port;
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1024 || port > 65535 || seen.has(port)) {
      continue;
    }
    if (typeof entry.protocol === "string" && entry.protocol.trim() && !/^tcp/i.test(entry.protocol.trim())) {
      continue;
    }
    seen.add(port);
    const proc = typeof entry.pid === "number" ? procByPid.get(entry.pid) : undefined;
    out.push({ port, label: resolveRexPortLabel(proc) });
  }
  out.sort((a, b) => a.port - b.port);
  return out.slice(0, 8);
}

export function mapRexProgramStatus(records: readonly RexProgramStatusRecord[]): {
  status: AgentStatus;
  title: string | null;
  stateChangeSeq: number;
  progress: number | null;
} {
  const validRecords = Array.isArray(records)
    ? records.filter((rec): rec is RexProgramStatusRecord => !!rec && typeof rec === "object" && typeof rec.state === "string")
    : [];
  if (!validRecords.length) return { status: "idle", title: null, stateChangeSeq: 0, progress: null };

  let best = validRecords[0]!;
  let maxTs = 0;
  for (const rec of validRecords) {
    const ts = typeof rec.updated_at === "string" && rec.updated_at ? Date.parse(rec.updated_at) : 0;
    if (Number.isFinite(ts) && ts > maxTs) maxTs = ts;
    const pRec = statusPriority(rec.state);
    const pBest = statusPriority(best.state);
    const bestTs = typeof best.updated_at === "string" && best.updated_at ? Date.parse(best.updated_at) || 0 : 0;
    if (pRec > pBest || (pRec === pBest && ts >= bestTs)) {
      best = rec;
    }
  }

  const status = mapOscState(best.state);
  const rawTitle = typeof best.msg === "string" && best.msg.trim() ? best.msg : typeof best.title === "string" ? best.title : "";
  const title = rawTitle.trim() || null;
  const progress = status === "working" || status === "waiting_input" ? normalizeProgress(best.progress) : null;
  return {
    status,
    title,
    stateChangeSeq: maxTs > 0 ? Math.floor(maxTs) : validRecords.length,
    progress,
  };
}

export function mapRexKey(key: string): string {
  const lower = key.trim().toLowerCase();
  if (lower === "enter" || lower === "return") return "enter";
  if (lower === "esc" || lower === "escape") return "escape";
  if (lower === "c-c" || lower === "ctrl+c") return "ctrl+c";
  if (lower === "c-d" || lower === "ctrl+d") return "ctrl+d";
  if (lower === "c-z" || lower === "ctrl+z") return "ctrl+z";
  if (lower === "bspace" || lower === "backspace") return "backspace";
  if (lower === "tab") return "tab";
  if (lower === "space") return "space";
  if (lower === "down" || lower === "up" || lower === "left" || lower === "right") return lower;
  return lower;
}

function extractConversationId(...candidates: Array<string | null | undefined>): string | null {
  for (const raw of candidates) {
    if (!raw) continue;
    const m = /--conversation(?:=|\s+)([A-Za-z0-9_-]{8,128})/.exec(raw);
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
  private readCmdlineFn: (pid: number) => string[] | null;
  private eventReconnectBaseMs: number;
  private blockSessionMap = new Map<string, string>();
  private blockStatusMap = new Map<string, AgentStatus>();
  private wakeEventReconnect: (() => void) | null = null;

  constructor(opts: RexAdapterOptions) {
    this.runner = opts.runner;
    this.session = sanitizeRexServer(opts.rexServer);
    this.readCmdlineFn = opts.readCmdline ?? defaultReadLinuxCmdline;
    this.eventReconnectBaseMs = Math.max(10, opts.eventReconnectBaseMs ?? DEFAULT_EVENT_RECONNECT_BASE_MS);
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

  private readProcessCmdlines(
    proc: RexProcessInfo | null,
    onlyWrappers: boolean,
    cache?: Map<number, string[] | null>,
  ): string[][] {
    const candidates = [proc?.foreground, proc?.child];
    const seenPids = new Set<number>();
    const out: string[][] = [];
    for (const candidate of candidates) {
      if (!candidate || typeof candidate.pid !== "number" || seenPids.has(candidate.pid)) continue;
      seenPids.add(candidate.pid);
      if (onlyWrappers) {
        const tok = normalizeBinaryToken(candidate.name || candidate.argv0 || candidate.path);
        if (!tok || !RUNTIME_WRAPPERS.has(tok)) continue;
      }
      let cmd: string[] | null;
      if (cache?.has(candidate.pid)) {
        cmd = cache.get(candidate.pid) ?? null;
      } else {
        cmd = this.readCmdlineFn(candidate.pid);
        cache?.set(candidate.pid, cmd);
      }
      if (cmd && cmd.length > 0) out.push(cmd);
    }
    return out;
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
    // If Rex server just came online while event stream was backing off, reconnect immediately.
    this.wakeEventReconnect?.();

    const sessions = Array.isArray(lsParsed.sessions) ? lsParsed.sessions : [];
    const validSessions = sessions
      .map((s) => ({
        sessionId: typeof s?.session_id === "string" ? s.session_id : "",
        sessionLabel: typeof s?.label === "string" ? s.label : null,
      }))
      .filter((s) => s.sessionId && !s.sessionId.startsWith("-"));

    const nextBlockSessionMap = new Map<string, string>();
    const nextBlockStatusMap = new Map<string, AgentStatus>();

    const sessionBlocks = await mapWithConcurrency(validSessions, INSPECT_CONCURRENCY, async ({ sessionId, sessionLabel }) => {
      const blkRes = await this.runner("rex", [...this.serverArgs(), "block", "ls", "-s", sessionId, "--json"], {
        timeoutMs: 5_000,
      });
      if (blkRes.code !== 0) return [];
      const blkParsed = parseJsonSafe<{
        blocks?: Array<{
          block_id?: string;
          label?: string;
          creator_name?: string;
          window_id?: string;
        }>;
      }>(blkRes.stdout);
      const blocks = Array.isArray(blkParsed?.blocks) ? blkParsed.blocks : [];
      return blocks
        .filter(
          (b) =>
            typeof b?.block_id === "string" &&
            b.block_id &&
            !b.block_id.startsWith("-") &&
            b.creator_name === "com.superlogical.terminal",
        )
        .map((blk) => ({ sessionId, sessionLabel, blk }));
    });

    const flatBlocks = sessionBlocks.flat();
    const inspected = await mapWithConcurrency<
      (typeof flatBlocks)[number],
      HerdrDiscoveredAgent | null
    >(flatBlocks, INSPECT_CONCURRENCY, async ({ sessionId, sessionLabel, blk }) => {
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

      const cmdlineCache = new Map<number, string[] | null>();
      let cmdlines: string[][] = [];
      let agent = detectRexAgentKind(proc, records, blk.label);
      if (!agent) {
        cmdlines = this.readProcessCmdlines(proc, true, cmdlineCache);
        if (cmdlines.length > 0) {
          agent = detectRexAgentKind(proc, records, blk.label, cmdlines);
        }
      }
      if (!agent) return null;
      if (agent === "agy") {
        cmdlines = this.readProcessCmdlines(proc, false, cmdlineCache);
      }

      const mapped = mapRexProgramStatus(records);
      nextBlockStatusMap.set(blockId, mapped.status);
      const portsRes = await this.runner(
        "rex",
        [...this.serverArgs(), "block", "call", "-s", sessionId, "-b", blockId, "ports"],
        { timeoutMs: 2_000 },
      ).catch(() => ({ code: 1, stdout: "", stderr: "" }));
      const devPorts = portsRes.code === 0 ? parseRexPortsResponse(parseJsonSafe(portsRes.stdout)) : [];
      const cwd = proc?.foreground?.cwd || proc?.child?.cwd || process.cwd();
      const title = mapped.title || (typeof blk.label === "string" && blk.label !== "shell" ? blk.label : sessionLabel);
      const convId = extractConversationId(...cmdlines.map((c) => c.join(" ")), title, blk.label, sessionLabel);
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
        ...(devPorts.length > 0 ? { devPorts } : {}),
        ...(mapped.progress !== null ? { progress: mapped.progress } : {}),
        ...(mapped.status === "error" && mapped.title ? { errorDetail: mapped.title } : {}),
      } satisfies HerdrDiscoveredAgent;
    });

    const discovered = inspected.filter((item): item is HerdrDiscoveredAgent => item !== null);
    this.blockSessionMap = nextBlockSessionMap;
    this.blockStatusMap = nextBlockStatusMap;
    return { ok: true, agents: discovered };
  }

  private isValidPaneId(paneId: string): boolean {
    return !!paneId && !paneId.startsWith("-");
  }

  async deliverPrompt(paneId: string, text: string): Promise<MultiplexerPromptResult> {
    if (!this.isValidPaneId(paneId)) return { ok: false, error: "unavailable", detail: "invalid paneId" };
    if (this.blockStatusMap.get(paneId) === "waiting_input") {
      return { ok: false, error: "agent_blocked" };
    }
    const sent = await this.sendText(paneId, text, 10_000);
    if (!sent) return { ok: false, error: "unavailable", detail: "rex send failed" };
    const entered = await this.sendKeys(paneId, ["enter"], 5_000);
    if (!entered) return { ok: false, error: "unavailable", detail: "rex send-key enter failed" };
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
    const res = await this.runner("rex", [...this.serverArgs(), "send-key", ...this.scopeArgs(paneId), "--", ...mapped], {
      timeoutMs,
    });
    return res.code === 0;
  }

  async capturePane(paneId: string, lines = 60): Promise<string | null> {
    if (!this.isValidPaneId(paneId)) return null;
    const maxLines = Math.max(1, lines);
    const formatReq = JSON.stringify({ format: "text", trim: true, unwrap: true, max_bytes: CAPTURE_TAIL_BYTES });
    const fmtRes = await this.runner(
      "rex",
      [...this.serverArgs(), "block", "call", ...this.scopeArgs(paneId), "format", formatReq],
      { timeoutMs: 3_000 },
    );
    if (fmtRes.code === 0) {
      const fmt = parseJsonSafe<{ content?: string; id?: number; total?: number; eof?: boolean }>(fmtRes.stdout);
      if (fmt && typeof fmt.content === "string") {
        if (typeof fmt.id !== "number") {
          const allLines = fmt.content.replace(/\r?\n$/, "").split(/\r?\n/);
          return allLines.slice(-maxLines).join("\n");
        }

        // `id` is present whenever more scrollback remains (including when JSON escaping exceeded `max_bytes`).
        // Jump straight to the tail and read until `eof === true` so newest lines are never truncated.
        let offset =
          typeof fmt.total === "number"
            ? Math.max(0, fmt.total - CAPTURE_TAIL_BYTES)
            : Buffer.byteLength(fmt.content, "utf8");
        const blobMaxBytes = CAPTURE_TAIL_BYTES * 4;
        let tailText = "";
        let reachedEof = false;
        for (let iter = 0; iter < 8; iter++) {
          const blobReq = JSON.stringify({ id: fmt.id, offset, max_bytes: blobMaxBytes });
          const blobRes = await this.runner(
            "rex",
            [...this.serverArgs(), "block", "call", ...this.scopeArgs(paneId), "blob_read", blobReq],
            { timeoutMs: 3_000 },
          );
          if (blobRes.code !== 0) break;
          const blob = parseJsonSafe<{ data?: string; eof?: boolean; total?: number }>(blobRes.stdout);
          if (!blob || typeof blob.data !== "string") break;
          tailText += blob.data;
          if (tailText.length > CAPTURE_TAIL_BYTES * 2) {
            tailText = tailText.slice(-CAPTURE_TAIL_BYTES * 2);
          }
          if (blob.eof) {
            reachedEof = true;
            break;
          }
          const advanced = Buffer.byteLength(blob.data, "utf8");
          if (advanced <= 0) break;
          offset += advanced;
        }
        if (reachedEof) {
          const allLines = tailText.replace(/\r?\n$/, "").split(/\r?\n/);
          return allLines.slice(-maxLines).join("\n");
        }
      }
    }

    // Fallback when `format` is unavailable or `blob_read` could not reach EOF
    const res = await this.runner(
      "rex",
      [...this.serverArgs(), "capture", ...this.scopeArgs(paneId), "--trim", "--unwrap"],
      { timeoutMs: 3_000 },
    );
    if (res.code !== 0) return null;
    const allLines = res.stdout.replace(/\r?\n$/, "").split(/\r?\n/);
    return allLines.slice(-maxLines).join("\n");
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
    let child: RexEventsChild | null = null;
    let currentOnData: ((chunk: Buffer | string) => void) | null = null;
    let reconnectTimer: NodeJS.Timeout | null = null;
    let attempt = 0;

    const clearReconnectTimer = () => {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const scheduleReconnect = () => {
      if (closed || reconnectTimer) return;
      const mult = Math.min(12, Math.pow(2, Math.min(attempt, 4)));
      const delay = Math.min(MAX_EVENT_RECONNECT_MS, this.eventReconnectBaseMs * mult);
      attempt++;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (!closed) connect();
      }, delay);
      reconnectTimer.unref?.();
    };

    const connect = () => {
      if (closed) return;
      clearReconnectTimer();
      const decoder = new StringDecoder("utf8");
      const maxEventLineBytes = 64 * 1024;
      let buf = "";
      let discardingOversizeLine = false;
      let exited = false;
      let nextChild: RexEventsChild;
      try {
        nextChild = this.spawnEventsFn("rex", [...this.serverArgs(), "--autostart=false", "events", "--all", "--json"]);
      } catch {
        scheduleReconnect();
        return;
      }
      child = nextChild;

      const handleDisconnect = () => {
        if (exited) return;
        exited = true;
        if (child === nextChild) {
          child = null;
          currentOnData = null;
        }
        if (!closed) scheduleReconnect();
      };

      nextChild.on("error", () => {
        /* Keep error handler attached across teardown so async ENOENT never crashes rp-host */
        handleDisconnect();
      });
      nextChild.once("exit", handleDisconnect);
      nextChild.once("close", handleDisconnect);
      nextChild.stdout?.on("error", () => {
        /* Ignore stream errors during teardown */
      });

      const onData = (chunk: Buffer | string) => {
        if (closed) return;
        const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
        if (!text) return;
        let remaining = text;
        if (discardingOversizeLine) {
          const nlIdx = remaining.indexOf("\n");
          if (nlIdx < 0) return;
          discardingOversizeLine = false;
          remaining = remaining.slice(nlIdx + 1);
          if (!remaining) return;
        }
        buf += remaining;
        while (!closed) {
          const nl = buf.indexOf("\n");
          if (nl < 0) {
            if (Buffer.byteLength(buf, "utf8") > maxEventLineBytes) {
              buf = "";
              discardingOversizeLine = true;
            }
            break;
          }
          const rawLine = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (Buffer.byteLength(rawLine, "utf8") > maxEventLineBytes) {
            continue;
          }
          const line = rawLine.trim();
          if (line) {
            attempt = 0;
            const ev = parseJsonSafe<{ type?: string; event?: string }>(line);
            const evType = ev?.type || ev?.event;
            if (!evType || RELEVANT_REX_EVENT_TYPES.has(evType)) {
              onChange();
            }
          }
        }
      };
      currentOnData = onData;
      nextChild.stdout?.on("data", onData);
    };

    const wake = () => {
      if (!closed && !child && reconnectTimer) {
        attempt = 0;
        connect();
      }
    };
    this.wakeEventReconnect = wake;

    connect();

    return () => {
      closed = true;
      if (this.wakeEventReconnect === wake) {
        this.wakeEventReconnect = null;
      }
      clearReconnectTimer();
      const target = child;
      const listener = currentOnData;
      child = null;
      currentOnData = null;
      try {
        if (listener) target?.stdout?.removeListener("data", listener);
        // Only signal a process that exists. A spawn whose ENOENT has not been delivered yet still holds a
        // pid-less libuv handle, and killing it sends the signal to process group 0: rex missing killed the
        // whole caller (test runner first, then the host) instead of a child that never started.
        const pid = target?.pid;
        if (target && typeof pid === "number" && pid > 0) {
          let settled = false;
          const killTimer = setTimeout(() => {
            if (settled) return;
            settled = true;
            try {
              target.kill("SIGKILL");
            } catch {
              /* ignore */
            }
          }, 500);
          killTimer.unref?.();
          const clearKill = () => {
            settled = true;
            clearTimeout(killTimer);
          };
          target.once("exit", clearKill);
          target.once("close", clearKill);
          target.kill("SIGTERM");
        }
      } catch {
        /* ignore */
      }
    };
  }
}
