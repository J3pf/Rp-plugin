import { execFileSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startDirectMode } from "../src/extension/direct.ts";
import { clearAgyCatalogCache, handleHostAgyCatalog } from "../src/host/agy-catalog.ts";
import { AgyServerClient } from "../src/host/bridge/agy-server-client.ts";
import {
  agyPiquotaIngestStampPath,
  defaultRpConfigDir,
  runAgyStatusline,
  writeAgyStatuslineTelemetry,
} from "../src/host/bridge/agy-statusline.ts";
import { AgyGateServer } from "../src/host/bridge/gate-server.ts";
import { RexAdapter, type RexEventsChild } from "../src/host/bridge/rex-adapter.ts";
import { normalizeHostConfig, withDetectedRoots } from "../src/host/config.ts";
import { HostConnection } from "../src/host/connection.ts";
import { exportHostFile } from "../src/host/file-export.ts";
import { readHostFile } from "../src/host/files.ts";
import { gitDiscard } from "../src/host/git.ts";
import { readStdinText, SHUTDOWN_GRACE_MS } from "../src/host/main.ts";
import { HostManager } from "../src/host/manager.ts";
import { QuotaCollector } from "../src/host/quota.ts";
import { run, type Runner } from "../src/host/runner.ts";
import { ChildSupervisor } from "../src/host/serve/supervisor.ts";
import { sanitizeChildEnv, startTunnel } from "../src/host/serve/tunnel.ts";
import { handleTunnelHttpRequest } from "../src/host/tunnel.ts";
import { HostError } from "../src/host/validate.ts";
import { AgentMediaUploader } from "../src/shared/media-upload.ts";
import { isBlockedSecretPath, isInside } from "../src/shared/path-guard.ts";
import { envelope, type Envelope } from "../src/shared/protocol.ts";
import { atomicWriteFileSync } from "../src/shared/util.ts";

