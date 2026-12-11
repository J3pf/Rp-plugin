import { X509Certificate } from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import type tls from "node:tls";
import { ChildSupervisor } from "./supervisor.ts";

/** The subset of the relay config the embedded instance needs; the relay owns the rest by default. */
export interface EmbeddedRelayConfig {
  profile: "single-host";
  listen: { host: string; port: number };
  publicUrl: string;
  dataDir: string;
  tls?: { cert: string; key: string };
  backup: { enabled: false; intervalMinutes: number; keepDays: number };
  logLevel?: string;
}

export interface ServeConfigSlice {
  /** Argv prefix used to launch the relay, e.g. `["rp-relay"]` or `["node", "/path/dist/cli/index.js"]`. */
  relayCommand?: string | null;
  /** Path to a relay `dist/cli/index.js` shipped by an npm/global install. */
  relayPath?: string | null;
}

const INSTALL_HINT =
  "download rp-relay from https://github.com/J3pf/Rp-relay/releases, or pass --relay-path / set RP_RELAY_PATH (or serve.relayPath / serve.relayCommand in host.json)";

export function buildRelayConfig(o: {
  publicUrl: string;
  port: number;
  dataDir: string;
  host?: string;
  tls?: { cert: string; key: string } | null;
  logLevel?: string;
}): EmbeddedRelayConfig {
  return {
    profile: "single-host",
    listen: { host: o.host ?? "127.0.0.1", port: o.port },
    publicUrl: o.publicUrl,
    dataDir: o.dataDir,
    ...(o.tls ? { tls: { cert: o.tls.cert, key: o.tls.key } } : {}),
    backup: { enabled: false, intervalMinutes: 1440, keepDays: 1 },
    ...(o.logLevel ? { logLevel: o.logLevel } : {}),
  };
}

/** Splits a command line without invoking a shell, honouring single and double quotes. */
export function splitCommand(line: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let started = false;
  for (const ch of line.trim()) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) {
        out.push(current);
        current = "";
        started = false;
      }
      continue;
    }
    current += ch;
    started = true;
  }
  if (started) out.push(current);
  return out;
}

/** Relay argv prefix: explicit path > explicit command > `rp-relay` on PATH. */
export function resolveRelayCommand(cfg: ServeConfigSlice, nodePath = process.execPath): string[] {
  if (cfg.relayPath) return [nodePath, cfg.relayPath];
  if (cfg.relayCommand && cfg.relayCommand.trim()) return splitCommand(cfg.relayCommand);
  return ["rp-relay"];
}

function tryBindPort(host: string, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(port, host, () => {
      const address = server.address();
      const bound = typeof address === "object" && address ? address.port : 0;
      server.close(() => (bound > 0 ? resolve(bound) : reject(new Error("could not allocate a free port"))));
    });
  });
}

/**
 * Asks the OS for an unused port, trying `preferredPort` first when provided and valid.
 * When `strictPort` is true and `preferredPort` is busy, fails fast instead of falling back to an ephemeral port.
 */
export async function pickFreePort(
  host = "127.0.0.1",
  preferredPort?: number,
  opts?: { strictPort?: boolean },
): Promise<number> {
  if (typeof preferredPort === "number" && Number.isInteger(preferredPort) && preferredPort >= 1 && preferredPort <= 65535) {
    try {
      return await tryBindPort(host, preferredPort);
    } catch (err) {
      if (opts?.strictPort) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(
          `port ${preferredPort} on ${host} is already in use or unavailable (${detail}); refusing to fall back to an ephemeral port`,
        );
      }
      // Preferred port is busy or unavailable; fall back to an ephemeral port.
    }
  }
  return tryBindPort(host, 0);
}

function probePinnedHttpsHealth(url: string, expectedFingerprint256: string, timeoutMs: number): Promise<{ ok: boolean; status: number }> {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        // Loopback health probe against the child relay we just spawned; we pin the exact configured cert below.
        rejectUnauthorized: false,
        timeout: timeoutMs,
      },
      (res) => {
        const peer = (res.socket as tls.TLSSocket | null)?.getPeerCertificate?.();
        res.resume();
        if (!peer?.fingerprint256 || peer.fingerprint256 !== expectedFingerprint256) {
          reject(new Error("TLS health probe certificate fingerprint mismatch"));
          return;
        }
        const status = res.statusCode ?? 0;
        resolve({ ok: status >= 200 && status < 300, status });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("health probe timeout"));
    });
    req.on("error", reject);
  });
}

