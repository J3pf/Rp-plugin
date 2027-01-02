// Claude Code stateful JSONL transcript reader for RemotePi.
import fs from "node:fs";
import { LIMITS, truncateJsonValue } from "../extension/forwarder.js";
import { MAX_SNAPSHOT_BYTES, SNAPSHOT_LIMIT } from "../extension/snapshot.js";
import { LruSet, safeDurationMs, truncateBytes } from "../shared/util.js";
import { extractSessionTopic, readTranscriptChunk, summarizeAgyToolTask, toNonNegInt, } from "./bridge/agy-normalize.js";
import { resolveClaudeContextWindow } from "./bridge/external-metadata.js";
import { MAX_PENDING_TOOLS, attachUploadedMediaToEntries, buildBoundedTranscriptSnapshot, cloneSubagentEvent, collectMarkdownImageBlocks, collectMobileAttachmentImageBlocks, computeLastActivityAt, } from "./bridge/transcript-reader.js";
import { readEarlierTranscriptPage } from "./bridge/earlier-history.js";
const MAX_SUBAGENTS = 100;
const MAX_SUBAGENT_RESULT_BYTES = 4096;
const MAX_SEEN_IDS = 8192;
const MAX_CURSOR_BYTES = 256;
const MAX_GENERIC_TOOL_ARG_KEYS = 64;
const IGNORED_ENTRY_TYPES = new Set([
    "queue-operation",
    "last-prompt",
    "attachment",
    "atis-latch",
    "progress",
    "system",
    "file-history-snapshot",
]);
const CLAUDE_CMD_TAG_RE = /<(?:command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat)>[\s\S]*?<\/(?:command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat)>/gi;
function isClaudeCommandNoise(raw) {
    const trimmed = raw.trim();
    if (!trimmed)
        return true;
    if (/^<(?:command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat)\b/i.test(trimmed)) {
        const stripped = trimmed.replace(CLAUDE_CMD_TAG_RE, "").trim();
        if (!stripped)
            return true;
    }
    return false;
}
function extractToolResultText(content) {
    if (typeof content === "string")
        return content;
    if (Array.isArray(content)) {
        const parts = [];
        for (const item of content) {
            if (typeof item === "string") {
                parts.push(item);
            }
            else if (item && typeof item === "object") {
                const rec = item;
                if (rec.type === "text" && typeof rec.text === "string") {
                    parts.push(rec.text);
                }
            }
        }
        return parts.join("\n");
    }
    return "";
}
/** Normalize a Claude Code `tool_use` content block into RemotePi's canonical tool card format. */
export function normalizeClaudeToolUse(toolCallId, rawName, rawInput) {
    const input = rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
        ? rawInput
        : {};
    switch (rawName) {
        case "Read":
            return {
                toolCallId,
                name: "read",
                args: {
                    path: String(input.file_path ?? input.path ?? ""),
                    ...(input.offset !== undefined ? { offset: input.offset } : {}),
                    ...(input.limit !== undefined ? { limit: input.limit } : {}),
                },
            };
        case "Edit":
            return {
                toolCallId,
                name: "edit",
                args: {
                    path: String(input.file_path ?? input.path ?? ""),
                    oldText: truncateBytes(String(input.old_string ?? input.oldText ?? ""), 4096).text,
                    newText: truncateBytes(String(input.new_string ?? input.newText ?? ""), 4096).text,
                },
            };
        case "MultiEdit": {
            const rawEdits = Array.isArray(input.edits) ? input.edits : [];
            const first = rawEdits[0] && typeof rawEdits[0] === "object" ? rawEdits[0] : null;
            return {
                toolCallId,
                name: "edit",
                args: {
                    path: String(input.file_path ?? input.path ?? ""),
                    ...(first
                        ? {
                            oldText: truncateBytes(String(first.old_string ?? first.oldText ?? ""), 4096).text,
                            newText: truncateBytes(String(first.new_string ?? first.newText ?? ""), 4096).text,
                        }
                        : {}),
                    edits: rawEdits.slice(0, 10).map((e) => {
                        const rec = e && typeof e === "object" ? e : {};
                        return {
                            oldText: truncateBytes(String(rec.old_string ?? rec.oldText ?? ""), 2048).text,
                            newText: truncateBytes(String(rec.new_string ?? rec.newText ?? ""), 2048).text,
                        };
                    }),
                },
            };
        }
        case "Write":
            return {
                toolCallId,
                name: "write",
                args: {
                    path: String(input.file_path ?? input.path ?? ""),
                },
            };
        case "Bash":
            return {
                toolCallId,
                name: "bash",
                args: {
                    command: String(input.command ?? ""),
                    ...(typeof input.description === "string" && input.description.trim()
                        ? { toolSummary: input.description.trim() }
                        : {}),
                },
            };
        case "Grep":
            return {
                toolCallId,
                name: "grep",
                args: {
                    pattern: String(input.pattern ?? ""),
                    ...(input.path ? { path: input.path } : {}),
                },
            };
        case "Glob":
            return {
                toolCallId,
                name: "find",
                args: {
                    pattern: String(input.pattern ?? ""),
                    ...(input.path ? { path: input.path } : {}),
                },
            };
        case "Agent":
        case "Task": {
            const agent = typeof input.subagent_type === "string" && input.subagent_type.trim()
                ? input.subagent_type.trim()
                : "subagent";
            const label = typeof input.description === "string" && input.description.trim()
                ? input.description.trim()
                : "Subagent";
            const prompt = String(input.prompt ?? "");
            const rawModel = typeof input.model === "string" && input.model.trim() ? input.model.trim() : undefined;
            const isBackground = input.run_in_background === true;
            return {
                toolCallId,
                name: "subagent_run",
                args: {
                    agent,
                    label,
                    task: truncateBytes(prompt, 500).text,
                    ...(rawModel ? { model: rawModel } : {}),
                },
                ...(isBackground ? { isBackground: true } : {}),
                subagentSpec: {
                    agent,
                    label,
                    ...(rawModel ? { model: rawModel } : {}),
                    ...(isBackground ? { isBackground: true } : {}),
                },
            };
        }
        default: {
            const safeArgs = {};
            let count = 0;
            for (const [k, v] of Object.entries(input)) {
                if (count >= MAX_GENERIC_TOOL_ARG_KEYS)
                    break;
                count++;
                safeArgs[k] = typeof v === "string" ? truncateBytes(v, 2048).text : truncateJsonValue(v, 2048).value;
            }
            return {
                toolCallId,
                name: rawName,
                args: safeArgs,
            };
        }
    }
}
/**
 * Stateful incremental reader for a Claude Code `~/.claude/projects/<slug>/<sessionId>.jsonl` transcript.
 * Produces SnapshotEntries for initial history and live AgentEventPayloads on new lines.
 */
