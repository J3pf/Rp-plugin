import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Connection, type Transport, type TransportHandlers, type TransportName } from "../src/extension/connection.ts";
import { DEFAULT_CONFIG, type RpConfig } from "../src/extension/config.ts";
import type { SnapshotEntry } from "../src/extension/snapshot.ts";
import { HerdrBackend } from "../src/host/backends/herdr.ts";
import { RexBackend, rexSessionLabel } from "../src/host/backends/rex.ts";
import { TmuxBackend } from "../src/host/backends/tmux.ts";
import { ConsoleBackend, WindowsTerminalBackend } from "../src/host/backends/windows.ts";
import { GATE_MAX_LINE_BYTES, signGatePayload } from "../src/host/bridge/agy-hooks.ts";
import { installClaudeHooks, runClaudeHook } from "../src/host/bridge/claude-hooks.ts";
import { findTranscriptOffsetBeforeTail, readEarlierTranscriptPage } from "../src/host/bridge/earlier-history.ts";
import { AgyGateServer } from "../src/host/bridge/gate-server.ts";
import { herdrPriorityStatusRank, parseHerdrAgentList, type HerdrDiscoveredAgent } from "../src/host/bridge/herdr-discovery.ts";
import { HerdrAdapter, type MultiplexerAdapter } from "../src/host/bridge/multiplexer.ts";
import { RexAdapter, type RexEventsChild } from "../src/host/bridge/rex-adapter.ts";
import { buildBoundedTranscriptSnapshot } from "../src/host/bridge/transcript-reader.ts";
import { AgyTranscriptReader } from "../src/host/agy-transcript.ts";
import { ClaudeTranscriptReader, normalizeClaudeToolUse } from "../src/host/claude-transcript.ts";
import { CodexTranscriptReader } from "../src/host/codex-transcript.ts";
import { BridgedAgentSession, HerdrAgentBridge } from "../src/host/herdr-bridge.ts";
import type { Runner } from "../src/host/runner.ts";
import { HostError } from "../src/host/validate.ts";
import { envelope, type Envelope } from "../src/shared/protocol.ts";
import { makeTestSocketPath, rmTmpDir } from "./helpers.ts";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tmpDirs.length > 0) {
    rmTmpDir(tmpDirs.pop()!);
  }
});

class FakeTransport implements Transport {
  sent: Envelope[] = [];
  closed = false;
  rejectSnapshot = false;
  constructor(
    readonly name: TransportName,
    readonly handlers: TransportHandlers,
  ) {}
  start(): void {}
  open(): void {
    this.handlers.onOpen();
  }
  send(env: Envelope): boolean {
    if (this.closed) return false;
    if (this.rejectSnapshot && env.t === "agent.snapshot") return false;
    this.sent.push(env);
    return true;
  }
  receive(env: Envelope): void {
    this.handlers.onMessage(env);
  }
  disconnect(code = 1006, reason = "drop"): void {
    this.closed = true;
    this.handlers.onClose({ code, reason, opened: true, unsent: [] });
  }
  close(): void {
    this.closed = true;
  }
}

function makeCfg(overrides: Partial<RpConfig> = {}): RpConfig {
  return {
    ...DEFAULT_CONFIG,
    enabled: true,
    e2e: false,
    relayUrl: "https://relay.example.com",
    machineId: "m1",
    machineToken: "rpm_test_secret_token",
    ...overrides,
  };
}

