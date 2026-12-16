import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { b64url, loadOrCreateMachineIdentity } from "../shared/e2e/identity.ts";
import { machineKeyPath } from "../shared/platform.ts";
import { atomicWriteFileSync } from "../shared/util.ts";
import { resolveRelayCommand, splitCommand } from "../host/serve/relay.ts";
import { type ServeHandle, type ServeOptions, startServe } from "../host/serve/index.ts";
import type { TunnelProviderName } from "../host/serve/tunnel.ts";
import { pairMachine as defaultPairMachine } from "./pair.ts";

export type EndpointKind = "relay" | "direct";

export interface PairUriFields {
  publicUrl: string;
  code: string;
  endpointKind: EndpointKind;
  /** Required for `direct`: the machine fingerprint the app pins before sending anything. */
  fingerprint?: string;
  name?: string;
}

/**
 * `rp://pair?u=&c=&k=&f=&n=` — v2 adds the endpoint kind and the fingerprint.
 * A relay pairing keeps the v1 shape so old readers stay compatible.
 */
export function buildPairUri(f: PairUriFields): string {
  const url = f.publicUrl.replace(/\/+$/, "");
  const params = [`u=${encodeURIComponent(url)}`, `c=${f.code}`];
  if (f.endpointKind === "direct") {
    params.push("k=direct");
    if (f.fingerprint) params.push(`f=${f.fingerprint}`);
  }
  if (f.name) params.push(`n=${encodeURIComponent(f.name)}`);
  return `rp://pair?${params.join("&")}`;
}

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface DirectDeps {
  startServe?: (o: ServeOptions) => Promise<ServeHandle>;
  relayCli?: (args: string[], configPath: string) => Promise<CliResult>;
  pairMachine?: (url: string, code: string, body: Record<string, unknown>) => Promise<{ machineId: string; machineToken: string }>;
  hostname?: string;
}

export interface DirectRequest {
  dataDir: string;
  /** Canonical machine key; defaults to the shared RP config dir (see `machineKeyPath`). */
  keyPath?: string;
  /** Enables enc1 E2E identity creation, pubkey upload and QR fingerprint. Defaults to false. */
  e2e?: boolean;
  tunnel: TunnelProviderName;
  relayCommand?: string | null;
  relayPath?: string | null;
  /** Loopback port to try first before falling back to an ephemeral OS port. */
  preferredPort?: number;
  /** When true, fail fast if `preferredPort` is busy instead of falling back to an ephemeral port. */
  strictPort?: boolean;
  /** Optional explicit LAN IP/hostname for `--tunnel lan`. */
  lanHost?: string | null;
  /** Cloudflare named-tunnel token (`TUNNEL_TOKEN`) for `--tunnel cloudflare-named`. */
  tunnelToken?: string | null;
  /** Permanent HTTPS public URL for `--tunnel cloudflare-named`. */
  publicUrl?: string | null;
  /** Optional TLS certificate path (PEM) for `--tunnel lan` HTTPS mode. */
  tlsCert?: string | null;
  /** Optional TLS private key path (PEM) for `--tunnel lan` HTTPS mode. */
  tlsKey?: string | null;
  name?: string;
  context?: string;
  onLog: (line: string) => void;
  /** Invoked when a quick tunnel restarts and receives a new public URL. */
  onUrlChange?: (newUrl: string) => void;
  /** Invoked if the embedded relay or tunnel permanently fails after startup has completed. */
  onFatal?: (reason: string) => void;
  /** Optional abort signal to cancel startup mid-flight. */
  signal?: AbortSignal;
  deps?: DirectDeps;
}

export interface DirectRun {
  publicUrl: string;
  /** Loopback URL: this PC talks to its own relay without going through the tunnel. */
  localUrl: string;
  port: number;
  dataDir: string;
  tunnel: TunnelProviderName;
  pubkey: string;
  keyId: string;
  machineId: string;
  machineToken: string;
  /** False when the machine pairing already existed on disk. */
  machinePaired: boolean;
  /** QR text as rendered by the relay CLI. */
  qr: string;
  uri: string;
  deviceCode: string;
  stop: () => Promise<void>;
}

