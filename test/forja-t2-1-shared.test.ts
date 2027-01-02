import { createCipheriv, createPrivateKey, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { b64url, b64urlDecode, keyIdForPubkey } from "../src/shared/e2e/identity.ts";
import { parseDevices } from "../src/shared/e2e/directory.ts";
import { carriesSealedText, deriveContentKey, hasSealed, isSealed, openText, sealedAad, sealText } from "../src/shared/e2e/seal.ts";
import { createRelayWebSocket, httpRequest, isLoopbackHostname } from "../src/shared/http.ts";
import { AgentMediaUploader, extractLocalImagePathsFromMarkdown, uploadAgentMediaBlob } from "../src/shared/media-upload.ts";
import { isBlockedSecretPath, isInside } from "../src/shared/path-guard.ts";
import { CLOSE, MAX_FRAME_BYTES, parseEnvelope } from "../src/shared/protocol.ts";
import { LruSet, safeDurationMs, sanitizeFileName } from "../src/shared/util.ts";
import { validateEnvelope } from "./contract.ts";

describe("T2.1 Foundation — S1: E2E crypto & directory parity", () => {
  it("b64urlDecode rejects +, /, =, whitespace, and len%4===1", () => {
    expect(() => b64urlDecode("abc+def=")).toThrow();
    expect(() => b64urlDecode("abc/def")).toThrow();
    expect(() => b64urlDecode("abcd efgh")).toThrow();
    expect(() => b64urlDecode("abcde")).toThrow();
  });

  it("openText rejects invalid UTF-8 (fatal: true) and sealText rejects non-12B IV", () => {
    const key = randomBytes(32);
    const aad = sealedAad("A".repeat(22), "user.message", "m1");
    expect(() => sealText(key, "A".repeat(22), "hi", aad, Buffer.alloc(16, 1))).toThrow();

    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aad);
    const invalidUtf8 = Buffer.from([0xff, 0xfe, 0xfd]);
    const ct = Buffer.concat([cipher.update(invalidUtf8), cipher.final(), cipher.getAuthTag()]);
    expect(openText(key, { s: 1, k: "A".repeat(22), n: b64url(iv), c: b64url(ct) }, aad)).toBeNull();
  });

  it("guards isSealed arrays, hasSealed cycles/depth, and carriesSealedText nullables", () => {
    const arr = Object.assign([], { s: 1, k: "A".repeat(22), n: "A".repeat(16), c: "A".repeat(24) });
    expect(isSealed(arr)).toBe(false);

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => hasSealed(cyclic)).not.toThrow();
    expect(hasSealed(cyclic)).toBe(false);

    let deep: Record<string, unknown> = {
      leaf: { s: 1, k: "A".repeat(22), n: "A".repeat(16), c: "A".repeat(24) },
    };
    for (let i = 0; i < 40; i++) deep = { nested: deep };
    expect(hasSealed(deep)).toBe(false);

    expect(
      carriesSealedText({
        title: "plain",
        options: null,
        questions: [{ question: "q", options: null }],
        sealedViews: null,
      }),
    ).toBe(false);
  });

  it("parseDevices enforces PubKey regex, 64-entry cap, and Set dedupe", () => {
    const invalid = parseDevices([{ deviceId: "d1", pubkey: "not valid base64url!!! ".repeat(4), caps: ["enc1"] }]);
    expect(invalid).toEqual([]);

    const validPub = "A".repeat(90);
    const many = Array.from({ length: 80 }, (_, i) => ({ deviceId: `d${i}`, pubkey: validPub, caps: ["enc1"] }));
    expect(parseDevices(many)).toHaveLength(64);
  });

  it("verifies cross-repo e2e-vector.json (frozen local copy + sibling parity)", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const localVecPath = path.resolve(here, "fixtures/e2e-vector.json");
    const relayVecPath = path.resolve(here, "../../Rp-relay/packages/protocol/fixtures/e2e-vector.json");
    const localRaw = fs.readFileSync(localVecPath, "utf8");
    if (fs.existsSync(relayVecPath)) {
      expect(JSON.parse(localRaw)).toEqual(JSON.parse(fs.readFileSync(relayVecPath, "utf8")));
    }
    const vec = JSON.parse(localRaw) as {
      device: { secretJwkB64Url: string; pubkey: string; keyId: string };
      machine: { secretJwkB64Url: string; pubkey: string; keyId: string };
      t: string;
      id: string;
      aadB64Url: string;
      plaintext: string;
      sealed: { s: 1; k: string; n: string; c: string };
    };
    expect(keyIdForPubkey(vec.device.pubkey)).toBe(vec.device.keyId);
    expect(keyIdForPubkey(vec.machine.pubkey)).toBe(vec.machine.keyId);
    const aad = sealedAad(vec.device.keyId, vec.t, vec.id);
    expect(b64url(aad)).toBe(vec.aadB64Url);

    const machineJwk = JSON.parse(b64urlDecode(vec.machine.secretJwkB64Url).toString("utf8"));
    const machineKey = createPrivateKey({ key: machineJwk, format: "jwk" });
    const contentKey = deriveContentKey(machineKey, vec.device.pubkey, vec.machine.keyId);
    expect(openText(contentKey, vec.sealed, aad)).toBe(vec.plaintext);
  });
});

