// Shared Antigravity CLI (agy) path helpers, context usage types, model-change regex, and tail buffer reader.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LruMap, SAFE_CONV_ID_RE } from "../../shared/util.js";
import { isInside } from "../validate.js";
export const AGY_TAIL_WINDOW_BYTES = 512 * 1024;
const AGY_HEAD_INSPECT_BYTES = 16 * 1024;
const AGY_INTERACTIVE_TAIL_INSPECT_BYTES = AGY_TAIL_WINDOW_BYTES;
const AGY_PARENT_SENDER_RE = /\[Message\]\s+timestamp=\S+\s+sender=([A-Za-z0-9_.:-]+)/;
const AGY_EXPLICIT_CONV_RE = /--conversation(?:=|\s+)([A-Za-z0-9_-]{8,128})/i;
/** Returns true when a terminal pane title/cmdline explicitly targets `conversationId` via `--conversation`. */
export function hasExplicitAgyConversationArg(title, conversationId) {
    if (!title || !conversationId)
        return false;
    const m = AGY_EXPLICIT_CONV_RE.exec(title);
    return Boolean(m?.[1] && m[1].toLowerCase() === conversationId.toLowerCase());
}
function hasInteractiveUserInputInTail(transcriptPath) {
    const tail = readTailBuffer(transcriptPath, AGY_INTERACTIVE_TAIL_INSPECT_BYTES);
    if (!tail)
        return false;
    const text = tail.buf.toString("utf8");
    const lines = text.split("\n");
    const startIdx = tail.start > 0 ? 1 : 0;
    for (let i = startIdx; i < lines.length; i++) {
        const trimmed = lines[i]?.trim();
        if (!trimmed || !trimmed.startsWith("{"))
            continue;
        try {
            const obj = JSON.parse(trimmed);
            if (obj.type === "USER_INPUT" || obj.source === "USER") {
                return true;
            }
        }
        catch {
            /* ignore malformed/partial line */
        }
    }
    return false;
}
const agyParentCache = new LruMap(256);
/** Once a transcript is observed with interactive USER_INPUT, remember it even if >512 KiB of tool calls follow. */
const agyInteractiveTranscripts = new LruMap(256);
export const MODEL_CHANGE_RE = /changed setting `Model Selection` from [^\n]+? to ([^\n<]+?)\.(?:\s|$)/i;
/** Resolve the default path to an agy conversation's transcript.jsonl. */
export function resolveAgyTranscriptPath(conversationId, home = os.homedir()) {
    if (typeof conversationId !== "string" || !SAFE_CONV_ID_RE.test(conversationId)) {
        throw new Error("invalid conversationId");
    }
    const brainRoot = path.resolve(home, ".gemini", "antigravity-cli", "brain");
    const resolved = path.resolve(brainRoot, conversationId, ".system_generated", "logs", "transcript.jsonl");
    if (!isInside(brainRoot, resolved)) {
        throw new Error("transcript path escapes brain directory");
    }
    return resolved;
}
/**
 * Inspect the opening steps of an agy `transcript.jsonl` to determine whether `conversationId`
 * belongs to a spawned subagent rather than a user-initiated root conversation.
 * Returns the parent conversation ID when detected and its transcript exists on disk, else `null`.
 */
