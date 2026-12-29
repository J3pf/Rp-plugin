// JSONL stdio bridge to local `gentle-shell-server` daemon for session hibernation wake/close and Private Bots.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { HostError, resolveWithinRoots } from "./validate.js";
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_HOLD_TTL_MS = 120_000;
const MAX_ACTIVE_HOLDS = 4;
const MAX_LINE_BYTES = 1024 * 1024;
const CLOSE_KILL_ESCALATION_MS = 350;
const HANDSHAKE_HELLO_WAIT_MS = 20;
const HANDSHAKE_UNSOLICITED_SESSIONS_WAIT_MS = 10;
const SAVED_ID_RE = /^[0-9a-f]{16}$/;
const DAILY_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
/** Error returned by `gentle-shell-server` via `{ type: "error" | "refused" }` frames (non-HostError so callers can redact/format). */
export class GentleServerProtocolError extends Error {
    constructor(message) {
        super(message);
        this.name = "GentleServerProtocolError";
    }
}
const activeHolds = new Map();
let holdGeneration = 0;
function releaseHold(sessionId, expected) {
    const existing = activeHolds.get(sessionId);
    if (!existing || (expected && existing !== expected))
        return;
    activeHolds.delete(sessionId);
    clearTimeout(existing.timer);
    existing.close();
}
/** Closes any active TTL-bounded `gentle-shell-server` hold sessions (called on host shutdown). */
export function disposeGentleServerHolds() {
    holdGeneration += 1;
    for (const sessionId of [...activeHolds.keys()]) {
        releaseHold(sessionId);
    }
}
function resolveBinary(override) {
    const fromOpt = override?.trim();
    if (fromOpt)
        return fromOpt;
    const fromEnv = process.env.RP_GENTLE_SHELL_SERVER_BIN?.trim();
    if (fromEnv)
        return fromEnv;
    return "gentle-shell-server";
}
function validateSessionId(raw) {
    const s = typeof raw === "string" ? raw.trim() : "";
    if (!s || s.length > 256 || /[\r\n\0]/.test(s)) {
        throw new HostError("bad_request", "invalid gentle-shell sessionId");
    }
    return s;
}
function validateSavedId(raw, field) {
    const s = typeof raw === "string" ? raw.trim() : "";
    if (!SAVED_ID_RE.test(s)) {
        throw new HostError("bad_request", `invalid ${field} (expected 16-char lowercase hex)`);
    }
    return s;
}
function isUnavailableErr(err) {
    const code = err?.code;
    const msg = err instanceof Error ? err.message : String(err ?? "");
    return (code === "ENOENT" ||
        code === "ECONNREFUSED" ||
        /ENOENT|not found|not running|no such file|connection refused/i.test(msg));
}
function validateSubagentId(raw) {
    if (raw === undefined || raw === null || raw === "")
        return undefined;
    const s = typeof raw === "string" ? raw.trim() : "";
    if (!s || s.length > 128 || /[\r\n\0]/.test(s)) {
        throw new HostError("bad_request", "invalid gentle-shell subagentId");
    }
    return s;
}
function validateCloseAsleepSeconds(raw) {
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > 604_800) {
        throw new HostError("bad_request", "invalid close_asleep seconds (expected integer 0..=604800)");
    }
    return raw;
}
function extractCapabilities(hello) {
    if (!hello || typeof hello !== "object")
        return undefined;
    const capsSrc = hello.capabilities && typeof hello.capabilities === "object" && !Array.isArray(hello.capabilities)
        ? hello.capabilities
        : hello;
    const readBool = (camel, snake) => {
        const v = capsSrc[camel] ?? capsSrc[snake] ?? hello[camel] ?? hello[snake];
        return typeof v === "boolean" ? v : undefined;
    };
    const closeUndo = readBool("closeUndo", "close_undo");
    const closeAsleep = readBool("closeAsleep", "close_asleep");
    const holdsAsleep = readBool("holdsAsleep", "holds_asleep");
    const restartIfIdle = readBool("restartIfIdle", "restart_if_idle");
    if (closeUndo === undefined &&
        closeAsleep === undefined &&
        holdsAsleep === undefined &&
        restartIfIdle === undefined) {
        return undefined;
    }
    return {
        ...(closeUndo !== undefined ? { closeUndo } : {}),
        ...(closeAsleep !== undefined ? { closeAsleep } : {}),
        ...(holdsAsleep !== undefined ? { holdsAsleep } : {}),
        ...(restartIfIdle !== undefined ? { restartIfIdle } : {}),
    };
}
/**
 * Spawns a `gentle-shell-server stdio` bridge and immediately sends the required
 * `{"type":"hello","version":1}` client handshake before any command frames.
 */
