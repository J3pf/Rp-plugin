import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  lookupInboxBlobMeta,
  parseMobileAttachmentPaths,
  resolveAttachments,
} from "../src/extension/attachments.ts";
import { normalizeContentBlock, normalizeMessage } from "../src/extension/forwarder.ts";
import { AgyTranscriptReader } from "../src/host/agy-transcript.ts";
import {
  AgentMediaUploader,
  COMPRESS_THRESHOLD_BYTES,
  extractLocalImagePathsFromMarkdown,
  isInsideRoot,
  MAX_UPLOAD_IMAGE_BYTES,
  sniffRasterImage,
  uploadAgentMediaBlob,
} from "../src/shared/media-upload.ts";

// Valid 1x1 PNG (67 bytes)
const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);
// Minimal JPEG with SOF0 320x240
const TINY_JPEG_320x240 = Buffer.from(
  "ffd8ffe000104a46494600010100000100010000ffc000110800f0014003012200021101031101ffd9",
  "hex",
);
// Minimal GIF89a 16x32
const TINY_GIF_16x32 = Buffer.from(
  "47494638396110002000800000000000ffffff2c00000000100020000002024401003b",
  "hex",
);
// Minimal WebP VP8X 640x480 (stored as width-1 = 639 = 0x027f, height-1 = 479 = 0x01df)
const TINY_WEBP_640x480 = Buffer.concat([
  Buffer.from("RIFF"),
  Buffer.from([0x16, 0x00, 0x00, 0x00]),
  Buffer.from("WEBPVP8X"),
  Buffer.from([0x0a, 0x00, 0x00, 0x00]), // chunk size 10
  Buffer.from([0x00, 0x00, 0x00, 0x00]), // flags
  Buffer.from([0x7f, 0x02, 0x00]), // width - 1 = 639
  Buffer.from([0xdf, 0x01, 0x00]), // height - 1 = 479
]);

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("media-upload", () => {
  it("sniffs PNG, JPEG, GIF, and WebP magic bytes + dimensions and rejects SVG/HTML/text", () => {
    expect(sniffRasterImage(TINY_PNG)).toEqual({ mime: "image/png", width: 1, height: 1 });
    expect(sniffRasterImage(TINY_JPEG_320x240)).toEqual({ mime: "image/jpeg", width: 320, height: 240 });
    expect(sniffRasterImage(TINY_GIF_16x32)).toEqual({ mime: "image/gif", width: 16, height: 32 });
    expect(sniffRasterImage(TINY_WEBP_640x480)).toEqual({ mime: "image/webp", width: 640, height: 480 });

    expect(sniffRasterImage(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"))).toBeNull();
    expect(sniffRasterImage(Buffer.from("<html><body>nope</body></html>"))).toBeNull();
    expect(sniffRasterImage(Buffer.from("plain text"))).toBeNull();
    expect(sniffRasterImage(Buffer.alloc(0))).toBeNull();
  });

  it("treats Windows drive-letter and path casing consistently in isInsideRoot", () => {
    expect(isInsideRoot("c:\\Users\\Dev\\Project", "C:\\users\\dev\\project\\out\\img.png", "win32")).toBe(true);
    expect(isInsideRoot("C:\\Users\\Dev\\Project", "D:\\Users\\Dev\\Project\\img.png", "win32")).toBe(false);
    expect(isInsideRoot("C:\\Users\\Dev\\Project", "C:\\Users\\Dev\\Project\\..\\secret.png", "win32")).toBe(false);
    expect(isInsideRoot("/home/dev/project", "/home/dev/project/img.png", "linux")).toBe(true);
    expect(isInsideRoot("/home/dev/project", "/home/dev/Project/img.png", "linux")).toBe(false);
  });

  it("enforces path & symlink confinement, secret denylist, and redactContent guard", async () => {
    const root = makeTmp("rp-media-root-");
    const outside = makeTmp("rp-media-out-");

    const okFile = path.join(root, "diagram.png");
    fs.writeFileSync(okFile, TINY_PNG);

    const outsideFile = path.join(outside, "secret.png");
    fs.writeFileSync(outsideFile, TINY_PNG);

    const escapeLink = path.join(root, "escape.png");
    fs.symlinkSync(outsideFile, escapeLink);

    const secretNamed = path.join(root, ".env");
    fs.writeFileSync(secretNamed, TINY_PNG);

    const fakePng = path.join(root, "fake.png");
    fs.writeFileSync(fakePng, "<svg><script>alert(1)</script></svg>");

    let uploads = 0;
    let redacted = false;
    const uploader = new AgentMediaUploader({
      relayUrl: "http://127.0.0.1:9",
      token: "rpm_test",
      agentId: "m1:a1",
      redact: () => redacted,
      allowedRoots: () => [root],
      uploadFn: async ({ buf, mime }) => {
        uploads++;
        return {
          blobId: `01BLOB0000000000000000000${uploads}`,
          sha256: crypto.createHash("sha256").update(buf).digest("hex"),
          size: buf.length,
          mime,
        };
      },
    });

    // Allowed file works
    const ref = await uploader.uploadFile(okFile);
    expect(ref).toMatchObject({
      type: "image_ref",
      blobId: "01BLOB00000000000000000001",
      mimeType: "image/png",
      width: 1,
      height: 1,
      filename: "diagram.png",
    });
    expect(uploads).toBe(1);

    // Outside root, escaping symlink, secret name, and spoofed SVG are all rejected
    expect(await uploader.uploadFile(outsideFile)).toBeNull();
    expect(await uploader.uploadFile(escapeLink)).toBeNull();
    expect(await uploader.uploadFile(secretNamed)).toBeNull();
    expect(await uploader.uploadFile(fakePng)).toBeNull();
    expect(uploads).toBe(1);

    // Redacted mode blocks all uploads
    redacted = true;
    const secondOk = path.join(root, "other.jpg");
    fs.writeFileSync(secondOk, TINY_JPEG_320x240);
    expect(await uploader.uploadFile(secondOk)).toBeNull();
    expect(await uploader.uploadBase64(TINY_JPEG_320x240.toString("base64"), "image/jpeg")).toBeNull();
    expect(uploads).toBe(1);
  });

  it("deduplicates uploads by sha256 including concurrent in-flight calls and compresses >500 KB images", async () => {
    const root = makeTmp("rp-media-dedupe-");
    const f1 = path.join(root, "a.png");
    const f2 = path.join(root, "b.png");
    fs.writeFileSync(f1, TINY_PNG);
    fs.writeFileSync(f2, TINY_PNG);

    let uploads = 0;
    let compressCalls = 0;
    const uploader = new AgentMediaUploader({
      relayUrl: "http://127.0.0.1:9",
      token: "rpm_test",
      agentId: "m1:a1",
      redact: () => false,
      allowedRoots: () => [root],
      compressFn: async () => {
        compressCalls++;
        return TINY_WEBP_640x480;
      },
      uploadFn: async ({ buf, mime }) => {
        uploads++;
        await new Promise((r) => setTimeout(r, 15));
        return {
          blobId: `01DEDUPE00000000000000000${uploads}`,
          sha256: crypto.createHash("sha256").update(buf).digest("hex"),
          size: buf.length,
          mime,
        };
      },
    });

    // Two concurrent uploads of identical content trigger only one uploadFn call
    const [r1, r2] = await Promise.all([uploader.uploadFile(f1), uploader.uploadFile(f2)]);
    expect(r1?.blobId).toBe("01DEDUPE000000000000000001");
    expect(r2?.blobId).toBe("01DEDUPE000000000000000001");
    expect(uploads).toBe(1);
    expect(compressCalls).toBe(0);

    // Large PNG (>500 KB) triggers compressFn and uploads the smaller WebP
    const bigPng = Buffer.concat([TINY_PNG, Buffer.alloc(COMPRESS_THRESHOLD_BYTES + 1024, 0)]);
    const bigFile = path.join(root, "big.png");
    fs.writeFileSync(bigFile, bigPng);
    const compressedRef = await uploader.uploadFile(bigFile);
    expect(compressCalls).toBe(1);
    expect(uploads).toBe(2);
    expect(compressedRef?.mimeType).toBe("image/webp");
    expect(compressedRef?.width).toBe(640);
    expect(compressedRef?.height).toBe(480);

    // Over 5 MiB without working compression is rejected cleanly
    const hugeUploader = new AgentMediaUploader({
      relayUrl: "http://127.0.0.1:9",
      token: "rpm_test",
      agentId: "m1:a1",
      redact: () => false,
      allowedRoots: () => [root],
      compressFn: async () => null,
      uploadFn: async () => {
        throw new Error("should not upload >5 MiB");
      },
    });
    const hugePng = Buffer.concat([TINY_PNG, Buffer.alloc(MAX_UPLOAD_IMAGE_BYTES + 1024, 0)]);
    const hugeFile = path.join(root, "huge.png");
    fs.writeFileSync(hugeFile, hugePng);
    expect(await hugeUploader.uploadFile(hugeFile)).toBeNull();
  });

  it("uploads via HTTP POST /v1/blobs with X-Rp-Blob-Scope: agent_media and X-Rp-Agent-Id headers", async () => {
    const root = makeTmp("rp-media-http-");
    const file = path.join(root, "shot.png");
    fs.writeFileSync(file, TINY_PNG);

    let seenHeaders: http.IncomingHttpHeaders = {};
    let seenUrl = "";
    const server = http.createServer((req, res) => {
      seenHeaders = req.headers;
      seenUrl = req.url ?? "";
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            blobId: "01HTTP00000000000000000001",
            sha256: crypto.createHash("sha256").update(TINY_PNG).digest("hex"),
            size: TINY_PNG.length,
            mime: "image/png",
          }),
        );
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address() as { port: number };
    try {
      const uploader = new AgentMediaUploader({
        relayUrl: `http://127.0.0.1:${addr.port}`,
        token: "rpm_secret_tok",
        agentId: "m1:agy:conv1",
        redact: () => false,
        allowedRoots: () => [root],
      });
      const ref = await uploader.uploadFile(file);
      expect(seenUrl).toBe("/v1/blobs");
      expect(seenHeaders.authorization).toBe("Bearer rpm_secret_tok");
      expect(seenHeaders["x-rp-blob-scope"]).toBe("agent_media");
      expect(seenHeaders["x-rp-agent-id"]).toBe("m1:agy:conv1");
      expect(ref?.blobId).toBe("01HTTP00000000000000000001");
    } finally {
      server.close();
    }
  });

  it("extracts only local image paths from Markdown and ignores http/https/data URLs", () => {
    const shotPath = path.resolve("/tmp/a/shot.png");
    const chartPath = path.resolve("/tmp/b/chart.webp");
    const workProj = path.resolve("/work/proj");
    const relGraphPath = path.resolve(workProj, "out", "graph.jpg");
    const docPath = path.resolve("/tmp/readme.md");
    const md = [
      "Here is the screenshot:",
      `![shot](${shotPath})`,
      `![uri](${pathToFileURL(chartPath).href})`,
      "![rel](./out/graph.jpg)",
      "![web](https://example.com/pic.png)",
      "![inline](data:image/png;base64,AAAA)",
      `![doc](${docPath})`,
    ].join("\n");
    expect(extractLocalImagePathsFromMarkdown(md, workProj)).toEqual([
      shotPath,
      chartPath,
      relGraphPath,
    ]);
  });

  it("persists inbox .rp-blobs.json sidecar in resolveAttachments and restores blobId in AgyTranscriptReader", async () => {
    const inboxDir = makeTmp("rp-inbox-");
    const brainDir = makeTmp("rp-brain-");
    const logsDir = path.join(brainDir, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });

    const sha = crypto.createHash("sha256").update(TINY_PNG).digest("hex");
    const res = await resolveAttachments(
      [{ blobId: "01SENT00000000000000000001", name: "photo.png", mime: "image/png", size: TINY_PNG.length, sha256: sha }],
      {
        inboxDir,
        sessionId: "conv-123",
        inlineImages: false,
        fetchBlob: async () => ({ status: 200, body: TINY_PNG, headers: {} }),
      },
    );
    expect(res.lines.length).toBe(1);
    const paths = parseMobileAttachmentPaths(res.lines[0]!);
    expect(paths.length).toBe(1);
    const meta = lookupInboxBlobMeta(paths[0]!, inboxDir);
    expect(meta).toMatchObject({
      blobId: "01SENT00000000000000000001",
      mime: "image/png",
      name: "photo.png",
      width: 1,
      height: 1,
    });

    // Write transcript with mobile sent image line + assistant Markdown image
    const agentImg = path.join(brainDir, "diagram.png");
    fs.writeFileSync(agentImg, TINY_PNG);
    const transcriptPath = path.join(logsDir, "transcript.jsonl");
    const steps = [
      {
        step_index: 1,
        type: "USER_INPUT",
        created_at: "2026-12-02T22:00:00Z",
        content: `<USER_REQUEST>\nCheck this\n\n${res.lines[0]}\n</USER_REQUEST>`,
      },
      {
        step_index: 2,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-02T22:00:05Z",
        content: `Done! ![diagram](${agentImg})`,
      },
    ];
    fs.writeFileSync(transcriptPath, steps.map((s) => JSON.stringify(s)).join("\n") + "\n");

    const candidates: Array<{ eid: string; filePath: string }> = [];
    const reader = new AgyTranscriptReader(transcriptPath, () => false, () => "gemini", {
      inboxDir,
      onMediaCandidate: (eid, filePath) => candidates.push({ eid, filePath }),
    });
    const snap = reader.readSnapshot();

    // User entry already has persistent blobId from .rp-blobs.json!
    const userMsg = snap.entries[0]?.msg as any;
    expect(userMsg.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "image_ref",
          blobId: "01SENT00000000000000000001",
          mimeType: "image/png",
        }),
      ]),
    );

    // Assistant Markdown image triggered async candidate callback
    expect(candidates).toEqual([{ eid: "agy:2", filePath: agentImg }]);

    // Attaching uploaded media updates the stored entry cleanly
    const updated = reader.attachUploadedMedia("agy:2", agentImg, {
      type: "image_ref",
      blobId: "01AGENT0000000000000000001",
      mimeType: "image/png",
      bytes: TINY_PNG.length,
      filename: "diagram.png",
      width: 1,
      height: 1,
      sha256: sha,
    });
    expect(updated).not.toBeNull();
    const afterSnap = reader.readSnapshot();
    const assistantMsg = afterSnap.entries[1]?.msg as any;
    expect(assistantMsg.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "image_ref",
          blobId: "01AGENT0000000000000000001",
          width: 1,
          height: 1,
        }),
      ]),
    );
  });

  it("enriches Pi base64 image blocks in normalizeContentBlock / normalizeMessage when resolver returns blobId", () => {
    const b64 = TINY_PNG.toString("base64");
    const resolved = normalizeContentBlock(
      { type: "image", data: b64, mimeType: "image/png" },
      32_768,
      () => ({
        type: "image_ref",
        blobId: "01PI0000000000000000000001",
        mimeType: "image/png",
        bytes: TINY_PNG.length,
        width: 1,
        height: 1,
      }),
    );
    expect(resolved).toMatchObject({
      type: "image_ref",
      blobId: "01PI0000000000000000000001",
      mimeType: "image/png",
      width: 1,
      height: 1,
    });

    const msg = normalizeMessage(
      { role: "assistant", content: [{ type: "image", data: b64, mimeType: "image/png" }] },
      32_768,
      {
        resolveImageBlock: () => ({
          type: "image_ref",
          blobId: "01PI0000000000000000000001",
          mimeType: "image/png",
          bytes: TINY_PNG.length,
        }),
      },
    );
    expect(msg.content[0]).toMatchObject({ type: "image_ref", blobId: "01PI0000000000000000000001" });
  });

  it("preserves all .rp-blobs.json entries under concurrent resolveAttachments calls to a shared inboxDir", async () => {
    const inboxDir = makeTmp("rp-media-conc-inbox-");
    const count = 8;
    const results = await Promise.all(
      Array.from({ length: count }, (_, i) =>
        resolveAttachments(
          [{ blobId: `01CONC0000000000000000000${i}`, name: `pic-${i}.png`, mime: "image/png", size: TINY_PNG.length }],
          {
            fetchBlob: async () => ({ status: 200, body: TINY_PNG, headers: {} }),
            inboxDir,
            sessionId: `sess-${i}`,
            inlineImages: false,
          },
        ),
      ),
    );
    for (let i = 0; i < count; i++) {
      const paths = parseMobileAttachmentPaths(results[i]!.lines[0]!);
      expect(paths.length).toBe(1);
      const meta = lookupInboxBlobMeta(paths[0]!, inboxDir);
      expect(meta?.blobId).toBe(`01CONC0000000000000000000${i}`);
    }
  });

  it("attaches uploaded media to an image-only agy PLANNER_RESPONSE step with step.media and no text", () => {
    const home = makeTmp("rp-media-imgonly-");
    const convDir = path.join(home, ".gemini", "antigravity-cli", "brain", "conv-imgonly");
    const logsDir = path.join(convDir, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const imgPath = path.join(convDir, "render.png");
    fs.writeFileSync(imgPath, TINY_PNG);
    const transcriptPath = path.join(logsDir, "transcript.jsonl");
    fs.writeFileSync(
      transcriptPath,
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-02T22:00:05Z",
        media: [{ uri: `file://${imgPath}`, mime_type: "image/png" }],
      }) + "\n",
    );

    const candidates: Array<{ eid: string; filePath: string }> = [];
    const reader = new AgyTranscriptReader(transcriptPath, () => false, () => "gemini", {
      onMediaCandidate: (eid, filePath) => candidates.push({ eid, filePath }),
    });
    const snap = reader.readSnapshot();
    expect(candidates).toEqual([{ eid: "agy:1", filePath: imgPath }]);
    expect(snap.entries.length).toBe(1);

    const updated = reader.attachUploadedMedia("agy:1", imgPath, {
      type: "image_ref",
      blobId: "01IMGONLY00000000000000001",
      mimeType: "image/png",
      bytes: TINY_PNG.length,
      filename: "render.png",
      width: 1,
      height: 1,
    });
    expect(updated).not.toBeNull();
    const after = reader.readSnapshot();
    expect((after.entries[0]?.msg as any)?.content).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "image_ref", blobId: "01IMGONLY00000000000000001" })]),
    );
  });

  it("bounds shared upload concurrency across uploaders and retries cleanly on HTTP 429", async () => {
    const root = makeTmp("rp-media-throttle-");
    const files = Array.from({ length: 6 }, (_, i) => {
      const p = path.join(root, `img-${i}.png`);
      // Distinct 1x1 PNG buffers by appending a trailing comment byte so each has a unique SHA
      fs.writeFileSync(p, Buffer.concat([TINY_PNG, Buffer.from([i])]));
      return p;
    });

    let active = 0;
    let peak = 0;
    let attempts = 0;
    let rateLimitHits = 0;
    const errors: string[] = [];

    const mkUploader = (id: string) =>
      new AgentMediaUploader({
        relayUrl: "http://127.0.0.1:9",
        token: "rpm_test",
        agentId: id,
        redact: () => false,
        allowedRoots: () => [root],
        onError: (m) => errors.push(m),
        uploadFn: async ({ buf, mime }) => {
          active++;
          peak = Math.max(peak, active);
          attempts++;
          try {
            await new Promise((r) => setTimeout(r, 15));
            if (rateLimitHits === 0) {
              rateLimitHits++;
              const err: any = new Error("demasiadas peticiones");
              err.status = 429;
              err.retryAfterMs = 20;
              throw err;
            }
            return {
              blobId: `01THR0000000000000000000${attempts}`,
              sha256: crypto.createHash("sha256").update(buf).digest("hex"),
              size: buf.length,
              mime,
            };
          } finally {
            active--;
          }
        },
      });

    // Simulate 3 separate bridged sessions uploading in parallel
    const uploaders = [mkUploader("m1:a1"), mkUploader("m1:a2"), mkUploader("m1:a3")];
    const results = await Promise.all(files.map((f, i) => uploaders[i % uploaders.length]!.uploadFile(f)));

    expect(peak).toBeLessThanOrEqual(2);
    expect(errors).toEqual([]);
    expect(results.every((r) => r !== null)).toBe(true);
  });

  it("never exceeds shared concurrency cap when a new upload races a waking waiter", async () => {
    const root = makeTmp("rp-media-sem-race-");
    const files = Array.from({ length: 4 }, (_, i) => {
      const p = path.join(root, `race-${i}.png`);
      fs.writeFileSync(p, Buffer.concat([TINY_PNG, Buffer.from([120 + i])]));
      return p;
    });
    let active = 0;
    let peak = 0;
    const resolvers: Array<() => void> = [];
    const uploader = new AgentMediaUploader({
      relayUrl: "http://127.0.0.1:9",
      token: "rpm_test",
      agentId: "m1:race",
      redact: () => false,
      allowedRoots: () => [root],
      uploadFn: async ({ buf, mime }) => {
        active++;
        peak = Math.max(peak, active);
        try {
          await new Promise<void>((r) => resolvers.push(r));
          return {
            blobId: `01RACE0000000000000000000${resolvers.length}`,
            sha256: crypto.createHash("sha256").update(buf).digest("hex"),
            size: buf.length,
            mime,
          };
        } finally {
          active--;
        }
      },
    });
    const p0 = uploader.uploadFile(files[0]!);
    const p1 = uploader.uploadFile(files[1]!);
    const p2 = uploader.uploadFile(files[2]!);
    await new Promise((r) => setTimeout(r, 10));
    let p3!: Promise<unknown>;
    resolvers[0]!();
    Promise.resolve()
      .then(() => {})
      .then(() => {
        p3 = uploader.uploadFile(files[3]!);
      });
    await new Promise((r) => setTimeout(r, 20));
    for (let i = 0; i < 10; i++) {
      while (resolvers.length > 0) resolvers.shift()!();
      await new Promise((r) => setTimeout(r, 5));
    }
    await Promise.all([p0, p1, p2, p3]);
    expect(peak).toBeLessThanOrEqual(2);
  });

  it("re-checks redact() after acquiring a queued upload slot", async () => {
    const root = makeTmp("rp-media-redact-queue-");
    const files = Array.from({ length: 3 }, (_, i) => {
      const p = path.join(root, `red-${i}.png`);
      fs.writeFileSync(p, Buffer.concat([TINY_PNG, Buffer.from([140 + i])]));
      return p;
    });
    let redact = false;
    const resolvers: Array<() => void> = [];
    const uploaded: string[] = [];
    const uploader = new AgentMediaUploader({
      relayUrl: "http://127.0.0.1:9",
      token: "rpm_test",
      agentId: "m1:redact",
      redact: () => redact,
      allowedRoots: () => [root],
      uploadFn: async ({ buf, mime, filename }) => {
        uploaded.push(filename);
        await new Promise<void>((r) => resolvers.push(r));
        return {
          blobId: `01RED00000000000000000000${uploaded.length}`,
          sha256: crypto.createHash("sha256").update(buf).digest("hex"),
          size: buf.length,
          mime,
        };
      },
    });
    const p0 = uploader.uploadFile(files[0]!);
    const p1 = uploader.uploadFile(files[1]!);
    const p2 = uploader.uploadFile(files[2]!);
    await new Promise((r) => setTimeout(r, 10));
    redact = true;
    while (resolvers.length > 0) resolvers.shift()!();
    await new Promise((r) => setTimeout(r, 10));
    while (resolvers.length > 0) resolvers.shift()!();
    expect(await p2).toBeNull();
    await Promise.all([p0, p1]);
    expect(uploaded).toHaveLength(2);
  });

  it("honors global 429 cooldown for waiters already queued for an upload slot", async () => {
    const root = makeTmp("rp-media-429-waiter-");
    const files = Array.from({ length: 3 }, (_, i) => {
      const p = path.join(root, `rl-${i}.png`);
      fs.writeFileSync(p, Buffer.concat([TINY_PNG, Buffer.from([160 + i])]));
      return p;
    });
    const resolvers: Array<(err?: any) => void> = [];
    const startTimes: Record<string, number> = {};
    let rateLimitedAt = 0;
    const uploader = new AgentMediaUploader({
      relayUrl: "http://127.0.0.1:9",
      token: "rpm_test",
      agentId: "m1:rl",
      redact: () => false,
      allowedRoots: () => [root],
      uploadFn: async ({ buf, mime, filename }) => {
        startTimes[filename] = Date.now();
        if (filename === "rl-0.png" && rateLimitedAt === 0) {
          await new Promise<void>((res, rej) => resolvers.push((e) => (e ? rej(e) : res())));
        } else if (filename === "rl-1.png") {
          await new Promise<void>((res) => resolvers.push(() => res()));
        }
        return {
          blobId: `01RL000000000000000000000${Object.keys(startTimes).length}`,
          sha256: crypto.createHash("sha256").update(buf).digest("hex"),
          size: buf.length,
          mime,
        };
      },
    });
    const p0 = uploader.uploadFile(files[0]!);
    const p1 = uploader.uploadFile(files[1]!);
    const p2 = uploader.uploadFile(files[2]!);
    await new Promise((r) => setTimeout(r, 10));
    rateLimitedAt = Date.now();
    const err429: any = new Error("demasiadas peticiones");
    err429.status = 429;
    err429.retryAfterMs = 150;
    resolvers[0]!(err429);
    resolvers[1]!();
    await Promise.all([p0, p1, p2]);
    expect(startTimes["rl-2.png"]! - rateLimitedAt).toBeGreaterThanOrEqual(120);
  });

  it("preserves full Retry-After values up to 65s from HTTP 429 responses and caps oversized values", async () => {
    const responses = ["45", "300"];
    const server = http.createServer((_req, res) => {
      const retryAfter = responses.shift() ?? "45";
      res.writeHead(429, {
        "Content-Type": "application/json",
        "Retry-After": retryAfter,
      });
      res.end(JSON.stringify({ error: { code: "rate_limited", message: "demasiadas peticiones" } }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("expected numeric port");
    const relayUrl = `http://127.0.0.1:${addr.port}`;

    try {
      await expect(
        uploadAgentMediaBlob({
          relayUrl,
          token: "rpm_test",
          agentId: "m1:ra",
          buf: TINY_PNG,
          mime: "image/png",
          filename: "a.png",
        }),
      ).rejects.toMatchObject({ status: 429, retryAfterMs: 45_000 });

      await expect(
        uploadAgentMediaBlob({
          relayUrl,
          token: "rpm_test",
          agentId: "m1:ra",
          buf: TINY_PNG,
          mime: "image/png",
          filename: "b.png",
        }),
      ).rejects.toMatchObject({ status: 429, retryAfterMs: 65_000 });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("waits the full 45s Retry-After window instead of retrying early at 15s", async () => {
    const root = makeTmp("rp-media-429-window-");
    const filePath = path.join(root, "window.png");
    fs.writeFileSync(filePath, Buffer.concat([TINY_PNG, Buffer.from([199])]));

    const baseTime = Date.now() + 500;
    vi.useFakeTimers();
    vi.setSystemTime(baseTime);

    try {
      const attemptTimes: number[] = [];
      const errors: string[] = [];
      const uploader = new AgentMediaUploader({
        relayUrl: "http://127.0.0.1:9",
        token: "rpm_test",
        agentId: "m1:win",
        redact: () => false,
        allowedRoots: () => [root],
        onError: (m) => errors.push(m),
        uploadFn: async ({ buf, mime }) => {
          attemptTimes.push(Date.now());
          if (attemptTimes.length === 1) {
            const err: any = new Error("demasiadas peticiones");
            err.status = 429;
            err.retryAfterMs = 45_000;
            throw err;
          }
          return {
            blobId: "01WIN000000000000000000001",
            sha256: crypto.createHash("sha256").update(buf).digest("hex"),
            size: buf.length,
            mime,
          };
        },
      });

      const pending = uploader.uploadFile(filePath);
      await vi.advanceTimersByTimeAsync(15_500);
      expect(attemptTimes).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(30_000);
      const ref = await pending;

      expect(ref?.blobId).toBe("01WIN000000000000000000001");
      expect(errors).toEqual([]);
      expect(attemptTimes).toHaveLength(2);
      expect(attemptTimes[1]! - attemptTimes[0]!).toBeGreaterThanOrEqual(45_000);
    } finally {
      vi.useRealTimers();
    }
  });
});
