// Bridge to Gentle Shell's in-process `gentle-shell.desktop-rpc/v1` Pi extension via `/gentle:desktop` + widget responses.
import crypto from "node:crypto";

export const DESKTOP_RPC_SCHEMA = "gentle-shell.desktop-rpc/v1";
export const DESKTOP_RPC_COMMAND = "/gentle:desktop";
export const DESKTOP_RPC_WIDGET_KEY = "gentle-desktop-rpc";
const DEFAULT_RPC_TIMEOUT_MS = 2_500;
const MAX_PENDING_RPCS = 32;

export interface DesktopRpcResponse {
  ok: boolean;
  data?: any;
  error?: { code?: string; message?: string };
}

interface PendingRpc {
  resolve: (res: DesktopRpcResponse) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface DesktopRpcSender {
  sendUserMessage?: (content: string, opts?: { expandPromptTemplates?: boolean }) => unknown;
}

export class DesktopRpcBridge {
  private pending = new Map<string, PendingRpc>();
  private disposed = false;

  /** Observe `setWidget("gentle-desktop-rpc", lines)` and resolve matching `requestId` waiters. */
  onWidget(lines: string[] | undefined): void {
    if (this.disposed || !lines || lines.length === 0) return;
    const raw = lines.join("\n").trim();
    if (!raw || !raw.startsWith("{")) return;
    let parsed: Record<string, any>;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object") return;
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
      const errObj = parsed.error && typeof parsed.error === "object" ? parsed.error : {};
      waiter.resolve({
        ok: false,
        error: {
          code: typeof errObj.code === "string" ? errObj.code : "failed",
          message: typeof errObj.message === "string" ? errObj.message : "desktop-rpc error",
        },
      });
    }
  }

  /** Calls a `gentle-shell.desktop-rpc/v1` method and awaits its correlated widget response. */
  async call(
    pi: DesktopRpcSender,
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  ): Promise<DesktopRpcResponse | null> {
    if (this.disposed || typeof pi?.sendUserMessage !== "function") return null;
    if (this.pending.size >= MAX_PENDING_RPCS) {
      return { ok: false, error: { code: "busy", message: "too many concurrent desktop-rpc requests" } };
    }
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
