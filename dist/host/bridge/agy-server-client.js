// Sanctioned Connect HTTP+JSON client for Antigravity's ConversationService.
// Uses ONLY explicitly supplied ANTIGRAVITY_LS_ADDRESS (validated loopback-only)
// and ANTIGRAVITY_CSRF_TOKEN — never probes ports or reads undocumented local services.
const LOOPBACK_ADDRESS_RE = /^(?:127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/i;
const INVALID_CSRF_TOKEN_RE = /[^\x21-\x7e\t ]/;
export const AGY_SERVER_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const AGY_SERVER_MAX_ERROR_BYTES = 4 * 1024;
const AGY_SERVER_DEFAULT_TIMEOUT_MS = 8_000;
const AGY_SERVER_MAX_TIMEOUT_MS = 300_000;
function clampPositiveFiniteInt(raw, fallback, max) {
    if (raw === undefined || typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
        return fallback;
    }
    return Math.min(max, Math.max(1, Math.floor(raw)));
}
function asConversation(value) {
    if (!value || typeof value !== "object" || Array.isArray(value))
        return null;
    const rec = value;
    if (typeof rec.id !== "string" || !rec.id)
        return null;
    return rec;
}
async function readTruncatedErrorText(res, maxBytes) {
    if (!res.body || typeof res.body.getReader !== "function") {
        const text = await res.text();
        return Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8");
    }
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done)
                break;
            if (!value || value.byteLength === 0)
                continue;
            const remaining = maxBytes - total;
            if (remaining <= 0) {
                await reader.cancel().catch(() => { });
                break;
            }
            if (value.byteLength >= remaining) {
                chunks.push(value.subarray(0, remaining));
                total += remaining;
                await reader.cancel().catch(() => { });
                break;
            }
            chunks.push(value);
            total += value.byteLength;
        }
    }
    finally {
        reader.releaseLock();
    }
    return Buffer.concat(chunks, total).toString("utf8");
}
async function readBoundedResponseText(res, maxBytes, label) {
    const clRaw = res.headers.get("content-length");
    if (clRaw !== null) {
        const cl = Number(clRaw);
        if (Number.isFinite(cl) && cl > maxBytes) {
            try {
                await res.body?.cancel();
            }
            catch {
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
    const chunks = [];
    let total = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done)
                break;
            if (value && value.byteLength > 0) {
                total += value.byteLength;
                if (total > maxBytes) {
                    await reader.cancel().catch(() => { });
                    throw new Error(`${label} response exceeds ${maxBytes} bytes`);
                }
                chunks.push(value);
            }
        }
    }
    finally {
        reader.releaseLock();
    }
    return Buffer.concat(chunks, total).toString("utf8");
}
/**
 * Validate that an Antigravity LS address is strictly `host:port` on loopback.
 * Returns normalized `http://<host>:<port>` base URL or null if invalid.
 */
export function normalizeLoopbackLsAddress(raw) {
    if (typeof raw !== "string")
        return null;
    const trimmed = raw.trim();
    const match = LOOPBACK_ADDRESS_RE.exec(trimmed);
    if (!match)
        return null;
    const port = Number(match[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535)
        return null;
    return `http://${trimmed}`;
}
export class AgyServerClient {
    baseUrl;
    csrfToken;
    timeoutMs;
    maxResponseBytes;
    constructor(opts) {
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
        this.maxResponseBytes = clampPositiveFiniteInt(opts.maxResponseBytes, AGY_SERVER_MAX_RESPONSE_BYTES, AGY_SERVER_MAX_RESPONSE_BYTES);
    }
    async call(method, body) {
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
            if (!rawText.trim())
                return {};
            const parsed = JSON.parse(rawText);
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                return {};
            }
            return parsed;
        }
        finally {
            clearTimeout(timer);
        }
    }
    async createConversation(req = {}) {
        const res = await this.call("CreateConversation", req);
        return asConversation(res.conversation);
    }
    async listConversations(req = {}) {
        const res = await this.call("ListConversations", req);
        const conversations = Array.isArray(res.conversations)
            ? res.conversations.map(asConversation).filter((c) => c !== null)
            : [];
        return {
            conversations,
            ...(typeof res.nextPageToken === "string" && res.nextPageToken ? { nextPageToken: res.nextPageToken } : {}),
        };
    }
    async getConversation(conversationId) {
        const res = await this.call("GetConversation", {
            conversationId,
        });
        return asConversation(res) ?? asConversation(res.conversation);
    }
    async updateConversation(conversationId, annotations) {
        const res = await this.call("UpdateConversation", {
            conversationId,
            annotations,
        });
        return asConversation(res) ?? asConversation(res.conversation);
    }
    async deleteConversation(conversationId) {
        await this.call("DeleteConversation", { conversationId });
    }
}
/**
 * Create an `AgyServerClient` strictly from sanctioned environment variables
 * (`ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN`). Returns null if absent or invalid.
 */
export function createAgyServerClientFromEnv(env = process.env, timeoutMs) {
    const address = env.ANTIGRAVITY_LS_ADDRESS;
    const csrfToken = env.ANTIGRAVITY_CSRF_TOKEN;
    if (!address || !csrfToken)
        return null;
    try {
        return new AgyServerClient({ address, csrfToken, timeoutMs });
    }
    catch {
        return null;
    }
}
