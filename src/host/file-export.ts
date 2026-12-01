// Streams a validated local file from rp-host to Rp-relay POST /v1/blobs using machine bearer auth.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { getProxyAgent, toHttpUrl } from "../shared/http.ts";
import type { HostConfig } from "./config.ts";
import { HostError, MAX_EXPORT_FILE_BYTES, resolveFileWithinRoots } from "./validate.ts";

export interface HostFileExportResult {
  blobId: string;
  name: string;
  mime: string;
  size: number;
  sha256: string;
}

export interface ExportHostFileOptions {
  relayUrl: string;
  token: string;
  cfg: HostConfig;
  cwd: string;
  path: string;
  redactContent?: boolean;
  maxBytes?: number;
  timeoutMs?: number;
}

function sanitizeHeaderFilename(name: string): string {
  return name.replace(/[\r\n"\\]/g, "_").slice(0, 200) || "file";
}

async function streamMultipartUpload(
  url: string,
  token: string,
  filePath: string,
  filename: string,
  mime: string,
  size: number,
  timeoutMs = 60_000,
): Promise<{ blobId: string; sha256: string; size: number; mime: string }> {
  const u = new URL(url);
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new HostError("internal", `unsupported relay protocol: ${u.protocol}`);
  }
  const lib = u.protocol === "https:" ? https : http;
  const agent = await getProxyAgent();
  const boundary = `----RpHostExport${crypto.randomBytes(12).toString("hex")}`;
  const safeName = sanitizeHeaderFilename(filename);
  const preamble = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeName}"\r\nContent-Type: ${mime}\r\n\r\n`,
    "utf8",
  );
  const epilogue = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  const contentLength = preamble.length + size + epilogue.length;

  return new Promise((resolve, reject) => {
    let settled = false;
    let fileStream: fs.ReadStream | null = null;
    const done = (err: Error | null, value?: { blobId: string; sha256: string; size: number; mime: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        fileStream?.destroy();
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
          "Content-Length": String(contentLength),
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
            const msg = typeof json?.message === "string" ? json.message : `upload failed (${status})`;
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
    fileStream = fs.createReadStream(filePath);
    fileStream.on("error", (err) => {
      req.destroy(err);
      done(new HostError("internal", err.message));
    });
    fileStream.on("end", () => {
      req.end(epilogue);
    });
    fileStream.pipe(req, { end: false });
  });
}

export async function exportHostFile(opts: ExportHostFileOptions): Promise<HostFileExportResult> {
  if (opts.redactContent) {
    throw new HostError("bad_request", "file export is disabled in redactContent mode");
  }
  const maxBytes = opts.maxBytes ?? MAX_EXPORT_FILE_BYTES;
  const resolved = resolveFileWithinRoots(opts.cfg, opts.cwd, opts.path, maxBytes);
  const uploadUrl = toHttpUrl(opts.relayUrl, "/v1/blobs");
  const uploaded = await streamMultipartUpload(
    uploadUrl,
    opts.token,
    resolved.realPath,
    resolved.name,
    resolved.mime,
    resolved.size,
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
