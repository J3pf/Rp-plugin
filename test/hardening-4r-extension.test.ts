import { createPrivateKey } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { Connection, WsTransport, type Transport } from "../src/extension/connection.ts";
import { DESKTOP_RPC_COMMAND, DESKTOP_RPC_SCHEMA, DesktopRpcBridge } from "../src/extension/desktop-rpc.ts";
import { detectStaticEnv } from "../src/extension/environment.ts";
import { handleGentleControl, type GentleControlPi } from "../src/extension/gentle-control.ts";
import { promptContext, type PromptClassificationContext } from "../src/extension/prompts/classify.ts";
import { Runtime } from "../src/extension/runtime.ts";
import { createSealer } from "../src/extension/sealing.ts";
import { SessionSealingController } from "../src/extension/sealing-session.ts";
import { StatusTracker } from "../src/extension/status.ts";
import { generateMachineIdentity, loadOrCreateMachineIdentity } from "../src/shared/e2e/identity.ts";
import { CAP_ENC, deriveContentKey, openText, sealText, sealedAad, type Sealed } from "../src/shared/e2e/seal.ts";
import {
  MAX_HELLO_SUBAGENTS,
  envelope,
  toAgentSubagentSummaries,
  type AgentSnapshotBody,
  type Envelope,
  type GitDiffFile,
  type GitDiffResult,
  type GitDiscardResult,
  type HostWorkspace,
  type PromptOpen,
  type SubagentUpdateEvent,
  type WireUserMessageBody,
} from "../src/shared/protocol.ts";
import { FakeRelay, baseConfig, makeCtx, makePi } from "./helpers.ts";

const machine = generateMachineIdentity();
const phone = generateMachineIdentity();
const tablet = generateMachineIdentity();

function encDev(id: string, identity: ReturnType<typeof generateMachineIdentity>) {
  return { deviceId: id, pubkey: identity.pubkey, caps: [CAP_ENC] };
}

function sealAs(
  sender: ReturnType<typeof generateMachineIdentity>,
  recipient: ReturnType<typeof generateMachineIdentity>,
  plain: string,
  t: string,
  id: string,
): Sealed {
  const key = deriveContentKey(createPrivateKey(sender.privateKeyPem), recipient.pubkey, sender.keyId);
  return sealText(key, sender.keyId, plain, sealedAad(sender.keyId, t, id));
}

function openFor(
  recipient: ReturnType<typeof generateMachineIdentity>,
  sender: ReturnType<typeof generateMachineIdentity>,
) {
  const key = deriveContentKey(createPrivateKey(recipient.privateKeyPem), sender.pubkey, recipient.keyId);
  return (value: unknown, t: string, id?: string) => openText(key, value as never, sealedAad(sender.keyId, t, id));
}

