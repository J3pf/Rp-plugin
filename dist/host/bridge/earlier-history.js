// Stateless reverse-chunk JSONL history pager for AGY, Claude Code, and Codex transcripts.
// Never mutates live reader offsets, entries, pending tools, or subagents.
import fs from "node:fs";
import { LIMITS, truncateJsonValue } from "../../extension/forwarder.js";
import { truncateBytes } from "../../shared/util.js";
import { extractAgyUserText, normalizeAgyToolCalls, stepTimestampMs, toNonNegInt, } from "./agy-normalize.js";
import { normalizeClaudeToolUse } from "../claude-transcript.js";
import { extractCodexReasoningSummary, isCodexToolOutputError, normalizeCodexToolCall, } from "../codex-transcript.js";
export const EARLIER_HISTORY_DEFAULT_LIMIT = 50;
export const EARLIER_HISTORY_MAX_LIMIT = 200;
export const EARLIER_HISTORY_MAX_BYTES = 180_000;
const REVERSE_CHUNK_BYTES = 256 * 1024;
const SINGLE_LINE_READ_CHUNK_BYTES = 64 * 1024;
const MAX_SINGLE_LINE_BYTES = 4 * 1024 * 1024;
const MAX_REVERSE_SCAN_BYTES = 8 * 1024 * 1024;
const MAX_CURSOR_BYTES = 256;
const OFFSET_CURSOR_RE = /^off:(\d+)(?::(.+))?$/;
const CLAUDE_CMD_TAG_RE = /<(?:command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat)>[\s\S]*?<\/(?:command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat)>/gi;
const CLAUDE_IGNORED_TYPES = new Set([
    "queue-operation",
    "last-prompt",
    "attachment",
    "atis-latch",
    "progress",
    "system",
    "file-history-snapshot",
]);
export function clampEarlierHistoryLimit(raw) {
    if (typeof raw !== "number" || !Number.isFinite(raw))
        return EARLIER_HISTORY_DEFAULT_LIMIT;
    return Math.min(EARLIER_HISTORY_MAX_LIMIT, Math.max(1, Math.floor(raw)));
}
function parseTimestampMs(rawTs, fallbackMs) {
    if (typeof rawTs === "number" && Number.isFinite(rawTs) && rawTs > 0)
        return Math.floor(rawTs);
    if (typeof rawTs === "string" && rawTs.trim()) {
        const parsed = Date.parse(rawTs);
        if (Number.isFinite(parsed) && parsed > 0)
            return Math.floor(parsed);
    }
    return fallbackMs;
}
function openSafeTranscriptReadOnly(transcriptPath) {
    let lst;
    try {
        lst = fs.lstatSync(transcriptPath);
    }
    catch {
        return null;
    }
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size <= 0) {
        return null;
    }
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    let fd;
    try {
        fd = fs.openSync(transcriptPath, flags);
    }
    catch {
        return null;
    }
    try {
        const fst = fs.fstatSync(fd);
        if (!fst.isFile() || fst.dev !== lst.dev || fst.ino !== lst.ino || fst.size <= 0) {
            fs.closeSync(fd);
            return null;
        }
        return { fd, size: fst.size };
    }
    catch {
        try {
            fs.closeSync(fd);
        }
        catch {
            /* ignore */
        }
        return null;
    }
}
/**
 * Read a complete-line chunk ending at `endOffset` (exclusive) by walking backward.
 * Returns the parsed lines in forward chronological order plus the next `endOffset` to continue scanning backward.
 * Avoids re-reading overlapping slices on window doubling and reports net backward progress.
 */
function readReverseLineChunk(fd, endOffset) {
    if (endOffset <= 0) {
        return { lines: [], nextEndOffset: 0, bytesRead: 0 };
    }
    let windowBytes = REVERSE_CHUNK_BYTES;
    let readStart = endOffset;
    const prefixBuffers = [];
    let bufferedLen = 0;
    while (true) {
        const targetStart = Math.max(0, endOffset - windowBytes);
        const toRead = readStart - targetStart;
        if (toRead > 0) {
            const buf = Buffer.allocUnsafe(toRead);
            const n = fs.readSync(fd, buf, 0, toRead, targetStart);
            if (n <= 0 || n < toRead) {
                // Concurrent truncation or unexpected EOF: stop cleanly without producing mismatched offsets.
                return { lines: [], nextEndOffset: 0, bytesRead: Math.max(0, endOffset - targetStart) };
            }
            prefixBuffers.push(buf);
            bufferedLen += n;
            readStart = targetStart;
        }
        const newest = prefixBuffers[prefixBuffers.length - 1];
        const isOnlyChunk = prefixBuffers.length === 1;
        const searchEnd = isOnlyChunk && newest[newest.length - 1] === 0x0a ? newest.length - 1 : newest.length;
        const firstNlInNewest = readStart > 0 ? newest.subarray(0, searchEnd).indexOf(0x0a) : 0;
        if (readStart > 0 && firstNlInNewest < 0) {
            if (windowBytes >= MAX_SINGLE_LINE_BYTES) {
                // Giant single line without newline: skip safely to avoid stalling.
                return { lines: [], nextEndOffset: readStart, bytesRead: Math.max(0, endOffset - readStart) };
            }
            windowBytes = Math.min(MAX_SINGLE_LINE_BYTES, windowBytes * 2);
            continue;
        }
        const slice = prefixBuffers.length === 1 ? prefixBuffers[0] : Buffer.concat(prefixBuffers.reverse(), bufferedLen);
        let firstCompletePos = 0;
        if (readStart > 0) {
            const fullSearchEnd = slice[slice.length - 1] === 0x0a ? slice.length - 1 : slice.length;
            const firstNl = slice.subarray(0, fullSearchEnd).indexOf(0x0a);
            if (firstNl < 0) {
                return { lines: [], nextEndOffset: readStart, bytesRead: Math.max(0, endOffset - readStart) };
            }
            firstCompletePos = firstNl + 1;
        }
        const lines = [];
        let pos = firstCompletePos;
        while (pos < slice.length) {
            const nl = slice.indexOf(0x0a, pos);
            const lineEnd = nl >= 0 ? nl : slice.length;
            const line = slice.subarray(pos, lineEnd).toString("utf8").replace(/\r$/, "");
            lines.push({
                line,
                byteStart: readStart + pos,
                byteEnd: readStart + (nl >= 0 ? nl + 1 : lineEnd),
            });
            pos = nl >= 0 ? nl + 1 : slice.length;
        }
        const nextEndOffset = readStart === 0 ? 0 : readStart + firstCompletePos;
        const netBytesAdvanced = Math.max(0, endOffset - nextEndOffset);
        return { lines, nextEndOffset, bytesRead: netBytesAdvanced > 0 ? netBytesAdvanced : bufferedLen };
    }
}
/**
 * Read a single complete JSONL line starting at `byteStart` by scanning forward in chunks
 * until `\n` or EOF, capped at `MAX_SINGLE_LINE_BYTES`.
 */
