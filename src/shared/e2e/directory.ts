import { CAP_ENC } from "./seal.ts";

/** One device as published in `agent.welcome.devices`: public material only, never names or tokens. */
export interface DeviceKey {
  deviceId: string;
  pubkey: string;
  caps: string[];
}

const PUBKEY_RE = /^[A-Za-z0-9_-]{75,200}$/;
const MAX_DIRECTORY_DEVICES = 64;

function isDeviceKey(value: unknown): value is { deviceId: string; pubkey: string; caps?: unknown } {
  if (!value || typeof value !== "object") return false;
  const d = value as Record<string, unknown>;
  return typeof d.deviceId === "string" && d.deviceId.length > 0 && typeof d.pubkey === "string" && PUBKEY_RE.test(d.pubkey);
}

/** Reads the device directory out of a welcome body, dropping anything without a usable public key. */
export function parseDevices(raw: unknown): DeviceKey[] {
  const list = Array.isArray(raw) ? raw : (raw as { devices?: unknown } | null)?.devices;
  if (!Array.isArray(list)) return [];
  const out: DeviceKey[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    if (out.length >= MAX_DIRECTORY_DEVICES) break;
    if (!isDeviceKey(entry)) continue;
    if (seen.has(entry.deviceId)) continue;
    seen.add(entry.deviceId);
    const caps = Array.isArray((entry as { caps?: unknown }).caps) ? ((entry as { caps?: unknown[] }).caps as unknown[]).filter((c): c is string => typeof c === "string") : [];
    out.push({ deviceId: entry.deviceId, pubkey: entry.pubkey, caps });
  }
  return out;
}

/** Devices that advertised the sealed-content capability. */
export function sealedDevices(devices: DeviceKey[]): DeviceKey[] {
  return devices.filter((d) => d.caps.includes(CAP_ENC));
}

/**
 * The single device we may seal conversational content for.
 *
 * `prompt.open` carries one title, one message and one option list, so it can only be sealed for
 * one recipient. With several `enc1` devices the fan-out is only defined for the per-device push
 * body (PROTOCOLO-V2.md §10), so conversational content stays in clear rather than becoming
 * unreadable for everyone but one phone. Multi-device conversational fan-out is tracked in
 * odd/tasks/multi-endpoint.md.
 */
export function sealTarget(devices: DeviceKey[], announced = devices.length): DeviceKey | null {
  const candidates = sealedDevices(devices);
  if (candidates.length !== 1) return null;
  // The relay delivers `prompt.opened` to every app connection, so the decision cannot be "exactly one
  // enc1 candidate": one peer that cannot open sealed content would receive ciphertext it cannot read.
  // Sealing is allowed only when every announced peer is that single enc1 device.
  if (announced !== 1 || devices.length !== 1) return null;
  return candidates[0]!;
}

/** How many peers the relay announced, including entries we dropped for lacking a usable key. */
export function announcedDeviceCount(raw: unknown): number {
  const list = Array.isArray(raw) ? raw : (raw as { devices?: unknown } | null)?.devices;
  return Array.isArray(list) ? list.length : 0;
}
