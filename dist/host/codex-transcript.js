import { LIMITS } from "../extension/forwarder.js";
import { MAX_SNAPSHOT_BYTES, SNAPSHOT_LIMIT } from "../extension/snapshot.js";
import { safeDurationMs, truncateBytes } from "../shared/util.js";
import { extractSessionTopic, parseAgyArgs, readTranscriptChunk, summarizeAgyToolTask, toNonNegInt, } from "./bridge/agy-normalize.js";
import { CODEX_DEFAULT_WINDOW } from "./bridge/external-metadata.js";
import { MAX_PENDING_TOOLS, attachUploadedMediaToEntries, buildBoundedTranscriptSnapshot, collectMarkdownImageBlocks, collectMobileAttachmentImageBlocks, computeLastActivityAt, } from "./bridge/transcript-reader.js";
import { readEarlierTranscriptPage } from "./bridge/earlier-history.js";
const CODEX_EXIT_HEADER_RE = /^(?:Process exited with code|Command finished with exit code:|Exit code:)\s*(-?\d+)\b/im;
/** Extract the first file path referenced in a Codex V4A or unified diff patch. */
export function extractCodexPatchPath(rawPatch) {
    if (!rawPatch)
        return "";
    const codexMatch = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+?)\s*$/m.exec(rawPatch);
    if (codexMatch?.[1])
        return codexMatch[1].trim();
    const diffMatch = /^\+\+\+\s+(?:b\/)?(.+?)\s*$/m.exec(rawPatch);
    if (diffMatch?.[1] && diffMatch[1].trim() !== "/dev/null")
        return diffMatch[1].trim();
    return "";
}
function truncateGenericArgs(parsed) {
    const safeArgs = {};
    for (const [key, value] of Object.entries(parsed)) {
        if (value === undefined)
            continue;
        if (typeof value === "string") {
            safeArgs[key] = truncateBytes(value, 2048).text;
        }
        else if (typeof value === "object" && value !== null) {
            try {
                const serialized = JSON.stringify(value);
                safeArgs[key] = Buffer.byteLength(serialized, "utf8") > 2048 ? truncateBytes(serialized, 2048).text : value;
            }
            catch {
                safeArgs[key] = truncateBytes(String(value), 2048).text;
            }
        }
        else {
            safeArgs[key] = value;
        }
    }
    return safeArgs;
}
/** Normalize a Codex `function_call` or `custom_tool_call` payload into a canonical RemotePi tool card. */
export function normalizeCodexToolCall(payload, lineIdx, fallbackId) {
    const rawId = payload.call_id ?? payload.id;
    const toolCallId = typeof rawId === "string" && rawId.trim() ? rawId.trim() : fallbackId ?? `codex:${lineIdx}`;
    const rawName = typeof payload.name === "string" && payload.name.trim() ? payload.name.trim() : "tool";
    const rawInput = payload.arguments !== undefined ? payload.arguments : payload.input;
    const parsed = parseAgyArgs(rawInput);
    switch (rawName) {
        case "exec_command":
        case "shell_command":
        case "shell":
        case "container.exec": {
            const rawCmd = parsed.cmd ?? parsed.command;
            const command = Array.isArray(rawCmd)
                ? rawCmd.map((part) => String(part)).join(" ")
                : typeof rawCmd === "string"
                    ? rawCmd
                    : rawCmd != null
                        ? String(rawCmd)
                        : "";
            const workdir = typeof parsed.workdir === "string" && parsed.workdir.trim()
                ? parsed.workdir.trim()
                : typeof parsed.cwd === "string" && parsed.cwd.trim()
                    ? parsed.cwd.trim()
                    : undefined;
            return {
                toolCallId,
                name: "bash",
                args: {
                    command,
                    ...(workdir ? { cwd: workdir } : {}),
                },
            };
        }
        case "apply_patch": {
            const rawPatch = typeof rawInput === "string" && !rawInput.trim().startsWith("{")
                ? rawInput
                : typeof parsed.patch === "string"
                    ? parsed.patch
                    : typeof parsed.input === "string"
                        ? parsed.input
                        : typeof parsed.value === "string"
                            ? parsed.value
                            : typeof rawInput === "string"
                                ? rawInput
                                : "";
            const explicitPath = typeof parsed.path === "string" && parsed.path.trim() ? parsed.path.trim() : "";
            const patchPath = explicitPath || extractCodexPatchPath(rawPatch);
            return {
                toolCallId,
                name: "edit",
                args: {
                    path: patchPath,
                    newText: truncateBytes(rawPatch, 4096).text,
                },
            };
        }
        case "read_file":
        case "view_file":
            return {
                toolCallId,
                name: "read",
                args: {
                    path: String(parsed.path ?? parsed.file_path ?? ""),
                    ...(parsed.start_line !== undefined ? { startLine: parsed.start_line } : {}),
                    ...(parsed.end_line !== undefined ? { endLine: parsed.end_line } : {}),
                },
            };
        case "write_file":
            return {
                toolCallId,
                name: "write",
                args: {
                    path: String(parsed.path ?? parsed.file_path ?? ""),
                },
            };
        case "grep":
        case "rg":
        case "search_files":
            return {
                toolCallId,
                name: "grep",
                args: {
                    pattern: String(parsed.pattern ?? parsed.query ?? ""),
                    ...(typeof parsed.path === "string" && parsed.path.trim() ? { path: parsed.path.trim() } : {}),
                },
            };
        default:
            return {
                toolCallId,
                name: rawName,
                args: truncateGenericArgs(parsed),
            };
    }
}
function extractMessageBlocksText(content, role) {
    if (typeof content === "string")
        return content.trim();
    if (!Array.isArray(content))
        return "";
    const allowedTypes = role === "user" ? new Set(["input_text", "text"]) : new Set(["output_text", "text"]);
    const parts = [];
    for (const item of content) {
        if (typeof item === "string") {
            const t = item.trim();
            if (t)
                parts.push(t);
            continue;
        }
        if (!item || typeof item !== "object")
            continue;
        const block = item;
        const blockType = typeof block.type === "string" ? block.type : "";
        if (!allowedTypes.has(blockType))
            continue;
        if (typeof block.text === "string" && block.text.trim()) {
            parts.push(block.text.trim());
        }
    }
    return parts.join("\n").trim();
}
export function extractCodexReasoningSummary(summary) {
    if (typeof summary === "string")
        return summary.trim();
    if (!Array.isArray(summary))
        return "";
    const parts = [];
    for (const item of summary) {
        if (typeof item === "string") {
            const t = item.trim();
            if (t)
                parts.push(t);
        }
        else if (item && typeof item === "object") {
            const rec = item;
            if (typeof rec.text === "string" && rec.text.trim()) {
                parts.push(rec.text.trim());
            }
        }
    }
    return parts.join("\n\n").trim();
}
function extractToolOutputText(rawOutput) {
    if (rawOutput === undefined || rawOutput === null)
        return "";
    if (typeof rawOutput === "string")
        return rawOutput;
    try {
        return JSON.stringify(rawOutput);
    }
    catch {
        return String(rawOutput);
    }
}
export function isCodexToolOutputError(payload, rawOut) {
    if (payload.is_error === true)
        return true;
    const trimmed = rawOut.trim();
    if (trimmed.startsWith("{")) {
        try {
            const parsed = JSON.parse(trimmed);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                const meta = parsed.metadata && typeof parsed.metadata === "object" && !Array.isArray(parsed.metadata)
                    ? parsed.metadata
                    : null;
                const exitCode = meta && typeof meta.exit_code === "number"
                    ? meta.exit_code
                    : typeof parsed.exit_code === "number"
                        ? parsed.exit_code
                        : null;
                if (exitCode !== null && Number.isFinite(exitCode)) {
                    return exitCode !== 0;
                }
            }
        }
        catch {
            /* fall through to anchored text header inspection */
        }
    }
    const headerSection = rawOut.split(/^Output:\r?$/m, 1)[0] ?? rawOut;
    const match = CODEX_EXIT_HEADER_RE.exec(headerSection);
    if (!match?.[1])
        return false;
    const exitCode = Number.parseInt(match[1], 10);
    return Number.isFinite(exitCode) && exitCode !== 0;
}
/**
 * Stateful incremental reader for a Codex CLI `rollout-*.jsonl` transcript file.
 * Produces SnapshotEntries for initial history and live AgentEventPayloads on new lines.
 */
