// rp-host CLI: run | serve | install | uninstall | status | doctor | roots | init | agy-hook | agy-statusline | claude-hook
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, resolveInboxDir } from "../extension/config.js";
import { expandHome } from "../shared/platform.js";
// Only the serve stack is imported eagerly: `parseServeArgs` validates against `TUNNEL_PROVIDERS` at
// module scope. Every other host module stays lazy (`await import`) exactly as `origin/main` wrote it.
import { TUNNEL_PROVIDERS, resolveServeSettings, startServe } from "./serve/index.js";
const HELP = `rp-host — create Pi agents from the RP phone app

Usage: rp-host <command>
  run         Connect to the relay and serve spawn requests (default)
  serve       Direct mode: run an embedded relay behind a tunnel and print its public URL
              --tunnel <cloudflared|cloudflare-named|tailscale|tailscale-serve|lan|none>   tunnel provider (default from host.json)
              --funnel                                alias for --tunnel tailscale
              --no-tunnel                             alias for --tunnel none (loopback only)
              --port <port>                           preferred port for the embedded relay
              --host <lan-ip>                         explicit LAN IP/hostname for --tunnel lan (binds 0.0.0.0; HTTP by default, HTTPS with --tls-cert/--tls-key)
              --tls-cert <pem>                        TLS certificate PEM path for --tunnel lan HTTPS (or RP_SERVE_TLS_CERT)
              --tls-key <pem>                         TLS private key PEM path for --tunnel lan HTTPS (or RP_SERVE_TLS_KEY)
              --tunnel-token <token>                  Cloudflare named tunnel token (prefer RP_SERVE_TUNNEL_TOKEN env var)
              --public-url <https://...>              permanent HTTPS public URL for --tunnel cloudflare-named (or RP_SERVE_PUBLIC_URL)
              --data-dir <path>                       where the embedded relay keeps its data
              --relay-command <cmd>                   how to launch the relay (default: rp-relay)
              --relay-path <path>                     path to a relay dist/cli/index.js
  install     Install as a service (systemd --user / Task Scheduler at logon / launchd)
  uninstall   Remove the service
  status      Show config, available backends and spawned agents
  doctor      Check service status, project folders and autostart / health
  roots       List / add <path> / remove <path> project folders the phone may browse
  init        Write a default ~/.config/rp/host.json if missing
  agy-hook        Antigravity CLI PreToolUse hook entrypoint
  agy-statusline  Antigravity CLI statusLine hook entrypoint
  claude-hook     Claude Code PreToolUse hook entrypoint

Requires the PC to be paired first (/rp pair inside Pi). Config: host.json next to RP's config.json.`;
const INBOX_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
export const INBOX_CLEANUP_INTERVAL_MS = 12 * 60 * 60 * 1000;
export function cleanupExpiredInboxFiles(inboxDir, now = Date.now()) {
    let dirs;
    try {
        dirs = fs.readdirSync(inboxDir, { withFileTypes: true });
    }
    catch {
        return;
    }
    const cutoff = now - INBOX_RETENTION_MS;
    for (const d of dirs) {
        if (!d.isDirectory())
            continue;
        const convPath = path.join(inboxDir, d.name);
        let entries;
        try {
            entries = fs.readdirSync(convPath, { withFileTypes: true });
        }
        catch {
            continue;
        }
        let remaining = entries.length;
        for (const f of entries) {
            if (!f.isFile())
                continue;
            const fp = path.join(convPath, f.name);
            try {
                const st = fs.statSync(fp);
                if (st.mtimeMs < cutoff) {
                    fs.unlinkSync(fp);
                    remaining--;
                }
            }
            catch {
                /* best effort */
            }
        }
        if (remaining <= 0) {
            try {
                fs.rmdirSync(convPath);
            }
            catch {
                /* ignore non-empty */
            }
        }
    }
}
export async function cleanupExpiredInboxFilesAsync(inboxDir, now = Date.now()) {
    let dirs;
    try {
        dirs = await fsp.readdir(inboxDir, { withFileTypes: true });
    }
    catch {
        return;
    }
    const cutoff = now - INBOX_RETENTION_MS;
    for (const d of dirs) {
        if (!d.isDirectory())
            continue;
        const convPath = path.join(inboxDir, d.name);
        let entries;
        try {
            entries = await fsp.readdir(convPath, { withFileTypes: true });
        }
        catch {
            continue;
        }
        let remaining = entries.length;
        for (const f of entries) {
            if (!f.isFile())
                continue;
            const fp = path.join(convPath, f.name);
            try {
                const st = await fsp.stat(fp);
                if (st.mtimeMs < cutoff) {
                    await fsp.unlink(fp);
                    remaining--;
                }
            }
            catch {
                /* best effort */
            }
        }
        if (remaining <= 0) {
            try {
                await fsp.rmdir(convPath);
            }
            catch {
                /* ignore non-empty */
            }
        }
    }
}
export function scheduleInboxCleanup(inboxDir, intervalMs = INBOX_CLEANUP_INTERVAL_MS) {
    cleanupExpiredInboxFiles(inboxDir);
    const timer = setInterval(() => cleanupExpiredInboxFiles(inboxDir), intervalMs);
    timer.unref?.();
    return timer;
}
/** Parses `serve` flags; an unknown tunnel provider fails with the accepted list. */
export function parseServeArgs(argv) {
    const out = {};
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        const [flag, inline] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
        const value = () => {
            const v = inline ?? argv[++i];
            if (!v)
                throw new Error(`${flag} requires a value`);
            return v;
        };
        if (flag === "--tunnel" || flag === "--no-tunnel" || flag === "--funnel") {
            const tunnel = flag === "--no-tunnel" ? "none" : flag === "--funnel" ? "tailscale" : value();
            const normalized = tunnel.trim().toLowerCase();
            if (!TUNNEL_PROVIDERS.includes(normalized)) {
                throw new Error(`unknown tunnel \"${tunnel}\" (expected ${TUNNEL_PROVIDERS.join(", ")})`);
            }
            out.tunnel = normalized;
        }
        else if (flag === "--port") {
            const raw = value();
            const parsed = Number(raw);
            if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
                throw new Error(`invalid --port \"${raw}\" (expected integer 1-65535)`);
            }
            out.port = parsed;
        }
        else if (flag === "--host")
            out.host = value();
        else if (flag === "--tls-cert")
            out.tlsCert = value();
        else if (flag === "--tls-key")
            out.tlsKey = value();
        else if (flag === "--tunnel-token")
            out.tunnelToken = value();
        else if (flag === "--public-url")
            out.publicUrl = value();
        else if (flag === "--data-dir")
            out.dataDir = value();
        else if (flag === "--relay-command")
            out.relayCommand = value();
        else if (flag === "--relay-path")
            out.relayPath = value();
        else
            throw new Error(`unknown serve option \"${arg}\"`);
    }
    return out;
}
export const STDIN_READ_TIMEOUT_MS = 5_000;
export const SHUTDOWN_GRACE_MS = 1_500;
export function readStdinText(maxBytes = 2 * 1024 * 1024, timeoutMs = STDIN_READ_TIMEOUT_MS, stream = process.stdin) {
    return new Promise((resolve) => {
        const chunks = [];
        let total = 0;
        let done = false;
        const finish = () => {
            if (done)
                return;
            done = true;
            clearTimeout(timer);
            stream.off("data", onData);
            stream.off("end", finish);
            stream.off("close", finish);
            stream.off("error", finish);
            try {
                stream.pause?.();
            }
            catch {
                /* ignore */
            }
            resolve(Buffer.concat(chunks, total).toString("utf8"));
        };
        const onData = (chunk) => {
            if (done)
                return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
            const remaining = maxBytes - total;
            if (remaining <= 0) {
                finish();
                return;
            }
            const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
            total += slice.length;
            chunks.push(slice);
            if (total >= maxBytes)
                finish();
        };
        const timer = setTimeout(finish, timeoutMs);
        timer.unref?.();
        stream.on("data", onData);
        stream.once("end", finish);
        stream.once("close", finish);
        stream.once("error", finish);
        stream.resume?.();
    });
}
export async function main(argv, deps = {}) {
    const cmd = argv[0] ?? "run";
    const scriptPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "bin", "rp-host.mjs");
    switch (cmd) {
        case "-h":
        case "--help":
        case "help":
            console.log(HELP);
            return;
        case "serve": {
            const flags = parseServeArgs(argv.slice(1));
            if (flags.tunnelToken) {
                console.error("[rp-host] warning: passing --tunnel-token via CLI argv exposes it in process listings; prefer RP_SERVE_TUNNEL_TOKEN env var");
            }
            // Lazy, like every other host-config reader in this file: `origin/main` made those imports runtime-only.
            const { loadHostConfig } = await import("./config.js");
            const { cfg, error: hostCfgError } = loadHostConfig();
            if (hostCfgError) {
                console.error(`[rp-host] warning: ${hostCfgError}; continuing with defaults and CLI/env overrides`);
            }
            const cliServe = {
                ...(flags.tunnel ? { tunnel: flags.tunnel } : {}),
                ...(flags.relayCommand ? { relayCommand: flags.relayCommand } : {}),
                ...(flags.relayPath ? { relayPath: flags.relayPath } : {}),
                ...(flags.dataDir ? { dataDir: flags.dataDir } : {}),
                ...(flags.host ? { lanHost: flags.host } : {}),
                ...(flags.tunnelToken ? { tunnelToken: flags.tunnelToken } : {}),
                ...(flags.publicUrl ? { publicUrl: flags.publicUrl } : {}),
                ...(flags.tlsCert ? { tlsCert: flags.tlsCert } : {}),
                ...(flags.tlsKey ? { tlsKey: flags.tlsKey } : {}),
            };
            const settings = resolveServeSettings({ serve: cfg.serve }, process.env, process.platform, cliServe);
            const startupAc = new AbortController();
            let stopSignalResolved = false;
            let resolveStopSignal;
            const signalWait = new Promise((resolve) => {
                resolveStopSignal = () => {
                    if (stopSignalResolved)
                        return;
                    stopSignalResolved = true;
                    resolve();
                };
            });
            const onStopSignal = () => {
                startupAc.abort();
                resolveStopSignal();
            };
            // Attach signal handlers BEFORE starting children so mid-flight SIGINT/SIGTERM tears down cleanly.
            if (!deps.waitForStop) {
                process.on("SIGINT", onStopSignal);
                process.on("SIGTERM", onStopSignal);
            }
            let fatalReason = null;
            let resolveFatal;
            const fatalWait = new Promise((resolve) => {
                resolveFatal = resolve;
            });
            let serveRef = null;
            try {
                const runServe = deps.startServe ?? startServe;
                const serve = await runServe({
                    ...settings,
                    ...(flags.port !== undefined ? { preferredPort: flags.port, strictPort: true } : {}),
                    onLog: (m) => console.error(`[rp-host] ${m}`),
                    onUrlChange: (newUrl) => {
                        if (!serveRef)
                            return;
                        console.log(JSON.stringify({
                            publicUrl: newUrl,
                            port: serveRef.port,
                            dataDir: serveRef.dataDir,
                            tunnel: serveRef.provider,
                            urlChanged: true,
                        }));
                    },
                    onFatal: (reason) => {
                        fatalReason = reason;
                        console.error(`[rp-host] fatal: ${reason}`);
                        resolveFatal();
                    },
                    signal: startupAc.signal,
                });
                serveRef = serve;
                if (startupAc.signal.aborted) {
                    await serve.stop();
                    return;
                }
                // Machine-readable readiness line: the extension parses it to paint the pairing QR (T6).
                console.log(JSON.stringify({ publicUrl: serve.publicUrl, port: serve.port, dataDir: serve.dataDir, tunnel: serve.provider }));
                await Promise.race([deps.waitForStop ? deps.waitForStop() : signalWait, fatalWait]);
                await serve.stop();
                if (fatalReason) {
                    process.exitCode = 1;
                }
            }
            finally {
                if (!deps.waitForStop) {
                    process.off("SIGINT", onStopSignal);
                    process.off("SIGTERM", onStopSignal);
                }
            }
            return;
        }
        case "agy-hook": {
            const [{ runAgyHook }, stdinText] = await Promise.all([
                import("./bridge/agy-hooks.js"),
                readStdinText(),
            ]);
            const { cfg } = loadConfig();
            const rawEv = argv[1];
            const hookEvent = rawEv === "Stop" || rawEv === "SessionStart" ? rawEv : "PreToolUse";
            const decision = await runAgyHook(cfg, stdinText, undefined, undefined, hookEvent);
            process.stdout.write(JSON.stringify(decision) + "\n");
            return;
        }
        case "agy-statusline": {
            const [{ runAgyStatusline }, stdinText] = await Promise.all([
                import("./bridge/agy-statusline.js"),
                readStdinText(),
            ]);
            const out = runAgyStatusline(stdinText);
            if (out)
                process.stdout.write(out);
            return;
        }
        case "claude-hook": {
            const [{ runClaudeHook }, stdinText] = await Promise.all([
                import("./bridge/claude-hooks.js"),
                readStdinText(),
            ]);
            const { cfg } = loadConfig();
            const output = await runClaudeHook(cfg, stdinText);
            process.stdout.write(JSON.stringify(output) + "\n");
            return;
        }
        case "init": {
            const { loadHostConfig, writeDefaultHostConfig } = await import("./config.js");
            const { path: p, exists, error } = loadHostConfig();
            if (error) {
                throw new Error(`refusing to overwrite ${p}: ${error}`);
            }
            if (exists)
                console.log(`already exists: ${p}`);
            else {
                writeDefaultHostConfig(p);
                console.log(`written: ${p}`);
            }
            return;
        }
        case "roots": {
            const { addRoot, loadHostConfig, missingRoots, NO_ROOTS_HINT, removeRoot } = await import("./config.js");
            const { cfg, path: hp, error: hostCfgError } = loadHostConfig();
            const [sub, target] = [argv[1] ?? "list", argv[2]];
            if (sub === "list") {
                if (hostCfgError) {
                    console.error(`[rp-host] warning: ${hostCfgError}`);
                }
                for (const r of cfg.roots)
                    console.log(`${fs.existsSync(r) ? "ok     " : "missing"} ${r}`);
                if (missingRoots(cfg))
                    console.log(NO_ROOTS_HINT);
                process.exitCode = hostCfgError || missingRoots(cfg) ? 1 : 0;
                return;
            }
            if ((sub === "add" || sub === "remove") && target) {
                const roots = sub === "add" ? addRoot(hp, target) : removeRoot(hp, target);
                console.log(`${sub === "add" ? "added" : "removed"}: ${path.resolve(expandHome(target))}`);
                console.log(`roots: ${roots.length ? roots.join(", ") : "(default / autodetect)"}`);
                console.log("restart rp-host to apply: `rp-host install` (or restart the service)");
                return;
            }
            throw new Error("usage: rp-host roots [list | add <path> | remove <path>]");
        }
        case "install": {
            const [{ installService, resolveStableNodePath }, { installAgyHooks }, { installAgyStatusline }, { installClaudeHooks }] = await Promise.all([
                import("./service.js"),
                import("./bridge/agy-hooks.js"),
                import("./bridge/agy-statusline.js"),
                import("./bridge/claude-hooks.js"),
            ]);
            const stableNode = resolveStableNodePath(process.env, process.platform);
            const { cfg: rpCfg } = loadConfig();
            try {
                installAgyHooks(stableNode, scriptPath, undefined, process.platform, rpCfg.gate.agyTools);
            }
            catch {
                /* best effort */
            }
            try {
                installAgyStatusline(stableNode, scriptPath);
            }
            catch {
                /* best effort */
            }
            try {
                if (fs.existsSync(path.join(os.homedir(), ".claude"))) {
                    installClaudeHooks(stableNode, scriptPath);
                }
            }
            catch {
                /* best effort */
            }
            console.log(await installService({ nodePath: process.execPath, scriptPath, platform: process.platform }));
            return;
        }
        case "uninstall": {
            const { uninstallService } = await import("./service.js");
            console.log(await uninstallService(process.platform));
            return;
        }
        case "doctor": {
            const [{ inspectService, resolveStableNodePath }, { loadHostConfig, missingRoots, NO_ROOTS_HINT }] = await Promise.all([
                import("./service.js"),
                import("./config.js"),
            ]);
            const spec = {
                nodePath: resolveStableNodePath(process.env, process.platform),
                scriptPath,
                platform: process.platform,
            };
            const inspection = await inspectService(spec);
            const { cfg: hostCfg, error: hostCfgError } = loadHostConfig();
            const hasMissingRoots = missingRoots(hostCfg);
            const problems = [];
            if (!inspection.installed)
                problems.push("service is not installed");
            if (inspection.enabled === false)
                problems.push("service is disabled");
            if (!inspection.running)
                problems.push("service is not running");
            if (inspection.stale)
                problems.push(inspection.staleReason ?? "service configuration is stale");
            if (!inspection.nodePathValid)
                problems.push("node path is invalid or stale");
            if (!inspection.scriptPathValid)
                problems.push("host script path is missing");
            if (inspection.platform === "linux" && inspection.details?.linger !== true)
                problems.push("systemd user lingering is disabled");
            if (hostCfgError)
                problems.push(hostCfgError);
            if (hasMissingRoots)
                problems.push(NO_ROOTS_HINT);
            const healthy = problems.length === 0;
            const status = healthy ? "OK" : "PROBLEM";
            if (argv.includes("--json")) {
                console.log(JSON.stringify({
                    status,
                    healthy,
                    ...inspection,
                    roots: hostCfg.roots,
                    missingRoots: hasMissingRoots,
                    problems,
                    ...(hostCfgError ? { hostConfigError: hostCfgError } : {}),
                }, null, 2));
            }
            else {
                console.log(`Platform: ${inspection.platform}`);
                console.log(`Installed: ${inspection.installed ? "yes" : "no"}`);
                if (inspection.enabled !== undefined)
                    console.log(`Enabled: ${inspection.enabled ? "yes" : "no"}`);
                console.log(`Running: ${inspection.running ? "yes" : "no"}`);
                console.log(`Node Path: ${inspection.nodePath ?? "not reported"} (${inspection.nodePathValid ? "valid" : "invalid/stale"})`);
                console.log(`Script Path: ${inspection.scriptPath ?? "not reported"} (${inspection.scriptPathValid ? "valid" : "missing"})`);
                console.log(`Stale: ${inspection.stale ? "yes" : "no"}`);
                if (inspection.staleReason)
                    console.log(`Stale Reason: ${inspection.staleReason}`);
                if (hostCfgError)
                    console.log(`Host Config Error: ${hostCfgError}`);
                for (const root of hostCfg.roots)
                    console.log(`Roots: ${root} (${fs.existsSync(root) ? "found" : "missing"})`);
                if (inspection.platform === "linux") {
                    console.log(`Linger: ${inspection.details?.linger === true ? "enabled" : "disabled"}`);
                    if (inspection.details?.lingerError)
                        console.log(`Linger Error: ${inspection.details.lingerError}`);
                }
                if (inspection.details && Object.keys(inspection.details).length > 0)
                    console.log(`Details: ${JSON.stringify(inspection.details)}`);
                console.log(`Status: ${status}`);
                for (const problem of problems)
                    console.log(`Problem: ${problem}`);
            }
            process.exitCode = healthy ? 0 : 1;
            return;
        }
        case "status": {
            const [{ loadHostConfig }, { HostManager }] = await Promise.all([
                import("./config.js"),
                import("./manager.js"),
            ]);
            const { cfg: host, path: hp, exists, error: hostCfgError } = loadHostConfig();
            if (hostCfgError) {
                console.error(`[rp-host] warning: ${hostCfgError}`);
            }
            const mgr = new HostManager(host);
            const rep = await mgr.detect(true);
            console.log(JSON.stringify({
                hostConfig: hp,
                exists,
                ...(hostCfgError ? { hostConfigError: hostCfgError } : {}),
                roots: host.roots,
                launchers: host.launchers,
                backends: rep,
                default: await mgr.defaultBackend(),
                spawned: mgr.list(),
            }, null, 2));
            return;
        }
        case "run": {
            const { cfg } = loadConfig();
            if (!cfg.relayUrl || !cfg.machineId || !cfg.machineToken)
                throw new Error("this PC is not paired: run `/rp pair <url> <code>` inside Pi first");
            const [{ loadHostConfig, writeDefaultHostConfig }, { HostConnection }, { HerdrAgentBridge }, { HerdrAdapter }, { RexAdapter }, { run: realRun }, { HostManager }, { disposeGentleServerHolds },] = await Promise.all([
                import("./config.js"),
                import("./connection.js"),
                import("./herdr-bridge.js"),
                import("./bridge/multiplexer.js"),
                import("./bridge/rex-adapter.js"),
                import("./runner.js"),
                import("./manager.js"),
                import("./gentle-shell-server.js"),
            ]);
            const { cfg: host, path: hp, exists, error: hostCfgError } = loadHostConfig();
            if (hostCfgError) {
                console.error(`[rp-host] warning: ${hostCfgError}; refusing to overwrite ${hp}`);
            }
            else if (!exists) {
                try {
                    writeDefaultHostConfig(hp);
                    fs.chmodSync(hp, 0o600);
                }
                catch {
                    /* ignore */
                }
            }
            const inboxDir = resolveInboxDir(cfg);
            const inboxInitialTimer = setTimeout(() => {
                void cleanupExpiredInboxFilesAsync(inboxDir);
            }, 5_000);
            inboxInitialTimer.unref?.();
            const inboxCleanupTimer = setInterval(() => {
                void cleanupExpiredInboxFilesAsync(inboxDir);
            }, INBOX_CLEANUP_INTERVAL_MS);
            inboxCleanupTimer.unref?.();
            let bridge;
            const manager = new HostManager(host, {
                onLog: (m) => console.error(`[rp-host] ${m}`),
                onPaneClosed: (paneId) => bridge?.notifyPaneClosed(paneId),
                onSpawn: (rec) => {
                    if (rec.backend === "herdr" || rec.backend === "rex")
                        void bridge?.triggerPoll();
                },
                acpRelay: {
                    relayUrl: cfg.relayUrl,
                    machineId: cfg.machineId,
                    token: cfg.machineToken,
                    rpCfg: cfg,
                    onLog: (m) => console.error(`[rp-host] ${m}`),
                },
            });
            let stopping = false;
            let stop = (_exitCode = 0) => { };
            const conn = new HostConnection({
                relayUrl: cfg.relayUrl,
                machineId: cfg.machineId,
                token: cfg.machineToken,
                cfg: host,
                manager,
                redactContent: cfg.redactContent,
                resolveTerminalPane: (paneId, backend) => bridge?.resolveTerminalPane(paneId, backend) ?? null,
                resolveTerminalAdapter: (backend) => bridge?.getAdapter(backend) ?? null,
                getActiveDevPorts: () => bridge?.getActiveDevPorts() ?? new Set(),
                onLog: (m) => console.error(`[rp-host] ${m}`),
                onFatal: (code, reason) => {
                    console.error(`[rp-host] fatal host connection error (${code}): ${reason}; exiting`);
                    stop(1);
                },
            });
            bridge = new HerdrAgentBridge({
                relayUrl: cfg.relayUrl,
                machineId: cfg.machineId,
                token: cfg.machineToken,
                cfg,
                herdrSession: host.herdrSession,
                adapters: [
                    new HerdrAdapter({ runner: realRun, herdrSession: host.herdrSession }),
                    new RexAdapter({ runner: realRun, rexServer: host.rexServer }),
                ],
                onLog: (m) => console.error(`[rp-host] ${m}`),
            });
            let resolveShutdown;
            const shutdownDone = new Promise((resolve) => {
                resolveShutdown = resolve;
            });
            const onSig = () => stop(0);
            stop = (exitCode = 0) => {
                if (stopping)
                    return;
                stopping = true;
                process.exitCode = exitCode;
                process.off("SIGINT", onSig);
                process.off("SIGTERM", onSig);
                clearTimeout(inboxInitialTimer);
                clearInterval(inboxCleanupTimer);
                manager.stopAllAcpSessions();
                disposeGentleServerHolds();
                bridge?.stop();
                conn.stop();
                // Allow bounded grace window so child SIGKILL escalations (gentle-shell-server 400ms,
                // rex 500ms, ws terminate 500ms, agy-acp 1000ms) and close frames complete before forced exit.
                const exitTimer = setTimeout(() => process.exit(exitCode), SHUTDOWN_GRACE_MS);
                exitTimer.unref?.();
                resolveShutdown();
            };
            conn.start();
            bridge.start();
            console.error(`[rp-host] running (roots: ${host.roots.join(", ")})`);
            process.on("SIGINT", onSig);
            process.on("SIGTERM", onSig);
            await shutdownDone;
            return;
        }
        default:
            console.error(HELP);
            throw new Error(`unknown command "${cmd}"`);
    }
}
