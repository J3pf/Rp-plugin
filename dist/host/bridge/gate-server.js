// Authenticated Unix-socket / Windows named-pipe PreToolUse gate IPC server for agy.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { SAFE_CONV_ID_RE, errMsg } from "../../shared/util.js";
import { validatePaneId } from "../validate.js";
import { AGY_GATE_SOCKET_TIMEOUT_MS, GATE_MAX_LINE_BYTES, canonicalOverwriteJson, probeUnixSocketAlive, signGatePayload, verifyGateSignature, } from "./agy-hooks.js";
const GATE_MAX_CONNECTIONS = 64;
const GATE_BIND_RETRY_DELAYS_MS = [150, 300, 600, 1_200, 2_000];
export class AgyGateServer {
    opts;
    _server = null;
    _ownsSocket = false;
    socketIno = null;
    clientSockets = new Set();
    retryTimer = null;
    bindAttempt = 0;
    stopped = false;
    constructor(opts) {
        this.opts = opts;
    }
    get server() {
        return this._server;
    }
    get ownsSocket() {
        return this._ownsSocket;
    }
    start() {
        this.stopped = false;
        this.bindAttempt = 0;
        this.attemptStart();
    }
    scheduleRetry(reason) {
        if (this.stopped)
            return;
        if (this.bindAttempt >= GATE_BIND_RETRY_DELAYS_MS.length) {
            this.opts.onLog?.(`${reason}; giving up after ${this.bindAttempt} retries`);
            return;
        }
        const delay = GATE_BIND_RETRY_DELAYS_MS[this.bindAttempt++];
        this.opts.onLog?.(`${reason}; retrying in ${delay}ms (attempt ${this.bindAttempt}/${GATE_BIND_RETRY_DELAYS_MS.length})`);
        if (this.retryTimer)
            clearTimeout(this.retryTimer);
        this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            this.attemptStart();
        }, delay);
        this.retryTimer.unref?.();
    }
    attemptStart() {
        if (this.stopped)
            return;
        try {
            if (process.platform !== "win32") {
                const sockDir = path.dirname(this.opts.sockPath);
                fs.mkdirSync(sockDir, { recursive: true, mode: 0o700 });
                try {
                    fs.chmodSync(sockDir, 0o700);
                }
                catch {
                    /* ignore */
                }
            }
            // Bind-first avoids the dual-startup TOCTOU race; stale sockets are only probed/unlinked on EADDRINUSE.
            this.bind(false);
        }
        catch (e) {
            this.opts.onLog?.(`failed to start gate socket: ${errMsg(e)}`);
        }
    }
    stop() {
        this.stopped = true;
        if (this.retryTimer) {
            clearTimeout(this.retryTimer);
            this.retryTimer = null;
        }
        if (this._server) {
            try {
                this._server.close();
            }
            catch {
                /* ignore */
            }
            this._server = null;
        }
        for (const socket of this.clientSockets) {
            try {
                socket.destroy();
            }
            catch {
                /* ignore */
            }
        }
        this.clientSockets.clear();
        const shouldUnlink = this._ownsSocket && this.socketIno !== null;
        const expectedIno = this.socketIno;
        this._ownsSocket = false;
        this.socketIno = null;
        if (process.platform !== "win32" && shouldUnlink) {
            try {
                const st = fs.lstatSync(this.opts.sockPath);
                if (st.isSocket() && st.ino === expectedIno) {
                    fs.unlinkSync(this.opts.sockPath);
                }
            }
            catch {
                /* ignore */
            }
        }
    }
    bind(staleCleaned) {
        if (this.stopped)
            return;
        const server = net.createServer({ allowHalfOpen: true }, (socket) => {
            this.clientSockets.add(socket);
            socket.setEncoding("utf8");
            const ac = new AbortController();
            socket.setTimeout(AGY_GATE_SOCKET_TIMEOUT_MS, () => socket.destroy());
            socket.on("close", () => {
                this.clientSockets.delete(socket);
                ac.abort();
            });
            socket.on("error", () => {
                this.clientSockets.delete(socket);
                ac.abort();
            });
            let buf = "";
            let bufBytes = 0;
            let handled = false;
            const sendResponse = (resp) => {
                if (socket.destroyed || socket.writableEnded)
                    return;
                try {
                    socket.end(JSON.stringify(resp) + "\n", () => {
                        if (!socket.destroyed && socket.readableEnded) {
                            socket.destroy();
                        }
                    });
                }
                catch {
                    try {
                        socket.destroy();
                    }
                    catch {
                        /* ignore */
                    }
                }
            };
            const dispatchLine = (raw) => {
                handled = true;
                const line = raw.trim();
                buf = "";
                bufBytes = 0;
                void this.handleRawLine(line, ac.signal)
                    .then((resp) => sendResponse(resp))
                    .catch((e) => {
                    this.opts.onLog?.(`gate request error: ${errMsg(e)}`);
                    sendResponse({ decision: "ask", reason: "RP: error interno en gate; confirmar en terminal" });
                });
            };
            socket.on("data", (chunk) => {
                if (handled)
                    return;
                const chunkBytes = Buffer.byteLength(chunk, "utf8");
                if (bufBytes + chunkBytes > GATE_MAX_LINE_BYTES) {
                    handled = true;
                    buf = "";
                    bufBytes = 0;
                    socket.destroy();
                    return;
                }
                buf += chunk;
                bufBytes += chunkBytes;
                const nl = buf.indexOf("\n");
                if (nl < 0)
                    return;
                dispatchLine(buf.slice(0, nl));
            });
            socket.on("end", () => {
                if (handled) {
                    if (socket.writableEnded && !socket.destroyed)
                        socket.destroy();
                    return;
                }
                if (buf.trim()) {
                    dispatchLine(buf);
                }
                else {
                    handled = true;
                    socket.destroy();
                }
            });
        });
        server.maxConnections = GATE_MAX_CONNECTIONS;
        server.on("error", (e) => {
            const code = e?.code;
            if (code === "EADDRINUSE" && !this.stopped && !this._ownsSocket) {
                if (this._server === server)
                    this._server = null;
                try {
                    server.close();
                }
                catch {
                    /* ignore */
                }
                if (process.platform !== "win32") {
                    void probeUnixSocketAlive(this.opts.sockPath).then((alive) => {
                        if (this.stopped)
                            return;
                        if (alive) {
                            this.scheduleRetry(`gate socket already held by another live process: ${this.opts.sockPath}`);
                            return;
                        }
                        let unlinkedStale = false;
                        try {
                            const st = fs.lstatSync(this.opts.sockPath);
                            if (st.isSocket()) {
                                fs.unlinkSync(this.opts.sockPath);
                                unlinkedStale = true;
                            }
                            else {
                                this.opts.onLog?.(`refusing to unlink non-socket path at gate socket: ${this.opts.sockPath}`);
                                return;
                            }
                        }
                        catch (unlinkErr) {
                            if (unlinkErr?.code === "ENOENT") {
                                unlinkedStale = true;
                            }
                        }
                        if (!staleCleaned && unlinkedStale) {
                            this.bind(true);
                        }
                        else {
                            this.scheduleRetry(`gate socket EADDRINUSE: ${this.opts.sockPath}`);
                        }
                    });
                    return;
                }
                this.scheduleRetry(`gate socket EADDRINUSE: ${this.opts.sockPath}`);
                return;
            }
            this.opts.onLog?.(`gate socket error: ${errMsg(e)}`);
        });
        server.listen(this.opts.sockPath, () => {
            if (this.stopped) {
                try {
                    server.close();
                }
                catch {
                    /* ignore */
                }
                return;
            }
            this._ownsSocket = true;
            if (process.platform !== "win32") {
                try {
                    fs.chmodSync(this.opts.sockPath, 0o600);
                }
                catch {
                    /* ignore */
                }
                try {
                    this.socketIno = fs.lstatSync(this.opts.sockPath).ino;
                }
                catch {
                    this.socketIno = null;
                }
            }
        });
        server.unref?.();
        this._server = server;
    }
    signResponse(resp, nonce) {
        const parts = resp.overwrite
            ? ["res", resp.decision, resp.reason ?? "", canonicalOverwriteJson(resp.overwrite), nonce]
            : ["res", resp.decision, resp.reason ?? "", nonce];
        const sig = signGatePayload(this.opts.token, parts);
        return sig ? { ...resp, sig } : resp;
    }
    async handleRawLine(rawLine, signal) {
        let req;
        try {
            req = JSON.parse(rawLine);
        }
        catch {
            return { decision: "ask", reason: "RP: solicitud de autorización inválida (JSON malformado)" };
        }
        const nonce = typeof req?.nonce === "string" ? req.nonce : "";
        const conversationId = typeof req?.conversationId === "string" ? req.conversationId : "";
        const rawPaneId = typeof req?.paneId === "string" ? req.paneId : "";
        if (req?.hookEvent === "Stop" || req?.hookEvent === "SessionStart") {
            const termReason = typeof req.terminationReason === "string" && req.terminationReason ? req.terminationReason : "";
            const errStr = typeof req.error === "string" && req.error ? req.error : "";
            const detail = termReason || errStr;
            const idleFlag = req.fullyIdle === true ? "1" : "0";
            if (!conversationId ||
                !SAFE_CONV_ID_RE.test(conversationId) ||
                !verifyGateSignature(this.opts.token, ["ev", req.hookEvent, conversationId, rawPaneId, idleFlag, detail, nonce], req?.sig)) {
                return { decision: "ask", reason: "RP: evento de ciclo de vida no autenticado" };
            }
            let paneId = "";
            if (rawPaneId) {
                try {
                    paneId = validatePaneId(rawPaneId);
                }
                catch {
                    paneId = "";
                }
            }
            this.opts.onLifecycleEvent?.({
                hookEvent: req.hookEvent,
                conversationId,
                paneId,
                ...(typeof req.fullyIdle === "boolean" ? { fullyIdle: req.fullyIdle } : {}),
                ...(typeof req.terminationReason === "string" ? { terminationReason: req.terminationReason } : {}),
                ...(typeof req.error === "string" ? { error: req.error } : {}),
            });
            return this.signResponse({ decision: "allow" }, nonce);
        }
        const command = typeof req?.command === "string" ? req.command : "";
        const toolName = typeof req?.toolName === "string" && req.toolName.trim() ? req.toolName.trim().slice(0, 64) : undefined;
        const hasAgent = req?.agent !== undefined;
        if (hasAgent && req.agent !== "agy" && req.agent !== "claude") {
            return { decision: "ask", reason: "RP: solicitud de gate no autenticada; confirmar en terminal" };
        }
        const agent = hasAgent ? req.agent : undefined;
        const sigParts = agent
            ? ["req", conversationId, rawPaneId, command, nonce, agent]
            : ["req", conversationId, rawPaneId, command, nonce];
        if (!verifyGateSignature(this.opts.token, sigParts, req?.sig)) {
            return { decision: "ask", reason: "RP: solicitud de gate no autenticada; confirmar en terminal" };
        }
        let paneId = "";
        if (rawPaneId) {
            try {
                paneId = validatePaneId(rawPaneId);
            }
            catch {
                paneId = "";
            }
        }
        if (!conversationId || !SAFE_CONV_ID_RE.test(conversationId) || !command) {
            return this.signResponse({ decision: "ask", reason: "RP: solicitud de autorización incompleta" }, nonce);
        }
        try {
            const decision = await this.opts.onRequest({
                conversationId,
                paneId,
                command,
                ...(toolName ? { toolName } : {}),
                danger: req.danger,
                workspacePaths: req.workspacePaths,
                transcriptPath: req.transcriptPath,
                ...(agent ? { agent } : {}),
                nonce,
            }, signal);
            return this.signResponse(decision, nonce);
        }
        catch (e) {
            return this.signResponse({ decision: "ask", reason: `RP: error procesando autorización (${errMsg(e)}); confirmar en terminal` }, nonce);
        }
    }
}
