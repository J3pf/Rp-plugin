import { createHash, createPublicKey, generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { atomicWriteFileSync } from "../util.js";
/** base64url without padding: the encoding used on the wire for every key and nonce. */
export function b64url(buf) {
    return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
const B64URL_RE = /^[A-Za-z0-9_-]*$/;
export function b64urlDecode(text) {
    if (!B64URL_RE.test(text) || text.length % 4 === 1) {
        throw new Error("invalid base64url");
    }
    return Buffer.from(text.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}
const KEY_ID_LENGTH = 22;
/** Full base64url SHA-256 fingerprint of an SPKI key, suitable for operator confirmation. */
export function keyFingerprint(pubkeyB64) {
    return b64url(createHash("sha256").update(b64urlDecode(pubkeyB64)).digest());
}
export function keyIdForPubkey(pubkeyB64) {
    return keyFingerprint(pubkeyB64).slice(0, KEY_ID_LENGTH);
}
export function spkiFromPrivateKey(privateKeyPem) {
    const publicKey = createPublicKey(privateKeyPem);
    return b64url(publicKey.export({ type: "spki", format: "der" }));
}
/** Generates a fresh P-256 machine identity. There are only two primitives in this protocol: ECDH + AEAD. */
export function generateMachineIdentity() {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const pubkey = spkiFromPrivateKey(privateKeyPem);
    return { pubkey, keyId: keyIdForPubkey(pubkey), privateKeyPem };
}
function readStoredKey(keyPath) {
    let stored;
    try {
        stored = JSON.parse(fs.readFileSync(keyPath, "utf8"));
    }
    catch {
        throw new Error(`machine key at ${keyPath} is not valid JSON; refusing to overwrite it (restore it or delete it deliberately)`);
    }
    if (stored.v !== 1 || typeof stored.privateKeyPem !== "string" || !stored.privateKeyPem.includes("PRIVATE KEY")) {
        throw new Error(`machine key at ${keyPath} is malformed; refusing to overwrite it (restore it or delete it deliberately)`);
    }
    stored.devicePins = parseDevicePins(stored.devicePins, keyPath);
    return stored;
}
function parseDevicePins(value, keyPath) {
    if (value === undefined)
        return [];
    if (!Array.isArray(value))
        throw new Error(`machine key device pins at ${keyPath} are malformed; refusing to overwrite them`);
    const seen = new Set();
    const pins = [];
    for (const item of value) {
        if (!item || typeof item !== "object")
            throw new Error(`machine key device pins at ${keyPath} are malformed; refusing to overwrite them`);
        const pin = item;
        if (typeof pin.deviceId !== "string" || !pin.deviceId || typeof pin.pubkey !== "string" || !pin.pubkey || seen.has(pin.deviceId)) {
            throw new Error(`machine key device pins at ${keyPath} are malformed; refusing to overwrite them`);
        }
        seen.add(pin.deviceId);
        pins.push({ deviceId: pin.deviceId, pubkey: pin.pubkey });
    }
    return pins;
}
function writeStoredKey(keyPath, stored) {
    atomicWriteFileSync(keyPath, `${JSON.stringify(stored, null, 2)}\n`, 0o600);
}
function createPinWriter(keyPath, keyId, initialPins) {
    let knownIds = new Set(initialPins.map((pin) => pin.deviceId));
    return (pins) => {
        const current = readStoredKey(keyPath);
        const currentKeyId = keyIdForPubkey(spkiFromPrivateKey(current.privateKeyPem));
        if (currentKeyId !== keyId)
            throw new Error(`machine key at ${keyPath} changed; refusing to save device pins`);
        const incoming = parseDevicePins(pins, keyPath);
        // Preserve pins concurrently added by sibling processes that this caller had not observed yet.
        const merged = new Map();
        for (const existing of current.devicePins ?? []) {
            if (!knownIds.has(existing.deviceId)) {
                merged.set(existing.deviceId, existing);
            }
        }
        for (const pin of incoming) {
            merged.set(pin.deviceId, pin);
        }
        const devicePins = [...merged.values()];
        knownIds = new Set(devicePins.map((pin) => pin.deviceId));
        writeStoredKey(keyPath, { ...current, devicePins });
    };
}
/** Loads the persisted pins without creating a machine key. */
export function readDevicePins(keyPath) {
    if (!fs.existsSync(keyPath))
        return [];
    return readStoredKey(keyPath).devicePins ?? [];
}
function loadExistingMachineIdentity(keyPath) {
    const stored = readStoredKey(keyPath);
    const pubkey = spkiFromPrivateKey(stored.privateKeyPem);
    const identity = { pubkey, keyId: keyIdForPubkey(pubkey), privateKeyPem: stored.privateKeyPem };
    const devicePins = stored.devicePins ?? [];
    return {
        identity,
        created: false,
        devicePins,
        saveDevicePins: createPinWriter(keyPath, identity.keyId, devicePins),
    };
}
/**
 * Loads the machine key, creating it on first use with mode 0600.
 * A corrupt or unreadable file is an error, never a silent regeneration: a new key
 * would invalidate every device pin and every sealed message.
 */
export function loadOrCreateMachineIdentity(keyPath) {
    if (fs.existsSync(keyPath)) {
        return loadExistingMachineIdentity(keyPath);
    }
    const identity = generateMachineIdentity();
    const stored = { v: 1, created: new Date().toISOString(), privateKeyPem: identity.privateKeyPem, devicePins: [] };
    fs.mkdirSync(path.dirname(keyPath), { recursive: true, mode: 0o700 });
    try {
        fs.writeFileSync(keyPath, `${JSON.stringify(stored, null, 2)}\n`, { mode: 0o600, flag: "wx" });
        try {
            fs.chmodSync(keyPath, 0o600);
        }
        catch {
            /* Windows: ACLs inherit from the user profile */
        }
    }
    catch (err) {
        if (err?.code === "EEXIST") {
            return loadExistingMachineIdentity(keyPath);
        }
        throw err;
    }
    return { identity, created: true, devicePins: [], saveDevicePins: createPinWriter(keyPath, identity.keyId, []) };
}
