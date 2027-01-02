// Streams a validated local file from rp-host to Rp-relay POST /v1/blobs using machine bearer auth.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { getProxyAgent, toHttpUrl } from "../shared/http.js";
import { assertAgyArtifactWorkspaceInRoots } from "./files.js";
import { HostError, MAX_EXPORT_FILE_BYTES, resolveExportableAgyArtifact, resolveFileWithinRoots, resolveWithinRoots, } from "./validate.js";
function sanitizeHeaderFilename(name) {
    return name.replace(/[\r\n"\\]/g, "_").slice(0, 200) || "file";
}
function openVerifiedExportFd(resolved, maxBytes) {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    let fd;
    try {
        fd = fs.openSync(resolved.realPath, flags);
    }
    catch (err) {
        if (err?.code === "ELOOP") {
            throw new HostError("bad_request", "file path changed to a symlink");
        }
        if (err?.code === "ENOENT") {
            throw new HostError("not_found", "file does not exist");
        }
        if (err?.code === "EACCES" || err?.code === "EPERM") {
            throw new HostError("bad_request", "permission denied opening file");
        }
        throw new HostError("bad_request", "cannot open file");
    }
    try {
        const st = fs.fstatSync(fd);
        if (!st.isFile()) {
            throw new HostError("bad_request", "target is not a regular file");
        }
        if (st.dev !== resolved.dev || st.ino !== resolved.ino) {
            throw new HostError("bad_request", "file changed during export");
        }
        if (st.size > maxBytes) {
            throw new HostError("bad_request", `file exceeds maximum export size of ${maxBytes} bytes`);
        }
        return { fd, size: st.size };
    }
    catch (err) {
        try {
            fs.closeSync(fd);
        }
        catch {
            /* ignore close errors */
        }
        throw err;
    }
}
async function streamMultipartUpload(url, token, agent, fd, filename, mime, maxBytes, timeoutMs = 60_000) {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") {
        try {
            fs.closeSync(fd);
        }
        catch {
            /* ignore */
        }
        throw new HostError("internal", `unsupported relay protocol: ${u.protocol}`);
    }
    const lib = u.protocol === "https:" ? https : http;
    const boundary = `----RpHostExport${crypto.randomBytes(12).toString("hex")}`;
    const safeName = sanitizeHeaderFilename(filename);
    const preamble = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeName}"\r\nContent-Type: ${mime}\r\n\r\n`, "utf8");
    const epilogue = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
    return new Promise((resolve, reject) => {
        let settled = false;
        let fileStream = null;
        let req = null;
        let timer;
        let fdOwnedByStream = false;
        const hash = crypto.createHash("sha256");
        let streamedBytes = 0;
        let streamEnded = false;
        let computedSha256 = null;
        const closeRawFd = () => {
            if (!fdOwnedByStream) {
                fdOwnedByStream = true;
                try {
                    fs.closeSync(fd);
                }
                catch {
                    /* ignore */
                }
            }
        };
        const done = (err, value) => {
            if (settled)
                return;
            settled = true;
            if (timer)
                clearTimeout(timer);
            if (fileStream && !fileStream.destroyed) {
                try {
                    fileStream.destroy();
                }
                catch {
                    /* ignore */
                }
            }
            if (req && !req.destroyed) {
                try {
                    req.destroy();
                }
                catch {
                    /* ignore */
                }
            }
            if (err) {
                closeRawFd();
                reject(err);
            }
            else {
                resolve(value);
            }
        };
        try {
            req = lib.request(u, {
                method: "POST",
                agent,
                headers: {
                    Authorization: `Bearer ${token}`,
                    "Content-Type": `multipart/form-data; boundary=${boundary}`,
                },
            }, (res) => {
                const chunks = [];
                let respBytes = 0;
                res.on("data", (chunk) => {
                    respBytes += chunk.length;
                    if (respBytes <= 65_536)
                        chunks.push(chunk);
                });
                res.on("end", () => {
                    const text = Buffer.concat(chunks).toString("utf8");
                    let json;
                    try {
                        json = text ? JSON.parse(text) : undefined;
                    }
                    catch {
                        json = undefined;
                    }
                    const status = res.statusCode ?? 0;
                    if (status !== 201 && status !== 200) {
                        const msg = typeof json?.error?.message === "string"
                            ? json.error.message
                            : typeof json?.message === "string"
                                ? json.message
                                : `upload failed (${status})`;
                        done(new HostError(status === 413 || status === 400 ? "bad_request" : "internal", msg));
                        return;
                    }
                    if (typeof json?.blobId !== "string" ||
                        typeof json?.sha256 !== "string" ||
                        typeof json?.size !== "number") {
                        done(new HostError("internal", "invalid blob upload response from relay"));
                        return;
                    }
                    const expectedSha256 = computedSha256 ?? hash.copy().digest("hex");
                    if (!streamEnded || json.size !== streamedBytes || json.sha256.toLowerCase() !== expectedSha256) {
                        done(new HostError("internal", "uploaded blob integrity check failed (sha256/size mismatch)"));
                        return;
                    }
                    done(null, {
                        blobId: json.blobId,
                        sha256: json.sha256,
                        size: json.size,
                        mime: typeof json.mime === "string" ? json.mime : mime,
                    });
                });
                res.on("close", () => {
                    if (!res.complete) {
                        done(new HostError("internal", "file upload response closed prematurely"));
                    }
                });
                res.on("error", (err) => done(new HostError("internal", err.message)));
            });
            timer = setTimeout(() => {
                done(new HostError("internal", "file upload timed out"));
            }, timeoutMs);
            timer.unref?.();
            req.on("error", (err) => done(new HostError("internal", err.message)));
            req.write(preamble);
            fdOwnedByStream = true;
            fileStream = fs.createReadStream("", { fd, autoClose: true });
            fileStream.on("data", (chunk) => {
                const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
                streamedBytes += buf.length;
                if (streamedBytes > maxBytes) {
                    const limitErr = new HostError("bad_request", `file exceeds maximum export size of ${maxBytes} bytes`);
                    done(limitErr);
                    return;
                }
                hash.update(buf);
                if (req && !req.write(buf)) {
                    fileStream?.pause();
                    req.once("drain", () => {
                        if (!settled)
                            fileStream?.resume();
                    });
                }
            });
            fileStream.on("error", (err) => {
                done(new HostError("internal", err.message));
            });
            fileStream.on("end", () => {
                streamEnded = true;
                computedSha256 = hash.digest("hex");
                if (!settled)
                    req?.end(epilogue);
            });
        }
        catch (err) {
            done(err instanceof HostError ? err : new HostError("internal", err instanceof Error ? err.message : String(err)));
        }
    });
}
export async function exportHostFile(opts) {
    if (opts.redactContent) {
        throw new HostError("bad_request", "file export is disabled in redactContent mode");
    }
    const rawMaxBytes = typeof opts.maxBytes === "number" && Number.isFinite(opts.maxBytes) ? opts.maxBytes : MAX_EXPORT_FILE_BYTES;
    const maxBytes = Math.max(1, Math.min(MAX_EXPORT_FILE_BYTES, Math.floor(rawMaxBytes)));
    // Validate workspace cwd first so AGY artifact fallback only serves authorized workspaces.
    resolveWithinRoots(opts.cfg, opts.cwd);
    let resolved;
    try {
        resolved = resolveFileWithinRoots(opts.cfg, opts.cwd, opts.path, maxBytes);
    }
    catch (err) {
        if (err instanceof HostError &&
            err.code === "bad_request" &&
            err.message === "file path is outside the agent workspace" &&
            typeof opts.path === "string" &&
            path.isAbsolute(opts.path)) {
            assertAgyArtifactWorkspaceInRoots(opts.cfg, opts.path, opts.homeDir);
            resolved = resolveExportableAgyArtifact(opts.path, maxBytes, opts.homeDir);
        }
        else {
            throw err;
        }
    }
    const uploadUrl = toHttpUrl(opts.relayUrl, "/v1/blobs");
    const agent = await (opts.getAgent ?? getProxyAgent)();
    const { fd } = openVerifiedExportFd(resolved, maxBytes);
    const uploaded = await streamMultipartUpload(uploadUrl, opts.token, agent, fd, resolved.name, resolved.mime, maxBytes, opts.timeoutMs);
    return {
        blobId: uploaded.blobId,
        name: resolved.name,
        mime: uploaded.mime,
        size: uploaded.size,
        sha256: uploaded.sha256,
    };
}
