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
/**
 * Opens a short-lived `gentle-shell-server stdio` pipe, sends one JSONL frame, and resolves with
 * the first frame matching [match] (or rejects on `error` / EOF / timeout). Always kills the child.
 */
async function sendGentleServerFrame(frame, match, opts) {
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
        const cleanup = () => {
            clearTimeout(timer);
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
        }
        catch (err) {
            done(err instanceof Error ? err : new Error(String(err)));
        }
    });
}
function mapSessionItem(raw, redact) {
    if (!raw || typeof raw.id !== "string" || !raw.id || raw.closed === true)
        return null;
    return {
        id: raw.id.slice(0, 256),
        title: redact ? "Redacted session" : String(raw.title ?? raw.id).slice(0, 256),
        cwd: !redact && typeof raw.cwd === "string" ? raw.cwd.slice(0, 1024) : null,
        state: typeof raw.state === "string" ? raw.state.slice(0, 32) : null,
        ...(typeof raw.since === "number" && Number.isFinite(raw.since) ? { since: raw.since } : {}),
        error: !redact && typeof raw.error === "string" ? raw.error.slice(0, 500) : null,
        hibernated: raw.hibernated === true,
        restored: raw.restored === true,
        sessionFile: !redact && typeof raw.sessionFile === "string" ? raw.sessionFile.slice(0, 1024) : null,
    };
}
export async function handleHostGentleSessions(req, opts) {
    const action = req.action;
    const redact = !!opts.redactContent;
    try {
        switch (action) {
            case "list": {
                const res = await sendGentleServerFrame({ type: "list" }, (m) => m.type === "sessions", opts);
                const sessions = Array.isArray(res.sessions)
                    ? res.sessions
                        .map((item) => mapSessionItem(item, redact))
                        .filter((s) => s !== null)
                        .slice(0, 200)
                    : [];
                return { available: true, ok: true, action, sessions };
            }
            case "wake": {
                const sessionId = validateSessionId(req.sessionId);
                await sendGentleServerFrame({ type: "attach", session: sessionId }, (m) => m.type === "snapshot" && m.session === sessionId, opts);
                return { available: true, ok: true, action, sessionId };
            }
            case "hibernate": {
                const sessionId = validateSessionId(req.sessionId);
                const res = await sendGentleServerFrame({ type: "hibernate", session: sessionId }, (m) => m.type === "sessions", opts);
                const sessions = Array.isArray(res.sessions)
                    ? res.sessions
                        .map((item) => mapSessionItem(item, redact))
                        .filter((s) => s !== null)
                        .slice(0, 200)
                    : undefined;
                return { available: true, ok: true, action, sessionId, ...(sessions ? { sessions } : {}) };
            }
            case "close": {
                const sessionId = validateSessionId(req.sessionId);
                const undo = typeof req.undoSeconds === "number" && Number.isInteger(req.undoSeconds)
                    ? Math.max(1, Math.min(600, req.undoSeconds))
                    : undefined;
                await sendGentleServerFrame({ type: "close", session: sessionId, ...(undo !== undefined ? { undo } : {}) }, (m) => (m.type === "detached" && m.session === sessionId) || m.type === "sessions", opts);
                return { available: true, ok: true, action, sessionId };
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
