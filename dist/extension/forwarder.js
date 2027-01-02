import { truncateBytes } from "../shared/util.js";
import { IMAGE_MIMES, lookupInboxBlobMeta, parseMobileAttachmentPaths } from "./attachments.js";
export const FORWARDED_EVENTS = [
    "agent_start",
    "agent_settled",
    "turn_start",
    "turn_end",
    "message_start",
    "message_update",
    "message_end",
    "tool_execution_start",
    "tool_execution_update",
    "tool_execution_end",
    "session_info_changed",
    "model_select",
    "thinking_level_select",
    "session_compact",
];
export const LIMITS = {
    deltaFlushMs: 100,
    updateIntervalMs: 500,
    updateMaxBytes: 8 * 1024,
    resultMaxBytes: 32 * 1024,
    gentleUiDetailsMaxBytes: 64 * 1024,
    thinkingMaxBytes: 16 * 1024,
    toolArgsMaxBytes: 16 * 1024,
    summaryMaxBytes: 16 * 1024,
};
function asRecord(value) {
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}
const TRUNCATED_PREVIEW_OVERHEAD = Buffer.byteLength('{"_truncated":true,"preview":""}', "utf8");
const TRUNCATED_BARE_BYTES = Buffer.byteLength('{"_truncated":true}', "utf8");
/** Truncate a string so `Buffer.byteLength(JSON.stringify(text), "utf8") <= maxJsonBytes` without splitting surrogate pairs. */
function truncateStringToJsonBytes(s, maxJsonBytes) {
    if (maxJsonBytes <= 2)
        return { text: "", truncated: s.length > 0 };
    // Even worst-case 6x JSON escaping (\u0000) fits easily without measuring.
    if (s.length <= Math.floor((maxJsonBytes - 2) / 6)) {
        return { text: s, truncated: false };
    }
    if (Buffer.byteLength(JSON.stringify(s), "utf8") <= maxJsonBytes) {
        return { text: s, truncated: false };
    }
    let lo = 0;
    let hi = Math.min(s.length, maxJsonBytes - 2);
    while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        let end = mid;
        if (end > 0 && end < s.length) {
            const prev = s.charCodeAt(end - 1);
            const next = s.charCodeAt(end);
            if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
                end--;
            }
        }
        if (end <= lo) {
            if (lo + 2 <= hi && Buffer.byteLength(JSON.stringify(s.slice(0, lo + 2)), "utf8") <= maxJsonBytes) {
                lo += 2;
            }
            else {
                break;
            }
            continue;
        }
        if (Buffer.byteLength(JSON.stringify(s.slice(0, end)), "utf8") <= maxJsonBytes) {
            lo = end;
        }
        else {
            hi = end - 1;
        }
    }
    return { text: s.slice(0, lo), truncated: true };
}
/** Bound an arbitrary JSON-serializable value to at most `maxBytes` UTF-8 bytes when serialized with `JSON.stringify`. */
export function truncateJsonValue(value, maxBytes) {
    if (value === undefined || value === null || typeof value === "boolean" || typeof value === "number") {
        return { value, truncated: false };
    }
    if (typeof value === "string") {
        const t = truncateStringToJsonBytes(value, maxBytes);
        return { value: t.text, truncated: t.truncated };
    }
    let serialized;
    try {
        const raw = JSON.stringify(value);
        if (raw === undefined)
            return { value: undefined, truncated: false };
        serialized = raw;
    }
    catch {
        serialized = String(value);
    }
    if (Buffer.byteLength(serialized, "utf8") <= maxBytes) {
        return { value, truncated: false };
    }
    if (typeof value === "object" && !Array.isArray(value)) {
        const src = value;
        const keys = Object.keys(src);
        const perField = Math.max(32, Math.floor((maxBytes - 256) / Math.max(1, keys.length)));
        const copy = {};
        for (const k of keys) {
            const v = src[k];
            if (typeof v === "string") {
                copy[k] = truncateStringToJsonBytes(v, perField).text;
            }
            else {
                copy[k] = v;
            }
        }
        try {
            if (Buffer.byteLength(JSON.stringify(copy), "utf8") <= maxBytes) {
                return { value: copy, truncated: true };
            }
        }
        catch {
            /* fall through to preview */
        }
    }
    if (maxBytes < TRUNCATED_PREVIEW_OVERHEAD) {
        if (maxBytes >= TRUNCATED_BARE_BYTES) {
            return { value: { _truncated: true }, truncated: true };
        }
        return { value: "", truncated: true };
    }
    const previewJsonBudget = maxBytes - (TRUNCATED_PREVIEW_OVERHEAD - 2);
    return {
        value: { _truncated: true, preview: truncateStringToJsonBytes(serialized, previewJsonBudget).text },
        truncated: true,
    };
}
export function normalizeContentBlock(block, maxTextBytes, resolveImageBlock) {
    const b = asRecord(block);
    if (!b)
        return block;
    if (b.type === "image") {
        const resolved = resolveImageBlock?.({
            type: "image",
            data: typeof b.data === "string" ? b.data : undefined,
            mimeType: typeof b.mimeType === "string" ? b.mimeType : undefined,
        });
        if (resolved)
            return resolved;
        const bytes = typeof b.data === "string" ? Math.floor((b.data.length * 3) / 4) : 0;
        return { type: "image_ref", mimeType: b.mimeType, bytes };
    }
    if (b.type === "text" && typeof b.text === "string") {
        const { text, truncated } = truncateBytes(b.text, maxTextBytes);
        return truncated ? { ...b, text, truncated: true } : b;
    }
    if (b.type === "thinking") {
        const budget = Math.min(maxTextBytes, LIMITS.thinkingMaxBytes);
        let out = b;
        let truncated = false;
        if (typeof b.thinking === "string") {
            const t = truncateBytes(b.thinking, budget);
            if (t.truncated) {
                out = { ...out, thinking: t.text, truncated: true };
                truncated = true;
            }
        }
        if (typeof b.text === "string") {
            const t = truncateBytes(b.text, budget);
            if (t.truncated) {
                out = { ...out, text: t.text, truncated: true };
                truncated = true;
            }
        }
        return truncated ? out : b;
    }
    if (b.type === "toolCall" || b.type === "tool_use") {
        const budget = Math.min(maxTextBytes, LIMITS.toolArgsMaxBytes);
        let out = b;
        let truncated = false;
        for (const field of ["arguments", "args", "input"]) {
            if (b[field] !== undefined) {
                const res = truncateJsonValue(b[field], budget);
                if (res.truncated) {
                    out = { ...out, [field]: res.value, truncated: true };
                    truncated = true;
                }
            }
        }
        return truncated ? out : b;
    }
    return b;
}
function inboxImageRefsFromText(text, inboxDir) {
    if (!inboxDir || !text)
        return [];
    const paths = parseMobileAttachmentPaths(text);
    if (paths.length === 0)
        return [];
    const refs = [];
    for (const p of paths) {
        const meta = lookupInboxBlobMeta(p, inboxDir);
        if (!meta || !IMAGE_MIMES.has(meta.mime))
            continue;
        refs.push({
            type: "image_ref",
            blobId: meta.blobId,
            mimeType: meta.mime,
            bytes: meta.size,
            filename: meta.name,
            ...(meta.width ? { width: meta.width } : {}),
            ...(meta.height ? { height: meta.height } : {}),
            ...(meta.sha256 ? { sha256: meta.sha256 } : {}),
        });
    }
    return refs;
}
export function normalizeMessage(msg, maxTextBytes = LIMITS.resultMaxBytes, opts) {
    const m = asRecord(msg);
    if (!m)
        return msg;
    let out = m;
    let changed = false;
    const clone = () => {
        if (!changed) {
            out = { ...m };
            changed = true;
        }
        return out;
    };
    if (Array.isArray(m.content)) {
        const next = m.content.map((b) => normalizeContentBlock(b, maxTextBytes, opts?.resolveImageBlock));
        if (m.role === "user" && opts?.inboxDir) {
            const existingIds = new Set(next
                .filter((b) => b?.type === "image_ref" && typeof b.blobId === "string")
                .map((b) => b.blobId));
            for (const b of next) {
                if (b?.type === "text" && typeof b.text === "string") {
                    for (const ref of inboxImageRefsFromText(b.text, opts.inboxDir)) {
                        if (ref.blobId && !existingIds.has(ref.blobId)) {
                            existingIds.add(ref.blobId);
                            next.push(ref);
                        }
                    }
                }
            }
        }
        clone().content = next;
    }
    else if (typeof m.content === "string") {
        const { text, truncated } = truncateBytes(m.content, maxTextBytes);
        const inboxRefs = m.role === "user" ? inboxImageRefsFromText(m.content, opts?.inboxDir) : [];
        if (inboxRefs.length > 0) {
            const c = clone();
            c.content = [{ type: "text", text }, ...inboxRefs];
            if (truncated)
                c.truncated = true;
        }
        else if (truncated) {
            const c = clone();
            c.content = text;
            c.truncated = true;
        }
    }
    for (const field of ["summary", "output", "command"]) {
        if (typeof m[field] === "string") {
            const { text, truncated } = truncateBytes(m[field], maxTextBytes);
            if (truncated) {
                const c = clone();
                c[field] = text;
                c.truncated = true;
            }
        }
    }
    if (m.details !== undefined) {
        const detailsBudget = m.role === "toolResult" && m.toolName === "gentle_ui"
            ? Math.max(maxTextBytes, LIMITS.gentleUiDetailsMaxBytes)
            : maxTextBytes;
        const d = truncateJsonValue(m.details, detailsBudget);
        if (d.truncated) {
            const c = clone();
            c.details = d.value;
            c.truncated = true;
        }
    }
    return out;
}
export function normalizeToolResult(result, maxBytes, resolveImageBlock, detailsMaxBytes = maxBytes) {
    const rec = asRecord(result);
    if (!rec) {
        if (typeof result === "string") {
            const t = truncateBytes(result, maxBytes);
            return { result: t.text, truncated: t.truncated };
        }
        return { result, truncated: false };
    }
    let truncated = false;
    const out = { ...rec };
    if (Array.isArray(rec.content)) {
        out.content = rec.content.map((b) => {
            const n = normalizeContentBlock(b, maxBytes, resolveImageBlock);
            if (n?.truncated)
                truncated = true;
            return n;
        });
    }
    if (out.details !== undefined) {
        const d = truncateJsonValue(out.details, detailsMaxBytes);
        if (d.truncated) {
            out.details = d.value;
            truncated = true;
        }
    }
    if (truncated)
        out.truncated = true;
    return { result: out, truncated };
}
export class Forwarder {
    d;
    deltas = new Map();
    deltaTimer = null;
    lastUpdateAt = new Map();
    pendingUpdate = new Map();
    disposed = false;
    set;
    clear;
    now;
    constructor(d) {
        this.d = d;
        this.set = d.timers?.set ?? setTimeout;
        this.clear = d.timers?.clear ?? clearTimeout;
        this.now = d.now ?? Date.now;
    }
    handle(name, rawEv) {
        if (this.disposed)
            return;
        const ev = (asRecord(rawEv) ?? {});
        switch (name) {
            case "agent_start":
                this.d.onAgentStart?.();
                return this.d.send({ type: "agent_start" });
            case "agent_settled":
                this.flushDeltas();
                this.d.onAgentSettled?.(!!ev.aborted);
                return this.d.send({ type: "agent_settled", aborted: !!ev.aborted });
            case "turn_start":
                return this.d.send({ type: "turn_start", turnIndex: ev.turnIndex });
            case "turn_end":
                // message/toolResults already travel via message_end
                return this.d.send({ type: "turn_end", turnIndex: ev.turnIndex });
            case "message_start":
                if (this.d.redact)
                    return;
                this.flushDeltas();
                return this.d.send({
                    type: "message_start",
                    message: normalizeMessage(ev.message, LIMITS.resultMaxBytes, {
                        resolveImageBlock: this.d.resolveImageBlock,
                        inboxDir: this.d.inboxDir,
                    }),
                });
            case "message_update":
                if (this.d.redact)
                    return;
                return this.onMessageUpdate(ev);
            case "message_end":
                if (this.d.redact)
                    return;
                this.flushDeltas();
                return this.d.send({
                    type: "message_end",
                    message: normalizeMessage(ev.message, LIMITS.resultMaxBytes, {
                        resolveImageBlock: this.d.resolveImageBlock,
                        inboxDir: this.d.inboxDir,
                    }),
                });
            case "tool_execution_start": {
                const toolName = typeof ev.toolName === "string" ? ev.toolName : "";
                const toolCallId = typeof ev.toolCallId === "string" ? ev.toolCallId : undefined;
                const parentToolCallId = typeof ev.parentToolCallId === "string" ? ev.parentToolCallId : undefined;
                this.d.onToolStart?.(toolName, ev.args, toolCallId, parentToolCallId);
                const boundedArgs = this.d.redact ? undefined : truncateJsonValue(ev.args, LIMITS.toolArgsMaxBytes).value;
                return this.d.send({
                    type: "tool_execution_start",
                    toolCallId: ev.toolCallId,
                    toolName: ev.toolName,
                    ...(this.d.redact ? {} : { args: boundedArgs }),
                    ...(parentToolCallId ? { parentToolCallId } : {}),
                });
            }
            case "tool_execution_update":
                if (this.d.redact)
                    return;
                return this.onToolUpdate(ev);
            case "tool_execution_end":
                return this.onToolEnd(ev);
            case "session_info_changed":
                return this.d.send({ type: "session_info_changed", name: this.d.redact ? null : (ev.name ?? null) });
            case "model_select":
                return this.d.send({
                    type: "model_select",
                    model: ev.model ? { provider: ev.model.provider, id: ev.model.id } : null,
                    previousModel: ev.previousModel ? { provider: ev.previousModel.provider, id: ev.previousModel.id } : null,
                    source: ev.source,
                });
            case "thinking_level_select":
                return this.d.send({ type: "thinking_level_select", level: ev.level, previousLevel: ev.previousLevel });
            case "session_compact": {
                const rawSummary = ev.compactionEntry?.summary;
                const summary = typeof rawSummary === "string" ? truncateBytes(rawSummary, LIMITS.summaryMaxBytes).text : rawSummary;
                return this.d.send({
                    type: "session_compact",
                    reason: ev.reason,
                    ...(this.d.redact ? {} : { summary }),
                });
            }
        }
    }
    onMessageUpdate(ev) {
        const ame = ev.assistantMessageEvent;
        const typeStr = typeof ame?.type === "string" ? ame.type : "";
        const m = /^(text|thinking|toolcall)_delta$/.exec(typeStr);
        if (!m || typeof ame?.delta !== "string")
            return;
        const kind = m[1];
        const contentIndex = typeof ame.contentIndex === "number" ? ame.contentIndex : 0;
        const key = `${contentIndex}:${kind}`;
        const cur = this.deltas.get(key);
        if (cur)
            cur.delta += ame.delta;
        else
            this.deltas.set(key, { contentIndex, kind, delta: ame.delta });
        if (!this.deltaTimer) {
            this.deltaTimer = this.set(() => this.flushDeltas(), LIMITS.deltaFlushMs);
            this.deltaTimer.unref?.();
        }
    }
    flushDeltas() {
        if (this.deltaTimer)
            this.clear(this.deltaTimer);
        this.deltaTimer = null;
        if (!this.deltas.size || this.disposed)
            return;
        const items = [...this.deltas.values()];
        this.deltas.clear();
        for (const it of items) {
            let rem = it.delta;
            if (Buffer.byteLength(rem, "utf8") <= LIMITS.resultMaxBytes) {
                this.d.send({ type: "message_delta", contentIndex: it.contentIndex, kind: it.kind, delta: rem });
                continue;
            }
            while (rem.length > 0) {
                const chunk = truncateBytes(rem, LIMITS.resultMaxBytes).text;
                if (!chunk)
                    break;
                this.d.send({ type: "message_delta", contentIndex: it.contentIndex, kind: it.kind, delta: chunk });
                rem = rem.slice(chunk.length);
            }
        }
    }
    emitUpdate(ev) {
        const detailsMaxBytes = ev.toolName === "gentle_ui" ? LIMITS.gentleUiDetailsMaxBytes : LIMITS.updateMaxBytes;
        const { result, truncated } = normalizeToolResult(ev.partialResult, LIMITS.updateMaxBytes, this.d.resolveImageBlock, detailsMaxBytes);
        const toolCallId = typeof ev.toolCallId === "string" ? ev.toolCallId : String(ev.toolCallId ?? "");
        this.lastUpdateAt.set(toolCallId, this.now());
        this.d.send({
            type: "tool_execution_update",
            toolCallId: ev.toolCallId,
            toolName: ev.toolName,
            partialResult: result,
            ...(truncated ? { truncated: true } : {}),
            ...(ev.parentToolCallId ? { parentToolCallId: ev.parentToolCallId } : {}),
        });
    }
    /** ≤ 1 update / 500 ms per tool call; the latest value is flushed on the trailing edge. */
    onToolUpdate(ev) {
        const id = typeof ev.toolCallId === "string" ? ev.toolCallId : String(ev.toolCallId ?? "");
        const last = this.lastUpdateAt.get(id) ?? 0;
        const wait = LIMITS.updateIntervalMs - (this.now() - last);
        const pending = this.pendingUpdate.get(id);
        if (wait <= 0 && !pending)
            return this.emitUpdate(ev);
        if (pending) {
            pending.ev = ev;
            return;
        }
        const entry = { ev, timer: null };
        entry.timer = this.set(() => {
            this.pendingUpdate.delete(id);
            if (!this.disposed)
                this.emitUpdate(entry.ev);
        }, Math.max(0, wait));
        entry.timer.unref?.();
        this.pendingUpdate.set(id, entry);
    }
    onToolEnd(ev) {
        const id = typeof ev.toolCallId === "string" ? ev.toolCallId : undefined;
        if (id !== undefined) {
            const p = this.pendingUpdate.get(id);
            if (p?.timer) {
                this.clear(p.timer);
                this.pendingUpdate.delete(id);
            }
            this.lastUpdateAt.delete(id);
        }
        const toolName = typeof ev.toolName === "string" ? ev.toolName : "";
        const durationMs = typeof ev.durationMs === "number" ? ev.durationMs : undefined;
        const parentToolCallId = typeof ev.parentToolCallId === "string" ? ev.parentToolCallId : undefined;
        this.d.onToolEnd?.(toolName, ev.result, !!ev.isError, id, durationMs, parentToolCallId);
        const base = {
            type: "tool_execution_end",
            toolCallId: ev.toolCallId,
            toolName: ev.toolName,
            isError: !!ev.isError,
            ...(ev.durationMs !== undefined ? { durationMs: ev.durationMs } : {}),
            ...(parentToolCallId ? { parentToolCallId } : {}),
        };
        if (this.d.redact)
            return this.d.send(base);
        const detailsMaxBytes = ev.toolName === "gentle_ui" ? LIMITS.gentleUiDetailsMaxBytes : LIMITS.resultMaxBytes;
        const { result, truncated } = normalizeToolResult(ev.result, LIMITS.resultMaxBytes, this.d.resolveImageBlock, detailsMaxBytes);
        this.d.send({ ...base, result, ...(truncated ? { truncated: true } : {}) });
    }
    dispose() {
        this.flushDeltas();
        this.disposed = true;
        for (const p of this.pendingUpdate.values())
            if (p.timer)
                this.clear(p.timer);
        this.pendingUpdate.clear();
    }
}
