// Claude Code PreToolUse hook entrypoint and ~/.claude/settings.json hook installer.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compilePatterns, decide } from "../../extension/prompts/gate.js";
import { SAFE_CONV_ID_RE, atomicWriteFileSync } from "../../shared/util.js";
import { AGY_HOOK_CONFIG_TIMEOUT_SEC, formatHookCommand, gateSocketPath, requestGateSocketDecision, } from "./agy-hooks.js";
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
export async function runClaudeHook(cfg, stdinText, sockPath = gateSocketPath()) {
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
    const rawToolName = String(payload?.tool_name ?? "");
    if (rawToolName !== "Bash") {
        return toClaudeHookOutput({ decision: "allow" });
    }
    const toolInput = payload?.tool_input && typeof payload.tool_input === "object" ? payload.tool_input : {};
    const command = String(toolInput.command ?? "").trim();
    if (!command) {
        return toClaudeHookOutput({ decision: "ask", reason: "RP: command not identified; confirm in terminal" });
    }
    const mode = cfg.gate.mode === "auto-detect" ? "dangerous" : cfg.gate.mode;
    if (mode === "off") {
        return toClaudeHookOutput({ decision: "ask" });
    }
    const patterns = compilePatterns(cfg.gate.dangerousPatterns);
    const dec = decide(mode, cfg.gate, patterns, "bash", { command });
    if (!dec.ask) {
        return toClaudeHookOutput({ decision: "allow" });
    }
    const sessionId = typeof payload?.session_id === "string" ? payload.session_id.trim() : "";
    if (!sessionId || !SAFE_CONV_ID_RE.test(sessionId)) {
        return toClaudeHookOutput({ decision: "ask", reason: "RP: dangerous command detected" });
    }
    const paneId = process.env.HERDR_PANE_ID || process.env.REX_BLOCK || "";
    const cwd = typeof payload?.cwd === "string" && payload.cwd.trim() ? [payload.cwd.trim()] : undefined;
    const transcriptPath = typeof payload?.transcript_path === "string" ? payload.transcript_path : undefined;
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
function isRpClaudeHookEntry(entry) {
    if (!entry || typeof entry !== "object")
        return false;
    const hooks = entry.hooks;
    if (!Array.isArray(hooks))
        return false;
    return hooks.some((h) => h && typeof h === "object" && typeof h.command === "string" && h.command.includes(CLAUDE_HOOK_MARKER));
}
/**
 * Install or update the RemotePi PreToolUse Bash hook inside `~/.claude/settings.json`
 * while preserving all existing settings and non-RP hooks. Refuses to clobber corrupt JSON.
 */
export function installClaudeHooks(nodePath, scriptPath, home = os.homedir(), platform = process.platform) {
    const settingsFile = path.join(home, ".claude", "settings.json");
    let current = {};
    if (fs.existsSync(settingsFile)) {
        const raw = fs.readFileSync(settingsFile, "utf8");
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error(`Invalid Claude settings.json structure: ${settingsFile}`);
        }
        current = parsed;
    }
    const hooksObj = current.hooks && typeof current.hooks === "object" && !Array.isArray(current.hooks)
        ? { ...current.hooks }
        : {};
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
    const existingIdx = existingPre.findIndex(isRpClaudeHookEntry);
    if (existingIdx >= 0) {
        existingPre[existingIdx] = rpEntry;
    }
    else {
        existingPre.push(rpEntry);
    }
    hooksObj.PreToolUse = existingPre;
    current.hooks = hooksObj;
    atomicWriteFileSync(settingsFile, JSON.stringify(current, null, 2) + "\n", 0o600);
    return settingsFile;
}
