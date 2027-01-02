// Attachments: GET /v1/blobs/{id} → ImageContent (≤10 MB images) or a file in the inbox referenced by path.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { httpRequest, toHttpUrl } from "../shared/http.ts";
import { sniffRasterImage } from "../shared/media-upload.ts";
import { realpathNative } from "../shared/path-guard.ts";
import { sanitizeFileName, sha256, timestampName } from "../shared/util.ts";

export interface AttachmentRef {
  blobId: string;
  name: string;
  mime: string;
  size: number;
  sha256?: string;
}

export interface InboxBlobMeta {
  blobId: string;
  mime: string;
  name: string;
  size: number;
  sha256: string;
  width?: number;
  height?: number;
}

export const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
export const MAX_INLINE_IMAGE = 10 * 1024 * 1024;
export const MAX_BLOB = 25 * 1024 * 1024;
export const MAX_ATTACHMENTS = 10;
export const MAX_FETCH_CONCURRENCY = 3;
const INBOX_META_FILE = ".rp-blobs.json";
const MAX_INBOX_META_ENTRIES = 500;
const MOBILE_ATT_LINE_RE = /\[Archivo adjunto desde el móvil:\s*(.+?)\s+\(([^,()]+),\s*[^()]+\)\]/g;

export interface ResolvedAttachments {
  images: Array<{ type: "image"; data: string; mimeType: string }>;
  /** Metadata for inline images already uploaded by the mobile app (for sha256 → blobId dedupe). */
  inlineMeta?: InboxBlobMeta[];
  /** Lines to append to the message text. */
  lines: string[];
  failures: string[];
}

export function parseMobileAttachmentPaths(text: string): string[] {
  if (!text || !text.includes("[Archivo adjunto desde el móvil:")) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  MOBILE_ATT_LINE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = MOBILE_ATT_LINE_RE.exec(text)) !== null) {
    const p = (m[1] ?? "").trim();
    if (!p || seen.has(p)) continue;
    seen.add(p);
    out.push(p);
  }
  return out;
}

interface InboxMetaCacheEntry {
  mtimeMs: number;
  size: number;
  data: Record<string, unknown>;
}

const MAX_INBOX_META_CACHE_DIRS = 64;
const inboxMetaLocks = new Map<string, Promise<void>>();
const inboxMetaCache = new Map<string, InboxMetaCacheEntry>();

async function recordInboxBlobMeta(inboxDir: string, targetPath: string, meta: InboxBlobMeta): Promise<void> {
  const realInbox = realpathNative(inboxDir);
  const relKey = path.relative(realInbox, realpathNative(targetPath)).split(path.sep).join("/");
  if (!relKey || relKey.startsWith("..") || path.isAbsolute(relKey)) return;
  const prev = inboxMetaLocks.get(realInbox) ?? Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(async () => {
      const indexPath = path.join(realInbox, INBOX_META_FILE);
      let data: Record<string, InboxBlobMeta> = {};
      try {
        const raw = await fs.promises.readFile(indexPath, "utf8");
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          data = parsed as Record<string, InboxBlobMeta>;
        }
      } catch {
        data = {};
      }
      delete data[relKey];
      data[relKey] = meta;
      const keys = Object.keys(data);
      if (keys.length > MAX_INBOX_META_ENTRIES) {
        for (const k of keys.slice(0, keys.length - MAX_INBOX_META_ENTRIES)) {
          delete data[k];
        }
      }
      const rand = crypto.randomBytes(6).toString("hex");
      const tmp = path.join(realInbox, `${INBOX_META_FILE}.${process.pid}.${rand}.tmp`);
      try {
        await fs.promises.writeFile(tmp, JSON.stringify(data), { mode: 0o600 });
        await fs.promises.rename(tmp, indexPath);
        inboxMetaCache.delete(realInbox);
      } catch {
        inboxMetaCache.delete(realInbox);
        await fs.promises.rm(tmp, { force: true }).catch(() => {});
      }
    });
  inboxMetaLocks.set(realInbox, next);
  try {
    await next;
  } finally {
    if (inboxMetaLocks.get(realInbox) === next) {
      inboxMetaLocks.delete(realInbox);
    }
  }
}

