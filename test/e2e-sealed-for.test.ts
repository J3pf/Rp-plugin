import { createPrivateKey } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createSealer } from "../src/extension/sealing.ts";
import { generateMachineIdentity } from "../src/shared/e2e/identity.ts";
import { CAP_ENC, deriveContentKey, openJson, sealedAad, type Sealed } from "../src/shared/e2e/seal.ts";

const machine = generateMachineIdentity();
const phone = generateMachineIdentity();

const encDevice = (deviceId: string, pubkey: string) => ({ deviceId, pubkey, caps: [CAP_ENC] });

const OPEN_PROMPT = {
  promptId: "p1",
  kind: "confirm",
  category: "permission",
  title: "¿Permitir acceso?",
  message: "el agente quiere leer el repositorio",
  options: [
    { id: "yes", label: "Sí, permitir" },
    { id: "no", label: "No" },
  ],
};

const makeSealer = (announced: unknown, pins: Array<{ deviceId: string; pubkey: string }>, trustFirstUse = false) => {
  let current = pins;
  const sealer = createSealer({
    identity: machine,
    pins: current,
    savePins: (next: Array<{ deviceId: string; pubkey: string }>) => {
      current = next;
    },
    ctx: () => ({ agentId: "a1", agentLabel: "pi@pc", machineId: "m1", machineName: "PC", machineContext: "personal" }),
  });
  sealer.updateDevices(announced, { trustFirstUse });
  return sealer;
};

const deviceKey = (machinePubkey: string, machineKeyId: string) =>
  deriveContentKey(createPrivateKey(phone.privateKeyPem), machinePubkey, phone.keyId);

const openPush = (value: unknown, machineKeyId: string) =>
  openJson(deviceKey(machine.pubkey, machineKeyId), value as never, sealedAad(machineKeyId, "push"));

describe("sealedFor on sealed prompts", () => {
  // S1 — security assertions first, shape last, so the ordering inside the unit is not reordered.
  it("names the device whose key sealed the content, and fans out one push body to it", async () => {
    const sealer = makeSealer([encDevice("dev-a", phone.pubkey)], [{ deviceId: "dev-a", pubkey: phone.pubkey }]);
    const out = (await sealer.transform("prompt.open", OPEN_PROMPT)) as Record<string, any>;

    expect(out.sealedFor).toBe("dev-a");
    expect(out.push).toHaveLength(1);
    expect(out.push[0].deviceId).toBe("dev-a");
    // The sealed payload itself names no device: routing is the outer field's job, not the ciphertext's.
    expect(Object.keys(out.push[0])).toEqual(["deviceId", "body"]);
  });

  // S5 — the assertion that would have caught relay's own leak: after decryption only what we sealed
  // survives, so the body must carry nothing of ours in plaintext beside the sealed content.
  it("carries no plaintext beside the sealed content and decrypts to a full push body", async () => {
    const sealer = makeSealer([encDevice("dev-a", phone.pubkey)], [{ deviceId: "dev-a", pubkey: phone.pubkey }]);
    const out = (await sealer.transform("prompt.open", OPEN_PROMPT)) as Record<string, any>;
    const body = out.push[0].body as Sealed;

    expect(JSON.stringify(body)).not.toContain("Permitir");
    expect(JSON.stringify(body)).not.toContain("repositorio");

    const inner = openPush(body, machine.keyId) as Record<string, any>;
    expect(inner).not.toBeNull();
    expect(inner.promptId).toBe("p1");
    expect(inner.agentId).toBe("a1");
    expect(inner.machineId).toBe("m1");
    expect(inner.title).toBe(OPEN_PROMPT.title);
    expect(inner.message).toBe(OPEN_PROMPT.message);
    expect(inner.options.map((o: { label: string }) => o.label)).toEqual(["Sí, permitir", "No"]);
  });

  // Pin-connected assertion: sealedFor is a routing claim, so it must never be emitted for a device
  // whose key we do not trust. R1-001 and R1-003 meet here.
  it("refuses to seal, and so emits no sealedFor, when the pin is unknown or changed", async () => {
    const sealer = makeSealer([encDevice("dev-a", phone.pubkey)], [{ deviceId: "dev-a", pubkey: generateMachineIdentity().pubkey }]);
    await expect(sealer.transform("prompt.open", OPEN_PROMPT)).rejects.toThrow(/sealing refused/);
    expect(sealer.issues().join(" ")).toContain("device key changed, re-pair required");
  });

  // The v1 boundary, last because it constrains everything above: a paired v1 phone has no pubkey and
  // can never be pinned, so its clear path is the documented DEGRADATION, not a downgrade.
  it("sends a keyless v1 peer in clear with no pin issue raised", async () => {
    const sealer = makeSealer([{ deviceId: "v1-phone", caps: [] }], []);
    const out = (await sealer.transform("prompt.open", OPEN_PROMPT)) as Record<string, any>;

    expect(sealer.issues()).toEqual([]);
    expect(out.sealedFor).toBeUndefined();
    expect(out.push).toEqual([]);
    expect(out.title).toBe(OPEN_PROMPT.title);
    expect(out.message).toBe(OPEN_PROMPT.message);
  });

  // The invariant that makes the rule safe, pinned instead of assumed: issues fills only for devices
  // announced WITH keys, which is why a keyless peer can never be blocked by pin state.
  it("raises an issue only for a keyed device, never for a keyless one", () => {
    const keyless = makeSealer([{ deviceId: "v1-phone", caps: [] }], []);
    expect(keyless.issues()).toEqual([]);

    const unknownKeyed = makeSealer([encDevice("dev-x", phone.pubkey)], []);
    expect(unknownKeyed.issues().join(" ")).toContain("unknown device, re-pair required: dev-x");
  });
});