export class ClaudeTranscriptReader {
    transcriptPath;
    redact;
    offset = 0;
    remainder = Buffer.alloc(0);
    fileIno;
    fileDev;
    lineSeq = 0;
    lastEntryAt = 0;
    lastCompactBoundaryAt = 0;
    seenIds = new LruSet(MAX_SEEN_IDS);
    entries = [];
    entryByteOffsets = new Map();
    hadEarlierBytesOnDisk = false;
    droppedMidLineAtByte = null;
    pendingTools = new Map();
    subagents = new Map();
    subagentObservedAt = new Map();
    lastTopic = null;
    lastModel = null;
    lastContextUsage = null;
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
    getSessionTopic() {
        if (this.redact())
            return null;
        return this.lastTopic;
    }
    getLastModel() {
        return this.lastModel;
    }
    getContextUsage() {
        if (!this.lastContextUsage)
            return null;
        const contextWindow = resolveClaudeContextWindow(this.lastModel);
        const tokens = this.lastContextUsage.tokens;
        const percent = Math.min(100, Math.max(0, Math.round((tokens / contextWindow) * 100)));
        return { tokens, contextWindow, percent };
    }
    getActiveTask() {
        if (this.redact())
            return null;
        if (this.pendingTools.size > 0) {
            let last;
            for (const pending of this.pendingTools.values()) {
                last = pending;
            }
            return last ? summarizeAgyToolTask(last.name, last.args) : null;
        }
        const runningSubs = [];
        for (const sub of this.subagents.values()) {
            if (sub.status === "running")
                runningSubs.push(sub);
        }
        if (runningSubs.length === 1) {
            const label = (runningSubs[0].label || runningSubs[0].agent || "Subagente").trim();
            return `Subagente: ${label}`.slice(0, 80);
        }
        if (runningSubs.length > 1) {
            return `${runningSubs.length} subagentes activos`;
        }
        return null;
    }
    getSubagents() {
        const isRedacted = this.redact();
        return Array.from(this.subagents.values(), (sub) => this.cloneSubagent(sub, isRedacted));
    }
    hasRunningSubagents() {
        for (const sub of this.subagents.values()) {
            if (sub.status === "running")
                return true;
        }
        return false;
    }
    hasRunningBackgroundTasks() {
        return false;
    }
    hasRunningWork() {
        return this.hasRunningSubagents();
    }
    pruneStaleSubagents(nowMs = Date.now(), maxIdleMs = 10 * 60 * 1000, outEvents) {
        if (this.subagents.size === 0)
            return 0;
        let fileMtimeMs = 0;
        try {
            const st = fs.statSync(this.transcriptPath);
            if (st.isFile())
                fileMtimeMs = st.mtimeMs;
        }
        catch {
            /* ignore */
        }
        const isRedacted = this.redact();
        let pruned = 0;
        for (const [taskId, sub] of this.subagents.entries()) {
            if (sub.status !== "running")
                continue;
            const startedAt = sub.startedAt ?? 0;
            const observedAt = this.subagentObservedAt.get(taskId) ?? startedAt;
            const lastActiveMs = Math.max(observedAt, fileMtimeMs);
            if (nowMs - lastActiveMs > maxIdleMs) {
                const stopped = {
                    ...sub,
                    status: "stopped",
                    endedAt: nowMs,
                    ...(startedAt > 0 ? { durationMs: safeDurationMs(startedAt, nowMs) } : {}),
                };
                this.setSubagent(taskId, stopped);
                outEvents?.push(this.cloneSubagent(stopped, isRedacted));
                pruned += 1;
            }
        }
        return pruned;
    }
    getRunningBackgroundUpdates() {
        return [];
    }
    getLastActivityAt() {
        return computeLastActivityAt(this.entries, this.transcriptPath);
    }
    readSnapshot() {
        const events = this.pollNewEvents();
        const { entries, truncated: snapTruncated } = buildBoundedTranscriptSnapshot(this.entries, SNAPSHOT_LIMIT, MAX_SNAPSHOT_BYTES);
        const oldestEid = entries[0]?.eid ?? null;
        const oldestByte = oldestEid ? this.entryByteOffsets.get(oldestEid) : undefined;
        const firstKeptIdx = this.entries.length - entries.length;
        const prevEntryInBuffer = firstKeptIdx > 0 ? this.entries[firstKeptIdx - 1] : undefined;
        const prevByteInBuffer = prevEntryInBuffer ? this.entryByteOffsets.get(prevEntryInBuffer.eid) : undefined;
        const cutMidLine = oldestByte !== undefined &&
            ((prevByteInBuffer !== undefined && prevByteInBuffer === oldestByte) ||
                (firstKeptIdx === 0 && this.droppedMidLineAtByte === oldestByte));
        const hasEarlierOnDisk = this.hadEarlierBytesOnDisk && (oldestByte === undefined || oldestByte > 0 || cutMidLine);
        const truncated = snapTruncated || hasEarlierOnDisk;
        let historyBefore = null;
        if (truncated && oldestEid) {
            if (cutMidLine && oldestByte !== undefined && oldestByte >= 0) {
                const anchored = `off:${oldestByte}:${oldestEid}`;
                historyBefore = Buffer.byteLength(anchored, "utf8") <= MAX_CURSOR_BYTES ? anchored : oldestEid;
            }
            else if (oldestByte !== undefined && oldestByte > 0) {
                historyBefore = `off:${oldestByte}`;
            }
            else {
                historyBefore = oldestEid;
            }
        }
        return { entries, truncated, historyBefore, events };
    }
    /** Stateless backward page reader on this confined Claude transcript file; never mutates live reader state. */
    readEarlierHistory(beforeCursor, limit, maxBytes) {
        return readEarlierTranscriptPage({
            transcriptPath: this.transcriptPath,
            format: "claude",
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
                let entry;
                try {
                    entry = JSON.parse(line);
                }
                catch {
                    continue;
                }
                if (!entry || typeof entry !== "object")
                    continue;
                const entryType = entry.type;
                const isCompactSystem = entryType === "system" &&
                    (entry.subtype === "compact_boundary" || entry.subtype === "microcompact_boundary");
                if (!entryType || (!isCompactSystem && IGNORED_ENTRY_TYPES.has(entryType)))
                    continue;
                if (!isCompactSystem && entryType !== "user" && entryType !== "assistant")
                    continue;
                if (entryType === "user" && entry.isMeta === true)
                    continue;
                const seq = this.lineSeq++;
                const lineByteStart = chunk.lineByteStarts[li];
                const rawUuid = typeof entry.uuid === "string" ? entry.uuid.trim() : "";
                const dedupeKey = rawUuid || (typeof lineByteStart === "number" ? `off:${lineByteStart}` : `line:${seq}`);
                if (this.seenIds.has(dedupeKey))
                    continue;
                this.seenIds.add(dedupeKey);
                const beforeEntriesLen = this.entries.length;
                this.processEntry(entry, dedupeKey, liveEvents);
                if (typeof lineByteStart === "number") {
                    for (let ei = beforeEntriesLen; ei < this.entries.length; ei++) {
                        this.entryByteOffsets.set(this.entries[ei].eid, lineByteStart);
                    }
                }
            }
            if (this.entries.length > SNAPSHOT_LIMIT * 2) {
                this.hadEarlierBytesOnDisk = true;
                const cutIdx = this.entries.length - SNAPSHOT_LIMIT - 20;
                const dropped = this.entries.slice(0, cutIdx);
                const lastDroppedByte = dropped.length > 0 ? this.entryByteOffsets.get(dropped[dropped.length - 1].eid) : undefined;
                const firstKeptByte = this.entries[cutIdx] ? this.entryByteOffsets.get(this.entries[cutIdx].eid) : undefined;
                this.droppedMidLineAtByte =
                    lastDroppedByte !== undefined && firstKeptByte !== undefined && lastDroppedByte === firstKeptByte
                        ? firstKeptByte
                        : null;
                for (const d of dropped)
                    this.entryByteOffsets.delete(d.eid);
                this.entries = this.entries.slice(cutIdx);
            }
        }
        return liveEvents;
    }
    resetState() {
        this.offset = 0;
        this.remainder = Buffer.alloc(0);
        this.fileIno = undefined;
        this.fileDev = undefined;
        this.lineSeq = 0;
        this.lastEntryAt = 0;
        this.lastCompactBoundaryAt = 0;
        this.seenIds.clear();
        this.entries = [];
        this.entryByteOffsets.clear();
        this.hadEarlierBytesOnDisk = false;
        this.droppedMidLineAtByte = null;
        this.pendingTools.clear();
        this.subagents.clear();
        this.subagentObservedAt.clear();
        this.lastTopic = null;
        this.lastModel = null;
        this.lastContextUsage = null;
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
        if (ms <= this.lastEntryAt) {
            ms = this.lastEntryAt + 1;
        }
        this.lastEntryAt = ms;
        return ms;
    }
    processEntry(entry, baseId, outEvents) {
        const isRedacted = this.redact();
        if (entry.type === "system" &&
            (entry.subtype === "compact_boundary" || entry.subtype === "microcompact_boundary")) {
            this.handleCompactBoundary(entry, baseId, isRedacted, outEvents);
        }
        else if (entry.type === "user" && entry.isCompactSummary === true) {
            this.handleCompactSummaryUserEntry(entry, baseId, isRedacted, outEvents);
        }
        else if (entry.type === "user") {
            this.handleUserEntry(entry, baseId, isRedacted, outEvents);
        }
        else if (entry.type === "assistant") {
            this.handleAssistantEntry(entry, baseId, isRedacted, outEvents);
        }
    }
    handleCompactBoundary(entry, baseId, isRedacted, outEvents) {
        const at = this.nextTimestamp(entry.timestamp);
        this.settleOrphanedSyncWork(at, isRedacted, outEvents);
        this.lastCompactBoundaryAt = at;
        const preTokens = toNonNegInt(entry.compactMetadata?.preTokens);
        const label = preTokens > 0
            ? `${preTokens >= 1000 ? `${(preTokens / 1000).toFixed(1)}k` : preTokens} tokens compactados`
            : typeof entry.content === "string" && entry.content.trim()
                ? entry.content.trim()
                : "Contexto de conversación compactado";
        const summary = truncateBytes(label, LIMITS.resultMaxBytes).text;
        const eid = `${baseId}:compact`;
        this.entries.push({ eid, kind: "compaction", at, msg: isRedacted ? {} : { summary } });
        outEvents.push({ type: "session_compact", ...(isRedacted ? {} : { summary }) });
    }
    handleCompactSummaryUserEntry(entry, baseId, isRedacted, outEvents) {
        const at = this.nextTimestamp(entry.timestamp);
        // Avoid duplicating a compaction card when Claude already wrote a compact_boundary immediately before.
        if (this.lastCompactBoundaryAt > 0 && at - this.lastCompactBoundaryAt <= 5_000)
            return;
        this.settleOrphanedSyncWork(at, isRedacted, outEvents);
        const rawContent = entry.message?.content;
        const text = typeof rawContent === "string" ? rawContent.trim() : "Contexto de conversación compactado";
        const summary = truncateBytes(text || "Contexto de conversación compactado", LIMITS.resultMaxBytes).text;
        const eid = `${baseId}:compact`;
        this.entries.push({ eid, kind: "compaction", at, msg: isRedacted ? {} : { summary } });
        outEvents.push({ type: "session_compact", ...(isRedacted ? {} : { summary }) });
    }
    settleOrphanedSyncWork(at, isRedacted, outEvents) {
        for (const [toolCallId, pending] of Array.from(this.pendingTools.entries())) {
            if (pending.isBackground)
                continue;
            this.pendingTools.delete(toolCallId);
            const sub = this.subagents.get(toolCallId);
            if (sub && sub.status === "running") {
                const subDuration = safeDurationMs(sub.startedAt, at);
                const stopped = {
                    ...sub,
                    label: isRedacted ? "[redacted]" : sub.label,
                    status: "stopped",
                    endedAt: at,
                    ...(subDuration !== undefined ? { durationMs: subDuration } : {}),
                };
                if (isRedacted) {
                    delete stopped.thinking;
                    delete stopped.result;
                    delete stopped.error;
                }
                this.setSubagent(toolCallId, stopped);
                outEvents.push(this.cloneSubagent(stopped, isRedacted));
            }
        }
    }
    emitUserText(rawText, eid, rawTs, isRedacted, outEvents, settleOrphaned = true) {
        if (isClaudeCommandNoise(rawText))
            return;
        const trimmed = rawText.trim();
        const at = this.nextTimestamp(rawTs);
        if (settleOrphaned) {
            this.settleOrphanedSyncWork(at, isRedacted, outEvents);
        }
        if (!this.lastTopic) {
            this.lastTopic = extractSessionTopic(trimmed);
        }
        const text = truncateBytes(trimmed, LIMITS.resultMaxBytes).text;
        const contentBlocks = [{ type: "text", text }];
        if (!isRedacted) {
            contentBlocks.push(...collectMobileAttachmentImageBlocks(trimmed, eid, this.mediaOpts));
        }
        const msg = isRedacted
            ? { role: "user", timestamp: at }
            : { role: "user", timestamp: at, content: contentBlocks };
        this.entries.push({ eid, kind: "user", at, msg });
        if (!isRedacted) {
            outEvents.push({ type: "message_end", message: msg });
        }
    }
    handleUserEntry(entry, baseId, isRedacted, outEvents) {
        const content = entry.message?.content;
        if (typeof content === "string") {
            this.emitUserText(content, `claude:${baseId}`, entry.timestamp, isRedacted, outEvents);
            return;
        }
        if (!Array.isArray(content))
            return;
        const toolResultBlocks = [];
        const textBlocks = [];
        for (let bi = 0; bi < content.length; bi++) {
            const rawBlock = content[bi];
            if (!rawBlock || typeof rawBlock !== "object")
                continue;
            const block = rawBlock;
            if (block.type === "tool_result") {
                const toolCallId = typeof block.tool_use_id === "string" ? block.tool_use_id.trim() : "";
                if (toolCallId) {
                    toolResultBlocks.push({ bi, block, toolCallId });
                }
            }
            else if (block.type === "text" && typeof block.text === "string") {
                textBlocks.push({ bi, text: block.text });
            }
        }
        for (const { bi, block, toolCallId } of toolResultBlocks) {
            const pending = this.pendingTools.get(toolCallId);
            if (pending) {
                this.pendingTools.delete(toolCallId);
            }
            const toolName = pending?.name ?? "tool";
            const isError = block.is_error === true;
            const rawText = extractToolResultText(block.content);
            const { text, truncated } = truncateBytes(rawText, LIMITS.resultMaxBytes);
            const resultObj = {
                content: [{ type: "text", text }],
                ...(truncated ? { truncated: true } : {}),
            };
            const at = this.nextTimestamp(entry.timestamp);
            const durationMs = safeDurationMs(pending?.at, at);
            const entryMsg = {
                role: "toolResult",
                toolCallId,
                toolName,
                isError,
                ...(isRedacted ? {} : { content: resultObj.content }),
            };
            this.entries.push({ eid: `claude:${baseId}:tr:${bi}`, kind: "tool_result", at, msg: entryMsg });
            outEvents.push({
                type: "tool_execution_end",
                toolCallId,
                toolName,
                isError,
                ...(durationMs !== undefined ? { durationMs } : {}),
                ...(isRedacted ? {} : { result: resultObj, ...(truncated ? { truncated: true } : {}) }),
            });
            const sub = this.subagents.get(toolCallId);
            if (sub && sub.status === "running") {
                const subDuration = safeDurationMs(sub.startedAt, at);
                const trimmedOut = rawText.trim();
                const nextSub = {
                    ...sub,
                    label: isRedacted ? "[redacted]" : sub.label,
                    status: isError ? "error" : "completed",
                    endedAt: at,
                    ...(subDuration !== undefined ? { durationMs: subDuration } : {}),
                    ...(isRedacted || !trimmedOut
                        ? {}
                        : isError
                            ? { error: truncateBytes(trimmedOut, MAX_SUBAGENT_RESULT_BYTES).text }
                            : { result: truncateBytes(trimmedOut, MAX_SUBAGENT_RESULT_BYTES).text }),
                };
                if (isRedacted) {
                    delete nextSub.thinking;
                    delete nextSub.result;
                    delete nextSub.error;
                }
                this.setSubagent(toolCallId, nextSub);
                outEvents.push(this.cloneSubagent(nextSub, isRedacted));
            }
        }
        const settleOrphaned = toolResultBlocks.length === 0;
        for (const { bi, text } of textBlocks) {
            this.emitUserText(text, `claude:${baseId}:txt:${bi}`, entry.timestamp, isRedacted, outEvents, settleOrphaned);
        }
    }
    handleAssistantEntry(entry, baseId, isRedacted, outEvents) {
        const msgObj = entry.message;
        const rawModel = msgObj?.model ?? entry.model;
        if (typeof rawModel === "string") {
            const trimmedModel = rawModel.trim();
            if (trimmedModel && trimmedModel.toLowerCase() !== "<synthetic>") {
                this.lastModel = trimmedModel;
            }
        }
        const rawUsage = msgObj?.usage ?? entry.usage;
        let stepUsage;
        if (rawUsage && typeof rawUsage === "object") {
            const u = rawUsage;
            const inTok = toNonNegInt(u.input_tokens);
            const cacheCreateTok = toNonNegInt(u.cache_creation_input_tokens);
            const cacheReadTok = toNonNegInt(u.cache_read_input_tokens);
            const outTok = toNonNegInt(u.output_tokens);
            const total = inTok + cacheCreateTok + cacheReadTok + outTok;
            if (total > 0) {
                const contextWindow = resolveClaudeContextWindow(this.lastModel);
                const percent = Math.min(100, Math.max(0, Math.round((total / contextWindow) * 100)));
                this.lastContextUsage = { tokens: total, contextWindow, percent };
                stepUsage = {
                    input: inTok,
                    output: outTok,
                    cacheRead: cacheReadTok,
                    cacheWrite: cacheCreateTok,
                    totalTokens: total,
                    contextWindow,
                    contextPercent: percent,
                };
            }
        }
        const blocks = [];
        const normalizedTools = [];
        const assistantTexts = [];
        let hasRawContent = false;
        const eid = `claude:${baseId}`;
        const rawContent = msgObj?.content;
        if (typeof rawContent === "string") {
            const trimmed = rawContent.trim();
            if (trimmed) {
                hasRawContent = true;
                assistantTexts.push(trimmed);
                if (!isRedacted) {
                    blocks.push({ type: "text", text: truncateBytes(trimmed, LIMITS.resultMaxBytes).text });
                }
            }
        }
        else if (Array.isArray(rawContent)) {
            for (let bi = 0; bi < rawContent.length; bi++) {
                const rawBlock = rawContent[bi];
                if (!rawBlock || typeof rawBlock !== "object")
                    continue;
                const block = rawBlock;
                if (block.type === "thinking" && typeof block.thinking === "string") {
                    const trimmed = block.thinking.trim();
                    if (trimmed) {
                        hasRawContent = true;
                        if (!isRedacted) {
                            blocks.push({
                                type: "thinking",
                                thinking: truncateBytes(trimmed, LIMITS.resultMaxBytes).text,
                            });
                        }
                    }
                }
                else if (block.type === "text" && typeof block.text === "string") {
                    const trimmed = block.text.trim();
                    if (trimmed) {
                        hasRawContent = true;
                        assistantTexts.push(trimmed);
                        if (!isRedacted) {
                            blocks.push({
                                type: "text",
                                text: truncateBytes(trimmed, LIMITS.resultMaxBytes).text,
                            });
                        }
                    }
                }
                else if (block.type === "tool_use") {
                    hasRawContent = true;
                    const toolCallId = typeof block.id === "string" && block.id.trim()
                        ? block.id.trim()
                        : `claude:${baseId}:tc:${bi}`;
                    const rawName = typeof block.name === "string" && block.name.trim() ? block.name.trim() : "tool";
                    const norm = normalizeClaudeToolUse(toolCallId, rawName, block.input);
                    normalizedTools.push(norm);
                    blocks.push({
                        type: "toolCall",
                        id: norm.toolCallId,
                        name: norm.name,
                        arguments: isRedacted ? {} : norm.args,
                    });
                }
            }
        }
        if (!isRedacted && assistantTexts.length > 0) {
            blocks.push(...collectMarkdownImageBlocks(assistantTexts.join("\n"), eid, this.mediaOpts));
        }
        if (blocks.length === 0 && !(isRedacted && hasRawContent))
            return;
        const at = this.nextTimestamp(entry.timestamp);
        const msg = isRedacted
            ? { role: "assistant", timestamp: at, ...(stepUsage ? { usage: stepUsage } : {}) }
            : { role: "assistant", timestamp: at, content: blocks, ...(stepUsage ? { usage: stepUsage } : {}) };
        this.entries.push({ eid, kind: "assistant", at, msg });
        if (!isRedacted) {
            outEvents.push({ type: "message_end", message: msg });
        }
        for (const norm of normalizedTools) {
            this.trackPendingTool({
                toolCallId: norm.toolCallId,
                name: norm.name,
                args: norm.args,
                at,
                isSubagent: Boolean(norm.subagentSpec),
                isBackground: Boolean(norm.isBackground),
            });
            outEvents.push({
                type: "tool_execution_start",
                toolCallId: norm.toolCallId,
                toolName: norm.name,
                ...(isRedacted ? {} : { args: norm.args }),
            });
            if (norm.subagentSpec) {
                const sub = {
                    type: "subagent_update",
                    taskId: norm.toolCallId,
                    agent: norm.subagentSpec.agent,
                    label: isRedacted ? "[redacted]" : norm.subagentSpec.label,
                    status: "running",
                    startedAt: at,
                    ...(norm.subagentSpec.model ? { model: norm.subagentSpec.model } : {}),
                    tools: [],
                };
                this.setSubagent(norm.toolCallId, sub);
                outEvents.push(this.cloneSubagent(sub, isRedacted));
            }
        }
    }
    trackPendingTool(pending) {
        this.pendingTools.delete(pending.toolCallId);
        this.pendingTools.set(pending.toolCallId, pending);
        while (this.pendingTools.size > MAX_PENDING_TOOLS) {
            const oldest = this.pendingTools.keys().next().value;
            if (!oldest)
                break;
            this.pendingTools.delete(oldest);
        }
    }
    cloneSubagent(sub, isRedacted = this.redact()) {
        return cloneSubagentEvent(sub, isRedacted);
    }
    setSubagent(taskId, sub) {
        if (sub.status === "running") {
            if (!this.subagentObservedAt.has(taskId)) {
                this.subagentObservedAt.set(taskId, Date.now());
            }
        }
        else {
            this.subagentObservedAt.delete(taskId);
        }
        this.subagents.set(taskId, sub);
        while (this.subagents.size > MAX_SUBAGENTS) {
            let victim;
            for (const [id, s] of this.subagents) {
                if (s.status !== "running") {
                    victim = id;
                    break;
                }
            }
            if (!victim)
                victim = this.subagents.keys().next().value;
            if (!victim)
                break;
            this.subagents.delete(victim);
            this.subagentObservedAt.delete(victim);
        }
    }
}
