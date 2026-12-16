import { createPrivateKey } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Connection } from "../src/extension/connection.ts";
import { createSealer } from "../src/extension/sealing.ts";
import { Runtime } from "../src/extension/runtime.ts";
import { detectStaticEnv } from "../src/extension/environment.ts";
import { generateMachineIdentity, loadOrCreateMachineIdentity } from "../src/shared/e2e/identity.ts";
import { CAP_ENC, deriveContentKey, openText, sealText, sealedAad, type Sealed } from "../src/shared/e2e/seal.ts";
import { envelope, type Envelope } from "../src/shared/protocol.ts";
import { FakeRelay, baseConfig, makeCtx, makePi } from "./helpers.ts";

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
    // Hold the welcome: `agent.hello` leaving is only a frame, while the device directory that makes
    // sealing possible is populated by the welcome. Waiting on the frame raced a send against an empty
    // directory, which left `prompt.open` without `push[]` and failed with a mute TypeError.
    relay.autoWelcome = false;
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
    await waitFor(() => relay!.all.some((e) => e.t === "agent.hello"));
    const hello = (await received(relay, "agent.hello"))[0]!.d as Record<string, unknown>;
    expect(hello.caps).toEqual([CAP_ENC]);

    // The precondition, asserted before the send: the frame is not the state. Until the welcome lands,
    // the sealer has no target and a send cannot seal - so this is asserted, not assumed.
    expect(sealer.target(), `sealer target present before the welcome: ${JSON.stringify(sealer.devices())}`).toBeNull();
    relay.deliver(envelope("agent.welcome", relay.welcomeBody));
    await waitFor(() => sealer.target()?.deviceId === "dev-1");
    expect(sealer.devices().map(({ deviceId, caps }) => ({ deviceId, caps })), `sealer directory did not settle: devices=${JSON.stringify(sealer.devices())} issues=${JSON.stringify(sealer.issues())}`).toEqual([{ deviceId: "dev-1", caps: [CAP_ENC] }]);

    conn.send("prompt.open", { promptId: "P1", kind: "confirm", category: "permission", title: "¿Permitir?", message: "detalle", options: [{ id: "yes", label: "Sí" }] });
    conn.send("prompt.resolved", { promptId: "P1", by: "remote", answer: { confirmed: true } });

    const opens = await received(relay, "prompt.open");
    await received(relay, "prompt.resolved");
    const open = openForPhone(machine.pubkey, machine.keyId);
    const openBody = opens[0]!.d as Record<string, unknown>;
    expect(open(openBody.title, "prompt.open", "P1")).toBe("¿Permitir?");
    expect((openBody.push as Array<{ deviceId: string; body: Sealed }>)[0]!.deviceId).toBe("dev-1");
    // Order is preserved across sealed prompt.open and subsequent prompt.resolved.
    expect(relay.all.findIndex((e) => e.t === "prompt.open")).toBeLessThan(relay.all.findIndex((e) => e.t === "prompt.resolved"));
    conn.stop();
  });

  /**
   * Owner decision (P5): sealing happens when the directory can answer, not when the caller called. A send
   * issued before the welcome WAITS for the directory and leaves sealed, instead of going out in clear. This
   * is the inverted half of the frame-versus-state race: same trigger, opposite assertion.
   */
  it("seals a send issued before the welcome once the directory settles", async () => {
    relay = await new FakeRelay().start();
    relay.autoWelcome = false;
    const machine = loadOrCreateMachineIdentity(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rpwirerace-")), "machine" + ".key")).identity;
    relay.welcomeBody = { serverTime: Date.now(), lastSeq: null, pendingAnswers: [], devices: [{ deviceId: "dev-1", pubkey: phone.pubkey, caps: [CAP_ENC] }] };
    const failures: string[] = [];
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
      onWelcome: (w) => sealer.updateDevices((w as { devices?: unknown }).devices),
      onMessage: () => {},
      onState: () => {},
      onSealFailure: (m) => failures.push(m),
    });
    conn.start();
    await received(relay, "agent.hello");
    expect(sealer.target()).toBeNull();

    const prompt = (id: string) => ({ promptId: id, kind: "confirm", category: "permission", title: "¿Permitir?", message: "detalle", options: [{ id: "yes", label: "Sí" }] });
    conn.send("prompt.open", prompt("P1"));
    relay.deliver(envelope("agent.welcome", relay.welcomeBody));

    const sealed = (await received(relay, "prompt.open"))[0]!.d as Record<string, unknown>;
    expect((sealed.push as Array<{ deviceId: string }>)[0]?.deviceId).toBe("dev-1");
    expect(JSON.stringify(relay.all)).not.toContain("detalle");
    expect(failures).toHaveLength(0);
    conn.stop();
  });

  /**
   * The keyless v1 path must not become a wait: with no pin there is nothing to wait for, so the send goes
   * out in clear immediately, exactly as before. "Wait when waiting helps" is the rule, not "wait always".
   */
  it("keeps the keyless v1 clear path without waiting for a directory", async () => {
    relay = await new FakeRelay().start();
    relay.autoWelcome = false;
    const machine = loadOrCreateMachineIdentity(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rpwirev1-")), "machine" + ".key")).identity;
    // Keyless v1: the relay announces no device at all, so there is no directory to wait for.
    relay.welcomeBody = { serverTime: Date.now(), lastSeq: null, pendingAnswers: [], devices: [] };
    const failures: string[] = [];
    // No pins: sealing is not selected for this machine.
    const sealer = createSealer({
      identity: machine,
      pins: [],
      savePins: () => {},
      ctx: () => ({ agentId: "a1", agentLabel: "pi@pc", machineId: "m1", machineName: "PC", machineContext: "personal" }),
    });
    const conn = new Connection({
      relayUrl: relay.url,
      token: "tok",
      agentId: "a1",
      instance: "i1",
      sealer,
      directoryWaitMs: 5_000,
      makeHello: () => ({ agentId: "a1", kind: "pi", instance: "i1", epoch: "e1", caps: sealer.caps }),
      onWelcome: (w) => sealer.updateDevices((w as { devices?: unknown }).devices),
      onMessage: () => {},
      onState: () => {},
      onSealFailure: (m) => failures.push(m),
    });
    conn.start();
    await received(relay, "agent.hello");

    const startedAt = Date.now();
    conn.send("prompt.open", { promptId: "P1", kind: "confirm", category: "permission", title: "¿Permitir?", message: "detalle", options: [{ id: "yes", label: "Sí" }] });
    relay.deliver(envelope("agent.welcome", relay.welcomeBody));
    const clear = (await received(relay, "prompt.open", 1_000))[0]!.d as Record<string, unknown>;
    expect((clear.push as unknown[] | undefined) ?? []).toHaveLength(0);
    expect(clear.title).toBe("¿Permitir?");
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(failures).toHaveLength(0);
    conn.stop();
  });

  /**
   * The bound, and why it is a bound: with a pin configured and no welcome ever arriving, the queue cannot
   * stay mute forever and must never resolve the wait by sending clear. It fails visibly, naming the wait.
   */
  it("fails visibly, never in clear, when a pinned directory does not settle in time", async () => {
    relay = await new FakeRelay().start();
    relay.autoWelcome = false;
    const machine = loadOrCreateMachineIdentity(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rpwiredead-")), "machine" + ".key")).identity;
    const failures: string[] = [];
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
      directoryWaitMs: 80,
      makeHello: () => ({ agentId: "a1", kind: "pi", instance: "i1", epoch: "e1", caps: sealer.caps }),
      onWelcome: (w) => sealer.updateDevices((w as { devices?: unknown }).devices),
      onMessage: () => {},
      onState: () => {},
      onSealFailure: (m) => failures.push(m),
    });
    conn.start();
    await received(relay, "agent.hello");
    // Controlled clock: the bound is our own timer, so it is advanced exactly instead of racing a real wait.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      conn.send("prompt.open", { promptId: "P1", kind: "confirm", category: "permission", title: "¿Permitir?", message: "detalle", options: [{ id: "yes", label: "Sí" }] });
      await vi.advanceTimersByTimeAsync(100);
      expect(failures.length).toBe(1);
      expect(failures[0]).toMatch(/80 ms|no asent/i);
      expect(relay.all.filter((e) => e.t === "prompt.open")).toHaveLength(0);
      expect(JSON.stringify(relay.all)).not.toContain("detalle");
    } finally {
      vi.useRealTimers();
      conn.stop();
    }
  });

  /** R4-002 regression: one sealing path. A queued pre-welcome send cannot be overtaken by a later one. */
  it("keeps call order when a queued send and a post-welcome send meet", async () => {
    relay = await new FakeRelay().start();
    relay.autoWelcome = false;
    const machine = loadOrCreateMachineIdentity(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rpwireorder-")), "machine" + ".key")).identity;
    relay.welcomeBody = { serverTime: Date.now(), lastSeq: null, pendingAnswers: [], devices: [{ deviceId: "dev-1", pubkey: phone.pubkey, caps: [CAP_ENC] }] };
    const sealer = createSealer({
      identity: machine,
      pins: [{ deviceId: "dev-1", pubkey: phone.pubkey }],
      savePins: () => {},
      ctx: () => ({ agentId: "a1", agentLabel: "pi@pc", machineId: "m1", machineName: "PC", machineContext: "personal" }),
    });
    let conn: Connection;
    conn = new Connection({
      relayUrl: relay.url,
      token: "tok",
      agentId: "a1",
      instance: "i1",
      sealer,
      makeHello: () => ({ agentId: "a1", kind: "pi", instance: "i1", epoch: "e1", caps: sealer.caps }),
      // A send issued inside onWelcome must also land after everything queued before it.
      onWelcome: (w) => {
        sealer.updateDevices((w as { devices?: unknown }).devices);
        conn.send("prompt.open", { promptId: "W", kind: "confirm", category: "permission", title: "¿w?", message: "m", options: [{ id: "yes", label: "Sí" }] });
      },
      onMessage: () => {},
      onState: () => {},
    });
    conn.start();
    await received(relay, "agent.hello");
    const prompt = (id: string) => ({ promptId: id, kind: "confirm", category: "permission", title: "¿Permitir?", message: "detalle", options: [{ id: "yes", label: "Sí" }] });
    conn.send("prompt.open", prompt("A"));
    conn.send("prompt.resolved", { promptId: "A", by: "remote", answer: { confirmed: true } });
    conn.send("prompt.open", prompt("B"));
    relay.deliver(envelope("agent.welcome", relay.welcomeBody));

    await waitFor(() => relay!.all.filter((e) => e.t === "prompt.open").length === 3, 5_000);
    const openedIds = relay.all.filter((e) => e.t === "prompt.open").map((e) => (e.d as { promptId?: string }).promptId);
    expect(openedIds).toEqual(["A", "B", "W"]);
    const order = relay.all.filter((e) => e.t === "prompt.open" || e.t === "prompt.resolved").map((e) => `${e.t}:${(e.d as { promptId?: string }).promptId}`);
    expect(order).toEqual(["prompt.open:A", "prompt.resolved:A", "prompt.open:B", "prompt.open:W"]);
    for (const e of relay.all.filter((x) => x.t === "prompt.open")) expect((e.d as { push?: Array<{ deviceId: string }> }).push?.[0]?.deviceId).toBe("dev-1");
    expect(JSON.stringify(relay.all)).not.toContain("detalle");
    conn.stop();
  });

  /** R4-001 regression: the latch must not leave a spent deadline behind, muting the queue. */
  it("still reports a send queued after the bound was reached, instead of going mute", async () => {
    relay = await new FakeRelay().start();
    relay.autoWelcome = false;
    const machine = loadOrCreateMachineIdentity(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rpwirelatch-")), "machine" + ".key")).identity;
    const failures: string[] = [];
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
      directoryWaitMs: 60,
      makeHello: () => ({ agentId: "a1", kind: "pi", instance: "i1", epoch: "e1", caps: sealer.caps }),
      onWelcome: (w) => sealer.updateDevices((w as { devices?: unknown }).devices),
      onMessage: () => {},
      onState: () => {},
      onSealFailure: (m) => failures.push(m),
    });
    conn.start();
    await received(relay, "agent.hello");
    // Controlled clock, not a 2 s wall-clock wait: the bound is our own timer, so it is advanced exactly.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      conn.send("prompt.open", { promptId: "A", kind: "confirm", category: "permission", title: "¿Permitir?", message: "detalle", options: [{ id: "yes", label: "Sí" }] });
      await vi.advanceTimersByTimeAsync(70);
      expect(failures.length).toBe(1);
      expect(failures[0]).toMatch(/60 ms/);

      // The send AFTER the bound is the one that used to go mute: the spent deadline was never cleared.
      conn.send("prompt.open", { promptId: "B", kind: "confirm", category: "permission", title: "¿Permitir?", message: "detalle", options: [{ id: "yes", label: "Sí" }] });
      await vi.advanceTimersByTimeAsync(70);
      expect(failures.length).toBe(2);
      expect(failures[1]).toMatch(/bloqueado/);
      expect(relay.all.filter((e) => e.t === "prompt.open")).toHaveLength(0);
    } finally {
      vi.useRealTimers();
      conn.stop();
    }
  });

  /** The outbox case: a send queued while offline must not burn the bound, because no welcome can arrive yet. */
  it("delivers a send queued offline, sealed, when the connection arrives after the bound", async () => {
    relay = await new FakeRelay().start();
    const machine = loadOrCreateMachineIdentity(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rpwireoffline-")), "machine" + ".key")).identity;
    relay.welcomeBody = { serverTime: Date.now(), lastSeq: null, pendingAnswers: [], devices: [{ deviceId: "dev-1", pubkey: phone.pubkey, caps: [CAP_ENC] }] };
    const failures: string[] = [];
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
      directoryWaitMs: 60,
      makeHello: () => ({ agentId: "a1", kind: "pi", instance: "i1", epoch: "e1", caps: sealer.caps }),
      onWelcome: (w) => sealer.updateDevices((w as { devices?: unknown }).devices),
      onMessage: () => {},
      onState: () => {},
      onSealFailure: (m) => failures.push(m),
    });
    // Never started: the send is queued with no transport, so no welcome can arrive and no bound may run.
    conn.send("prompt.open", { promptId: "OFF", kind: "confirm", category: "permission", title: "¿Permitir?", message: "detalle", options: [{ id: "yes", label: "Sí" }] });
    await new Promise((r) => setTimeout(r, 5_000));
    conn.start();

    const sealed = (await received(relay, "prompt.open", 8_000))[0]!.d as Record<string, unknown>;
    expect((sealed.push as Array<{ deviceId: string }>)[0]?.deviceId).toBe("dev-1");
    expect(JSON.stringify(relay.all)).not.toContain("detalle");
    expect(failures).toHaveLength(0);
    conn.stop();
  }, 20_000);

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
    await waitFor(() => relay!.all.some((e) => e.t === "agent.hello"));

    conn.send("prompt.open", { promptId: "P1", kind: "confirm", category: "permission", title: "¿Permitir?", message: "detalle", options: [{ id: "yes", label: "Sí" }] });
    await waitFor(() => failures.length >= 1 || relay!.all.some((e) => e.t === "prompt.open"));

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
    await waitFor(() => relay!.all.some((e) => e.t === "agent.hello"));

    conn.send("prompt.open", { promptId: "P2", kind: "confirm", category: "permission", title: "¿Permitir?", message: "detalle", options: [{ id: "yes", label: "Sí" }] });
    await waitFor(() => failures.length >= 1 || relay!.all.some((e) => e.t === "prompt.open"));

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
  it("re-arms only when a pinned enc1 peer is available again, and never leaks", async () => {
    relay = await new FakeRelay().start();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rpwirearm-"));
    const machine = loadOrCreateMachineIdentity(path.join(dir, "machine" + ".key")).identity;
    const pinnedKey = generateMachineIdentity().pubkey;
    const otherKey = generateMachineIdentity().pubkey;
    const keyed = (pubkey: string) => ({ serverTime: Date.now(), lastSeq: null, pendingAnswers: [], devices: [{ deviceId: "dev-arm", pubkey, caps: [CAP_ENC] }] });
    relay.welcomeBody = keyed(otherKey);
    const pins = [{ deviceId: "dev-arm", pubkey: pinnedKey }];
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

    // A mismatch latches a refusal; nothing reaches the wire.
    conn.send("prompt.open", prompt("P1"));
    await waitFor(() => failures.length === 1);
    expect(sealer.issues().join(" ")).toContain("device key changed");

    // A welcome that still offers no trusted key must NOT clear the latch: that was the downgrade.
    relay.deliver(envelope("agent.welcome", { serverTime: Date.now(), lastSeq: null, pendingAnswers: [], devices: [] }));
    await waitFor(() => sealer.issues().length === 0);
    conn.send("prompt.open", prompt("P2"));
    await waitFor(() => failures.length === 2);
    expect(relay.all.filter((e) => e.t === "prompt.open")).toHaveLength(0);

    // Only when the pinned key comes back does the latch re-arm, and the retry is sealed, not clear.
    relay.deliver(envelope("agent.welcome", keyed(pinnedKey)));
    await waitFor(() => logs.some((m) => m.includes("re-arming"))).catch((e) => { throw new Error(`${e.message} [rearm-order] condition=pinned-enc1-rearm-never-logged | tests-before-in-file=seals-in-order,aborts-instead-of-clear,pinned-key-changed | welcomes=${relay!.all.filter((x) => x.t === "agent.welcome").length} issues=${JSON.stringify(sealer.issues())} failures=${failures.length} logs=${logs.length}`); });
    conn.send("prompt.open", prompt("P3"));
    await waitFor(() => relay!.all.some((e) => e.t === "prompt.open"));
    const sent = relay.all.filter((e) => e.t === "prompt.open");
    expect(sent).toHaveLength(1);
    expect((sent[0]!.d as Record<string, unknown>).sealedFor).toBe("dev-arm");
    expect(JSON.stringify(relay.all)).not.toContain("detalle");
    conn.stop();
  });

  it("enables sealing live when agent.devices.update announces a newly paired phone and drops revoked devices immediately", async () => {
    relay = await new FakeRelay().start();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rpwirelive-"));
    const machine = loadOrCreateMachineIdentity(path.join(dir, "machine.key")).identity;
    // Initial /rp serve session: welcome arrives with zero devices paired yet.
    relay.welcomeBody = { serverTime: Date.now(), lastSeq: null, pendingAnswers: [], devices: [] };
    let savedPins: Array<{ deviceId: string; pubkey: string }> = [];
    const failures: string[] = [];
    const sealer = createSealer({
      identity: machine,
      pins: [],
      savePins: (next) => { savedPins = next.map((p) => ({ ...p })); },
      ctx: () => ({ agentId: "a1", agentLabel: "pi@pc", machineId: "m1", machineName: "PC", machineContext: "personal" }),
    });
    const conn = new Connection({
      relayUrl: relay.url,
      token: "tok",
      agentId: "a1",
      instance: "i1",
      sealer,
      directoryWaitMs: 60,
      makeHello: () => ({ agentId: "a1", kind: "pi", instance: "i1", epoch: "e1", caps: sealer.caps }),
      onWelcome: (w) => sealer.updateDevices((w as { devices?: unknown }).devices, { trustFirstUse: true }),
      onMessage: () => {},
      onState: () => {},
      onSealFailure: (m) => failures.push(m),
    });
    conn.start();
    await waitFor(() => conn.connected);
    expect(sealer.devices()).toEqual([]);
    expect(sealer.target()).toBeNull();

    // Phone scans QR and pairs -> relay broadcasts agent.devices.update without reconnecting.
    relay.deliver(envelope("agent.devices.update", {
      devices: [{ deviceId: "dev-live", pubkey: phone.pubkey, caps: [CAP_ENC] }],
    }));
    await waitFor(() => sealer.target()?.deviceId === "dev-live");
    expect(savedPins).toEqual([{ deviceId: "dev-live", pubkey: phone.pubkey }]);

    conn.send("prompt.open", {
      promptId: "LIVE1",
      kind: "confirm",
      category: "permission",
      title: "¿Permitir live?",
      message: "secreto-live",
      options: [{ id: "yes", label: "Sí" }],
    });
    const opens = await received(relay, "prompt.open");
    const openBody = opens[0]!.d as Record<string, unknown>;
    expect(openBody.sealedFor).toBe("dev-live");
    expect(openForPhone(machine.pubkey, machine.keyId)(openBody.title, "prompt.open", "LIVE1")).toBe("¿Permitir live?");
    expect(JSON.stringify(openBody)).not.toContain("secreto-live");

    // Phone is revoked -> relay broadcasts empty device list; sealer drops the device immediately.
    relay.deliver(envelope("agent.devices.update", { devices: [] }));
    await waitFor(() => sealer.devices().length === 0);
    expect(sealer.target()).toBeNull();

    // Subsequent prompt must not leak plaintext to the relay after revocation.
    conn.send("prompt.open", {
      promptId: "LIVE2",
      kind: "confirm",
      category: "permission",
      title: "after-revoke",
      message: "secreto-post-revoke",
      options: [{ id: "yes", label: "Sí" }],
    });
    await waitFor(() => failures.length >= 1, 2_000);
    expect(relay.all.filter((e) => e.t === "prompt.open")).toHaveLength(1);
    expect(JSON.stringify(relay.all)).not.toContain("secreto-post-revoke");
    conn.stop();
  });

  it("resolves a pending directory-wait latch when agent.devices.update delivers the pinned device", async () => {
    relay = await new FakeRelay().start();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rpwirelatch2-"));
    const machine = loadOrCreateMachineIdentity(path.join(dir, "machine.key")).identity;
    relay.welcomeBody = { serverTime: Date.now(), lastSeq: null, pendingAnswers: [], devices: [] };
    const failures: string[] = [];
    const sealer = createSealer({
      identity: machine,
      pins: [{ deviceId: "dev-wait", pubkey: phone.pubkey }],
      savePins: () => {},
      ctx: () => ({ agentId: "a1", agentLabel: "pi@pc", machineId: "m1", machineName: "PC", machineContext: "personal" }),
    });
    const conn = new Connection({
      relayUrl: relay.url,
      token: "tok",
      agentId: "a1",
      instance: "i1",
      sealer,
      directoryWaitMs: 3_000,
      makeHello: () => ({ agentId: "a1", kind: "pi", instance: "i1", epoch: "e1", caps: sealer.caps }),
      onWelcome: (w) => sealer.updateDevices((w as { devices?: unknown }).devices, { trustFirstUse: true }),
      onMessage: () => {},
      onState: () => {},
      onSealFailure: (m) => failures.push(m),
    });
    conn.start();
    await waitFor(() => conn.connected);
    expect(sealer.awaitDirectory()).toBe(true);

    // Queued while directory is unsettled (no pinned device announced yet).
    conn.send("prompt.open", {
      promptId: "WAIT1",
      kind: "confirm",
      category: "permission",
      title: "¿Esperar?",
      message: "secreto-wait",
      options: [{ id: "yes", label: "Sí" }],
    });
    expect(relay.all.filter((e) => e.t === "prompt.open")).toHaveLength(0);

    // Live agent.devices.update resolves the directory-wait latch and seals the queued send.
    relay.deliver(envelope("agent.devices.update", {
      devices: [{ deviceId: "dev-wait", pubkey: phone.pubkey, caps: [CAP_ENC] }],
    }));

    const opens = await received(relay, "prompt.open");
    const openBody = opens[0]!.d as Record<string, unknown>;
    expect(openBody.sealedFor).toBe("dev-wait");
    expect(openForPhone(machine.pubkey, machine.keyId)(openBody.message, "prompt.open", "WAIT1")).toBe("secreto-wait");
    expect(failures).toEqual([]);
    conn.stop();
  });

  it("unseals inbound user.message and prompt.answer before dispatching onMessage (JD-01)", async () => {
    relay = await new FakeRelay().start();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rpwire-in-"));
    const machine = loadOrCreateMachineIdentity(path.join(dir, "machine.key")).identity;
    relay.welcomeBody = {
      serverTime: Date.now(),
      lastSeq: null,
      pendingAnswers: [],
      devices: [{ deviceId: "dev-1", pubkey: phone.pubkey, caps: [CAP_ENC] }],
    };

    const sealer = createSealer({
      identity: machine,
      pins: [{ deviceId: "dev-1", pubkey: phone.pubkey }],
      savePins: () => {},
      ctx: () => ({ agentId: "a1", agentLabel: "pi@pc", machineId: "m1", machineName: "PC", machineContext: "personal" }),
    });
    const receivedInbound: Envelope[] = [];
    const failures: string[] = [];
    const conn = new Connection({
      relayUrl: relay.url,
      token: "tok",
      agentId: "a1",
      instance: "i1",
      sealer,
      makeHello: () => ({ agentId: "a1", kind: "pi", instance: "i1", epoch: "e1", caps: sealer.caps }),
      onWelcome: (w) => sealer.updateDevices((w as { devices?: unknown }).devices, { trustFirstUse: true }),
      onMessage: (env) => receivedInbound.push(env),
      onSealFailure: (m) => failures.push(m),
    });
    conn.start();
    try {
      await waitFor(() => conn.connected && sealer.target()?.deviceId === "dev-1");

      const phoneKey = deriveContentKey(createPrivateKey(phone.privateKeyPem), machine.pubkey, phone.keyId);
      const sealedMsg = sealText(phoneKey, phone.keyId, "Run tests please", sealedAad(phone.keyId, "user.message", "cmsg-1"));
      relay.deliver(
        envelope("user.message", { clientMsgId: "cmsg-1", deviceId: "dev-1", text: sealedMsg, delivery: "auto" }),
      );

      const sealedAns = sealText(phoneKey, phone.keyId, "Approved with note", sealedAad(phone.keyId, "prompt.answer", "p-42"));
      relay.deliver(
        envelope("prompt.answer", { promptId: "p-42", deviceId: "dev-1", answer: { text: sealedAns } }),
      );

      await waitFor(() => receivedInbound.length === 2);
      expect(receivedInbound[0]!.t).toBe("user.message");
      expect((receivedInbound[0]!.d as any).text).toBe("Run tests please");
      expect(receivedInbound[1]!.t).toBe("prompt.answer");
      expect((receivedInbound[1]!.d as any).answer).toEqual({ text: "Approved with note" });
      expect(failures).toEqual([]);
    } finally {
      conn.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects undecryptable sealed user.message fast with user.message.ack instead of hanging (JD-01)", async () => {
    relay = await new FakeRelay().start();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rpwire-in-fail-"));
    const machine = loadOrCreateMachineIdentity(path.join(dir, "machine.key")).identity;
    const rogue = generateMachineIdentity();
    relay.welcomeBody = {
      serverTime: Date.now(),
      lastSeq: null,
      pendingAnswers: [],
      devices: [{ deviceId: "dev-1", pubkey: rogue.pubkey, caps: [CAP_ENC] }],
    };

    const sealer = createSealer({
      identity: machine,
      pins: [{ deviceId: "dev-1", pubkey: phone.pubkey }],
      savePins: () => {},
      ctx: () => ({ agentId: "a1", agentLabel: "pi@pc", machineId: "m1", machineName: "PC", machineContext: "personal" }),
    });
    const receivedInbound: Envelope[] = [];
    const failures: string[] = [];
    const conn = new Connection({
      relayUrl: relay.url,
      token: "tok",
      agentId: "a1",
      instance: "i1",
      sealer,
      makeHello: () => ({ agentId: "a1", kind: "pi", instance: "i1", epoch: "e1", caps: sealer.caps }),
      onWelcome: (w) => sealer.updateDevices((w as { devices?: unknown }).devices, { trustFirstUse: true }),
      onMessage: (env) => receivedInbound.push(env),
      onSealFailure: (m) => failures.push(m),
    });
    conn.start();
    try {
      await waitFor(() => conn.connected && sealer.issues().length > 0);

      const rogueKey = deriveContentKey(createPrivateKey(rogue.privateKeyPem), machine.pubkey, rogue.keyId);
      const badBox = sealText(rogueKey, rogue.keyId, "tampered", sealedAad(rogue.keyId, "user.message", "cmsg-bad"));
      relay.deliver(envelope("user.message", { clientMsgId: "cmsg-bad", deviceId: "dev-1", text: badBox }));

      const acks = await received(relay, "user.message.ack");
      expect(acks[0]!.d).toEqual({ clientMsgId: "cmsg-bad", disposition: "rejected", error: "e2e_unseal_failed" });
      expect(receivedInbound).toHaveLength(0);
      expect(failures.some((m) => m.includes("user.message"))).toBe(true);
    } finally {
      conn.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("seals or omits Runtime.makeHello().openPrompts according to device directory trust (JD-S4)", async () => {
    relay = await new FakeRelay().start();
    relay.autoWelcome = false;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rpwire-rt-hello-"));
    const prevCfg = process.env.RP_CONFIG;
    process.env.RP_CONFIG = path.join(dir, "config.json");
    const keyPath = path.join(dir, "machine.key");
    const stored = loadOrCreateMachineIdentity(keyPath);
    const machine = stored.identity;
    const rogue = generateMachineIdentity();
    stored.saveDevicePins([{ deviceId: "dev-1", pubkey: phone.pubkey }]);

    const { pi } = makePi();
    const ctx = makeCtx({ sessionId: "sess-hello-e2e" });
    const rt = new Runtime(
      pi,
      ctx,
      baseConfig(relay.url, { e2e: true }),
      { ...detectStaticEnv({}), launcher: "pi", herdr: null, spawnId: null },
      "startup",
    );
    try {
      const openPrompt = rt.broker.openSpec(
        {
          kind: "confirm",
          title: "TOP_SECRET_NATIVE_PROMPT",
          message: "cat /etc/secret",
          options: [{ id: "allow", label: "Allow secret" }],
        },
        true,
      );

      // Before welcome: pin exists and directory has not announced anything yet -> awaitDirectory() is true -> omit openPrompts!
      expect(rt.makeHello().openPrompts).toEqual([]);

      // Start connection and deliver welcome with pinned phone -> makeHello().openPrompts is sealed!
      rt.start();
      await received(relay, "agent.hello");
      relay.deliver(
        envelope("agent.welcome", {
          serverTime: Date.now(),
          lastSeq: null,
          pendingAnswers: [],
          devices: [{ deviceId: "dev-1", pubkey: phone.pubkey, caps: [CAP_ENC] }],
        }),
      );
      await waitFor(() => rt.conn.connected);

      const sealedHello = rt.makeHello();
      expect(sealedHello.openPrompts).toHaveLength(1);
      const hp = sealedHello.openPrompts[0] as unknown as Record<string, any>;
      expect(hp.sealedFor).toBe("dev-1");
      expect(JSON.stringify(hp)).not.toContain("TOP_SECRET_NATIVE_PROMPT");
      expect(JSON.stringify(hp)).not.toContain("cat /etc/secret");
      const open = openForPhone(machine.pubkey, machine.keyId);
      expect(open(hp.title, "prompt.open", openPrompt.id)).toBe("TOP_SECRET_NATIVE_PROMPT");
      expect(open(hp.message, "prompt.open", openPrompt.id)).toBe("cat /etc/secret");
      expect(open(hp.options[0].label, "prompt.open", openPrompt.id)).toBe("Allow secret");

      // Second untrusted device appears alongside pinned dev-1 -> makeHello().openPrompts preserves sealedViews for dev-1 ONLY (zero plaintext).
      relay.deliver(
        envelope("agent.devices.update", {
          devices: [
            { deviceId: "dev-1", pubkey: phone.pubkey, caps: [CAP_ENC] },
            { deviceId: "dev-untrusted", pubkey: rogue.pubkey, caps: [CAP_ENC] },
          ],
        }),
      );
      await waitFor(() => {
        const hpMulti = rt.makeHello().openPrompts[0] as unknown as Record<string, any> | undefined;
        return Array.isArray(hpMulti?.sealedViews) && hpMulti.sealedViews.length === 1;
      });
      const multiHelloPrompt = rt.makeHello().openPrompts[0] as unknown as Record<string, any>;
      expect(multiHelloPrompt.sealedFor).toBeUndefined();
      expect(multiHelloPrompt.sealedViews.map((v: any) => v.deviceId)).toEqual(["dev-1"]);
      expect(JSON.stringify(multiHelloPrompt)).not.toContain("TOP_SECRET_NATIVE_PROMPT");
      expect(open(multiHelloPrompt.sealedViews[0].title, "prompt.open", openPrompt.id)).toBe("TOP_SECRET_NATIVE_PROMPT");

      // Hostile key mismatch on the ONLY pinned device -> 0 trusted peers -> fail closed, omit openPrompts!
      relay.deliver(
        envelope("agent.devices.update", {
          devices: [{ deviceId: "dev-1", pubkey: rogue.pubkey, caps: [CAP_ENC] }],
        }),
      );
      await waitFor(() => rt.makeHello().openPrompts.length === 0);
      expect(rt.makeHello().openPrompts).toEqual([]);

      rt.broker.close(openPrompt);
    } finally {
      await rt.dispose();
      if (prevCfg === undefined) delete process.env.RP_CONFIG;
      else process.env.RP_CONFIG = prevCfg;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("disables E2E sealing on Runtime when cfg.e2e is false even if pinned machine.key exists", async () => {
    relay = await new FakeRelay().start();
    relay.autoWelcome = false;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rpwire-rt-disabled-"));
    const prevCfg = process.env.RP_CONFIG;
    process.env.RP_CONFIG = path.join(dir, "config.json");
    const stored = loadOrCreateMachineIdentity(path.join(dir, "machine.key"));
    stored.saveDevicePins([{ deviceId: "dev-1", pubkey: phone.pubkey }]);

    const { pi, sent } = makePi();
    const ctx = makeCtx({ sessionId: "sess-hello-e2e-off" });
    const rt = new Runtime(
      pi,
      ctx,
      baseConfig(relay.url, { e2e: false }),
      { ...detectStaticEnv({}), launcher: "pi", herdr: null, spawnId: null },
      "startup",
    );
    try {
      const openPrompt = rt.broker.openSpec(
        { kind: "confirm", title: "Clear when e2e off", message: "Plain body" },
        true,
      );
      const hello = rt.makeHello();
      expect(hello.caps).toEqual([]);
      expect(hello.openPrompts).toHaveLength(1);
      expect(hello.openPrompts[0]!.title).toBe("Clear when e2e off");

      rt.start();
      await received(relay, "agent.hello");
      relay.deliver(
        envelope("agent.welcome", {
          serverTime: Date.now(),
          lastSeq: null,
          pendingAnswers: [],
          devices: [{ deviceId: "dev-1", pubkey: phone.pubkey, caps: [CAP_ENC] }],
        }),
      );
      await waitFor(() => rt.conn.connected);

      relay.deliver(
        envelope("user.message", {
          clientMsgId: "msg-clear-1",
          text: "hola en claro",
          delivery: "auto",
        }),
      );
      await waitFor(() => sent.some((m) => m.content === "hola en claro"));
      expect(sent.find((m) => m.content === "hola en claro")).toBeTruthy();
      rt.broker.close(openPrompt);
    } finally {
      await rt.dispose();
      if (prevCfg === undefined) delete process.env.RP_CONFIG;
      else process.env.RP_CONFIG = prevCfg;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("passes Runtime.makeHello().openPrompts through in clear when no enc1 peer or pin exists (JD-S4)", async () => {
    relay = await new FakeRelay().start();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rpwire-rt-clear-"));
    const prevCfg = process.env.RP_CONFIG;
    process.env.RP_CONFIG = path.join(dir, "config.json");
    const { pi } = makePi();
    const ctx = makeCtx({ sessionId: "sess-hello-clear" });
    const rt = new Runtime(
      pi,
      ctx,
      baseConfig(relay.url, { e2e: true }),
      { ...detectStaticEnv({}), launcher: "pi", herdr: null, spawnId: null },
      "startup",
    );
    try {
      const openPrompt = rt.broker.openSpec(
        { kind: "confirm", title: "Clear prompt title", message: "Clear body" },
        true,
      );
      const hello = rt.makeHello();
      expect(hello.openPrompts).toHaveLength(1);
      expect(hello.openPrompts[0]!.title).toBe("Clear prompt title");
      expect(hello.openPrompts[0]!.message).toBe("Clear body");
      rt.broker.close(openPrompt);
    } finally {
      await rt.dispose();
      if (prevCfg === undefined) delete process.env.RP_CONFIG;
      else process.env.RP_CONFIG = prevCfg;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps non-pin sealFailure latched instead of clearing via reloadPins when issues() is empty (JD-R2-S1)", async () => {
    relay = await new FakeRelay().start();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rpwire-jdr2s1-"));
    const machine = loadOrCreateMachineIdentity(path.join(dir, "machine.key")).identity;
    const malformedPubkey = "A".repeat(80);
    relay.welcomeBody = {
      serverTime: Date.now(),
      lastSeq: null,
      pendingAnswers: [],
      devices: [{ deviceId: "dev-badkey", pubkey: malformedPubkey, caps: [CAP_ENC] }],
    };
    const failures: string[] = [];
    const sealer = createSealer({
      identity: machine,
      pins: [{ deviceId: "dev-badkey", pubkey: malformedPubkey }],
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
      onSealFailure: (m) => failures.push(m),
    });
    try {
      conn.start();
      await waitFor(() => conn.connected && sealer.target()?.deviceId === "dev-badkey");
      expect(sealer.issues()).toEqual([]);

      // First prompt fails crypto derivation on malformed pubkey -> latches sealFailure with issues() === [].
      conn.send("prompt.open", {
        promptId: "BAD1",
        kind: "confirm",
        category: "permission",
        title: "Secret 1",
        message: "Body 1",
        options: [{ id: "yes", label: "Yes" }],
      });
      await waitFor(() => failures.length >= 1, 2_000);

      // Subsequent pass-through event must stay blocked by the latch (never unlatched by no-op reloadPins).
      conn.send("agent.event", { epoch: "e1", seq: 1, e: { type: "message_end", text: "should-stay-blocked" } });
      await waitFor(() => failures.length >= 2, 2_000);
      expect(relay.all.filter((e) => e.t === "agent.event")).toEqual([]);
      expect(JSON.stringify(relay.all)).not.toContain("should-stay-blocked");
    } finally {
      conn.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}
);
