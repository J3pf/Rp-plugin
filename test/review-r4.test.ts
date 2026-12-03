import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { registerCommands } from "../src/extension/commands.ts";
import { Connection } from "../src/extension/connection.ts";
import { createSealer } from "../src/extension/sealing.ts";
import { generateMachineIdentity, loadOrCreateMachineIdentity } from "../src/shared/e2e/identity.ts";
import { CAP_ENC } from "../src/shared/e2e/seal.ts";
import { envelope } from "../src/shared/protocol.ts";
import { FakeRelay, baseConfig, makeCtx, makePi } from "./helpers.ts";

let relay: FakeRelay | undefined;
afterEach(async () => {
  await relay?.stop();
  relay = undefined;
});

const waitFor = (predicate: () => boolean, ms = 3000): Promise<void> =>
  new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = (): void => {
      if (predicate()) return resolve();
      if (Date.now() - started > ms) return reject(new Error("waitFor timed out"));
      // setTimeout, never setImmediate: setImmediate starves the poll phase the socket needs.
      setTimeout(tick, 5);
    };
    tick();
  });

const USAGE = "RP device — confianza de dispositivos cifrados.";
const notified = (ctx: any): string[] => (ctx.ui.notify.mock.calls as unknown[][]).map((c) => String(c[0]));

const prompt = (id: string) => ({ promptId: id, kind: "confirm", category: "permission", title: "¿Permitir?", message: "detalle", options: [{ id: "yes", label: "Sí" }] });

describe("R3-001: the user-facing device commands", () => {
  function setup(): { run: (args: string) => Promise<unknown>; ctx: any } {
    const { pi, commands } = makePi();
    const cfgPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rpdev-")), "config.json");
    registerCommands(pi, { cfg: baseConfig("http://127.0.0.1:1", { machineToken: null }), cfgPath, getRuntime: () => undefined, startRuntime: () => {}, stopRuntime: async () => {} } as never);
    const ctx: any = makeCtx();
    return { run: (args: string) => commands.get("rp").handler(args, ctx), ctx };
  }

  it("/rp device trust reaches the trust branch instead of the usage warning", async () => {
    const { run, ctx } = setup();
    await run("device trust");
    const said = JSON.stringify(notified(ctx));
    // Invoked the way a user types it: the whole args string, not the handler's token list.
    expect(said).not.toContain(USAGE);
  });

  it("/rp device re-pair <id> reaches the re-pair branch instead of the usage warning", async () => {
    const { run, ctx } = setup();
    await run("device re-pair dev-unknown");
    const said = JSON.stringify(notified(ctx));
    expect(said).not.toContain(USAGE);
  });
});

describe("R1-001: a failed pin write must fail closed", () => {
  it("refuses to send when first-use pins cannot be persisted", async () => {
    const machine = generateMachineIdentity();
    const phone = generateMachineIdentity();
    const sealer = createSealer({
      identity: machine,
      pins: [],
      savePins: () => {
        throw new Error("read-only data dir");
      },
      ctx: () => ({ agentId: "a1", agentLabel: "pi@pc", machineId: "m1", machineName: "PC", machineContext: "personal" }),
    });
    sealer.updateDevices([{ deviceId: "dev-a", pubkey: phone.pubkey, caps: [CAP_ENC] }], { trustFirstUse: true });

    // The pin never persisted, so no device is trusted and sealing cannot happen: nothing may go clear.
    expect(sealer.issues().join(" ")).toContain("pin");
    await expect(sealer.transform("prompt.open", prompt("P1"))).rejects.toThrow(/sealing refused/);
  });
});

describe("R4-002: a keyless welcome must not restore clear sending", () => {
  it("keeps refusing after the relay drops every keyed device", async () => {
    relay = await new FakeRelay().start();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rpkeys-"));
    const machine = loadOrCreateMachineIdentity(path.join(dir, "machine" + ".key")).identity;
    const welcomeKeyed = { serverTime: Date.now(), lastSeq: null, pendingAnswers: [], devices: [{ deviceId: "dev-a", pubkey: generateMachineIdentity().pubkey, caps: [CAP_ENC] }] };
    relay.welcomeBody = welcomeKeyed;
    const pins = [{ deviceId: "dev-a", pubkey: generateMachineIdentity().pubkey }];
    const failures: string[] = [];
    const states: string[] = [];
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
      onState: (st: string) => states.push(st),
      onSealFailure: (m) => failures.push(m),
    });
    conn.start();
    await waitFor(() => states.includes("connected") && relay!.all.some((e) => e.t === "agent.hello"));

    // PRECONDITIONS FIRST, or this test can pass vacuously: a pin must exist, a mismatch must have
    // happened, and the refusal must actually be in force before the hostile welcome arrives.
    expect(pins).toHaveLength(1);
    conn.send("prompt.open", prompt("P1"));
    await waitFor(() => failures.length === 1);
    expect(failures[0]).toContain("device key changed");
    expect(sealer.issues().join(" ")).toContain("device key changed");

    // Hostile move: a welcome that advertises no keyed device, after a pin mismatch.
    // Deliver until the sealer actually reports the new directory. A single shot is a race on CI: the
    // connection may still be settling, and re-delivering the same welcome is idempotent.
    const keyless = envelope("agent.welcome", { serverTime: Date.now(), lastSeq: null, pendingAnswers: [], devices: [] });
    const deadline = Date.now() + 5000;
    while (sealer.issues().length > 0 && Date.now() < deadline) {
      relay.deliver(keyless);
      await new Promise((r) => setTimeout(r, 25));
    }
    // Positive signal that the dangerous state was reached: the keyed peer is gone and the issue list is
    // empty again. `!sealer.target()` would be satisfied vacuously, since the mismatch already nulled it.
    expect(sealer.issues()).toEqual([]);

    // The property: the refusal survives a keyless welcome, so nothing leaves in clear.
    conn.send("prompt.open", prompt("P2"));
    await waitFor(() => failures.length >= 2 || relay!.all.some((e) => e.t === "prompt.open"), 1500).catch(() => undefined);
    expect(relay.all.filter((e) => e.t === "prompt.open")).toHaveLength(0);
    expect(JSON.stringify(relay.all)).not.toContain("detalle");
    conn.stop();
  });
});
