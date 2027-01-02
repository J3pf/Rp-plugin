import fs from "node:fs";
import path from "node:path";
/**
 * Canonicalize a filesystem path using `fs.realpathSync.native` when available so Windows 8.3
 * short names (e.g. `RUNNER~1`) and case differences expand identically to git / OS APIs.
 */
export function realpathNative(targetPath) {
    return typeof fs.realpathSync.native === "function" ? fs.realpathSync.native(targetPath) : fs.realpathSync(targetPath);
}
function stripWinExtendedPrefix(p) {
    if (p.startsWith("\\\\?\\UNC\\"))
        return `\\\\${p.slice(8)}`;
    if (p.startsWith("\\\\?\\"))
        return p.slice(4);
    return p;
}
/**
 * Returns true when `target` is inside `root` (case-insensitive on Windows).
 * When `strict` is true, `target === root` returns false.
 */
export function isInside(root, target, platformOrOpts = process.platform, opts) {
    if (!root || !target)
        return false;
    const platform = typeof platformOrOpts === "string" ? platformOrOpts : (platformOrOpts.platform ?? process.platform);
    const strict = typeof platformOrOpts === "string" ? Boolean(opts?.strict) : Boolean(platformOrOpts.strict);
    const p = platform === "win32" ? path.win32 : path.posix;
    const rawRoot = platform === "win32" ? stripWinExtendedPrefix(root) : root;
    const rawTarget = platform === "win32" ? stripWinExtendedPrefix(target) : target;
    if (p.isAbsolute(rawRoot) !== p.isAbsolute(rawTarget))
        return false;
    const r = platform === "win32" ? rawRoot.toLowerCase() : rawRoot;
    const t = platform === "win32" ? rawTarget.toLowerCase() : rawTarget;
    const rel = p.relative(r, t);
    if (rel === "")
        return !strict;
    return rel !== ".." && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel);
}
const BLOCKED_SECRET_DIRS = new Set([
    ".ssh",
    ".gnupg",
    ".aws",
    ".docker",
    ".git",
    ".rp",
    ".pi",
    ".gentle-shell",
    ".kube",
    ".azure",
    ".gcloud",
    ".terraform",
]);
const BLOCKED_SECRET_EXACT = new Set([
    ".env",
    ".netrc",
    ".npmrc",
    ".pypirc",
    ".pgpass",
    ".git-credentials",
    ".yarnrc.yml",
    "keystore.properties",
    "google-services.json",
    "googleservice-info.plist",
    "host.json",
    "credentials",
    "credentials.json",
    "secrets.json",
    "secrets.yaml",
    "secrets.yml",
    "id_rsa",
    "id_ed25519",
    "id_ecdsa",
    "id_dsa",
    "id_ecdsa_sk",
    "id_ed25519_sk",
]);
const BLOCKED_SECRET_EXTS = new Set([
    ".pem",
    ".key",
    ".p8",
    ".p12",
    ".pfx",
    ".jks",
    ".keystore",
    ".tfstate",
    ".env",
    ".db",
    ".db-wal",
    ".db-shm",
    ".db-journal",
    ".sqlite",
    ".sqlite3",
    ".sqlite-wal",
    ".sqlite-shm",
    ".sqlite-journal",
    ".sqlite3-wal",
    ".sqlite3-shm",
    ".sqlite3-journal",
]);
/** Returns true if any path segment or filename matches known secret, key, or VCS credential patterns. */
export function isBlockedSecretPath(filePath, platform = process.platform) {
    if (!filePath || filePath.includes("\0"))
        return true;
    const normalized = filePath.replace(/\\/g, "/");
    const rawSegments = normalized.split("/");
    const segments = [];
    for (let i = 0; i < rawSegments.length; i++) {
        let seg = rawSegments[i].toLowerCase();
        if (!seg || seg === ".")
            continue;
        if (platform === "win32") {
            // Preserve drive-letter root like "c:" at the start, but strip NTFS ADS (`:stream`) elsewhere.
            if (!(segments.length === 0 && /^[a-z]:$/.test(seg))) {
                const colonIdx = seg.indexOf(":");
                if (colonIdx !== -1)
                    seg = seg.slice(0, colonIdx);
            }
            seg = seg.replace(/[. ]+$/, "");
            if (!seg || seg === ".")
                continue;
        }
        segments.push(seg);
    }
    if (segments.length === 0)
        return true;
    for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        if (BLOCKED_SECRET_DIRS.has(seg))
            return true;
        if (i === segments.length - 1) {
            if (BLOCKED_SECRET_EXACT.has(seg))
                return true;
            if (seg.startsWith(".env") || seg.endsWith(".env"))
                return true;
            if (seg.endsWith(".tfstate") || seg.endsWith(".tfstate.backup"))
                return true;
            if (/^id_(?:rsa|ed25519|ecdsa|dsa)(?:_sk)?(?:\..+)?$/.test(seg))
                return true;
            const ext = (platform === "win32" ? path.win32 : path.posix).extname(seg);
            if (ext && BLOCKED_SECRET_EXTS.has(ext))
                return true;
        }
    }
    return false;
}
/**
 * Atomically opens an existing regular non-symlink file with O_NOFOLLOW | O_NONBLOCK and verifies
 * via fstatSync that `isFile()`, `dev`, and `ino` match the initial lstatSync (TOCTOU-safe).
 * Caller is responsible for closing `fd`. Returns `null` on missing, symlink, FIFO, dir, or error.
 */
export function openRegularNoFollow(filePath) {
    if (!filePath || filePath.includes("\0"))
        return null;
    let pre;
    try {
        pre = fs.lstatSync(filePath);
    }
    catch {
        return null;
    }
    if (!pre.isFile() || pre.isSymbolicLink())
        return null;
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    let fd;
    try {
        fd = fs.openSync(filePath, flags);
    }
    catch {
        return null;
    }
    try {
        const st = fs.fstatSync(fd);
        if (!st.isFile() || st.dev !== pre.dev || st.ino !== pre.ino) {
            try {
                fs.closeSync(fd);
            }
            catch {
                /* ignore */
            }
            return null;
        }
        return { fd, st };
    }
    catch {
        try {
            fs.closeSync(fd);
        }
        catch {
            /* ignore */
        }
        return null;
    }
}
/** Reads a regular non-symlink file up to `maxBytes` using `openRegularNoFollow`. Returns `null` if > `maxBytes` or invalid. */
export function readRegularFileNoFollow(filePath, maxBytes) {
    if (!Number.isFinite(maxBytes) || maxBytes < 0)
        return null;
    const opened = openRegularNoFollow(filePath);
    if (!opened)
        return null;
    const { fd, st } = opened;
    try {
        const cap = Math.floor(maxBytes);
        if (st.size > cap)
            return null;
        const chunks = [];
        let total = 0;
        const chunkSize = Math.max(1, Math.min(64 * 1024, cap + 1));
        const scratch = Buffer.allocUnsafe(chunkSize);
        while (true) {
            const remaining = cap + 1 - total;
            if (remaining <= 0)
                return null;
            const toRead = Math.min(chunkSize, remaining);
            const n = fs.readSync(fd, scratch, 0, toRead, null);
            if (n <= 0)
                break;
            total += n;
            if (total > cap)
                return null;
            chunks.push(Buffer.from(scratch.subarray(0, n)));
        }
        return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
    }
    catch {
        return null;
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
