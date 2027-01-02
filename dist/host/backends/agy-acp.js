// Opt-in Antigravity CLI ACP (`agy acp --stdio`) JSON-RPC 2.0 backend & relay session bridge.
// Security invariant: ALWAYS spawns with `--dangerously-skip-permissions=false` and `shell: false`,
// routing `session/request_permission` fail-closed through RemotePi's PromptBroker.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Connection } from "../../extension/connection.js";
import { relayBlobFetcher, resolveAttachments } from "../../extension/attachments.js";
import { resolveInboxDir } from "../../extension/config.js";
import { pendingAnswers, routeInbound } from "../../extension/inbound.js";
import { Broker, parseOptionIndex } from "../../extension/prompts/broker.js";
import { Classifier, promptContext } from "../../extension/prompts/classify.js";
import { SessionSealingController } from "../../extension/sealing-session.js";
import { LIMITS, truncateJsonValue } from "../../extension/forwarder.js";
import { MAX_SNAPSHOT_BYTES, SNAPSHOT_LIMIT } from "../../extension/snapshot.js";
import { pluginVersion } from "../../extension/version.js";
import { newId, } from "../../shared/protocol.js";
import { openRegularNoFollow } from "../../shared/path-guard.js";
import { LruSet, errMsg, safeUser, splitCommand, truncateBytes } from "../../shared/util.js";
import { availableEffortsForAgyModel, readAgySettingsSummary } from "../agy-catalog.js";
import { applyAgyModeControl, buildAgyModelsPayload, buildAgySessionsPayload, compactAgyConversationsControl, renameAgySessionControl, } from "../bridge/agy-control-helpers.js";
import { inferAgyModelProvider } from "../bridge/agy-statusline.js";
import { realpathOrNull, resolveSafeFileCandidate } from "../bridge/agy-normalize.js";
import { resolveAgyTranscriptPath } from "../bridge/agy-paths.js";
import { createAgyServerClientFromEnv } from "../bridge/agy-server-client.js";
import { findTranscriptOffsetBeforeTail, readEarlierTranscriptPage } from "../bridge/earlier-history.js";
import { buildBoundedTranscriptSnapshot } from "../bridge/transcript-reader.js";
import { readGitHeadAndDirty } from "../git.js";
import { HostError, isInside, validateAgyAgentName, validateAgyConversationId, validateAgyMode, validateAgyModelId, } from "../validate.js";
const MAX_ACP_LINE_BYTES = 4 * 1024 * 1024;
const MAX_ACP_STDERR_BYTES = 16 * 1024;
const DEFAULT_RPC_TIMEOUT_MS = 60_000;
const PROMPT_RPC_TIMEOUT_MS = 30 * 60 * 1000;
const PERMISSION_PROMPT_TIMEOUT_MS = 300_000;
const DEFAULT_KILL_GRACE_MS = 1_000;
const MAX_SNAPSHOT_ENTRIES = SNAPSHOT_LIMIT;
const MAX_STREAM_BUFFER_BYTES = 128 * 1024;
const MAX_TURN_TOOL_CALLS = 64;
/** Build validated CLI arguments for `agy acp --stdio --dangerously-skip-permissions=false`. */
export function buildAgyAcpArgs(opts) {
    const args = [...(opts.prefixArgs ?? []), "acp", "--stdio", "--dangerously-skip-permissions=false"];
    if (opts.sandbox)
        args.push("--sandbox");
    if (opts.agent)
        args.push("--agent", validateAgyAgentName(opts.agent));
    if (Array.isArray(opts.addDirs)) {
        for (const dir of opts.addDirs) {
            if (dir)
                args.push("--add-dir", dir);
        }
    }
    return args;
}
/**
 * Low-level JSON-RPC 2.0 newline-delimited stdio client for `agy acp`.
 */
