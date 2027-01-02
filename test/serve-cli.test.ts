import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/host/main.ts";
import { resolveServeSettings, startServe } from "../src/host/serve/index.ts";

const dirs: string[] = [];
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "rpservemain-"));
  dirs.push(d);
  return d;
}

const backup = { ...process.env };
beforeEach(() => {
  for (const k of Object.keys(process.env)) if (k.startsWith("RP_SERVE_")) delete process.env[k];
});
afterEach(() => {
  Object.assign(process.env, backup);
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** Fake relay: answers /healthz on the port taken from the config file passed with --config (HTTP or HTTPS when cfg.tls is set). */
const FAKE_RELAY = `
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const i = process.argv.indexOf("--config");
const cfg = JSON.parse(fs.readFileSync(process.argv[i + 1], "utf8"));
const handler = (req, res) => {
  if (req.url === "/healthz") { res.writeHead(200); res.end("{}"); return; }
  res.writeHead(404); res.end();
};
const server = cfg.tls
  ? https.createServer({ cert: fs.readFileSync(cfg.tls.cert), key: fs.readFileSync(cfg.tls.key) }, handler)
  : http.createServer(handler);
server.listen(cfg.listen.port, cfg.listen.host, () => console.log("ready"));
setInterval(() => {}, 1000);
`;
/** Writes a fake relay module and returns its path, used through serve.relayPath. */
function fakeRelay(dir: string, source = FAKE_RELAY): string {
  const file = path.join(dir, "fake-relay.cjs");
  fs.writeFileSync(file, source);
  return file;
}
/** Check whether a child PID is still alive (works on POSIX and Windows). */
function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/** Fake tunnel binary: records its PID, prints a banner, and records a clean SIGTERM shutdown on POSIX. */
const fakeTunnel = (marker: string, pidFile?: string): string[] => [
  process.execPath,
  "-e",
  `${pidFile ? `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));` : ""}
   process.on('SIGTERM', () => { require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'bye'); process.exit(0); });
   console.error('|  https://fake-direct.trycloudflare.com  |');
   setInterval(() => {}, 1000);`,
];

