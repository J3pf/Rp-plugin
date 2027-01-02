// Sanctioned Connect HTTP+JSON client for Antigravity's ConversationService.
// Uses ONLY explicitly supplied ANTIGRAVITY_LS_ADDRESS (validated loopback-only)
// and ANTIGRAVITY_CSRF_TOKEN — never probes ports or reads undocumented local services.

export interface AgyConversationMetadata {
  createTime?: string;
  projectId?: string;
  environmentId?: string;
  parentConversationId?: string;
  rootConversationId?: string;
  tags?: string[];
}

export interface AgyConversationAnnotations {
  title?: string;
  tags?: string[];
  archived?: boolean;
  pinned?: boolean;
  starred?: boolean;
  conversationGroupId?: string;
}

export interface AgyConversationState {
  summary?: string;
  runState?: "RUN_STATE_IDLE" | "RUN_STATE_RUNNING" | "RUN_STATE_CANCELLING" | string;
  updateTime?: string;
}

export interface AgyServerConversation {
  id: string;
  metadata?: AgyConversationMetadata;
  annotations?: AgyConversationAnnotations;
  state?: AgyConversationState;
}

export interface CreateAgyConversationRequest {
  projectId?: string;
  environmentId?: string;
  title?: string;
  tags?: string[];
  model?: string;
  prompt?: Array<{ text: string }>;
}

export interface ListAgyConversationsRequest {
  pageSize?: number;
  pageToken?: string;
  projectId?: string;
  parentConversationId?: string;
  tags?: string[];
  includeArchived?: boolean;
}

const LOOPBACK_ADDRESS_RE = /^(?:127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/i;
const INVALID_CSRF_TOKEN_RE = /[^\x21-\x7e\t ]/;
export const AGY_SERVER_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const AGY_SERVER_MAX_ERROR_BYTES = 4 * 1024;
const AGY_SERVER_DEFAULT_TIMEOUT_MS = 8_000;
const AGY_SERVER_MAX_TIMEOUT_MS = 300_000;

function clampPositiveFiniteInt(raw: number | undefined, fallback: number, max: number): number {
  if (raw === undefined || typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    return fallback;
  }
  return Math.min(max, Math.max(1, Math.floor(raw)));
}

function asConversation(value: unknown): AgyServerConversation | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const rec = value as Record<string, unknown>;
  if (typeof rec.id !== "string" || !rec.id) return null;
  return rec as unknown as AgyServerConversation;
}