export function resolveAgyParentConversationId(conversationId, home = os.homedir()) {
    let transcriptPath;
    try {
        transcriptPath = resolveAgyTranscriptPath(conversationId, home);
    }
    catch {
        return null;
    }
    let st;
    try {
        st = fs.statSync(transcriptPath);
    }
    catch {
        agyParentCache.delete(transcriptPath);
        return null;
    }
    if (!st.isFile() || st.size <= 0)
        return null;
    if (agyInteractiveTranscripts.get(transcriptPath)) {
        return null;
    }
    const cached = agyParentCache.get(transcriptPath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        return cached.parentId;
    }
    let headText = "";
    try {
        const readLen = Math.min(st.size, AGY_HEAD_INSPECT_BYTES);
        const fd = fs.openSync(transcriptPath, "r");
        try {
            const buf = Buffer.allocUnsafe(readLen);
            const bytesRead = fs.readSync(fd, buf, 0, readLen, 0);
            headText = bytesRead > 0 ? buf.subarray(0, bytesRead).toString("utf8") : "";
        }
        finally {
            fs.closeSync(fd);
        }
    }
    catch {
        return null;
    }
    let parentId = null;
    const lines = headText.split("\n").slice(0, 6);
    for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed.startsWith("{"))
            continue;
        let obj;
        try {
            obj = JSON.parse(trimmed);
        }
        catch {
            continue;
        }
        const stepIndex = typeof obj.step_index === "number" ? obj.step_index : 0;
        if (stepIndex > 3)
            break;
        const type = typeof obj.type === "string" ? obj.type : "";
        const source = typeof obj.source === "string" ? obj.source : "";
        if (type === "USER_INPUT" || source === "USER") {
            parentId = null;
            break;
        }
        if (type === "SYSTEM_MESSAGE" && typeof obj.content === "string") {
            const m = AGY_PARENT_SENDER_RE.exec(obj.content);
            const candidate = m?.[1] ?? "";
            if (candidate && candidate !== conversationId && SAFE_CONV_ID_RE.test(candidate)) {
                try {
                    const parentPath = resolveAgyTranscriptPath(candidate, home);
                    if (fs.existsSync(parentPath)) {
                        parentId = candidate;
                        break;
                    }
                }
                catch {
                    /* ignore invalid candidate */
                }
            }
        }
    }
    if (parentId && hasInteractiveUserInputInTail(transcriptPath)) {
        agyInteractiveTranscripts.set(transcriptPath, true);
        parentId = null;
    }
    agyParentCache.set(transcriptPath, { mtimeMs: st.mtimeMs, size: st.size, parentId });
    return parentId;
}
/**
 * Returns the conversation lineage starting from `conversationId` up through verified parent conversations
 * (e.g. `[child, parent, root]`), bounded against cycles.
 */
export function resolveAgyConversationLineage(conversationId, home = os.homedir()) {
    const chain = [conversationId];
    let current = conversationId;
    const visited = new Set([current]);
    for (let depth = 0; depth < 8; depth++) {
        const parent = resolveAgyParentConversationId(current, home);
        if (!parent || visited.has(parent))
            break;
        visited.add(parent);
        chain.push(parent);
        current = parent;
    }
    return chain;
}
/**
 * Resolve any agy subagent conversation ID back to its root parent conversation ID.
 * Returns `conversationId` unchanged for root conversations or when parent cannot be verified.
 */
export function resolveAgyRootConversationId(conversationId, home = os.homedir()) {
    const lineage = resolveAgyConversationLineage(conversationId, home);
    return lineage[lineage.length - 1] ?? conversationId;
}
/** Infer the user home directory from a canonical agy transcript path, falling back to `os.homedir()`. */
export function inferAgyHomeFromTranscriptPath(transcriptPath) {
    const resolved = path.resolve(transcriptPath);
    const logsDir = path.dirname(resolved);
    const sysDir = path.dirname(logsDir);
    const convDir = path.dirname(sysDir);
    const brainDir = path.dirname(convDir);
    const cliDir = path.dirname(brainDir);
    const geminiDir = path.dirname(cliDir);
    if (path.basename(cliDir) === "antigravity-cli" && path.basename(geminiDir) === ".gemini") {
        return path.dirname(geminiDir);
    }
    return os.homedir();
}
/** Safely read up to the last `maxBytes` of a regular file, returning null on missing/non-file/read errors. */
export function readTailBuffer(filePath, maxBytes) {
    if (maxBytes <= 0)
        return null;
    let st;
    try {
        st = fs.statSync(filePath);
    }
    catch {
        return null;
    }
    if (!st.isFile() || st.size <= 0)
        return null;
    const start = Math.max(0, st.size - maxBytes);
    const len = st.size - start;
    try {
        const fd = fs.openSync(filePath, "r");
        try {
            const raw = Buffer.allocUnsafe(len);
            const bytesRead = fs.readSync(fd, raw, 0, len, start);
            if (bytesRead <= 0)
                return null;
            return {
                buf: bytesRead === len ? raw : raw.subarray(0, bytesRead),
                size: st.size,
                mtimeMs: st.mtimeMs,
                start,
            };
        }
        finally {
            fs.closeSync(fd);
        }
    }
    catch {
        return null;
    }
}
