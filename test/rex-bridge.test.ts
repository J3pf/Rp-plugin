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
import { HerdrAdapter } from "../src/host/bridge/multiplexer.ts";
import { normalizeHostConfig } from "../src/host/config.ts";
import { HostManager } from "../src/host/manager.ts";
import {
  RexAdapter,
  detectRexAgentKind,
  mapRexKey,
  mapRexProgramStatus,
  type RexEventsChild,
} from "../src/host/bridge/rex-adapter.ts";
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
    expect(mapRexProgramStatus([])).toEqual({ status: "idle", title: null, stateChangeSeq: 0 });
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
      detectRexAgentKind({ foreground: { name: "pi", argv0: "pi", cwd: "/repo" } }, [], "shell"),
    ).toBeNull();
    expect(
      detectRexAgentKind({ foreground: { name: "gentle-shell", argv0: "gentle-shell", cwd: "/repo" } }, [], "shell"),
    ).toBeNull();
    expect(
      detectRexAgentKind({ foreground: { name: "zsh", argv0: "-zsh", cwd: "/repo" } }, [], "shell"),
    ).toBeNull();
  });

  it("normalizes canonical/Herdr keys to Rex send-key syntax", () => {
    expect(mapRexKey("Enter")).toBe("enter");
    expect(mapRexKey("Escape")).toBe("escape");
    expect(mapRexKey("esc")).toBe("escape");
    expect(mapRexKey("C-c")).toBe("ctrl+c");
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
    expect(f.calls.some((c) => c.args.join(" ") === "send-key -s session:s1 -b block:b1 enter")).toBe(true);

    expect(await adapter.sendKeys("block:b1", ["Escape", "C-c"])).toBe(true);
    expect(f.calls.some((c) => c.args.join(" ") === "send-key -s session:s1 -b block:b1 escape ctrl+c")).toBe(true);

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
});
