import { execFileSync } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeHostConfig, removeRoot } from "../src/host/config.ts";
import { HostConnection } from "../src/host/connection.ts";
import { main } from "../src/host/main.ts";
import { HostManager, buildLauncherArgs, buildLauncherCommand } from "../src/host/manager.ts";
import { run, type Runner } from "../src/host/runner.ts";
import { startServe } from "../src/host/serve/index.ts";
import { waitForHealth } from "../src/host/serve/relay.ts";
import { ChildSupervisor } from "../src/host/serve/supervisor.ts";
import { sanitizeChildEnv, startTunnel } from "../src/host/serve/tunnel.ts";
import { inspectService, installService, schtasksXml, systemdUnit } from "../src/host/service.ts";
import { TMUX_CAPTURE_MAX_BUFFER, snapshotHostTerminal, type ResolvedTerminalPane } from "../src/host/terminal.ts";
import { handleTunnelHttpRequest } from "../src/host/tunnel.ts";
import { HostError, isExternalCliLauncher, resolveWithinRoots } from "../src/host/validate.ts";
import { envelope } from "../src/shared/protocol.ts";
import { FakeRelay, waitUntil } from "./helpers.ts";

const tempDirs: string[] = [];
function mkTmp(prefix = "rp-forja-t2-3-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const envBackup = { ...process.env };
const origExitCode = process.exitCode;

afterEach(() => {
  vi.restoreAllMocks();
  for (const k of Object.keys(process.env)) {
    if (!(k in envBackup)) delete process.env[k];
  }
  Object.assign(process.env, envBackup);
  process.exitCode = origExitCode;
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("S7: Host Core Security & WS RPC Lifecycle", () => {
  it("resolveWithinRoots rejects UNC paths before calling realpathNative", () => {
    const root = mkTmp("rp-unc-");
    const cfg = normalizeHostConfig({ roots: [root] });
    const spyNative = vi.spyOn(fs.realpathSync, "native");
    const spyRealpath = vi.spyOn(fs, "realpathSync");

    for (const unc of ["\\\\fileserver\\share", "//fileserver/share", "\\\\10.0.0.1\\c$"]) {
      let caught: unknown;
      try {
        resolveWithinRoots(cfg, unc, "win32");
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(HostError);
      expect((caught as HostError).code).toBe("bad_request");
    }

    expect(spyNative).not.toHaveBeenCalled();
    expect(spyRealpath).not.toHaveBeenCalled();
  });

  it("isExternalCliLauncher includes opencode alongside claude, codex, and agy", () => {
    expect(isExternalCliLauncher(["opencode"])).toBe(true);
    expect(isExternalCliLauncher(["/usr/local/bin/opencode", "--model", "x"])).toBe(true);
    expect(isExternalCliLauncher(["opencode.exe"])).toBe(true);
    expect(isExternalCliLauncher(["OPENCODE.CMD"])).toBe(true);
    expect(isExternalCliLauncher(["claude"])).toBe(true);
    expect(isExternalCliLauncher(["codex"])).toBe(true);
    expect(isExternalCliLauncher(["agy"])).toBe(true);
    expect(isExternalCliLauncher(["pi"])).toBe(false);
    expect(isExternalCliLauncher(["gentle-shell"])).toBe(false);
  });

  it("sanitizeChildEnv scrubs TUNNEL_TOKEN from baseEnv unless explicitly re-injected via extra", () => {
    const scrubbed = sanitizeChildEnv({
      PATH: "/usr/bin",
      TUNNEL_TOKEN: "leaked-tunnel-token",
      RP_SERVE_TUNNEL_TOKEN: "leaked-rp-token",
    });
    expect(scrubbed.TUNNEL_TOKEN).toBeUndefined();
    expect(scrubbed.RP_SERVE_TUNNEL_TOKEN).toBeUndefined();
    expect(scrubbed.PATH).toBe("/usr/bin");

    const injected = sanitizeChildEnv(
      { TUNNEL_TOKEN: "leaked-tunnel-token" },
      { TUNNEL_TOKEN: "named-token" },
    );
    expect(injected.TUNNEL_TOKEN).toBe("named-token");
  });

  it("HostConnection.start() is idempotent and does not open duplicate sockets", async () => {
    const relay = new FakeRelay();
    await relay.start();
    const root = mkTmp("rp-hc-idem-");
    const cfg = normalizeHostConfig({ roots: [root], quotaEnabled: false });
    const manager = new HostManager(cfg, {
      run: async () => ({ code: 127, stdout: "", stderr: "missing" }),
      storeFile: path.join(root, "spawns.json"),
    });
    const hc = new HostConnection({
      relayUrl: relay.url,
      machineId: "M-IDEM",
      token: "tok",
      cfg,
      manager,
      backoff: () => 50,
    });
    try {
      hc.start();
      hc.start();
      hc.start();
      await waitUntil(() => relay.of("host.hello").length === 1, 3_000, "host.hello");
      await new Promise((r) => setTimeout(r, 150));
      expect(relay.conns).toHaveLength(1);
    } finally {
      hc.stop();
      await relay.stop();
    }
  });

  it("HostConnection binds RPCs to originating ws, drains rpcQueue on close, and drops stale replies on reconnect", async () => {
    const relay = new FakeRelay();
    await relay.start();
    const root = mkTmp("rp-hc-ws-");
    const cfg = normalizeHostConfig({ roots: [root], quotaEnabled: false });

    let releaseFirstRpc!: () => void;
    const firstRpcStarted = new Promise<void>((resolve) => {
      releaseFirstRpc = resolve;
    });
    let unblockFirstRpc!: () => void;
    const firstRpcGate = new Promise<void>((resolve) => {
      unblockFirstRpc = resolve;
    });
    let exportCalls = 0;

    const manager = new HostManager(cfg, {
      run: async () => ({ code: 127, stdout: "", stderr: "missing" }),
      storeFile: path.join(root, "spawns.json"),
    });
    const hc = new HostConnection({
      relayUrl: relay.url,
      machineId: "M-WS",
      token: "tok",
      cfg,
      manager,
      backoff: () => 40,
      maxConcurrentRpcs: 1,
      maxQueuedRpcs: 4,
      fileExporter: async () => {
        exportCalls++;
        if (exportCalls === 1) {
          releaseFirstRpc();
          await firstRpcGate;
        }
        return {
          blobId: `blob-${exportCalls}`,
          name: "a.txt",
          mime: "text/plain",
          size: 1,
          sha256: "0".repeat(64),
          url: "/v1/blobs/b",
        };
      },
    });

    try {
      hc.start();
      await waitUntil(() => relay.of("host.hello").length === 1, 3_000, "first hello");
      const ws1 = relay.conns[0]!.ws;

      // Send 1 in-flight RPC + 2 queued RPCs on ws1
      ws1.send(JSON.stringify(envelope("host.file_export", { machineId: "M-WS", cwd: root, path: "a.txt" }, { id: "rpc-1" })));
      await firstRpcStarted;
      ws1.send(JSON.stringify(envelope("host.file_export", { machineId: "M-WS", cwd: root, path: "a.txt" }, { id: "rpc-2" })));
      ws1.send(JSON.stringify(envelope("host.file_export", { machineId: "M-WS", cwd: root, path: "a.txt" }, { id: "rpc-3" })));
      await new Promise((r) => setTimeout(r, 40));

      // Drop ws1 and wait for reconnect on ws2
      ws1.close(1012, "restart");
      await waitUntil(() => relay.of("host.hello").length >= 2, 3_000, "second hello");
      const ws2 = relay.conns[1]!.ws;
      const beforeRelease = relay.all.length;

      // Release ws1's in-flight RPC after ws2 is already connected
      unblockFirstRpc();
      await new Promise((r) => setTimeout(r, 100));

      // Neither rpc-1 (stale in-flight) nor rpc-2/rpc-3 (drained queued) may leak replies onto ws2
      const leaked = relay.all.slice(beforeRelease).filter((e) => e.re === "rpc-1" || e.re === "rpc-2" || e.re === "rpc-3");
      expect(leaked).toEqual([]);
      // Queued RPCs from ws1 must NOT have executed fileExporter after ws1 closed
      expect(exportCalls).toBe(1);

      // New RPC on ws2 works normally and slots were not leaked
      ws2.send(JSON.stringify(envelope("host.file_export", { machineId: "M-WS", cwd: root, path: "a.txt" }, { id: "rpc-ws2" })));
      const reply2 = await waitUntil(
        () => relay.all.find((e) => e.re === "rpc-ws2"),
        3_000,
        "ws2 reply",
      );
      expect(reply2.t).toBe("host.file_export.result");
      expect(exportCalls).toBe(2);
    } finally {
      unblockFirstRpc?.();
      hc.stop();
      await relay.stop();
    }
  });

  it("HostConnection terminates orphan socket if stopped while connect() is awaiting", async () => {
    const relay = new FakeRelay();
    await relay.start();
    const root = mkTmp("rp-hc-stoprace-");
    const cfg = normalizeHostConfig({ roots: [root], quotaEnabled: false });
    const manager = new HostManager(cfg, {
      run: async () => ({ code: 127, stdout: "", stderr: "missing" }),
      storeFile: path.join(root, "spawns.json"),
    });
    const hc = new HostConnection({
      relayUrl: relay.url,
      machineId: "M-RACE",
      token: "tok",
      cfg,
      manager,
    });
    try {
      hc.start();
      hc.stop();
      await new Promise((r) => setTimeout(r, 150));
      expect(relay.of("host.hello")).toHaveLength(0);
      expect((hc as any).ws).toBeNull();
    } finally {
      hc.stop();
      await relay.stop();
    }
  });

  it("hardens quoteCliDir (PowerShell meta chars & trailing backslash), buildLauncherArgs (sessionId), quoteSystemd (single quotes), and validateLanHost (backslash)", async () => {
    // quoteCliDir via buildLauncherCommand on win32
    for (const badDir of [
      "C:\\work\\O'Brien",
      "C:\\work\\app(1)",
      "C:\\work\\{test}",
      "C:\\work\\trailing\\",
    ]) {
      expect(
        () => buildLauncherCommand("agy", { addDirs: [badDir], platform: "win32" }),
        `expected win32 quoteCliDir to reject ${badDir}`,
      ).toThrow(HostError);
    }

    // buildLauncherArgs validates sessionId internally
    expect(() => buildLauncherArgs("pi", { sessionId: "-evil-flag" })).toThrow(HostError);
    expect(() => buildLauncherArgs("pi", { sessionId: "../escape" })).toThrow(HostError);
    expect(() => buildLauncherArgs("pi", { sessionId: "abc;whoami" })).toThrow(HostError);
    expect(buildLauncherArgs("pi", { sessionId: "valid_session-1" })).toEqual(["pi", "--session", "valid_session-1"]);
    // opencode is an external CLI so --session is not appended
    expect(buildLauncherArgs("opencode", { sessionId: "valid_session-1" })).toEqual(["opencode"]);

    // quoteSystemd wraps paths containing single quotes
    const unit = systemdUnit({
      nodePath: "/home/O'Brien/bin/node",
      scriptPath: "/opt/rp/bin/rp-host.mjs",
      platform: "linux",
      envPath: "/usr/bin",
    });
    expect(unit).toContain('ExecStart="/home/O\'Brien/bin/node" /opt/rp/bin/rp-host.mjs run');

    // validateLanHost rejects backslashes
    await expect(
      startTunnel({
        provider: "lan",
        localPort: 8787,
        lanHost: "192.168.1.10\\evil",
        onLog: () => {},
      }),
    ).rejects.toThrow(/invalid LAN host/i);
  });
});

describe("S8: Direct Mode Supervisor, Tunnel, Terminal & Windows Service", () => {
  it("installService on win32 ends existing task before running it, and inspectService defaults Unknown status to running=false", async () => {
    const home = mkTmp("rp-win-svc-");
    const nodePath = path.join(home, "node.exe");
    const scriptPath = path.join(home, "rp-host.mjs");
    fs.writeFileSync(nodePath, "node");
    fs.writeFileSync(scriptPath, "script");

    const calls: Array<{ cmd: string; args: string[] }> = [];
    const installRunner: Runner = async (cmd, args) => {
      calls.push({ cmd, args });
      // Even if /End returns non-zero (not running), /Run still proceeds
      if (cmd === "schtasks" && args[0] === "/End") return { code: 1, stdout: "", stderr: "not running" };
      return { code: 0, stdout: "", stderr: "" };
    };
    await installService({ nodePath, scriptPath, platform: "win32", home }, installRunner);
    expect(calls.map((c) => c.args[0])).toEqual(["/Create", "/End", "/Run"]);
    expect(calls[1]!.args).toEqual(["/End", "/TN", "rp-host"]);
    expect(calls[2]!.args).toEqual(["/Run", "/TN", "rp-host"]);

    const xml = schtasksXml({ nodePath, scriptPath, platform: "win32", home });
    const inspectRunner: Runner = async (cmd, args) => {
      if (cmd === "schtasks" && args.includes("/XML")) return { code: 0, stdout: xml, stderr: "" };
      if (cmd === "powershell") return { code: 1, stdout: "", stderr: "unavailable" };
      if (cmd === "schtasks" && args.includes("/V")) return { code: 0, stdout: "TaskName: \\rp-host\nStatut: Inconnu\n", stderr: "" };
      return { code: 1, stdout: "", stderr: "" };
    };
    const inspection = await inspectService({ nodePath, scriptPath, platform: "win32", home }, inspectRunner);
    expect(inspection.running).toBe(false);
    expect(inspection.details?.taskState).toBe("Unknown");
  });

  it("ChildSupervisor.isStopped() stays false during restart backoff and reportFatal() is idempotent/guarded after stop()", async () => {
    const dir = mkTmp("rp-sup-backoff-");
    const countFile = path.join(dir, "count.txt");
    const script = `
      const fs = require("node:fs");
      const f = ${JSON.stringify(countFile)};
      const n = fs.existsSync(f) ? Number(fs.readFileSync(f, "utf8")) + 1 : 1;
      fs.writeFileSync(f, String(n));
      if (n === 1) { console.log("run1"); process.exit(1); }
      console.log("run2");
      setInterval(() => {}, 1000);
    `;
    const fatals: string[] = [];
    const sup = new ChildSupervisor({
      name: "backoff-test",
      command: process.execPath,
      args: ["-e", script],
      onLog: () => {},
      onFatal: (r) => fatals.push(r),
      restart: { enabled: true, initialDelayMs: 300, maxDelayMs: 300, maxAttempts: 3 },
    });
    try {
      await sup.start();
      await sup.waitForLine((l) => l === "run1", 3_000);
      // Wait for first process to exit and enter 300ms backoff window
      await waitUntil(() => !sup.isRunning(), 3_000, "child exited for backoff");
      expect(sup.isRunning()).toBe(false);
      expect(sup.isStopped()).toBe(false);

      await sup.waitForLine((l) => l === "run2", 5_000);
      expect(sup.isRunning()).toBe(true);
      expect(sup.isStopped()).toBe(false);
    } finally {
      await sup.stop();
    }
    expect(sup.isStopped()).toBe(true);
    expect(fatals).toEqual([]);

    // Guard reportFatal after stop()
    const lateFatals: string[] = [];
    const sup2 = new ChildSupervisor({
      name: "guarded",
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000);"],
      onLog: () => {},
      onFatal: (r) => lateFatals.push(r),
      restart: { enabled: false },
    });
    await sup2.start();
    await sup2.stop();
    (sup2 as any).reportFatal("late-error");
    expect(lateFatals).toEqual([]);

    // Terminal exit with restart disabled sets isStopped() = true
    const sup3 = new ChildSupervisor({
      name: "oneshot",
      command: process.execPath,
      args: ["-e", "process.exit(0);"],
      onLog: () => {},
      restart: { enabled: false },
    });
    await sup3.start();
    await sup3.waitForExit(3_000);
    expect(sup3.isStopped()).toBe(true);
  });

  it("startServe defers onUrlChange until relay reload succeeds and derives healthHost from custom non-wildcard host", async () => {
    const dataDir = mkTmp("rp-serve-s8-");
    const triggerFail = path.join(dataDir, "trigger-fail");

    // 1. Relay reload fails on second URL -> onUrlChange MUST NOT fire
    const failOnSecondRelay = path.join(dataDir, "fail-relay.cjs");
    fs.writeFileSync(
      failOnSecondRelay,
      `
const fs = require("node:fs");
const http = require("node:http");
const i = process.argv.indexOf("--config");
const cfg = JSON.parse(fs.readFileSync(process.argv[i + 1], "utf8"));
if (cfg.publicUrl.includes("second-fail")) {
  console.error("reload-boom");
  process.exit(1);
}
const srv = http.createServer((req, res) => {
  if (req.url === "/healthz") { res.writeHead(200); res.end("{}"); return; }
  res.writeHead(404); res.end();
});
srv.listen(cfg.listen.port, cfg.listen.host, () => console.log("ready"));
setInterval(() => {}, 1000);
`,
    );

    const tunnelCmd = [
      process.execPath,
      "-e",
      `const fs = require("node:fs");
       let sent = false;
       console.error("|  https://first-ok.trycloudflare.com  |");
       setInterval(() => {
         if (!sent && fs.existsSync(${JSON.stringify(triggerFail)})) {
           sent = true;
           console.error("|  https://second-fail.trycloudflare.com  |");
         }
       }, 20);`,
    ];

    const urlChanges: string[] = [];
    const fatals: string[] = [];
    const serve1 = await startServe({
      tunnel: "cloudflared",
      relayPath: failOnSecondRelay,
      dataDir,
      onLog: () => {},
      onUrlChange: (u) => urlChanges.push(u),
      onFatal: (r) => fatals.push(r),
      tunnelCommand: tunnelCmd,
      healthTimeoutMs: 2_000,
    });
    try {
      fs.writeFileSync(triggerFail, "go");
      await waitUntil(() => fatals.length > 0, 10_000, "fatal from failed reload");
      expect(urlChanges).toEqual([]);
    } finally {
      await serve1.stop();
    }

    // 2. Custom non-wildcard host (127.0.0.2 on Linux) derives healthHost from listenHost
    if (process.platform === "linux") {
      const dataDir2 = mkTmp("rp-serve-host-");
      const customHostRelay = path.join(dataDir2, "custom-host-relay.cjs");
      fs.writeFileSync(
        customHostRelay,
        `
const fs = require("node:fs");
const http = require("node:http");
const i = process.argv.indexOf("--config");
const cfg = JSON.parse(fs.readFileSync(process.argv[i + 1], "utf8"));
const srv = http.createServer((req, res) => {
  if (req.url === "/healthz") { res.writeHead(200); res.end(cfg.listen.host); return; }
  res.writeHead(404); res.end();
});
srv.listen(cfg.listen.port, cfg.listen.host, () => console.log("listening:" + cfg.listen.host));
setInterval(() => {}, 1000);
`,
      );
      const serve2 = await startServe({
        tunnel: "none",
        host: "127.0.0.2",
        relayPath: customHostRelay,
        dataDir: dataDir2,
        onLog: () => {},
        healthTimeoutMs: 5_000,
      });
      try {
        expect(serve2.listenHost).toBe("127.0.0.2");
        const cfg2 = JSON.parse(fs.readFileSync(serve2.relayConfigPath, "utf8"));
        expect(cfg2.listen.host).toBe("127.0.0.2");
      } finally {
        await serve2.stop();
      }
    }
  });

  it("probePinnedHttpsHealth passes agent: false to https.get", async () => {
    const dir = mkTmp("rp-tls-probe-");
    const certPath = path.join(dir, "srv.crt");
    const keyPath = path.join(dir, "srv.key");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-days",
        "1",
        "-nodes",
        "-subj",
        "/CN=127.0.0.1",
      ],
      { stdio: "ignore" },
    );
    const srv = https.createServer(
      { cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) },
      (_req, res) => {
        res.writeHead(200);
        res.end("{}");
      },
    );
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as AddressInfo).port;
    const getSpy = vi.spyOn(https, "get");
    try {
      await waitForHealth({
        url: `https://127.0.0.1:${port}/healthz`,
        tlsCertPath: certPath,
        timeoutMs: 3_000,
      });
      expect(getSpy).toHaveBeenCalled();
      const optsArg = getSpy.mock.calls[0]![1] as https.RequestOptions;
      expect(optsArg.agent).toBe(false);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it("handleTunnelHttpRequest fails fast on premature upstream close instead of waiting for timeout", async () => {
    // Raw TCP server sends HTTP/1.1 chunked response headers + partial chunk then cleanly FIN-closes without final 0-chunk
    const srv = net.createServer((socket) => {
      socket.once("data", () => {
        socket.write("HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n");
        setTimeout(() => socket.end(), 20);
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as AddressInfo).port;
    try {
      const t0 = Date.now();
      const res = await handleTunnelHttpRequest(
        { port, method: "GET", path: "/truncated", headers: {} },
        { redactContent: false, allowedPorts: () => new Set([port]), timeoutMs: 10_000 },
      );
      const elapsed = Date.now() - t0;
      expect(res.status).toBe(502);
      expect(res.error).toMatch(/prematurely|reset|closed|aborted/i);
      expect(elapsed).toBeLessThan(2_000);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it("runner.run() supports AbortSignal (killing child promptly) and tailscale providers forward timeoutMs and signal", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const resPre = await run(process.execPath, ["-e", "setTimeout(() => {}, 10000);"], {
      signal: preAborted.signal,
    });
    expect(resPre.code).toBe(-1);

    const ac = new AbortController();
    const t0 = Date.now();
    setTimeout(() => ac.abort(), 60);
    const resAbort = await run(process.execPath, ["-e", "setTimeout(() => {}, 10000);"], {
      timeoutMs: 10_000,
      signal: ac.signal,
    });
    const elapsed = Date.now() - t0;
    expect(resAbort.code).toBe(-1);
    expect(elapsed).toBeLessThan(2_000);

    // tailscale & tailscale-serve forward timeoutMs and signal to runner
    const seenOpts: Array<{ cmd: string; args: string[]; opts?: { timeoutMs?: number; signal?: AbortSignal } }> = [];
    const tsAc = new AbortController();
    const handle1 = await startTunnel({
      provider: "tailscale",
      localPort: 4321,
      timeoutMs: 12_345,
      signal: tsAc.signal,
      onLog: () => {},
      run: async (cmd, args, opts) => {
        seenOpts.push({ cmd, args, opts });
        if (args[0] === "status") return { code: 0, stdout: '{"Self":{"DNSName":"box.ts.net."}}', stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    await handle1.stop();

    const handle2 = await startTunnel({
      provider: "tailscale-serve",
      localPort: 4321,
      timeoutMs: 23_456,
      signal: tsAc.signal,
      onLog: () => {},
      run: async (cmd, args, opts) => {
        seenOpts.push({ cmd, args, opts });
        if (args[0] === "status") return { code: 0, stdout: '{"Self":{"DNSName":"box.ts.net."}}', stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    await handle2.stop();

    const funnelEnable = seenOpts.find((c) => c.args[0] === "funnel" && c.args[1] === "--bg");
    const serveEnable = seenOpts.find((c) => c.args[0] === "serve" && c.args[1] === "--bg");
    expect(funnelEnable?.opts).toEqual({ timeoutMs: 12_345, signal: tsAc.signal });
    expect(serveEnable?.opts).toEqual({ timeoutMs: 23_456, signal: tsAc.signal });
  });

  it("terminal.ts keeps UTF-8 multi-byte tail within 32 KiB without U+FFFD, raises tmux maxBuffer to 2 MiB, and guards non-finite lines", async () => {
    expect(TMUX_CAPTURE_MAX_BUFFER).toBe(2 * 1024 * 1024);
    // 4-byte emoji repeated with 1-byte suffix so (buf.length - 32768) lands on byte 1 (a continuation byte) of an emoji
    const multiByteRaw = `${"🔥".repeat(9_000)}Z`;
    const capturedLines: Array<number | undefined> = [];
    const pane: ResolvedTerminalPane = {
      paneId: "pane-utf8",
      adapter: {
        name: "herdr",
        capturePane: async (_id, lines) => {
          capturedLines.push(lines);
          return multiByteRaw;
        },
        sendText: async () => true,
        sendKeys: async () => true,
      },
    };
    const deps = {
      redactContent: false,
      resolvePane: () => pane,
    };

    const snap = await snapshotHostTerminal({ paneId: "pane-utf8", lines: Number.NaN }, deps);
    expect(snap.ok).toBe(true);
    expect(snap.truncated).toBe(true);
    expect(Buffer.byteLength(snap.content, "utf8")).toBeLessThanOrEqual(32 * 1024);
    expect(snap.content).not.toContain("\uFFFD");
    expect(capturedLines[0]).toBe(120);

    await snapshotHostTerminal({ paneId: "pane-utf8", lines: Number.POSITIVE_INFINITY }, deps);
    expect(capturedLines[1]).toBe(120);
  });

  it("config.ts removeRoot matches via realpath/win32 case-insensitive, normalizeHostConfig trims/lowercases serve.tunnel, and main.ts surfaces doctor JSON fields, hostCfgError, and agy-statusline in HELP", async () => {
    // 1. normalizeHostConfig trims & lowercases serve.tunnel
    const norm = normalizeHostConfig({ serve: { tunnel: "  Tailscale-Serve  " } });
    expect(norm.serve.tunnel).toBe("tailscale-serve");

    // 2. removeRoot matches via realpath (symlink) and win32 case-insensitive fallback
    const base = mkTmp("rp-rmroot-");
    const realDir = path.join(base, "real-proj");
    const linkDir = path.join(base, "link-proj");
    const hostJson = path.join(base, "host.json");
    fs.mkdirSync(realDir);
    if (process.platform !== "win32") {
      fs.symlinkSync(realDir, linkDir);
      fs.writeFileSync(hostJson, JSON.stringify({ roots: [realDir] }));
      expect(removeRoot(hostJson, linkDir, base)).toEqual([]);
    }

    const winHostJson = path.join(base, "host-win.json");
    fs.writeFileSync(winHostJson, JSON.stringify({ roots: [path.join(base, "MyProjects")] }));
    expect(removeRoot(winHostJson, path.join(base, "myprojects"), base, "win32")).toEqual([]);

    // 3. main.ts HELP mentions agy-statusline
    const helpLogs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((m) => helpLogs.push(String(m)));
    await main(["--help"]);
    expect(helpLogs.join("\n")).toContain("agy-statusline");

    // 4. main.ts roots list and status surface hostCfgError on malformed host.json
    const cfgDir = mkTmp("rp-cli-err-");
    process.env.XDG_CONFIG_HOME = cfgDir;
    process.env.APPDATA = cfgDir;
    process.env.RP_CONFIG = path.join(cfgDir, "rp", "config.json");
    fs.mkdirSync(path.join(cfgDir, "rp"), { recursive: true });
    fs.writeFileSync(path.join(cfgDir, "rp", "host.json"), "{ invalid json");

    const errLogs: string[] = [];
    const outLogs: string[] = [];
    vi.spyOn(console, "error").mockImplementation((m) => errLogs.push(String(m)));
    vi.spyOn(console, "log").mockImplementation((m) => outLogs.push(String(m)));

    await main(["roots", "list"]);
    expect(errLogs.join("\n")).toMatch(/malformed host\.json/i);

    errLogs.length = 0;
    outLogs.length = 0;
    await main(["status"]);
    expect(errLogs.join("\n")).toMatch(/malformed host\.json/i);
    const statusJson = JSON.parse(outLogs.at(-1)!);
    expect(statusJson.hostConfigError).toMatch(/malformed host\.json/i);

    // 5. main.ts doctor --json includes roots, missingRoots, and problems
    outLogs.length = 0;
    fs.writeFileSync(path.join(cfgDir, "rp", "host.json"), JSON.stringify({ roots: [path.join(cfgDir, "does-not-exist")] }));
    await main(["doctor", "--json"]);
    const docJson = JSON.parse(outLogs.at(-1)!);
    expect(docJson.roots).toEqual([path.join(cfgDir, "does-not-exist")]);
    expect(docJson.missingRoots).toBe(true);
    expect(Array.isArray(docJson.problems)).toBe(true);
    expect(docJson.problems.length).toBeGreaterThan(0);
  });
});
