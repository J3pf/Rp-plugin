import os from "node:os";
import { errMsg } from "../../shared/util.ts";
import { run as execRunner } from "../runner.ts";
import { ChildSupervisor } from "./supervisor.ts";

const SCRUBBED_CHILD_ENV_KEYS = ["RP_SERVE_TUNNEL_TOKEN", "TUNNEL_TOKEN", "ANTIGRAVITY_CSRF_TOKEN", "ENGRAM_HTTP_TOKEN"] as const;

/** Clone a process env for spawned serve/tunnel children, stripping unrelated parent secrets first. */
export function sanitizeChildEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  extra?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of SCRUBBED_CHILD_ENV_KEYS) {
    delete out[key];
  }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) delete out[k];
      else out[k] = v;
    }
  }
  return out;
}

export type TunnelProviderName = "cloudflared" | "cloudflare-named" | "tailscale" | "tailscale-serve" | "lan" | "none";

export interface TunnelRunnerOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface TunnelRunner {
  (command: string, args: string[], opts?: TunnelRunnerOptions): Promise<{ code: number; stdout: string; stderr: string }>;
}

export interface TunnelOptions {
  provider: TunnelProviderName;
  /** Port the embedded relay listens on. */
  localPort: number;
  onLog: (line: string) => void;
  /** Invoked if the supervised tunnel permanently fails after startup has completed. */
  onFatal?: (reason: string) => void;
  /** Optional abort signal to cancel startup mid-flight. */
  signal?: AbortSignal;
  /** Invoked when a quick tunnel (cloudflared) restarts with a new public URL. */
  onUrlChange?: (newUrl: string) => void;
  /** Argv prefix for cloudflared instead of `["cloudflared"]`; tests point it at a fake. */
  command?: string[];
  /** How long to wait for the tunnel to report readiness / its public URL. */
  timeoutMs?: number;
  /** Injected command runner for the `tailscale` / `tailscale-serve` providers. */
  run?: TunnelRunner;
  /** Optional explicit LAN IPv4/hostname advertised by the `lan` provider. */
  lanHost?: string | null;
  /** Optional network-interface reader for deterministic `lan` auto-detection in tests. */
  networkInterfaces?: () => NodeJS.Dict<os.NetworkInterfaceInfo[]>;
  /** Cloudflare named-tunnel token (`TUNNEL_TOKEN`); passed via env and never logged. */
  tunnelToken?: string | null;
  /** Permanent HTTPS public URL configured on Cloudflare for `cloudflare-named`. */
  publicUrl?: string | null;
  /** When true on `lan`, the embedded relay serves HTTPS and advertises `https://<lan-ip>:<port>`. */
  tls?: boolean;
}