export class AgyAcpClient {
    opts;
    child = null;
    nextId = 1;
    pending = new Map();
    stdoutBuf = "";
    stderrBuf = "";
    closed = false;
    ac = new AbortController();
    constructor(opts) {
        this.opts = opts;
    }
    get running() {
        return !this.closed && this.child !== null && this.child.exitCode === null;
    }
    get pid() {
        return this.child?.pid;
    }
    start() {
        if (this.child || this.closed)
            return;
        const cmd = this.opts.command ?? "agy";
        const args = buildAgyAcpArgs({
            prefixArgs: this.opts.prefixArgs,
            sandbox: this.opts.sandbox,
            agent: this.opts.agent,
            addDirs: this.opts.addDirs,
        });
        const child = spawn(cmd, args, {
            cwd: this.opts.cwd,
            env: this.opts.env ?? process.env,
            shell: false,
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
            ...(process.platform !== "win32" ? { detached: true } : {}),
        });
        this.child = child;
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        const onPipeError = (streamName) => (err) => {
            this.opts.onLog?.(`agy-acp ${streamName} error: ${errMsg(err)}`);
            const active = this.child;
            this.handleProcessClosed(null, null, err);
            if (active)
                this.terminateChild(active);
        };
        child.stdin.on("error", onPipeError("stdin"));
        child.stdout.on("error", onPipeError("stdout"));
        child.stderr.on("error", onPipeError("stderr"));
        child.stdout.on("data", (chunk) => this.onStdout(chunk));
        child.stderr.on("data", (chunk) => {
            this.stderrBuf += chunk;
            if (this.stderrBuf.length > MAX_ACP_STDERR_BYTES) {
                this.stderrBuf = this.stderrBuf.slice(-MAX_ACP_STDERR_BYTES);
            }
        });
        child.on("error", (err) => {
            this.opts.onLog?.(`agy-acp process error: ${errMsg(err)}`);
            const active = this.child;
            this.handleProcessClosed(null, null, err);
            if (active)
                this.terminateChild(active);
        });
        child.on("close", (code, signal) => {
            this.handleProcessClosed(code, signal);
        });
    }
    signalChild(child, sig) {
        if (process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0) {
            try {
                process.kill(-child.pid, sig);
                return;
            }
            catch {
                /* fall through to direct child.kill */
            }
        }
        try {
            child.kill(sig);
        }
        catch {
            /* ignore */
        }
    }
    terminateChild(child) {
        if (child.exitCode !== null || child.signalCode !== null)
            return;
        this.signalChild(child, "SIGTERM");
        const graceMs = Math.max(50, this.opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS);
        const killTimer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
                this.signalChild(child, "SIGKILL");
            }
        }, graceMs);
        killTimer.unref?.();
        child.once("exit", () => clearTimeout(killTimer));
    }
    onStdout(chunk) {
        if (this.closed)
            return;
        this.stdoutBuf += chunk;
        let nl = this.stdoutBuf.indexOf("\n");
        while (nl >= 0) {
            if (this.closed) {
                this.stdoutBuf = "";
                return;
            }
            const rawLine = this.stdoutBuf.slice(0, nl);
            this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
            if (Buffer.byteLength(rawLine, "utf8") > MAX_ACP_LINE_BYTES) {
                this.opts.onLog?.("agy-acp stdout line exceeded max buffer; terminating process");
                const child = this.child;
                this.handleProcessClosed(null, null, new Error("agy-acp stdout line exceeded max buffer"));
                if (child)
                    this.terminateChild(child);
                return;
            }
            const line = rawLine.trim();
            if (line.startsWith("{")) {
                this.handleLine(line);
            }
            if (this.closed) {
                this.stdoutBuf = "";
                return;
            }
            nl = this.stdoutBuf.indexOf("\n");
        }
        if (!this.closed && Buffer.byteLength(this.stdoutBuf, "utf8") > MAX_ACP_LINE_BYTES) {
            this.opts.onLog?.("agy-acp stdout line exceeded max buffer; terminating process");
            const child = this.child;
            this.handleProcessClosed(null, null, new Error("agy-acp stdout line exceeded max buffer"));
            if (child)
                this.terminateChild(child);
        }
    }
    handleLine(line) {
        let parsed;
        try {
            parsed = JSON.parse(line);
        }
        catch {
            return;
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
            return;
        const msg = parsed;
        // Response to an outbound request
        if (msg.id !== undefined && msg.method === undefined) {
            let id = null;
            if (typeof msg.id === "number") {
                if (Number.isSafeInteger(msg.id))
                    id = msg.id;
            }
            else if (typeof msg.id === "string" && /^\d+$/.test(msg.id)) {
                const num = Number(msg.id);
                if (Number.isSafeInteger(num))
                    id = num;
            }
            if (id === null)
                return;
            const pending = this.pending.get(id);
            if (!pending)
                return;
            this.pending.delete(id);
            clearTimeout(pending.timer);
            if (msg.error && typeof msg.error === "object") {
                const e = msg.error;
                pending.reject(new Error(`ACP error ${String(e.code ?? "")}: ${String(e.message ?? "unknown")}`));
            }
            else {
                pending.resolve(msg.result);
            }
            return;
        }
        // Inbound notification (no id)
        if (typeof msg.method === "string" && msg.id === undefined) {
            if (msg.method === "session/update" && msg.params && typeof msg.params === "object") {
                try {
                    this.opts.onUpdate?.(msg.params);
                }
                catch (err) {
                    this.opts.onLog?.(`agy-acp onUpdate error: ${errMsg(err)}`);
                }
            }
            return;
        }
        // Inbound server-to-client request (has both valid id and method)
        if (typeof msg.method === "string" &&
            (typeof msg.id === "string" || (typeof msg.id === "number" && Number.isFinite(msg.id)))) {
            void this.handleServerRequest(msg.id, msg.method, msg.params);
        }
    }
    async handleServerRequest(id, method, params) {
        if (method === "session/request_permission") {
            try {
                const outcome = this.opts.onPermissionRequest
                    ? await this.opts.onPermissionRequest((params ?? {}), this.ac.signal)
                    : { outcome: "cancelled" };
                this.writeFrame({ jsonrpc: "2.0", id, result: { outcome } });
            }
            catch (err) {
                this.opts.onLog?.(`agy-acp permission handler error (fail-closed): ${errMsg(err)}`);
                this.writeFrame({ jsonrpc: "2.0", id, result: { outcome: { outcome: "cancelled" } } });
            }
            return;
        }
        this.writeFrame({
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: `method not supported by RemotePi ACP client: ${method}` },
        });
    }
    writeFrame(frame) {
        if (this.closed || !this.child || !this.child.stdin || this.child.stdin.destroyed || !this.child.stdin.writable) {
            return false;
        }
        try {
            this.child.stdin.write(JSON.stringify(frame) + "\n");
            return true;
        }
        catch (err) {
            this.opts.onLog?.(`agy-acp stdin write failed: ${errMsg(err)}`);
            const active = this.child;
            this.handleProcessClosed(null, null, err);
            if (active)
                this.terminateChild(active);
            return false;
        }
    }
    request(method, params = {}, timeoutMs = DEFAULT_RPC_TIMEOUT_MS) {
        if (this.closed || !this.child || !this.child.stdin || this.child.stdin.destroyed || !this.child.stdin.writable) {
            return Promise.reject(new Error("agy-acp client is not running"));
        }
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`ACP request ${method} timed out after ${timeoutMs}ms`));
            }, timeoutMs);
            timer.unref?.();
            this.pending.set(id, {
                resolve: (v) => resolve(v),
                reject,
                timer,
            });
            if (!this.writeFrame({ jsonrpc: "2.0", id, method, params })) {
                const pending = this.pending.get(id);
                if (pending) {
                    this.pending.delete(id);
                    clearTimeout(pending.timer);
                    pending.reject(new Error(`ACP request ${method} failed: stdin is not writable`));
                }
            }
        });
    }
    notify(method, params = {}) {
        this.writeFrame({ jsonrpc: "2.0", method, params });
    }
    async initialize() {
        return ((await this.request("initialize", {
            protocolVersion: 1,
            clientCapabilities: {},
            clientInfo: { name: "remotepi", version: pluginVersion() },
        })) ?? {});
    }
    async newSession(cwd) {
        const res = await this.request("session/new", {
            cwd,
            mcpServers: [],
        });
        if (!res?.sessionId)
            throw new Error("ACP session/new returned no sessionId");
        return { sessionId: res.sessionId, models: res.models, modes: res.modes };
    }
    async loadSession(sessionId, cwd) {
        const res = await this.request("session/load", {
            sessionId: validateAgyConversationId(sessionId),
            cwd,
            mcpServers: [],
        });
        return { sessionId: res?.sessionId || sessionId, models: res?.models, modes: res?.modes };
    }
    async listSessions() {
        const res = await this.request("session/list", {});
        return Array.isArray(res?.sessions) ? res.sessions : [];
    }
    async prompt(sessionId, text) {
        return ((await this.request("session/prompt", {
            sessionId,
            prompt: [{ type: "text", text }],
        }, PROMPT_RPC_TIMEOUT_MS)) ?? {});
    }
    cancel(sessionId) {
        this.notify("session/cancel", { sessionId });
    }
    async setModel(sessionId, modelId) {
        await this.request("session/set_model", { sessionId, modelId: validateAgyModelId(modelId) });
    }
    async setMode(sessionId, modeId) {
        await this.request("session/set_mode", { sessionId, modeId: validateAgyMode(modeId) });
    }
    handleProcessClosed(code, signal, err) {
        if (this.closed)
            return;
        this.closed = true;
        this.stdoutBuf = "";
        this.ac.abort();
        const stderrSnippet = this.stderrBuf.replace(/\s+/g, " ").trim().slice(-240);
        const baseReason = err ? errMsg(err) : `agy-acp exited (code=${code}, signal=${signal})`;
        const reason = stderrSnippet ? `${baseReason}: ${stderrSnippet}` : baseReason;
        for (const [id, p] of this.pending.entries()) {
            clearTimeout(p.timer);
            p.reject(new Error(reason));
            this.pending.delete(id);
        }
        this.child = null;
        this.opts.onExit?.(code, signal, this.stderrBuf);
    }
    stop() {
        if (this.closed)
            return;
        const child = this.child;
        this.closed = true;
        this.stdoutBuf = "";
        this.ac.abort();
        for (const [id, p] of this.pending.entries()) {
            clearTimeout(p.timer);
            p.reject(new Error("agy-acp stopped"));
            this.pending.delete(id);
        }
        this.child = null;
        if (child) {
            this.terminateChild(child);
        }
    }
}
/**
 * Bridges a single supervised `AgyAcpClient` session directly to `Rp-relay`.
 */
