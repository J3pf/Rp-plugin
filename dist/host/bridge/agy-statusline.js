// Antigravity CLI (agy v1.6.4+) statusLine telemetry capture, passive piquota ingestion,
// and lossless user-script chaining.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openRegularNoFollow, readRegularFileNoFollow } from "../../shared/path-guard.js";
import { configDir as resolveRpConfigDir } from "../../shared/platform.js";
import { LruMap, SAFE_CONV_ID_RE, atomicWriteFileSync } from "../../shared/util.js";
import { bundledPiquotaScript } from "../quota.js";
export const AGY_STATUSLINE_MAX_STDIN_BYTES = 64 * 1024;
export const AGY_TELEMETRY_TTL_MS = 10 * 60 * 1000;
export const AGY_TELEMETRY_PRUNE_MS = 30 * 60 * 1000;
export const AGY_TELEMETRY_PRUNE_INTERVAL_MS = 60_000;
export const AGY_PIQUOTA_INGEST_COOLDOWN_MS = 5_000;
const MAX_SETTINGS_READ_BYTES = 256 * 1024;
const MAX_CHAIN_FILE_BYTES = 16 * 1024;
const lastTelemetryPruneAt = new LruMap(32);
export function defaultRpConfigDir(home, env, platform = process.platform) {
    const effectiveHome = home ?? os.homedir();
    const effectiveEnv = env ?? (home !== undefined && home !== os.homedir() ? {} : process.env);
    return resolveRpConfigDir(effectiveEnv, platform, effectiveHome);
}
export function agyTelemetryDir(configDir = defaultRpConfigDir()) {
    return path.join(configDir, "agy-telemetry");
}
export function agyStatuslineChainPath(configDir = defaultRpConfigDir()) {
    return path.join(configDir, "agy-statusline-chain.json");
}
export function agyPiquotaIngestStampPath(configDir = defaultRpConfigDir()) {
    return path.join(configDir, "piquota-ingest.stamp");
}
export function agySettingsPath(home = os.homedir()) {
    return path.join(home, ".gemini", "antigravity-cli", "settings.json");
}
function quoteShellArg(arg, platform = process.platform) {
    if (platform === "win32") {
        return `"${arg.replace(/"/g, '\\"')}"`;
    }
    return `'${arg.replace(/'/g, "'\\''")}'`;
}
export function formatAgyStatuslineCommand(nodePath, scriptPath, platform = process.platform) {
    return `${quoteShellArg(nodePath, platform)} ${quoteShellArg(scriptPath, platform)} agy-statusline`;
}
export function isRpStatuslineCommand(cmd) {
    if (typeof cmd !== "string")
        return false;
    return /\bagy-statusline\b/.test(cmd) && /(?:rp-host|Rp-plugin|pi-rp)/i.test(cmd);
}
function shouldSpawnPiquotaIngest(configDir, nowMs, cooldownMs) {
    if (cooldownMs <= 0)
        return true;
    const stampPath = agyPiquotaIngestStampPath(configDir);
    const opened = openRegularNoFollow(stampPath);
    if (opened) {
        const { fd, st } = opened;
        try {
            const readLen = Math.min(st.size, 64);
            const buf = Buffer.allocUnsafe(readLen);
            const n = readLen > 0 ? fs.readSync(fd, buf, 0, readLen, 0) : 0;
            const raw = n > 0 ? buf.subarray(0, n).toString("utf8").trim() : "";
            const parsed = Number(raw);
            const ts = Number.isFinite(parsed) && parsed > 0 ? parsed : st.mtimeMs;
            if (ts <= nowMs && nowMs - ts < cooldownMs) {
                return false;
            }
        }
        catch {
            /* ignore read errors -> allow spawn */
        }
        finally {
            try {
                fs.closeSync(fd);
            }
            catch {
                /* ignore */
            }
        }
    }
    try {
        atomicWriteFileSync(stampPath, String(Math.floor(nowMs)), 0o600);
    }
    catch {
        /* best effort */
    }
    return true;
}
function sliceUtf8Bytes(text, maxBytes) {
    if (Buffer.byteLength(text, "utf8") <= maxBytes)
        return text;
    const buf = Buffer.from(text, "utf8").subarray(0, maxBytes);
    let end = buf.length;
    let continuations = 0;
    let leadIdx = end - 1;
    while (leadIdx >= 0 && continuations < 3 && (buf[leadIdx] & 0xc0) === 0x80) {
        leadIdx--;
        continuations++;
    }
    if (leadIdx >= 0) {
        const lead = buf[leadIdx];
        let expected = 1;
        if ((lead & 0xe0) === 0xc0)
            expected = 2;
        else if ((lead & 0xf0) === 0xe0)
            expected = 3;
        else if ((lead & 0xf8) === 0xf0)
            expected = 4;
        if (end - leadIdx < expected)
            end = leadIdx;
    }
    return buf.subarray(0, end).toString("utf8");
}
function toFiniteNonNeg(v) {
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0)
        return undefined;
    return Math.round(v);
}
function trimNonEmpty(v, maxLen = 256) {
    if (typeof v !== "string")
        return undefined;
    const s = v.trim();
    if (!s)
        return undefined;
    return s.length > maxLen ? s.slice(0, maxLen) : s;
}
export function parseAgyStatuslinePayload(stdinText, nowMs = Date.now()) {
    if (!stdinText || Buffer.byteLength(stdinText, "utf8") > AGY_STATUSLINE_MAX_STDIN_BYTES) {
        return { telemetry: null, hasQuota: false };
    }
    let raw;
    try {
        const parsed = JSON.parse(stdinText);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return { telemetry: null, hasQuota: false };
        }
        raw = parsed;
    }
    catch {
        return { telemetry: null, hasQuota: false };
    }
    const hasQuota = Boolean(raw.quota && typeof raw.quota === "object" && !Array.isArray(raw.quota));
    const convId = trimNonEmpty(raw.conversation_id ?? raw.session_id, 128);
    if (!convId || !SAFE_CONV_ID_RE.test(convId)) {
        return { telemetry: null, hasQuota };
    }
    const modelObj = raw.model && typeof raw.model === "object" && !Array.isArray(raw.model)
        ? raw.model
        : null;
    const ctxObj = raw.context_window && typeof raw.context_window === "object" && !Array.isArray(raw.context_window)
        ? raw.context_window
        : null;
    const agentObj = raw.agent && typeof raw.agent === "object" && !Array.isArray(raw.agent)
        ? raw.agent
        : null;
    const modelId = trimNonEmpty(modelObj?.id, 128);
    const modelDisplayName = trimNonEmpty(modelObj?.display_name, 128);
    const effort = trimNonEmpty(modelObj?.effort, 32)?.toLowerCase();
    const conversationTitle = trimNonEmpty(raw.conversation_title, 200);
    const transcriptPath = trimNonEmpty(raw.transcript_path, 512);
    const cwd = trimNonEmpty(raw.cwd, 512);
    const agentName = trimNonEmpty(agentObj?.name, 128);
    const exceeds200k = typeof raw.exceeds_200k_tokens === "boolean" ? raw.exceeds_200k_tokens : undefined;
    let contextWindow;
    let usedPercent;
    let contextTokens;
    if (ctxObj) {
        const rawWin = toFiniteNonNeg(ctxObj.context_window_size);
        if (rawWin && rawWin > 0)
            contextWindow = rawWin;
        const rawPct = typeof ctxObj.used_percentage === "number" && Number.isFinite(ctxObj.used_percentage)
            ? Math.min(100, Math.max(0, Math.round(ctxObj.used_percentage)))
            : undefined;
        if (rawPct !== undefined)
            usedPercent = rawPct;
        const cur = ctxObj.current_usage && typeof ctxObj.current_usage === "object" && !Array.isArray(ctxObj.current_usage)
            ? ctxObj.current_usage
            : null;
        if (cur) {
            const sum = (toFiniteNonNeg(cur.input_tokens) ?? 0) +
                (toFiniteNonNeg(cur.cache_creation_input_tokens) ?? 0) +
                (toFiniteNonNeg(cur.cache_read_input_tokens) ?? 0) +
                (toFiniteNonNeg(cur.output_tokens) ?? 0);
            if (sum > 0)
                contextTokens = sum;
        }
        if (contextTokens === undefined) {
            const totalIn = toFiniteNonNeg(ctxObj.total_input_tokens) ?? 0;
            const totalOut = toFiniteNonNeg(ctxObj.total_output_tokens) ?? 0;
            if (totalIn + totalOut > 0) {
                contextTokens = totalIn + totalOut;
            }
            else if (contextWindow && usedPercent !== undefined && usedPercent > 0) {
                contextTokens = Math.round((contextWindow * usedPercent) / 100);
            }
        }
        if (usedPercent === undefined && contextTokens !== undefined && contextWindow && contextWindow > 0) {
            usedPercent = Math.min(100, Math.max(0, Math.round((contextTokens / contextWindow) * 100)));
        }
    }
    return {
        hasQuota,
        telemetry: {
            conversationId: convId,
            ...(conversationTitle ? { conversationTitle } : {}),
            ...(transcriptPath ? { transcriptPath } : {}),
            ...(cwd ? { cwd } : {}),
            ...(modelId ? { modelId } : {}),
            ...(modelDisplayName ? { modelDisplayName } : {}),
            ...(effort ? { effort } : {}),
            ...(agentName ? { agentName } : {}),
            ...(contextTokens !== undefined ? { contextTokens } : {}),
            ...(contextWindow !== undefined ? { contextWindow } : {}),
            ...(usedPercent !== undefined ? { usedPercent } : {}),
            ...(exceeds200k !== undefined ? { exceeds200k } : {}),
            updatedAt: nowMs,
        },
    };
}
export function writeAgyStatuslineTelemetry(telemetry, configDir = defaultRpConfigDir(), nowMs = Date.now()) {
    if (!SAFE_CONV_ID_RE.test(telemetry.conversationId))
        return null;
    const dir = agyTelemetryDir(configDir);
    const filePath = path.join(dir, `${telemetry.conversationId}.json`);
    atomicWriteFileSync(filePath, JSON.stringify(telemetry) + "\n", 0o600);
    const lastPruned = lastTelemetryPruneAt.get(configDir);
    if (lastPruned === undefined || nowMs < lastPruned || nowMs - lastPruned >= AGY_TELEMETRY_PRUNE_INTERVAL_MS) {
        lastTelemetryPruneAt.set(configDir, nowMs);
        pruneStaleAgyTelemetry(configDir, nowMs);
    }
    return filePath;
}
export function pruneStaleAgyTelemetry(configDir = defaultRpConfigDir(), nowMs = Date.now(), maxAgeMs = AGY_TELEMETRY_PRUNE_MS) {
    const dir = agyTelemetryDir(configDir);
    let entries;
    try {
        entries = fs.readdirSync(dir);
    }
    catch {
        return 0;
    }
    let removed = 0;
    for (const name of entries) {
        if (!name.endsWith(".json") && !name.endsWith(".tmp"))
            continue;
        const full = path.join(dir, name);
        try {
            const st = fs.lstatSync(full);
            if (st.isSymbolicLink() || !st.isFile())
                continue;
            if (nowMs - st.mtimeMs > maxAgeMs) {
                fs.unlinkSync(full);
                removed += 1;
            }
        }
        catch {
            /* ignore */
        }
    }
    return removed;
}
export function readAgyStatuslineTelemetry(conversationId, home = os.homedir(), maxAgeMs = AGY_TELEMETRY_TTL_MS, nowMs = Date.now()) {
    if (!conversationId || !SAFE_CONV_ID_RE.test(conversationId))
        return null;
    const filePath = path.join(agyTelemetryDir(defaultRpConfigDir(home)), `${conversationId}.json`);
    try {
        const buf = readRegularFileNoFollow(filePath, AGY_STATUSLINE_MAX_STDIN_BYTES);
        if (!buf)
            return null;
        const parsed = JSON.parse(buf.toString("utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
            return null;
        const raw = parsed;
        if (typeof raw.conversationId !== "string" || raw.conversationId.toLowerCase() !== conversationId.toLowerCase()) {
            return null;
        }
        if (typeof raw.updatedAt !== "number" ||
            !Number.isFinite(raw.updatedAt) ||
            raw.updatedAt < 0 ||
            raw.updatedAt > nowMs ||
            nowMs - raw.updatedAt > maxAgeMs) {
            return null;
        }
        const conversationTitle = trimNonEmpty(raw.conversationTitle, 200);
        const transcriptPath = trimNonEmpty(raw.transcriptPath, 512);
        const cwd = trimNonEmpty(raw.cwd, 512);
        const modelId = trimNonEmpty(raw.modelId, 128);
        const modelDisplayName = trimNonEmpty(raw.modelDisplayName, 128);
        const effort = trimNonEmpty(raw.effort, 32);
        const agentName = trimNonEmpty(raw.agentName, 128);
        const contextTokens = toFiniteNonNeg(raw.contextTokens);
        const rawWin = toFiniteNonNeg(raw.contextWindow);
        const contextWindow = rawWin && rawWin > 0 ? rawWin : undefined;
        const usedPercent = typeof raw.usedPercent === "number" && Number.isFinite(raw.usedPercent) && raw.usedPercent >= 0 && raw.usedPercent <= 100
            ? Math.round(raw.usedPercent)
            : undefined;
        const exceeds200k = typeof raw.exceeds200k === "boolean" ? raw.exceeds200k : undefined;
        return {
            conversationId: raw.conversationId,
            ...(conversationTitle ? { conversationTitle } : {}),
            ...(transcriptPath ? { transcriptPath } : {}),
            ...(cwd ? { cwd } : {}),
            ...(modelId ? { modelId } : {}),
            ...(modelDisplayName ? { modelDisplayName } : {}),
            ...(effort ? { effort } : {}),
            ...(agentName ? { agentName } : {}),
            ...(contextTokens !== undefined ? { contextTokens } : {}),
            ...(contextWindow !== undefined ? { contextWindow } : {}),
            ...(usedPercent !== undefined ? { usedPercent } : {}),
            ...(exceeds200k !== undefined ? { exceeds200k } : {}),
            updatedAt: raw.updatedAt,
        };
    }
    catch {
        return null;
    }
}
export function inferAgyModelProvider(modelId) {
    const lower = (modelId ?? "").toLowerCase();
    if (lower.includes("claude"))
        return "anthropic";
    if (lower.includes("gpt") || lower.includes("codex"))
        return "openai";
    return "google";
}
/**
 * Configure `~/.gemini/antigravity-cli/settings.json` so `agy` pipes live statusLine JSON into
 * `rp-host agy-statusline`, preserving AGY's built-in status line (`stack_with_default: true`)
 * and chaining any pre-existing user custom statusLine command losslessly.
 */
export function installAgyStatusline(nodePath, scriptPath, home = os.homedir(), platform = process.platform) {
    const sp = agySettingsPath(home);
    const agyDir = path.dirname(sp);
    const configDir = defaultRpConfigDir(home, undefined, platform);
    if (!fs.existsSync(agyDir)) {
        return { installed: false, settingsPath: sp };
    }
    let settings = {};
    let settingsExists = false;
    try {
        const st = fs.lstatSync(sp);
        if (st.isSymbolicLink() || !st.isFile()) {
            return { installed: false, settingsPath: sp };
        }
        settingsExists = true;
    }
    catch (err) {
        if (err?.code !== "ENOENT") {
            return { installed: false, settingsPath: sp };
        }
    }
    if (settingsExists) {
        try {
            const raw = readRegularFileNoFollow(sp, MAX_SETTINGS_READ_BYTES);
            if (!raw)
                return { installed: false, settingsPath: sp };
            const parsed = JSON.parse(raw.toString("utf8"));
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                return { installed: false, settingsPath: sp };
            }
            settings = parsed;
        }
        catch {
            // Never overwrite corrupted user settings.json
            return { installed: false, settingsPath: sp };
        }
    }
    const rpCmd = formatAgyStatuslineCommand(nodePath, scriptPath, platform);
    const existing = settings.statusLine && typeof settings.statusLine === "object" && !Array.isArray(settings.statusLine)
        ? settings.statusLine
        : null;
    let chainedCommand;
    const existingCmd = typeof existing?.command === "string" ? existing.command.trim() : "";
    if (existingCmd && !isRpStatuslineCommand(existingCmd)) {
        chainedCommand = existingCmd;
        atomicWriteFileSync(agyStatuslineChainPath(configDir), JSON.stringify({ command: chainedCommand }, null, 2) + "\n", 0o600);
    }
    const nextStatusLine = {
        ...(existing ?? {}),
        type: "command",
        command: rpCmd,
        enabled: existing?.enabled === false ? false : true,
        stack_with_default: chainedCommand !== undefined
            ? (typeof existing?.stack_with_default === "boolean" ? existing.stack_with_default : false)
            : (typeof existing?.stack_with_default === "boolean" ? existing.stack_with_default : true),
    };
    settings.statusLine = nextStatusLine;
    atomicWriteFileSync(sp, JSON.stringify(settings, null, 2) + "\n", 0o600);
    return {
        installed: true,
        ...(chainedCommand ? { chainedCommand } : {}),
        settingsPath: sp,
    };
}
/**
 * Entry point for `rp-host agy-statusline`.
 * Always fail-open (never throws) so `agy` never hits its 30-consecutive-failures latch.
 */
export function runAgyStatusline(stdinText, opts = {}) {
    const platform = opts.platform ?? process.platform;
    const env = opts.env ?? process.env;
    const configDir = opts.configDir ?? defaultRpConfigDir(opts.home, opts.env, platform);
    const nowMs = opts.nowMs ?? Date.now();
    const ingestCooldownMs = opts.ingestCooldownMs ?? AGY_PIQUOTA_INGEST_COOLDOWN_MS;
    const boundedStdin = sliceUtf8Bytes(stdinText, AGY_STATUSLINE_MAX_STDIN_BYTES);
    try {
        const { telemetry, hasQuota } = parseAgyStatuslinePayload(stdinText, nowMs);
        if (telemetry) {
            writeAgyStatuslineTelemetry(telemetry, configDir, nowMs);
        }
        if (hasQuota) {
            const pq = opts.piquotaScript !== undefined ? opts.piquotaScript : bundledPiquotaScript();
            if (pq && shouldSpawnPiquotaIngest(configDir, nowMs, ingestCooldownMs)) {
                try {
                    const spawnFn = opts.spawnIngest ?? spawn;
                    const child = spawnFn(opts.nodePath ?? process.execPath, [pq, "ingest", "agy-statusline", "--quiet"], {
                        detached: true,
                        windowsHide: true,
                        stdio: ["pipe", "ignore", "ignore"],
                    });
                    child.on("error", () => { });
                    child.stdin?.on("error", () => { });
                    child.stdin?.end(boundedStdin);
                    child.unref();
                }
                catch {
                    /* best effort */
                }
            }
        }
    }
    catch {
        /* fail open */
    }
    // Recursion guard: prevent infinite chaining if a user script re-invokes agy-statusline
    if (env.RP_AGY_STATUSLINE_CHAIN === "1") {
        return "";
    }
    // Forward bounded stdin to any pre-existing chained user statusLine script
    try {
        const chainFile = agyStatuslineChainPath(configDir);
        const raw = readRegularFileNoFollow(chainFile, MAX_CHAIN_FILE_BYTES);
        if (raw) {
            const parsed = JSON.parse(raw.toString("utf8"));
            const cmd = typeof parsed?.command === "string" ? parsed.command.trim() : "";
            if (cmd && !isRpStatuslineCommand(cmd)) {
                const shell = platform === "win32" ? "cmd" : "sh";
                const shellArgs = platform === "win32" ? ["/c", cmd] : ["-c", cmd];
                const res = spawnSync(shell, shellArgs, {
                    input: boundedStdin,
                    encoding: "utf8",
                    timeout: 3000,
                    maxBuffer: 64 * 1024,
                    windowsHide: true,
                    env: { ...env, RP_AGY_STATUSLINE_CHAIN: "1" },
                });
                if (res.status === 0 && typeof res.stdout === "string") {
                    return res.stdout;
                }
            }
        }
    }
    catch {
        /* fail open */
    }
    return "";
}
