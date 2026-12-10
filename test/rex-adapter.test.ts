import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { Connection, type Transport, type TransportHandlers, type TransportName } from "../src/extension/connection.ts";
import { DEFAULT_CONFIG } from "../src/extension/config.ts";
import { detectHostUi, detectStaticEnv, isEphemeralRpcPrewarm } from "../src/extension/environment.ts";
import { Runtime } from "../src/extension/runtime.ts";
import { RexBackend } from "../src/host/backends/rex.ts";
import { normalizeProgress } from "../src/host/bridge/herdr-discovery.ts";
import {
  RexAdapter,
  detectRexAgentKind,
  mapRexProgramStatus,
  type RexEventsChild,
  type RexProgramStatusRecord,
} from "../src/host/bridge/rex-adapter.ts";
import { DEFAULT_HOST_CONFIG, normalizeHostConfig, sanitizeRexServer } from "../src/host/config.ts";
import { HerdrAgentBridge } from "../src/host/herdr-bridge.ts";
import type { Runner } from "../src/host/runner.ts";
import { resolveLauncher } from "../src/host/validate.ts";
import { envelope, type Envelope } from "../src/shared/protocol.ts";
import { baseConfig, waitUntil } from "./helpers.ts";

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

function fakeCtx(overrides: Record<string, any> = {}) {
  const ui: Record<string, any> = {
    select: vi.fn(async () => undefined),
    confirm: vi.fn(async () => false),
    input: vi.fn(async () => undefined),
    editor: vi.fn(async () => undefined),
    custom: vi.fn(async () => undefined),
    setStatus: vi.fn(),
    setWidget: vi.fn(),
    notify: vi.fn(),
    ...(overrides.ui ?? {}),
  };
  return {
    mode: "rpc",
    cwd: "/tmp/proj",
    hasUI: true,
    model: { provider: "anthropic", id: "claude-sonnet-4-6" },
    thinkingLevel: "medium",
    sessionManager: {
      getSessionId: () => "sess-server-1",
      getSessionFile: () => "/tmp/proj/.pi/sess-server-1.jsonl",
      getSessionName: () => "Server session",
      getBranch: () => [],
      ...(overrides.sessionManager ?? {}),
    },
    getContextUsage: () => undefined,
    ...overrides,
    ui,
  } as any;
}

describe("OSC 7501 progress normalization and Rex GA resilience", () => {
  it("normalizes valid integer/rounded progress in 0..100 and ignores invalid values", () => {
    expect(normalizeProgress(0)).toBe(0);
    expect(normalizeProgress(50)).toBe(50);
    expect(normalizeProgress(100)).toBe(100);
    expect(normalizeProgress(42.6)).toBe(43);
    expect(normalizeProgress(-1)).toBeNull();
    expect(normalizeProgress(101)).toBeNull();
    expect(normalizeProgress(Number.NaN)).toBeNull();
    expect(normalizeProgress(Number.POSITIVE_INFINITY)).toBeNull();
    expect(normalizeProgress("50")).toBeNull();
    expect(normalizeProgress(null)).toBeNull();
    expect(normalizeProgress(undefined)).toBeNull();
  });

  it("handles Rex GA program_status variants, missing optional fields, unknown states, and progress clearing", () => {
    // Minimal record with only state and progress
    expect(mapRexProgramStatus([{ state: "working", progress: 0 }])).toEqual({
      status: "working",
      title: null,
      stateChangeSeq: 1,
      progress: 0,
    });

    expect(mapRexProgramStatus([{ state: "working", progress: 65.4, msg: "Indexing" }])).toEqual({
      status: "working",
      title: "Indexing",
      stateChangeSeq: 1,
      progress: 65,
    });

    // Out-of-range progress is ignored cleanly
    expect(mapRexProgramStatus([{ state: "working", progress: -1 }]).progress).toBeNull();
    expect(mapRexProgramStatus([{ state: "working", progress: 150 }]).progress).toBeNull();

    // Terminal states (idle, done, error, clear) always clear progress
    expect(mapRexProgramStatus([{ state: "done", progress: 100 }])).toMatchObject({ status: "done", progress: null });
    expect(mapRexProgramStatus([{ state: "idle", progress: 40 }])).toMatchObject({ status: "idle", progress: null });
    expect(mapRexProgramStatus([{ state: "clear", progress: 40 }])).toMatchObject({ status: "idle", progress: null });
    expect(mapRexProgramStatus([{ state: "error", progress: 80 }])).toMatchObject({ status: "error", progress: null });

    // Unknown GA states and malformed records are ignored safely without throwing
    const noisy = [
      null,
      undefined,
      {},
      { state: 123 },
      { state: "paused", progress: 50 },
      { state: "queued_custom", title: "Waiting" },
    ] as unknown as RexProgramStatusRecord[];
    expect(mapRexProgramStatus(noisy)).toMatchObject({ status: "idle", progress: null });
    expect(detectRexAgentKind({ foreground: { name: "claude" } }, noisy, "shell")).toBe("claude");

    // Active working record wins over unknown/malformed siblings
    const mixed = [
      null,
      { state: "unknown_ga_state" },
      { state: "working", progress: 73, msg: "Running suite" },
    ] as unknown as RexProgramStatusRecord[];
    expect(mapRexProgramStatus(mixed)).toMatchObject({
      status: "working",
      title: "Running suite",
      progress: 73,
    });
  });
});