function readSingleLineAt(fd, byteStart, fileSize) {
    if (byteStart < 0 || byteStart >= fileSize) {
        return { line: null, bytesRead: 0 };
    }
    const chunks = [];
    let totalRead = 0;
    let offset = byteStart;
    let byteEnd = byteStart;
    let foundNewline = false;
    while (offset < fileSize && totalRead < MAX_SINGLE_LINE_BYTES) {
        const toRead = Math.min(SINGLE_LINE_READ_CHUNK_BYTES, fileSize - offset, MAX_SINGLE_LINE_BYTES - totalRead);
        if (toRead <= 0)
            break;
        const buf = Buffer.allocUnsafe(toRead);
        const n = fs.readSync(fd, buf, 0, toRead, offset);
        if (n <= 0)
            break;
        totalRead += n;
        const slice = n === toRead ? buf : buf.subarray(0, n);
        const nl = slice.indexOf(0x0a);
        if (nl >= 0) {
            chunks.push(slice.subarray(0, nl));
            byteEnd = offset + nl + 1;
            foundNewline = true;
            break;
        }
        chunks.push(slice);
        offset += n;
        byteEnd = offset;
    }
    if (!foundNewline && offset < fileSize) {
        // Exceeded MAX_SINGLE_LINE_BYTES without reaching a line terminator or EOF.
        return { line: null, bytesRead: totalRead };
    }
    if (chunks.length === 0 && !foundNewline) {
        return { line: null, bytesRead: totalRead };
    }
    const raw = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
    const line = raw.toString("utf8").replace(/\r$/, "");
    return { line: { line, byteStart, byteEnd }, bytesRead: totalRead };
}
function formatAgyCheckpointText(step) {
    const inTok = toNonNegInt(step.input_tokens);
    const outTok = toNonNegInt(step.output_tokens);
    const fmt = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
    let header = "";
    if (inTok > 0 && outTok > 0)
        header = `${fmt(inTok)} → ~${fmt(outTok)} tokens (resumen)`;
    else if (inTok > 0)
        header = `${fmt(inTok)} tokens compactados`;
    else if (outTok > 0)
        header = `~${fmt(outTok)} tokens (resumen)`;
    let body = typeof step.content === "string" ? step.content.trim() : "";
    if (body) {
        body = body
            .replace(/^#\s*Resuming from a compaction\s*/i, "")
            .replace(/^You are continuing work on the task described above[^\n]*\n*/i, "")
            .trim();
    }
    const combined = header && body ? `${header}\n\n${body}` : header || body || "Contexto de conversación compactado";
    return truncateBytes(combined, LIMITS.resultMaxBytes).text;
}
function parseAgyChunkLines(lines, redact) {
    const out = [];
    const pendingTools = [];
    let fallbackStepIdx = 0;
    for (const item of lines) {
        const trimmed = item.line.trim();
        if (!trimmed.startsWith("{"))
            continue;
        let step;
        try {
            step = JSON.parse(trimmed);
        }
        catch {
            continue;
        }
        const idx = typeof step.step_index === "number" ? step.step_index : fallbackStepIdx++;
        const at = stepTimestampMs(step, idx);
        const eid = `agy:${idx}`;
        if (step.type === "USER_INPUT") {
            pendingTools.length = 0;
            const extracted = extractAgyUserText(step.content);
            if (extracted.kind === "skip")
                continue;
            if (extracted.kind === "compaction") {
                out.push({
                    byteStart: item.byteStart,
                    entry: { eid, kind: "compaction", at, msg: redact ? {} : { summary: extracted.text } },
                });
                continue;
            }
            const msg = redact
                ? { role: "user", timestamp: at }
                : {
                    role: "user",
                    timestamp: at,
                    content: [{ type: "text", text: truncateBytes(extracted.text, LIMITS.resultMaxBytes).text }],
                };
            out.push({ byteStart: item.byteStart, entry: { eid, kind: "user", at, msg } });
            continue;
        }
        if (step.type === "CHECKPOINT") {
            if (step.status && step.status !== "DONE")
                continue;
            pendingTools.length = 0;
            out.push({
                byteStart: item.byteStart,
                entry: { eid, kind: "compaction", at, msg: redact ? {} : { summary: formatAgyCheckpointText(step) } },
            });
            continue;
        }
        if (step.type === "ERROR_MESSAGE") {
            const raw = typeof step.error === "string" && step.error.trim()
                ? step.error.trim()
                : typeof step.content === "string" && step.content.trim()
                    ? step.content.trim()
                    : "";
            if (!raw)
                continue;
            const text = redact ? "[redacted]" : truncateBytes(raw, 2048).text;
            out.push({
                byteStart: item.byteStart,
                entry: { eid, kind: "custom", at, msg: redact ? {} : { kind: "error", text, error: text } },
            });
            continue;
        }
        if (step.type === "PLANNER_RESPONSE") {
            const blocks = [];
            if (!redact && typeof step.thinking === "string" && step.thinking.trim()) {
                blocks.push({ type: "thinking", thinking: truncateBytes(step.thinking.trim(), LIMITS.resultMaxBytes).text });
            }
            if (!redact && typeof step.content === "string" && step.content.trim()) {
                blocks.push({ type: "text", text: truncateBytes(step.content.trim(), LIMITS.resultMaxBytes).text });
            }
            const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
            for (let i = 0; i < calls.length; i++) {
                const norms = normalizeAgyToolCalls(idx, i, calls[i]);
                for (const norm of norms) {
                    pendingTools.push({ toolCallId: norm.toolCallId, name: norm.name });
                    if (!redact) {
                        blocks.push({ type: "toolCall", id: norm.toolCallId, name: norm.name, arguments: norm.args });
                    }
                }
            }
            const hasContent = blocks.length > 0 ||
                calls.length > 0 ||
                (typeof step.content === "string" && step.content.trim().length > 0) ||
                (typeof step.thinking === "string" && step.thinking.trim().length > 0);
            if (!hasContent)
                continue;
            const msg = redact ? { role: "assistant", timestamp: at } : { role: "assistant", timestamp: at, content: blocks };
            out.push({ byteStart: item.byteStart, entry: { eid, kind: "assistant", at, msg } });
            continue;
        }
        if (step.type === "GENERIC") {
            const tool = pendingTools.shift();
            const rawOut = typeof step.error === "string" && step.error.trim()
                ? step.error.trim()
                : typeof step.content === "string"
                    ? step.content
                    : "";
            if (!tool && !rawOut.trim())
                continue;
            const isError = step.status === "ERROR" ||
                step.status === "FAILED" ||
                (typeof step.error === "string" && step.error.trim().length > 0);
            const { text } = truncateBytes(rawOut, LIMITS.resultMaxBytes);
            const msg = redact
                ? { role: "toolResult", toolCallId: tool?.toolCallId ?? eid, toolName: tool?.name ?? "tool", isError }
                : {
                    role: "toolResult",
                    toolCallId: tool?.toolCallId ?? eid,
                    toolName: tool?.name ?? "tool",
                    isError,
                    content: [{ type: "text", text }],
                };
            out.push({ byteStart: item.byteStart, entry: { eid, kind: "tool_result", at, msg } });
        }
    }
    return out;
}
function isClaudeCmdNoise(raw) {
    const trimmed = raw.trim();
    if (!trimmed)
        return true;
    if (/^<(?:command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat)\b/i.test(trimmed)) {
        return !trimmed.replace(CLAUDE_CMD_TAG_RE, "").trim();
    }
    return false;
}
function extractClaudeToolResultText(content) {
    if (typeof content === "string")
        return content;
    if (Array.isArray(content)) {
        const parts = [];
        for (const item of content) {
            if (typeof item === "string")
                parts.push(item);
            else if (item && typeof item === "object" && item.type === "text") {
                const text = item.text;
                if (typeof text === "string")
                    parts.push(text);
            }
        }
        return parts.join("\n");
    }
    return "";
}
function parseClaudeChunkLines(lines, redact) {
    const out = [];
    const toolNames = new Map();
    const seen = new Set();
    let lastAt = 0;
    let lastCompactAt = 0;
    const nextAt = (rawTs) => {
        let ms = parseTimestampMs(rawTs, Date.now());
        if (ms <= lastAt)
            ms = lastAt + 1;
        lastAt = ms;
        return ms;
    };
    for (const item of lines) {
        const trimmed = item.line.trim();
        if (!trimmed.startsWith("{"))
            continue;
        let entry;
        try {
            entry = JSON.parse(trimmed);
        }
        catch {
            continue;
        }
        if (!entry || typeof entry !== "object")
            continue;
        const entryType = entry.type;
        const isCompactSystem = entryType === "system" &&
            (entry.subtype === "compact_boundary" || entry.subtype === "microcompact_boundary");
        if (!entryType || (!isCompactSystem && CLAUDE_IGNORED_TYPES.has(entryType)))
            continue;
        if (!isCompactSystem && entryType !== "user" && entryType !== "assistant")
            continue;
        if (entryType === "user" && entry.isMeta === true)
            continue;
        const rawUuid = typeof entry.uuid === "string" ? entry.uuid.trim() : "";
        const baseId = rawUuid || `off:${item.byteStart}`;
        if (seen.has(baseId))
            continue;
        seen.add(baseId);
        if (isCompactSystem) {
            const at = nextAt(entry.timestamp);
            lastCompactAt = at;
            const preTokens = toNonNegInt(entry.compactMetadata?.preTokens);
            const label = preTokens > 0
                ? `${preTokens >= 1000 ? `${(preTokens / 1000).toFixed(1)}k` : preTokens} tokens compactados`
                : typeof entry.content === "string" && entry.content.trim()
                    ? entry.content.trim()
                    : "Contexto de conversación compactado";
            out.push({
                byteStart: item.byteStart,
                entry: {
                    eid: `${baseId}:compact`,
                    kind: "compaction",
                    at,
                    msg: redact ? {} : { summary: truncateBytes(label, LIMITS.resultMaxBytes).text },
                },
            });
            continue;
        }
        if (entryType === "user" && entry.isCompactSummary === true) {
            const at = nextAt(entry.timestamp);
            if (lastCompactAt > 0 && at - lastCompactAt <= 5_000)
                continue;
            const text = typeof entry.message?.content === "string" && entry.message.content.trim()
                ? entry.message.content.trim()
                : "Contexto de conversación compactado";
            out.push({
                byteStart: item.byteStart,
                entry: {
                    eid: `${baseId}:compact`,
                    kind: "compaction",
                    at,
                    msg: redact ? {} : { summary: truncateBytes(text, LIMITS.resultMaxBytes).text },
                },
            });
            continue;
        }
        if (entryType === "user") {
            const content = entry.message?.content;
            if (typeof content === "string") {
                if (isClaudeCmdNoise(content))
                    continue;
                const at = nextAt(entry.timestamp);
                const msg = redact
                    ? { role: "user", timestamp: at }
                    : {
                        role: "user",
                        timestamp: at,
                        content: [{ type: "text", text: truncateBytes(content.trim(), LIMITS.resultMaxBytes).text }],
                    };
                out.push({ byteStart: item.byteStart, entry: { eid: `claude:${baseId}`, kind: "user", at, msg } });
                continue;
            }
            if (!Array.isArray(content))
                continue;
            const toolResultBlocks = [];
            const textBlocks = [];
            for (let bi = 0; bi < content.length; bi++) {
                const block = content[bi];
                if (!block || typeof block !== "object")
                    continue;
                if (block.type === "tool_result") {
                    const toolCallId = typeof block.tool_use_id === "string" ? block.tool_use_id.trim() : "";
                    if (toolCallId)
                        toolResultBlocks.push({ bi, block, toolCallId });
                }
                else if (block.type === "text" && typeof block.text === "string" && !isClaudeCmdNoise(block.text)) {
                    textBlocks.push({ bi, text: block.text });
                }
            }
            for (const { bi, block, toolCallId } of toolResultBlocks) {
                const at = nextAt(entry.timestamp);
                const toolName = toolNames.get(toolCallId) ?? "tool";
                const isError = block.is_error === true;
                const { text } = truncateBytes(extractClaudeToolResultText(block.content), LIMITS.resultMaxBytes);
                const msg = redact
                    ? { role: "toolResult", toolCallId, toolName, isError }
                    : { role: "toolResult", toolCallId, toolName, isError, content: [{ type: "text", text }] };
                out.push({
                    byteStart: item.byteStart,
                    entry: { eid: `claude:${baseId}:tr:${bi}`, kind: "tool_result", at, msg },
                });
            }
            for (const { bi, text } of textBlocks) {
                const at = nextAt(entry.timestamp);
                const msg = redact
                    ? { role: "user", timestamp: at }
                    : {
                        role: "user",
                        timestamp: at,
                        content: [{ type: "text", text: truncateBytes(text.trim(), LIMITS.resultMaxBytes).text }],
                    };
                out.push({ byteStart: item.byteStart, entry: { eid: `claude:${baseId}:txt:${bi}`, kind: "user", at, msg } });
            }
            continue;
        }
        if (entryType === "assistant") {
            const rawContent = entry.message?.content;
            const blocks = [];
            let hasRaw = false;
            if (typeof rawContent === "string" && rawContent.trim()) {
                hasRaw = true;
                if (!redact)
                    blocks.push({ type: "text", text: truncateBytes(rawContent.trim(), LIMITS.resultMaxBytes).text });
            }
            else if (Array.isArray(rawContent)) {
                for (let bi = 0; bi < rawContent.length; bi++) {
                    const block = rawContent[bi];
                    if (!block || typeof block !== "object")
                        continue;
                    if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
                        hasRaw = true;
                        if (!redact) {
                            blocks.push({
                                type: "thinking",
                                thinking: truncateBytes(block.thinking.trim(), LIMITS.resultMaxBytes).text,
                            });
                        }
                    }
                    else if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
                        hasRaw = true;
                        if (!redact) {
                            blocks.push({ type: "text", text: truncateBytes(block.text.trim(), LIMITS.resultMaxBytes).text });
                        }
                    }
                    else if (block.type === "tool_use") {
                        hasRaw = true;
                        const toolCallId = typeof block.id === "string" && block.id.trim() ? block.id.trim() : `claude:${baseId}:tc:${bi}`;
                        const rawName = typeof block.name === "string" && block.name.trim() ? block.name.trim() : "tool";
                        const norm = normalizeClaudeToolUse(toolCallId, rawName, block.input);
                        toolNames.set(norm.toolCallId, norm.name);
                        if (!redact) {
                            blocks.push({ type: "toolCall", id: norm.toolCallId, name: norm.name, arguments: norm.args });
                        }
                    }
                }
            }
            if (!hasRaw)
                continue;
            const at = nextAt(entry.timestamp);
            const msg = redact ? { role: "assistant", timestamp: at } : { role: "assistant", timestamp: at, content: blocks };
            out.push({ byteStart: item.byteStart, entry: { eid: `claude:${baseId}`, kind: "assistant", at, msg } });
        }
    }
    return out;
}
function extractCodexText(content, role) {
    if (typeof content === "string")
        return content.trim();
    if (!Array.isArray(content))
        return "";
    const allowed = role === "user" ? new Set(["input_text", "text"]) : new Set(["output_text", "text"]);
    const parts = [];
    for (const item of content) {
        if (typeof item === "string" && item.trim())
            parts.push(item.trim());
        else if (item && typeof item === "object") {
            const b = item;
            if (typeof b.type === "string" && allowed.has(b.type) && typeof b.text === "string" && b.text.trim()) {
                parts.push(b.text.trim());
            }
        }
    }
    return parts.join("\n").trim();
}
function parseCodexChunkLines(lines, redact) {
    const out = [];
    const toolNames = new Map();
    let lastAt = 0;
    let lastCompactAt = 0;
    let lineIdx = 0;
    let lastUser = null;
    let lastAssistant = null;
    const nextAt = (rawTs) => {
        let ms = parseTimestampMs(rawTs, Date.now());
        if (ms <= lastAt)
            ms = lastAt + 1;
        lastAt = ms;
        return ms;
    };
    for (const item of lines) {
        const trimmed = item.line.trim();
        if (!trimmed.startsWith("{"))
            continue;
        let rec;
        try {
            rec = JSON.parse(trimmed);
        }
        catch {
            continue;
        }
        if (!rec || typeof rec !== "object")
            continue;
        const idx = lineIdx++;
        const eidBase = `codex:o${item.byteStart}`;
        const type = rec.type;
        if (!type || type === "session_meta" || type === "world_state" || type === "turn_context")
            continue;
        const payload = rec.payload && typeof rec.payload === "object" ? rec.payload : null;
        if (!payload)
            continue;
        if (type === "compacted" ||
            (type === "event_msg" && (payload.type === "context_compacted" || payload.type === "compacted"))) {
            const at = nextAt(rec.timestamp);
            if (lastCompactAt > 0 && at - lastCompactAt <= 5_000)
                continue;
            lastCompactAt = at;
            const summary = (typeof payload.message === "string" && payload.message.trim()) ||
                (typeof payload.summary === "string" && payload.summary.trim()) ||
                "Contexto de conversación compactado";
            out.push({
                byteStart: item.byteStart,
                entry: {
                    eid: `${eidBase}:compact`,
                    kind: "compaction",
                    at,
                    msg: redact ? {} : { summary: truncateBytes(summary, LIMITS.resultMaxBytes).text },
                },
            });
            continue;
        }
        if (type === "event_msg") {
            if (payload.type === "user_message" && typeof payload.message === "string" && payload.message.trim()) {
                const text = payload.message.trim();
                if (lastUser && lastUser.source !== "event_msg" && lastUser.text === text) {
                    lastUser = null;
                    continue;
                }
                lastUser = { source: "event_msg", text };
                lastAssistant = null;
                const at = nextAt(rec.timestamp);
                const msg = redact
                    ? { role: "user", timestamp: at }
                    : { role: "user", timestamp: at, content: [{ type: "text", text: truncateBytes(text, LIMITS.resultMaxBytes).text }] };
                out.push({ byteStart: item.byteStart, entry: { eid: eidBase, kind: "user", at, msg } });
            }
            else if (payload.type === "agent_message" && typeof payload.message === "string" && payload.message.trim()) {
                const text = payload.message.trim();
                if (lastAssistant && lastAssistant.source !== "event_msg" && lastAssistant.text === text) {
                    lastAssistant = null;
                    continue;
                }
                lastAssistant = { source: "event_msg", text };
                lastUser = null;
                const at = nextAt(rec.timestamp);
                const msg = redact
                    ? { role: "assistant", timestamp: at }
                    : { role: "assistant", timestamp: at, content: [{ type: "text", text: truncateBytes(text, LIMITS.resultMaxBytes).text }] };
                out.push({ byteStart: item.byteStart, entry: { eid: eidBase, kind: "assistant", at, msg } });
            }
            continue;
        }
        if (type === "response_item") {
            const pType = payload.type;
            if (pType === "message") {
                if (payload.role === "user") {
                    const text = extractCodexText(payload.content, "user");
                    if (!text)
                        continue;
                    if (lastUser && lastUser.source !== "response_item" && lastUser.text === text) {
                        lastUser = null;
                        continue;
                    }
                    lastUser = { source: "response_item", text };
                    lastAssistant = null;
                    const at = nextAt(rec.timestamp);
                    const msg = redact
                        ? { role: "user", timestamp: at }
                        : { role: "user", timestamp: at, content: [{ type: "text", text: truncateBytes(text, LIMITS.resultMaxBytes).text }] };
                    out.push({ byteStart: item.byteStart, entry: { eid: eidBase, kind: "user", at, msg } });
                }
                else if (payload.role === "assistant") {
                    const text = extractCodexText(payload.content, "assistant");
                    if (!text)
                        continue;
                    if (lastAssistant && lastAssistant.source !== "response_item" && lastAssistant.text === text) {
                        lastAssistant = null;
                        continue;
                    }
                    lastAssistant = { source: "response_item", text };
                    lastUser = null;
                    const at = nextAt(rec.timestamp);
                    const msg = redact
                        ? { role: "assistant", timestamp: at }
                        : { role: "assistant", timestamp: at, content: [{ type: "text", text: truncateBytes(text, LIMITS.resultMaxBytes).text }] };
                    out.push({ byteStart: item.byteStart, entry: { eid: eidBase, kind: "assistant", at, msg } });
                }
            }
            else if (pType === "reasoning") {
                const summary = extractCodexReasoningSummary(payload.summary);
                if (!summary || redact)
                    continue;
                const at = nextAt(rec.timestamp);
                const thinking = truncateBytes(summary, LIMITS.thinkingMaxBytes).text;
                const msg = {
                    role: "assistant",
                    timestamp: at,
                    content: [{ type: "thinking", thinking }],
                };
                out.push({ byteStart: item.byteStart, entry: { eid: eidBase, kind: "assistant", at, msg } });
            }
            else if (pType === "function_call" || pType === "custom_tool_call") {
                lastUser = null;
                lastAssistant = null;
                const at = nextAt(rec.timestamp);
                const norm = normalizeCodexToolCall(payload, idx, eidBase);
                toolNames.set(norm.toolCallId, norm.name);
                const msg = redact
                    ? { role: "assistant", timestamp: at }
                    : {
                        role: "assistant",
                        timestamp: at,
                        content: [{ type: "toolCall", id: norm.toolCallId, name: norm.name, arguments: norm.args }],
                    };
                out.push({ byteStart: item.byteStart, entry: { eid: eidBase, kind: "assistant", at, msg } });
            }
            else if (pType === "function_call_output" || pType === "custom_tool_call_output") {
                lastUser = null;
                lastAssistant = null;
                const at = nextAt(rec.timestamp);
                const rawId = payload.call_id ?? payload.id;
                const toolCallId = typeof rawId === "string" && rawId.trim() ? rawId.trim() : eidBase;
                const toolName = toolNames.get(toolCallId) ?? (typeof payload.name === "string" && payload.name.trim() ? payload.name.trim() : "tool");
                let rawOut = "";
                if (payload.output !== undefined && payload.output !== null) {
                    if (typeof payload.output === "string") {
                        rawOut = payload.output;
                    }
                    else {
                        try {
                            rawOut = JSON.stringify(payload.output);
                        }
                        catch {
                            rawOut = String(payload.output);
                        }
                    }
                }
                const isError = isCodexToolOutputError(payload, rawOut);
                const { text } = truncateBytes(rawOut, LIMITS.resultMaxBytes);
                const msg = redact
                    ? { role: "toolResult", toolCallId, toolName, isError }
                    : { role: "toolResult", toolCallId, toolName, isError, content: [{ type: "text", text }] };
                out.push({ byteStart: item.byteStart, entry: { eid: eidBase, kind: "tool_result", at, msg } });
            }
        }
    }
    return out;
}
function parseChunkByFormat(format, lines, redact) {
    switch (format) {
        case "agy":
            return parseAgyChunkLines(lines, redact);
        case "claude":
            return parseClaudeChunkLines(lines, redact);
        case "codex":
            return parseCodexChunkLines(lines, redact);
    }
}
function stitchChunksInOrder(prefixChunks, trailingLines) {
    const out = [];
    for (let i = prefixChunks.length - 1; i >= 0; i--) {
        const chunk = prefixChunks[i];
        for (let j = 0; j < chunk.length; j++) {
            out.push(chunk[j]);
        }
    }
    for (let j = 0; j < trailingLines.length; j++) {
        out.push(trailingLines[j]);
    }
    return out;
}
function hasUnresolvedToolResult(items) {
    for (const item of items) {
        if (item.entry.kind !== "tool_result")
            continue;
        const msg = item.entry.msg;
        if (msg && typeof msg === "object" && msg.toolName === "tool") {
            return true;
        }
    }
    return false;
}
function selectEarlierPageFromParsed(available, limit, maxBytes, hasEarlierBytesOnDisk) {
    const picked = [];
    let totalBytes = 2; // []
    let hasMore = false;
    let cutMidLine = false;
    let stoppedByBudget = false;
    let firstPickedIndex = available.length;
    for (let i = available.length - 1; i >= 0; i--) {
        const item = available[i];
        if (picked.length >= limit) {
            hasMore = true;
            const oldestPicked = picked[picked.length - 1];
            if (oldestPicked && item.byteStart === oldestPicked.byteStart) {
                cutMidLine = true;
            }
            stoppedByBudget = true;
            break;
        }
        const serializedBytes = Buffer.byteLength(JSON.stringify(item.entry), "utf8");
        const extra = serializedBytes + (picked.length > 0 ? 1 : 0);
        if (totalBytes + extra > maxBytes) {
            if (picked.length === 0) {
                const minimal = { ...item.entry, msg: {} };
                const shellBytes = totalBytes + Buffer.byteLength(JSON.stringify(minimal), "utf8");
                let msgBudget = Math.max(0, maxBytes - shellBytes);
                let bounded = minimal;
                for (let attempt = 0; attempt < 4 && msgBudget >= 16; attempt++) {
                    const candidate = {
                        ...item.entry,
                        msg: truncateJsonValue(item.entry.msg, msgBudget).value,
                    };
                    if (totalBytes + Buffer.byteLength(JSON.stringify(candidate), "utf8") <= maxBytes) {
                        bounded = candidate;
                        break;
                    }
                    msgBudget = Math.floor(msgBudget / 2);
                }
                picked.push({ entry: bounded, byteStart: item.byteStart });
                firstPickedIndex = i;
                if (i > 0 && available[i - 1].byteStart === item.byteStart) {
                    cutMidLine = true;
                }
                if (i > 0 || hasEarlierBytesOnDisk)
                    hasMore = true;
            }
            else {
                const oldestPicked = picked[picked.length - 1];
                if (oldestPicked && item.byteStart === oldestPicked.byteStart) {
                    cutMidLine = true;
                }
                hasMore = true;
            }
            stoppedByBudget = true;
            break;
        }
        picked.push(item);
        firstPickedIndex = i;
        totalBytes += extra;
    }
    if (!stoppedByBudget && hasEarlierBytesOnDisk && picked.length > 0) {
        hasMore = true;
    }
    picked.reverse();
    return { picked, hasMore, cutMidLine, stoppedByBudget, firstPickedIndex };
}
/**
 * Stateless reverse-chunk reader over a confined JSONL transcript file.
 * Supports `off:<byteOffset>`, anchored mid-line `off:<byteStart>:<eid>`, and entry-ID (`eid`) cursors.
 */
