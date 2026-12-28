// getBranch() → agent.snapshot (last 200 entries, bounded by byte budget, normalized).
import { LIMITS, normalizeContentBlock, normalizeMessage, truncateJsonValue } from "./forwarder.js";
import { toEpochMs, truncateBytes } from "../shared/util.js";
export const SNAPSHOT_LIMIT = 200;
export const MAX_SNAPSHOT_BYTES = 220 * 1024;
export const EARLIER_HISTORY_LIMIT = 50;
export const MAX_EARLIER_HISTORY_LIMIT = 200;
export const MAX_EARLIER_HISTORY_BYTES = 180_000;
function at(entry) {
    const t = entry?.timestamp;
    if (typeof t === "number")
        return toEpochMs(t);
    if (typeof t === "string") {
        const p = Date.parse(t);
        if (!Number.isNaN(p))
            return toEpochMs(p);
    }
    return Math.round(Date.now());
}
function normalizeSummary(summary) {
    if (typeof summary === "string") {
        const t = truncateBytes(summary, LIMITS.summaryMaxBytes);
        return t.truncated ? { summary: t.text, truncated: true } : { summary: t.text };
    }
    return { summary };
}
function normalizeCustomContent(content) {
    if (typeof content === "string")
        return truncateBytes(content, LIMITS.resultMaxBytes).text;
    if (Array.isArray(content))
        return content.map((b) => normalizeContentBlock(b, LIMITS.resultMaxBytes));
    if (content && typeof content === "object")
        return truncateJsonValue(content, LIMITS.resultMaxBytes).value;
    return content;
}
/** Map one Pi session entry to the wire Entry, or null when it should not be shown. */
export function toSnapshotEntry(entry, redact, opts) {
    if (!entry || typeof entry !== "object")
        return null;
    const eid = String(entry.id ?? "");
    switch (entry.type) {
        case "message": {
            const m = entry.message;
            const role = m?.role;
            let kind = null;
            if (role === "user")
                kind = "user";
            else if (role === "assistant")
                kind = "assistant";
            else if (role === "toolResult")
                kind = "tool_result";
            else if (role === "bashExecution")
                kind = "bash";
            else if (role === "custom")
                kind = "custom";
            else if (role === "compactionSummary")
                kind = "compaction";
            else if (role === "branchSummary")
                kind = "branch_summary";
            if (!kind)
                return null;
            if (redact)
                return { eid, kind, at: at(entry), msg: { role } };
            return { eid, kind, at: at(entry), msg: normalizeMessage(m, LIMITS.resultMaxBytes, opts) };
        }
        case "compaction":
            return { eid, kind: "compaction", at: at(entry), msg: redact ? {} : normalizeSummary(entry.summary) };
        case "branch_summary":
            return { eid, kind: "branch_summary", at: at(entry), msg: redact ? {} : normalizeSummary(entry.summary) };
        case "model_change":
            return { eid, kind: "model_change", at: at(entry), msg: { provider: entry.provider, modelId: entry.modelId } };
        case "custom_message":
            if (entry.customType === "rp-direct-qr")
                return null;
            return {
                eid,
                kind: "custom",
                at: at(entry),
                msg: redact ? {} : { customType: entry.customType, content: normalizeCustomContent(entry.content) },
            };
        default:
            return null;
    }
}
export function buildSnapshotEntries(branch, redact, maxBytes = MAX_SNAPSHOT_BYTES, opts) {
    const picked = [];
    let truncated = false;
    let totalBytes = 2; // []
    for (let i = branch.length - 1; i >= 0; i--) {
        const s = toSnapshotEntry(branch[i], redact, opts);
        if (!s)
            continue;
        if (picked.length >= SNAPSHOT_LIMIT) {
            truncated = true;
            break;
        }
        const serializedBytes = Buffer.byteLength(JSON.stringify(s), "utf8");
        const extra = serializedBytes + (picked.length > 0 ? 1 : 0);
        if (totalBytes + extra > maxBytes) {
            if (picked.length === 0) {
                const msgBudget = Math.max(512, maxBytes - 512);
                const bounded = { ...s, msg: truncateJsonValue(s.msg, msgBudget).value };
                if (totalBytes + Buffer.byteLength(JSON.stringify(bounded), "utf8") <= maxBytes) {
                    picked.push(bounded);
                }
            }
            truncated = true;
            break;
        }
        picked.push(s);
        totalBytes += extra;
    }
    picked.reverse();
    const historyBefore = truncated && picked.length > 0 && picked[0].eid ? picked[0].eid.slice(0, 256) : null;
    return { entries: picked, truncated, historyBefore };
}
/**
 * Stateless backward pager over Pi's `getBranch()` entries strictly before `beforeCursor` (`eid`).
 * Preserves pre-compaction turns, honors `redact`, and caps count (<=200) and serialized bytes (<=180 KB).
 */
