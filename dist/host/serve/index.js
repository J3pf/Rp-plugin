import os from "node:os";
import path from "node:path";
import { configDir, expandHome } from "../../shared/platform.js";
import { buildRelayConfig, pickFreePort, resolveRelayCommand, startRelayProcess, waitForHealth, writeRelayConfig, } from "./relay.js";
import { startTunnel } from "./tunnel.js";
export const TUNNEL_PROVIDERS = [
    "cloudflared",
    "cloudflare-named",
    "tailscale",
    "tailscale-serve",
    "lan",
    "none",
];
const PROVIDER_HINT = TUNNEL_PROVIDERS.join(", ");
function cleanOptional(value) {
    if (typeof value !== "string")
        return null;
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
}
function validateTlsPair(certRaw, keyRaw) {
    const cert = cleanOptional(certRaw);
    const key = cleanOptional(keyRaw);
    if ((cert && !key) || (!cert && key)) {
        throw new Error("serve TLS requires both --tls-cert and --tls-key (or RP_SERVE_TLS_CERT + RP_SERVE_TLS_KEY / serve.tlsCert + serve.tlsKey)");
    }
    if (!cert || !key)
        return null;
    return {
        cert: path.resolve(expandHome(cert, os.homedir())),
        key: path.resolve(expandHome(key, os.homedir())),
    };
}
/**
 * Resolves the embedded stack settings: explicit environment overrides win over `host.json`,
 * and the relay data lives under the RP config directory so it survives upgrades.
 */
export function resolveServeSettings(host, env = process.env, platform = process.platform) {
    const cfg = host.serve ?? {};
    const tunnelRaw = env.RP_SERVE_TUNNEL ?? cfg.tunnel ?? "cloudflared";
    const tunnel = String(tunnelRaw).trim().toLowerCase();
    if (!TUNNEL_PROVIDERS.includes(tunnel)) {
        throw new Error(`unknown serve.tunnel "${String(tunnelRaw)}" (expected ${PROVIDER_HINT})`);
    }
    const tls = validateTlsPair(cleanOptional(env.RP_SERVE_TLS_CERT) ?? cleanOptional(cfg.tlsCert), cleanOptional(env.RP_SERVE_TLS_KEY) ?? cleanOptional(cfg.tlsKey));
    const dataDir = env.RP_SERVE_DATA_DIR ?? cfg.dataDir ?? path.join(configDir(env, platform, os.homedir()), "direct");
    return {
        tunnel,
        relayCommand: env.RP_SERVE_RELAY_COMMAND ?? cfg.relayCommand ?? null,
        relayPath: cfg.relayPath ?? env.RP_SERVE_RELAY_PATH ?? env.RP_RELAY_PATH ?? null,
        dataDir: path.resolve(dataDir),
        lanHost: cleanOptional(env.RP_SERVE_LAN_HOST) ?? cleanOptional(cfg.lanHost),
        tunnelToken: cleanOptional(env.RP_SERVE_TUNNEL_TOKEN) ?? cleanOptional(cfg.tunnelToken),
        publicUrl: cleanOptional(env.RP_SERVE_PUBLIC_URL) ?? cleanOptional(cfg.publicUrl),
        tlsCert: tls?.cert ?? null,
        tlsKey: tls?.key ?? null,
    };
}
/**
 * Boots the "direct mode" stack: tunnel first (so its URL can be baked into the relay config),
 * then the relay as a supervised child. A failure anywhere tears the whole stack down.
 */
export async function startServe(o) {
    const tlsPair = validateTlsPair(o.tlsCert, o.tlsKey);
    const lanTls = o.tunnel === "lan" ? tlsPair : null;
    const listenHost = o.host ?? (o.tunnel === "lan" ? "0.0.0.0" : "127.0.0.1");
    const strictPort = o.strictPort ?? (o.tunnel === "cloudflare-named" && o.preferredPort !== undefined);
    const port = await pickFreePort(listenHost, o.preferredPort, { strictPort });
    const relayConfigPath = path.join(o.dataDir, "relay.json");
    const tunnel = await startTunnel({
        provider: o.tunnel,
        localPort: port,
        onLog: o.onLog,
        onUrlChange: (newUrl) => {
            try {
                writeRelayConfig(relayConfigPath, buildRelayConfig({
                    publicUrl: newUrl,
                    port,
                    dataDir: path.join(o.dataDir, "relay-data"),
                    host: listenHost,
                    tls: lanTls,
                    logLevel: o.logLevel,
                }));
            }
            catch (err) {
                o.onLog(`serve: failed to update relay.json with new tunnel URL: ${err.message}`);
            }
            o.onUrlChange?.(newUrl);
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
    let relay;
    try {
        writeRelayConfig(relayConfigPath, buildRelayConfig({
            publicUrl: tunnel.publicUrl,
            port,
            dataDir: path.join(o.dataDir, "relay-data"),
            host: listenHost,
            tls: lanTls,
            logLevel: o.logLevel,
        }));
        relay = await startRelayProcess({
            command: resolveRelayCommand({ relayCommand: o.relayCommand, relayPath: o.relayPath }),
            configPath: relayConfigPath,
            healthUrl: `${lanTls ? "https" : "http"}://127.0.0.1:${port}/healthz`,
            ...(lanTls ? { tlsCertPath: lanTls.cert } : {}),
            onLog: o.onLog,
            timeoutMs: o.healthTimeoutMs,
            env: { ...process.env, RP_SERVE_CHILD: "1" },
        });
    }
    catch (err) {
        await tunnel.stop();
        throw err;
    }
    let stopped = false;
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
        stopped: () => stopped,
        stop: async () => {
            if (stopped)
                return;
            stopped = true;
            await relay.stop();
            await tunnel.stop();
        },
    };
}
/** Polls the embedded relay until healthy; exported for `rp-host serve --check`. */
export { waitForHealth };
/** Friendly one-liner for the TUI and for logs. */
export function describeServe(h) {
    return `direct mode ready: ${h.publicUrl} (relay on ${h.listenHost ?? "127.0.0.1"}:${h.port}, tunnel ${h.provider}, data ${h.dataDir})`;
}
