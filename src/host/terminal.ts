import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { MultiplexerAdapter } from "./bridge/multiplexer.ts";
import type { HostManager } from "./manager.ts";
import { HostError } from "./validate.ts";

const execFileAsync = promisify(execFile);

const MAX_PANE_ID_LEN = 128;
const PANE_ID_RE = /^[A-Za-z0-9._:%-]+$/;
const MAX_CAPTURE_BYTES = 32 * 1024;
export const TMUX_CAPTURE_MAX_BUFFER = 2 * 1024 * 1024;
const MAX_INPUT_TEXT_LEN = 2048;
const MAX_KEYS_PER_REQUEST = 16;
const ANSI_CSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_OSC_RE = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

export const ALLOWED_TERM_KEYS = new Set([
  "Enter",
  "Escape",
  "Tab",
  "C-c",
  "C-d",
  "C-z",
  "Up",
  "Down",
  "Left",
  "Right",
  "BSpace",
  "Space",
]);

export interface ResolvedTerminalPane {
  adapter: Pick<MultiplexerAdapter, "name" | "capturePane" | "sendText" | "sendKeys">;
  paneId: string;
}

export type TerminalPaneResolver = (paneId: string, backend?: string) => ResolvedTerminalPane | null;
export type TerminalAdapterResolver = (backend: "herdr" | "rex") => ResolvedTerminalPane["adapter"] | null;

export interface HostTermSnapshotRequest {
  paneId: string;
  backend?: string;
  lines?: number;
  ifNoneMatch?: string;
}

export interface HostTermSnapshotResult {
  paneId: string;
  content: string;
  ok: boolean;
  truncated?: boolean;
  etag?: string;
  unchanged?: boolean;
  error?: string;
}

export interface HostTermInputRequest {
  paneId: string;
  backend?: string;
  text?: string;
  keys?: string[];
}

export interface HostTermInputResult {
  ok: boolean;
  error?: string;
}

export interface HostTerminalDeps {
  redactContent: boolean;
  manager?: Pick<HostManager, "list">;
  resolvePane?: TerminalPaneResolver;
  resolveAdapter?: TerminalAdapterResolver;
  execTmux?: (args: string[], timeoutMs: number) => Promise<string>;
}

export function validatePaneId(raw: string): string {
  const paneId = String(raw ?? "").trim();
  if (!paneId || paneId.length > MAX_PANE_ID_LEN || paneId.startsWith("-") || !PANE_ID_RE.test(paneId)) {
    throw new HostError("bad_request", "invalid paneId");
  }
  return paneId;
}