describe("T2.1 Foundation — S2: path-guard & secret denylist hardening", () => {
  it("blocks NUL, trailing /. segments, Windows ADS/trailing dots/spaces, and newly added secret patterns", () => {
    expect(isBlockedSecretPath("foo\0.txt")).toBe(true);
    expect(isBlockedSecretPath(".env/.")).toBe(true);
    expect(isBlockedSecretPath("server.key/.")).toBe(true);
    expect(isBlockedSecretPath("C:\\repo\\server.key.", "win32")).toBe(true);
    expect(isBlockedSecretPath("C:\\repo\\server.key\\. ", "win32")).toBe(true);
    expect(isBlockedSecretPath("C:\\repo\\.env\\ ", "win32")).toBe(true);
    expect(isBlockedSecretPath("C:\\repo\\server.key\\::$DATA", "win32")).toBe(true);
    expect(isBlockedSecretPath("   ", "win32")).toBe(true);
    expect(isBlockedSecretPath("C:\\repo\\credentials.json ", "win32")).toBe(true);
    expect(isBlockedSecretPath("C:\\repo\\server.pem::$DATA", "win32")).toBe(true);
    expect(isBlockedSecretPath("/home/user/.gentle-shell/config.json")).toBe(true);
    expect(isBlockedSecretPath("/repo/prod.env")).toBe(true);
    expect(isBlockedSecretPath("/repo/.git-credentials")).toBe(true);
    expect(isBlockedSecretPath("/repo/.yarnrc.yml")).toBe(true);
    expect(isBlockedSecretPath("/home/user/id_ed25519_sk")).toBe(true);
    expect(isBlockedSecretPath("/repo/relay.db")).toBe(true);
    expect(isBlockedSecretPath("/repo/relay.db-wal")).toBe(true);
    expect(isBlockedSecretPath("/repo/relay.db-journal")).toBe(true);
    expect(isBlockedSecretPath("/repo/app.sqlite3")).toBe(true);
    expect(isBlockedSecretPath("/repo/app.sqlite3-journal")).toBe(true);
    expect(isBlockedSecretPath("/repo/src/index.ts")).toBe(false);
  });

  it("fixes isInside ..foo false negative, empty/mismatched paths, and Windows \\\\?\\ prefix", () => {
    expect(isInside("/repo", "/repo/..notes.md", "linux")).toBe(true);
    expect(isInside("/repo", "/repo/..foo/bar.ts", "linux")).toBe(true);
    expect(isInside("/repo", "/repo/../secret", "linux")).toBe(false);
    expect(isInside("", "", "linux")).toBe(false);
    expect(isInside("/repo", "relative/path", "linux")).toBe(false);
    expect(isInside("C:\\repo", "\\\\?\\C:\\repo\\sub\\file.ts", "win32")).toBe(true);
  });
});

