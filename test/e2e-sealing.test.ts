import { createPrivateKey } from "node:crypto";
import { describe, expect, it } from "vitest";
import { generateMachineIdentity } from "../src/shared/e2e/identity.ts";
import { deriveContentKey, openJson, openText, sealText, sealedAad, type Sealed } from "../src/shared/e2e/seal.ts";
import { parseDevices, sealTarget } from "../src/shared/e2e/directory.ts";
import { createSealer } from "../src/extension/sealing.ts";

const machine = generateMachineIdentity();
const phone = generateMachineIdentity();
const tablet = generateMachineIdentity();

function device(identity: ReturnType<typeof generateMachineIdentity>, id: string) {
  return { deviceId: id, pubkey: identity.pubkey, caps: ["enc1"] };
}

/** Opens a field the way the phone would: derive the pair key from its own private key. */
function opener(identity: ReturnType<typeof generateMachineIdentity>, machinePubkey: string, ownKeyId: string) {
  const key = deriveContentKey(createPrivateKey(identity.privateKeyPem), machinePubkey, ownKeyId);
  return (value: unknown, t: string, id?: string) => openText(key, value as never, sealedAad(machine.keyId, t, id));
}

function makeSealer(devices: unknown, pins: Array<{ deviceId: string; pubkey: string }> = [], trustFirstUse = true) {
  const logs: string[] = [];
  let savedPins = pins.map((pin) => ({ ...pin }));
  const sealer = createSealer({
    identity: machine,
    pins,
    savePins: (next) => { savedPins = next.map((pin) => ({ ...pin })); },
    ctx: () => ({ agentId: "agent-1", agentLabel: "pi@pc", machineId: "m1", machineName: "PC", machineContext: "personal" }),
    onLog: (m) => logs.push(m),
  });
  sealer.updateDevices(parseDevices(devices), { trustFirstUse });
  return { sealer, logs, savedPins: () => savedPins };
}

const OPEN_PROMPT = {
  promptId: "P1",
  agentId: "agent-1",
  kind: "confirm",
  category: "permission",
  title: "¿Permitir rm -rf build?",
  message: "El agente quiere borrar la carpeta",
  options: [{ id: "yes", label: "Permitir" }, { id: "no", label: "Denegar" }],
  allowFreeText: false,
  danger: "high",
  expiresAt: "2026-01-01T00:10:00.000Z",
};

