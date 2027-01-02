// External agent metadata scrapers (context usage & active model detection) for Claude, Codex, and Antigravity CLI (agy).
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { MODEL_CHANGE_RE, readTailBuffer, resolveAgyTranscriptPath } from "./agy-paths.js";
import { realpathNative } from "../../shared/path-guard.js";
import { LruMap, SAFE_CONV_ID_RE, stripAnsi } from "../../shared/util.js";
export { MODEL_CHANGE_RE };
export const CLAUDE_DEFAULT_WINDOW = 200_000;
export const CLAUDE_1M_WINDOW = 1_000_000;
export const CODEX_DEFAULT_WINDOW = 258_400;
export function resolveClaudeContextWindow(model) {
    if (!model)
        return CLAUDE_DEFAULT_WINDOW;
    return /\[1m\]|\b1m\b/i.test(model) ? CLAUDE_1M_WINDOW : CLAUDE_DEFAULT_WINDOW;
}
const AGY_MODEL_CACHE_THROTTLE_MS = 10_000;
const AGY_MODEL_DB_TIMEOUT_MS = 25;
const EXTERNAL_DIR_SCAN_TTL_MS = 12_000;
const CODEX_SESSION_META_HEAD_BYTES = 128 * 1024;
const CODEX_SESSION_META_MAX_SCAN_BYTES = 512 * 1024;
const CODEX_MAX_MATCHED_FILES = 8;
const CODEX_MAX_INSPECTED_FILES = 64;
const agyModelCache = new LruMap(256);
const claudeDirCache = new LruMap(128);
const claudeFileMetaCache = new LruMap(128);
const codexDirCache = new LruMap(128);
const codexMetaDirCache = new LruMap(128);
const codexFileMetaCache = new LruMap(128);
const textFileCache = new LruMap(64);
function statFileMeta(filePath) {
    try {
        const st = fs.statSync(filePath);
        return st.isFile() ? { mtimeMs: st.mtimeMs, size: st.size } : null;
    }
    catch {
        return null;
    }
}
function statMtimeMs(filePath) {
    return statFileMeta(filePath)?.mtimeMs ?? null;
}
function readCachedTextFile(filePath) {
    const st = statFileMeta(filePath);
    if (!st) {
        textFileCache.delete(filePath);
        return null;
    }
    const cached = textFileCache.get(filePath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        return cached.text;
    }
    try {
        const text = fs.readFileSync(filePath, "utf8");
        textFileCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, text });
        return text;
    }
    catch {
        return null;
    }
}
export function readJsonlHeadLine(filePath, maxBytes = 8192) {
    try {
        const stat = fs.statSync(filePath);
        if (!stat.isFile() || stat.size <= 0)
            return null;
        const readSize = Math.min(stat.size, maxBytes);
        const fd = fs.openSync(filePath, "r");
        try {
            const buf = Buffer.allocUnsafe(readSize);
            const bytesRead = fs.readSync(fd, buf, 0, readSize, 0);
            if (bytesRead <= 0)
                return null;
            const text = buf.subarray(0, bytesRead).toString("utf8");
            const nl = text.indexOf("\n");
            const firstLine = (nl >= 0 ? text.slice(0, nl) : text).trim();
            return firstLine || null;
        }
        finally {
            fs.closeSync(fd);
        }
    }
    catch {
        return null;
    }
}
export function readJsonlTailLines(filePath, maxBytes = 64 * 1024) {
    const tail = readTailBuffer(filePath, maxBytes);
    if (!tail)
        return [];
    const lines = tail.buf.toString("utf8").split("\n");
    if (tail.start > 0 && lines.length > 0)
        lines.shift();
    return lines;
}
export function findClaudeProjectJsonl(cwd, sessionId, home) {
    try {
        const resolvedCwd = path.resolve(cwd);
        const cacheKey = `${home}\0${resolvedCwd}\0${sessionId ?? ""}`;
        const now = Date.now();
        const slug = resolvedCwd.replace(/[^a-zA-Z0-9]/g, "-");
        const projDir = path.join(home, ".claude", "projects", slug);
        const cached = claudeDirCache.get(cacheKey);
        if (sessionId) {
            if (!SAFE_CONV_ID_RE.test(sessionId)) {
                return null;
            }
            if (cached && now - cached.checkedAt < EXTERNAL_DIR_SCAN_TTL_MS && cached.filePath !== null) {
                if (statFileMeta(cached.filePath))
                    return cached.filePath;
            }
            const candidate = path.join(projDir, `${sessionId}.jsonl`);
            if (statFileMeta(candidate)) {
                claudeDirCache.set(cacheKey, { filePath: candidate, dirMtimeMs: null, checkedAt: now });
                return candidate;
            }
            const dirSt = fs.statSync(projDir, { throwIfNoEntry: false });
            claudeDirCache.set(cacheKey, {
                filePath: null,
                dirMtimeMs: dirSt?.isDirectory() ? dirSt.mtimeMs : null,
                checkedAt: now,
            });
            return null;
        }
        if (cached && now - cached.checkedAt < EXTERNAL_DIR_SCAN_TTL_MS) {
            const dirSt = fs.statSync(projDir, { throwIfNoEntry: false });
            const curDirMtime = dirSt?.isDirectory() ? dirSt.mtimeMs : null;
            if (curDirMtime === cached.dirMtimeMs) {
                if (cached.filePath !== null) {
                    if (statFileMeta(cached.filePath))
                        return cached.filePath;
                }
                else {
                    return null;
                }
            }
        }
        const dirSt = fs.statSync(projDir, { throwIfNoEntry: false });
        if (!dirSt?.isDirectory()) {
            claudeDirCache.set(cacheKey, { filePath: null, dirMtimeMs: null, checkedAt: now });
            return null;
        }
        const files = fs
            .readdirSync(projDir)
            .filter((f) => f.endsWith(".jsonl"))
            .map((f) => {
            const full = path.join(projDir, f);
            try {
                return { full, mtimeMs: fs.statSync(full).mtimeMs };
            }
            catch {
                return { full, mtimeMs: 0 };
            }
        })
            .filter((f) => f.mtimeMs > 0)
            .sort((a, b) => b.mtimeMs - a.mtimeMs);
        const found = files[0]?.full ?? null;
        claudeDirCache.set(cacheKey, { filePath: found, dirMtimeMs: dirSt.mtimeMs, checkedAt: now });
        return found;
    }
    catch {
        return null;
    }
}
function readClaudeJsonlMetadata(cwd, sessionId, home) {
    const targetFile = findClaudeProjectJsonl(cwd, sessionId, home);
    if (!targetFile)
        return { usage: null, model: null };
    const st = statFileMeta(targetFile);
    if (!st) {
        claudeFileMetaCache.delete(targetFile);
        return { usage: null, model: null };
    }
    const cached = claudeFileMetaCache.get(targetFile);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        return { usage: cached.usage, model: cached.model };
    }
    const lines = readJsonlTailLines(targetFile);
    let rawTokens = null;
    let modelId = null;
    for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line.startsWith("{"))
            continue;
        try {
            const obj = JSON.parse(line);
            if (!modelId) {
                const model = obj?.message?.model ?? obj?.model;
                if (typeof model === "string") {
                    const trimmed = model.trim();
                    if (trimmed && trimmed.toLowerCase() !== "<synthetic>") {
                        modelId = trimmed;
                    }
                }
            }
            if (rawTokens === null) {
                const usage = obj?.message?.usage ?? obj?.usage;
                if (usage && typeof usage === "object") {
                    const inTok = Number(usage.input_tokens ?? 0) || 0;
                    const cacheCreate = Number(usage.cache_creation_input_tokens ?? 0) || 0;
                    const cacheRead = Number(usage.cache_read_input_tokens ?? 0) || 0;
                    const outTok = Number(usage.output_tokens ?? 0) || 0;
                    const total = Math.max(0, Math.floor(inTok + cacheCreate + cacheRead + outTok));
                    if (total > 0) {
                        rawTokens = total;
                    }
                }
            }
            if (rawTokens !== null && modelId)
                break;
        }
        catch {
            /* ignore malformed line */
        }
    }
    let usageInfo = null;
    if (rawTokens !== null) {
        const contextWindow = resolveClaudeContextWindow(modelId);
        const pct = Math.min(100, Math.max(0, Math.round((rawTokens / contextWindow) * 100)));
        usageInfo = { tokens: rawTokens, contextWindow, percent: pct };
    }
    claudeFileMetaCache.set(targetFile, {
        mtimeMs: st.mtimeMs,
        size: st.size,
        usage: usageInfo,
        model: modelId,
    });
    return { usage: usageInfo, model: modelId };
}
function readClaudeContextUsage(cwd, sessionId, home) {
    return readClaudeJsonlMetadata(cwd, sessionId, home).usage;
}
function sortedRecentSubdirs(parent, limit) {
    try {
        return fs
            .readdirSync(parent)
            .sort()
            .reverse()
            .map((name) => path.join(parent, name))
            .filter((dir) => fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory())
            .slice(0, limit);
    }
    catch {
        return [];
    }
}
function collectRecentCodexSessionFiles(home) {
    const sessionsRoot = path.join(home, ".codex", "sessions");
    if (!fs.existsSync(sessionsRoot))
        return [];
    const candidates = [];
    for (const yDir of sortedRecentSubdirs(sessionsRoot, 2)) {
        for (const mDir of sortedRecentSubdirs(yDir, 2)) {
            for (const dDir of sortedRecentSubdirs(mDir, 3)) {
                let entries;
                try {
                    entries = fs.readdirSync(dDir);
                }
                catch {
                    continue;
                }
                for (const f of entries) {
                    if (!f.endsWith(".jsonl"))
                        continue;
                    const full = path.join(dDir, f);
                    try {
                        candidates.push({ full, mtimeMs: fs.statSync(full).mtimeMs });
                    }
                    catch {
                        /* ignore */
                    }
                }
            }
        }
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return candidates.map((c) => c.full);
}
function canonicalizePathForCompare(p) {
    const resolved = path.resolve(p);
    let real = resolved;
    try {
        real = realpathNative(resolved);
    }
    catch {
        /* keep resolved lexical path */
    }
    return process.platform === "win32" ? real.toLowerCase() : real;
}
const SESSION_META_TYPE_RE = /(?:^|[{,\s])"type"\s*:\s*"session_meta"/;
const SESSION_META_CWD_RE = /(?:^|[{,\s])"cwd"\s*:\s*"((?:[^"\\]|\\.)+)"/;
function readCodexSessionMetaCwd(filePath) {
    try {
        const stat = fs.statSync(filePath);
        if (!stat.isFile() || stat.size <= 0)
            return null;
        const fd = fs.openSync(filePath, "r");
        try {
            const headSize = Math.min(stat.size, CODEX_SESSION_META_HEAD_BYTES);
            const headBuf = Buffer.allocUnsafe(headSize);
            const headRead = fs.readSync(fd, headBuf, 0, headSize, 0);
            if (headRead <= 0)
                return null;
            const headText = headBuf.subarray(0, headRead).toString("utf8");
            const nl = headText.indexOf("\n");
            if (nl >= 0 || headRead >= stat.size) {
                const firstLine = (nl >= 0 ? headText.slice(0, nl) : headText).trim();
                if (!firstLine.startsWith("{"))
                    return null;
                try {
                    const meta = JSON.parse(firstLine);
                    if (meta?.type === "session_meta" && typeof meta?.payload?.cwd === "string" && meta.payload.cwd.trim()) {
                        return meta.payload.cwd;
                    }
                }
                catch {
                    return null;
                }
                return null;
            }
            // Line 1 exceeds the 128 KiB head buffer: fallback scan for "cwd" on line 1 (up to 512 KiB).
            const trimmedStart = headText.trimStart();
            if (!trimmedStart.startsWith("{"))
                return null;
            let sawSessionMetaType = SESSION_META_TYPE_RE.test(headText);
            const extractCwd = (chunk) => {
                const m = SESSION_META_CWD_RE.exec(chunk);
                if (!m?.[1])
                    return null;
                try {
                    const decoded = JSON.parse(`"${m[1]}"`);
                    return typeof decoded === "string" && decoded.trim() ? decoded : null;
                }
                catch {
                    return null;
                }
            };
            let foundCwd = extractCwd(headText);
            if (sawSessionMetaType && foundCwd)
                return foundCwd;
            let offset = headRead;
            let overlap = headText.slice(-2048);
            const scratch = Buffer.allocUnsafe(64 * 1024);
            while (offset < stat.size && offset < CODEX_SESSION_META_MAX_SCAN_BYTES) {
                const toRead = Math.min(scratch.length, stat.size - offset, CODEX_SESSION_META_MAX_SCAN_BYTES - offset);
                const n = fs.readSync(fd, scratch, 0, toRead, offset);
                if (n <= 0)
                    break;
                offset += n;
                const piece = scratch.subarray(0, n).toString("utf8");
                const pieceNl = piece.indexOf("\n");
                const linePart = pieceNl >= 0 ? piece.slice(0, pieceNl) : piece;
                const window = overlap + linePart;
                if (!sawSessionMetaType && SESSION_META_TYPE_RE.test(window)) {
                    sawSessionMetaType = true;
                }
                if (!foundCwd) {
                    foundCwd = extractCwd(window);
                }
                if (sawSessionMetaType && foundCwd)
                    return foundCwd;
                if (pieceNl >= 0)
                    break;
                overlap = window.slice(-2048);
            }
            return sawSessionMetaType && foundCwd ? foundCwd : null;
        }
        finally {
            fs.closeSync(fd);
        }
    }
    catch {
        return null;
    }
}
function matchesCodexCwd(filePath, cwd) {
    const metaCwd = readCodexSessionMetaCwd(filePath);
    if (!metaCwd)
        return false;
    return canonicalizePathForCompare(metaCwd) === canonicalizePathForCompare(cwd);
}
function readCodexFileMetadata(filePath) {
    const st = statFileMeta(filePath);
    if (!st) {
        codexFileMetaCache.delete(filePath);
        return { usage: null, model: null };
    }
    const cached = codexFileMetaCache.get(filePath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        return { usage: cached.usage, model: cached.model };
    }
    let usage = null;
    let model = null;
    const lines = readJsonlTailLines(filePath);
    for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line.startsWith("{"))
            continue;
        try {
            const obj = JSON.parse(line);
            if (!usage && obj?.payload?.type === "token_count" && obj?.payload?.info?.last_token_usage) {
                const rawTotal = Number(obj.payload.info.last_token_usage.total_tokens ?? 0);
                const total = Number.isFinite(rawTotal) && rawTotal > 0 ? Math.floor(rawTotal) : 0;
                const rawWin = Number(obj.payload.info.model_context_window);
                const win = Number.isFinite(rawWin) && rawWin > 0 ? Math.floor(rawWin) : CODEX_DEFAULT_WINDOW;
                if (total > 0) {
                    const pct = Math.min(100, Math.max(0, Math.round((total / win) * 100)));
                    usage = { tokens: total, contextWindow: win, percent: pct };
                }
            }
            if (!model) {
                const candidate = obj?.type === "turn_context" && typeof obj?.payload?.model === "string"
                    ? obj.payload.model
                    : typeof obj?.payload?.info?.model === "string"
                        ? obj.payload.info.model
                        : null;
                if (candidate && candidate.trim()) {
                    model = candidate.trim();
                }
            }
            if (usage && model)
                break;
        }
        catch {
            /* ignore */
        }
    }
    codexFileMetaCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, usage, model });
    return { usage, model };
}
export function findCodexSessionJsonl(cwd, sessionId, home = os.homedir()) {
    try {
        if (sessionId && !SAFE_CONV_ID_RE.test(sessionId)) {
            return null;
        }
        const cacheKey = `${home}\0${cwd ? path.resolve(cwd) : ""}\0${sessionId ?? ""}`;
        const now = Date.now();
        const cachedDir = codexDirCache.get(cacheKey);
        if (cachedDir && now - cachedDir.checkedAt < EXTERNAL_DIR_SCAN_TTL_MS) {
            if (cachedDir.filePath !== null) {
                if (statFileMeta(cachedDir.filePath))
                    return cachedDir.filePath;
            }
            else {
                return null;
            }
        }
        let found = null;
        let inspected = 0;
        for (const full of collectRecentCodexSessionFiles(home)) {
            if (sessionId) {
                if (!path.basename(full).includes(sessionId))
                    continue;
            }
            else if (cwd) {
                if (inspected >= CODEX_MAX_INSPECTED_FILES)
                    break;
                inspected += 1;
                if (!matchesCodexCwd(full, cwd))
                    continue;
            }
            found = full;
            break;
        }
        codexDirCache.set(cacheKey, { filePath: found, checkedAt: now });
        return found;
    }
    catch {
        return null;
    }
}
function readCodexJsonlMetadata(cwd, sessionId, home) {
    try {
        if (sessionId && !SAFE_CONV_ID_RE.test(sessionId)) {
            return { usage: null, model: null };
        }
        const cacheKey = `${home}\0${cwd ? path.resolve(cwd) : ""}\0${sessionId ?? ""}`;
        const now = Date.now();
        const cachedDir = codexMetaDirCache.get(cacheKey);
        if (cachedDir && now - cachedDir.checkedAt < EXTERNAL_DIR_SCAN_TTL_MS) {
            if (cachedDir.filePath !== null) {
                if (statFileMeta(cachedDir.filePath)) {
                    return readCodexFileMetadata(cachedDir.filePath);
                }
            }
            else {
                return { usage: null, model: null };
            }
        }
        let firstMatchedFile = null;
        let matchedCount = 0;
        let inspected = 0;
        for (const full of collectRecentCodexSessionFiles(home)) {
            if (sessionId) {
                if (!path.basename(full).includes(sessionId))
                    continue;
            }
            else if (cwd) {
                if (inspected >= CODEX_MAX_INSPECTED_FILES)
                    break;
                inspected += 1;
                if (!matchesCodexCwd(full, cwd))
                    continue;
            }
            matchedCount += 1;
            if (!firstMatchedFile)
                firstMatchedFile = full;
            const meta = readCodexFileMetadata(full);
            if (meta.usage || meta.model) {
                codexMetaDirCache.set(cacheKey, { filePath: full, checkedAt: now });
                return meta;
            }
            if (matchedCount >= CODEX_MAX_MATCHED_FILES)
                break;
        }
        codexMetaDirCache.set(cacheKey, { filePath: firstMatchedFile, checkedAt: now });
    }
    catch {
        /* ignore */
    }
    return { usage: null, model: null };
}
function readCodexContextUsage(cwd, sessionId, home) {
    return readCodexJsonlMetadata(cwd, sessionId, home).usage;
}
export function parseTerminalContextUsage(terminalText, defaultWindow = CLAUDE_DEFAULT_WINDOW) {
    if (!terminalText)
        return null;
    const clean = stripAnsi(terminalText);
    let lastSlash = null;
    for (const m of clean.matchAll(/(\d+(?:\.\d+)?)\s*([km])\s*\/\s*(\d+(?:\.\d+)?)\s*([km])/gi)) {
        const tokMul = m[2].toLowerCase() === "m" ? 1_000_000 : 1_000;
        const winMul = m[4].toLowerCase() === "m" ? 1_000_000 : 1_000;
        const tokens = Math.round(Number.parseFloat(m[1]) * tokMul);
        const window = Math.round(Number.parseFloat(m[3]) * winMul);
        if (tokens > 0 && window > 0 && tokens <= window * 2) {
            const percent = Math.min(100, Math.max(0, Math.round((tokens / window) * 100)));
            lastSlash = { tokens, contextWindow: window, percent };
        }
    }
    if (lastSlash)
        return lastSlash;
    let lastLeft = null;
    for (const m of clean.matchAll(/(\d{1,3})%\s+context\s+left/gi)) {
        const leftPct = Number.parseInt(m[1], 10);
        if (leftPct >= 0 && leftPct <= 100) {
            const percent = 100 - leftPct;
            const tokens = Math.round((percent / 100) * defaultWindow);
            lastLeft = { tokens, contextWindow: defaultWindow, percent };
        }
    }
    if (lastLeft)
        return lastLeft;
    let lastUsed = null;
    for (const m of clean.matchAll(/context(?:\s+used)?[:\s]+(\d{1,3})%/gi)) {
        const percent = Number.parseInt(m[1], 10);
        if (percent >= 0 && percent <= 100) {
            const tokens = Math.round((percent / 100) * defaultWindow);
            lastUsed = { tokens, contextWindow: defaultWindow, percent };
        }
    }
    return lastUsed;
}
export function readExternalAgentContextUsage(agent, cwd, sessionId, terminalText = "", home = os.homedir()) {
    if (agent === "claude") {
        return readClaudeContextUsage(cwd, sessionId, home) ?? parseTerminalContextUsage(terminalText, CLAUDE_DEFAULT_WINDOW);
    }
    if (agent === "codex") {
        return readCodexContextUsage(cwd, sessionId, home) ?? parseTerminalContextUsage(terminalText, CODEX_DEFAULT_WINDOW);
    }
    return parseTerminalContextUsage(terminalText, CLAUDE_DEFAULT_WINDOW);
}
function extractAgyModelFromGenMetadataBlob(buf) {
    const tail = buf.subarray(Math.max(0, buf.length - 600));
    for (const tagByte of [0xaa, 0x9a]) {
        for (let i = tail.length - 4; i >= 0; i--) {
            if (tail[i] === tagByte && tail[i + 1] === 0x01) {
                const len = tail[i + 2];
                if (len >= 3 && len <= 80 && i + 3 + len <= tail.length) {
                    const s = tail.subarray(i + 3, i + 3 + len).toString("utf8").trim();
                    if (/^[A-Za-z0-9][A-Za-z0-9 ._()/-]+$/.test(s) &&
                        !/^[0-9a-f-]{32,}$/i.test(s) &&
                        s !== "false" &&
                        s !== "true") {
                        return s;
                    }
                }
            }
        }
    }
    return null;
}
export function readAgySessionModel(sessionId, home = os.homedir(), options) {
    if (!sessionId || !SAFE_CONV_ID_RE.test(sessionId))
        return { model: null, uncertain: false };
    const now = Date.now();
    const cacheKey = `${home}\0${sessionId}`;
    const cached = agyModelCache.get(cacheKey);
    const hasKnownTranscript = options !== undefined && options.knownTranscriptModel !== undefined;
    const knownModel = hasKnownTranscript ? (options.knownTranscriptModel?.trim() || null) : null;
    const dbPath = path.join(home, ".gemini", "antigravity-cli", "conversations", `${sessionId}.db`);
    // Fast path: AgyTranscriptReader already parsed a new MODEL_CHANGE_RE in-memory -> avoid disk & SQLite.
    if (hasKnownTranscript && knownModel && knownModel !== cached?.knownTranscriptModel) {
        const mainDbMtimeFast = statMtimeMs(dbPath);
        const walDbMtimeFast = statMtimeMs(`${dbPath}-wal`);
        const fastDbMtimeMs = mainDbMtimeFast !== null && walDbMtimeFast !== null
            ? Math.max(mainDbMtimeFast, walDbMtimeFast)
            : (mainDbMtimeFast ?? walDbMtimeFast);
        const value = { model: knownModel, uncertain: false };
        agyModelCache.set(cacheKey, {
            value,
            dbMtimeMs: fastDbMtimeMs,
            transcriptMtimeMs: cached?.transcriptMtimeMs ?? null,
            knownTranscriptModel: knownModel,
            checkedAt: now,
        });
        return value;
    }
    // Enforce strict wall-clock throttle even when transcript.jsonl or DB mtime changes during streaming.
    // Only allow an immediate read within the throttle window when forced or when a DB appears for the first time.
    if (cached && !options?.force && now - cached.checkedAt < AGY_MODEL_CACHE_THROTTLE_MS) {
        if (cached.dbMtimeMs !== null) {
            return cached.value;
        }
        const appearedMain = statMtimeMs(dbPath);
        const appearedWal = statMtimeMs(`${dbPath}-wal`);
        if (appearedMain === null && appearedWal === null) {
            return cached.value;
        }
    }
    const mainDbMtime = statMtimeMs(dbPath);
    const walDbMtime = statMtimeMs(`${dbPath}-wal`);
    const dbMtimeMs = mainDbMtime !== null && walDbMtime !== null
        ? Math.max(mainDbMtime, walDbMtime)
        : (mainDbMtime ?? walDbMtime);
    // If a known transcript model was accepted and the DB has not been updated since, keep it without re-querying SQLite.
    if (hasKnownTranscript &&
        knownModel &&
        cached &&
        !options?.force &&
        cached.knownTranscriptModel === knownModel &&
        cached.dbMtimeMs !== null &&
        cached.dbMtimeMs === dbMtimeMs) {
        agyModelCache.set(cacheKey, { ...cached, checkedAt: now });
        return cached.value;
    }
    let transcriptMtimeMs = cached?.transcriptMtimeMs ?? null;
    let transcriptChangeModel = hasKnownTranscript ? knownModel : null;
    let lastUserInputChangeModel = null;
    if (!hasKnownTranscript) {
        let tPath = null;
        try {
            tPath = resolveAgyTranscriptPath(sessionId, home);
        }
        catch {
            tPath = null;
        }
        transcriptMtimeMs = tPath ? statMtimeMs(tPath) : null;
        if (tPath && transcriptMtimeMs !== null) {
            try {
                const lines = readJsonlTailLines(tPath, 256 * 1024);
                let seenLatestUserInput = false;
                for (let i = lines.length - 1; i >= 0; i--) {
                    const line = lines[i].trim();
                    if (!line.startsWith("{"))
                        continue;
                    try {
                        const obj = JSON.parse(line);
                        if (obj?.type === "USER_INPUT" && typeof obj?.content === "string") {
                            const m = MODEL_CHANGE_RE.exec(obj.content);
                            if (m?.[1]?.trim()) {
                                const candidate = m[1].trim();
                                if (!transcriptChangeModel)
                                    transcriptChangeModel = candidate;
                                if (!seenLatestUserInput)
                                    lastUserInputChangeModel = candidate;
                            }
                            seenLatestUserInput = true;
                            if (transcriptChangeModel)
                                break;
                        }
                    }
                    catch {
                        /* ignore */
                    }
                }
            }
            catch {
                /* ignore */
            }
        }
    }
    if (lastUserInputChangeModel) {
        const value = { model: lastUserInputChangeModel, uncertain: false };
        agyModelCache.set(cacheKey, {
            value,
            dbMtimeMs,
            transcriptMtimeMs,
            knownTranscriptModel: cached?.knownTranscriptModel ?? null,
            checkedAt: now,
        });
        return value;
    }
    let dbError = false;
    if (mainDbMtime !== null) {
        try {
            const db = new DatabaseSync(dbPath, { open: true, readOnly: true, timeout: AGY_MODEL_DB_TIMEOUT_MS });
            try {
                const row = db.prepare("SELECT data FROM gen_metadata ORDER BY idx DESC LIMIT 1").get();
                if (row?.data) {
                    const fromDb = extractAgyModelFromGenMetadataBlob(Buffer.from(row.data));
                    if (fromDb) {
                        const value = { model: fromDb, uncertain: false };
                        agyModelCache.set(cacheKey, {
                            value,
                            dbMtimeMs,
                            transcriptMtimeMs,
                            knownTranscriptModel: hasKnownTranscript ? knownModel : (cached?.knownTranscriptModel ?? null),
                            checkedAt: now,
                        });
                        return value;
                    }
                }
            }
            finally {
                db.close();
            }
        }
        catch {
            dbError = true;
        }
    }
    const fallbackModel = transcriptChangeModel ?? (dbError ? (cached?.value.model ?? null) : null);
    const value = { model: fallbackModel, uncertain: dbError };
    agyModelCache.set(cacheKey, {
        value,
        dbMtimeMs,
        transcriptMtimeMs,
        knownTranscriptModel: hasKnownTranscript ? knownModel : (cached?.knownTranscriptModel ?? null),
        checkedAt: now,
    });
    return value;
}
function readClaudeFallbackModel(home) {
    try {
        const text = readCachedTextFile(path.join(home, ".claude", "settings.json"));
        if (text) {
            const parsed = JSON.parse(text);
            if (typeof parsed?.model === "string" && parsed.model.trim()) {
                return parsed.model.trim();
            }
        }
    }
    catch {
        /* ignore */
    }
    return null;
}
function readCodexConfigModel(home) {
    try {
        const text = readCachedTextFile(path.join(home, ".codex", "config.toml"));
        if (text) {
            const m = /^\s*model\s*=\s*["']([^"']+)["']/m.exec(text);
            if (m?.[1]?.trim())
                return m[1].trim();
        }
    }
    catch {
        /* ignore */
    }
    return null;
}
function readAgyFallbackModel(home) {
    try {
        const text = readCachedTextFile(path.join(home, ".gemini", "antigravity-cli", "settings.json"));
        if (text) {
            const parsed = JSON.parse(text);
            if (typeof parsed?.model === "string" && parsed.model.trim()) {
                return parsed.model.trim();
            }
        }
    }
    catch {
        /* ignore */
    }
    return null;
}
function normalizeKnownTranscriptModel(options) {
    const raw = options?.knownTranscriptModel?.trim() || null;
    if (!raw || raw.toLowerCase() === "<synthetic>")
        return null;
    return raw;
}
export function readExternalAgentMetadata(agent, cwd, sessionId, terminalText = "", home = os.homedir(), options) {
    const knownModel = normalizeKnownTranscriptModel(options);
    if (agent === "claude") {
        const { usage: fileUsage, model: fileModel } = readClaudeJsonlMetadata(cwd, sessionId, home);
        const modelId = knownModel ?? fileModel ?? readClaudeFallbackModel(home) ?? "claude";
        const usage = fileUsage ?? parseTerminalContextUsage(terminalText, resolveClaudeContextWindow(modelId));
        return { usage, model: { provider: "anthropic", id: modelId }, uncertain: false };
    }
    if (agent === "codex") {
        const { usage: fileUsage, model: fileModel } = readCodexJsonlMetadata(cwd, sessionId, home);
        const usage = fileUsage ?? parseTerminalContextUsage(terminalText, CODEX_DEFAULT_WINDOW);
        const modelId = knownModel ?? fileModel ?? readCodexConfigModel(home) ?? "codex";
        return { usage, model: { provider: "openai", id: modelId }, uncertain: false };
    }
    if (agent === "agy") {
        const { model: sessionModel, uncertain } = readAgySessionModel(sessionId, home, options);
        const modelId = sessionModel ?? readAgyFallbackModel(home) ?? "antigravity";
        return {
            usage: parseTerminalContextUsage(terminalText, CLAUDE_DEFAULT_WINDOW),
            model: { provider: "google", id: modelId },
            uncertain,
        };
    }
    return {
        usage: parseTerminalContextUsage(terminalText, CLAUDE_DEFAULT_WINDOW),
        model: { provider: agent, id: "default" },
        uncertain: false,
    };
}
export function readExternalAgentModelWithState(agent, cwd, sessionId, home = os.homedir(), options) {
    if (agent === "agy") {
        const { model: sessionModel, uncertain } = readAgySessionModel(sessionId, home, options);
        if (sessionModel) {
            return { model: { provider: "google", id: sessionModel }, uncertain };
        }
        const fallback = readAgyFallbackModel(home);
        return { model: { provider: "google", id: fallback ?? "antigravity" }, uncertain };
    }
    const knownModel = normalizeKnownTranscriptModel(options);
    if (agent === "claude") {
        if (knownModel) {
            return { model: { provider: "anthropic", id: knownModel }, uncertain: false };
        }
        const { model: fileModel } = readClaudeJsonlMetadata(cwd, sessionId, home);
        return { model: { provider: "anthropic", id: fileModel ?? readClaudeFallbackModel(home) ?? "claude" }, uncertain: false };
    }
    if (agent === "codex") {
        if (knownModel) {
            return { model: { provider: "openai", id: knownModel }, uncertain: false };
        }
        const { model: fileModel } = readCodexJsonlMetadata(cwd, sessionId, home);
        return { model: { provider: "openai", id: fileModel ?? readCodexConfigModel(home) ?? "codex" }, uncertain: false };
    }
    return { model: { provider: agent, id: "default" }, uncertain: false };
}
export function readExternalAgentModel(agent, cwd, sessionId, home = os.homedir(), options) {
    return readExternalAgentModelWithState(agent, cwd, sessionId, home, options).model;
}
