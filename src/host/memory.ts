// Bounded, loopback-first Engram HTTP client for rp-host (`host.memory.query`).
import type { HostConfig } from "./config.ts";
import { HostError, resolveWithinRoots } from "./validate.ts";
import { truncateBytes } from "../shared/util.ts";

export interface HostMemoryQueryRequest {
  cwd?: string;
  project?: string;
  allProjects?: boolean;
  query?: string;
  limit?: number;
}

export interface HostMemoryObservation {
  id: number;
  type: string;
  title: string;
  content: string;
  project?: string | null;
  scope?: string;
  topicKey?: string | null;
  revisionCount?: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface HostMemoryResult {
  project: string | null;
  observations: HostMemoryObservation[];
  hasMore: boolean;
  error?: string;
}

export interface HostMemoryQueryOptions {
  redactContent?: boolean;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const DEFAULT_LIMIT = 40;
const MAX_LIMIT = 100;
const DEFAULT_TIMEOUT_MS = 8_000;
const MAX_RESPONSE_BYTES = 512 * 1024;
const MAX_TITLE_BYTES = 240;
const MAX_CONTENT_BYTES = 8 * 1024;
const MAX_ERROR_BYTES = 500;
const MAX_PROJECT_LEN = 128;

class EngramResponseTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Engram response exceeded ${maxBytes} bytes`);
    this.name = "EngramResponseTooLargeError";
  }
}

function isLoopbackHost(hostname: string): boolean {
  const norm = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return norm === "127.0.0.1" || norm === "localhost" || norm === "::1";
}

export function resolveEngramBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const rawUrl = env.ENGRAM_URL?.trim();
  if (rawUrl) {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new HostError("bad_request", "invalid ENGRAM_URL");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new HostError("bad_request", "ENGRAM_URL must use http or https");
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new HostError("bad_request", "ENGRAM_URL must not contain credentials, query, or hash");
    }
    if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname)) {
      throw new HostError("bad_request", "non-loopback ENGRAM_URL must use https");
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${cleanPath}`;
  }
  const rawPort = env.ENGRAM_PORT?.trim();
  const parsedPort = rawPort && /^\d+$/.test(rawPort) ? Number.parseInt(rawPort, 10) : 7437;
  const port = parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : 7437;
  return `http://127.0.0.1:${port}`;
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  const rawContentLength = res.headers?.get?.("content-length");
  if (rawContentLength) {
    const contentLength = Number(rawContentLength.trim());
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      try {
        await res.body?.cancel();
      } catch {
        /* ignore */
      }
      throw new EngramResponseTooLargeError(maxBytes);
    }
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new EngramResponseTooLargeError(maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* ignore */
    }
  }
  return Buffer.concat(chunks).toString("utf8");
}

function classifyFetchError(err: unknown, baseUrl: string): { unreachable: boolean; error: string } {
  if ((err as Error)?.name === "AbortError") {
    return { unreachable: true, error: "Engram request timed out" };
  }
  const codes: string[] = [];
  const messages: string[] = [];
  const visited = new Set<unknown>();
  const inspect = (cur: unknown, depth: number): void => {
    if (!cur || typeof cur !== "object" || visited.has(cur) || depth > 5) return;
    visited.add(cur);
    const rec = cur as { code?: unknown; message?: unknown; cause?: unknown; errors?: unknown };
    if (typeof rec.code === "string" && rec.code) codes.push(rec.code);
    if (typeof rec.message === "string" && rec.message) messages.push(rec.message);
    if (rec.cause) inspect(rec.cause, depth + 1);
    if (Array.isArray(rec.errors)) {
      for (const sub of rec.errors) inspect(sub, depth + 1);
    }
  };
  inspect(err, 0);

  const combined = [...codes, ...messages].join(" ");
  if (/redirect/i.test(combined)) {
    return {
      unreachable: false,
      error: truncateBytes(`Engram rejected redirect from ${baseUrl}`, MAX_ERROR_BYTES).text,
    };
  }
  if (
    /\b(?:ERR_TLS|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO_VERIFY|CERT_|SSL_|TLS_)/i.test(combined) ||
    /certificate|self[- ]signed|\btls\b|\bssl\b|handshake/i.test(combined)
  ) {
    const detail = messages[messages.length - 1] || codes[0] || "certificate verification failed";
    return {
      unreachable: false,
      error: truncateBytes(`Engram TLS error for ${baseUrl}: ${detail}`, MAX_ERROR_BYTES).text,
    };
  }
  if (/ECONNREFUSED/i.test(combined)) {
    return {
      unreachable: true,
      error: truncateBytes(`Engram is not running at ${baseUrl} (start it with \`engram serve\`)`, MAX_ERROR_BYTES).text,
    };
  }
  const detail = codes[0] || messages[messages.length - 1] || "";
  return {
    unreachable: true,
    error: truncateBytes(
      `Engram is not running or unreachable at ${baseUrl} (start it with \`engram serve\`)${detail ? `: ${detail}` : ""}`,
      MAX_ERROR_BYTES,
    ).text,
  };
}