export class AgyAcpSession {
    d;
    agentId;
    spawnId;
    epoch = newId();
    instance = newId();
    client;
    conn;
    broker;
    sealing;
    sessionId = null;
    status = "idle";
    lastError = null;
    seq = 0;
    nextEntrySeq = 0;
    disposed = false;
    closeTimer = null;
    entries = [];
    entriesTruncated = false;
    entryTranscriptOffsets = new Map();
    resumedBaseOffset = 0;
    todos = [];
    activeModelId = null;
    activeMode = null;
    streamText = "";
    streamTextBytes = 0;
    streamThinking = "";
    streamThinkingBytes = 0;
    turnMessageStarted = false;
    thinkingBlockIndex = null;
    textBlockIndex = null;
    nextContentIndex = 0;
    turnToolCalls = [];
    emittedTurnToolCallIds = new Set();
    sessionName;
    git = null;
    promptInFlight = false;
    deliveryTail = Promise.resolve();
    seenClientMsgIds = new LruSet(100);
    constructor(d) {
        this.d = d;
        this.spawnId = d.spawnId;
        this.sessionName = d.name;
        this.agentId = `${d.machineId}:acp-${d.spawnId}`;
        this.activeModelId = d.agyOptions?.model ?? null;
        this.activeMode = d.agyOptions?.mode ?? null;
        const resolvedKeyPath = d.keyPath !== undefined ? d.keyPath : d.connectionFactory ? null : undefined;
        this.sealing = new SessionSealingController({
            enabled: d.cfg.e2e,
            sealer: d.sealer,
            keyPath: resolvedKeyPath,
            ctx: () => ({
                agentId: this.agentId,
                agentLabel: this.sessionName,
                machineId: this.d.machineId,
                machineName: this.d.cfg.machine.name ?? os.hostname(),
                machineContext: this.d.cfg.machine.context ?? "personal",
            }),
            onLog: (m) => this.d.onLog?.(`[${this.agentId}] ${m}`),
        });
        this.client = new AgyAcpClient({
            command: d.command ?? "agy",
            prefixArgs: d.prefixArgs,
            cwd: d.cwd,
            sandbox: d.agyOptions?.sandbox,
            agent: d.agyOptions?.agent,
            addDirs: d.agyOptions?.addDirs,
            onUpdate: (params) => this.handleAcpUpdate(params),
            onPermissionRequest: (params, signal) => this.handlePermissionRequest(params, signal),
            onExit: (code, signal) => {
                if (this.disposed || this.closeTimer)
                    return;
                this.d.onLog?.(`[${this.agentId}] agy-acp exited (code=${code}, signal=${signal})`);
                this.closeWithReason("pane_closed");
            },
            onLog: d.onLog,
        });
        const mkConn = d.connectionFactory ?? ((o) => new Connection(o));
        this.conn = mkConn({
            relayUrl: d.relayUrl,
            token: d.token,
            agentId: this.agentId,
            instance: this.instance,
            sealer: this.sealing.sealer ?? undefined,
            makeHello: () => this.makeHello(),
            onWelcome: (w) => this.onWelcome(w),
            onDevicesUpdate: (u) => this.sealing.applyDeviceDirectory(u.devices),
            onMessage: (env) => this.onRelayMessage(env),
            onFatal: (code, reason) => {
                this.d.onLog?.(`[${this.agentId}] relay fatal close (${code}): ${reason}`);
                this.stop();
            },
            onLog: d.onLog,
            onSealFailure: (m) => d.onLog?.(`[${this.agentId}] ${m}`),
        });
        this.broker = new Broker({
            agentId: this.agentId,
            send: (t, body) => this.conn.send(t, body),
            hasUI: false,
            classifier: new Classifier(),
            herdr: null,
            redact: () => d.cfg.redactContent,
            onChange: () => this.syncStatus(),
        });
    }
    get acpSessionId() {
        return this.sessionId;
    }
    get isDisposed() {
        return this.disposed;
    }
    async start() {
        this.client.start();
        await this.client.initialize();
        let res;
        if (this.d.agyOptions?.resumeConversationId) {
            const validatedResumeId = validateAgyConversationId(this.d.agyOptions.resumeConversationId);
            this.sessionId = validatedResumeId;
            this.resumedBaseOffset = this.statTranscriptSize();
            res = await this.client.loadSession(validatedResumeId, this.d.cwd);
            if (res.sessionId !== validatedResumeId) {
                this.sessionId = res.sessionId;
                this.resumedBaseOffset = this.statTranscriptSize();
            }
        }
        else {
            res = await this.client.newSession(this.d.cwd);
            this.sessionId = res.sessionId;
        }
        if (this.d.agyOptions?.model) {
            await this.client.setModel(this.sessionId, this.d.agyOptions.model).catch((e) => {
                this.activeModelId = null;
                this.d.onLog?.(`[${this.agentId}] setModel failed: ${errMsg(e)}`);
            });
        }
        if (this.d.agyOptions?.mode && this.d.agyOptions.mode !== "default") {
            await this.client.setMode(this.sessionId, this.d.agyOptions.mode).catch((e) => {
                this.activeMode = null;
                this.d.onLog?.(`[${this.agentId}] setMode failed: ${errMsg(e)}`);
            });
        }
        this.git = (await readGitHeadAndDirty(this.d.cwd, false).catch(() => null)) ?? { branch: null, dirty: false };
        if (this.disposed || this.closeTimer)
            return this.sessionId;
        this.conn.start();
        return this.sessionId;
    }
    effectiveStatus() {
        if (this.broker.openCount > 0)
            return "waiting_input";
        return this.status;
    }
    syncStatus(detail) {
        if (this.disposed || this.closeTimer || !this.conn.connected)
            return;
        const status = this.effectiveStatus();
        this.conn.sendDirect("agent.status", { status, ...(detail ? { detail } : {}) });
    }
    statTranscriptSize() {
        const transcriptPath = this.resolveConfinedBrainTranscriptPath();
        if (!transcriptPath)
            return 0;
        try {
            const st = fs.lstatSync(transcriptPath);
            if (st.isSymbolicLink() || !st.isFile() || st.size <= 0)
                return 0;
            return st.size;
        }
        catch {
            return 0;
        }
    }
    isLineBoundaryOffset(transcriptPath, offset) {
        if (!Number.isSafeInteger(offset) || offset <= 0)
            return false;
        const opened = openRegularNoFollow(transcriptPath);
        if (!opened)
            return false;
        const { fd, st } = opened;
        try {
            if (offset > st.size)
                return false;
            const b = Buffer.allocUnsafe(1);
            const n = fs.readSync(fd, b, 0, 1, offset - 1);
            return n === 1 && b[0] === 0x0a;
        }
        catch {
            return false;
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
    pushEntry(entry, transcriptOffset) {
        const offset = transcriptOffset ?? this.statTranscriptSize();
        this.entries.push(entry);
        this.entryTranscriptOffsets.set(entry.eid, offset);
        if (this.entries.length > MAX_SNAPSHOT_ENTRIES) {
            this.entriesTruncated = true;
            const removed = this.entries.splice(0, this.entries.length - MAX_SNAPSHOT_ENTRIES);
            for (const old of removed) {
                this.entryTranscriptOffsets.delete(old.eid);
            }
        }
    }
    resolveConfinedBrainTranscriptPath() {
        if (!this.sessionId)
            return null;
        const home = this.d.homeDir ?? os.homedir();
        let candidate;
        try {
            candidate = resolveAgyTranscriptPath(this.sessionId, home);
        }
        catch {
            return null;
        }
        const ancestorParts = [".gemini", "antigravity-cli", "brain", this.sessionId, ".system_generated", "logs"];
        let cur = path.resolve(home);
        for (const part of ancestorParts) {
            cur = path.join(cur, part);
            try {
                const st = fs.lstatSync(cur);
                if (st.isSymbolicLink() || !st.isDirectory())
                    return null;
            }
            catch {
                return null;
            }
        }
        const brainRoot = path.resolve(home, ".gemini", "antigravity-cli", "brain");
        const realBrainRoot = realpathOrNull(brainRoot);
        if (!realBrainRoot)
            return null;
        const resolved = resolveSafeFileCandidate(candidate, true);
        if (!resolved || !isInside(realBrainRoot, resolved.realPath))
            return null;
        return resolved.realPath;
    }
    resolveSnapshotHistoryBefore(snapshotEntries, isTruncated) {
        const transcriptPath = this.resolveConfinedBrainTranscriptPath();
        if (!transcriptPath)
            return null;
        if (snapshotEntries.length === 0) {
            if (this.resumedBaseOffset > 0 && this.isLineBoundaryOffset(transcriptPath, this.resumedBaseOffset)) {
                return `off:${this.resumedBaseOffset}`;
            }
            return null;
        }
        const oldest = snapshotEntries[0];
        const trackedOffset = this.entryTranscriptOffsets.get(oldest.eid);
        if (trackedOffset !== undefined &&
            trackedOffset > 0 &&
            (isTruncated || this.resumedBaseOffset > 0) &&
            this.isLineBoundaryOffset(transcriptPath, trackedOffset)) {
            return `off:${trackedOffset}`;
        }
        if (!isTruncated)
            return null;
        return findTranscriptOffsetBeforeTail({
            transcriptPath,
            format: "agy",
            tailCount: snapshotEntries.length,
            redact: this.d.cfg.redactContent,
        });
    }
    buildSnapshotPayload() {
        const bounded = buildBoundedTranscriptSnapshot(this.entries, MAX_SNAPSHOT_ENTRIES, MAX_SNAPSHOT_BYTES);
        const isTruncated = bounded.truncated || this.entriesTruncated;
        const historyBefore = this.resolveSnapshotHistoryBefore(bounded.entries, isTruncated);
        return {
            epoch: this.epoch,
            seq: this.seq,
            entries: bounded.entries,
            truncated: bounded.truncated || Boolean(historyBefore),
            ...(historyBefore ? { historyBefore } : {}),
            lastActivityAt: Date.now(),
        };
    }
    sendEvent(e) {
        if (this.disposed || this.closeTimer)
            return;
        this.seq += 1;
        this.conn.send("agent.event", { epoch: this.epoch, seq: this.seq, e });
    }
    makeHello() {
        const rawBranch = this.git?.branch ?? null;
        const dirty = this.git?.dirty ?? false;
        const branch = rawBranch && dirty && !rawBranch.endsWith(" *") ? `${rawBranch} *` : rawBranch;
        const modelId = this.activeModelId ?? readAgySettingsSummary(this.d.homeDir).model ?? null;
        return {
            agentId: this.agentId,
            kind: "agy",
            instance: this.instance,
            epoch: this.epoch,
            pi: { version: "agy-acp", mode: "rpc" },
            plugin: { version: pluginVersion(), features: ["attachments", "statuses", "gate", "acp"] },
            session: {
                id: this.sessionId ?? this.spawnId,
                file: null,
                name: this.d.cfg.redactContent ? "[redacted]" : this.sessionName,
            },
            host: { hostname: os.hostname(), user: safeUser(), pid: process.pid, os: process.platform },
            launcher: "agy",
            herdr: null,
            gentle: null,
            transport: this.conn?.transportName ?? "ws",
            redacted: this.d.cfg.redactContent,
            cwd: this.d.cwd,
            spawnId: this.spawnId,
            git: { branch, dirty },
            model: modelId ? { provider: inferAgyModelProvider(modelId), id: modelId } : null,
            thinking: this.d.agyOptions?.effort ?? null,
            status: this.effectiveStatus(),
            ...(this.lastError && !this.d.cfg.redactContent ? { lastError: this.lastError } : {}),
            caps: this.sealing.caps,
            openPrompts: this.sealing.buildHelloOpenPrompts(this.broker.openPrompts()),
            todos: !this.d.cfg.redactContent && this.todos.length > 0 ? { tasks: this.todos } : null,
        };
    }
    onWelcome(w) {
        if (this.disposed || this.closeTimer)
            return;
        this.sealing.applyDeviceDirectory(w.devices);
        const snapshotSent = this.conn.sendDirect("agent.snapshot", this.buildSnapshotPayload());
        if (snapshotSent === false) {
            this.conn.needsSnapshot = true;
        }
        else {
            this.conn.dropQueuedEventsUpTo?.(this.seq);
        }
        this.syncStatus(this.status === "error" && !this.d.cfg.redactContent ? this.lastError : null);
        for (const p of pendingAnswers(w)) {
            const unsealed = this.sealing.unsealPendingAnswer(p.promptId, p.answer, p.deviceId);
            if (unsealed)
                this.broker.handleAnswer(unsealed.promptId, unsealed.answer);
        }
    }
    onRelayMessage(env) {
        routeInbound(env, {
            userMessage: (b) => void this.handleUserMessage(b),
            agentControl: (req) => void this.handleAgentControl(req),
            agentHistoryEarlier: (req) => this.handleEarlierHistory(req),
            abort: () => {
                if (this.sessionId)
                    this.client.cancel(this.sessionId);
            },
            promptAnswer: (id, answer) => void this.broker.handleAnswer(id, answer),
            promptCancel: (id) => this.broker.handleCancel(id),
            resync: () => {
                this.conn.send("agent.snapshot", this.buildSnapshotPayload());
            },
            error: (code, message) => this.d.onLog?.(`[${this.agentId}] relay error ${code}: ${message}`),
        });
    }
    handleEarlierHistory(req) {
        if (this.disposed || this.closeTimer)
            return;
        const transcriptPath = this.resolveConfinedBrainTranscriptPath();
        if (!transcriptPath) {
            this.conn.sendDirect("agent.history.earlier.result", {
                reqId: req.reqId,
                entries: [],
                historyBefore: null,
                hasMore: false,
            });
            return;
        }
        try {
            const page = readEarlierTranscriptPage({
                transcriptPath,
                format: "agy",
                beforeCursor: req.beforeCursor,
                limit: req.limit,
                redact: this.d.cfg.redactContent,
            });
            this.conn.sendDirect("agent.history.earlier.result", {
                reqId: req.reqId,
                entries: page.entries,
                historyBefore: page.historyBefore,
                hasMore: page.hasMore,
            });
        }
        catch (e) {
            this.d.onLog?.(`[${this.agentId}] earlier history read error: ${errMsg(e)}`);
            this.conn.sendDirect("agent.history.earlier.result", {
                reqId: req.reqId,
                entries: [],
                historyBefore: null,
                hasMore: false,
            });
        }
    }
    flushAssistantTurn(at) {
        const hasContent = Boolean(this.streamText || this.streamThinking || this.turnToolCalls.length > 0);
        if (!hasContent) {
            this.turnMessageStarted = false;
            this.thinkingBlockIndex = null;
            this.textBlockIndex = null;
            this.nextContentIndex = 0;
            return;
        }
        const isRedacted = this.d.cfg.redactContent;
        const blocks = [];
        if (!isRedacted) {
            const thinkingBlock = this.streamThinking.trim()
                ? { type: "thinking", thinking: truncateBytes(this.streamThinking.trim(), LIMITS.resultMaxBytes).text }
                : null;
            const textBlock = this.streamText.trim()
                ? { type: "text", text: truncateBytes(this.streamText.trim(), LIMITS.resultMaxBytes).text }
                : null;
            if (textBlock &&
                thinkingBlock &&
                this.textBlockIndex !== null &&
                this.thinkingBlockIndex !== null &&
                this.textBlockIndex < this.thinkingBlockIndex) {
                blocks.push(textBlock, thinkingBlock);
            }
            else {
                if (thinkingBlock)
                    blocks.push(thinkingBlock);
                if (textBlock)
                    blocks.push(textBlock);
            }
            for (const tc of this.turnToolCalls) {
                this.emittedTurnToolCallIds.add(tc.id);
                blocks.push({
                    type: "toolCall",
                    id: tc.id,
                    name: tc.name,
                    arguments: truncateJsonValue(tc.arguments, LIMITS.toolArgsMaxBytes).value,
                });
            }
        }
        else {
            for (const tc of this.turnToolCalls) {
                this.emittedTurnToolCallIds.add(tc.id);
            }
        }
        this.streamText = "";
        this.streamTextBytes = 0;
        this.streamThinking = "";
        this.streamThinkingBytes = 0;
        this.turnToolCalls = [];
        this.turnMessageStarted = false;
        this.thinkingBlockIndex = null;
        this.textBlockIndex = null;
        this.nextContentIndex = 0;
        if (!isRedacted && blocks.length === 0)
            return;
        const msg = isRedacted ? { role: "assistant", timestamp: at } : { role: "assistant", timestamp: at, content: blocks };
        this.pushEntry({ eid: `acp:a:${++this.nextEntrySeq}`, kind: "assistant", at, msg });
        if (!isRedacted) {
            this.sendEvent({ type: "message_end", message: msg });
        }
    }
    appendBoundedStream(kind, delta) {
        const currentBytes = kind === "text" ? this.streamTextBytes : this.streamThinkingBytes;
        const remaining = MAX_STREAM_BUFFER_BYTES - currentBytes;
        if (remaining <= 0)
            return;
        const deltaBytes = Buffer.byteLength(delta, "utf8");
        const piece = deltaBytes <= remaining ? delta : truncateBytes(delta, remaining).text;
        const addedBytes = deltaBytes <= remaining ? deltaBytes : Buffer.byteLength(piece, "utf8");
        if (kind === "text") {
            this.streamText += piece;
            this.streamTextBytes += addedBytes;
        }
        else {
            this.streamThinking += piece;
            this.streamThinkingBytes += addedBytes;
        }
    }
    ensureTurnMessageStarted() {
        if (this.turnMessageStarted || this.d.cfg.redactContent)
            return;
        this.turnMessageStarted = true;
        this.sendEvent({ type: "message_start", message: { role: "assistant", timestamp: Date.now() } });
    }
    handleAcpUpdate(params) {
        if (this.disposed || !params.update)
            return;
        const u = params.update;
        const kind = String(u.sessionUpdate ?? u.type ?? "");
        const isRedacted = this.d.cfg.redactContent;
        if (kind === "agent_message_chunk") {
            const content = u.content;
            const delta = typeof content?.text === "string" ? content.text : typeof u.text === "string" ? u.text : "";
            if (!delta)
                return;
            if (this.textBlockIndex === null)
                this.textBlockIndex = this.nextContentIndex++;
            this.appendBoundedStream("text", delta);
            if (!isRedacted) {
                this.ensureTurnMessageStarted();
                this.sendEvent({
                    type: "message_delta",
                    contentIndex: this.textBlockIndex,
                    kind: "text",
                    delta,
                });
            }
            return;
        }
        if (kind === "agent_thought_chunk") {
            const content = u.content;
            const delta = typeof content?.text === "string" ? content.text : typeof u.text === "string" ? u.text : "";
            if (!delta)
                return;
            if (this.thinkingBlockIndex === null)
                this.thinkingBlockIndex = this.nextContentIndex++;
            this.appendBoundedStream("thinking", delta);
            if (!isRedacted) {
                this.ensureTurnMessageStarted();
                this.sendEvent({
                    type: "message_delta",
                    contentIndex: this.thinkingBlockIndex,
                    kind: "thinking",
                    delta,
                });
            }
            return;
        }
        if (kind === "tool_call") {
            const toolCallId = String(u.toolCallId ?? newId());
            const toolName = isRedacted ? String(u.kind ?? "tool") : String(u.title ?? u.kind ?? "tool");
            const rawArgs = u.rawInput && typeof u.rawInput === "object" ? u.rawInput : {};
            const truncatedArgs = isRedacted ? {} : truncateJsonValue(rawArgs, LIMITS.toolArgsMaxBytes).value;
            const safeArgs = truncatedArgs && typeof truncatedArgs === "object" && !Array.isArray(truncatedArgs)
                ? truncatedArgs
                : { value: truncatedArgs };
            const tcRecord = { id: toolCallId, name: toolName, arguments: isRedacted ? {} : safeArgs };
            const existingIdx = this.turnToolCalls.findIndex((t) => t.id === toolCallId);
            if (existingIdx >= 0)
                this.turnToolCalls[existingIdx] = tcRecord;
            else if (this.turnToolCalls.length < MAX_TURN_TOOL_CALLS)
                this.turnToolCalls.push(tcRecord);
            this.sendEvent({
                type: "tool_execution_start",
                toolCallId,
                toolName,
                ...(isRedacted ? {} : { args: safeArgs }),
            });
            this.syncStatus(isRedacted ? null : toolName.slice(0, 80));
            return;
        }
        if (kind === "tool_call_update") {
            const toolCallId = String(u.toolCallId ?? newId());
            const toolName = isRedacted ? String(u.kind ?? "tool") : String(u.title ?? u.kind ?? "tool");
            const status = String(u.status ?? "");
            const outText = typeof u.rawOutput === "string"
                ? u.rawOutput
                : u.rawOutput !== undefined
                    ? JSON.stringify(u.rawOutput)
                    : "";
            if (status === "completed" || status === "failed") {
                if (!this.emittedTurnToolCallIds.has(toolCallId) &&
                    !this.turnToolCalls.some((t) => t.id === toolCallId) &&
                    this.turnToolCalls.length < MAX_TURN_TOOL_CALLS) {
                    this.turnToolCalls.push({ id: toolCallId, name: toolName, arguments: {} });
                }
                const now = Date.now();
                // Flush accumulated assistant content/toolCall blocks BEFORE recording tool_result so snapshot order stays causal.
                this.flushAssistantTurn(now);
                const isError = status === "failed";
                const content = isRedacted ? [] : [{ type: "text", text: truncateBytes(outText, LIMITS.resultMaxBytes).text }];
                this.pushEntry({
                    eid: `acp:t:${toolCallId}`,
                    kind: "tool_result",
                    at: now,
                    msg: { role: "toolResult", toolCallId, toolName, isError, content },
                });
                this.sendEvent({
                    type: "tool_execution_end",
                    toolCallId,
                    toolName,
                    isError,
                    result: { content },
                });
            }
            else if (!isRedacted && outText) {
                this.sendEvent({
                    type: "tool_execution_update",
                    toolCallId,
                    toolName,
                    partialResult: { content: [{ type: "text", text: truncateBytes(outText, LIMITS.resultMaxBytes).text }] },
                });
            }
            return;
        }
        if (kind === "plan" && Array.isArray(u.entries)) {
            const tasks = [];
            for (let i = 0; i < u.entries.length; i++) {
                const item = u.entries[i];
                if (!item)
                    continue;
                const content = typeof item.content === "string" ? item.content.trim() : "";
                if (!content)
                    continue;
                const rawSt = String(item.status ?? "pending").toLowerCase();
                const status = rawSt === "completed" || rawSt === "done"
                    ? "done"
                    : rawSt === "in_progress"
                        ? "in_progress"
                        : rawSt === "failed" || rawSt === "blocked"
                            ? "blocked"
                            : "pending";
                tasks.push({ id: i + 1, title: truncateBytes(content, 200).text, status });
            }
            this.todos = tasks;
            this.sendEvent({ type: "todo_update", tasks: isRedacted ? [] : tasks });
            return;
        }
        if (kind === "current_mode_update" && typeof u.currentModeId === "string") {
            this.activeMode = u.currentModeId;
            this.conn.sendDirect("agent.hello", this.makeHello());
        }
    }
    async handlePermissionRequest(params, signal) {
        if (this.disposed || this.closeTimer || signal.aborted)
            return { outcome: "cancelled" };
        if (!this.conn.connected && !(await this.conn.whenConnected(this.d.cfg.gate.approverWaitMs))) {
            return { outcome: "cancelled" };
        }
        if (this.disposed || this.closeTimer || signal.aborted)
            return { outcome: "cancelled" };
        const rawOpts = Array.isArray(params.options) && params.options.length > 0 ? params.options : [];
        if (rawOpts.length === 0)
            return { outcome: "cancelled" };
        const isRedacted = this.d.cfg.redactContent;
        const toolTitle = isRedacted
            ? params.toolCall?.kind || "tool"
            : params.toolCall?.title || params.toolCall?.kind || "tool";
        let rawInputStr = "";
        if (!isRedacted && params.toolCall?.rawInput !== undefined) {
            const raw = typeof params.toolCall.rawInput === "string"
                ? params.toolCall.rawInput
                : JSON.stringify(params.toolCall.rawInput);
            rawInputStr = truncateBytes(raw, LIMITS.toolArgsMaxBytes).text;
        }
        const displayCmd = isRedacted ? "[redacted]" : rawInputStr || toolTitle;
        const labels = isRedacted
            ? rawOpts.map((o, i) => o.kind || `[option ${i + 1}]`)
            : rawOpts.map((o) => o.name || o.optionId);
        try {
            const answer = await promptContext.run({
                category: "permission",
                danger: "high",
                tool: { name: toolTitle, args: isRedacted ? { redacted: true } : { command: displayCmd } },
                message: displayCmd,
                source: { extension: "rp", tool: "agy-gate" },
            }, () => this.broker.raceRaw({
                kind: "select",
                title: isRedacted ? "⚠ ACP permission: [redacted]" : `⚠ ${toolTitle}: ${displayCmd.slice(0, 110)}`,
                options: labels,
                opts: { timeout: PERMISSION_PROMPT_TIMEOUT_MS, signal },
            }));
            if (!answer || answer.cancelled) {
                return { outcome: "cancelled" };
            }
            const ids = answer.optionIds;
            const idx = Array.isArray(ids) && ids.length > 0 ? parseOptionIndex(ids[0]) : -1;
            const picked = idx >= 0 && idx < rawOpts.length ? rawOpts[idx] : undefined;
            if (!picked)
                return { outcome: "cancelled" };
            return { outcome: "selected", optionId: picked.optionId };
        }
        catch {
            return { outcome: "cancelled" };
        }
    }
    handleUserMessage(b) {
        const run = this.deliveryTail.then(() => this.deliverUserMessage(b), () => this.deliverUserMessage(b));
        this.deliveryTail = run.catch(() => { });
        return run;
    }
    async deliverUserMessage(b) {
        const sendAck = (disposition, error = null) => {
            this.conn.send("user.message.ack", {
                clientMsgId: b.clientMsgId,
                disposition,
                method: "api",
                error,
            });
        };
        if (this.disposed || this.closeTimer || !this.sessionId) {
            sendAck("rejected", "interactive_unavailable");
            return;
        }
        if (b.clientMsgId && this.seenClientMsgIds.has(b.clientMsgId)) {
            sendAck(b.asCommand ? "command" : "typed", null);
            return;
        }
        const rawTrimmed = (b.text ?? "").trim();
        if (b.asCommand && (rawTrimmed === "/quit" || rawTrimmed === "/exit")) {
            if (b.clientMsgId)
                this.seenClientMsgIds.add(b.clientMsgId);
            sendAck("command", null);
            this.closeWithReason("pane_closed");
            return;
        }
        if (this.promptInFlight) {
            sendAck("rejected", "agent_blocked");
            return;
        }
        let text = b.text ?? "";
        if (b.attachments?.length) {
            try {
                const att = await resolveAttachments(b.attachments, {
                    inboxDir: resolveInboxDir(this.d.cfg),
                    fetchBlob: relayBlobFetcher(this.d.relayUrl, this.d.token),
                    sessionId: this.sessionId,
                    inlineImages: false,
                });
                if (att.lines.length)
                    text = (text ? text + "\n\n" : "") + att.lines.join("\n");
            }
            catch (e) {
                this.d.onLog?.(`[${this.agentId}] resolveAttachments failed: ${errMsg(e)}`);
                sendAck("rejected", "interactive_unavailable");
                return;
            }
        }
        if (this.disposed || this.closeTimer || !this.sessionId) {
            sendAck("rejected", "interactive_unavailable");
            return;
        }
        if (b.clientMsgId && this.seenClientMsgIds.has(b.clientMsgId)) {
            sendAck(b.asCommand ? "command" : "typed", null);
            return;
        }
        if (this.promptInFlight) {
            sendAck("rejected", "agent_blocked");
            return;
        }
        text = text.trim();
        if (!text) {
            sendAck("rejected", "interactive_unavailable");
            return;
        }
        if (b.clientMsgId)
            this.seenClientMsgIds.add(b.clientMsgId);
        this.promptInFlight = true;
        this.emittedTurnToolCallIds.clear();
        const preTurnOffset = this.statTranscriptSize();
        const at = Date.now();
        const isRedacted = this.d.cfg.redactContent;
        const userMsg = isRedacted
            ? { role: "user", timestamp: at }
            : { role: "user", timestamp: at, content: [{ type: "text", text: truncateBytes(text, LIMITS.resultMaxBytes).text }] };
        this.pushEntry({ eid: `acp:u:${++this.nextEntrySeq}`, kind: "user", at, msg: userMsg }, preTurnOffset);
        if (!isRedacted) {
            this.sendEvent({ type: "message_end", message: userMsg });
        }
        sendAck(b.asCommand ? "command" : "typed", null);
        void this.runPromptTurn(this.sessionId, text, isRedacted);
    }
    async runPromptTurn(sessionId, text, isRedacted) {
        this.lastError = null;
        this.status = "working";
        this.syncStatus();
        try {
            await this.client.prompt(sessionId, text);
            if (this.disposed || this.closeTimer)
                return;
            this.flushAssistantTurn(Date.now());
            this.status = "done";
            this.syncStatus();
            this.sendEvent({ type: "agent_settled", aborted: false });
        }
        catch (e) {
            if (this.disposed || this.closeTimer)
                return;
            this.flushAssistantTurn(Date.now());
            const rawDetail = errMsg(e).replace(/\s+/g, " ").trim().slice(0, 140) || "Prompt failed";
            const detail = isRedacted ? null : rawDetail;
            this.lastError = detail;
            this.sendEvent({ type: "error", message: isRedacted ? "[redacted]" : rawDetail });
            this.status = "error";
            this.syncStatus(detail);
            this.sendEvent({ type: "agent_settled", aborted: true });
        }
        finally {
            this.promptInFlight = false;
            this.emittedTurnToolCallIds.clear();
        }
    }
    buildControlState() {
        const settings = readAgySettingsSummary(this.d.homeDir);
        const model = this.activeModelId ?? settings.model ?? null;
        const rawMode = this.activeMode ?? settings.agentMode ?? null;
        const mode = rawMode === "default" || rawMode === "accept-edits" || rawMode === "auto" || rawMode === "plan"
            ? rawMode
            : null;
        return {
            available: true,
            effort: (this.d.agyOptions?.effort ?? null),
            availableEfforts: availableEffortsForAgyModel(model),
            showThinking: settings.showThinking,
            mode,
            conversationId: this.sessionId,
            conversationTitle: this.d.cfg.redactContent ? "[redacted]" : this.sessionName,
            acpBacked: true,
            serverAvailable: Boolean(createAgyServerClientFromEnv()),
        };
    }
    async handleAgentControl(req) {
        if (this.disposed || this.closeTimer)
            return;
        const reply = (body) => {
            const sanitized = this.d.cfg.redactContent && typeof body.error === "string" && body.error.length > 0
                ? { ...body, error: "control action failed" }
                : body;
            this.conn.send("agent.control.result", { reqId: req.reqId, action: req.action, ...sanitized });
        };
        try {
            const activeModelId = this.activeModelId ?? readAgySettingsSummary(this.d.homeDir).model ?? null;
            switch (req.action) {
                case "get_state":
                case "list_models": {
                    const models = await buildAgyModelsPayload(activeModelId);
                    return reply({ ok: true, agy: this.buildControlState(), models });
                }
                case "set_model": {
                    if (!this.sessionId)
                        return reply({ ok: false, error: "ACP session not initialized" });
                    const modelId = validateAgyModelId(req.modelId);
                    await this.client.setModel(this.sessionId, modelId);
                    this.activeModelId = modelId;
                    this.conn.sendDirect("agent.hello", this.makeHello());
                    const models = await buildAgyModelsPayload(modelId);
                    return reply({ ok: true, agy: this.buildControlState(), models });
                }
                case "set_agy_mode": {
                    if (!this.sessionId)
                        return reply({ ok: false, error: "ACP session not initialized" });
                    const sessionId = this.sessionId;
                    const res = await applyAgyModeControl({
                        rawMode: req.agyMode,
                        applyAcp: (mode) => this.client.setMode(sessionId, mode),
                    });
                    if (!res.ok)
                        return reply({ ok: false, error: res.error });
                    this.activeMode = res.mode;
                    this.conn.sendDirect("agent.hello", this.makeHello());
                    return reply({ ok: true, agy: this.buildControlState() });
                }
                case "list_sessions": {
                    const acpSessions = await this.client.listSessions().catch(() => []);
                    const sessions = await buildAgySessionsPayload({
                        redactContent: this.d.cfg.redactContent,
                        cwd: this.d.cwd,
                        currentSessionId: this.sessionId,
                        acpSessions,
                    });
                    return reply({ ok: true, agy: this.buildControlState(), sessions });
                }
                case "rename_session": {
                    const res = await renameAgySessionControl({
                        sessionId: this.sessionId,
                        rawName: req.name,
                    });
                    if (!res.ok)
                        return reply({ ok: false, error: res.error });
                    this.sessionName = res.name;
                    this.conn.sendDirect("agent.hello", this.makeHello());
                    return reply({ ok: true, agy: this.buildControlState() });
                }
                case "compact_conversations": {
                    const res = await compactAgyConversationsControl(req.conversationIds);
                    return reply({ ok: res.ok, ...(res.error ? { error: res.error } : {}), agy: this.buildControlState() });
                }
                default:
                    return reply({ ok: false, error: `action ${req.action} is not supported on agy-acp` });
            }
        }
        catch (e) {
            return reply({ ok: false, error: this.d.cfg.redactContent ? "control action failed" : errMsg(e) });
        }
    }
    closeWithReason(reason, graceMs = 250) {
        if (this.disposed || this.closeTimer)
            return;
        this.broker.shutdown();
        this.client.stop();
        if (this.conn.connected) {
            this.conn.sendDirect("agent.closed", { reason });
            this.closeTimer = setTimeout(() => {
                this.closeTimer = null;
                this.stop();
            }, graceMs);
            this.closeTimer.unref?.();
        }
        else {
            this.stop();
        }
    }
    stop() {
        if (this.disposed)
            return;
        this.disposed = true;
        if (this.closeTimer) {
            clearTimeout(this.closeTimer);
            this.closeTimer = null;
        }
        this.emittedTurnToolCallIds.clear();
        this.broker.shutdown();
        this.client.stop();
        this.conn.stop();
        this.d.onEnded?.(this.spawnId);
    }
}
export class AgyAcpBackend {
    deps;
    name = "acp";
    sessions = new Map();
    startingSessions = new Set();
    closingSessions = new Set();
    constructor(deps) {
        this.deps = deps;
    }
    async detect() {
        const res = await this.deps.run("agy", ["--version"], { timeoutMs: 4_000 });
        if (res.code !== 0)
            return null;
        const line = (res.stdout || res.stderr || "").trim().split(/\r?\n/)[0]?.trim();
        return line || "agy";
    }
    async spawn(req) {
        const parts = splitCommand(req.launcherCommand);
        const bin = path.basename(parts[0] ?? "").replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase();
        if (bin !== "agy") {
            throw new HostError("bad_request", 'backend "acp" is only supported for the "agy" launcher');
        }
        if (!this.deps.relay) {
            throw new HostError("internal", "acp backend requires active relay session credentials");
        }
        let created = null;
        const session = new AgyAcpSession({
            spawnId: req.spawnId,
            cwd: req.cwd,
            name: req.name,
            relayUrl: this.deps.relay.relayUrl,
            machineId: this.deps.relay.machineId,
            token: this.deps.relay.token,
            cfg: this.deps.relay.rpCfg,
            agyOptions: req.agyOptions,
            command: this.deps.acpCommand,
            prefixArgs: this.deps.acpPrefixArgs,
            onLog: this.deps.relay.onLog,
            connectionFactory: this.deps.relay.connectionFactory,
            sealer: this.deps.relay.sealer,
            keyPath: this.deps.relay.keyPath,
            onEnded: (id) => {
                this.sessions.delete(id);
                if (created) {
                    this.startingSessions.delete(created);
                    this.closingSessions.delete(created);
                }
            },
        });
        created = session;
        this.startingSessions.add(session);
        try {
            await session.start();
        }
        catch (err) {
            this.startingSessions.delete(session);
            session.stop();
            throw new HostError("internal", `failed to start agy acp session: ${errMsg(err)}`);
        }
        this.startingSessions.delete(session);
        if (session.isDisposed) {
            throw new HostError("internal", "acp backend stopped during session start");
        }
        this.sessions.set(req.spawnId, session);
        return {
            spawnId: req.spawnId,
            backend: "acp",
            herdr: null,
            tmuxSession: null,
            rex: null,
            createdAt: Date.now(),
            name: req.name,
        };
    }
    async kill(rec) {
        const session = this.sessions.get(rec.spawnId);
        if (session) {
            this.sessions.delete(rec.spawnId);
            this.closingSessions.add(session);
            session.closeWithReason("pane_closed");
        }
    }
    stopAll() {
        for (const s of [...this.startingSessions]) {
            s.stop();
        }
        this.startingSessions.clear();
        for (const s of [...this.sessions.values()]) {
            s.stop();
        }
        this.sessions.clear();
        for (const s of [...this.closingSessions]) {
            s.stop();
        }
        this.closingSessions.clear();
    }
    getActiveSessionCount() {
        return this.sessions.size;
    }
}
