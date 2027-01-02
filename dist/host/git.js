import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { MAX_FRAME_BYTES } from "../shared/protocol.js";
import { truncateBytes } from "../shared/util.js";
import { realpathNative } from "../shared/path-guard.js";
import { HostError, isBlockedSecretPath, isInside, resolveWithinRoots, validateGitRefName } from "./validate.js";
const MAX_DIFF_FILES = 100;
const DIFF_BATCH_SIZE = 50;
const MAX_FILE_PATCH_BYTES = 64 * 1024;
const MAX_TOTAL_PATCH_BYTES = 512 * 1024;
const MAX_UNTRACKED_DIFF_BYTES = 1024 * 1024;
const MAX_DIFF_JSON_BYTES = Math.min(MAX_TOTAL_PATCH_BYTES + 64 * 1024, MAX_FRAME_BYTES - 64 * 1024);
const DIFF_DEADLINE_MS = 10_000;
export function execGit(cwd, args, timeout = 5000, ceilingDirs) {
    return new Promise((resolve) => {
        let settled = false;
        let killTimer;
        let termTimer;
        const env = {
            ...process.env,
            GIT_LITERAL_PATHSPECS: "1",
            GIT_OPTIONAL_LOCKS: "0",
            GIT_TERMINAL_PROMPT: "0",
        };
        if (ceilingDirs && ceilingDirs.length > 0) {
            env.GIT_CEILING_DIRECTORIES = ceilingDirs.join(path.delimiter);
        }
        const child = execFile("git", ["--no-optional-locks", "--literal-pathspecs", "-c", "core.quotePath=false", ...args], {
            cwd,
            // No `timeout` here on purpose: Node's own timeout fires first, reports no numeric code, and
            // preempts the SIGTERM-to-SIGKILL escalation below, so a hung git looked like an ordinary
            // exit-1 failure. The escalation is owned by the timers underneath.
            maxBuffer: 4 * 1024 * 1024,
            windowsHide: true,
            env,
        }, (err, stdout, stderr) => {
            if (settled)
                return;
            settled = true;
            if (killTimer)
                clearTimeout(killTimer);
            if (termTimer)
                clearTimeout(termTimer);
            // A child killed by a signal carries no numeric code, so it used to be reported as exit 1 and
            // was indistinguishable from git failing on its own. Keep the -1 sentinel and name the signal.
            const killedBy = err && typeof err.signal === "string" ? err.signal : null;
            if (killedBy) {
                resolve({ stdout: stdout || "", stderr: `git command killed by ${killedBy}${stderr ? `: ${stderr}` : ""}`, code: -1 });
                return;
            }
            const errCode = err && "code" in err ? err.code : undefined;
            const code = typeof errCode === "number" ? errCode : err ? 1 : 0;
            let outStderr = stderr || "";
            if (err && !outStderr.trim()) {
                const codeStr = typeof errCode === "string" && errCode ? errCode : "";
                const msg = err.message || "";
                outStderr = codeStr && !msg.includes(codeStr) ? `${codeStr}: ${msg}`.trim() : msg || codeStr;
            }
            resolve({ stdout: stdout || "", stderr: outStderr, code });
        });
        const sigkillGraceMs = Math.min(1_000, Math.max(200, timeout));
        termTimer = setTimeout(() => {
            if (settled)
                return;
            try {
                child.kill("SIGTERM");
            }
            catch {
                /* ignore */
            }
        }, timeout);
        termTimer.unref?.();
        killTimer = setTimeout(() => {
            if (settled)
                return;
            settled = true;
            clearTimeout(termTimer);
            try {
                child.kill("SIGKILL");
            }
            catch {
                /* ignore */
            }
            resolve({ stdout: "", stderr: "git command timed out (SIGKILL)", code: -1 });
        }, timeout + sigkillGraceMs);
        killTimer.unref?.();
    });
}
export function canonicalRootsFor(cfg) {
    return cfg.roots.map((r) => {
        const abs = path.resolve(r);
        try {
            return realpathNative(abs);
        }
        catch {
            return abs;
        }
    });
}
export function ceilingDirsFor(cfg, canonicalRoots) {
    const allRoots = new Set();
    for (const r of cfg.roots)
        allRoots.add(path.resolve(r));
    for (const r of canonicalRoots)
        allRoots.add(r);
    const rootList = [...allRoots];
    const ceilings = new Set();
    for (const root of rootList) {
        const parent = path.dirname(root);
        if (!parent || parent === root)
            continue;
        let realParent = null;
        try {
            realParent = realpathNative(parent);
        }
        catch {
            realParent = null;
        }
        // Do not set a ceiling on a directory that is itself inside another configured root.
        if (rootList.some((other) => isInside(other, parent) || (realParent !== null && isInside(other, realParent))))
            continue;
        ceilings.add(parent);
        if (realParent && realParent !== parent)
            ceilings.add(realParent);
    }
    return [...ceilings];
}
export async function resolveGitRepoRoot(cwd, canonicalRoots, ceilingDirs, timeoutMs = 5000) {
    const topRes = await execGit(cwd, ["rev-parse", "--show-toplevel"], timeoutMs, ceilingDirs);
    if (topRes.code !== 0) {
        const stderr = topRes.stderr.trim();
        return {
            ok: false,
            outsideRoots: false,
            notRepo: /not a git repository/i.test(stderr),
            stderr: stderr || "git rev-parse failed",
        };
    }
    const rawTop = topRes.stdout.trim();
    if (!rawTop) {
        return { ok: false, outsideRoots: false, notRepo: true, stderr: "not a git repository" };
    }
    let realRepoRoot;
    try {
        realRepoRoot = realpathNative(rawTop);
    }
    catch {
        return { ok: false, outsideRoots: true, notRepo: false, stderr: "git repository is outside allowed roots" };
    }
    let realCwd = path.resolve(cwd);
    try {
        realCwd = realpathNative(realCwd);
    }
    catch {
        /* keep resolved lexical path */
    }
    if (!canonicalRoots.some((r) => isInside(r, realRepoRoot)) || !isInside(realRepoRoot, realCwd)) {
        return { ok: false, outsideRoots: true, notRepo: false, stderr: "git repository is outside allowed roots" };
    }
    const rel = path.relative(realRepoRoot, realCwd);
    const cwdPrefix = rel ? rel.split(path.sep).join("/") : "";
    return { ok: true, repoRoot: realRepoRoot, cwdPrefix };
}
function toCwdRelativePath(repoRelPath, cwdPrefix) {
    const normalized = repoRelPath.replace(/\\/g, "/");
    if (!cwdPrefix)
        return normalized;
    const prefix = `${cwdPrefix}/`;
    const matches = process.platform === "win32"
        ? normalized.toLowerCase().startsWith(prefix.toLowerCase())
        : normalized.startsWith(prefix);
    if (!matches)
        return null;
    return normalized.slice(prefix.length);
}
/** Parse the `## ...` branch header line from `git status --porcelain=v1 -b`. */
export function parsePorcelainBranchHeader(headerLine) {
    const line = headerLine.replace(/\r$/, "");
    if (!line.startsWith("## "))
        return null;
    const rest = line.slice(3).trim();
    if (!rest)
        return null;
    if (rest === "HEAD (no branch)" || rest.startsWith("HEAD (no branch)"))
        return "HEAD";
    const unbornMatch = /^(?:No commits yet|Initial commit) on (.+)$/.exec(rest);
    if (unbornMatch)
        return unbornMatch[1].trim() || null;
    const dotsIdx = rest.indexOf("...");
    if (dotsIdx >= 0)
        return rest.slice(0, dotsIdx).trim() || null;
    return rest.split(/\s+\[/, 1)[0].trim() || null;
}
/** Lightweight branch and tracked/untracked dirty status poll using a single `git status` spawn. */
export async function readGitHeadAndDirty(cwd, untracked = false, ceilingDirs) {
    const st = await execGit(cwd, ["status", "--porcelain=v1", "-b", untracked ? "-u" : "-uno"], 2000, ceilingDirs);
    if (st.code !== 0)
        return null;
    const lines = st.stdout.split("\n");
    let branch = null;
    let dirty = false;
    for (const rawLine of lines) {
        const line = rawLine.replace(/\r$/, "");
        if (!line)
            continue;
        if (line.startsWith("## ")) {
            if (branch === null)
                branch = parsePorcelainBranchHeader(line);
            continue;
        }
        if (line.trim().length > 0) {
            dirty = true;
        }
    }
    return { branch, dirty };
}
function validateRepoRelativePath(cwd, relPath) {
    const clean = relPath.replace(/\r$/, "");
    if (!clean ||
        clean.includes("\0") ||
        clean.startsWith("-") ||
        clean.startsWith(":(") ||
        path.isAbsolute(clean) ||
        path.win32.isAbsolute(clean)) {
        throw new HostError("bad_request", "invalid relative path");
    }
    const normalized = path.posix.normalize(clean.replace(/\\/g, "/")).replace(/\/+$/, "");
    if (!normalized ||
        normalized === "." ||
        normalized === ".." ||
        normalized.startsWith("../") ||
        normalized.startsWith("/") ||
        normalized.startsWith("-") ||
        normalized.startsWith(":(")) {
        throw new HostError("bad_request", "invalid relative path");
    }
    const absPath = path.resolve(cwd, normalized);
    if (absPath === cwd || !isInside(cwd, absPath)) {
        throw new HostError("bad_request", "invalid relative path");
    }
    // Verify closest existing ancestor does not escape cwd via symlink
    let cur = path.dirname(absPath);
    while (cur !== cwd && isInside(cwd, cur)) {
        if (fs.existsSync(cur)) {
            let realCur;
            try {
                realCur = realpathNative(cur);
            }
            catch {
                throw new HostError("bad_request", "invalid relative path");
            }
            if (!isInside(cwd, realCur)) {
                throw new HostError("bad_request", "path escapes repository via symlink");
            }
            if (isBlockedSecretPath(realCur)) {
                throw new HostError("bad_request", "accessing secret or credential paths is forbidden");
            }
            break;
        }
        const parent = path.dirname(cur);
        if (parent === cur)
            break;
        cur = parent;
    }
    let isSymlink = false;
    let isDirectory = false;
    try {
        const lst = fs.lstatSync(absPath);
        if (lst.isSymbolicLink()) {
            isSymlink = true;
        }
        else if (lst.isDirectory()) {
            isDirectory = true;
        }
        else {
            const realTarget = realpathNative(absPath);
            if (!isInside(cwd, realTarget)) {
                throw new HostError("bad_request", "path escapes repository via symlink");
            }
            if (isBlockedSecretPath(realTarget)) {
                throw new HostError("bad_request", "accessing secret or credential paths is forbidden");
            }
        }
    }
    catch (e) {
        if (e instanceof HostError)
            throw e;
        // File may be deleted in working tree; ancestor check above is sufficient
    }
    return { relPath: normalized, absPath, isSymlink, isDirectory };
}
/** Parse `git status --porcelain -z` output into status code + target relative path records. */
function parsePorcelainZ(stdout) {
    const entries = [];
    const fields = stdout.split("\0");
    for (let i = 0; i < fields.length; i++) {
        const field = fields[i];
        if (field.length < 4)
            continue;
        const code = field.slice(0, 2);
        const rel = field.slice(3);
        let origPath;
        if (code.includes("R") || code.includes("C")) {
            // Porcelain -z emits target path first, then NUL + original path
            origPath = fields[++i] || undefined;
        }
        if (rel)
            entries.push({ code, path: rel, ...(origPath ? { origPath } : {}) });
    }
    return entries;
}
export function matchPorcelainEntry(entries, relPath, cwdPrefix, platform = process.platform) {
    const target = platform === "win32" ? relPath.toLowerCase() : relPath;
    return entries.find((e) => {
        const candidate = toCwdRelativePath(e.path, cwdPrefix);
        if (candidate === null)
            return false;
        return platform === "win32" ? candidate.toLowerCase() === target : candidate === target;
    });
}
function isDiffAbortError(res) {
    return res.code === -1 || /ERR_CHILD_PROCESS_STDIO_MAXBUFFER/i.test(res.stderr);
}
function sampleFileHasNulByte(filePath) {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    let fd;
    try {
        fd = fs.openSync(filePath, flags);
    }
    catch {
        return false;
    }
    try {
        const st = fs.fstatSync(fd);
        if (!st.isFile())
            return false;
        const len = Math.min(st.size, 4096);
        if (len <= 0)
            return false;
        const buf = Buffer.allocUnsafe(len);
        const n = fs.readSync(fd, buf, 0, len, 0);
        for (let i = 0; i < n; i++) {
            if (buf[i] === 0)
                return true;
        }
        return false;
    }
    catch {
        return false;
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
function formatByteLimit(bytes) {
    if (bytes >= 1024)
        return `${Math.max(1, Math.floor(bytes / 1024))}KB`;
    return `${Math.max(0, bytes)}B`;
}
function truncatePatchToJsonBytes(rawPatch, maxJsonBytes) {
    if (Buffer.byteLength(JSON.stringify(rawPatch), "utf8") <= maxJsonBytes) {
        return { patch: rawPatch, truncated: false };
    }
    if (maxJsonBytes <= 0) {
        return { patch: "", truncated: true };
    }
    const notice = `\n... [diff truncated at ${formatByteLimit(maxJsonBytes)}]`;
    if (Buffer.byteLength(JSON.stringify(notice), "utf8") > maxJsonBytes) {
        return { patch: "", truncated: true };
    }
    let lo = 0;
    let hi = Math.min(Buffer.byteLength(rawPatch, "utf8"), maxJsonBytes);
    let best = notice;
    while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const candidate = truncateBytes(rawPatch, mid).text + notice;
        if (Buffer.byteLength(JSON.stringify(candidate), "utf8") <= maxJsonBytes) {
            best = candidate;
            lo = mid + 1;
        }
        else {
            hi = mid - 1;
        }
    }
    return { patch: best, truncated: true };
}
function extractDiffChunkPath(chunk, knownRepoPaths) {
    const nl = chunk.indexOf("\n");
    const header = (nl >= 0 ? chunk.slice(0, nl) : chunk).replace(/\r$/, "");
    if (!header.startsWith("diff --git "))
        return null;
    const rest = header.slice("diff --git ".length);
    // Fast exact match for non-renamed files: `<src>/<path> <dst>/<path>` (handles spaces in paths unambiguously)
    if (rest.length >= 7 && rest[1] === "/" && (rest.length - 5) % 2 === 0) {
        const pLen = (rest.length - 5) / 2;
        if (rest[2 + pLen] === " " && rest[4 + pLen] === "/") {
            const aPath = rest.slice(2, 2 + pLen);
            const bPath = rest.slice(5 + pLen);
            if (aPath === bPath)
                return aPath;
        }
    }
    // Check rename header if present
    const renameMatch = /^rename to (.+)$/m.exec(chunk);
    if (renameMatch) {
        const target = renameMatch[1].replace(/\r$/, "");
        if (target)
            return target;
    }
    // Match against the exact known repository-relative paths requested in this batch
    let bestKnown = null;
    for (const candidate of knownRepoPaths) {
        const suffixIdx = rest.length - candidate.length;
        if (suffixIdx >= 3 &&
            rest.endsWith(candidate) &&
            rest[suffixIdx - 1] === "/" &&
            rest[suffixIdx - 3] === " " &&
            (!bestKnown || candidate.length > bestKnown.length)) {
            bestKnown = candidate;
        }
    }
    if (bestKnown)
        return bestKnown;
    // Fallback to +++ <dst>/<path> or --- <src>/<path> lines
    const plusMatch = /^\+\+\+ [a-z]\/(.+)$/m.exec(chunk);
    if (plusMatch)
        return plusMatch[1].replace(/\r$/, "");
    const minusMatch = /^--- [a-z]\/(.+)$/m.exec(chunk);
    if (minusMatch)
        return minusMatch[1].replace(/\r$/, "");
    return null;
}
function splitBatchedGitDiff(stdout, knownRepoPaths, cwdPrefix) {
    const patches = new Map();
    if (!stdout)
        return patches;
    const chunks = stdout.split(/(?=^diff --git )/m);
    for (const chunk of chunks) {
        if (!chunk.startsWith("diff --git "))
            continue;
        const repoPath = extractDiffChunkPath(chunk, knownRepoPaths);
        if (!repoPath)
            continue;
        const cwdRel = toCwdRelativePath(repoPath, cwdPrefix);
        if (!cwdRel)
            continue;
        const norm = path.posix.normalize(cwdRel.replace(/\\/g, "/")).replace(/\/+$/, "");
        if (norm)
            patches.set(norm, chunk);
    }
    return patches;
}
export async function gitDiff(cfg, requestedCwd, requestedPath, opts = {}) {
    const cwd = resolveWithinRoots(cfg, requestedCwd);
    const startedAt = Date.now();
    const redact = !!opts.redactContent;
    const canonicalRoots = canonicalRootsFor(cfg);
    const ceilingDirs = ceilingDirsFor(cfg, canonicalRoots);
    let validatedFilterPath;
    if (requestedPath !== undefined && requestedPath !== "") {
        const validatedReq = validateRepoRelativePath(cwd, requestedPath);
        if (isBlockedSecretPath(validatedReq.absPath) || isBlockedSecretPath(validatedReq.relPath)) {
            throw new HostError("bad_request", "diffing secret or credential files is forbidden");
        }
        validatedFilterPath = validatedReq.relPath;
    }
    const repo = await resolveGitRepoRoot(cwd, canonicalRoots, ceilingDirs, 5000);
    if (!repo.ok) {
        if (repo.outsideRoots || repo.notRepo) {
            return { cwd, branch: null, files: [], totalAdditions: 0, totalDeletions: 0 };
        }
        throw new HostError("internal", repo.stderr);
    }
    const remainingMs = () => DIFF_DEADLINE_MS - (Date.now() - startedAt);
    const branchTimeout = Math.max(100, Math.min(5000, remainingMs()));
    const branchRes = await execGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"], branchTimeout, ceilingDirs);
    const branch = branchRes.code === 0 ? branchRes.stdout.trim() || null : null;
    const statusArgs = ["status", "--porcelain", "-z", "-u", "--", validatedFilterPath ?? "."];
    const statusTimeout = Math.max(100, Math.min(5000, remainingMs()));
    const statusRes = await execGit(cwd, statusArgs, statusTimeout, ceilingDirs);
    if (statusRes.code !== 0) {
        const msg = statusRes.stderr.trim() || "git status failed";
        if (/not a git repository/i.test(msg)) {
            return { cwd, branch, files: [], totalAdditions: 0, totalDeletions: 0 };
        }
        throw new HostError("internal", msg);
    }
    const entries = parsePorcelainZ(statusRes.stdout);
    const validatedEntries = [];
    for (const entry of entries) {
        if (validatedEntries.length >= MAX_DIFF_FILES)
            break;
        const cwdRel = toCwdRelativePath(entry.path, repo.cwdPrefix);
        if (!cwdRel)
            continue;
        let validated;
        try {
            validated = validateRepoRelativePath(cwd, cwdRel);
        }
        catch {
            continue;
        }
        if (isBlockedSecretPath(validated.absPath) || isBlockedSecretPath(validated.relPath)) {
            continue;
        }
        let status = "modified";
        if (entry.code.includes("A") || entry.code === "??")
            status = "added";
        else if (entry.code.includes("D"))
            status = "deleted";
        else if (entry.code.includes("R"))
            status = "renamed";
        validatedEntries.push({
            code: entry.code,
            relPath: validated.relPath,
            absPath: validated.absPath,
            isSymlink: validated.isSymlink,
            isDirectory: validated.isDirectory,
            status,
        });
    }
    const trackedRelPaths = validatedEntries
        .filter((e) => !(e.status === "added" && e.code === "??") && !e.isSymlink && !e.isDirectory)
        .map((e) => e.relPath);
    const batchedPatches = new Map();
    const batchAttempted = new Set();
    let nextBatchIdx = 0;
    let headIsUnborn = branch === null && branchRes.code !== 0;
    const ensureBatchLoaded = async (relPath) => {
        if (batchAttempted.has(relPath))
            return;
        while (nextBatchIdx < trackedRelPaths.length && !batchAttempted.has(relPath)) {
            const batch = trackedRelPaths.slice(nextBatchIdx, nextBatchIdx + DIFF_BATCH_SIZE);
            nextBatchIdx += batch.length;
            for (const p of batch)
                batchAttempted.add(p);
            const rem = remainingMs();
            if (rem <= 0)
                return;
            const knownRepoPaths = new Set(batch.map((p) => (repo.cwdPrefix ? `${repo.cwdPrefix}/${p}` : p)));
            if (!headIsUnborn) {
                const diffRes = await execGit(cwd, ["diff", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", "-U2", "HEAD", "--", ...batch], Math.max(100, Math.min(5000, rem)), ceilingDirs);
                if (diffRes.code === 0) {
                    for (const [k, v] of splitBatchedGitDiff(diffRes.stdout, knownRepoPaths, repo.cwdPrefix)) {
                        batchedPatches.set(k, v);
                    }
                    continue;
                }
                if (/unknown revision|bad revision|ambiguous argument 'HEAD'/i.test(diffRes.stderr)) {
                    headIsUnborn = true;
                }
            }
            if (headIsUnborn) {
                const remCached = remainingMs();
                if (remCached <= 0)
                    return;
                const cachedRes = await execGit(cwd, ["diff", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", "-U2", "--cached", "--", ...batch], Math.max(100, Math.min(5000, remCached)), ceilingDirs);
                if (cachedRes.code === 0) {
                    for (const [k, v] of splitBatchedGitDiff(cachedRes.stdout, knownRepoPaths, repo.cwdPrefix)) {
                        batchedPatches.set(k, v);
                    }
                }
            }
        }
    };
    const files = [];
    let totalAdditions = 0;
    let totalDeletions = 0;
    let totalPatchJsonBytes = 0;
    let usedJsonBytes = Buffer.byteLength(JSON.stringify({ cwd, branch, files: [], totalAdditions: 0, totalDeletions: 0 }), "utf8") + 64;
    for (const entry of validatedEntries) {
        if (files.length >= MAX_DIFF_FILES)
            break;
        const { code, relPath, absPath, isSymlink, isDirectory, status } = entry;
        const currentRemaining = remainingMs();
        let overBudget = totalPatchJsonBytes >= MAX_TOTAL_PATCH_BYTES ||
            usedJsonBytes >= MAX_DIFF_JSON_BYTES ||
            currentRemaining <= 0;
        let rawPatch = "";
        let preDetectedBinary = false;
        if (!redact && !overBudget && !isSymlink && !isDirectory) {
            if (status === "added" && code === "??") {
                let untrackedStat = null;
                try {
                    untrackedStat = fs.lstatSync(absPath);
                }
                catch {
                    untrackedStat = null;
                }
                if (!untrackedStat || untrackedStat.isSymbolicLink() || !untrackedStat.isFile()) {
                    overBudget = false;
                }
                else if (untrackedStat.size > MAX_UNTRACKED_DIFF_BYTES) {
                    preDetectedBinary = sampleFileHasNulByte(absPath);
                    overBudget = true;
                }
                else {
                    const rem = remainingMs();
                    if (rem <= 0) {
                        overBudget = true;
                    }
                    else {
                        const diffRes = await execGit(cwd, ["diff", "--no-color", "--no-ext-diff", "-U2", "--no-index", "--", "/dev/null", relPath], Math.max(100, Math.min(5000, rem)), ceilingDirs);
                        if (isDiffAbortError(diffRes)) {
                            overBudget = true;
                        }
                        else {
                            rawPatch = diffRes.stdout;
                        }
                    }
                }
            }
            else {
                await ensureBatchLoaded(relPath);
                rawPatch = batchedPatches.get(relPath) ?? "";
                if (!rawPatch) {
                    const remHead = remainingMs();
                    if (remHead <= 0) {
                        overBudget = true;
                    }
                    else {
                        if (!headIsUnborn) {
                            const diffRes = await execGit(cwd, ["diff", "--no-color", "--no-ext-diff", "-U2", "HEAD", "--", relPath], Math.max(100, Math.min(5000, remHead)), ceilingDirs);
                            if (isDiffAbortError(diffRes)) {
                                overBudget = true;
                            }
                            else {
                                rawPatch = diffRes.stdout;
                            }
                        }
                        if (!rawPatch && !overBudget) {
                            const remIndex = remainingMs();
                            if (remIndex <= 0) {
                                overBudget = true;
                            }
                            else {
                                const diffIndex = await execGit(cwd, ["diff", "--no-color", "--no-ext-diff", "-U2", "--", relPath], Math.max(100, Math.min(5000, remIndex)), ceilingDirs);
                                if (isDiffAbortError(diffIndex)) {
                                    overBudget = true;
                                }
                                else {
                                    rawPatch = diffIndex.stdout;
                                }
                                if (!rawPatch && !overBudget) {
                                    const remStaged = remainingMs();
                                    if (remStaged <= 0) {
                                        overBudget = true;
                                    }
                                    else {
                                        const diffStaged = await execGit(cwd, ["diff", "--no-color", "--no-ext-diff", "-U2", "--cached", "--", relPath], Math.max(100, Math.min(5000, remStaged)), ceilingDirs);
                                        if (isDiffAbortError(diffStaged)) {
                                            overBudget = true;
                                        }
                                        else {
                                            rawPatch = diffStaged.stdout;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        const binary = !redact && (preDetectedBinary || rawPatch.includes("Binary files ") || rawPatch.includes("GIT binary patch"));
        let adds = 0;
        let dels = 0;
        if (!redact) {
            for (const pLine of rawPatch.split("\n")) {
                if (pLine.startsWith("+") && !pLine.startsWith("+++"))
                    adds++;
                else if (pLine.startsWith("-") && !pLine.startsWith("---"))
                    dels++;
            }
        }
        const metaStubBytes = Buffer.byteLength(JSON.stringify({
            path: relPath,
            status,
            additions: adds,
            deletions: dels,
            binary,
            patch: "",
            truncated: true,
        }), "utf8") + 1;
        if (usedJsonBytes + metaStubBytes > MAX_DIFF_JSON_BYTES)
            break;
        const remainingTotalJson = Math.max(0, MAX_DIFF_JSON_BYTES - usedJsonBytes - metaStubBytes);
        const remainingPatchJson = Math.max(0, MAX_TOTAL_PATCH_BYTES - totalPatchJsonBytes);
        const maxFileJsonBytes = Math.min(MAX_FILE_PATCH_BYTES, remainingTotalJson, remainingPatchJson);
        let patch = "";
        let truncated = redact || overBudget;
        if (!redact && !overBudget) {
            const res = truncatePatchToJsonBytes(rawPatch, maxFileJsonBytes);
            patch = res.patch;
            truncated = res.truncated;
        }
        const fileEntry = {
            path: relPath,
            status,
            additions: adds,
            deletions: dels,
            binary,
            patch,
            truncated,
        };
        totalPatchJsonBytes += Buffer.byteLength(JSON.stringify(patch), "utf8");
        usedJsonBytes += Buffer.byteLength(JSON.stringify(fileEntry), "utf8") + 1;
        files.push(fileEntry);
        totalAdditions += adds;
        totalDeletions += dels;
    }
    return {
        cwd,
        branch,
        files,
        totalAdditions,
        totalDeletions,
    };
}
export async function gitDiscard(cfg, requestedCwd, rawRelPath, opts = {}) {
    if (opts.redactContent) {
        throw new HostError("bad_request", "git discard is disabled in redactContent mode");
    }
    const cwd = resolveWithinRoots(cfg, requestedCwd);
    const canonicalRoots = canonicalRootsFor(cfg);
    const ceilingDirs = ceilingDirsFor(cfg, canonicalRoots);
    const repo = await resolveGitRepoRoot(cwd, canonicalRoots, ceilingDirs, 5000);
    if (!repo.ok) {
        if (repo.outsideRoots) {
            throw new HostError("bad_request", "git repository is outside allowed roots");
        }
        if (repo.notRepo) {
            throw new HostError("bad_request", "not a git repository");
        }
        throw new HostError("internal", repo.stderr);
    }
    const { relPath, absPath, isSymlink, isDirectory } = validateRepoRelativePath(cwd, rawRelPath);
    if (isDirectory || isSymlink) {
        throw new HostError("bad_request", "path must be a file, not a directory or symlink");
    }
    if (isBlockedSecretPath(absPath) || isBlockedSecretPath(relPath)) {
        throw new HostError("bad_request", "discarding secret or credential files is forbidden");
    }
    const statusRes = await execGit(cwd, ["status", "--porcelain", "-z", "-u", "--", relPath], 5000, ceilingDirs);
    if (statusRes.code !== 0) {
        throw new HostError("internal", statusRes.stderr.trim() || "git status failed");
    }
    let matched = matchPorcelainEntry(parsePorcelainZ(statusRes.stdout), relPath, repo.cwdPrefix);
    let code = matched?.code ?? "";
    // A pathspec-scoped `git status -- <target>` cannot pair a staged rename with its deleted source,
    // so it reports `A ` instead of `R `. Re-check tracked index status to detect staged renames.
    if (code.includes("A") || code.includes("R")) {
        const renameCheck = await execGit(cwd, ["status", "--porcelain", "-z", "-uno"], 5000, ceilingDirs);
        if (renameCheck.code === 0) {
            const fullMatched = matchPorcelainEntry(parsePorcelainZ(renameCheck.stdout), relPath, repo.cwdPrefix);
            if (fullMatched) {
                matched = fullMatched;
                code = fullMatched.code;
            }
        }
    }
    const isUntracked = code === "??";
    if (isUntracked) {
        let lst;
        try {
            lst = fs.lstatSync(absPath);
        }
        catch {
            return { cwd, ok: true, path: relPath };
        }
        if (lst.isDirectory() || lst.isSymbolicLink()) {
            throw new HostError("bad_request", "path must be a file, not a directory or symlink");
        }
        fs.unlinkSync(absPath);
    }
    else if (code.includes("R")) {
        const origCwdRel = matched?.origPath ? toCwdRelativePath(matched.origPath, repo.cwdPrefix) : null;
        if (!origCwdRel) {
            throw new HostError("bad_request", "cannot discard staged rename outside workspace");
        }
        const validatedOrig = validateRepoRelativePath(cwd, origCwdRel);
        if (validatedOrig.isDirectory || validatedOrig.isSymlink) {
            throw new HostError("bad_request", "cannot discard staged rename to non-file path");
        }
        if (isBlockedSecretPath(validatedOrig.absPath) || isBlockedSecretPath(validatedOrig.relPath)) {
            throw new HostError("bad_request", "discarding secret or credential files is forbidden");
        }
        // Restore target from HEAD if it previously existed, otherwise remove the renamed target from index & tree.
        const targetCheckout = await execGit(cwd, ["checkout", "HEAD", "--", relPath], 5000, ceilingDirs);
        if (targetCheckout.code !== 0) {
            const rmRes = await execGit(cwd, ["rm", "-f", "--", relPath], 5000, ceilingDirs);
            if (rmRes.code !== 0) {
                throw new HostError("internal", rmRes.stderr.trim() || "failed to discard renamed file");
            }
        }
        const origCheckout = await execGit(cwd, ["checkout", "HEAD", "--", validatedOrig.relPath], 5000, ceilingDirs);
        if (origCheckout.code !== 0) {
            throw new HostError("internal", origCheckout.stderr.trim() || "failed to restore original renamed file");
        }
    }
    else {
        const checkoutRes = await execGit(cwd, ["checkout", "HEAD", "--", relPath], 5000, ceilingDirs);
        if (checkoutRes.code !== 0) {
            // Fallback for unborn HEAD or staged newly-added files
            if (code.includes("A")) {
                const rmRes = await execGit(cwd, ["rm", "-f", "--", relPath], 5000, ceilingDirs);
                if (rmRes.code !== 0)
                    throw new HostError("internal", "failed to discard added file");
            }
            else {
                const fallbackRes = await execGit(cwd, ["checkout", "--", relPath], 5000, ceilingDirs);
                if (fallbackRes.code !== 0)
                    throw new HostError("internal", "failed to checkout file from HEAD");
            }
        }
    }
    return { cwd, ok: true, path: relPath };
}
/**
 * Creates a new isolated git worktree on a new branch strictly inside configured host roots.
 * Uses `execGit` (no shell) with `GIT_CEILING_DIRECTORIES` and `--` argument separation.
 */
export async function createGitWorktree(cfg, requestedCwd, spec) {
    const cwd = resolveWithinRoots(cfg, requestedCwd);
    const branch = validateGitRefName(spec?.branch, "branch");
    const baseRef = spec?.baseRef !== undefined && spec.baseRef !== ""
        ? validateGitRefName(spec.baseRef, "baseRef")
        : undefined;
    const canonicalRoots = canonicalRootsFor(cfg);
    const ceilingDirs = ceilingDirsFor(cfg, canonicalRoots);
    const repo = await resolveGitRepoRoot(cwd, canonicalRoots, ceilingDirs, 5000);
    if (!repo.ok) {
        if (repo.notRepo)
            throw new HostError("bad_request", "target directory is not a git repository");
        if (repo.outsideRoots)
            throw new HostError("bad_request", "git repository root is outside allowed roots");
        throw new HostError("internal", repo.stderr);
    }
    const repoRoot = repo.repoRoot;
    const repoName = path.basename(repoRoot).replace(/[^A-Za-z0-9._-]/g, "_") || "repo";
    const branchSlug = branch.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "wt";
    // Prefer sibling `<parent>/.rp-worktrees/<repo>-<slug>` when parent is inside allowed roots;
    // otherwise place under `<repoRoot>/.rp-worktrees/<slug>` so it never escapes `cfg.roots`.
    const parentDir = path.dirname(repoRoot);
    const parentAllowed = parentDir !== repoRoot && canonicalRoots.some((r) => isInside(r, parentDir));
    const worktreesBase = parentAllowed
        ? path.join(parentDir, ".rp-worktrees")
        : path.join(repoRoot, ".rp-worktrees");
    const baseName = parentAllowed ? `${repoName}-${branchSlug}` : branchSlug;
    fs.mkdirSync(worktreesBase, { recursive: true, mode: 0o700 });
    const realBase = realpathNative(worktreesBase);
    if (!canonicalRoots.some((r) => isInside(r, realBase))) {
        throw new HostError("bad_request", "worktree directory is outside allowed roots");
    }
    let targetPath = null;
    for (let i = 0; i < 20; i++) {
        const candidate = path.join(realBase, i === 0 ? baseName : `${baseName}-${i}`);
        if (!fs.existsSync(candidate)) {
            targetPath = candidate;
            break;
        }
    }
    if (!targetPath) {
        throw new HostError("bad_request", "too many worktree directory collisions for this branch");
    }
    const args = ["worktree", "add", "-b", branch, "--", targetPath];
    if (baseRef)
        args.push(baseRef);
    const res = await execGit(repoRoot, args, 15_000, ceilingDirs);
    if (res.code !== 0) {
        const msg = res.stderr.trim() || "git worktree add failed";
        if (/already exists/i.test(msg)) {
            throw new HostError("bad_request", `branch "${branch}" already exists`);
        }
        throw new HostError("bad_request", msg);
    }
    const realTarget = realpathNative(targetPath);
    if (!canonicalRoots.some((r) => isInside(r, realTarget))) {
        throw new HostError("bad_request", "created worktree escaped allowed roots");
    }
    return { worktreePath: realTarget, branch };
}
/**
 * Best-effort cleanup of a newly created git worktree and its branch (e.g. when backend spawn fails).
 * Uses `execGit` (no shell) strictly within configured host roots.
 */
export async function removeGitWorktree(cfg, repoCwd, worktreePath, branch) {
    const safeBranch = validateGitRefName(branch, "branch");
    const canonicalRoots = canonicalRootsFor(cfg);
    const ceilingDirs = ceilingDirsFor(cfg, canonicalRoots);
    let realWorktreePath = path.resolve(worktreePath);
    try {
        realWorktreePath = realpathNative(realWorktreePath);
    }
    catch {
        /* keep resolved lexical path */
    }
    if (path.basename(path.dirname(realWorktreePath)) !== ".rp-worktrees")
        return;
    if (!canonicalRoots.some((r) => isInside(r, realWorktreePath, { strict: true })))
        return;
    const repo = await resolveGitRepoRoot(repoCwd, canonicalRoots, ceilingDirs, 5000);
    if (!repo.ok)
        return;
    await execGit(repo.repoRoot, ["worktree", "remove", "--force", "--", realWorktreePath], 10_000, ceilingDirs);
    await execGit(repo.repoRoot, ["branch", "-D", "--", safeBranch], 5_000, ceilingDirs);
}
const PROTECTED_BRANCHES = new Set(["main", "master", "HEAD"]);
/**
 * Safely removes a RemotePi-managed linked git worktree located directly inside a `.rp-worktrees/`
 * directory within configured `cfg.roots`. Refuses dirty worktrees unless `force === true`.
 */
export async function cleanupHostWorktree(cfg, requestedPath, opts = {}) {
    if (opts.redactContent) {
        throw new HostError("bad_request", "worktree removal is disabled in redactContent mode");
    }
    const realPath = resolveWithinRoots(cfg, requestedPath);
    if (path.basename(path.dirname(realPath)) !== ".rp-worktrees") {
        throw new HostError("bad_request", "only worktrees inside .rp-worktrees/ can be removed");
    }
    const dotGit = path.join(realPath, ".git");
    let isLinkedWorktree = false;
    try {
        isLinkedWorktree = fs.lstatSync(dotGit).isFile();
    }
    catch {
        isLinkedWorktree = false;
    }
    if (!isLinkedWorktree) {
        throw new HostError("bad_request", "target path is not a linked git worktree");
    }
    const canonicalRoots = canonicalRootsFor(cfg);
    const ceilingDirs = ceilingDirsFor(cfg, canonicalRoots);
    const commonRes = await execGit(realPath, ["rev-parse", "--git-common-dir"], 5_000, ceilingDirs);
    if (commonRes.code !== 0 || !commonRes.stdout.trim()) {
        throw new HostError("bad_request", commonRes.stderr.trim() || "failed to resolve parent git repository");
    }
    let mainRepoRoot;
    try {
        const resolvedCommon = realpathNative(path.resolve(realPath, commonRes.stdout.trim()));
        mainRepoRoot = path.basename(resolvedCommon) === ".git" ? path.dirname(resolvedCommon) : resolvedCommon;
    }
    catch {
        throw new HostError("bad_request", "parent git repository is outside allowed roots");
    }
    if (!canonicalRoots.some((r) => isInside(r, mainRepoRoot))) {
        throw new HostError("bad_request", "parent git repository is outside allowed roots");
    }
    if (!opts.force) {
        const st = await execGit(realPath, ["status", "--porcelain", "-u"], 5_000, ceilingDirs);
        if (st.code !== 0) {
            return { ok: false, path: realPath, error: st.stderr.trim() || "failed to check worktree status" };
        }
        if (st.stdout.trim().length > 0) {
            return { ok: false, path: realPath, dirty: true, error: "worktree has uncommitted changes" };
        }
    }
    const branchRes = await execGit(realPath, ["rev-parse", "--abbrev-ref", "HEAD"], 5_000, ceilingDirs);
    const branch = branchRes.code === 0 ? branchRes.stdout.trim() : "";
    const rmArgs = ["worktree", "remove", ...(opts.force ? ["--force"] : []), "--", realPath];
    const rmRes = await execGit(mainRepoRoot, rmArgs, 15_000, ceilingDirs);
    if (rmRes.code !== 0) {
        return { ok: false, path: realPath, error: rmRes.stderr.trim() || "git worktree remove failed" };
    }
    let deletedBranch;
    if (branch && !PROTECTED_BRANCHES.has(branch)) {
        const delRes = await execGit(mainRepoRoot, ["branch", opts.force ? "-D" : "-d", "--", branch], 5_000, ceilingDirs);
        if (delRes.code === 0)
            deletedBranch = branch;
    }
    return { ok: true, path: realPath, ...(deletedBranch ? { branch: deletedBranch } : {}) };
}
