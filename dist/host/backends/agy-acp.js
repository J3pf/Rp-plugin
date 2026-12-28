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
import { createSealer } from "../../extension/sealing.js";
import { LIMITS, truncateJsonValue } from "../../extension/forwarder.js";
import { SNAPSHOT_LIMIT } from "../../extension/snapshot.js";
import { pluginVersion } from "../../extension/version.js";
import { loadOrCreateMachineIdentity } from "../../shared/e2e/identity.js";
import { hasSealed } from "../../shared/e2e/seal.js";
import { machineKeyPath } from "../../shared/platform.js";
import { newId, } from "../../shared/protocol.js";
import { LruSet, errMsg, safeUser, splitCommand, truncateBytes } from "../../shared/util.js";
import { availableEffortsForAgyModel, compactAgyConversations, listAgyConversations, listAgyModels, readAgySettingsSummary, } from "../agy-catalog.js";
import { createAgyServerClientFromEnv } from "../bridge/agy-server-client.js";
import { inferAgyModelProvider } from "../bridge/agy-statusline.js";
import { realpathOrNull, resolveSafeFileCandidate } from "../bridge/agy-normalize.js";
import { resolveAgyTranscriptPath } from "../bridge/agy-paths.js";
import { readEarlierTranscriptPage } from "../bridge/earlier-history.js";
import { readGitHeadAndDirty } from "../git.js";
import { HostError, isInside, validateAgyAgentName, validateAgyConversationId, validateAgyMode, validateAgyModelId, } from "../validate.js";
const MAX_ACP_LINE_BYTES = 4 * 1024 * 1024;
const MAX_ACP_STDERR_BYTES = 16 * 1024;
const DEFAULT_RPC_TIMEOUT_MS = 60_000;
const PROMPT_RPC_TIMEOUT_MS = 30 * 60 * 1000;
const PERMISSION_PROMPT_TIMEOUT_MS = 300_000;
const MAX_SNAPSHOT_ENTRIES = SNAPSHOT_LIMIT;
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
        });
        this.child = child;
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk) => this.onStdout(chunk));
        child.stderr.on("data", (chunk) => {
            this.stderrBuf += chunk;
            if (this.stderrBuf.length > MAX_ACP_STDERR_BYTES) {
                this.stderrBuf = this.stderrBuf.slice(-MAX_ACP_STDERR_BYTES);
            }
        });
        child.on("error", (err) => {
            this.opts.onLog?.(`agy-acp process error: ${errMsg(err)}`);
            this.handleProcessClosed(null, null, err);
        });
        child.on("close", (code, signal) => {
            this.handleProcessClosed(code, signal);
        });
    }
    onStdout(chunk) {
        if (this.closed)
            return;
        if (this.stdoutBuf.length + chunk.length > MAX_ACP_LINE_BYTES) {
            this.opts.onLog?.("agy-acp stdout line exceeded max buffer; terminating process");
            const child = this.child;
            this.handleProcessClosed(null, null, new Error("agy-acp stdout line exceeded max buffer"));
            if (child && child.exitCode === null) {
                try {
                    child.kill("SIGTERM");
                }
                catch {
                    /* ignore */
                }
                const killTimer = setTimeout(() => {
                    if (child.exitCode === null) {
                        try {
                            child.kill("SIGKILL");
                        }
                        catch {
                            /* ignore */
                        }
                    }
                }, 3_000);
                killTimer.unref?.();
            }
            return;
        }
        this.stdoutBuf += chunk;
        let nl = this.stdoutBuf.indexOf("\n");
        while (nl >= 0) {
            const line = this.stdoutBuf.slice(0, nl).trim();
            this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
            if (line.startsWith("{")) {
                this.handleLine(line);
            }
            nl = this.stdoutBuf.indexOf("\n");
        }
    }
    handleLine(line) {
        let msg;
        try {
            msg = JSON.parse(line);
        }
        catch {
            return;
        }
        // Response to an outbound request
        if (msg.id !== undefined && msg.method === undefined) {
            const id = typeof msg.id === "number" ? msg.id : Number(msg.id);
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
        // Inbound server-to-client request (has both id and method)
        if (typeof msg.method === "string" && msg.id !== undefined) {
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
        if (this.closed || !this.child || this.child.stdin.destroyed || !this.child.stdin.writable)
            return;
        try {
            this.child.stdin.write(JSON.stringify(frame) + "\n");
        }
        catch (err) {
            this.opts.onLog?.(`agy-acp stdin write failed: ${errMsg(err)}`);
        }
    }
    request(method, params = {}, timeoutMs = DEFAULT_RPC_TIMEOUT_MS) {
        if (this.closed || !this.child) {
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
            this.writeFrame({ jsonrpc: "2.0", id, method, params });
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
        this.ac.abort();
        const reason = err ? errMsg(err) : `agy-acp exited (code=${code}, signal=${signal})`;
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
        this.ac.abort();
        for (const [id, p] of this.pending.entries()) {
            clearTimeout(p.timer);
            p.reject(new Error("agy-acp stopped"));
            this.pending.delete(id);
        }
        this.child = null;
        if (child && child.exitCode === null) {
            try {
                child.kill("SIGTERM");
            }
            catch {
                /* ignore */
            }
            const killTimer = setTimeout(() => {
                if (child.exitCode === null) {
                    try {
                        child.kill("SIGKILL");
                    }
                    catch {
                        /* ignore */
                    }
                }
            }, 3_000);
            killTimer.unref?.();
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
    sealer;
    sessionId = null;
    status = "idle";
    lastError = null;
    seq = 0;
    disposed = false;
    closeTimer = null;
    entries = [];
    entriesTruncated = false;
    todos = [];
    activeModelId = null;
    activeMode = null;
    streamText = "";
    streamThinking = "";
    turnMessageStarted = false;
    thinkingBlockIndex = null;
    textBlockIndex = null;
    nextContentIndex = 0;
    turnToolCalls = [];
    sessionName;
    git = null;
    promptInFlight = false;
    seenClientMsgIds = new LruSet(100);
    constructor(d) {
        this.d = d;
        this.spawnId = d.spawnId;
        this.sessionName = d.name;
        this.agentId = `${d.machineId}:acp-${d.spawnId}`;
        this.activeModelId = d.agyOptions?.model ?? null;
        this.activeMode = d.agyOptions?.mode ?? null;
        if (d.sealer !== undefined) {
            this.sealer = d.sealer;
        }
        else if (!d.cfg.e2e || d.keyPath === null || (d.keyPath === undefined && d.connectionFactory)) {
            this.sealer = null;
        }
        else {
            try {
                const keyPath = d.keyPath ?? machineKeyPath();
                const stored = loadOrCreateMachineIdentity(keyPath);
                this.sealer = createSealer({
                    identity: stored.identity,
                    pins: stored.devicePins,
                    savePins: stored.saveDevicePins,
                    loadPins: () => {
                        if (!fs.existsSync(keyPath)) {
                            throw new Error(`machine key at ${keyPath} is missing; refusing to reload device pins`);
                        }
                        const reloaded = loadOrCreateMachineIdentity(keyPath);
                        if (reloaded.identity.keyId !== stored.identity.keyId) {
                            throw new Error(`machine key at ${keyPath} changed; refusing to reload device pins`);
                        }
                        return reloaded.devicePins;
                    },
                    ctx: () => ({
                        agentId: this.agentId,
                        agentLabel: this.d.name,
                        machineId: this.d.machineId,
                        machineName: this.d.cfg.machine.name ?? os.hostname(),
                        machineContext: this.d.cfg.machine.context ?? "personal",
                    }),
                    onLog: d.onLog,
                });
            }
            catch {
                this.sealer = null;
            }
        }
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
            sealer: this.sealer ?? undefined,
            makeHello: () => this.makeHello(),
            onWelcome: (w) => this.onWelcome(w),
            onDevicesUpdate: (u) => this.applyDeviceDirectory(u.devices),
            onMessage: (env) => this.onRelayMessage(env),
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
    async start() {
        this.client.start();
        await this.client.initialize();
        const res = this.d.agyOptions?.resumeConversationId
            ? await this.client.loadSession(this.d.agyOptions.resumeConversationId, this.d.cwd)
            : await this.client.newSession(this.d.cwd);
        this.sessionId = res.sessionId;
        if (this.d.agyOptions?.model) {
            await this.client.setModel(this.sessionId, this.d.agyOptions.model).catch((e) => {
                this.d.onLog?.(`[${this.agentId}] setModel failed: ${errMsg(e)}`);
            });
        }
        if (this.d.agyOptions?.mode && this.d.agyOptions.mode !== "default") {
            await this.client.setMode(this.sessionId, this.d.agyOptions.mode).catch((e) => {
                this.d.onLog?.(`[${this.agentId}] setMode failed: ${errMsg(e)}`);
            });
        }
        this.git = (await readGitHeadAndDirty(this.d.cwd, false).catch(() => null)) ?? { branch: null, dirty: false };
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
    pushEntry(entry) {
        this.entries.push(entry);
        if (this.entries.length > MAX_SNAPSHOT_ENTRIES) {
            this.entriesTruncated = true;
            this.entries.splice(0, this.entries.length - MAX_SNAPSHOT_ENTRIES);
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
        const brainRoot = path.resolve(home, ".gemini", "antigravity-cli", "brain");
        const realBrainRoot = realpathOrNull(brainRoot);
        if (!realBrainRoot)
            return null;
        const resolved = resolveSafeFileCandidate(candidate, true);
        if (!resolved || !isInside(realBrainRoot, resolved.realPath))
            return null;
        return resolved.realPath;
    }
    resolveSnapshotHistoryBefore() {
        if (!this.entriesTruncated)
            return null;
        const transcriptPath = this.resolveConfinedBrainTranscriptPath();
        if (!transcriptPath)
            return null;
        try {
            const st = fs.lstatSync(transcriptPath);
            if (st.isSymbolicLink() || !st.isFile() || st.size <= 0)
                return null;
            return `off:${st.size}`;
        }
        catch {
            return null;
        }
    }
    sendEvent(e) {
        if (this.disposed || this.closeTimer)
            return;
        this.seq += 1;
        this.conn.send("agent.event", { epoch: this.epoch, seq: this.seq, e });
    }
    applyDeviceDirectory(devices) {
        if (!this.sealer)
            return;
        try {
            this.sealer.reloadPins?.();
        }
        catch (err) {
            this.d.onLog?.(`[${this.agentId}] e2e: failed to reload device pins: ${errMsg(err)}`);
        }
        try {
            this.sealer.updateDevices(devices, { trustFirstUse: true });
            for (const issue of this.sealer.issues?.() ?? []) {
                this.d.onLog?.(`[${this.agentId}] e2e: ${issue}`);
            }
        }
        catch (err) {
            this.d.onLog?.(`[${this.agentId}] e2e: failed to persist device pins; sealing refused (${errMsg(err)})`);
        }
    }
    buildHelloOpenPrompts() {
        const raw = this.broker.openPrompts();
        if (!this.sealer || raw.length === 0)
            return raw;
        if (this.sealer.awaitDirectory())
            return [];
        if ((this.sealer.issues?.().length ?? 0) > 0 && (this.sealer.devices?.().length ?? 0) === 0)
            return [];
        const sealed = [];
        for (const prompt of raw) {
            try {
                sealed.push(this.sealer.sealPromptOpen(prompt));
            }
            catch (err) {
                this.d.onLog?.(`[${this.agentId}] e2e: failed to seal hello openPrompt ${prompt.promptId}: ${errMsg(err)}`);
            }
        }
        return sealed;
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
            caps: this.sealer?.caps ?? [],
            openPrompts: this.buildHelloOpenPrompts(),
            todos: this.todos.length > 0 ? { tasks: this.todos } : null,
        };
    }
    onWelcome(w) {
        this.applyDeviceDirectory(w.devices);
        const historyBefore = this.resolveSnapshotHistoryBefore();
        this.conn.sendDirect("agent.snapshot", {
            epoch: this.epoch,
            seq: this.seq,
            entries: this.entries,
            truncated: Boolean(historyBefore),
            ...(historyBefore ? { historyBefore } : {}),
            lastActivityAt: Date.now(),
        });
        this.syncStatus(this.status === "error" && !this.d.cfg.redactContent ? this.lastError : null);
        for (const p of pendingAnswers(w)) {
            if (this.sealer) {
                try {
                    const unsealed = this.sealer.unsealInbound("prompt.answer", p);
                    this.broker.handleAnswer(unsealed.promptId, unsealed.answer);
                }
                catch {
                    /* ignore */
                }
            }
            else if (!hasSealed(p.answer)) {
                this.broker.handleAnswer(p.promptId, p.answer);
            }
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
                const historyBefore = this.resolveSnapshotHistoryBefore();
                this.conn.send("agent.snapshot", {
                    epoch: this.epoch,
                    seq: this.seq,
                    entries: this.entries,
                    truncated: Boolean(historyBefore),
                    ...(historyBefore ? { historyBefore } : {}),
                    lastActivityAt: Date.now(),
                });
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
                blocks.push({
                    type: "toolCall",
                    id: tc.id,
                    name: tc.name,
                    arguments: truncateJsonValue(tc.arguments, LIMITS.toolArgsMaxBytes).value,
                });
            }
        }
        this.streamText = "";
        this.streamThinking = "";
        this.turnToolCalls = [];
        this.turnMessageStarted = false;
        this.thinkingBlockIndex = null;
        this.textBlockIndex = null;
        this.nextContentIndex = 0;
        if (!isRedacted && blocks.length === 0)
            return;
        const msg = isRedacted ? { role: "assistant", timestamp: at } : { role: "assistant", timestamp: at, content: blocks };
        this.pushEntry({ eid: `acp:a:${this.seq + 1}`, kind: "assistant", at, msg });
        if (!isRedacted) {
            this.sendEvent({ type: "message_end", message: msg });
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
            this.streamText += delta;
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
            this.streamThinking += delta;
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
            const args = (u.rawInput && typeof u.rawInput === "object" ? u.rawInput : {});
            const tcRecord = { id: toolCallId, name: toolName, arguments: isRedacted ? {} : args };
            const existingIdx = this.turnToolCalls.findIndex((t) => t.id === toolCallId);
            if (existingIdx >= 0)
                this.turnToolCalls[existingIdx] = tcRecord;
            else
                this.turnToolCalls.push(tcRecord);
            this.sendEvent({
                type: "tool_execution_start",
                toolCallId,
                toolName,
                ...(isRedacted ? {} : { args }),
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
                if (!this.turnToolCalls.some((t) => t.id === toolCallId)) {
                    this.turnToolCalls.push({ id: toolCallId, name: toolName, arguments: {} });
                }
                const isError = status === "failed";
                const content = isRedacted ? [] : [{ type: "text", text: truncateBytes(outText, LIMITS.resultMaxBytes).text }];
                this.pushEntry({
                    eid: `acp:t:${toolCallId}`,
                    kind: "tool_result",
                    at: Date.now(),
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
        if (this.disposed || this.closeTimer)
            return { outcome: "cancelled" };
        if (!this.conn.connected && !(await this.conn.whenConnected(this.d.cfg.gate.approverWaitMs))) {
            return { outcome: "cancelled" };
        }
        const rawOpts = Array.isArray(params.options) && params.options.length > 0 ? params.options : [];
        if (rawOpts.length === 0)
            return { outcome: "cancelled" };
        const isRedacted = this.d.cfg.redactContent;
        const toolTitle = params.toolCall?.title || params.toolCall?.kind || "tool";
        const rawInputStr = params.toolCall?.rawInput !== undefined
            ? typeof params.toolCall.rawInput === "string"
                ? params.toolCall.rawInput
                : JSON.stringify(params.toolCall.rawInput)
            : "";
        const displayCmd = isRedacted ? "[redacted]" : rawInputStr || toolTitle;
        const labels = rawOpts.map((o) => o.name || o.optionId);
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
    async handleUserMessage(b) {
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
            const att = await resolveAttachments(b.attachments, {
                inboxDir: resolveInboxDir(this.d.cfg),
                fetchBlob: relayBlobFetcher(this.d.relayUrl, this.d.token),
                sessionId: this.sessionId,
                inlineImages: false,
            });
            if (att.lines.length)
                text = (text ? text + "\n\n" : "") + att.lines.join("\n");
        }
        text = text.trim();
        if (!text) {
            sendAck("rejected", "interactive_unavailable");
            return;
        }
        if (b.clientMsgId)
            this.seenClientMsgIds.add(b.clientMsgId);
        const at = Date.now();
        const isRedacted = this.d.cfg.redactContent;
        const userMsg = isRedacted
            ? { role: "user", timestamp: at }
            : { role: "user", timestamp: at, content: [{ type: "text", text: truncateBytes(text, LIMITS.resultMaxBytes).text }] };
        this.pushEntry({ eid: `acp:u:${this.seq + 1}`, kind: "user", at, msg: userMsg });
        if (!isRedacted) {
            this.sendEvent({ type: "message_end", message: userMsg });
        }
        sendAck(b.asCommand ? "command" : "typed", null);
        this.promptInFlight = true;
        this.lastError = null;
        this.status = "working";
        this.syncStatus();
        try {
            await this.client.prompt(this.sessionId, text);
            this.flushAssistantTurn(Date.now());
            this.status = "done";
            this.syncStatus();
            this.sendEvent({ type: "agent_settled", aborted: false });
        }
        catch (e) {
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
        };
    }
    async handleAgentControl(req) {
        if (this.disposed || this.closeTimer)
            return;
        const reply = (body) => {
            this.conn.send("agent.control.result", { reqId: req.reqId, action: req.action, ...body });
        };
        try {
            const activeModelId = this.activeModelId ?? readAgySettingsSummary(this.d.homeDir).model ?? null;
            const activeProvider = activeModelId ? inferAgyModelProvider(activeModelId) : "google";
            switch (req.action) {
                case "get_state":
                case "list_models": {
                    const models = await listAgyModels();
                    return reply({
                        ok: true,
                        agy: this.buildControlState(),
                        models: {
                            available: models.length > 0,
                            activeProvider,
                            activeModelId,
                            items: models.map((m) => ({ ...m, active: activeModelId !== null && m.id === activeModelId })),
                        },
                    });
                }
                case "set_model": {
                    if (!this.sessionId)
                        return reply({ ok: false, error: "ACP session not initialized" });
                    const modelId = validateAgyModelId(req.modelId);
                    await this.client.setModel(this.sessionId, modelId);
                    this.activeModelId = modelId;
                    this.conn.sendDirect("agent.hello", this.makeHello());
                    const models = await listAgyModels();
                    return reply({
                        ok: true,
                        agy: this.buildControlState(),
                        models: {
                            available: models.length > 0,
                            activeProvider: inferAgyModelProvider(modelId),
                            activeModelId: modelId,
                            items: models.map((m) => ({ ...m, active: m.id === modelId })),
                        },
                    });
                }
                case "set_agy_mode": {
                    if (!this.sessionId)
                        return reply({ ok: false, error: "ACP session not initialized" });
                    const mode = validateAgyMode(req.agyMode);
                    await this.client.setMode(this.sessionId, mode);
                    this.activeMode = mode;
                    this.conn.sendDirect("agent.hello", this.makeHello());
                    return reply({ ok: true, agy: this.buildControlState() });
                }
                case "list_sessions": {
                    const acpSessions = await this.client.listSessions().catch(() => []);
                    const items = acpSessions.length > 0
                        ? acpSessions.map((s) => ({
                            id: s.sessionId,
                            name: this.d.cfg.redactContent ? "[redacted]" : (s.title || s.sessionId.slice(0, 8)),
                            modified: s.updatedAt ? Date.parse(s.updatedAt) || 0 : 0,
                            firstMessage: this.d.cfg.redactContent ? "[redacted]" : (s.title || ""),
                            project: s.cwd || this.d.cwd,
                            current: s.sessionId === this.sessionId,
                        }))
                        : (await listAgyConversations({ redactContent: this.d.cfg.redactContent }, 30)).map((c) => ({
                            id: c.id,
                            name: c.title,
                            modified: c.modifiedAt ? Date.parse(c.modifiedAt.replace(" ", "T")) || 0 : 0,
                            firstMessage: c.title,
                            project: this.d.cwd,
                            current: c.id === this.sessionId,
                        }));
                    return reply({
                        ok: true,
                        agy: this.buildControlState(),
                        sessions: { available: true, canSwitch: false, items },
                    });
                }
                case "rename_session": {
                    const rawName = typeof req.name === "string" ? req.name.replace(/[\r\n\x00-\x1f]/g, " ").trim() : "";
                    if (!rawName || rawName.length > 120)
                        return reply({ ok: false, error: "invalid session name" });
                    const serverClient = this.sessionId ? createAgyServerClientFromEnv() : null;
                    if (serverClient && this.sessionId) {
                        await serverClient.updateConversation(this.sessionId, { title: rawName });
                    }
                    this.sessionName = rawName;
                    this.conn.sendDirect("agent.hello", this.makeHello());
                    return reply({ ok: true, agy: this.buildControlState() });
                }
                case "compact_conversations": {
                    const ids = Array.isArray(req.conversationIds) ? req.conversationIds : [];
                    const res = await compactAgyConversations(ids);
                    return reply({ ok: res.ok, ...(res.error ? { error: res.error } : {}), agy: this.buildControlState() });
                }
                default:
                    return reply({ ok: false, error: `action ${req.action} is not supported on agy-acp` });
            }
        }
        catch (e) {
            return reply({ ok: false, error: errMsg(e) });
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
            },
        });
        try {
            await session.start();
        }
        catch (err) {
            session.stop();
            throw new HostError("internal", `failed to start agy acp session: ${errMsg(err)}`);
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
            session.stop();
        }
    }
    stopAll() {
        for (const s of [...this.sessions.values()]) {
            s.stop();
        }
        this.sessions.clear();
    }
    getActiveSessionCount() {
        return this.sessions.size;
    }
}
