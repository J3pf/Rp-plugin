// Bounded, secret-filtered file listing and text file reading for rp-host (File Browser + @file autocomplete).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readAgyStatuslineTelemetry } from "./bridge/agy-statusline.js";
import { canonicalRootsFor, ceilingDirsFor, execGit, resolveGitRepoRoot } from "./git.js";
import { AGY_ARTIFACT_UUID_RE, HostError, isBlockedSecretPath, isInside, resolveFileWithinRoots, resolveReadableAgyArtifact, resolveWithinRoots, } from "./validate.js";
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
    const rawLimit = typeof opts.limit === "number" && Number.isFinite(opts.limit) ? opts.limit : DEFAULT_LIMIT;
    const limit = Math.max(1, Math.min(MAX_RETURN_LIMIT, Math.floor(rawLimit)));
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
/** Trims an incomplete trailing multi-byte UTF-8 sequence caused by slicing at a byte limit. */
function trimIncompleteUtf8Tail(buf) {
    if (buf.length === 0)
        return buf;
    let leadIdx = buf.length - 1;
    let continuations = 0;
    while (leadIdx >= 0 && continuations < 3 && (buf[leadIdx] & 0xc0) === 0x80) {
        leadIdx--;
        continuations++;
    }
    if (leadIdx < 0)
        return buf;
    const lead = buf[leadIdx];
    let expected = 1;
    if ((lead & 0xe0) === 0xc0)
        expected = 2;
    else if ((lead & 0xf0) === 0xe0)
        expected = 3;
    else if ((lead & 0xf8) === 0xf0)
        expected = 4;
    return buf.length - leadIdx < expected ? buf.subarray(0, leadIdx) : buf;
}
/**
 * When a requested Brain artifact path carries a UUID whose conversation workspace is locally
 * resolvable (via agy-statusline telemetry), verify that workspace is inside `cfg.roots`
 * BEFORE resolving the artifact file (preventing cross-workspace reads and existence oracles).
 */
export function assertAgyArtifactWorkspaceInRoots(cfg, requestedPath, homeDir = os.homedir()) {
    const normalized = path.resolve(requestedPath);
    const segments = normalized.replace(/\\/g, "/").split("/").filter(Boolean);
    if (segments.length < 3)
        return;
    const brainSeg = segments[segments.length - 3]?.toLowerCase();
    const rawConvId = segments[segments.length - 2] ?? "";
    if (brainSeg !== "brain" || !AGY_ARTIFACT_UUID_RE.test(rawConvId))
        return;
    const convId = rawConvId.toLowerCase();
    const telemetry = readAgyStatuslineTelemetry(convId, homeDir, Number.MAX_SAFE_INTEGER) ??
        (rawConvId !== convId ? readAgyStatuslineTelemetry(rawConvId, homeDir, Number.MAX_SAFE_INTEGER) : null);
    if (!telemetry?.cwd)
        return;
    try {
        resolveWithinRoots(cfg, telemetry.cwd);
    }
    catch {
        throw new HostError("bad_request", "artifact conversation workspace is outside allowed roots");
    }
}
export function readHostFile(cfg, requestedCwd, requestedPath, opts = {}) {
    if (opts.redactContent) {
        throw new HostError("bad_request", "file reading is disabled in redactContent mode");
    }
    const rawMaxBytes = typeof opts.maxBytes === "number" && Number.isFinite(opts.maxBytes) ? opts.maxBytes : DEFAULT_READ_BYTES;
    const maxBytes = Math.max(1, Math.min(MAX_READ_BYTES, Math.floor(rawMaxBytes)));
    const realCwd = resolveWithinRoots(cfg, requestedCwd);
    let resolved;
    let isAgyArtifact = false;
    try {
        resolved = resolveFileWithinRoots(cfg, requestedCwd, requestedPath, Number.MAX_SAFE_INTEGER);
    }
    catch (err) {
        if (err instanceof HostError &&
            err.code === "bad_request" &&
            err.message === "file path is outside the agent workspace" &&
            typeof requestedPath === "string" &&
            path.isAbsolute(requestedPath)) {
            assertAgyArtifactWorkspaceInRoots(cfg, requestedPath, opts.homeDir);
            resolved = resolveReadableAgyArtifact(requestedPath, Number.MAX_SAFE_INTEGER, opts.homeDir);
            isAgyArtifact = true;
        }
        else {
            throw err;
        }
    }
    const relPath = isAgyArtifact ? resolved.name : path.relative(realCwd, resolved.realPath).split(path.sep).join("/");
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    let fd;
    try {
        fd = fs.openSync(resolved.realPath, flags);
    }
    catch (err) {
        if (err?.code === "ELOOP")
            throw new HostError("bad_request", "file path changed to a symlink");
        if (err?.code === "ENOENT")
            throw new HostError("not_found", "file does not exist");
        throw new HostError("bad_request", "cannot open file");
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
        const truncated = st.size > slice.length;
        const utf8Slice = truncated ? trimIncompleteUtf8Tail(slice) : slice;
        return {
            path: relPath,
            content: utf8Slice.toString("utf8"),
            size: st.size,
            truncated,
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