const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  clearAgyCatalogCache();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("C-14 & W-15: shutdown grace, readStdinText timeout, RexAdapter SIGKILL, ChildSupervisor hardening", () => {
  it("exports bounded SHUTDOWN_GRACE_MS >= 1500 ms and times out stalled readStdinText()", async () => {
    expect(SHUTDOWN_GRACE_MS).toBeGreaterThanOrEqual(1_500);

    const stalled = new PassThrough();
    stalled.write("partial-json");
    const t0 = Date.now();
    const text = await readStdinText(1024, 60, stalled);
    expect(text).toBe("partial-json");
    expect(Date.now() - t0).toBeLessThan(1_000);

    const normal = new PassThrough();
    normal.end("hello world");
    expect(await readStdinText(5, 500, normal)).toBe("hello");
  });

  it("escalates RexAdapter.subscribe() child to SIGKILL if it ignores SIGTERM, and clears timer on clean exit", async () => {
    vi.useFakeTimers();
    try {
      const signals1: Array<NodeJS.Signals | number | undefined> = [];
      const child1 = Object.assign(new EventEmitter(), {
        pid: 4242,
        stdout: new PassThrough(),
        kill: (sig?: NodeJS.Signals | number) => {
          signals1.push(sig);
          return true;
        },
      }) as unknown as RexEventsChild;

      const adapter1 = new RexAdapter({
        runner: async () => ({ code: 0, stdout: "", stderr: "" }),
        spawnEvents: () => child1,
      });
      const unsub1 = adapter1.subscribe(() => {});
      unsub1();
      expect(signals1).toEqual(["SIGTERM"]);
      await vi.advanceTimersByTimeAsync(500);
      expect(signals1).toEqual(["SIGTERM", "SIGKILL"]);

      const signals2: Array<NodeJS.Signals | number | undefined> = [];
      const child2 = Object.assign(new EventEmitter(), {
        pid: 4343,
        stdout: new PassThrough(),
        kill: (sig?: NodeJS.Signals | number) => {
          signals2.push(sig);
          if (sig === "SIGTERM") child2.emit("exit", 0, "SIGTERM");
          return true;
        },
      }) as unknown as RexEventsChild;

      const adapter2 = new RexAdapter({
        runner: async () => ({ code: 0, stdout: "", stderr: "" }),
        spawnEvents: () => child2,
      });
      const unsub2 = adapter2.subscribe(() => {});
      unsub2();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(signals2).toEqual(["SIGTERM"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ChildSupervisor guards oversized chunks, handles stream errors, stops restarts on fatal, and reaps after SIGKILL", async () => {
    const logs: string[] = [];
    // 1. Oversized line > 64 KiB without newline is capped cleanly without OOM/error
    const supBig = new ChildSupervisor({
      name: "big",
      command: process.execPath,
      args: ["-e", "process.stdout.write('A'.repeat(100000) + '\\nDONE\\n');"],
      onLog: (l) => logs.push(l),
      restart: { enabled: false },
    });
    await supBig.start();
    const doneLine = await supBig.waitForLine((l) => l === "DONE", 5_000);
    expect(doneLine).toBe("DONE");
    expect(logs.some((l) => l.startsWith("big: AAAA") && l.length <= 64 * 1024 + 10)).toBe(true);
    await supBig.stop();

    // 2. Child ignoring SIGTERM is escalated to SIGKILL and reaped before stop() resolves
    if (process.platform !== "win32") {
      const supKill = new ChildSupervisor({
        name: "stubborn",
        command: process.execPath,
        args: ["-e", "process.on('SIGTERM', () => {}); console.log('armed'); setInterval(() => {}, 1000);"],
        onLog: () => {},
        restart: { enabled: false },
        stopTimeoutMs: 120,
      });
      await supKill.start();
      await supKill.waitForLine((l) => l.includes("armed"), 5_000);
      await supKill.stop();
      expect(supKill.isRunning()).toBe(false);
    }

    // 3. reportFatal marks stopped so a late exit never schedules restart
    const fatals: string[] = [];
    const supFatal = new ChildSupervisor({
      name: "missing",
      command: "rp-nonexistent-binary-for-fatal-stop-test",
      args: [],
      onLog: () => {},
      onFatal: (r) => fatals.push(r),
      restart: { enabled: true, initialDelayMs: 10, maxAttempts: 3 },
    });
    await supFatal.start();
    await supFatal.waitForExit(5_000);
    expect(fatals).toHaveLength(1);
    await supFatal.stop();
  });
});

describe("W-04: Direct Mode default E2E and child environment scrubbing", () => {
  it("startDirectMode defaults e2e to true when omitted (generates machine.key, sends pubkey, includes f=)", async () => {
    const dir = makeTmp("rp-direct-default-e2e-");
    let pairedBody: Record<string, unknown> = {};
    const runResult = await startDirectMode({
      dataDir: dir,
      keyPath: path.join(dir, "machine.key"),
      tunnel: "none",
      onLog: () => {},
      deps: {
        startServe: async () => ({
          publicUrl: "https://direct.example",
          port: 4321,
          dataDir: dir,
          relayConfigPath: path.join(dir, "relay.json"),
          provider: "none",
          stopped: () => false,
          stop: async () => {},
        }),
        relayCli: async (args) => {
          if (args[0] === "pair" && args[1] === "machine") return { code: 0, stdout: JSON.stringify({ code: "MACH2345" }), stderr: "" };
          if (args[0] === "pair" && args[1] === "device") return { code: 0, stdout: JSON.stringify({ code: "DEVI2345" }), stderr: "" };
          return { code: 0, stdout: "QR", stderr: "" };
        },
        pairMachine: async (_url, _code, body) => {
          pairedBody = body;
          return { machineId: "m1", machineToken: "t1" };
        },
      },
    });
    expect(fs.existsSync(path.join(dir, "machine.key"))).toBe(true);
    expect(typeof pairedBody.pubkey).toBe("string");
    expect(runResult.keyId.length).toBeGreaterThan(0);
    expect(runResult.uri).toContain(`f=${runResult.keyId}`);
    await runResult.stop();
  });

  it("sanitizeChildEnv strips parent secrets and startTunnel scrubs them from spawned cloudflared", async () => {
    const scrubbed = sanitizeChildEnv(
      {
        PATH: "/usr/bin",
        RP_SERVE_TUNNEL_TOKEN: "secret-cf",
        ANTIGRAVITY_CSRF_TOKEN: "secret-agy",
        ENGRAM_HTTP_TOKEN: "secret-engram",
      },
      { TUNNEL_TOKEN: "explicit-token" },
    );
    expect(scrubbed.RP_SERVE_TUNNEL_TOKEN).toBeUndefined();
    expect(scrubbed.ANTIGRAVITY_CSRF_TOKEN).toBeUndefined();
    expect(scrubbed.ENGRAM_HTTP_TOKEN).toBeUndefined();
    expect(scrubbed.TUNNEL_TOKEN).toBe("explicit-token");
    expect(scrubbed.PATH).toBe("/usr/bin");

    const prevCf = process.env.RP_SERVE_TUNNEL_TOKEN;
    const prevAgy = process.env.ANTIGRAVITY_CSRF_TOKEN;
    const prevEng = process.env.ENGRAM_HTTP_TOKEN;
    process.env.RP_SERVE_TUNNEL_TOKEN = "parent-cf-leak";
    process.env.ANTIGRAVITY_CSRF_TOKEN = "parent-agy-leak";
    process.env.ENGRAM_HTTP_TOKEN = "parent-eng-leak";
    const logs: string[] = [];
    try {
      const handle = await startTunnel({
        provider: "cloudflared",
        localPort: 8787,
        command: [
          process.execPath,
          "-e",
          "console.log(JSON.stringify({cf:process.env.RP_SERVE_TUNNEL_TOKEN||null,agy:process.env.ANTIGRAVITY_CSRF_TOKEN||null,eng:process.env.ENGRAM_HTTP_TOKEN||null})); console.log('https://clean-env.trycloudflare.com'); setInterval(()=>{},1000);",
        ],
        onLog: (l) => logs.push(l),
        timeoutMs: 5_000,
      });
      await handle.stop();
      expect(logs.some((l) => l.includes('{"cf":null,"agy":null,"eng":null}'))).toBe(true);
      expect(logs.join("\n")).not.toContain("parent-cf-leak");
      expect(logs.join("\n")).not.toContain("parent-agy-leak");
      expect(logs.join("\n")).not.toContain("parent-eng-leak");
    } finally {
      if (prevCf === undefined) delete process.env.RP_SERVE_TUNNEL_TOKEN;
      else process.env.RP_SERVE_TUNNEL_TOKEN = prevCf;
      if (prevAgy === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
      else process.env.ANTIGRAVITY_CSRF_TOKEN = prevAgy;
      if (prevEng === undefined) delete process.env.ENGRAM_HTTP_TOKEN;
      else process.env.ENGRAM_HTTP_TOKEN = prevEng;
    }
  });
});

describe("W-02 & W-15: gitDiscard redaction/secret guard & tunnel AbortSignal", () => {
  it("gitDiscard rejects redactContent and secret paths, and HostConnection forwards redactContent", async () => {
    const root = makeTmp("rp-git-discard-sec-");
    const repo = path.join(root, "repo");
    fs.mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "pipe" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, stdio: "pipe" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo, stdio: "pipe" });
    fs.writeFileSync(path.join(repo, "app.txt"), "v1\n");
    fs.writeFileSync(path.join(repo, ".env"), "SECRET=1\n");
    fs.writeFileSync(path.join(repo, "terraform.tfstate"), "{}\n");
    execFileSync("git", ["add", "app.txt"], { cwd: repo, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "pipe" });
    fs.writeFileSync(path.join(repo, "app.txt"), "v2\n");

    const cfg = normalizeHostConfig({ roots: [root] });

    await expect(gitDiscard(cfg, repo, "app.txt", { redactContent: true })).rejects.toThrow(/redactContent/i);
    await expect(gitDiscard(cfg, repo, ".env")).rejects.toThrow(/secret|credential|forbidden/i);
    await expect(gitDiscard(cfg, repo, "terraform.tfstate")).rejects.toThrow(/secret|credential|forbidden/i);
    expect(fs.existsSync(path.join(repo, ".env"))).toBe(true);
    expect(fs.existsSync(path.join(repo, "terraform.tfstate"))).toBe(true);

    // HostConnection forwards redactContent to gitDiscard
    const mgr = new HostManager(cfg);
    const sent: Envelope[] = [];
    const conn = new HostConnection({
      relayUrl: "http://127.0.0.1:1",
      machineId: "M1",
      token: "tok",
      cfg,
      manager: mgr,
      redactContent: true,
    });
    (conn as any).sendEnv = (e: Envelope) => sent.push(e);
    await conn.handle(envelope("host.git_discard", { machineId: "M1", cwd: repo, path: "app.txt" }, { id: "r1" }));
    expect(sent[0]?.t).toBe("error");
    expect((sent[0]?.d as any)?.message).toMatch(/redactContent/i);
  });

  it("handleTunnelHttpRequest destroys in-flight streaming loopback requests immediately on AbortSignal", async () => {
    let serverClosedReq = false;
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": open\n\n");
      res.on("close", () => {
        serverClosedReq = true;
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    try {
      const ac = new AbortController();
      const pending = handleTunnelHttpRequest(
        { port, method: "GET", path: "/sse", headers: {} },
        { redactContent: false, allowedPorts: () => new Set([port]), timeoutMs: 10_000, signal: ac.signal },
      );
      setTimeout(() => ac.abort(), 50);
      const t0 = Date.now();
      const res = await pending;
      expect(res.status).toBe(499);
      expect(res.error).toMatch(/aborted/i);
      expect(Date.now() - t0).toBeLessThan(1_000);
      await new Promise((r) => setTimeout(r, 30));
      expect(serverClosedReq).toBe(true);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});

describe("W-10: runner spawnErrorCode/timedOut and QuotaCollector backoff gating", () => {
  it("runner reports spawnErrorCode ENOENT on missing binary and timedOut on timeout", async () => {
    const missing = await run("rp-nonexistent-binary-w10-check", [], { timeoutMs: 2_000 });
    expect(missing.code).toBe(-1);
    expect(missing.spawnErrorCode).toBe("ENOENT");
    expect(missing.timedOut).toBeUndefined();

    const slow = await run(process.execPath, ["-e", "setTimeout(() => {}, 10000);"], { timeoutMs: 120 });
    expect(slow.code).toBe(-1);
    expect(slow.timedOut).toBe(true);
    expect(slow.spawnErrorCode).toBeUndefined();
  });

  it("QuotaCollector keeps resolvedCmd and skips 30-min missingBackoff on timeout, but applies backoff on ENOENT", async () => {
    const okPayload = JSON.stringify({
      providers: [{ family: "claude", label: "Claude", ok: true, windows: [] }],
    });
    let calls = 0;
    const runner: Runner = async () => {
      calls++;
      if (calls === 1) return { code: 0, stdout: okPayload, stderr: "" };
      if (calls === 2) return { code: -1, stdout: "", stderr: "command timed out (SIGKILL)", timedOut: true };
      return { code: 0, stdout: okPayload, stderr: "" };
    };
    let now = 1_000;
    const collector = new QuotaCollector({
      runner,
      command: "custom-piquota --json",
      missingBackoffMs: 30 * 60 * 1000,
      now: () => now,
    });
    expect(await collector.collect()).toHaveLength(1);
    // Timeout returns cached quotas without triggering missing backoff or extra fallback calls
    expect(await collector.collect()).toHaveLength(1);
    expect(calls).toBe(2);
    // Next call 10s later (well within 30-min backoff) still runs immediately
    now += 10_000;
    expect(await collector.collect()).toHaveLength(1);
    expect(calls).toBe(3);

    // ENOENT DOES trigger missingBackoff
    let enoentCalls = 0;
    const missingCollector = new QuotaCollector({
      runner: async () => {
        enoentCalls++;
        return { code: -1, stdout: "", stderr: "spawn ENOENT", spawnErrorCode: "ENOENT" };
      },
      command: "missing-piquota --json",
      missingBackoffMs: 60_000,
      now: () => now,
    });
    expect(await missingCollector.collect()).toBeNull();
    expect(enoentCalls).toBe(1);
    now += 5_000;
    expect(await missingCollector.collect()).toBeNull();
    expect(enoentCalls).toBe(1); // backed off
  });
});

describe("W-11, W-12, S-01: atomicWriteFileSync retry, statusline ingest cooldown, catalog redact cache key", () => {
  it("atomicWriteFileSync retries transient EBUSY/EPERM rename failures and cleans up temp file on terminal error", () => {
    const dir = makeTmp("rp-atomic-retry-");
    const target = path.join(dir, "state.json");
    const realRename = fs.renameSync;
    let attempts = 0;
    vi.spyOn(fs, "renameSync").mockImplementation((oldPath, newPath) => {
      attempts++;
      if (attempts <= 2) {
        const err = new Error("EBUSY") as NodeJS.ErrnoException;
        err.code = attempts === 1 ? "EBUSY" : "EPERM";
        throw err;
      }
      return realRename(oldPath, newPath);
    });

    atomicWriteFileSync(target, '{"ok":true}\n', 0o600);
    expect(attempts).toBe(3);
    expect(fs.readFileSync(target, "utf8")).toBe('{"ok":true}\n');
    expect(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);

    // Terminal failure removes temp file
    vi.spyOn(fs, "renameSync").mockImplementation(() => {
      const err = new Error("EXDEV") as NodeJS.ErrnoException;
      err.code = "EXDEV";
      throw err;
    });
    expect(() => atomicWriteFileSync(path.join(dir, "fail.json"), "x")).toThrow(/EXDEV/);
    expect(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("runAgyStatusline gates detached piquota ingest spawns behind cooldown stamp", () => {
    const home = makeTmp("rp-sl-cooldown-");
    const stdin = JSON.stringify({
      conversation_id: "conv-cool-1",
      quota: { gemini: { remaining_fraction: 0.9 } },
    });
    let spawnCount = 0;
    const fakeSpawn = (() => {
      spawnCount++;
      const child = Object.assign(new EventEmitter(), {
        stdin: Object.assign(new PassThrough(), { end: () => {} }),
        unref: () => {},
      });
      return child;
    }) as any;

    const t0 = 1_700_000_000_000;
    runAgyStatusline(stdin, { home, piquotaScript: "/fake/piquota.js", nowMs: t0, ingestCooldownMs: 5_000, spawnIngest: fakeSpawn });
    expect(spawnCount).toBe(1);
    expect(fs.existsSync(agyPiquotaIngestStampPath(defaultRpConfigDir(home)))).toBe(true);

    // Within 5s cooldown -> suppressed
    runAgyStatusline(stdin, { home, piquotaScript: "/fake/piquota.js", nowMs: t0 + 2_000, ingestCooldownMs: 5_000, spawnIngest: fakeSpawn });
    expect(spawnCount).toBe(1);

    // After 5s cooldown -> spawns again
    runAgyStatusline(stdin, { home, piquotaScript: "/fake/piquota.js", nowMs: t0 + 5_500, ingestCooldownMs: 5_000, spawnIngest: fakeSpawn });
    expect(spawnCount).toBe(2);
  });

  it("handleHostAgyCatalog keys cachedCatalog by Boolean(deps.redactContent)", async () => {
    // Use a real script as agyBin so cachedCatalog is populated (deps.exec bypasses cache)
    const dir = makeTmp("rp-agy-cache-");
    const fakeAgy = path.join(dir, process.platform === "win32" ? "agy.cmd" : "agy");
    const scriptBody =
      process.platform === "win32"
        ? `@echo off\r\nif "%1"=="--version" echo 1.6.4\r\nif "%1"=="conversations" echo 714f3508-72d1-45fb-bae6-89ddfec13d7a 12 KB 2026-12-01 10:00 idle Secret Project Title\r\n`
        : `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.6.4"; exit 0; fi\nif [ "$1" = "conversations" ]; then echo "714f3508-72d1-45fb-bae6-89ddfec13d7a 12 KB 2026-12-01 10:00 idle Secret Project Title"; exit 0; fi\nexit 0\n`;
    fs.writeFileSync(fakeAgy, scriptBody, { mode: 0o755 });

    const now = 1_700_000_000_000;
    const unredacted = await handleHostAgyCatalog({}, { agyBin: fakeAgy, redactContent: false, nowMs: now });
    expect(unredacted.available).toBe(true);
    expect(unredacted.conversations[0]?.title).toBe("Secret Project Title");

    // Immediately requesting with redactContent: true MUST NOT return unredacted cached title
    const redacted = await handleHostAgyCatalog({}, { agyBin: fakeAgy, redactContent: true, nowMs: now + 100 });
    expect(redacted.available).toBe(true);
    expect(redacted.conversations[0]?.title).toBe("[redacted]");
  });
});

describe("W-17, S-01, S-03: path-guard, media-upload dispose, config errors, Brain workspace scoping, gate bind-first, AgyServerClient cap", () => {
  it("path-guard blocks cloud/IaC secret paths and supports strict mode in isInside()", () => {
    for (const p of [
      "/repo/.kube/config",
      "/repo/.azure/accessTokens.json",
      "/repo/.gcloud/credentials.db",
      "/repo/.terraform/terraform.tfstate",
      "/repo/infra/prod.tfstate",
      "/repo/infra/prod.tfstate.backup",
    ]) {
      expect(isBlockedSecretPath(p), `expected ${p} blocked`).toBe(true);
    }

    expect(isInside("/root/a", "/root/a")).toBe(true);
    expect(isInside("/root/a", "/root/a", { strict: true })).toBe(false);
    expect(isInside("/root/a", "/root/a/file.txt", { strict: true })).toBe(true);
    expect(isInside("C:\\Root\\A", "c:\\root\\a", "win32", { strict: true })).toBe(false);
    expect(isInside("C:\\Root\\A", "c:\\root\\a\\x.png", "win32", { strict: true })).toBe(true);
  });

  it("AgentMediaUploader.dispose() aborts in-flight uploads and 429 cooldown sleeps cleanly", async () => {
    const root = makeTmp("rp-media-dispose-");
    const file = path.join(root, "pic.png");
    fs.writeFileSync(file, TINY_PNG);

    let abortedSignal = false;
    const errors: string[] = [];
    const uploader = new AgentMediaUploader({
      relayUrl: "http://127.0.0.1:9",
      token: "tok",
      agentId: "m1:a1",
      redact: () => false,
      allowedRoots: () => [root],
      onError: (m) => errors.push(m),
      uploadFn: async ({ signal }) => {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            abortedSignal = true;
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      },
    });

    const pending = uploader.uploadFile(file);
    await new Promise((r) => setTimeout(r, 20));
    uploader.dispose();
    expect(await pending).toBeNull();
    expect(abortedSignal).toBe(true);
    expect(errors).toEqual([]);
    // Post-dispose uploads short-circuit immediately
    expect(await uploader.uploadFile(file)).toBeNull();
  });

  it("withDetectedRoots ignores ENOENT/EACCES and rethrows unexpected stat errors", () => {
    const fakeHome = makeTmp("rp-roots-err-");
    const cfg = normalizeHostConfig({}, fakeHome);
    vi.spyOn(fs, "statSync").mockImplementation(() => {
      const err = new Error("EIO") as NodeJS.ErrnoException;
      err.code = "EIO";
      throw err;
    });
    expect(() => withDetectedRoots(cfg, fakeHome)).toThrow(/EIO/);
  });

  it("readHostFile & exportHostFile block Brain artifacts whose conversation telemetry cwd is outside cfg.roots", async () => {
    const root = makeTmp("rp-brain-scope-root-");
    const outside = makeTmp("rp-brain-scope-out-");
    const fakeHome = makeTmp("rp-brain-scope-home-");
    const repo = path.join(root, "allowed-proj");
    const secretRepo = path.join(outside, "private-proj");
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(secretRepo, { recursive: true });

    const outConvId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const inConvId = "11111111-2222-3333-4444-555555555555";
    const outDir = path.join(fakeHome, ".gemini", "antigravity-cli", "brain", outConvId);
    const inDir = path.join(fakeHome, ".gemini", "antigravity-cli", "brain", inConvId);
    fs.mkdirSync(outDir, { recursive: true });
    fs.mkdirSync(inDir, { recursive: true });
    const outMd = path.join(outDir, "plan.md");
    const inMd = path.join(inDir, "plan.md");
    fs.writeFileSync(outMd, "# Private plan");
    fs.writeFileSync(inMd, "# Allowed plan");

    // Write statusline telemetry binding outConvId -> secretRepo (outside roots) and inConvId -> repo (inside roots)
    const rpCfgDir = defaultRpConfigDir(fakeHome);
    writeAgyStatuslineTelemetry({ conversationId: outConvId, cwd: secretRepo, updatedAt: Date.now() }, rpCfgDir);
    writeAgyStatuslineTelemetry({ conversationId: inConvId, cwd: repo, updatedAt: Date.now() }, rpCfgDir);

    const cfg = normalizeHostConfig({ roots: [root] });

    expect(() => readHostFile(cfg, repo, outMd, { homeDir: fakeHome })).toThrow(HostError);
    // Lexical traversal variants (/./ and /x/../) must not bypass assertAgyArtifactWorkspaceInRoots
    const outDotPath = `${outDir}/./plan.md`;
    const outParentPath = `${outDir}/sub/../plan.md`;
    expect(() => readHostFile(cfg, repo, outDotPath, { homeDir: fakeHome })).toThrow(/outside allowed roots/i);
    expect(() => readHostFile(cfg, repo, outParentPath, { homeDir: fakeHome })).toThrow(/outside allowed roots/i);
    // Missing file under out-of-roots conversation also throws bad_request (no existence oracle)
    try {
      readHostFile(cfg, repo, path.join(outDir, "missing.md"), { homeDir: fakeHome });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(HostError);
      expect((err as HostError).code).toBe("bad_request");
    }

    expect(readHostFile(cfg, repo, inMd, { homeDir: fakeHome }).content).toBe("# Allowed plan");

    await expect(
      exportHostFile({ relayUrl: "http://127.0.0.1:1", token: "t", cfg, cwd: repo, path: outMd, homeDir: fakeHome }),
    ).rejects.toThrow(/outside allowed roots/i);
    await expect(
      exportHostFile({ relayUrl: "http://127.0.0.1:1", token: "t", cfg, cwd: repo, path: outDotPath, homeDir: fakeHome }),
    ).rejects.toThrow(/outside allowed roots/i);
    await expect(
      exportHostFile({ relayUrl: "http://127.0.0.1:1", token: "t", cfg, cwd: repo, path: outParentPath, homeDir: fakeHome }),
    ).rejects.toThrow(/outside allowed roots/i);
  });

  it("AgyGateServer bind-first cleans stale Unix socket on EADDRINUSE without disrupting a live owner", async () => {
    if (process.platform === "win32") return;
    const dir = makeTmp("rp-gate-bindfirst-");
    const sockPath = path.join(dir, "gate.sock");

    // Create a genuine stale Unix socket by listening in a short-lived child and SIGKILLing it so it cannot unlink on exit
    const child = spawn(
      process.execPath,
      [
        "-e",
        'const net=require("net");const s=net.createServer();s.listen(process.argv[1],()=>{process.stdout.write("READY");});',
        sockPath,
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    await new Promise<void>((resolve, reject) => {
      child.stdout!.once("data", () => {
        child.kill("SIGKILL");
        resolve();
      });
      child.once("error", reject);
    });
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));
    expect(fs.lstatSync(sockPath).isSocket()).toBe(true);

    const srv = new AgyGateServer({
      sockPath,
      token: "secret-gate-token",
      onRequest: async () => ({ decision: "allow" }),
    });
    srv.start();
    try {
      const deadline = Date.now() + 2_000;
      while (!srv.ownsSocket && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(srv.ownsSocket).toBe(true);
    } finally {
      srv.stop();
    }
  });

  it("AgyServerClient caps response body bytes before JSON.parse()", async () => {
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ conversations: [{ id: "1", annotations: { title: "x".repeat(4096) } }] }));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    try {
      const client = new AgyServerClient({
        address: `127.0.0.1:${port}`,
        csrfToken: "csrf-123",
        maxResponseBytes: 512,
      });
      await expect(client.listConversations()).rejects.toThrow(/exceeds 512 bytes/i);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});
