import { execFileSync } from "node:child_process";
import { createCipheriv, createPrivateKey, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Connection, type Transport, type TransportHandlers } from "../src/extension/connection.ts";
import { loadConfig } from "../src/extension/config.ts";
import { registerCommands } from "../src/extension/commands.ts";
import { stopActiveDirect } from "../src/extension/direct.ts";
import { Broker } from "../src/extension/prompts/broker.ts";
import { Classifier, promptContext } from "../src/extension/prompts/classify.ts";
import { ALLOW, ALLOW_SESSION, DENY, DENY_REASON, GATE_TOOL_SOURCES } from "../src/extension/prompts/gate.ts";
import { createSealer } from "../src/extension/sealing.ts";
import { toSnapshotEntry } from "../src/extension/snapshot.ts";
import { AgyTranscriptReader } from "../src/host/agy-transcript.ts";
import { CodexTranscriptReader } from "../src/host/codex-transcript.ts";
import { MAX_PENDING_TOOLS } from "../src/host/bridge/transcript-reader.ts";
import { RexBackend } from "../src/host/backends/rex.ts";
import { TmuxBackend } from "../src/host/backends/tmux.ts";
import { installAgyHooks, isBypassPermissionsActive, runAgyHook } from "../src/host/bridge/agy-hooks.ts";
import {
  hasExplicitAgyConversationArg,
  resolveAgyConversationLineage,
  resolveAgyParentConversationId,
  resolveAgyRootConversationId,
} from "../src/host/bridge/agy-paths.ts";
import { runClaudeHook } from "../src/host/bridge/claude-hooks.ts";
import { addRoot, loadHostConfig, writeDefaultHostConfig } from "../src/host/config.ts";
import { gitDiff } from "../src/host/git.ts";
import { resolveServeSettings } from "../src/host/serve/index.ts";
import { detectLanIpv4 } from "../src/host/serve/tunnel.ts";
import { ensureHostService, launchdPath } from "../src/host/service.ts";
import { b64url, generateMachineIdentity, loadOrCreateMachineIdentity } from "../src/shared/e2e/identity.ts";
import { CAP_ENC, deriveContentKey, openText, sealText, sealedAad, type Sealed } from "../src/shared/e2e/seal.ts";
import { envelope, type Envelope } from "../src/shared/protocol.ts";
import { validators } from "./contract.ts";
import { FakeRelay, baseConfig, makeCtx, makePi } from "./helpers.ts";

