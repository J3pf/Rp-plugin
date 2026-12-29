import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG, type RpConfig } from "../src/extension/config.ts";
import { Connection, type Transport, type TransportHandlers, type TransportName } from "../src/extension/connection.ts";
import { MAX_SNAPSHOT_BYTES } from "../src/extension/snapshot.ts";
import { createSealer } from "../src/extension/sealing.ts";
import { generateMachineIdentity } from "../src/shared/e2e/identity.ts";
import { CAP_ENC, deriveContentKey, sealText, sealedAad } from "../src/shared/e2e/seal.ts";
import type { Envelope } from "../src/shared/protocol.ts";
import { AgyAcpBackend, AgyAcpClient, AgyAcpSession } from "../src/host/backends/agy-acp.ts";
import {
  applyAgyModeControl,
  buildAgySessionsPayload,
  renameAgySessionControl,
  sanitizeAgySessionName,
} from "../src/host/bridge/agy-control-helpers.ts";
import { resolveAgyTranscriptPath } from "../src/host/bridge/agy-paths.ts";
import { normalizeHostConfig } from "../src/host/config.ts";
import {
  disposeGentleServerHolds,
  handleHostGentleBots,
  handleHostGentleSessions,
  type StdioProcess,
} from "../src/host/gentle-shell-server.ts";
import { BridgedAgentSession, HerdrAgentBridge } from "../src/host/herdr-bridge.ts";
import { HostError } from "../src/host/validate.ts";
import { rmTmpDir } from "./helpers.ts";

class FakeTransport implements Transport {
  readonly sent: Envelope[] = [];
  private isOpen = false;
  constructor(
    readonly name: TransportName,
    private readonly h: TransportHandlers,
  ) {}
  start(): void {}
  open(): void {
    this.isOpen = true;
    this.h.onOpen();
  }
  send(env: Envelope): boolean {
    if (!this.isOpen) return false;
    this.sent.push(env);
    return true;
  }
  receive(env: Envelope): void {
    this.h.onMessage(env);
  }
  close(code = 1006, reason = "closed"): void {
    const opened = this.isOpen;
    this.isOpen = false;
    this.h.onClose({ code, reason, opened, unsent: [] });
  }
}

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  disposeGentleServerHolds();
  while (tempDirs.length > 0) {
    rmTmpDir(tempDirs.pop()!);
  }
});

function createDeferredStdioMock(
  onFrame: (
    procId: number,
    frame: Record<string, any>,
    emit: (obj: Record<string, unknown>) => void,
    proc: StdioProcess,
  ) => void,
) {
  let nextProcId = 0;
  const procs = new Map<number, { proc: StdioProcess; killed: boolean; killSignals: Array<string | number | undefined>; sent: Record<string, any>[] }>();
  const spawnStdio = (): StdioProcess => {
    const id = ++nextProcId;
    const proc = new EventEmitter() as StdioProcess;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    proc.stdin = stdin;
    proc.stdout = stdout;
    proc.stderr = stderr;
    const rec = { proc, killed: false, killSignals: [] as Array<string | number | undefined>, sent: [] as Record<string, any>[] };
    procs.set(id, rec);
    proc.kill = (sig) => {
      rec.killed = true;
      rec.killSignals.push(sig);
      return true;
    };
    let buf = "";
    stdin.on("data", (chunk) => {
      buf += String(chunk);
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        nl = buf.indexOf("\n");
        if (!line) continue;
        const frame = JSON.parse(line);
        rec.sent.push(frame);
        onFrame(id, frame, (obj) => stdout.write(`${JSON.stringify(obj)}\n`), proc);
      }
    });
    return proc;
  };
  return { spawnStdio, procs };
}