interface StoredMachine {
  v: 1;
  machineId: string;
  machineToken: string;
  keyId: string;
  publicUrl: string;
  pairedAt: string;
}

const MACHINE_FILE = "machine.json";

function relayCliDefault(configPath: string, relayCommand?: string | null, relayPath?: string | null) {
  const prefix = resolveRelayCommand({ relayCommand, relayPath });
  return (args: string[]): Promise<CliResult> =>
    new Promise((resolve) => {
      execFile(
        prefix[0]!,
        [...prefix.slice(1), ...args, "--config", configPath],
        { timeout: 60_000, env: { ...process.env, NO_COLOR: "1" }, windowsHide: true },
        (err, stdout, stderr) => {
          const code = err && typeof (err as { code?: unknown }).code === "number" ? Number((err as { code?: number }).code) : err ? 1 : 0;
          resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
        },
      );
    });
}

function readStoredMachine(file: string): StoredMachine | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as StoredMachine;
    return parsed && typeof parsed.machineId === "string" && typeof parsed.machineToken === "string" ? parsed : null;
  } catch {
    return null;
  }
}

function writeStoredMachine(file: string, value: StoredMachine): void {
  atomicWriteFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 0o600);
}

/**
 * Direct mode bring-up: tunnel + embedded relay, this PC paired against it, and a v2 pairing
 * QR for the phone. Every failure after the stack is up tears the stack down.
 */
export async function startDirectMode(req: DirectRequest): Promise<DirectRun> {
  if (req.signal?.aborted) {
    throw new Error("direct mode startup aborted");
  }
  const deps = req.deps ?? {};
  const configPath = path.join(req.dataDir, "relay.json");
  const identity = req.e2e === true ? loadOrCreateMachineIdentity(req.keyPath ?? machineKeyPath()).identity : null;
  const runServe = deps.startServe ?? startServe;
  const cli = deps.relayCli ?? ((args: string[], cfg: string) => relayCliDefault(cfg, req.relayCommand, req.relayPath)(args));
  const pair = deps.pairMachine ?? defaultPairMachine;
  const hostname = deps.hostname ?? os.hostname();

  const serve = await runServe({
    tunnel: req.tunnel,
    relayCommand: req.relayCommand ?? null,
    relayPath: req.relayPath ?? null,
    ...(req.preferredPort !== undefined ? { preferredPort: req.preferredPort } : {}),
    ...(req.strictPort !== undefined ? { strictPort: req.strictPort } : {}),
    ...(req.lanHost ? { lanHost: req.lanHost } : {}),
    ...(req.tunnelToken ? { tunnelToken: req.tunnelToken } : {}),
    ...(req.publicUrl ? { publicUrl: req.publicUrl } : {}),
    ...(req.tlsCert ? { tlsCert: req.tlsCert } : {}),
    ...(req.tlsKey ? { tlsKey: req.tlsKey } : {}),
    dataDir: req.dataDir,
    onLog: req.onLog,
    ...(req.onUrlChange ? { onUrlChange: req.onUrlChange } : {}),
    ...(req.onFatal ? { onFatal: req.onFatal } : {}),
    ...(req.signal ? { signal: req.signal } : {}),
  });
  const localUrl = serve.tls ? serve.publicUrl : `http://127.0.0.1:${serve.port}`;

  try {
    if (req.signal?.aborted) throw new Error("direct mode startup aborted");
    let stored = readStoredMachine(path.join(req.dataDir, MACHINE_FILE));
    const machinePaired = stored === null;
    if (!stored) {
      const issued = await cli(["pair", "machine", "--json", "--name", req.name ?? hostname, "--context", req.context ?? "personal"], configPath);
      if (req.signal?.aborted) throw new Error("direct mode startup aborted");
      if (issued.code !== 0) throw new Error(`could not create the machine pairing code: ${(issued.stderr || issued.stdout).trim() || `exit ${issued.code}`}`);
      const code = parseJson<{ code?: string }>(issued.stdout)?.code;
      if (!code) throw new Error(`the relay CLI did not return a pairing code: ${issued.stdout.trim()}`);

      const result = await pair(localUrl, code, {
        hostname,
        name: req.name,
        context: req.context,
        ...(identity ? { pubkey: identity.pubkey } : {}),
      });
      if (req.signal?.aborted) throw new Error("direct mode startup aborted");
      stored = {
        v: 1,
        machineId: result.machineId,
        machineToken: result.machineToken,
        keyId: identity?.keyId ?? "",
        publicUrl: serve.publicUrl,
        pairedAt: new Date().toISOString(),
      };
      writeStoredMachine(path.join(req.dataDir, MACHINE_FILE), stored);
    }

    const device = await cli(["pair", "device", "--json"], configPath);
    if (req.signal?.aborted) throw new Error("direct mode startup aborted");
    if (device.code !== 0) throw new Error(`could not create the device pairing code: ${(device.stderr || device.stdout).trim() || `exit ${device.code}`}`);
    const deviceCode = parseJson<{ code?: string }>(device.stdout)?.code;
    if (!deviceCode) throw new Error(`the relay CLI did not return a device code: ${device.stdout.trim()}`);

    const uri = buildPairUri({
      publicUrl: serve.publicUrl,
      code: deviceCode,
      endpointKind: "direct",
      ...(identity ? { fingerprint: identity.keyId } : {}),
      name: req.name ?? hostname,
    });

    const painted = await cli(["qr", uri], configPath);
    if (req.signal?.aborted) throw new Error("direct mode startup aborted");
    if (painted.code !== 0) throw new Error(`could not render the pairing QR: ${(painted.stderr || painted.stdout).trim() || `exit ${painted.code}`}`);

    return {
      get publicUrl() {
        return serve.publicUrl;
      },
      localUrl,
      port: serve.port,
      dataDir: req.dataDir,
      tunnel: req.tunnel,
      pubkey: identity?.pubkey ?? "",
      keyId: identity?.keyId ?? "",
      machineId: stored.machineId,
      machineToken: stored.machineToken,
      machinePaired,
      qr: painted.stdout.trimEnd(),
      uri,
      deviceCode,
      stop: serve.stop,
    };
  } catch (err) {
    await serve.stop();
    throw err;
  }
}

