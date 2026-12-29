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
export const AGY_SERVER_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const AGY_SERVER_MAX_ERROR_BYTES = 4 * 1024;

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
    const token = typeof opts.csrfToken === "string" ? opts.csrfToken.trim() : "";
    if (!token || /[\r\n\x00-\x1f]/.test(token)) {
      throw new Error("ANTIGRAVITY_CSRF_TOKEN is required and must be a single-line header value");
    }
    this.baseUrl = baseUrl;
    this.csrfToken = token;
    this.timeoutMs = opts.timeoutMs ?? 8_000;
    this.maxResponseBytes = opts.maxResponseBytes ?? AGY_SERVER_MAX_RESPONSE_BYTES;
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
        signal: ac.signal,
      });
      if (!res.ok) {
        const errText = await readBoundedResponseText(res, AGY_SERVER_MAX_ERROR_BYTES, `ConversationService.${method}`).catch(() => "");
        throw new Error(`ConversationService.${method} failed (HTTP ${res.status}): ${errText.slice(0, 200)}`);
      }
      const rawText = await readBoundedResponseText(res, this.maxResponseBytes, `ConversationService.${method}`);
      return JSON.parse(rawText) as T;
    } finally {
      clearTimeout(timer);
    }
  }

  async createConversation(req: CreateAgyConversationRequest = {}): Promise<AgyServerConversation | null> {
    const res = await this.call<{ conversation?: AgyServerConversation }>("CreateConversation", req as Record<string, unknown>);
    return res.conversation ?? null;
  }

  async listConversations(
    req: ListAgyConversationsRequest = {},
  ): Promise<{ conversations: AgyServerConversation[]; nextPageToken?: string }> {
    const res = await this.call<{ conversations?: AgyServerConversation[]; nextPageToken?: string }>(
      "ListConversations",
      req as Record<string, unknown>,
    );
    return {
      conversations: Array.isArray(res.conversations) ? res.conversations : [],
      ...(typeof res.nextPageToken === "string" && res.nextPageToken ? { nextPageToken: res.nextPageToken } : {}),
    };
  }

  async getConversation(conversationId: string): Promise<AgyServerConversation | null> {
    const res = await this.call<AgyServerConversation & { conversation?: AgyServerConversation }>("GetConversation", {
      conversationId,
    });
    if (res && typeof res.id === "string") return res;
    return res?.conversation ?? null;
  }

  async updateConversation(
    conversationId: string,
    annotations: AgyConversationAnnotations,
  ): Promise<AgyServerConversation | null> {
    const res = await this.call<AgyServerConversation & { conversation?: AgyServerConversation }>(
      "UpdateConversation",
      { conversationId, annotations },
    );
    if (res && typeof res.id === "string") return res;
    return res?.conversation ?? null;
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
