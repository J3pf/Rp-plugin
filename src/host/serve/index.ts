import os from "node:os";
import path from "node:path";
import { configDir, expandHome } from "../../shared/platform.ts";
import { errMsg } from "../../shared/util.ts";
import {
  type RelayProcessHandle,
  buildRelayConfig,
  pickFreePort,
  resolveRelayCommand,
  startRelayProcess,
  waitForHealth,
  writeRelayConfig,
} from "./relay.ts";
import { type TunnelProviderName, type TunnelRunner, sanitizeChildEnv, startTunnel } from "./tunnel.ts";

export { sanitizeChildEnv };

export const TUNNEL_PROVIDERS: TunnelProviderName[] = [
  "cloudflared",
  "cloudflare-named",
  "tailscale",
  "tailscale-serve",
  "lan",
  "none",
];

export interface ServeConfig {
  tunnel?: TunnelProviderName | null;
  relayCommand?: string | null;
  relayPath?: string | null;
  dataDir?: string | null;
  /** Optional explicit LAN IP/hostname advertised when `tunnel === "lan"`. */
  lanHost?: string | null;
  /** Cloudflare named-tunnel token (`TUNNEL_TOKEN`) for `tunnel === "cloudflare-named"`. */
  tunnelToken?: string | null;
  /** Permanent HTTPS public URL for `tunnel === "cloudflare-named"`. */
  publicUrl?: string | null;
  /** Optional TLS certificate path (PEM) for `tunnel === "lan"` HTTPS mode. */
  tlsCert?: string | null;
  /** Optional TLS private key path (PEM) for `tunnel === "lan"` HTTPS mode. */
  tlsKey?: string | null;
}

/** Everything the embedded stack needs to boot, already resolved from config, argv and the environment. */
export interface ServeSettings {
  tunnel: TunnelProviderName;
  relayCommand: string | null;
  relayPath: string | null;
  dataDir: string;
  lanHost: string | null;
  tunnelToken: string | null;
  publicUrl: string | null;
  tlsCert: string | null;
  tlsKey: string | null;
}

export interface ServeOptions extends Omit<ServeSettings, "relayPath" | "relayCommand" | "lanHost" | "tunnelToken" | "publicUrl" | "tlsCert" | "tlsKey"> {
  relayCommand?: string | null;
  relayPath?: string | null;
  lanHost?: string | null;
  tunnelToken?: string | null;
  publicUrl?: string | null;
  tlsCert?: string | null;
  tlsKey?: string | null;
  networkInterfaces?: () => NodeJS.Dict<os.NetworkInterfaceInfo[]>;
  onLog: (line: string) => void;
  /** Invoked when a quick tunnel (cloudflared) restarts with a new public URL. */
  onUrlChange?: (newUrl: string) => void;
  /** Invoked if the embedded relay or tunnel permanently fails after startup has completed. */
  onFatal?: (reason: string) => void;
  /** Optional abort signal to cancel direct-mode startup mid-flight. */
  signal?: AbortSignal;
  /** Preferred port to try first before falling back to an ephemeral port. */
  preferredPort?: number;
  /** When true (or automatically for `cloudflare-named` with `preferredPort`), fail fast if `preferredPort` is busy. */
  strictPort?: boolean;
  host?: string;
  logLevel?: string;
  /** Argv prefix for cloudflared instead of `["cloudflared"]`. */
  tunnelCommand?: string[];
  /** Injected runner for the tailscale / tailscale-serve providers. */
  tunnelRun?: TunnelRunner;
  /** How long the tunnel may take to report its public URL. */
  tunnelTimeoutMs?: number;
  /** How long the relay may take to answer /healthz. */
  healthTimeoutMs?: number;
}

export interface ServeHandle {
  publicUrl: string;
  port: number;
  listenHost?: string;
  /** True when the embedded relay itself terminates TLS (e.g. `--tunnel lan --tls-cert --tls-key`). */
  tls?: boolean;
  dataDir: string;
  relayConfigPath: string;
  provider: TunnelProviderName;
  stopped: () => boolean;
  stop: () => Promise<void>;
}

const PROVIDER_HINT = TUNNEL_PROVIDERS.join(", ");