export function buildEarlierHistoryEntries(branch, beforeCursor, redact, limit = EARLIER_HISTORY_LIMIT, maxBytes = MAX_EARLIER_HISTORY_BYTES, opts) {
    const cursor = typeof beforeCursor === "string" ? beforeCursor.trim() : "";
    if (!cursor || !Array.isArray(branch) || branch.length === 0) {
        return { entries: [], historyBefore: null, hasMore: false };
    }
    const cursorIdx = branch.findIndex((entry) => entry && typeof entry === "object" && String(entry.id ?? "") === cursor);
    if (cursorIdx <= 0) {
        return { entries: [], historyBefore: null, hasMore: false };
    }
    const maxItems = Math.min(MAX_EARLIER_HISTORY_LIMIT, Math.max(1, typeof limit === "number" && Number.isFinite(limit) ? Math.floor(limit) : EARLIER_HISTORY_LIMIT));
    const byteBudget = Math.min(MAX_EARLIER_HISTORY_BYTES, Math.max(2048, maxBytes));
    const picked = [];
    let hasMore = false;
    let totalBytes = 2; // []
    for (let i = cursorIdx - 1; i >= 0; i--) {
        const s = toSnapshotEntry(branch[i], redact, opts);
        if (!s)
            continue;
        if (picked.length >= maxItems) {
            hasMore = true;
            break;
        }
        const serializedBytes = Buffer.byteLength(JSON.stringify(s), "utf8");
        const extra = serializedBytes + (picked.length > 0 ? 1 : 0);
        if (totalBytes + extra > byteBudget) {
            if (picked.length === 0) {
                const msgBudget = Math.max(512, byteBudget - 512);
                const bounded = { ...s, msg: truncateJsonValue(s.msg, msgBudget).value };
                if (totalBytes + Buffer.byteLength(JSON.stringify(bounded), "utf8") <= byteBudget) {
                    picked.push(bounded);
                }
                for (let j = i - 1; j >= 0; j--) {
                    if (toSnapshotEntry(branch[j], redact, opts)) {
                        hasMore = true;
                        break;
                    }
                }
            }
            else {
                hasMore = true;
            }
            break;
        }
        picked.push(s);
        totalBytes += extra;
    }
    picked.reverse();
    const historyBefore = hasMore && picked.length > 0 && picked[0].eid ? picked[0].eid.slice(0, 256) : null;
    return { entries: picked, historyBefore, hasMore: hasMore && historyBefore !== null };
}
/** Collect all toolCall/toolResult IDs present in a snapshot so subagent replay knows which finished tasks remain visible. */
export function collectSnapshotToolCallIds(entries) {
    const ids = new Set();
    for (const entry of entries) {
        if (!entry.msg || typeof entry.msg !== "object")
            continue;
        const msg = entry.msg;
        if (entry.kind === "tool_result" && typeof msg.toolCallId === "string" && msg.toolCallId) {
            ids.add(msg.toolCallId);
            continue;
        }
        if (entry.kind === "assistant" && Array.isArray(msg.content)) {
            for (const block of msg.content) {
                if (block &&
                    typeof block === "object" &&
                    block.type === "toolCall" &&
                    typeof block.id === "string") {
                    const id = block.id;
                    if (id)
                        ids.add(id);
                }
            }
        }
    }
    return ids;
}