export interface TunnelHandle {
  provider: TunnelProviderName;
  publicUrl: string;
  stopped: () => boolean;
  stop: () => Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const VIRTUAL_IFACE_RE = /^(docker|br-|veth|virbr|cni|flannel|kube|podman|tailscale|utun|tun|tap|wg|lo(?:\d|$)|virtualbox|vboxnet|vmware|vmnet)/i;

function isRfc1918Ipv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts as [number, number, number, number];
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

/** Detects the best non-internal IPv4 LAN address for local Wi-Fi direct mode. */
export function detectLanIpv4(interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()): string | null {
  let preferredPrivate: string | null = null;
  let fallbackPrivate: string | null = null;
  let fallbackOther: string | null = null;

  for (const [name, list] of Object.entries(interfaces)) {
    if (!list) continue;
    const isVirtual = VIRTUAL_IFACE_RE.test(name);
    for (const entry of list) {
      const family = String(entry.family);
      if ((family !== "IPv4" && family !== "4") || entry.internal) continue;
      const addr = entry.address?.trim();
      if (!addr || addr.startsWith("169.254.")) continue;
      if (isRfc1918Ipv4(addr)) {
        if (!isVirtual && !preferredPrivate) preferredPrivate = addr;
        else if (!fallbackPrivate) fallbackPrivate = addr;
      } else if (!fallbackOther) {
        fallbackOther = addr;
      }
    }
  }
  return preferredPrivate ?? fallbackPrivate ?? fallbackOther;
}

function validateLanHost(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /[\s\\/?#@:]/.test(trimmed) || trimmed.includes("://")) {
    throw new Error(`invalid LAN host "${raw}" (expected an IPv4 address or local hostname without scheme or port)`);
  }
  try {
    const parsed = new URL(`http://${trimmed}:80`);
    if (!parsed.hostname || parsed.pathname !== "/") throw new Error("invalid hostname");
  } catch {
    throw new Error(`invalid LAN host "${raw}" (expected an IPv4 address or local hostname without scheme or port)`);
  }
  return trimmed;
}

/** Validates the permanent HTTPS public URL required by `cloudflare-named`. */
export function validateNamedPublicUrl(raw: string | null | undefined): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) {
    throw new Error(
      "cloudflare-named tunnel requires a valid https:// public URL (pass --public-url, set RP_SERVE_PUBLIC_URL, or configure serve.publicUrl in host.json)",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`cloudflare-named tunnel publicUrl "${trimmed}" is not a valid URL (expected https://...)`);
  }
  if (parsed.protocol !== "https:" || !parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(`cloudflare-named tunnel publicUrl "${trimmed}" must be a clean https:// URL without credentials, query, or hash`);
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

function validateTunnelToken(raw: string | null | undefined): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed || /[\s\r\n\0]/.test(trimmed)) {
    throw new Error(
      "cloudflare-named tunnel requires a non-empty tunnel token (pass --tunnel-token, set RP_SERVE_TUNNEL_TOKEN, or configure serve.tunnelToken in host.json)",
    );
  }
  return trimmed;
}

function redactSecret(text: string, secret: string): string {
  if (!secret) return text;
  return text.split(secret).join("[REDACTED]");
}

/** Matches cloudflared stderr lines confirming a named tunnel connection registered. */
export function isCloudflareNamedReadyLine(line: string): boolean {
  return /registered tunnel connection|connection .* registered|tunnel .* ready/i.test(line);
}

function isCloudflareNamedAuthErrorLine(line: string): boolean {
  return /provided tunnel token is not valid|invalid tunnel token|failed to parse tunnel token|unauthorized/i.test(line);
}

/** Public host of a Cloudflare quick tunnel, as printed inside its ASCII banner. */
export function parseCloudflaredUrl(line: string): string | null {
  const match = /https:\/\/([a-z0-9-]+\.trycloudflare\.com)\b/i.exec(line);
  return match ? `https://${match[1]!.toLowerCase()}` : null;
}

export function parseTailscaleDnsName(json: string): string | null {
  try {
    const parsed = JSON.parse(json) as { Self?: { DNSName?: unknown } };
    const dns = parsed?.Self?.DNSName;
    return typeof dns === "string" && dns.trim() ? dns.trim() : null;
  } catch {
    return null;
  }
}

export function funnelUrlFromDnsName(dnsName: string): string | null {
  const host = dnsName.trim().replace(/\.$/, "");
  return host ? `https://${host}` : null;
}

/**
 * Cloudflare quick tunnel: a supervised child process whose banner carries the assigned hostname.
 * No Cloudflare account, no domain and no DNS record are required.
 */
