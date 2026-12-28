// Per-session state: created in session_start, destroyed in session_shutdown (PLAN §5).
import fs from "node:fs";
import os from "node:os";
import { CLOSE, newId } from "../shared/protocol.js";
import { hasSealed } from "../shared/e2e/seal.js";
import { parseTodoTasks, redactTodoTasks, replayTodoBranch } from "./todos.js";
import { errMsg, preview, safeUser, sha256 } from "../shared/util.js";
import { AgentMediaUploader, MAX_RAW_IMAGE_BYTES } from "../shared/media-upload.js";
import { readGitHeadAndDirty } from "../host/git.js";
import { resolveInboxDir } from "./config.js";
import { detectHostUi, GENTLE_ASK_TOOLS } from "./environment.js";
import { detectPiVersion, detectGentleVersion, detectActiveTheme, gentleFreeTextByDefault, gentleRangeLabel, gentleVersionSupported, terminalStdin, toolNames, warnOnce } from "./compat.js";
import { Connection } from "./connection.js";
import { createSealer } from "./sealing.js";
import { loadOrCreateMachineIdentity, readDevicePins } from "../shared/e2e/identity.js";
import { machineKeyPath } from "../shared/platform.js";
import { Forwarder } from "./forwarder.js";
import { buildEarlierHistoryEntries, buildSnapshotEntries, collectSnapshotToolCallIds } from "./snapshot.js";
import { StatusTracker } from "./status.js";
import { HerdrBlocker, herdrHello } from "./herdr.js";
import { Osc7501Emitter } from "./osc7501.js";
import { Broker } from "./prompts/broker.js";
import { Classifier } from "./prompts/classify.js";
import { installMirror } from "./prompts/mirror.js";
import { AdapterRegistry } from "./prompts/adapters/index.js";
import { Gate, allowedFromBranch, effectiveMode } from "./prompts/gate.js";
import { askUserToolDefinition, shouldRegisterAskUser } from "./prompts/askUser.js";
import { Deliverer } from "./delivery/index.js";
import { normalizeText } from "./delivery/interactive.js";
import { relayBlobFetcher } from "./attachments.js";
import { routeInbound, pendingAnswers } from "./inbound.js";
import { pluginVersion } from "./version.js";
import { SubagentTracker } from "./subagents.js";
import { CommTracker } from "./comm.js";
import { DesktopRpcBridge, DESKTOP_RPC_WIDGET_KEY } from "./desktop-rpc.js";
import { handleGentleControl } from "./gentle-control.js";
export class Runtime {
    pi;
    cfg;
    env;
    reason;
    instance = newId();
    epoch = newId();
    agentId;
    sessionId;
    conn;
    broker;
    statuses;
    classifier = new Classifier();
    adapters;
    deliverer;
    forwarder;
    subagents;
    comm;
    allowed;
    mirror = { uninstall: () => { }, installed: false, dialogs: false };
    askUserRegistered = false;
    fatal = null;
    currentTodos = [];
    seq = 0;
    disposed = false;
    lastError = null;
    git = null;
    model = null;
    thinking = null;
    dialogDepth = 0;
    terminalWaits = 0;
    terminalWaitTracked = [];
    gitInFlight = null;
    dialogWaiters = [];
    settledWaiters = [];
    inputWaiters = [];
    gate;
    herdrBlocker;
    osc7501;
    everConnected = false;
    lastCtx;
    detectTheme;
    sessionManager;
    pendingSwitchControlReqId = null;
    desktopRpc = new DesktopRpcBridge();
    initialBranch = null;
    cachedToolCount = -1;
    cachedToolMap = null;
    cachedHasGentleAskTools = false;
    cachedGentleVersion = undefined;
    mediaUploader = null;
    mediaRefreshTimer = null;
    /** Static facts copied from ctx: reading a stale ctx (after reload/dispose) throws in Pi. */
    info;
    /** Content sealing for protocol v2; absent when no machine key can be loaded. */
    sealer = null;
    constructor(pi, ctx, cfg, env, reason, opts = {}) {
        this.pi = pi;
        this.cfg = cfg;
        this.env = env;
        this.reason = reason;
        this.lastCtx = ctx;
        this.info = { mode: "print", cwd: process.cwd(), hasUI: false, sessionFile: null, sessionName: null };
        this.readInfo(ctx);
        this.sessionId = ctx.sessionManager.getSessionId();
        this.agentId = `${cfg.machineId}:${this.sessionId}`;
        const branch = this.safeBranch();
        this.initialBranch = branch;
        this.allowed = allowedFromBranch(branch);
        this.currentTodos = replayTodoBranch(branch);
        this.herdrBlocker = new HerdrBlocker(pi.events, !!env.herdr);
        this.osc7501 = new Osc7501Emitter({ app: env.launcher === "gentle-shell" ? "gentle-shell" : "pi" });
        this.detectTheme = opts.detectTheme ?? (() => detectActiveTheme());
        this.sessionManager = opts.sessionManager;
        this.statuses = new StatusTracker((status, detail) => {
            this.conn.send("agent.status", { status, ...(detail ? { detail } : {}) });
            const openPrompt = status === "waiting_input" ? this.broker.openPrompts()[0] : undefined;
            const kind = openPrompt?.category === "permission" ? "permission" : "question";
            const msg = this.cfg.redactContent ? undefined : (openPrompt?.title || detail || undefined);
            this.osc7501.emitStatus(status, msg, status === "waiting_input" ? kind : undefined);
        }, (items) => {
            const filtered = this.filterStatuses(items);
            if (Object.keys(filtered).length || !this.cfg.redactContent) {
                this.conn.send("agent.statuses", { items: filtered });
            }
        });
        this.broker = new Broker({
            agentId: this.agentId,
            send: (t, d) => this.conn.send(t, d),
            hasUI: ctx.hasUI,
            classifier: this.classifier,
            herdr: this.herdrBlocker,
            redact: () => this.cfg.redactContent,
            onChange: () => this.updateWaiting(),
            onRemoteWin: () => {
                if (this.isGentleDesktop()) {
                    this.notify("Answered from phone", "info");
                }
            },
        });
        this.adapters = new AdapterRegistry(this.broker);
        this.subagents = new SubagentTracker({
            emit: (event) => this.emitEvent(event),
            isRedacted: () => this.cfg.redactContent,
        });
        this.comm = new CommTracker({
            emit: (event) => this.emitEvent(event),
            isRedacted: () => this.cfg.redactContent,
        });
        if (cfg.relayUrl && cfg.machineToken) {
            this.mediaUploader = new AgentMediaUploader({
                relayUrl: cfg.relayUrl,
                token: cfg.machineToken,
                agentId: this.agentId,
                redact: () => this.cfg.redactContent,
                allowedRoots: () => [this.info.cwd, resolveInboxDir(this.cfg)],
                onError: (m) => this.log(`media upload: ${m}`),
            });
        }
        this.forwarder = new Forwarder({
            redact: cfg.redactContent,
            send: (e) => this.emitEvent(e),
            resolveImageBlock: (b) => this.resolvePiImageBlock(b),
            inboxDir: resolveInboxDir(cfg),
            onAgentStart: () => {
                this.lastError = null;
                this.statuses.working();
            },
            onAgentSettled: (aborted) => {
                this.comm.onAgentSettled(aborted);
                this.subagents.onAgentSettled(aborted);
                this.statuses.idle();
                this.syncContextUsage();
                void this.refreshGit();
                const w = this.settledWaiters.splice(0);
                for (const x of w)
                    x.resolve();
            },
            onToolStart: (name, args, toolCallId, parentToolCallId) => {
                this.statuses.working(`${name}${this.cfg.redactContent ? "" : toolDetail(name, args)}`);
                this.comm.onToolStart(name, args, toolCallId);
                this.subagents.onToolStart(name, args, toolCallId, parentToolCallId);
            },
            onToolEnd: (name, result, isError, toolCallId, durationMs, parentToolCallId) => {
                this.comm.onToolEnd(name, result, isError, toolCallId);
                if (name === "todo" && !isError) {
                    const tasks = parseTodoTasks(result?.details ?? result);
                    if (tasks) {
                        this.currentTodos = tasks;
                        this.emitEvent({
                            type: "todo_update",
                            tasks: this.cfg.redactContent ? redactTodoTasks(tasks) : tasks,
                        });
                    }
                }
                this.subagents.onToolEnd(name, result, isError, toolCallId, durationMs, parentToolCallId);
            },
        });
        this.gate = new Gate({
            mode: () => this.gateMode(),
            cfg: () => this.cfg.gate,
            hasApprover: () => this.info.hasUI || this.conn.connected || this.conn.whenConnected(this.cfg.gate.approverWaitMs),
            askSelect: (title, options) => this.askSelect(title, options),
            askInput: (title, placeholder) => this.askInput(title, placeholder),
            toolInfo: (name) => this.toolInfo(name),
            persistAllow: (key) => {
                try {
                    this.pi.appendEntry("rp.allow", { key });
                }
                catch {
                    /* ignore */
                }
            },
            allowed: this.allowed,
        });
        this.deliverer = new Deliverer({
            pi,
            ctx: () => this.lastCtx,
            cfg: () => this.cfg,
            herdr: env.herdr,
            gentleMode: () => this.statuses.gentleMode,
            gentlePresent: () => !!this.gentleInfo(),
            fetchBlob: cfg.relayUrl && cfg.machineToken ? relayBlobFetcher(cfg.relayUrl, cfg.machineToken) : null,
            inboxDir: () => resolveInboxDir(cfg),
            sessionId: () => this.sessionId,
            interactive: () => this.interactiveDeps(),
            sendAck: (ack) => this.conn.send("user.message.ack", ack),
            notify: (m, l) => this.notify(m, l),
            askSelect: (title, options) => this.askSelect(title, options),
            onThinkingSelected: (level) => {
                if (this.thinking !== level) {
                    const previousLevel = this.thinking ?? undefined;
                    this.thinking = level;
                    this.forwarder.handle("thinking_level_select", { level, previousLevel });
                }
            },
            onInlineAttachments: (metas) => {
                if (!this.mediaUploader)
                    return;
                for (const m of metas) {
                    if (!m.sha256 || !m.blobId)
                        continue;
                    this.mediaUploader.remember(m.sha256, {
                        type: "image_ref",
                        blobId: m.blobId,
                        mimeType: m.mime,
                        bytes: m.size,
                        filename: m.name,
                        ...(m.width ? { width: m.width } : {}),
                        ...(m.height ? { height: m.height } : {}),
                        sha256: m.sha256,
                    });
                }
            },
        });
        this.sealer = this.buildSealer();
        const connOpts = {
            sealer: this.sealer ?? undefined,
            relayUrl: cfg.relayUrl,
            token: cfg.machineToken,
            agentId: this.agentId,
            instance: this.instance,
            makeHello: () => this.makeHello(),
            onWelcome: (w) => this.onWelcome(w),
            onDevicesUpdate: (u) => this.applyDeviceDirectory(u.devices),
            onMessage: (env) => this.onRelayMessage(env),
            onState: (s, t, d) => this.onConnState(s, t, d),
            onFatal: (code, reason) => this.onFatal(code, reason),
            onLog: (m) => this.log(m),
            onSealFailure: (m) => this.notify(m, "error"),
        };
        this.conn = opts.connectionFactory ? opts.connectionFactory(connOpts) : new Connection(connOpts);
    }
    /**
     * Loads (or creates) the machine key and builds the sealer. A missing or unreadable key must not
     * break the session: the plugin then runs in clear, exactly like a v1 client.
     */
    buildSealer() {
        if (!this.cfg.e2e)
            return null;
        const keyPath = machineKeyPath();
        try {
            const stored = loadOrCreateMachineIdentity(keyPath);
            return createSealer({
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
                    agentLabel: this.info.sessionName ?? `pi@${os.hostname()}`,
                    machineId: this.cfg.machineId ?? "",
                    machineName: this.cfg.machine.name ?? os.hostname(),
                    machineContext: this.cfg.machine.context ?? "personal",
                }),
                onLog: (m) => this.notify(m, "info"),
            });
        }
        catch (err) {
            this.notify(`RP: sin cifrado de extremo a extremo (${errMsg(err)})`, "warning");
            return null;
        }
    }
    /** Pins currently accepted by this runtime; disk fallback is read-only and does not create a key. */
    devicePins() {
        return this.sealer?.pins() ?? readDevicePins(machineKeyPath());
    }
    deviceRePairCandidate(deviceId) {
        return this.sealer?.rePairCandidate(deviceId) ?? null;
    }
    rePairDevice(deviceId, expectedPubkey) {
        const ok = this.sealer?.rePairDevice(deviceId, expectedPubkey) ?? false;
        if (ok)
            this.conn.tryRecoverSealFailure();
        return ok;
    }
    // ---------- lifecycle ----------
    start() {
        const ctx = this.lastCtx;
        const branch = this.initialBranch ?? this.safeBranch();
        this.initialBranch = null;
        this.comm.reset();
        this.comm.seedSeen(branch);
        this.adapters.enabled = this.adaptersAllowed();
        // gentle-pi 5.0.0 flipped the ask_user_choice free-text default; the mobile prompt must mirror it.
        this.adapters.caps = { freeTextByDefault: gentleFreeTextByDefault(this.cachedGentleVer()) };
        // always installed (setStatus/setWidget are observed); dialogs are patched only when mirrorDialogs is on
        this.mirror = installMirror(ctx, this.broker, this.adapters, this.statuses, {
            dialogs: this.cfg.mirrorDialogs,
            onWidget: (key, lines) => {
                if (key === "gentle-agents") {
                    this.subagents.onGentleAgentsWidget(lines);
                }
                else if (key === DESKTOP_RPC_WIDGET_KEY) {
                    this.desktopRpc.onWidget(lines);
                }
            },
        });
        this.maybeRegisterAskUser();
        this.model = ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : null;
        this.thinking = ctx.thinkingLevel ?? null;
        const theme = this.detectTheme();
        if (theme)
            this.statuses.observe("pi:theme", theme);
        this.syncContextUsage(branch);
        void this.refreshGit();
        this.conn.start();
    }
    async dispose(closeInHerdr = false, keepLocalPrompts = false) {
        if (this.disposed)
            return;
        this.disposed = true;
        this.desktopRpc.dispose();
        const hadOpenPrompts = this.broker.openCount > 0;
        const pendingSwitchReqId = this.pendingSwitchControlReqId;
        this.pendingSwitchControlReqId = null;
        const shouldSendSwitchResult = !!pendingSwitchReqId && this.conn.connected;
        const shouldSendClosed = closeInHerdr && !!this.env.herdr?.paneId && this.conn.connected;
        this.comm.reset();
        try {
            this.broker.shutdown({ keepLocal: keepLocalPrompts });
            this.herdrBlocker.releaseAll();
            this.forwarder.dispose();
            if (this.mediaRefreshTimer) {
                clearTimeout(this.mediaRefreshTimer);
                this.mediaRefreshTimer = null;
            }
            this.subagents.dispose();
            this.statuses.dispose();
            this.mirror.uninstall();
            this.osc7501.clear();
            if (shouldSendSwitchResult && pendingSwitchReqId) {
                this.conn.sendDirect("agent.control.result", {
                    reqId: pendingSwitchReqId,
                    agentId: this.agentId,
                    ok: true,
                    action: "switch_session",
                });
            }
            if (shouldSendClosed) {
                this.conn.sendDirect("agent.closed", { reason: "pane_closed" });
            }
            for (const w of this.inputWaiters.splice(0)) {
                clearTimeout(w.timer);
                w.resolve(false);
            }
            for (const w of this.dialogWaiters.splice(0))
                w.resolve(false);
            for (const w of this.settledWaiters.splice(0))
                w.resolve();
            try {
                this.lastCtx.ui.setStatus("rp", undefined);
            }
            catch {
                /* ctx may be stale */
            }
        }
        finally {
            if (hadOpenPrompts || shouldSendClosed || shouldSendSwitchResult) {
                // give the socket a tick to flush prompt.resolved / agent.closed / agent.control.result before closing
                await new Promise((r) => {
                    const t = setTimeout(r, 50);
                    t.unref?.();
                });
            }
            this.conn.stop();
        }
    }
    touch(ctx) {
        this.lastCtx = ctx;
        this.readInfo(ctx);
    }
    readInfo(ctx) {
        try {
            this.info = {
                mode: ctx.mode,
                cwd: ctx.cwd,
                hasUI: ctx.hasUI,
                sessionFile: ctx.sessionManager.getSessionFile() ?? null,
                sessionName: ctx.sessionManager.getSessionName() ?? null,
            };
        }
        catch {
            /* stale ctx: keep the last known values */
        }
    }
    // ---------- Pi → relay ----------
    forward(name, ev, ctx) {
        if (this.disposed)
            return;
        if (name === "message_update" || name === "tool_execution_update") {
            this.lastCtx = ctx;
        }
        else {
            this.touch(ctx);
        }
        if (name === "model_select" && ev?.model) {
            this.model = { provider: ev.model.provider, id: ev.model.id };
            this.syncContextUsage();
        }
        if (name === "thinking_level_select")
            this.thinking = ev?.level ?? null;
        if (name === "session_compact") {
            this.statuses.setCompacting(false);
            this.syncContextUsage();
        }
        try {
            if (name === "message_end") {
                this.comm.onMessage(ev?.message);
                const msg = ev?.message;
                if (msg && (msg.stopReason === "error" || (typeof msg.errorMessage === "string" && msg.errorMessage.trim()))) {
                    const rawErr = typeof msg.errorMessage === "string" && msg.errorMessage.trim()
                        ? msg.errorMessage.replace(/\s+/g, " ").trim().slice(0, 140)
                        : "Agent error";
                    this.lastError = this.cfg.redactContent ? null : rawErr;
                    this.statuses.error(this.cfg.redactContent ? undefined : rawErr);
                    this.emitEvent({ type: "error", message: this.cfg.redactContent ? "[redacted]" : rawErr });
                }
            }
        }
        catch {
            /* message observation must never break Pi */
        }
        try {
            this.forwarder.handle(name, ev);
        }
        catch {
            /* forwarding must never break Pi */
        }
    }
    onCompactStart() {
        this.statuses.setCompacting(true);
    }
    emitEvent(e) {
        this.seq++;
        this.conn.send("agent.event", { epoch: this.epoch, seq: this.seq, e });
    }
    async onToolCall(ev, ctx) {
        if (this.disposed)
            return undefined;
        this.touch(ctx);
        try {
            return await this.gate.onToolCall(ev);
        }
        catch (e) {
            return { block: true, reason: `RP gate error: ${errMsg(e)}` };
        }
    }
    onInput(ev, ctx) {
        this.touch(ctx);
        if (ev?.source !== "interactive")
            return;
        const text = normalizeText(String(ev.text ?? ""));
        let i = this.inputWaiters.findIndex((w) => w.text === text);
        if (i < 0 && text.length > 0 && this.inputWaiters.length === 1 && text.endsWith(this.inputWaiters[0].text))
            i = 0;
        if (i >= 0) {
            const [w] = this.inputWaiters.splice(i, 1);
            clearTimeout(w.timer);
            w.resolve(true);
        }
    }
    /** ui_prompt_start / ui_prompt_end: any blocking dialog (also ones we do not mirror). */
    terminalWait(ev, active) {
        if (this.disposed)
            return;
        if (active)
            this.dialogDepth++;
        else
            this.dialogDepth = Math.max(0, this.dialogDepth - 1);
        if (this.dialogDepth === 0)
            for (const w of this.dialogWaiters.splice(0))
                w.resolve(true);
        const kind = ev?.kind;
        if (kind === "custom" || (kind === "editor" && !this.mirror.dialogs)) {
            let track;
            if (active) {
                track = !this.adapters.active() && !this.broker.hasAdapterPrompt();
                this.terminalWaitTracked.push(track);
            }
            else {
                track = this.terminalWaitTracked.pop() ?? (!this.broker.hasAdapterPrompt() && this.terminalWaits > 0);
            }
            if (track) {
                this.terminalWaits = Math.max(0, this.terminalWaits + (active ? 1 : -1));
                this.updateWaiting();
                this.emitEvent({
                    type: "terminal_wait",
                    kind,
                    title: this.cfg.redactContent ? null : (ev?.title ?? null),
                    active,
                });
            }
        }
    }
    updateWaiting() {
        this.statuses.setWaiting(this.broker.openCount + this.terminalWaits);
    }
    // ---------- relay → Pi ----------
    onRelayMessage(env) {
        routeInbound(env, {
            userMessage: (b) => void this.deliverer.handle(b),
            agentControl: (b) => void this.handleControl(b),
            agentHistoryEarlier: (req) => this.handleEarlierHistory(req),
            abort: () => {
                try {
                    this.lastCtx.abort();
                }
                catch {
                    /* ignore */
                }
            },
            promptAnswer: (id, answer) => void this.broker.handleAnswer(id, answer),
            promptCancel: (id) => this.broker.handleCancel(id),
            resync: () => this.sendSnapshot(false),
            error: (code, message) => this.log(`relay error ${code}: ${message}`),
        });
    }
    handleEarlierHistory(req) {
        if (this.disposed)
            return;
        const page = buildEarlierHistoryEntries(this.safeBranch(), req.beforeCursor, this.cfg.redactContent, req.limit, undefined, {
            resolveImageBlock: (b) => this.resolvePiImageBlock(b),
            inboxDir: resolveInboxDir(this.cfg),
        });
        if (this.conn?.connected) {
            this.conn.sendDirect("agent.history.earlier.result", {
                reqId: req.reqId,
                entries: page.entries,
                historyBefore: page.historyBefore,
                hasMore: page.hasMore,
            });
        }
    }
    async handleControl(req) {
        if (this.disposed)
            return;
        const isSwitch = req.action === "switch_session";
        if (isSwitch) {
            this.pendingSwitchControlReqId = req.reqId;
        }
        let res;
        try {
            res = await handleGentleControl(this.pi, this.lastCtx, req, {
                redactContent: this.cfg.redactContent,
                desktopRpc: this.desktopRpc,
                ...(this.sessionManager !== undefined ? { sessionManager: this.sessionManager } : {}),
            });
        }
        finally {
            if (isSwitch && this.pendingSwitchControlReqId === req.reqId) {
                this.pendingSwitchControlReqId = null;
            }
        }
        if (this.disposed)
            return;
        if (req.action === "set_permission_mode" && res.ok && res.permissions?.mode) {
            const mode = res.permissions.mode;
            this.statuses.observe("gentle:mode", `Permissions: ${mode.toUpperCase()}`);
            this.statuses.gentleMode = mode;
            this.statuses.sawGentleStatus = true;
            if (this.conn?.connected) {
                const items = this.filterStatuses(this.statuses.snapshot());
                if (Object.keys(items).length) {
                    this.conn.sendDirect("agent.statuses", { items });
                }
                if (this.conn.transportName === "ws") {
                    this.conn.sendDirect("agent.hello", this.makeHello());
                }
            }
        }
        if (this.conn?.connected) {
            this.conn.sendDirect("agent.control.result", { ...res, agentId: this.agentId });
        }
    }
    applyDeviceDirectory(devices) {
        if (!this.sealer)
            return;
        try {
            this.sealer.reloadPins?.();
        }
        catch (err) {
            this.log(`e2e: failed to reload device pins from disk (${errMsg(err)})`);
        }
        try {
            this.sealer.updateDevices(devices, { trustFirstUse: true });
            for (const issue of this.sealer.issues())
                this.notify(`RP: ${issue}`, "error");
        }
        catch (err) {
            this.notify(`RP: no se pudieron guardar las claves de dispositivos; el cifrado se rechaza y no se envía contenido en claro (${errMsg(err)})`, "error");
        }
    }
    onWelcome(w) {
        this.applyDeviceDirectory(w.devices);
        this.sendSnapshot(true, w.lastSeq);
        this.conn.sendDirect("agent.status", { status: this.statuses.current });
        const items = this.filterStatuses(this.statuses.snapshot());
        if (Object.keys(items).length)
            this.conn.sendDirect("agent.statuses", { items });
        this.conn.needsSnapshot = false;
        for (const p of pendingAnswers(w)) {
            const unsealed = this.unsealPendingAnswer(p);
            if (unsealed)
                this.broker.handleAnswer(unsealed.promptId, unsealed.answer);
        }
    }
    unsealPendingAnswer(p) {
        if (this.sealer) {
            try {
                const res = this.sealer.unsealInbound("prompt.answer", p);
                return res;
            }
            catch (err) {
                const msg = `RP: no se pudo descifrar prompt.answer pendiente (${errMsg(err)})`;
                this.log(`e2e: failed to unseal pending prompt.answer ${p.promptId}: ${errMsg(err)}`);
                this.notify(msg, "error");
                return null;
            }
        }
        if (hasSealed(p.answer)) {
            const msg = "RP: no se pudo descifrar prompt.answer pendiente (sin cifrado E2E activo)";
            this.log(`e2e: dropping sealed pending prompt.answer ${p.promptId} without sealer`);
            this.notify(msg, "error");
            return null;
        }
        return p;
    }
    resolvePiImageBlock(block) {
        if (this.disposed || this.cfg.redactContent || !this.mediaUploader || typeof block.data !== "string" || !block.data) {
            return null;
        }
        const estimated = Math.floor((block.data.length * 3) / 4);
        if (estimated <= 0 || estimated > MAX_RAW_IMAGE_BYTES)
            return null;
        const rawBuf = Buffer.from(block.data, "base64");
        const hash = sha256(rawBuf);
        const cached = this.mediaUploader.getCachedBySha256(hash);
        if (cached)
            return cached;
        void this.mediaUploader.uploadBase64(block.data, block.mimeType).then((uploaded) => {
            if (uploaded && !this.disposed && !this.cfg.redactContent && this.conn.connected) {
                this.scheduleMediaSnapshotRefresh();
            }
        });
        return null;
    }
    scheduleMediaSnapshotRefresh() {
        if (this.mediaRefreshTimer || this.disposed)
            return;
        this.mediaRefreshTimer = setTimeout(() => {
            this.mediaRefreshTimer = null;
            if (!this.disposed && !this.cfg.redactContent && this.conn.connected) {
                this.sendSnapshot(false);
            }
        }, 400);
        this.mediaRefreshTimer.unref?.();
    }
    sendSnapshot(direct, lastAckSeq) {
        const { entries, truncated, historyBefore } = buildSnapshotEntries(this.safeBranch(), this.cfg.redactContent, undefined, {
            resolveImageBlock: (b) => this.resolvePiImageBlock(b),
            inboxDir: resolveInboxDir(this.cfg),
        });
        const extra = historyBefore ? { historyBefore } : {};
        if (direct) {
            if (this.conn.needsSnapshot) {
                this.conn.dropQueuedEventsUpTo(this.seq);
                this.conn.sendDirect("agent.snapshot", { epoch: this.epoch, seq: this.seq, entries, truncated, ...extra });
            }
            else {
                if (typeof lastAckSeq === "number" && lastAckSeq > 0) {
                    this.conn.dropQueuedEventsUpTo(Math.min(this.seq, lastAckSeq));
                }
                const minQueued = this.conn.minQueuedEventSeq();
                const snapSeq = minQueued !== null ? Math.max(0, minQueued - 1) : this.seq;
                this.conn.sendDirect("agent.snapshot", { epoch: this.epoch, seq: snapSeq, entries, truncated, ...extra });
            }
        }
        else {
            this.conn.send("agent.snapshot", { epoch: this.epoch, seq: this.seq, entries, truncated, ...extra });
        }
        this.replaySubagentsAfterSnapshot(entries);
    }
    replaySubagentsAfterSnapshot(entries) {
        const subs = this.subagents.getSnapshot();
        if (subs.length === 0)
            return;
        const snapshotToolIds = collectSnapshotToolCallIds(entries);
        for (const sub of subs) {
            if (sub.status === "running" || snapshotToolIds.has(sub.taskId)) {
                this.emitEvent(sub);
            }
        }
    }
    filterStatuses(items) {
        if (!this.cfg.redactContent)
            return items;
        const out = {};
        for (const [k, v] of Object.entries(items)) {
            if (/^(gentle:mode|gentle:vim|vim|pi:theme|rp|rp:context)$/i.test(k)) {
                out[k] = v;
            }
            else if (/^rp:progress$/i.test(k)) {
                const trimmed = typeof v === "string" ? v.trim() : "";
                if (/^\d{1,3}$/.test(trimmed)) {
                    const n = Number.parseInt(trimmed, 10);
                    if (n >= 0 && n <= 100)
                        out[k] = String(n);
                }
            }
        }
        return out;
    }
    readContextUsage(branch) {
        try {
            const cu = this.lastCtx?.getContextUsage?.();
            if (cu &&
                typeof cu.tokens === "number" &&
                Number.isFinite(cu.tokens) &&
                cu.tokens > 0 &&
                typeof cu.contextWindow === "number" &&
                Number.isFinite(cu.contextWindow) &&
                cu.contextWindow > 0) {
                return { tokens: Math.floor(cu.tokens), contextWindow: Math.floor(cu.contextWindow) };
            }
        }
        catch {
            /* ignore */
        }
        const entries = branch ?? this.safeBranch();
        for (let i = entries.length - 1; i >= 0; i--) {
            const m = entries[i]?.message;
            const u = m?.usage;
            if (m?.role === "assistant" && u && typeof u === "object") {
                const total = typeof u.totalTokens === "number" && u.totalTokens > 0
                    ? u.totalTokens
                    : (Number(u.input ?? 0) || 0) +
                        (Number(u.output ?? 0) || 0) +
                        (Number(u.cacheRead ?? 0) || 0) +
                        (Number(u.cacheWrite ?? 0) || 0);
                if (total > 0) {
                    const cw = Number(this.lastCtx?.model?.contextWindow ?? 200_000) || 200_000;
                    return { tokens: Math.floor(total), contextWindow: Math.floor(cw) };
                }
            }
        }
        return null;
    }
    syncContextUsage(branch) {
        const cu = this.readContextUsage(branch);
        if (cu) {
            this.statuses.observe("rp:context", `${cu.tokens}/${cu.contextWindow}`);
        }
    }
    safeBranch() {
        try {
            return this.lastCtx.sessionManager.getBranch();
        }
        catch {
            return [];
        }
    }
    // ---------- hello ----------
    syncToolsCache() {
        let tools;
        try {
            const raw = this.pi.getAllTools();
            tools = Array.isArray(raw) ? raw : [];
        }
        catch {
            this.cachedToolCount = 0;
            this.cachedToolMap = new Map();
            this.cachedHasGentleAskTools = false;
            this.cachedGentleVersion = null;
            return;
        }
        if (tools.length === this.cachedToolCount && this.cachedToolMap !== null)
            return;
        const map = new Map();
        for (const t of tools) {
            if (t && typeof t.name === "string")
                map.set(t.name, t);
        }
        this.cachedToolCount = tools.length;
        this.cachedToolMap = map;
        this.cachedHasGentleAskTools = GENTLE_ASK_TOOLS.some((n) => map.has(n));
        this.cachedGentleVersion = undefined;
    }
    hasGentleTools() {
        this.syncToolsCache();
        return this.cachedHasGentleAskTools;
    }
    cachedGentleVer() {
        this.syncToolsCache();
        if (this.cachedGentleVersion === undefined) {
            this.cachedGentleVersion = detectGentleVersion(this.pi);
        }
        return this.cachedGentleVersion;
    }
    gentleInfo() {
        const present = this.hasGentleTools() || this.statuses.sawGentleStatus;
        if (!present)
            return null;
        return { version: this.cachedGentleVer(), mode: this.statuses.gentleMode ?? "unknown" };
    }
    hostUi() {
        return detectHostUi(this.env, this.info.mode);
    }
    isGentleDesktop() {
        return this.hostUi() === "gentle-desktop";
    }
    isGentleServer() {
        return this.hostUi() === "gentle-server";
    }
    resolvedLauncher() {
        if (this.isGentleDesktop())
            return "gentle-shell-desktop";
        if (this.isGentleServer())
            return "gentle-shell-server";
        return this.env.launcher;
    }
    features() {
        const f = ["attachments", "statuses", "comm"];
        if (this.mirror.dialogs)
            f.push("mirror_ui");
        if (this.adapters.enabled && this.gentleInfo())
            f.push("adapters:gentle-ask");
        if (this.gateMode() !== "off")
            f.push("gate");
        if (this.askUserRegistered)
            f.push("rp_ask_user");
        if (this.info.mode === "tui" && this.cfg.delivery.interactive)
            f.push("deliver_terminal");
        if (this.env.herdr)
            f.push("deliver_herdr");
        if (this.isGentleDesktop())
            f.push("host:gentle-desktop");
        if (this.isGentleServer())
            f.push("host:gentle-server");
        if (this.gentleInfo())
            f.push("gentle_control");
        return f;
    }
    buildHelloOpenPrompts() {
        const open = this.broker.openPrompts();
        if (!this.sealer || open.length === 0)
            return open;
        if (this.sealer.issues().length > 0) {
            try {
                this.sealer.reloadPins?.();
            }
            catch (err) {
                this.log(`e2e: failed to reload device pins from disk (${errMsg(err)})`);
            }
        }
        if ((this.sealer.issues().length > 0 && this.sealer.devices().length === 0) || this.sealer.awaitDirectory()) {
            this.log(`e2e: omitting ${open.length} openPrompt(s) from agent.hello until device directory is trusted`);
            return [];
        }
        if (this.sealer.pins().length === 0 && this.sealer.devices().length === 0)
            return open;
        const sealed = [];
        for (const prompt of open) {
            try {
                sealed.push(this.sealer.sealPromptOpen(prompt));
            }
            catch (err) {
                this.log(`e2e: refusing to emit unsealed openPrompt in agent.hello (${errMsg(err)})`);
            }
        }
        return sealed;
    }
    makeHello() {
        const { mode, cwd, sessionFile, sessionName } = this.info;
        const gentle = this.gentleInfo();
        const subs = this.subagents.getSnapshot();
        return {
            agentId: this.agentId,
            kind: "pi",
            instance: this.instance,
            epoch: this.epoch,
            pi: { version: detectPiVersion(), mode },
            plugin: { version: pluginVersion(), features: this.features() },
            session: { id: this.sessionId, file: sessionFile, name: this.cfg.redactContent ? null : sessionName },
            host: { hostname: os.hostname(), user: safeUser(), pid: process.pid, os: process.platform },
            launcher: this.resolvedLauncher(),
            herdr: herdrHello(this.env.herdr),
            gentle: gentle ? { version: gentle.version, mode: gentle.mode } : null,
            transport: this.conn?.transportName ?? "ws",
            redacted: this.cfg.redactContent,
            cwd,
            spawnId: this.env.spawnId ?? spawnIdFlag(this.pi),
            git: this.git ?? { branch: null, dirty: false },
            model: this.model,
            thinking: this.thinking,
            status: this.statuses.current,
            ...(this.lastError && !this.cfg.redactContent ? { lastError: this.lastError } : {}),
            caps: this.sealer?.caps ?? [],
            openPrompts: this.buildHelloOpenPrompts(),
            todos: this.currentTodos.length > 0 ? { tasks: this.cfg.redactContent ? redactTodoTasks(this.currentTodos) : this.currentTodos } : null,
            subagents: subs.length > 0 ? subs.slice(-20) : undefined,
        };
    }
    refreshGit() {
        if (this.gitInFlight)
            return this.gitInFlight;
        const cwd = this.info.cwd;
        const prev = this.git;
        const run = (async () => {
            const next = await readGitHeadAndDirty(cwd, true);
            if (this.disposed)
                return;
            this.git = next;
            const changed = prev !== null &&
                (prev.branch !== (next?.branch ?? null) || prev.dirty !== (next?.dirty ?? false));
            if (changed && this.conn?.connected) {
                this.conn.sendDirect("agent.hello", this.makeHello());
            }
        })().finally(() => {
            if (this.gitInFlight === run)
                this.gitInFlight = null;
        });
        this.gitInFlight = run;
        return run;
    }
    // ---------- dialogs helpers used by gate / rp_ask_user ----------
    askSelect(title, options) {
        const ctx = this.lastCtx;
        if (this.info.hasUI && this.mirror.dialogs)
            return ctx.ui.select(title, options);
        if (this.info.hasUI)
            return this.broker.race({ kind: "select", title, options }, (signal) => ctx.ui.select(title, options, { signal }));
        return this.broker.race({ kind: "select", title, options }, null);
    }
    askInput(title, placeholder) {
        const ctx = this.lastCtx;
        if (this.info.hasUI && this.mirror.dialogs)
            return ctx.ui.input(title, placeholder);
        if (this.info.hasUI)
            return this.broker.race({ kind: "input", title, placeholder }, (signal) => ctx.ui.input(title, placeholder, { signal }));
        return this.broker.race({ kind: "input", title, placeholder }, null);
    }
    maybeRegisterAskUser() {
        try {
            if (!shouldRegisterAskUser(toolNames(this.pi)))
                return;
            this.pi.registerTool(askUserToolDefinition(() => (this.disposed ? null : { askSelect: (t, o) => this.askSelect(t, o), askInput: (t, p) => this.askInput(t, p) })));
            this.askUserRegistered = true;
        }
        catch (e) {
            this.log(`rp_ask_user not registered: ${errMsg(e)}`);
        }
    }
    gateMode() {
        const gentle = this.hasGentleTools() || this.statuses.sawGentleStatus;
        return effectiveMode(this.cfg.gate.mode, gentle);
    }
    safeIdle() {
        try {
            return this.lastCtx.isIdle();
        }
        catch {
            return true;
        }
    }
    toolInfo(name) {
        this.syncToolsCache();
        return this.cachedToolMap?.get(name);
    }
    adaptersAllowed() {
        const v = this.cachedGentleVer();
        if (v === null)
            return true; // shape guards in each adapter protect us
        if (!gentleVersionSupported(v)) {
            warnOnce(this.lastCtx, "gentle-range", `RP: gentle-pi ${v} fuera del rango probado (${gentleRangeLabel()}); las preguntas de ask_user_* se notificarán como "esperando en la terminal".`);
            return false;
        }
        return true;
    }
    // ---------- interactive delivery wiring ----------
    interactiveDeps() {
        return {
            ctx: () => this.lastCtx,
            stdin: () => terminalStdin(),
            dialogOpen: () => this.dialogDepth > 0,
            waitNoDialog: (maxMs) => new Promise((resolve) => {
                if (this.dialogDepth === 0)
                    return resolve(true);
                const t = setTimeout(() => {
                    const i = this.dialogWaiters.indexOf(w);
                    if (i >= 0)
                        this.dialogWaiters.splice(i, 1);
                    resolve(false);
                }, maxMs);
                t.unref?.();
                const w = {
                    resolve: (v) => {
                        clearTimeout(t);
                        resolve(v);
                    },
                };
                this.dialogWaiters.push(w);
            }),
            waitSettled: () => new Promise((resolve) => {
                if (this.safeIdle())
                    return resolve();
                let done = false;
                const finish = () => {
                    if (done)
                        return;
                    done = true;
                    clearTimeout(t);
                    const i = this.settledWaiters.indexOf(w);
                    if (i >= 0)
                        this.settledWaiters.splice(i, 1);
                    resolve();
                };
                const w = { resolve: finish };
                const t = setTimeout(finish, 15_000);
                t.unref?.();
                this.settledWaiters.push(w);
            }),
            expectInput: (text, ms) => new Promise((resolve) => {
                const norm = normalizeText(text);
                const timer = setTimeout(() => {
                    const i = this.inputWaiters.findIndex((w) => w.timer === timer);
                    if (i >= 0)
                        this.inputWaiters.splice(i, 1);
                    resolve(false);
                }, ms);
                timer.unref?.();
                this.inputWaiters.push({ text: norm, resolve, timer });
            }),
            statuses: () => this.statuses.snapshot(),
            enabled: () => !this.disposed && this.cfg.delivery.interactive,
        };
    }
    // ---------- connection state ----------
    onConnState(state, transport, detail) {
        try {
            const ui = this.lastCtx.ui;
            if (state === "connected") {
                this.everConnected = true;
                ui.setStatus("rp", transport === "longpoll" ? "📱~" : "📱");
            }
            else if (state === "connecting") {
                if (this.everConnected)
                    ui.setStatus("rp", "RP …");
            }
            else if (state === "stopped" && this.fatal) {
                ui.setStatus("rp", "RP ✗");
            }
        }
        catch {
            /* stale ctx */
        }
        if (detail)
            this.log(`${state}: ${detail}`);
    }
    onFatal(code, reason) {
        this.fatal = { code, reason };
        const why = code === CLOSE.INVALID_TOKEN
            ? "credenciales inválidas o revocadas; vuelve a emparejar con /rp pair"
            : code === CLOSE.INCOMPATIBLE
                ? "versión de protocolo incompatible; actualiza @j3pf/pi-rp o el relay"
                : code === 1000 && reason === "agent archived"
                    ? "sesión archivada desde el relay"
                    : "otra instancia abrió la misma sesión";
        this.notify(`RP desconectado (${code}): ${why}`, "warning");
        try {
            this.lastCtx.ui.setStatus("rp", "RP ✗");
        }
        catch {
            /* ignore */
        }
    }
    notify(msg, level = "info") {
        try {
            this.lastCtx.ui.notify(msg, level);
        }
        catch {
            /* ignore */
        }
    }
    log(m) {
        if (process.env.RP_DEBUG)
            process.stderr.write(`[rp] ${m}\n`);
    }
    // ---------- introspection for /rp status ----------
    describe() {
        return {
            agentId: this.agentId,
            instance: this.instance,
            epoch: this.epoch,
            connected: this.conn.connected,
            state: this.conn.state,
            transport: this.conn.transportName,
            queued: this.conn.queued,
            openPrompts: this.broker.openCount,
            launcher: this.resolvedLauncher(),
            hostUi: this.hostUi(),
            herdr: this.env.herdr,
            gentle: this.gentleInfo(),
            features: this.features(),
            gateMode: this.gateMode(),
            fatal: this.fatal,
            preview: preview(this.sessionId),
        };
    }
}
export function toolDetail(name, args) {
    if (!args || typeof args !== "object")
        return "";
    if (name === "subagent_run") {
        const agent = typeof args.agent === "string" ? args.agent : "";
        const label = typeof args.label === "string"
            ? args.label
            : typeof args.task === "string"
                ? args.task
                : "";
        const desc = agent && label ? `${agent}: ${label}` : agent || label;
        return desc ? `: ${preview(desc, 60)}` : "";
    }
    if (name === "intercom") {
        const action = typeof args.action === "string" ? args.action : "";
        const to = typeof args.to === "string" ? args.to : "";
        const desc = action && to ? `${action} → ${to}` : action || to;
        return desc ? `: ${preview(desc, 60)}` : "";
    }
    if (name === "orchestrator_send_message") {
        const to = typeof args.recipient_session_id === "string" ? args.recipient_session_id : "";
        return to ? `: → ${preview(to, 60)}` : "";
    }
    const v = typeof args.command === "string"
        ? args.command
        : typeof args.path === "string"
            ? args.path
            : typeof args.query === "string"
                ? args.query
                : typeof args.pattern === "string"
                    ? args.pattern
                    : typeof args.message === "string"
                        ? args.message
                        : "";
    return v ? `: ${preview(v, 60)}` : "";
}
function spawnIdFlag(pi) {
    try {
        const v = pi.getFlag("rp-spawn-id");
        return typeof v === "string" && v ? v : null;
    }
    catch {
        return null;
    }
}