function parseObservations(raw: unknown): HostMemoryObservation[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as Record<string, unknown>).observations)
      ? ((raw as Record<string, unknown>).observations as unknown[])
      : [];
  const out: HostMemoryObservation[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const id = typeof o.id === "number" && Number.isInteger(o.id) ? o.id : null;
    if (id === null) continue;
    const titleRaw = typeof o.title === "string" ? o.title : "";
    const contentRaw = typeof o.content === "string" ? o.content : "";
    const type = typeof o.type === "string" && o.type.trim() ? o.type.trim() : "observation";
    const project = typeof o.project === "string" && o.project.trim() ? o.project.trim() : null;
    const scope = typeof o.scope === "string" && o.scope.trim() ? o.scope.trim() : undefined;
    const topicKey =
      typeof o.topic_key === "string" && o.topic_key.trim()
        ? o.topic_key.trim()
        : typeof o.topicKey === "string" && o.topicKey.trim()
          ? o.topicKey.trim()
          : null;
    const revRaw = o.revision_count ?? o.revisionCount;
    const revisionCount =
      typeof revRaw === "number" && Number.isInteger(revRaw) && revRaw >= 0 ? revRaw : undefined;
    const createdAt =
      typeof o.created_at === "string"
        ? o.created_at
        : typeof o.createdAt === "string"
          ? o.createdAt
          : undefined;
    const updatedAt =
      typeof o.updated_at === "string"
        ? o.updated_at
        : typeof o.updatedAt === "string"
          ? o.updatedAt
          : undefined;
    out.push({
      id,
      type,
      title: truncateBytes(titleRaw, MAX_TITLE_BYTES).text,
      content: truncateBytes(contentRaw, MAX_CONTENT_BYTES).text,
      project,
      ...(scope ? { scope } : {}),
      topicKey,
      ...(revisionCount !== undefined ? { revisionCount } : {}),
      ...(createdAt ? { createdAt } : {}),
      ...(updatedAt ? { updatedAt } : {}),
    });
  }
  return out;
}

