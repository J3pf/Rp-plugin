// Antigravity CLI (agy) stateful transcript.jsonl reader for RemotePi.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { IMAGE_MIMES, lookupInboxBlobMeta, parseMobileAttachmentPaths } from "../extension/attachments.js";
import { SNAPSHOT_LIMIT } from "../extension/snapshot.js";
import { LIMITS } from "../extension/forwarder.js";
import { extractLocalImagePathsFromMarkdown } from "../shared/media-upload.js";
import { SAFE_CONV_ID_RE, truncateBytes } from "../shared/util.js";
import { AGY_CLAUDE_CONTEXT_WINDOW, AGY_CONTEXT_WINDOW, AGY_GEMINI_CONTEXT_WINDOW, AGY_GPT_OSS_CONTEXT_WINDOW, computeContextUsage, extractAgyUserText, extractSessionTopic, isBackgroundTaskError, isFinalBackgroundWakeup, isSafeSystemSender, isServerRestartStopNotice, normalizeAgyToolCall, normalizeAgyToolCalls, parseAgyArgs, parseAgyScheduleInfo, parseAgyUpdateSteps, parseBackgroundTaskAck, parseSpawnedSubagentRefs, parseSystemWakeups, readFullStepsMap, readLogTail, readTranscriptChunk, realpathOrNull, resolveAgyContextWindow, resolveAllowedFileUri, resolveSafeFileCandidate, stepTimestampMs, subagentChanged, summarizeAgyToolTask, toNonNegInt, } from "./bridge/agy-normalize.js";
import { AGY_TAIL_WINDOW_BYTES, MODEL_CHANGE_RE, inferAgyHomeFromTranscriptPath, readTailBuffer, resolveAgyTranscriptPath, } from "./bridge/agy-paths.js";
import { readAgySessionModel } from "./bridge/external-metadata.js";
import { isAgyAskQuestionToolName, parseAgyAskQuestionArgs, } from "./bridge/agy-ask-question.js";
import { MAX_PENDING_TOOLS, attachUploadedMediaToEntries, buildBoundedTranscriptSnapshot, cloneSubagentEvent, computeLastActivityAt, } from "./bridge/transcript-reader.js";
import { readEarlierTranscriptPage } from "./bridge/earlier-history.js";
import { isInside } from "./validate.js";
export { AGY_CLAUDE_CONTEXT_WINDOW, AGY_CONTEXT_WINDOW, AGY_GEMINI_CONTEXT_WINDOW, AGY_GPT_OSS_CONTEXT_WINDOW, AGY_TAIL_WINDOW_BYTES, MODEL_CHANGE_RE, extractAgyUserText, extractSessionTopic, inferAgyHomeFromTranscriptPath, normalizeAgyToolCall, normalizeAgyToolCalls, parseAgyArgs, readTailBuffer, resolveAgyContextWindow, resolveAgyTranscriptPath, summarizeAgyToolTask, };
const MAX_SUBAGENTS = 100;
const MAX_SUBAGENT_TOOLS = 100;
const MAX_SUBAGENT_THINKING_BYTES = 1024;
const MAX_SUBAGENT_RESULT_BYTES = 4096;
const MAX_BG_TASKS = 50;
const CHILD_MODEL_CHECK_THROTTLE_MS = 10_000;
function formatCompactionTokenCount(n) {
    return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}
