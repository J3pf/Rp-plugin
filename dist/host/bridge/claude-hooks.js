// Claude Code PreToolUse hook entrypoint and ~/.claude/settings.json hook installer.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compilePatterns, decide } from "../../extension/prompts/gate.js";
import { SAFE_CONV_ID_RE, atomicWriteFileSync } from "../../shared/util.js";
import { AGY_HOOK_CONFIG_TIMEOUT_SEC, formatHookCommand, gateSocketPath, isBypassPermissionsActive, requestGateSocketDecision, } from "./agy-hooks.js";
const CLAUDE_HOOK_MARKER = "claude-hook PreToolUse";
export function toClaudeHookOutput(decision) {
    return {
        hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: decision.decision,
            ...(decision.reason !== undefined ? { permissionDecisionReason: decision.reason } : {}),
        },
    };
}
/**
 * Executed by Claude Code on `PreToolUse` (`rp-host claude-hook PreToolUse`).
 * MUST write exactly one Claude Code `hookSpecificOutput` JSON object to stdout and exit 0.
 */
export async function runClaudeHook(cfg, stdinText, sockPath = gateSocketPath(), opts) {
    if (!cfg.enabled || !cfg.machineToken) {
        return toClaudeHookOutput({ decision: "ask" });
    }
    let payload;
    try {
        payload = JSON.parse(stdinText);
    }
    catch {
        return toClaudeHookOutput({ decision: "ask", reason: "RP: invalid hook input (malformed JSON)" });
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        return toClaudeHookOutput({ decision: "ask", reason: "RP: invalid hook input (expected JSON object)" });
    }
    const rec = payload;
    if (typeof rec.tool_name !== "string" || !rec.tool_name.trim()) {
        return toClaudeHookOutput({ decision: "ask", reason: "RP: tool name not identified; confirm in terminal" });
    }
    if (cfg.gate.mode === "auto-detect" && isBypassPermissionsActive(payload, opts)) {
        return toClaudeHookOutput({ decision: "allow" });
    }
    const mode = cfg.gate.mode === "auto-detect" ? "dangerous" : cfg.gate.mode;
    if (mode === "off") {
        return toClaudeHookOutput({ decision: "ask" });
    }
    const rawToolName = rec.tool_name.trim();
    if (rawToolName !== "Bash") {
        return toClaudeHookOutput({ decision: "ask" });
    }
    const toolInput = rec.tool_input && typeof rec.tool_input === "object" && !Array.isArray(rec.tool_input)
        ? rec.tool_input
        : null;
    const command = toolInput && typeof toolInput.command === "string" ? toolInput.command.trim() : "";
    if (!command) {
        return toClaudeHookOutput({ decision: "ask", reason: "RP: command not identified; confirm in terminal" });
    }
    const patterns = compilePatterns(cfg.gate.dangerousPatterns);
    const dec = decide(mode, cfg.gate, patterns, "bash", { command });
    if (!dec.ask) {
        return toClaudeHookOutput({ decision: "allow" });
    }
    const sessionId = typeof rec.session_id === "string" ? rec.session_id.trim() : "";
    if (!sessionId || !SAFE_CONV_ID_RE.test(sessionId)) {
        return toClaudeHookOutput({ decision: "ask", reason: "RP: dangerous command detected" });
    }
    const paneId = process.env.HERDR_PANE_ID || process.env.REX_BLOCK || "";
    const cwd = typeof rec.cwd === "string" && rec.cwd.trim() ? [rec.cwd.trim()] : undefined;
    const transcriptPath = typeof rec.transcript_path === "string" ? rec.transcript_path : undefined;
    const decision = await requestGateSocketDecision(cfg.machineToken, {
        conversationId: sessionId,
        paneId,
        command,
        danger: dec.danger,
        allowKey: dec.key,
        workspacePaths: cwd,
        transcriptPath,
        agent: "claude",
    }, sockPath);
    return toClaudeHookOutput(decision);
}
function isRpClaudeHookItem(item) {
    if (!item || typeof item !== "object" || Array.isArray(item))
        return false;
    const cmd = item.command;
    return typeof cmd === "string" && cmd.includes(CLAUDE_HOOK_MARKER);
}
/**
 * Install or update the RemotePi PreToolUse Bash hook inside `~/.claude/settings.json`
 * while preserving all existing settings and non-RP hooks. Refuses to clobber corrupt JSON.
 */
export function installClaudeHooks(nodePath, scriptPath, home = os.homedir(), platform = process.platform) {
    const settingsFile = path.join(home, ".claude", "settings.json");
    let current = {};
    let raw = null;
    try {
        raw = fs.readFileSync(settingsFile, "utf8");
    }
    catch (e) {
        if (e?.code !== "ENOENT") {
            throw e;
        }
    }
    if (raw !== null && raw.trim() !== "") {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error(`Invalid Claude settings.json structure: ${settingsFile}`);
        }
        current = parsed;
    }
    if (current.hooks !== undefined && (!current.hooks || typeof current.hooks !== "object" || Array.isArray(current.hooks))) {
        throw new Error(`Invalid Claude settings.json hooks object: ${settingsFile}`);
    }
    const hooksObj = current.hooks && typeof current.hooks === "object"
        ? { ...current.hooks }
        : {};
    if (hooksObj.PreToolUse !== undefined && !Array.isArray(hooksObj.PreToolUse)) {
        throw new Error(`Invalid Claude settings.json hooks.PreToolUse array: ${settingsFile}`);
    }
    const existingPre = Array.isArray(hooksObj.PreToolUse) ? [...hooksObj.PreToolUse] : [];
    const hookCommand = formatHookCommand(nodePath, scriptPath, "claude-hook", platform);
    const rpEntry = {
        matcher: "Bash",
        hooks: [
            {
                type: "command",
                command: hookCommand,
                timeout: AGY_HOOK_CONFIG_TIMEOUT_SEC,
            },
        ],
    };
    const nextPre = [];
    let rpPlaced = false;
    for (const rawEntry of existingPre) {
        if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
            nextPre.push(rawEntry);
            continue;
        }
        const entry = rawEntry;
        if (!Array.isArray(entry.hooks)) {
            nextPre.push(rawEntry);
            continue;
        }
        if (!entry.hooks.some(isRpClaudeHookItem)) {
            nextPre.push(rawEntry);
            continue;
        }
        const remainingHooks = entry.hooks.filter((h) => !isRpClaudeHookItem(h));
        if (remainingHooks.length > 0) {
            nextPre.push({ ...entry, hooks: remainingHooks });
        }
        else if (!rpPlaced && entry.matcher === "Bash") {
            nextPre.push(rpEntry);
            rpPlaced = true;
        }
    }
    if (!rpPlaced) {
        nextPre.push(rpEntry);
    }
    hooksObj.PreToolUse = nextPre;
    current.hooks = hooksObj;
    atomicWriteFileSync(settingsFile, JSON.stringify(current, null, 2) + "\n", 0o600);
    return settingsFile;
}
