// /rp pair|status|doctor|on|off|gate|test|unpair  (PLAN §11)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import dns from "node:dns/promises";
import { createRelayWebSocket, httpRequest, toHttpUrl, toWsUrl } from "../shared/http.js";
import { CLOSE } from "../shared/protocol.js";
import { machineKeyPath, piHomes } from "../shared/platform.js";
import { keyFingerprint, loadOrCreateMachineIdentity, readDevicePins } from "../shared/e2e/identity.js";
import { errMsg, splitCommand } from "../shared/util.js";
import { GATE_MODES, updateConfigFile } from "./config.js";
import { beginDirectStartup, isDirectGenCurrent, setActiveDirect, startDirectMode, stopActiveDirect } from "./direct.js";
import { pairMachine } from "./pair.js";
import { loadHostConfig } from "../host/config.js";
import { resolveServeSettings } from "../host/serve/index.js";
import { detectGentleVersion, gentleRangeLabel, gentleVersionSupported, hasGentleAskTools } from "./compat.js";
import { promptContext } from "./prompts/classify.js";
function resolveMachineKeyPath(cfgPath) {
    return cfgPath ? path.join(path.dirname(cfgPath), "machine.key") : machineKeyPath();
}
function isDirectRelayActive(cfg) {
    if (!cfg.direct)
        return false;
    const directLoopback = cfg.direct.port > 0 ? `http://127.0.0.1:${cfg.direct.port}` : null;
    const directPublic = cfg.direct.publicUrl || null;
    return Boolean((directLoopback && cfg.relayUrl === directLoopback) || (directPublic && cfg.relayUrl === directPublic));
}
export const PLUGIN_PACKAGE = "@j3pf/pi-rp";
export const PLUGIN_GIT_SOURCE = "git:github.com/J3pf/Rp-plugin";
/** Flags that take a value; everything else is a boolean switch. */
const VALUE_FLAGS = ["name", "context", "tunnel", "data-dir", "relay-path", "relay-command", "port", "host", "tunnel-token", "public-url", "tls-cert", "tls-key"];
const SUBCOMMANDS = ["pair", "serve", "status", "doctor", "on", "off", "e2e", "gate", "test", "unpair", "device"];
const DEVICE_USAGE = [
    "RP device — confianza de dispositivos cifrados.",
    "  /rp device trust                 lista dispositivos fijados y huellas SHA-256 completas",
    "  /rp device re-pair <deviceId>    confirma una nueva clave para un dispositivo",
    "La primera clave se confía al recibirla por primera vez del relay; un cambio exige re-emparejar.",
].join("\n");
/** Split a command line honoring single/double quotes. */
export const tokenize = splitCommand;
export function parseFlags(tokens) {
    const positional = [];
    const flags = {};
    for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        if (t.startsWith("--")) {
            const eq = t.indexOf("=");
            if (eq > 0)
                flags[t.slice(2, eq)] = t.slice(eq + 1);
            else if (tokens[i + 1] !== undefined && !tokens[i + 1].startsWith("--") && VALUE_FLAGS.includes(t.slice(2)))
                flags[t.slice(2)] = tokens[++i];
            else
                flags[t.slice(2)] = true;
        }
        else
            positional.push(t);
    }
    return { positional, flags };
}
export function registerCommands(pi, hooks) {
    pi.registerCommand("rp", {
        description: "RP: pair|serve|status|doctor|on|off|e2e|gate|test|unpair|device trust|device re-pair <deviceId>",
        getArgumentCompletions: (prefix) => {
            const items = SUBCOMMANDS.filter((s) => s.startsWith(prefix.trim())).map((s) => ({ value: s, label: s }));
            return items.length ? items : null;
        },
        handler: async (args, ctx) => {
            const tokens = tokenize(args ?? "");
            const sub = tokens.shift() ?? "status";
            try {
                switch (sub) {
                    case "pair":
                        return await cmdPair(hooks, tokens, ctx);
                    case "serve":
                        return await cmdServe(pi, hooks, tokens, ctx);
                    case "status":
                        return cmdStatus(hooks, ctx);
                    case "doctor":
                        return await cmdDoctor(pi, hooks, ctx);
                    case "on":
                        return await cmdOn(hooks, ctx);
                    case "off":
                        return await cmdOff(hooks, tokens, ctx);
                    case "e2e":
                        return await cmdE2e(hooks, tokens, ctx);
                    case "gate":
                        return cmdGate(hooks, tokens, ctx);
                    case "test":
                        return await cmdTest(hooks, ctx);
                    case "unpair":
                        return await cmdUnpair(hooks, ctx);
                    case "device":
                        return await cmdDevice(hooks, tokens, ctx);
                    default:
                        ctx.ui.notify(`RP: subcomando desconocido "${sub}". Usa: ${SUBCOMMANDS.join(" | ")}`, "warning");
                }
            }
            catch (e) {
                ctx.ui.notify(`RP ${sub}: ${errMsg(e)}`, "error");
            }
        },
    });
}
// ---------- device trust / explicit re-pair ----------
async function cmdDevice(h, tokens, ctx) {
    const { positional } = parseFlags(tokens);
    const action = positional[0];
    if (action === "trust") {
        const pins = h.getRuntime()?.devicePins() ?? readDevicePins(resolveMachineKeyPath(h.cfgPath));
        if (!pins.length) {
            ctx.ui.notify("RP: todavía no hay dispositivos fijados; la primera clave recibida del relay se confiará en su primer uso.", "info");
            return;
        }
        const rows = pins.map((pin) => `  ${pin.deviceId} · SHA-256 ${keyFingerprint(pin.pubkey)}`);
        ctx.ui.notify(`RP: dispositivos fijados (huellas SHA-256 completas):\n${rows.join("\n")}`, "info");
        return;
    }
    if (action !== "re-pair" || !positional[1]) {
        ctx.ui.notify(DEVICE_USAGE, "warning");
        return;
    }
    const deviceId = positional[1];
    const runtime = h.getRuntime();
    const candidate = runtime?.deviceRePairCandidate(deviceId);
    if (!runtime || !candidate) {
        ctx.ui.notify(!h.cfg.e2e
            ? "RP: el cifrado E2E está deshabilitado (/rp e2e on para activarlo)."
            : `RP: no hay una nueva clave anunciada para ${deviceId}; debe estar conectado el dispositivo que se va a re-emparejar.`, "warning");
        return;
    }
    if (!ctx.hasUI) {
        ctx.ui.notify("RP: re-emparejar requiere confirmación interactiva; no se cambió ninguna clave.", "warning");
        return;
    }
    const fingerprint = keyFingerprint(candidate.pubkey);
    const confirmed = await ctx.ui.confirm("RP: confirmar re-emparejamiento del dispositivo", `deviceId: ${deviceId}\nNueva huella SHA-256 completa: ${fingerprint}\n\nLa clave fijada será reemplazada. Confirma solo si quieres confiar en esta nueva clave.`);
    if (!confirmed) {
        ctx.ui.notify("RP: re-emparejamiento cancelado; la clave fijada no cambió.", "info");
        return;
    }
    if (!runtime.rePairDevice(deviceId, candidate.pubkey)) {
        ctx.ui.notify(`RP: la clave anunciada para ${deviceId} cambió durante la confirmación; vuelve a revisar /rp device trust.`, "error");
        return;
    }
    ctx.ui.notify(`RP: dispositivo ${deviceId} re-emparejado con SHA-256 ${fingerprint}.`, "info");
}
// ---------- pair ----------
export { pairMachine };
async function cmdPair(h, tokens, ctx) {
    const { positional, flags } = parseFlags(tokens);
    let url = positional[0];
    let code = positional[1];
    if (!url && ctx.hasUI)
        url = (await ctx.ui.input("URL del relay", "https://relay.midominio.com")) ?? undefined;
    if (!code && ctx.hasUI)
        code = (await ctx.ui.input("Código de emparejamiento", "ABCD2345")) ?? undefined;
    if (!url || !code) {
        ctx.ui.notify("Uso: /rp pair <url> <código> [--name N] [--context personal|work|…]", "warning");
        return;
    }
    let name = typeof flags.name === "string" ? flags.name : undefined;
    let context = typeof flags.context === "string" ? flags.context : undefined;
    if (!name && ctx.hasUI)
        name = (await ctx.ui.input("Nombre de esta PC", os.hostname())) || os.hostname();
    if (!context && ctx.hasUI)
        context = (await ctx.ui.select("Contexto de esta PC", ["personal", "work", "otro…"])) ?? "personal";
    if (context === "otro…" && ctx.hasUI)
        context = (await ctx.ui.input("Contexto", "p. ej. cliente-x")) || "personal";
    let pubkey;
    if (h.cfg.e2e) {
        const keyFile = resolveMachineKeyPath(h.cfgPath);
        try {
            pubkey = loadOrCreateMachineIdentity(keyFile).identity.pubkey;
        }
        catch (err) {
            ctx.ui.notify(`RP: no se pudo cargar o crear la clave E2E en ${keyFile} (${errMsg(err)}). Emparejamiento cancelado para no continuar sin cifrado; corrige el archivo de clave o desactiva E2E con /rp e2e off.`, "error");
            return;
        }
    }
    const r = await pairMachine(url, code.trim().toUpperCase(), {
        hostname: os.hostname(),
        name,
        context,
        ...(pubkey ? { pubkey } : {}),
    });
    await stopActiveDirect();
    const saved = updateConfigFile(h.cfgPath, (c) => {
        c.relayUrl = url.replace(/\/+$/, "");
        c.machineId = r.machineId;
        c.machineToken = r.machineToken;
        c.machine = { name, context };
        c.direct = null;
        c.enabled = true;
    });
    Object.assign(h.cfg, {
        relayUrl: saved.relayUrl,
        machineId: saved.machineId,
        machineToken: saved.machineToken,
        machine: saved.machine,
        direct: null,
        enabled: true,
    });
    ctx.ui.notify(`RP: PC emparejada como "${name ?? os.hostname()}" (${context ?? "personal"}). Conectando…`, "info");
    await h.stopRuntime();
    h.startRuntime(ctx);
}
// ---------- serve (modo directo) ----------
/**
 * `/rp serve [--tunnel cloudflared|tailscale|none] [--funnel] [--data-dir <ruta>] [--name N]`
 *
 * Levanta el relay embebido detrás de un túnel, empareja esta PC contra él y pinta el QR v2 con
 * el que el móvil se conecta sin relay propio. El QR lo dibuja el CLI del relay (qrcode-terminal
 * vive allí, no aquí).
 */
