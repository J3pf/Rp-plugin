// JSONL stdio bridge to local `gentle-shell-server` daemon for session hibernation wake/close and Private Bots.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { HostError, resolveWithinRoots } from "./validate.js";
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_LINE_BYTES = 1024 * 1024;
const SAVED_ID_RE = /^[0-9a-f]{16}$/;
const DAILY_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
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
 * Opens a short-lived `gentle-shell-server stdio` pipe, sends one JSONL frame, and resolves with
 * the first frame matching [match] (or rejects on `error` / EOF / timeout). Always kills the child.
 */
async function sendGentleServerFrame(frame, match, opts, extra) {
    const bin = resolveBinary(opts.binary);
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const child = opts.spawnStdio
        ? opts.spawnStdio(bin, ["stdio"])
        : spawn(bin, ["stdio"], { stdio: ["pipe", "pipe", "pipe"] });
    return new Promise((resolve, reject) => {
        let settled = false;
        let exited = false;
        let buf = "";
        let stderrTail = "";
        let killTimer = null;
        let quietTimer = null;
        const cleanup = () => {
            clearTimeout(timer);
            if (quietTimer) {
                clearTimeout(quietTimer);
                quietTimer = null;
            }
            if (killTimer) {
                clearTimeout(killTimer);
                killTimer = null;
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
                }, 500);
                killTimer.unref?.();
            }
        };
        const done = (err, msg) => {
            if (settled)
                return;
            settled = true;
            cleanup();
            if (err)
                reject(err);
            else
                resolve(msg ?? {});
        };
        const timer = setTimeout(() => {
            done(new Error("gentle-shell-server timed out"));
        }, timeoutMs);
        timer.unref?.();
        child.on("error", (err) => done(err));
        child.on("exit", (code) => {
            exited = true;
            if (killTimer) {
                clearTimeout(killTimer);
                killTimer = null;
            }
            if (!settled) {
                const detail = stderrTail.trim();
                done(new Error(detail || `gentle-shell-server exited (${code ?? "unknown"})`));
            }
        });
        child.stdin?.on("error", (err) => done(err));
        child.stdout?.on("error", (err) => done(err));
        child.stderr?.on("error", (err) => done(err));
        child.stderr?.on("data", (chunk) => {
            stderrTail = (stderrTail + String(chunk)).slice(-512);
        });
        child.stdout?.on("data", (chunk) => {
            if (settled)
                return;
            buf += String(chunk);
            if (Buffer.byteLength(buf, "utf8") > MAX_LINE_BYTES) {
                done(new Error("gentle-shell-server response exceeded limit"));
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
                    if (parsed.type === "hello") {
                        extra?.onHello?.(parsed);
                    }
                    if (parsed.type === "error") {
                        done(new HostError("bad_request", String(parsed.message ?? parsed.error ?? "gentle-shell-server error")));
                        return;
                    }
                    if (match(parsed)) {
                        done(null, parsed);
                        return;
                    }
                }
            }
        });
        try {
            const payload = `${JSON.stringify(frame)}\n`;
            if (!child.stdin) {
                done(new Error("gentle-shell-server stdin unavailable"));
                return;
            }
            child.stdin.write(payload);
            if (extra?.settleQuietMs && extra.settleQuietMs > 0) {
                quietTimer = setTimeout(() => {
                    done(null, { ok: true });
                }, extra.settleQuietMs);
                quietTimer.unref?.();
            }
        }
        catch (err) {
            done(err instanceof Error ? err : new Error(String(err)));
        }
    });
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
                const sessions = Array.isArray(res.sessions)
                    ? res.sessions
                        .map((item) => mapSessionItem(item, redact))
                        .filter((s) => s !== null)
                        .slice(0, 200)
                    : [];
                return { available: true, ok: true, action, sessions, ...capsField() };
            }
            case "wake":
            case "undo": {
                // Upstream `gentle-shell-server` undoes an undoable close via `attach`.
                const sessionId = validateSessionId(req.sessionId);
                await sendGentleServerFrame({ type: "attach", session: sessionId }, (m) => (m.type === "snapshot" && m.session === sessionId) || (action === "undo" && m.type === "sessions"), opts, { onHello });
                return { available: true, ok: true, action, sessionId, ...capsField() };
            }
            case "hibernate": {
                const sessionId = validateSessionId(req.sessionId);
                const res = await sendGentleServerFrame({ type: "hibernate", session: sessionId }, (m) => m.type === "sessions", opts, { onHello });
                const sessions = Array.isArray(res.sessions)
                    ? res.sessions
                        .map((item) => mapSessionItem(item, redact))
                        .filter((s) => s !== null)
                        .slice(0, 200)
                    : undefined;
                return { available: true, ok: true, action, sessionId, ...(sessions ? { sessions } : {}), ...capsField() };
            }
            case "close": {
                const sessionId = validateSessionId(req.sessionId);
                const undo = typeof req.undoSeconds === "number" && Number.isInteger(req.undoSeconds)
                    ? Math.max(1, Math.min(600, req.undoSeconds))
                    : undefined;
                await sendGentleServerFrame({ type: "close", session: sessionId, ...(undo !== undefined ? { undo } : {}) }, (m) => (m.type === "detached" && m.session === sessionId) || m.type === "sessions", opts, { onHello });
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
                const res = await sendGentleServerFrame({
                    type: "request",
                    session: sessionId,
                    id: reqId,
                    command: {
                        type: "get_session_details",
                        ...(subagent ? { subagent } : {}),
                    },
                }, (m) => (m.type === "response" || m.type === "session_details") && (m.id === reqId || m.requestId === reqId), opts, { onHello });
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
                const sessionId = validateSessionId(req.sessionId);
                await sendGentleServerFrame({ type: "hold", session: sessionId }, (m) => (m.type === "held" && (!m.session || m.session === sessionId)) || m.type === "sessions" || m.type === "ack", opts, { onHello, settleQuietMs: 150 });
                return { available: true, ok: true, action, sessionId, ...capsField() };
            }
            case "restart_if_idle": {
                const sessionId = validateSessionId(req.sessionId);
                // Resolve cwd and sessionFile strictly server-side from `list` (never trusting client-supplied paths).
                const listed = await sendGentleServerFrame({ type: "list" }, (m) => m.type === "sessions", opts, { onHello });
                const rawSessions = Array.isArray(listed.sessions) ? listed.sessions : [];
                const match = rawSessions.find((s) => s && typeof s.id === "string" && s.id === sessionId);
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
                await sendGentleServerFrame({
                    type: "restart",
                    session: sessionId,
                    cwd: safeCwd,
                    ...(resume ? { resume } : {}),
                    ifIdle: true,
                }, (m) => (m.type === "restarted" && (!m.session || m.session === sessionId)) ||
                    (m.type === "snapshot" && m.session === sessionId) ||
                    m.type === "sessions", opts, { onHello });
                return { available: true, ok: true, action, sessionId, ...capsField() };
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