async function readTruncatedErrorText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body || typeof res.body.getReader !== "function") {
    const text = await res.text();
    return Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8");
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      if (remaining <= 0) {
        await reader.cancel().catch(() => {});
        break;
      }
      if (value.byteLength >= remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

async function readBoundedResponseText(res: Response, maxBytes: number, label: string): Promise<string> {
  const clRaw = res.headers.get("content-length");
  if (clRaw !== null) {
    const cl = Number(clRaw);
    if (Number.isFinite(cl) && cl > maxBytes) {
      try {
        await res.body?.cancel();
      } catch {
        /* ignore */
      }
      throw new Error(`${label} response exceeds ${maxBytes} bytes`);
    }
  }
  if (!res.body || typeof res.body.getReader !== "function") {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`${label} response exceeds ${maxBytes} bytes`);
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`${label} response exceeds ${maxBytes} bytes`);
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

/**
 * Validate that an Antigravity LS address is strictly `host:port` on loopback.
 * Returns normalized `http://<host>:<port>` base URL or null if invalid.
 */
export function normalizeLoopbackLsAddress(raw: string | undefined | null): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const match = LOOPBACK_ADDRESS_RE.exec(trimmed);
  if (!match) return null;
  const port = Number(match[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return `http://${trimmed}`;
}

export class AgyServerClient {
  readonly baseUrl: string;
  private readonly csrfToken: string;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;

  constructor(opts: { address: string; csrfToken: string; timeoutMs?: number; maxResponseBytes?: number }) {
    const baseUrl = normalizeLoopbackLsAddress(opts.address);
    if (!baseUrl) {
      throw new Error("ANTIGRAVITY_LS_ADDRESS must be a valid loopback host:port");
    }
    if (typeof opts.csrfToken !== "string" || /[\r\n]/.test(opts.csrfToken)) {
      throw new Error("ANTIGRAVITY_CSRF_TOKEN is required and must be a single-line ASCII header value");
    }
    const token = opts.csrfToken.trim();
    if (!token || INVALID_CSRF_TOKEN_RE.test(token)) {
      throw new Error("ANTIGRAVITY_CSRF_TOKEN is required and must be a single-line ASCII header value");
    }
    this.baseUrl = baseUrl;
    this.csrfToken = token;
    this.timeoutMs = clampPositiveFiniteInt(opts.timeoutMs, AGY_SERVER_DEFAULT_TIMEOUT_MS, AGY_SERVER_MAX_TIMEOUT_MS);
    this.maxResponseBytes = clampPositiveFiniteInt(
      opts.maxResponseBytes,
      AGY_SERVER_MAX_RESPONSE_BYTES,
      AGY_SERVER_MAX_RESPONSE_BYTES,
    );
  }

  private async call<T>(method: string, body: Record<string, unknown>): Promise<T> {
    if (!/^[A-Za-z0-9_]+$/.test(method)) {
      throw new Error(`invalid ConversationService method: ${method}`);
    }
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.timeoutMs);
    timer.unref?.();
    try {
      const res = await fetch(`${this.baseUrl}/product.v1.ConversationService/${method}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": this.csrfToken,
        },
        body: JSON.stringify(body),
        redirect: "error",
        signal: ac.signal,
      });
      if (!res.ok) {
        const errText = await readTruncatedErrorText(res, AGY_SERVER_MAX_ERROR_BYTES).catch(() => "");
        throw new Error(`ConversationService.${method} failed (HTTP ${res.status}): ${errText.slice(0, 200)}`);
      }
      const rawText = await readBoundedResponseText(res, this.maxResponseBytes, `ConversationService.${method}`);
      if (!rawText.trim()) return {} as T;
      const parsed: unknown = JSON.parse(rawText);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return {} as T;
      }
      return parsed as T;
    } finally {
      clearTimeout(timer);
    }
  }

  async createConversation(req: CreateAgyConversationRequest = {}): Promise<AgyServerConversation | null> {
    const res = await this.call<{ conversation?: unknown }>("CreateConversation", req as Record<string, unknown>);
    return asConversation(res.conversation);
  }

  async listConversations(
    req: ListAgyConversationsRequest = {},
  ): Promise<{ conversations: AgyServerConversation[]; nextPageToken?: string }> {
    const res = await this.call<{ conversations?: unknown; nextPageToken?: unknown }>(
      "ListConversations",
      req as Record<string, unknown>,
    );
    const conversations = Array.isArray(res.conversations)
      ? res.conversations.map(asConversation).filter((c): c is AgyServerConversation => c !== null)
      : [];
    return {
      conversations,
      ...(typeof res.nextPageToken === "string" && res.nextPageToken ? { nextPageToken: res.nextPageToken } : {}),
    };
  }

  async getConversation(conversationId: string): Promise<AgyServerConversation | null> {
    const res = await this.call<Record<string, unknown>>("GetConversation", {
      conversationId,
    });
    return asConversation(res) ?? asConversation(res.conversation);
  }

  async updateConversation(
    conversationId: string,
    annotations: AgyConversationAnnotations,
  ): Promise<AgyServerConversation | null> {
    const res = await this.call<Record<string, unknown>>("UpdateConversation", {
      conversationId,
      annotations,
    });
    return asConversation(res) ?? asConversation(res.conversation);
  }

  async deleteConversation(conversationId: string): Promise<void> {
    await this.call<Record<string, unknown>>("DeleteConversation", { conversationId });
  }
}

/**
 * Create an `AgyServerClient` strictly from sanctioned environment variables
 * (`ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN`). Returns null if absent or invalid.
 */
export function createAgyServerClientFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs?: number,
): AgyServerClient | null {
  const address = env.ANTIGRAVITY_LS_ADDRESS;
  const csrfToken = env.ANTIGRAVITY_CSRF_TOKEN;
  if (!address || !csrfToken) return null;
  try {
    return new AgyServerClient({ address, csrfToken, timeoutMs });
  } catch {
    return null;
  }
}