export function lookupInboxBlobMeta(filePath: string, inboxDir: string): InboxBlobMeta | null {
  if (!filePath || !inboxDir || filePath.includes("\0")) return null;
  let realInbox: string;
  try {
    realInbox = realpathNative(inboxDir);
  } catch {
    return null;
  }
  let realDir: string;
  try {
    realDir = realpathNative(path.dirname(filePath));
  } catch {
    return null;
  }
  const relDir = path.relative(realInbox, realDir);
  if (relDir.startsWith("..") || path.isAbsolute(relDir)) return null;
  const relKey = (relDir ? `${relDir.split(path.sep).join("/")}/` : "") + path.basename(filePath);
  const indexPath = path.join(realInbox, INBOX_META_FILE);
  try {
    const st = fs.statSync(indexPath);
    let cached = inboxMetaCache.get(realInbox);
    if (!cached || cached.mtimeMs !== st.mtimeMs || cached.size !== st.size) {
      const raw = fs.readFileSync(indexPath, "utf8");
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        inboxMetaCache.delete(realInbox);
        return null;
      }
      cached = { mtimeMs: st.mtimeMs, size: st.size, data: parsed as Record<string, unknown> };
      if (inboxMetaCache.size >= MAX_INBOX_META_CACHE_DIRS && !inboxMetaCache.has(realInbox)) {
        const oldest = inboxMetaCache.keys().next();
        if (!oldest.done) inboxMetaCache.delete(oldest.value);
      }
      inboxMetaCache.set(realInbox, cached);
    }
    const entry = cached.data[relKey];
    if (!entry || typeof entry !== "object") return null;
    const rec = entry as Partial<InboxBlobMeta>;
    if (typeof rec.blobId !== "string" || !rec.blobId || typeof rec.mime !== "string") return null;
    return {
      blobId: rec.blobId,
      mime: rec.mime,
      name: typeof rec.name === "string" ? rec.name : path.basename(filePath),
      size: typeof rec.size === "number" ? rec.size : 0,
      sha256: typeof rec.sha256 === "string" ? rec.sha256 : "",
      ...(typeof rec.width === "number" && rec.width > 0 ? { width: rec.width } : {}),
      ...(typeof rec.height === "number" && rec.height > 0 ? { height: rec.height } : {}),
    };
  } catch {
    inboxMetaCache.delete(realInbox);
    return null;
  }
}

export function formatSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function sessionDirName(sessionId: string): string {
  return sanitizeFileName(sessionId).replace(/\./g, "_") || "session";
}

export interface FetchBlob {
  (blobId: string): Promise<{ status: number; body: Buffer; headers: Record<string, any> }>;
}

export function relayBlobFetcher(relayUrl: string, token: string): FetchBlob {
  return async (blobId) => {
    const r = await httpRequest(toHttpUrl(relayUrl, `/v1/blobs/${encodeURIComponent(blobId)}`), {
      headers: { authorization: `Bearer ${token}` },
      timeoutMs: 60_000,
      maxBytes: MAX_BLOB + 1024,
    });
    return { status: r.status, body: r.body, headers: r.headers };
  };
}

/**
 * Download and place attachments. `inlineImages` is true only for the `api` delivery:
 * interactive/herdr carry text only, so images are saved to the inbox and cited by path.
 */