function openGentleServerSession(opts, hooks) {
    const resolvedHooks = typeof hooks === "function" ? { onHello: hooks } : (hooks ?? {});
    const bin = resolveBinary(opts.binary);
    const defaultTimeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const child = opts.spawnStdio
        ? opts.spawnStdio(bin, ["stdio"])
        : spawn(bin, ["stdio"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    child.stdout?.setEncoding?.("utf8");
    child.stderr?.setEncoding?.("utf8");
    let closed = false;
    let exited = false;
    let buf = "";
    let stderrTail = "";
    let helloFrame = null;
    let killTimer = null;
    let terminalError = null;
    const bufferedFrames = [];
    let waiter = null;
    const failWaiter = (err) => {
        if (!terminalError)
            terminalError = err;
        if (!waiter)
            return;
        const current = waiter;
        waiter = null;
        clearTimeout(current.timer);
        if (current.quietTimer)
            clearTimeout(current.quietTimer);
        current.reject(err);
    };
    const resolveWaiter = (msg) => {
        if (!waiter)
            return;
        const current = waiter;
        waiter = null;
        clearTimeout(current.timer);
        if (current.quietTimer)
            clearTimeout(current.quietTimer);
        current.resolve(msg);
    };
    const close = () => {
        if (closed)
            return;
        closed = true;
        if (killTimer) {
            clearTimeout(killTimer);
            killTimer = null;
        }
        if (waiter) {
            failWaiter(new Error("gentle-shell-server session closed"));
        }
        try {
            child.stdin?.end();
        }
        catch {
            /* ignore */
        }
        if (!exited) {
            try {
                child.kill("SIGTERM");
            }
            catch {
                /* ignore */
            }
            killTimer = setTimeout(() => {
                if (!exited) {
                    try {
                        child.kill("SIGKILL");
                    }
                    catch {
                        /* ignore */
                    }
                }
            }, CLOSE_KILL_ESCALATION_MS);
            killTimer.unref?.();
        }
    };
    child.on("error", (err) => {
        failWaiter(err);
        close();
    });
    child.on("exit", (code) => {
        exited = true;
        if (killTimer) {
            clearTimeout(killTimer);
            killTimer = null;
        }
        resolvedHooks.onExit?.();
        const detail = stderrTail.trim();
        failWaiter(new Error(detail || `gentle-shell-server exited (${code ?? "unknown"})`));
    });
    child.stdin?.on("error", (err) => {
        failWaiter(err);
        close();
    });
    child.stdout?.on("error", (err) => {
        failWaiter(err);
        close();
    });
    child.stderr?.on("error", (err) => {
        failWaiter(err);
        close();
    });
    child.stderr?.on("data", (chunk) => {
        stderrTail = (stderrTail + String(chunk)).slice(-512);
    });
    const handleParsed = (parsed) => {
        if (parsed.type === "hello") {
            helloFrame = parsed;
            resolvedHooks.onHello?.(parsed);
        }
        if (parsed.type === "refused" || parsed.type === "error") {
            const msg = String(parsed.message ?? parsed.error ?? "gentle-shell-server error");
            failWaiter(new GentleServerProtocolError(msg));
            return;
        }
        if (waiter && waiter.match(parsed)) {
            resolveWaiter(parsed);
            return;
        }
        if (bufferedFrames.length < 64) {
            bufferedFrames.push(parsed);
        }
    };
    child.stdout?.on("data", (chunk) => {
        if (closed)
            return;
        buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        if (Buffer.byteLength(buf, "utf8") > MAX_LINE_BYTES) {
            failWaiter(new Error("gentle-shell-server response exceeded limit"));
            close();
            return;
        }
        let nl = buf.indexOf("\n");
        while (nl >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            nl = buf.indexOf("\n");
            if (!line)
                continue;
            let parsed;
            try {
                parsed = JSON.parse(line);
            }
            catch {
                continue;
            }
            if (parsed && typeof parsed === "object") {
                handleParsed(parsed);
            }
        }
    });
    const write = (frame) => {
        if (closed || !child.stdin) {
            throw terminalError ?? new Error("gentle-shell-server stdin unavailable");
        }
        child.stdin.write(`${JSON.stringify(frame)}\n`);
    };
    const awaitFrame = (match, waitOpts) => {
        if (terminalError)
            return Promise.reject(terminalError);
        const idx = bufferedFrames.findIndex((f) => match(f));
        if (idx >= 0) {
            const [found] = bufferedFrames.splice(idx, 1);
            return Promise.resolve(found);
        }
        return new Promise((resolve, reject) => {
            const timeoutMs = waitOpts?.timeoutMs ?? defaultTimeoutMs;
            const timer = setTimeout(() => {
                failWaiter(new Error("gentle-shell-server timed out"));
            }, timeoutMs);
            timer.unref?.();
            let quietTimer = null;
            if (waitOpts?.settleQuietMs && waitOpts.settleQuietMs > 0) {
                quietTimer = setTimeout(() => {
                    resolveWaiter({ ok: true });
                }, waitOpts.settleQuietMs);
                quietTimer.unref?.();
            }
            waiter = { match, resolve, reject, timer, quietTimer };
        });
    };
    const waitForHandshake = async (helloWaitMs = HANDSHAKE_HELLO_WAIT_MS, unsolicitedWaitMs = HANDSHAKE_UNSOLICITED_SESSIONS_WAIT_MS) => {
        if (terminalError)
            throw terminalError;
        if (!helloFrame) {
            await awaitFrame((m) => m.type === "hello", {
                timeoutMs: defaultTimeoutMs,
                settleQuietMs: helloWaitMs,
            });
        }
        if (terminalError)
            throw terminalError;
        if (helloFrame && !bufferedFrames.some((f) => f.type === "sessions")) {
            const maybeSessions = await awaitFrame((m) => m.type === "sessions", {
                timeoutMs: defaultTimeoutMs,
                settleQuietMs: unsolicitedWaitMs,
            });
            if (maybeSessions.type === "sessions" && bufferedFrames.length < 64) {
                bufferedFrames.push(maybeSessions);
            }
        }
    };
    const takeBufferedSessions = () => {
        let latest = null;
        for (let i = bufferedFrames.length - 1; i >= 0; i--) {
            if (bufferedFrames[i]?.type === "sessions") {
                latest = bufferedFrames[i];
                break;
            }
        }
        bufferedFrames.length = 0;
        return latest;
    };
    const drainBuffered = () => {
        bufferedFrames.length = 0;
    };
    // Required v1 handshake (`crates/server/src/host.rs` `admit()`).
    try {
        write({ type: "hello", version: 1 });
    }
    catch (err) {
        terminalError = err instanceof Error ? err : new Error(String(err));
    }
    return {
        write,
        awaitFrame,
        waitForHandshake,
        takeBufferedSessions,
        drainBuffered,
        hello: () => helloFrame,
        hasExited: () => exited || closed,
        close,
    };
}
/**
 * Opens a short-lived `gentle-shell-server stdio` pipe, sends the v1 `hello` handshake plus
 * one JSONL frame, and resolves with the first frame matching [match] (or rejects on
 * `error` / `refused` / EOF / timeout). Always kills the child.
 */
async function sendGentleServerFrame(frame, match, opts, extra) {
    const session = openGentleServerSession(opts, extra?.onHello);
    try {
        const pending = session.awaitFrame(match, { settleQuietMs: extra?.settleQuietMs });
        session.write(frame);
        return await pending;
    }
    finally {
        session.close();
    }
}
function nonNegInt(val) {
    return typeof val === "number" && Number.isFinite(val) && val >= 0 ? Math.floor(val) : 0;
}
function mapSessionTodo(raw, redact) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        return null;
    const obj = raw;
    const done = nonNegInt(obj.done);
    const doing = nonNegInt(obj.doing);
    const blocked = nonNegInt(obj.blocked);
    const total = Math.max(done + doing + blocked, nonNegInt(obj.total));
    if (total === 0 && typeof obj.now !== "string")
        return null;
    return {
        done,
        doing,
        blocked,
        total,
        now: !redact && typeof obj.now === "string" && obj.now.trim() ? obj.now.trim().slice(0, 256) : null,
    };
}
function mapSessionQuestion(raw, redact) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        return null;
    const obj = raw;
    const id = typeof obj.id === "string" ? obj.id.trim().slice(0, 128) : "";
    const method = typeof obj.method === "string" ? obj.method.trim().slice(0, 64) : "";
    if (!id || !method)
        return null;
    return {
        id,
        method,
        title: redact ? "[redacted]" : String(obj.title ?? "").slice(0, 256),
    };
}
function mapSessionSubagents(raw, redact) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        return null;
    const obj = raw;
    const rawShown = Array.isArray(obj.shown) ? obj.shown : [];
    const shown = [];
    for (const item of rawShown) {
        if (shown.length >= 20)
            break;
        if (!item || typeof item !== "object")
            continue;
        const s = item;
        const id = typeof s.id === "string" ? s.id.trim().slice(0, 128) : "";
        if (!id)
            continue;
        shown.push({
            id,
            name: redact ? "[redacted]" : String(s.name ?? s.agent ?? id).slice(0, 128),
            agent: String(s.agent ?? s.name ?? "subagent").slice(0, 128),
            state: String(s.state ?? s.status ?? "running").slice(0, 32),
            task: !redact && typeof s.task === "string" && s.task.trim() ? s.task.trim().slice(0, 256) : null,
        });
    }
    const more = nonNegInt(obj.more);
    if (shown.length === 0 && more === 0)
        return null;
    return { shown, more };
}
function mapSessionDetails(raw) {
    const asked = typeof raw.asked === "string" ? raw.asked.slice(0, 4000) : null;
    const said = typeof raw.said === "string" ? raw.said.slice(0, 8000) : null;
    const todo = mapSessionTodo(raw.todo, false);
    const subagents = mapSessionSubagents(raw.subagents, false);
    const question = mapSessionQuestion(raw.question, false);
    return {
        ...(asked !== null ? { asked } : { asked: null }),
        ...(raw.did !== undefined ? { did: raw.did } : {}),
        ...(said !== null ? { said } : { said: null }),
        ...(raw.context !== undefined ? { context: raw.context } : {}),
        ...(todo ? { todo } : {}),
        ...(subagents ? { subagents } : {}),
        ...(question ? { question } : {}),
        ...(raw.dialog !== undefined ? { dialog: raw.dialog } : {}),
        ...(raw.subagent !== undefined ? { subagent: raw.subagent } : {}),
    };
}
function mapSessionItem(raw, redact) {
    if (!raw || typeof raw.id !== "string" || !raw.id)
        return null;
    const failed = !redact && typeof raw.failed === "string" && raw.failed.trim()
        ? raw.failed.trim().slice(0, 500)
        : !redact && raw.failed === true && typeof raw.error === "string" && raw.error.trim()
            ? raw.error.trim().slice(0, 500)
            : null;
    const todo = mapSessionTodo(raw.todo, redact);
    const question = mapSessionQuestion(raw.question, redact);
    const subagents = mapSessionSubagents(raw.subagents, redact);
    return {
        id: raw.id.slice(0, 256),
        title: redact ? "Redacted session" : String(raw.title ?? raw.id).slice(0, 256),
        cwd: !redact && typeof raw.cwd === "string" ? raw.cwd.slice(0, 1024) : null,
        state: typeof raw.state === "string" ? raw.state.slice(0, 32) : null,
        ...(typeof raw.since === "number" && Number.isFinite(raw.since) ? { since: raw.since } : {}),
        error: !redact && typeof raw.error === "string" ? raw.error.slice(0, 500) : null,
        hibernated: raw.hibernated === true,
        restored: raw.restored === true,
        closed: raw.closed === true,
        ...(failed !== null ? { failed } : {}),
        ...(todo ? { todo } : {}),
        ...(question ? { question } : {}),
        ...(subagents ? { subagents } : {}),
        sessionFile: !redact && typeof raw.sessionFile === "string" ? raw.sessionFile.slice(0, 1024) : null,
    };
}
function isSessionCwdAllowed(cfg, rawCwd) {
    if (typeof rawCwd !== "string" || !rawCwd.trim())
        return true;
    try {
        resolveWithinRoots(cfg, rawCwd);
        return true;
    }
    catch {
        return false;
    }
}
function filterSessionsWithinRoots(cfg, rawSessions, redact) {
    if (!Array.isArray(rawSessions))
        return [];
    const out = [];
    for (const item of rawSessions) {
        if (out.length >= 200)
            break;
        if (!item || typeof item !== "object")
            continue;
        const raw = item;
        if (!isSessionCwdAllowed(cfg, raw.cwd))
            continue;
        const mapped = mapSessionItem(raw, redact);
        if (mapped)
            out.push(mapped);
    }
    return out;
}
/**
 * Completes the initial `hello` handshake (draining any immediate unsolicited post-`hello`
 * `sessions` broadcast), checks session root confinement against `cfg.roots`, and drains
 * pre-command buffered frames so mutating commands cannot resolve on a stale snapshot.
 */
