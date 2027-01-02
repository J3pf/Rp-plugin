import crypto from "node:crypto";
import http from "node:http";
import { HostError } from "./validate.ts";

const ALLOWED_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const MAX_REQ_BODY_BYTES = 512 * 1024;
const INLINE_RES_BODY_BYTES = 512 * 1024;
const STREAM_CHUNK_BYTES = 512 * 1024;
const MAX_RES_BODY_BYTES = 10 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;

const STRIP_REQ_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "authorization",
  "cookie",
  "content-length",
]);

const STRIP_RES_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "set-cookie",
]);

export interface HostTunnelHttpReq {
  port: number;
  method: string;
  path: string;
  headers: Record<string, string>;
  bodyBase64?: string;
}

export interface HostTunnelHttpChunk {
  streamId: string;
  seq: number;
  dataBase64: string;
  done: boolean;
}

export interface HostTunnelHttpRes {
  status: number;
  headers: Record<string, string>;
  bodyBase64?: string;
  streamId?: string;
  error?: string;
}

export interface HostTunnelDeps {
  redactContent: boolean;
  allowedPorts: () => Set<number>;
  timeoutMs?: number;
  onChunks?: (chunks: HostTunnelHttpChunk[]) => void;
  /** Aborted when the parent host WebSocket closes or stops, destroying any in-flight loopback request. */
  signal?: AbortSignal;
}

function validatePath(raw: string): string {
  const p = String(raw ?? "");
  if (!p.startsWith("/") || p.startsWith("//") || p.length > 4096 || /[\r\n\0]/.test(p)) {
    throw new HostError("bad_request", "invalid tunnel request path");
  }
  return p;
}

function sanitizeReqHeaders(headers: Record<string, string> | undefined, port: number, bodyLen: number): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(headers ?? {})) {
    const key = rawKey.toLowerCase();
    if (!/^[a-z0-9-]+$/.test(key)) continue;
    if (STRIP_REQ_HEADERS.has(key) || key.startsWith("proxy-")) continue;
    const val = String(rawVal ?? "");
    if (/[\r\n\0]/.test(val)) continue;
    out[key] = val;
  }
  // Keep Host pinned to localhost:<port> so Vite/Next.js dev servers accept the request while TCP is pinned to loopback.
  out.host = `localhost:${port}`;
  if (bodyLen > 0) {
    out["content-length"] = String(bodyLen);
  }
  return out;
}

function sanitizeResHeaders(headers: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    const key = rawKey.toLowerCase();
    if (STRIP_RES_HEADERS.has(key) || key.startsWith("proxy-")) continue;
    if (rawVal === undefined) continue;
    out[key] = Array.isArray(rawVal) ? rawVal.join(", ") : String(rawVal);
  }
  return out;
}

function makeAbortError(): NodeJS.ErrnoException {
  const err = new Error("tunnel request aborted") as NodeJS.ErrnoException;
  err.code = "ABORT_ERR";
  return err;
}