describe("rex hosts server targeting validation (-S <server>)", () => {
  it("accepts valid server targets and rejects flag injection, whitespace, and control characters", () => {
    expect(sanitizeRexServer("devbox")).toBe("devbox");
    expect(sanitizeRexServer(" prod-01.internal ")).toBe("prod-01.internal");
    expect(sanitizeRexServer("user@gpu:2222")).toBe("user@gpu:2222");

    expect(sanitizeRexServer("")).toBeNull();
    expect(sanitizeRexServer("   ")).toBeNull();
    expect(sanitizeRexServer("-evil")).toBeNull();
    expect(sanitizeRexServer("--autostart=true")).toBeNull();
    expect(sanitizeRexServer("devbox --evil")).toBeNull();
    expect(sanitizeRexServer("devbox\nwhoami")).toBeNull();
    expect(sanitizeRexServer("devbox\0null")).toBeNull();
    expect(sanitizeRexServer("a".repeat(129))).toBeNull();
    expect(sanitizeRexServer(42)).toBeNull();

    expect(normalizeHostConfig({ rexServer: "-bad" }).rexServer).toBeNull();
    expect(normalizeHostConfig({ rexServer: "host with space" }).rexServer).toBeNull();
    expect(normalizeHostConfig({ rexServer: "prod-box" }).rexServer).toBe("prod-box");
  });

  it("forwards valid -S <server> across RexAdapter and RexBackend commands and strips unsafe targets", async () => {
    const f = fakeRun({
      "rex -S prod-box --autostart=false ls --json": () => ({
        stdout: JSON.stringify({ sessions: [{ session_id: "session:s1" }] }),
      }),
      "rex -S prod-box block ls -s session:s1 --json": () => ({
        stdout: JSON.stringify({
          blocks: [{ block_id: "block:b1", creator_name: "com.superlogical.terminal" }],
        }),
      }),
      "rex -S prod-box block call -s session:s1 -b block:b1 process": () => ({
        stdout: JSON.stringify({ foreground: { pid: 10, name: "claude", cwd: "/repo" } }),
      }),
      "rex -S prod-box block call -s session:s1 -b block:b1 program_status": () => ({
        stdout: JSON.stringify({ records: [{ state: "working", progress: 42 }] }),
      }),
      "rex -S prod-box block call -s session:s1 -b block:b1 ports": () => ({
        stdout: JSON.stringify({ ports: [] }),
      }),
    });

    const spawnedEventsArgs: string[][] = [];
    const adapter = new RexAdapter({
      runner: f.run,
      rexServer: "prod-box",
      spawnEvents: (_cmd, args) => {
        spawnedEventsArgs.push(args);
        const child = Object.assign(new EventEmitter(), {
          stdout: new PassThrough(),
          pid: 999,
          kill: () => true,
        }) as unknown as RexEventsChild;
        return child;
      },
    });
    expect(adapter.session).toBe("prod-box");
    const listed = await adapter.listAgents();
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      expect(listed.agents[0]?.progress).toBe(42);
    }
    const unsub = adapter.subscribe(() => {});
    expect(spawnedEventsArgs[0]?.slice(0, 2)).toEqual(["-S", "prod-box"]);
    unsub();

    // Unsafe rexServer must NEVER emit -S
    const unsafeCalls: string[][] = [];
    const unsafeRunner: Runner = async (_cmd, args) => {
      unsafeCalls.push(args);
      return { code: 0, stdout: JSON.stringify({ sessions: [] }), stderr: "" };
    };
    const unsafeAdapter = new RexAdapter({ runner: unsafeRunner, rexServer: "--inject" });
    expect(unsafeAdapter.session).toBeNull();
    await unsafeAdapter.listAgents();
    expect(unsafeCalls[0]).not.toContain("-S");

    const backendCalls: string[][] = [];
    const backend = new RexBackend({
      run: async (_cmd, args) => {
        backendCalls.push(args);
        return { code: 0, stdout: "", stderr: "" };
      },
      platform: "linux",
      herdrSession: null,
      rexServer: "-evil",
    });
    await backend.closeBlock("block:b1");
    expect(backendCalls[0]).toEqual(["block", "close", "--", "block:b1"]);
  });
});