describe("resolveServeSettings", () => {
  it("defaults to cloudflared, the rp-relay command and a data dir under the RP config dir", () => {
    const settings = resolveServeSettings({ serve: {} }, { XDG_CONFIG_HOME: "/tmp/xdg" } as NodeJS.ProcessEnv, "linux");
    expect(settings.tunnel).toBe("cloudflared");
    expect(settings.relayCommand).toBeNull();
    expect(settings.dataDir).toBe("/tmp/xdg/rp/direct");

    const winSettings = resolveServeSettings(
      { serve: {} },
      { APPDATA: "C:\\Users\\runneradmin\\AppData\\Roaming" } as NodeJS.ProcessEnv,
      "win32",
    );
    expect(winSettings.dataDir).toBe("C:\\Users\\runneradmin\\AppData\\Roaming\\rp\\direct");
  });

  it("lets the environment override tunnel, relay command and data dir", () => {
    const settings = resolveServeSettings(
      { serve: { tunnel: "cloudflared", relayCommand: "rp-relay", dataDir: "/from/config" } },
      {
        RP_SERVE_TUNNEL: "none",
        RP_SERVE_RELAY_COMMAND: "node /opt/rp/cli.js",
        RP_SERVE_DATA_DIR: "/from/env",
      } as NodeJS.ProcessEnv,
      "linux",
    );
    expect(settings.tunnel).toBe("none");
    expect(settings.relayCommand).toBe("node /opt/rp/cli.js");
    expect(settings.dataDir).toBe("/from/env");
  });

  it("accepts tailscale-serve, lan, cloudflare-named, and their env overrides in resolveServeSettings", () => {
    const settings = resolveServeSettings(
      { serve: { tunnel: "tailscale-serve" } },
      { RP_RELAY_PATH: "/opt/rp-relay/dist/cli/index.js" } as NodeJS.ProcessEnv,
      "linux",
    );
    expect(settings.tunnel).toBe("tailscale-serve");
    expect(settings.relayPath).toBe("/opt/rp-relay/dist/cli/index.js");

    const lanSettings = resolveServeSettings(
      { serve: { tunnel: "lan", lanHost: "192.168.1.10" } },
      { RP_SERVE_LAN_HOST: "192.168.1.99" } as NodeJS.ProcessEnv,
      "linux",
    );
    expect(lanSettings.tunnel).toBe("lan");
    expect(lanSettings.lanHost).toBe("192.168.1.99");

    const namedSettings = resolveServeSettings(
      { serve: { tunnel: "cloudflare-named", tunnelToken: "from-cfg", publicUrl: "https://cfg.example.com" } },
      { RP_SERVE_TUNNEL_TOKEN: "from-env", RP_SERVE_PUBLIC_URL: "https://env.example.com" } as NodeJS.ProcessEnv,
      "linux",
    );
    expect(namedSettings.tunnel).toBe("cloudflare-named");
    expect(namedSettings.tunnelToken).toBe("from-env");
    expect(namedSettings.publicUrl).toBe("https://env.example.com");
  });

  it("rejects an unknown tunnel provider instead of silently going direct", () => {
    expect(() => resolveServeSettings({ serve: {} }, { RP_SERVE_TUNNEL: "ngrok" } as NodeJS.ProcessEnv, "linux")).toThrow(
      /unknown serve.tunnel "ngrok"/,
    );
  });

  it("validates TLS cert/key as a pair and resolves env/config overrides (JD-02)", () => {
    expect(() =>
      resolveServeSettings({ serve: { tunnel: "lan", tlsCert: "/tmp/a.crt" } }, {} as NodeJS.ProcessEnv, "linux"),
    ).toThrow(/requires both --tls-cert and --tls-key/);
    expect(() =>
      resolveServeSettings({ serve: { tunnel: "lan" } }, { RP_SERVE_TLS_KEY: "/tmp/a.key" } as NodeJS.ProcessEnv, "linux"),
    ).toThrow(/requires both --tls-cert and --tls-key/);

    const resolved = resolveServeSettings(
      { serve: { tunnel: "lan", tlsCert: "/cfg/a.crt", tlsKey: "/cfg/a.key" } },
      { RP_SERVE_TLS_CERT: "/env/b.crt", RP_SERVE_TLS_KEY: "/env/b.key" } as NodeJS.ProcessEnv,
      "linux",
    );
    expect(resolved.tlsCert).toBe(path.resolve("/env/b.crt"));
    expect(resolved.tlsKey).toBe(path.resolve("/env/b.key"));
  });
});