describe("T2.1 Foundation — S3: loopback proxy bypass, parseEnvelope, media-upload & utils", () => {
  it("bypasses proxy for loopback URLs, handles pre-aborted signal, uppercase Content-Type, non-ws protocol, and path-cache confinement", async () => {
    expect(isLoopbackHostname("localhost")).toBe(true);
    expect(isLoopbackHostname("127.0.0.1")).toBe(true);
    expect(isLoopbackHostname("127.0.1.5")).toBe(true);
    expect(isLoopbackHostname("::1")).toBe(true);
    expect(isLoopbackHostname("[::1]")).toBe(true);
    expect(isLoopbackHostname("relay.example.com")).toBe(false);

    // Pre-aborted signal rejects immediately
    const ac = new AbortController();
    ac.abort(new Error("pre-aborted"));
    await expect(httpRequest("http://127.0.0.1:1/healthz", { signal: ac.signal })).rejects.toThrow(/pre-aborted/);

    // Non-ws protocol rejected in createRelayWebSocket
    await expect(createRelayWebSocket("ws+unix:///tmp/sock", "tok")).rejects.toThrow(/Unsupported WebSocket protocol/);

    // Uppercase Content-Type parsed as JSON and loopback uploadAgentMediaBlob never calls getAgent
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "APPLICATION/JSON; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, blobId: "b1", sha256: "a".repeat(64), size: 4, mime: "image/png" }));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    try {
      const httpRes = await httpRequest(`http://127.0.0.1:${port}/test`);
      expect(httpRes.json).toMatchObject({ ok: true });

      let proxyCalled = false;
      const uploadRes = await uploadAgentMediaBlob({
        relayUrl: `http://127.0.0.1:${port}`,
        token: "tok",
        agentId: "m:a",
        buf: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
        mime: "image/png",
        filename: "a.png",
        getAgent: async () => {
          proxyCalled = true;
          return undefined;
        },
      });
      expect(proxyCalled).toBe(false);
      expect(uploadRes.blobId).toBe("b1");
    } finally {
      srv.close();
    }

    // AgentMediaUploader.getCachedByPath re-checks allowedRoots confinement
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-t21-cache-"));
    try {
      const pngPath = path.join(dir, "img.png");
      // Minimal valid 1x1 PNG
      const png = Buffer.from(
        "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
        "hex",
      );
      fs.writeFileSync(pngPath, png);
      let roots = [dir];
      const uploader = new AgentMediaUploader({
        relayUrl: "http://127.0.0.1:9999",
        token: "tok",
        agentId: "m:a",
        redact: () => false,
        allowedRoots: () => roots,
        uploadFn: async ({ buf, mime }) => ({ blobId: "b-cached", sha256: "b".repeat(64), size: buf.length, mime }),
      });
      const first = await uploader.uploadFile(pngPath);
      expect(first?.blobId).toBe("b-cached");
      expect(uploader.getCachedByPath(pngPath)?.blobId).toBe("b-cached");
      // Narrowing allowedRoots must invalidate path cache hit
      roots = [];
      expect(uploader.getCachedByPath(pngPath)).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces strict validation and MAX_FRAME_BYTES in parseEnvelope", () => {
    expect(parseEnvelope(JSON.stringify({ v: 1, t: "a", d: { x: "a".repeat(MAX_FRAME_BYTES) } }))).toBeNull();
    expect(parseEnvelope({ v: 0, t: "ack", d: {} })).toBeNull();
    expect(parseEnvelope({ v: 1.5, t: "ack", d: {} })).toBeNull();
    expect(parseEnvelope({ v: 1, t: "", d: {} })).toBeNull();
    expect(parseEnvelope({ v: 1, t: "x".repeat(65), d: {} })).toBeNull();
    expect(parseEnvelope({ v: 1, t: "ack", id: 123, d: {} })).toBeNull();
    expect(parseEnvelope({ v: 1, t: "ack", ts: Number.NaN, d: {} })).toBeNull();
    expect(parseEnvelope({ v: 1, t: "ack", d: [1, 2, 3] })).toBeNull();
    expect(CLOSE.NORMAL).toBe(1000);
    expect(CLOSE.TRY_AGAIN_LATER).toBe(1013);
  });

  it("handles angle-bracket markdown image paths with spaces and rejects oversized upload response", async () => {
    const paths = extractLocalImagePathsFromMarkdown("![pic](</tmp/my folder/photo 1.png>)", "/tmp");
    expect(paths).toEqual(["/tmp/my folder/photo 1.png"]);

    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("x".repeat(80_000));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    try {
      await expect(
        uploadAgentMediaBlob({
          relayUrl: `http://127.0.0.1:${port}`,
          token: "tok",
          agentId: "m:a",
          buf: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
          mime: "image/png",
          filename: "a.png",
        }),
      ).rejects.toThrow(/response too large/i);
    } finally {
      srv.close();
    }
  });

  it("hardens LruSet, sanitizeFileName, and safeDurationMs", () => {
    const lru = new LruSet<string>(Number.NaN);
    for (let i = 0; i < 600; i++) lru.add(`k${i}`);
    expect(lru.size).toBeLessThanOrEqual(500);

    expect(sanitizeFileName(" .env")).not.toBe(".env");
    expect(sanitizeFileName("file.txt. ")).toBe("file.txt");
    expect(safeDurationMs(Number.NaN, 100)).toBeUndefined();
    expect(safeDurationMs(100, Number.POSITIVE_INFINITY)).toBeUndefined();
  });
});

describe("T2.1 Foundation — S4: contract validator parity", () => {
  it("guards prototype keys and enforces strict Sealed & Answer questionnaire bounds", () => {
    expect(() => validateEnvelope({ v: 1, t: "constructor", d: {} })).not.toThrow();
    expect(
      validateEnvelope({
        v: 1,
        t: "prompt.answer",
        d: {
          promptId: "01JA0000000000000000000P01",
          answer: { answers: [{ questionIndex: 0, optionIds: ["0"], text: { bogus: true } }] },
        },
      }).length,
    ).toBeGreaterThan(0);
    expect(
      validateEnvelope({
        v: 1,
        t: "prompt.answer",
        d: {
          promptId: "01JA0000000000000000000P01",
          answer: { answers: Array.from({ length: 17 }, (_, i) => ({ questionIndex: i, optionIds: ["0"] })) },
        },
      }).length,
    ).toBeGreaterThan(0);
  });
});
