// Bounded, secret-filtered file listing and text file reading for rp-host (File Browser + @file autocomplete).
import fs from "node:fs";
import path from "node:path";
import { canonicalRootsFor, ceilingDirsFor, execGit, resolveGitRepoRoot } from "./git.js";
import { HostError, isBlockedSecretPath, isInside, MAX_EXPORT_FILE_BYTES, resolveFileWithinRoots, resolveWithinRoots } from "./validate.js";
const MAX_SCAN_FILES = 4000;
const MAX_RETURN_LIMIT = 200;
const DEFAULT_LIMIT = 60;
const MAX_READ_BYTES = 131_072; // 128 KiB
const DEFAULT_READ_BYTES = 65_536; // 64 KiB
const IGNORED_DIRS = new Set([
    ".git",
    "node_modules",
    "dist",
    "build",
    ".gradle",
    ".next",
    ".nuxt",
    "target",
    ".venv",
    "__pycache__",
    ".idea",
    ".rp-worktrees",
]);
function walkBoundedFiles(rootReal, maxEntries) {
    const out = [];
    let truncated = false;
    const stack = [{ dir: rootReal, relPrefix: "" }];
    while (stack.length > 0) {
        const cur = stack.pop();
        let dirents;
        try {
            dirents = fs.readdirSync(cur.dir, { withFileTypes: true });
        }
        catch {
            continue;
        }
        dirents.sort((a, b) => a.name.localeCompare(b.name));
        for (const ent of dirents) {
            if (ent.isSymbolicLink())
                continue;
            const rel = cur.relPrefix ? `${cur.relPrefix}/${ent.name}` : ent.name;
            if (ent.isDirectory()) {
                if (IGNORED_DIRS.has(ent.name) || isBlockedSecretPath(rel))
                    continue;
                stack.push({ dir: path.join(cur.dir, ent.name), relPrefix: rel });
            }
            else if (ent.isFile()) {
                if (isBlockedSecretPath(rel))
                    continue;
                if (out.length >= maxEntries) {
                    truncated = true;
                    return { paths: out, truncated };
                }
                out.push(rel);
            }
        }
    }
    return { paths: out, truncated };
}
function scoreMatch(filePath, tokens) {
    const lower = filePath.toLowerCase();
    const base = path.posix.basename(lower);
    let score = 0;
    for (const tok of tokens) {
        if (!lower.includes(tok))
            return -1;
        if (base === tok)
            score += 100;
        else if (base.startsWith(tok))
            score += 60;
        else if (base.includes(tok))
            score += 30;
        else
            score += 10;
    }
    return score - filePath.length * 0.01;
}
export async function listHostFiles(cfg, requestedCwd, opts = {}) {
    if (opts.redactContent) {
        throw new HostError("bad_request", "file listing is disabled in redactContent mode");
    }
    const cwd = resolveWithinRoots(cfg, requestedCwd);
    if (isBlockedSecretPath(cwd)) {
        throw new HostError("bad_request", "directory is blocked by secret denylist");
    }
    const limit = Math.max(1, Math.min(MAX_RETURN_LIMIT, Math.floor(opts.limit ?? DEFAULT_LIMIT)));
    const rawQuery = (opts.query ?? "").trim().toLowerCase().slice(0, 200);
    const tokens = rawQuery ? rawQuery.split(/\s+/).filter(Boolean) : [];
    let candidates = [];
    let scanTruncated = false;
    const canonicalRoots = canonicalRootsFor(cfg);
    const ceilingDirs = ceilingDirsFor(cfg, canonicalRoots);
    const repo = await resolveGitRepoRoot(cwd, canonicalRoots, ceilingDirs, 3000);
    const gitRes = repo.ok
        ? await execGit(cwd, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], 5000, ceilingDirs)
        : { stdout: "", stderr: "", code: 1 };
    if (gitRes.code === 0) {
        const rawPaths = gitRes.stdout.split("\0").filter(Boolean);
        for (const p of rawPaths) {
            const norm = p.replace(/\\/g, "/");
            if (norm.startsWith("/") || norm.startsWith("..") || norm.includes("/../"))
                continue;
            if (isBlockedSecretPath(norm))
                continue;
            candidates.push(norm);
            if (candidates.length >= MAX_SCAN_FILES) {
                scanTruncated = true;
                break;
            }
        }
    }
    else {
        const walked = walkBoundedFiles(cwd, MAX_SCAN_FILES);
        candidates = walked.paths;
        scanTruncated = walked.truncated;
    }
    let matched;
    if (tokens.length === 0) {
        matched = candidates;
    }
    else {
        const scored = [];
        for (const p of candidates) {
            const s = scoreMatch(p, tokens);
            if (s >= 0)
                scored.push({ path: p, score: s });
        }
        scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
        matched = scored.map((x) => x.path);
    }
    const truncated = scanTruncated || matched.length > limit;
    const sliced = matched.slice(0, limit);
    const files = [];
    for (const rel of sliced) {
        const full = path.resolve(cwd, rel);
        if (!isInside(cwd, full) || isBlockedSecretPath(full))
            continue;
        let size;
        try {
            const lst = fs.lstatSync(full);
            if (lst.isSymbolicLink() || !lst.isFile())
                continue;
            size = lst.size;
        }
        catch {
            continue;
        }
        files.push({ path: rel, ...(size !== undefined ? { size } : {}) });
    }
    return { cwd, files, truncated };
}
export function readHostFile(cfg, requestedCwd, requestedPath, opts = {}) {
    if (opts.redactContent) {
        throw new HostError("bad_request", "file reading is disabled in redactContent mode");
    }
    const maxBytes = Math.max(1, Math.min(MAX_READ_BYTES, Math.floor(opts.maxBytes ?? DEFAULT_READ_BYTES)));
    const resolved = resolveFileWithinRoots(cfg, requestedCwd, requestedPath, MAX_EXPORT_FILE_BYTES);
    const realCwd = resolveWithinRoots(cfg, requestedCwd);
    const relPath = path.relative(realCwd, resolved.realPath).split(path.sep).join("/");
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    let fd;
    try {
        fd = fs.openSync(resolved.realPath, flags);
    }
    catch (err) {
        if (err?.code === "ELOOP")
            throw new HostError("bad_request", "file path changed to a symlink");
        if (err?.code === "ENOENT")
            throw new HostError("not_found", "file does not exist");
        throw new HostError("bad_request", err?.message ?? "cannot open file");
    }
    try {
        const st = fs.fstatSync(fd);
        if (!st.isFile() || st.dev !== resolved.dev || st.ino !== resolved.ino) {
            throw new HostError("bad_request", "file changed during read");
        }
        const toRead = Math.min(st.size, maxBytes);
        const buf = Buffer.allocUnsafe(toRead);
        let offset = 0;
        while (offset < toRead) {
            const n = fs.readSync(fd, buf, offset, toRead - offset, offset);
            if (n <= 0)
                break;
            offset += n;
        }
        const slice = offset === toRead ? buf : buf.subarray(0, offset);
        const sampleLen = Math.min(slice.length, 4096);
        for (let i = 0; i < sampleLen; i++) {
            if (slice[i] === 0) {
                return { path: relPath, content: "", size: st.size, truncated: false, binary: true };
            }
        }
        return {
            path: relPath,
            content: slice.toString("utf8"),
            size: st.size,
            truncated: st.size > slice.length,
        };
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
