import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, hkdfSync, randomBytes } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { b64url, b64urlDecode, keyIdForPubkey } from "./identity.ts";

/**
 * Sealed content for protocol v2 (PROTOCOLO-V2.md §2-§3), byte-compatible with
 * `@j3pf/rp-protocol`'s `e2e.ts` and with the Kotlin port in the app.
 *
 * The plugin keeps its own copy on purpose: it must not depend on the relay package.
 * Node's crypto is used instead of WebCrypto because the identity on disk is a PEM key.
 */

/** Capability that turns sealed content on for a pair. */
export const CAP_ENC = "enc1";

/** `info` of the derivation; changing it invalidates every existing key. */
const HKDF_INFO = "rp-e2e-v1";

export interface Sealed {
  s: 1;
  k: string;
  n: string;
  c: string;
}

export type SealedText = string | Sealed;

const HAS_SEALED_MAX_DEPTH = 32;
const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });

export function isSealed(value: unknown): value is Sealed {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as { s?: unknown }).s === 1 &&
    typeof (value as { k?: unknown }).k === "string" &&
    typeof (value as { n?: unknown }).n === "string" &&
    typeof (value as { c?: unknown }).c === "string"
  );
}

/** `true` if any field of the body travels sealed. The relay only checks this opaquely. */
export function hasSealed(value: unknown, maxDepth = HAS_SEALED_MAX_DEPTH): boolean {
  const seen = new WeakSet<object>();
  const visit = (node: unknown, depth: number): boolean => {
    if (isSealed(node)) return true;
    if (depth >= maxDepth || typeof node !== "object" || node === null) return false;
    if (seen.has(node)) return false;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) if (visit(item, depth + 1)) return true;
      return false;
    }
    for (const item of Object.values(node)) if (visit(item, depth + 1)) return true;
    return false;
  };
  return visit(value, 0);
}

/**
 * AAD of the contract: `keyIdEmisor || 0x00 || t || 0x00 || (id ?? "")`.
 * It stops a ciphertext from being replayed in another message, another type, or backwards.
 */
export function sealedAad(from: string, t: string, id?: string | null): Buffer {
  return Buffer.concat([Buffer.from(`${from}\u0000${t}\u0000`, "utf8"), Buffer.from(id ?? "", "utf8")]);
}

/**
 * `K = HKDF-SHA256(ikm = ECDH(priv, peerPub), salt = SHA-256(keyIdA || keyIdB sorted), info = "rp-e2e-v1", 32)`.
 * One key per (device, machine) pair; the AAD, not extra keys, provides direction binding.
 */
export function deriveContentKey(privateKey: KeyObject | string, peerPubkey: string, ownKeyId: string): Buffer {
  const peer = createPublicKey({ key: b64urlDecode(peerPubkey), format: "der", type: "spki" });
  const own = typeof privateKey === "string" ? createPrivateKey(privateKey) : privateKey;
  const shared = diffieHellman({ privateKey: own, publicKey: peer });
  const peerKeyId = keyIdForPubkey(peerPubkey);
  const salt = createHash("sha256").update(`${[ownKeyId, peerKeyId].sort().join("")}`, "utf8").digest();
  return Buffer.from(hkdfSync("sha256", shared, salt, Buffer.from(HKDF_INFO, "utf8"), 32));
}

/** Alias for `sealedAad(keyId, t, id)` retained for call sites that pass a sender `keyId`. */
export function contentKeyIdAad(keyId: string, t: string, id?: string | null): Buffer {
  return sealedAad(keyId, t, id);
}

/** Seals a text with the pair key. `nonce` is only passed by tests that pin a vector. */
export function sealText(key: Buffer, keyId: string, plain: string, aad: Buffer, nonce?: Buffer): Sealed {
  const iv = nonce ?? randomBytes(12);
  if (iv.length !== 12) throw new Error("AES-GCM nonce must be 12 bytes");
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(plain, "utf8")), cipher.final(), cipher.getAuthTag()]);
  return { s: 1, k: keyId, n: b64url(iv), c: b64url(ciphertext) };
}

/**
 * Opens a field that may arrive in clear (v1) or sealed (v2).
 * Returns `null` when authentication fails: the caller must discard the message, never show empty text.
 */
export function openText(key: Buffer, value: SealedText, aad: Buffer): string | null {
  if (typeof value === "string") return value;
  if (!isSealed(value)) return null;
  try {
    const raw = b64urlDecode(value.c);
    if (raw.length < 16) return null;
    const iv = b64urlDecode(value.n);
    if (iv.length !== 12) return null;
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(raw.subarray(raw.length - 16));
    const plain = Buffer.concat([decipher.update(raw.subarray(0, raw.length - 16)), decipher.final()]);
    return utf8FatalDecoder.decode(plain);
  } catch {
    return null;
  }
}

/** Seals any serializable value (options, attachment metadata) as one ciphertext. */
export function sealJson<T>(key: Buffer, keyId: string, value: T, aad: Buffer, nonce?: Buffer): Sealed {
  return sealText(key, keyId, JSON.stringify(value), aad, nonce);
}

export function openJson<T = unknown>(key: Buffer, value: SealedText, aad: Buffer): T | null {
  const plain = openText(key, value, aad);
  if (plain === null) return null;
  try {
    return JSON.parse(plain) as T;
  } catch {
    return null;
  }
}

/** Checks whether a prompt payload carries any sealed field across title, message, context, options, questions, or sealedViews. */
export function carriesSealedText(payload: {
  title?: unknown;
  message?: unknown;
  context?: {
    happening?: unknown;
    done?: unknown;
    risk?: unknown;
    recommendation?: unknown;
    ifUnanswered?: unknown;
  } | null;
  options?: { label?: unknown }[] | null;
  questions?: { question?: unknown; header?: unknown; options?: { label?: unknown }[] | null }[] | null;
  sealedViews?: unknown[] | null;
}): boolean {
  if (Array.isArray(payload.sealedViews) && payload.sealedViews.length > 0) return true;
  if (isSealed(payload.title) || isSealed(payload.message)) return true;
  if (payload.context && typeof payload.context === "object") {
    const ctx = payload.context;
    if (
      isSealed(ctx.happening) ||
      isSealed(ctx.done) ||
      isSealed(ctx.risk) ||
      isSealed(ctx.recommendation) ||
      isSealed(ctx.ifUnanswered)
    ) {
      return true;
    }
  }
  if (Array.isArray(payload.options) && payload.options.some((o) => isSealed(o?.label))) return true;
  return (
    Array.isArray(payload.questions) &&
    payload.questions.some(
      (q) =>
        isSealed(q?.question) ||
        isSealed(q?.header) ||
        (Array.isArray(q?.options) && q.options.some((o) => isSealed(o?.label))),
    )
  );
}
