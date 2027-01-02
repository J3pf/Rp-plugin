// Superlogical Rex multiplexer adapter: discovery via `rex ls` / `block ls` / `process` + OSC 7501 `program_status`,
// real-time updates via `rex events --all --json`, and input/capture/close via `rex send` / `send-key` / `capture` / `block close`.
import { spawn as nodeSpawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { SAFE_CONV_ID_RE } from "../../shared/util.js";
import { sanitizeRexServer } from "../config.js";
import { normalizeProgress } from "./herdr-discovery.js";
const CAPTURE_TAIL_BYTES = 32_768;
const INSPECT_CONCURRENCY = 6;
const DEFAULT_EVENT_RECONNECT_BASE_MS = 5_000;
const MAX_EVENT_RECONNECT_MS = 60_000;
const RUNTIME_WRAPPERS = new Set(["node", "nodejs", "bun", "deno", "python", "python3", "uv", "ruby", "env"]);
const KNOWN_EXTERNAL_AGENTS = {
    claude: "claude",
    "claude-code": "claude",
    codex: "codex",
    agy: "agy",
    antigravity: "agy",
    "antigravity-cli": "agy",
    opencode: "opencode",
    gemini: "gemini",
    copilot: "copilot",
    cursor: "cursor",
    "cursor-agent": "cursor",
};
const SKIPPED_BINARIES = new Set(["pi", "gentle-shell", "bash", "zsh", "fish", "sh", "dash", "ash", "tcsh", "csh", "pwsh", "powershell", "cmd"]);
const RELEVANT_REX_EVENT_TYPES = new Set([
    "session_created",
    "session_destroyed",
    "session_label_changed",
    "block_created",
    "block_closed",
    "block_label_changed",
    "program_status_changed",
    "ports_changed",
    "terminal.ports_changed",
    "child_exited",
    "terminal.child_exited",
    "title_changed",
    "pwd_changed",
]);
function normalizeBinaryToken(raw) {
    if (!raw)
        return "";
    const trimmed = raw.trim().replace(/^-+/, "");
    if (!trimmed)
        return "";
    return path.basename(trimmed).replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase();
}
const VALUE_TAKING_FLAGS = new Set([
    "--conversation",
    "-e",
    "--eval",
    "-r",
    "--require",
    "--import",
    "--loader",
    "--conditions",
    "-C",
    "--cwd",
    "-f",
    "--file",
    "-m",
    "-c",
    "-o",
    "--output",
    "-p",
    "--print",
]);
function extractCmdlineExecTokens(cmdline) {
    if (!Array.isArray(cmdline) || cmdline.length === 0)
        return [];
    const out = [];
    for (let i = 0; i < cmdline.length && out.length < 3; i++) {
        const raw = cmdline[i];
        if (!raw)
            continue;
        if (raw.startsWith("-")) {
            // Only skip the following token for known value-taking flags without `=`
            if (!raw.includes("=") && VALUE_TAKING_FLAGS.has(raw)) {
                i++;
            }
            continue;
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(raw))
            continue;
        const tok = normalizeBinaryToken(raw);
        if (tok)
            out.push(tok);
    }
    return out;
}
export function detectRexAgentKind(proc, records, blockLabel, cmdline) {
    const cmdlines = !Array.isArray(cmdline) || cmdline.length === 0
        ? []
        : Array.isArray(cmdline[0])
            ? cmdline
            : [cmdline];
    const cmdTokens = cmdlines.flatMap((c) => extractCmdlineExecTokens(c));
    const procTokens = [
        normalizeBinaryToken(proc?.foreground?.name),
        normalizeBinaryToken(proc?.foreground?.argv0),
        normalizeBinaryToken(proc?.foreground?.path),
        normalizeBinaryToken(proc?.foreground?.invoked_path),
        normalizeBinaryToken(proc?.child?.name),
        normalizeBinaryToken(proc?.child?.argv0),
        normalizeBinaryToken(proc?.child?.path),
        normalizeBinaryToken(proc?.child?.invoked_path),
        ...cmdTokens,
    ].filter(Boolean);
    if (procTokens.some((t) => t === "pi" || t === "gentle-shell")) {
        return null;
    }
    for (const rec of records) {
        if (!rec || typeof rec !== "object")
            continue;
        const appTok = normalizeBinaryToken(rec.effective_app || rec.app);
        if (appTok === "pi" || appTok === "gentle-shell")
            return null;
        if (appTok && KNOWN_EXTERNAL_AGENTS[appTok])
            return KNOWN_EXTERNAL_AGENTS[appTok];
    }
    for (const tok of procTokens) {
        if (KNOWN_EXTERNAL_AGENTS[tok])
            return KNOWN_EXTERNAL_AGENTS[tok];
    }
    const labelTok = normalizeBinaryToken(blockLabel);
    if (labelTok && !SKIPPED_BINARIES.has(labelTok) && KNOWN_EXTERNAL_AGENTS[labelTok]) {
        // Only trust label when a foreground/child process is still alive (not a bare shell prompt)
        if (procTokens.length > 0 && !procTokens.every((t) => SKIPPED_BINARIES.has(t))) {
            return KNOWN_EXTERNAL_AGENTS[labelTok];
        }
    }
    return null;
}
function defaultReadLinuxCmdline(pid) {
    if (process.platform !== "linux" || !Number.isInteger(pid) || pid <= 0)
        return null;
    try {
        const raw = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
        const parts = raw.split("\0").filter(Boolean);
        return parts.length ? parts : null;
    }
    catch {
        return null;
    }
}
async function mapWithConcurrency(items, limit, fn) {
    if (items.length === 0)
        return [];
    const results = new Array(items.length);
    let nextIdx = 0;
    const workerCount = Math.min(Math.max(1, limit), items.length);
    const workers = Array.from({ length: workerCount }, async () => {
        while (nextIdx < items.length) {
            const idx = nextIdx++;
            results[idx] = await fn(items[idx]);
        }
    });
    await Promise.all(workers);
    return results;
}
function statusPriority(state) {
    switch (state.toLowerCase()) {
        case "blocked":
            return 5;
        case "working":
            return 4;
        case "error":
            return 3;
        case "done":
            return 2;
        default:
            return 1;
    }
}
function mapOscState(state) {
    switch (state.toLowerCase()) {
        case "working":
            return "working";
        case "blocked":
            return "waiting_input";
        case "done":
            return "done";
        case "error":
            return "error";
        default:
            return "idle";
    }
}
function resolveRexPortLabel(proc) {
    if (!proc)
        return null;
    const rawScript = typeof proc.script === "string" ? path.basename(proc.script.trim()) : "";
    const cleanScript = rawScript.replace(/\.(?:m?js|cjs|ts|mts|cts|py|rb|sh|exe|cmd|bat)$/i, "");
    const rawName = normalizeBinaryToken(proc.name || proc.argv0);
    const candidate = rawName && !RUNTIME_WRAPPERS.has(rawName)
        ? rawName
        : cleanScript && cleanScript !== "index" && cleanScript !== "main" && cleanScript !== "server"
            ? cleanScript
            : rawName || cleanScript;
    const sanitized = candidate.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 32);
    return sanitized || null;
}
export function parseRexPortsResponse(raw) {
    if (!raw || typeof raw !== "object")
        return [];
    const obj = raw;
    if (!Array.isArray(obj.ports) || obj.ports.length === 0)
        return [];
    const procByPid = new Map();
    if (Array.isArray(obj.processes)) {
        for (const p of obj.processes) {
            if (typeof p?.pid === "number" && Number.isInteger(p.pid) && p.pid > 0) {
                procByPid.set(p.pid, p);
            }
        }
    }
    const seen = new Set();
    const out = [];
    for (const entry of obj.ports) {
        const port = entry?.port;
        if (typeof port !== "number" || !Number.isInteger(port) || port < 1024 || port > 65535 || seen.has(port)) {
            continue;
        }
        if (typeof entry.protocol === "string" && entry.protocol.trim() && !/^tcp/i.test(entry.protocol.trim())) {
            continue;
        }
        seen.add(port);
        const proc = typeof entry.pid === "number" ? procByPid.get(entry.pid) : undefined;
        out.push({ port, label: resolveRexPortLabel(proc) });
    }
    out.sort((a, b) => a.port - b.port);
    return out.slice(0, 8);
}
export function mapRexProgramStatus(records) {
    const validRecords = Array.isArray(records)
        ? records.filter((rec) => !!rec && typeof rec === "object" && typeof rec.state === "string")
        : [];
    if (!validRecords.length)
        return { status: "idle", title: null, stateChangeSeq: 0, progress: null };
    let best = validRecords[0];
    let maxTs = 0;
    for (const rec of validRecords) {
        const ts = typeof rec.updated_at === "string" && rec.updated_at ? Date.parse(rec.updated_at) : 0;
        if (Number.isFinite(ts) && ts > maxTs)
            maxTs = ts;
        const pRec = statusPriority(rec.state);
        const pBest = statusPriority(best.state);
        const bestTs = typeof best.updated_at === "string" && best.updated_at ? Date.parse(best.updated_at) || 0 : 0;
        if (pRec > pBest || (pRec === pBest && ts >= bestTs)) {
            best = rec;
        }
    }
    const status = mapOscState(best.state);
    const rawTitle = typeof best.msg === "string" && best.msg.trim() ? best.msg : typeof best.title === "string" ? best.title : "";
    const title = rawTitle.trim() || null;
    const progress = status === "working" || status === "waiting_input" ? normalizeProgress(best.progress) : null;
    return {
        status,
        title,
        stateChangeSeq: maxTs > 0 ? Math.floor(maxTs) : validRecords.length,
        progress,
    };
}
export function mapRexKey(key) {
    const lower = key.trim().toLowerCase();
    if (lower === "enter" || lower === "return")
        return "enter";
    if (lower === "esc" || lower === "escape")
        return "escape";
    if (lower === "c-c" || lower === "ctrl+c")
        return "ctrl+c";
    if (lower === "c-d" || lower === "ctrl+d")
        return "ctrl+d";
    if (lower === "c-z" || lower === "ctrl+z")
        return "ctrl+z";
    if (lower === "bspace" || lower === "backspace")
        return "backspace";
    if (lower === "tab")
        return "tab";
    if (lower === "space")
        return "space";
    if (lower === "down" || lower === "up" || lower === "left" || lower === "right")
        return lower;
    return lower;
}
function extractConversationId(...candidates) {
    for (const raw of candidates) {
        if (!raw)
            continue;
        const m = /--conversation(?:=|\s+)([A-Za-z0-9_-]{8,128})/.exec(raw);
        if (m?.[1] && SAFE_CONV_ID_RE.test(m[1]))
            return m[1];
    }
    return null;
}
function parseJsonSafe(stdout) {
    try {
        return JSON.parse(stdout);
    }
    catch {
        return null;
    }
}
export class RexAdapter {
    name = "rex";
    session;
    runner;
    spawnEventsFn;
    readCmdlineFn;
    eventReconnectBaseMs;
    blockSessionMap = new Map();
    blockStatusMap = new Map();
    wakeEventReconnect = null;
    constructor(opts) {
        this.runner = opts.runner;
        this.session = sanitizeRexServer(opts.rexServer);
        this.readCmdlineFn = opts.readCmdline ?? defaultReadLinuxCmdline;
        this.eventReconnectBaseMs = Math.max(10, opts.eventReconnectBaseMs ?? DEFAULT_EVENT_RECONNECT_BASE_MS);
        this.spawnEventsFn =
            opts.spawnEvents ??
                ((cmd, args) => nodeSpawn(cmd, args, {
                    stdio: ["ignore", "pipe", "ignore"],
                    windowsHide: true,
                }));
    }
    serverArgs() {
        return this.session ? ["-S", this.session] : [];
    }
    scopeArgs(paneId) {
        const sid = this.blockSessionMap.get(paneId);
        return sid ? ["-s", sid, "-b", paneId] : ["-b", paneId];
    }
    readProcessCmdlines(proc, onlyWrappers, cache) {
        const candidates = [proc?.foreground, proc?.child];
        const seenPids = new Set();
        const out = [];
        for (const candidate of candidates) {
            if (!candidate || typeof candidate.pid !== "number" || seenPids.has(candidate.pid))
                continue;
            seenPids.add(candidate.pid);
            if (onlyWrappers) {
                const tok = normalizeBinaryToken(candidate.name || candidate.argv0 || candidate.path);
                if (!tok || !RUNTIME_WRAPPERS.has(tok))
                    continue;
            }
            let cmd;
            if (cache?.has(candidate.pid)) {
                cmd = cache.get(candidate.pid) ?? null;
            }
            else {
                cmd = this.readCmdlineFn(candidate.pid);
                cache?.set(candidate.pid, cmd);
            }
            if (cmd && cmd.length > 0)
                out.push(cmd);
        }
        return out;
    }
    async listAgents() {
        const lsRes = await this.runner("rex", [...this.serverArgs(), "--autostart=false", "ls", "--json"], {
            timeoutMs: 5_000,
        });
        if (lsRes.code !== 0) {
            const detail = (lsRes.stderr || lsRes.stdout || "").trim().slice(0, 200);
            return { ok: false, code: lsRes.code, detail };
        }
        const lsParsed = parseJsonSafe(lsRes.stdout);
        if (!lsParsed || typeof lsParsed !== "object") {
            return { ok: false, detail: "invalid JSON from rex ls" };
        }
        // If Rex server just came online while event stream was backing off, reconnect immediately.
        this.wakeEventReconnect?.();
        const sessions = Array.isArray(lsParsed.sessions) ? lsParsed.sessions : [];
        const validSessions = sessions
            .map((s) => ({
            sessionId: typeof s?.session_id === "string" ? s.session_id : "",
            sessionLabel: typeof s?.label === "string" ? s.label : null,
        }))
            .filter((s) => s.sessionId && !s.sessionId.startsWith("-"));
        const nextBlockSessionMap = new Map();
        const nextBlockStatusMap = new Map();
        const sessionBlocks = await mapWithConcurrency(validSessions, INSPECT_CONCURRENCY, async ({ sessionId, sessionLabel }) => {
            const blkRes = await this.runner("rex", [...this.serverArgs(), "block", "ls", "-s", sessionId, "--json"], {
                timeoutMs: 5_000,
            });
            if (blkRes.code !== 0)
                return [];
            const blkParsed = parseJsonSafe(blkRes.stdout);
            const blocks = Array.isArray(blkParsed?.blocks) ? blkParsed.blocks : [];
            return blocks
                .filter((b) => typeof b?.block_id === "string" &&
                b.block_id &&
                !b.block_id.startsWith("-") &&
                b.creator_name === "com.superlogical.terminal")
                .map((blk) => ({ sessionId, sessionLabel, blk }));
        });
        const flatBlocks = sessionBlocks.flat();
        const inspected = await mapWithConcurrency(flatBlocks, INSPECT_CONCURRENCY, async ({ sessionId, sessionLabel, blk }) => {
            const blockId = blk.block_id;
            nextBlockSessionMap.set(blockId, sessionId);
            const [procRes, statusRes] = await Promise.all([
                this.runner("rex", [...this.serverArgs(), "block", "call", "-s", sessionId, "-b", blockId, "process"], {
                    timeoutMs: 3_000,
                }),
                this.runner("rex", [...this.serverArgs(), "block", "call", "-s", sessionId, "-b", blockId, "program_status"], {
                    timeoutMs: 3_000,
                }),
            ]);
            const proc = procRes.code === 0 ? parseJsonSafe(procRes.stdout) : null;
            if (proc && proc.last_exit !== null && proc.last_exit !== undefined && !proc.foreground)
                return null;
            const statusObj = statusRes.code === 0 ? parseJsonSafe(statusRes.stdout) : null;
            const records = Array.isArray(statusObj?.records) ? statusObj.records : [];
            const cmdlineCache = new Map();
            let cmdlines = [];
            let agent = detectRexAgentKind(proc, records, blk.label);
            if (!agent) {
                cmdlines = this.readProcessCmdlines(proc, true, cmdlineCache);
                if (cmdlines.length > 0) {
                    agent = detectRexAgentKind(proc, records, blk.label, cmdlines);
                }
            }
            if (!agent)
                return null;
            if (agent === "agy") {
                cmdlines = this.readProcessCmdlines(proc, false, cmdlineCache);
            }
            const mapped = mapRexProgramStatus(records);
            nextBlockStatusMap.set(blockId, mapped.status);
            const portsRes = await this.runner("rex", [...this.serverArgs(), "block", "call", "-s", sessionId, "-b", blockId, "ports"], { timeoutMs: 2_000 }).catch(() => ({ code: 1, stdout: "", stderr: "" }));
            const devPorts = portsRes.code === 0 ? parseRexPortsResponse(parseJsonSafe(portsRes.stdout)) : [];
            const cwd = proc?.foreground?.cwd || proc?.child?.cwd || process.cwd();
            const title = mapped.title || (typeof blk.label === "string" && blk.label !== "shell" ? blk.label : sessionLabel);
            const convId = extractConversationId(...cmdlines.map((c) => c.join(" ")), title, blk.label, sessionLabel);
            return {
                agent,
                sessionId: convId,
                status: mapped.status,
                cwd,
                paneId: blockId,
                tabId: typeof blk.window_id === "string" ? blk.window_id : null,
                workspaceId: sessionId,
                title,
                stateChangeSeq: mapped.stateChangeSeq,
                ...(devPorts.length > 0 ? { devPorts } : {}),
                ...(mapped.progress !== null ? { progress: mapped.progress } : {}),
                ...(mapped.status === "error" && mapped.title ? { errorDetail: mapped.title } : {}),
            };
        });
        const discovered = inspected.filter((item) => item !== null);
        this.blockSessionMap = nextBlockSessionMap;
        this.blockStatusMap = nextBlockStatusMap;
        return { ok: true, agents: discovered };
    }
    isValidPaneId(paneId) {
        return !!paneId && !paneId.startsWith("-");
    }
    async deliverPrompt(paneId, text) {
        if (!this.isValidPaneId(paneId))
            return { ok: false, error: "unavailable", detail: "invalid paneId" };
        if (this.blockStatusMap.get(paneId) === "waiting_input") {
            return { ok: false, error: "agent_blocked" };
        }
        const sent = await this.sendText(paneId, text, 10_000);
        if (!sent)
            return { ok: false, error: "unavailable", detail: "rex send failed" };
        const entered = await this.sendKeys(paneId, ["enter"], 5_000);
        if (!entered)
            return { ok: false, error: "unavailable", detail: "rex send-key enter failed" };
        return { ok: true };
    }
    async sendText(paneId, text, timeoutMs = 5_000) {
        if (!this.isValidPaneId(paneId))
            return false;
        const res = await this.runner("rex", [...this.serverArgs(), "send", ...this.scopeArgs(paneId), "--", text], {
            timeoutMs,
        });
        return res.code === 0;
    }
    async sendKeys(paneId, keys, timeoutMs = 5_000) {
        if (!this.isValidPaneId(paneId))
            return false;
        if (!keys.length)
            return true;
        const mapped = keys.map(mapRexKey);
        const res = await this.runner("rex", [...this.serverArgs(), "send-key", ...this.scopeArgs(paneId), "--", ...mapped], {
            timeoutMs,
        });
        return res.code === 0;
    }
    async capturePane(paneId, lines = 60) {
        if (!this.isValidPaneId(paneId))
            return null;
        const maxLines = Math.max(1, lines);
        const formatReq = JSON.stringify({ format: "text", trim: true, unwrap: true, max_bytes: CAPTURE_TAIL_BYTES });
        const fmtRes = await this.runner("rex", [...this.serverArgs(), "block", "call", ...this.scopeArgs(paneId), "format", formatReq], { timeoutMs: 3_000 });
        if (fmtRes.code === 0) {
            const fmt = parseJsonSafe(fmtRes.stdout);
            if (fmt && typeof fmt.content === "string") {
                if (typeof fmt.id !== "number") {
                    const allLines = fmt.content.replace(/\r?\n$/, "").split(/\r?\n/);
                    return allLines.slice(-maxLines).join("\n");
                }
                // `id` is present whenever more scrollback remains (including when JSON escaping exceeded `max_bytes`).
                // Jump straight to the tail and read until `eof === true` so newest lines are never truncated.
                let offset = typeof fmt.total === "number"
                    ? Math.max(0, fmt.total - CAPTURE_TAIL_BYTES)
                    : Buffer.byteLength(fmt.content, "utf8");
                const blobMaxBytes = CAPTURE_TAIL_BYTES * 4;
                let tailText = "";
                let reachedEof = false;
                for (let iter = 0; iter < 8; iter++) {
                    const blobReq = JSON.stringify({ id: fmt.id, offset, max_bytes: blobMaxBytes });
                    const blobRes = await this.runner("rex", [...this.serverArgs(), "block", "call", ...this.scopeArgs(paneId), "blob_read", blobReq], { timeoutMs: 3_000 });
                    if (blobRes.code !== 0)
                        break;
                    const blob = parseJsonSafe(blobRes.stdout);
                    if (!blob || typeof blob.data !== "string")
                        break;
                    tailText += blob.data;
                    if (tailText.length > CAPTURE_TAIL_BYTES * 2) {
                        tailText = tailText.slice(-CAPTURE_TAIL_BYTES * 2);
                    }
                    if (blob.eof) {
                        reachedEof = true;
                        break;
                    }
                    const advanced = Buffer.byteLength(blob.data, "utf8");
                    if (advanced <= 0)
                        break;
                    offset += advanced;
                }
                if (reachedEof) {
                    const allLines = tailText.replace(/\r?\n$/, "").split(/\r?\n/);
                    return allLines.slice(-maxLines).join("\n");
                }
            }
        }
        // Fallback when `format` is unavailable or `blob_read` could not reach EOF
        const res = await this.runner("rex", [...this.serverArgs(), "capture", ...this.scopeArgs(paneId), "--trim", "--unwrap"], { timeoutMs: 3_000 });
        if (res.code !== 0)
            return null;
        const allLines = res.stdout.replace(/\r?\n$/, "").split(/\r?\n/);
        return allLines.slice(-maxLines).join("\n");
    }
    async closePane(paneId) {
        if (!this.isValidPaneId(paneId))
            return false;
        const sid = this.blockSessionMap.get(paneId);
        const args = [
            ...this.serverArgs(),
            "block",
            "close",
            ...(sid ? ["-s", sid] : []),
            "--",
            paneId,
        ];
        const res = await this.runner("rex", args, {
            timeoutMs: 5_000,
        });
        return res.code === 0;
    }
    subscribe(onChange) {
        let closed = false;
        let child = null;
        let currentOnData = null;
        let reconnectTimer = null;
        let attempt = 0;
        const clearReconnectTimer = () => {
            if (reconnectTimer) {
                clearTimeout(reconnectTimer);
                reconnectTimer = null;
            }
        };
        const scheduleReconnect = () => {
            if (closed || reconnectTimer)
                return;
            const mult = Math.min(12, Math.pow(2, Math.min(attempt, 4)));
            const delay = Math.min(MAX_EVENT_RECONNECT_MS, this.eventReconnectBaseMs * mult);
            attempt++;
            reconnectTimer = setTimeout(() => {
                reconnectTimer = null;
                if (!closed)
                    connect();
            }, delay);
            reconnectTimer.unref?.();
        };
        const connect = () => {
            if (closed)
                return;
            clearReconnectTimer();
            const decoder = new StringDecoder("utf8");
            const maxEventLineBytes = 64 * 1024;
            let buf = "";
            let discardingOversizeLine = false;
            let exited = false;
            let nextChild;
            try {
                nextChild = this.spawnEventsFn("rex", [...this.serverArgs(), "--autostart=false", "events", "--all", "--json"]);
            }
            catch {
                scheduleReconnect();
                return;
            }
            child = nextChild;
            const handleDisconnect = () => {
                if (exited)
                    return;
                exited = true;
                if (child === nextChild) {
                    child = null;
                    currentOnData = null;
                }
                if (!closed)
                    scheduleReconnect();
            };
            nextChild.on("error", () => {
                /* Keep error handler attached across teardown so async ENOENT never crashes rp-host */
                handleDisconnect();
            });
            nextChild.once("exit", handleDisconnect);
            nextChild.once("close", handleDisconnect);
            nextChild.stdout?.on("error", () => {
                /* Ignore stream errors during teardown */
            });
            const onData = (chunk) => {
                if (closed)
                    return;
                const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
                if (!text)
                    return;
                let remaining = text;
                if (discardingOversizeLine) {
                    const nlIdx = remaining.indexOf("\n");
                    if (nlIdx < 0)
                        return;
                    discardingOversizeLine = false;
                    remaining = remaining.slice(nlIdx + 1);
                    if (!remaining)
                        return;
                }
                buf += remaining;
                while (!closed) {
                    const nl = buf.indexOf("\n");
                    if (nl < 0) {
                        if (Buffer.byteLength(buf, "utf8") > maxEventLineBytes) {
                            buf = "";
                            discardingOversizeLine = true;
                        }
                        break;
                    }
                    const rawLine = buf.slice(0, nl);
                    buf = buf.slice(nl + 1);
                    if (Buffer.byteLength(rawLine, "utf8") > maxEventLineBytes) {
                        continue;
                    }
                    const line = rawLine.trim();
                    if (line) {
                        attempt = 0;
                        const ev = parseJsonSafe(line);
                        const evType = ev?.type || ev?.event;
                        if (!evType || RELEVANT_REX_EVENT_TYPES.has(evType)) {
                            onChange();
                        }
                    }
                }
            };
            currentOnData = onData;
            nextChild.stdout?.on("data", onData);
        };
        const wake = () => {
            if (!closed && !child && reconnectTimer) {
                attempt = 0;
                connect();
            }
        };
        this.wakeEventReconnect = wake;
        connect();
        return () => {
            closed = true;
            if (this.wakeEventReconnect === wake) {
                this.wakeEventReconnect = null;
            }
            clearReconnectTimer();
            const target = child;
            const listener = currentOnData;
            child = null;
            currentOnData = null;
            try {
                if (listener)
                    target?.stdout?.removeListener("data", listener);
                // Only signal a process that exists. A spawn whose ENOENT has not been delivered yet still holds a
                // pid-less libuv handle, and killing it sends the signal to process group 0: rex missing killed the
                // whole caller (test runner first, then the host) instead of a child that never started.
                const pid = target?.pid;
                if (target && typeof pid === "number" && pid > 0) {
                    let settled = false;
                    const killTimer = setTimeout(() => {
                        if (settled)
                            return;
                        settled = true;
                        try {
                            target.kill("SIGKILL");
                        }
                        catch {
                            /* ignore */
                        }
                    }, 500);
                    killTimer.unref?.();
                    const clearKill = () => {
                        settled = true;
                        clearTimeout(killTimer);
                    };
                    target.once("exit", clearKill);
                    target.once("close", clearKill);
                    target.kill("SIGTERM");
                }
            }
            catch {
                /* ignore */
            }
        };
    }
}