/** `/rp serve help` — the command had no in-terminal surface at all, only README lines. */
const SERVE_USAGE = [
    "RP serve — modo directo: relay embebido detrás de un túnel, sin servidor propio.",
    "  /rp serve                              cloudflared (por defecto)",
    "  /rp serve --funnel                     Tailscale Funnel",
    "  /rp serve --tunnel <cloudflared|cloudflare-named|tailscale|tailscale-serve|lan|none>",
    "  /rp serve --port <puerto>              puerto preferido para el relay embebido",
    "  /rp serve --host <ip-lan>              IP/host LAN explícito para --tunnel lan",
    "  /rp serve --tls-cert <pem> --tls-key <pem>  TLS HTTPS opcional para --tunnel lan (o RP_SERVE_TLS_CERT / RP_SERVE_TLS_KEY)",
    "  /rp serve --tunnel-token <token>       token de Cloudflare Named Tunnel (o RP_SERVE_TUNNEL_TOKEN)",
    "  /rp serve --public-url <https://...>   URL HTTPS permanente para --tunnel cloudflare-named (o RP_SERVE_PUBLIC_URL)",
    "  /rp serve --data-dir <ruta>            dónde viven las claves y los datos del relay",
    "  /rp serve --name <nombre> --context <personal|work>",
    "  /rp serve --relay-path <ruta>          relay desde un clon concreto (dist/cli/index.js)",
    "  /rp serve --relay-command <cmd>        cómo lanzar el relay (por defecto: rp-relay)",
    "  /rp serve --no-e2e                     desactiva el cifrado E2E (enc1) activado por defecto en modo directo",
    "  --tunnel tailscale-serve expone HTTPS privado solo dentro de tu tailnet.",
    "  --tunnel lan expone HTTP en Wi-Fi local (requiere build debug/red local en la app) o HTTPS si pasas --tls-cert y --tls-key.",
    "  --tunnel none deja el relay sólo en loopback: sirve para probar en local, no para el móvil fuera de casa.",
].join("\n");
function capturePreviousRelay(cfg) {
    if (isDirectRelayActive(cfg)) {
        return cfg.direct?.previousRelay ? { ...cfg.direct.previousRelay } : null;
    }
    if (cfg.relayUrl || cfg.machineId || cfg.machineToken) {
        return {
            relayUrl: cfg.relayUrl,
            machineId: cfg.machineId,
            machineToken: cfg.machineToken,
            e2e: cfg.e2e,
        };
    }
    return null;
}
async function cmdServe(pi, h, tokens, ctx) {
    if (tokens.some((t) => t === "help" || t === "--help" || t === "-h")) {
        ctx.ui.notify(SERVE_USAGE, "info");
        return;
    }
    const { flags } = parseFlags(tokens);
    const flagTunnel = typeof flags.tunnel === "string" ? flags.tunnel : flags.funnel ? "tailscale" : undefined;
    let preferredPort;
    const explicitPort = flags.port !== undefined;
    if (explicitPort) {
        const rawPort = typeof flags.port === "string" ? flags.port.trim() : "";
        const parsedPort = Number(rawPort);
        if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
            ctx.ui.notify(`RP serve: puerto inválido "${String(flags.port)}" (esperado 1–65535)`, "error");
            return;
        }
        preferredPort = parsedPort;
    }
    else if (typeof h.cfg.direct?.port === "number" && Number.isInteger(h.cfg.direct.port) && h.cfg.direct.port >= 1 && h.cfg.direct.port <= 65535) {
        preferredPort = h.cfg.direct.port;
    }
    const hostServe = loadHostConfig().cfg.serve;
    const flagHost = typeof flags.host === "string" ? flags.host : undefined;
    const flagTunnelToken = typeof flags["tunnel-token"] === "string" ? flags["tunnel-token"] : undefined;
    const flagPublicUrl = typeof flags["public-url"] === "string" ? flags["public-url"] : undefined;
    const flagTlsCert = typeof flags["tls-cert"] === "string" ? flags["tls-cert"] : undefined;
    const flagTlsKey = typeof flags["tls-key"] === "string" ? flags["tls-key"] : undefined;
    if (flagTunnelToken) {
        ctx.ui.notify("RP serve: aviso — pasar --tunnel-token como argumento puede exponerlo en el historial/procesos; prefiere RP_SERVE_TUNNEL_TOKEN.", "warning");
    }
    const cliServe = {
        ...(flagTunnel ? { tunnel: flagTunnel } : {}),
        ...(typeof flags["relay-command"] === "string" ? { relayCommand: flags["relay-command"] } : {}),
        ...(typeof flags["relay-path"] === "string" ? { relayPath: flags["relay-path"] } : {}),
        ...(typeof flags["data-dir"] === "string" ? { dataDir: flags["data-dir"] } : {}),
        ...(flagHost ? { lanHost: flagHost } : {}),
        ...(flagTunnelToken ? { tunnelToken: flagTunnelToken } : {}),
        ...(flagPublicUrl ? { publicUrl: flagPublicUrl } : {}),
        ...(flagTlsCert ? { tlsCert: flagTlsCert } : {}),
        ...(flagTlsKey ? { tlsKey: flagTlsKey } : {}),
    };
    let settings;
    try {
        settings = resolveServeSettings({
            serve: {
                ...hostServe,
                dataDir: h.cfg.direct?.dataDir || hostServe.dataDir,
            },
        }, process.env, process.platform, cliServe);
    }
    catch (e) {
        ctx.ui.notify(`RP serve: ${errMsg(e)}`, "error");
        return;
    }
    // Stop any previously active direct-mode stack before starting a new one so processes and ports never leak.
    await stopActiveDirect();
    const startup = beginDirectStartup();
    const previousRelay = capturePreviousRelay(h.cfg);
    const name = typeof flags.name === "string" ? flags.name : (h.cfg.machine.name ?? os.hostname());
    const context = typeof flags.context === "string" ? flags.context : (h.cfg.machine.context ?? "personal");
    const previous = h.cfg.direct?.publicUrl;
    let activeEntry = null;
    let activeLocalUrl = null;
    let directStopped = false;
    let stopDirectPromise = null;
    const onUrlChange = (newUrl) => {
        if (directStopped)
            return;
        if (activeEntry)
            activeEntry.publicUrl = newUrl;
        try {
            if (fs.existsSync(h.cfgPath)) {
                const updated = updateConfigFile(h.cfgPath, (c) => {
                    if (activeLocalUrl && c.relayUrl !== activeLocalUrl)
                        return;
                    if (c.direct) {
                        c.direct.publicUrl = newUrl;
                        c.direct.updatedAt = new Date().toISOString();
                    }
                });
                if (!activeLocalUrl || h.cfg.relayUrl === activeLocalUrl) {
                    h.cfg.direct = updated.direct;
                }
            }
        }
        catch {
            /* best-effort config update */
        }
        try {
            ctx.ui.setStatus("rp", `RP: modo directo ${newUrl}`);
            ctx.ui.notify(`RP: el túnel cambió de URL a ${newUrl}. Ejecuta /rp serve si necesitas un nuevo QR.`, "warning");
        }
        catch {
            /* ctx may be stale */
        }
    };
    const envE2e = process.env.RP_E2E;
    const directE2e = flags["no-e2e"] === true
        ? false
        : flags.e2e === true
            ? true
            : envE2e === "0" || envE2e === "false"
                ? false
                : envE2e === "1" || envE2e === "true"
                    ? true
                    : h.cfg.e2e
                        ? true
                        : !(h.cfg.e2eExplicit === true && h.cfg.e2e === false);
    ctx.ui.setStatus("rp", "RP: levantando modo directo…");
    ctx.ui.notify(`RP serve: arrancando relay embebido y túnel ${settings.tunnel} (puede tardar unos segundos)…`, "info");
    const runDirect = h.startDirect ?? startDirectMode;
    let run;
    try {
        run = await runDirect({
            dataDir: settings.dataDir,
            e2e: directE2e,
            tunnel: settings.tunnel,
            relayCommand: settings.relayCommand,
            relayPath: settings.relayPath,
            ...(preferredPort !== undefined ? { preferredPort } : {}),
            ...(explicitPort ? { strictPort: true } : {}),
            ...(settings.lanHost ? { lanHost: settings.lanHost } : {}),
            ...(settings.tunnelToken ? { tunnelToken: settings.tunnelToken } : {}),
            ...(settings.publicUrl ? { publicUrl: settings.publicUrl } : {}),
            ...(settings.tlsCert ? { tlsCert: settings.tlsCert } : {}),
            ...(settings.tlsKey ? { tlsKey: settings.tlsKey } : {}),
            name,
            context,
            onLog: (line) => process.stderr.write(`[rp serve] ${line}\n`),
            onUrlChange,
            onFatal: (reason) => {
                if (directStopped)
                    return;
                try {
                    ctx.ui.setStatus("rp", undefined);
                    ctx.ui.notify(`RP serve se detuvo por error fatal: ${reason}`, "error");
                }
                catch {
                    /* ctx may be stale */
                }
                void stopActiveDirect();
            },
            signal: startup.signal,
        });
    }
    catch (e) {
        startup.finish();
        if (!startup.signal.aborted) {
            ctx.ui.setStatus("rp", undefined);
            ctx.ui.notify(`RP serve: ${errMsg(e)}`, "error");
        }
        return;
    }
    // If stopActiveDirect() ran while runDirect() was in flight, tear down immediately without touching config.
    if (startup.signal.aborted || !isDirectGenCurrent(startup.gen)) {
        try {
            await run.stop();
        }
        finally {
            startup.finish();
        }
        return;
    }
    activeLocalUrl = run.localUrl;
    const stopDirect = () => {
        if (stopDirectPromise)
            return stopDirectPromise;
        directStopped = true;
        stopDirectPromise = (async () => {
            try {
                await run.stop();
            }
            finally {
                if (previousRelay) {
                    try {
                        if (fs.existsSync(h.cfgPath)) {
                            const restored = updateConfigFile(h.cfgPath, (c) => {
                                if (c.relayUrl !== run.localUrl)
                                    return;
                                c.relayUrl = previousRelay.relayUrl;
                                c.machineId = previousRelay.machineId;
                                c.machineToken = previousRelay.machineToken;
                                if (typeof previousRelay.e2e === "boolean") {
                                    c.e2e = previousRelay.e2e;
                                }
                                if (c.direct) {
                                    delete c.direct.previousRelay;
                                }
                            });
                            if (h.cfg.relayUrl === run.localUrl) {
                                Object.assign(h.cfg, {
                                    relayUrl: restored.relayUrl,
                                    machineId: restored.machineId,
                                    machineToken: restored.machineToken,
                                    e2e: restored.e2e,
                                    direct: restored.direct,
                                });
                            }
                        }
                    }
                    catch {
                        /* best-effort config restore */
                    }
                }
            }
        })();
        return stopDirectPromise;
    };
    activeEntry = { publicUrl: run.publicUrl, stop: stopDirect };
    setActiveDirect(activeEntry);
    startup.finish();
    try {
        const saved = updateConfigFile(h.cfgPath, (c) => {
            // Esta PC habla con su propio relay por loopback: no hace falta salir al túnel.
            c.relayUrl = run.localUrl;
            c.machineId = run.machineId;
            c.machineToken = run.machineToken;
            c.machine = { name, context };
            c.e2e = directE2e;
            c.direct = {
                publicUrl: run.publicUrl,
                tunnel: run.tunnel,
                dataDir: run.dataDir,
                port: run.port,
                keyId: run.keyId,
                updatedAt: new Date().toISOString(),
                ...(previousRelay ? { previousRelay } : {}),
            };
            c.enabled = true;
        });
        Object.assign(h.cfg, {
            relayUrl: saved.relayUrl,
            machineId: saved.machineId,
            machineToken: saved.machineToken,
            machine: saved.machine,
            e2e: saved.e2e,
            direct: saved.direct,
            enabled: true,
        });
        ctx.ui.setStatus("rp", `RP: modo directo ${run.publicUrl}`);
        ctx.ui.notify(previous && previous !== run.publicUrl
            ? `RP: modo directo listo en ${run.publicUrl}. La URL cambió (antes ${previous}): vuelve a escanear el QR con la app.`
            : `RP: modo directo listo en ${run.publicUrl} (${run.tunnel}). Escanea el QR con la app.`, "info");
        if (run.tunnel === "lan" && !settings.tlsCert) {
            ctx.ui.notify("RP: --tunnel lan sin TLS usa http:// (requiere una compilación debug o red local en la app); pasa --tls-cert y --tls-key para HTTPS en builds release.", "warning");
        }
        if (run.machinePaired) {
            ctx.ui.notify(run.keyId
                ? `RP: esta PC quedó emparejada con su relay embebido (huella ${run.keyId}).`
                : "RP: esta PC quedó emparejada con su relay embebido (sin cifrado E2E).", "info");
        }
        await pi.sendMessage({
            customType: "rp-direct-qr",
            content: `Modo directo — ${run.publicUrl}\n\n${run.qr}\n\nRP: la app se empareja escaneando este QR; caduca en 10 minutos y es de un solo uso.`,
            display: true,
        });
        if (directStopped)
            return;
        await h.stopRuntime();
        if (directStopped)
            return;
        h.startRuntime(ctx);
    }
    catch (err) {
        await stopActiveDirect();
        try {
            ctx.ui.setStatus("rp", undefined);
        }
        catch {
            /* ctx may be stale */
        }
        throw err;
    }
}
// ---------- status ----------
export function formatStatus(h, rt) {
    const lines = [];
    if (h.cfgError) {
        lines.push(`Config: error al leer ${h.cfgPath} (${h.cfgError})`);
    }
    lines.push(`Relay: ${h.cfg.relayUrl ?? "(sin configurar)"}`);
    lines.push(`PC: ${h.cfg.machine.name ?? "?"} · contexto ${h.cfg.machine.context ?? "?"} · ${h.cfg.machineToken ? "emparejada" : "SIN emparejar (/rp pair)"}`);
    if (h.cfg.direct) {
        lines.push(`Modo directo: ${h.cfg.direct.publicUrl} · túnel ${h.cfg.direct.tunnel} · huella ${h.cfg.direct.keyId || "?"}`);
    }
    lines.push(`Habilitado: ${h.cfg.enabled ? "sí" : "no"} · E2E: ${h.cfg.e2e ? "sí" : "no"} · redactContent: ${h.cfg.redactContent}`);
    if (!rt) {
        lines.push("Runtime: inactivo en esta sesión");
        return lines.join("\n");
    }
    const d = rt.describe();
    lines.push(`Conexión: ${d.connected ? "conectado" : d.state} · transporte ${d.transport} · cola ${d.queued}`);
    lines.push(`agentId: ${d.agentId}`);
    lines.push(`Launcher: ${d.launcher} · herdr: ${d.herdr ? `pane ${d.herdr.paneId}` : "no"}`);
    lines.push(`gentle-pi: ${d.gentle ? `${d.gentle.version ?? "?"} (modo ${d.gentle.mode})` : "no"}`);
    lines.push(`Gate: ${d.gateMode} · prompts abiertos: ${d.openPrompts}`);
    lines.push(`Funciones: ${d.features.join(", ")}`);
    if (d.fatal)
        lines.push(`Desconectado por el relay: ${d.fatal.code} ${d.fatal.reason}`);
    return lines.join("\n");
}
function cmdStatus(h, ctx) {
    ctx.ui.notify(formatStatus(h, h.getRuntime()), "info");
}
/** Does the Pi home's settings.json declare the plugin? Accepts string or {source} entries. */
export function pluginDeclaredIn(home) {
    const file = path.join(home, "settings.json");
    try {
        const json = JSON.parse(fs.readFileSync(file, "utf8"));
        const pkgs = Array.isArray(json?.packages) ? json.packages : [];
        const found = pkgs.some((p) => {
            const src = typeof p === "string" ? p : p?.source;
            return typeof src === "string" && (src.includes(PLUGIN_PACKAGE) || /Rp-plugin/i.test(src));
        });
        return { found, file };
    }
    catch (e) {
        return { found: false, file, error: e.code === "ENOENT" ? "no existe" : errMsg(e) };
    }
}
export function checkDeclared(env = process.env) {
    const homes = piHomes(env);
    const out = [];
    for (const [label, dir, hint] of [
        ["Pi", homes.pi, `pi install ${PLUGIN_GIT_SOURCE}`],
        ["gentle-shell", homes.gentleShell, `gentle-shell install ${PLUGIN_GIT_SOURCE}`],
    ]) {
        const r = pluginDeclaredIn(dir);
        if (r.found)
            out.push({ level: "ok", label: `Plugin declarado en ${label}`, detail: r.file });
        else
            out.push({ level: "warn", label: `Plugin NO declarado en ${label}`, detail: `${r.file}${r.error ? ` (${r.error})` : ""} → ejecuta: ${hint}` });
    }
    return out;
}
async function probeWs(url, token) {
    const t0 = Date.now();
    let ws;
    try {
        ws = await createRelayWebSocket(toWsUrl(url, "/ws/agent"), token, {
            handshakeTimeout: 8_000,
            perMessageDeflate: false,
        });
    }
    catch (e) {
        return { ok: false, detail: errMsg(e) };
    }
    return new Promise((resolve) => {
        let done = false;
        const finish = (ok, detail) => {
            if (done)
                return;
            done = true;
            try {
                ws.terminate();
            }
            catch {
                /* ignore */
            }
            resolve({ ok, detail });
        };
        ws.on("open", () => finish(true, `${Date.now() - t0} ms`));
        ws.on("unexpected-response", (_r, res) => {
            res.resume();
            finish(false, res.statusCode === 401 || res.statusCode === 403 ? `token rechazado (http ${res.statusCode})` : `http ${res.statusCode}`);
        });
        ws.on("error", (e) => finish(false, errMsg(e)));
        ws.on("close", (code) => finish(false, code === CLOSE.INVALID_TOKEN ? `token rechazado (${CLOSE.INVALID_TOKEN})` : `cerrado ${code}`));
        setTimeout(() => finish(false, "timeout"), 10_000).unref?.();
    });
}
export async function runDoctor(pi, cfg, env = process.env, cfgError, cfgPath) {
    const checks = [];
    if (cfgError) {
        checks.push({
            level: "fail",
            label: "Configuración (config.json)",
            detail: `${cfgPath ? `${cfgPath}: ` : ""}${cfgError}`,
        });
    }
    if (!cfg.relayUrl) {
        checks.push({ level: "fail", label: "Relay no configurado", detail: "usa /rp pair <url> <código>" });
    }
    else {
        let url = null;
        try {
            url = new URL(cfg.relayUrl);
        }
        catch (e) {
            checks.push({ level: "fail", label: "URL del relay inválida", detail: `${cfg.relayUrl} (${errMsg(e)})` });
        }
        if (url) {
            try {
                const r = await dns.lookup(url.hostname);
                checks.push({ level: "ok", label: "DNS", detail: `${url.hostname} → ${r.address}` });
            }
            catch (e) {
                checks.push({ level: "fail", label: "DNS", detail: errMsg(e) });
            }
            const t0 = Date.now();
            try {
                const r = await httpRequest(toHttpUrl(cfg.relayUrl, "/healthz"), { timeoutMs: 10_000 });
                const ms = Date.now() - t0;
                if (r.status === 200)
                    checks.push({ level: "ok", label: `${url.protocol === "https:" ? "TLS/HTTP" : "HTTP"} /healthz`, detail: `${ms} ms · relay ${r.json?.version ?? "?"}` });
                else
                    checks.push({ level: "fail", label: "HTTP /healthz", detail: `http ${r.status}` });
                const date = r.headers.date ? Date.parse(String(r.headers.date)) : NaN;
                if (!Number.isNaN(date)) {
                    const skew = Math.abs(Date.now() - date);
                    checks.push({ level: skew > 30_000 ? "warn" : "ok", label: "Reloj", detail: `desfase ${Math.round(skew / 1000)} s respecto al relay` });
                }
            }
            catch (e) {
                checks.push({ level: "fail", label: "TLS/HTTP", detail: errMsg(e) });
            }
            if (cfg.machineToken) {
                const w = await probeWs(cfg.relayUrl, cfg.machineToken);
                const rejected = w.detail.startsWith("token rechazado");
                checks.push({
                    level: w.ok ? "ok" : rejected ? "fail" : "warn",
                    label: "WebSocket",
                    detail: w.ok ? w.detail : rejected ? `${w.detail} → vuelve a emparejar con /rp pair` : `${w.detail} → se usará long-poll si persiste`,
                });
            }
            else
                checks.push({ level: "warn", label: "WebSocket", detail: "PC sin emparejar" });
        }
    }
    const proxy = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy;
    checks.push({
        level: "ok",
        label: "Proxy",
        detail: proxy ? `HTTPS_PROXY detectado${env.NO_PROXY ? `, NO_PROXY=${env.NO_PROXY}` : ""}` : "sin proxy configurado",
    });
    checks.push({ level: "ok", label: "CA corporativa", detail: env.NODE_EXTRA_CA_CERTS ? `NODE_EXTRA_CA_CERTS=${env.NODE_EXTRA_CA_CERTS}` : "NODE_EXTRA_CA_CERTS no definido" });
    checks.push(...checkDeclared(env));
    if (pi) {
        try {
            const r = await pi.exec("herdr", ["--version"], { timeout: 5000 });
            checks.push({ level: r.code === 0 ? "ok" : "warn", label: "herdr en PATH", detail: r.code === 0 ? r.stdout.trim() : "no disponible (opcional)" });
        }
        catch {
            checks.push({ level: "warn", label: "herdr en PATH", detail: "no disponible (opcional)" });
        }
        if (hasGentleAskTools(pi)) {
            const v = detectGentleVersion(pi);
            const ok = gentleVersionSupported(v);
            checks.push({
                level: v === null ? "warn" : ok ? "ok" : "warn",
                label: "gentle-pi",
                detail: v === null ? "versión desconocida" : ok ? `${v} (soportada)` : `${v} fuera del rango ${gentleRangeLabel()}`,
            });
        }
    }
    return checks;
}
export function formatChecks(checks) {
    const icon = { ok: "✓", warn: "!", fail: "✗" };
    return checks.map((c) => `${icon[c.level]} ${c.label}${c.detail ? ` — ${c.detail}` : ""}`).join("\n");
}
async function cmdDoctor(pi, h, ctx) {
    ctx.ui.notify("RP doctor: comprobando…", "info");
    const checks = await runDoctor(pi, h.cfg, process.env, h.cfgError, h.cfgPath);
    const bad = checks.some((c) => c.level === "fail");
    ctx.ui.notify(formatChecks(checks), bad ? "error" : checks.some((c) => c.level === "warn") ? "warning" : "info");
}
// ---------- on / off / gate / test / unpair ----------
async function cmdOn(h, ctx) {
    updateConfigFile(h.cfgPath, (c) => void (c.enabled = true));
    h.cfg.enabled = true;
    if (!h.cfg.machineToken) {
        ctx.ui.notify("RP habilitado, pero la PC no está emparejada: /rp pair <url> <código>", "warning");
        return;
    }
    await h.stopRuntime();
    h.startRuntime(ctx);
    ctx.ui.notify("RP habilitado.", "info");
}
async function cmdOff(h, tokens, ctx) {
    const { flags } = parseFlags(tokens);
    await stopActiveDirect();
    await h.stopRuntime();
    h.cfg.enabled = false;
    if (flags.persist)
        updateConfigFile(h.cfgPath, (c) => void (c.enabled = false));
    ctx.ui.notify(flags.persist ? "RP deshabilitado de forma persistente (/rp on para volver)." : "RP deshabilitado en esta sesión.", "info");
}
async function cmdE2e(h, tokens, ctx) {
    const arg = tokens[0]?.toLowerCase();
    if (!arg) {
        ctx.ui.notify(`RP: cifrado E2E (enc1) ${h.cfg.e2e ? "habilitado" : "deshabilitado"}. Uso: /rp e2e <on|off>`, "info");
        return;
    }
    if (arg !== "on" && arg !== "off") {
        ctx.ui.notify(`Uso: /rp e2e <on|off> (actual: ${h.cfg.e2e ? "on" : "off"})`, "warning");
        return;
    }
    const next = arg === "on";
    const wasE2e = h.cfg.e2e;
    updateConfigFile(h.cfgPath, (c) => {
        c.e2e = next;
        c.e2eExplicit = true;
    });
    h.cfg.e2e = next;
    h.cfg.e2eExplicit = true;
    if (h.getRuntime()) {
        await h.stopRuntime();
        h.startRuntime(ctx);
    }
    if (next && !wasE2e && h.cfg.machineToken && !isDirectRelayActive(h.cfg)) {
        ctx.ui.notify("RP: cifrado E2E habilitado, pero esta PC ya estaba emparejada sin E2E en este relay; vuelve a ejecutar /rp pair para subir la clave pública de la máquina (y reinicia rp-host si usas sesiones puenteadas).", "warning");
        return;
    }
    ctx.ui.notify(`RP: cifrado E2E ${next ? "habilitado" : "deshabilitado"} de forma persistente (reinicia rp-host si usas sesiones puenteadas).`, "info");
}
function cmdGate(h, tokens, ctx) {
    const mode = tokens[0];
    if (!mode || !GATE_MODES.includes(mode)) {
        ctx.ui.notify(`Uso: /rp gate <${GATE_MODES.join("|")}> (actual: ${h.cfg.gate.mode})`, "warning");
        return;
    }
    h.cfg.gate.mode = mode;
    updateConfigFile(h.cfgPath, (c) => void (c.gate.mode = mode));
    ctx.ui.notify(`RP gate: ${mode}`, "info");
}
async function cmdTest(h, ctx) {
    const rt = h.getRuntime();
    if (!rt)
        return void ctx.ui.notify("RP no está activo en esta sesión (¿emparejada? /rp status).", "warning");
    if (!rt.conn.connected)
        return void ctx.ui.notify("RP no está conectado al relay todavía; reintenta en unos segundos.", "warning");
    const t0 = Date.now();
    ctx.ui.notify("RP test: responde la pregunta en la terminal o desde el móvil.", "info");
    const answer = await promptContext.run({ category: "question", danger: "low", source: { extension: "rp", tool: "test" } }, () => ctx.ui.select("RP test — ¿te llegó al móvil?", ["Sí, llegó", "No llegó"]));
    ctx.ui.notify(answer === undefined ? "RP test cancelado." : `RP test: "${answer}" (${((Date.now() - t0) / 1000).toFixed(1)} s).`, "info");
}
async function cmdUnpair(h, ctx) {
    await stopActiveDirect();
    await h.stopRuntime();
    updateConfigFile(h.cfgPath, (c) => {
        c.machineId = null;
        c.machineToken = null;
        c.machine = {};
        c.direct = null;
    });
    h.cfg.machineId = null;
    h.cfg.machineToken = null;
    h.cfg.machine = {};
    h.cfg.direct = null;
    ctx.ui.notify("RP: credenciales locales borradas. Revoca la PC también desde la app si quieres cerrar el acceso en el relay.", "info");
}