function formatAgyCheckpointSummary(step) {
    const inTok = toNonNegInt(step.input_tokens);
    const outTok = toNonNegInt(step.output_tokens);
    let header = "";
    if (inTok > 0 && outTok > 0) {
        header = `${formatCompactionTokenCount(inTok)} → ~${formatCompactionTokenCount(outTok)} tokens (resumen)`;
    }
    else if (inTok > 0) {
        header = `${formatCompactionTokenCount(inTok)} tokens compactados`;
    }
    else if (outTok > 0) {
        header = `~${formatCompactionTokenCount(outTok)} tokens (resumen)`;
    }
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
export const DEFAULT_BG_TASK_MAX_IDLE_MS = 5 * 60 * 1000;
export const DEFAULT_SUBAGENT_MAX_IDLE_MS = 10 * 60 * 1000;
export const MAX_SNAPSHOT_BYTES = 220 * 1024;
function mediaUriToPath(uri) {
    if (typeof uri !== "string" || !uri.trim())
        return null;
    const trimmed = uri.trim();
    if (trimmed.startsWith("file://")) {
        try {
            return fileURLToPath(trimmed);
        }
        catch {
            return null;
        }
    }
    return path.isAbsolute(trimmed) ? path.normalize(trimmed) : null;
}
/**
 * Stateful incremental reader for an agy `transcript.jsonl` file.
 * Produces SnapshotEntries for initial history and live AgentEventPayloads on new lines.
 */
export class AgyTranscriptReader {
    transcriptPath;
    redact;
    resolveModel;
    offset = 0;
    remainder = Buffer.alloc(0);
    discardUntilNewline = false;
    fileIno;
    fileDev;
    pendingReset = false;
    lastStepIndex = -1;
    pendingTools = [];
    entries = [];
    entryByteOffsets = new Map();
    hadEarlierBytesOnDisk = false;
    subagents = new Map();
    subagentObservedAt = new Map();
    convToTaskId = new Map();
    childCursors = new Map();
    bgTasks = new Map();
    todos = [];
    activeSchedule = null;
    lastTopic = null;
    lastModel = null;
    lastContextUsage = null;
    fullStepsCache = null;
    homeDir;
    siblingRoot;
    convBrainDir;
    brainRoot;
    cachedRealSiblingRoot;
    cachedRealBrainRoot;
    mediaOpts;
    constructor(transcriptPath, redact = () => false, resolveModel = () => null, mediaOpts = {}) {
        this.transcriptPath = transcriptPath;
        this.redact = redact;
        this.resolveModel = resolveModel;
        this.homeDir = inferAgyHomeFromTranscriptPath(this.transcriptPath);
        this.siblingRoot = path.dirname(path.dirname(path.resolve(this.transcriptPath)));
        this.convBrainDir = path.dirname(this.siblingRoot);
        this.brainRoot = path.resolve(this.homeDir, ".gemini", "antigravity-cli", "brain");
        this.cachedRealSiblingRoot = realpathOrNull(this.siblingRoot);
        this.cachedRealBrainRoot = realpathOrNull(this.brainRoot);
        this.mediaOpts = mediaOpts;
    }
    getConversationBrainDir() {
        return this.convBrainDir;
    }
    attachUploadedMedia(eid, filePath, ref) {
        return attachUploadedMediaToEntries(this.entries, eid, filePath, ref, this.redact());
    }
    hasRunningSubagents() {
        if (this.childCursors.size > 0)
            return true;
        for (const sub of this.subagents.values()) {
            if (sub.status === "running")
                return true;
        }
        return false;
    }
    /** Return true when any non-daemon background tool task (e.g. long `run_command`) is still executing. */
    hasRunningBackgroundTasks() {
        for (const bg of this.bgTasks.values()) {
            if (!bg.isDaemon)
                return true;
        }
        return false;
    }
    /**
     * Prune stale background task cursors whose log file disappeared or whose activity/mtime
     * has been idle for longer than `maxIdleMs` (default 5 minutes).
     */
    pruneStaleBackgroundTasks(nowMs = Date.now(), maxIdleMs = DEFAULT_BG_TASK_MAX_IDLE_MS) {
        if (this.bgTasks.size === 0)
            return 0;
        let pruned = 0;
        for (const [taskSender, bg] of this.bgTasks.entries()) {
            if (bg.logPath) {
                let st = null;
                try {
                    st = fs.lstatSync(bg.logPath);
                }
                catch {
                    st = null;
                }
                if (!st || st.isSymbolicLink() || !st.isFile()) {
                    if (bg.lastMtimeMs > 0 || bg.hasExplicitLogUri || nowMs - bg.lastActivityAt > maxIdleMs) {
                        this.bgTasks.delete(taskSender);
                        pruned++;
                    }
                    continue;
                }
                if (st.size !== bg.lastSize || st.mtimeMs !== bg.lastMtimeMs) {
                    bg.lastSize = st.size;
                    bg.lastMtimeMs = st.mtimeMs;
                    bg.lastActivityAt = nowMs;
                    continue;
                }
                if (nowMs - st.mtimeMs > maxIdleMs) {
                    this.bgTasks.delete(taskSender);
                    pruned++;
                }
            }
            else if (nowMs - bg.lastActivityAt > maxIdleMs) {
                this.bgTasks.delete(taskSender);
                pruned++;
            }
        }
        return pruned;
    }
    hasRunningWork() {
        return this.hasRunningSubagents() || this.hasRunningBackgroundTasks();
    }
    /**
     * Prune orphaned running subagents whose child transcript file has been idle (or missing)
     * longer than `maxIdleMs` (default 10 minutes), marking them `stopped` so a crashed subagent
     * never holds the parent agent in `working` indefinitely.
     */
    pruneStaleSubagents(nowMs = Date.now(), maxIdleMs = DEFAULT_SUBAGENT_MAX_IDLE_MS, outEvents) {
        if (this.subagents.size === 0 && this.childCursors.size === 0)
            return 0;
        const cursorByTaskId = new Map();
        for (const cursor of this.childCursors.values()) {
            cursorByTaskId.set(cursor.taskId, cursor);
        }
        const isRedacted = this.redact();
        let pruned = 0;
        for (const [taskId, sub] of this.subagents.entries()) {
            if (sub.status !== "running")
                continue;
            const cursor = cursorByTaskId.get(taskId);
            const startedAt = sub.startedAt ?? 0;
            let isStale = false;
            if (cursor) {
                let st = null;
                try {
                    st = fs.lstatSync(cursor.transcriptPath);
                }
                catch {
                    st = null;
                }
                if (st && !st.isSymbolicLink() && st.isFile()) {
                    isStale = nowMs - st.mtimeMs > maxIdleMs;
                }
                else {
                    isStale = nowMs - cursor.lastActivityAt > maxIdleMs;
                }
            }
            else {
                const observedAt = this.subagentObservedAt.get(taskId) ?? startedAt;
                isStale = nowMs - observedAt > maxIdleMs;
            }
            if (isStale) {
                const stopped = {
                    ...sub,
                    status: "stopped",
                    endedAt: nowMs,
                    ...(startedAt > 0 ? { durationMs: Math.max(0, nowMs - startedAt) } : {}),
                };
                this.setSubagent(taskId, stopped);
                if (cursor) {
                    this.childCursors.delete(cursor.convId);
                    this.convToTaskId.delete(cursor.convId);
                }
                for (const [mappedConvId, mappedTaskId] of Array.from(this.convToTaskId.entries())) {
                    if (mappedTaskId === taskId) {
                        this.convToTaskId.delete(mappedConvId);
                    }
                }
                outEvents?.push(this.cloneSubagent(stopped, isRedacted));
                pruned += 1;
            }
        }
        for (const [convId, cursor] of this.childCursors.entries()) {
            const sub = this.subagents.get(cursor.taskId);
            if (!sub || sub.status !== "running") {
                this.childCursors.delete(convId);
                this.convToTaskId.delete(convId);
                pruned += 1;
            }
        }
        for (const [convId, mappedTaskId] of Array.from(this.convToTaskId.entries())) {
            const sub = this.subagents.get(mappedTaskId);
            if (!sub || sub.status !== "running") {
                this.convToTaskId.delete(convId);
            }
        }
        return pruned;
    }
    /** Return latest live partial-result updates for still-running background tools present in the snapshot. */
    getRunningBackgroundUpdates(snapshotToolIds) {
        if (this.redact() || this.bgTasks.size === 0)
            return [];
        const out = [];
        for (const bg of this.bgTasks.values()) {
            if (!bg.lastTail)
                continue;
            if (snapshotToolIds && !snapshotToolIds.has(bg.toolCallId))
                continue;
            out.push({
                type: "tool_execution_update",
                toolCallId: bg.toolCallId,
                toolName: bg.name,
                partialResult: { content: [{ type: "text", text: bg.lastTail }] },
            });
        }
        return out;
    }
    getSubagents() {
        const isRedacted = this.redact();
        return Array.from(this.subagents.values(), (sub) => this.cloneSubagent(sub, isRedacted));
    }
    getTodos() {
        if (this.redact())
            return [];
        return this.todos.map((t) => ({ ...t }));
    }
    cloneSubagent(sub, isRedacted = this.redact()) {
        return cloneSubagentEvent(sub, isRedacted);
    }
    getSessionTopic() {
        if (this.redact())
            return null;
        return this.lastTopic;
    }
    /** Return the most recent model parsed from `USER_SETTINGS_CHANGE` in the transcript, if any. */
    getLastModel() {
        return this.lastModel;
    }
    effectiveModel() {
        return this.lastModel ?? this.resolveModel();
    }
    /** Return the most recent context window token usage observed in the transcript, if any. */
    getContextUsage() {
        if (!this.lastContextUsage)
            return null;
        return computeContextUsage(this.lastContextUsage.tokens, this.effectiveModel());
    }
    /** Current byte offset into the main transcript file. */
    get byteOffset() {
        return this.offset;
    }
    consumeReset() {
        const was = this.pendingReset;
        this.pendingReset = false;
        return was;
    }
    /** Return the currently pending interactive `ask_question` tool call, if any. */
    getPendingAskQuestion() {
        for (let i = this.pendingTools.length - 1; i >= 0; i--) {
            const t = this.pendingTools[i];
            if (t.askQuestionSpec) {
                return {
                    key: `${t.toolCallId}@${t.stepIndex}`,
                    stepIndex: t.stepIndex,
                    toolCallId: t.toolCallId,
                    spec: t.askQuestionSpec,
                    at: t.at,
                };
            }
        }
        return null;
    }
    /** Return a compact description of the currently executing tool call, if any. */
    getActiveTask() {
        if (this.redact())
            return null;
        for (let i = this.pendingTools.length - 1; i >= 0; i--) {
            const t = this.pendingTools[i];
            if (t.askQuestionSpec || isAgyAskQuestionToolName(t.name))
                continue;
            return summarizeAgyToolTask(t.name, t.args);
        }
        let latestBg = null;
        for (const bg of this.bgTasks.values()) {
            if (!bg.isDaemon)
                latestBg = bg;
        }
        if (latestBg)
            return summarizeAgyToolTask(latestBg.name, latestBg.args);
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
        if (this.activeSchedule) {
            if (this.activeSchedule.expiresAtMs && Date.now() >= this.activeSchedule.expiresAtMs) {
                this.activeSchedule = null;
            }
            else {
                return this.activeSchedule.label;
            }
        }
        return null;
    }
    /** Return the timestamp (ms) of the most recent conversation entry, or the transcript file mtime. */
    getLastActivityAt() {
        return computeLastActivityAt(this.entries, this.transcriptPath);
    }
    /** Load or refresh the transcript from disk and return the current snapshot (capped by count and byte budget). */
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
    /** Stateless backward page reader on this confined transcript file; never mutates live reader state. */
    readEarlierHistory(beforeCursor, limit, maxBytes) {
        return readEarlierTranscriptPage({
            transcriptPath: this.transcriptPath,
            format: "agy",
            beforeCursor,
            limit,
            maxBytes,
            redact: this.redact(),
        });
    }
    /** Read any newly appended lines from transcript.jsonl and active child transcripts, converting them into live events. */
    pollNewEvents() {
        const liveEvents = [];
        const chunk = readTranscriptChunk(this.transcriptPath, {
            offset: this.offset,
            remainder: this.remainder,
            discardUntilNewline: this.discardUntilNewline,
            ino: this.fileIno,
            dev: this.fileDev,
        });
        if (chunk) {
            if (chunk.reset) {
                this.pendingReset = true;
                this.discardUntilNewline = false;
                this.lastStepIndex = -1;
                this.pendingTools = [];
                this.entries = [];
                this.entryByteOffsets.clear();
                this.hadEarlierBytesOnDisk = false;
                this.subagents.clear();
                this.subagentObservedAt.clear();
                this.convToTaskId.clear();
                this.childCursors.clear();
                this.bgTasks.clear();
                this.todos = [];
                this.activeSchedule = null;
                this.lastTopic = null;
                this.lastModel = null;
                this.lastContextUsage = null;
                this.fullStepsCache = null;
            }
            if (chunk.skippedLeadingBytes) {
                this.hadEarlierBytesOnDisk = true;
            }
            this.offset = chunk.nextOffset;
            this.remainder = chunk.nextRemainder;
            this.discardUntilNewline = chunk.discardUntilNewline;
            this.fileIno = chunk.ino;
            this.fileDev = chunk.dev;
            if (chunk.lines.length > 0) {
                let fullStepsMap;
                for (let li = 0; li < chunk.lines.length; li++) {
                    const line = chunk.lines[li].trim();
                    if (!line.startsWith("{"))
                        continue;
                    let step;
                    try {
                        step = JSON.parse(line);
                    }
                    catch {
                        continue;
                    }
                    const idx = typeof step.step_index === "number" ? step.step_index : this.lastStepIndex + 1;
                    if (idx <= this.lastStepIndex)
                        continue;
                    this.lastStepIndex = idx;
                    const truncFields = Array.isArray(step.truncated_fields) ? step.truncated_fields : null;
                    const hasTrunc = Boolean(truncFields && (truncFields.includes("content") || truncFields.includes("tool_calls")));
                    const isTailLine = li >= chunk.lines.length - 5;
                    const isTailPlannerOrSys = (isTailLine && (step.type === "PLANNER_RESPONSE" || step.type === "SYSTEM_MESSAGE")) ||
                        (step.type === "SYSTEM_MESSAGE" && (this.convToTaskId.size > 0 || this.bgTasks.size > 0));
                    const needsFullToolCalls = step.type === "PLANNER_RESPONSE" &&
                        Boolean(truncFields?.includes("tool_calls")) &&
                        Array.isArray(step.tool_calls) &&
                        step.tool_calls.some((tc) => tc?.name === "invoke_subagent" ||
                            tc?.name === "swarm" ||
                            tc?.name === "run_workflow" ||
                            isAgyAskQuestionToolName(tc?.name) ||
                            tc?.name === "update_steps");
                    const nextPending = this.pendingTools[0];
                    const needsFullGeneric = step.type === "GENERIC" &&
                        Boolean(truncFields?.includes("content")) &&
                        Boolean(nextPending) &&
                        (Boolean(nextPending.subagentIds?.length) || !step.status || step.status === "RUNNING");
                    if (hasTrunc && (isTailPlannerOrSys || needsFullToolCalls || needsFullGeneric)) {
                        if (fullStepsMap === undefined) {
                            fullStepsMap = this.getFullStepsMap();
                        }
                        const full = fullStepsMap?.get(idx);
                        if (full)
                            step = full;
                    }
                    const beforeEntriesLen = this.entries.length;
                    this.processStep(step, idx, liveEvents);
                    const lineByteStart = chunk.lineByteStarts[li];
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
        }
        this.pollActiveChildren(liveEvents);
        this.pollActiveBackgroundTasks(liveEvents);
        return liveEvents;
    }
    getFullStepsMap() {
        const fullPath = path.join(path.dirname(this.transcriptPath), "transcript_full.jsonl");
        let st;
        try {
            st = fs.lstatSync(fullPath);
        }
        catch {
            this.fullStepsCache = null;
            return null;
        }
        if (!st.isFile() || st.isSymbolicLink()) {
            this.fullStepsCache = null;
            return null;
        }
        if (this.fullStepsCache &&
            this.fullStepsCache.fullPath === fullPath &&
            this.fullStepsCache.mtimeMs === st.mtimeMs &&
            this.fullStepsCache.size === st.size) {
            return this.fullStepsCache.map;
        }
        const map = readFullStepsMap(this.transcriptPath);
        if (!map) {
            this.fullStepsCache = null;
            return null;
        }
        this.fullStepsCache = { fullPath, mtimeMs: st.mtimeMs, size: st.size, map };
        return map;
    }
    getRealSiblingRoot() {
        if (this.cachedRealSiblingRoot === null) {
            this.cachedRealSiblingRoot = realpathOrNull(this.siblingRoot);
        }
        return this.cachedRealSiblingRoot;
    }
    getRealBrainRoot() {
        if (this.cachedRealBrainRoot === null) {
            this.cachedRealBrainRoot = realpathOrNull(this.brainRoot);
        }
        return this.cachedRealBrainRoot;
    }
    isContainedTaskLogPath(candidate, requireExists = false) {
        if (!path.basename(candidate).endsWith(".log"))
            return false;
        const resolved = resolveSafeFileCandidate(candidate, requireExists);
        if (!resolved)
            return false;
        const realSiblingRoot = this.getRealSiblingRoot();
        if (realSiblingRoot && isInside(path.join(realSiblingRoot, "tasks"), resolved.realPath)) {
            return true;
        }
        const realBrainRoot = this.getRealBrainRoot();
        if (realBrainRoot &&
            isInside(realBrainRoot, resolved.realPath) &&
            path.basename(path.dirname(resolved.realPath)) === "tasks") {
            return true;
        }
        return false;
    }
    resolveTaskLogPath(taskSender, logUri) {
        if (!isSafeSystemSender(taskSender))
            return null;
        const parts = taskSender.split("/");
        const taskPart = parts.length === 2 ? parts[1] : parts[0];
        return resolveAllowedFileUri(logUri, (candidate) => this.isContainedTaskLogPath(candidate, false), () => (SAFE_CONV_ID_RE.test(taskPart) ? path.join(this.siblingRoot, "tasks", `${taskPart}.log`) : null));
    }
    pollActiveBackgroundTasks(outEvents) {
        if (this.bgTasks.size === 0)
            return;
        const isRedacted = this.redact();
        for (const bg of this.bgTasks.values()) {
            try {
                this.pollBackgroundTaskCursor(bg, outEvents, isRedacted);
            }
            catch {
                /* isolate per-cursor errors so one broken task log cannot stall others */
            }
        }
    }
    pollBackgroundTaskCursor(bg, outEvents, isRedacted) {
        if (!bg.logPath || isRedacted)
            return;
        let st;
        try {
            st = fs.lstatSync(bg.logPath);
        }
        catch {
            bg.verifiedIno = undefined;
            return;
        }
        if (st.isSymbolicLink() || !st.isFile()) {
            bg.verifiedIno = undefined;
            return;
        }
        const unchangedVerified = bg.verifiedIno !== undefined &&
            st.ino === bg.verifiedIno &&
            st.mtimeMs === bg.verifiedMtimeMs &&
            st.size === bg.verifiedSize;
        if (unchangedVerified && st.size === bg.lastSize && st.mtimeMs === bg.lastMtimeMs)
            return;
        if (!unchangedVerified) {
            if (!this.isContainedTaskLogPath(bg.logPath, true)) {
                bg.verifiedIno = undefined;
                return;
            }
            bg.verifiedIno = st.ino;
            bg.verifiedMtimeMs = st.mtimeMs;
            bg.verifiedSize = st.size;
        }
        if (st.size === bg.lastSize && st.mtimeMs === bg.lastMtimeMs)
            return;
        const tail = readLogTail(bg.logPath);
        if (!tail)
            return;
        bg.lastSize = tail.size;
        bg.lastMtimeMs = tail.mtimeMs;
        bg.lastActivityAt = Date.now();
        if (tail.text === bg.lastTail)
            return;
        bg.lastTail = tail.text;
        outEvents.push({
            type: "tool_execution_update",
            toolCallId: bg.toolCallId,
            toolName: bg.name,
            partialResult: { content: [{ type: "text", text: tail.text }] },
        });
    }
    finalizeToolResult(eid, toolCallId, toolName, startedAt, endedAt, isError, rawOut, isRedacted, outEvents) {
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
        this.entries.push({ eid, kind: "tool_result", at: endedAt, msg: entryMsg });
        outEvents.push({
            type: "tool_execution_end",
            toolCallId,
            toolName,
            isError,
            durationMs: Math.max(0, endedAt - startedAt),
            ...(isRedacted ? {} : { result: resultObj, ...(truncated ? { truncated: true } : {}) }),
        });
    }
    isContainedChildTranscriptPath(candidate, requireExists = false) {
        if (path.basename(candidate) !== "transcript.jsonl")
            return false;
        const resolved = resolveSafeFileCandidate(candidate, requireExists);
        if (!resolved)
            return false;
        const realBrainRoot = this.getRealBrainRoot();
        if (realBrainRoot && isInside(realBrainRoot, resolved.realPath))
            return true;
        const realSiblingRoot = this.getRealSiblingRoot();
        if (realSiblingRoot && isInside(realSiblingRoot, resolved.realPath))
            return true;
        return false;
    }
    resolveChildTranscriptPath(convId, logAbsoluteUri) {
        if (!SAFE_CONV_ID_RE.test(convId))
            return null;
        return resolveAllowedFileUri(logAbsoluteUri, (candidate) => this.isContainedChildTranscriptPath(candidate, false), () => {
            try {
                return resolveAgyTranscriptPath(convId, this.homeDir);
            }
            catch {
                return null;
            }
        });
    }
    pollActiveChildren(outEvents) {
        if (this.childCursors.size === 0)
            return;
        for (const convId of this.childCursors.keys()) {
            try {
                this.pollChildCursor(convId, outEvents, true);
            }
            catch {
                /* isolate per-cursor errors so one broken child transcript cannot stall others */
            }
        }
    }
    pollChildCursor(convId, outEvents, emitIfChanged) {
        const cursor = this.childCursors.get(convId);
        if (!cursor)
            return;
        const isRedacted = this.redact();
        let chunk = null;
        let st = null;
        try {
            st = fs.lstatSync(cursor.transcriptPath);
        }
        catch {
            st = null;
        }
        if (st && !st.isSymbolicLink() && st.isFile()) {
            const unchangedVerified = cursor.verifiedIno !== undefined &&
                st.ino === cursor.verifiedIno &&
                (cursor.fileDev === undefined || st.dev === cursor.fileDev) &&
                st.mtimeMs === cursor.verifiedMtimeMs &&
                st.size === cursor.verifiedSize &&
                st.size === cursor.offset;
            if (!unchangedVerified) {
                if (this.isContainedChildTranscriptPath(cursor.transcriptPath, true)) {
                    cursor.verifiedIno = st.ino;
                    cursor.verifiedMtimeMs = st.mtimeMs;
                    cursor.verifiedSize = st.size;
                    cursor.lastActivityAt = Math.max(cursor.lastActivityAt, st.mtimeMs);
                    chunk = readTranscriptChunk(cursor.transcriptPath, {
                        offset: cursor.offset,
                        remainder: cursor.remainder,
                        discardUntilNewline: cursor.discardUntilNewline,
                        ino: cursor.fileIno,
                        dev: cursor.fileDev,
                    });
                }
                else {
                    cursor.verifiedIno = undefined;
                }
            }
        }
        else {
            cursor.verifiedIno = undefined;
        }
        if (chunk) {
            if (chunk.reset) {
                cursor.discardUntilNewline = false;
                cursor.lastStepIndex = -1;
                cursor.tools = [];
                cursor.toolCalls = 0;
                cursor.turns = 0;
                cursor.tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
                cursor.thinking = undefined;
            }
            cursor.offset = chunk.nextOffset;
            cursor.remainder = chunk.nextRemainder;
            cursor.discardUntilNewline = chunk.discardUntilNewline;
            cursor.fileIno = chunk.ino;
            cursor.fileDev = chunk.dev;
            for (const rawLine of chunk.lines) {
                const line = rawLine.trim();
                if (!line.startsWith("{"))
                    continue;
                let step;
                try {
                    step = JSON.parse(line);
                }
                catch {
                    continue;
                }
                const idx = typeof step.step_index === "number" ? step.step_index : cursor.lastStepIndex + 1;
                if (idx <= cursor.lastStepIndex)
                    continue;
                cursor.lastStepIndex = idx;
                if (step.type === "USER_INPUT" && typeof step.content === "string") {
                    const m = MODEL_CHANGE_RE.exec(step.content);
                    if (m?.[1]?.trim()) {
                        cursor.model = m[1].trim();
                        cursor.modelFromSession = true;
                    }
                    continue;
                }
                if (step.type === "PLANNER_RESPONSE") {
                    cursor.turns += 1;
                    if (!isRedacted && typeof step.thinking === "string" && step.thinking.trim()) {
                        cursor.thinking = truncateBytes(step.thinking.trim(), MAX_SUBAGENT_THINKING_BYTES).text;
                    }
                    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
                    for (let ci = 0; ci < calls.length; ci++) {
                        const norm = normalizeAgyToolCall(idx, ci, calls[ci]);
                        cursor.toolCalls += 1;
                        cursor.tools.push(norm.name);
                    }
                    if (cursor.tools.length > MAX_SUBAGENT_TOOLS) {
                        cursor.tools.splice(0, cursor.tools.length - MAX_SUBAGENT_TOOLS);
                    }
                    const inTok = toNonNegInt(step.input_tokens);
                    const cacheReadTok = toNonNegInt(step.cache_read_tokens);
                    const cacheWriteTok = toNonNegInt(step.cache_write_tokens);
                    const outTok = toNonNegInt(step.output_tokens);
                    const stepTotal = inTok + cacheReadTok + cacheWriteTok + outTok;
                    if (stepTotal > 0) {
                        cursor.tokens.input += inTok;
                        cursor.tokens.output += outTok;
                        cursor.tokens.cacheRead += cacheReadTok;
                        cursor.tokens.cacheWrite += cacheWriteTok;
                        cursor.tokens.total += stepTotal;
                    }
                }
            }
            if (chunk.lines.length > 0) {
                cursor.lastActivityAt = Math.max(cursor.lastActivityAt, Date.now());
                if (!cursor.hadTranscriptData) {
                    cursor.hadTranscriptData = true;
                    if (!cursor.modelFromSession)
                        cursor.lastModelCheckAt = 0;
                }
            }
        }
        if (!cursor.modelFromSession) {
            const now = Date.now();
            if (cursor.lastModelCheckAt === 0 || now - cursor.lastModelCheckAt >= CHILD_MODEL_CHECK_THROTTLE_MS) {
                cursor.lastModelCheckAt = now;
                const homeDir = inferAgyHomeFromTranscriptPath(cursor.transcriptPath);
                const { model: sessionModel } = readAgySessionModel(cursor.convId, homeDir, {
                    knownTranscriptModel: null,
                });
                if (sessionModel) {
                    cursor.model = sessionModel;
                    cursor.modelFromSession = true;
                }
            }
        }
        const sub = this.subagents.get(cursor.taskId);
        if (!sub)
            return;
        const next = {
            ...sub,
            label: isRedacted ? "[redacted]" : sub.label,
            tools: [...cursor.tools],
            ...(cursor.toolCalls > 0 ? { toolCalls: cursor.toolCalls } : {}),
            ...(cursor.turns > 0 ? { turns: cursor.turns } : {}),
            ...(cursor.tokens.total > 0 ? { tokens: { ...cursor.tokens } } : {}),
            ...(cursor.model ? { model: cursor.model } : {}),
            ...(!isRedacted && cursor.thinking ? { thinking: cursor.thinking } : {}),
        };
        if (isRedacted) {
            delete next.thinking;
            delete next.result;
            delete next.error;
        }
        if (subagentChanged(sub, next)) {
            this.setSubagent(cursor.taskId, next);
            if (emitIfChanged) {
                outEvents.push(this.cloneSubagent(next, isRedacted));
            }
        }
    }
    processStep(step, stepIndex, outEvents) {
        const at = stepTimestampMs(step, stepIndex);
        const eid = `agy:${stepIndex}`;
        const isRedacted = this.redact();
        if (step.type === "USER_INPUT") {
            this.handleUserInputStep(step, eid, at, isRedacted, outEvents);
        }
        else if (step.type === "SYSTEM_MESSAGE") {
            this.handleSystemMessageStep(step, eid, at, isRedacted, outEvents);
        }
        else if (step.type === "CHECKPOINT") {
            this.handleCheckpointStep(step, eid, at, isRedacted, outEvents);
        }
        else if (step.type === "ERROR_MESSAGE") {
            this.handleErrorMessageStep(step, eid, at, isRedacted, outEvents);
        }
        else if (step.type === "PLANNER_RESPONSE") {
            this.handlePlannerResponseStep(step, stepIndex, eid, at, isRedacted, outEvents);
        }
        else if (step.type === "GENERIC" && this.pendingTools.length > 0) {
            this.handleGenericStep(step, eid, at, isRedacted, outEvents);
        }
    }
    handleCheckpointStep(step, eid, at, isRedacted, outEvents) {
        if (step.status && step.status !== "DONE")
            return;
        this.pendingTools = [];
        const outTok = toNonNegInt(step.output_tokens);
        if (outTok > 0) {
            this.lastContextUsage = computeContextUsage(outTok, this.effectiveModel());
        }
        const summary = formatAgyCheckpointSummary(step);
        this.entries.push({ eid, kind: "compaction", at, msg: isRedacted ? {} : { summary } });
        outEvents.push({ type: "session_compact", ...(isRedacted ? {} : { summary }) });
    }
    handleErrorMessageStep(step, eid, at, isRedacted, outEvents) {
        const raw = typeof step.error === "string" && step.error.trim()
            ? step.error.trim()
            : typeof step.content === "string" && step.content.trim()
                ? step.content.trim()
                : "";
        if (!raw)
            return;
        const text = isRedacted ? "[redacted]" : truncateBytes(raw, 2048).text;
        this.entries.push({
            eid,
            kind: "custom",
            at,
            msg: { kind: "error", text, error: text },
        });
        outEvents.push({ type: "error", message: text });
    }
    handleUserInputStep(step, eid, at, isRedacted, outEvents) {
        if (typeof step.content === "string") {
            const modelChange = MODEL_CHANGE_RE.exec(step.content);
            if (modelChange?.[1]?.trim()) {
                this.lastModel = modelChange[1].trim();
            }
        }
        const extracted = extractAgyUserText(step.content);
        if (extracted.kind === "skip")
            return;
        // Flush any unmatched pending tools before a real user turn or compaction
        this.pendingTools = [];
        this.activeSchedule = null;
        if (extracted.kind === "compaction") {
            this.entries.push({ eid, kind: "compaction", at, msg: isRedacted ? {} : { summary: extracted.text } });
            outEvents.push({ type: "session_compact", ...(isRedacted ? {} : { summary: extracted.text }) });
            return;
        }
        if (!this.lastTopic) {
            this.lastTopic = extractSessionTopic(extracted.text);
        }
        const contentBlocks = [{ type: "text", text: truncateBytes(extracted.text, LIMITS.resultMaxBytes).text }];
        if (!isRedacted) {
            const seenBlobIds = new Set();
            const seenPaths = new Set();
            if (this.mediaOpts.inboxDir) {
                for (const attPath of parseMobileAttachmentPaths(extracted.text)) {
                    const meta = lookupInboxBlobMeta(attPath, this.mediaOpts.inboxDir);
                    if (meta && IMAGE_MIMES.has(meta.mime) && !seenBlobIds.has(meta.blobId)) {
                        seenBlobIds.add(meta.blobId);
                        seenPaths.add(attPath);
                        contentBlocks.push({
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
                }
            }
            if (Array.isArray(step.media)) {
                for (const m of step.media) {
                    if (!m?.mime_type?.startsWith("image/"))
                        continue;
                    const mediaPath = mediaUriToPath(m.uri);
                    if (mediaPath && !seenPaths.has(mediaPath)) {
                        seenPaths.add(mediaPath);
                        const cached = this.mediaOpts.resolveCachedMedia?.(mediaPath);
                        if (cached) {
                            if (!cached.blobId || !seenBlobIds.has(cached.blobId)) {
                                if (cached.blobId)
                                    seenBlobIds.add(cached.blobId);
                                contentBlocks.push(cached);
                            }
                        }
                        else {
                            contentBlocks.push({
                                type: "image_ref",
                                mimeType: m.mime_type,
                                bytes: 0,
                                filename: path.basename(mediaPath),
                            });
                            this.mediaOpts.onMediaCandidate?.(eid, mediaPath);
                        }
                    }
                    else if (!mediaPath) {
                        contentBlocks.push({ type: "image_ref", mimeType: m.mime_type, bytes: 0 });
                    }
                }
            }
        }
        const msg = isRedacted ? { role: "user", timestamp: at } : { role: "user", timestamp: at, content: contentBlocks };
        this.entries.push({ eid, kind: "user", at, msg });
        if (!isRedacted) {
            outEvents.push({ type: "message_end", message: msg });
        }
    }
    stopSubagent(taskId, convId, at, isRedacted, outEvents) {
        if (convId) {
            this.pollChildCursor(convId, outEvents, false);
            this.convToTaskId.delete(convId);
            this.childCursors.delete(convId);
        }
        else {
            for (const [mappedConvId, mappedTaskId] of Array.from(this.convToTaskId.entries())) {
                if (mappedTaskId !== taskId)
                    continue;
                this.pollChildCursor(mappedConvId, outEvents, false);
                this.convToTaskId.delete(mappedConvId);
                this.childCursors.delete(mappedConvId);
            }
        }
        const sub = this.subagents.get(taskId);
        if (!sub || sub.status !== "running")
            return;
        const stopped = {
            ...sub,
            label: isRedacted ? "[redacted]" : sub.label,
            status: "stopped",
            endedAt: at,
            durationMs: Math.max(0, at - (sub.startedAt ?? at)),
        };
        if (isRedacted) {
            delete stopped.thinking;
            delete stopped.result;
            delete stopped.error;
        }
        this.setSubagent(taskId, stopped);
        outEvents.push(this.cloneSubagent(stopped, isRedacted));
    }
    stopAllRunningSubagents(at, isRedacted, outEvents) {
        const runningTaskIds = [];
        for (const [taskId, sub] of this.subagents.entries()) {
            if (sub.status === "running")
                runningTaskIds.push(taskId);
        }
        for (const taskId of runningTaskIds) {
            this.stopSubagent(taskId, null, at, isRedacted, outEvents);
        }
        this.convToTaskId.clear();
        this.childCursors.clear();
    }
    handleSystemMessageStep(step, eid, at, isRedacted, outEvents) {
        const wakeups = parseSystemWakeups(typeof step.content === "string" ? step.content : "");
        if (wakeups.length === 0)
            return;
        for (let wi = 0; wi < wakeups.length; wi++) {
            const parsed = wakeups[wi];
            const wakeupEid = wi === 0 ? eid : `${eid}:${wi}`;
            if (isServerRestartStopNotice(parsed.sender, parsed.content)) {
                this.activeSchedule = null;
                this.stopAllRunningSubagents(at, isRedacted, outEvents);
                let bi = 0;
                for (const [taskSender, bg] of Array.from(this.bgTasks.entries())) {
                    this.bgTasks.delete(taskSender);
                    this.finalizeToolResult(`${wakeupEid}:restart:${bi++}`, bg.toolCallId, bg.name, bg.startedAt, at, false, parsed.content || bg.lastTail || "", isRedacted, outEvents);
                }
                continue;
            }
            const bg = this.bgTasks.get(parsed.sender);
            if (bg) {
                if (!isFinalBackgroundWakeup(parsed.content)) {
                    this.pollBackgroundTaskCursor(bg, outEvents, isRedacted);
                    const snippet = !isRedacted && parsed.content ? truncateBytes(parsed.content, LIMITS.resultMaxBytes).text : "";
                    if (snippet && snippet !== bg.lastTail) {
                        bg.lastTail = snippet;
                        bg.lastActivityAt = Date.now();
                        outEvents.push({
                            type: "tool_execution_update",
                            toolCallId: bg.toolCallId,
                            toolName: bg.name,
                            partialResult: { content: [{ type: "text", text: snippet }] },
                        });
                    }
                    continue;
                }
                const bgIsError = isBackgroundTaskError(parsed.content);
                const finalOut = parsed.content || bg.lastTail || "";
                this.bgTasks.delete(parsed.sender);
                this.finalizeToolResult(wakeupEid, bg.toolCallId, bg.name, bg.startedAt, at, bgIsError, finalOut, isRedacted, outEvents);
                continue;
            }
            const taskId = this.convToTaskId.get(parsed.sender);
            if (!taskId)
                continue;
            this.pollChildCursor(parsed.sender, outEvents, false);
            this.convToTaskId.delete(parsed.sender);
            this.childCursors.delete(parsed.sender);
            const sub = this.subagents.get(taskId);
            if (sub) {
                const completed = {
                    ...sub,
                    label: isRedacted ? "[redacted]" : sub.label,
                    status: "completed",
                    endedAt: at,
                    durationMs: Math.max(0, at - (sub.startedAt ?? at)),
                    ...(!isRedacted && parsed.content
                        ? { result: truncateBytes(parsed.content, MAX_SUBAGENT_RESULT_BYTES).text }
                        : {}),
                };
                if (isRedacted) {
                    delete completed.thinking;
                    delete completed.result;
                    delete completed.error;
                }
                this.setSubagent(taskId, completed);
                outEvents.push(this.cloneSubagent(completed, isRedacted));
            }
        }
    }
    handlePlannerResponseStep(step, stepIndex, eid, at, isRedacted, outEvents) {
        const inTok = toNonNegInt(step.input_tokens);
        const cacheReadTok = toNonNegInt(step.cache_read_tokens);
        const cacheWriteTok = toNonNegInt(step.cache_write_tokens);
        const outTok = toNonNegInt(step.output_tokens);
        const totalTok = inTok + cacheReadTok + cacheWriteTok + outTok;
        let stepUsage;
        if (totalTok > 0) {
            const usageInfo = computeContextUsage(totalTok, this.effectiveModel());
            this.lastContextUsage = usageInfo;
            stepUsage = {
                input: inTok,
                output: outTok,
                cacheRead: cacheReadTok,
                cacheWrite: cacheWriteTok,
                totalTokens: totalTok,
                contextWindow: usageInfo.contextWindow,
                contextPercent: usageInfo.percent,
            };
        }
        const blocks = [];
        if (!isRedacted && typeof step.thinking === "string" && step.thinking.trim()) {
            blocks.push({ type: "thinking", thinking: truncateBytes(step.thinking.trim(), LIMITS.resultMaxBytes).text });
        }
        if (!isRedacted && typeof step.content === "string" && step.content.trim()) {
            blocks.push({ type: "text", text: truncateBytes(step.content.trim(), LIMITS.resultMaxBytes).text });
        }
        if (!isRedacted) {
            const candidates = [];
            const seenCandidate = new Set();
            const addCandidate = (p, mimeType, fromStepMedia) => {
                if (!p || seenCandidate.has(p))
                    return;
                seenCandidate.add(p);
                candidates.push({ filePath: p, mimeType, fromStepMedia });
            };
            if (Array.isArray(step.media)) {
                for (const m of step.media) {
                    if (m?.mime_type?.startsWith("image/")) {
                        addCandidate(mediaUriToPath(m.uri), m.mime_type, true);
                    }
                }
            }
            if (typeof step.content === "string") {
                for (const p of extractLocalImagePathsFromMarkdown(step.content, this.mediaOpts.cwd?.() ?? undefined)) {
                    addCandidate(p, "image/png", false);
                }
            }
            for (const candidate of candidates) {
                const cached = this.mediaOpts.resolveCachedMedia?.(candidate.filePath);
                if (cached) {
                    blocks.push(cached);
                }
                else {
                    if (candidate.fromStepMedia) {
                        blocks.push({
                            type: "image_ref",
                            mimeType: candidate.mimeType,
                            bytes: 0,
                            filename: path.basename(candidate.filePath),
                        });
                    }
                    this.mediaOpts.onMediaCandidate?.(eid, candidate.filePath);
                }
            }
        }
        const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
        const expandedPerCall = [];
        for (let i = 0; i < calls.length; i++) {
            const norms = normalizeAgyToolCalls(stepIndex, i, calls[i]);
            expandedPerCall.push(norms);
            for (const norm of norms) {
                blocks.push({
                    type: "toolCall",
                    id: norm.toolCallId,
                    name: norm.name,
                    arguments: isRedacted ? {} : norm.args,
                });
            }
        }
        if (blocks.length > 0) {
            const msg = isRedacted
                ? { role: "assistant", timestamp: at, ...(stepUsage ? { usage: stepUsage } : {}) }
                : { role: "assistant", timestamp: at, content: blocks, ...(stepUsage ? { usage: stepUsage } : {}) };
            this.entries.push({ eid, kind: "assistant", at, msg });
            if (!isRedacted) {
                outEvents.push({ type: "message_end", message: msg });
            }
        }
        for (let ci = 0; ci < expandedPerCall.length; ci++) {
            const norms = expandedPerCall[ci];
            if (norms.length === 0)
                continue;
            const rawCall = calls[ci];
            if (rawCall?.name === "update_steps") {
                const parsedTodos = parseAgyUpdateSteps(rawCall.args ?? rawCall.arguments);
                if (parsedTodos.length > 0) {
                    this.todos = parsedTodos;
                    outEvents.push({
                        type: "todo_update",
                        tasks: isRedacted ? [] : parsedTodos.map((t) => ({ ...t })),
                    });
                }
            }
            else if (rawCall?.name === "schedule") {
                const sched = parseAgyScheduleInfo(rawCall.args ?? rawCall.arguments);
                if (sched) {
                    this.activeSchedule = {
                        label: sched.label,
                        isCron: sched.isCron,
                        ...(sched.durationSec ? { expiresAtMs: at + sched.durationSec * 1000 } : {}),
                    };
                }
            }
            const first = norms[0];
            const subagentIds = norms.filter((n) => Boolean(n.subagentSpec)).map((n) => n.toolCallId);
            const askQuestionSpec = rawCall && isAgyAskQuestionToolName(rawCall.name)
                ? parseAgyAskQuestionArgs(rawCall.args ?? rawCall.arguments) ?? undefined
                : undefined;
            this.pendingTools.push({
                stepIndex,
                toolCallId: first.toolCallId,
                name: first.name,
                args: first.args,
                at,
                ...(first.isDaemon ? { isDaemon: true } : {}),
                ...(first.killTaskSender ? { killTaskSender: first.killTaskSender } : {}),
                ...(first.killSubagents ? { killSubagents: first.killSubagents } : {}),
                ...(first.killSwarmName ? { killSwarmName: first.killSwarmName } : {}),
                subagentSpec: first.subagentSpec,
                ...(subagentIds.length > 0 ? { subagentIds } : {}),
                ...(askQuestionSpec ? { askQuestionSpec } : {}),
            });
            while (this.pendingTools.length > MAX_PENDING_TOOLS) {
                this.pendingTools.shift();
            }
            for (const norm of norms) {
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
                        agent: norm.subagentSpec.typeName,
                        label: isRedacted ? "[redacted]" : norm.subagentSpec.role,
                        status: "running",
                        startedAt: at,
                        ...(norm.subagentSpec.model ? { model: norm.subagentSpec.model } : {}),
                        ...(!isRedacted && norm.subagentSpec.swarmRole ? { swarmRole: norm.subagentSpec.swarmRole } : {}),
                        ...(!isRedacted && norm.subagentSpec.workflowPhase ? { workflowPhase: norm.subagentSpec.workflowPhase } : {}),
                        tools: [],
                    };
                    this.setSubagent(norm.toolCallId, sub);
                    outEvents.push(this.cloneSubagent(sub, isRedacted));
                }
            }
        }
    }
    handleGenericStep(step, eid, at, isRedacted, outEvents) {
        const pending = this.pendingTools.shift();
        const isError = step.status === "ERROR";
        const rawOut = typeof step.content === "string" ? step.content : "";
        if (pending.name === "schedule" && isError) {
            this.activeSchedule = null;
        }
        let killedBgTask = false;
        if (pending.killTaskSender && !isError) {
            const killed = this.bgTasks.get(pending.killTaskSender);
            if (killed) {
                killedBgTask = true;
                this.bgTasks.delete(pending.killTaskSender);
                this.finalizeToolResult(`${eid}:killed`, killed.toolCallId, killed.name, killed.startedAt, at, false, rawOut || killed.lastTail || "", isRedacted, outEvents);
            }
        }
        if (pending.name === "manage_task" &&
            !isError &&
            !killedBgTask &&
            String(pending.args.Action ?? pending.args.action ?? "").trim().toLowerCase() === "kill") {
            this.activeSchedule = null;
        }
        if (pending.killSubagents && !isError) {
            if (pending.killSubagents.all) {
                this.stopAllRunningSubagents(at, isRedacted, outEvents);
            }
            else {
                for (const convId of pending.killSubagents.conversationIds) {
                    const taskId = this.convToTaskId.get(convId);
                    if (taskId) {
                        this.stopSubagent(taskId, convId, at, isRedacted, outEvents);
                    }
                }
            }
        }
        if (pending.killSwarmName && !isError) {
            const target = pending.killSwarmName;
            for (const [taskId, sub] of Array.from(this.subagents.entries())) {
                if (sub.status !== "running" || sub.agent !== "swarm")
                    continue;
                const role = sub.swarmRole || sub.label || "";
                if (target === "all" || role === target || role.startsWith(`${target}-`)) {
                    this.stopSubagent(taskId, null, at, isRedacted, outEvents);
                }
            }
        }
        if (!pending.subagentIds?.length && !isError && (step.status === "RUNNING" || !step.status)) {
            const bgAck = parseBackgroundTaskAck(rawOut);
            if (bgAck) {
                const logPath = this.resolveTaskLogPath(bgAck.taskSender, bgAck.logUri);
                const cursor = {
                    taskSender: bgAck.taskSender,
                    toolCallId: pending.toolCallId,
                    name: pending.name,
                    args: pending.args,
                    startedAt: pending.at,
                    lastActivityAt: Date.now(),
                    isDaemon: Boolean(pending.isDaemon),
                    logPath,
                    hasExplicitLogUri: Boolean(bgAck.logUri),
                    lastSize: 0,
                    lastMtimeMs: 0,
                };
                this.setBgTask(bgAck.taskSender, cursor);
                this.pollBackgroundTaskCursor(cursor, outEvents, isRedacted);
                if (!isRedacted && !cursor.lastTail && bgAck.initialTail) {
                    cursor.lastTail = bgAck.initialTail;
                    outEvents.push({
                        type: "tool_execution_update",
                        toolCallId: cursor.toolCallId,
                        toolName: cursor.name,
                        partialResult: { content: [{ type: "text", text: bgAck.initialTail }] },
                    });
                }
                return;
            }
        }
        const targetIds = pending.subagentIds && pending.subagentIds.length > 0 ? pending.subagentIds : [pending.toolCallId];
        for (let si = 0; si < targetIds.length; si++) {
            const targetEid = si === 0 ? eid : `${eid}:${si}`;
            this.finalizeToolResult(targetEid, targetIds[si], pending.name, pending.at, at, isError, rawOut, isRedacted, outEvents);
            if (si === 0 && !isRedacted && Array.isArray(step.media)) {
                for (const m of step.media) {
                    if (!m?.mime_type?.startsWith("image/"))
                        continue;
                    const mediaPath = mediaUriToPath(m.uri);
                    if (!mediaPath)
                        continue;
                    const cached = this.mediaOpts.resolveCachedMedia?.(mediaPath);
                    if (cached) {
                        const mediaEv = this.attachUploadedMedia(targetEid, mediaPath, cached);
                        if (mediaEv)
                            outEvents.push(mediaEv);
                    }
                    else {
                        this.mediaOpts.onMediaCandidate?.(targetEid, mediaPath);
                    }
                }
            }
        }
        if (pending.subagentIds && pending.subagentIds.length > 0) {
            const refs = isError ? [] : parseSpawnedSubagentRefs(rawOut);
            const hasValidAck = !isError && refs.some(Boolean);
            for (let si = 0; si < pending.subagentIds.length; si++) {
                const subId = pending.subagentIds[si];
                const sub = this.subagents.get(subId);
                if (!sub)
                    continue;
                const ref = hasValidAck ? refs[si] ?? null : null;
                if (ref) {
                    this.convToTaskId.set(ref.conversationId, subId);
                    const childPath = this.resolveChildTranscriptPath(ref.conversationId, ref.logAbsoluteUri);
                    if (childPath) {
                        this.childCursors.set(ref.conversationId, {
                            taskId: subId,
                            convId: ref.conversationId,
                            transcriptPath: childPath,
                            offset: 0,
                            remainder: Buffer.alloc(0),
                            discardUntilNewline: false,
                            lastStepIndex: -1,
                            tools: [],
                            toolCalls: 0,
                            turns: 0,
                            tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                            ...(sub.model ? { model: sub.model } : {}),
                            modelFromSession: false,
                            lastModelCheckAt: 0,
                            lastActivityAt: Date.now(),
                            hadTranscriptData: false,
                        });
                    }
                    continue;
                }
                const finished = {
                    ...sub,
                    label: isRedacted ? "[redacted]" : sub.label,
                    status: isError ? "error" : "done",
                    endedAt: at,
                    durationMs: Math.max(0, at - (sub.startedAt ?? at)),
                    ...(isRedacted
                        ? {}
                        : isError
                            ? { error: truncateBytes(rawOut, MAX_SUBAGENT_RESULT_BYTES).text }
                            : { result: truncateBytes(rawOut, MAX_SUBAGENT_RESULT_BYTES).text }),
                };
                if (isRedacted) {
                    delete finished.thinking;
                    delete finished.result;
                    delete finished.error;
                }
                this.setSubagent(subId, finished);
                outEvents.push(this.cloneSubagent(finished, isRedacted));
            }
        }
    }
    setBgTask(taskSender, cursor) {
        this.bgTasks.delete(taskSender);
        this.bgTasks.set(taskSender, cursor);
        while (this.bgTasks.size > MAX_BG_TASKS) {
            const oldest = this.bgTasks.keys().next().value;
            if (!oldest)
                break;
            this.bgTasks.delete(oldest);
        }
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
            for (const [convId, mappedTaskId] of this.convToTaskId) {
                if (mappedTaskId === victim) {
                    this.convToTaskId.delete(convId);
                    this.childCursors.delete(convId);
                }
            }
        }
    }
}