export function readEarlierTranscriptPage(opts) {
    const cursor = typeof opts.beforeCursor === "string" ? opts.beforeCursor.trim() : "";
    if (!cursor) {
        return { entries: [], historyBefore: null, hasMore: false };
    }
    const limit = clampEarlierHistoryLimit(opts.limit);
    const maxBytes = Math.min(EARLIER_HISTORY_MAX_BYTES, Math.max(2048, opts.maxBytes ?? EARLIER_HISTORY_MAX_BYTES));
    const opened = openSafeTranscriptReadOnly(opts.transcriptPath);
    if (!opened) {
        return { entries: [], historyBefore: null, hasMore: false };
    }
    const { fd, size: fileSize } = opened;
    try {
        let endOffset = fileSize;
        let trailingLines = [];
        let anchorCutoff = { kind: "none" };
        let scannedBytes = 0;
        const offsetMatch = OFFSET_CURSOR_RE.exec(cursor);
        if (offsetMatch) {
            const parsed = Number.parseInt(offsetMatch[1], 10);
            const anchorEid = offsetMatch[2];
            if (anchorEid) {
                if (!Number.isSafeInteger(parsed) || parsed < 0) {
                    return { entries: [], historyBefore: null, hasMore: false };
                }
                anchorCutoff = { kind: "anchored", byteStart: parsed, anchorEid };
                if (parsed < fileSize) {
                    const single = readSingleLineAt(fd, parsed, fileSize);
                    scannedBytes += single.bytesRead;
                    if (single.line) {
                        trailingLines = [single.line];
                    }
                }
                endOffset = Math.min(parsed, fileSize);
            }
            else {
                if (!Number.isSafeInteger(parsed) || parsed <= 0) {
                    return { entries: [], historyBefore: null, hasMore: false };
                }
                endOffset = Math.min(parsed, fileSize);
            }
        }
        else {
            // Locate the cursor entry ID by walking backward from EOF.
            let found = false;
            let scanEnd = fileSize;
            while (scanEnd > 0 && scannedBytes < MAX_REVERSE_SCAN_BYTES) {
                const chunk = readReverseLineChunk(fd, scanEnd);
                scannedBytes += chunk.bytesRead;
                const parsed = parseChunkByFormat(opts.format, chunk.lines, opts.redact);
                const matchIdx = parsed.findIndex((p) => p.entry.eid === cursor);
                if (matchIdx >= 0) {
                    trailingLines = chunk.lines;
                    endOffset = chunk.nextEndOffset;
                    anchorCutoff = {
                        kind: "eid",
                        cursorEid: cursor,
                        fallbackByteStart: parsed[matchIdx].byteStart,
                    };
                    found = true;
                    break;
                }
                if (chunk.nextEndOffset >= scanEnd)
                    break;
                scanEnd = chunk.nextEndOffset;
            }
            if (!found) {
                return { entries: [], historyBefore: null, hasMore: false };
            }
        }
        const initialEndOffset = endOffset;
        const prefixChunks = [];
        const sliceBeforeAnchor = (parsed) => {
            if (anchorCutoff.kind === "none")
                return parsed;
            if (anchorCutoff.kind === "anchored") {
                const matchIdx = parsed.findIndex((p) => p.byteStart === anchorCutoff.byteStart && p.entry.eid === anchorCutoff.anchorEid);
                if (matchIdx >= 0)
                    return parsed.slice(0, matchIdx);
                return parsed.filter((p) => p.byteStart < anchorCutoff.byteStart);
            }
            const matchIdx = parsed.findIndex((p) => p.entry.eid === anchorCutoff.cursorEid);
            if (matchIdx >= 0)
                return parsed.slice(0, matchIdx);
            return parsed.filter((p) => p.byteStart < anchorCutoff.fallbackByteStart);
        };
        const evaluateStitched = (cachedSingleChunkParsed) => {
            const parsed = cachedSingleChunkParsed ??
                parseChunkByFormat(opts.format, stitchChunksInOrder(prefixChunks, trailingLines), opts.redact);
            const available = sliceBeforeAnchor(parsed);
            const selection = selectEarlierPageFromParsed(available, limit, maxBytes, endOffset > 0);
            return { available, selection };
        };
        let estimatedCount = 0;
        let estimatedBytes = 0;
        let didToolLookbehind = false;
        let latestEval = null;
        if (trailingLines.length > 0) {
            latestEval = evaluateStitched();
            estimatedCount = latestEval.available.length;
            for (const p of latestEval.available) {
                estimatedBytes += Buffer.byteLength(JSON.stringify(p.entry), "utf8") + 1;
            }
        }
        const isSatisfied = (ev) => {
            if (!ev.selection.stoppedByBudget || ev.selection.picked.length === 0)
                return false;
            if (endOffset <= 0)
                return true;
            if (ev.selection.firstPickedIndex === 0)
                return false;
            if (!didToolLookbehind && hasUnresolvedToolResult(ev.selection.picked)) {
                didToolLookbehind = true;
                return false;
            }
            return true;
        };
        if (!(latestEval && isSatisfied(latestEval))) {
            while (endOffset > 0 && scannedBytes < MAX_REVERSE_SCAN_BYTES) {
                const chunk = readReverseLineChunk(fd, endOffset);
                scannedBytes += chunk.bytesRead;
                const nextEnd = chunk.nextEndOffset;
                if (nextEnd >= endOffset)
                    break;
                endOffset = nextEnd;
                let chunkEntryCount = 0;
                let singleChunkParsed;
                if (chunk.lines.length > 0) {
                    prefixChunks.push(chunk.lines);
                    const chunkParsed = parseChunkByFormat(opts.format, chunk.lines, opts.redact);
                    chunkEntryCount = chunkParsed.length;
                    if (prefixChunks.length === 1 && trailingLines.length === 0) {
                        singleChunkParsed = chunkParsed;
                    }
                    estimatedCount += chunkParsed.length;
                    for (const p of chunkParsed) {
                        estimatedBytes += Buffer.byteLength(JSON.stringify(p.entry), "utf8") + 1;
                    }
                }
                const reachedEnd = endOffset === 0 || scannedBytes >= MAX_REVERSE_SCAN_BYTES;
                if (reachedEnd || (chunkEntryCount > 0 && (estimatedCount > limit || estimatedBytes > maxBytes))) {
                    latestEval = evaluateStitched(singleChunkParsed);
                    if (isSatisfied(latestEval))
                        break;
                    estimatedCount = latestEval.available.length;
                }
            }
        }
        if (!latestEval) {
            latestEval = evaluateStitched();
        }
        const { picked, hasMore, cutMidLine } = latestEval.selection;
        if (picked.length === 0 &&
            endOffset > 0 &&
            scannedBytes >= MAX_REVERSE_SCAN_BYTES &&
            (endOffset < initialEndOffset || anchorCutoff.kind !== "none")) {
            return {
                entries: [],
                historyBefore: `off:${endOffset}`,
                hasMore: true,
            };
        }
        const entries = picked.map((p) => p.entry);
        const oldest = picked[0];
        let historyBefore = null;
        if (hasMore && oldest) {
            if (!cutMidLine && oldest.byteStart > 0) {
                historyBefore = `off:${oldest.byteStart}`;
            }
            else if (oldest.entry.eid) {
                if (cutMidLine && oldest.byteStart >= 0) {
                    const anchored = `off:${oldest.byteStart}:${oldest.entry.eid}`;
                    historyBefore = Buffer.byteLength(anchored, "utf8") <= MAX_CURSOR_BYTES ? anchored : oldest.entry.eid;
                }
                else {
                    historyBefore = oldest.entry.eid;
                }
            }
        }
        return {
            entries,
            historyBefore,
            hasMore: hasMore && historyBefore !== null,
        };
    }
    finally {
        try {
            fs.closeSync(fd);
        }
        catch {
            /* ignore */
        }
    }
}
/**
 * Find the byte offset cursor (`off:<byteStart>` or anchored `off:<byteStart>:<eid>`) strictly before the last `tailCount`
 * parsed entries in a JSONL transcript. Returns `null` when the file has `<= tailCount`
 * entries or cannot be safely read, preventing EOF-based tail duplication.
 */