export class CodexTranscriptReader {
    transcriptPath;
    redact;
    offset = 0;
    remainder = Buffer.alloc(0);
    fileIno;
    fileDev;
    lineIndex = 0;
    lastTimestampMs = 0;
    lastCompactionAt = 0;
    entries = [];
    entryByteOffsets = new Map();
    hadEarlierBytesOnDisk = false;
    pendingTools = new Map();
    lastTopic = null;
    lastModel = null;
    lastContextUsage = null;
    lastUsage = null;
    lastUserEmit = null;
    lastAssistantEmit = null;
    pendingReset = false;
    mediaOpts;
    constructor(transcriptPath, redact = () => false, mediaOpts = {}) {
        this.transcriptPath = transcriptPath;
        this.redact = redact;
        this.mediaOpts = mediaOpts;
    }
    attachUploadedMedia(eid, filePath, ref) {
        return attachUploadedMediaToEntries(this.entries, eid, filePath, ref, this.redact());
    }
    get byteOffset() {
        return this.offset;
    }
    consumeReset() {
        const wasReset = this.pendingReset;
        this.pendingReset = false;
        return wasReset;
    }
    getSubagents() {
        return [];
    }
    hasRunningSubagents() {
        return false;
    }
    hasRunningBackgroundTasks() {
        return false;
    }
    hasRunningWork() {
        return false;
    }
    getRunningBackgroundUpdates(_snapshotToolIds) {
        return [];
    }
    getSessionTopic() {
        if (this.redact())
            return null;
        return this.lastTopic;
    }
    getLastModel() {
        return this.lastModel;
    }
    getContextUsage() {
        return this.lastContextUsage ? { ...this.lastContextUsage } : null;
    }
    getActiveTask() {
        if (this.redact() || this.pendingTools.size === 0)
            return null;
        let latest = null;
        for (const tool of this.pendingTools.values()) {
            latest = tool;
        }
        return latest ? summarizeAgyToolTask(latest.name, latest.args) : null;
    }
    getLastActivityAt() {
        return computeLastActivityAt(this.entries, this.transcriptPath);
    }
    readSnapshot() {
        const events = this.pollNewEvents();
        const { entries, truncated: snapTruncated } = buildBoundedTranscriptSnapshot(this.entries, SNAPSHOT_LIMIT, MAX_SNAPSHOT_BYTES);
        const oldestEid = entries[0]?.eid ?? null;
        const oldestByte = oldestEid ? this.entryByteOffsets.get(oldestEid) : undefined;
        const hasEarlierOnDisk = this.hadEarlierBytesOnDisk && (oldestByte === undefined || oldestByte > 0);
        const truncated = snapTruncated || hasEarlierOnDisk;
        const historyBefore = truncated && oldestEid
            ? oldestByte !== undefined && oldestByte > 0
                ? `off:${oldestByte}`
                : oldestEid
            : null;
        return { entries, truncated, historyBefore, events };
    }
    /** Stateless backward page reader on this confined Codex transcript file; never mutates live reader state. */
    readEarlierHistory(beforeCursor, limit, maxBytes) {
        return readEarlierTranscriptPage({
            transcriptPath: this.transcriptPath,
            format: "codex",
            beforeCursor,
            limit,
            maxBytes,
            redact: this.redact(),
        });
    }
    pollNewEvents() {
        const liveEvents = [];
        const chunk = readTranscriptChunk(this.transcriptPath, {
            offset: this.offset,
            remainder: this.remainder,
            ino: this.fileIno,
            dev: this.fileDev,
        });
        if (!chunk)
            return liveEvents;
        if (chunk.reset) {
            this.resetState();
            this.pendingReset = true;
        }
        if (chunk.skippedLeadingBytes) {
            this.hadEarlierBytesOnDisk = true;
        }
        this.offset = chunk.nextOffset;
        this.remainder = chunk.nextRemainder;
        this.fileIno = chunk.ino;
        this.fileDev = chunk.dev;
        if (chunk.lines.length > 0) {
            for (let li = 0; li < chunk.lines.length; li++) {
                const line = chunk.lines[li].trim();
                if (!line.startsWith("{"))
                    continue;
                let rec;
                try {
                    rec = JSON.parse(line);
                }
                catch {
                    continue;
                }
                if (!rec || typeof rec !== "object")
                    continue;
                const idx = this.lineIndex++;
                const lineByteStart = chunk.lineByteStarts[li];
                const eidBase = typeof lineByteStart === "number" ? `codex:o${lineByteStart}` : `codex:${idx}`;
                const beforeEntriesLen = this.entries.length;
                this.processRecord(rec, idx, eidBase, liveEvents);
                if (typeof lineByteStart === "number") {
                    for (let ei = beforeEntriesLen; ei < this.entries.length; ei++) {
                        this.entryByteOffsets.set(this.entries[ei].eid, lineByteStart);
                    }
                }
            }
            if (this.entries.length > SNAPSHOT_LIMIT * 2) {
                this.hadEarlierBytesOnDisk = true;
                const dropped = this.entries.slice(0, this.entries.length - SNAPSHOT_LIMIT - 20);
                for (const d of dropped)
                    this.entryByteOffsets.delete(d.eid);
                this.entries = this.entries.slice(this.entries.length - SNAPSHOT_LIMIT - 20);
            }
        }
        return liveEvents;
    }
    resetState() {
        this.offset = 0;
        this.remainder = Buffer.alloc(0);
        this.fileIno = undefined;
        this.fileDev = undefined;
        this.lineIndex = 0;
        this.lastTimestampMs = 0;
        this.lastCompactionAt = 0;
        this.entries = [];
        this.entryByteOffsets.clear();
        this.hadEarlierBytesOnDisk = false;
        this.pendingTools.clear();
        this.lastTopic = null;
        this.lastModel = null;
        this.lastContextUsage = null;
        this.lastUsage = null;
        this.lastUserEmit = null;
        this.lastAssistantEmit = null;
    }
    nextTimestamp(rawTs) {
        let ms = NaN;
        if (typeof rawTs === "number" && Number.isFinite(rawTs)) {
            ms = Math.floor(rawTs);
        }
        else if (typeof rawTs === "string" && rawTs.trim()) {
            const parsed = Date.parse(rawTs);
            if (Number.isFinite(parsed))
                ms = Math.floor(parsed);
        }
        if (!Number.isFinite(ms) || ms <= 0) {
            ms = Date.now();
        }
        if (ms <= this.lastTimestampMs) {
            ms = this.lastTimestampMs + 1;
        }
        this.lastTimestampMs = ms;
        return ms;
    }
    processRecord(rec, lineIdx, eidBase, outEvents) {
        const type = rec.type;
        if (!type || type === "session_meta" || type === "world_state")
            return;
        const payload = rec.payload && typeof rec.payload === "object" ? rec.payload : null;
        if (!payload)
            return;
        if (type === "turn_context") {
            if (typeof payload.model === "string" && payload.model.trim()) {
                this.lastModel = payload.model.trim();
            }
            return;
        }
        if (type === "compacted") {
            this.emitCompaction(rec, payload, eidBase, outEvents);
            return;
        }
        if (type === "event_msg") {
            this.handleEventMsg(rec, payload, eidBase, outEvents);
            return;
        }
        if (type === "response_item") {
            this.handleResponseItem(rec, payload, lineIdx, eidBase, outEvents);
        }
    }
    emitCompaction(rec, payload, eidBase, outEvents) {
        const at = this.nextTimestamp(rec.timestamp);
        // Avoid duplicate notes when Codex emits both event_msg/context_compacted and top-level compacted back-to-back.
        if (this.lastCompactionAt > 0 && at - this.lastCompactionAt <= 5_000)
            return;
        this.lastCompactionAt = at;
        this.pendingTools.clear();
        const isRedacted = this.redact();
        const rawMsg = (typeof payload.message === "string" && payload.message.trim()) ||
            (typeof payload.summary === "string" && payload.summary.trim()) ||
            "Contexto de conversación compactado";
        const summary = truncateBytes(rawMsg, LIMITS.resultMaxBytes).text;
        const eid = `${eidBase}:compact`;
        this.entries.push({ eid, kind: "compaction", at, msg: isRedacted ? {} : { summary } });
        outEvents.push({ type: "session_compact", ...(isRedacted ? {} : { summary }) });
    }
    handleEventMsg(rec, payload, eidBase, outEvents) {
        const pType = payload.type;
        if (pType === "token_count") {
            this.handleTokenCount(payload);
            return;
        }
        if (pType === "context_compacted" || pType === "compacted") {
            this.emitCompaction(rec, payload, eidBase, outEvents);
            return;
        }
        if (pType === "task_started") {
            this.pendingTools.clear();
            return;
        }
        if (pType === "task_complete") {
            this.pendingTools.clear();
            return;
        }
        if (pType === "user_message") {
            if (typeof payload.message !== "string")
                return;
            const text = payload.message.trim();
            if (!text)
                return;
            this.emitUserMessage("event_msg", text, rec.timestamp, eidBase, outEvents);
            return;
        }
        if (pType === "agent_message") {
            if (typeof payload.message !== "string")
                return;
            const text = payload.message.trim();
            if (!text)
                return;
            this.emitAssistantMessage("event_msg", text, rec.timestamp, eidBase, outEvents);
        }
    }
    handleTokenCount(payload) {
        const info = payload.info && typeof payload.info === "object" ? payload.info : null;
        if (!info)
            return;
        if (typeof info.model === "string" && info.model.trim()) {
            this.lastModel = info.model.trim();
        }
        const lastUsage = info.last_token_usage && typeof info.last_token_usage === "object"
            ? info.last_token_usage
            : null;
        if (!lastUsage)
            return;
        const total = toNonNegInt(lastUsage.total_tokens);
        if (total <= 0)
            return;
        const win = Math.max(1, toNonNegInt(info.model_context_window) || CODEX_DEFAULT_WINDOW);
        const percent = Math.min(100, Math.max(0, Math.round((total / win) * 100)));
        this.lastContextUsage = { tokens: total, contextWindow: win, percent };
        this.lastUsage = {
            input: toNonNegInt(lastUsage.input_tokens),
            output: toNonNegInt(lastUsage.output_tokens),
            cacheRead: toNonNegInt(lastUsage.cached_input_tokens ?? lastUsage.cache_read_input_tokens),
            cacheWrite: 0,
            totalTokens: total,
            contextWindow: win,
            contextPercent: percent,
        };
    }
    handleResponseItem(rec, payload, lineIdx, eidBase, outEvents) {
        const pType = payload.type;
        if (pType === "message") {
            const role = payload.role;
            if (role === "developer" || role === "system")
                return;
            if (role === "user") {
                const text = extractMessageBlocksText(payload.content, "user");
                if (!text)
                    return;
                this.emitUserMessage("response_item", text, rec.timestamp, eidBase, outEvents);
                return;
            }
            if (role === "assistant") {
                const text = extractMessageBlocksText(payload.content, "assistant");
                if (!text)
                    return;
                this.emitAssistantMessage("response_item", text, rec.timestamp, eidBase, outEvents);
            }
            return;
        }
        if (pType === "reasoning") {
            const summary = extractCodexReasoningSummary(payload.summary);
            if (!summary)
                return;
            const isRedacted = this.redact();
            if (isRedacted)
                return;
            const at = this.nextTimestamp(rec.timestamp);
            const eid = eidBase;
            const thinking = truncateBytes(summary, LIMITS.thinkingMaxBytes).text;
            const msg = {
                role: "assistant",
                timestamp: at,
                content: [{ type: "thinking", thinking }],
            };
            this.entries.push({ eid, kind: "assistant", at, msg });
            outEvents.push({ type: "message_end", message: msg });
            return;
        }
        if (pType === "function_call" || pType === "custom_tool_call") {
            this.lastUserEmit = null;
            this.lastAssistantEmit = null;
            const at = this.nextTimestamp(rec.timestamp);
            const eid = eidBase;
            const isRedacted = this.redact();
            const norm = normalizeCodexToolCall(payload, lineIdx, eidBase);
            const toolCallBlock = {
                type: "toolCall",
                id: norm.toolCallId,
                name: norm.name,
                arguments: isRedacted ? {} : norm.args,
            };
            const msg = {
                role: "assistant",
                timestamp: at,
                content: [toolCallBlock],
                ...(this.lastUsage ? { usage: { ...this.lastUsage } } : {}),
            };
            this.entries.push({ eid, kind: "assistant", at, msg });
            this.pendingTools.delete(norm.toolCallId);
            this.pendingTools.set(norm.toolCallId, {
                toolCallId: norm.toolCallId,
                name: norm.name,
                args: norm.args,
                at,
            });
            while (this.pendingTools.size > MAX_PENDING_TOOLS) {
                const oldest = this.pendingTools.keys().next().value;
                if (!oldest)
                    break;
                this.pendingTools.delete(oldest);
            }
            if (!isRedacted) {
                outEvents.push({ type: "message_end", message: msg });
            }
            outEvents.push({
                type: "tool_execution_start",
                toolCallId: norm.toolCallId,
                toolName: norm.name,
                ...(isRedacted ? {} : { args: norm.args }),
            });
            return;
        }
        if (pType === "function_call_output" || pType === "custom_tool_call_output") {
            this.lastUserEmit = null;
            this.lastAssistantEmit = null;
            const at = this.nextTimestamp(rec.timestamp);
            const eid = eidBase;
            const isRedacted = this.redact();
            const rawId = payload.call_id ?? payload.id;
            const toolCallId = typeof rawId === "string" && rawId.trim() ? rawId.trim() : eidBase;
            const pending = this.pendingTools.get(toolCallId);
            if (pending) {
                this.pendingTools.delete(toolCallId);
            }
            const toolName = pending?.name ?? (typeof payload.name === "string" && payload.name.trim() ? payload.name.trim() : "tool");
            const durationMs = safeDurationMs(pending?.at, at);
            const rawOut = extractToolOutputText(payload.output);
            const isError = isCodexToolOutputError(payload, rawOut);
            const { text, truncated } = truncateBytes(rawOut, LIMITS.resultMaxBytes);
            const resultObj = {
                content: [{ type: "text", text }],
                ...(truncated ? { truncated: true } : {}),
            };
            const entryMsg = {
                role: "toolResult",
                toolCallId,
                toolName,
                isError,
                ...(isRedacted ? {} : { content: resultObj.content }),
            };
            this.entries.push({ eid, kind: "tool_result", at, msg: entryMsg });
            outEvents.push({
                type: "tool_execution_end",
                toolCallId,
                toolName,
                isError,
                ...(durationMs !== undefined ? { durationMs } : {}),
                ...(isRedacted ? {} : { result: resultObj, ...(truncated ? { truncated: true } : {}) }),
            });
        }
    }
    emitUserMessage(source, text, rawTs, eidBase, outEvents) {
        if (this.lastUserEmit && this.lastUserEmit.source !== source && this.lastUserEmit.text === text) {
            this.lastUserEmit = null;
            return;
        }
        this.pendingTools.clear();
        this.lastAssistantEmit = null;
        this.lastUserEmit = { source, text };
        if (!this.lastTopic) {
            this.lastTopic = extractSessionTopic(text);
        }
        const at = this.nextTimestamp(rawTs);
        const eid = eidBase;
        const isRedacted = this.redact();
        const contentBlocks = [{ type: "text", text: truncateBytes(text, LIMITS.resultMaxBytes).text }];
        if (!isRedacted) {
            contentBlocks.push(...collectMobileAttachmentImageBlocks(text, eid, this.mediaOpts));
        }
        const msg = isRedacted
            ? { role: "user", timestamp: at }
            : {
                role: "user",
                timestamp: at,
                content: contentBlocks,
            };
        this.entries.push({ eid, kind: "user", at, msg });
        if (!isRedacted) {
            outEvents.push({ type: "message_end", message: msg });
        }
    }
    emitAssistantMessage(source, text, rawTs, eidBase, outEvents) {
        if (this.lastAssistantEmit && this.lastAssistantEmit.source !== source && this.lastAssistantEmit.text === text) {
            this.lastAssistantEmit = null;
            return;
        }
        this.lastUserEmit = null;
        this.lastAssistantEmit = { source, text };
        const at = this.nextTimestamp(rawTs);
        const eid = eidBase;
        const isRedacted = this.redact();
        const usageField = this.lastUsage ? { usage: { ...this.lastUsage } } : {};
        const contentBlocks = [{ type: "text", text: truncateBytes(text, LIMITS.resultMaxBytes).text }];
        if (!isRedacted) {
            contentBlocks.push(...collectMarkdownImageBlocks(text, eid, this.mediaOpts));
        }
        const msg = isRedacted
            ? { role: "assistant", timestamp: at, ...usageField }
            : {
                role: "assistant",
                timestamp: at,
                content: contentBlocks,
                ...usageField,
            };
        this.entries.push({ eid, kind: "assistant", at, msg });
        if (!isRedacted) {
            outEvents.push({ type: "message_end", message: msg });
        }
    }
}