describe("sealing outbound content", () => {
  it("announces enc1 and seals prompt content for the paired phone", async () => {
    const { sealer } = makeSealer({ devices: [device(phone, "dev-1")] });
    expect(sealer.caps).toEqual(["enc1"]);

    const sealed = (await sealer.transform("prompt.open", OPEN_PROMPT)) as Record<string, any>;
    const open = opener(phone, machine.pubkey, phone.keyId);
    expect(open(sealed.title, "prompt.open", "P1")).toBe(OPEN_PROMPT.title);
    expect(open(sealed.message, "prompt.open", "P1")).toBe(OPEN_PROMPT.message);
    expect(open(sealed.options[0].label, "prompt.open", "P1")).toBe("Permitir");
    // Routing metadata stays readable so the relay can still route and the app can still render.
    expect(sealed.kind).toBe("confirm");
    expect(sealed.category).toBe("permission");
    expect(sealed.danger).toBe("high");
    expect(sealed.options[0].id).toBe("yes");
  });

  it("seals questionnaire questions[].question, questions[].header, and questions[].options[].label", async () => {
    const { sealer } = makeSealer({ devices: [device(phone, "dev-1")] });
    const questionnaire = {
      promptId: "Q1",
      agentId: "agent-1",
      kind: "questionnaire",
      category: "question",
      title: "Configuración del deploy",
      questions: [
        {
          question: "¿Qué entorno quieres desplegar?",
          header: "Entorno",
          multiSelect: false,
          allowFreeText: true,
          options: [
            { id: "staging", label: "Staging", description: "Preproducción", preview: "echo secret-preview" },
            { id: "prod", label: "Producción" },
          ],
        },
        {
          question: "¿Incluir migraciones?",
          options: [{ id: "yes", label: "Sí" }],
        },
      ],
      danger: "medium",
      expiresAt: null,
    };

    const sealed = (await sealer.transform("prompt.open", questionnaire)) as Record<string, any>;
    const open = opener(phone, machine.pubkey, phone.keyId);

    expect(sealed.sealedFor).toBe("dev-1");
    expect(open(sealed.title, "prompt.open", "Q1")).toBe("Configuración del deploy");

    const q0 = sealed.questions[0];
    expect(typeof q0.question).toBe("object");
    expect(open(q0.question, "prompt.open", "Q1")).toBe("¿Qué entorno quieres desplegar?");
    expect(typeof q0.header).toBe("object");
    expect(open(q0.header, "prompt.open", "Q1")).toBe("Entorno");
    expect(q0.multiSelect).toBe(false);
    expect(q0.allowFreeText).toBe(true);
    expect("label" in q0).toBe(false);
    expect(q0.options[0].id).toBe("staging");
    expect(open(q0.options[0].label, "prompt.open", "Q1")).toBe("Staging");
    // C-01: plaintext description and preview are stripped when sealing options.
    expect(q0.options[0].description).toBeUndefined();
    expect(q0.options[0].preview).toBeUndefined();
    expect(open(q0.options[1].label, "prompt.open", "Q1")).toBe("Producción");

    const q1 = sealed.questions[1];
    expect(open(q1.question, "prompt.open", "Q1")).toBe("¿Incluir migraciones?");
    expect("header" in q1).toBe(false);
    expect("label" in q1).toBe(false);
    expect(open(q1.options[0].label, "prompt.open", "Q1")).toBe("Sí");
    expect(JSON.stringify(sealed.questions)).not.toContain("¿Qué entorno");
    expect(JSON.stringify(sealed.questions)).not.toContain("Entorno");
    expect(JSON.stringify(sealed.questions)).not.toContain("Staging");
    expect(JSON.stringify(sealed.questions)).not.toContain("Preproducción");
    expect(JSON.stringify(sealed.questions)).not.toContain("secret-preview");
  });

  it("adds one sealed push body per device, each readable only by its own device", async () => {
    const { sealer } = makeSealer({ devices: [device(phone, "dev-1"), device(tablet, "dev-2")] });
    const sealed = (await sealer.transform("prompt.open", OPEN_PROMPT)) as Record<string, any>;

    expect(sealed.push).toHaveLength(2);
    expect(sealed.push.map((p: any) => p.deviceId).sort()).toEqual(["dev-1", "dev-2"]);

    const forPhone = sealed.push.find((p: any) => p.deviceId === "dev-1")!.body as Sealed;
    const forTablet = sealed.push.find((p: any) => p.deviceId === "dev-2")!.body as Sealed;
    const phoneKey = deriveContentKey(createPrivateKey(phone.privateKeyPem), machine.pubkey, phone.keyId);
    const tabletKey = deriveContentKey(createPrivateKey(tablet.privateKeyPem), machine.pubkey, tablet.keyId);

    const body = openJson<Record<string, any>>(phoneKey, forPhone, sealedAad(machine.keyId, "push"));
    expect(body).toMatchObject({ promptId: "P1", title: OPEN_PROMPT.title, agentLabel: "pi@pc", machineName: "PC", kind: "confirm" });
    expect(body?.options).toEqual(OPEN_PROMPT.options);
    // One device's push body must never open with another device's key.
    expect(openJson(tabletKey, forPhone, sealedAad(machine.keyId, "push"))).toBeNull();
  });

  it("leaves content in clear when no device can receive sealed text", async () => {
    // enc1 is a capability of this machine, not a promise about the current peer: until a device
    // key shows up in agent.welcome.devices there is nothing to seal for.
    const none = makeSealer({ devices: [] }).sealer;
    expect(none.caps).toEqual(["enc1"]);
    const clear = (await none.transform("prompt.open", OPEN_PROMPT)) as Record<string, unknown>;
    expect(clear.title).toBe(OPEN_PROMPT.title);
    expect(clear.push).toEqual([]);

    const v1Device = makeSealer({ devices: [{ deviceId: "old", pubkey: phone.pubkey, caps: [] }] }).sealer;
    const body = (await v1Device.transform("prompt.open", OPEN_PROMPT)) as Record<string, unknown>;
    expect(body.push).toEqual([]);
    expect(body.title).toBe(OPEN_PROMPT.title);
  });

  it("pins first-use devices before treating their keys as trusted", () => {
    const { sealer, savedPins } = makeSealer({ devices: [device(phone, "dev-1")] });
    expect(savedPins()).toEqual([{ deviceId: "dev-1", pubkey: phone.pubkey }]);
    expect(sealer.pins()).toEqual(savedPins());
    expect(sealer.target()?.deviceId).toBe("dev-1");
  });

  it("seals for the pinned public key", async () => {
    const { sealer } = makeSealer({ devices: [device(phone, "dev-1")] }, [{ deviceId: "dev-1", pubkey: phone.pubkey }], false);
    const sealed = (await sealer.transform("prompt.open", OPEN_PROMPT)) as Record<string, any>;
    expect(sealer.target()?.deviceId).toBe("dev-1");
    expect(opener(phone, machine.pubkey, phone.keyId)(sealed.title, "prompt.open", "P1")).toBe(OPEN_PROMPT.title);
  });

  it("rejects a changed key, surfaces re-pair required, and does not seal", async () => {
    const { sealer } = makeSealer({ devices: [device(tablet, "dev-1")] }, [{ deviceId: "dev-1", pubkey: phone.pubkey }], false);
    // The old contract degraded to clear text here, which let a relay induce a downgrade by changing a
    // key. Now it refuses outright and the message names the device and its fingerprint.
    await expect(sealer.transform("prompt.open", OPEN_PROMPT)).rejects.toThrow(/sealing refused/);
    expect(sealer.target()).toBeNull();
    expect(sealer.issues().join(" ")).toContain("device key changed, re-pair required");
  });

  it("does not seal to an unknown enc1 device", async () => {
    const { sealer } = makeSealer({ devices: [device(tablet, "unknown")] }, [{ deviceId: "known", pubkey: phone.pubkey }], false);
    await expect(sealer.transform("prompt.open", OPEN_PROMPT)).rejects.toThrow(/sealing refused/);
    expect(sealer.devices()).toEqual([]);
    expect(sealer.target()).toBeNull();
  });

  it("seals only to the replacement key after explicit re-pair", async () => {
    const { sealer } = makeSealer({ devices: [device(tablet, "dev-1")] }, [{ deviceId: "dev-1", pubkey: phone.pubkey }], false);
    expect(sealer.target()).toBeNull();
    expect(sealer.rePairDevice("dev-1", tablet.pubkey)).toBe(true);
    const sealed = (await sealer.transform("prompt.open", OPEN_PROMPT)) as Record<string, any>;
    expect(sealer.target()?.pubkey).toBe(tablet.pubkey);
    expect(sealed.push.map((p: any) => p.deviceId)).toEqual(["dev-1"]);
    expect(opener(tablet, machine.pubkey, tablet.keyId)(sealed.title, "prompt.open", "P1")).toBe(OPEN_PROMPT.title);
    expect(opener(phone, machine.pubkey, phone.keyId)(sealed.title, "prompt.open", "P1")).toBeNull();
  });

  it("leaves agent.event and agent.snapshot untouched while stripping plaintext prompt.resolved.answer when E2E is active", async () => {
    const { sealer } = makeSealer({ devices: [device(phone, "dev-1")] });

    const resolvedBody = { promptId: "P1", by: "remote", answer: { confirmed: true } };
    expect(await sealer.transform("prompt.resolved", resolvedBody)).toEqual({
      promptId: "P1",
      by: "remote",
      answer: null,
    });

    const eventBody = { epoch: "E1", seq: 3, e: { type: "message_update", delta: "hola" } };
    expect(await sealer.transform("agent.event", eventBody)).toEqual(eventBody);

    const snapshotBody = { epoch: "E1", seq: 3, entries: [{ eid: "e1", kind: "assistant", at: 1, msg: {} }], truncated: false };
    expect(await sealer.transform("agent.snapshot", snapshotBody)).toEqual(snapshotBody);
  });

  it("exposes fail-closed synchronous sealPromptOpen matching transform('prompt.open')", () => {
    const { sealer } = makeSealer({ devices: [device(phone, "dev-1")] });
    const sealed = sealer.sealPromptOpen(OPEN_PROMPT);
    expect(sealed.sealedFor).toBe("dev-1");
    expect(opener(phone, machine.pubkey, phone.keyId)(sealed.title, "prompt.open", "P1")).toBe(OPEN_PROMPT.title);

    const { sealer: mismatched } = makeSealer({ devices: [device(tablet, "dev-1")] }, [{ deviceId: "dev-1", pubkey: phone.pubkey }], false);
    expect(() => mismatched.sealPromptOpen(OPEN_PROMPT)).toThrow(/sealing refused/);
  });

  it("does not touch message types that carry no content", async () => {
    const { sealer } = makeSealer({ devices: [device(phone, "dev-1")] });
    const body = { agentId: "a", state: "ready", n: 2 };
    expect(await sealer.transform("agents.update", body)).toEqual(body);
  });
});