const tmpDirs: string[] = [];
let relay: FakeRelay | undefined;

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await stopActiveDirect();
  await relay?.stop();
  relay = undefined;
  for (const d of tmpDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("4R hardening — E2E enc1 fail-closed & recovery", () => {
  const machine = generateMachineIdentity();
  const phone = generateMachineIdentity();
  const rogue = generateMachineIdentity();

  const sealAsPhone = (plain: string, t: string, id: string): Sealed => {
    const key = deriveContentKey(createPrivateKey(phone.privateKeyPem), machine.pubkey, phone.keyId);
    return sealText(key, phone.keyId, plain, sealedAad(phone.keyId, t, id));
  };

  it("C-03 & S-01: openText decrypts 16-byte AES-GCM sealed empty string and rejects non-12-byte IVs", () => {
    const key = deriveContentKey(createPrivateKey(phone.privateKeyPem), machine.pubkey, phone.keyId);
    const aad = sealedAad(phone.keyId, "user.message", "msg-empty");
    const box = sealText(key, phone.keyId, "", aad);
    expect(openText(key, box, aad)).toBe("");

    // Non-12-byte IV must be rejected even if ciphertext is otherwise well-formed.
    const badIv = randomBytes(16);
    const badCipher = createCipheriv("aes-256-gcm", key, badIv);
    badCipher.setAAD(aad);
    const badCt = Buffer.concat([badCipher.update(Buffer.from("hi", "utf8")), badCipher.final(), badCipher.getAuthTag()]);
    const badIvBox: Sealed = { s: 1, k: phone.keyId, n: b64url(badIv), c: b64url(badCt) };
    expect(openText(key, badIvBox, aad)).toBeNull();

    // Attachment-only sealed user.message (text: seal("")) unseals cleanly via Sealer.
    const sealer = createSealer({
      identity: machine,
      pins: [{ deviceId: "dev-1", pubkey: phone.pubkey }],
      savePins: () => {},
      ctx: () => ({ agentId: "a1", agentLabel: "pi", machineId: "m1", machineName: "pc", machineContext: "personal" }),
    });
    sealer.updateDevices([{ deviceId: "dev-1", pubkey: phone.pubkey, caps: [CAP_ENC] }]);
    const out = sealer.unsealInbound("user.message", {
      clientMsgId: "msg-empty",
      deviceId: "dev-1",
      text: box,
      attachments: [{ blobId: "b1" }],
    }) as Record<string, unknown>;
    expect(out.text).toBe("");
  });

  it("C-01: unsealInbound fails closed on plaintext downgrade, pin issues, unsettled directory, and processes all answer fields", () => {
    const sealer = createSealer({
      identity: machine,
      pins: [{ deviceId: "dev-1", pubkey: phone.pubkey }],
      savePins: () => {},
      ctx: () => ({ agentId: "a1", agentLabel: "pi", machineId: "m1", machineName: "pc", machineContext: "personal" }),
    });

    // Before directory settles (awaitDirectory === true): even structured approvals fail closed.
    expect(() =>
      sealer.unsealInbound("prompt.answer", { promptId: "p1", answer: { confirmed: true } }),
    ).toThrow(/directory has not settled/);

    // Settle directory with pinned enc1 device.
    sealer.updateDevices([{ deviceId: "dev-1", pubkey: phone.pubkey, caps: [CAP_ENC] }]);

    // Reject plaintext user.message.text and prompt.answer free-text fields.
    expect(() =>
      sealer.unsealInbound("user.message", { clientMsgId: "m1", text: "injected plaintext" }),
    ).toThrow(/unsealed user\.message\.text rejected/);
    expect(() =>
      sealer.unsealInbound("prompt.answer", { promptId: "p1", answer: { text: "injected" } }),
    ).toThrow(/unsealed prompt\.answer text rejected/);
    expect(() =>
      sealer.unsealInbound("prompt.answer", { promptId: "p1", answer: { answers: [{ questionIndex: 0, text: "injected" }] } }),
    ).toThrow(/unsealed questionnaire answer text rejected/);
    expect(() =>
      sealer.unsealInbound("prompt.answer", { promptId: "p1", text: "injected top-level" }),
    ).toThrow(/unsealed prompt\.answer body\.text rejected/);

    // Structured optionIds / confirmed answers require a trusted sender deviceId when E2E is pinned.
    expect(() =>
      sealer.unsealInbound("prompt.answer", { promptId: "p1", answer: { optionIds: ["yes"], confirmed: true } }),
    ).toThrow(/unsealed|deviceId|sender|untrusted|missing/i);
    const structured = { promptId: "p1", deviceId: "dev-1", answer: { optionIds: ["yes"], confirmed: true } };
    expect(sealer.unsealInbound("prompt.answer", structured)).toBe(structured);

    // Process BOTH ans.text AND ans.answers[].text without returning early on ans.text.
    const sealedMain = sealAsPhone("main note", "prompt.answer", "p2");
    const sealedSub = sealAsPhone("sub note", "prompt.answer", "p2");
    const both = sealer.unsealInbound("prompt.answer", {
      promptId: "p2",
      deviceId: "dev-1",
      answer: {
        text: sealedMain,
        answers: [{ questionIndex: 0, text: sealedSub }],
      },
    }) as Record<string, any>;
    expect(both.answer.text).toBe("main note");
    expect(both.answer.answers[0].text).toBe("sub note");

    // Pin mismatch: even structured approvals fail closed.
    sealer.updateDevices([{ deviceId: "dev-1", pubkey: rogue.pubkey, caps: [CAP_ENC] }]);
    expect(() =>
      sealer.unsealInbound("prompt.answer", { promptId: "p3", answer: { optionIds: ["allow"] } }),
    ).toThrow(/unsealing refused/);
  });

  it("C-02: fails closed outbound on capability stripping, phantom keyless peer, or empty directory when pinned", async () => {
    const prompt = { promptId: "P1", kind: "confirm", category: "permission", title: "Secret", message: "Body", options: [{ id: "yes", label: "Yes" }] };

    // Capability stripping: pinned device advertised with caps: []
    const stripped = createSealer({
      identity: machine,
      pins: [{ deviceId: "dev-1", pubkey: phone.pubkey }],
      savePins: () => {},
      ctx: () => ({ agentId: "a1", agentLabel: "pi", machineId: "m1", machineName: "pc", machineContext: "personal" }),
    });
    stripped.updateDevices([{ deviceId: "dev-1", pubkey: phone.pubkey, caps: [] }]);
    expect(stripped.issues().join(" ")).toContain("omitted enc1 capability");
    expect(() => stripped.sealPromptOpen(prompt)).toThrow(/sealing refused/);
    await expect(stripped.transform("prompt.open", prompt)).rejects.toThrow(/sealing refused/);

    // Phantom keyless peer alongside pinned device: isolates phantom without leaking plaintext or blocking dev-1
    const phantom = createSealer({
      identity: machine,
      pins: [{ deviceId: "dev-1", pubkey: phone.pubkey }],
      savePins: () => {},
      ctx: () => ({ agentId: "a1", agentLabel: "pi", machineId: "m1", machineName: "pc", machineContext: "personal" }),
    });
    phantom.updateDevices([
      { deviceId: "dev-1", pubkey: phone.pubkey, caps: [CAP_ENC] },
      { deviceId: "phantom", pubkey: "" },
    ]);
    expect(phantom.issues().join(" ")).toContain("unpinned or keyless device");
    const isolatedOut = phantom.sealPromptOpen(prompt);
    expect(isolatedOut.sealedFor).toBeUndefined();
    expect(isolatedOut.title).toBe("pi");
    expect(isolatedOut.message).toBeNull();
    expect(isolatedOut.options).toEqual([]);
    expect((isolatedOut.push as Array<{ deviceId: string }>).map((p) => p.deviceId)).toEqual(["dev-1"]);
    expect((isolatedOut.sealedViews as Array<{ deviceId: string }>).map((v) => v.deviceId)).toEqual(["dev-1"]);
    expect(JSON.stringify(isolatedOut)).not.toContain("Secret");
    expect(JSON.stringify(isolatedOut)).not.toContain("Body");

    // Empty directory while pinned -> fail closed even if issues is empty
    const emptyDir = createSealer({
      identity: machine,
      pins: [{ deviceId: "dev-1", pubkey: phone.pubkey }],
      savePins: () => {},
      ctx: () => ({ agentId: "a1", agentLabel: "pi", machineId: "m1", machineName: "pc", machineContext: "personal" }),
    });
    emptyDir.updateDevices([]);
    expect(() => emptyDir.sealPromptOpen(prompt)).toThrow(/sealing refused/);
  });

  it("C-04 & W-02: same-session rePairDevice unblocks latched sealFailure and gates agent.control while blocked", async () => {
    relay = await new FakeRelay().start();
    const dir = mkTmp("rp-c04-");
    const keyPath = path.join(dir, "machine.key");
    const stored = loadOrCreateMachineIdentity(keyPath);
    stored.saveDevicePins([{ deviceId: "dev-1", pubkey: phone.pubkey }]);

    // Relay advertises replacement key `rogue` for dev-1 -> pin mismatch.
    relay.welcomeBody = {
      serverTime: Date.now(),
      lastSeq: null,
      pendingAnswers: [],
      devices: [{ deviceId: "dev-1", pubkey: rogue.pubkey, caps: [CAP_ENC] }],
    };

    const sealer = createSealer({
      identity: stored.identity,
      pins: [{ deviceId: "dev-1", pubkey: phone.pubkey }],
      savePins: stored.saveDevicePins,
      loadPins: () => loadOrCreateMachineIdentity(keyPath).devicePins,
      ctx: () => ({ agentId: "a1", agentLabel: "pi", machineId: "m1", machineName: "pc", machineContext: "personal" }),
    });

    const dispatched: Envelope[] = [];
    const failures: string[] = [];
    const conn = new Connection({
      relayUrl: relay.url,
      token: "tok",
      agentId: "a1",
      instance: "i1",
      sealer,
      makeHello: () => ({ agentId: "a1", kind: "pi", instance: "i1", epoch: "e1", caps: sealer.caps }),
      onWelcome: (w) => sealer.updateDevices((w as { devices?: unknown }).devices, { trustFirstUse: true }),
      onMessage: (env) => dispatched.push(env),
      onSealFailure: (m) => failures.push(m),
    });

    conn.start();
    try {
      await vi.waitFor(() => expect(conn.connected).toBe(true));

      // W-02: inbound agent.control (super-yolo) must be rejected while pin mismatch is active.
      relay.deliver(
        envelope("agent.control", { reqId: "ctrl-1", action: "set_permission_mode", mode: "super-yolo" }),
      );
      await vi.waitFor(() => expect(relay!.all.some((e) => e.t === "agent.control.result")).toBe(true));
      const ctrlRes = relay.all.find((e) => e.t === "agent.control.result")!.d as Record<string, unknown>;
      expect(ctrlRes.reqId).toBe("ctrl-1");
      expect(ctrlRes.ok).toBe(false);
      expect(String(ctrlRes.error)).toMatch(/E2E sealing blocked/);
      expect(dispatched).toHaveLength(0);

      // Latch outbound sealFailure.
      conn.send("prompt.open", {
        promptId: "P-LATCH",
        kind: "confirm",
        category: "permission",
        title: "Blocked",
        options: [{ id: "yes", label: "Yes" }],
      });
      await vi.waitFor(() => expect(failures.length).toBeGreaterThanOrEqual(2));

      // C-04: same-session rePairDevice clears sealer.issues() without a relay broadcast -> must unlatch!
      expect(sealer.rePairDevice("dev-1", rogue.pubkey)).toBe(true);
      conn.send("prompt.open", {
        promptId: "P-RECOVERED",
        kind: "confirm",
        category: "permission",
        title: "Unblocked",
        options: [{ id: "yes", label: "Yes" }],
      });
      await vi.waitFor(() => expect(relay!.all.some((e) => e.t === "prompt.open")).toBe(true));
      const sent = relay.all.find((e) => e.t === "prompt.open")!.d as Record<string, unknown>;
      expect(sent.promptId).toBe("P-RECOVERED");
      expect(sent.sealedFor).toBe("dev-1");
    } finally {
      conn.stop();
    }
  });

  it("C-05: transmit preserves FIFO order on failed send and sealQueued defers before welcome", async () => {
    let handlers!: TransportHandlers;
    let allowSend = false;
    const sentTypes: string[] = [];

    const transport: Transport = {
      name: "ws",
      start: () => {
        handlers.onOpen();
      },
      send: (env) => {
        if (env.t === "agent.hello") return true;
        if (!allowSend) return false;
        sentTypes.push(`${env.t}:${(env.d as any)?.id}`);
        return true;
      },
      close: () => {},
    };

    const sealer = createSealer({
      identity: machine,
      pins: [],
      savePins: () => {},
      ctx: () => ({ agentId: "a1", agentLabel: "pi", machineId: "m1", machineName: "pc", machineContext: "personal" }),
    });

    const conn = new Connection({
      relayUrl: "http://127.0.0.1:9999",
      token: "tok",
      agentId: "a1",
      instance: "i1",
      sealer,
      directoryWaitMs: 30,
      transportFactory: (_name, h) => {
        handlers = h;
        return transport;
      },
      makeHello: () => ({ agentId: "a1" }),
      onWelcome: () => {},
      onMessage: () => {},
    });

    conn.start();
    conn.send("agent.event", { id: "first" });
    conn.send("agent.event", { id: "second" });

    // Deliver welcome while transport.send returns false -> head item must re-enqueue at FRONT (not back).
    handlers.onMessage(envelope("agent.welcome", { serverTime: Date.now(), lastSeq: null, pendingAnswers: [], devices: [] }));
    await new Promise((r) => setTimeout(r, 20));
    allowSend = true;
    // Trigger another flush via devices update
    handlers.onMessage(envelope("agent.devices.update", { devices: [] }));
    conn.send("agent.event", { id: "third" });
    await vi.waitFor(() => expect(sentTypes.length).toBe(3));
    expect(sentTypes).toEqual(["agent.event:first", "agent.event:second", "agent.event:third"]);
    conn.stop();
  });

  it("JD-01: emits prompt.ack(accepted=false) when inbound prompt.answer fails unsealing instead of silently dropping", async () => {
    relay = await new FakeRelay().start();
    const sealer = createSealer({
      identity: machine,
      pins: [{ deviceId: "dev-1", pubkey: phone.pubkey }],
      savePins: () => {},
      ctx: () => ({ agentId: "a1", agentLabel: "pi", machineId: "m1", machineName: "pc", machineContext: "personal" }),
    });
    relay.welcomeBody = {
      serverTime: Date.now(),
      lastSeq: null,
      pendingAnswers: [],
      devices: [{ deviceId: "dev-1", pubkey: phone.pubkey, caps: [CAP_ENC] }],
    };

    const dispatched: Envelope[] = [];
    const failures: string[] = [];
    const conn = new Connection({
      relayUrl: relay.url,
      token: "tok",
      agentId: "a1",
      instance: "i1",
      sealer,
      makeHello: () => ({ agentId: "a1", kind: "pi", instance: "i1", epoch: "e1", caps: sealer.caps }),
      onWelcome: (w) => sealer.updateDevices((w as { devices?: unknown }).devices, { trustFirstUse: true }),
      onMessage: (env) => dispatched.push(env),
      onSealFailure: (m) => failures.push(m),
    });

    conn.start();
    try {
      await vi.waitFor(() => expect(conn.connected).toBe(true));

      // 1. Plaintext free-text prompt.answer while E2E is pinned -> unseal fails -> must emit prompt.ack{accepted:false}.
      relay.deliver(
        envelope("prompt.answer", {
          promptId: "P-PLAIN",
          deviceId: "dev-1",
          answer: { text: "unsealed free text" },
        }),
      );
      await vi.waitFor(() => expect(relay!.all.some((e) => e.t === "prompt.ack")).toBe(true));
      const ack1 = relay.all.find((e) => e.t === "prompt.ack")!.d as Record<string, unknown>;
      expect(ack1).toEqual({ promptId: "P-PLAIN", accepted: false });
      expect(validators["prompt.ack"]!(ack1)).toEqual([]);
      expect(dispatched).toHaveLength(0);
      expect(failures.length).toBeGreaterThanOrEqual(1);

      // 2. Corrupted/tampered ciphertext -> also emits prompt.ack{accepted:false}.
      const badBox = { ...sealAsPhone("hello", "prompt.answer", "P-BAD"), c: "AAAA" };
      relay.deliver(
        envelope("prompt.answer", {
          promptId: "P-BAD",
          deviceId: "dev-1",
          answer: { text: badBox },
        }),
      );
      await vi.waitFor(() => expect(relay!.all.filter((e) => e.t === "prompt.ack")).toHaveLength(2));
      expect(relay.all.filter((e) => e.t === "prompt.ack")[1]!.d).toEqual({ promptId: "P-BAD", accepted: false });
      expect(dispatched).toHaveLength(0);

      // 3. Invalid/empty promptId -> must NOT emit malformed prompt.ack.
      relay.deliver(
        envelope("prompt.answer", {
          promptId: "   ",
          deviceId: "dev-1",
          answer: { text: "unsealed" },
        }),
      );
      await vi.waitFor(() => expect(failures.length).toBeGreaterThanOrEqual(3));
      expect(relay.all.filter((e) => e.t === "prompt.ack")).toHaveLength(2);
    } finally {
      conn.stop();
    }
  });

  it("JD-S4: clears latched sealFailure after re-pair in multi-device pinned enc1 sessions (where target() is null)", async () => {
    relay = await new FakeRelay().start();
    const dir = mkTmp("rp-jds4-");
    const keyPath = path.join(dir, "machine.key");
    const stored = loadOrCreateMachineIdentity(keyPath);
    const tablet = generateMachineIdentity();
    const tabletRotated = generateMachineIdentity();
    const tabletRotated2 = generateMachineIdentity();

    const initialPins = [
      { deviceId: "dev-1", pubkey: phone.pubkey },
      { deviceId: "dev-2", pubkey: tablet.pubkey },
    ];
    stored.saveDevicePins(initialPins);

    // Relay advertises 2 devices: dev-1 matches pin, dev-2 rotated key -> pin mismatch.
    relay.welcomeBody = {
      serverTime: Date.now(),
      lastSeq: null,
      pendingAnswers: [],
      devices: [
        { deviceId: "dev-1", pubkey: phone.pubkey, caps: [CAP_ENC] },
        { deviceId: "dev-2", pubkey: tabletRotated.pubkey, caps: [CAP_ENC] },
      ],
    };

    const sealer = createSealer({
      identity: stored.identity,
      pins: initialPins,
      savePins: stored.saveDevicePins,
      loadPins: () => loadOrCreateMachineIdentity(keyPath).devicePins,
      ctx: () => ({ agentId: "a1", agentLabel: "pi", machineId: "m1", machineName: "pc", machineContext: "personal" }),
    });

    const failures: string[] = [];
    const conn = new Connection({
      relayUrl: relay.url,
      token: "tok",
      agentId: "a1",
      instance: "i1",
      sealer,
      makeHello: () => ({ agentId: "a1", kind: "pi", instance: "i1", epoch: "e1", caps: sealer.caps }),
      onWelcome: (w) => sealer.updateDevices((w as { devices?: unknown }).devices, { trustFirstUse: true }),
      onMessage: () => {},
      onSealFailure: (m) => failures.push(m),
    });

    conn.start();
    try {
      await vi.waitFor(() => expect(conn.connected).toBe(true));
      expect(sealer.target()).toBeNull();
      expect(sealer.issues().length).toBeGreaterThan(0);

      // Per-device isolation: dev-1 stays operational via sealedViews/push while rotated dev-2 is excluded.
      conn.send("prompt.open", {
        promptId: "P-MULTI-ISOLATED",
        kind: "confirm",
        category: "permission",
        title: "Isolated Secret",
        options: [{ id: "yes", label: "Yes" }],
      });
      await vi.waitFor(() =>
        expect(relay!.all.some((e) => e.t === "prompt.open" && (e.d as any).promptId === "P-MULTI-ISOLATED")).toBe(true),
      );
      const sentIsolated = relay.all.find(
        (e) => e.t === "prompt.open" && (e.d as any).promptId === "P-MULTI-ISOLATED",
      )!.d as Record<string, any>;
      expect(sentIsolated.push.map((p: any) => p.deviceId)).toEqual(["dev-1"]);
      expect(sentIsolated.sealedViews.map((v: any) => v.deviceId)).toEqual(["dev-1"]);
      expect(JSON.stringify(sentIsolated)).not.toContain("Isolated Secret");

      // B5 probe: inbound agent.control from rotated/untrusted dev-2 MUST be rejected, while trusted dev-1 is allowed.
      relay.deliver(
        envelope("agent.control", { reqId: "ctrl-untrusted", deviceId: "dev-2", action: "set_permission_mode", mode: "super-yolo" }),
      );
      await vi.waitFor(() =>
        expect(relay!.all.some((e) => e.t === "agent.control.result" && (e.d as any).reqId === "ctrl-untrusted")).toBe(true),
      );
      const untrustedCtrl = relay.all.find(
        (e) => e.t === "agent.control.result" && (e.d as any).reqId === "ctrl-untrusted",
      )!.d as Record<string, any>;
      expect(untrustedCtrl.ok).toBe(false);
      expect(String(untrustedCtrl.error)).toMatch(/E2E sealing blocked/);

      relay.deliver(
        envelope("agent.control", { reqId: "ctrl-trusted", deviceId: "dev-1", action: "get_permissions" }),
      );
      // Trusted dev-1 passes checkInboundControlAllowed and is NOT rejected by connection.ts
      await new Promise((r) => setTimeout(r, 30));
      expect(relay.all.some((e) => e.t === "agent.control.result" && (e.d as any).reqId === "ctrl-trusted")).toBe(false);

      // Path A: in-process rePairDevice restores dev-2 alongside dev-1 (2 pinned enc1 devices -> 2 sealedViews + 2 push).
      expect(sealer.rePairDevice("dev-2", tabletRotated.pubkey)).toBe(true);
      expect(sealer.issues()).toEqual([]);
      expect(sealer.target()).toBeNull();
      expect(sealer.devices()).toHaveLength(2);

      conn.send("prompt.open", {
        promptId: "P-MULTI-RECOVERED-A",
        kind: "confirm",
        category: "permission",
        title: "Recovered A",
        options: [{ id: "yes", label: "Yes" }],
      });
      await vi.waitFor(() =>
        expect(relay!.all.some((e) => e.t === "prompt.open" && (e.d as any).promptId === "P-MULTI-RECOVERED-A")).toBe(true),
      );
      const sentA = relay.all.find(
        (e) => e.t === "prompt.open" && (e.d as any).promptId === "P-MULTI-RECOVERED-A",
      )!.d as Record<string, any>;
      expect(sentA.promptId).toBe("P-MULTI-RECOVERED-A");
      expect(sentA.push).toHaveLength(2);
      expect(sentA.sealedViews).toHaveLength(2);

      // Path B: cross-process machine.key re-pair via reloadPins() in multi-device session.
      relay.deliver(
        envelope("agent.devices.update", {
          devices: [
            { deviceId: "dev-1", pubkey: phone.pubkey, caps: [CAP_ENC] },
            { deviceId: "dev-2", pubkey: tabletRotated2.pubkey, caps: [CAP_ENC] },
          ],
        }),
      );
      await vi.waitFor(() => expect(sealer.issues().length).toBeGreaterThan(0));
      conn.send("prompt.open", {
        promptId: "P-MULTI-ISOLATED-B",
        kind: "confirm",
        category: "permission",
        title: "Isolated B",
        options: [{ id: "yes", label: "Yes" }],
      });
      await vi.waitFor(() =>
        expect(relay!.all.some((e) => e.t === "prompt.open" && (e.d as any).promptId === "P-MULTI-ISOLATED-B")).toBe(true),
      );
      const sentIsolatedB = relay.all.find(
        (e) => e.t === "prompt.open" && (e.d as any).promptId === "P-MULTI-ISOLATED-B",
      )!.d as Record<string, any>;
      expect(sentIsolatedB.push.map((p: any) => p.deviceId)).toEqual(["dev-1"]);
      expect(sentIsolatedB.sealedViews.map((v: any) => v.deviceId)).toEqual(["dev-1"]);

      // Simulate another process updating machine.key pins on disk (like `/rp device re-pair dev-2`).
      loadOrCreateMachineIdentity(keyPath).saveDevicePins([
        { deviceId: "dev-1", pubkey: phone.pubkey },
        { deviceId: "dev-2", pubkey: tabletRotated2.pubkey },
      ]);

      conn.send("prompt.open", {
        promptId: "P-MULTI-RECOVERED-B",
        kind: "confirm",
        category: "permission",
        title: "Recovered B",
        options: [{ id: "yes", label: "Yes" }],
      });
      await vi.waitFor(() =>
        expect(relay!.all.some((e) => e.t === "prompt.open" && (e.d as any).promptId === "P-MULTI-RECOVERED-B")).toBe(true),
      );
      const sentB = relay.all.find((e) => e.t === "prompt.open" && (e.d as any).promptId === "P-MULTI-RECOVERED-B")!.d as Record<string, any>;
      expect(sentB.push).toHaveLength(2);
      expect(sentB.sealedViews).toHaveLength(2);
    } finally {
      conn.stop();
    }
  });

  it("JD-02: unchanged reloadPins does not clear latched sealFailure when targetSig is unchanged", async () => {
    relay = await new FakeRelay().start();
    const tablet = generateMachineIdentity();
    const tabletRotated = generateMachineIdentity();
    let diskPins = [
      { deviceId: "dev-1", pubkey: phone.pubkey },
      { deviceId: "dev-2", pubkey: tablet.pubkey },
    ];
    const baseSealer = createSealer({
      identity: machine,
      pins: diskPins,
      savePins: (next) => {
        diskPins = next;
      },
      loadPins: () => diskPins,
      ctx: () => ({ agentId: "a1", agentLabel: "pi", machineId: "m1", machineName: "pc", machineContext: "personal" }),
    });

    let failOnce = true;
    const wrappedSealer = {
      ...baseSealer,
      async transform(t: string, d: unknown, opts?: { id?: string }) {
        if (t === "prompt.open" && failOnce) {
          failOnce = false;
          throw new Error("simulated transient seal failure");
        }
        return baseSealer.transform(t, d, opts);
      },
    };

    relay.welcomeBody = {
      serverTime: Date.now(),
      lastSeq: null,
      pendingAnswers: [],
      devices: [
        { deviceId: "dev-1", pubkey: phone.pubkey, caps: [CAP_ENC] },
        { deviceId: "dev-2", pubkey: tabletRotated.pubkey, caps: [CAP_ENC] },
      ],
    };

    const dispatched: Envelope[] = [];
    const failures: string[] = [];
    const conn = new Connection({
      relayUrl: relay.url,
      token: "tok",
      agentId: "a1",
      instance: "i1",
      sealer: wrappedSealer,
      makeHello: () => ({ agentId: "a1", kind: "pi", instance: "i1", epoch: "e1", caps: baseSealer.caps }),
      onWelcome: (w) => baseSealer.updateDevices((w as { devices?: unknown }).devices, { trustFirstUse: true }),
      onMessage: (env) => dispatched.push(env),
      onSealFailure: (m) => failures.push(m),
    });

    conn.start();
    try {
      await vi.waitFor(() => expect(conn.connected).toBe(true));
      expect(baseSealer.issues().length).toBeGreaterThan(0);
      expect(baseSealer.devices().map((d) => d.deviceId)).toEqual(["dev-1"]);

      // Latch sealFailure while targetSig is non-null ("dev-1:<pk>") and hasIssues is true.
      conn.send("prompt.open", {
        promptId: "P-JD02-FAIL",
        kind: "confirm",
        category: "permission",
        title: "Secret",
        options: [{ id: "yes", label: "Yes" }],
      });
      await vi.waitFor(() => expect(failures.some((m) => m.includes("simulated transient seal failure"))).toBe(true));

      // Disk pins have NOT changed -> reloadPins() must NOT clear sealFailure; agent.control stays blocked.
      expect(conn.tryRecoverSealFailure()).toBe(false);
      relay.deliver(envelope("agent.control", { reqId: "ctrl-jd02-blocked", deviceId: "dev-1", action: "get_permissions" }));
      await vi.waitFor(() =>
        expect(relay!.all.some((e) => e.t === "agent.control.result" && (e.d as any).reqId === "ctrl-jd02-blocked")).toBe(true),
      );
      const blocked = relay.all.find(
        (e) => e.t === "agent.control.result" && (e.d as any).reqId === "ctrl-jd02-blocked",
      )!.d as Record<string, unknown>;
      expect(blocked.ok).toBe(false);
      expect(String(blocked.error)).toMatch(/E2E sealing blocked/);
      expect(dispatched).toHaveLength(0);

      // Once disk pins genuinely change (dev-2 re-paired), targetSig changes and latch clears.
      diskPins = [
        { deviceId: "dev-1", pubkey: phone.pubkey },
        { deviceId: "dev-2", pubkey: tabletRotated.pubkey },
      ];
      expect(conn.tryRecoverSealFailure()).toBe(true);
      relay.deliver(envelope("agent.control", { reqId: "ctrl-jd02-ok", deviceId: "dev-1", action: "get_permissions" }));
      await vi.waitFor(() =>
        expect(dispatched.some((e) => e.t === "agent.control" && (e.d as any).reqId === "ctrl-jd02-ok")).toBe(true),
      );
    } finally {
      conn.stop();
    }
  });

  it("JD-03: drops untrusted prompt.answer without emitting prompt.ack(accepted=false) while trusted peers exist", async () => {
    relay = await new FakeRelay().start();
    const sealer = createSealer({
      identity: machine,
      pins: [{ deviceId: "dev-1", pubkey: phone.pubkey }],
      savePins: () => {},
      ctx: () => ({ agentId: "a1", agentLabel: "pi", machineId: "m1", machineName: "pc", machineContext: "personal" }),
    });
    relay.welcomeBody = {
      serverTime: Date.now(),
      lastSeq: null,
      pendingAnswers: [],
      devices: [
        { deviceId: "dev-1", pubkey: phone.pubkey, caps: [CAP_ENC] },
        { deviceId: "dev-2", pubkey: rogue.pubkey, caps: [CAP_ENC] },
      ],
    };

    const dispatched: Envelope[] = [];
    const failures: string[] = [];
    const conn = new Connection({
      relayUrl: relay.url,
      token: "tok",
      agentId: "a1",
      instance: "i1",
      sealer,
      makeHello: () => ({ agentId: "a1", kind: "pi", instance: "i1", epoch: "e1", caps: sealer.caps }),
      onWelcome: (w) => sealer.updateDevices((w as { devices?: unknown }).devices, { trustFirstUse: true }),
      onMessage: (env) => dispatched.push(env),
      onSealFailure: (m) => failures.push(m),
    });

    conn.start();
    try {
      await vi.waitFor(() => expect(conn.connected).toBe(true));

      // Untrusted dev-2 attempts to answer live prompt -> dropped WITHOUT emitting prompt.ack{accepted:false}.
      relay.deliver(
        envelope("prompt.answer", {
          promptId: "P-LIVE",
          deviceId: "dev-2",
          answer: { optionIds: ["0"] },
        }),
      );
      await vi.waitFor(() => expect(failures.length).toBeGreaterThanOrEqual(1));
      await new Promise((r) => setTimeout(r, 30));
      expect(dispatched).toHaveLength(0);
      expect(relay.all.filter((e) => e.t === "prompt.ack")).toHaveLength(0);

      // Trusted dev-1 sending corrupted ciphertext STILL emits prompt.ack{accepted:false}.
      const badBox = { ...sealAsPhone("hello", "prompt.answer", "P-TRUSTED-BAD"), c: "AAAA" };
      relay.deliver(
        envelope("prompt.answer", {
          promptId: "P-TRUSTED-BAD",
          deviceId: "dev-1",
          answer: { text: badBox },
        }),
      );
      await vi.waitFor(() => expect(relay!.all.filter((e) => e.t === "prompt.ack")).toHaveLength(1));
      expect(relay.all.find((e) => e.t === "prompt.ack")!.d).toEqual({ promptId: "P-TRUSTED-BAD", accepted: false });
    } finally {
      conn.stop();
    }
  });

  it("JD-04: performs zero loadPins disk reloads on streaming events and healthy dev-1 inbound traffic during S3 isolation", async () => {
    relay = await new FakeRelay().start();
    const tablet = generateMachineIdentity();
    let diskPins = [{ deviceId: "dev-1", pubkey: phone.pubkey }];
    const loadPinsSpy = vi.fn(() => diskPins);

    const sealer = createSealer({
      identity: machine,
      pins: diskPins,
      savePins: (next) => {
        diskPins = next;
      },
      loadPins: loadPinsSpy,
      ctx: () => ({ agentId: "a1", agentLabel: "pi", machineId: "m1", machineName: "pc", machineContext: "personal" }),
    });

    relay.welcomeBody = {
      serverTime: Date.now(),
      lastSeq: null,
      pendingAnswers: [],
      devices: [
        { deviceId: "dev-1", pubkey: phone.pubkey, caps: [CAP_ENC] },
        { deviceId: "dev-2", pubkey: tablet.pubkey, caps: [CAP_ENC] },
      ],
    };

    const dispatched: Envelope[] = [];
    const conn = new Connection({
      relayUrl: relay.url,
      token: "tok",
      agentId: "a1",
      instance: "i1",
      sealer,
      makeHello: () => ({ agentId: "a1", kind: "pi", instance: "i1", epoch: "e1", caps: sealer.caps }),
      onWelcome: (w) => sealer.updateDevices((w as { devices?: unknown }).devices, { trustFirstUse: true }),
      onMessage: (env) => dispatched.push(env),
    });

    conn.start();
    try {
      await vi.waitFor(() => expect(conn.connected).toBe(true));
      expect(sealer.issues().length).toBeGreaterThan(0);
      expect(sealer.devices().map((d) => d.deviceId)).toEqual(["dev-1"]);

      // High-frequency streaming outbound frames during S3 isolation must bypass sealChain & reloadPins.
      for (let seq = 1; seq <= 10; seq++) {
        conn.send("agent.event", { agentId: "a1", epoch: "e1", seq, e: { type: "message_delta", text: `chunk-${seq}` } });
      }
      await vi.waitFor(() => expect(relay!.all.filter((e) => e.t === "agent.event")).toHaveLength(10));

      // Healthy inbound user.message, prompt.answer, and agent.control from trusted dev-1 must also do 0 reloads.
      relay.deliver(
        envelope("user.message", {
          clientMsgId: "msg-jd04-1",
          deviceId: "dev-1",
          text: sealAsPhone("hola dev-1", "user.message", "msg-jd04-1"),
        }),
      );
      relay.deliver(
        envelope("prompt.answer", {
          promptId: "p-jd04-1",
          deviceId: "dev-1",
          answer: { confirmed: true },
        }),
      );
      relay.deliver(
        envelope("agent.control", {
          reqId: "ctrl-jd04-1",
          deviceId: "dev-1",
          action: "get_permissions",
        }),
      );
      await vi.waitFor(() => expect(dispatched).toHaveLength(3));
      expect(loadPinsSpy).toHaveBeenCalledTimes(0);

      // Out-of-process re-pair of dev-2 still recovers seamlessly on retry when dev-2 sends a frame.
      diskPins = [
        { deviceId: "dev-1", pubkey: phone.pubkey },
        { deviceId: "dev-2", pubkey: tablet.pubkey },
      ];
      const tabletKey = deriveContentKey(createPrivateKey(tablet.privateKeyPem), machine.pubkey, tablet.keyId);
      const tabletBox = sealText(tabletKey, tablet.keyId, "hola dev-2", sealedAad(tablet.keyId, "user.message", "msg-jd04-2"));
      relay.deliver(
        envelope("user.message", {
          clientMsgId: "msg-jd04-2",
          deviceId: "dev-2",
          text: tabletBox,
        }),
      );
      await vi.waitFor(() => expect(dispatched).toHaveLength(4));
      expect((dispatched[3]!.d as Record<string, unknown>).text).toBe("hola dev-2");
      expect(loadPinsSpy).toHaveBeenCalledTimes(1);
    } finally {
      conn.stop();
    }
  });
});

describe("4R hardening — Direct Mode, Config, Security & Host Resilience", () => {
  it("C-06: mid-flight stopActiveDirect cancels /rp serve startup without clobbering config.json", async () => {
    const dir = mkTmp("rp-c06-");
    const cfgPath = path.join(dir, "config.json");
    const cfg = baseConfig("https://original.relay");
    fs.writeFileSync(cfgPath, JSON.stringify(cfg));

    let resolveStart!: (v: any) => void;
    const stopSpy = vi.fn(async () => {});
    const { pi, commands } = makePi();
    const ctx = makeCtx();
    registerCommands(pi, {
      cfg,
      cfgPath,
      getRuntime: () => undefined,
      startRuntime: vi.fn(),
      stopRuntime: vi.fn(async () => {}),
      startDirect: async () =>
        new Promise((resolve) => {
          resolveStart = resolve;
        }),
    });

    const realServe = commands.get("rp")!.handler("serve --tunnel none", ctx as any);
    await vi.waitFor(() => expect(typeof resolveStart).toBe("function"));

    // Abort mid-flight (like session_shutdown or /rp off) before startDirect resolves.
    const stopPromise = stopActiveDirect();
    resolveStart({
      publicUrl: "http://127.0.0.1:4444",
      localUrl: "http://127.0.0.1:4444",
      port: 4444,
      dataDir: dir,
      tunnel: "none",
      pubkey: "pk",
      keyId: "kid",
      machineId: "m-direct",
      machineToken: "tok-direct",
      machinePaired: true,
      qr: "QR",
      uri: "rp://pair?u=x&c=1&k=direct&f=kid",
      deviceCode: "CODE",
      stop: stopSpy,
    });

    await Promise.all([realServe, stopPromise]);
    expect(stopSpy).toHaveBeenCalledOnce();
    expect(JSON.parse(fs.readFileSync(cfgPath, "utf8")).relayUrl).toBe("https://original.relay");
  });

  it("C-07: refuses to overwrite malformed host.json and malformed ~/.gemini/config/hooks.json", () => {
    const dir = mkTmp("rp-c07-");
    const rpDir = path.join(dir, "rp");
    fs.mkdirSync(rpDir, { recursive: true });
    const hostPath = path.join(rpDir, "host.json");
    fs.writeFileSync(hostPath, "{ broken json");

    const loaded = loadHostConfig({ XDG_CONFIG_HOME: dir, APPDATA: dir } as NodeJS.ProcessEnv);
    expect(loaded.exists).toBe(true);
    expect(loaded.error).toMatch(/malformed host\.json/i);
    expect(() => addRoot(hostPath, dir)).toThrow(/refusing to overwrite/i);
    expect(fs.readFileSync(hostPath, "utf8")).toBe("{ broken json");

    // Malformed hooks.json
    const hooksFile = path.join(dir, ".gemini", "config", "hooks.json");
    fs.mkdirSync(path.dirname(hooksFile), { recursive: true });
    fs.writeFileSync(hooksFile, "{ bad hooks");
    expect(() => installAgyHooks("/usr/bin/node", "/opt/rp-host.mjs", dir, "linux")).toThrow(/refusing to overwrite/i);
    expect(fs.readFileSync(hooksFile, "utf8")).toBe("{ bad hooks");

    // writeDefaultHostConfig includes rexServer
    const freshHost = path.join(dir, "fresh-host.json");
    writeDefaultHostConfig(freshHost);
    expect(JSON.parse(fs.readFileSync(freshHost, "utf8"))).toHaveProperty("rexServer", null);
  });

  it("C-10: merges concurrently added sibling devicePins instead of clobbering", () => {
    const dir = mkTmp("rp-c10-");
    const keyPath = path.join(dir, "machine.key");
    const procA = loadOrCreateMachineIdentity(keyPath);
    const procB = loadOrCreateMachineIdentity(keyPath);
    expect(procA.created).toBe(true);
    expect(procB.created).toBe(false);
    expect(procB.identity.keyId).toBe(procA.identity.keyId);

    const devA = generateMachineIdentity();
    const devB = generateMachineIdentity();
    procB.saveDevicePins([{ deviceId: "dev-b", pubkey: devB.pubkey }]);
    procA.saveDevicePins([{ deviceId: "dev-a", pubkey: devA.pubkey }]);

    const finalPins = loadOrCreateMachineIdentity(keyPath).devicePins;
    expect(finalPins.map((p) => p.deviceId).sort()).toEqual(["dev-a", "dev-b"]);
  });

  it("C-11: Broker keeps claude-gate approval option labels under redactContent: true", async () => {
    expect(GATE_TOOL_SOURCES.has("claude-gate")).toBe(true);
    const sent: Array<{ t: string; d: any }> = [];
    const broker = new Broker({
      agentId: "a1",
      classifier: new Classifier(),
      redact: () => true,
      hasUI: false,
      herdr: null,
      send: (t, d) => sent.push({ t, d }),
    });
    const ac = new AbortController();
    const p = promptContext.run(
      { category: "permission", danger: "high", tool: { name: "bash", args: { command: "rm -rf" } }, source: { extension: "rp", tool: "claude-gate" } },
      () =>
        broker.race(
          { kind: "select", title: "⚠ bash: rm -rf", options: [ALLOW, ALLOW_SESSION, DENY, DENY_REASON], opts: { signal: ac.signal } },
          null,
        ),
    );
    const open = sent.find((m) => m.t === "prompt.open")!.d;
    expect(open.options.map((o: any) => o.label)).toEqual([ALLOW, ALLOW_SESSION, DENY, DENY_REASON]);
    ac.abort();
    await p;
  });

  it("C-12: resolveServeSettings enforces cli > env > host.json > defaults for all fields including relayPath", () => {
    const env = {
      RP_SERVE_TUNNEL: "tailscale",
      RP_SERVE_RELAY_PATH: "/env/relay.js",
      RP_SERVE_RELAY_COMMAND: "env-relay",
      RP_SERVE_DATA_DIR: "/env/data",
    } as NodeJS.ProcessEnv;
    const host = {
      serve: {
        tunnel: "lan" as const,
        relayPath: "/host/relay.js",
        relayCommand: "host-relay",
        dataDir: "/host/data",
      },
    };
    const fromEnv = resolveServeSettings(host, env, "linux");
    expect(fromEnv.relayPath).toBe("/env/relay.js");
    expect(fromEnv.tunnel).toBe("tailscale");

    const fromCli = resolveServeSettings(host, env, "linux", {
      tunnel: "none",
      relayPath: "/cli/relay.js",
      relayCommand: "cli-relay",
      dataDir: "/cli/data",
    });
    expect(fromCli.tunnel).toBe("none");
    expect(fromCli.relayPath).toBe("/cli/relay.js");
    expect(fromCli.relayCommand).toBe("cli-relay");
    expect(fromCli.dataDir).toBe("/cli/data");
  });

  it("W-01: gitDiff blocks secret files (.env, *.key) in both requestedPath and git status entries", async () => {
    const repo = mkTmp("rp-w01-");
    execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo, stdio: "ignore" });
    fs.writeFileSync(path.join(repo, "app.ts"), "export const a = 1;\n");
    execFileSync("git", ["add", "app.ts"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore" });

    // Create untracked secret files + normal modified file
    fs.writeFileSync(path.join(repo, ".env"), "SECRET_TOKEN=super-secret-value\n");
    fs.writeFileSync(path.join(repo, "private.key"), "-----BEGIN PRIVATE KEY-----\n");
    fs.writeFileSync(path.join(repo, "app.ts"), "export const a = 2;\n");

    const cfg = {
      roots: [repo],
      backend: "auto" as const,
      launchers: { pi: "pi" },
      defaultLauncher: "pi",
      herdrSession: null,
      rexServer: null,
      quotaEnabled: false,
      quotaCommand: "piquota",
      quotaIntervalSec: 300,
      serve: {},
    };

    await expect(gitDiff(cfg, repo, ".env")).rejects.toThrow(/forbidden/i);
    await expect(gitDiff(cfg, repo, "private.key")).rejects.toThrow(/forbidden/i);

    const diff = await gitDiff(cfg, repo);
    expect(diff.files.map((f) => f.path)).toEqual(["app.ts"]);
    expect(JSON.stringify(diff)).not.toContain("super-secret-value");
    expect(JSON.stringify(diff)).not.toContain("PRIVATE KEY");
  });

  it("W-03: snapshot skips rp-direct-qr custom messages so pairing URIs never leak", () => {
    expect(
      toSnapshotEntry(
        { id: "e1", type: "custom_message", customType: "rp-direct-qr", content: "rp://pair?u=x&c=SECRET" },
        false,
      ),
    ).toBeNull();
    expect(
      toSnapshotEntry(
        { id: "e2", type: "custom_message", customType: "other", content: "hello" },
        false,
      ),
    ).not.toBeNull();
  });

  it("W-10: detectLanIpv4 prefers Windows Local Area Connection over VirtualBox/VMware adapters and macOS ensureHostService bootstraps unloaded plists", async () => {
    const ip = detectLanIpv4({
      "VirtualBox Host-Only Network": [
        { address: "192.168.56.1", netmask: "255.255.255.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: "192.168.56.1/24" },
      ],
      "VMware Network Adapter VMnet8": [
        { address: "192.168.180.1", netmask: "255.255.255.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: "192.168.180.1/24" },
      ],
      "Local Area Connection": [
        { address: "192.168.1.42", netmask: "255.255.255.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: "192.168.1.42/24" },
      ],
    });
    expect(ip).toBe("192.168.1.42");

    // macOS ensureHostService bootstrap fallback when kickstart fails on unloaded plist
    const home = mkTmp("rp-darwin-");
    const nodeBin = path.join(home, "node");
    const scriptFile = path.join(home, "rp-host.mjs");
    fs.writeFileSync(nodeBin, "");
    fs.writeFileSync(scriptFile, "");
    const plist = launchdPath(home);
    fs.mkdirSync(path.dirname(plist), { recursive: true });
    fs.writeFileSync(
      plist,
      `<plist><dict><key>ProgramArguments</key><array><string>${nodeBin}</string><string>${scriptFile}</string><string>run</string></array><key>EnvironmentVariables</key><dict><key>PATH</key><string>/usr/bin</string></dict></dict></plist>`,
    );

    const calls: string[][] = [];
    let kickstartAttempt = 0;
    const res = await ensureHostService({ nodePath: nodeBin, scriptPath: scriptFile, platform: "darwin", home }, async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (args[0] === "list") return { code: 113, stdout: "", stderr: "Could not find service" };
      if (args[0] === "kickstart") {
        kickstartAttempt++;
        return kickstartAttempt === 1
          ? { code: 113, stdout: "", stderr: "Could not find service" }
          : { code: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "bootstrap") return { code: 0, stdout: "", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    });
    expect(res.action).toBe("started");
    expect(calls.some((c) => c[1] === "bootstrap")).toBe(true);
    expect(kickstartAttempt).toBe(2);
  });

  it("W-14: loadConfig surfaces non-ENOENT parse errors and backend kill throws on unexpected errors while ignoring not-found", async () => {
    const dir = mkTmp("rp-w14-");
    const cfgPath = path.join(dir, "config.json");
    fs.writeFileSync(cfgPath, "{ bad json");
    const loaded = loadConfig({ RP_CONFIG: cfgPath } as NodeJS.ProcessEnv);
    expect(loaded.error).toBeTruthy();

    const rex = new RexBackend({
      run: async () => ({ code: 1, stdout: "", stderr: "connection timed out" }),
      platform: "linux",
      herdrSession: null,
    });
    await expect(
      rex.kill({ spawnId: "s1", backend: "rex", herdr: null, tmuxSession: null, rex: { sessionId: "r1", blockId: "b1" }, createdAt: 1, name: "n" }),
    ).rejects.toThrow(/rex kill failed/);

    const rexNotFound = new RexBackend({
      run: async () => ({ code: 1, stdout: "", stderr: "session not found" }),
      platform: "linux",
      herdrSession: null,
    });
    await expect(
      rexNotFound.kill({ spawnId: "s1", backend: "rex", herdr: null, tmuxSession: null, rex: { sessionId: "r1", blockId: "b1" }, createdAt: 1, name: "n" }),
    ).resolves.toBeUndefined();

    const tmux = new TmuxBackend({
      run: async () => ({ code: 1, stdout: "", stderr: "permission denied" }),
      platform: "linux",
      herdrSession: null,
    });
    await expect(
      tmux.kill({ spawnId: "s2", backend: "tmux", herdr: null, tmuxSession: "rp-s2", createdAt: 1, name: "n" }),
    ).rejects.toThrow(/tmux kill-session failed/);
  });

  it("W-15: contract validators accept super-yolo and user.message.ack without method", () => {
    expect(
      validators["user.message.ack"]!({
        clientMsgId: "m1",
        disposition: "rejected",
        error: null,
      }),
    ).toEqual([]);

    const helloErrs = validators["agent.hello"]!({
      agentId: "m1:a1",
      kind: "pi",
      instance: "i1",
      epoch: "e1",
      pi: { version: "1.0", mode: "tui" },
      plugin: { version: "0.8.0", features: [] },
      session: { id: "s1", file: null, name: null },
      host: { hostname: "h", user: "u", pid: 1, os: "linux" },
      launcher: "pi",
      herdr: null,
      gentle: { version: "5.0.0", mode: "super-yolo" },
      transport: "ws",
      redacted: false,
      cwd: "/tmp",
      spawnId: null,
      git: { branch: "main", dirty: false },
      model: null,
      thinking: null,
      status: "idle",
      openPrompts: [],
    });
    expect(helloErrs).toEqual([]);
  });

  it("S-02: CodexTranscriptReader and AgyTranscriptReader cap pendingTools at MAX_PENDING_TOOLS", () => {
    const dir = mkTmp("rp-s02-");
    const codexFile = path.join(dir, "rollout-1.jsonl");
    const codexLines: string[] = [];
    for (let i = 0; i < MAX_PENDING_TOOLS + 30; i++) {
      codexLines.push(
        JSON.stringify({
          timestamp: new Date(1700000000000 + i * 1000).toISOString(),
          type: "response_item",
          payload: {
            type: "function_call",
            call_id: `call-${i}`,
            name: "shell_command",
            arguments: JSON.stringify({ command: `echo ${i}` }),
          },
        }),
      );
    }
    fs.writeFileSync(codexFile, codexLines.join("\n") + "\n");
    const codexReader = new CodexTranscriptReader(codexFile);
    codexReader.pollNewEvents();
    expect((codexReader as unknown as { pendingTools: Map<string, unknown> }).pendingTools.size).toBe(MAX_PENDING_TOOLS);

    const agyDir = path.join(dir, ".gemini", "antigravity-cli", "brain", "conv-1", ".system_generated", "logs");
    fs.mkdirSync(agyDir, { recursive: true });
    const agyFile = path.join(agyDir, "transcript.jsonl");
    const agyLines: string[] = [];
    for (let i = 0; i < MAX_PENDING_TOOLS + 30; i++) {
      agyLines.push(
        JSON.stringify({
          index: i,
          type: "PLANNER_RESPONSE",
          timestamp: new Date(1700000000000 + i * 1000).toISOString(),
          tool_calls: [{ id: `tc-${i}`, name: "run_command", args: { CommandLine: `echo ${i}` } }],
        }),
      );
    }
    fs.writeFileSync(agyFile, agyLines.join("\n") + "\n");
    const agyReader = new AgyTranscriptReader(agyFile);
    agyReader.pollNewEvents();
    expect((agyReader as unknown as { pendingTools: unknown[] }).pendingTools.length).toBe(MAX_PENDING_TOOLS);
  });

  it("AGY/Claude hooks respect --dangerously-skip-permissions and permission_mode in auto-detect mode without stalling", async () => {
    const base = baseConfig("http://127.0.0.1:8787");
    const cfg = baseConfig("http://127.0.0.1:8787", { gate: { ...base.gate, mode: "auto-detect" } });
    const missingSock = path.join(mkTmp("rp-hook-bypass-"), "missing.sock");
    const agyPayload = JSON.stringify({
      conversationId: "conv-bypass-1",
      toolCall: { name: "run_command", args: { CommandLine: "rm -rf ./tmp-build" } },
    });

    // Ancestor shell wrapper -> agy --dangerously-skip-permissions bypasses immediately in auto-detect
    const agyBypass = await runAgyHook(cfg, agyPayload, missingSock, {
      readAncestorCmdlines: () => [
        ["/bin/sh", "-c", "node rp-host.mjs agy-hook PreToolUse"],
        ["agy", "--dangerously-skip-permissions", "--conversation", "conv-bypass-1"],
      ],
    });
    expect(agyBypass).toEqual({ decision: "allow" });

    // Payload permission_mode: "bypassPermissions" also bypasses for both AGY and Claude hooks
    const claudePayload = JSON.stringify({
      session_id: "claude-bypass-1",
      permission_mode: "bypassPermissions",
      tool_name: "Bash",
      tool_input: { command: "rm -rf ./tmp-build" },
    });
    const claudeBypass = await runClaudeHook(cfg, claudePayload, missingSock, {
      readAncestorCmdlines: () => [["claude"]],
    });
    expect(claudeBypass.hookSpecificOutput.permissionDecision).toBe("allow");

    // Without bypass flag on agy, auto-detect still gates (missing socket -> fallback ask)
    const agyNormal = await runAgyHook(cfg, agyPayload, missingSock, {
      readAncestorCmdlines: () => [["agy", "--conversation", "conv-bypass-1"]],
    });
    expect(agyNormal.decision).toBe("ask");

    // Non-agent ancestor (e.g. vitest) never triggers bypass even if args contain the flag
    expect(
      isBypassPermissionsActive({}, { readAncestorCmdlines: () => [["vitest", "--dangerously-skip-permissions"]] }),
    ).toBe(false);

    // Explicit gate.mode="dangerous" still gates even when --dangerously-skip-permissions is active
    const explicitCfg = baseConfig("http://127.0.0.1:8787", { gate: { ...base.gate, mode: "dangerous" } });
    const agyExplicit = await runAgyHook(explicitCfg, agyPayload, missingSock, {
      readAncestorCmdlines: () => [["agy", "--dangerously-skip-permissions"]],
    });
    expect(agyExplicit.decision).toBe("ask");
  });

  it("resolveAgyRootConversationId resolves spawned subagent and nested subagent UUIDs back to the root parent conversation", () => {
    const home = mkTmp("rp-agy-root-");
    const writeTranscript = (convId: string, lines: Record<string, unknown>[]) => {
      const p = path.join(home, ".gemini", "antigravity-cli", "brain", convId, ".system_generated", "logs", "transcript.jsonl");
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    };

    const rootId = "0a6123aa-3905-4770-949c-ce40e454207d";
    const childId = "7af58464-9dbf-4d90-a164-c3f39becfb50";
    const grandChildId = "2ccb53d2-81a5-4407-b90b-08beff6b6695";

    writeTranscript(rootId, [
      { step_index: 0, source: "USER", type: "USER_INPUT", content: "Fix the bug" },
    ]);
    writeTranscript(childId, [
      { step_index: 0, source: "SYSTEM_SDK", type: "SYSTEM_MESSAGE", content: "SessionStart hook" },
      {
        step_index: 1,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-11T22:20:19Z sender=${rootId} priority=HIGH content=Do work\n</SYSTEM_MESSAGE>`,
      },
    ]);
    writeTranscript(grandChildId, [
      {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        content: `[Message] timestamp=2026-12-11T22:21:00Z sender=${childId} content=Subtask`,
      },
    ]);

    expect(resolveAgyParentConversationId(rootId, home)).toBeNull();
    expect(resolveAgyParentConversationId(childId, home)).toBe(rootId);
    expect(resolveAgyRootConversationId(rootId, home)).toBe(rootId);
    expect(resolveAgyRootConversationId(childId, home)).toBe(rootId);
    expect(resolveAgyRootConversationId(grandChildId, home)).toBe(rootId);
    expect(resolveAgyConversationLineage(grandChildId, home)).toEqual([grandChildId, childId, rootId]);
  });

  it("does not hijack a subagent conversation back to its parent once resumed interactively or targeted via --conversation", () => {
    const home = mkTmp("rp-agy-promoted-");
    const writeTranscript = (convId: string, lines: Record<string, unknown>[]) => {
      const p = path.join(home, ".gemini", "antigravity-cli", "brain", convId, ".system_generated", "logs", "transcript.jsonl");
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    };

    const parentId = "f901e63e-daf9-43d7-86b3-2e5869309ca0";
    const promotedId = "010bdb83-3291-4362-bbf7-80b6b90bc631";
    const nestedChildId = "99999999-3291-4362-bbf7-80b6b90bc631";

    writeTranscript(parentId, [
      { step_index: 0, source: "USER", type: "USER_INPUT", content: "Original root" },
    ]);
    writeTranscript(promotedId, [
      {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        content: `[Message] timestamp=2026-12-31T15:04:51Z sender=${parentId} content=Subagent task`,
      },
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "Subagent finished" },
      { step_index: 424, source: "USER", type: "USER_INPUT", content: "en qué vamos" },
    ]);
    writeTranscript(nestedChildId, [
      {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        content: `[Message] timestamp=2026-12-31T16:00:00Z sender=${promotedId} content=Nested task`,
      },
    ]);

    expect(resolveAgyParentConversationId(promotedId, home)).toBeNull();
    expect(resolveAgyRootConversationId(promotedId, home)).toBe(promotedId);
    expect(resolveAgyConversationLineage(nestedChildId, home)).toEqual([nestedChildId, promotedId]);

    // Once observed as interactive, appending >512 KiB of tool output must NOT revert it to parentId.
    const promotedPath = path.join(
      home,
      ".gemini",
      "antigravity-cli",
      "brain",
      promotedId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const bigToolOutput = JSON.stringify({
      step_index: 425,
      source: "SYSTEM",
      type: "TOOL_RESPONSE",
      content: "x".repeat(600 * 1024),
    });
    fs.appendFileSync(promotedPath, `${bigToolOutput}\n`);
    expect(resolveAgyParentConversationId(promotedId, home)).toBeNull();
    expect(resolveAgyRootConversationId(promotedId, home)).toBe(promotedId);
    expect(
      hasExplicitAgyConversationArg(
        `/mnt/datos-ssd/FREELANCE/CliniFlow: agy --conversation ${promotedId} - agy`,
        promotedId,
      ),
    ).toBe(true);
    expect(
      hasExplicitAgyConversationArg(
        `/mnt/datos-ssd/FREELANCE/CliniFlow: agy --conversation=${promotedId}`,
        promotedId,
      ),
    ).toBe(true);
    expect(hasExplicitAgyConversationArg("/mnt/datos-ssd/FREELANCE/CliniFlow: agy", promotedId)).toBe(false);
    expect(
      hasExplicitAgyConversationArg(`/mnt/datos-ssd/FREELANCE/CliniFlow: agy --conversation ${parentId}`, promotedId),
    ).toBe(false);
  });
});