function makeRunner(handlers: Record<string, (args: string[]) => { code?: number; stdout?: string; stderr?: string }> = {}) {
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const run: Runner = async (cmd, args) => {
    calls.push({ cmd, args });
    const key = Object.keys(handlers).find((k) => `${cmd} ${args.join(" ")}`.startsWith(k));
    const r = key ? handlers[key]!(args) : { code: 0, stdout: "", stderr: "" };
    return { code: r.code ?? 0, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
  return { run, calls };
}

function flushAsync(): Promise<void> {
  return new Promise((r) => setTimeout(r, 25));
}

describe("S11: Bridge Epoch/Snapshot, Earlier-History & Transcript Parity", () => {
  it("retains conn.needsSnapshot=true when sendDirect('agent.snapshot') returns false on welcome", async () => {
    const dir = makeTmp("rp-s11-snap-fail-");
    let transport!: FakeTransport;
    const session = new BridgedAgentSession(
      {
        agent: "opencode",
        sessionId: "sess-snap-fail",
        status: "idle",
        cwd: dir,
        paneId: "w1:p1",
        tabId: null,
        workspaceId: null,
        title: null,
        stateChangeSeq: 1,
      },
      {
        relayUrl: "https://relay.example.com",
        machineId: "m1",
        token: "tok",
        cfg: makeCfg(),
        herdrSession: null,
        runner: makeRunner().run,
        sealer: null,
        connectionFactory: (opts) =>
          new Connection({
            ...opts,
            transportFactory: (name, handlers) => {
              transport = new FakeTransport(name, handlers);
              transport.rejectSnapshot = true;
              return transport;
            },
          }),
      },
    );

    try {
      transport.open();
      transport.receive(envelope("agent.welcome", { agentId: session.agentId, lastSeq: 0 }));
      await flushAsync();
      expect(session.conn.needsSnapshot).toBe(true);
    } finally {
      session.stop();
    }
  });

  it("rotates epoch, drops queued old-epoch events, and sends hello+snapshot in order on transcript attach, switch, and truncation", async () => {
    const home = makeTmp("rp-s11-epoch-");
    const cwd = path.join(home, "proj");
    fs.mkdirSync(cwd, { recursive: true });
    const slug = cwd.replace(/[^a-zA-Z0-9]/g, "-");
    const claudeProjectDir = path.join(home, ".claude", "projects", slug);
    fs.mkdirSync(claudeProjectDir, { recursive: true });

    const sess1File = path.join(claudeProjectDir, "claude-sess-1.jsonl");
    const sess2File = path.join(claudeProjectDir, "claude-sess-2.jsonl");

    const transports: FakeTransport[] = [];
    const session = new BridgedAgentSession(
      {
        agent: "claude",
        sessionId: "claude-sess-1",
        status: "working",
        cwd,
        paneId: "w1:p1",
        tabId: null,
        workspaceId: null,
        title: null,
        stateChangeSeq: 1,
      },
      {
        relayUrl: "https://relay.example.com",
        machineId: "m1",
        token: "tok",
        cfg: makeCfg(),
        herdrSession: null,
        runner: makeRunner().run,
        homeDir: home,
        sealer: null,
        connectionFactory: (opts) =>
          new Connection({
            ...opts,
            backoff: () => 10_000,
            transportFactory: (name, handlers) => {
              const t = new FakeTransport(name, handlers);
              transports.push(t);
              return t;
            },
          }),
      },
    );

    try {
      const t1 = transports[0]!;
      t1.open();
      t1.receive(envelope("agent.welcome", { agentId: session.agentId, lastSeq: 0 }));
      await flushAsync();

      const epoch0 = session.epoch;
      // Attach transcript reader for the first time after initial snapshot was sent
      fs.writeFileSync(
        sess1File,
        JSON.stringify({
          type: "user",
          uuid: "u1",
          timestamp: "2026-01-01T00:00:01.000Z",
          message: { role: "user", content: "first prompt" },
        }) + "\n",
      );
      t1.sent.length = 0;
      await session.pollTranscriptNow();
      expect(session.epoch).not.toBe(epoch0);
      const typesAfterAttach = t1.sent.map((e) => e.t);
      const helloIdx = typesAfterAttach.indexOf("agent.hello");
      const snapIdx = typesAfterAttach.indexOf("agent.snapshot");
      expect(helloIdx).toBeGreaterThanOrEqual(0);
      expect(snapIdx).toBeGreaterThan(helloIdx);
      expect((t1.sent[helloIdx]!.d as any).epoch).toBe(session.epoch);
      expect((t1.sent[snapIdx]!.d as any).epoch).toBe(session.epoch);

      // Truncation / rotation of the same transcript file must rotate epoch and resend hello + snapshot
      const epoch1 = session.epoch;
      fs.appendFileSync(
        sess1File,
        JSON.stringify({
          type: "assistant",
          uuid: "a1",
          timestamp: "2026-01-01T00:00:02.000Z",
          message: { role: "assistant", content: [{ type: "text", text: "old reply long enough to make file bigger" }] },
        }) + "\n",
      );
      await session.pollTranscriptNow();

      // Now truncate sess1File to smaller content (triggers chunk.reset === true)
      fs.writeFileSync(
        sess1File,
        JSON.stringify({
          type: "user",
          uuid: "u-reset",
          timestamp: "2026-01-01T00:00:05.000Z",
          message: { role: "user", content: "after reset" },
        }) + "\n",
      );
      t1.sent.length = 0;
      await session.pollTranscriptNow();
      expect(session.epoch).not.toBe(epoch1);
      const resetTypes = t1.sent.map((e) => e.t);
      const resetHelloIdx = resetTypes.indexOf("agent.hello");
      const resetSnapIdx = resetTypes.indexOf("agent.snapshot");
      expect(resetHelloIdx).toBeGreaterThanOrEqual(0);
      expect(resetSnapIdx).toBeGreaterThan(resetHelloIdx);
      expect((t1.sent[resetSnapIdx]!.d as any).epoch).toBe(session.epoch);
      expect((t1.sent[resetSnapIdx]!.d as any).entries).toHaveLength(1);

      // Disconnect, queue an old-epoch event, then switch transcript file while disconnected
      const epoch2 = session.epoch;
      const queueOf = () => (session.conn as unknown as { queue: unknown[] }).queue;
      t1.disconnect();
      session.conn.send("agent.event", { epoch: epoch2, seq: 99, e: { type: "agent_start" } });
      expect(queueOf().length).toBeGreaterThan(0);

      fs.writeFileSync(
        sess2File,
        JSON.stringify({
          type: "user",
          uuid: "u2",
          timestamp: "2026-01-01T00:01:00.000Z",
          message: { role: "user", content: "switched session" },
        }) + "\n",
      );
      session.updateFromHerdr({
        agent: "claude",
        sessionId: "claude-sess-2",
        status: "working",
        cwd,
        paneId: "w1:p1",
        tabId: null,
        workspaceId: null,
        title: null,
        stateChangeSeq: 2,
      });

      expect(session.epoch).not.toBe(epoch2);
      expect(session.conn.needsSnapshot).toBe(true);
      // Old-epoch queued events must be dropped (no epoch2 events left in queue)
      const oldEpochQueued = queueOf().filter(
        (item: any) => item?.env?.t === "agent.event" && item?.env?.d?.epoch === epoch2,
      );
      expect(oldEpochQueued).toEqual([]);
    } finally {
      session.stop();
    }
  });

  it("deduplicates discoveredEntries by key per poll keeping root/highest-priority pane", async () => {
    const dir = makeTmp("rp-s11-dedupe-");
    const home = makeTmp("rp-s11-dedupe-home-");
    const rootConv = "11111111-1111-4111-8111-111111111111";
    const childConv = "22222222-2222-4222-8222-222222222222";
    const rootLogs = path.join(home, ".gemini", "antigravity-cli", "brain", rootConv, ".system_generated", "logs");
    const childLogs = path.join(home, ".gemini", "antigravity-cli", "brain", childConv, ".system_generated", "logs");
    fs.mkdirSync(rootLogs, { recursive: true });
    fs.mkdirSync(childLogs, { recursive: true });
    // Register root transcript + child SYSTEM_MESSAGE pointing to parent rootConv so resolveAgyRootConversationId maps childConv -> rootConv
    fs.writeFileSync(
      path.join(rootLogs, "transcript.jsonl"),
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "root task" }) + "\n",
    );
    fs.writeFileSync(
      path.join(childLogs, "transcript.jsonl"),
      JSON.stringify({
        step_index: 0,
        type: "SYSTEM_MESSAGE",
        content: `[Message] timestamp=2026-01-01T00:00:00Z sender=${rootConv} content=do child work`,
      }) + "\n",
    );

    const agents: HerdrDiscoveredAgent[] = [
      {
        agent: "agy",
        sessionId: childConv,
        status: "waiting_input",
        cwd: dir,
        paneId: "w1:p-child",
        tabId: null,
        workspaceId: "w1",
        title: null,
        stateChangeSeq: 10,
      },
      {
        agent: "agy",
        sessionId: rootConv,
        status: "working",
        cwd: dir,
        paneId: "w1:p-root",
        tabId: null,
        workspaceId: "w1",
        title: null,
        stateChangeSeq: 5,
      },
      {
        agent: "claude",
        sessionId: "same-claude",
        status: "idle",
        cwd: dir,
        paneId: "w1:p-low",
        tabId: null,
        workspaceId: "w1",
        title: null,
        stateChangeSeq: 1,
      },
      {
        agent: "claude",
        sessionId: "same-claude",
        status: "working",
        cwd: dir,
        paneId: "w1:p-high",
        tabId: null,
        workspaceId: "w1",
        title: null,
        stateChangeSeq: 2,
      },
    ];

    const adapter: MultiplexerAdapter = {
      name: "herdr",
      session: null,
      listAgents: async () => ({ ok: true, agents }),
      deliverPrompt: async () => ({ ok: true }),
      sendText: async () => true,
      sendKeys: async () => true,
      capturePane: async () => "",
      closePane: async () => true,
    };

    const bridge = new HerdrAgentBridge({
      relayUrl: "https://relay.example.com",
      machineId: "m1",
      token: "tok",
      cfg: makeCfg(),
      herdrSession: null,
      adapters: [adapter],
      homeDir: home,
      socketPath: makeTestSocketPath(dir, "gate.sock"),
      stateFile: null,
      sealer: null,
      connectionFactory: (opts) =>
        new Connection({
          ...opts,
          transportFactory: (name, handlers) => new FakeTransport(name, handlers),
        }),
    });

    try {
      await bridge.poll();
      const active = bridge.getActiveSessions();
      expect(active).toHaveLength(2);
      const agySess = active.find((s) => s.discoveredInfo.agent === "agy")!;
      const claudeSess = active.find((s) => s.discoveredInfo.agent === "claude")!;
      expect(agySess.paneId).toBe("w1:p-root");
      expect(claudeSess.paneId).toBe("w1:p-high");
      expect(active.map((s) => s.discoveredInfo.orderIndex).sort()).toEqual([1, 2]);
    } finally {
      bridge.stop();
    }
  });

  it("rejects slash command with herdr_unavailable when sendKeys(['Enter']) returns false", async () => {
    const dir = makeTmp("rp-s11-enter-fail-");
    let transport!: FakeTransport;
    const adapter: MultiplexerAdapter = {
      name: "herdr",
      session: null,
      listAgents: async () => ({ ok: true, agents: [] }),
      deliverPrompt: async () => ({ ok: true }),
      sendText: async () => true,
      sendKeys: async () => false,
      capturePane: async () => null,
      closePane: async () => true,
    };
    const session = new BridgedAgentSession(
      {
        agent: "opencode",
        sessionId: "sess-enter-fail",
        status: "idle",
        cwd: dir,
        paneId: "w1:p1",
        tabId: null,
        workspaceId: null,
        title: null,
        stateChangeSeq: 1,
      },
      {
        relayUrl: "https://relay.example.com",
        machineId: "m1",
        token: "tok",
        cfg: makeCfg(),
        herdrSession: null,
        runner: makeRunner().run,
        adapter,
        sealer: null,
        connectionFactory: (opts) =>
          new Connection({
            ...opts,
            transportFactory: (name, handlers) => {
              transport = new FakeTransport(name, handlers);
              return transport;
            },
          }),
      },
    );

    try {
      transport.open();
      transport.receive(envelope("agent.welcome", { agentId: session.agentId, lastSeq: 0 }));
      await flushAsync();
      transport.sent.length = 0;

      transport.receive(
        envelope("user.message", {
          clientMsgId: "cmd-1",
          text: "/status",
          asCommand: true,
        }),
      );
      await flushAsync();

      const ack = transport.sent.find((e) => e.t === "user.message.ack");
      expect(ack).toBeDefined();
      expect(ack!.d).toMatchObject({
        clientMsgId: "cmd-1",
        disposition: "rejected",
        error: "herdr_unavailable",
      });
    } finally {
      session.stop();
    }
  });

  it("tracks OSC 9;4 progress separately from adapter progress and updates/clears even on ANSI-only captures", async () => {
    const dir = makeTmp("rp-s11-osc94-");
    let transport!: FakeTransport;
    const captures = [
      "\x1b]9;4;1;35\x07", // ANSI-only capture (empty after stripAnsi)
      "\x1b]9;4;1;80\x07Building project",
      "\x1b]9;4;0\x07", // ANSI-only clear
    ];
    let captureIdx = 0;
    const adapter: MultiplexerAdapter = {
      name: "herdr",
      session: null,
      listAgents: async () => ({ ok: true, agents: [] }),
      deliverPrompt: async () => ({ ok: true }),
      sendText: async () => true,
      sendKeys: async () => true,
      capturePane: async () => captures[captureIdx++] ?? null,
      closePane: async () => true,
    };

    const session = new BridgedAgentSession(
      {
        agent: "opencode",
        sessionId: "sess-osc94",
        status: "working",
        cwd: dir,
        paneId: "w1:p1",
        tabId: null,
        workspaceId: null,
        title: null,
        stateChangeSeq: 1,
      },
      {
        relayUrl: "https://relay.example.com",
        machineId: "m1",
        token: "tok",
        cfg: makeCfg(),
        herdrSession: null,
        runner: makeRunner().run,
        adapter,
        sealer: null,
        activePollIntervalMs: 60_000,
        idlePollIntervalMs: 60_000,
        connectionFactory: (opts) =>
          new Connection({
            ...opts,
            transportFactory: (name, handlers) => {
              transport = new FakeTransport(name, handlers);
              return transport;
            },
          }),
      },
    );

    try {
      transport.open();
      transport.receive(envelope("agent.welcome", { agentId: session.agentId, lastSeq: 0 }));
      await flushAsync();
      transport.sent.length = 0;

      await session.pollTranscriptNow();
      expect(transport.sent.filter((e) => e.t === "agent.statuses").pop()?.d).toEqual({
        items: { "rp:progress": "35" },
      });

      await session.pollTranscriptNow();
      expect(transport.sent.filter((e) => e.t === "agent.statuses").pop()?.d).toEqual({
        items: { "rp:progress": "80" },
      });

      // Adapter progress takes precedence over OSC 9;4 without overwriting OSC 9;4
      session.updateFromHerdr({
        agent: "opencode",
        sessionId: "sess-osc94",
        status: "working",
        cwd: dir,
        paneId: "w1:p1",
        tabId: null,
        workspaceId: null,
        title: null,
        stateChangeSeq: 2,
        progress: 55,
      });
      expect(transport.sent.filter((e) => e.t === "agent.statuses").pop()?.d).toEqual({
        items: { "rp:progress": "55" },
      });

      // Removing adapter progress falls back to OSC 9;4 (still 80)
      session.updateFromHerdr({
        agent: "opencode",
        sessionId: "sess-osc94",
        status: "working",
        cwd: dir,
        paneId: "w1:p1",
        tabId: null,
        workspaceId: null,
        title: null,
        stateChangeSeq: 3,
        progress: null,
      });
      expect(transport.sent.filter((e) => e.t === "agent.statuses").pop()?.d).toEqual({
        items: { "rp:progress": "80" },
      });

      // ANSI-only clear sequence resets OSC 9;4 progress
      await session.pollTranscriptNow();
      expect(transport.sent.filter((e) => e.t === "agent.statuses").pop()?.d).toEqual({
        items: {},
      });
    } finally {
      session.stop();
    }
  });

  it("ClaudeTranscriptReader: off:<byteStart> missing-uuid parity, consumeReset, 64-key tool cap, and subagentObservedAt eviction", () => {
    const dir = makeTmp("rp-s11-claude-");
    const file = path.join(dir, "session.jsonl");
    const line1 = JSON.stringify({
      type: "user",
      timestamp: "2026-01-01T00:00:01.000Z",
      message: { role: "user", content: "hello without uuid" },
    });
    const line2 = JSON.stringify({
      type: "assistant",
      timestamp: "2026-01-01T00:00:02.000Z",
      message: { role: "assistant", content: [{ type: "text", text: "reply without uuid" }] },
    });
    fs.writeFileSync(file, `${line1}\n${line2}\n`);
    const line2Offset = Buffer.byteLength(`${line1}\n`, "utf8");

    const reader = new ClaudeTranscriptReader(file);
    const snap = reader.readSnapshot();
    expect(snap.entries.map((e) => e.eid)).toEqual(["claude:off:0", `claude:off:${line2Offset}`]);
    expect(reader.consumeReset()).toBe(false);

    // Matches earlier-history.ts EIDs
    const earlier = readEarlierTranscriptPage({
      transcriptPath: file,
      format: "claude",
      beforeCursor: `off:${Buffer.byteLength(`${line1}\n${line2}\n`, "utf8")}`,
      redact: false,
    });
    expect(earlier.entries.map((e) => e.eid)).toEqual(["claude:off:0", `claude:off:${line2Offset}`]);

    // Truncation triggers consumeReset() once
    fs.writeFileSync(file, `${line1}\n`);
    reader.pollNewEvents();
    expect(reader.consumeReset()).toBe(true);
    expect(reader.consumeReset()).toBe(false);

    // normalizeClaudeToolUse caps Object.entries(input) iteration to 64 keys
    const hugeInput: Record<string, string> = {};
    for (let i = 0; i < 150; i++) hugeInput[`k${i}`] = `v${i}`;
    const norm = normalizeClaudeToolUse("tc-1", "CustomMcpTool", hugeInput);
    expect(Object.keys(norm.args).length).toBeLessThanOrEqual(64);

    // setSubagent eviction cleans subagentObservedAt as well
    const subFile = path.join(dir, "subs.jsonl");
    const lines: string[] = [];
    for (let i = 0; i < 110; i++) {
      lines.push(
        JSON.stringify({
          type: "assistant",
          uuid: `sub-${i}`,
          timestamp: new Date(1700000000000 + i * 1000).toISOString(),
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: `task-${i}`,
                name: "Task",
                input: { subagent_type: "research", description: `Task ${i}`, prompt: "work" },
              },
            ],
          },
        }),
      );
    }
    fs.writeFileSync(subFile, lines.join("\n") + "\n");
    const subReader = new ClaudeTranscriptReader(subFile);
    subReader.pollNewEvents();
    const observedMap = (subReader as unknown as { subagentObservedAt: Map<string, number> }).subagentObservedAt;
    expect(subReader.getSubagents()).toHaveLength(100);
    expect(observedMap.size).toBe(100);
    expect(observedMap.has("task-0")).toBe(false);
  });

  it("CodexTranscriptReader: consumeReset, safeDurationMs without pending start, and rejects ms <= 0", () => {
    const dir = makeTmp("rp-s11-codex-");
    const file = path.join(dir, "rollout-1.jsonl");
    const lines = [
      JSON.stringify({
        timestamp: 0,
        type: "event_msg",
        payload: { type: "user_message", message: "zero ts" },
      }),
      JSON.stringify({
        timestamp: -5000,
        type: "event_msg",
        payload: { type: "agent_message", message: "negative ts" },
      }),
      JSON.stringify({
        timestamp: "2026-01-01T00:00:10.000Z",
        type: "response_item",
        payload: { type: "function_call_output", call_id: "orphan-call", name: "bash", output: "ok" },
      }),
    ];
    fs.writeFileSync(file, lines.join("\n") + "\n");

    const reader = new CodexTranscriptReader(file);
    const events = reader.pollNewEvents();
    const snap = reader.readSnapshot();
    expect(snap.entries[0]!.at).toBeGreaterThan(1_000_000_000_000);
    expect(snap.entries[1]!.at).toBeGreaterThan(snap.entries[0]!.at);

    const endEv = events.find((e) => e.type === "tool_execution_end" && e.toolCallId === "orphan-call");
    expect(endEv).toBeDefined();
    expect("durationMs" in endEv!).toBe(false);
    expect(reader.consumeReset()).toBe(false);

    // Truncate file to trigger reset
    fs.writeFileSync(file, lines[0]! + "\n");
    reader.pollNewEvents();
    expect(reader.consumeReset()).toBe(true);
    expect(reader.consumeReset()).toBe(false);
  });

  it("earlier-history: O_NOFOLLOW/symlink rejection, net backward progress on long lines, scan-budget continuation, and bounded single entry", () => {
    const dir = makeTmp("rp-s11-earlier-");

    // 1. Symlink rejected
    const realFile = path.join(dir, "real.jsonl");
    const linkFile = path.join(dir, "link.jsonl");
    fs.writeFileSync(
      realFile,
      JSON.stringify({
        type: "user",
        uuid: "u1",
        timestamp: "2026-01-01T00:00:01.000Z",
        message: { role: "user", content: "hi" },
      }) + "\n",
    );
    fs.symlinkSync(realFile, linkFile);
    expect(
      readEarlierTranscriptPage({ transcriptPath: linkFile, format: "claude", beforeCursor: "off:100", redact: false }),
    ).toEqual({ entries: [], historyBefore: null, hasMore: false });
    expect(
      findTranscriptOffsetBeforeTail({ transcriptPath: linkFile, format: "claude", tailCount: 1, redact: false }),
    ).toBeNull();

    // 2. Oversized single entry with escapable characters is still returned bounded (never dropped)
    const bigEntryFile = path.join(dir, "big-entry.jsonl");
    const bigText = '\\"'.repeat(2000);
    const bigLine = JSON.stringify({
      type: "user",
      uuid: "big-1",
      timestamp: "2026-01-01T00:00:01.000Z",
      message: { role: "user", content: bigText },
    });
    fs.writeFileSync(bigEntryFile, bigLine + "\n");
    const bigPage = readEarlierTranscriptPage({
      transcriptPath: bigEntryFile,
      format: "claude",
      beforeCursor: `off:${Buffer.byteLength(bigLine + "\n", "utf8")}`,
      maxBytes: 2048,
      redact: false,
    });
    expect(bigPage.entries).toHaveLength(1);
    expect(Buffer.byteLength(JSON.stringify(bigPage.entries), "utf8")).toBeLessThanOrEqual(2048);

    // 3. Long line (> 256 KiB) window doubling does NOT re-read overlapping bytes
    const longLineFile = path.join(dir, "long-line.jsonl");
    const longLine = JSON.stringify({
      type: "user",
      uuid: "long-1",
      timestamp: "2026-01-01T00:00:01.000Z",
      message: { role: "user", content: "x".repeat(320 * 1024) },
    });
    const smallLine = JSON.stringify({
      type: "user",
      uuid: "small-2",
      timestamp: "2026-01-01T00:00:02.000Z",
      message: { role: "user", content: "tail" },
    });
    const longFileContent = `${longLine}\n${smallLine}\n`;
    fs.writeFileSync(longLineFile, longFileContent);
    const totalLongBytes = Buffer.byteLength(longFileContent, "utf8");
    const readSpy = vi.spyOn(fs, "readSync");
    const longPage = readEarlierTranscriptPage({
      transcriptPath: longLineFile,
      format: "claude",
      beforeCursor: `off:${Buffer.byteLength(`${longLine}\n`, "utf8")}`,
      redact: false,
    });
    expect(longPage.entries).toHaveLength(1);
    const totalBytesReadFromOs = readSpy.mock.results.reduce((acc, r) => acc + (typeof r.value === "number" ? r.value : 0), 0);
    expect(totalBytesReadFromOs).toBeLessThanOrEqual(totalLongBytes);
    readSpy.mockRestore();

    // 4. Scan-budget exhaustion (> 8 MiB of ignored progress lines) returns resumable off:<endOffset> cursor
    const noisyFile = path.join(dir, "noisy.jsonl");
    const firstValid =
      JSON.stringify({
        type: "user",
        uuid: "ancient-1",
        timestamp: "2026-01-01T00:00:01.000Z",
        message: { role: "user", content: "real old message" },
      }) + "\n";
    const noiseLine = JSON.stringify({ type: "progress", data: "n".repeat(4000) }) + "\n";
    const noiseCount = Math.ceil((9 * 1024 * 1024) / Buffer.byteLength(noiseLine, "utf8"));
    const fd = fs.openSync(noisyFile, "w");
    try {
      fs.writeSync(fd, firstValid);
      const batch = noiseLine.repeat(100);
      for (let i = 0; i < noiseCount; i += 100) {
        fs.writeSync(fd, i + 100 <= noiseCount ? batch : noiseLine.repeat(noiseCount - i));
      }
    } finally {
      fs.closeSync(fd);
    }
    const noisySize = fs.statSync(noisyFile).size;
    const page1 = readEarlierTranscriptPage({
      transcriptPath: noisyFile,
      format: "claude",
      beforeCursor: `off:${noisySize}`,
      redact: false,
    });
    expect(page1.entries).toEqual([]);
    expect(page1.hasMore).toBe(true);
    expect(page1.historyBefore).toMatch(/^off:\d+$/);

    const page2 = readEarlierTranscriptPage({
      transcriptPath: noisyFile,
      format: "claude",
      beforeCursor: page1.historyBefore!,
      redact: false,
    });
    expect(page2.entries).toHaveLength(1);
    expect(page2.entries[0]!.eid).toBe("claude:ancient-1");
    expect(page2.hasMore).toBe(false);
  });

  it("buildBoundedTranscriptSnapshot bounds an oversized newest single entry instead of exceeding maxBytes or dropping it", () => {
    const entries: SnapshotEntry[] = [
      {
        eid: "e1",
        kind: "user",
        at: 1000,
        msg: { role: "user", content: [{ type: "text", text: "older" }] },
      },
      {
        eid: "e2",
        kind: "assistant",
        at: 2000,
        msg: { role: "assistant", content: [{ type: "text", text: "A".repeat(20_000) }] },
      },
    ];
    const snap = buildBoundedTranscriptSnapshot(entries, 50, 1024);
    expect(snap.entries).toHaveLength(1);
    expect(snap.entries[0]!.eid).toBe("e2");
    expect(snap.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(snap.entries[0]!), "utf8") + 2).toBeLessThanOrEqual(1024);
  });
});