function writeMockAcpServer(dir: string): string {
  const scriptPath = path.join(dir, "mock-agy-acp-4r.mjs");
  fs.writeFileSync(
    scriptPath,
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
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
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "22222222-2222-2222-2222-222222222222" } });
    return;
  }
  if (msg.method === "session/load") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId } });
    return;
  }
  if (msg.method === "session/prompt") {
    const text = msg.params.prompt?.[0]?.text || "";
    if (text === "PLAN_AND_PERM") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: msg.params.sessionId,
          update: { sessionUpdate: "plan", entries: [{ content: "SECRET_TODO_ITEM", status: "in_progress" }] },
        },
      });
      const permPromise = new Promise((r) => (pendingPermResolve = r));
      send({
        jsonrpc: "2.0",
        id: 777,
        method: "session/request_permission",
        params: {
          sessionId: msg.params.sessionId,
          toolCall: { toolCallId: "tc-secret", title: "SECRET_TOOL_TITLE", kind: "execute", rawInput: { command: "cat /etc/shadow" } },
          options: [
            { optionId: "o1", name: "SECRET_ALLOW_LABEL", kind: "allow_once" },
            { optionId: "o2", name: "SECRET_DENY_LABEL" },
          ],
        },
      });
      await permPromise;
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    if (text === "CAUSAL_TOOLS") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: msg.params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Running tool..." } },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-causal-1",
            title: "bash",
            kind: "execute",
            rawInput: { command: "echo hi", big: "X".repeat(32 * 1024) },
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
            toolCallId: "tc-causal-1",
            title: "bash",
            kind: "execute",
            status: "completed",
            rawOutput: "hi",
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: msg.params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "All done." } },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    if (text === "HUGE_STREAM") {
      for (let i = 0; i < 10; i++) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: msg.params.sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "A".repeat(25_000) } },
          },
        });
      }
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok:" + text } },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }
});
`,
  );
  return scriptPath;
}

describe("S3 — gentle-shell-server hardening (C-10, C-11, W-01, W-09)", () => {
  it("C-10: concurrent holds for same session close prior child and stale timer cannot kill newer hold", async () => {
    const root = makeTmp("rp-4r-gs-hold-");
    const cfg = normalizeHostConfig({ roots: [root] });
    const releaseHoldAck: Array<() => void> = [];

    const mock = createDeferredStdioMock((_id, frame, emit) => {
      if (frame.type === "hello") {
        emit({ type: "hello" });
        emit({ type: "sessions", sessions: [{ id: "s1", cwd: root, hibernated: true }] });
      } else if (frame.type === "hold") {
        releaseHoldAck.push(() => emit({ type: "held", session: frame.session }));
      }
    });

    const p1 = handleHostGentleSessions(
      { machineId: "m1", action: "hold", sessionId: "s1" },
      { cfg, holdTtlMs: 60, spawnStdio: mock.spawnStdio },
    );
    const p2 = handleHostGentleSessions(
      { machineId: "m1", action: "hold", sessionId: "s1" },
      { cfg, holdTtlMs: 10_000, spawnStdio: mock.spawnStdio },
    );

    await vi.waitFor(() => expect(releaseHoldAck).toHaveLength(2));
    // Resolve hold 1 first, then hold 2 immediately after
    releaseHoldAck[0]!();
    await p1;
    releaseHoldAck[1]!();
    await p2;

    // Proc 1 MUST be killed when hold 2 replaces it; proc 2 stays alive even after hold 1's 60ms TTL elapses
    expect(mock.procs.get(1)!.killed).toBe(true);
    expect(mock.procs.get(2)!.killed).toBe(false);
    await new Promise((r) => setTimeout(r, 90));
    expect(mock.procs.get(2)!.killed).toBe(false);
  });

  it("C-10: disposeGentleServerHolds during in-flight hold prevents zombie insertion and premature exit frees slot", async () => {
    const root = makeTmp("rp-4r-gs-dispose-");
    const cfg = normalizeHostConfig({ roots: [root] });
    let releaseInFlight!: () => void;

    const mock = createDeferredStdioMock((_id, frame, emit) => {
      if (frame.type === "hello") {
        emit({ type: "hello" });
        emit({
          type: "sessions",
          sessions: [
            { id: "s1", cwd: root },
            { id: "s2", cwd: root },
            { id: "s3", cwd: root },
            { id: "s4", cwd: root },
            { id: "s5", cwd: root },
          ],
        });
      } else if (frame.type === "hold") {
        if (frame.session === "s1") {
          releaseInFlight = () => emit({ type: "held", session: "s1" });
        } else {
          emit({ type: "held", session: frame.session });
        }
      }
    });

    // Start in-flight hold, then dispose before ack arrives
    const inFlight = handleHostGentleSessions(
      { machineId: "m1", action: "hold", sessionId: "s1" },
      { cfg, holdTtlMs: 10_000, spawnStdio: mock.spawnStdio },
    );
    await vi.waitFor(() => expect(releaseInFlight).toBeTypeOf("function"));
    disposeGentleServerHolds();
    releaseInFlight();
    const res = await inFlight;
    expect(res.ok).toBe(false);
    expect(mock.procs.get(1)!.killed).toBe(true);

    // Fill 4 slots (s2..s5): simulate premature exit on proc 2 (s2) -> slot freed so holding s1 does NOT evict s3!
    await handleHostGentleSessions({ machineId: "m1", action: "hold", sessionId: "s2" }, { cfg, holdTtlMs: 10_000, spawnStdio: mock.spawnStdio });
    await handleHostGentleSessions({ machineId: "m1", action: "hold", sessionId: "s3" }, { cfg, holdTtlMs: 10_000, spawnStdio: mock.spawnStdio });
    await handleHostGentleSessions({ machineId: "m1", action: "hold", sessionId: "s4" }, { cfg, holdTtlMs: 10_000, spawnStdio: mock.spawnStdio });
    await handleHostGentleSessions({ machineId: "m1", action: "hold", sessionId: "s5" }, { cfg, holdTtlMs: 10_000, spawnStdio: mock.spawnStdio });

    // Premature exit of s2 (proc 2) frees its slot
    mock.procs.get(2)!.proc.emit("exit", 1);

    // Now holding s2 again should NOT evict s3 (proc 3)
    await handleHostGentleSessions({ machineId: "m1", action: "hold", sessionId: "s2" }, { cfg, holdTtlMs: 10_000, spawnStdio: mock.spawnStdio });
    expect(mock.procs.get(3)!.killed).toBe(false);
    expect(mock.procs.get(4)!.killed).toBe(false);
    expect(mock.procs.get(5)!.killed).toBe(false);
  });

  it("C-10: handles split multi-byte UTF-8 stdout chunks without corruption", async () => {
    const root = makeTmp("rp-4r-gs-utf8-");
    const cfg = normalizeHostConfig({ roots: [root] });
    const res = await handleHostGentleSessions(
      { machineId: "m1", action: "list" },
      {
        cfg,
        spawnStdio: () => {
          const proc = new EventEmitter() as StdioProcess;
          const stdin = new PassThrough();
          const stdout = new PassThrough();
          proc.stdin = stdin;
          proc.stdout = stdout;
          proc.stderr = new PassThrough();
          proc.kill = () => true;
          stdin.on("data", (chunk) => {
            if (String(chunk).includes('"list"')) {
              const payload = Buffer.from(
                `${JSON.stringify({ type: "sessions", sessions: [{ id: "u1", title: "🚀 acción ñoño", cwd: root }] })}\n`,
                "utf8",
              );
              // Split right inside the 4-byte rocket emoji UTF-8 sequence
              const rocketIdx = payload.indexOf(0xf0);
              stdout.write(payload.subarray(0, rocketIdx + 2));
              setTimeout(() => stdout.write(payload.subarray(rocketIdx + 2)), 5);
            }
          });
          return proc;
        },
      },
    );
    expect(res.ok).toBe(true);
    expect(res.sessions?.[0]?.title).toBe("🚀 acción ñoño");
  });

  it("C-11: drains unsolicited post-hello sessions frame before mutating close/hibernate/undo commands", async () => {
    const root = makeTmp("rp-4r-gs-unsolicited-");
    const cfg = normalizeHostConfig({ roots: [root] });
    let closeMutationCommitted = false;
    let hibernateMutationCommitted = false;

    const mock = createDeferredStdioMock((_id, frame, emit) => {
      if (frame.type === "hello") {
        emit({ type: "hello", capabilities: { closeUndo: true } });
        // Unsolicited pre-command snapshot right after hello
        emit({
          type: "sessions",
          sessions: [{ id: "s1", title: "Active", cwd: root, closed: false, hibernated: false }],
        });
      } else if (frame.type === "close") {
        setTimeout(() => {
          closeMutationCommitted = true;
          emit({ type: "detached", session: frame.session });
        }, 25);
      } else if (frame.type === "hibernate") {
        setTimeout(() => {
          hibernateMutationCommitted = true;
          emit({
            type: "sessions",
            sessions: [{ id: "s1", title: "Active", cwd: root, closed: false, hibernated: true }],
          });
        }, 25);
      }
    });

    const closed = await handleHostGentleSessions(
      { machineId: "m1", action: "close", sessionId: "s1", undoSeconds: 30 },
      { cfg, spawnStdio: mock.spawnStdio },
    );
    expect(closed.ok).toBe(true);
    expect(closeMutationCommitted).toBe(true);

    const hib = await handleHostGentleSessions(
      { machineId: "m1", action: "hibernate", sessionId: "s1" },
      { cfg, spawnStdio: mock.spawnStdio },
    );
    expect(hib.ok).toBe(true);
    expect(hibernateMutationCommitted).toBe(true);
    expect(hib.sessions?.[0]?.hibernated).toBe(true);
  });

  it("W-01: enforces cfg.roots confinement on list (incl. redacted) and rejects details/wake/undo/hibernate/close/hold outside roots", async () => {
    const root = makeTmp("rp-4r-gs-root-");
    const outside = makeTmp("rp-4r-gs-outside-");
    const cfg = normalizeHostConfig({ roots: [root] });
    const mutatingSent: string[] = [];

    const mock = createDeferredStdioMock((_id, frame, emit) => {
      if (frame.type === "hello") {
        emit({ type: "hello" });
        emit({
          type: "sessions",
          sessions: [
            { id: "in-root", title: "Allowed", cwd: root },
            { id: "out-root", title: "Secret", cwd: outside },
          ],
        });
      } else if (frame.type === "list") {
        emit({
          type: "sessions",
          sessions: [
            { id: "in-root", title: "Allowed", cwd: root },
            { id: "out-root", title: "Secret", cwd: outside },
          ],
        });
      } else {
        mutatingSent.push(frame.type);
      }
    });

    const listed = await handleHostGentleSessions(
      { machineId: "m1", action: "list" },
      { cfg, spawnStdio: mock.spawnStdio },
    );
    expect(listed.sessions?.map((s) => s.id)).toEqual(["in-root"]);

    const listedRedacted = await handleHostGentleSessions(
      { machineId: "m1", action: "list" },
      { cfg, redactContent: true, spawnStdio: mock.spawnStdio },
    );
    expect(listedRedacted.sessions?.map((s) => s.id)).toEqual(["in-root"]);

    for (const action of ["details", "wake", "undo", "hibernate", "close", "hold"] as const) {
      await expect(
        handleHostGentleSessions(
          { machineId: "m1", action, sessionId: "out-root" },
          { cfg, spawnStdio: mock.spawnStdio },
        ),
      ).rejects.toThrow(HostError);
    }
    expect(mutatingSent).toEqual([]);
  });

  it("W-09: server error/refused frames return structured redaction-aware results instead of throwing HostError", async () => {
    const root = makeTmp("rp-4r-gs-err-");
    const cfg = normalizeHostConfig({ roots: [root] });

    const mock = createDeferredStdioMock((_id, frame, emit) => {
      if (frame.type === "list" || frame.type === "bot_list") {
        emit({ type: "error", message: "SENSITIVE_SERVER_PATH /home/alice/secret" });
      }
    });

    const unredacted = await handleHostGentleSessions(
      { machineId: "m1", action: "list" },
      { cfg, spawnStdio: mock.spawnStdio },
    );
    expect(unredacted).toEqual({
      available: true,
      ok: false,
      action: "list",
      error: "SENSITIVE_SERVER_PATH /home/alice/secret",
    });

    const redacted = await handleHostGentleSessions(
      { machineId: "m1", action: "list" },
      { cfg, redactContent: true, spawnStdio: mock.spawnStdio },
    );
    expect(redacted).toEqual({
      available: true,
      ok: false,
      action: "list",
      error: "error comunicando con gentle-shell-server",
    });

    const botErr = await handleHostGentleBots(
      { machineId: "m1", action: "list" },
      { cfg, spawnStdio: mock.spawnStdio },
    );
    expect(botErr).toEqual({
      available: true,
      ok: false,
      action: "list",
      error: "SENSITIVE_SERVER_PATH /home/alice/secret",
    });
  });
});

describe("S3 — agy-acp hardening (C-03, C-06, C-12, C-13, W-06)", () => {
  it("C-12: AgyAcpClient handles async stdin/stdout/stderr EPIPE errors cleanly without crashing", async () => {
    const tmp = makeTmp("rp-4r-acp-epipe-");
    const script = writeMockAcpServer(tmp);
    const exits: number[] = [];
    const logs: string[] = [];

    const client = new AgyAcpClient({
      command: process.execPath,
      prefixArgs: [script],
      cwd: tmp,
      killGraceMs: 100,
      onExit: () => exits.push(1),
      onLog: (m) => logs.push(m),
    });

    try {
      client.start();
      await client.initialize();
      const pendingReq = client.request("slow/never-replies", {}, 5_000);
      const child = (client as any).child;
      child.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      await expect(pendingReq).rejects.toThrow(/EPIPE/);
      expect(exits).toHaveLength(1);
      expect(logs.some((l) => l.includes("stdin error"))).toBe(true);
    } finally {
      client.stop();
    }
  });

  it("C-03: AgyAcpSession redacts makeHello().todos and permission prompt toolTitle/options when redactContent is true", async () => {
    const tmp = makeTmp("rp-4r-acp-redact-");
    const script = writeMockAcpServer(tmp);
    const sent: Array<{ t: string; d: any }> = [];
    let capturedOnMessage: ((env: any) => void) | undefined;

    const session = new AgyAcpSession({
      spawnId: "sp-red",
      cwd: tmp,
      name: "Secret Session",
      relayUrl: "https://relay.example.com",
      machineId: "M1",
      token: "T1",
      cfg: { ...DEFAULT_CONFIG, redactContent: true },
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
            sent.push({ t, d });
          },
          sendDirect(t: string, d: any) {
            sent.push({ t, d });
          },
          dropQueuedEventsUpTo() {},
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
        d: { clientMsgId: "m-red", text: "PLAN_AND_PERM" },
      });

      await vi.waitFor(() => expect(sent.some((f) => f.t === "prompt.open")).toBe(true), { timeout: 2_000 });
      const prompt = sent.find((f) => f.t === "prompt.open")!.d;
      expect(JSON.stringify(prompt)).not.toContain("SECRET_TOOL_TITLE");
      expect(JSON.stringify(prompt)).not.toContain("SECRET_ALLOW_LABEL");
      expect(JSON.stringify(prompt)).not.toContain("SECRET_DENY_LABEL");
      expect(prompt.tool?.name).toBe("execute");
      expect(prompt.options.map((o: any) => o.label)).toEqual(["allow_once", "[option 2]"]);

      const hello = session.makeHello();
      expect(hello.todos).toBeNull();
      expect(JSON.stringify(hello)).not.toContain("SECRET_TODO_ITEM");

      // Cancel permission so prompt finishes cleanly
      capturedOnMessage?.({
        v: 1,
        t: "prompt.answer",
        ts: Date.now(),
        d: { promptId: prompt.promptId, answer: { cancelled: true } },
      });
      await new Promise((r) => setTimeout(r, 80));
    } finally {
      session.stop();
    }
  });

  it("C-13 + W-06: AgyAcpSession bounds snapshots/turn buffers, flushes assistant before tool_result, tracks transcript offsets, drops queued events onWelcome, and emits agent.closed on AgyAcpBackend.kill()", async () => {
    const tmp = makeTmp("rp-4r-acp-w06-");
    const homeDir = path.join(tmp, "home");
    const script = writeMockAcpServer(tmp);
    const sent: Array<{ t: string; d: any }> = [];
    const droppedUpTo: number[] = [];
    let capturedOnWelcome: ((w: any) => void) | undefined;
    let capturedOnMessage: ((env: any) => void) | undefined;

    const session = new AgyAcpSession({
      spawnId: "sp-w06",
      cwd: tmp,
      name: "ACP W06",
      relayUrl: "https://relay.example.com",
      machineId: "M1",
      token: "T1",
      cfg: DEFAULT_CONFIG,
      homeDir,
      command: process.execPath,
      prefixArgs: [script],
      sealer: null,
      connectionFactory: (o) => {
        capturedOnWelcome = o.onWelcome;
        capturedOnMessage = o.onMessage;
        return {
          connected: true,
          transportName: "ws",
          start() {},
          stop() {},
          send(t: string, d: any) {
            sent.push({ t, d });
          },
          sendDirect(t: string, d: any) {
            sent.push({ t, d });
          },
          dropQueuedEventsUpTo(maxSeq: number) {
            droppedUpTo.push(maxSeq);
          },
          whenConnected: async () => true,
        } as any;
      },
    });

    try {
      const sid = await session.start();

      // Write an AGY brain transcript with earlier history
      const tPath = resolveAgyTranscriptPath(sid, homeDir);
      fs.mkdirSync(path.dirname(tPath), { recursive: true });
      const earlierLine = JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-12-28T10:00:00Z",
        content: "<USER_REQUEST>\nEarlier history turn\n</USER_REQUEST>",
      }) + "\n";
      fs.writeFileSync(tPath, earlierLine, "utf8");

      // Run CAUSAL_TOOLS: assistant toolCall MUST precede tool_result in entries, and tool_execution_start.args is truncated
      capturedOnMessage?.({
        v: 1,
        t: "user.message",
        ts: Date.now(),
        d: { clientMsgId: "m-causal", text: "CAUSAL_TOOLS" },
      });
      await vi.waitFor(
        () => expect(sent.some((f) => f.t === "agent.event" && f.d.e.type === "agent_settled")).toBe(true),
        { timeout: 2_000 },
      );

      const toolStart = sent.find((f) => f.t === "agent.event" && f.d.e.type === "tool_execution_start")!.d.e;
      expect(Buffer.byteLength(JSON.stringify(toolStart.args), "utf8")).toBeLessThanOrEqual(17 * 1024);

      // Verify causal snapshot order via resync
      sent.length = 0;
      capturedOnMessage?.({ v: 1, t: "agent.resync", ts: Date.now(), d: {} });
      const resyncSnap = sent.find((f) => f.t === "agent.snapshot")!.d;
      const kinds = resyncSnap.entries.map((e: any) => e.kind);
      expect(kinds).toEqual(["user", "assistant", "tool_result", "assistant"]);
      const firstAssistant = resyncSnap.entries[1];
      expect(firstAssistant.msg.content.some((b: any) => b.type === "toolCall" && b.id === "tc-causal-1")).toBe(true);

      // Run HUGE_STREAM to verify streamText cap (<= 128 KiB) and multiple huge entries to verify bounded snapshot
      sent.length = 0;
      capturedOnMessage?.({
        v: 1,
        t: "user.message",
        ts: Date.now(),
        d: { clientMsgId: "m-huge", text: "HUGE_STREAM" },
      });
      await vi.waitFor(
        () => expect(sent.some((f) => f.t === "agent.event" && f.d.e.type === "agent_settled")).toBe(true),
        { timeout: 2_000 },
      );

      // Push 20 large entries directly to push snapshot over MAX_SNAPSHOT_BYTES
      const entries = (session as any).entries as Array<any>;
      const offsets = (session as any).entryTranscriptOffsets as Map<string, number>;
      const secondLineOffset = Buffer.byteLength(earlierLine, "utf8");
      for (let i = 0; i < 20; i++) {
        const eid = `acp:big:${i}`;
        entries.push({
          eid,
          kind: "assistant",
          at: Date.now() + i,
          msg: { role: "assistant", content: [{ type: "text", text: "Z".repeat(20_000) }] },
        });
        offsets.set(eid, secondLineOffset);
      }

      sent.length = 0;
      capturedOnWelcome?.({ devices: [] });
      const welcomeSnap = sent.find((f) => f.t === "agent.snapshot")!.d;
      expect(welcomeSnap.truncated).toBe(true);
      expect(welcomeSnap.historyBefore).toBe(`off:${secondLineOffset}`);
      expect(Buffer.byteLength(JSON.stringify(welcomeSnap.entries), "utf8")).toBeLessThanOrEqual(MAX_SNAPSHOT_BYTES);
      expect(droppedUpTo).toHaveLength(1);
      expect(droppedUpTo[0]).toBeGreaterThan(0);
    } finally {
      session.stop();
    }

    // Verify AgyAcpBackend.kill() emits agent.closed { reason: "pane_closed" }
    const killSent: Array<{ t: string; d: any }> = [];
    const backend = new AgyAcpBackend({
      run: async () => ({ code: 0, stdout: "1.6.4\n", stderr: "" }),
      platform: process.platform,
      herdrSession: null,
      acpCommand: process.execPath,
      acpPrefixArgs: [script],
      relay: {
        relayUrl: "https://relay.example.com",
        machineId: "M1",
        token: "T1",
        rpCfg: DEFAULT_CONFIG,
        sealer: null,
        connectionFactory: () =>
          ({
            connected: true,
            transportName: "ws",
            start() {},
            stop() {},
            send(t: string, d: any) {
              killSent.push({ t, d });
            },
            sendDirect(t: string, d: any) {
              killSent.push({ t, d });
            },
            whenConnected: async () => true,
          }) as any,
      },
    });
    try {
      const rec = await backend.spawn({
        spawnId: "sp-kill-closed",
        cwd: tmp,
        name: "Kill Test",
        launcherCommand: "agy",
      });
      await backend.kill(rec);
      expect(killSent.some((f) => f.t === "agent.closed" && f.d?.reason === "pane_closed")).toBe(true);
    } finally {
      backend.stopAll();
    }
  });

  it("C-06: AgyAcpSession uses SessionSealingController to log pendingAnswer unseal failures", async () => {
    const tmp = makeTmp("rp-4r-acp-c06-");
    const script = writeMockAcpServer(tmp);
    const machine = generateMachineIdentity();
    const phone = generateMachineIdentity();
    const sealer = createSealer({
      identity: machine,
      pins: [{ deviceId: "dev-1", pubkey: phone.pubkey }],
      savePins: () => {},
      ctx: () => ({
        agentId: "M1:acp-sp-c06",
        agentLabel: "ACP C06",
        machineId: "M1",
        machineName: "box",
        machineContext: "personal",
      }),
    });
    const logs: string[] = [];
    let capturedOnWelcome: ((w: any) => void) | undefined;

    const session = new AgyAcpSession({
      spawnId: "sp-c06",
      cwd: tmp,
      name: "ACP C06",
      relayUrl: "https://relay.example.com",
      machineId: "M1",
      token: "T1",
      cfg: DEFAULT_CONFIG,
      command: process.execPath,
      prefixArgs: [script],
      sealer,
      onLog: (m) => logs.push(m),
      connectionFactory: (o) => {
        capturedOnWelcome = o.onWelcome;
        return {
          connected: true,
          transportName: "ws",
          start() {},
          stop() {},
          send() {},
          sendDirect() {},
          dropQueuedEventsUpTo() {},
          whenConnected: async () => true,
        } as any;
      },
    });

    try {
      await session.start();
      const key = deriveContentKey(phone.privateKeyPem, machine.pubkey, phone.keyId);
      const sealed = sealText(
        key,
        phone.keyId,
        "secret",
        sealedAad(phone.keyId, "prompt.answer", "P1"),
      );
      capturedOnWelcome?.({
        devices: [{ deviceId: "dev-1", pubkey: phone.pubkey, caps: [CAP_ENC] }],
        pendingAnswers: [{ promptId: "P1", deviceId: "dev-1", answer: { text: { ...sealed, c: "AAAA" } } }],
      });
      expect(logs.some((l) => l.includes("failed to unseal pending prompt.answer"))).toBe(true);
    } finally {
      session.stop();
    }
  });
});

describe("S3 — herdr-bridge & agy-control-helpers hardening (C-05, W-08, W-17)", () => {
  it("C-05: BridgedAgentSession.makeHello() projects subagents via bounded toAgentSubagentSummaries()", async () => {
    const home = makeTmp("rp-4r-hb-sub-");
    const convId = "33333333-3333-3333-3333-333333333333";
    const tPath = resolveAgyTranscriptPath(convId, home);
    fs.mkdirSync(path.dirname(tPath), { recursive: true });
    const subSpecs = Array.from({ length: 25 }, (_, i) => ({
      Role: `Worker ${i} ${"R".repeat(250)}`,
      TypeName: "research",
      Prompt: `Prompt ${i}`,
    }));
    fs.writeFileSync(
      tPath,
      JSON.stringify({
        step_index: 0,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-28T10:00:00Z",
        tool_calls: [{ name: "invoke_subagent", args: { Subagents: JSON.stringify(subSpecs) } }],
      }) + "\n",
      "utf8",
    );

    const session = new BridgedAgentSession(
      {
        agent: "agy",
        sessionId: convId,
        status: "working",
        cwd: home,
        paneId: "w1:p1",
        tabId: "t1",
        workspaceId: "w1",
        title: null,
        stateChangeSeq: 1,
      },
      {
        relayUrl: "https://relay.example.com",
        machineId: "M1",
        token: "T1",
        cfg: DEFAULT_CONFIG,
        herdrSession: null,
        homeDir: home,
        sealer: null,
        runner: async () => ({ code: 0, stdout: "", stderr: "" }),
        connectionFactory: (opts) =>
          new Connection({
            ...opts,
            transportFactory: (_name, h) => new FakeTransport("ws", h),
          }),
      },
    );

    try {
      await session.pollTranscriptNow();
      const hello = session.makeHello();
      expect(hello.subagents).toBeDefined();
      expect(hello.subagents!.length).toBeLessThanOrEqual(20);
      for (const s of hello.subagents!) {
        expect(s.label!.length).toBeLessThanOrEqual(200);
        expect((s as any).tools).toBeUndefined();
        expect((s as any).thinking).toBeUndefined();
      }
    } finally {
      session.stop();
    }
  });

  it("W-08: malformed batch-2+ ask_question answer does NOT reset questionnaire back to offset 0", async () => {
    const home = makeTmp("rp-4r-hb-askq-");
    const convId = "44444444-4444-4444-4444-444444444444";
    const tPath = resolveAgyTranscriptPath(convId, home);
    fs.mkdirSync(path.dirname(tPath), { recursive: true });
    fs.writeFileSync(
      tPath,
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-28T10:00:00Z",
        tool_calls: [
          {
            id: "tc-5q-malformed",
            name: "ask_question",
            args: {
              questions: JSON.stringify([
                { question: "Q1", options: ["A", "B"] },
                { question: "Q2", options: ["A", "B"] },
                { question: "Q3", options: ["A", "B"] },
                { question: "Q4", options: ["A", "B"] },
                { question: "Q5", options: ["A", "B"] },
              ]),
            },
          },
        ],
      }) + "\n",
      "utf8",
    );

    let transport!: FakeTransport;
    const session = new BridgedAgentSession(
      {
        agent: "agy",
        sessionId: convId,
        status: "working",
        cwd: home,
        paneId: "w1:p2",
        tabId: "t1",
        workspaceId: "w1",
        title: null,
        stateChangeSeq: 1,
      },
      {
        relayUrl: "https://relay.example.com",
        machineId: "M1",
        token: "T1",
        cfg: DEFAULT_CONFIG,
        herdrSession: null,
        homeDir: home,
        sealer: null,
        askQuestionStepDelayMs: 0,
        runner: async () => ({ code: 0, stdout: "", stderr: "" }),
        connectionFactory: (opts) =>
          new Connection({
            ...opts,
            transportFactory: (_name, h) => {
              transport = new FakeTransport("ws", h);
              return transport;
            },
          }),
      },
    );

    try {
      transport.open();
      transport.receive({ v: 1, id: "w1", t: "agent.welcome", ts: Date.now(), d: { serverTime: Date.now(), lastSeq: null, pendingAnswers: [] } });

      const firstPrompt = transport.sent.filter((e) => e.t === "prompt.open")[0]!.d as any;
      expect(firstPrompt.title).toBe("Questions 1–4 of 5");

      // Answer batch 1 cleanly -> batch 2 opens
      transport.receive({
        v: 1,
        id: "pa1",
        t: "prompt.answer",
        ts: Date.now(),
        d: {
          promptId: firstPrompt.promptId,
          answer: {
            answers: [
              { questionIndex: 0, optionIds: ["0"] },
              { questionIndex: 1, optionIds: ["0"] },
              { questionIndex: 2, optionIds: ["0"] },
              { questionIndex: 3, optionIds: ["0"] },
            ],
          },
        },
      });
      await vi.waitFor(() => expect(transport.sent.filter((e) => e.t === "prompt.open")).toHaveLength(2));
      const secondPrompt = transport.sent.filter((e) => e.t === "prompt.open")[1]!.d as any;
      expect(secondPrompt.title).toBe("Questions 5–5 of 5");

      // Send malformed answer to batch 2 (missing answers array)
      transport.receive({
        v: 1,
        id: "pa2",
        t: "prompt.answer",
        ts: Date.now(),
        d: { promptId: secondPrompt.promptId, answer: { answers: [] } },
      });
      await new Promise((r) => setTimeout(r, 30));

      // Next poll MUST NOT re-open batch 0 (Questions 1-4 of 5)!
      await session.pollTranscriptNow();
      expect(transport.sent.filter((e) => e.t === "prompt.open")).toHaveLength(2);
    } finally {
      session.stop();
    }
  });

  it("W-08: closeFromHerdr is idempotent, shuts down broker immediately while offline, and HerdrAgentBridge tracks retiring sessions & clears orphan timers on stop()", async () => {
    const dir = makeTmp("rp-4r-hb-close-");
    const transports = new Map<string, FakeTransport>();
    const bridge = new HerdrAgentBridge({
      relayUrl: "https://relay.example.com",
      machineId: "M1",
      token: "T1",
      cfg: DEFAULT_CONFIG,
      herdrSession: null,
      stateFile: null,
      socketPath: path.join(dir, "gate.sock"),
      pollIntervalMs: 60_000,
      runner: async () => ({
        code: 0,
        stdout: JSON.stringify({
          result: {
            agents: [
              {
                agent: "codex",
                sessionId: "sess-offline-close",
                status: "idle",
                cwd: dir,
                paneId: "w1:p99",
                tabId: "t1",
                workspaceId: "w1",
              },
            ],
          },
        }),
        stderr: "",
      }),
      connectionFactory: (opts) =>
        new Connection({
          ...opts,
          transportFactory: (_name, h) => {
            const ft = new FakeTransport("ws", h);
            transports.set(opts.agentId, ft);
            return ft;
          },
        }),
    });

    try {
      await bridge.poll();
      const session = bridge.getActiveSessions()[0]!;
      expect(session).toBeDefined();

      // Open a broker prompt while offline, then notifyPaneClosed
      session.broker.open({ kind: "confirm", title: "Pending before close", message: "Proceed?" }, false);
      expect(session.broker.openCount).toBe(1);

      // Keep transport OFFLINE -> closeFromHerdr waits for whenConnected(3000) while tracked in retiringOrphans
      bridge.notifyPaneClosed("w1:p99");
      expect(bridge.getActiveSessions()).toHaveLength(0);
      expect(session.broker.openCount).toBe(0);
      expect((bridge as any).retiringOrphans.size).toBe(1);
      expect((bridge as any).orphanTimers.size).toBe(1);

      // Calling closeFromHerdr again is a no-op
      session.closeFromHerdr("pane_closed");
      expect((bridge as any).retiringOrphans.size).toBe(1);

      // Stopping bridge tears down retiringOrphans AND clears orphanTimers immediately
      const uploaderDisposeSpy = vi.spyOn((session as any).mediaUploader, "dispose");
      bridge.stop();
      expect((bridge as any).retiringOrphans.size).toBe(0);
      expect((bridge as any).orphanTimers.size).toBe(0);
      expect((session as any).disposed).toBe(true);
      expect(uploaderDisposeSpy).toHaveBeenCalled();
    } finally {
      bridge.stop();
    }
  });

  it("W-17: shared agy-control-helpers validate/sanitize names, sessions, rename fallback, and mode", async () => {
    expect(sanitizeAgySessionName("  Hello\r\nWorld\x07  ")).toBe("Hello  World");
    expect(sanitizeAgySessionName("   ")).toBeNull();
    expect(sanitizeAgySessionName("x".repeat(121))).toBeNull();

    const acpPayload = await buildAgySessionsPayload({
      redactContent: true,
      cwd: "/repo",
      currentSessionId: "s1",
      acpSessions: [{ sessionId: "s1", title: "Secret Title", cwd: "/repo", updatedAt: "2026-12-28T10:00:00Z" }],
    });
    expect(acpPayload.items[0]).toMatchObject({
      id: "s1",
      name: "[redacted]",
      firstMessage: "[redacted]",
      current: true,
    });

    const delivered: string[] = [];
    const renamed = await renameAgySessionControl({
      sessionId: null,
      rawName: "  Sprint\nReview  ",
      fallbackDeliver: async (name) => {
        delivered.push(name);
        return true;
      },
    });
    expect(renamed).toEqual({ ok: true, name: "Sprint Review" });
    expect(delivered).toEqual(["Sprint Review"]);

    expect(await renameAgySessionControl({ sessionId: null, rawName: "" })).toEqual({
      ok: false,
      error: "invalid session name",
    });

    const appliedModes: string[] = [];
    const modeRes = await applyAgyModeControl({
      rawMode: "plan",
      applyAcp: async (mode) => {
        appliedModes.push(mode);
      },
    });
    expect(modeRes).toEqual({ ok: true, mode: "plan" });
    expect(appliedModes).toEqual(["plan"]);
  });
});