describe("startServe", () => {
  it("starts tunnel first, wires its URL into the relay config, and waits for health", async () => {
    const dataDir = tmp();
    const lines: string[] = [];
    const tunnelMarker = path.join(dataDir, "tunnel.stopped");
    const tunnelPidFile = path.join(dataDir, "tunnel.pid");
    const serve = await startServe({
      tunnel: "cloudflared",
      relayPath: fakeRelay(dataDir),
      dataDir,
      onLog: (l) => lines.push(l),
      tunnelCommand: fakeTunnel(tunnelMarker, tunnelPidFile),
      healthTimeoutMs: 10_000,
    });

    expect(serve.publicUrl).toBe("https://fake-direct.trycloudflare.com");
    const cfg = JSON.parse(fs.readFileSync(path.join(dataDir, "relay.json"), "utf8"));
    expect(cfg.publicUrl).toBe("https://fake-direct.trycloudflare.com");
    expect(cfg.listen.port).toBe(serve.port);
    if (process.platform !== "win32") {
      expect(fs.statSync(path.join(dataDir, "relay.json")).mode & 0o777).toBe(0o600);
    }

    const tunnelPid = Number(fs.readFileSync(tunnelPidFile, "utf8").trim());
    await serve.stop();
    expect(serve.stopped()).toBe(true);
    await vi.waitFor(() => expect(isPidAlive(tunnelPid)).toBe(false), { timeout: 5_000 });
    if (process.platform !== "win32") {
      expect(fs.readFileSync(tunnelMarker, "utf8")).toBe("bye");
    }
  });

  it("uses the loopback URL when the tunnel is disabled", async () => {
    const dataDir = tmp();
    const serve = await startServe({
      tunnel: "none",
      relayPath: fakeRelay(dataDir),
      dataDir,
      onLog: () => {},
      healthTimeoutMs: 10_000,
    });
    expect(serve.publicUrl).toBe(`http://127.0.0.1:${serve.port}`);
    await serve.stop();
  });

  it("binds relay.json on 0.0.0.0 and advertises http://<lan-ip>:<port> in lan mode", async () => {
    const dataDir = tmp();
    const serve = await startServe({
      tunnel: "lan",
      lanHost: "192.168.1.77",
      relayPath: fakeRelay(dataDir),
      dataDir,
      onLog: () => {},
      healthTimeoutMs: 10_000,
    });
    try {
      expect(serve.publicUrl).toBe(`http://192.168.1.77:${serve.port}`);
      expect(serve.listenHost).toBe("0.0.0.0");
      const cfg = JSON.parse(fs.readFileSync(path.join(dataDir, "relay.json"), "utf8"));
      expect(cfg.listen).toEqual({ host: "0.0.0.0", port: serve.port });
      expect(cfg.publicUrl).toBe(`http://192.168.1.77:${serve.port}`);
      expect(cfg.tls).toBeUndefined();
    } finally {
      await serve.stop();
    }
  });

  it("writes tls { cert, key } to relay.json and advertises https://<lan-ip>:<port> in lan TLS mode (JD-02)", async () => {
    const dataDir = tmp();
    const certPath = path.join(dataDir, "lan.crt");
    const keyPath = path.join(dataDir, "lan.key");
    execFileSync("openssl", [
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
      "/CN=192.168.1.77",
    ], { stdio: "ignore" });

    const serve = await startServe({
      tunnel: "lan",
      lanHost: "192.168.1.77",
      tlsCert: certPath,
      tlsKey: keyPath,
      relayPath: fakeRelay(dataDir),
      dataDir,
      onLog: () => {},
      healthTimeoutMs: 10_000,
    });
    try {
      expect(serve.publicUrl).toBe(`https://192.168.1.77:${serve.port}`);
      expect(serve.tls).toBe(true);
      const cfg = JSON.parse(fs.readFileSync(path.join(dataDir, "relay.json"), "utf8"));
      expect(cfg.publicUrl).toBe(`https://192.168.1.77:${serve.port}`);
      expect(cfg.tls).toEqual({ cert: certPath, key: keyPath });
    } finally {
      await serve.stop();
    }
  });

  it("fails fast instead of falling back to an ephemeral port when cloudflare-named preferredPort is busy (JD-S6)", async () => {
    const dataDir = tmp();
    const blocker = net.createServer();
    await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", r));
    const busyPort = (blocker.address() as net.AddressInfo).port;
    try {
      await expect(
        startServe({
          tunnel: "cloudflare-named",
          tunnelToken: "secret-tok",
          publicUrl: "https://rp.custom.example",
          preferredPort: busyPort,
          relayPath: fakeRelay(dataDir),
          dataDir,
          onLog: () => {},
          healthTimeoutMs: 5_000,
        }),
      ).rejects.toThrow(new RegExp(`port ${busyPort}.*already in use`, "i"));
    } finally {
      await new Promise<void>((r) => blocker.close(() => r()));
    }
  });

  it("boots cloudflare-named with TUNNEL_TOKEN in env and writes stable publicUrl to relay.json", async () => {
    const dataDir = tmp();
    const secret = "named-secret-token-123";
    const envDump = path.join(dataDir, "tunnel-env.json");
    const fakeNamedTunnel = [
      process.execPath,
      "-e",
      `require('node:fs').writeFileSync(${JSON.stringify(envDump)}, JSON.stringify({ argv: process.argv.slice(2), hasToken: process.env.TUNNEL_TOKEN === ${JSON.stringify(secret)} }));
       console.error('INF Registered tunnel connection connIndex=0');
       setInterval(() => {}, 1000);`,
    ];
    const logs: string[] = [];
    const serve = await startServe({
      tunnel: "cloudflare-named",
      tunnelToken: secret,
      publicUrl: "https://rp.custom.example",
      relayPath: fakeRelay(dataDir),
      dataDir,
      onLog: (l) => logs.push(l),
      tunnelCommand: fakeNamedTunnel,
      healthTimeoutMs: 10_000,
    });
    try {
      expect(serve.publicUrl).toBe("https://rp.custom.example");
      const cfg = JSON.parse(fs.readFileSync(path.join(dataDir, "relay.json"), "utf8"));
      expect(cfg.publicUrl).toBe("https://rp.custom.example");
      expect(cfg.listen.host).toBe("127.0.0.1");
      const dumped = JSON.parse(fs.readFileSync(envDump, "utf8"));
      expect(dumped.hasToken).toBe(true);
      expect(JSON.stringify(dumped.argv)).not.toContain(secret);
      expect(logs.join("\n")).not.toContain(secret);
    } finally {
      await serve.stop();
    }
  });

  it("stops the tunnel when the relay never becomes healthy, leaving no orphan process", async () => {
    const dataDir = tmp();
    const marker = path.join(dataDir, "tunnel.stopped");
    const tunnelPidFile = path.join(dataDir, "tunnel.pid");
    await expect(
      startServe({
        tunnel: "cloudflared",
        relayPath: fakeRelay(dataDir, "console.error('boom: cannot open database'); setInterval(() => {}, 1000);"),
        dataDir,
        onLog: () => {},
        tunnelCommand: fakeTunnel(marker, tunnelPidFile),
        healthTimeoutMs: 600,
      }),
    ).rejects.toThrow(/boom: cannot open database/);
    const tunnelPid = Number(fs.readFileSync(tunnelPidFile, "utf8").trim());
    await vi.waitFor(() => expect(isPidAlive(tunnelPid)).toBe(false), { timeout: 5_000 });
    if (process.platform !== "win32") {
      expect(fs.readFileSync(marker, "utf8")).toBe("bye");
    }
  });

  it("JD-04: queues concurrent onUrlChange mid-reload and never transiently reports stopped() === true", async () => {
    const dataDir = tmp();
    const step1 = path.join(dataDir, "emit-url-2");
    const step2 = path.join(dataDir, "emit-url-3");
    const secondStarting = path.join(dataDir, "relay-2.starting");
    const tunnelStopped = path.join(dataDir, "tunnel.stopped");
    const tunnelPidFile = path.join(dataDir, "tunnel.pid");

    const reloadRelay = `
const fs = require("node:fs");
const http = require("node:http");
const i = process.argv.indexOf("--config");
const cfg = JSON.parse(fs.readFileSync(process.argv[i + 1], "utf8"));
const isSecond = cfg.publicUrl === "https://second-url.trycloudflare.com";
process.on("SIGTERM", () => {
  process.exit(0);
});
const boot = () => {
  const server = http.createServer((req, res) => {
    if (req.url === "/healthz") { res.writeHead(200); res.end("{}"); return; }
    if (req.url === "/url") { res.writeHead(200); res.end(cfg.publicUrl); return; }
    res.writeHead(404); res.end();
  });
  server.listen(cfg.listen.port, cfg.listen.host, () => console.log("ready:" + cfg.publicUrl));
};
if (isSecond) {
  fs.writeFileSync(${JSON.stringify(secondStarting)}, String(process.pid));
  setTimeout(boot, 350);
} else {
  boot();
}
setInterval(() => {}, 1000);
`;

    const rotatingTunnel = [
      process.execPath,
      "-e",
      `const fs = require("node:fs");
       fs.writeFileSync(${JSON.stringify(tunnelPidFile)}, String(process.pid));
       let emitted2 = false, emitted3 = false;
       process.on("SIGTERM", () => { fs.writeFileSync(${JSON.stringify(tunnelStopped)}, "bye"); process.exit(0); });
       console.error("|  https://first-url.trycloudflare.com  |");
       setInterval(() => {
         if (!emitted2 && fs.existsSync(${JSON.stringify(step1)})) {
           emitted2 = true;
           console.error("|  https://second-url.trycloudflare.com  |");
         }
         if (!emitted3 && fs.existsSync(${JSON.stringify(step2)})) {
           emitted3 = true;
           console.error("|  https://third-url.trycloudflare.com  |");
         }
       }, 20);`,
    ];

    const seenUrls: string[] = [];
    const fatalSpy = vi.fn();
    const serve = await startServe({
      tunnel: "cloudflared",
      relayPath: fakeRelay(dataDir, reloadRelay),
      dataDir,
      onLog: () => {},
      onUrlChange: (u) => seenUrls.push(u),
      onFatal: fatalSpy,
      tunnelCommand: rotatingTunnel,
      healthTimeoutMs: 10_000,
    });

    let sawStoppedTrue = false;
    const poller = setInterval(() => {
      if (serve.stopped()) sawStoppedTrue = true;
    }, 10);

    try {
      expect(await (await fetch(`http://127.0.0.1:${serve.port}/url`)).text()).toBe("https://first-url.trycloudflare.com");

      // Trigger first URL rotation -> stops relay #1, starts slow relay #2.
      fs.writeFileSync(step1, "go");
      await vi.waitFor(() => expect(fs.existsSync(secondStarting)).toBe(true), { timeout: 5_000 });

      // Right now relay #1 is stopped and relay #2 is still starting (currentRelay === null).
      // stopped() MUST remain false, and emitting a second URL change mid-reload MUST NOT be dropped.
      expect(serve.stopped()).toBe(false);
      fs.writeFileSync(step2, "go");

      await vi.waitFor(
        async () => {
          const res = await fetch(`http://127.0.0.1:${serve.port}/url`);
          expect(await res.text()).toBe("https://third-url.trycloudflare.com");
          expect(seenUrls).toEqual([
            "https://second-url.trycloudflare.com",
            "https://third-url.trycloudflare.com",
          ]);
        },
        { timeout: 10_000, interval: 50 },
      );

      expect(sawStoppedTrue).toBe(false);
      expect(JSON.parse(fs.readFileSync(path.join(dataDir, "relay.json"), "utf8")).publicUrl).toBe(
        "https://third-url.trycloudflare.com",
      );
      expect(fatalSpy).not.toHaveBeenCalled();
    } finally {
      clearInterval(poller);
      await serve.stop();
    }
    const tunnelPid = Number(fs.readFileSync(tunnelPidFile, "utf8").trim());
    expect(serve.stopped()).toBe(true);
    await vi.waitFor(() => expect(isPidAlive(tunnelPid)).toBe(false), { timeout: 5_000 });
    if (process.platform !== "win32") {
      expect(fs.readFileSync(tunnelStopped, "utf8")).toBe("bye");
    }
  });

  it("JD-04: stop() aborts a stalled live relay reload immediately instead of waiting for healthTimeoutMs", async () => {
    const dataDir = tmp();
    const trigger = path.join(dataDir, "trigger-stall");
    const reloadStarted = path.join(dataDir, "reload.started");
    const reloadStopped = path.join(dataDir, "reload.stopped");
    const tunnelStopped = path.join(dataDir, "tunnel.stopped");
    const tunnelPidFile = path.join(dataDir, "tunnel.pid");

    const stallingRelay = `
const fs = require("node:fs");
const http = require("node:http");
const i = process.argv.indexOf("--config");
const cfg = JSON.parse(fs.readFileSync(process.argv[i + 1], "utf8"));
const isFirst = cfg.publicUrl === "https://first-stall.trycloudflare.com";
process.on("SIGTERM", () => {
  if (!isFirst) fs.writeFileSync(${JSON.stringify(reloadStopped)}, "aborted");
  process.exit(0);
});
if (isFirst) {
  const server = http.createServer((req, res) => {
    if (req.url === "/healthz") { res.writeHead(200); res.end("{}"); return; }
    res.writeHead(404); res.end();
  });
  server.listen(cfg.listen.port, cfg.listen.host, () => console.log("ready"));
} else {
  fs.writeFileSync(${JSON.stringify(reloadStarted)}, String(process.pid));
}
setInterval(() => {}, 1000);
`;

    const stallingTunnel = [
      process.execPath,
      "-e",
      `const fs = require("node:fs");
       fs.writeFileSync(${JSON.stringify(tunnelPidFile)}, String(process.pid));
       let emitted = false;
       process.on("SIGTERM", () => { fs.writeFileSync(${JSON.stringify(tunnelStopped)}, "bye"); process.exit(0); });
       console.error("|  https://first-stall.trycloudflare.com  |");
       setInterval(() => {
         if (!emitted && fs.existsSync(${JSON.stringify(trigger)})) {
           emitted = true;
           console.error("|  https://second-stall.trycloudflare.com  |");
         }
       }, 20);`,
    ];

    const fatalSpy = vi.fn();
    const serve = await startServe({
      tunnel: "cloudflared",
      relayPath: fakeRelay(dataDir, stallingRelay),
      dataDir,
      onLog: () => {},
      onFatal: fatalSpy,
      tunnelCommand: stallingTunnel,
      healthTimeoutMs: 20_000,
    });

    fs.writeFileSync(trigger, "go");
    await vi.waitFor(() => expect(fs.existsSync(reloadStarted)).toBe(true), { timeout: 5_000 });
    const reloadPid = Number(fs.readFileSync(reloadStarted, "utf8").trim());
    const tunnelPid = Number(fs.readFileSync(tunnelPidFile, "utf8").trim());
    expect(serve.stopped()).toBe(false);

    const t0 = Date.now();
    await serve.stop();
    const elapsedMs = Date.now() - t0;

    expect(elapsedMs).toBeLessThan(5_000);
    expect(serve.stopped()).toBe(true);
    await vi.waitFor(() => expect(isPidAlive(reloadPid)).toBe(false), { timeout: 5_000 });
    await vi.waitFor(() => expect(isPidAlive(tunnelPid)).toBe(false), { timeout: 5_000 });
    if (process.platform !== "win32") {
      expect(fs.readFileSync(reloadStopped, "utf8")).toBe("aborted");
      expect(fs.readFileSync(tunnelStopped, "utf8")).toBe("bye");
    }
    expect(fatalSpy).not.toHaveBeenCalled();
  });
});