async function startCloudflared(opts: TunnelOptions): Promise<TunnelHandle> {
  if (opts.signal?.aborted) {
    throw new Error("cloudflared startup aborted");
  }
  const prefix = opts.command?.length ? opts.command : ["cloudflared"];
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let currentUrl: string | null = null;
  let initialReady = false;
  let rejectStartup!: (err: Error) => void;
  const startupAborted = new Promise<never>((_, reject) => {
    rejectStartup = reject;
  });
  startupAborted.catch(() => {});
  const onAbort = () => rejectStartup(new Error("cloudflared startup aborted"));
  opts.signal?.addEventListener("abort", onAbort, { once: true });

  const supervisor = new ChildSupervisor({
    name: "cloudflared",
    command: prefix[0]!,
    args: [
      ...prefix.slice(1),
      "tunnel",
      "--no-autoupdate",
      "--url",
      `http://127.0.0.1:${opts.localPort}`,
    ],
    env: sanitizeChildEnv(process.env),
    onLog: (line) => {
      opts.onLog(line);
      const parsed = parseCloudflaredUrl(line);
      if (parsed && initialReady && parsed !== currentUrl) {
        currentUrl = parsed;
        opts.onUrlChange?.(parsed);
      }
    },
    onFatal: (reason) => {
      if (!initialReady) {
        rejectStartup(new Error(reason));
      } else {
        opts.onFatal?.(reason);
      }
    },
    restart: { enabled: true, initialDelayMs: 1_000, maxDelayMs: 30_000, maxAttempts: 5, resetAfterMs: 60_000 },
  });

  await supervisor.start();
  let found: string | null = null;
  try {
    while (!found) {
      const line = await Promise.race([
        supervisor.waitForLine((l) => parseCloudflaredUrl(l) !== null, timeoutMs),
        startupAborted,
      ]);
      found = parseCloudflaredUrl(line);
    }
    if (opts.signal?.aborted) {
      throw new Error("cloudflared startup aborted");
    }
  } catch (err) {
    await supervisor.stop();
    const raw = errMsg(err);
    if (raw.includes("no matching output within")) {
      throw new Error(`cloudflared did not report a public URL within ${timeoutMs}ms`);
    }
    throw err instanceof Error ? err : new Error(raw);
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
  }
  currentUrl = found;
  initialReady = true;

  return {
    provider: "cloudflared",
    get publicUrl() {
      return currentUrl!;
    },
    stopped: () => supervisor.isStopped(),
    stop: () => supervisor.stop(),
  };
}

async function teardownTailscaleFunnel(run: TunnelRunner, onLog: (line: string) => void): Promise<void> {
  const off = await run("tailscale", ["funnel", "--https=443", "off"]);
  if (off.code === 0) return;
  onLog(`tailscale: scoped funnel teardown failed (${(off.stderr || off.stdout).trim() || `exit ${off.code}`}), falling back to reset`);
  const reset = await run("tailscale", ["funnel", "reset"]);
  if (reset.code !== 0) onLog(`tailscale: funnel reset failed (${(reset.stderr || reset.stdout).trim() || `exit ${reset.code}`})`);
}

async function teardownTailscaleServe(run: TunnelRunner, onLog: (line: string) => void): Promise<void> {
  const off = await run("tailscale", ["serve", "--https=443", "off"]);
  if (off.code === 0) return;
  onLog(`tailscale: scoped serve teardown failed (${(off.stderr || off.stdout).trim() || `exit ${off.code}`}), falling back to reset`);
  const reset = await run("tailscale", ["serve", "reset"]);
  if (reset.code !== 0) onLog(`tailscale: serve reset failed (${(reset.stderr || reset.stdout).trim() || `exit ${reset.code}`})`);
}

/**
 * Tailscale funnel: `tailscaled` keeps serving, so the child we supervise is the CLI itself.
 * The public hostname is the node's own tailnet DNS name.
 */
async function startTailscale(opts: TunnelOptions): Promise<TunnelHandle> {
  if (opts.signal?.aborted) {
    throw new Error("tailscale funnel startup aborted");
  }
  const run = opts.run ?? defaultRunner;
  const runOpts: TunnelRunnerOptions = {
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  };
  const enable = await run("tailscale", ["funnel", "--bg", String(opts.localPort)], runOpts);
  if (opts.signal?.aborted) {
    if (enable.code === 0) await teardownTailscaleFunnel(run, opts.onLog);
    throw new Error("tailscale funnel startup aborted");
  }
  if (enable.code !== 0) {
    throw new Error(`tailscale funnel failed: ${(enable.stderr || enable.stdout).trim() || `exit ${enable.code}`}`);
  }
  const status = await run("tailscale", ["status", "--json"], runOpts);
  if (opts.signal?.aborted) {
    await teardownTailscaleFunnel(run, opts.onLog);
    throw new Error("tailscale funnel startup aborted");
  }
  const dns = parseTailscaleDnsName(status.stdout);
  const publicUrl = dns ? funnelUrlFromDnsName(dns) : null;
  if (!publicUrl) {
    await teardownTailscaleFunnel(run, opts.onLog);
    throw new Error("tailscale funnel is up but `tailscale status --json` reported no DNS name");
  }

  let stopped = false;
  let stopPromise: Promise<void> | null = null;
  return {
    provider: "tailscale",
    publicUrl,
    stopped: () => stopped,
    stop: () => {
      if (stopPromise) return stopPromise;
      stopped = true;
      stopPromise = teardownTailscaleFunnel(run, opts.onLog);
      return stopPromise;
    },
  };
}

