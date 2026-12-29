// Shared per-session E2E sealing lifecycle controller reused across Runtime, BridgedAgentSession, and AgyAcpSession.
import fs from "node:fs";
import { loadOrCreateMachineIdentity, readDevicePins } from "../shared/e2e/identity.js";
import { hasSealed } from "../shared/e2e/seal.js";
import { machineKeyPath } from "../shared/platform.js";
import { errMsg } from "../shared/util.js";
import { createSealer } from "./sealing.js";
/**
 * Loads (or creates) the machine key at `keyPath` and constructs a `Sealer` with safe pin reload
 * (verifying that `machine.key` still exists and retains the same `keyId` before reloading pins).
 */
export function buildSessionSealer(opts) {
    if (opts.sealer !== undefined)
        return opts.sealer;
    if (!opts.enabled)
        return null;
    const keyPath = opts.keyPath === undefined ? machineKeyPath() : opts.keyPath;
    if (!keyPath)
        return null;
    try {
        const stored = loadOrCreateMachineIdentity(keyPath);
        return createSealer({
            identity: stored.identity,
            pins: stored.devicePins,
            savePins: stored.saveDevicePins,
            loadPins: () => {
                if (!fs.existsSync(keyPath)) {
                    throw new Error(`machine key at ${keyPath} is missing; refusing to reload device pins`);
                }
                const reloaded = loadOrCreateMachineIdentity(keyPath);
                if (reloaded.identity.keyId !== stored.identity.keyId) {
                    throw new Error(`machine key at ${keyPath} changed; refusing to reload device pins`);
                }
                return reloaded.devicePins;
            },
            ctx: opts.ctx,
            onLog: opts.onSealerLog ?? opts.onLog,
        });
    }
    catch (err) {
        if (opts.onInitError) {
            opts.onInitError(err);
        }
        else {
            opts.onLog?.(`e2e disabled: ${errMsg(err)}`);
        }
        return null;
    }
}
/**
 * Single source of truth for per-session E2E sealer initialization, live device directory updates,
 * fail-closed `agent.hello.openPrompts` sealing, and `agent.welcome` pending answer unsealing.
 */
export class SessionSealingController {
    opts;
    sealer;
    resolvedKeyPath;
    constructor(opts) {
        this.opts = opts;
        this.resolvedKeyPath = opts.keyPath === undefined ? machineKeyPath() : opts.keyPath;
        this.sealer = this.buildSealer();
    }
    buildSealer() {
        return buildSessionSealer(this.opts);
    }
    get caps() {
        return this.sealer?.caps ?? [];
    }
    /** Pins currently accepted by this session; falls back to read-only disk read without creating a key. */
    devicePins() {
        if (this.sealer)
            return this.sealer.pins();
        return this.resolvedKeyPath ? readDevicePins(this.resolvedKeyPath) : [];
    }
    rePairCandidate(deviceId) {
        return this.sealer?.rePairCandidate(deviceId) ?? null;
    }
    rePairDevice(deviceId, expectedPubkey) {
        return this.sealer?.rePairDevice(deviceId, expectedPubkey) ?? false;
    }
    /** Reloads disk pins (if changed via `/rp device re-pair`) and applies the relay's device directory. */
    applyDeviceDirectory(devices) {
        if (!this.sealer)
            return;
        try {
            this.sealer.reloadPins?.();
        }
        catch (err) {
            this.opts.onLog?.(`e2e: failed to reload device pins from disk (${errMsg(err)})`);
        }
        try {
            this.sealer.updateDevices(devices, { trustFirstUse: true });
            for (const issue of this.sealer.issues()) {
                if (this.opts.onIssue)
                    this.opts.onIssue(issue);
                else
                    this.opts.onLog?.(`e2e: ${issue}`);
            }
        }
        catch (err) {
            if (this.opts.onPersistError) {
                this.opts.onPersistError(err);
            }
            else {
                this.opts.onLog?.(`e2e: failed to persist device pins; sealing refused (${errMsg(err)})`);
            }
        }
    }
    /**
     * Prepares `agent.hello.openPrompts` with fail-closed E2E guarantees:
     * - Attempts `reloadPins()` recovery when pin issues exist.
     * - Omits open prompts while awaiting directory settlement or when issues leave zero trusted peers.
     * - Short-circuits to clear passthrough only when both `pins` and `devices` are empty (keyless v1).
     * - Seals every prompt otherwise, dropping any prompt that fails sealing rather than leaking cleartext.
     */
    buildHelloOpenPrompts(openPrompts) {
        if (!this.sealer || openPrompts.length === 0)
            return [...openPrompts];
        if (this.sealer.issues().length > 0) {
            try {
                this.sealer.reloadPins?.();
            }
            catch (err) {
                this.opts.onLog?.(`e2e: failed to reload device pins from disk (${errMsg(err)})`);
            }
        }
        if ((this.sealer.issues().length > 0 && this.sealer.devices().length === 0) || this.sealer.awaitDirectory()) {
            this.opts.onLog?.(`e2e: omitting ${openPrompts.length} openPrompt(s) from agent.hello until device directory is trusted`);
            return [];
        }
        if (this.sealer.pins().length === 0 && this.sealer.devices().length === 0) {
            return [...openPrompts];
        }
        const sealed = [];
        for (const prompt of openPrompts) {
            try {
                sealed.push(this.sealer.sealPromptOpen(prompt));
            }
            catch (err) {
                this.opts.onLog?.(`e2e: refusing to emit unsealed openPrompt in agent.hello (${errMsg(err)})`);
            }
        }
        return sealed;
    }
    /**
     * Unseals a pending answer from `agent.welcome`, failing closed and reporting structured errors
     * rather than silently swallowing decryption or pin-validation failures.
     */
    unsealPendingAnswer(promptId, answer, deviceId) {
        const payload = deviceId !== undefined ? { promptId, answer, deviceId } : { promptId, answer };
        if (this.sealer) {
            try {
                return this.sealer.unsealInbound("prompt.answer", payload);
            }
            catch (err) {
                const msg = `RP: no se pudo descifrar prompt.answer pendiente (${errMsg(err)})`;
                this.opts.onLog?.(`e2e: failed to unseal pending prompt.answer ${promptId}: ${errMsg(err)}`);
                this.opts.onUnsealError?.(msg, err, promptId);
                return null;
            }
        }
        if (hasSealed(answer)) {
            const msg = "RP: no se pudo descifrar prompt.answer pendiente (sin cifrado E2E activo)";
            this.opts.onLog?.(`e2e: dropping sealed pending prompt.answer ${promptId} without sealer`);
            this.opts.onUnsealError?.(msg, undefined, promptId);
            return null;
        }
        return { promptId, answer };
    }
}
