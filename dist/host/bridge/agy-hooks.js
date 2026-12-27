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
        return { ppid, argv: m[2].trim().split(/\s+/) };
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
        const base = path.basename(info.argv[0]).toLowerCase();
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
        const base = path.basename(argv[0]).toLowerCase();
        if (WRAPPER_PROCESS_BASENAMES.has(base))
            continue;
        if (!AGENT_PROCESS_BASENAMES.has(base))
            return false;
        return argv.some((tok) => tok === "--dangerously-skip-permissions" || tok === "--yolo");
    }
    return false;
}
export const AGY_GATE_SOCKET_TIMEOUT_MS = 300_000;
export const AGY_HOOK_CLIENT_TIMEOUT_MS = 280_000;
export const AGY_GATE_PROMPT_TIMEOUT_MS = AGY_HOOK_CLIENT_TIMEOUT_MS - 10_000;
export const AGY_HOOK_CONFIG_TIMEOUT_SEC = 300;
export const GATE_MAX_LINE_BYTES = 256 * 1024;
/** Deterministic JSON serialization for HMAC signing of PreToolUse `overwrite` payloads. */
export function canonicalOverwriteJson(overwrite) {
    if (!overwrite || typeof overwrite !== "object" || Array.isArray(overwrite))
        return "";
    const sorted = {};
    for (const k of Object.keys(overwrite).sort()) {
        sorted[k] = overwrite[k];
    }
    return JSON.stringify(sorted);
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
        client.on("data", (chunk) => {
            if (buf.length + chunk.length > GATE_MAX_LINE_BYTES) {
                clearTimeout(timer);
                finish({ decision: "ask", reason: "RP: respuesta de gate demasiado grande" });
                return;
            }
            buf += chunk;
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
    const rawToolName = String(payload?.toolCall?.name ?? "");
    if (!rawToolName || !matchesAgyToolPattern(rawToolName, cfg.gate.agyTools)) {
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