export function stripAnsi(raw: string): string {
  return raw.replace(ANSI_OSC_RE, "").replace(ANSI_CSI_RE, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function clampCaptureTail(raw: string): { content: string; truncated: boolean } {
  const cleaned = stripAnsi(raw);
  const buf = Buffer.from(cleaned, "utf8");
  if (buf.length <= MAX_CAPTURE_BYTES) {
    return { content: cleaned, truncated: false };
  }
  // Keep the most recent tail lines within MAX_CAPTURE_BYTES without splitting a UTF-8 sequence.
  let start = buf.length - MAX_CAPTURE_BYTES;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) {
    start++;
  }
  let slice = buf.subarray(start).toString("utf8");
  const nl = slice.indexOf("\n");
  if (nl >= 0 && nl < slice.length - 1) {
    slice = slice.slice(nl + 1);
  }
  return { content: slice, truncated: true };
}

async function defaultExecTmux(args: string[], timeoutMs: number): Promise<string> {
  const { stdout } = await execFileAsync("tmux", args, {
    timeout: timeoutMs,
    maxBuffer: TMUX_CAPTURE_MAX_BUFFER,
    windowsHide: true,
  });
  return String(stdout ?? "");
}

function resolveManagedTarget(
  paneId: string,
  backend: string | undefined,
  deps: HostTerminalDeps,
): { kind: "adapter"; target: ResolvedTerminalPane } | { kind: "tmux"; session: string } {
  const resolved = deps.resolvePane?.(paneId, backend);
  if (resolved) {
    return { kind: "adapter", target: resolved };
  }
  const spawned = deps.manager?.list() ?? [];
  for (const rec of spawned) {
    if (rec.herdr?.paneId && rec.herdr.paneId === paneId && (!backend || backend === "herdr")) {
      const adapter = deps.resolveAdapter?.("herdr");
      if (adapter) {
        return { kind: "adapter", target: { adapter, paneId: rec.herdr.paneId } };
      }
    }
    if (rec.rex?.blockId && rec.rex.blockId === paneId && (!backend || backend === "rex")) {
      const adapter = deps.resolveAdapter?.("rex");
      if (adapter) {
        return { kind: "adapter", target: { adapter, paneId: rec.rex.blockId } };
      }
    }
    if (rec.tmuxSession && rec.tmuxSession === paneId && (!backend || backend === "tmux")) {
      return { kind: "tmux", session: rec.tmuxSession };
    }
  }
  throw new HostError("not_found", "unknown or unmanaged terminal pane");
}

function computeSnapshotEtag(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex").slice(0, 16);
}

function formatSnapshotResult(
  paneId: string,
  captured: string,
  ifNoneMatch: string | undefined,
): HostTermSnapshotResult {
  const { content, truncated } = clampCaptureTail(captured);
  const etag = computeSnapshotEtag(content);
  if (ifNoneMatch && ifNoneMatch === etag) {
    return { paneId, content: "", ok: true, etag, unchanged: true };
  }
  return { paneId, content, ok: true, etag, ...(truncated ? { truncated: true } : {}) };
}

export async function snapshotHostTerminal(
  req: HostTermSnapshotRequest,
  deps: HostTerminalDeps,
): Promise<HostTermSnapshotResult> {
  if (deps.redactContent) {
    throw new HostError("bad_request", "terminal access disabled when redactContent is active");
  }
  const paneId = validatePaneId(req.paneId);
  const rawLines = typeof req.lines === "number" && Number.isFinite(req.lines) ? req.lines : 120;
  const lines = Math.max(10, Math.min(500, Math.floor(rawLines)));
  const ifNoneMatch = typeof req.ifNoneMatch === "string" && req.ifNoneMatch.trim() ? req.ifNoneMatch.trim().slice(0, 64) : undefined;
  const target = resolveManagedTarget(paneId, req.backend, deps);

  if (target.kind === "adapter") {
    const captured = await target.target.adapter.capturePane(target.target.paneId, lines);
    if (captured === null) {
      return { paneId, content: "", ok: false, error: "failed to capture terminal pane" };
    }
    return formatSnapshotResult(paneId, captured, ifNoneMatch);
  }

  const execTmux = deps.execTmux ?? defaultExecTmux;
  try {
    const captured = await execTmux(["capture-pane", "-p", "-t", target.session, "-S", `-${lines}`], 4_000);
    return formatSnapshotResult(paneId, captured, ifNoneMatch);
  } catch (e) {
    return { paneId, content: "", ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export async function sendHostTerminalInput(
  req: HostTermInputRequest,
  deps: HostTerminalDeps,
): Promise<HostTermInputResult> {
  if (deps.redactContent) {
    throw new HostError("bad_request", "terminal access disabled when redactContent is active");
  }
  const paneId = validatePaneId(req.paneId);
  const text = typeof req.text === "string" ? req.text : undefined;
  const keys = Array.isArray(req.keys) ? req.keys : undefined;

  if (text !== undefined) {
    if (text.length > MAX_INPUT_TEXT_LEN) {
      throw new HostError("bad_request", "terminal input text exceeds maximum length");
    }
    if (text.includes("\0")) {
      throw new HostError("bad_request", "terminal input text contains NUL byte");
    }
  }
  if (keys !== undefined) {
    if (keys.length > MAX_KEYS_PER_REQUEST) {
      throw new HostError("bad_request", "too many terminal keys in one request");
    }
    for (const k of keys) {
      if (typeof k !== "string" || !ALLOWED_TERM_KEYS.has(k)) {
        throw new HostError("bad_request", `unsupported terminal key: ${String(k)}`);
      }
    }
  }
  const hasText = typeof text === "string" && text.length > 0;
  const hasKeys = Array.isArray(keys) && keys.length > 0;
  if (!hasText && !hasKeys) {
    throw new HostError("bad_request", "missing text or keys");
  }

  const target = resolveManagedTarget(paneId, req.backend, deps);
  if (target.kind === "adapter") {
    if (hasText) {
      const ok = await target.target.adapter.sendText(target.target.paneId, text!, 4_000);
      if (!ok) return { ok: false, error: "failed to send text to pane" };
    }
    if (hasKeys) {
      const ok = await target.target.adapter.sendKeys(target.target.paneId, keys!, 4_000);
      if (!ok) return { ok: false, error: "failed to send keys to pane" };
    }
    return { ok: true };
  }

  const execTmux = deps.execTmux ?? defaultExecTmux;
  try {
    if (hasText) {
      await execTmux(["send-keys", "-t", target.session, "-l", "--", text!], 4_000);
    }
    if (hasKeys) {
      for (const key of keys!) {
        await execTmux(["send-keys", "-t", target.session, key], 4_000);
      }
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
