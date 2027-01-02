import { spawn as nodeSpawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { Connection, type Transport, type TransportHandlers, type TransportName } from "../src/extension/connection.ts";
import { envelope, type Envelope } from "../src/shared/protocol.ts";
import { DEFAULT_CONFIG } from "../src/extension/config.ts";
import { detectStaticEnv } from "../src/extension/environment.ts";
import type { Runner } from "../src/host/runner.ts";
import { HerdrAgentBridge } from "../src/host/herdr-bridge.ts";
import { serializeDevPortsSpec } from "../src/host/bridge/herdr-discovery.ts";
import { HerdrAdapter } from "../src/host/bridge/multiplexer.ts";
import { normalizeHostConfig } from "../src/host/config.ts";
import { HostManager } from "../src/host/manager.ts";
import {
  RexAdapter,
  detectRexAgentKind,
  mapRexKey,
  mapRexProgramStatus,
  parseRexPortsResponse,
  type RexEventsChild,
} from "../src/host/bridge/rex-adapter.ts";
import { Osc7501Emitter, formatOsc7501, shouldEmitOsc7501 } from "../src/extension/osc7501.ts";
import { validateEnvelope } from "./contract.ts";
import { waitUntil } from "./helpers.ts";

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
  deliver(env: Envelope): void {
    this.h.onMessage(env);
  }
  close(): void {
    this.isOpen = false;
  }
}