export async function resolveAttachments(
  refs: AttachmentRef[],
  opts: { fetchBlob: FetchBlob; inboxDir: string; sessionId: string; inlineImages: boolean; now?: Date; writtenFiles?: Map<string, string> },
): Promise<ResolvedAttachments> {
  const out: ResolvedAttachments = { images: [], lines: [], failures: [] };
  if (refs.length === 0) return out;
  const boundedRefs = refs.slice(0, MAX_ATTACHMENTS);
  for (const extra of refs.slice(MAX_ATTACHMENTS)) {
    const safeExtra = sanitizeFileName(extra.name);
    out.failures.push(`${safeExtra}: attachment limit exceeded`);
    out.lines.push(`[Adjunto no disponible: ${safeExtra}]`);
  }
  const dir = path.join(opts.inboxDir, sessionDirName(opts.sessionId));
  let dirCreated = false;
  const fetched: Array<{ ok: true; res: Awaited<ReturnType<FetchBlob>> } | { ok: false; err: unknown }> = new Array(boundedRefs.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(MAX_FETCH_CONCURRENCY, boundedRefs.length) }, async () => {
    while (cursor < boundedRefs.length) {
      const i = cursor++;
      const ref = boundedRefs[i]!;
      fetched[i] = await opts.fetchBlob(ref.blobId).then(
        (res) => ({ ok: true as const, res }),
        (err) => ({ ok: false as const, err }),
      );
    }
  });
  await Promise.all(workers);
  for (let idx = 0; idx < boundedRefs.length; idx++) {
    const ref = boundedRefs[idx]!;
    const safeName = sanitizeFileName(ref.name);
    const cacheKey = `${idx}:${ref.blobId}:${safeName}`;
    try {
      const item = fetched[idx]!;
      if (!item.ok) throw item.err;
      const res = item.res;
      if (res.status !== 200) throw new Error(`http ${res.status}`);
      const buf = res.body;
      if (buf.length > MAX_BLOB) throw new Error("too large");
      if (typeof ref.size === "number" && ref.size > 0 && buf.length !== ref.size) throw new Error(`size mismatch (${buf.length} ≠ ${ref.size})`);
      const expected = ref.sha256 ?? (res.headers["x-rp-sha256"] as string | undefined) ?? (res.headers["x-content-sha256"] as string | undefined);
      const actualSha = sha256(buf);
      if (expected && actualSha.toLowerCase() !== expected.toLowerCase()) throw new Error("sha256 mismatch");
      const sniffed = IMAGE_MIMES.has(ref.mime) ? sniffRasterImage(buf) : null;
      const meta: InboxBlobMeta = {
        blobId: ref.blobId,
        mime: sniffed?.mime ?? String(ref.mime || "application/octet-stream"),
        name: safeName,
        size: buf.length,
        sha256: actualSha,
        ...(sniffed?.width ? { width: sniffed.width } : {}),
        ...(sniffed?.height ? { height: sniffed.height } : {}),
      };
      if (opts.inlineImages && IMAGE_MIMES.has(ref.mime) && buf.length <= MAX_INLINE_IMAGE) {
        out.images.push({ type: "image", data: buf.toString("base64"), mimeType: ref.mime });
        (out.inlineMeta ??= []).push(meta);
        continue;
      }
      let target = opts.writtenFiles?.get(cacheKey);
      if (!target) {
        if (!dirCreated) {
          await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
          dirCreated = true;
        }
        const file = path.join(dir, `${timestampName(opts.now)}-${safeName}`);
        target = file;
        let written = false;
        for (let i = 1; i <= 100; i++) {
          try {
            await fs.promises.writeFile(target, buf, { mode: 0o600, flag: "wx" });
            written = true;
            break;
          } catch (err: any) {
            if (err?.code === "EEXIST") {
              target = file.replace(/(\.[^./\\]+)?$/, `-${i}$1`);
              continue;
            }
            throw err;
          }
        }
        if (!written) throw new Error("too many filename collisions");
        opts.writtenFiles?.set(cacheKey, target);
      }
      await recordInboxBlobMeta(opts.inboxDir, target, meta).catch(() => {});
      const safeMime = String(ref.mime || "application/octet-stream").replace(/[\r\n\[\]]/g, "");
      out.lines.push(`[Archivo adjunto desde el móvil: ${target} (${safeMime}, ${formatSize(buf.length)})]`);
    } catch (e) {
      out.failures.push(`${safeName}: ${e instanceof Error ? e.message : String(e)}`);
      out.lines.push(`[Adjunto no disponible: ${safeName}]`);
    }
  }
  return out;
}