/**
 * Tailscale Serve (tailnet-private HTTPS): exposes the embedded relay only inside the user's
 * tailnet without opening a public Funnel endpoint on the internet.
 */
async function startTailscaleServe(opts: TunnelOptions): Promise<TunnelHandle> {
  if (opts.signal?.aborted) {
    throw new Error("tailscale serve startup aborted");
  }
  const run = opts.run ?? defaultRunner;
  const runOpts: TunnelRunnerOptions = {
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  };
  const enable = await run("tailscale", ["serve", "--bg", String(opts.localPort)], runOpts);
  if (opts.signal?.aborted) {
    if (enable.code === 0) await teardownTailscaleServe(run, opts.onLog);
    throw new Error("tailscale serve startup aborted");
  }
  if (enable.code !== 0) {
    throw new Error(`tailscale serve failed: ${(enable.stderr || enable.stdout).trim() || `exit ${enable.code}`}`);
  }
  const status = await run("tailscale", ["status", "--json"], runOpts);
  if (opts.signal?.aborted) {
    await teardownTailscaleServe(run, opts.onLog);
    throw new Error("tailscale serve startup aborted");
  }
  const dns = parseTailscaleDnsName(status.stdout);
  const publicUrl = dns ? funnelUrlFromDnsName(dns) : null;
  if (!publicUrl) {
    await teardownTailscaleServe(run, opts.onLog);
    throw new Error("tailscale serve is up but `tailscale status --json` reported no DNS name");
  }

  let stopped = false;
  let stopPromise: Promise<void> | null = null;
  return {
    provider: "tailscale-serve",
    publicUrl,
    stopped: () => stopped,
    stop: () => {
      if (stopPromise) return stopPromise;
      stopped = true;
      stopPromise = teardownTailscaleServe(run, opts.onLog);
      return stopPromise;
    },
  };
}

/**
 * Cloudflare named tunnel: supervises `cloudflared tunnel --no-autoupdate run` with a permanent
 * custom-domain `publicUrl`. The token is passed only via `TUNNEL_TOKEN` env (never argv or logs).
 */
async function startCloudflareNamed(opts: TunnelOptions): Promise<TunnelHandle> {
  if (opts.signal?.aborted) {
    throw new Error("cloudflare-named tunnel startup aborted");
  }
  const token = validateTunnelToken(opts.tunnelToken);
  const publicUrl = validateNamedPublicUrl(opts.publicUrl);
  const prefix = opts.command?.length ? opts.command : ["cloudflared"];
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  let initialReady = false;
  let rejectStartup!: (err: Error) => void;
  const startupFailed = new Promise<never>((_, reject) => {
    rejectStartup = reject;
  });
  startupFailed.catch(() => {});
  const onAbort = () => rejectStartup(new Error("cloudflare-named tunnel startup aborted"));
  opts.signal?.addEventListener("abort", onAbort, { once: true });

  const supervisor = new ChildSupervisor({
    name: "cloudflared",
    command: prefix[0]!,
    args: [...prefix.slice(1), "tunnel", "--no-autoupdate", "run"],
    env: sanitizeChildEnv(process.env, { TUNNEL_TOKEN: token }),
    onLog: (line) => {
      const safe = redactSecret(line, token);
      opts.onLog(safe);
      if (!initialReady && isCloudflareNamedAuthErrorLine(safe)) {
        rejectStartup(new Error(`cloudflare-named tunnel authentication failed (${safe})`));
      }
    },
    onFatal: (reason) => {
      const safe = redactSecret(reason, token);
      if (!initialReady) {
        rejectStartup(new Error(safe));
      } else {
        opts.onFatal?.(safe);
      }
    },
    restart: { enabled: true, initialDelayMs: 1_000, maxDelayMs: 30_000, maxAttempts: 5, resetAfterMs: 60_000 },
  });

  await supervisor.start();
  try {
    await Promise.race([
      supervisor.waitForLine((l) => isCloudflareNamedReadyLine(l), timeoutMs),
      startupFailed,
    ]);
    if (opts.signal?.aborted) {
      throw new Error("cloudflare-named tunnel startup aborted");
    }
  } catch (err) {
    await supervisor.stop();
    const raw = errMsg(err);
    const safe = redactSecret(raw, token);
    if (safe.includes("no matching output within")) {
      throw new Error(`cloudflare-named tunnel did not register within ${timeoutMs}ms`);
    }
    throw new Error(safe);
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
  }
  initialReady = true;

  return {
    provider: "cloudflare-named",
    publicUrl,
    stopped: () => supervisor.isStopped(),
    stop: () => supervisor.stop(),
  };
}

