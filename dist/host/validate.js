// Validation of everything that comes from the phone: it can choose a directory under `roots` and a launcher key, nothing else.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NO_ROOTS_HINT, missingRoots } from "./config.js";
import { SAFE_CONV_ID_RE, splitCommand } from "../shared/util.js";
import { isBlockedSecretPath, isInside, realpathNative } from "../shared/path-guard.js";
export { isBlockedSecretPath, isInside, splitCommand };
export class HostError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.code = code;
    }
}
/** Canonicalize with realpath and require the result to live under one of the roots without leaking outside existence/type. */
export function resolveWithinRoots(cfg, requested, platform = process.platform) {
    if (typeof requested !== "string" || !requested || requested.includes("\0"))
        throw new HostError("bad_request", "invalid path");
    if (requested.startsWith("\\\\") || requested.startsWith("//")) {
        throw new HostError("bad_request", "path is outside the allowed roots");
    }
    const p = platform === "win32" ? path.win32 : path.posix;
    const resolvePath = platform === process.platform ? path.resolve : p.resolve;
    const lexicalRoots = [];
    const canonicalRoots = [];
    for (const r of cfg.roots) {
        const absRoot = resolvePath(r);
        lexicalRoots.push(absRoot);
        try {
            const realRoot = realpathNative(absRoot);
            canonicalRoots.push(realRoot);
            if (realRoot !== absRoot)
                lexicalRoots.push(realRoot);
        }
        catch {
            canonicalRoots.push(absRoot);
        }
    }
    const resolvedRequested = resolvePath(requested);
    if (resolvedRequested.startsWith("\\\\") || resolvedRequested.startsWith("//")) {
        throw new HostError("bad_request", "path is outside the allowed roots");
    }
    const lexicallyInside = lexicalRoots.some((r) => isInside(r, resolvedRequested, platform));
    let real;
    try {
        real = realpathNative(resolvedRequested);
    }
    catch {
        // Existence must not leak from outside the workspace: only a lexically-inside path earns the
        // distinct not_found answer.
        if (!lexicallyInside)
            throw new HostError("bad_request", "path is outside the allowed roots");
        throw new HostError("not_found", "directory does not exist");
    }
    // Decide on the realpath, not only on the lexical form: a cwd or root reached through a symlinked
    // ancestor (/var -> /private/var on macOS, /home -> /mnt/home elsewhere) is still inside the roots,
    // and a path whose realpath escapes them is still an escape.
    if (!canonicalRoots.some((r) => isInside(r, real, platform))) {
        throw new HostError("bad_request", "path is outside the allowed roots");
    }
    let st;
    try {
        st = fs.statSync(real);
    }
    catch {
        throw new HostError("not_found", "directory does not exist");
    }
    if (!st.isDirectory())
        throw new HostError("bad_request", "not a directory");
    return real;
}
export function listDirs(cfg, requested) {
    if (!requested || requested === "/") {
        if (missingRoots(cfg))
            throw new HostError("not_found", NO_ROOTS_HINT);
        return { path: "", dirs: cfg.roots.filter((r) => fs.existsSync(r)) };
    }
    const real = resolveWithinRoots(cfg, requested);
    const dirs = fs
        .readdirSync(real, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith("."))
        .map((e) => e.name)
        .sort((a, b) => a.localeCompare(b))
        .slice(0, 500);
    return { path: real, dirs };
}
/** Returns true when a parsed launcher command targets an external CLI (Claude Code, Codex, Agy, or OpenCode) rather than Pi. */
export function isExternalCliLauncher(parts) {
    const bin = path.basename(parts[0] ?? "").replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase();
    return bin === "claude" || bin === "codex" || bin === "agy" || bin === "opencode";
}
/** The phone sends a launcher *key*, never a command. */
export function resolveLauncher(cfg, key) {
    let k = key ?? cfg.defaultLauncher;
    if (!Object.prototype.hasOwnProperty.call(cfg.launchers, k)) {
        if ((k === "gentle-shell-desktop" || k === "gentle-shell-server") &&
            Object.prototype.hasOwnProperty.call(cfg.launchers, "gentle-shell")) {
            k = "gentle-shell";
        }
        else {
            throw new HostError("bad_request", `unknown launcher "${k}"`);
        }
    }
    return { key: k, command: cfg.launchers[k] };
}
function cleanLabelValue(value) {
    return (value ?? "")
        .replace(/[\u0000-\u001f\u007f;"`$\\&|^%<>()]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .replace(/^[-\s]+/, "")
        .slice(0, 60)
        .trim();
}
/** Labels end up in CLI args and terminal titles: strip control chars, metacharacters, and leading dashes. */
export function sanitizeLabel(name, fallback) {
    return cleanLabelValue(name) || cleanLabelValue(fallback) || "agent";
}
export function validateSpawnId(id) {
    if (typeof id !== "string" || !/^[0-9A-Za-z]{10,40}$/.test(id))
        throw new HostError("bad_request", "invalid spawnId");
    return id;
}
export function validateSessionId(id) {
    if (typeof id !== "string" || !SAFE_CONV_ID_RE.test(id)) {
        throw new HostError("bad_request", "invalid sessionId");
    }
    return id;
}
export const MAX_EXPORT_FILE_BYTES = 25 * 1024 * 1024;
const EXPORT_MIME_BY_EXT = {
    ".pdf": "application/pdf",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
    ".json": "application/json",
    ".txt": "text/plain",
    ".log": "text/plain",
    ".md": "text/markdown",
    ".csv": "text/csv",
    ".html": "text/html",
    ".htm": "text/html",
    ".xml": "application/xml",
    ".zip": "application/zip",
    ".gz": "application/gzip",
    ".tar": "application/x-tar",
    ".apk": "application/vnd.android.package-archive",
    ".ts": "text/plain",
    ".tsx": "text/plain",
    ".js": "text/javascript",
    ".mjs": "text/javascript",
    ".kt": "text/plain",
    ".kts": "text/plain",
    ".py": "text/plain",
    ".go": "text/plain",
    ".rs": "text/plain",
    ".sh": "text/plain",
    ".yaml": "text/yaml",
    ".yml": "text/yaml",
    ".toml": "text/plain",
};
export function guessExportMime(filename) {
    const ext = path.extname(filename).toLowerCase();
    return EXPORT_MIME_BY_EXT[ext] ?? "application/octet-stream";
}
/**
 * Two-pass lexical + realpath validation for exporting a regular file within an agent's cwd and host roots,
 * enforcing size limits and blocking secret/credential files before and after symlink resolution.
 */
export function resolveFileWithinRoots(cfg, cwd, requestedPath, maxBytes = MAX_EXPORT_FILE_BYTES, platform = process.platform) {
    if (typeof requestedPath !== "string" || !requestedPath.trim() || requestedPath.length > 1024 || requestedPath.includes("\0")) {
        throw new HostError("bad_request", "invalid file path");
    }
    if (requestedPath.startsWith("\\\\") || requestedPath.startsWith("//")) {
        throw new HostError("bad_request", "file path is outside the agent workspace");
    }
    const realCwd = resolveWithinRoots(cfg, cwd, platform);
    const p = platform === "win32" ? path.win32 : path.posix;
    const resolvePath = platform === process.platform ? path.resolve : p.resolve;
    const lexicalCwd = resolvePath(cwd);
    let candidate = p.isAbsolute(requestedPath) ? resolvePath(requestedPath) : resolvePath(realCwd, requestedPath);
    if (candidate.startsWith("\\\\") || candidate.startsWith("//")) {
        throw new HostError("bad_request", "file path is outside the agent workspace");
    }
    if (!isInside(realCwd, candidate, platform) && !isInside(lexicalCwd, candidate, platform)) {
        // The absolute path may be expressed through a symlinked ancestor of the cwd. Decide on its
        // realpath: the containment checks below re-verify it against the canonical cwd, the canonical
        // roots, and re-run the secret denylist on the resolved file.
        let earlyReal;
        try {
            earlyReal = realpathNative(candidate);
        }
        catch {
            throw new HostError("bad_request", "file path is outside the agent workspace");
        }
        if (!isInside(realCwd, earlyReal, platform)) {
            throw new HostError("bad_request", "file path is outside the agent workspace");
        }
        candidate = earlyReal;
    }
    if (isBlockedSecretPath(candidate, platform)) {
        throw new HostError("bad_request", "exporting secret or credential files is forbidden");
    }
    let real;
    try {
        real = realpathNative(candidate);
    }
    catch {
        throw new HostError("not_found", "file does not exist");
    }
    if (!isInside(realCwd, real, platform)) {
        throw new HostError("bad_request", "file path escapes the agent workspace");
    }
    const canonicalRoots = cfg.roots.map((r) => {
        const absRoot = resolvePath(r);
        try {
            return realpathNative(absRoot);
        }
        catch {
            return absRoot;
        }
    });
    if (!canonicalRoots.some((r) => isInside(r, real, platform))) {
        throw new HostError("bad_request", "file path is outside the allowed roots");
    }
    if (isBlockedSecretPath(real, platform)) {
        throw new HostError("bad_request", "exporting secret or credential files is forbidden");
    }
    let st;
    try {
        st = fs.statSync(real);
    }
    catch {
        throw new HostError("not_found", "file does not exist");
    }
    if (!st.isFile())
        throw new HostError("bad_request", "target is not a regular file");
    if (st.size > maxBytes) {
        throw new HostError("bad_request", `file exceeds maximum export size of ${maxBytes} bytes`);
    }
    const name = p.basename(real).slice(0, 200) || "file";
    return {
        realPath: real,
        name,
        size: st.size,
        mime: guessExportMime(name),
        dev: st.dev,
        ino: st.ino,
    };
}
export const AGY_ARTIFACT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const AGY_ARTIFACT_MD_RE = /\.mdx?$/i;
export const AGY_ARTIFACT_EXPORT_RE = /\.(?:mdx?|png|jpe?g|webp|gif)$/i;
/**
 * Narrow read-only fallback for Antigravity artifacts stored directly under
 * `<homeDir>/.gemini/antigravity-cli/brain/<uuid>/<name>`.
 * Validates lexical containment and strict `<uuid>/<name>` shape BEFORE touching the
 * filesystem (preventing existence oracles and Windows UNC SMB probes), rejects symlinks at
 * `.gemini`, `antigravity-cli`, `brain`, `<uuid>`, and leaf file levels, and enforces secret
 * denylists and size caps.
 */
function resolveAgyArtifact(requestedPath, allowedExtRe, maxBytes = MAX_EXPORT_FILE_BYTES, homeDir = os.homedir(), platform = process.platform) {
    if (typeof requestedPath !== "string" || !requestedPath.trim() || requestedPath.length > 1024 || requestedPath.includes("\0")) {
        throw new HostError("bad_request", "invalid file path");
    }
    const p = platform === "win32" ? path.win32 : path.posix;
    const resolvePath = platform === process.platform ? path.resolve : p.resolve;
    if (!p.isAbsolute(requestedPath) || requestedPath.startsWith("\\\\") || requestedPath.startsWith("//")) {
        throw new HostError("bad_request", "file path is outside the agent workspace");
    }
    const candidateLex = resolvePath(requestedPath);
    if (candidateLex.startsWith("\\\\") || candidateLex.startsWith("//")) {
        throw new HostError("bad_request", "file path is outside the agent workspace");
    }
    let realHome;
    try {
        realHome = realpathNative(resolvePath(homeDir));
    }
    catch {
        throw new HostError("bad_request", "file path is outside the agent workspace");
    }
    const brainRootLex = resolvePath(homeDir, ".gemini", "antigravity-cli", "brain");
    const realBrainRoot = p.join(realHome, ".gemini", "antigravity-cli", "brain");
    // 1. Validate lexical containment and strict 2-segment `<uuid>/<file>` shape BEFORE touching the filesystem.
    let matchedRoot = null;
    if (isInside(realBrainRoot, candidateLex, platform)) {
        matchedRoot = realBrainRoot;
    }
    else if (isInside(brainRootLex, candidateLex, platform)) {
        matchedRoot = brainRootLex;
    }
    if (!matchedRoot) {
        throw new HostError("bad_request", "file path is outside the agent workspace");
    }
    const relLex = p.relative(matchedRoot, candidateLex);
    const parts = relLex.split(/[\\/]+/).filter(Boolean);
    if (parts.length !== 2) {
        throw new HostError("bad_request", "file path is outside the agent workspace");
    }
    const [convId, fileName] = parts;
    if (!AGY_ARTIFACT_UUID_RE.test(convId) || fileName.startsWith(".") || !allowedExtRe.test(fileName)) {
        throw new HostError("bad_request", "file path is outside the agent workspace");
    }
    if (isBlockedSecretPath(candidateLex, platform)) {
        throw new HostError("bad_request", "exporting secret or credential files is forbidden");
    }
    // 2. Verify `.gemini`, `antigravity-cli`, and `brain` under `realHome` are real non-symlink directories.
    let cursor = realHome;
    for (const seg of [".gemini", "antigravity-cli", "brain"]) {
        cursor = p.join(cursor, seg);
        let dirLst;
        try {
            dirLst = fs.lstatSync(cursor);
        }
        catch {
            throw new HostError("bad_request", "file path is outside the agent workspace");
        }
        if (dirLst.isSymbolicLink() || !dirLst.isDirectory()) {
            throw new HostError("bad_request", "file path is outside the agent workspace");
        }
    }
    // 3. Verify `<uuid>` directory is a real non-symlink directory BEFORE touching `<targetFile>`.
    const convDir = p.join(realBrainRoot, convId);
    let convLst;
    try {
        convLst = fs.lstatSync(convDir);
    }
    catch {
        throw new HostError("not_found", "file does not exist");
    }
    if (convLst.isSymbolicLink() || !convLst.isDirectory()) {
        throw new HostError("bad_request", "file path is outside the agent workspace");
    }
    const targetFile = p.join(convDir, fileName);
    let fileLst;
    try {
        fileLst = fs.lstatSync(targetFile);
    }
    catch {
        throw new HostError("not_found", "file does not exist");
    }
    if (fileLst.isSymbolicLink() || !fileLst.isFile()) {
        throw new HostError("bad_request", "target is not a regular file");
    }
    let real;
    try {
        real = realpathNative(targetFile);
    }
    catch {
        throw new HostError("not_found", "file does not exist");
    }
    if (!isInside(realBrainRoot, real, platform) || isBlockedSecretPath(real, platform)) {
        throw new HostError("bad_request", "file path is outside the agent workspace");
    }
    const realParts = p.relative(realBrainRoot, real).split(/[\\/]+/).filter(Boolean);
    if (realParts.length !== 2 || realParts[0].toLowerCase() !== convId.toLowerCase() || realParts[1].toLowerCase() !== fileName.toLowerCase()) {
        throw new HostError("bad_request", "file path is outside the agent workspace");
    }
    if (fileLst.size > maxBytes) {
        throw new HostError("bad_request", `file exceeds maximum export size of ${maxBytes} bytes`);
    }
    const name = fileName.slice(0, 200) || "artifact.md";
    return {
        realPath: real,
        name,
        size: fileLst.size,
        mime: guessExportMime(name),
        dev: fileLst.dev,
        ino: fileLst.ino,
    };
}
/** Narrow read-only fallback for Antigravity markdown artifacts (`.md`/`.mdx`). */
export function resolveReadableAgyArtifact(requestedPath, maxBytes = MAX_EXPORT_FILE_BYTES, homeDir = os.homedir(), platform = process.platform) {
    return resolveAgyArtifact(requestedPath, AGY_ARTIFACT_MD_RE, maxBytes, homeDir, platform);
}
/** Narrow export fallback for Antigravity markdown and raster image artifacts (`.md`/`.mdx`/`.png`/`.jpg`/`.jpeg`/`.webp`/`.gif`). */
export function resolveExportableAgyArtifact(requestedPath, maxBytes = MAX_EXPORT_FILE_BYTES, homeDir = os.homedir(), platform = process.platform) {
    return resolveAgyArtifact(requestedPath, AGY_ARTIFACT_EXPORT_RE, maxBytes, homeDir, platform);
}
export function validatePaneId(id) {
    if (typeof id !== "string" || !/^[0-9A-Za-z][0-9A-Za-z_.:-]{0,63}$/.test(id)) {
        throw new HostError("bad_request", "invalid paneId");
    }
    return id;
}
const SAFE_GIT_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/;
/** Validates a git branch name or baseRef strictly against option/path/ref injection. */
export function validateGitRefName(ref, label = "branch") {
    if (typeof ref !== "string") {
        throw new HostError("bad_request", `invalid git ${label}`);
    }
    const trimmed = ref.trim();
    if (!SAFE_GIT_REF_RE.test(trimmed) ||
        trimmed.startsWith("-") ||
        trimmed.startsWith(".") ||
        trimmed.endsWith("/") ||
        trimmed.endsWith(".") ||
        trimmed.endsWith(".lock") ||
        trimmed.includes("..") ||
        trimmed.includes("//") ||
        trimmed.includes("/.") ||
        trimmed.includes(".lock/") ||
        trimmed.includes("@{")) {
        throw new HostError("bad_request", `invalid git ${label}`);
    }
    return trimmed;
}
const AGY_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;
const AGY_AGENT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const AGY_EFFORTS = new Set(["none", "low", "medium", "high", "xhigh", "max"]);
const AGY_MODES = new Set(["default", "accept-edits", "auto", "plan"]);
export function validateAgyModelId(v) {
    if (typeof v !== "string")
        throw new HostError("bad_request", "invalid agy model");
    const trimmed = v.trim();
    if (!AGY_MODEL_ID_RE.test(trimmed) || trimmed.includes("..")) {
        throw new HostError("bad_request", "invalid agy model");
    }
    return trimmed;
}
export function validateAgyEffort(v) {
    if (typeof v !== "string")
        throw new HostError("bad_request", "invalid agy effort");
    const trimmed = v.trim().toLowerCase();
    if (!AGY_EFFORTS.has(trimmed)) {
        throw new HostError("bad_request", "invalid agy effort");
    }
    return trimmed;
}
export function validateAgyMode(v) {
    if (typeof v !== "string")
        throw new HostError("bad_request", "invalid agy mode");
    const trimmed = v.trim().toLowerCase();
    if (!AGY_MODES.has(trimmed)) {
        throw new HostError("bad_request", "invalid agy mode");
    }
    return trimmed;
}
export function validateAgyAgentName(v) {
    if (typeof v !== "string")
        throw new HostError("bad_request", "invalid agy agent");
    const trimmed = v.trim();
    if (!AGY_AGENT_NAME_RE.test(trimmed) || trimmed.includes("..")) {
        throw new HostError("bad_request", "invalid agy agent");
    }
    return trimmed;
}
export function validateAgyConversationId(v) {
    if (typeof v !== "string")
        throw new HostError("bad_request", "invalid conversationId");
    const trimmed = v.trim();
    if (!AGY_ARTIFACT_UUID_RE.test(trimmed)) {
        throw new HostError("bad_request", "invalid conversationId");
    }
    return trimmed;
}