function sendLoopbackHttp(
  host: "127.0.0.1" | "::1",
  family: 4 | 6,
  port: number,
  method: string,
  reqPath: string,
  headers: Record<string, string>,
  body: Buffer,
  timeoutMs: number,
  onChunks?: (chunks: HostTunnelHttpChunk[]) => void,
  signal?: AbortSignal,
): Promise<HostTunnelHttpRes> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeAbortError());
      return;
    }
    let settled = false;
    let activeRes: http.IncomingMessage | null = null;
    let deadlineTimer: NodeJS.Timeout | undefined;
    const cleanup = () => {
      if (deadlineTimer) {
        clearTimeout(deadlineTimer);
        deadlineTimer = undefined;
      }
      signal?.removeEventListener("abort", onAbort);
    };
    const finish = (res: HostTunnelHttpRes) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(res);
    };
    const fail = (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    let req: http.ClientRequest | null = null;
    const onAbort = () => {
      if (settled) return;
      fail(makeAbortError());
      req?.destroy();
      activeRes?.destroy();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    req = http.request(
      {
        host,
        family,
        port,
        method,
        path: reqPath,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        activeRes = res;
        const chunks: Buffer[] = [];
        let total = 0;
        let overflowed = false;

        res.on("data", (chunk: Buffer) => {
          if (overflowed || settled) return;
          total += chunk.length;
          if (total > MAX_RES_BODY_BYTES) {
            overflowed = true;
            req?.destroy();
            res.destroy();
            finish({
              status: 413,
              headers: { "content-type": "text/plain; charset=utf-8" },
              bodyBase64: Buffer.from("Preview response exceeds 10 MiB tunnel limit", "utf8").toString("base64"),
            });
            return;
          }
          chunks.push(chunk);
        });

        res.on("end", () => {
          if (overflowed || settled) return;
          const buf = chunks.length > 0 ? Buffer.concat(chunks, total) : Buffer.alloc(0);
          const safeHeaders = sanitizeResHeaders(res.headers);
          if (buf.length > INLINE_RES_BODY_BYTES && onChunks) {
            const streamId = crypto.randomBytes(12).toString("hex");
            const frames: HostTunnelHttpChunk[] = [];
            let seq = 0;
            for (let offset = 0; offset < buf.length; offset += STREAM_CHUNK_BYTES) {
              const end = Math.min(offset + STREAM_CHUNK_BYTES, buf.length);
              frames.push({
                streamId,
                seq,
                dataBase64: buf.subarray(offset, end).toString("base64"),
                done: end >= buf.length,
              });
              seq++;
            }
            onChunks(frames);
            finish({
              status: res.statusCode ?? 200,
              headers: safeHeaders,
              streamId,
            });
            return;
          }
          if (buf.length > INLINE_RES_BODY_BYTES && !onChunks) {
            finish({
              status: 413,
              headers: { "content-type": "text/plain; charset=utf-8" },
              bodyBase64: Buffer.from("Preview response exceeds 512 KiB inline tunnel limit", "utf8").toString("base64"),
            });
            return;
          }
          finish({
            status: res.statusCode ?? 200,
            headers: safeHeaders,
            ...(buf.length > 0 ? { bodyBase64: buf.toString("base64") } : {}),
          });
        });

        res.on("close", () => {
          if (overflowed || settled) return;
          if (!res.complete) {
            const err = new Error("local dev server closed connection prematurely") as NodeJS.ErrnoException;
            err.code = "ECONNRESET";
            fail(err);
          }
        });

        res.on("error", (err) => {
          if (!overflowed) fail(err as NodeJS.ErrnoException);
        });
      },
    );

    const triggerTimeout = () => {
      if (settled) return;
      settled = true;
      cleanup();
      req?.destroy();
      activeRes?.destroy();
      resolve({
        status: 504,
        headers: { "content-type": "text/plain; charset=utf-8" },
        error: "local dev server timed out",
      });
    };

    deadlineTimer = setTimeout(triggerTimeout, timeoutMs);
    deadlineTimer.unref?.();

    req.on("timeout", triggerTimeout);

    req.on("error", (err) => fail(err as NodeJS.ErrnoException));
    if (body.length > 0) req.write(body);
    req.end();
  });
}

export async function handleTunnelHttpRequest(
  req: HostTunnelHttpReq,
  deps: HostTunnelDeps,
): Promise<HostTunnelHttpRes> {
  if (deps.redactContent) {
    throw new HostError("bad_request", "preview tunnel disabled when redactContent is active");
  }
  const port = Number(req.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new HostError("bad_request", "invalid tunnel port");
  }
  if (!deps.allowedPorts().has(port)) {
    throw new HostError("bad_request", `port ${port} is not in active devPorts allowlist`);
  }
  const method = String(req.method ?? "").toUpperCase();
  if (!ALLOWED_METHODS.has(method)) {
    throw new HostError("bad_request", `unsupported HTTP method: ${method}`);
  }
  const reqPath = validatePath(req.path);
  let body: Buffer = Buffer.alloc(0);
  if (typeof req.bodyBase64 === "string" && req.bodyBase64.length > 0) {
    body = Buffer.from(req.bodyBase64, "base64");
    if (body.length > MAX_REQ_BODY_BYTES) {
      throw new HostError("bad_request", "tunnel request body exceeds 512 KiB limit");
    }
  }
  if (deps.signal?.aborted) {
    return {
      status: 499,
      headers: { "content-type": "text/plain; charset=utf-8" },
      error: "tunnel request aborted",
    };
  }
  const headers = sanitizeReqHeaders(req.headers, port, body.length);
  const timeoutMs = Math.max(1_000, Math.min(30_000, deps.timeoutMs ?? DEFAULT_TIMEOUT_MS));

  try {
    return await sendLoopbackHttp("127.0.0.1", 4, port, method, reqPath, headers, body, timeoutMs, deps.onChunks, deps.signal);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ABORT_ERR" || deps.signal?.aborted) {
      return {
        status: 499,
        headers: { "content-type": "text/plain; charset=utf-8" },
        error: "tunnel request aborted",
      };
    }
    if (code === "ECONNREFUSED") {
      try {
        return await sendLoopbackHttp("::1", 6, port, method, reqPath, headers, body, timeoutMs, deps.onChunks, deps.signal);
      } catch (err6) {
        const code6 = (err6 as NodeJS.ErrnoException)?.code;
        if (code6 === "ABORT_ERR" || deps.signal?.aborted) {
          return {
            status: 499,
            headers: { "content-type": "text/plain; charset=utf-8" },
            error: "tunnel request aborted",
          };
        }
        return {
          status: 502,
          headers: { "content-type": "text/plain; charset=utf-8" },
          error: `local dev server unreachable on port ${port}: ${err6 instanceof Error ? err6.message : String(err6)}`,
        };
      }
    }
    return {
      status: 502,
      headers: { "content-type": "text/plain; charset=utf-8" },
      error: `local dev server error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
