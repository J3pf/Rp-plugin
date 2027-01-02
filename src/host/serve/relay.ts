import { X509Certificate } from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import net from "node:net";
import type tls from "node:tls";
import { atomicWriteFileSync, errMsg, splitCommand } from "../../shared/util.ts";
import { ChildSupervisor } from "./supervisor.ts";

export { splitCommand };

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

function probePinnedHttpsHealth(
  url: string,
  expectedFingerprint256: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ ok: boolean; status: number }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("health probe aborted"));
      return;
    }
    const onAbort = () => {
      req.destroy(new Error("health probe aborted"));
    };
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    const req = https.get(
      url,
      {
        // Loopback health probe against the child relay we just spawned; we pin the exact configured cert below.
        agent: false,
        rejectUnauthorized: false,
        timeout: timeoutMs,
      },
      (res) => {
        const peer = (res.socket as tls.TLSSocket | null)?.getPeerCertificate?.();
        res.resume();
        cleanup();
        if (!peer?.fingerprint256 || peer.fingerprint256 !== expectedFingerprint256) {
          reject(new Error("TLS health probe certificate fingerprint mismatch"));
          return;
        }
        const status = res.statusCode ?? 0;
        resolve({ ok: status >= 200 && status < 300, status });
      },
    );
    signal?.addEventListener("abort", onAbort, { once: true });
    req.on("timeout", () => {
      req.destroy(new Error("health probe timeout"));
    });
    req.on("error", (err) => {
      cleanup();
      reject(err);
    });
  });
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function waitForHealth(o: {
  url: string;
  timeoutMs?: number;
  intervalMs?: number;
  /** When probing a local HTTPS relay configured with `--tls-cert`, pin this PEM certificate's SHA-256 fingerprint. */
  tlsCertPath?: string;
  /** Optional abort signal to terminate the polling loop immediately on startup cancellation or fatal child crash. */
  signal?: AbortSignal;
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
    if (o.signal?.aborted) {
      throw new Error(`health check aborted for ${o.url}`);
    }
    try {
      const probeTimeout = Math.min(2_000, intervalMs * 8);
      if (expectedFingerprint) {
        const res = await probePinnedHttpsHealth(o.url, expectedFingerprint, probeTimeout, o.signal);
        if (res.ok) return;
        lastError = `HTTP ${res.status}`;
      } else {
        const probeSignal = o.signal
          ? AbortSignal.any([AbortSignal.timeout(probeTimeout), o.signal])
          : AbortSignal.timeout(probeTimeout);
        const res = await fetch(o.url, { signal: probeSignal });
        if (res.ok) return;
        lastError = `HTTP ${res.status}`;
      }
    } catch (err) {
      if (o.signal?.aborted) {
        throw new Error(`health check aborted for ${o.url}`);
      }
      lastError = errMsg(err);
    }
    await abortableDelay(intervalMs, o.signal);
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
  /** Invoked if the supervised relay permanently fails after startup has completed. */
  onFatal?: (reason: string) => void;
  /** Optional abort signal to cancel startup mid-flight. */
  signal?: AbortSignal;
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
  if (o.signal?.aborted) {
    throw new Error("relay startup aborted");
  }
  const recent: string[] = [];
  const note = (line: string) => {
    recent.push(line);
    if (recent.length > 20) recent.shift();
  };
  let started = false;
  let fatalReason: string | null = null;
  let rejectFatal!: (err: Error) => void;
  const fatal = new Promise<never>((_, reject) => {
    rejectFatal = reject;
  });
  fatal.catch(() => {});

  const healthAc = new AbortController();
  const onAbort = () => {
    healthAc.abort();
    rejectFatal(new Error("relay startup aborted"));
  };
  o.signal?.addEventListener("abort", onAbort, { once: true });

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
      if (!started) {
        healthAc.abort();
        rejectFatal(new Error(reason));
      } else {
        o.onFatal?.(reason);
      }
    },
    restart: { enabled: true, initialDelayMs: 500, maxDelayMs: 15_000, maxAttempts: 4, resetAfterMs: 60_000 },
  });

  await supervisor.start();
  try {
    await Promise.race([
      waitForHealth({
        url: o.healthUrl,
        timeoutMs: o.timeoutMs ?? 30_000,
        tlsCertPath: o.tlsCertPath,
        signal: healthAc.signal,
      }),
      fatal,
    ]);
    if (o.signal?.aborted) {
      throw new Error("relay startup aborted");
    }
    started = true;
  } catch (err) {
    healthAc.abort();
    await supervisor.stop();
    const reason = errMsg(err);
    if (reason.includes("could not be started")) throw new Error(`${reason} — ${INSTALL_HINT}`);
    if (fatalReason) throw new Error(fatalReason);
    const tail = recent.filter((l) => !l.startsWith("relay: restarting")).slice(-5);
    throw new Error(`${reason}${tail.length ? `\nlast relay output:\n${tail.join("\n")}` : ""}`);
  } finally {
    healthAc.abort();
    o.signal?.removeEventListener("abort", onAbort);
  }

  return {
    port: Number(new URL(o.healthUrl).port),
    stopped: () => supervisor.isStopped(),
    stop: () => supervisor.stop(),
  };
}

/** Writes the embedded relay config next to the plugin's own config, mode 0600. */
export function writeRelayConfig(configPath: string, cfg: EmbeddedRelayConfig): void {
  atomicWriteFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`, 0o600);
}
