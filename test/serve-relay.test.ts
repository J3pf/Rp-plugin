import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildRelayConfig,
  pickFreePort,
  resolveRelayCommand,
  startRelayProcess,
  waitForHealth,
} from "../src/host/serve/relay.ts";

const dirs: string[] = [];
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "rpserve-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** Fake relay: reads `--config <path>` and answers /healthz on the configured port. */
const FAKE_RELAY = `
const fs = require("node:fs");
const http = require("node:http");
const i = process.argv.indexOf("--config");
const cfg = JSON.parse(fs.readFileSync(process.argv[i + 1], "utf8"));
if (cfg.profile !== "single-host") { console.error("wrong profile"); process.exit(9); }
const server = http.createServer((req, res) => {
  if (req.url === "/healthz") { res.writeHead(200, {"content-type": "application/json"}); res.end('{"ok":true}'); return; }
  res.writeHead(404); res.end();
});
server.listen(cfg.listen.port, cfg.listen.host, () => console.log("listening " + cfg.listen.port));
setInterval(() => {}, 1000);
`;

describe("relay config for the embedded single-host profile", () => {
  it("writes a single-host config with backup disabled and the tunnel URL as publicUrl", () => {
    const cfg = buildRelayConfig({ publicUrl: "https://x.trycloudflare.com", port: 4321, dataDir: "/tmp/rp" });
    expect(cfg.profile).toBe("single-host");
    expect(cfg.listen).toEqual({ host: "127.0.0.1", port: 4321 });
    expect(cfg.publicUrl).toBe("https://x.trycloudflare.com");
    expect(cfg.dataDir).toBe("/tmp/rp");
    expect(cfg.backup).toEqual({ enabled: false, intervalMinutes: 1440, keepDays: 1 });

    const lanCfg = buildRelayConfig({ publicUrl: "http://192.168.1.42:4321", port: 4321, host: "0.0.0.0", dataDir: "/tmp/rp" });
    expect(lanCfg.listen).toEqual({ host: "0.0.0.0", port: 4321 });
    expect(lanCfg.publicUrl).toBe("http://192.168.1.42:4321");
    expect(lanCfg.tls).toBeUndefined();

    const lanTlsCfg = buildRelayConfig({
      publicUrl: "https://192.168.1.42:4321",
      port: 4321,
      host: "0.0.0.0",
      tls: { cert: "/etc/rp/lan.crt", key: "/etc/rp/lan.key" },
      dataDir: "/tmp/rp",
    });
    expect(lanTlsCfg.tls).toEqual({ cert: "/etc/rp/lan.crt", key: "/etc/rp/lan.key" });
  });

  it("picks a free port on 0.0.0.0 for LAN mode", async () => {
    const port = await pickFreePort("0.0.0.0");
    expect(port).toBeGreaterThan(0);
  });

  it("picks a free loopback port and reuses preferredPort when available", async () => {
    const port = await pickFreePort();
    expect(port).toBeGreaterThan(0);
    const reused = await pickFreePort("127.0.0.1", port);
    expect(reused).toBe(port);

    // If preferredPort is occupied, pickFreePort falls back unless strictPort is set (JD-S6).
    const blocker = net.createServer();
    await new Promise<void>((r) => blocker.listen(port, "127.0.0.1", r));
    try {
      const fallback = await pickFreePort("127.0.0.1", port);
      expect(fallback).toBeGreaterThan(0);
      expect(fallback).not.toBe(port);

      await expect(pickFreePort("127.0.0.1", port, { strictPort: true })).rejects.toThrow(
        new RegExp(`port ${port}.*already in use`, "i"),
      );
    } finally {
      await new Promise<void>((r) => blocker.close(() => r()));
    }
  });

  it("resolves the relay command from an explicit path, the config, or the PATH default", () => {
    const script = path.join(tmp(), "dist", "cli", "index.js");
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(script, "// fake");
    expect(resolveRelayCommand({ relayPath: script }, process.execPath)).toEqual([process.execPath, script]);
    expect(resolveRelayCommand({ relayCommand: "node /x/cli.js" }, process.execPath)).toEqual(["node", "/x/cli.js"]);
    expect(resolveRelayCommand({ relayCommand: 'my-relay --flag "a b"' }, process.execPath)).toEqual(["my-relay", "--flag", "a b"]);
    expect(resolveRelayCommand({}, process.execPath)).toEqual(["rp-relay"]);
  });
});

describe("relay readiness", () => {
  it("resolves once /healthz answers and rejects after the timeout", async () => {
    const server = http.createServer((req, res) => {
      if (req.url === "/healthz") {
        res.writeHead(200);
        res.end("{}");
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    await expect(waitForHealth({ url: `http://127.0.0.1:${port}/healthz`, timeoutMs: 2_000 })).resolves.toBeUndefined();
    await new Promise<void>((r) => server.close(() => r()));

    await expect(waitForHealth({ url: `http://127.0.0.1:${port}/healthz`, timeoutMs: 300, intervalMs: 50 })).rejects.toThrow(
      /relay did not become healthy/,
    );
  });
});

describe("startRelayProcess", () => {
  it("spawns the relay with --config, waits for health and stops it", async () => {
    const dir = tmp();
    const port = await pickFreePort();
    const configPath = path.join(dir, "relay.json");
    fs.writeFileSync(configPath, JSON.stringify(buildRelayConfig({ publicUrl: "http://127.0.0.1:1", port, dataDir: dir })));
    const lines: string[] = [];

    const relay = await startRelayProcess({
      command: [process.execPath, "-e", FAKE_RELAY],
      configPath,
      healthUrl: `http://127.0.0.1:${port}/healthz`,
      onLog: (l) => lines.push(l),
      timeoutMs: 10_000,
    });

    expect(relay.port).toBe(port);
    expect(relay.stopped()).toBe(false);
    expect(lines.some((l) => l.includes(`listening ${port}`))).toBe(true);
    await relay.stop();
    expect(relay.stopped()).toBe(true);
  });

  it("fails with an accurate GitHub Releases / --relay-path hint when the relay command is missing", async () => {
    const dir = tmp();
    const configPath = path.join(dir, "relay.json");
    fs.writeFileSync(configPath, JSON.stringify(buildRelayConfig({ publicUrl: "http://127.0.0.1:1", port: 1, dataDir: dir })));

    let errMsg = "";
    try {
      await startRelayProcess({
        command: ["rp-relay-definitely-missing"],
        configPath,
        healthUrl: "http://127.0.0.1:1/healthz",
        onLog: () => {},
        timeoutMs: 2_000,
      });
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
    }
    expect(errMsg).toContain("https://github.com/J3pf/Rp-relay/releases");
    expect(errMsg).toContain("--relay-path");
    expect(errMsg).toContain("RP_RELAY_PATH");
    expect(errMsg).not.toContain("npm i -g @j3pf/rp-relay");
  });

  it("fails with the relay output when it never becomes healthy", async () => {
    const dir = tmp();
    const configPath = path.join(dir, "relay.json");
    fs.writeFileSync(configPath, JSON.stringify(buildRelayConfig({ publicUrl: "http://127.0.0.1:1", port: 1, dataDir: dir })));

    await expect(
      startRelayProcess({
        command: [process.execPath, "-e", "console.error('boom: cannot open database'); setInterval(() => {}, 1000);"],
        configPath,
        healthUrl: `http://127.0.0.1:${await pickFreePort()}/healthz`,
        onLog: () => {},
        timeoutMs: 600,
      }),
    ).rejects.toThrow(/boom: cannot open database/);
  });
});