describe("device directory", () => {
  it("keeps only devices that publish a usable public key", () => {
    const devices = parseDevices({ devices: [
      { deviceId: "a", pubkey: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEBpNgzSIKWvYRmsv643aOPjva7-nOoWjHenfLsHUrqpOas6QhTKYc9wcUCLmzxyvIP-cIEKyV5nSuPWiNLc-tMw" },
      { deviceId: "b" },
      { deviceId: "c", pubkey: "" },
      { pubkey: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEBpNgzSIKWvYRmsv643aOPjva7-nOoWjHenfLsHUrqpOas6QhTKYc9wcUCLmzxyvIP-cIEKyV5nSuPWiNLc-tMw" },
      "junk",
      null,
    ] });
    expect(devices.map((d) => d.deviceId)).toEqual(["a"]);
    expect(parseDevices(undefined)).toEqual([]);
  });
});

describe("seal target selection", () => {
  const enc = { deviceId: "d1", pubkey: "a".repeat(80), caps: ["enc1"] };
  const plain = { deviceId: "d2", pubkey: "b".repeat(80), caps: [] };

  it("seals for the only enc1 device when it is the only paired peer", () => {
    expect(sealTarget([enc])).toBe(enc);
  });

  it("refuses to seal when a paired peer cannot open sealed content", () => {
    // The relay broadcasts prompt.opened to every app connection, so sealing for one phone while
    // another cannot read it would deliver unreadable content to that other phone.
    expect(sealTarget([enc, plain])).toBeNull();
    // Same when a peer was announced without a usable key and therefore dropped by parseDevices.
    expect(sealTarget([enc], 2)).toBeNull();
  });

  it("stays in clear with several enc1 devices", () => {
    const enc2 = { deviceId: "d3", pubkey: "c".repeat(80), caps: ["enc1"] };
    expect(sealTarget([enc, enc2])).toBeNull();
  });
});

describe("unsealing inbound content (JD-01)", () => {
  const sealAs = (
    sender: ReturnType<typeof generateMachineIdentity>,
    plain: string,
    t: string,
    id: string,
  ): Sealed => {
    const key = deriveContentKey(createPrivateKey(sender.privateKeyPem), machine.pubkey, sender.keyId);
    return sealText(key, sender.keyId, plain, sealedAad(sender.keyId, t, id));
  };

  it("unseals user.message.text sealed with Rp-app AAD (deviceKeyId\\0user.message\\0clientMsgId)", () => {
    const { sealer } = makeSealer({ devices: [device(phone, "dev-1")] });
    const box = sealAs(phone, "Deploy to staging now", "user.message", "msg-100");
    const out = sealer.unsealInbound("user.message", {
      clientMsgId: "msg-100",
      deviceId: "dev-1",
      text: box,
      delivery: "auto",
    }) as Record<string, unknown>;

    expect(out.text).toBe("Deploy to staging now");
    expect(out.clientMsgId).toBe("msg-100");
    expect(out.delivery).toBe("auto");
  });

  it("unseals prompt.answer text and questionnaire answers[].text with promptId AAD", () => {
    const { sealer } = makeSealer({ devices: [device(phone, "dev-1")] });
    const textBox = sealAs(phone, "Because staging is frozen", "prompt.answer", "prompt-1");
    const singleOut = sealer.unsealInbound("prompt.answer", {
      promptId: "prompt-1",
      deviceId: "dev-1",
      answer: { text: textBox },
    }) as Record<string, any>;
    expect(singleOut.answer.text).toBe("Because staging is frozen");

    const qBox0 = sealAs(phone, "Custom answer A", "prompt.answer", "prompt-q");
    const qBox1 = sealAs(phone, "Custom answer B", "prompt.answer", "prompt-q");
    const multiOut = sealer.unsealInbound("prompt.answer", {
      promptId: "prompt-q",
      deviceId: "dev-1",
      answer: {
        answers: [
          { questionIndex: 0, text: qBox0 },
          { questionIndex: 1, optionIds: ["opt-1"] },
          { questionIndex: 2, text: qBox1 },
        ],
      },
    }) as Record<string, any>;
    expect(multiOut.answer.answers).toEqual([
      { questionIndex: 0, text: "Custom answer A" },
      { questionIndex: 1, optionIds: ["opt-1"] },
      { questionIndex: 2, text: "Custom answer B" },
    ]);
  });

  it("passes clear v1 user.message and prompt.answer bodies through untouched when no enc1 peer is pinned", () => {
    const { sealer } = makeSealer({ devices: [{ deviceId: "v1-phone", caps: [] }] }, [], false);
    const clearMsg = { clientMsgId: "m-clear", text: "plain hello" };
    expect(sealer.unsealInbound("user.message", clearMsg)).toBe(clearMsg);

    const clearAns = { promptId: "p-clear", answer: { text: "plain reply" } };
    expect(sealer.unsealInbound("prompt.answer", clearAns)).toBe(clearAns);
  });

  it("fails closed on unknown/unpinned key, pin mismatch, wrong deviceId, or tampered AAD", () => {
    const { sealer } = makeSealer({ devices: [device(phone, "dev-1")] });

    // Unknown sender key (tablet is not paired/pinned)
    const unknownBox = sealAs(tablet, "spoofed", "user.message", "msg-u1");
    expect(() =>
      sealer.unsealInbound("user.message", { clientMsgId: "msg-u1", deviceId: "dev-2", text: unknownBox }),
    ).toThrow(/unknown or unpinned sender key/);

    // Wrong clientMsgId (AAD replay attempt)
    const phoneBox = sealAs(phone, "secret", "user.message", "msg-a");
    expect(() =>
      sealer.unsealInbound("user.message", { clientMsgId: "msg-b", deviceId: "dev-1", text: phoneBox }),
    ).toThrow(/authentication failed/);

    // Claimed deviceId does not match the pinned device owning box.k
    expect(() =>
      sealer.unsealInbound("user.message", { clientMsgId: "msg-a", deviceId: "dev-other", text: phoneBox }),
    ).toThrow(/unknown or unpinned sender key/);

    // Pin mismatch (directory has issues -> fail closed)
    const { sealer: mismatched } = makeSealer(
      { devices: [device(tablet, "dev-1")] },
      [{ deviceId: "dev-1", pubkey: phone.pubkey }],
      false,
    );
    const mismatchBox = sealAs(tablet, "attacker payload", "user.message", "msg-m1");
    expect(() =>
      mismatched.unsealInbound("user.message", { clientMsgId: "msg-m1", deviceId: "dev-1", text: mismatchBox }),
    ).toThrow(/unsealing refused/);
  });

  it("isolates per-device pins: unknown/changed second device never blocks valid pinned peer inbound or outbound", async () => {
    const rogue = generateMachineIdentity();
    const { sealer } = makeSealer(
      { devices: [device(phone, "dev-1"), device(rogue, "dev-2")] },
      [{ deviceId: "dev-1", pubkey: phone.pubkey }],
      false,
    );

    // Valid pinned dev-1 unseals cleanly even though dev-2 is unknown.
    const validBox = sealAs(phone, "from trusted phone", "user.message", "msg-ok");
    const out = sealer.unsealInbound("user.message", {
      clientMsgId: "msg-ok",
      deviceId: "dev-1",
      text: validBox,
    }) as Record<string, unknown>;
    expect(out.text).toBe("from trusted phone");

    // Untrusted dev-2 is strictly rejected inbound (sealed AND structured prompt.answer without text!).
    const rogueBox = sealAs(rogue, "from rogue", "user.message", "msg-rogue");
    expect(() =>
      sealer.unsealInbound("user.message", { clientMsgId: "msg-rogue", deviceId: "dev-2", text: rogueBox }),
    ).toThrow(/unsealing refused/);
    expect(() =>
      sealer.unsealInbound("prompt.answer", { promptId: "P1", deviceId: "dev-2", answer: { confirmed: true } }),
    ).toThrow(/unsealing refused/);
    expect(() =>
      sealer.unsealInbound("prompt.answer", { promptId: "P1", deviceId: "dev-2", answer: { optionIds: ["0"] } }),
    ).toThrow(/unsealing refused/);
    expect(() =>
      sealer.unsealInbound("prompt.answer", {
        promptId: "P1",
        deviceId: "dev-2",
        answer: { answers: [{ questionIndex: 0, optionIds: ["0"] }] },
      }),
    ).toThrow(/unsealing refused/);
    expect(() =>
      sealer.unsealInbound("prompt.answer", { promptId: "P1", answer: { confirmed: true } }),
    ).toThrow(/unsealing refused/);

    // Valid pinned dev-1 structured prompt.answer succeeds cleanly.
    const trustedAnswer = { promptId: "P1", deviceId: "dev-1", answer: { confirmed: true } };
    expect(sealer.unsealInbound("prompt.answer", trustedAnswer)).toEqual(trustedAnswer);

    // Outbound prompt emits sealedViews + push ONLY for dev-1 with redacted top-level fields (zero plaintext).
    const promptOut = (await sealer.transform("prompt.open", OPEN_PROMPT)) as Record<string, any>;
    expect(promptOut.sealedFor).toBeUndefined();
    expect(promptOut.title).toBe("pi@pc");
    expect(promptOut.message).toBeNull();
    expect(promptOut.options).toEqual([]);
    expect(promptOut.push.map((p: any) => p.deviceId)).toEqual(["dev-1"]);
    expect(promptOut.sealedViews.map((v: any) => v.deviceId)).toEqual(["dev-1"]);
    expect(JSON.stringify(promptOut)).not.toContain(OPEN_PROMPT.title);
    expect(opener(phone, machine.pubkey, phone.keyId)(promptOut.sealedViews[0].title, "prompt.open", "P1")).toBe(
      OPEN_PROMPT.title,
    );
  });
});