describe("rp-host serve CLI", () => {
  it("prints the public URL as JSON and stops the stack on the stop signal", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const stop = vi.fn(async () => {});
    const dataDir = tmp();
    await main(["serve", "--data-dir", dataDir, "--tunnel", "none"], {
      startServe: async (o) => {
        expect(o.tunnel).toBe("none");
        expect(o.dataDir).toBe(dataDir);
        return {
          publicUrl: "https://fake.example",
          port: 4321,
          dataDir,
          relayConfigPath: "",
          provider: "none" as const,
          stopped: () => true,
          stop,
        };
      },
      waitForStop: async () => {},
    });

    const ready = JSON.parse(String(log.mock.calls[0]![0]));
    expect(ready).toMatchObject({ publicUrl: "https://fake.example", port: 4321, dataDir });
    expect(stop).toHaveBeenCalledOnce();
  });

  it("rejects an unknown --tunnel value with the accepted list", async () => {
    await expect(main(["serve", "--tunnel", "ngrok"], { startServe: vi.fn(), waitForStop: async () => {} })).rejects.toThrow(
      /cloudflared, cloudflare-named, tailscale, tailscale-serve, lan, none/,
    );
  });

  it("forwards --host, --tunnel-token, and --public-url to startServe without printing the token", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const dataDir = tmp();
    const secret = "super-secret-cf-token";
    const startMock = vi.fn(async () => ({
      publicUrl: "https://rp.custom.example",
      port: 4567,
      dataDir,
      relayConfigPath: "",
      provider: "cloudflare-named" as const,
      stopped: () => true,
      stop: async () => {},
    }));
    await main(
      [
        "serve",
        "--data-dir",
        dataDir,
        "--tunnel",
        "cloudflare-named",
        "--tunnel-token",
        secret,
        "--public-url",
        "https://rp.custom.example",
        "--host",
        "192.168.1.50",
      ],
      {
        startServe: startMock as never,
        waitForStop: async () => {},
      },
    );
    expect(startMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tunnel: "cloudflare-named",
        tunnelToken: secret,
        publicUrl: "https://rp.custom.example",
        lanHost: "192.168.1.50",
      }),
    );
    const printed = log.mock.calls.map((c) => String(c[0])).join("\n");
    expect(printed).not.toContain(secret);
    expect(printed).toContain("https://rp.custom.example");
  });

  it("forwards --port to startServe as preferredPort", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const dataDir = tmp();
    const startMock = vi.fn(async () => ({
      publicUrl: "http://127.0.0.1:4567",
      port: 4567,
      dataDir,
      relayConfigPath: "",
      provider: "none" as const,
      stopped: () => true,
      stop: async () => {},
    }));
    await main(["serve", "--data-dir", dataDir, "--tunnel", "none", "--port", "4567"], {
      startServe: startMock as never,
      waitForStop: async () => {},
    });
    expect(startMock).toHaveBeenCalledWith(expect.objectContaining({ preferredPort: 4567, strictPort: true }));
  });

  it("allows CLI --tunnel to override an invalid RP_SERVE_TUNNEL env value (JD-S8)", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    process.env.RP_SERVE_TUNNEL = "bogus-invalid-provider";
    const dataDir = tmp();
    const startMock = vi.fn(async () => ({
      publicUrl: "http://127.0.0.1:4567",
      port: 4567,
      dataDir,
      relayConfigPath: "",
      provider: "none" as const,
      stopped: () => true,
      stop: async () => {},
    }));
    await main(["serve", "--data-dir", dataDir, "--tunnel", "none"], {
      startServe: startMock as never,
      waitForStop: async () => {},
    });
    expect(startMock).toHaveBeenCalledWith(expect.objectContaining({ tunnel: "none" }));
  });

  it("forwards --tls-cert and --tls-key on rp-host serve --tunnel lan (JD-02)", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const dataDir = tmp();
    const startMock = vi.fn(async () => ({
      publicUrl: "https://192.168.1.50:8787",
      port: 8787,
      tls: true,
      dataDir,
      relayConfigPath: "",
      provider: "lan" as const,
      stopped: () => true,
      stop: async () => {},
    }));
    await main(
      [
        "serve",
        "--data-dir",
        dataDir,
        "--tunnel",
        "lan",
        "--host",
        "192.168.1.50",
        "--tls-cert",
        "/tmp/lan.crt",
        "--tls-key",
        "/tmp/lan.key",
      ],
      {
        startServe: startMock as never,
        waitForStop: async () => {},
      },
    );
    expect(startMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tunnel: "lan",
        lanHost: "192.168.1.50",
        tlsCert: path.resolve("/tmp/lan.crt"),
        tlsKey: path.resolve("/tmp/lan.key"),
      }),
    );
  });
});
