import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { normalizeHostConfig } from "../src/host/config.ts";
import { HostConnection } from "../src/host/connection.ts";
import { exportHostFile } from "../src/host/file-export.ts";
import { HostManager } from "../src/host/manager.ts";
import { HostError, isBlockedSecretPath, resolveExportableAgyArtifact, resolveFileWithinRoots, resolveReadableAgyArtifact } from "../src/host/validate.ts";
import { realpathNative } from "../src/shared/path-guard.ts";
import { envelope, type Envelope } from "../src/shared/protocol.ts";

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

describe("resolveFileWithinRoots & secret denylist", () => {
  it("blocks all sensitive secret, key, and VCS paths", () => {
    const blocked = [
      "/repo/.env",
      "/repo/.env.local",
      "/repo/.env.production",
      "/repo/.envrc",
      "/repo/.env-production",
      "/repo/.env_local",
      "/repo/certs/server.pem",
      "/repo/certs/tls.key",
      "/repo/ios/AuthKey.p8",
      "/repo/android/release.jks",
      "/repo/android/upload.keystore",
      "/repo/android/keystore.properties",
      "/repo/app/google-services.json",
      "/repo/ios/GoogleService-Info.plist",
      "/repo/host.json",
      "/repo/id_rsa",
      "/repo/id_ed25519",
      "/repo/id_ed25519.pub",
      "/repo/.ssh/config",
      "/repo/.aws/credentials",
      "/repo/.git/config",
      "/repo/secrets.yaml",
    ];
    for (const p of blocked) {
      expect(isBlockedSecretPath(p), `expected ${p} to be blocked`).toBe(true);
    }

    const allowed = [
      "/repo/dist/report.pdf",
      "/repo/screenshots/login.png",
      "/repo/README.md",
      "/repo/build/outputs/apk/debug/app-debug.apk",
      "/repo/src/env_parser.ts",
    ];
    for (const p of allowed) {
      expect(isBlockedSecretPath(p), `expected ${p} to be allowed`).toBe(false);
    }
  });

  it("enforces cwd/root boundaries, blocks symlink escapes, secret symlinks, directories, and oversized files", () => {
    const root = makeTmp("rp-export-root-");
    const outside = makeTmp("rp-export-outside-");
    const repoA = path.join(root, "repo-a");
    const repoB = path.join(root, "repo-b");
    fs.mkdirSync(path.join(repoA, "dist"), { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });

    const okFile = path.join(repoA, "dist", "report.pdf");
    fs.writeFileSync(okFile, "PDF-DATA");
    const secretFile = path.join(repoA, ".env.local");
    fs.writeFileSync(secretFile, "API_KEY=secret");
    const siblingFile = path.join(repoB, "notes.txt");
    fs.writeFileSync(siblingFile, "other repo");
    const outsideFile = path.join(outside, "passwd");
    fs.writeFileSync(outsideFile, "root:x:0:0");

    // Symlink pointing outside roots and symlink pointing to .env.local
    const escapeLink = path.join(repoA, "dist", "escape.txt");
    fs.symlinkSync(outsideFile, escapeLink);
    const secretLink = path.join(repoA, "dist", "innocent.txt");
    fs.symlinkSync(secretFile, secretLink);

    const cfg = normalizeHostConfig({ roots: [root] });

    // Valid relative & absolute paths inside cwd
    const r1 = resolveFileWithinRoots(cfg, repoA, "dist/report.pdf");
    expect(r1.name).toBe("report.pdf");
    expect(r1.mime).toBe("application/pdf");
    expect(r1.size).toBe(8);
    expect(resolveFileWithinRoots(cfg, repoA, okFile).realPath).toBe(r1.realPath);

    // Reject traversal, sibling repo, absolute outside, secret files, symlink escapes, dirs, oversized
    expect(() => resolveFileWithinRoots(cfg, repoA, "../repo-b/notes.txt")).toThrow(HostError);
    expect(() => resolveFileWithinRoots(cfg, repoA, outsideFile)).toThrow(HostError);
    expect(() => resolveFileWithinRoots(cfg, repoA, ".env.local")).toThrow(HostError);
    expect(() => resolveFileWithinRoots(cfg, repoA, "dist/escape.txt")).toThrow(HostError);
    expect(() => resolveFileWithinRoots(cfg, repoA, "dist/innocent.txt")).toThrow(HostError);
    expect(() => resolveFileWithinRoots(cfg, repoA, "dist")).toThrow(HostError);
    expect(() => resolveFileWithinRoots(cfg, repoA, "dist/report.pdf", 4)).toThrow(HostError);
    expect(() => resolveFileWithinRoots(cfg, repoA, "dist/missing.pdf")).toThrow(HostError);
  });
});

