// Antigravity CLI (agy) PreToolUse hook entrypoint, authenticated gate IPC helpers, and hook config installer.
import { execFileSync } from "node:child_process";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { compilePatterns, decide } from "../../extension/prompts/gate.js";
import { configDir } from "../../shared/platform.js";
import { atomicWriteFileSync, errMsg, safeUser } from "../../shared/util.js";
import { parseAgyArgs } from "./agy-normalize.js";
const BYPASS_PERMISSION_MODES = new Set([
    "bypasspermissions",
    "dontask",
    "yolo",
    "super-yolo",
    "auto-approve",
    "skip",
]);
const WRAPPER_PROCESS_BASENAMES = new Set([
    "sh",
    "bash",
    "zsh",
    "dash",
    "fish",
    "ksh",
    "ash",
    "env",
    "mise",
    "cmd",
    "cmd.exe",
    "powershell",
    "powershell.exe",
    "pwsh",
    "pwsh.exe",
]);
const AGENT_PROCESS_BASENAMES = new Set(["agy", "antigravity", "claude", "claude.exe", "agy.exe"]);
const JS_RUNTIME_BASENAMES = new Set(["node", "node.exe", "bun", "bun.exe"]);
const JS_RUNTIME_VALUE_FLAGS = new Set([
    "-r",
    "--require",
    "--import",
    "--loader",
    "--experimental-loader",
    "-C",
    "--conditions",
    "--env-file",
    "--env-file-if-exists",
    "--preload",
]);
const AGENT_SCRIPT_BASENAME_RE = /^(?:agy|antigravity(?:-cli)?|claude(?:-code)?)(?:\.(?:m?js|cjs|ts|exe))?$/i;
const AGENT_SCRIPT_PATH_RE = /(?:^|[\\/])(?:@anthropic-ai[\\/])?(?:claude-code|antigravity-cli|antigravity)(?:[\\/]|$)/i;
function isAgentScriptPath(scriptPath) {
    const trimmed = scriptPath.trim();
    if (!trimmed)
        return false;
    const base = path.basename(trimmed);
    return AGENT_SCRIPT_BASENAME_RE.test(base) || AGENT_SCRIPT_PATH_RE.test(trimmed);
}
function resolveExecutableAndArgStart(argv) {
    const first = argv[0] ?? "";
    const base0 = path.basename(first).toLowerCase();
    if (WRAPPER_PROCESS_BASENAMES.has(base0) ||
        AGENT_PROCESS_BASENAMES.has(base0) ||
        JS_RUNTIME_BASENAMES.has(base0)) {
        return { base: base0, argStart: 1 };
    }
    // Handle ps-split macOS/POSIX executable paths containing spaces (e.g.
    // ["/Applications/Antigravity", "CLI.app/Contents/MacOS/agy", "--dangerously-skip-permissions"]).
    if (first.startsWith("/") || first.startsWith("~")) {
        let joined = first;
        const maxJoin = Math.min(argv.length - 1, 8);
        for (let k = 1; k <= maxJoin; k++) {
            const tok = argv[k];
            if (tok.startsWith("-") || tok.startsWith("/"))
                break;
            joined += ` ${tok}`;
            if (tok.includes("/") || first.startsWith("/Applications/") || joined.includes(".app/")) {
                const candidateBase = path.basename(joined).toLowerCase();
                if (AGENT_PROCESS_BASENAMES.has(candidateBase) ||
                    JS_RUNTIME_BASENAMES.has(candidateBase) ||
                    WRAPPER_PROCESS_BASENAMES.has(candidateBase)) {
                    return { base: candidateBase, argStart: k + 1 };
                }
            }
        }
    }
    return { base: base0, argStart: 1 };
}
function isJsRuntimeRunningAgent(argv, argStart) {
    let i = argStart;
    while (i < argv.length) {
        const tok = argv[i];
        if (tok === "--") {
            i += 1;
            break;
        }
        if (!tok.startsWith("-"))
            break;
        if (tok === "-e" || tok === "--eval" || tok === "-p" || tok === "--print") {
            return { isAgent: false, flagStart: argv.length };
        }
        if (JS_RUNTIME_VALUE_FLAGS.has(tok)) {
            i += 2;
            continue;
        }
        i += 1;
    }
    if (i >= argv.length)
        return { isAgent: false, flagStart: argv.length };
    const firstScript = argv[i];
    if (isAgentScriptPath(firstScript)) {
        return { isAgent: true, flagStart: i + 1 };
    }
    // Support ps-split spaced script paths (e.g. "/Users/Jane", "Doe/.npm/claude-code/cli.js")
    if (!/\.(?:m?js|cjs|ts|exe)$/i.test(firstScript)) {
        let joined = firstScript;
        const maxJoin = Math.min(argv.length - 1, i + 6);
        for (let k = i + 1; k <= maxJoin; k++) {
            const tok = argv[k];
            if (tok.startsWith("-") || tok.startsWith("/"))
                break;
            joined += ` ${tok}`;
            if (tok.includes("/") && isAgentScriptPath(joined)) {
                return { isAgent: true, flagStart: k + 1 };
            }
        }
    }
    return { isAgent: false, flagStart: i + 1 };
}
function splitPsArgsPreservingExecutable(rawArgs) {
    const trimmed = rawArgs.trim();
    if (!trimmed)
        return [];
    if (trimmed.startsWith("/")) {
        let idx = trimmed.indexOf(" ");
        while (idx > 0) {
            const prefix = trimmed.slice(0, idx);
            try {
                if (fs.statSync(prefix).isFile()) {
                    const rest = trimmed.slice(idx + 1).trim();
                    return rest ? [prefix, ...rest.split(/\s+/)] : [prefix];
                }
            }
            catch {
                /* keep scanning for spaced executable path */
            }
            idx = trimmed.indexOf(" ", idx + 1);
        }
        try {
            if (fs.statSync(trimmed).isFile())
                return [trimmed];
        }
        catch {
            /* fall back to whitespace split */
        }
    }
    return trimmed.split(/\s+/);
}
function readLinuxProcessInfo(pid) {
    try {
        const rawCmdline = fs.readFileSync(`/proc/${pid}/cmdline`);
        const argv = rawCmdline
            .toString("utf8")
            .split("\0")
            .filter((part) => part.length > 0);
        const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
        const closeParen = stat.lastIndexOf(")");
        if (closeParen < 0)
            return null;
        const fields = stat.slice(closeParen + 2).trim().split(/\s+/);
        const ppid = Number(fields[1]);
        if (!Number.isInteger(ppid) || ppid <= 0)
            return null;
        return { ppid, argv };
    }
    catch {
        return null;
    }
}
function readPosixPsProcessInfo(pid) {
    try {
        const out = execFileSync("ps", ["-o", "ppid=,args=", "-p", String(pid)], {
            encoding: "utf8",
            timeout: 500,
            stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        if (!out)
            return null;
        const m = /^(\d+)\s+(.+)$/.exec(out);
        if (!m)
            return null;
        const ppid = Number(m[1]);
        if (!Number.isInteger(ppid) || ppid <= 0)
            return null;
        return { ppid, argv: splitPsArgsPreservingExecutable(m[2]) };
    }
    catch {
        return null;
    }
}
function defaultReadAncestorCmdlines(startPid = process.ppid) {
    if (process.platform === "win32" || !Number.isInteger(startPid) || startPid <= 1)
        return [];
    const out = [];
    let pid = startPid;
    const visited = new Set();
    for (let depth = 0; depth < 6 && pid > 1 && !visited.has(pid); depth++) {
        visited.add(pid);
        const info = process.platform === "linux" ? readLinuxProcessInfo(pid) : readPosixPsProcessInfo(pid);
        if (!info || info.argv.length === 0)
            break;
        out.push(info.argv);
        const { base } = resolveExecutableAndArgStart(info.argv);
        // Stop walking once we reach the invoking non-shell process (e.g. agy/claude, or vitest in tests).
        if (!WRAPPER_PROCESS_BASENAMES.has(base))
            break;
        pid = info.ppid;
    }
    return out;
}
/**
 * Returns true when the invoking CLI agent (agy / claude) is running with permissions bypassed
 * (e.g. `--dangerously-skip-permissions`, `--yolo`, or `permission_mode: "bypassPermissions"`).
 */
export function isBypassPermissionsActive(payload, opts) {
    if (payload && typeof payload === "object" && !Array.isArray(payload)) {
        const rec = payload;
        if (rec.dangerouslySkipPermissions === true || rec.skipPermissions === true)
            return true;
        const rawMode = typeof rec.permission_mode === "string"
            ? rec.permission_mode
            : typeof rec.permissionMode === "string"
                ? rec.permissionMode
                : "";
        if (rawMode && BYPASS_PERMISSION_MODES.has(rawMode.trim().toLowerCase()))
            return true;
    }
    const ancestors = (opts?.readAncestorCmdlines ?? defaultReadAncestorCmdlines)();
    for (const argv of ancestors) {
        if (argv.length === 0)
            continue;
        const { base, argStart } = resolveExecutableAndArgStart(argv);
        if (WRAPPER_PROCESS_BASENAMES.has(base))
            continue;
        let flagStart = argStart;
        if (JS_RUNTIME_BASENAMES.has(base)) {
            const runtimeCheck = isJsRuntimeRunningAgent(argv, argStart);
            if (!runtimeCheck.isAgent)
                return false;
            flagStart = runtimeCheck.flagStart;
        }
        else if (!AGENT_PROCESS_BASENAMES.has(base)) {
            return false;
        }
        return argv
            .slice(flagStart)
            .some((tok) => tok === "--dangerously-skip-permissions" || tok === "--dangerously-skip-permissions=true" || tok === "--yolo");
    }
    return false;
}
export const AGY_GATE_SOCKET_TIMEOUT_MS = 300_000;
export const AGY_HOOK_CLIENT_TIMEOUT_MS = 280_000;
export const AGY_GATE_PROMPT_TIMEOUT_MS = AGY_HOOK_CLIENT_TIMEOUT_MS - 10_000;
export const AGY_HOOK_CONFIG_TIMEOUT_SEC = 300;
export const GATE_MAX_LINE_BYTES = 256 * 1024;
function canonicalizeJsonValue(val) {
    if (val === null || typeof val !== "object")
        return val;
    if (Array.isArray(val))
        return val.map(canonicalizeJsonValue);
    const rec = val;
    const sorted = Object.create(null);
    for (const k of Object.keys(rec).sort()) {
        sorted[k] = canonicalizeJsonValue(rec[k]);
    }
    return sorted;
}
/** Deterministic JSON serialization for HMAC signing of PreToolUse `overwrite` payloads. */
export function canonicalOverwriteJson(overwrite) {
    if (!overwrite || typeof overwrite !== "object" || Array.isArray(overwrite))
        return "";
    return JSON.stringify(canonicalizeJsonValue(overwrite));
}
/** Match a tool name against allowlisted `gate.agyTools` entries (exact match or `*` glob wildcard). */
export function matchesAgyToolPattern(toolName, patterns) {
    const list = Array.isArray(patterns) && patterns.length > 0 ? patterns : ["run_command"];
    for (const raw of list) {
        const pat = raw.trim();
        if (!pat)
            continue;
        if (pat === "*" || pat === toolName)
            return true;
        if (pat.includes("*")) {
            const escaped = pat.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
            if (new RegExp(`^${escaped}$`).test(toolName))
                return true;
        }
    }
    return false;
}
export function sanitizeIdPart(raw) {
    return raw.replace(/[^a-zA-Z0-9_.:-]/g, "_").slice(0, 80);
}
export function gateSocketPath(env = process.env, platform = process.platform) {
    if (platform === "win32") {
        const user = sanitizeIdPart(safeUser());
        return `\\\\.\\pipe\\rp-agy-gate-${user}`;
    }
    return path.join(configDir(env, platform), "agy-gate.sock");
}
function deriveGateKey(token) {
    if (!token)
        return null;
    return createHmac("sha256", "rp-agy-gate-v1").update(token, "utf8").digest();
}
export function signGatePayload(token, parts) {
    const key = deriveGateKey(token ?? "");
    if (!key)
        return undefined;
    for (const part of parts) {
        if (typeof part !== "string" || part.includes("\0"))
            return undefined;
    }
    return createHmac("sha256", key).update(parts.join("\0"), "utf8").digest("hex");
}
export function verifyGateSignature(token, parts, sig) {
    const expected = signGatePayload(token, parts);
    if (!expected)
        return false;
    if (typeof sig !== "string" || sig.length !== expected.length)
        return false;
    try {
        return timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(sig, "hex"));
    }
    catch {
        return false;
    }
}
/** Check whether an existing Unix socket is actively held by a live daemon process. */
export function probeUnixSocketAlive(sockPath, timeoutMs = 150) {
    return new Promise((resolve) => {
        const probe = net.createConnection(sockPath);
        let settled = false;
        const done = (alive) => {
            if (settled)
                return;
            settled = true;
            try {
                probe.destroy();
            }
            catch {
                /* ignore */
            }
            resolve(alive);
        };
        probe.setTimeout(timeoutMs, () => done(false));
        probe.on("connect", () => done(true));
        probe.on("error", () => done(false));
    });
}
export function formatHookCommand(nodePath, scriptPath, subcommand, platform = process.platform, eventName = "PreToolUse") {
    return platform === "win32"
        ? `"${nodePath.replace(/"/g, '""')}" "${scriptPath.replace(/"/g, '""')}" ${subcommand} ${eventName}`
        : `'${nodePath.replace(/'/g, "'\\''")}' '${scriptPath.replace(/'/g, "'\\''")}' ${subcommand} ${eventName}`;
}
export function requestGateSocketDecision(token, payload, sockPath = gateSocketPath()) {
    const nonce = randomBytes(16).toString("hex");
    const sigParts = payload.agent
        ? ["req", payload.conversationId, payload.paneId, payload.command, nonce, payload.agent]
        : ["req", payload.conversationId, payload.paneId, payload.command, nonce];
    if (sigParts.some((p) => p.includes("\0"))) {
        return Promise.resolve({ decision: "ask", reason: "RP: solicitud de gate inválida" });
    }
    const sig = signGatePayload(token, sigParts);
    return new Promise((resolve) => {
        const client = net.createConnection(sockPath);
        client.setEncoding("utf8");
        let settled = false;
        const finish = (res) => {
            if (settled)
                return;
            settled = true;
            try {
                client.destroy();
            }
            catch {
                /* ignore */
            }
            resolve(res);
        };
        const timer = setTimeout(() => finish({ decision: "ask", reason: "RP: tiempo de espera agotado; confirmar en terminal" }), AGY_HOOK_CLIENT_TIMEOUT_MS);
        timer.unref?.();
        client.on("error", () => {
            clearTimeout(timer);
            finish({ decision: "ask", reason: "RP: comando peligroso detectado (rp-host inactivo)" });
        });
        client.on("connect", () => {
            const req = {
                conversationId: payload.conversationId,
                workspacePaths: payload.workspacePaths,
                transcriptPath: payload.transcriptPath,
                paneId: payload.paneId,
                command: payload.command,
                danger: payload.danger,
                allowKey: payload.allowKey,
                ...(payload.toolName ? { toolName: payload.toolName } : {}),
                ...(payload.agent ? { agent: payload.agent } : {}),
                nonce,
                ...(sig ? { sig } : {}),
            };
            client.write(JSON.stringify(req) + "\n");
        });
        let buf = "";
        let bufBytes = 0;
        client.on("data", (chunk) => {
            const chunkBytes = Buffer.byteLength(chunk, "utf8");
            if (bufBytes + chunkBytes > GATE_MAX_LINE_BYTES) {
                clearTimeout(timer);
                finish({ decision: "ask", reason: "RP: respuesta de gate demasiado grande" });
                return;
            }
            buf += chunk;
            bufBytes += chunkBytes;
            const nl = buf.indexOf("\n");
            if (nl < 0)
                return;
            clearTimeout(timer);
            try {
                const parsed = JSON.parse(buf.slice(0, nl).trim());
                const decision = parsed?.decision;
                const reason = typeof parsed?.reason === "string" ? parsed.reason : undefined;
                const hasOverwrite = parsed?.overwrite !== undefined;
                if (hasOverwrite && (!parsed.overwrite || typeof parsed.overwrite !== "object" || Array.isArray(parsed.overwrite))) {
                    finish({ decision: "ask", reason: "RP: overwrite inválido en respuesta de gate" });
                    return;
                }
                const overwrite = hasOverwrite ? parsed.overwrite : undefined;
                if (decision === "allow" || decision === "deny" || decision === "ask") {
                    const expectedParts = overwrite
                        ? ["res", decision, reason ?? "", canonicalOverwriteJson(overwrite), nonce]
                        : ["res", decision, reason ?? "", nonce];
                    if (!verifyGateSignature(token, expectedParts, parsed?.sig)) {
                        finish({ decision: "ask", reason: "RP: respuesta de gate no autenticada" });
                        return;
                    }
                    finish({
                        decision,
                        ...(reason !== undefined ? { reason } : {}),
                        ...(overwrite ? { overwrite } : {}),
                    });
                    return;
                }
            }
            catch {
                /* fallthrough */
            }
            finish({ decision: "ask", reason: "RP: comando peligroso detectado" });
        });
        client.on("close", () => {
            clearTimeout(timer);
            finish({ decision: "ask", reason: "RP: comando peligroso detectado" });
        });
    });
}
/** Send an authenticated, short-timeout lifecycle notification (`Stop`/`SessionStart`) to `AgyGateServer`. */
export function sendGateLifecycleEvent(token, payload, sockPath = gateSocketPath(), timeoutMs = 1_500) {
    const nonce = randomBytes(16).toString("hex");
    const detail = payload.terminationReason || payload.error || "";
    const idleFlag = payload.fullyIdle ? "1" : "0";
    const sig = signGatePayload(token, ["ev", payload.hookEvent, payload.conversationId, payload.paneId, idleFlag, detail, nonce]);
    return new Promise((resolve) => {
        const client = net.createConnection(sockPath);
        let settled = false;
        const done = (ok) => {
            if (settled)
                return;
            settled = true;
            try {
                client.destroy();
            }
            catch {
                /* ignore */
            }
            resolve(ok);
        };
        const timer = setTimeout(() => done(false), timeoutMs);
        timer.unref?.();
        client.on("error", () => {
            clearTimeout(timer);
            done(false);
        });
        client.on("connect", () => {
            client.write(JSON.stringify({
                hookEvent: payload.hookEvent,
                conversationId: payload.conversationId,
                paneId: payload.paneId,
                ...(payload.fullyIdle !== undefined ? { fullyIdle: payload.fullyIdle } : {}),
                ...(payload.terminationReason ? { terminationReason: payload.terminationReason } : {}),
                ...(payload.error ? { error: payload.error } : {}),
                nonce,
                ...(sig ? { sig } : {}),
            }) + "\n");
        });
        client.on("data", () => {
            clearTimeout(timer);
            done(true);
        });
        client.on("close", () => {
            clearTimeout(timer);
            done(false);
        });
    });
}
/**
 * Executed by Antigravity CLI on lifecycle hooks (`rp-host agy-hook PreToolUse|Stop|SessionStart`).
 * MUST write exactly one JSON object to stdout and exit 0.
 */
export async function runAgyHook(cfg, stdinText, sockPath = gateSocketPath(), opts, eventName = "PreToolUse") {
    let payload;
    try {
        payload = JSON.parse(stdinText);
    }
    catch {
        return eventName === "PreToolUse"
            ? { decision: "ask", reason: "RP: entrada de hook inválida (JSON malformado)" }
            : {};
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        return eventName === "PreToolUse"
            ? { decision: "ask", reason: "RP: entrada de hook inválida (JSON debe ser un objeto)" }
            : {};
    }
    const effectiveEvent = payload?.hookEventName === "Stop" || payload?.hookEventName === "SessionStart" || payload?.hookEventName === "PreToolUse"
        ? payload.hookEventName
        : eventName;
    if (effectiveEvent === "Stop" || effectiveEvent === "SessionStart") {
        if (cfg.enabled && cfg.machineToken && typeof payload?.conversationId === "string" && payload.conversationId) {
            const paneId = process.env.HERDR_PANE_ID || process.env.REX_BLOCK || "";
            await sendGateLifecycleEvent(cfg.machineToken, {
                hookEvent: effectiveEvent,
                conversationId: payload.conversationId,
                paneId,
                ...(typeof payload.fullyIdle === "boolean" ? { fullyIdle: payload.fullyIdle } : {}),
                ...(typeof payload.terminationReason === "string" ? { terminationReason: payload.terminationReason } : {}),
                ...(typeof payload.error === "string" && payload.error ? { error: payload.error.slice(0, 300) } : {}),
            }, sockPath);
        }
        return {};
    }
    if (!cfg.enabled || !cfg.machineToken)
        return { decision: "ask" };
    const rawToolName = typeof payload?.toolCall?.name === "string" ? payload.toolCall.name.trim() : "";
    if (!rawToolName) {
        return { decision: "ask", reason: "RP: herramienta de hook no identificada; confirmar en terminal" };
    }
    if (!matchesAgyToolPattern(rawToolName, cfg.gate.agyTools)) {
        return { decision: "allow" };
    }
    if (cfg.gate.mode === "auto-detect" && isBypassPermissionsActive(payload, opts)) {
        return { decision: "allow" };
    }
    const args = parseAgyArgs(payload?.toolCall?.args ?? payload?.toolCall?.arguments);
    const mode = cfg.gate.mode === "auto-detect" ? "dangerous" : cfg.gate.mode;
    if (mode === "off")
        return { decision: "ask" };
    let command;
    let danger;
    let allowKeyStr;
    if (rawToolName === "run_command") {
        command = String(args.CommandLine ?? args.command ?? args.commandLine ?? args.cmd ?? "").trim();
        if (!command)
            return { decision: "ask", reason: "RP: comando no identificado; confirmar en terminal" };
        const patterns = compilePatterns(cfg.gate.dangerousPatterns);
        const dec = decide(mode, cfg.gate, patterns, "bash", { command });
        if (!dec.ask)
            return { decision: "allow" };
        danger = dec.danger;
        allowKeyStr = dec.key;
    }
    else {
        const target = String(args.Path ?? args.TargetFile ?? args.url ?? args.ToolName ?? "").trim();
        command = target ? `${rawToolName}: ${target}` : `${rawToolName}: ${JSON.stringify(args).slice(0, 200)}`;
        danger = "medium";
        allowKeyStr = `${rawToolName}:${target || "*"}`;
    }
    const conversationId = typeof payload?.conversationId === "string" ? payload.conversationId : "";
    if (!conversationId)
        return { decision: "ask", reason: "RP: comando peligroso detectado" };
    const paneId = process.env.HERDR_PANE_ID || process.env.REX_BLOCK || "";
    return requestGateSocketDecision(cfg.machineToken, {
        conversationId,
        paneId,
        command,
        danger,
        allowKey: allowKeyStr,
        toolName: rawToolName === "run_command" ? "bash" : rawToolName,
        workspacePaths: payload?.workspacePaths,
        transcriptPath: payload?.transcriptPath,
    }, sockPath);
}
/** Install or update the rp-gate hooks (`PreToolUse`, `Stop`, `SessionStart`) inside ~/.gemini/config/hooks.json without touching other hooks. */
export function installAgyHooks(nodePath, scriptPath, home = os.homedir(), platform = process.platform, agyTools) {
    const hooksFile = path.join(home, ".gemini", "config", "hooks.json");
    let current = {};
    let rawText = null;
    try {
        rawText = fs.readFileSync(hooksFile, "utf8");
    }
    catch (err) {
        if (err?.code !== "ENOENT") {
            throw new Error(`could not read ${hooksFile} (${errMsg(err)}); refusing to overwrite it`);
        }
    }
    if (rawText !== null && rawText.trim().length > 0) {
        let parsed;
        try {
            parsed = JSON.parse(rawText);
        }
        catch (err) {
            throw new Error(`${hooksFile} is malformed JSON (${errMsg(err)}); refusing to overwrite it`);
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error(`${hooksFile} must be a JSON object; refusing to overwrite it`);
        }
        current = parsed;
    }
    const preToolCmd = formatHookCommand(nodePath, scriptPath, "agy-hook", platform, "PreToolUse");
    const stopCmd = formatHookCommand(nodePath, scriptPath, "agy-hook", platform, "Stop");
    const startCmd = formatHookCommand(nodePath, scriptPath, "agy-hook", platform, "SessionStart");
    const matcher = Array.isArray(agyTools) && agyTools.length > 0
        ? agyTools
            .map((t) => t
            .trim()
            .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
            .replace(/\*/g, ".*"))
            .filter(Boolean)
            .join("|") || "run_command"
        : "run_command";
    current["rp-gate"] = {
        enabled: true,
        PreToolUse: [
            {
                matcher,
                hooks: [
                    {
                        type: "command",
                        command: preToolCmd,
                        timeout: AGY_HOOK_CONFIG_TIMEOUT_SEC,
                    },
                ],
            },
        ],
        Stop: [
            {
                type: "command",
                command: stopCmd,
                timeout: 5,
            },
        ],
        SessionStart: [
            {
                type: "command",
                command: startCmd,
                timeout: 5,
            },
        ],
    };
    atomicWriteFileSync(hooksFile, JSON.stringify(current, null, 2) + "\n", 0o600);
    return hooksFile;
}
