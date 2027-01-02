// rp-host ⇄ relay: wss://<relay>/ws/host (PROTOCOLO §9).
import os from "node:os";
import WebSocket from "ws";
import { CLOSE, MAX_FRAME_BYTES, envelope, parseEnvelope } from "../shared/protocol.js";
import { WsKeepalive, createRelayWebSocket, isFatalCloseCode, toWsUrl } from "../shared/http.js";
import { backoffDelay, errMsg } from "../shared/util.js";
import { HostError, listDirs, validateSessionId } from "./validate.js";
import { exportHostFile } from "./file-export.js";
import { listHostFiles, readHostFile } from "./files.js";
import { disposeGentleServerHolds, handleHostGentleBots, handleHostGentleSessions } from "./gentle-shell-server.js";
import { handleHostAgyArtifacts, handleHostAgyCatalog } from "./agy-catalog.js";
import { queryHostMemory } from "./memory.js";
import { createWorkspaceDiscoverer } from "./workspaces.js";
import { cleanupHostWorktree, gitDiff, gitDiscard } from "./git.js";
import { sendHostTerminalInput, snapshotHostTerminal } from "./terminal.js";
import { handleTunnelHttpRequest } from "./tunnel.js";
const MAX_CONCURRENT_RPCS = 4;
const MAX_QUEUED_RPCS = 32;
const STABILITY_WINDOW_MS = 5_000;
const QUOTA_HEARTBEAT_MS = 30 * 60 * 1000;
const QUOTA_HELLO_FRESH_MS = 60_000;
const TUNNEL_WS_HIGH_WATER_BYTES = 1 * 1024 * 1024;
const TUNNEL_BACKPRESSURE_POLL_MS = 15;
const TUNNEL_BACKPRESSURE_MAX_WAIT_MS = 5_000;
const STOP_TERMINATE_FALLBACK_MS = 500;
export function quotaSemanticSignature(quotas) {
    return JSON.stringify(quotas.map((q) => ({
        family: q.family,
        label: q.label,
        plan: q.plan ?? null,
        ok: q.ok,
        notConfigured: q.notConfigured ?? false,
        error: q.error ?? null,
        primaryWindowId: q.primaryWindowId ?? null,
        recommended: q.recommended ?? false,
        recommendedReason: q.recommendedReason ?? null,
        resetCredits: q.resetCredits ?? null,
        incident: q.incident ?? null,
        provenance: q.provenance ?? null,
        spend: q.spend ? { used: q.spend.used, limit: q.spend.limit ?? null, currency: q.spend.currency ?? null } : null,
        windows: (q.windows ?? []).map((w) => ({
            id: w.id,
            label: w.label ?? null,
            usedPercent: Math.round(w.usedPercent * 10) / 10,
            remainingPercent: Math.round(w.remainingPercent * 10) / 10,
            resetsAt: w.resetsAt ?? null,
            note: w.note ?? null,
            sparkline: w.sparkline ?? null,
            burnPctPerHour: w.burnPctPerHour ?? null,
            paceStatus: w.paceStatus ?? null,
            runsOutInSec: w.runsOutInSec ?? null,
            unlimited: w.unlimited === true,
        })),
    })));
}
export class HostConnection {
    o;
    ws = null;
    connAbort = null;
    started = false;
    connecting = false;
    stopped = false;
    attempt = 0;
    restartAttempt = 0;
    timer = null;
    stabilityTimer = null;
    /** The relay pings every 25 s; client pings only after 40 s of silence, watchdog terminates at 70 s. */
    keepalive = new WsKeepalive(70_000);
    quotaTimer = null;
    discoverWorkspaces = createWorkspaceDiscoverer();
    quotaPolling = false;
    lastQuotaSignature = null;
    lastQuotaSentAt = 0;
    lastQuotaCollectedAt = 0;
    inFlightRpcs = 0;
    rpcQueue = [];
    constructor(o) {
        this.o = o;
    }
    log(m) {
        this.o.onLog?.(m);
    }
    start() {
        if (this.started || this.stopped)
            return;
        this.started = true;
        this.discoverWorkspaces.warm(this.o.cfg, { redactContent: !!this.o.redactContent });
        void this.connect();
    }
    clearStabilityTimer() {
        if (this.stabilityTimer) {
            clearTimeout(this.stabilityTimer);
            this.stabilityTimer = null;
        }
    }
    armStabilityTimer() {
        this.clearStabilityTimer();
        this.stabilityTimer = setTimeout(() => {
            this.stabilityTimer = null;
            this.attempt = 0;
            this.restartAttempt = 0;
        }, STABILITY_WINDOW_MS);
        this.stabilityTimer.unref?.();
    }
    resetConnAbort(createNew) {
        const prev = this.connAbort;
        this.connAbort = createNew ? new AbortController() : null;
        prev?.abort();
    }
    stop() {
        this.stopped = true;
        this.resetConnAbort(false);
        this.keepalive.stop();
        this.stopQuotaTimer();
        this.clearStabilityTimer();
        disposeGentleServerHolds();
        if (this.timer)
            clearTimeout(this.timer);
        this.timer = null;
        for (const wake of this.rpcQueue.splice(0))
            wake(false);
        const ws = this.ws;
        this.ws = null;
        if (ws) {
            try {
                ws.close(1000);
            }
            catch {
                /* ignore */
            }
            if (ws.readyState !== WebSocket.CLOSED) {
                const termTimer = setTimeout(() => {
                    try {
                        if (ws.readyState !== WebSocket.CLOSED)
                            ws.terminate();
                    }
                    catch {
                        /* ignore */
                    }
                }, STOP_TERMINATE_FALLBACK_MS);
                termTimer.unref?.();
                ws.once("close", () => clearTimeout(termTimer));
            }
        }
    }
    computeRestartDelay() {
        const rnd = this.o.random ?? Math.random;
        const baseJitter = 250 + rnd() * 1250; // 250–1500ms
        const factor = 2 ** Math.min(this.restartAttempt++, 5);
        return Math.min(30_000, Math.round(baseJitter * factor));
    }
    scheduleReconnect(code, reason = "") {
        if (this.stopped)
            return;
        if (isFatalCloseCode(code)) {
            this.log(`relay closed the connection with ${code}; not reconnecting`);
            this.stopped = true;
            this.o.onFatal?.(code ?? 4401, reason || `relay closed with fatal code ${code}`);
            return;
        }
        let delay;
        if (code === CLOSE.SERVICE_RESTART) {
            delay = this.computeRestartDelay();
        }
        else {
            this.restartAttempt = 0;
            delay = (this.o.backoff ?? backoffDelay)(this.attempt++);
        }
        this.log(`reconnecting in ${delay}ms (close=${code ?? "none"})`);
        if (this.timer)
            clearTimeout(this.timer);
        this.timer = setTimeout(() => void this.connect(), delay);
        this.timer.unref?.();
    }
    async connect() {
        if (this.stopped || this.connecting || this.ws)
            return;
        this.connecting = true;
        let ws;
        try {
            ws = await createRelayWebSocket(toWsUrl(this.o.relayUrl, "/ws/host"), this.o.token, {
                keepalive: this.keepalive,
                isCancelled: () => this.stopped,
                isStale: (sock) => this.ws !== sock,
            });
        }
        catch (e) {
            this.connecting = false;
            if (this.stopped)
                return;
            this.log(`ws connect failed: ${errMsg(e)}`);
            this.scheduleReconnect();
            return;
        }
        this.connecting = false;
        if (!ws || this.stopped) {
            if (ws) {
                ws.on("error", () => { });
                try {
                    ws.terminate();
                }
                catch {
                    /* ignore */
                }
            }
            return;
        }
        this.ws = ws;
        this.resetConnAbort(true);
        let lastWsError = null;
        ws.on("open", () => {
            if (this.stopped || this.ws !== ws) {
                try {
                    ws.terminate();
                }
                catch {
                    /* ignore */
                }
                return;
            }
            lastWsError = null;
            this.armStabilityTimer();
            this.startQuotaTimer();
            void this.hello(ws).catch((e) => this.log(`hello failed: ${errMsg(e)}`));
        });
        ws.on("message", (data) => {
            if (this.stopped || this.ws !== ws)
                return;
            const env = parseEnvelope(data.toString("utf8"));
            if (env)
                void this.handle(env, ws);
        });
        ws.on("error", (err) => {
            lastWsError = errMsg(err);
            if (!this.stopped && this.ws === ws) {
                this.log(`ws error: ${lastWsError}`);
            }
        });
        ws.on("unexpected-response", (_req, res) => {
            res.resume();
            if (res.statusCode === 401 || res.statusCode === 403) {
                this.log(`relay rejected auth with http ${res.statusCode}; not reconnecting`);
                this.stopped = true;
                this.o.onFatal?.(res.statusCode, `relay rejected auth with http ${res.statusCode}`);
            }
            else {
                this.log(`relay rejected upgrade with http ${res.statusCode ?? "unknown"}`);
            }
            try {
                ws.terminate();
            }
            catch {
                /* ignore */
            }
        });
        ws.on("close", (code, reasonBuf) => {
            this.keepalive.stop();
            this.stopQuotaTimer();
            this.clearStabilityTimer();
            if (this.ws !== ws)
                return;
            this.ws = null;
            this.resetConnAbort(false);
            for (const wake of this.rpcQueue.splice(0))
                wake(false);
            const reason = Buffer.isBuffer(reasonBuf) ? reasonBuf.toString("utf8").trim() : String(reasonBuf ?? "").trim();
            const details = [reason ? `reason=${reason}` : "", lastWsError ? `error=${lastWsError}` : ""].filter(Boolean).join(", ");
            this.log(`ws closed (code=${code}${details ? `, ${details}` : ""})`);
            this.scheduleReconnect(code, reason);
        });
    }
    sendEnv(e) {
        if (this.ws?.readyState !== WebSocket.OPEN)
            return false;
        const payload = JSON.stringify(e);
        const bytes = Buffer.byteLength(payload, "utf8");
        if (bytes > MAX_FRAME_BYTES) {
            this.log(`dropping oversized host frame ${e.t} (${bytes} bytes > MAX_FRAME_BYTES ${MAX_FRAME_BYTES})`);
            return false;
        }
        try {
            this.ws.send(payload);
            this.keepalive.markActivity();
            return true;
        }
        catch {
            /* ignore transient send error */
            return false;
        }
    }
    async waitForSocketDrain(ws) {
        const deadline = Date.now() + TUNNEL_BACKPRESSURE_MAX_WAIT_MS;
        while (!this.stopped && this.ws === ws && ws.readyState === WebSocket.OPEN) {
            if (ws.bufferedAmount <= TUNNEL_WS_HIGH_WATER_BYTES)
                return true;
            if (Date.now() >= deadline)
                return false;
            await new Promise((r) => {
                const t = setTimeout(r, TUNNEL_BACKPRESSURE_POLL_MS);
                t.unref?.();
            });
        }
        return false;
    }
    startQuotaTimer() {
        this.stopQuotaTimer();
        const sec = this.o.cfg.quotaIntervalSec;
        if (!this.o.cfg.quotaEnabled || !sec || sec <= 0)
            return;
        this.quotaTimer = setInterval(() => void this.pollQuotas(), sec * 1000);
        this.quotaTimer.unref?.();
    }
    stopQuotaTimer() {
        if (this.quotaTimer) {
            clearInterval(this.quotaTimer);
            this.quotaTimer = null;
        }
    }
    async pollQuotas() {
        if (this.stopped || !this.ws || this.ws.readyState !== WebSocket.OPEN || this.quotaPolling)
            return;
        const ws = this.ws;
        this.quotaPolling = true;
        try {
            const quotas = await this.o.manager.collectQuotas();
            if (!this.stopped && this.ws === ws && ws.readyState === WebSocket.OPEN && quotas) {
                const now = (this.o.now ?? Date.now)();
                if (this.o.manager.wasLastQuotaCollectFresh?.() !== false) {
                    this.lastQuotaCollectedAt = now;
                }
                const sig = quotaSemanticSignature(quotas);
                const changed = sig !== this.lastQuotaSignature;
                const heartbeatDue = this.lastQuotaSentAt === 0 || now - this.lastQuotaSentAt >= QUOTA_HEARTBEAT_MS;
                if (changed || heartbeatDue) {
                    this.lastQuotaSignature = sig;
                    this.lastQuotaSentAt = now;
                    const body = { quotas };
                    this.sendEnv(envelope("host.quotas", body));
                }
            }
        }
        catch (e) {
            this.log(`error polling quotas: ${errMsg(e)}`);
        }
        finally {
            this.quotaPolling = false;
        }
    }
    async hello(ws) {
        const rep = await this.o.manager.detect(true);
        const def = await this.o.manager.defaultBackend();
        if (this.stopped || (ws && this.ws !== ws))
            return;
        const now = (this.o.now ?? Date.now)();
        const body = {
            machineId: this.o.machineId,
            hostname: os.hostname(),
            roots: this.o.cfg.roots,
            backends: { herdr: rep.herdr, rex: rep.rex, tmux: rep.tmux, wt: rep.wt, console: rep.console, acp: rep.acp },
            ...(def ? { defaultBackend: def } : {}),
            launchers: Object.keys(this.o.cfg.launchers),
            defaultLauncher: this.o.cfg.defaultLauncher,
        };
        const quotas = this.o.manager.getLastQuotas?.() ?? null;
        const hasCachedQuotas = !!(quotas && quotas.length > 0);
        if (hasCachedQuotas) {
            body.quotas = quotas;
            this.lastQuotaSignature = quotaSemanticSignature(quotas);
            this.lastQuotaSentAt = now;
        }
        this.sendEnv(envelope("host.hello", body));
        const cacheFresh = hasCachedQuotas && this.lastQuotaCollectedAt > 0 && now - this.lastQuotaCollectedAt < QUOTA_HELLO_FRESH_MS;
        if (!cacheFresh) {
            void this.pollQuotas();
        }
    }
    async acquireRpcSlot() {
        if (this.stopped)
            return false;
        const maxConcurrent = Math.max(1, this.o.maxConcurrentRpcs ?? MAX_CONCURRENT_RPCS);
        const maxQueued = Math.max(0, this.o.maxQueuedRpcs ?? MAX_QUEUED_RPCS);
        if (this.inFlightRpcs < maxConcurrent) {
            this.inFlightRpcs++;
            return true;
        }
        if (this.rpcQueue.length >= maxQueued) {
            return false;
        }
        return new Promise((resolve) => {
            this.rpcQueue.push(resolve);
        });
    }
    releaseRpcSlot() {
        const next = this.rpcQueue.shift();
        if (next) {
            if (this.stopped) {
                this.inFlightRpcs = Math.max(0, this.inFlightRpcs - 1);
                next(false);
                return;
            }
            next(true);
            return;
        }
        this.inFlightRpcs = Math.max(0, this.inFlightRpcs - 1);
    }
    /** Handle one relay request; always answers with `re` = request id. */
    async handle(env, ws = this.ws) {
        const d = env.d ?? {};
        const reply = (t, body) => {
            if (this.stopped || this.ws !== ws)
                return;
            this.sendEnv(envelope(t, body, { re: env.id }));
        };
        if (env.t === "error") {
            this.log(`relay error: ${d.code} ${d.message}`);
            return;
        }
        const acquired = await this.acquireRpcSlot();
        if (!acquired) {
            if (this.stopped || this.ws !== ws)
                return;
            this.log(`${env.t} rejected: too many concurrent host requests`);
            reply("error", { code: "internal", message: "too many concurrent host requests" });
            return;
        }
        try {
            if (this.stopped || this.ws !== ws)
                return;
            if (d.machineId && d.machineId !== this.o.machineId)
                throw new HostError("bad_request", "machineId mismatch");
            switch (env.t) {
                case "host.list_dirs": {
                    const listing = listDirs(this.o.cfg, String(d.path ?? ""));
                    const workspaces = await this.discoverWorkspaces(this.o.cfg, {
                        redactContent: !!this.o.redactContent,
                    });
                    return reply("host.dirs", workspaces.length > 0 ? { ...listing, workspaces } : listing);
                }
                case "host.git_diff": {
                    const res = await gitDiff(this.o.cfg, String(d.cwd ?? ""), typeof d.path === "string" ? d.path : undefined, { redactContent: !!this.o.redactContent });
                    return reply("host.git_diff.result", res);
                }
                case "host.git_discard": {
                    const res = await gitDiscard(this.o.cfg, String(d.cwd ?? ""), String(d.path ?? ""), {
                        redactContent: !!this.o.redactContent,
                    });
                    return reply("host.git_discard.result", res);
                }
                case "host.file_export": {
                    const exporter = this.o.fileExporter ?? exportHostFile;
                    const res = await exporter({
                        relayUrl: this.o.relayUrl,
                        token: this.o.token,
                        cfg: this.o.cfg,
                        cwd: String(d.cwd ?? ""),
                        path: String(d.path ?? ""),
                        redactContent: !!this.o.redactContent,
                    });
                    return reply("host.file_export.result", res);
                }
                case "host.files.list": {
                    const res = await listHostFiles(this.o.cfg, String(d.cwd ?? ""), {
                        query: typeof d.query === "string" ? d.query : undefined,
                        limit: typeof d.limit === "number" ? d.limit : undefined,
                        redactContent: !!this.o.redactContent,
                    });
                    return reply("host.files.list.result", res);
                }
                case "host.file.read": {
                    const res = readHostFile(this.o.cfg, String(d.cwd ?? ""), String(d.path ?? ""), {
                        maxBytes: typeof d.maxBytes === "number" ? d.maxBytes : undefined,
                        redactContent: !!this.o.redactContent,
                    });
                    return reply("host.file.read.result", res);
                }
                case "host.memory.query": {
                    const res = await queryHostMemory(this.o.cfg, {
                        cwd: typeof d.cwd === "string" ? d.cwd : undefined,
                        project: typeof d.project === "string" ? d.project : undefined,
                        allProjects: d.allProjects === true,
                        query: typeof d.query === "string" ? d.query : undefined,
                        limit: typeof d.limit === "number" ? d.limit : undefined,
                    }, { redactContent: !!this.o.redactContent });
                    return reply("host.memory.result", res);
                }
                case "host.term.snapshot": {
                    const res = await snapshotHostTerminal({
                        paneId: String(d.paneId ?? ""),
                        backend: typeof d.backend === "string" ? d.backend : undefined,
                        lines: typeof d.lines === "number" ? d.lines : undefined,
                        ifNoneMatch: typeof d.ifNoneMatch === "string" ? d.ifNoneMatch : undefined,
                    }, {
                        redactContent: !!this.o.redactContent,
                        manager: this.o.manager,
                        resolvePane: this.o.resolveTerminalPane,
                        resolveAdapter: this.o.resolveTerminalAdapter,
                    });
                    return reply("host.term.snapshot.result", res);
                }
                case "host.term.input": {
                    const res = await sendHostTerminalInput({
                        paneId: String(d.paneId ?? ""),
                        backend: typeof d.backend === "string" ? d.backend : undefined,
                        text: typeof d.text === "string" ? d.text : undefined,
                        keys: Array.isArray(d.keys) ? d.keys.map(String) : undefined,
                    }, {
                        redactContent: !!this.o.redactContent,
                        manager: this.o.manager,
                        resolvePane: this.o.resolveTerminalPane,
                        resolveAdapter: this.o.resolveTerminalAdapter,
                    });
                    return reply("host.term.input.result", res);
                }
                case "host.tunnel.http.req": {
                    const signal = this.connAbort?.signal;
                    let queuedChunks = [];
                    const res = await handleTunnelHttpRequest({
                        port: Number(d.port),
                        method: String(d.method ?? "GET"),
                        path: String(d.path ?? "/"),
                        headers: d.headers && typeof d.headers === "object" ? d.headers : {},
                        bodyBase64: typeof d.bodyBase64 === "string" ? d.bodyBase64 : undefined,
                    }, {
                        redactContent: !!this.o.redactContent,
                        allowedPorts: () => this.o.getActiveDevPorts?.() ?? new Set(),
                        onChunks: (chunks) => {
                            queuedChunks = chunks;
                        },
                        signal,
                    });
                    if (signal?.aborted || this.stopped || this.ws !== ws)
                        return;
                    reply("host.tunnel.http.res", res);
                    for (const chunk of queuedChunks) {
                        if (this.stopped || !ws || this.ws !== ws || ws.readyState !== WebSocket.OPEN)
                            break;
                        if (ws.bufferedAmount > TUNNEL_WS_HIGH_WATER_BYTES) {
                            const drained = await this.waitForSocketDrain(ws);
                            if (!drained) {
                                this.log(`aborting tunnel stream ${chunk.streamId}: websocket backpressure timeout`);
                                break;
                            }
                        }
                        if (this.stopped || this.ws !== ws)
                            break;
                        if (!this.sendEnv(envelope("host.tunnel.http.chunk", chunk)))
                            break;
                    }
                    return;
                }
                case "host.herdr_layout":
                    return reply("host.herdr_layout.result", await this.o.manager.herdrLayout());
                case "host.spawn": {
                    const wt = d.worktree && typeof d.worktree === "object" && typeof d.worktree.branch === "string"
                        ? {
                            branch: d.worktree.branch,
                            ...(typeof d.worktree.baseRef === "string" && d.worktree.baseRef.trim()
                                ? { baseRef: d.worktree.baseRef.trim() }
                                : {}),
                        }
                        : undefined;
                    const rec = await this.o.manager.spawn({
                        cwd: String(d.cwd ?? ""),
                        name: typeof d.name === "string" ? d.name : undefined,
                        launcher: typeof d.launcher === "string" ? d.launcher : undefined,
                        backend: ["herdr", "rex", "tmux", "wt", "console", "acp"].includes(d.backend) ? d.backend : undefined,
                        herdrTarget: parseTarget(d.herdrTarget),
                        sessionId: typeof d.sessionId === "string" && d.sessionId.trim() ? d.sessionId.trim() : undefined,
                        ...(d.continueLast === true ? { continueLast: true } : {}),
                        ...(wt ? { worktree: wt } : {}),
                        ...(typeof d.model === "string" && d.model.trim() ? { model: d.model.trim() } : {}),
                        ...(typeof d.effort === "string" && d.effort.trim() ? { effort: d.effort.trim() } : {}),
                        ...(typeof d.mode === "string" && d.mode.trim() ? { mode: d.mode.trim() } : {}),
                        ...(d.sandbox === true ? { sandbox: true } : {}),
                        ...(typeof d.agent === "string" && d.agent.trim() ? { agent: d.agent.trim() } : {}),
                        ...(Array.isArray(d.addDirs)
                            ? { addDirs: d.addDirs.filter((x) => typeof x === "string" && x.trim().length > 0) }
                            : {}),
                        ...(typeof d.resumeConversationId === "string" && d.resumeConversationId.trim()
                            ? { resumeConversationId: d.resumeConversationId.trim() }
                            : {}),
                    });
                    return reply("host.spawned", {
                        spawnId: rec.spawnId,
                        backend: rec.backend,
                        herdr: rec.herdr?.paneId ? { workspaceId: rec.herdr.workspaceId ?? "", paneId: rec.herdr.paneId } : null,
                        tmuxSession: rec.tmuxSession,
                        ...(rec.rex ? { rex: rec.rex } : {}),
                        ...(rec.worktreePath ? { worktreePath: rec.worktreePath, worktreeBranch: rec.worktreeBranch ?? null } : {}),
                    });
                }
                case "host.kill":
                    await this.o.manager.kill(d.spawnId);
                    return reply("ack", {});
                case "host.herdr_close":
                    return reply("host.herdr_closed", await this.o.manager.herdrClose(d.paneId));
                case "host.worktree.remove": {
                    const res = await cleanupHostWorktree(this.o.cfg, String(d.path ?? ""), {
                        force: d.force === true,
                        redactContent: !!this.o.redactContent,
                    });
                    return reply("host.worktree.remove.result", res);
                }
                case "host.gentle_sessions": {
                    const res = await handleHostGentleSessions(d, {
                        cfg: this.o.cfg,
                        redactContent: !!this.o.redactContent,
                    });
                    return reply("host.gentle_sessions.result", res);
                }
                case "host.gentle_bots": {
                    const res = await handleHostGentleBots(d, {
                        cfg: this.o.cfg,
                        redactContent: !!this.o.redactContent,
                    });
                    return reply("host.gentle_bots.result", res);
                }
                case "host.agy_catalog": {
                    const res = await handleHostAgyCatalog({ refresh: d.refresh === true }, { redactContent: !!this.o.redactContent });
                    return reply("host.agy_catalog.result", res);
                }
                case "host.agy_artifacts": {
                    const res = handleHostAgyArtifacts(d, {
                        cfg: this.o.cfg,
                        redactContent: !!this.o.redactContent,
                    });
                    return reply("host.agy_artifacts.result", res);
                }
                default:
                    return;
            }
        }
        catch (e) {
            const code = e instanceof HostError ? e.code : "internal";
            this.log(`${env.t} failed: ${errMsg(e)}`);
            reply("error", { code, message: errMsg(e) });
        }
        finally {
            this.releaseRpcSlot();
        }
    }
}
export function parseTarget(t) {
    if (!t || typeof t !== "object")
        return undefined;
    if (t.type === "workspace")
        return { type: "workspace" };
    if (t.type === "tab" && typeof t.workspaceId === "string" && t.workspaceId) {
        return { type: "tab", workspaceId: validateSessionId(t.workspaceId) };
    }
    if (t.type === "split" && typeof t.paneId === "string" && t.paneId) {
        return {
            type: "split",
            paneId: validateSessionId(t.paneId),
            direction: t.direction === "down" ? "down" : "right",
        };
    }
    throw new HostError("bad_request", "invalid herdrTarget");
}