describe("exportHostFile & HostConnection host.file_export", () => {
  it("streams multipart upload with machine bearer token and rejects when redactContent is enabled", async () => {
    const root = makeTmp("rp-export-http-");
    const repo = path.join(root, "app");
    fs.mkdirSync(repo, { recursive: true });
    const filePath = path.join(repo, "artifact.txt");
    const bodyText = "build-report-ok-12345";
    fs.writeFileSync(filePath, bodyText, "utf8");
    const expectedSha = crypto.createHash("sha256").update(bodyText).digest("hex");

    let seenAuth = "";
    let seenContentType = "";
    let seenBody = "";
    const server = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/v1/blobs") {
        seenAuth = req.headers.authorization ?? "";
        seenContentType = req.headers["content-type"] ?? "";
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          seenBody = Buffer.concat(chunks).toString("utf8");
          res.writeHead(201, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              blobId: "01JA00000000000000000000B9",
              sha256: expectedSha,
              size: Buffer.byteLength(bodyText),
              mime: "text/plain",
            }),
          );
        });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const relayUrl = `http://127.0.0.1:${port}`;

    try {
      const cfg = normalizeHostConfig({ roots: [root] });

      // Redact mode must refuse before touching disk/network
      await expect(
        exportHostFile({ relayUrl, token: "m-tok", cfg, cwd: repo, path: "artifact.txt", redactContent: true }),
      ).rejects.toThrow(/redactContent/);

      // Happy path through HostConnection.handle("host.file_export")
      const mgr = new HostManager(cfg);
      const sent: Envelope[] = [];
      const conn = new HostConnection({
        relayUrl,
        machineId: "M1",
        token: "m-tok",
        cfg,
        manager: mgr,
        redactContent: false,
      });
      (conn as any).sendEnv = (e: Envelope) => sent.push(e);

      await conn.handle(
        envelope("host.file_export", { machineId: "M1", cwd: repo, path: "artifact.txt" }, { id: "req-1" }),
      );
      expect(sent).toHaveLength(1);
      expect(sent[0]!.t).toBe("host.file_export.result");
      expect(sent[0]!.re).toBe("req-1");
      expect(sent[0]!.d).toEqual({
        blobId: "01JA00000000000000000000B9",
        name: "artifact.txt",
        mime: "text/plain",
        size: Buffer.byteLength(bodyText),
        sha256: expectedSha,
      });
      expect(seenAuth).toBe("Bearer m-tok");
      expect(seenContentType).toContain("multipart/form-data; boundary=");
      expect(seenBody).toContain('filename="artifact.txt"');
      expect(seenBody).toContain(bodyText);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("blocks symlink TOCTOU swap, handles growing files without Content-Length mismatch, and propagates relay error.message", async () => {
    const root = makeTmp("rp-export-toctou-");
    const repo = path.join(root, "app");
    fs.mkdirSync(repo, { recursive: true });
    const target = path.join(repo, "live.log");
    const secret = path.join(repo, ".envrc");
    fs.writeFileSync(target, "line1\n", "utf8");
    fs.writeFileSync(secret, "SECRET_TOKEN=xyz\n", "utf8");

    let mode: "ok" | "quota_error" = "ok";
    let receivedBody = "";
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        receivedBody = Buffer.concat(chunks).toString("utf8");
        if (mode === "quota_error") {
          res.writeHead(413, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { code: "quota_exceeded", message: "blob quota exceeded" } }));
          return;
        }
        const expectedContent = "line1\nline2-appended\n";
        const sha = crypto.createHash("sha256").update(expectedContent).digest("hex");
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            blobId: "01JGROW000000000000000001",
            sha256: sha,
            size: Buffer.byteLength(expectedContent),
            mime: "text/plain",
          }),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const relayUrl = `http://127.0.0.1:${port}`;
    const cfg = normalizeHostConfig({ roots: [root] });

    try {
      // 1. Growing file between stat and open succeeds via chunked transfer without Content-Length mismatch
      const grown = await exportHostFile({
        relayUrl,
        token: "m-tok",
        cfg,
        cwd: repo,
        path: "live.log",
        getAgent: async () => {
          fs.appendFileSync(target, "line2-appended\n", "utf8");
          return undefined;
        },
      });
      expect(grown.blobId).toBe("01JGROW000000000000000001");
      expect(receivedBody).toContain("line1\nline2-appended\n");

      // 2. Relay nested { error: { code, message } } is surfaced cleanly
      mode = "quota_error";
      await expect(
        exportHostFile({ relayUrl, token: "m-tok", cfg, cwd: repo, path: "live.log" }),
      ).rejects.toThrow(/blob quota exceeded/);

      // 3. Symlink swap between resolveFileWithinRoots and openVerifiedExportFd is rejected via O_NOFOLLOW
      mode = "ok";
      const swapTarget = path.join(repo, "swap.txt");
      fs.writeFileSync(swapTarget, "innocent", "utf8");
      await expect(
        exportHostFile({
          relayUrl,
          token: "m-tok",
          cfg,
          cwd: repo,
          path: "swap.txt",
          getAgent: async () => {
            fs.unlinkSync(swapTarget);
            fs.symlinkSync(secret, swapTarget);
            return undefined;
          },
        }),
      ).rejects.toThrow(/symlink|changed/i);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("accepts an absolute path reached through a symlinked ancestor of the cwd", () => {
    // The phone echoes back absolute paths. When the cwd or a root is reached through a symlink
    // (/var -> /private/var on macOS, /home -> /mnt/home elsewhere), the lexical form and the
    // realpath differ; the file is still inside the workspace and must be exported.
    const real = makeTmp("rp-export-real-");
    const repo = path.join(real, "repo");
    fs.mkdirSync(path.join(repo, "dist"), { recursive: true });
    const file = path.join(repo, "dist", "report.pdf");
    fs.writeFileSync(file, "PDF-DATA");
    const aliasParent = makeTmp("rp-export-alias-");
    const alias = path.join(aliasParent, "link");
    fs.symlinkSync(real, alias);
    const cfg = normalizeHostConfig({ roots: [real] });
    const aliasRepo = path.join(alias, "repo");
    const aliasFile = path.join(aliasRepo, "dist", "report.pdf");

    // cwd through the symlink, absolute path through the same symlink
    expect(resolveFileWithinRoots(cfg, aliasRepo, aliasFile).realPath).toBe(realpathNative(file));
    // cwd through the symlink, absolute path in canonical form
    expect(resolveFileWithinRoots(cfg, aliasRepo, file).realPath).toBe(realpathNative(file));
    // cwd canonical, absolute path through the symlink
    expect(resolveFileWithinRoots(cfg, repo, aliasFile).realPath).toBe(realpathNative(file));

    // The escape hatch must stay closed: a path through the alias that lands outside the cwd
    const outside = makeTmp("rp-export-outside2-");
    fs.writeFileSync(path.join(outside, "passwd"), "root:x:0:0");
    const outsideAlias = path.join(aliasParent, "escape");
    fs.symlinkSync(outside, outsideAlias);
    expect(() => resolveFileWithinRoots(cfg, aliasRepo, path.join(outsideAlias, "passwd"))).toThrow(HostError);
  });

  it("exports raster image artifacts under ~/.gemini/antigravity-cli/brain/<uuid>/ while enforcing strict security confinement", async () => {
    const root = makeTmp("rp-export-agy-root-");
    const repo = path.join(root, "taskflow");
    const fakeHome = makeTmp("rp-export-agy-home-");
    const convId = "5202bb99-7e06-49bc-b4da-e7f3a9fd4b7e";
    const convDir = path.join(fakeHome, ".gemini", "antigravity-cli", "brain", convId);
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(path.join(convDir, "scratch"), { recursive: true });
    fs.mkdirSync(path.join(convDir, ".system_generated"), { recursive: true });

    const imgPath = path.join(convDir, "style_2_luminous_glass.jpg");
    const imgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
    fs.writeFileSync(imgPath, imgBytes);
    const mdPath = path.join(convDir, "plan.md");
    fs.writeFileSync(mdPath, "# Plan");
    const svgPath = path.join(convDir, "xss.svg");
    fs.writeFileSync(svgPath, "<svg/>");
    const jsonPath = path.join(convDir, "secret.json");
    fs.writeFileSync(jsonPath, "{}");
    const dotImgPath = path.join(convDir, ".hidden.png");
    fs.writeFileSync(dotImgPath, imgBytes);
    const nestedImgPath = path.join(convDir, "scratch", "nested.png");
    fs.writeFileSync(nestedImgPath, imgBytes);
    const outsideImg = path.join(root, "outside.png");
    fs.writeFileSync(outsideImg, imgBytes);
    const symlinkImg = path.join(convDir, "link.png");
    fs.symlinkSync(outsideImg, symlinkImg);

    // Exportable resolver accepts .jpg and .md, readable text resolver remains strictly .md/.mdx
    const rImg = resolveExportableAgyArtifact(imgPath, undefined, fakeHome);
    expect(rImg.name).toBe("style_2_luminous_glass.jpg");
    expect(rImg.mime).toBe("image/jpeg");
    expect(() => resolveReadableAgyArtifact(imgPath, undefined, fakeHome)).toThrow(HostError);
    expect(resolveReadableAgyArtifact(mdPath, undefined, fakeHome).name).toBe("plan.md");

    // Reject SVG, JSON, dotfiles, nested subdirectories, symlinks, and non-UUID dirs
    expect(() => resolveExportableAgyArtifact(svgPath, undefined, fakeHome)).toThrow(HostError);
    expect(() => resolveExportableAgyArtifact(jsonPath, undefined, fakeHome)).toThrow(HostError);
    expect(() => resolveExportableAgyArtifact(dotImgPath, undefined, fakeHome)).toThrow(HostError);
    expect(() => resolveExportableAgyArtifact(nestedImgPath, undefined, fakeHome)).toThrow(HostError);
    expect(() => resolveExportableAgyArtifact(symlinkImg, undefined, fakeHome)).toThrow(HostError);

    // Full exportHostFile upload succeeds for valid AGY brain image and fails in redactContent mode or invalid cwd
    const cfg = normalizeHostConfig({ roots: [root] });
    const server = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/v1/blobs") {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              blobId: "blob-agy-img",
              mime: "image/jpeg",
              size: imgBytes.length,
              sha256: crypto.createHash("sha256").update(imgBytes).digest("hex"),
            }),
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const relayUrl = `http://127.0.0.1:${addr.port}`;
    try {
      const exported = await exportHostFile({ relayUrl, token: "tok", cfg, cwd: repo, path: imgPath, homeDir: fakeHome });
      expect(exported.blobId).toBe("blob-agy-img");
      expect(exported.name).toBe("style_2_luminous_glass.jpg");
      expect(exported.mime).toBe("image/jpeg");

      await expect(
        exportHostFile({ relayUrl, token: "tok", cfg, cwd: repo, path: imgPath, homeDir: fakeHome, redactContent: true }),
      ).rejects.toThrow(HostError);
      await expect(
        exportHostFile({ relayUrl, token: "tok", cfg, cwd: fakeHome, path: imgPath, homeDir: fakeHome }),
      ).rejects.toThrow(HostError);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("hardens error messages against host path leaks and checks <uuid> symlink before lstatSync(targetFile)", async () => {
    const root = makeTmp("rp-export-hardening-root-");
    const repo = path.join(root, "app");
    const fakeHome = makeTmp("rp-export-hardening-home-");
    const brainRoot = path.join(fakeHome, ".gemini", "antigravity-cli", "brain");
    const outsideDir = makeTmp("rp-export-hardening-outside-");
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(brainRoot, { recursive: true });

    // 1. Symlinked <uuid> dir pointing outside where target file does not exist must fail with bad_request (not not_found)
    const symlinkConvId = "11111111-2222-3333-4444-555555555555";
    fs.symlinkSync(outsideDir, path.join(brainRoot, symlinkConvId));
    const missingUnderSymlink = path.join(brainRoot, symlinkConvId, "does-not-exist.png");
    let caughtConvErr: unknown;
    try {
      resolveExportableAgyArtifact(missingUnderSymlink, undefined, fakeHome);
    } catch (err) {
      caughtConvErr = err;
    }
    expect(caughtConvErr).toBeInstanceOf(HostError);
    expect((caughtConvErr as HostError).code).toBe("bad_request");
    expect((caughtConvErr as HostError).message).toBe("file path is outside the agent workspace");

    // 2. Windows UNC path rejected before realpathNative probe
    const cfg = normalizeHostConfig({ roots: [root] });
    expect(() => resolveFileWithinRoots(cfg, repo, "\\\\evil-host\\share\\secret.txt", undefined, "win32")).toThrow(
      /outside the agent workspace/,
    );

    // 3. EACCES on openSync must not leak host filesystem path in HostError message
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const secretName = "unreadable-host-path-check.txt";
      const unreadable = path.join(repo, secretName);
      fs.writeFileSync(unreadable, "data");
      fs.chmodSync(unreadable, 0o000);
      try {
        let caughtOpenErr: unknown;
        try {
          await exportHostFile({
            relayUrl: "http://127.0.0.1:1",
            token: "tok",
            cfg,
            cwd: repo,
            path: secretName,
          });
        } catch (err) {
          caughtOpenErr = err;
        }
        expect(caughtOpenErr).toBeInstanceOf(HostError);
        expect((caughtOpenErr as HostError).code).toBe("bad_request");
        expect((caughtOpenErr as HostError).message).not.toContain(repo);
        expect((caughtOpenErr as HostError).message).not.toContain(secretName);
      } finally {
        fs.chmodSync(unreadable, 0o600);
      }
    }
  });
});
