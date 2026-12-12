import fs from "node:fs";
import path from "node:path";
/**
 * Canonicalize a filesystem path using `fs.realpathSync.native` when available so Windows 8.3
 * short names (e.g. `RUNNER~1`) and case differences expand identically to git / OS APIs.
 */
export function realpathNative(targetPath) {
    return typeof fs.realpathSync.native === "function" ? fs.realpathSync.native(targetPath) : fs.realpathSync(targetPath);
}
/** Returns true when `target` is equal to or lexically inside `root` (case-insensitive on Windows). */
export function isInside(root, target, platform = process.platform) {
    const p = platform === "win32" ? path.win32 : path.posix;
    const r = platform === "win32" ? root.toLowerCase() : root;
    const t = platform === "win32" ? target.toLowerCase() : target;
    const rel = p.relative(r, t);
    return rel === "" || (!rel.startsWith("..") && !p.isAbsolute(rel));
}
const BLOCKED_SECRET_DIRS = new Set([".ssh", ".gnupg", ".aws", ".docker", ".git", ".rp", ".pi"]);
const BLOCKED_SECRET_EXACT = new Set([
    ".env",
    ".netrc",
    ".npmrc",
    ".pypirc",
    ".pgpass",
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
]);
const BLOCKED_SECRET_EXTS = new Set([".pem", ".key", ".p8", ".p12", ".pfx", ".jks", ".keystore"]);
/** Returns true if any path segment or filename matches known secret, key, or VCS credential patterns. */
export function isBlockedSecretPath(filePath, platform = process.platform) {
    const normalized = filePath.replace(/\\/g, "/");
    const segments = normalized.split("/").filter(Boolean);
    if (segments.length === 0)
        return true;
    for (let i = 0; i < segments.length; i++) {
        const seg = segments[i].toLowerCase();
        if (BLOCKED_SECRET_DIRS.has(seg))
            return true;
        if (i === segments.length - 1) {
            if (BLOCKED_SECRET_EXACT.has(seg))
                return true;
            if (seg.startsWith(".env"))
                return true;
            if (/^id_(?:rsa|ed25519|ecdsa|dsa)(?:\..+)?$/.test(seg))
                return true;
            const ext = (platform === "win32" ? path.win32 : path.posix).extname(seg);
            if (ext && BLOCKED_SECRET_EXTS.has(ext))
                return true;
        }
    }
    return false;
}