function cleanOptional(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function validateTlsPair(certRaw: string | null | undefined, keyRaw: string | null | undefined): { cert: string; key: string } | null {
  const cert = cleanOptional(certRaw);
  const key = cleanOptional(keyRaw);
  if ((cert && !key) || (!cert && key)) {
    throw new Error(
      "serve TLS requires both --tls-cert and --tls-key (or RP_SERVE_TLS_CERT + RP_SERVE_TLS_KEY / serve.tlsCert + serve.tlsKey)",
    );
  }
  if (!cert || !key) return null;
  return {
    cert: path.resolve(expandHome(cert, os.homedir())),
    key: path.resolve(expandHome(key, os.homedir())),
  };
}

/**
 * Resolves the embedded stack settings with strict precedence:
 * `cli > env > host.json > defaults`,
 * and the relay data lives under the RP config directory so it survives upgrades.
 */
export function resolveServeSettings(
  host: { serve?: ServeConfig | null },
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  cli?: ServeConfig | null,
): ServeSettings {
  const cfg = host.serve ?? {};
  const tunnelRaw =
    cleanOptional(cli?.tunnel) ??
    cleanOptional(env.RP_SERVE_TUNNEL) ??
    cleanOptional(cfg.tunnel) ??
    "cloudflared";
  const tunnel = String(tunnelRaw).trim().toLowerCase() as TunnelProviderName;
  if (!TUNNEL_PROVIDERS.includes(tunnel)) {
    throw new Error(`unknown serve.tunnel "${String(tunnelRaw)}" (expected ${PROVIDER_HINT})`);
  }
  const tls = validateTlsPair(
    cleanOptional(cli?.tlsCert) ?? cleanOptional(env.RP_SERVE_TLS_CERT) ?? cleanOptional(cfg.tlsCert),
    cleanOptional(cli?.tlsKey) ?? cleanOptional(env.RP_SERVE_TLS_KEY) ?? cleanOptional(cfg.tlsKey),
  );
  const p = platform === "win32" ? path.win32 : path.posix;
  const dataDir =
    cleanOptional(cli?.dataDir) ??
    cleanOptional(env.RP_SERVE_DATA_DIR) ??
    cleanOptional(cfg.dataDir) ??
    p.join(configDir(env, platform, os.homedir()), "direct");
  return {
    tunnel,
    relayCommand:
      cleanOptional(cli?.relayCommand) ??
      cleanOptional(env.RP_SERVE_RELAY_COMMAND) ??
      cleanOptional(cfg.relayCommand),
    relayPath:
      cleanOptional(cli?.relayPath) ??
      cleanOptional(env.RP_SERVE_RELAY_PATH) ??
      cleanOptional(env.RP_RELAY_PATH) ??
      cleanOptional(cfg.relayPath),
    dataDir: p.resolve(dataDir),
    lanHost: cleanOptional(cli?.lanHost) ?? cleanOptional(env.RP_SERVE_LAN_HOST) ?? cleanOptional(cfg.lanHost),
    tunnelToken:
      cleanOptional(cli?.tunnelToken) ?? cleanOptional(env.RP_SERVE_TUNNEL_TOKEN) ?? cleanOptional(cfg.tunnelToken),
    publicUrl:
      cleanOptional(cli?.publicUrl) ?? cleanOptional(env.RP_SERVE_PUBLIC_URL) ?? cleanOptional(cfg.publicUrl),
    tlsCert: tls?.cert ?? null,
    tlsKey: tls?.key ?? null,
  };
}

/**
 * Boots the "direct mode" stack: tunnel first (so its URL can be baked into the relay config),
 * then the relay as a supervised child. A failure anywhere tears the whole stack down.
 */
export async function startServe(o: ServeOptions): Promise<ServeHandle> {
  if (o.signal?.aborted) {
    throw new Error("direct mode startup aborted");
  }
  const tlsPair = validateTlsPair(o.tlsCert, o.tlsKey);
  const lanTls = o.tunnel === "lan" ? tlsPair : null;
  const listenHost = o.host ?? (o.tunnel === "lan" ? "0.0.0.0" : "127.0.0.1");
  const strictPort = o.strictPort ?? (o.tunnel === "cloudflare-named" && o.preferredPort !== undefined);
  const port = await pickFreePort(listenHost, o.preferredPort, { strictPort });
  if (o.signal?.aborted) {
    throw new Error("direct mode startup aborted");
  }
  const relayConfigPath = path.join(o.dataDir, "relay.json");
  const relayCommand = resolveRelayCommand({ relayCommand: o.relayCommand, relayPath: o.relayPath });
  const rawHealthHost =
    listenHost === "0.0.0.0" || listenHost === "::" || listenHost === "[::]" ? "127.0.0.1" : listenHost;
  const healthHost =
    rawHealthHost.includes(":") && !rawHealthHost.startsWith("[") ? `[${rawHealthHost}]` : rawHealthHost;
  const healthUrl = `${lanTls ? "https" : "http"}://${healthHost}:${port}/healthz`;

  let currentRelay: RelayProcessHandle | null = null;
  let stopped = false;
  let reloading = false;
  let activeReloads = 0;
  let stopPromise: Promise<void> | null = null;
  let fatalReported = false;
  let reloadChain: Promise<void> = Promise.resolve();
  let tunnelRef: Awaited<ReturnType<typeof startTunnel>> | null = null;
  const stopController = new AbortController();

  const stop = (): Promise<void> => {
    if (stopPromise) return stopPromise;
    stopped = true;
    stopController.abort();
    stopPromise = (async () => {
      await reloadChain.catch(() => {});
      const r = currentRelay;
      currentRelay = null;
      try {
        await r?.stop();
      } finally {
        await tunnelRef?.stop();
      }
    })();
    return stopPromise;
  };

  const handleFatal = (reason: string): void => {
    if (stopped || fatalReported) return;
    fatalReported = true;
    o.onLog(`serve: fatal child failure (${reason}); tearing down direct stack`);
    void stop().finally(() => {
      o.onFatal?.(reason);
    });
  };

  const tunnel = await startTunnel({
    provider: o.tunnel,
    localPort: port,
    onLog: o.onLog,
    onFatal: handleFatal,
    signal: o.signal,
    onUrlChange: (newUrl) => {
      if (stopped) return;
      // Reload the live embedded relay serialized against stop() so it advertises the rotated URL.
      activeReloads++;
      reloading = true;
      reloadChain = reloadChain.then(async () => {
        try {
          if (stopped) return;
          try {
            writeRelayConfig(
              relayConfigPath,
              buildRelayConfig({
                publicUrl: newUrl,
                port,
                dataDir: path.join(o.dataDir, "relay-data"),
                host: listenHost,
                tls: lanTls,
                logLevel: o.logLevel,
              }),
            );
          } catch (err) {
            o.onLog(`serve: failed to update relay.json with new tunnel URL: ${errMsg(err)}`);
          }
          const prev = currentRelay;
          currentRelay = null;
          await prev?.stop();
          if (stopped) return;
          const next = await startRelayProcess({
            command: relayCommand,
            configPath: relayConfigPath,
            healthUrl,
            ...(lanTls ? { tlsCertPath: lanTls.cert } : {}),
            onLog: o.onLog,
            onFatal: handleFatal,
            signal: stopController.signal,
            timeoutMs: o.healthTimeoutMs,
            env: sanitizeChildEnv(process.env, { RP_SERVE_CHILD: "1" }),
          });
          if (stopped) {
            await next.stop();
            return;
          }
          currentRelay = next;
          o.onUrlChange?.(newUrl);
        } catch (err) {
          if (stopped) return;
          const detail = errMsg(err);
          o.onLog(`serve: failed to reload embedded relay after URL change: ${detail}`);
          handleFatal(`relay reload failed after URL change: ${detail}`);
        } finally {
          activeReloads = Math.max(0, activeReloads - 1);
          reloading = activeReloads > 0;
        }
      });
    },
    command: o.tunnelCommand,
    run: o.tunnelRun,
    timeoutMs: o.tunnelTimeoutMs,
    lanHost: o.lanHost,
    networkInterfaces: o.networkInterfaces,
    tunnelToken: o.tunnelToken,
    publicUrl: o.publicUrl,
    tls: lanTls !== null,
  });
  tunnelRef = tunnel;

  try {
    const bootSignal = o.signal ? AbortSignal.any([o.signal, stopController.signal]) : stopController.signal;
    const bootPromise = (async () => {
      if (o.signal?.aborted || stopped) {
        throw new Error("direct mode startup aborted");
      }
      writeRelayConfig(
        relayConfigPath,
        buildRelayConfig({
          publicUrl: tunnel.publicUrl,
          port,
          dataDir: path.join(o.dataDir, "relay-data"),
          host: listenHost,
          tls: lanTls,
          logLevel: o.logLevel,
        }),
      );
      currentRelay = await startRelayProcess({
        command: relayCommand,
        configPath: relayConfigPath,
        healthUrl,
        ...(lanTls ? { tlsCertPath: lanTls.cert } : {}),
        onLog: o.onLog,
        onFatal: handleFatal,
        signal: bootSignal,
        timeoutMs: o.healthTimeoutMs,
        env: sanitizeChildEnv(process.env, { RP_SERVE_CHILD: "1" }),
      });
    })();
    reloadChain = bootPromise.catch(() => {});
    await bootPromise;
  } catch (err) {
    stopped = true;
    stopController.abort();
    await reloadChain.catch(() => {});
    await tunnel.stop();
    throw err;
  }

  return {
    get publicUrl() {
      return tunnel.publicUrl;
    },
    port,
    listenHost,
    ...(lanTls ? { tls: true } : {}),
    dataDir: o.dataDir,
    relayConfigPath,
    provider: o.tunnel,
    stopped: () => stopped || (!reloading && (currentRelay?.stopped() ?? true)) || tunnel.stopped(),
    stop,
  };
}

/** Polls the embedded relay until healthy; exported for `rp-host serve --check`. */
export { waitForHealth };

/** Friendly one-liner for the TUI and for logs. */
export function describeServe(h: ServeHandle): string {
  return `direct mode ready: ${h.publicUrl} (relay on ${h.listenHost ?? "127.0.0.1"}:${h.port}, tunnel ${h.provider}, data ${h.dataDir})`;
}
