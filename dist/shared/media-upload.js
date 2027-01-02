// Bidirectional chat media helper: raster magic-byte sniffing, dimension header parsing,
// path/symlink confinement, sha256 deduplication, optional >500 KB downscale/compression,
// and agent_media scoped multipart upload to Rp-relay POST /v1/blobs.
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { isBlockedSecretPath, isInside, realpathNative } from "./path-guard.js";
import { getProxyAgent, isLoopbackHostname, toHttpUrl } from "./http.js";
import { errMsg, sanitizeFileName } from "./util.js";
const execFileAsync = promisify(execFile);
export const MAX_RAW_IMAGE_BYTES = 12 * 1024 * 1024; // 12 MiB max local file read
export const COMPRESS_THRESHOLD_BYTES = 500 * 1024; // >500 KB -> downscale/compress
export const MAX_UPLOAD_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MiB max uploaded payload
export const MAX_IMAGE_DIM = 1600;
const MAX_CACHE_ENTRIES = 200;
const MAX_MARKDOWN_IMAGES = 6;
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;
const MARKDOWN_IMAGE_RE = /!\[[^\]]*\]\((<[^>\r\n]+>|[^)\s]+)(?:\s+"[^"]*")?\)/g;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function parseJpegDimensions(buf) {
    let pos = 2;
    while (pos + 4 < buf.length) {
        if (buf[pos] !== 0xff) {
            pos++;
            continue;
        }
        while (pos < buf.length && buf[pos] === 0xff)
            pos++;
        if (pos >= buf.length)
            break;
        const marker = buf[pos++];
        if (marker === 0xd9 || marker === 0xda)
            break; // EOI or SOS
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8))
            continue;
        if (pos + 2 > buf.length)
            break;
        const segLen = buf.readUInt16BE(pos);
        if (segLen < 2 || pos + segLen > buf.length)
            break;
        const isSof = (marker >= 0xc0 && marker <= 0xc3) ||
            (marker >= 0xc5 && marker <= 0xc7) ||
            (marker >= 0xc9 && marker <= 0xcb) ||
            (marker >= 0xcd && marker <= 0xcf);
        if (isSof && segLen >= 7 && pos + 7 <= buf.length) {
            const height = buf.readUInt16BE(pos + 3);
            const width = buf.readUInt16BE(pos + 5);
            if (width > 0 && height > 0)
                return { width, height };
            return null;
        }
        pos += segLen;
    }
    return null;
}
function parseWebpDimensions(buf) {
    if (buf.length < 20)
        return null;
    const chunk = buf.subarray(12, 16).toString("ascii");
    if (chunk === "VP8X" && buf.length >= 30) {
        const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
        const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
        if (width > 0 && height > 0)
            return { width, height };
    }
    else if (chunk === "VP8 " && buf.length >= 30) {
        if (buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
            const width = buf.readUInt16LE(26) & 0x3fff;
            const height = buf.readUInt16LE(28) & 0x3fff;
            if (width > 0 && height > 0)
                return { width, height };
        }
    }
    else if (chunk === "VP8L" && buf.length >= 25 && buf[20] === 0x2f) {
        const bits = buf.readUInt32LE(21);
        const width = (bits & 0x3fff) + 1;
        const height = ((bits >> 14) & 0x3fff) + 1;
        if (width > 0 && height > 0)
            return { width, height };
    }
    return null;
}
/** Pure-JS raster image magic-byte sniffer + dimension parser (PNG, JPEG, WebP, GIF). */
export function sniffRasterImage(buf) {
    if (!buf || buf.length < 3)
        return null;
    // PNG
    if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIG)) {
        let width;
        let height;
        if (buf.length >= 24 && buf.subarray(12, 16).toString("ascii") === "IHDR") {
            const w = buf.readUInt32BE(16);
            const h = buf.readUInt32BE(20);
            if (w > 0 && h > 0) {
                width = w;
                height = h;
            }
        }
        return { mime: "image/png", ...(width ? { width } : {}), ...(height ? { height } : {}) };
    }
    // JPEG
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
        const dims = parseJpegDimensions(buf);
        return { mime: "image/jpeg", ...(dims ? dims : {}) };
    }
    // GIF
    if (buf.length >= 6) {
        const sig = buf.subarray(0, 6).toString("ascii");
        if (sig === "GIF87a" || sig === "GIF89a") {
            let width;
            let height;
            if (buf.length >= 10) {
                const w = buf.readUInt16LE(6);
                const h = buf.readUInt16LE(8);
                if (w > 0 && h > 0) {
                    width = w;
                    height = h;
                }
            }
            return { mime: "image/gif", ...(width ? { width } : {}), ...(height ? { height } : {}) };
        }
    }
    // WebP
    if (buf.length >= 12 &&
        buf.subarray(0, 4).toString("ascii") === "RIFF" &&
        buf.subarray(8, 12).toString("ascii") === "WEBP") {
        const dims = parseWebpDimensions(buf);
        return { mime: "image/webp", ...(dims ? dims : {}) };
    }
    return null;
}
/** Extract local image paths referenced via Markdown image syntax `![alt](path)`. */
export function extractLocalImagePathsFromMarkdown(markdown, cwd) {
    if (!markdown || !markdown.includes("!["))
        return [];
    const out = [];
    const seen = new Set();
    MARKDOWN_IMAGE_RE.lastIndex = 0;
    let m;
    while ((m = MARKDOWN_IMAGE_RE.exec(markdown)) !== null) {
        if (out.length >= MAX_MARKDOWN_IMAGES)
            break;
        let raw = (m[1] ?? "").trim();
        if (!raw)
            continue;
        if (raw.startsWith("<") && raw.endsWith(">"))
            raw = raw.slice(1, -1).trim();
        if (/^(https?:|data:|mailto:|javascript:)/i.test(raw))
            continue;
        let resolved = null;
        if (raw.startsWith("file://")) {
            try {
                resolved = fileURLToPath(raw);
            }
            catch {
                continue;
            }
        }
        else if (path.isAbsolute(raw)) {
            resolved = path.normalize(raw);
        }
        else if (cwd && path.isAbsolute(cwd)) {
            resolved = path.resolve(cwd, raw);
        }
        if (!resolved || !IMAGE_EXT_RE.test(resolved))
            continue;
        if (seen.has(resolved))
            continue;
        seen.add(resolved);
        out.push(resolved);
    }
    return out;
}
export function isInsideRoot(rootReal, targetReal, platform = process.platform) {
    return isInside(rootReal, targetReal, platform, { strict: true });
}
function readConfinedImageFile(filePath, allowedRoots, maxRawBytes = MAX_RAW_IMAGE_BYTES) {
    if (!filePath || filePath.includes("\0") || allowedRoots.length === 0)
        return null;
    let realPath;
    try {
        realPath = realpathNative(filePath);
    }
    catch {
        return null;
    }
    let matchedRoot = null;
    for (const root of allowedRoots) {
        if (!root)
            continue;
        let realRoot;
        try {
            realRoot = realpathNative(root);
        }
        catch {
            continue;
        }
        if (isInsideRoot(realRoot, realPath)) {
            matchedRoot = realRoot;
            break;
        }
    }
    if (!matchedRoot)
        return null;
    const relFromRoot = path.relative(matchedRoot, realPath);
    if (isBlockedSecretPath(realPath) || isBlockedSecretPath(relFromRoot) || isBlockedSecretPath(path.basename(realPath))) {
        return null;
    }
    let preStat;
    try {
        preStat = fs.lstatSync(realPath);
    }
    catch {
        return null;
    }
    if (!preStat.isFile() || preStat.isSymbolicLink())
        return null;
    if (preStat.size <= 0 || preStat.size > maxRawBytes)
        return null;
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    let fd;
    try {
        fd = fs.openSync(realPath, flags);
    }
    catch {
        return null;
    }
    try {
        const st = fs.fstatSync(fd);
        if (!st.isFile() || st.dev !== preStat.dev || st.ino !== preStat.ino)
            return null;
        if (st.size <= 0 || st.size > maxRawBytes)
            return null;
        const buf = Buffer.allocUnsafe(st.size);
        let offset = 0;
        while (offset < st.size) {
            const n = fs.readSync(fd, buf, offset, st.size - offset, offset);
            if (n <= 0)
                break;
            offset += n;
        }
        const finalBuf = offset === st.size ? buf : buf.subarray(0, offset);
        const sniffed = sniffRasterImage(finalBuf);
        if (!sniffed)
            return null;
        return {
            buf: finalBuf,
            realPath,
            filename: sanitizeFileName(path.basename(realPath)),
            mtimeMs: st.mtimeMs,
            ctimeMs: st.ctimeMs,
            ino: st.ino,
            size: finalBuf.length,
            sniffed,
        };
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
/** Optional best-effort downscale/re-encode to WebP (<=1600px, q=82) using `magick` or `ffmpeg` (no shell). */
export async function defaultCompressImage(buf, mime) {
    if (mime === "image/gif")
        return null; // preserve animated GIFs
    const ext = mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : "jpg";
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "rp-media-"));
    const inFile = path.join(tmpDir, `in.${ext}`);
    const outFile = path.join(tmpDir, "out.webp");
    try {
        try {
            await fs.promises.chmod(tmpDir, 0o700);
        }
        catch {
            /* ignore on platforms/filesystems without POSIX chmod */
        }
        await fs.promises.writeFile(inFile, buf, { mode: 0o600 });
        const attempts = [
            {
                cmd: "magick",
                args: [inFile, "-auto-orient", "-strip", "-resize", `${MAX_IMAGE_DIM}x${MAX_IMAGE_DIM}>`, "-quality", "82", outFile],
            },
            {
                cmd: "ffmpeg",
                args: [
                    "-y",
                    "-v",
                    "error",
                    "-i",
                    inFile,
                    "-vf",
                    `scale='min(${MAX_IMAGE_DIM},iw)':'min(${MAX_IMAGE_DIM},ih)':force_original_aspect_ratio=decrease`,
                    "-q:v",
                    "82",
                    outFile,
                ],
            },
        ];
        for (const attempt of attempts) {
            try {
                await execFileAsync(attempt.cmd, attempt.args, { timeout: 10_000, maxBuffer: 256 * 1024 });
                const outBuf = await fs.promises.readFile(outFile);
                if (outBuf.length > 0 && outBuf.length < buf.length && sniffRasterImage(outBuf)) {
                    return outBuf;
                }
            }
            catch {
                /* try next binary or graceful fallback */
            }
        }
        return null;
    }
    finally {
        await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => { });
    }
}
function sanitizeHeaderFilename(name) {
    return name.replace(/[\r\n"\\]/g, "_").slice(0, 200) || "image.png";
}
export class MediaUploadHttpError extends Error {
    status;
    retryAfterMs;
    constructor(message, status, retryAfterMs) {
        super(message);
        this.status = status;
        this.retryAfterMs = retryAfterMs;
        this.name = "MediaUploadHttpError";
    }
}
export const MAX_RATE_LIMIT_WAIT_MS = 65_000; // Covers Rp-relay's 60s fixed rate-limit window + margin
function parseRetryAfterMs(headerVal) {
    const raw = Array.isArray(headerVal) ? headerVal[0] : headerVal;
    if (!raw)
        return undefined;
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
        const secs = Number(trimmed);
        if (Number.isFinite(secs) && secs >= 0)
            return Math.min(MAX_RATE_LIMIT_WAIT_MS, Math.max(500, secs * 1000));
    }
    const dateMs = Date.parse(trimmed);
    if (Number.isFinite(dateMs)) {
        const delta = dateMs - Date.now();
        if (delta > 0)
            return Math.min(MAX_RATE_LIMIT_WAIT_MS, Math.max(500, delta));
    }
    return undefined;
}
const MAX_CONCURRENT_MEDIA_UPLOADS = 2;
const MAX_MEDIA_UPLOAD_WAITERS = 32;
const MAX_SESSION_PENDING_UPLOADS = 16;
const MAX_RATE_LIMIT_RETRIES = 2;
const FAILED_RATE_LIMIT_SHA_COOLDOWN_MS = 60_000;
let activeMediaUploads = 0;
const mediaUploadWaiters = [];
const rateLimitedUntilByRelay = new Map();
function normalizeRelayKey(relayUrl) {
    return relayUrl.trim().replace(/\/+$/, "").toLowerCase();
}
function getRelayRateLimitUntil(relayKey) {
    return rateLimitedUntilByRelay.get(relayKey) ?? 0;
}
function setRelayRateLimitUntil(relayKey, untilMs) {
    const prev = rateLimitedUntilByRelay.get(relayKey) ?? 0;
    if (untilMs > prev) {
        rateLimitedUntilByRelay.set(relayKey, untilMs);
    }
    if (rateLimitedUntilByRelay.size > 64) {
        const now = Date.now();
        for (const [k, exp] of rateLimitedUntilByRelay) {
            if (exp <= now)
                rateLimitedUntilByRelay.delete(k);
        }
    }
}
function clearRelayRateLimit(relayKey) {
    rateLimitedUntilByRelay.delete(relayKey);
}
function makeUploadAbortError() {
    const err = new Error("media upload aborted");
    err.name = "AbortError";
    return err;
}
async function withSharedMediaUploadSlot(fn, signal) {
    if (signal?.aborted) {
        throw makeUploadAbortError();
    }
    if (activeMediaUploads >= MAX_CONCURRENT_MEDIA_UPLOADS) {
        if (mediaUploadWaiters.length >= MAX_MEDIA_UPLOAD_WAITERS) {
            throw new Error("media upload queue full");
        }
        await new Promise((resolve, reject) => {
            const wake = () => {
                signal?.removeEventListener("abort", onAbort);
                resolve();
            };
            const onAbort = () => {
                const idx = mediaUploadWaiters.indexOf(wake);
                if (idx >= 0)
                    mediaUploadWaiters.splice(idx, 1);
                reject(makeUploadAbortError());
            };
            signal?.addEventListener("abort", onAbort, { once: true });
            mediaUploadWaiters.push(wake);
        });
    }
    else {
        activeMediaUploads++;
    }
    try {
        if (signal?.aborted) {
            throw makeUploadAbortError();
        }
        return await fn();
    }
    finally {
        const next = mediaUploadWaiters.shift();
        if (next) {
            next();
        }
        else {
            activeMediaUploads--;
        }
    }
}
function sleepMs(ms, signal) {
    if (ms <= 0 || signal?.aborted)
        return Promise.resolve();
    return new Promise((resolve) => {
        const onDone = () => {
            clearTimeout(t);
            signal?.removeEventListener("abort", onDone);
            resolve();
        };
        const t = setTimeout(onDone, ms);
        t.unref?.();
        signal?.addEventListener("abort", onDone, { once: true });
    });
}
export async function uploadAgentMediaBlob(opts) {
    if (opts.signal?.aborted) {
        throw makeUploadAbortError();
    }
    const uploadUrl = toHttpUrl(opts.relayUrl, "/v1/blobs");
    const u = new URL(uploadUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") {
        throw new Error(`unsupported relay protocol: ${u.protocol}`);
    }
    const lib = u.protocol === "https:" ? https : http;
    const agent = isLoopbackHostname(u.hostname) ? undefined : await (opts.getAgent ?? getProxyAgent)();
    if (opts.signal?.aborted) {
        throw makeUploadAbortError();
    }
    const boundary = `----RpAgentMedia${crypto.randomBytes(12).toString("hex")}`;
    const safeName = sanitizeHeaderFilename(opts.filename);
    const preamble = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeName}"\r\nContent-Type: ${opts.mime}\r\n\r\n`, "utf8");
    const epilogue = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
    const contentLength = preamble.length + opts.buf.length + epilogue.length;
    return new Promise((resolve, reject) => {
        let settled = false;
        let req = null;
        let timer;
        const onAbort = () => {
            const err = makeUploadAbortError();
            req?.destroy(err);
            done(err);
        };
        const done = (err, value) => {
            if (settled)
                return;
            settled = true;
            if (timer) {
                clearTimeout(timer);
                timer = undefined;
            }
            opts.signal?.removeEventListener("abort", onAbort);
            if (err)
                reject(err);
            else
                resolve(value);
        };
        opts.signal?.addEventListener("abort", onAbort, { once: true });
        try {
            req = lib.request(u, {
                method: "POST",
                agent,
                headers: {
                    Authorization: `Bearer ${opts.token}`,
                    "Content-Type": `multipart/form-data; boundary=${boundary}`,
                    "Content-Length": String(contentLength),
                    "X-Rp-Blob-Scope": "agent_media",
                    "X-Rp-Agent-Id": opts.agentId,
                },
            }, (res) => {
                const chunks = [];
                let respBytes = 0;
                res.on("data", (chunk) => {
                    respBytes += chunk.length;
                    if (respBytes > 65_536) {
                        const err = new Error("agent_media upload response too large");
                        req?.destroy(err);
                        done(err);
                        return;
                    }
                    chunks.push(chunk);
                });
                res.on("end", () => {
                    const text = Buffer.concat(chunks).toString("utf8");
                    let json;
                    try {
                        const parsed = text ? JSON.parse(text) : undefined;
                        json = parsed && typeof parsed === "object" ? parsed : undefined;
                    }
                    catch {
                        json = undefined;
                    }
                    const status = res.statusCode ?? 0;
                    if (status !== 201 && status !== 200) {
                        const errObj = json?.error && typeof json.error === "object" ? json.error : undefined;
                        const msg = typeof errObj?.message === "string" ? errObj.message : `agent_media upload failed (${status})`;
                        const retryAfterMs = status === 429 ? parseRetryAfterMs(res.headers["retry-after"]) : undefined;
                        done(new MediaUploadHttpError(msg, status, retryAfterMs));
                        return;
                    }
                    if (typeof json?.blobId !== "string" || typeof json?.sha256 !== "string" || typeof json?.size !== "number") {
                        done(new Error("invalid blob upload response"));
                        return;
                    }
                    done(null, {
                        blobId: json.blobId,
                        sha256: json.sha256,
                        size: json.size,
                        mime: typeof json.mime === "string" ? json.mime : opts.mime,
                    });
                });
                res.on("close", () => {
                    if (!res.complete) {
                        done(new Error("agent_media upload response closed prematurely"));
                    }
                });
                res.on("error", (err) => done(err));
            });
            timer = setTimeout(() => {
                req?.destroy(new Error("agent_media upload timeout"));
                done(new Error("agent_media upload timeout"));
            }, opts.timeoutMs ?? 30_000);
            timer.unref?.();
            req.on("error", (err) => done(err));
            req.write(preamble);
            req.write(opts.buf);
            req.end(epilogue);
        }
        catch (err) {
            done(err instanceof Error ? err : new Error(String(err)));
        }
    });
}
export class AgentMediaUploader {
    opts;
    ac = new AbortController();
    bySha = new Map();
    byPath = new Map();
    inFlight = new Map();
    rateLimitedShaUntil = new Map();
    maxCache;
    compressThreshold;
    maxUploadBytes;
    compressFn;
    uploadFn;
    constructor(opts) {
        this.opts = opts;
        this.maxCache = opts.maxCacheEntries ?? MAX_CACHE_ENTRIES;
        this.compressThreshold = opts.compressThresholdBytes ?? COMPRESS_THRESHOLD_BYTES;
        this.maxUploadBytes = opts.maxUploadBytes ?? MAX_UPLOAD_IMAGE_BYTES;
        this.compressFn = opts.compressFn ?? defaultCompressImage;
        this.uploadFn =
            opts.uploadFn ??
                (({ buf, mime, filename, signal }) => uploadAgentMediaBlob({
                    relayUrl: opts.relayUrl,
                    token: opts.token,
                    agentId: opts.agentId,
                    buf,
                    mime,
                    filename,
                    signal,
                }));
    }
    /** Abort all in-flight uploads, queued slot waits, and 429 cooldown sleeps. */
    dispose() {
        this.ac.abort();
    }
    /** Pre-seed a known blob reference (e.g., an image already uploaded by the mobile app). */
    remember(rawSha256, ref) {
        const key = rawSha256.toLowerCase();
        this.bySha.delete(key);
        this.bySha.set(key, ref);
        while (this.bySha.size > this.maxCache) {
            const oldest = this.bySha.keys().next().value;
            if (!oldest)
                break;
            this.bySha.delete(oldest);
        }
    }
    getCachedBySha256(rawSha256) {
        const key = rawSha256.toLowerCase();
        const hit = this.bySha.get(key);
        if (!hit)
            return null;
        this.bySha.delete(key);
        this.bySha.set(key, hit);
        return hit;
    }
    getCachedByPath(filePath) {
        const hit = this.byPath.get(filePath);
        if (!hit)
            return null;
        try {
            const realPath = realpathNative(filePath);
            if (realPath !== hit.realPath || isBlockedSecretPath(realPath)) {
                this.byPath.delete(filePath);
                return null;
            }
            const allowed = this.opts.allowedRoots();
            let inside = false;
            for (const root of allowed) {
                if (!root)
                    continue;
                try {
                    if (isInsideRoot(realpathNative(root), realPath)) {
                        inside = true;
                        break;
                    }
                }
                catch {
                    continue;
                }
            }
            if (!inside) {
                this.byPath.delete(filePath);
                return null;
            }
            const st = fs.lstatSync(realPath);
            if (st.isFile() && st.ino === hit.ino && st.mtimeMs === hit.mtimeMs && st.ctimeMs === hit.ctimeMs && st.size === hit.size) {
                this.byPath.delete(filePath);
                this.byPath.set(filePath, hit);
                return hit.ref;
            }
            this.byPath.delete(filePath);
            return null;
        }
        catch {
            this.byPath.delete(filePath);
            return null;
        }
    }
    rememberRateLimitedSha(rawSha, untilMs) {
        const now = Date.now();
        for (const [k, exp] of this.rateLimitedShaUntil) {
            if (exp <= now)
                this.rateLimitedShaUntil.delete(k);
        }
        this.rateLimitedShaUntil.delete(rawSha);
        this.rateLimitedShaUntil.set(rawSha, untilMs);
        while (this.rateLimitedShaUntil.size > this.maxCache) {
            const oldest = this.rateLimitedShaUntil.keys().next().value;
            if (!oldest)
                break;
            this.rateLimitedShaUntil.delete(oldest);
        }
    }
    rememberPath(filePath, realPath, mtimeMs, ctimeMs, ino, size, ref) {
        this.byPath.delete(filePath);
        this.byPath.set(filePath, { realPath, mtimeMs, ctimeMs, ino, size, ref });
        while (this.byPath.size > this.maxCache) {
            const oldest = this.byPath.keys().next().value;
            if (!oldest)
                break;
            this.byPath.delete(oldest);
        }
    }
    async uploadFile(filePath) {
        if (this.ac.signal.aborted || this.opts.redact())
            return null;
        const cachedPath = this.getCachedByPath(filePath);
        if (cachedPath)
            return cachedPath;
        const read = readConfinedImageFile(filePath, this.opts.allowedRoots(), MAX_RAW_IMAGE_BYTES);
        if (!read)
            return null;
        const ref = await this.uploadSniffedBuffer(read.buf, read.sniffed, read.filename);
        if (ref) {
            this.rememberPath(filePath, read.realPath, read.mtimeMs, read.ctimeMs, read.ino, read.size, ref);
        }
        return ref;
    }
    async uploadBase64(data, _declaredMime, filename) {
        if (this.ac.signal.aborted || this.opts.redact() || !data)
            return null;
        // Fast upper-bound check before allocating buffer
        const estimatedBytes = Math.floor((data.length * 3) / 4);
        if (estimatedBytes <= 0 || estimatedBytes > MAX_RAW_IMAGE_BYTES)
            return null;
        const buf = Buffer.from(data, "base64");
        if (buf.length === 0 || buf.length > MAX_RAW_IMAGE_BYTES)
            return null;
        const sniffed = sniffRasterImage(buf);
        if (!sniffed)
            return null;
        const ext = sniffed.mime === "image/png" ? "png" : sniffed.mime === "image/webp" ? "webp" : sniffed.mime === "image/gif" ? "gif" : "jpg";
        return this.uploadSniffedBuffer(buf, sniffed, sanitizeFileName(filename || `image.${ext}`));
    }
    async uploadSniffedBuffer(rawBuf, rawSniffed, filename) {
        if (this.ac.signal.aborted || this.opts.redact())
            return null;
        const rawSha = crypto.createHash("sha256").update(rawBuf).digest("hex");
        const cached = this.getCachedBySha256(rawSha);
        if (cached)
            return { ...cached, ...(filename ? { filename } : {}) };
        const active = this.inFlight.get(rawSha);
        if (active)
            return active;
        if (this.inFlight.size >= MAX_SESSION_PENDING_UPLOADS) {
            return null;
        }
        const cooldownUntil = this.rateLimitedShaUntil.get(rawSha);
        if (cooldownUntil !== undefined) {
            if (Date.now() < cooldownUntil) {
                return null;
            }
            this.rateLimitedShaUntil.delete(rawSha);
        }
        const relayKey = normalizeRelayKey(this.opts.relayUrl);
        const signal = this.ac.signal;
        const task = (async () => {
            try {
                if (signal.aborted || this.opts.redact())
                    return null;
                let payloadBuf = rawBuf;
                let payloadSniffed = rawSniffed;
                let uploadName = filename;
                if (rawBuf.length > this.compressThreshold) {
                    const compressed = await this.compressFn(rawBuf, rawSniffed.mime);
                    if (signal.aborted)
                        return null;
                    if (compressed && compressed.length > 0 && compressed.length < rawBuf.length) {
                        const compSniffed = sniffRasterImage(compressed);
                        if (compSniffed) {
                            payloadBuf = compressed;
                            payloadSniffed = compSniffed;
                            if (compSniffed.mime === "image/webp") {
                                uploadName = filename.replace(/\.[^./\\]+$/, "") + ".webp";
                            }
                        }
                    }
                }
                if (payloadBuf.length > this.maxUploadBytes) {
                    return null;
                }
                if (signal.aborted || this.opts.redact())
                    return null;
                let uploaded = null;
                let attempt = 0;
                let cooldownDeferrals = 0;
                while (attempt <= MAX_RATE_LIMIT_RETRIES) {
                    if (signal.aborted)
                        return null;
                    const relayCooldownUntil = getRelayRateLimitUntil(relayKey);
                    const waitGlobal = relayCooldownUntil - Date.now();
                    if (waitGlobal > 0) {
                        await sleepMs(Math.min(waitGlobal, MAX_RATE_LIMIT_WAIT_MS), signal);
                    }
                    else if (relayCooldownUntil > 0) {
                        clearRelayRateLimit(relayKey);
                    }
                    if (signal.aborted || this.opts.redact())
                        return null;
                    let deferredMs = 0;
                    try {
                        const slotResult = await withSharedMediaUploadSlot(async () => {
                            if (signal.aborted || this.opts.redact())
                                return { kind: "redacted" };
                            const currentCooldownUntil = getRelayRateLimitUntil(relayKey);
                            const remainingCooldown = currentCooldownUntil - Date.now();
                            if (remainingCooldown > 0) {
                                return { kind: "cooldown", waitMs: Math.min(remainingCooldown, MAX_RATE_LIMIT_WAIT_MS) };
                            }
                            if (currentCooldownUntil > 0) {
                                clearRelayRateLimit(relayKey);
                            }
                            try {
                                const value = await this.uploadFn({
                                    buf: payloadBuf,
                                    mime: payloadSniffed.mime,
                                    filename: uploadName,
                                    signal,
                                });
                                return { kind: "ok", value };
                            }
                            catch (err) {
                                const status = typeof err?.status === "number" ? err.status : 0;
                                if (status === 429) {
                                    const retryMs = typeof err?.retryAfterMs === "number" && Number.isFinite(err.retryAfterMs) && err.retryAfterMs > 0
                                        ? Math.min(MAX_RATE_LIMIT_WAIT_MS, err.retryAfterMs)
                                        : Math.min(15_000, 1_500 * 2 ** attempt);
                                    setRelayRateLimitUntil(relayKey, Date.now() + retryMs);
                                }
                                throw err;
                            }
                        }, signal);
                        if (slotResult.kind === "redacted")
                            return null;
                        if (slotResult.kind === "cooldown") {
                            deferredMs = slotResult.waitMs;
                        }
                        else {
                            uploaded = slotResult.value;
                            break;
                        }
                    }
                    catch (err) {
                        if (signal.aborted || err?.name === "AbortError")
                            return null;
                        const status = typeof err?.status === "number" ? err.status : 0;
                        if (status === 429) {
                            const retryMs = Math.max(1, Math.min(MAX_RATE_LIMIT_WAIT_MS, getRelayRateLimitUntil(relayKey) - Date.now()));
                            if (attempt < MAX_RATE_LIMIT_RETRIES) {
                                attempt++;
                                await sleepMs(retryMs, signal);
                                if (signal.aborted)
                                    return null;
                                continue;
                            }
                            this.rememberRateLimitedSha(rawSha, Date.now() + FAILED_RATE_LIMIT_SHA_COOLDOWN_MS);
                        }
                        throw err;
                    }
                    if (deferredMs > 0) {
                        if (++cooldownDeferrals > MAX_RATE_LIMIT_RETRIES + 2) {
                            this.rememberRateLimitedSha(rawSha, Date.now() + FAILED_RATE_LIMIT_SHA_COOLDOWN_MS);
                            return null;
                        }
                        await sleepMs(deferredMs, signal);
                        if (signal.aborted)
                            return null;
                    }
                }
                if (!uploaded || signal.aborted)
                    return null;
                this.rateLimitedShaUntil.delete(rawSha);
                const ref = {
                    type: "image_ref",
                    blobId: uploaded.blobId,
                    mimeType: uploaded.mime || payloadSniffed.mime,
                    bytes: uploaded.size,
                    filename: uploadName,
                    ...(payloadSniffed.width ? { width: payloadSniffed.width } : {}),
                    ...(payloadSniffed.height ? { height: payloadSniffed.height } : {}),
                    sha256: uploaded.sha256,
                };
                this.remember(rawSha, ref);
                if (uploaded.sha256 && uploaded.sha256.toLowerCase() !== rawSha) {
                    this.remember(uploaded.sha256, ref);
                }
                return ref;
            }
            catch (err) {
                if (!signal.aborted) {
                    this.opts.onError?.(errMsg(err));
                }
                return null;
            }
            finally {
                this.inFlight.delete(rawSha);
            }
        })();
        this.inFlight.set(rawSha, task);
        return task;
    }
}