describe("S12: Claude Hooks, Gate Server & Backends Security", () => {
  it("claude-hooks: defers non-Bash tools with 'ask' and installClaudeHooks handles ENOENT/empty/whitespace without existsSync TOCTOU", async () => {
    const cfg = makeCfg();
    for (const toolName of ["Read", "Write", "Edit", "mcp__github__create_issue"]) {
      const res = await runClaudeHook(
        cfg,
        JSON.stringify({ session_id: "c1", tool_name: toolName, tool_input: { file_path: "/tmp/a" } }),
        "/nonexistent/rp-gate.sock",
      );
      expect(res.hookSpecificOutput.permissionDecision).toBe("ask");
    }

    const home = makeTmp("rp-s12-claude-hooks-");
    const settingsFile = path.join(home, ".claude", "settings.json");

    // Missing file (ENOENT) succeeds cleanly
    installClaudeHooks("/usr/bin/node", "/opt/rp/main.js", home, "linux");
    expect(JSON.parse(fs.readFileSync(settingsFile, "utf8")).hooks.PreToolUse).toHaveLength(1);

    // Empty and whitespace-only files are treated as {}
    fs.writeFileSync(settingsFile, "");
    installClaudeHooks("/usr/bin/node", "/opt/rp/main.js", home, "linux");
    expect(JSON.parse(fs.readFileSync(settingsFile, "utf8")).hooks.PreToolUse).toHaveLength(1);

    fs.writeFileSync(settingsFile, "   \n\t  ");
    installClaudeHooks("/usr/bin/node", "/opt/rp/main.js", home, "linux");
    expect(JSON.parse(fs.readFileSync(settingsFile, "utf8")).hooks.PreToolUse).toHaveLength(1);

    // Malformed JSON still throws without clobbering
    fs.writeFileSync(settingsFile, "{broken");
    expect(() => installClaudeHooks("/usr/bin/node", "/opt/rp/main.js", home, "linux")).toThrow();
    expect(fs.readFileSync(settingsFile, "utf8")).toBe("{broken");
  });

  it("backends/windows: tracks ConsoleBackend PID, kills via taskkill, rejects unkillable external CLI on wt, and safely wraps .cmd/.bat shims", async () => {
    const f = makeRunner({
      "taskkill /T /F /PID 4242": () => ({ code: 0 }),
      "taskkill /T /F /PID 9999": () => ({ code: 128, stderr: "ERROR: The process \"9999\" not found." }),
      "wt.exe": () => ({ code: 0 }),
    });

    const spawnedCalls: Array<{ cmd: string; args: string[]; opts: any }> = [];
    const con = new ConsoleBackend({ run: f.run, platform: "win32", herdrSession: null }, async (cmd, args, opts) => {
      spawnedCalls.push({ cmd, args, opts });
      return 4242;
    });

    // External CLI with .cmd shim wraps safely via cmd.exe /d /s /c and tracks PID
    const rec = await con.spawn({
      cwd: "C:\\work\\app",
      name: "claude",
      launcherCommand: "C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd --model sonnet",
      spawnId: "SPAWNID12345",
    });
    expect(rec.pid).toBe(4242);
    expect(rec.externalCli).toBe(true);
    expect(spawnedCalls[0]!.cmd).toBe("cmd.exe");
    expect(spawnedCalls[0]!.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    expect(spawnedCalls[0]!.args[3]).toContain("claude.cmd");
    expect(spawnedCalls[0]!.args[3]).not.toContain("--rp-spawn-id");
    expect(spawnedCalls[0]!.opts.windowsVerbatimArguments).toBe(true);

    // Killing tracked PID calls taskkill /T /F /PID 4242
    await con.kill(rec);
    expect(f.calls.some((c) => c.cmd === "taskkill" && c.args.join(" ") === "/T /F /PID 4242")).toBe(true);

    // Already-exited PID is idempotent
    await expect(con.kill({ ...rec, pid: 9999 })).resolves.toBeUndefined();

    // External CLI without tracked PID throws explicit unsupported error
    await expect(con.kill({ ...rec, pid: undefined })).rejects.toThrow(HostError);

    // WindowsTerminalBackend marks externalCli and rejects kill explicitly instead of silently succeeding
    const wt = new WindowsTerminalBackend({ run: f.run, platform: "win32", herdrSession: null });
    const wtRec = await wt.spawn({
      cwd: "C:\\work\\app",
      name: "claude",
      launcherCommand: "claude --continue",
      spawnId: "SPAWNID12345",
    });
    expect(wtRec.externalCli).toBe(true);
    await expect(wt.kill(wtRec)).rejects.toThrow(HostError);
  });

  it("backends/tmux: passes argv directly after '--' using launcherArgs without shell string execution", async () => {
    const f = makeRunner({ "tmux new-session": () => ({ code: 0 }) });
    const tmux = new TmuxBackend({ run: f.run, platform: "linux", herdrSession: null });
    const rec = await tmux.spawn({
      cwd: "/repo",
      name: "agy",
      launcherCommand: "agy --add-dir '/repo/dir with spaces'",
      launcherArgs: ["agy", "--add-dir", "/repo/dir with spaces; touch /tmp/pwn"],
      spawnId: "01JABCDEFGHJKMNPQRSTVWXYZ0",
    });
    expect(f.calls[0]).toEqual({
      cmd: "tmux",
      args: [
        "new-session",
        "-d",
        "-s",
        rec.tmuxSession!,
        "-c",
        "/repo",
        "-e",
        "RP_SPAWN_ID=01JABCDEFGHJKMNPQRSTVWXYZ0",
        "--",
        "agy",
        "--add-dir",
        "/repo/dir with spaces; touch /tmp/pwn",
      ],
    });
  });

  it("backends/rex: strips leading '-' in rexSessionLabel and adds '--' before sessionId in kill", async () => {
    expect(rexSessionLabel("--danger", "01JABCDEFGHJKMNPQRSTVWXYZ0")).toBe("danger-xyz0");
    expect(rexSessionLabel("---", "01JABCDEFGHJKMNPQRSTVWXYZ0")).toBe("rp-xyz0");

    const f = makeRunner({ "rex kill": () => ({ code: 0 }) });
    const rex = new RexBackend({ run: f.run, platform: "linux", herdrSession: null });
    await rex.kill({
      spawnId: "S1",
      backend: "rex",
      herdr: null,
      tmuxSession: null,
      rex: { sessionId: "-bad-session", blockId: "b1" },
      createdAt: 1,
    });
    expect(f.calls[0]).toEqual({ cmd: "rex", args: ["kill", "--", "-bad-session"] });
  });

  it("backends/herdr: idempotent kill on not_found/pane_not_found/workspace_not_found and layout() throws on non-zero exit", async () => {
    for (const errPayload of [
      JSON.stringify({ error: { code: "pane_not_found", message: "missing" } }),
      JSON.stringify({ error: { code: "workspace_not_found", message: "missing" } }),
      JSON.stringify({ error: { code: "not_found", message: "missing" } }),
    ]) {
      const f = makeRunner({ "herdr": () => ({ code: 1, stderr: errPayload }) });
      const b = new HerdrBackend({ run: f.run, platform: "linux", herdrSession: null });
      await expect(
        b.kill({
          spawnId: "s1",
          backend: "herdr",
          herdr: { workspaceId: "w1", tabId: "t1", paneId: "p1", ownsWorkspace: false },
          tmuxSession: null,
          createdAt: 1,
        }),
      ).resolves.toBeUndefined();
    }

    const fErr = makeRunner({ "herdr": () => ({ code: 1, stderr: "permission denied" }) });
    const bErr = new HerdrBackend({ run: fErr.run, platform: "linux", herdrSession: null });
    await expect(
      bErr.kill({
        spawnId: "s1",
        backend: "herdr",
        herdr: { workspaceId: "w1", tabId: "t1", paneId: "p1", ownsWorkspace: false },
        tmuxSession: null,
        createdAt: 1,
      }),
    ).rejects.toThrow(HostError);

    const fLayoutFail = makeRunner({
      "herdr workspace list": () => ({ code: 1, stderr: "server down" }),
      "herdr tab list": () => ({ code: 0, stdout: "{}" }),
    });
    const bLayout = new HerdrBackend({ run: fLayoutFail.run, platform: "linux", herdrSession: null });
    await expect(bLayout.layout()).rejects.toThrow(HostError);
  });

  it("HerdrAdapter validates paneId and adds '--' in sendKeys", async () => {
    const f = makeRunner();
    const adapter = new HerdrAdapter({ runner: f.run, herdrSession: null });

    expect(await adapter.deliverPrompt("", "hi")).toMatchObject({ ok: false });
    expect(await adapter.deliverPrompt("-evil", "hi")).toMatchObject({ ok: false });
    expect(await adapter.sendText("-evil", "hi")).toBe(false);
    expect(await adapter.sendKeys("-evil", ["Enter"])).toBe(false);
    expect(await adapter.capturePane("-evil")).toBeNull();
    expect(await adapter.closePane("-evil")).toBe(false);
    expect(f.calls).toHaveLength(0);

    expect(await adapter.sendKeys("w1:p1", ["-x", "Enter"])).toBe(true);
    expect(f.calls[0]).toEqual({ cmd: "herdr", args: ["pane", "send-keys", "w1:p1", "--", "-x", "Enter"] });
  });

  it("RexAdapter adds '--' in sendKeys, uses StringDecoder for split UTF-8, and discards oversized lines cleanly", async () => {
    const f = makeRunner({ "rex send-key": () => ({ code: 0 }) });
    const stdout = new PassThrough();
    const fakeChild = Object.assign(new EventEmitter(), {
      stdout,
      pid: 12345,
      kill: () => true,
    }) as RexEventsChild;

    const adapter = new RexAdapter({
      runner: f.run,
      spawnEvents: () => fakeChild,
    });

    expect(await adapter.sendKeys("block:b1", ["-x", "Enter"])).toBe(true);
    expect(f.calls[0]).toEqual({ cmd: "rex", args: ["send-key", "-b", "block:b1", "--", "-x", "enter"] });

    let changes = 0;
    const unsub = adapter.subscribe(() => {
      changes++;
    });

    try {
      // Split a multi-byte UTF-8 character ("🚀" = f0 9f 9a 80) across two chunks inside a valid event
      const fullEvent = Buffer.from(JSON.stringify({ type: "title_changed", title: "deploy 🚀 now" }) + "\n", "utf8");
      const emojiIdx = fullEvent.indexOf(0xf0);
      stdout.write(fullEvent.subarray(0, emojiIdx + 2));
      stdout.write(fullEvent.subarray(emojiIdx + 2));
      expect(changes).toBe(1);

      // Send an oversized (> 64 KiB) line split across chunks; neither the oversized line nor its trailing half may trigger onChange
      const hugePrefix = '{"type":"irrelevant","pad":"' + "a".repeat(70 * 1024);
      const hugeSuffix = '","tail":"block_created"}\n';
      stdout.write(Buffer.from(hugePrefix, "utf8"));
      stdout.write(Buffer.from(hugeSuffix, "utf8"));
      expect(changes).toBe(1);

      // Subsequent normal event after the discarded oversized line MUST still be delivered
      stdout.write(Buffer.from(JSON.stringify({ type: "block_created" }) + "\n", "utf8"));
      expect(changes).toBe(2);
    } finally {
      unsub();
    }
  });

  it("herdr-discovery ranks 'error' above 'done'/'idle' and aligns CONV_RE", () => {
    expect(herdrPriorityStatusRank({ status: "waiting_input" })).toBeGreaterThan(herdrPriorityStatusRank({ status: "working" }));
    expect(herdrPriorityStatusRank({ status: "working" })).toBeGreaterThan(herdrPriorityStatusRank({ status: "error" }));
    expect(herdrPriorityStatusRank({ status: "error" })).toBeGreaterThan(herdrPriorityStatusRank({ status: "done" }));
    expect(herdrPriorityStatusRank({ status: "error" })).toBeGreaterThan(herdrPriorityStatusRank({ status: "idle" }));

    const parsed = parseHerdrAgentList(
      JSON.stringify({
        result: {
          agents: [
            { agent: "agy", pane_id: "w1:p1", terminal_title: "agy --conversation=conv_abc_12345", cwd: "/tmp" },
            { agent: "agy", pane_id: "w1:p2", terminal_title: "agy --conversation conv-xyz-98765", cwd: "/tmp" },
          ],
        },
      }),
    );
    expect(parsed.map((a) => a.sessionId)).toEqual(["conv_abc_12345", "conv-xyz-98765"]);
  });

  it("gate-server & herdr-bridge: stopped guard, agent match on paneId fallback, valid cwd, isSocket unlink check, on('end'), and UTF-8 byte cap", async () => {
    const dir = makeTmp("rp-s12-gate-");
    const token = "secret-gate-token";

    // 1. Refuse to unlink a non-socket regular file on EADDRINUSE
    const fakeSockFile = path.join(dir, "not-a-socket.sock");
    fs.writeFileSync(fakeSockFile, "important-user-data");
    const logs: string[] = [];
    const badServer = new AgyGateServer({
      sockPath: fakeSockFile,
      token,
      onRequest: async () => ({ decision: "allow" }),
      onLog: (m) => logs.push(m),
    });
    badServer.start();
    await new Promise((r) => setTimeout(r, 80));
    badServer.stop();
    expect(fs.existsSync(fakeSockFile)).toBe(true);
    expect(fs.readFileSync(fakeSockFile, "utf8")).toBe("important-user-data");

    // 2. socket.on("end") handles request without trailing newline, and UTF-8 byte cap rejects oversized multi-byte line
    const sockPath = makeTestSocketPath(dir, "live.sock");
    const server = new AgyGateServer({
      sockPath,
      token,
      onRequest: async () => ({ decision: "allow" }),
    });
    server.start();
    await new Promise((r) => setTimeout(r, 50));

    try {
      // Send authenticated request WITHOUT trailing newline and half-close via end()
      const nonce = "nonce-end-1";
      const sig = signGatePayload(token, ["req", "conv-1234", "w1:p1", "echo hi", nonce, "agy"]);
      const resp = await new Promise<string>((resolve, reject) => {
        const client = net.createConnection(sockPath);
        client.setEncoding("utf8");
        let out = "";
        client.on("connect", () => {
          client.end(
            JSON.stringify({
              conversationId: "conv-1234",
              paneId: "w1:p1",
              command: "echo hi",
              agent: "agy",
              nonce,
              sig,
            }),
          );
        });
        client.on("data", (d) => {
          out += d;
        });
        client.on("end", () => resolve(out));
        client.on("error", reject);
      });
      expect(JSON.parse(resp.trim()).decision).toBe("allow");

      // Multi-byte UTF-8 payload where .length <= GATE_MAX_LINE_BYTES but Buffer.byteLength > GATE_MAX_LINE_BYTES
      // "€" is 1 UTF-16 code unit, 3 UTF-8 bytes
      const euroCount = Math.floor(GATE_MAX_LINE_BYTES / 2); // UTF-16 length ~32 KiB, UTF-8 bytes ~96 KiB > 64 KiB
      const destroyedWithoutResponse = await new Promise<boolean>((resolve) => {
        const client = net.createConnection(sockPath);
        let receivedData = false;
        client.on("connect", () => {
          client.write("€".repeat(euroCount));
        });
        client.on("data", () => {
          receivedData = true;
        });
        client.on("close", () => resolve(!receivedData));
        client.on("error", () => resolve(!receivedData));
      });
      expect(destroyedWithoutResponse).toBe(true);
    } finally {
      server.stop();
    }

    // 3. HerdrAgentBridge: paneId fallback checks agent type, cwd validates existing non-NUL directory, stopped guard blocks creation
    const regularFile = path.join(dir, "not-a-dir.txt");
    fs.writeFileSync(regularFile, "file");

    const adapter: MultiplexerAdapter = {
      name: "herdr",
      session: null,
      listAgents: async () => ({
        ok: true,
        agents: [
          {
            agent: "agy",
            sessionId: "agy-conv-1",
            status: "working",
            cwd: dir,
            paneId: "w1:shared-pane",
            tabId: null,
            workspaceId: "w1",
            title: null,
            stateChangeSeq: 1,
          },
        ],
      }),
      deliverPrompt: async () => ({ ok: true }),
      sendText: async () => true,
      sendKeys: async () => true,
      capturePane: async () => null,
      closePane: async () => true,
    };

    const bridge = new HerdrAgentBridge({
      relayUrl: "https://relay.example.com",
      machineId: "m1",
      token,
      cfg: makeCfg({ gate: { ...DEFAULT_CONFIG.gate, approverWaitMs: 20 } }),
      herdrSession: null,
      adapters: [adapter],
      socketPath: makeTestSocketPath(dir, "bridge-gate.sock"),
      stateFile: null,
      sealer: null,
      connectionFactory: (opts) =>
        new Connection({
          ...opts,
          transportFactory: (name, handlers) => new FakeTransport(name, handlers),
        }),
    });

    try {
      await bridge.poll();
      expect(bridge.getActiveSessions()).toHaveLength(1);

      const handleGate = (
        bridge as unknown as {
          handleGateApprovalRequest: (req: any, signal: AbortSignal) => Promise<{ decision: string }>;
        }
      ).handleGateApprovalRequest.bind(bridge);

      // Claude request on same paneId must NOT reuse the AGY session; must create a claude session with validated cwd
      const ac = new AbortController();
      await handleGate(
        {
          conversationId: "claude-conv-99",
          paneId: "w1:shared-pane",
          command: "rm -rf /tmp/demo",
          agent: "claude",
          workspacePaths: [`${dir}\0bad`, regularFile, path.join(dir, "does-not-exist")],
          nonce: "n1",
        },
        ac.signal,
      );
      const claudeSession = bridge.getActiveSessions().find((s) => s.discoveredInfo.agent === "claude");
      expect(claudeSession).toBeDefined();
      expect(claudeSession!.discoveredInfo.cwd).toBe(process.cwd());

      // Stopped bridge must immediately return ask without creating new sessions
      bridge.stop();
      const stoppedRes = await handleGate(
        {
          conversationId: "after-stop-conv",
          paneId: "w1:p99",
          command: "rm -rf /tmp/x",
          agent: "agy",
          nonce: "n2",
        },
        ac.signal,
      );
      expect(stoppedRes.decision).toBe("ask");
      expect(bridge.getActiveSessions()).toHaveLength(0);
    } finally {
      bridge.stop();
    }
  });

  it("S11+S12 verifier regressions: AgyTranscriptReader.consumeReset() on inode rotation, sendSnapshot(true) offline rotation, and rexSessionLabel '- -foo'", async () => {
    // 1. rexSessionLabel strips interspersed whitespace and dashes so output never starts with '-'
    expect(rexSessionLabel("- -foo", "spawn1234")).toBe("foo-1234");
    expect(rexSessionLabel("- --exec", "spawn1234")).toBe("exec-1234");
    expect(rexSessionLabel("  -  -  ", "spawn1234")).toBe("rp-1234");

    // 2. AgyTranscriptReader exposes consumeReset() when rotated to a new inode with size >= prevOffset
    const dir = makeTmp("rp-agy-reset-");
    const file = path.join(dir, "transcript.jsonl");
    const makeStep = (idx: number, text: string) =>
      JSON.stringify({
        step_index: idx,
        type: "CORTEX_STEP_TYPE_USER_INPUT",
        metadata: { createdAt: "2026-01-01T00:00:01.000Z" },
        userInput: { items: [{ text }] },
      }) + "\n";
    fs.writeFileSync(file, makeStep(0, "hello"));
    const agyReader = new AgyTranscriptReader(file, () => false);
    agyReader.readSnapshot();
    expect(agyReader.consumeReset()).toBe(false);

    // Replace with a new inode that is larger than the previous file
    const tmpRotated = path.join(dir, "transcript.jsonl.new");
    fs.writeFileSync(tmpRotated, makeStep(0, "rotated larger content that exceeds previous byte offset!!"));
    fs.renameSync(tmpRotated, file);
    agyReader.pollNewEvents();
    expect(agyReader.consumeReset()).toBe(true);
    expect(agyReader.consumeReset()).toBe(false);

    // 3. sendSnapshot(true) during onWelcome rotates epoch & sends agent.hello before agent.snapshot when transcript rotated offline
    const home = path.join(dir, "home");
    const cwd = path.join(dir, "repo");
    fs.mkdirSync(cwd, { recursive: true });
    const slug = cwd.replace(/[^A-Za-z0-9]/g, "-");
    const claudeProjectDir = path.join(home, ".claude", "projects", slug);
    fs.mkdirSync(claudeProjectDir, { recursive: true });
    const claudeFile = path.join(claudeProjectDir, "sess-offline-rot.jsonl");
    const cLine = (uuid: string, text: string) =>
      JSON.stringify({
        type: "user",
        uuid,
        timestamp: "2026-01-01T00:00:01.000Z",
        message: { role: "user", content: [{ type: "text", text }] },
      }) + "\n";
    fs.writeFileSync(claudeFile, cLine("u1", "first longer message before offline truncation"));

    const transports: FakeTransport[] = [];
    const session = new BridgedAgentSession(
      {
        agent: "claude",
        sessionId: "sess-offline-rot",
        status: "idle",
        cwd,
        paneId: "w1:p1",
        tabId: null,
        workspaceId: null,
        title: null,
        stateChangeSeq: 1,
      },
      {
        relayUrl: "http://127.0.0.1:1",
        machineId: "m1",
        token: "tok",
        cfg: makeCfg(),
        herdrSession: null,
        runner: makeRunner().run,
        homeDir: home,
        sealer: null,
        activePollIntervalMs: 60_000,
        idlePollIntervalMs: 60_000,
        connectionFactory: (opts) =>
          new Connection({
            ...opts,
            backoff: () => 10_000,
            transportFactory: (name, handlers) => {
              const t = new FakeTransport(name, handlers);
              transports.push(t);
              return t;
            },
          }),
      },
    );
    try {
      const t1 = transports[0]!;
      t1.open();
      t1.receive(envelope("agent.welcome", { agentId: session.agentId, lastSeq: 0 }));
      await flushAsync();
      await session.pollTranscriptNow();
      const initialEpoch = session.epoch;

      // Disconnect, truncate transcript offline to shorter content, then reconnect with welcome (lastSeq: null forces sendSnapshot(true))
      t1.disconnect();
      fs.writeFileSync(claudeFile, cLine("u2", "short"));
      session.conn.needsSnapshot = true;
      session.conn.reconnectNow();
      const t2 = transports.at(-1)!;
      t2.open();
      t2.sent.length = 0;
      t2.receive(envelope("agent.welcome", { agentId: session.agentId, lastSeq: null }));
      await flushAsync();

      expect(session.epoch).not.toBe(initialEpoch);
      const types = t2.sent.map((e) => e.t);
      const helloIdx = types.lastIndexOf("agent.hello");
      const snapIdx = types.lastIndexOf("agent.snapshot");
      expect(helloIdx).toBeGreaterThanOrEqual(0);
      expect(snapIdx).toBeGreaterThan(helloIdx);
      expect((t2.sent[snapIdx]!.d as { epoch: string }).epoch).toBe(session.epoch);
    } finally {
      session.stop();
    }
  });
});