describe("rp:progress merging in HerdrAgentBridge and Runtime.filterStatuses", () => {
  it("merges rp:progress with rp:context and rp:ports, clears on idle/done, and remains safe under redactContent", async () => {
    let statusRecords: RexProgramStatusRecord[] = [
      { state: "working", app: "claude", msg: "Building", progress: 35, updated_at: "2026-12-10T10:00:00Z" },
    ];
    let portsPayload = {
      ports: [{ port: 5173, protocol: "tcp", pid: 42 }],
      processes: [{ pid: 42, name: "node", script: "vite" }],
    };

    const f = fakeRun({
      "rex --autostart=false ls --json": () => ({
        stdout: JSON.stringify({ sessions: [{ session_id: "session:s1", label: "app" }] }),
      }),
      "rex block ls -s session:s1 --json": () => ({
        stdout: JSON.stringify({
          blocks: [{ block_id: "block:b1", label: "claude", creator_name: "com.superlogical.terminal", window_id: "w1" }],
        }),
      }),
      "rex block call -s session:s1 -b block:b1 process": () => ({
        stdout: JSON.stringify({ last_exit: null, foreground: { pid: 100, name: "claude", cwd: "/repo/app" } }),
      }),
      "rex block call -s session:s1 -b block:b1 program_status": () => ({
        stdout: JSON.stringify({ records: statusRecords }),
      }),
      "rex block call -s session:s1 -b block:b1 ports": () => ({
        stdout: JSON.stringify(portsPayload),
      }),
    });

    const transports: FakeTransport[] = [];
    const bridge = new HerdrAgentBridge({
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
            transports.push(t);
            queueMicrotask(() => t.open());
            return t;
          },
        }),
    });

    try {
      await bridge.poll();
      await waitUntil(() => transports[0]?.sent.some((m) => m.t === "agent.hello"));
      const session = bridge.getActiveSessions()[0] as any;
      session.externalContextUsage = { tokens: 12000, contextWindow: 200000 };

      const hello = transports[0]!.sent.find((m) => m.t === "agent.hello")!;
      transports[0]!.deliver(
        envelope("agent.welcome", { serverTime: Date.now(), lastSeq: null, pendingAnswers: [] }, { re: hello.id }),
      );

      await waitUntil(() =>
        transports[0]!.sent.some(
          (m) =>
            m.t === "agent.statuses" &&
            m.d.items?.["rp:context"] === "12000/200000" &&
            m.d.items?.["rp:ports"] === "5173:vite" &&
            m.d.items?.["rp:progress"] === "35",
        ),
      );

      // Update progress to 0 (boundary value must not be dropped as falsy)
      statusRecords = [{ state: "working", app: "claude", progress: 0, updated_at: "2026-12-10T10:00:05Z" }];
      await bridge.poll();
      await waitUntil(() =>
        transports[0]!.sent.some(
          (m) =>
            m.t === "agent.statuses" &&
            m.d.items?.["rp:context"] === "12000/200000" &&
            m.d.items?.["rp:ports"] === "5173:vite" &&
            m.d.items?.["rp:progress"] === "0",
        ),
      );

      // Transition to done -> clears ONLY rp:progress, keeps rp:context and rp:ports
      statusRecords = [{ state: "done", app: "claude", progress: 100, updated_at: "2026-12-10T10:00:10Z" }];
      await bridge.poll();
      await waitUntil(() => {
        const last = transports[0]!.sent.filter((m) => m.t === "agent.statuses").at(-1);
        return (
          last?.d.items?.["rp:context"] === "12000/200000" &&
          last?.d.items?.["rp:ports"] === "5173:vite" &&
          last?.d.items?.["rp:progress"] === undefined
        );
      });
    } finally {
      bridge.stop();
    }

    // Redacted mode suppresses rp:ports but keeps numeric rp:progress
    statusRecords = [{ state: "working", app: "claude", progress: 80, updated_at: "2026-12-10T10:00:20Z" }];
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
      await waitUntil(() =>
        redactedTransports[0]!.sent.some(
          (m) => m.t === "agent.statuses" && m.d.items?.["rp:progress"] === "80" && m.d.items?.["rp:ports"] === undefined,
        ),
      );
    } finally {
      redactedBridge.stop();
    }
  });

  it("Runtime.filterStatuses allows numeric 0..100 rp:progress under redactContent and strips unredacted text", async () => {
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
    const pi = {
      getAllTools: () => [],
      registerTool: vi.fn(),
      sendUserMessage: vi.fn(),
      appendEntry: vi.fn(),
      getFlag: () => undefined,
      events: { emit: vi.fn(), on: vi.fn() },
    } as any;
    const ctx = fakeCtx();
    const env = detectStaticEnv({});
    const rt = new Runtime(pi, ctx, baseConfig("http://127.0.0.1:1", { redactContent: true }), env, "startup", {
      connectionFactory: () => fakeConn as any,
      detectTheme: () => null,
    });
    const filter = (rt as any).filterStatuses.bind(rt) as (items: Record<string, string>) => Record<string, string>;

    expect(filter({ "rp:progress": "0", "rp:context": "10/100", secret: "leak" })).toEqual({
      "rp:progress": "0",
      "rp:context": "10/100",
    });
    expect(filter({ "rp:progress": " 100 " })).toEqual({ "rp:progress": "100" });
    expect(filter({ "rp:progress": "-1" })).toEqual({});
    expect(filter({ "rp:progress": "101" })).toEqual({});
    expect(filter({ "rp:progress": "50% indexing secrets.env" })).toEqual({});
    expect(filter({ "rp:progress": "abc" })).toEqual({});
    await rt.dispose();
  });
});

