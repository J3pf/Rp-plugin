import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { b64url, loadOrCreateMachineIdentity } from "../shared/e2e/identity.js";
import { machineKeyPath } from "../shared/platform.js";
import { atomicWriteFileSync } from "../shared/util.js";
import { resolveRelayCommand, splitCommand } from "../host/serve/relay.js";
import { startServe } from "../host/serve/index.js";
import { pairMachine as defaultPairMachine } from "./pair.js";
/**
 * `rp://pair?u=&c=&k=&f=&n=` — v2 adds the endpoint kind and the fingerprint.
 * A relay pairing keeps the v1 shape so old readers stay compatible.
 */
export function buildPairUri(f) {
    const url = f.publicUrl.replace(/\/+$/, "");
    const params = [`u=${encodeURIComponent(url)}`, `c=${f.code}`];
    if (f.endpointKind === "direct") {
        params.push("k=direct");
        if (f.fingerprint)
            params.push(`f=${f.fingerprint}`);
    }
    if (f.name)
        params.push(`n=${encodeURIComponent(f.name)}`);
    return `rp://pair?${params.join("&")}`;
}
const MACHINE_FILE = "machine.json";
function relayCliDefault(configPath, relayCommand, relayPath) {
    const prefix = resolveRelayCommand({ relayCommand, relayPath });
    return (args) => new Promise((resolve) => {
        execFile(prefix[0], [...prefix.slice(1), ...args, "--config", configPath], { timeout: 60_000, env: { ...process.env, NO_COLOR: "1" }, windowsHide: true }, (err, stdout, stderr) => {
            const code = err && typeof err.code === "number" ? Number(err.code) : err ? 1 : 0;
            resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
        });
    });
}
function readStoredMachine(file) {
    try {
        const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
        return parsed && typeof parsed.machineId === "string" && typeof parsed.machineToken === "string" ? parsed : null;
    }
    catch {
        return null;
    }
}
function writeStoredMachine(file, value) {
    atomicWriteFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 0o600);
}
/**
 * Direct mode bring-up: tunnel + embedded relay, this PC paired against it, and a v2 pairing
 * QR for the phone. Every failure after the stack is up tears the stack down.
 */
export async function startDirectMode(req) {
    if (req.signal?.aborted) {
        throw new Error("direct mode startup aborted");
    }
    const deps = req.deps ?? {};
    const configPath = path.join(req.dataDir, "relay.json");
    const identity = req.e2e === true ? loadOrCreateMachineIdentity(req.keyPath ?? machineKeyPath()).identity : null;
    const runServe = deps.startServe ?? startServe;
    const cli = deps.relayCli ?? ((args, cfg) => relayCliDefault(cfg, req.relayCommand, req.relayPath)(args));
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
        if (req.signal?.aborted)
            throw new Error("direct mode startup aborted");
        let stored = readStoredMachine(path.join(req.dataDir, MACHINE_FILE));
        const machinePaired = stored === null;
        if (!stored) {
            const issued = await cli(["pair", "machine", "--json", "--name", req.name ?? hostname, "--context", req.context ?? "personal"], configPath);
            if (req.signal?.aborted)
                throw new Error("direct mode startup aborted");
            if (issued.code !== 0)
                throw new Error(`could not create the machine pairing code: ${(issued.stderr || issued.stdout).trim() || `exit ${issued.code}`}`);
            const code = parseJson(issued.stdout)?.code;
            if (!code)
                throw new Error(`the relay CLI did not return a pairing code: ${issued.stdout.trim()}`);
            const result = await pair(localUrl, code, {
                hostname,
                name: req.name,
                context: req.context,
                ...(identity ? { pubkey: identity.pubkey } : {}),
            });
            if (req.signal?.aborted)
                throw new Error("direct mode startup aborted");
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
        if (req.signal?.aborted)
            throw new Error("direct mode startup aborted");
        if (device.code !== 0)
            throw new Error(`could not create the device pairing code: ${(device.stderr || device.stdout).trim() || `exit ${device.code}`}`);
        const deviceCode = parseJson(device.stdout)?.code;
        if (!deviceCode)
            throw new Error(`the relay CLI did not return a device code: ${device.stdout.trim()}`);
        const uri = buildPairUri({
            publicUrl: serve.publicUrl,
            code: deviceCode,
            endpointKind: "direct",
            ...(identity ? { fingerprint: identity.keyId } : {}),
            name: req.name ?? hostname,
        });
        const painted = await cli(["qr", uri], configPath);
        if (req.signal?.aborted)
            throw new Error("direct mode startup aborted");
        if (painted.code !== 0)
            throw new Error(`could not render the pairing QR: ${(painted.stderr || painted.stdout).trim() || `exit ${painted.code}`}`);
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
    }
    catch (err) {
        await serve.stop();
        throw err;
    }
}
function parseJson(text) {
    try {
        return JSON.parse(text);
    }
    catch {
        return null;
    }
}
export { b64url, splitCommand };
/** The live direct-mode stack of this session, so `/rp off` and `/rp unpair` can tear it down. */
let activeDirect = null;
let activeStartup = null;
let directGen = 0;
/** Registers an in-flight direct-mode startup so `stopActiveDirect()` can cancel and await it safely. */
export function beginDirectStartup() {
    const gen = ++directGen;
    const ac = new AbortController();
    let resolveDone;
    const done = new Promise((r) => {
        resolveDone = r;
    });
    const entry = { gen, ac, done };
    activeStartup = entry;
    return {
        gen,
        signal: ac.signal,
        finish: () => {
            if (activeStartup === entry)
                activeStartup = null;
            resolveDone();
        },
    };
}
export function isDirectGenCurrent(gen) {
    return gen === directGen;
}
export function setActiveDirect(run) {
    activeDirect = run;
}
export function getActiveDirect() {
    return activeDirect;
}
export async function stopActiveDirect() {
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