export async function queryHostMemory(
  cfg: HostConfig,
  req: HostMemoryQueryRequest,
  opts: HostMemoryQueryOptions = {},
): Promise<HostMemoryResult> {
  if (opts.redactContent) {
    throw new HostError("bad_request", "memory access disabled in redacted mode");
  }
  const env = opts.env ?? process.env;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const baseUrl = resolveEngramBaseUrl(env);
  const token = env.ENGRAM_HTTP_TOKEN?.trim();

  let resolvedCwd: string | null = null;
  if (typeof req.cwd === "string" && req.cwd.trim()) {
    resolvedCwd = resolveWithinRoots(cfg, req.cwd.trim());
  }

  const limit =
    typeof req.limit === "number" && Number.isFinite(req.limit)
      ? Math.max(1, Math.min(MAX_LIMIT, Math.floor(req.limit)))
      : DEFAULT_LIMIT;
  const query = typeof req.query === "string" ? req.query.trim().slice(0, 200) : "";

  const engramGet = async (
    urlPath: string,
  ): Promise<{ ok: true; status: number; json: unknown } | { ok: false; unreachable: boolean; error: string }> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const headers: Record<string, string> = { Accept: "application/json" };
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetchImpl(`${baseUrl}${urlPath}`, {
        method: "GET",
        headers,
        redirect: "error",
        signal: controller.signal,
      });
      const text = await readBoundedText(res, MAX_RESPONSE_BYTES);
      let json: unknown;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        return { ok: false, unreachable: false, error: `Engram returned HTTP ${res.status} without JSON` };
      }
      if (!res.ok) {
        const rawErr =
          json && typeof json === "object" && typeof (json as Record<string, unknown>).error === "string"
            ? ((json as Record<string, unknown>).error as string)
            : `Engram HTTP ${res.status}`;
        return { ok: false, unreachable: false, error: truncateBytes(rawErr, MAX_ERROR_BYTES).text };
      }
      return { ok: true, status: res.status, json };
    } catch (err) {
      if (err instanceof EngramResponseTooLargeError) {
        return { ok: false, unreachable: false, error: err.message };
      }
      const classified = classifyFetchError(err, baseUrl);
      return { ok: false, unreachable: classified.unreachable, error: classified.error };
    } finally {
      clearTimeout(timer);
    }
  };

  let project: string | null = null;
  const allProjects = req.allProjects === true;
  if (!allProjects) {
    const explicit = typeof req.project === "string" ? req.project.trim().slice(0, MAX_PROJECT_LEN) : "";
    if (explicit) {
      project = explicit;
    } else if (resolvedCwd) {
      const projRes = await engramGet(`/project/current?cwd=${encodeURIComponent(resolvedCwd)}`);
      if (!projRes.ok) {
        if (!projRes.unreachable && /not found/i.test(projRes.error)) {
          return { project: null, observations: [], hasMore: false };
        }
        return { project: null, observations: [], hasMore: false, error: projRes.error };
      }
      if (projRes.json && typeof projRes.json === "object" && !Array.isArray(projRes.json)) {
        const obj = projRes.json as Record<string, unknown>;
        const isAmbiguous =
          (Array.isArray(obj.available_projects) && obj.available_projects.length > 0) ||
          obj.project_source === "ambiguous";
        if (isAmbiguous) {
          return { project: null, observations: [], hasMore: false };
        }
        const p = obj.project;
        if (typeof p === "string" && p.trim()) {
          project = p.trim().slice(0, MAX_PROJECT_LEN);
        }
      }
      if (!project) {
        // Fail closed: never escalate a project-scoped query to all_projects=true when unresolved/ambiguous.
        return { project: null, observations: [], hasMore: false };
      }
    } else {
      return { project: null, observations: [], hasMore: false };
    }
  }

  const scope = allProjects ? "all_projects=true" : `project=${encodeURIComponent(project!)}`;
  const recent = query.length === 0;
  const endpoint = recent
    ? `/observations/recent?${scope}&limit=${limit + 1}`
    : `/search?q=${encodeURIComponent(query)}&${scope}&limit=${limit}`;

  const dataRes = await engramGet(endpoint);
  if (!dataRes.ok) {
    if (!dataRes.unreachable && project && /not found/i.test(dataRes.error)) {
      return { project, observations: [], hasMore: false };
    }
    return { project, observations: [], hasMore: false, error: dataRes.error };
  }

  const parsed = parseObservations(dataRes.json);
  if (recent) {
    const hasMore = parsed.length > limit;
    return { project, observations: parsed.slice(0, limit), hasMore };
  }
  return { project, observations: parsed.slice(0, limit), hasMore: false };
}
