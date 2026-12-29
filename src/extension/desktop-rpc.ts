// Bridge to Gentle Shell's in-process `gentle-shell.desktop-rpc/v1` Pi extension via `/gentle:desktop` + widget responses.
import crypto from "node:crypto";

export const DESKTOP_RPC_SCHEMA = "gentle-shell.desktop-rpc/v1";
export const DESKTOP_RPC_COMMAND = "/gentle:desktop";
export const DESKTOP_RPC_WIDGET_KEY = "gentle-desktop-rpc";
const DEFAULT_RPC_TIMEOUT_MS = 2_500;
const MAX_PENDING_RPCS = 32;

export interface DesktopRpcResponse {
  ok: boolean;
  data?: unknown;
  error?: { code?: string; message?: string };
}

interface PendingRpc {
  resolve: (res: DesktopRpcResponse) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface DesktopRpcSender {
  sendUserMessage?: (content: string, opts?: { expandPromptTemplates?: boolean }) => unknown;
  getCommands?: () => ReadonlyArray<{ name?: string; source?: string }>;
}

/**
 * Verifies that the active Pi session actually registered the `/gentle:desktop` extension command.
 * Prevents leaking raw JSON RPC frames to the LLM on pre-v0.1.37 or plain Pi sessions.
 */
export function hasDesktopRpcCommand(pi: DesktopRpcSender | null | undefined): boolean {
  if (!pi || typeof pi.getCommands !== "function") return false;
  try {
    const cmds = pi.getCommands();
    return Array.isArray(cmds) && cmds.some((c) => c && c.source === "extension" && c.name === "gentle:desktop");
  } catch {
    return false;
  }
}

export class DesktopRpcBridge {
  private pending = new Map<string, PendingRpc>();
  private callQueue: Promise<void> = Promise.resolve();
  private queuedCount = 0;
  private disposed = false;

  /** Observe `setWidget("gentle-desktop-rpc", lines)` and resolve matching `requestId` waiters. */
  onWidget(lines: string[] | undefined): void {
    if (this.disposed || !lines || lines.length === 0) return;
    const raw = lines.join("\n").trim();
    if (!raw || !raw.startsWith("{")) return;
    let parsed: Record<string, unknown>;
    try {
      const json: unknown = JSON.parse(raw);
      if (!json || typeof json !== "object" || Array.isArray(json)) return;
      parsed = json as Record<string, unknown>;
    } catch {
      return;
    }
    if (parsed.schema && parsed.schema !== DESKTOP_RPC_SCHEMA) return;
    const reqId = typeof parsed.requestId === "string" ? parsed.requestId : "";
    if (!reqId) return;
    const waiter = this.pending.get(reqId);
    if (!waiter) return;
    this.pending.delete(reqId);
    clearTimeout(waiter.timer);
    if (parsed.ok === true) {
      waiter.resolve({ ok: true, data: parsed.data });
    } else {
      const errObj =
        parsed.error && typeof parsed.error === "object" && !Array.isArray(parsed.error)
          ? (parsed.error as Record<string, unknown>)
          : {};
      waiter.resolve({
        ok: false,
        error: {
          code: typeof errObj.code === "string" ? errObj.code : "failed",
          message: typeof errObj.message === "string" ? errObj.message : "desktop-rpc error",
        },
      });
    }
  }

  /**
   * Calls a `gentle-shell.desktop-rpc/v1` method and awaits its correlated widget response.
   * Serializes invocations via an internal promise queue so concurrent callers never race on `pi.sendUserMessage()`.
   */
  async call(
    pi: DesktopRpcSender,
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  ): Promise<DesktopRpcResponse | null> {
    if (this.disposed || typeof pi?.sendUserMessage !== "function" || !hasDesktopRpcCommand(pi)) return null;
    if (this.queuedCount >= MAX_PENDING_RPCS) {
      return { ok: false, error: { code: "busy", message: "too many concurrent desktop-rpc requests" } };
    }
    this.queuedCount++;
    const run = (): Promise<DesktopRpcResponse | null> => {
      if (this.disposed) {
        return Promise.resolve({ ok: false, error: { code: "disposed", message: "session disposed" } });
      }
      if (typeof pi?.sendUserMessage !== "function" || !hasDesktopRpcCommand(pi)) {
        return Promise.resolve(null);
      }
      return this.dispatchSingle(pi, method, params, timeoutMs);
    };
    const resultPromise = this.callQueue.then(run, run);
    this.callQueue = resultPromise.then(
      () => {},
      () => {},
    );
    try {
      return await resultPromise;
    } finally {
      this.queuedCount = Math.max(0, this.queuedCount - 1);
    }
  }

  private dispatchSingle(
    pi: DesktopRpcSender,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<DesktopRpcResponse | null> {
    const requestId = `rp-${crypto.randomBytes(6).toString("hex")}`;
    const payload = JSON.stringify({
      schema: DESKTOP_RPC_SCHEMA,
      requestId,
      method,
      params,
    });

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(requestId)) {
          resolve(null);
        }
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(requestId, { resolve, timer });
      try {
        const maybePromise = pi.sendUserMessage!(`${DESKTOP_RPC_COMMAND} ${payload}`, {
          expandPromptTemplates: true,
        });
        if (maybePromise && typeof (maybePromise as Promise<unknown>).catch === "function") {
          void (maybePromise as Promise<unknown>).catch(() => {
            if (this.pending.delete(requestId)) {
              clearTimeout(timer);
              resolve(null);
            }
          });
        }
      } catch {
        if (this.pending.delete(requestId)) {
          clearTimeout(timer);
          resolve(null);
        }
      }
    });
  }

  dispose(): void {
    this.disposed = true;
    for (const [, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.resolve({ ok: false, error: { code: "disposed", message: "session disposed" } });
    }
    this.pending.clear();
  }
}