describe("gentle-shell-server headless RPC detection", () => {
  it("classifies gentle-server vs gentle-desktop vs terminal across env vars and runtime modes", () => {
    const viaServerEnv = detectStaticEnv({ GENTLE_SHELL_SERVER: "1" });
    expect(viaServerEnv.launcher).toBe("gentle-shell");
    expect(viaServerEnv.gentleServerHost).toBe(true);
    expect(viaServerEnv.gentleDesktopHost).toBe(false);
    expect(viaServerEnv.hostUi).toBe("gentle-server");

    const viaHeadlessEnv = detectStaticEnv({ GENTLE_SHELL_HEADLESS: "1" });
    expect(viaHeadlessEnv.launcher).toBe("gentle-shell");
    expect(viaHeadlessEnv.gentleServerHost).toBe(true);
    expect(viaHeadlessEnv.hostUi).toBe("gentle-server");

    // Interactive desktop flag always wins over headless/server hints
    const desktopEnv = detectStaticEnv({
      PI_CODING_AGENT_DIR: "/home/u/.gentle-shell/agent",
      GENTLE_SHELL_INTERACTIVE_HOST: "1",
      GENTLE_SHELL_SERVER: "1",
    });
    expect(desktopEnv.gentleDesktopHost).toBe(true);
    expect(desktopEnv.gentleServerHost).toBe(false);
    expect(desktopEnv.hostUi).toBe("gentle-desktop");
    expect(detectHostUi(desktopEnv, "rpc")).toBe("gentle-desktop");

    // gentle-shell in RPC mode without GENTLE_SHELL_INTERACTIVE_HOST=1 -> gentle-server
    const gentleBase = detectStaticEnv({ PI_CODING_AGENT_DIR: "/home/u/.gentle-shell/agent" });
    expect(gentleBase.hostUi).toBe("terminal");
    expect(detectHostUi(gentleBase, "tui")).toBe("terminal");
    expect(detectHostUi(gentleBase, "rpc")).toBe("gentle-server");

    // Plain Pi in RPC mode remains terminal (not gentle-server)
    const plainPi = detectStaticEnv({ PI_CODING_AGENT_DIR: "/home/u/.pi/agent" });
    expect(detectHostUi(plainPi, "rpc")).toBe("terminal");

    // Prewarm detection stays intact for --no-session closed-stdin runs
    const prewarmCtx = { mode: "rpc", sessionManager: { getSessionFile: () => null } };
    expect(
      isEphemeralRpcPrewarm(prewarmCtx, {
        stdin: { isTTY: false, readableEnded: false, destroyed: false },
        isNullFd: () => true,
      }),
    ).toBe(true);

    // resolveLauncher maps gentle-shell-server resume requests to gentle-shell
    expect(resolveLauncher(DEFAULT_HOST_CONFIG, "gentle-shell-server")).toEqual({
      key: "gentle-shell",
      command: DEFAULT_HOST_CONFIG.launchers["gentle-shell"],
    });
  });

  it("Runtime advertises gentle-shell-server launcher, hostUi, and host:gentle-server feature in headless RPC mode", async () => {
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
    const pi = {
      getAllTools: () => [],
      registerTool: vi.fn(),
      sendUserMessage: vi.fn(),
      appendEntry: vi.fn(),
      getFlag: () => undefined,
      events: { emit: vi.fn(), on: vi.fn() },
    } as any;
    const ctx = fakeCtx({ mode: "rpc" });
    const env = detectStaticEnv({
      PI_CODING_AGENT_DIR: "/home/u/.gentle-shell/agent",
      GENTLE_SHELL_SERVER: "1",
    });
    const rt = new Runtime(pi, ctx, baseConfig("http://127.0.0.1:1"), env, "startup", {
      connectionFactory: () => fakeConn as any,
      detectTheme: () => null,
    });
    rt.start();

    const hello = rt.makeHello();
    expect(hello.launcher).toBe("gentle-shell-server");
    expect(hello.plugin.features).toContain("host:gentle-server");
    expect(hello.plugin.features).not.toContain("host:gentle-desktop");
    expect(rt.describe().launcher).toBe("gentle-shell-server");
    expect(rt.describe().hostUi).toBe("gentle-server");

    await rt.dispose();
  });
});