/**
 * Local Wi-Fi / LAN transport: no external tunnel process; the embedded relay binds on `0.0.0.0`
 * and advertises `https://<lan-ip>:<port>` when TLS cert/key are configured, or `http://<lan-ip>:<port>` otherwise.
 */
async function startLan(opts: TunnelOptions): Promise<TunnelHandle> {
  const explicit = typeof opts.lanHost === "string" ? opts.lanHost.trim() : "";
  const host =
    explicit && explicit !== "0.0.0.0" && explicit !== "::"
      ? validateLanHost(explicit)
      : detectLanIpv4(opts.networkInterfaces?.());
  if (!host) {
    throw new Error(
      "lan tunnel could not detect a local IPv4 address (pass --host <lan-ip> or set RP_SERVE_LAN_HOST / serve.lanHost)",
    );
  }
  const scheme = opts.tls ? "https" : "http";
  const publicUrl = `${scheme}://${host}:${opts.localPort}`;
  if (opts.tls) {
    opts.onLog(`lan: exposing embedded relay over HTTPS at ${publicUrl}`);
  } else {
    opts.onLog(
      `lan: WARNING — exposing embedded relay over CLEARTEXT local network HTTP on 0.0.0.0 (${publicUrl}); cleartext http:// LAN requires a debug/local-network app build and tokens/RPC traffic are unencrypted — pass --tls-cert and --tls-key for release HTTPS, or use tailscale-serve / cloudflare-named`,
    );
  }
  let stopped = false;
  return {
    provider: "lan",
    publicUrl,
    stopped: () => stopped,
    stop: async () => {
      stopped = true;
    },
  };
}

export async function startTunnel(opts: TunnelOptions): Promise<TunnelHandle> {
  switch (opts.provider) {
    case "cloudflared":
      return startCloudflared(opts);
    case "cloudflare-named":
      return startCloudflareNamed(opts);
    case "tailscale":
      return startTailscale(opts);
    case "tailscale-serve":
      return startTailscaleServe(opts);
    case "lan":
      return startLan(opts);
    case "none": {
      const publicUrl = `http://127.0.0.1:${opts.localPort}`;
      let stopped = false;
      return {
        provider: "none",
        publicUrl,
        stopped: () => stopped,
        stop: async () => {
          stopped = true;
        },
      };
    }
    default:
      throw new Error(
        `unknown tunnel provider "${String(opts.provider)}" (expected cloudflared, cloudflare-named, tailscale, tailscale-serve, lan or none)`,
      );
  }
}

function defaultRunner(
  command: string,
  args: string[],
  opts?: TunnelRunnerOptions,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return execRunner(command, args, {
    timeoutMs: opts?.timeoutMs ?? 30_000,
    signal: opts?.signal,
    env: sanitizeChildEnv(process.env),
    replaceEnv: true,
  });
}
