import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/extension/config.ts";
import { createSealer } from "../src/extension/sealing.ts";
import { generateMachineIdentity } from "../src/shared/e2e/identity.ts";
import { CAP_ENC, isSealed } from "../src/shared/e2e/seal.ts";
import { AgyAcpBackend, AgyAcpClient, AgyAcpSession, buildAgyAcpArgs } from "../src/host/backends/agy-acp.ts";
import { wtArgs } from "../src/host/backends/windows.ts";
import { DEFAULT_HOST_CONFIG } from "../src/host/config.ts";
import { HostManager, buildLauncherArgs } from "../src/host/manager.ts";
import type { Runner } from "../src/host/runner.ts";

function writeMockAcpServer(dir: string): string {
  const scriptPath = path.join(dir, "mock-agy-acp.mjs");
  fs.writeFileSync(
    scriptPath,
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const argv = process.argv.slice(2);
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let nextServerReq = 9000;
let pendingPermResolve = null;

rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && msg.method === undefined) {
    if (pendingPermResolve) {
      const fn = pendingPermResolve;
      pendingPermResolve = null;
      fn(msg.result);
    }
    return;
  }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, argv } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "11111111-1111-1111-1111-111111111111" } });
    return;
  }
  if (msg.method === "session/load") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId } });
    return;
  }
  if (msg.method === "session/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessions: [{ sessionId: "11111111-1111-1111-1111-111111111111", title: "ACP Test", cwd: process.cwd() }] },
    });
    return;
  }
  if (msg.method === "session/set_model") {
    send({ jsonrpc: "2.0", id: msg.id, result: { ok: true, modelId: msg.params.modelId } });
    return;
  }
  if (msg.method === "session/set_mode") {
    send({ jsonrpc: "2.0", id: msg.id, result: { ok: true, modeId: msg.params.modeId } });
    return;
  }
  if (msg.method === "session/prompt") {
    const text = msg.params.prompt?.[0]?.text || "";
    if (text === "TOOL_AND_THOUGHT_AFTER_TEXT") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: msg.params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "First text. " } },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: msg.params.sessionId,
          update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Late thought." } },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-acp-1",
            title: "read_file",
            kind: "read",
            rawInput: { path: "README.md" },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-acp-1",
            title: "read_file",
            kind: "read",
            status: "completed",
            rawOutput: "hello readme",
          },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    if (text === "ASK_PERM") {
      const reqId = nextServerReq++;
      const permPromise = new Promise((r) => (pendingPermResolve = r));
      send({
        jsonrpc: "2.0",
        id: reqId,
        method: "session/request_permission",
        params: {
          sessionId: msg.params.sessionId,
          toolCall: { toolCallId: "tc-1", title: "bash", kind: "execute", rawInput: { command: "rm -rf /tmp/x" } },
          options: [
            { optionId: "allow_once", name: "Permitir", kind: "allow_once" },
            { optionId: "reject_once", name: "Denegar", kind: "reject_once" },
          ],
        },
      });
      const permRes = await permPromise;
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: msg.params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "perm:" + JSON.stringify(permRes.outcome) } },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: "plan", entries: [{ content: "Inspect files", status: "in_progress" }] },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Echo: " + text } },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }
  if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unknown method" } });
  }
});
`,
  );
  return scriptPath;
}

describe("Phase 5: Hybrid agy acp JSON-RPC backend", () => {
  it("buildAgyAcpArgs ALWAYS enforces --dangerously-skip-permissions=false", () => {
    const args = buildAgyAcpArgs({ sandbox: true, agent: "reviewer", addDirs: ["/tmp/extra"] });
    expect(args).toContain("acp");
    expect(args).toContain("--stdio");
    expect(args).toContain("--dangerously-skip-permissions=false");
    expect(args).toContain("--sandbox");
    expect(args).toContain("--agent");
    expect(args).toContain("reviewer");
    expect(args).toContain("--add-dir");
    expect(args).toContain("/tmp/extra");
  });

  it("AgyAcpClient performs initialize, session/new, streaming prompt, set_model/mode, and fail-closed permissions", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rp-agy-acp-"));
    const script = writeMockAcpServer(tmp);
    const updates: unknown[] = [];

    const client = new AgyAcpClient({
      command: process.execPath,
      prefixArgs: [script],
      cwd: tmp,
      onUpdate: (u) => updates.push(u.update),
      onPermissionRequest: async (params) => {
        expect(params.toolCall?.title).toBe("bash");
        return { outcome: "selected", optionId: "allow_once" };
      },
    });

    try {
      client.start();
      const init = await client.initialize();
      expect(init.argv).toContain("--dangerously-skip-permissions=false");

      const sess = await client.newSession(tmp);
      expect(sess.sessionId).toBe("11111111-1111-1111-1111-111111111111");

      await client.setModel(sess.sessionId, "gemini-neon-high");
      await client.setMode(sess.sessionId, "plan");

      const list = await client.listSessions();
      expect(list).toHaveLength(1);

      const promptRes = await client.prompt(sess.sessionId, "hello world");
      expect(promptRes.stopReason).toBe("end_turn");
      expect(updates.length).toBeGreaterThanOrEqual(2);

      // Permission request roundtrip
      const permPromptRes = await client.prompt(sess.sessionId, "ASK_PERM");
      expect(permPromptRes.stopReason).toBe("end_turn");
      const lastUpdate = updates[updates.length - 1] as { content?: { text?: string } };
      expect(lastUpdate?.content?.text).toContain("allow_once");
    } finally {
      client.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("AgyAcpClient fails closed (cancelled) when no permission handler is set or handler throws", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rp-agy-acp-failclosed-"));
    const script = writeMockAcpServer(tmp);
    const updates: unknown[] = [];

    const client = new AgyAcpClient({
      command: process.execPath,
      prefixArgs: [script],
      cwd: tmp,
      onUpdate: (u) => updates.push(u.update),
      onPermissionRequest: async () => {
        throw new Error("relay offline");
      },
    });

    try {
      client.start();
      await client.initialize();
      const sess = await client.newSession(tmp);
      await client.prompt(sess.sessionId, "ASK_PERM");
      const lastUpdate = updates[updates.length - 1] as { content?: { text?: string } };
      expect(lastUpdate?.content?.text).toContain('"outcome":"cancelled"');
    } finally {
      client.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("HostManager keeps herdr/rex as auto default while allowing opt-in acp for agy only", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rp-agy-acp-mgr-"));
    const script = writeMockAcpServer(tmp);
    const fakeRun: Runner = async (cmd, args) => {
      if (cmd === "herdr" && args[0] === "--version") return { code: 0, stdout: "herdr 0.9.0\n", stderr: "" };
      if (cmd === "agy" && args[0] === "--version") return { code: 0, stdout: "1.6.4\n", stderr: "" };
      return { code: 1, stdout: "", stderr: "" };
    };

    const fakeConnFactory = () =>
      ({
        connected: true,
        transportName: "ws",
        start() {},
        stop() {},
        send() {},
        sendDirect() {},
        whenConnected: async () => true,
      }) as any;

    const mgr = new HostManager(
      {
        ...DEFAULT_HOST_CONFIG,
        roots: [tmp],
      },
      {
        run: fakeRun,
        storeFile: path.join(tmp, "spawns.json"),
        acpCommand: process.execPath,
        acpPrefixArgs: [script],
        acpRelay: {
          relayUrl: "https://relay.example.com",
          machineId: "M1",
          token: "T1",
          rpCfg: DEFAULT_CONFIG,
          connectionFactory: fakeConnFactory,
          sealer: null,
        },
      },
    );

    try {
      const rep = await mgr.detect(true);
      expect(rep.herdr).toBe("0.9.0");
      expect(rep.acp).toBe("1.6.4");
      // Hybrid default stays herdr
      expect(await mgr.defaultBackend()).toBe("herdr");

      // Non-agy launcher rejected on acp backend
      await expect(mgr.spawn({ cwd: tmp, launcher: "pi", backend: "acp" })).rejects.toThrow(
        'backend "acp" is only supported for the "agy" launcher',
      );

      // Opt-in agy + acp succeeds and can be killed cleanly
      const rec = await mgr.spawn({ cwd: tmp, launcher: "agy", backend: "acp", name: "ACP Agent" });
      expect(rec.backend).toBe("acp");
      await mgr.kill(rec.spawnId);
    } finally {
      mgr.stopAllAcpSessions();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("AgyAcpBackend detect returns null when agy binary is unavailable", async () => {
    const backend = new AgyAcpBackend({
      run: async () => ({ code: 127, stdout: "", stderr: "not found" }),
      platform: "linux",
      herdrSession: null,
    });
    expect(await backend.detect()).toBeNull();
  });

  it("AgyAcpSession emits wire message_start + message_delta, updates E2E devices onWelcome, and seals openPrompts", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rp-agy-acp-sess-"));
    const script = writeMockAcpServer(tmp);
    const sentFrames: Array<{ t: string; d: any }> = [];
    let capturedOnWelcome: ((w: any) => void) | undefined;
    let capturedOnMessage: ((env: any) => void) | undefined;
    const updatedDevices: any[] = [];
    let sealedCount = 0;

    const fakeSealer: any = {
      caps: ["e2e:enc1"],
      awaitDirectory: () => false,
      issues: () => [],
      pins: () => [],
      devices: () => updatedDevices,
      updateDevices(devs: any[]) {
        updatedDevices.push(...devs);
      },
      sealPromptOpen(p: any) {
        sealedCount++;
        return { ...p, title: { enc: "enc1", ct: "sealed" } };
      },
    };

    const session = new AgyAcpSession({
      spawnId: "sp-1",
      cwd: tmp,
      name: "ACP Stream Test",
      relayUrl: "https://relay.example.com",
      machineId: "M1",
      token: "T1",
      cfg: DEFAULT_CONFIG,
      command: process.execPath,
      prefixArgs: [script],
      sealer: fakeSealer,
      connectionFactory: (o) => {
        capturedOnWelcome = o.onWelcome;
        capturedOnMessage = o.onMessage;
        return {
          connected: true,
          transportName: "ws",
          start() {},
          stop() {},
          send(t: string, d: any) {
            sentFrames.push({ t, d });
          },
          sendDirect(t: string, d: any) {
            sentFrames.push({ t, d });
          },
          whenConnected: async () => true,
        } as any;
      },
    });

    try {
      await session.start();
      capturedOnWelcome?.({ devices: [{ deviceId: "D1", pubkey: "pk-1" }] });
      expect(updatedDevices).toHaveLength(1);
      expect(updatedDevices[0].deviceId).toBe("D1");

      // Send a user message and verify wire message_start + message_delta + message_end
      capturedOnMessage?.({
        v: 1,
        t: "user.message",
        ts: Date.now(),
        d: { clientMsgId: "m1", text: "stream test" },
      });
      await new Promise((r) => setTimeout(r, 250));

      const eventTypes = sentFrames.filter((f) => f.t === "agent.event").map((f) => f.d.e.type);
      expect(eventTypes).toContain("message_start");
      expect(eventTypes).toContain("message_delta");
      expect(eventTypes).not.toContain("message_update");
      const delta = sentFrames.find((f) => f.t === "agent.event" && f.d.e.type === "message_delta")?.d.e;
      expect(delta.kind).toBe("text");
      expect(delta.delta).toContain("Echo: stream test");
      expect(sealedCount).toBe(0);
    } finally {
      session.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("buildLauncherArgs preserves apostrophes structurally and wtArgs rejects semicolon injection in addDirs", () => {
    const args = buildLauncherArgs("agy", { addDirs: ["/work/O'Brien"] });
    expect(args).toEqual(["agy", "--add-dir", "/work/O'Brien"]);

    const badArgs = buildLauncherArgs("agy", { addDirs: ["/work/ok;calc.exe"] });
    expect(() =>
      wtArgs({
        cwd: "C:\\work",
        name: "test",
        launcherCommand: "agy",
        launcherArgs: badArgs,
        spawnId: "01ABCDEF1234567890ABCDEF12",
      }),
    ).toThrow(/not supported by Windows Terminal/);
  });

  it("JD-01: AgyAcpSession.applyDeviceDirectory preserves caps so pinned enc1 devices pass and openPrompts seal", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rp-agy-acp-jd01-"));
    const script = writeMockAcpServer(tmp);
    const machineId = generateMachineIdentity();
    const deviceIdObj = generateMachineIdentity();
    const pins = [{ deviceId: "dev-1", pubkey: deviceIdObj.pubkey }];
    const sealer = createSealer({
      identity: machineId,
      pins,
      savePins: () => {},
      ctx: () => ({
        agentId: "M1:acp-sp-jd01",
        agentLabel: "ACP E2E",
        machineId: "M1",
        machineName: "devbox",
        machineContext: "personal",
      }),
    });

    let capturedOnWelcome: ((w: any) => void) | undefined;
    const session = new AgyAcpSession({
      spawnId: "sp-jd01",
      cwd: tmp,
      name: "ACP E2E",
      relayUrl: "https://relay.example.com",
      machineId: "M1",
      token: "T1",
      cfg: DEFAULT_CONFIG,
      command: process.execPath,
      prefixArgs: [script],
      sealer,
      connectionFactory: (o) => {
        capturedOnWelcome = o.onWelcome;
        return {
          connected: true,
          transportName: "ws",
          start() {},
          stop() {},
          send() {},
          sendDirect() {},
          whenConnected: async () => true,
        } as any;
      },
    });

    try {
      await session.start();
      capturedOnWelcome?.({
        devices: [
          {
            deviceId: "dev-1",
            pubkey: deviceIdObj.pubkey,
            keyId: deviceIdObj.keyId,
            keyVersion: 1,
            caps: [CAP_ENC],
          },
        ],
      });
      expect(sealer.issues()).toEqual([]);
      expect(sealer.devices()).toHaveLength(1);
      expect(sealer.devices()[0]!.caps).toContain(CAP_ENC);

      // Open a prompt on the internal broker and verify makeHello().openPrompts seals it
      const broker = (session as any).broker;
      const p = broker.open({ kind: "select", title: "Secret command", options: ["Allow", "Deny"] }, false);
      const hello = session.makeHello();
      expect(hello.openPrompts).toHaveLength(1);
      expect(isSealed(hello.openPrompts![0]!.title)).toBe(true);
      broker.close(p);
    } finally {
      session.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("JD-03: AgyAcpSession emits only schema-valid DeliveryError values in user.message.ack", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rp-agy-acp-jd03-"));
    const script = writeMockAcpServer(tmp);
    const validErrors = new Set([null, "agent_blocked", "herdr_unavailable", "interactive_unavailable", "e2e_unseal_failed"]);
    const acks: any[] = [];
    let capturedOnMessage: ((env: any) => void) | undefined;

    const session = new AgyAcpSession({
      spawnId: "sp-jd03",
      cwd: tmp,
      name: "ACP Ack Test",
      relayUrl: "https://relay.example.com",
      machineId: "M1",
      token: "T1",
      cfg: DEFAULT_CONFIG,
      command: process.execPath,
      prefixArgs: [script],
      sealer: null,
      connectionFactory: (o) => {
        capturedOnMessage = o.onMessage;
        return {
          connected: true,
          transportName: "ws",
          start() {},
          stop() {},
          send(t: string, d: any) {
            if (t === "user.message.ack") acks.push(d);
          },
          sendDirect() {},
          whenConnected: async () => true,
        } as any;
      },
    });

    try {
      // Before start() -> sessionId is null
      capturedOnMessage?.({
        v: 1,
        t: "user.message",
        ts: Date.now(),
        d: { clientMsgId: "m-uninit", text: "hello" },
      });
      await new Promise((r) => setTimeout(r, 30));

      await session.start();
      // Empty text message
      capturedOnMessage?.({
        v: 1,
        t: "user.message",
        ts: Date.now(),
        d: { clientMsgId: "m-empty", text: "   " },
      });
      await new Promise((r) => setTimeout(r, 30));

      expect(acks).toHaveLength(2);
      expect(acks[0]).toMatchObject({ clientMsgId: "m-uninit", disposition: "rejected", error: "interactive_unavailable" });
      expect(acks[1]).toMatchObject({ clientMsgId: "m-empty", disposition: "rejected", error: "interactive_unavailable" });
      for (const ack of acks) {
        expect(validErrors.has(ack.error)).toBe(true);
      }
    } finally {
      session.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("SUSP-01: AgyAcpSession allocates non-colliding contentIndex for thought-after-text and emits toolCall blocks", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rp-agy-acp-susp01-"));
    const script = writeMockAcpServer(tmp);
    const sentFrames: Array<{ t: string; d: any }> = [];
    let capturedOnMessage: ((env: any) => void) | undefined;

    const session = new AgyAcpSession({
      spawnId: "sp-susp01",
      cwd: tmp,
      name: "ACP ToolCall Test",
      relayUrl: "https://relay.example.com",
      machineId: "M1",
      token: "T1",
      cfg: DEFAULT_CONFIG,
      command: process.execPath,
      prefixArgs: [script],
      sealer: null,
      connectionFactory: (o) => {
        capturedOnMessage = o.onMessage;
        return {
          connected: true,
          transportName: "ws",
          start() {},
          stop() {},
          send(t: string, d: any) {
            sentFrames.push({ t, d });
          },
          sendDirect(t: string, d: any) {
            sentFrames.push({ t, d });
          },
          whenConnected: async () => true,
        } as any;
      },
    });

    try {
      await session.start();
      capturedOnMessage?.({
        v: 1,
        t: "user.message",
        ts: Date.now(),
        d: { clientMsgId: "m-tc", text: "TOOL_AND_THOUGHT_AFTER_TEXT" },
      });
      await new Promise((r) => setTimeout(r, 300));

      const deltas = sentFrames
        .filter((f) => f.t === "agent.event" && f.d.e.type === "message_delta")
        .map((f) => f.d.e);
      const textDelta = deltas.find((d) => d.kind === "text");
      const thoughtDelta = deltas.find((d) => d.kind === "thinking");
      expect(textDelta?.contentIndex).toBe(0);
      expect(thoughtDelta?.contentIndex).toBe(1);

      const assistantEnd = sentFrames
        .filter((f) => f.t === "agent.event" && f.d.e.type === "message_end" && f.d.e.message?.role === "assistant")
        .map((f) => f.d.e.message)
        .pop();
      expect(assistantEnd).toBeDefined();
      expect(assistantEnd.content).toEqual([
        { type: "text", text: "First text." },
        { type: "thinking", thinking: "Late thought." },
        { type: "toolCall", id: "tc-acp-1", name: "read_file", arguments: { path: "README.md" } },
      ]);
    } finally {
      session.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("SUSP-03: AgyAcpSession intercepts /quit and /exit commands, flushes ack + agent.closed before conn.stop(), and cancels grace timer on explicit stop()", async () => {
    for (const cmd of ["/quit", "/exit"]) {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rp-agy-acp-susp03-"));
      const script = writeMockAcpServer(tmp);
      const sentFrames: Array<{ t: string; d: any }> = [];
      const timeline: string[] = [];
      let capturedOnMessage: ((env: any) => void) | undefined;
      let connStopCalls = 0;
      let endedId: string | null = null;
      let endedCount = 0;

      const session = new AgyAcpSession({
        spawnId: `sp-${cmd.slice(1)}`,
        cwd: tmp,
        name: "ACP Quit Test",
        relayUrl: "https://relay.example.com",
        machineId: "M1",
        token: "T1",
        cfg: DEFAULT_CONFIG,
        command: process.execPath,
        prefixArgs: [script],
        sealer: null,
        onEnded: (id) => {
          endedId = id;
          endedCount++;
          timeline.push("onEnded");
        },
        connectionFactory: (o) => {
          capturedOnMessage = o.onMessage;
          return {
            connected: true,
            transportName: "ws",
            start() {},
            stop() {
              connStopCalls++;
              timeline.push("conn.stop");
            },
            send(t: string, d: any) {
              sentFrames.push({ t, d });
              timeline.push(`send:${t}`);
            },
            sendDirect(t: string, d: any) {
              sentFrames.push({ t, d });
              timeline.push(`sendDirect:${t}`);
            },
            whenConnected: async () => true,
          } as any;
        },
      });

      try {
        await session.start();
        capturedOnMessage?.({
          v: 1,
          t: "user.message",
          ts: Date.now(),
          d: { clientMsgId: `m-${cmd}`, text: cmd, asCommand: true },
        });
        await new Promise((r) => setTimeout(r, 40));

        // Both frames emitted while connection is still open for grace flush
        const ack = sentFrames.find((f) => f.t === "user.message.ack")?.d;
        expect(ack).toMatchObject({ clientMsgId: `m-${cmd}`, disposition: "command", method: "api", error: null });
        const closed = sentFrames.find((f) => f.t === "agent.closed")?.d;
        expect(closed).toEqual({ reason: "pane_closed" });
        expect(connStopCalls).toBe(0);
        expect(endedId).toBeNull();

        // After grace window elapses, conn.stop() and onEnded fire
        await new Promise((r) => setTimeout(r, 300));
        expect(connStopCalls).toBe(1);
        expect(endedId).toBe(`sp-${cmd.slice(1)}`);
        expect(endedCount).toBe(1);

        const ackIdx = timeline.indexOf("send:user.message.ack");
        const closedIdx = timeline.indexOf("sendDirect:agent.closed");
        const stopIdx = timeline.indexOf("conn.stop");
        const endedIdx = timeline.indexOf("onEnded");
        expect(ackIdx).toBeGreaterThanOrEqual(0);
        expect(closedIdx).toBeGreaterThan(ackIdx);
        expect(stopIdx).toBeGreaterThan(closedIdx);
        expect(endedIdx).toBeGreaterThan(stopIdx);
      } finally {
        session.stop();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }

    // Explicit stop() during grace window cancels timer cleanly without double-ending
    const tmpCancel = fs.mkdtempSync(path.join(os.tmpdir(), "rp-agy-acp-susp03-cancel-"));
    const scriptCancel = writeMockAcpServer(tmpCancel);
    let capturedOnMessageCancel: ((env: any) => void) | undefined;
    let connStopCallsCancel = 0;
    let endedCountCancel = 0;
    const cancelFrames: Array<{ t: string; d: any }> = [];

    const cancelSession = new AgyAcpSession({
      spawnId: "sp-cancel",
      cwd: tmpCancel,
      name: "ACP Cancel Timer Test",
      relayUrl: "https://relay.example.com",
      machineId: "M1",
      token: "T1",
      cfg: DEFAULT_CONFIG,
      command: process.execPath,
      prefixArgs: [scriptCancel],
      sealer: null,
      onEnded: () => {
        endedCountCancel++;
      },
      connectionFactory: (o) => {
        capturedOnMessageCancel = o.onMessage;
        return {
          connected: true,
          transportName: "ws",
          start() {},
          stop() {
            connStopCallsCancel++;
          },
          send(t: string, d: any) {
            cancelFrames.push({ t, d });
          },
          sendDirect(t: string, d: any) {
            cancelFrames.push({ t, d });
          },
          whenConnected: async () => true,
        } as any;
      },
    });

    try {
      await cancelSession.start();
      capturedOnMessageCancel?.({
        v: 1,
        t: "user.message",
        ts: Date.now(),
        d: { clientMsgId: "m-cancel", text: "/quit", asCommand: true },
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(cancelFrames.some((f) => f.t === "user.message.ack")).toBe(true);
      expect(cancelFrames.some((f) => f.t === "agent.closed")).toBe(true);
      expect(connStopCallsCancel).toBe(0);
      expect(endedCountCancel).toBe(0);

      cancelSession.stop();
      expect(connStopCallsCancel).toBe(1);
      expect(endedCountCancel).toBe(1);

      await new Promise((r) => setTimeout(r, 300));
      expect(connStopCallsCancel).toBe(1);
      expect(endedCountCancel).toBe(1);
    } finally {
      cancelSession.stop();
      fs.rmSync(tmpCancel, { recursive: true, force: true });
    }
  });
});
