import { createPrivateKey } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Connection } from "../src/extension/connection.ts";
import { createSealer } from "../src/extension/sealing.ts";
import { generateMachineIdentity, loadOrCreateMachineIdentity } from "../src/shared/e2e/identity.ts";
import { CAP_ENC, deriveContentKey, openText, sealedAad, type Sealed } from "../src/shared/e2e/seal.ts";
import { envelope } from "../src/shared/protocol.ts";
import { FakeRelay } from "./helpers.ts";

const phone = generateMachineIdentity();
let relay: FakeRelay | undefined;
afterEach(async () => {
  await relay?.stop();
  relay = undefined;
});

function openForPhone(machinePubkey: string, machineKeyId: string) {
  const key = deriveContentKey(createPrivateKey(phone.privateKeyPem), machinePubkey, phone.keyId);
  return (value: unknown, t: string, id?: string) => openText(key, value as never, sealedAad(machineKeyId, t, id));
}

/** Waits until the relay has received an envelope of the given type. */
async function received(r: FakeRelay, t: string, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = r.all.filter((e) => e.t === t);
    if (found.length) return found;
    await new Promise((res) => setTimeout(res, 20));
  }
  throw new Error(`no ${t} envelope reached the relay`);
}

describe("sealed content on the wire", () => {
  it("seals prompt content in order and advertises enc1 in agent.hello", async () => {
    relay = await new FakeRelay().start();
    const machine = loadOrCreateMachineIdentity(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rpwire-")), "machine.key")).identity;
    relay.welcomeBody = { serverTime: Date.now(), lastSeq: null, pendingAnswers: [], devices: [{ deviceId: "dev-1", pubkey: phone.pubkey, caps: [CAP_ENC] }] };

    const sealer = createSealer({
      identity: machine,
      pins: [{ deviceId: "dev-1", pubkey: phone.pubkey }],
      savePins: () => {},
      ctx: () => ({ agentId: "a1", agentLabel: "pi@pc", machineId: "m1", machineName: "PC", machineContext: "personal" }),
    });
    const conn = new Connection({
      relayUrl: relay.url,
      token: "tok",
      agentId: "a1",
      instance: "i1",
      sealer,
      makeHello: () => ({ agentId: "a1", kind: "pi", instance: "i1", epoch: "e1", caps: sealer.caps }),
      onWelcome: (w) => sealer.updateDevices((w as { devices?: unknown }).devices, { trustFirstUse: true }),
      onMessage: () => {},
      onState: () => {},
    });
    conn.start();

    await received(relay, "agent.hello");
    await new Promise((r) => setTimeout(r, 50));
    const hello = (await received(relay, "agent.hello"))[0]!.d as Record<string, unknown>;
    expect(hello.caps).toEqual([CAP_ENC]);

    conn.send("prompt.open", { promptId: "P1", kind: "confirm", category: "permission", title: "¿Permitir?", message: "detalle", options: [{ id: "yes", label: "Sí" }] });
    conn.send("prompt.settled", { promptId: "P1", preview: "Sí" });

    const opens = await received(relay, "prompt.open");
    const settled = await received(relay, "prompt.settled");
    const open = openForPhone(machine.pubkey, machine.keyId);
    const openBody = opens[0]!.d as Record<string, unknown>;
    expect(open(openBody.title, "prompt.open", "P1")).toBe("¿Permitir?");
    expect((openBody.push as Array<{ deviceId: string; body: Sealed }>)[0]!.deviceId).toBe("dev-1");
    expect(open((settled[0]!.d as Record<string, unknown>).preview, "prompt.settled", "P1")).toBe("Sí");
    // Order is preserved across two sealed sends.
    expect(relay.all.findIndex((e) => e.t === "prompt.open")).toBeLessThan(relay.all.findIndex((e) => e.t === "prompt.settled"));
    conn.stop();
  });

  it("aborts the send instead of falling back to clear when sealing fails", async () => {
    relay = await new FakeRelay().start();
    const machine = loadOrCreateMachineIdentity(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rpwirebad-")), "machine.key")).identity;
    // Passes the 60-char length check in parseDevices, but is not a valid SPKI key: deriveContentKey throws.
    const invalidSpki = "A".repeat(80);
    relay.welcomeBody = { serverTime: Date.now(), lastSeq: null, pendingAnswers: [], devices: [{ deviceId: "dev-bad", pubkey: invalidSpki, caps: [CAP_ENC] }] };

    const sealer = createSealer({
      pins: [{ deviceId: "dev-bad", pubkey: invalidSpki }],
      savePins: () => {},
      identity: machine,
      ctx: () => ({ agentId: "a1", agentLabel: "pi@pc", machineId: "m1", machineName: "PC", machineContext: "personal" }),
    });
    const failures: string[] = [];
    const conn = new Connection({
      relayUrl: relay.url,
      token: "tok",
      agentId: "a1",
      instance: "i1",
      sealer,
      makeHello: () => ({ agentId: "a1", kind: "pi", instance: "i1", epoch: "e1", caps: sealer.caps }),
      onWelcome: (w) => sealer.updateDevices((w as { devices?: unknown }).devices),
      onMessage: () => {},
      onState: () => {},
      onSealFailure: (m) => failures.push(m),
    });
    conn.start();
    await received(relay, "agent.hello");
    await new Promise((r) => setTimeout(r, 50));

    conn.send("prompt.open", { promptId: "P1", kind: "confirm", category: "permission", title: "¿Permitir?", message: "detalle", options: [{ id: "yes", label: "Sí" }] });
    await new Promise((r) => setTimeout(r, 200));

    // Fail closed: nothing reached the relay, and the user was told.
    expect(relay.all.filter((e) => e.t === "prompt.open")).toHaveLength(0);
    expect(JSON.stringify(relay.all)).not.toContain("¿Permitir?");
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("no se pudo cifrar");
    conn.stop();
  });

  it("sends no plaintext when a pinned device changes its key", async () => {
    relay = await new FakeRelay().start();
    const machine = loadOrCreateMachineIdentity(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rpwirepin-")), "machine.key")).identity;
    // Pinned under one key; the welcome below announces a DIFFERENT key for the same deviceId.
    const pinnedKey = generateMachineIdentity().pubkey;
    const changedKey = generateMachineIdentity().pubkey;
    relay.welcomeBody = { serverTime: Date.now(), lastSeq: null, pendingAnswers: [], devices: [{ deviceId: "dev-changed", pubkey: changedKey, caps: [CAP_ENC] }] };

    const pins = [{ deviceId: "dev-changed", pubkey: pinnedKey }];
    const failures: string[] = [];
    const sealer = createSealer({
      identity: machine,
      pins,
      savePins: () => {},
      ctx: () => ({ agentId: "a1", agentLabel: "pi@pc", machineId: "m1", machineName: "PC", machineContext: "personal" }),
    });
    const conn = new Connection({
      relayUrl: relay.url,
      token: "tok",
      agentId: "a1",
      instance: "i1",
      sealer,
      makeHello: () => ({ agentId: "a1", kind: "pi", instance: "i1", epoch: "e1", caps: sealer.caps }),
      onWelcome: (w) => sealer.updateDevices((w as { devices?: unknown }).devices),
      onMessage: () => {},
      onState: () => {},
      onSealFailure: (m) => failures.push(m),
    });
    conn.start();
    await received(relay, "agent.hello");
    await new Promise((r) => setTimeout(r, 50));

    conn.send("prompt.open", { promptId: "P2", kind: "confirm", category: "permission", title: "¿Permitir?", message: "detalle", options: [{ id: "yes", label: "Sí" }] });
    await new Promise((r) => setTimeout(r, 200));

    // The property: no plaintext on the wire, asserted by absence rather than by a throw.
    expect(relay.all.filter((e) => e.t === "prompt.open")).toHaveLength(0);
    expect(JSON.stringify(relay.all)).not.toContain("¿Permitir?");
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/changed|re-pair/);
    conn.stop();
  });
  /** Event wait: resolves on condition, never on a fixed sleep (S32). */
  const waitFor = (predicate: () => boolean, ms = 3000): Promise<void> =>
    new Promise((resolve, reject) => {
      const started = Date.now();
      const tick = (): void => {
        if (predicate()) return resolve();
        if (Date.now() - started > ms) return reject(new Error("waitFor timed out"));
        // Poll on a condition with setTimeout(tick, 5), never setImmediate. setImmediate reads as
        // "faster wait" and is the opposite: it re-enters the check phase continuously and starves the
        // poll phase, so the socket cannot deliver the very event the waiter waits for. This was once
        // misdiagnosed as a production defect in the re-arm; the re-arm was correct and the poller blocked it.
        setTimeout(tick, 5);
      };
      tick();
    });

  /**
   * S30 + S31 + S33: the relay re-announces the device directory, so the latch must re-arm or one hostile
   * frame mutes the session. Re-arming is safe ONLY because transform still refuses on a bad pin, so this
   * asserts both halves together: the next send is attempted again, and it still carries no plaintext.
   */
  it("re-arms the latch on a device-directory welcome without ever leaking plaintext", async () => {
    relay = await new FakeRelay().start();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rpwirearm-"));
    const machine = loadOrCreateMachineIdentity(path.join(dir, "machine" + ".key")).identity;
    const welcomeBody = { serverTime: Date.now(), lastSeq: null, pendingAnswers: [], devices: [{ deviceId: "dev-arm", pubkey: generateMachineIdentity().pubkey, caps: [CAP_ENC] }] };
    relay.welcomeBody = welcomeBody;
    const pins = [{ deviceId: "dev-arm", pubkey: generateMachineIdentity().pubkey }];
    const failures: string[] = [];
    const logs: string[] = [];
    const sealer = createSealer({
      identity: machine,
      pins,
      savePins: () => {},
      ctx: () => ({ agentId: "a1", agentLabel: "pi@pc", machineId: "m1", machineName: "PC", machineContext: "personal" }),
    });
    const conn = new Connection({
      relayUrl: relay.url,
      token: "tok",
      agentId: "a1",
      instance: "i1",
      sealer,
      makeHello: () => ({ agentId: "a1", kind: "pi", instance: "i1", epoch: "e1", caps: sealer.caps }),
      onWelcome: (w) => sealer.updateDevices((w as { devices?: unknown }).devices),
      onMessage: () => {},
      onState: () => {},
      onSealFailure: (m) => failures.push(m),
      onLog: (m) => logs.push(m),
    });
    conn.start();
    await waitFor(() => relay!.all.some((e) => e.t === "agent.hello"));
    const prompt = (id: string) => ({ promptId: id, kind: "confirm", category: "permission", title: "¿Permitir?", message: "detalle", options: [{ id: "yes", label: "Sí" }] });
    // S33: the first send is refused and nothing reaches the wire.
    conn.send("prompt.open", prompt("P1"));
    await waitFor(() => failures.length === 1);
    // S30: the relay re-announces the directory; the latch re-arms.
    relay.deliver(envelope("agent.welcome", welcomeBody));
    await waitFor(() => logs.some((m) => m.includes("re-arming")));
    // Second half: attempted again (a second visible outcome, S31) ...
    conn.send("prompt.open", prompt("P2"));
    await waitFor(() => failures.length === 2);
    // ... and still no plaintext, so re-arming cannot leak.
    expect(relay.all.filter((e) => e.t === "prompt.open")).toHaveLength(0);
    expect(JSON.stringify(relay.all)).not.toContain("detalle");
    expect(failures.length).toBe(2);
    conn.stop();
  });
}
);