async function prepareTargetedGentleSession(session, cfg, sessionId) {
    await session.waitForHandshake();
    let listed = session.takeBufferedSessions();
    if (!listed) {
        const listPending = session.awaitFrame((m) => m.type === "sessions");
        session.write({ type: "list" });
        listed = await listPending;
    }
    session.drainBuffered();
    const rawSessions = Array.isArray(listed.sessions) ? listed.sessions : [];
    const match = rawSessions.find((s) => s && typeof s.id === "string" && s.id === sessionId) ?? null;
    if (match && typeof match.cwd === "string" && match.cwd.trim()) {
        resolveWithinRoots(cfg, match.cwd);
    }
    return match;
}
export async function handleHostGentleSessions(req, opts) {
    const action = req.action;
    const redact = !!opts.redactContent;
    let helloFrame = null;
    const onHello = (h) => {
        helloFrame = h;
    };
    const capsField = () => {
        const capabilities = extractCapabilities(helloFrame);
        return capabilities ? { capabilities } : {};
    };
    try {
        switch (action) {
            case "list": {
                const res = await sendGentleServerFrame({ type: "list" }, (m) => m.type === "sessions", opts, { onHello });
                const sessions = filterSessionsWithinRoots(opts.cfg, res.sessions, redact);
                return { available: true, ok: true, action, sessions, ...capsField() };
            }
            case "wake":
            case "undo": {
                // Upstream `gentle-shell-server` undoes an undoable close via `attach`.
                const sessionId = validateSessionId(req.sessionId);
                releaseHold(sessionId);
                const session = openGentleServerSession(opts, { onHello });
                try {
                    await prepareTargetedGentleSession(session, opts.cfg, sessionId);
                    const pending = session.awaitFrame((m) => (m.type === "snapshot" && m.session === sessionId) ||
                        (action === "undo" &&
                            m.type === "sessions" &&
                            (!Array.isArray(m.sessions) ||
                                m.sessions.some((s) => s && s.id === sessionId && s.closed !== true))));
                    session.write({ type: "attach", session: sessionId });
                    await pending;
                }
                finally {
                    session.close();
                }
                return { available: true, ok: true, action, sessionId, ...capsField() };
            }
            case "hibernate": {
                const sessionId = validateSessionId(req.sessionId);
                releaseHold(sessionId);
                const session = openGentleServerSession(opts, { onHello });
                let res;
                try {
                    await prepareTargetedGentleSession(session, opts.cfg, sessionId);
                    const pending = session.awaitFrame((m) => (m.type === "hibernated" && (!m.session || m.session === sessionId)) ||
                        (m.type === "sessions" &&
                            (!Array.isArray(m.sessions) ||
                                !m.sessions.some((s) => s && s.id === sessionId && s.hibernated !== true))));
                    session.write({ type: "hibernate", session: sessionId });
                    res = await pending;
                }
                finally {
                    session.close();
                }
                const sessions = Array.isArray(res.sessions)
                    ? filterSessionsWithinRoots(opts.cfg, res.sessions, redact)
                    : undefined;
                return { available: true, ok: true, action, sessionId, ...(sessions ? { sessions } : {}), ...capsField() };
            }
            case "close": {
                const sessionId = validateSessionId(req.sessionId);
                releaseHold(sessionId);
                const undo = typeof req.undoSeconds === "number" && Number.isInteger(req.undoSeconds)
                    ? Math.max(1, Math.min(600, req.undoSeconds))
                    : undefined;
                const session = openGentleServerSession(opts, { onHello });
                try {
                    await prepareTargetedGentleSession(session, opts.cfg, sessionId);
                    const pending = session.awaitFrame((m) => (m.type === "detached" && m.session === sessionId) ||
                        (m.type === "sessions" &&
                            (!Array.isArray(m.sessions) ||
                                !m.sessions.some((s) => s && s.id === sessionId && s.closed !== true))));
                    session.write({ type: "close", session: sessionId, ...(undo !== undefined ? { undo } : {}) });
                    await pending;
                }
                finally {
                    session.close();
                }
                return { available: true, ok: true, action, sessionId, ...capsField() };
            }
            case "details": {
                if (redact) {
                    return {
                        available: true,
                        ok: false,
                        action,
                        ...(typeof req.sessionId === "string" ? { sessionId: req.sessionId.slice(0, 256) } : {}),
                        error: "session details disabled while redactContent is enabled",
                    };
                }
                const sessionId = validateSessionId(req.sessionId);
                const subagent = validateSubagentId(req.subagentId);
                const reqId = `rp-${crypto.randomBytes(6).toString("hex")}`;
                const session = openGentleServerSession(opts, { onHello });
                let res;
                try {
                    await prepareTargetedGentleSession(session, opts.cfg, sessionId);
                    const pending = session.awaitFrame((m) => (m.type === "response" || m.type === "session_details") && (m.id === reqId || m.requestId === reqId));
                    session.write({
                        type: "request",
                        session: sessionId,
                        id: reqId,
                        command: {
                            type: "get_session_details",
                            ...(subagent ? { subagent } : {}),
                        },
                    });
                    res = await pending;
                }
                finally {
                    session.close();
                }
                if (res.success === false || res.ok === false) {
                    return {
                        available: true,
                        ok: false,
                        action,
                        sessionId,
                        error: String(res.error ?? "get_session_details failed").slice(0, 500),
                        ...capsField(),
                    };
                }
                const payload = res.data && typeof res.data === "object" ? res.data : res;
                return {
                    available: true,
                    ok: true,
                    action,
                    sessionId,
                    details: mapSessionDetails(payload),
                    ...capsField(),
                };
            }
            case "get_close_asleep":
            case "set_close_asleep": {
                const reqId = `rp-${crypto.randomBytes(6).toString("hex")}`;
                const seconds = action === "set_close_asleep" ? validateCloseAsleepSeconds(req.seconds) : undefined;
                const res = await sendGentleServerFrame({ type: "close_asleep", id: reqId, ...(seconds !== undefined ? { seconds } : {}) }, (m) => m.type === "close_asleep" && (m.id === reqId || m.id === undefined), opts, { onHello });
                const closeAsleepSeconds = typeof res.seconds === "number" && Number.isInteger(res.seconds) && res.seconds >= 0 && res.seconds <= 604_800
                    ? res.seconds
                    : seconds ?? null;
                return {
                    available: true,
                    ok: true,
                    action,
                    closeAsleepSeconds,
                    ...capsField(),
                };
            }
            case "hold": {
                // Keep the `stdio` connection alive for a bounded TTL so `gentle-shell-server`'s
                // connection-scoped `Client.held` set protects the sleeping session during inspection.
                const sessionId = validateSessionId(req.sessionId);
                const gen = holdGeneration;
                let entry = null;
                const holdSession = openGentleServerSession(opts, {
                    onHello,
                    onExit: () => {
                        if (entry)
                            releaseHold(sessionId, entry);
                    },
                });
                try {
                    await prepareTargetedGentleSession(holdSession, opts.cfg, sessionId);
                    const pending = holdSession.awaitFrame((m) => (m.type === "held" && (!m.session || m.session === sessionId)) || m.type === "ack", { settleQuietMs: 150 });
                    holdSession.write({ type: "hold", session: sessionId });
                    await pending;
                }
                catch (err) {
                    holdSession.close();
                    throw err;
                }
                if (gen !== holdGeneration || holdSession.hasExited()) {
                    holdSession.close();
                    return {
                        available: true,
                        ok: false,
                        action,
                        sessionId,
                        error: "gentle-shell-server session closed before hold could be registered",
                        ...capsField(),
                    };
                }
                releaseHold(sessionId);
                while (activeHolds.size >= MAX_ACTIVE_HOLDS) {
                    const oldest = activeHolds.keys().next().value;
                    if (!oldest)
                        break;
                    releaseHold(oldest);
                }
                const ttlMs = Math.max(50, opts.holdTtlMs ?? DEFAULT_HOLD_TTL_MS);
                const currentEntry = {
                    close: holdSession.close,
                    timer: null,
                };
                entry = currentEntry;
                currentEntry.timer = setTimeout(() => {
                    releaseHold(sessionId, currentEntry);
                }, ttlMs);
                currentEntry.timer.unref?.();
                activeHolds.set(sessionId, currentEntry);
                return { available: true, ok: true, action, sessionId, ...capsField() };
            }
            case "restart_if_idle": {
                const sessionId = validateSessionId(req.sessionId);
                releaseHold(sessionId);
                // Resolve cwd and sessionFile strictly server-side from `list` over a single stdio session.
                const session = openGentleServerSession(opts, { onHello });
                try {
                    const match = await prepareTargetedGentleSession(session, opts.cfg, sessionId);
                    if (!match || typeof match.cwd !== "string" || !match.cwd.trim()) {
                        return {
                            available: true,
                            ok: false,
                            action,
                            sessionId,
                            error: "session not found or missing cwd",
                            ...capsField(),
                        };
                    }
                    const safeCwd = resolveWithinRoots(opts.cfg, match.cwd);
                    const resume = typeof match.sessionFile === "string" && match.sessionFile.trim() ? match.sessionFile.trim() : undefined;
                    const restartPending = session.awaitFrame((m) => (m.type === "restarted" && (!m.session || m.session === sessionId)) ||
                        (m.type === "snapshot" && m.session === sessionId) ||
                        m.type === "sessions");
                    session.write({
                        type: "restart",
                        session: sessionId,
                        cwd: safeCwd,
                        ...(resume ? { resume } : {}),
                        ifIdle: true,
                    });
                    await restartPending;
                    return { available: true, ok: true, action, sessionId, ...capsField() };
                }
                finally {
                    session.close();
                }
            }
            default:
                throw new HostError("bad_request", `unsupported gentle_sessions action: ${String(action)}`);
        }
    }
    catch (err) {
        if (err instanceof HostError)
            throw err;
        if (isUnavailableErr(err)) {
            return {
                available: false,
                ok: false,
                action,
                error: "gentle-shell-server no está disponible en este host",
            };
        }
        return {
            available: true,
            ok: false,
            action,
            error: opts.redactContent
                ? "error comunicando con gentle-shell-server"
                : err instanceof Error
                    ? err.message.slice(0, 500)
                    : "error comunicando con gentle-shell-server",
        };
    }
}
function mapBot(raw) {
    if (!raw || typeof raw.id !== "string" || !raw.id)
        return null;
    return {
        id: raw.id.slice(0, 64),
        name: String(raw.name ?? raw.id).slice(0, 120),
        instructions: String(raw.instructions ?? "").slice(0, 8000),
        cwd: String(raw.cwd ?? "").slice(0, 1024),
    };
}
function mapAssignment(raw, run) {
    if (!raw || typeof raw.id !== "string" || !raw.id)
        return null;
    return {
        id: raw.id.slice(0, 64),
        botId: String(raw.botId ?? "").slice(0, 64),
        text: String(raw.text ?? "").slice(0, 8000),
        state: String(raw.state ?? "queued").slice(0, 32),
        runState: typeof run?.state === "string" ? run.state.slice(0, 32) : null,
        sessionId: typeof run?.sessionId === "string" ? run.sessionId.slice(0, 256) : null,
        sessionAvailable: run?.sessionAvailable === true,
        reason: typeof run?.reason === "string" ? run.reason.slice(0, 500) : typeof run?.unavailableReason === "string" ? run.unavailableReason.slice(0, 500) : null,
    };
}
function mapDaily(raw, clock) {
    if (!raw || typeof raw !== "object") {
        return {
            enabled: false,
            ...(typeof clock?.time === "string" ? { clockTime: clock.time.slice(0, 16) } : {}),
        };
    }
    return {
        enabled: true,
        ...(typeof raw.workKey === "string" ? { workKey: raw.workKey.slice(0, 128) } : {}),
        ...(typeof raw.text === "string" ? { text: raw.text.slice(0, 8000) } : {}),
        ...(typeof raw.time === "string" ? { time: raw.time.slice(0, 16) } : {}),
        ...(Array.isArray(raw.days)
            ? { days: raw.days.filter((d) => typeof d === "number" && Number.isInteger(d) && d >= 0 && d <= 6) }
            : {}),
        ...(typeof clock?.time === "string" ? { clockTime: clock.time.slice(0, 16) } : {}),
    };
}
export async function handleHostGentleBots(req, opts) {
    const action = req.action;
    if (opts.redactContent) {
        return {
            available: true,
            ok: false,
            action,
            error: "bots disabled while redactContent is enabled",
        };
    }
    const reqId = `rp-${crypto.randomBytes(6).toString("hex")}`;
    try {
        switch (action) {
            case "list": {
                const res = await sendGentleServerFrame({ type: "bot_list", id: reqId }, (m) => m.type === "bots" && m.id === reqId, opts);
                const bots = Array.isArray(res.bots)
                    ? res.bots
                        .map((b) => mapBot(b))
                        .filter((b) => b !== null)
                        .slice(0, 100)
                    : [];
                return { available: true, ok: true, action, bots };
            }
            case "create": {
                const name = String(req.name ?? "").trim();
                const instructions = String(req.instructions ?? "").trim();
                const rawCwd = String(req.cwd ?? "").trim();
                if (!name || !rawCwd) {
                    throw new HostError("bad_request", "name and cwd are required for bot create");
                }
                const safeCwd = resolveWithinRoots(opts.cfg, rawCwd);
                const res = await sendGentleServerFrame({ type: "bot_create", id: reqId, bot: { name: name.slice(0, 120), instructions: instructions.slice(0, 8000), cwd: safeCwd } }, (m) => m.type === "bot_created" && m.id === reqId, opts);
                return { available: true, ok: true, action, bot: mapBot(res.bot) };
            }
            case "delete": {
                const botId = validateSavedId(req.botId, "botId");
                await sendGentleServerFrame({ type: "bot_delete", id: reqId, botId }, (m) => m.type === "bot_deleted" && m.id === reqId, opts);
                return { available: true, ok: true, action };
            }
            case "list_assignments": {
                const botId = validateSavedId(req.botId, "botId");
                const res = await sendGentleServerFrame({ type: "bot_assignment_list", id: reqId, botId }, (m) => m.type === "bot_assignments" && m.id === reqId, opts);
                const runs = res.runs && typeof res.runs === "object" ? res.runs : {};
                const assignments = Array.isArray(res.assignments)
                    ? res.assignments
                        .map((a) => {
                        const obj = a;
                        return mapAssignment(obj, typeof obj?.id === "string" ? runs[obj.id] : undefined);
                    })
                        .filter((a) => a !== null)
                        .slice(0, 100)
                    : [];
                return { available: true, ok: true, action, assignments };
            }
            case "submit_assignment": {
                const botId = validateSavedId(req.botId, "botId");
                const text = String(req.text ?? "").trim();
                if (!text)
                    throw new HostError("bad_request", "text is required for submit_assignment");
                const submissionId = crypto.randomBytes(8).toString("hex");
                const res = await sendGentleServerFrame({ type: "bot_assignment_submit", id: reqId, botId, submissionId, text: text.slice(0, 8000) }, (m) => m.type === "bot_assignment_submitted" && m.id === reqId, opts);
                return { available: true, ok: true, action, assignment: mapAssignment(res.assignment) };
            }
            case "start_assignment": {
                const botId = validateSavedId(req.botId, "botId");
                const assignmentId = validateSavedId(req.assignmentId, "assignmentId");
                const res = await sendGentleServerFrame({ type: "bot_assignment_start", id: reqId, botId, assignmentId }, (m) => m.type === "bot_assignment_run" && m.id === reqId, opts);
                return {
                    available: true,
                    ok: true,
                    action,
                    assignment: {
                        id: assignmentId,
                        botId,
                        text: "",
                        state: String(res.state ?? "running").slice(0, 32),
                        runState: typeof res.state === "string" ? res.state.slice(0, 32) : null,
                        sessionId: typeof res.sessionId === "string" ? res.sessionId.slice(0, 256) : null,
                        sessionAvailable: res.sessionAvailable === true,
                        reason: typeof res.reason === "string"
                            ? res.reason.slice(0, 500)
                            : typeof res.unavailableReason === "string"
                                ? res.unavailableReason.slice(0, 500)
                                : null,
                    },
                };
            }
            case "list_replies": {
                const botId = validateSavedId(req.botId, "botId");
                const assignmentId = validateSavedId(req.assignmentId, "assignmentId");
                const res = await sendGentleServerFrame({ type: "bot_assignment_reply_list", id: reqId, botId, assignmentId }, (m) => m.type === "bot_assignment_replies" && m.id === reqId, opts);
                const replies = Array.isArray(res.replies)
                    ? res.replies
                        .filter((r) => !!r && typeof r === "object")
                        .slice(0, 200)
                        .map((r) => ({
                        id: String(r.id ?? r.replyId ?? "").slice(0, 64),
                        text: String(r.text ?? "").slice(0, 8000),
                        ...(typeof r.createdAt === "number" && Number.isFinite(r.createdAt) && r.createdAt >= 0 ? { createdAt: r.createdAt } : {}),
                    }))
                    : [];
                return { available: true, ok: true, action, replies };
            }
            case "append_reply": {
                const botId = validateSavedId(req.botId, "botId");
                const assignmentId = validateSavedId(req.assignmentId, "assignmentId");
                const text = String(req.text ?? "").trim();
                if (!text)
                    throw new HostError("bad_request", "text is required for append_reply");
                const replyId = crypto.randomBytes(8).toString("hex");
                await sendGentleServerFrame({ type: "bot_assignment_reply_append", id: reqId, botId, assignmentId, replyId, text: text.slice(0, 8000) }, (m) => (m.type === "bot_assignment_reply_appended" || m.type === "bot_assignment_replies") && m.id === reqId, opts);
                return { available: true, ok: true, action };
            }
            case "get_daily": {
                const botId = validateSavedId(req.botId, "botId");
                const res = await sendGentleServerFrame({ type: "bot_activation_daily_get", id: reqId, botId }, (m) => m.type === "bot_activation_daily" && m.id === reqId, opts);
                return {
                    available: true,
                    ok: true,
                    action,
                    daily: mapDaily(res.daily, res.clock),
                };
            }
            case "set_daily": {
                const botId = validateSavedId(req.botId, "botId");
                let dailyPayload = null;
                if (req.enabled !== false) {
                    const text = String(req.text ?? "").trim();
                    const workKey = String(req.workKey ?? "daily").trim().slice(0, 128) || "daily";
                    const time = req.time?.trim();
                    if (!text)
                        throw new HostError("bad_request", "text is required when enabling daily schedule");
                    if (time && !DAILY_TIME_RE.test(time)) {
                        throw new HostError("bad_request", "invalid daily time (expected HH:MM)");
                    }
                    const days = Array.isArray(req.days)
                        ? req.days.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
                        : undefined;
                    dailyPayload = {
                        workKey,
                        text: text.slice(0, 8000),
                        ...(time ? { time } : {}),
                        ...(days && days.length > 0 ? { days } : {}),
                    };
                }
                const res = await sendGentleServerFrame({ type: "bot_activation_daily_set", id: reqId, botId, daily: dailyPayload }, (m) => m.type === "bot_activation_daily" && m.id === reqId, opts);
                return { available: true, ok: true, action, daily: mapDaily(res.daily) };
            }
            default:
                throw new HostError("bad_request", `unsupported gentle_bots action: ${String(action)}`);
        }
    }
    catch (err) {
        if (err instanceof HostError)
            throw err;
        if (isUnavailableErr(err)) {
            return {
                available: false,
                ok: false,
                action,
                error: "gentle-shell-server no está disponible en este host",
            };
        }
        return {
            available: true,
            ok: false,
            action,
            error: opts.redactContent
                ? "error comunicando con gentle-shell-server"
                : err instanceof Error
                    ? err.message.slice(0, 500)
                    : "error comunicando con gentle-shell-server",
        };
    }
}