function fakeRun(handlers: Record<string, (args: string[]) => { code?: number; stdout?: string; stderr?: string }> = {}) {
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const run: Runner = async (cmd, args) => {
    calls.push({ cmd, args });
    const full = `${cmd} ${args.join(" ")}`;
    const key = Object.keys(handlers).find((k) => full.startsWith(k));
    const r = key ? handlers[key]!(args) : { code: 127, stderr: "not found" };
    return { code: r.code ?? 0, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
  return { run, calls };
}

describe("RexAdapter pure helpers", () => {
  it("maps OSC 7501 program_status records deterministically", () => {
    expect(mapRexProgramStatus([])).toEqual({ status: "idle", title: null, stateChangeSeq: 0, progress: null });
    expect(
      mapRexProgramStatus([
        { state: "working", app: "claude", msg: "Editing files", updated_at: "2026-11-27T09:10:51Z" },
      ]),
    ).toMatchObject({ status: "working", title: "Editing files" });
    expect(
      mapRexProgramStatus([
        { state: "working", app: "claude", updated_at: "2026-11-27T09:10:51Z" },
        { id: "tool", state: "blocked", kind: "permission", msg: "Allow rm?", updated_at: "2026-11-27T09:10:52Z" },
      ]),
    ).toMatchObject({ status: "waiting_input", title: "Allow rm?" });
    expect(
      mapRexProgramStatus([{ state: "done", app: "codex", title: "Tests green", updated_at: "2026-11-27T09:11:00Z" }]),
    ).toMatchObject({ status: "done", title: "Tests green" });
    expect(
      mapRexProgramStatus([{ state: "error", app: "claude", msg: "Build failed", updated_at: "2026-11-27T09:11:05Z" }]),
    ).toMatchObject({ status: "error", title: "Build failed" });
  });

  it("detects external coding agents and skips shells and pi", () => {
    expect(
      detectRexAgentKind({ foreground: { name: "claude", argv0: "claude", cwd: "/repo" } }, [], "shell"),
    ).toBe("claude");
    expect(
      detectRexAgentKind({ foreground: { name: "node", argv0: "node", cwd: "/repo" } }, [{ state: "working", effective_app: "codex" }], "shell"),
    ).toBe("codex");
    expect(
      detectRexAgentKind({ foreground: { name: "agy", argv0: "agy", cwd: "/repo" } }, [], "shell"),
    ).toBe("agy");
    expect(
      detectRexAgentKind({ foreground: { name: "cursor-agent", argv0: "cursor-agent", cwd: "/repo" } }, [], "shell"),
    ).toBe("cursor");
    expect(
      detectRexAgentKind({ foreground: { name: "cursor", argv0: "cursor", cwd: "/repo" } }, [], "shell"),
    ).toBe("cursor");
    expect(
      detectRexAgentKind({ foreground: { name: "node", argv0: "node", cwd: "/repo" } }, [{ state: "working", app: "cursor-agent" }], "shell"),
    ).toBe("cursor");
    expect(
      detectRexAgentKind({ foreground: { name: "pi", argv0: "pi", cwd: "/repo" } }, [], "shell"),
    ).toBeNull();
    expect(
      detectRexAgentKind({ foreground: { name: "gentle-shell", argv0: "gentle-shell", cwd: "/repo" } }, [], "shell"),
    ).toBeNull();
    expect(
      detectRexAgentKind({ foreground: { name: "zsh", argv0: "-zsh", cwd: "/repo" } }, [], "shell"),
    ).toBeNull();
  });

  it("extracts wrapped agent tokens past boolean interpreter flags while skipping value-taking flag arguments", () => {
    const nodeProc = { foreground: { name: "node", argv0: "node", cwd: "/repo" } };
    const envProc = { foreground: { name: "env", argv0: "env", cwd: "/repo" } };
    const pyProc = { foreground: { name: "python3", argv0: "python3", cwd: "/repo" } };

    expect(
      detectRexAgentKind(nodeProc, [], "shell", ["node", "--no-warnings", "/path/to/claude"]),
    ).toBe("claude");
    expect(
      detectRexAgentKind(nodeProc, [], "shell", [
        "node",
        "--experimental-strip-types",
        "/path/to/agy",
        "--conversation",
        "conv-12345678",
      ]),
    ).toBe("agy");
    expect(
      detectRexAgentKind(envProc, [], "shell", ["env", "-i", "claude"]),
    ).toBe("claude");
    expect(
      detectRexAgentKind(pyProc, [], "shell", ["python3", "-u", "/path/to/claude"]),
    ).toBe("claude");
    expect(
      detectRexAgentKind(envProc, [], "shell", ["env", "--cwd", "/tmp/pi", "claude"]),
    ).toBe("claude");
    expect(
      detectRexAgentKind(nodeProc, [], "shell", ["node", "/path/to/claude", "--cwd", "/tmp/pi"]),
    ).toBe("claude");
  });

  it("normalizes canonical/Herdr keys to Rex send-key syntax", () => {
    expect(mapRexKey("Enter")).toBe("enter");
    expect(mapRexKey("Escape")).toBe("escape");
    expect(mapRexKey("esc")).toBe("escape");
    expect(mapRexKey("C-c")).toBe("ctrl+c");
    expect(mapRexKey("C-d")).toBe("ctrl+d");
    expect(mapRexKey("ctrl+d")).toBe("ctrl+d");
    expect(mapRexKey("C-z")).toBe("ctrl+z");
    expect(mapRexKey("ctrl+z")).toBe("ctrl+z");
    expect(mapRexKey("BSpace")).toBe("backspace");
    expect(mapRexKey("backspace")).toBe("backspace");
    expect(mapRexKey("Tab")).toBe("tab");
    expect(mapRexKey("down")).toBe("down");
    expect(mapRexKey("space")).toBe("space");
  });
});

describe("RexAdapter CLI operations & event subscription", () => {
  it("lists agents via rex ls -> block ls -> process & program_status, and drives send/send-key/capture/close", async () => {
    const f = fakeRun({
      "rex --autostart=false ls --json": () => ({
        stdout: JSON.stringify({
          sessions: [{ session_id: "session:s1", label: "api-work" }],
        }),
      }),
      "rex block ls -s session:s1 --json": () => ({
        stdout: JSON.stringify({
          blocks: [
            {
              block_id: "block:b1",
              label: "claude",
              creator_name: "com.superlogical.terminal",
              flavor: "com.superlogical.terminal.shell",
              window_id: "window:w1",
            },
            {
              block_id: "block:b2",
              label: "zsh",
              creator_name: "com.superlogical.terminal",
              flavor: "com.superlogical.terminal.shell",
              window_id: "window:w1",
            },
          ],
        }),
      }),
      "rex block call -s session:s1 -b block:b1 process": () => ({
        stdout: JSON.stringify({
          last_exit: null,
          foreground: { pid: 100, name: "claude", argv0: "claude", cwd: "/repo/api" },
        }),
      }),
      "rex block call -s session:s1 -b block:b1 program_status": () => ({
        stdout: JSON.stringify({
          records: [{ state: "working", app: "claude", msg: "Running tests", updated_at: "2026-11-27T09:10:51Z" }],
        }),
      }),
      "rex block call -s session:s1 -b block:b2 process": () => ({
        stdout: JSON.stringify({
          last_exit: null,
          foreground: { pid: 101, name: "zsh", argv0: "-zsh", cwd: "/repo/api" },
        }),
      }),
      "rex block call -s session:s1 -b block:b2 program_status": () => ({
        stdout: JSON.stringify({ records: [] }),
      }),
      "rex send -s session:s1 -b block:b1": () => ({ code: 0 }),
      "rex send-key -s session:s1 -b block:b1": () => ({ code: 0 }),
      "rex capture -s session:s1 -b block:b1": () => ({ stdout: "line1\nline2\nline3\n" }),
      "rex block close -s session:s1 -- block:b1": () => ({ code: 0 }),
    });

    const adapter = new RexAdapter({ runner: f.run });
    const listed = await adapter.listAgents();
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.agents).toHaveLength(1);
    expect(listed.agents[0]).toMatchObject({
      agent: "claude",
      status: "working",
      cwd: "/repo/api",
      paneId: "block:b1",
      tabId: "window:w1",
      workspaceId: "session:s1",
      title: "Running tests",
    });

    expect(await adapter.deliverPrompt("block:b1", "fix tests")).toEqual({ ok: true });
    expect(f.calls.some((c) => c.args.join(" ") === "send -s session:s1 -b block:b1 -- fix tests")).toBe(true);
    expect(f.calls.some((c) => c.args.join(" ") === "send-key -s session:s1 -b block:b1 -- enter")).toBe(true);

    expect(await adapter.sendKeys("block:b1", ["Escape", "C-c"])).toBe(true);
    expect(f.calls.some((c) => c.args.join(" ") === "send-key -s session:s1 -b block:b1 -- escape ctrl+c")).toBe(true);

    expect(await adapter.capturePane("block:b1", 2)).toBe("line2\nline3");
    expect(await adapter.closePane("block:b1")).toBe(true);
    expect(f.calls.some((c) => c.args.join(" ") === "block close -s session:s1 -- block:b1")).toBe(true);
    expect(await adapter.closePane("-bad")).toBe(false);
  });

  it("returns ok:false on malformed JSON from rex ls instead of pruning sessions", async () => {
    const f = fakeRun({
      "rex --autostart=false ls --json": () => ({ stdout: "not-json" }),
    });
    const adapter = new RexAdapter({ runner: f.run });
    expect(await adapter.listAgents()).toEqual({ ok: false, detail: "invalid JSON from rex ls" });
  });

  it("subscribes to rex events NDJSON and survives immediate teardown on missing binary (async ENOENT)", async () => {
    const stdout = new PassThrough();
    let killed = false;
    const fakeChild: RexEventsChild = Object.assign(new EventEmitter(), {
      stdout,
      pid: 4242,
      kill: () => {
        killed = true;
        return true;
      },
    });
    const adapter = new RexAdapter({
      runner: fakeRun().run,
      spawnEvents: () => fakeChild,
    });
    let changes = 0;
    const unsub = adapter.subscribe(() => {
      changes++;
    });
    stdout.write('{"type":"program_status_changed","block_id":"block:b1"}\n');
    stdout.write('{"type":"block_closed","block_id":"block:b1"}\n');
    expect(changes).toBe(2);
    unsub();
    expect(killed).toBe(true);
    // Error event emitted after unsubscribe must stay caught without throwing
    expect(() => fakeChild.emit("error", new Error("ENOENT"))).not.toThrow();

    // Real missing binary spawn + immediate synchronous unsubscribe must not crash with uncaught ENOENT
    const missingAdapter = new RexAdapter({
      runner: fakeRun().run,
      spawnEvents: () =>
        nodeSpawn("definitely-nonexistent-rex-binary-rp-test", [], {
          stdio: ["ignore", "pipe", "ignore"],
        }) as RexEventsChild,
    });
    const unsubMissing = missingAdapter.subscribe(() => {});
    unsubMissing();
    await new Promise((r) => setTimeout(r, 50));
  });
});

describe("RexAdapter teardown of a spawn that never started", () => {
  it("does not signal a child that has no pid, because that reaches the caller's process group", () => {
    const stdout = new PassThrough();
    let killed = false;
    // A spawn whose ENOENT has not been delivered yet reports no pid. Signalling it does not reach a
    // child: libuv holds a pid-less handle and the signal goes to process group 0 (observed as the
    // test runner dying with SIGTERM/143 while `rex` was never installed).
    const unborn = Object.assign(new EventEmitter(), {
      stdout,
      pid: undefined as number | undefined,
      kill: () => {
        killed = true;
        return true;
      },
    });
    const adapter = new RexAdapter({ runner: fakeRun().run, spawnEvents: () => unborn });
    const unsub = adapter.subscribe(() => {});
    unsub();
    expect(killed).toBe(false);
  });
});

describe("HerdrAgentBridge multi-adapter with RexAdapter", () => {
  it("bridges Rex agents even when Herdr is unavailable and handles prompts, abort, and REX_BLOCK env", async () => {
    let statusState = "working";
    const f = fakeRun({
      "herdr agent list": () => ({ code: 127, stderr: "herdr not installed" }),
      "rex --autostart=false ls --json": () => ({
        stdout: JSON.stringify({ sessions: [{ session_id: "session:s1", label: "proj" }] }),
      }),
      "rex block ls -s session:s1 --json": () => ({
        stdout: JSON.stringify({
          blocks: [
            {
              block_id: "block:b1",
              label: "claude",
              creator_name: "com.superlogical.terminal",
              flavor: "com.superlogical.terminal.shell",
              window_id: "window:w1",
            },
          ],
        }),
      }),
      "rex block call -s session:s1 -b block:b1 process": () => ({
        stdout: JSON.stringify({
          last_exit: null,
          foreground: { pid: 42, name: "claude", argv0: "claude", cwd: "/tmp" },
        }),
      }),
      "rex block call -s session:s1 -b block:b1 program_status": () => ({
        stdout: JSON.stringify({
          records: [{ state: statusState, app: "claude", msg: "Working", updated_at: `2026-11-27T09:10:${statusState === "working" ? "51" : "55"}Z` }],
        }),
      }),
      "rex send": () => ({ code: 0 }),
      "rex send-key": () => ({ code: 0 }),
      "rex capture": () => ({ stdout: "claude> ready\n" }),
    });

    const transports: FakeTransport[] = [];
    const bridge = new HerdrAgentBridge({
      relayUrl: "ws://127.0.0.1:1",
      machineId: "M1",
      token: "tok",
      cfg: DEFAULT_CONFIG,
      herdrSession: null,
      runner: f.run,
      pollIntervalMs: 60_000,
      adapters: [
        new HerdrAdapter({ runner: f.run, herdrSession: null }),
        new RexAdapter({ runner: f.run }),
      ],
      connectionFactory: (opts) =>
        new Connection({
          ...opts,
          transportFactory: (name, handlers) => {
            const t = new FakeTransport(name, handlers);
            transports.push(t);
            queueMicrotask(() => t.open());
            return t;
          },
        }),
    });

    try {
      await bridge.poll();
      const sessions = bridge.getActiveSessions();
      expect(sessions).toHaveLength(1);
      expect(sessions[0]!.agentId).toBe("M1:rex:pane-block:b1");
      await waitUntil(() => transports[0]?.sent.some((m) => m.t === "agent.hello"));
      const hello = transports[0]!.sent.find((m) => m.t === "agent.hello")!;
      expect(hello.d.status).toBe("working");
      expect(hello.d.herdr.paneId).toBe("block:b1");
      expect(validateEnvelope(hello)).toEqual([]);

      // Complete relay handshake so live status & message events flush
      transports[0]!.deliver(
        envelope("agent.welcome", { serverTime: Date.now(), lastSeq: null, pendingAnswers: [] }, { re: hello.id }),
      );

      // OSC 7501 transition working -> done
      statusState = "done";
      await bridge.poll();
      await waitUntil(() => transports[0]!.sent.some((m) => m.t === "agent.status" && m.d.status === "done"));

      // Deliver user message -> rex send + rex send-key enter
      transports[0]!.deliver(envelope("user.message", { clientMsgId: "m1", text: "run build" }));
      await waitUntil(() => transports[0]!.sent.some((m) => m.t === "user.message.ack" && m.d.clientMsgId === "m1"));
      expect(f.calls.some((c) => c.cmd === "rex" && c.args.includes("send") && c.args.includes("run build"))).toBe(true);

      // Abort -> rex send-key escape + ctrl+c
      transports[0]!.deliver(envelope("agent.abort", {}));
      await waitUntil(() => f.calls.some((c) => c.cmd === "rex" && c.args.includes("ctrl+c")));

      // Static env detects REX_BLOCK without falsely setting herdr
      const env = detectStaticEnv({ REX_BLOCK: "block:b1", TERM_PROGRAM: "rex" }, "linux");
      expect(env.herdr).toBeNull();
      expect(env.rex).toEqual({ blockId: "block:b1" });

      // HostManager.herdrClose routes block:* paneIds to positional `rex block close -- <blockId>`
      const mgrRun = fakeRun({
        "rex version": () => ({ stdout: "rex 0.1.0-preview.25\n" }),
        "rex block close -- block:b1": () => ({ code: 0 }),
      });
      const mgr = new HostManager(normalizeHostConfig({ roots: ["/tmp"] }), {
        run: mgrRun.run,
        platform: "linux",
      });
      const closed = await mgr.herdrClose("block:b1");
      expect(closed).toEqual({ paneId: "block:b1", ok: true, error: null });
    } finally {
      bridge.stop();
    }
  });

  it("returns rex_unavailable without calling herdr pane close when closing a block:* pane while rex is unavailable", async () => {
    const closedPanes: string[] = [];
    const mgrRun = fakeRun({
      "herdr --version": () => ({ stdout: "herdr 0.9.0\n" }),
      "herdr version": () => ({ stdout: "herdr 0.9.0\n" }),
      "rex version": () => ({ code: 127, stderr: "rex not found" }),
      "herdr pane close": () => ({ code: 1, stderr: "pane not found" }),
    });
    const mgr = new HostManager(normalizeHostConfig({ roots: ["/tmp"] }), {
      run: mgrRun.run,
      platform: "linux",
      onPaneClosed: (paneId) => closedPanes.push(paneId),
    });

    expect(await mgr.detect()).toMatchObject({ herdr: "0.9.0", rex: null });
    const result = await mgr.herdrClose("block:b1");
    expect(result).toEqual({ paneId: "block:b1", ok: false, error: "rex_unavailable" });
    expect(closedPanes).toEqual([]);
    expect(mgrRun.calls.some((c) => c.cmd === "herdr" && c.args.includes("close"))).toBe(false);
  });
});

describe("RexAdapter optimizations & polish", () => {
  it("uses bounded format + blob_read tail seek in capturePane without reading full scrollback", async () => {
    const f = fakeRun({
      "rex --autostart=false ls --json": () => ({
        stdout: JSON.stringify({ sessions: [{ session_id: "session:s1", label: "work" }] }),
      }),
      "rex block ls -s session:s1 --json": () => ({
        stdout: JSON.stringify({
          blocks: [
            {
              block_id: "block:small",
              label: "claude",
              creator_name: "com.superlogical.terminal",
              window_id: "window:w1",
            },
            {
              block_id: "block:huge",
              label: "codex",
              creator_name: "com.superlogical.terminal",
              window_id: "window:w1",
            },
          ],
        }),
      }),
      "rex block call -s session:s1 -b block:small process": () => ({
        stdout: JSON.stringify({ last_exit: null, foreground: { pid: 1, name: "claude", cwd: "/repo" } }),
      }),
      "rex block call -s session:s1 -b block:small program_status": () => ({ stdout: JSON.stringify({ records: [] }) }),
      "rex block call -s session:s1 -b block:huge process": () => ({
        stdout: JSON.stringify({ last_exit: null, foreground: { pid: 2, name: "codex", cwd: "/repo" } }),
      }),
      "rex block call -s session:s1 -b block:huge program_status": () => ({ stdout: JSON.stringify({ records: [] }) }),
      "rex block call -s session:s1 -b block:small format": () => ({
        stdout: JSON.stringify({ content: "l1\nl2\nl3\n", eof: true }),
      }),
      "rex block call -s session:s1 -b block:huge format": () => ({
        stdout: JSON.stringify({ content: "head-only", id: 9, total: 100_000, eof: false }),
      }),
      "rex block call -s session:s1 -b block:huge blob_read": () => ({
        stdout: JSON.stringify({ id: 9, data: "tail1\ntail2\ntail3\n", total: 100_000, eof: true }),
      }),
    });

    const adapter = new RexAdapter({ runner: f.run });
    await adapter.listAgents();

    expect(await adapter.capturePane("block:small", 2)).toBe("l2\nl3");
    expect(f.calls.some((c) => c.args.includes("capture"))).toBe(false);

    expect(await adapter.capturePane("block:huge", 2)).toBe("tail2\ntail3");
    const blobCall = f.calls.find((c) => c.args.includes("blob_read"));
    expect(blobCall).toBeTruthy();
    const blobArgs = JSON.parse(blobCall!.args[blobCall!.args.length - 1]!);
    expect(blobArgs).toEqual({ id: 9, offset: 100_000 - 32_768, max_bytes: 32_768 * 4 });
  });

  it("handles JSON-escaped total <= max_bytes, multi-chunk blob_read to eof, and fallback on blob_read failure", async () => {
    let chunkCalls = 0;
    const f = fakeRun({
      "rex block call -b block:escaped format": () => ({
        stdout: JSON.stringify({ content: "head\n", id: 7, total: 20_000, eof: false }),
      }),
      "rex block call -b block:escaped blob_read": () => ({
        stdout: JSON.stringify({ id: 7, data: "esc1\nesc2\nesc3\n", total: 20_000, eof: true }),
      }),
      "rex block call -b block:multi format": () => ({
        stdout: JSON.stringify({ content: "head\n", id: 9, total: 100_000, eof: false }),
      }),
      "rex block call -b block:multi blob_read": () => {
        chunkCalls++;
        if (chunkCalls === 1) {
          return { stdout: JSON.stringify({ id: 9, data: "mid1\nmid2\n", total: 100_000, eof: false }) };
        }
        return { stdout: JSON.stringify({ id: 9, data: "end1\nend2\n", total: 100_000, eof: true }) };
      },
      "rex block call -b block:failblob format": () => ({
        stdout: JSON.stringify({ content: "stale-head\n", id: 11, total: 100_000, eof: false }),
      }),
      "rex block call -b block:failblob blob_read": () => ({ code: 1, stderr: "not_found" }),
      "rex capture -b block:failblob": () => ({ stdout: "fb1\nfb2\nfb3\n" }),
    });

    const adapter = new RexAdapter({ runner: f.run });
    // Case 1: id set even when total <= 32768 -> must read tail via blob_read
    expect(await adapter.capturePane("block:escaped", 2)).toBe("esc2\nesc3");
    // Case 2: multi-chunk blob_read -> loops until eof: true
    expect(await adapter.capturePane("block:multi", 2)).toBe("end1\nend2");
    expect(chunkCalls).toBe(2);
    // Case 3: blob_read fails -> falls back to rex capture instead of returning stale head
    expect(await adapter.capturePane("block:failblob", 2)).toBe("fb2\nfb3");
  });

  it("reconnects rex events with backoff after exit and cancels timer on unsubscribe", async () => {
    const children: Array<{ child: RexEventsChild; stdout: PassThrough; killed: boolean }> = [];
    const adapter = new RexAdapter({
      runner: fakeRun().run,
      eventReconnectBaseMs: 25,
      spawnEvents: () => {
        const stdout = new PassThrough();
        const entry = {
          stdout,
          killed: false,
          child: Object.assign(new EventEmitter(), {
            stdout,
            pid: 4343,
            kill: () => {
              entry.killed = true;
              return true;
            },
          }) as RexEventsChild,
        };
        children.push(entry);
        return entry.child;
      },
    });

    let changes = 0;
    const unsub = adapter.subscribe(() => {
      changes++;
    });
    expect(children).toHaveLength(1);
    children[0]!.child.emit("exit", 1, null);

    await waitUntil(() => children.length === 2, 1_000);
    children[1]!.stdout.write('{"type":"program_status_changed"}\n');
    expect(changes).toBe(1);

    unsub();
    expect(children[1]!.killed).toBe(true);
    children[1]!.child.emit("exit", 0, null);
    await new Promise((r) => setTimeout(r, 60));
    expect(children).toHaveLength(2);
  });

  it("detects node-wrapped agents via cmdline fallback and returns agent_blocked when OSC 7501 is blocked", async () => {
    const f = fakeRun({
      "rex --autostart=false ls --json": () => ({
        stdout: JSON.stringify({ sessions: [{ session_id: "session:s1", label: "dev" }] }),
      }),
      "rex block ls -s session:s1 --json": () => ({
        stdout: JSON.stringify({
          blocks: [
            {
              block_id: "block:node1",
              label: "shell",
              creator_name: "com.superlogical.terminal",
              window_id: "window:w1",
            },
          ],
        }),
      }),
      "rex block call -s session:s1 -b block:node1 process": () => ({
        stdout: JSON.stringify({
          last_exit: null,
          foreground: { pid: 7777, name: "node", argv0: "node", cwd: "/repo" },
        }),
      }),
      "rex block call -s session:s1 -b block:node1 program_status": () => ({
        stdout: JSON.stringify({
          records: [{ state: "blocked", kind: "permission", msg: "Allow bash?", updated_at: "2026-11-27T10:00:00Z" }],
        }),
      }),
    });

    const adapter = new RexAdapter({
      runner: f.run,
      readCmdline: (pid) => (pid === 7777 ? ["node", "/home/u/.local/bin/agy", "--conversation", "conv-12345678"] : null),
    });
    const res = await adapter.listAgents();
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.agents).toHaveLength(1);
    expect(res.agents[0]).toMatchObject({
      agent: "agy",
      sessionId: "conv-12345678",
      status: "waiting_input",
      paneId: "block:node1",
    });

    // Blocked agent should reject prompt with agent_blocked instead of typing into the dialog
    expect(await adapter.deliverPrompt("block:node1", "hello")).toEqual({ ok: false, error: "agent_blocked" });
  });

  it("reads foreground and child cmdlines for native agy, wrapped agy after OSC 7501, and wrapped agents running foreground subprocesses", async () => {
    const f = fakeRun({
      "rex --autostart=false ls --json": () => ({
        stdout: JSON.stringify({ sessions: [{ session_id: "session:s1", label: "dev" }] }),
      }),
      "rex block ls -s session:s1 --json": () => ({
        stdout: JSON.stringify({
          blocks: [
            { block_id: "block:agy-native", label: "shell", creator_name: "com.superlogical.terminal", window_id: "window:w1" },
            { block_id: "block:agy-osc", label: "shell", creator_name: "com.superlogical.terminal", window_id: "window:w1" },
            { block_id: "block:wrapped-subproc", label: "shell", creator_name: "com.superlogical.terminal", window_id: "window:w1" },
          ],
        }),
      }),
      "rex block call -s session:s1 -b block:agy-native process": () => ({
        stdout: JSON.stringify({
          last_exit: null,
          child: { pid: 1000, name: "zsh", argv0: "-zsh", cwd: "/repo/a" },
          foreground: { pid: 1001, name: "agy", argv0: "agy", cwd: "/repo/a" },
        }),
      }),
      "rex block call -s session:s1 -b block:agy-native program_status": () => ({
        stdout: JSON.stringify({ records: [] }),
      }),
      "rex block call -s session:s1 -b block:agy-osc process": () => ({
        stdout: JSON.stringify({
          last_exit: null,
          child: { pid: 2000, name: "zsh", argv0: "-zsh", cwd: "/repo/b" },
          foreground: { pid: 2001, name: "node", argv0: "node", cwd: "/repo/b" },
        }),
      }),
      "rex block call -s session:s1 -b block:agy-osc program_status": () => ({
        stdout: JSON.stringify({
          records: [{ state: "working", app: "agy", msg: "Applying edit", updated_at: "2026-11-27T10:05:00Z" }],
        }),
      }),
      "rex block call -s session:s1 -b block:wrapped-subproc process": () => ({
        stdout: JSON.stringify({
          last_exit: null,
          child: { pid: 3001, name: "node", argv0: "node", cwd: "/repo/c" },
          foreground: { pid: 3002, name: "bash", argv0: "bash", cwd: "/repo/c" },
        }),
      }),
      "rex block call -s session:s1 -b block:wrapped-subproc program_status": () => ({
        stdout: JSON.stringify({ records: [] }),
      }),
    });

    const cmdlinesByPid: Record<number, string[]> = {
      1000: ["-zsh"],
      1001: ["agy", "--conversation", "conv-native1234"],
      2000: ["-zsh"],
      2001: ["node", "--experimental-strip-types", "/home/u/.local/bin/agy", "--conversation", "conv-wrapped5678"],
      3001: ["node", "--no-warnings", "/home/u/.local/bin/claude"],
      3002: ["bash", "-c", "npm test"],
    };

    const adapter = new RexAdapter({
      runner: f.run,
      readCmdline: (pid) => cmdlinesByPid[pid] ?? null,
    });

    const res = await adapter.listAgents();
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.agents).toHaveLength(3);
    expect(res.agents.find((a) => a.paneId === "block:agy-native")).toMatchObject({
      agent: "agy",
      sessionId: "conv-native1234",
      cwd: "/repo/a",
    });
    expect(res.agents.find((a) => a.paneId === "block:agy-osc")).toMatchObject({
      agent: "agy",
      sessionId: "conv-wrapped5678",
      status: "working",
      cwd: "/repo/b",
    });
    expect(res.agents.find((a) => a.paneId === "block:wrapped-subproc")).toMatchObject({
      agent: "claude",
      cwd: "/repo/c",
    });
  });

  it("formats and emits OSC 7501 sequences for Rex and Ghostty only when TTY is enabled", () => {
    expect(shouldEmitOsc7501({ REX_BLOCK: "block:1" }, true)).toBe(true);
    expect(shouldEmitOsc7501({ TERM_PROGRAM: "rex" }, true)).toBe(true);
    expect(shouldEmitOsc7501({ TERM_PROGRAM: "ghostty" }, true)).toBe(true);
    expect(shouldEmitOsc7501({ REX_BLOCK: "block:1" }, false)).toBe(false);
    expect(shouldEmitOsc7501({ TERM_PROGRAM: "xterm" }, true)).toBe(false);

    const encoded = formatOsc7501({ state: "blocked", kind: "permission", app: "pi", msg: "Allow rm?" });
    expect(encoded).toBe(`\x1b]7501;state=blocked:kind=permission:app=pi:msg=${Buffer.from("Allow rm?", "utf8").toString("base64")}\x1b\\`);

    const emitted: string[] = [];
    const emitter = new Osc7501Emitter({ enabled: true, write: (s) => emitted.push(s) });
    emitter.emitStatus("working", "Running tests");
    emitter.emitStatus("working", "Running tests"); // deduplicated
    emitter.emitStatus("waiting_input", "Allow rm?", "permission");
    emitter.emitStatus("idle");
    emitter.clear();
    expect(emitted).toHaveLength(4);
    expect(emitted[0]).toContain("state=working:app=pi");
    expect(emitted[1]).toContain("state=blocked:kind=permission:app=pi");
    expect(emitted[2]).toBe("\x1b]7501;state=idle:app=pi\x1b\\");
    expect(emitted[3]).toBe("\x1b]7501;state=clear:app=pi\x1b\\");

    // Multi-byte UTF-8 boundary truncation must never emit invalid UTF-8
    const strictUtf8 = new TextDecoder("utf-8", { fatal: true });
    for (const msg of ["a".repeat(511) + "é", "a".repeat(510) + "🚀", "a".repeat(511) + "—"]) {
      const seq = formatOsc7501({ state: "working", app: "pi", msg });
      const b64 = /msg=([A-Za-z0-9+/=]+)/.exec(seq)?.[1];
      expect(b64).toBeTruthy();
      const raw = Buffer.from(b64!, "base64");
      expect(raw.length).toBeLessThanOrEqual(512);
      expect(() => strictUtf8.decode(raw)).not.toThrow();
    }
  });

  it("parses Rex terminal ports, skips privileged/UDP ports, and caps/sorts results", () => {
    const parsed = parseRexPortsResponse({
      status: "ok",
      ports: [
        { port: 5173, address: "127.0.0.1", protocol: "tcp", pid: 101 },
        { port: 3000, address: "0.0.0.0", protocol: "tcp6", pid: 102 },
        { port: 80, address: "0.0.0.0", protocol: "tcp", pid: 103 }, // privileged -> skipped
        { port: 5353, address: "0.0.0.0", protocol: "udp", pid: 104 }, // udp -> skipped
        { port: 5173, address: "::1", protocol: "tcp", pid: 101 }, // dup -> skipped
        { port: 8080, address: "127.0.0.1", protocol: "tcp", pid: 999 }, // unknown pid -> null label
      ],
      processes: [
        { pid: 101, name: "node", script: "/repo/node_modules/.bin/vite" },
        { pid: 102, name: "next-server", argv0: "next-server" },
      ],
    });
    expect(parsed).toEqual([
      { port: 3000, label: "next-server" },
      { port: 5173, label: "vite" },
      { port: 8080, label: null },
    ]);
    expect(serializeDevPortsSpec(parsed)).toBe("3000:next-server,5173:vite,8080");
    expect(serializeDevPortsSpec([])).toBeNull();
  });

  it("publishes rp:ports via agent.statuses, clears them on close, and respects redactContent", async () => {
    let portsPayload: unknown = {
      ports: [{ port: 5173, protocol: "tcp", pid: 42 }],
      processes: [{ pid: 42, name: "node", script: "vite" }],
    };
    const f = fakeRun({
      "rex --autostart=false ls --json": () => ({
        stdout: JSON.stringify({ sessions: [{ session_id: "session:s1", label: "web" }] }),
      }),
      "rex block ls -s session:s1 --json": () => ({
        stdout: JSON.stringify({
          blocks: [
            {
              block_id: "block:b1",
              label: "claude",
              creator_name: "com.superlogical.terminal",
              window_id: "window:w1",
            },
            {
              block_id: "block:shell",
              label: "zsh",
              creator_name: "com.superlogical.terminal",
              window_id: "window:w2",
            },
          ],
        }),
      }),
      "rex block call -s session:s1 -b block:b1 process": () => ({
        stdout: JSON.stringify({ last_exit: null, foreground: { pid: 10, name: "claude", cwd: "/repo/web" } }),
      }),
      "rex block call -s session:s1 -b block:b1 program_status": () => ({
        stdout: JSON.stringify({ records: [{ state: "working", app: "claude", updated_at: "2026-12-01T10:00:00Z" }] }),
      }),
      "rex block call -s session:s1 -b block:b1 ports": () => ({
        stdout: JSON.stringify(portsPayload),
      }),
      "rex block call -s session:s1 -b block:shell process": () => ({
        stdout: JSON.stringify({ last_exit: null, foreground: { pid: 11, name: "zsh", cwd: "/repo/web" } }),
      }),
      "rex block call -s session:s1 -b block:shell program_status": () => ({
        stdout: JSON.stringify({ records: [] }),
      }),
    });

    const adapter = new RexAdapter({ runner: f.run });
    const transports: FakeTransport[] = [];
    const bridge = new HerdrAgentBridge({
      machineId: "M1",
      token: "tok",
      relayUrl: "ws://127.0.0.1:1",
      cfg: { ...DEFAULT_CONFIG, redactContent: false },
      herdrSession: null,
      adapters: [adapter],
      runner: f.run,
      pollIntervalMs: 60_000,
      connectionFactory: (opts) =>
        new Connection({
          ...opts,
          transportFactory: (name, h) => {
            const t = new FakeTransport(name, h);
            transports.push(t);
            queueMicrotask(() => t.open());
            return t;
          },
        }),
    });

    try {
      await bridge.poll();
      // Bare shell block must never incur a `ports` RPC call
      expect(f.calls.some((c) => c.args.includes("block:shell") && c.args.includes("ports"))).toBe(false);

      await waitUntil(() => transports[0]?.sent.some((m) => m.t === "agent.hello"));
      const hello = transports[0]!.sent.find((m) => m.t === "agent.hello")!;
      transports[0]!.deliver(
        envelope("agent.welcome", { serverTime: Date.now(), lastSeq: null, pendingAnswers: [] }, { re: hello.id }),
      );

      await waitUntil(() =>
        transports[0]!.sent.some((m) => m.t === "agent.statuses" && m.d.items?.["rp:ports"] === "5173:vite"),
      );
      const statusFrame = transports[0]!.sent.find(
        (m) => m.t === "agent.statuses" && m.d.items?.["rp:ports"] === "5173:vite",
      )!;
      expect(validateEnvelope(statusFrame)).toEqual([]);

      // Closing the dev server clears rp:ports in the next merged agent.statuses frame
      portsPayload = { ports: [], processes: [] };
      await bridge.poll();
      await waitUntil(() => {
        const frames = transports[0]!.sent.filter((m) => m.t === "agent.statuses");
        return frames.length >= 2 && frames[frames.length - 1]!.d.items?.["rp:ports"] === undefined;
      });
    } finally {
      bridge.stop();
    }

    // Regression: rp:context + rp:ports coexist without clobbering, disconnected updates never flush stale ports,
    // and reconnect re-emits active rp:ports on the new agent.welcome.
    portsPayload = {
      ports: [{ port: 5173, protocol: "tcp", pid: 42 }],
      processes: [{ pid: 42, name: "node", script: "vite" }],
    };
    const reconnectTransports: FakeTransport[] = [];
    const reconnectBridge = new HerdrAgentBridge({
      machineId: "M1",
      token: "tok",
      relayUrl: "ws://127.0.0.1:1",
      cfg: { ...DEFAULT_CONFIG, redactContent: false },
      herdrSession: null,
      adapters: [new RexAdapter({ runner: f.run })],
      runner: f.run,
      pollIntervalMs: 60_000,
      connectionFactory: (opts) =>
        new Connection({
          ...opts,
          transportFactory: (name, h) => {
            const t = new FakeTransport(name, h);
            reconnectTransports.push(t);
            queueMicrotask(() => t.open());
            return t;
          },
        }),
    });
    try {
      await reconnectBridge.poll();
      await waitUntil(() => reconnectTransports[0]?.sent.some((m) => m.t === "agent.hello"));
      const session = reconnectBridge.getActiveSessions()[0] as any;
      // Simulate context usage discovered while still disconnected (before agent.welcome)
      session.externalContextUsage = { tokens: 12000, contextWindow: 200000 };
      session.syncStatusesIfChanged(false);
      // Now dev server stops BEFORE agent.welcome arrives
      portsPayload = { ports: [], processes: [] };
      await reconnectBridge.poll();

      const hello1 = reconnectTransports[0]!.sent.find((m) => m.t === "agent.hello")!;
      reconnectTransports[0]!.deliver(
        envelope("agent.welcome", { serverTime: Date.now(), lastSeq: null, pendingAnswers: [] }, { re: hello1.id }),
      );
      await waitUntil(() => reconnectTransports[0]!.sent.some((m) => m.t === "agent.statuses"));
      const afterWelcome1 = reconnectTransports[0]!.sent.filter((m) => m.t === "agent.statuses");
      // Must emit ONLY rp:context and NEVER flush a stale queued rp:ports frame
      expect(afterWelcome1).toHaveLength(1);
      expect(afterWelcome1[0]!.d.items).toEqual({ "rp:context": "12000/200000" });

      // Start dev server while connected -> both rp:context and rp:ports are present
      portsPayload = {
        ports: [{ port: 5173, protocol: "tcp", pid: 42 }],
        processes: [{ pid: 42, name: "node", script: "vite" }],
      };
      await reconnectBridge.poll();
      await waitUntil(() =>
        reconnectTransports[0]!.sent.some(
          (m) =>
            m.t === "agent.statuses" &&
            m.d.items?.["rp:context"] === "12000/200000" &&
            m.d.items?.["rp:ports"] === "5173:vite",
        ),
      );

      // Update context while port stays open -> rp:ports is preserved alongside new rp:context
      session.externalContextUsage = { tokens: 24000, contextWindow: 200000 };
      session.syncStatusesIfChanged(false);
      await waitUntil(() =>
        reconnectTransports[0]!.sent.some(
          (m) =>
            m.t === "agent.statuses" &&
            m.d.items?.["rp:context"] === "24000/200000" &&
            m.d.items?.["rp:ports"] === "5173:vite",
        ),
      );

      // Reconnect (second agent.welcome) must re-emit active merged statuses even though unchanged
      const countBeforeReconnect = reconnectTransports[0]!.sent.filter((m) => m.t === "agent.statuses").length;
      reconnectTransports[0]!.deliver(
        envelope("agent.welcome", { serverTime: Date.now(), lastSeq: null, pendingAnswers: [] }, { re: hello1.id }),
      );
      await waitUntil(
        () => reconnectTransports[0]!.sent.filter((m) => m.t === "agent.statuses").length > countBeforeReconnect,
      );
      const latestAfterReconnect = reconnectTransports[0]!.sent.filter((m) => m.t === "agent.statuses").at(-1)!;
      expect(latestAfterReconnect.d.items).toEqual({
        "rp:context": "24000/200000",
        "rp:ports": "5173:vite",
      });

      // Closing dev server clears only rp:ports while preserving rp:context
      portsPayload = { ports: [], processes: [] };
      await reconnectBridge.poll();
      await waitUntil(() => {
        const last = reconnectTransports[0]!.sent.filter((m) => m.t === "agent.statuses").at(-1);
        return last?.d.items?.["rp:context"] === "24000/200000" && last?.d.items?.["rp:ports"] === undefined;
      });
    } finally {
      reconnectBridge.stop();
    }

    // Redacted mode suppresses rp:ports completely
    portsPayload = {
      ports: [{ port: 5173, protocol: "tcp", pid: 42 }],
      processes: [{ pid: 42, name: "node", script: "vite" }],
    };
    const redactedTransports: FakeTransport[] = [];
    const redactedBridge = new HerdrAgentBridge({
      machineId: "M1",
      token: "tok",
      relayUrl: "ws://127.0.0.1:1",
      cfg: { ...DEFAULT_CONFIG, redactContent: true },
      herdrSession: null,
      adapters: [new RexAdapter({ runner: f.run })],
      runner: f.run,
      pollIntervalMs: 60_000,
      connectionFactory: (opts) =>
        new Connection({
          ...opts,
          transportFactory: (name, h) => {
            const t = new FakeTransport(name, h);
            redactedTransports.push(t);
            queueMicrotask(() => t.open());
            return t;
          },
        }),
    });
    try {
      await redactedBridge.poll();
      await waitUntil(() => redactedTransports[0]?.sent.some((m) => m.t === "agent.hello"));
      const hello = redactedTransports[0]!.sent.find((m) => m.t === "agent.hello")!;
      redactedTransports[0]!.deliver(
        envelope("agent.welcome", { serverTime: Date.now(), lastSeq: null, pendingAnswers: [] }, { re: hello.id }),
      );
      await waitUntil(() => redactedTransports[0]!.sent.some((m) => m.t === "agent.status"));
      expect(redactedTransports[0]!.sent.some((m) => m.t === "agent.statuses" && m.d.items?.["rp:ports"])).toBe(false);
    } finally {
      redactedBridge.stop();
    }

    // Regression (JD-01): onWelcome must send empty agent.statuses ({}) when no ports/context are active
    // so the relay clears any stale persisted rp:ports from a prior run.
    portsPayload = { ports: [], processes: [] };
    const emptyPortsTransports: FakeTransport[] = [];
    const emptyPortsBridge = new HerdrAgentBridge({
      machineId: "M1",
      token: "tok",
      relayUrl: "ws://127.0.0.1:1",
      cfg: { ...DEFAULT_CONFIG, redactContent: false },
      herdrSession: null,
      adapters: [new RexAdapter({ runner: f.run })],
      runner: f.run,
      pollIntervalMs: 60_000,
      connectionFactory: (opts) =>
        new Connection({
          ...opts,
          transportFactory: (name, h) => {
            const t = new FakeTransport(name, h);
            emptyPortsTransports.push(t);
            queueMicrotask(() => t.open());
            return t;
          },
        }),
    });
    try {
      await emptyPortsBridge.poll();
      await waitUntil(() => emptyPortsTransports[0]?.sent.some((m) => m.t === "agent.hello"));
      const hello = emptyPortsTransports[0]!.sent.find((m) => m.t === "agent.hello")!;
      emptyPortsTransports[0]!.deliver(
        envelope("agent.welcome", { serverTime: Date.now(), lastSeq: null, pendingAnswers: [] }, { re: hello.id }),
      );
      await waitUntil(() => emptyPortsTransports[0]!.sent.some((m) => m.t === "agent.statuses"));
      const emptyFrame = emptyPortsTransports[0]!.sent.find((m) => m.t === "agent.statuses")!;
      expect(emptyFrame.d.items).toEqual({});
      expect(validateEnvelope(emptyFrame)).toEqual([]);
    } finally {
      emptyPortsBridge.stop();
    }
  });
});
