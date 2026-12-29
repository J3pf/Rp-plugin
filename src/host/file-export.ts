// Streams a validated local file from rp-host to Rp-relay POST /v1/blobs using machine bearer auth.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { getProxyAgent, toHttpUrl } from "../shared/http.ts";
import type { HostFileExportResult } from "../shared/protocol.ts";
import type { HostConfig } from "./config.ts";
import { assertAgyArtifactWorkspaceInRoots } from "./files.ts";
import {
  HostError,
  MAX_EXPORT_FILE_BYTES,
  type ResolvedExportFile,
  resolveExportableAgyArtifact,
  resolveFileWithinRoots,
  resolveWithinRoots,
} from "./validate.ts";

export type { HostFileExportResult };

export interface ExportHostFileOptions {
  relayUrl: string;
  token: string;
  cfg: HostConfig;
  cwd: string;
  path: string;
  redactContent?: boolean;
  maxBytes?: number;
  timeoutMs?: number;
  homeDir?: string;
  /** @internal test seam for deterministic TOCTOU / proxy verification */
  getAgent?: typeof getProxyAgent;
}

function sanitizeHeaderFilename(name: string): string {
  return name.replace(/[\r\n"\\]/g, "_").slice(0, 200) || "file";
}

function openVerifiedExportFd(resolved: ResolvedExportFile, maxBytes: number): { fd: number; size: number } {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(resolved.realPath, flags);
  } catch (err: any) {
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
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {
      /* ignore close errors */
    }
    throw err;
  }
}

async function streamMultipartUpload(
  url: string,
  token: string,
  agent: Awaited<ReturnType<typeof getProxyAgent>>,
  fd: number,
  filename: string,
  mime: string,
  maxBytes: number,
  timeoutMs = 60_000,
): Promise<{ blobId: string; sha256: string; size: number; mime: string }> {
  const u = new URL(url);
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    try {
      fs.closeSync(fd);
    } catch {
      /* ignore */
    }
    throw new HostError("internal", `unsupported relay protocol: ${u.protocol}`);
  }
  const lib = u.protocol === "https:" ? https : http;
  const boundary = `----RpHostExport${crypto.randomBytes(12).toString("hex")}`;
  const safeName = sanitizeHeaderFilename(filename);
  const preamble = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeName}"\r\nContent-Type: ${mime}\r\n\r\n`,
    "utf8",
  );
  const epilogue = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");

  return new Promise((resolve, reject) => {
    let settled = false;
    let fileStream: fs.ReadStream | null = null;
    let fdOwnedByStream = false;
    const closeRawFd = () => {
      if (!fdOwnedByStream) {
        fdOwnedByStream = true;
        try {
          fs.closeSync(fd);
        } catch {
          /* ignore */
        }
      }
    };
    const done = (err: Error | null, value?: { blobId: string; sha256: string; size: number; mime: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        fileStream?.destroy();
        closeRawFd();
        reject(err);
      } else {
        resolve(value!);
      }
    };

    const req = lib.request(
      u,
      {
        method: "POST",
        agent,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": `multipart/form-data; boundary=${boundary}`,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let respBytes = 0;
        res.on("data", (chunk: Buffer) => {
          respBytes += chunk.length;
          if (respBytes <= 65_536) chunks.push(chunk);
        });
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: any;
          try {
            json = text ? JSON.parse(text) : undefined;
          } catch {
            json = undefined;
          }
          const status = res.statusCode ?? 0;
          if (status !== 201 && status !== 200) {
            const msg =
              typeof json?.error?.message === "string"
                ? json.error.message
                : typeof json?.message === "string"
                  ? json.message
                  : `upload failed (${status})`;
            done(new HostError(status === 413 || status === 400 ? "bad_request" : "internal", msg));
            return;
          }
          if (
            typeof json?.blobId !== "string" ||
            typeof json?.sha256 !== "string" ||
            typeof json?.size !== "number"
          ) {
            done(new HostError("internal", "invalid blob upload response from relay"));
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
      },
    );

    const timer = setTimeout(() => {
      req.destroy(new Error("blob upload timeout"));
      done(new HostError("internal", "file upload timed out"));
    }, timeoutMs);
    timer.unref?.();

    req.on("error", (err) => done(new HostError("internal", err.message)));

    req.write(preamble);
    fdOwnedByStream = true;
    fileStream = fs.createReadStream("", { fd, autoClose: true });
    let streamedBytes = 0;
    fileStream.on("data", (chunk: string | Buffer) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      streamedBytes += buf.length;
      if (streamedBytes > maxBytes) {
        const limitErr = new HostError("bad_request", `file exceeds maximum export size of ${maxBytes} bytes`);
        fileStream?.destroy();
        req.destroy(limitErr);
        done(limitErr);
        return;
      }
      if (!req.write(buf)) {
        fileStream?.pause();
        req.once("drain", () => {
          if (!settled) fileStream?.resume();
        });
      }
    });
    fileStream.on("error", (err) => {
      req.destroy(err);
      done(new HostError("internal", err.message));
    });
    fileStream.on("end", () => {
      if (!settled) req.end(epilogue);
    });
  });
}

export async function exportHostFile(opts: ExportHostFileOptions): Promise<HostFileExportResult> {
  if (opts.redactContent) {
    throw new HostError("bad_request", "file export is disabled in redactContent mode");
  }
  const maxBytes = opts.maxBytes ?? MAX_EXPORT_FILE_BYTES;
  // Validate workspace cwd first so AGY artifact fallback only serves authorized workspaces.
  resolveWithinRoots(opts.cfg, opts.cwd);
  let resolved: ResolvedExportFile;
  try {
    resolved = resolveFileWithinRoots(opts.cfg, opts.cwd, opts.path, maxBytes);
  } catch (err) {
    if (err instanceof HostError && err.code === "bad_request" && typeof opts.path === "string" && path.isAbsolute(opts.path)) {
      assertAgyArtifactWorkspaceInRoots(opts.cfg, opts.path, opts.homeDir);
      resolved = resolveExportableAgyArtifact(opts.path, maxBytes, opts.homeDir);
    } else {
      throw err;
    }
  }
  const uploadUrl = toHttpUrl(opts.relayUrl, "/v1/blobs");
  const agent = await (opts.getAgent ?? getProxyAgent)();
  const { fd } = openVerifiedExportFd(resolved, maxBytes);
  const uploaded = await streamMultipartUpload(
    uploadUrl,
    opts.token,
    agent,
    fd,
    resolved.name,
    resolved.mime,
    maxBytes,
    opts.timeoutMs,
  );
  return {
    blobId: uploaded.blobId,
    name: resolved.name,
    mime: uploaded.mime,
    size: uploaded.size,
    sha256: uploaded.sha256,
  };
}