let relay: FakeRelay | undefined;
const tmpDirs: string[] = [];

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await relay?.stop();
  relay = undefined;
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("4R Hardening T1 — Extension E2E, Protocol, SessionSealingController, Runtime, Connection & DesktopRpc", () => {
  describe("C-01: E2E outbound plaintext leak prevention", () => {
    it("strips tool (including tool.args.command), placeholder, option description, and option preview in single-device and multi-device prompt.open", async () => {
      const prompt: PromptOpen = {
        promptId: "P-LEAK-1",
        agentId: "a1",
        kind: "select",
        category: "permission",
        title: "Run shell command",
        message: "Allow executing bash?",
        placeholder: "SECRET_PLACEHOLDER_TOKEN",
        tool: { name: "bash", args: { command: "curl -H 'Authorization: Bearer SUPER_SECRET_TOKEN' https://api.internal" } },
        options: [
          {
            id: "allow",
            label: "Allow once",
            description: "SECRET_DESCRIPTION_TEXT",
            preview: "SECRET_PREVIEW_SNIPPET",
          },
          { id: "deny", label: "Deny" },
        ],
        danger: "high",
        expiresAt: null,
      };

      // Single-device path (sealedFor)
      const single = createSealer({
        identity: machine,
        pins: [{ deviceId: "dev-1", pubkey: phone.pubkey }],
        savePins: () => {},
        ctx: () => ({ agentId: "a1", agentLabel: "pi@pc", machineId: "m1", machineName: "PC", machineContext: "personal" }),
      });
      single.updateDevices([encDev("dev-1", phone)]);
      const singleOut = single.sealPromptOpen(prompt);
      expect(singleOut.sealedFor).toBe("dev-1");
      expect(singleOut.tool).toBeUndefined();
      expect(singleOut.placeholder).toBeUndefined();
      expect(singleOut.options?.[0]?.description).toBeUndefined();
      expect(singleOut.options?.[0]?.preview).toBeUndefined();
      const singleJson = JSON.stringify(singleOut);
      expect(singleJson).not.toContain("SUPER_SECRET_TOKEN");
      expect(singleJson).not.toContain("SECRET_PLACEHOLDER_TOKEN");
      expect(singleJson).not.toContain("SECRET_DESCRIPTION_TEXT");
      expect(singleJson).not.toContain("SECRET_PREVIEW_SNIPPET");
      expect(openFor(phone, machine)(singleOut.options?.[0]?.label, "prompt.open", "P-LEAK-1")).toBe("Allow once");

      // Multi-device path (sealedViews)
      const multi = createSealer({
        identity: machine,
        pins: [
          { deviceId: "dev-1", pubkey: phone.pubkey },
          { deviceId: "dev-2", pubkey: tablet.pubkey },
        ],
        savePins: () => {},
        ctx: () => ({ agentId: "a1", agentLabel: "pi@pc", machineId: "m1", machineName: "PC", machineContext: "personal" }),
      });
      multi.updateDevices([encDev("dev-1", phone), encDev("dev-2", tablet)]);
      const multiOut = multi.sealPromptOpen(prompt);
      expect(multiOut.tool).toBeUndefined();
      expect(multiOut.placeholder).toBeUndefined();
      expect(multiOut.sealedViews).toHaveLength(2);
      for (const view of multiOut.sealedViews ?? []) {
        expect(view.options?.[0]?.description).toBeUndefined();
        expect(view.options?.[0]?.preview).toBeUndefined();
      }
      const multiJson = JSON.stringify(multiOut);
      expect(multiJson).not.toContain("SUPER_SECRET_TOKEN");
      expect(multiJson).not.toContain("SECRET_PLACEHOLDER_TOKEN");
      expect(multiJson).not.toContain("SECRET_DESCRIPTION_TEXT");
      expect(multiJson).not.toContain("SECRET_PREVIEW_SNIPPET");
    });

    it("strips plaintext prompt.resolved.answer when E2E is active, preserves already-sealed or v1 answers, and never bypasses sealer in Connection.send", async () => {
      const sealer = createSealer({
        identity: machine,
        pins: [{ deviceId: "dev-1", pubkey: phone.pubkey }],
        savePins: () => {},
        ctx: () => ({ agentId: "a1", agentLabel: "pi@pc", machineId: "m1", machineName: "PC", machineContext: "personal" }),
      });
      sealer.updateDevices([encDev("dev-1", phone)]);

      // Plaintext local text answer -> answer stripped to null
      const plainText = await sealer.transform("prompt.resolved", {
        promptId: "P1",
        by: "local",
        answer: { text: "MY_SECRET_PASSWORD" },
      });
      expect(plainText).toEqual({ promptId: "P1", by: "local", answer: null });
      expect(JSON.stringify(plainText)).not.toContain("MY_SECRET_PASSWORD");

      // Plaintext questionnaire answer -> answer stripped to null
      const plainQ = await sealer.transform("prompt.resolved", {
        promptId: "P2",
        by: "local",
        answer: { answers: [{ questionIndex: 0, text: "SECRET_ANSWER" }] },
      });
      expect(plainQ).toEqual({ promptId: "P2", by: "local", answer: null });

      // Already-sealed answer with no plaintext text -> preserved
      const sealedAns = { text: sealAs(phone, machine, "encrypted", "prompt.answer", "P3") };
      const sealedResolved = { promptId: "P3", by: "remote", answer: sealedAns };
      expect(await sealer.transform("prompt.resolved", sealedResolved)).toEqual(sealedResolved);

      // Mixed answer (one sealed + one plaintext) -> stripped to null
      const mixedResolved = {
        promptId: "P4",
        by: "remote",
        answer: {
          answers: [
            { questionIndex: 0, text: sealAs(phone, machine, "enc", "prompt.answer", "P4") },
            { questionIndex: 1, text: "PLAIN_LEAK" },
          ],
        },
      };
      expect(await sealer.transform("prompt.resolved", mixedResolved)).toEqual({
        promptId: "P4",
        by: "remote",
        answer: null,
      });

      // Keyless v1 sealer -> passes through untouched
      const v1 = createSealer({
        identity: machine,
        pins: [],
        savePins: () => {},
        ctx: () => ({ agentId: "a1", agentLabel: "pi@pc", machineId: "m1", machineName: "PC", machineContext: "personal" }),
      });
      v1.updateDevices([{ deviceId: "v1-phone", caps: [] }]);
      const v1Resolved = { promptId: "P5", by: "local", answer: { text: "plain-v1" } };
      expect(await v1.transform("prompt.resolved", v1Resolved)).toEqual(v1Resolved);

      // Wire verification: Connection.send("prompt.resolved", ...) must NOT bypass sealer.transform on idle healthy pipeline!
      relay = await new FakeRelay().start();
      relay.welcomeBody = {
        serverTime: Date.now(),
        lastSeq: null,
        pendingAnswers: [],
        devices: [encDev("dev-1", phone)],
      };
      const conn = new Connection({
        relayUrl: relay.url,
        token: "tok",
        agentId: "a1",
        instance: "i1",
        sealer,
        makeHello: () => ({ agentId: "a1", kind: "pi", instance: "i1", epoch: "e1", caps: sealer.caps }),
        onWelcome: (w) => sealer.updateDevices(w.devices, { trustFirstUse: true }),
        onMessage: () => {},
      });
      conn.start();
      try {
        await vi.waitFor(() => expect(conn.connected).toBe(true));
        conn.send("prompt.resolved", {
          promptId: "P-WIRE-1",
          by: "local",
          answer: { text: "TOP_SECRET_LOCAL_REPLY" },
        });
        await vi.waitFor(() => expect(relay!.of("prompt.resolved")).toHaveLength(1));
        expect(relay.of("prompt.resolved")[0]!.d).toEqual({
          promptId: "P-WIRE-1",
          by: "local",
          answer: null,
        });
        expect(JSON.stringify(relay.all)).not.toContain("TOP_SECRET_LOCAL_REPLY");
      } finally {
        conn.stop();
      }
    });
  });

  describe("C-02: E2E inbound empty-text user.message and missing senderDeviceId rejection", () => {
    it("rejects empty-string/missing user.message.text (including attachment-only) and missing deviceId on prompt.answer when E2E is pinned", () => {
      const sealer = createSealer({
        identity: machine,
        pins: [{ deviceId: "dev-1", pubkey: phone.pubkey }],
        savePins: () => {},
        ctx: () => ({ agentId: "a1", agentLabel: "pi@pc", machineId: "m1", machineName: "PC", machineContext: "personal" }),
      });
      // Healthy single pinned device: devices.length === announced and issues.length === 0.
      sealer.updateDevices([encDev("dev-1", phone)]);
      expect(sealer.issues()).toEqual([]);

      // Unsealed empty-string user.message with attachments -> REJECTED!
      expect(() =>
        sealer.unsealInbound("user.message", {
          clientMsgId: "m-empty-att",
          deviceId: "dev-1",
          text: "",
          attachments: [{ blobId: "b1", name: "evil.txt", mime: "text/plain", size: 10 }],
        }),
      ).toThrow(/unsealed user\.message\.text rejected/);

      // Missing text field with attachments -> REJECTED!
      expect(() =>
        sealer.unsealInbound("user.message", {
          clientMsgId: "m-undef-att",
          deviceId: "dev-1",
          attachments: [{ blobId: "b1", name: "evil.txt", mime: "text/plain", size: 10 }],
        }),
      ).toThrow(/unsealed user\.message\.text rejected/);

      // Sealed empty string (legitimate attachment-only message from mobile) -> ACCEPTED!
      const sealedEmpty = sealAs(phone, machine, "", "user.message", "m-sealed-empty");
      const unsealed = sealer.unsealInbound("user.message", {
        clientMsgId: "m-sealed-empty",
        deviceId: "dev-1",
        text: sealedEmpty,
        attachments: [{ blobId: "b1", name: "photo.png", mime: "image/png", size: 123 }],
      }) as Record<string, unknown>;
      expect(unsealed.text).toBe("");

      // Structured prompt.answer with missing deviceId even when healthy -> REJECTED unconditionally!
      expect(() =>
        sealer.unsealInbound("prompt.answer", {
          promptId: "p-no-dev",
          answer: { confirmed: true },
        }),
      ).toThrow(/missing deviceId/);

      // Structured prompt.answer WITH trusted deviceId -> ACCEPTED!
      const okAns = { promptId: "p-ok", deviceId: "dev-1", answer: { confirmed: true } };
      expect(sealer.unsealInbound("prompt.answer", okAns)).toEqual(okAns);

      // Keyless v1 (requireSealed === false) -> empty text and missing deviceId remain allowed!
      const v1 = createSealer({
        identity: machine,
        pins: [],
        savePins: () => {},
        ctx: () => ({ agentId: "a1", agentLabel: "pi@pc", machineId: "m1", machineName: "PC", machineContext: "personal" }),
      });
      v1.updateDevices([{ deviceId: "v1-phone", caps: [] }]);
      const v1Msg = { clientMsgId: "m-v1", text: "", attachments: [{ blobId: "b1" }] };
      expect(v1.unsealInbound("user.message", v1Msg)).toBe(v1Msg);
      const v1Ans = { promptId: "p-v1", answer: { confirmed: true } };
      expect(v1.unsealInbound("prompt.answer", v1Ans)).toBe(v1Ans);
    });
  });

  describe("C-05 & S-04: Protocol types, toAgentSubagentSummaries, and PromptClassificationContext", () => {
    it("projects and clips SubagentUpdateEvent[] to bounded AgentSubagentSummary[] (max 20 items)", () => {
      const events: SubagentUpdateEvent[] = Array.from({ length: 25 }, (_, i) => ({
        type: "subagent_update",
        taskId: `t-${i}-${"x".repeat(150)}`,
        agent: `agent-${i}-${"y".repeat(220)}`,
        label: `label-${i}-${"z".repeat(220)}`,
        status: `status-${i}-${"s".repeat(50)}`,
        startedAt: 1000 + i,
        endedAt: i % 2 === 0 ? 2000 + i : Number.NaN,
        result: "extra field that must not appear in summary",
      }));
      // Include an invalid empty taskId entry that must be filtered out
      events.push({
        type: "subagent_update",
        taskId: "   ",
        agent: "bad",
        label: "bad",
        status: "running",
      });

      const summaries = toAgentSubagentSummaries(events);
      expect(summaries).toHaveLength(MAX_HELLO_SUBAGENTS);
      // Kept the latest 20 valid items (indices 5..24)
      expect(summaries[0]!.taskId.startsWith("t-5-")).toBe(true);
      expect(summaries[19]!.taskId.startsWith("t-24-")).toBe(true);
      for (const s of summaries) {
        expect(s.taskId.length).toBeLessThanOrEqual(128);
        expect(s.agent.length).toBeLessThanOrEqual(200);
        expect((s.label ?? "").length).toBeLessThanOrEqual(200);
        expect(s.status.length).toBeLessThanOrEqual(32);
        expect("type" in s).toBe(false);
        expect("result" in s).toBe(false);
      }
      // Odd index had NaN endedAt -> omitted
      expect(summaries[0]!.endedAt).toBeUndefined();
      // Even index (6) had finite endedAt -> preserved
      expect(summaries[1]!.endedAt).toBe(2006);
    });

    it("exports PromptClassificationContext, HostWorkspace, AgentSnapshotBody, WireUserMessageBody, and optional GitDiff* shapes", () => {
      const clsCtx: PromptClassificationContext = { category: "permission", danger: "medium" };
      const inside = promptContext.run(clsCtx, () => promptContext.getStore());
      expect(inside).toEqual(clsCtx);

      const ws: HostWorkspace = { name: "RemotePi", path: "/repo/RemotePi", active: true, tabs: 2 };
      const snap: AgentSnapshotBody = { epoch: "e1", seq: 1, entries: [{ eid: "1", kind: "user", at: 1, msg: {} }] };
      const diffFile: GitDiffFile = { path: "a.ts", status: "modified", additions: 1, deletions: 0, patch: "" };
      const diffRes: GitDiffResult = { files: [diffFile], totalAdditions: 1, totalDeletions: 0 };
      const discardRes: GitDiscardResult = { path: "a.ts", ok: true };
      const wireMsg: WireUserMessageBody = {
        clientMsgId: "m1",
        text: sealAs(phone, machine, "hi", "user.message", "m1"),
      };
      expect(ws.name).toBe("RemotePi");
      expect(snap.entries).toHaveLength(1);
      expect(diffRes.files).toHaveLength(1);
      expect(discardRes.ok).toBe(true);
      expect(typeof wireMsg.text).toBe("object");
    });
  });

  describe("C-06: SessionSealingController lifecycle, recovery, and error reporting", () => {
    it("recovers via reloadPins in buildHelloOpenPrompts, short-circuits keyless v1, and reports unsealPendingAnswer errors", () => {
      const dir = mkTmp("rp-sealing-ctrl-");
      const keyPath = path.join(dir, "machine.key");
      const stored = loadOrCreateMachineIdentity(keyPath);
      const rogue = generateMachineIdentity();
      stored.saveDevicePins([{ deviceId: "dev-1", pubkey: phone.pubkey }]);

      const logs: string[] = [];
      const issues: string[] = [];
      const unsealErrors: string[] = [];
      const ctrl = new SessionSealingController({
        enabled: true,
        keyPath,
        ctx: () => ({ agentId: "a1", agentLabel: "pi@pc", machineId: "m1", machineName: "PC", machineContext: "personal" }),
        onLog: (m) => logs.push(m),
        onIssue: (i) => issues.push(i),
        onUnsealError: (m) => unsealErrors.push(m),
      });

      const samplePrompt: PromptOpen = {
        promptId: "P-CTRL-1",
        agentId: "a1",
        kind: "confirm",
        category: "permission",
        title: "Secret prompt",
        options: [{ id: "yes", label: "Yes" }],
        danger: "low",
        expiresAt: null,
      };

      // Before welcome: awaiting directory -> omit open prompts
      expect(ctrl.buildHelloOpenPrompts([samplePrompt])).toEqual([]);

      // Relay announces rotated key -> mismatch issue -> omit open prompts
      ctrl.applyDeviceDirectory([encDev("dev-1", rogue)]);
      expect(issues.length).toBeGreaterThan(0);
      expect(ctrl.buildHelloOpenPrompts([samplePrompt])).toEqual([]);

      // User runs `/rp device re-pair dev-1` updating machine.key on disk -> buildHelloOpenPrompts reloads pins and recovers!
      stored.saveDevicePins([{ deviceId: "dev-1", pubkey: rogue.pubkey }]);
      const recovered = ctrl.buildHelloOpenPrompts([samplePrompt]);
      expect(recovered).toHaveLength(1);
      expect(recovered[0]!.sealedFor).toBe("dev-1");
      expect(openFor(rogue, stored.identity)(recovered[0]!.title, "prompt.open", "P-CTRL-1")).toBe("Secret prompt");

      // Valid sealed pending answer unseals cleanly
      const sealedAns = sealAs(rogue, stored.identity, "approved note", "prompt.answer", "P-CTRL-1");
      const ok = ctrl.unsealPendingAnswer("P-CTRL-1", { text: sealedAns }, "dev-1");
      expect(ok).toEqual({ promptId: "P-CTRL-1", answer: { text: "approved note" }, deviceId: "dev-1" });

      // Tampered pending answer fails closed and invokes BOTH onLog and onUnsealError (never silent swallow!)
      const bad = ctrl.unsealPendingAnswer("P-CTRL-1", { text: { ...sealedAns, c: "AAAA" } }, "dev-1");
      expect(bad).toBeNull();
      expect(unsealErrors.length).toBe(1);
      expect(logs.some((l) => l.includes("failed to unseal pending prompt.answer"))).toBe(true);

      // Disabled controller drops sealed pending answers with error callback, passes clear through
      const disabledErrors: string[] = [];
      const disabled = new SessionSealingController({
        enabled: false,
        keyPath: null,
        ctx: () => ({ agentId: "a1", agentLabel: "pi@pc", machineId: "m1", machineName: "PC", machineContext: "personal" }),
        onUnsealError: (m) => disabledErrors.push(m),
      });
      expect(disabled.sealer).toBeNull();
      expect(disabled.unsealPendingAnswer("P-CTRL-2", { text: sealedAns })).toBeNull();
      expect(disabledErrors).toHaveLength(1);
      expect(disabled.unsealPendingAnswer("P-CTRL-3", { confirmed: true })).toEqual({
        promptId: "P-CTRL-3",
        answer: { confirmed: true },
      });
    });
  });

  describe("W-07: Runtime & StatusTracker preserve status='error' across agent_settled", () => {
    it("StatusTracker.settle() keeps error status and clears only on next working()", () => {
      const emitted: Array<{ status: string; detail?: string }> = [];
      const tracker = new StatusTracker(
        (status, detail) => emitted.push({ status, detail }),
        () => {},
      );
      tracker.working("running");
      tracker.error("API rate limit");
      tracker.settle();
      expect(tracker.current).toBe("error");
      expect(emitted.map((e) => e.status)).toEqual(["working", "error"]);

      // Next turn clears error
      tracker.working();
      expect(tracker.current).toBe("working");
      tracker.settle();
      expect(tracker.current).toBe("idle");
    });

    it("Runtime preserves status='error' across agent_settled (both redacted and unredacted) until next agent_start", async () => {
      for (const redactContent of [false, true]) {
        const sent: Array<{ t: string; d: any }> = [];
        const fakeConn = {
          connected: true,
          transportName: "ws" as const,
          start: vi.fn(),
          stop: vi.fn(),
          send: (t: string, d: any) => sent.push({ t, d }),
          sendDirect: (t: string, d: any) => sent.push({ t, d }),
          whenConnected: async () => true,
        };
        const { pi } = makePi();
        const ctx = makeCtx({ sessionId: `sess-err-${redactContent}` });
        const rt = new Runtime(
          pi,
          ctx,
          baseConfig("http://127.0.0.1:1", { e2e: false, redactContent }),
          detectStaticEnv({}),
          "startup",
          { connectionFactory: () => fakeConn as any, detectTheme: () => null },
        );
        rt.start();

        rt.forward("agent_start", {}, ctx);
        rt.forward("message_end", { message: { role: "assistant", stopReason: "error", errorMessage: "Overloaded 529" } }, ctx);
        rt.forward("agent_settled", { aborted: false }, ctx);

        expect(rt.statuses.current).toBe("error");
        expect(rt.makeHello().status).toBe("error");
        if (redactContent) {
          expect(rt.makeHello().lastError).toBeUndefined();
        } else {
          expect(rt.makeHello().lastError).toBe("Overloaded 529");
        }
        const statusFrames = sent.filter((m) => m.t === "agent.status").map((m) => m.d.status);
        expect(statusFrames).toEqual(["working", "error"]);

        // Next agent_start clears error and normal agent_settled returns to idle
        rt.forward("agent_start", {}, ctx);
        expect(rt.statuses.current).toBe("working");
        expect(rt.makeHello().lastError).toBeUndefined();
        rt.forward("agent_settled", { aborted: false }, ctx);
        expect(rt.statuses.current).toBe("idle");

        await rt.dispose();
      }
    });
  });

  describe("W-14: WsTransport.close() CONNECTING leak & Connection.send() bounded queue during in-flight seal", () => {
    it("WsTransport.close() terminates directly in CONNECTING state and clears fallback timer on close in OPEN state", () => {
      vi.useFakeTimers();
      try {
        // 1. CONNECTING state -> calls terminate(), never calls close(1000)
        const connectingSock = Object.assign(new EventEmitter(), {
          readyState: WebSocket.CONNECTING,
          close: vi.fn(() => {
            throw new Error("WebSocket was closed before the connection was established");
          }),
          terminate: vi.fn(),
        });
        const t1 = new WsTransport("ws://127.0.0.1:1", "tok", {
          onOpen: () => {},
          onMessage: () => {},
          onClose: () => {},
        });
        (t1 as unknown as { ws: unknown }).ws = connectingSock;
        expect(() => t1.close()).not.toThrow();
        expect(connectingSock.close).not.toHaveBeenCalled();
        expect(connectingSock.terminate).toHaveBeenCalledTimes(1);

        // 2. OPEN state -> calls close(1000), clears fallback timer when 'close' fires
        const openSock = Object.assign(new EventEmitter(), {
          readyState: WebSocket.OPEN,
          close: vi.fn(),
          terminate: vi.fn(),
        });
        const t2 = new WsTransport("ws://127.0.0.1:1", "tok", {
          onOpen: () => {},
          onMessage: () => {},
          onClose: () => {},
        });
        (t2 as unknown as { ws: unknown }).ws = openSock;
        t2.close();
        expect(openSock.close).toHaveBeenCalledWith(1000);
        openSock.emit("close");
        vi.advanceTimersByTime(1000);
        expect(openSock.terminate).not.toHaveBeenCalled();

        // 3. OPEN state without 'close' event -> fallback timer fires terminate()
        const stuckSock = Object.assign(new EventEmitter(), {
          readyState: WebSocket.OPEN,
          close: vi.fn(),
          terminate: vi.fn(),
        });
        const t3 = new WsTransport("ws://127.0.0.1:1", "tok", {
          onOpen: () => {},
          onMessage: () => {},
          onClose: () => {},
        });
        (t3 as unknown as { ws: unknown }).ws = stuckSock;
        t3.close();
        vi.advanceTimersByTime(600);
        expect(stuckSock.terminate).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("Connection.send() routes burst frames into bounded queue while a seal is in flight instead of growing sealChain unbounded", async () => {
      const sent: Envelope[] = [];
      let releaseFirstSeal!: () => void;
      const firstSealGate = new Promise<void>((resolve) => {
        releaseFirstSeal = resolve;
      });
      let transformCount = 0;

      let handlers!: Parameters<NonNullable<ConstructorParameters<typeof Connection>[0]["transportFactory"]>>[1];
      const transport: Transport = {
        name: "ws",
        start() {
          handlers.onOpen();
          handlers.onMessage(envelope("agent.welcome", { serverTime: Date.now(), lastSeq: null, pendingAnswers: [] }));
        },
        send(env) {
          sent.push(env);
          return true;
        },
        close() {},
      };

      const conn = new Connection({
        relayUrl: "http://127.0.0.1:1",
        token: "tok",
        agentId: "a1",
        instance: "i1",
        maxQueueMessages: 5,
        sealer: {
          devices: () => [{ deviceId: "dev-1", pubkey: phone.pubkey }],
          pins: () => [{ deviceId: "dev-1", pubkey: phone.pubkey }],
          issues: () => [],
          awaitDirectory: () => false,
          async transform(t, d) {
            transformCount++;
            if (transformCount === 1) await firstSealGate;
            return d;
          },
        },
        makeHello: () => ({ agentId: "a1" }),
        onWelcome: () => {},
        onMessage: () => {},
        transportFactory: (_name, h) => {
          handlers = h;
          return transport;
        },
      });
      conn.start();
      expect(conn.connected).toBe(true);

      // First prompt.open enters the single-hop sealChain (sealPending = 1) and pauses on firstSealGate.
      conn.send("prompt.open", { promptId: "P-FIRST" });
      // Burst 20 non-critical agent.event frames + 1 critical prompt.resolved while sealPending === 1.
      for (let i = 1; i <= 20; i++) {
        conn.send("agent.event", { epoch: "e1", seq: i, e: { type: "message_delta", delta: `d${i}` } });
      }
      conn.send("prompt.resolved", { promptId: "P-FIRST", by: "remote", answer: null });

      // Must be bounded by maxQueueMessages (5) rather than queuing 21 closures onto sealChain!
      expect(conn.queued).toBeLessThanOrEqual(5);
      expect(conn.needsSnapshot).toBe(true);

      // Release the in-flight seal and verify FIFO order: P-FIRST open -> kept events -> P-FIRST resolved.
      releaseFirstSeal();
      await vi.waitFor(() => expect(sent.some((e) => e.t === "prompt.resolved")).toBe(true));
      const openIdx = sent.findIndex((e) => e.t === "prompt.open");
      const resolvedIdx = sent.findIndex((e) => e.t === "prompt.resolved");
      expect(openIdx).toBeGreaterThan(-1);
      expect(resolvedIdx).toBeGreaterThan(openIdx);
      const deliveredEvents = sent.filter((e) => e.t === "agent.event");
      expect(deliveredEvents.length).toBeLessThanOrEqual(4);
      conn.stop();
    });

    it("preserves FIFO wire order when transport drops while single-hop sealChain transform is in flight", async () => {
      const sent: Envelope[] = [];
      let allowSend = true;
      let releaseFirstSeal!: () => void;
      const firstSealGate = new Promise<void>((resolve) => {
        releaseFirstSeal = resolve;
      });
      let transformCount = 0;

      let handlers!: Parameters<NonNullable<ConstructorParameters<typeof Connection>[0]["transportFactory"]>>[1];
      const transport: Transport = {
        name: "ws",
        start() {
          handlers.onOpen();
          handlers.onMessage(envelope("agent.welcome", { serverTime: Date.now(), lastSeq: null, pendingAnswers: [] }));
        },
        send(env) {
          if (!allowSend) return false;
          sent.push(env);
          return true;
        },
        close() {},
      };

      const conn = new Connection({
        relayUrl: "http://127.0.0.1:1",
        token: "tok",
        agentId: "a1",
        instance: "i1",
        sealer: {
          devices: () => [{ deviceId: "dev-1", pubkey: phone.pubkey }],
          pins: () => [{ deviceId: "dev-1", pubkey: phone.pubkey }],
          issues: () => [],
          awaitDirectory: () => false,
          async transform(_t, d) {
            transformCount++;
            if (transformCount === 1) await firstSealGate;
            return d;
          },
        },
        makeHello: () => ({ agentId: "a1" }),
        onWelcome: () => {},
        onMessage: () => {},
        transportFactory: (_name, h) => {
          handlers = h;
          return transport;
        },
      });
      conn.start();
      expect(conn.connected).toBe(true);

      // Enqueue prompt.open on the fast path, then prompt.resolved into this.queue while transform is in flight.
      conn.send("prompt.open", { promptId: "P-ORD" });
      conn.send("prompt.resolved", { promptId: "P-ORD", by: "remote", answer: null });

      // Refuse transport send (or simulate drop) right before transform resolves.
      allowSend = false;
      releaseFirstSeal();
      await new Promise((r) => setTimeout(r, 25));

      // Re-enable transport and reconnect/flush: prompt.open MUST arrive before prompt.resolved!
      allowSend = true;
      handlers.onMessage(envelope("agent.welcome", { serverTime: Date.now(), lastSeq: null, pendingAnswers: [] }));
      await vi.waitFor(() => expect(sent.some((e) => e.t === "prompt.resolved")).toBe(true));

      const types = sent.map((e) => e.t).filter((t) => t === "prompt.open" || t === "prompt.resolved");
      expect(types).toEqual(["prompt.open", "prompt.resolved"]);
      conn.stop();
    });

    it("Runtime.dispose() disposes its AgentMediaUploader aborting in-flight uploads", async () => {
      const fakeConn = {
        connected: true,
        transportName: "ws" as const,
        start: vi.fn(),
        stop: vi.fn(),
        send: vi.fn(),
        sendDirect: vi.fn(),
        whenConnected: async () => true,
      };
      const { pi } = makePi();
      const ctx = makeCtx({ sessionId: "sess-media-dispose" });
      const runtime = new Runtime(
        pi,
        ctx,
        baseConfig("http://127.0.0.1:1", { e2e: false, redactContent: false }),
        detectStaticEnv({}),
        "startup",
        { connectionFactory: () => fakeConn as any, detectTheme: () => null },
      );
      const uploader = (runtime as any).mediaUploader;
      expect(uploader).toBeTruthy();
      const disposeSpy = vi.spyOn(uploader, "dispose");
      await runtime.dispose();
      expect(disposeSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe("W-09 & W-17: DesktopRpcBridge serialization and GentleControlPi typing", () => {
    it("serializes concurrent DesktopRpcBridge.call() invocations so sendUserMessage never overlaps", async () => {
      const bridge = new DesktopRpcBridge();
      let inFlight = 0;
      let maxConcurrency = 0;
      const order: string[] = [];

      const pi: GentleControlPi = {
        getCommands: () => [{ name: "gentle:desktop", source: "extension" }],
        sendUserMessage: (content: string) => {
          inFlight++;
          maxConcurrency = Math.max(maxConcurrency, inFlight);
          const req = JSON.parse(content.slice(DESKTOP_RPC_COMMAND.length + 1)) as {
            requestId: string;
            method: string;
          };
          order.push(`start:${req.method}`);
          setTimeout(() => {
            inFlight--;
            order.push(`end:${req.method}`);
            bridge.onWidget([
              JSON.stringify({
                schema: DESKTOP_RPC_SCHEMA,
                requestId: req.requestId,
                ok: true,
                data: { method: req.method },
              }),
            ]);
          }, 15);
        },
      };

      const [r1, r2, r3] = await Promise.all([
        bridge.call(pi, "get_config", { store: "profiles" }),
        bridge.call(pi, "list_agent_definitions", {}),
        bridge.call(pi, "get_profile_binding", {}),
      ]);

      expect(maxConcurrency).toBe(1);
      expect(order).toEqual([
        "start:get_config",
        "end:get_config",
        "start:list_agent_definitions",
        "end:list_agent_definitions",
        "start:get_profile_binding",
        "end:get_profile_binding",
      ]);
      expect(r1).toEqual({ ok: true, data: { method: "get_config" } });
      expect(r2).toEqual({ ok: true, data: { method: "list_agent_definitions" } });
      expect(r3).toEqual({ ok: true, data: { method: "get_profile_binding" } });

      // Also verify handleGentleControl get_profile_editor accepts GentleControlPi without casts and stays serialized
      const editorRes = await handleGentleControl(
        pi,
        {},
        { reqId: "ed-1", deviceId: "d1", action: "get_profile_editor" },
        { redactContent: false, desktopRpc: bridge },
      );
      expect(editorRes.ok).toBe(true);
      expect(editorRes.profileEditor?.canEdit).toBe(true);
      expect(maxConcurrency).toBe(1);

      bridge.dispose();
    });
  });
});