function parseJson<T>(text: string): T | null {
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

export { b64url, splitCommand };

/** The live direct-mode stack of this session, so `/rp off` and `/rp unpair` can tear it down. */
let activeDirect: { publicUrl: string; stop: () => Promise<void> } | null = null;
let activeStartup: { gen: number; ac: AbortController; done: Promise<void> } | null = null;
let directGen = 0;

/** Registers an in-flight direct-mode startup so `stopActiveDirect()` can cancel and await it safely. */
export function beginDirectStartup(): { gen: number; signal: AbortSignal; finish: () => void } {
  const gen = ++directGen;
  const ac = new AbortController();
  let resolveDone!: () => void;
  const done = new Promise<void>((r) => {
    resolveDone = r;
  });
  const entry = { gen, ac, done };
  activeStartup = entry;
  return {
    gen,
    signal: ac.signal,
    finish: () => {
      if (activeStartup === entry) activeStartup = null;
      resolveDone();
    },
  };
}

export function isDirectGenCurrent(gen: number): boolean {
  return gen === directGen;
}

export function setActiveDirect(run: { publicUrl: string; stop: () => Promise<void> } | null): void {
  activeDirect = run;
}

export function getActiveDirect(): { publicUrl: string; stop: () => Promise<void> } | null {
  return activeDirect;
}

export async function stopActiveDirect(): Promise<void> {
  directGen++;
  const startup = activeStartup;
  if (startup) {
    activeStartup = null;
    startup.ac.abort();
    await startup.done;
  }
  const run = activeDirect;
  activeDirect = null;
  await run?.stop();
}