export async function waitForHealth(o: {
  url: string;
  timeoutMs?: number;
  intervalMs?: number;
  /** When probing a local HTTPS relay configured with `--tls-cert`, pin this PEM certificate's SHA-256 fingerprint. */
  tlsCertPath?: string;
}): Promise<void> {
  const timeoutMs = o.timeoutMs ?? 30_000;
  const intervalMs = o.intervalMs ?? 250;
  const deadline = Date.now() + timeoutMs;
  const expectedFingerprint =
    o.tlsCertPath && o.url.startsWith("https://")
      ? new X509Certificate(fs.readFileSync(o.tlsCertPath)).fingerprint256
      : null;
  let lastError = "";
  while (Date.now() < deadline) {
    try {
      const probeTimeout = Math.min(2_000, intervalMs * 8);
      if (expectedFingerprint) {
        const res = await probePinnedHttpsHealth(o.url, expectedFingerprint, probeTimeout);
        if (res.ok) return;
        lastError = `HTTP ${res.status}`;
      } else {
        const res = await fetch(o.url, { signal: AbortSignal.timeout(probeTimeout) });
        if (res.ok) return;
        lastError = `HTTP ${res.status}`;
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`relay did not become healthy at ${o.url} within ${timeoutMs}ms${lastError ? ` (${lastError})` : ""}`);
}

export interface RelayProcessOptions {
  command: string[];
  configPath: string;
  healthUrl: string;
  /** Optional TLS cert path to pin during HTTPS loopback health probes. */
  tlsCertPath?: string;
  onLog: (line: string) => void;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface RelayProcessHandle {
  port: number;
  stopped: () => boolean;
  stop: () => Promise<void>;
}

/**
 * Runs the relay as a child process: its native dependency (better-sqlite3) must not enter a Pi
 * extension's dependency tree, so it stays outside the plugin process entirely.
 */
export async function startRelayProcess(o: RelayProcessOptions): Promise<RelayProcessHandle> {
  const recent: string[] = [];
  const note = (line: string) => {
    recent.push(line);
    if (recent.length > 20) recent.shift();
  };
  let fatalReason: string | null = null;
  let rejectFatal!: (err: Error) => void;
  const fatal = new Promise<never>((_, reject) => {
    rejectFatal = reject;
  });
  fatal.catch(() => {});

  const supervisor = new ChildSupervisor({
    name: "relay",
    command: o.command[0]!,
    args: [...o.command.slice(1), "serve", "--config", o.configPath],
    env: o.env,
    onLog: (line) => {
      note(line);
      o.onLog(line);
    },
    onFatal: (reason) => {
      fatalReason = reason;
      rejectFatal(new Error(reason));
    },
    restart: { enabled: true, initialDelayMs: 500, maxDelayMs: 15_000, maxAttempts: 4, resetAfterMs: 60_000 },
  });

  await supervisor.start();
  try {
    await Promise.race([
      waitForHealth({ url: o.healthUrl, timeoutMs: o.timeoutMs ?? 30_000, tlsCertPath: o.tlsCertPath }),
      fatal,
    ]);
  } catch (err) {
    await supervisor.stop();
    const reason = err instanceof Error ? err.message : String(err);
    if (reason.includes("could not be started")) throw new Error(`${reason} — ${INSTALL_HINT}`);
    if (fatalReason) throw new Error(fatalReason);
    const tail = recent.filter((l) => !l.startsWith("relay: restarting")).slice(-5);
    throw new Error(`${reason}${tail.length ? `\nlast relay output:\n${tail.join("\n")}` : ""}`);
  }

  return {
    port: Number(new URL(o.healthUrl).port),
    stopped: () => !supervisor.isRunning(),
    stop: () => supervisor.stop(),
  };
}

/** Writes the embedded relay config next to the plugin's own config, mode 0600. */
export function writeRelayConfig(configPath: string, cfg: EmbeddedRelayConfig): void {
  fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
  const tmp = `${configPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    /* Windows: ACLs inherit from the user profile */
  }
  fs.renameSync(tmp, configPath);
}