export function findTranscriptOffsetBeforeTail(opts) {
    const tailCount = Math.max(0, Math.floor(opts.tailCount));
    if (tailCount <= 0)
        return null;
    const opened = openSafeTranscriptReadOnly(opts.transcriptPath);
    if (!opened) {
        return null;
    }
    const { fd, size: fileSize } = opened;
    try {
        let endOffset = fileSize;
        let scannedBytes = 0;
        let estimatedCount = 0;
        const prefixChunks = [];
        let latestParsed = null;
        while (endOffset > 0 && scannedBytes < MAX_REVERSE_SCAN_BYTES) {
            const chunk = readReverseLineChunk(fd, endOffset);
            scannedBytes += chunk.bytesRead;
            const nextEnd = chunk.nextEndOffset;
            if (nextEnd >= endOffset)
                break;
            endOffset = nextEnd;
            let chunkEntryCount = 0;
            let singleChunkParsed;
            if (chunk.lines.length > 0) {
                prefixChunks.push(chunk.lines);
                const chunkParsed = parseChunkByFormat(opts.format, chunk.lines, opts.redact);
                chunkEntryCount = chunkParsed.length;
                if (prefixChunks.length === 1) {
                    singleChunkParsed = chunkParsed;
                }
                estimatedCount += chunkParsed.length;
            }
            const reachedEnd = endOffset === 0 || scannedBytes >= MAX_REVERSE_SCAN_BYTES;
            if (reachedEnd || (chunkEntryCount > 0 && estimatedCount > tailCount)) {
                const parsed = singleChunkParsed ?? parseChunkByFormat(opts.format, stitchChunksInOrder(prefixChunks, []), opts.redact);
                latestParsed = parsed;
                if (parsed.length > tailCount || reachedEnd) {
                    break;
                }
                estimatedCount = parsed.length;
            }
        }
        if (!latestParsed || latestParsed.length < tailCount) {
            return null;
        }
        const boundaryIdx = latestParsed.length - tailCount;
        const boundaryItem = latestParsed[boundaryIdx];
        const hasEarlierSibling = boundaryIdx > 0 && latestParsed[boundaryIdx - 1].byteStart === boundaryItem.byteStart;
        const hasEarlierInChunk = boundaryIdx > 0;
        const hasEarlierInFile = endOffset > 0;
        if (hasEarlierSibling && boundaryItem.entry.eid) {
            const anchored = `off:${boundaryItem.byteStart}:${boundaryItem.entry.eid}`;
            return Buffer.byteLength(anchored, "utf8") <= MAX_CURSOR_BYTES ? anchored : boundaryItem.entry.eid;
        }
        if ((hasEarlierInChunk || hasEarlierInFile) && boundaryItem.byteStart > 0) {
            return `off:${boundaryItem.byteStart}`;
        }
        return null;
    }
    finally {
        try {
            fs.closeSync(fd);
        }
        catch {
            /* ignore */
        }
    }
}
