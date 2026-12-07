import { describe, expect, it, vi } from "vitest";
import { detectStaticEnv, isEphemeralRpcPrewarm } from "../src/extension/environment.ts";
import { Forwarder, LIMITS, normalizeMessage } from "../src/extension/forwarder.ts";
import { Broker } from "../src/extension/prompts/broker.ts";
import { Classifier } from "../src/extension/prompts/classify.ts";
import { installMirror } from "../src/extension/prompts/mirror.ts";
import { Runtime } from "../src/extension/runtime.ts";
import { StatusTracker } from "../src/extension/status.ts";
import { SubagentTracker } from "../src/extension/subagents.ts";
import { DEFAULT_HOST_CONFIG } from "../src/host/config.ts";
import { resolveLauncher } from "../src/host/validate.ts";
import type { SubagentUpdateEvent } from "../src/shared/protocol.ts";
import { baseConfig } from "./helpers.ts";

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
      getSessionId: () => "sess-desktop-1",
      getSessionFile: () => "/tmp/proj/.pi/sess-desktop-1.jsonl",
      getSessionName: () => "Desktop session",
      getBranch: () => [],
      ...(overrides.sessionManager ?? {}),
    },
    getContextUsage: () => undefined,
    ...overrides,
    ui,
  } as any;
}

describe("Gentle Shell Desktop compatibility (Phase 1)", () => {
  it("detectStaticEnv detects GENTLE_SHELL_INTERACTIVE_HOST=1", () => {
    const desktop = detectStaticEnv({
      PI_CODING_AGENT_DIR: "/home/u/.gentle-shell/agent",
      GENTLE_SHELL_INTERACTIVE_HOST: "1",
    });
    expect(desktop.launcher).toBe("gentle-shell");
    expect(desktop.gentleDesktopHost).toBe(true);

    const terminal = detectStaticEnv({
      PI_CODING_AGENT_DIR: "/home/u/.gentle-shell/agent",
    });
    expect(terminal.launcher).toBe("gentle-shell");
    expect(terminal.gentleDesktopHost).toBe(false);
  });

  it("isEphemeralRpcPrewarm returns true only for --mode rpc --no-session with null/closed stdin", () => {
    const noSessionRpc = { mode: "rpc", sessionManager: { getSessionFile: () => null } };
    const withSessionRpc = { mode: "rpc", sessionManager: { getSessionFile: () => "/tmp/s.jsonl" } };
    const tuiNoSession = { mode: "tui", sessionManager: { getSessionFile: () => null } };

    // Stdio::null() character device (non-TTY) -> prewarm
    expect(
      isEphemeralRpcPrewarm(noSessionRpc, {
        stdin: { isTTY: false, readableEnded: false, destroyed: false },
        isNullFd: () => true,
      }),
    ).toBe(true);

    // Closed/destroyed stdin -> prewarm
    expect(
      isEphemeralRpcPrewarm(noSessionRpc, {
        stdin: { isTTY: false, readableEnded: true, destroyed: false },
        isNullFd: () => false,
      }),
    ).toBe(true);

    // Piped RPC stdin (e.g., real Desktop tab or rpc-e2e test with --no-session) -> NOT prewarm
    expect(
      isEphemeralRpcPrewarm(noSessionRpc, {
        stdin: { isTTY: false, readableEnded: false, destroyed: false },
        isNullFd: () => false,
      }),
    ).toBe(false);

    // Real session file -> NOT prewarm even if stdin check returns true
    expect(
      isEphemeralRpcPrewarm(withSessionRpc, {
        stdin: { isTTY: false, readableEnded: false, destroyed: false },
        isNullFd: () => true,
      }),
    ).toBe(false);

    // Non-RPC mode -> NOT prewarm
    expect(
      isEphemeralRpcPrewarm(tuiNoSession, {
        stdin: { isTTY: true, readableEnded: false, destroyed: false },
        isNullFd: () => true,
      }),
    ).toBe(false);
  });

  it("installMirror mirrors ui.editor (preserving prefill and redaction) and restores on uninstall", async () => {
    const sent: Array<{ t: string; d: any }> = [];
    const onRemoteWin = vi.fn();
    let localAborted = false;
    const ctx = fakeCtx({
      ui: {
        editor: vi.fn((_title: string, _prefill?: string, opts?: { signal?: AbortSignal }) => {
          return new Promise<string | undefined>((resolve) => {
            opts?.signal?.addEventListener("abort", () => {
              localAborted = true;
              resolve(undefined);
            });
          });
        }),
      },
    });
    const origEditor = ctx.ui.editor;
    const broker = new Broker({
      agentId: "m1:s1",
      send: (t, d) => sent.push({ t, d }),
      hasUI: true,
      classifier: new Classifier(),
      herdr: null,
      redact: () => false,
      onRemoteWin,
    });
    const statuses = new StatusTracker(() => {}, () => {});
    const mirror = installMirror(ctx, broker, null, statuses, { dialogs: true });
    expect(mirror.installed).toBe(true);
    expect(mirror.dialogs).toBe(true);

    const pending = ctx.ui.editor("Edit release notes", "Initial draft");
    const open = sent.find((m) => m.t === "prompt.open");
    expect(open).toBeDefined();
    expect(open!.d.kind).toBe("input");
    expect(open!.d.title).toBe("Edit release notes");
    expect(open!.d.message).toBe("Initial draft");

    broker.handleAnswer(open!.d.promptId, { text: "Updated from phone" });
    await expect(pending).resolves.toBe("Updated from phone");
    expect(localAborted).toBe(true);
    expect(onRemoteWin).toHaveBeenCalledTimes(1);

    mirror.uninstall();
    expect(ctx.ui.editor).toBe(origEditor);
  });

  it("installMirror redacts ui.editor title/prefill when redactContent is true and preserves third-party wrappers on uninstall", async () => {
    const sent: Array<{ t: string; d: any }> = [];
    const ctx = fakeCtx({
      ui: {
        editor: vi.fn((_title: string, _prefill?: string, opts?: { signal?: AbortSignal }) => {
          return new Promise<string | undefined>((resolve) => {
            opts?.signal?.addEventListener("abort", () => resolve(undefined));
          });
        }),
      },
    });
    const broker = new Broker({
      agentId: "m1:s1",
      send: (t, d) => sent.push({ t, d }),
      hasUI: true,
      classifier: new Classifier(),
      herdr: null,
      redact: () => true,
    });
    const statuses = new StatusTracker(() => {}, () => {});
    const mirror = installMirror(ctx, broker, null, statuses, { dialogs: true });

    const pending = ctx.ui.editor("Secret prompt", "Top secret draft");
    const open = sent.find((m) => m.t === "prompt.open");
    expect(open!.d.title).toBe("[redacted]");
    expect(open!.d.message).toBe("[redacted]");
    broker.handleAnswer(open!.d.promptId, { text: "Secret reply" });
    await expect(pending).resolves.toBe("Secret reply");

    // Simulate another extension wrapping ui.editor and ui.setWidget on top of us
    const thirdPartyEditor = vi.fn(ctx.ui.editor);
    const thirdPartyWidget = vi.fn(ctx.ui.setWidget);
    ctx.ui.editor = thirdPartyEditor;
    ctx.ui.setWidget = thirdPartyWidget;

    mirror.uninstall();
    expect(ctx.ui.editor).toBe(thirdPartyEditor);
    expect(ctx.ui.setWidget).toBe(thirdPartyWidget);
  });

  it("installMirror handles missing ui.editor and ui.setWidget gracefully", () => {
    const ctx = fakeCtx();
    delete ctx.ui.editor;
    delete ctx.ui.setWidget;
    const broker = new Broker({
      agentId: "m1:s1",
      send: () => {},
      hasUI: true,
      classifier: new Classifier(),
      herdr: null,
    });
    const statuses = new StatusTracker(() => {}, () => {});
    const mirror = installMirror(ctx, broker, null, statuses, { dialogs: true, onWidget: () => {} });
    expect(mirror.installed).toBe(true);
    expect(mirror.dialogs).toBe(true);
    expect(ctx.ui.editor).toBeUndefined();
    expect(ctx.ui.setWidget).toBeUndefined();
    mirror.uninstall();
  });

  it("resolveLauncher maps gentle-shell-desktop resume requests to gentle-shell while keeping strict validation", () => {
    const cfg = DEFAULT_HOST_CONFIG;
    expect(resolveLauncher(cfg, "gentle-shell-desktop")).toEqual({
      key: "gentle-shell",
      command: cfg.launchers["gentle-shell"],
    });
    expect(() => resolveLauncher(cfg, "nonexistent-launcher")).toThrow(/unknown launcher/i);

    const customCfg = {
      ...cfg,
      launchers: { ...cfg.launchers, "gentle-shell-desktop": "gsd-custom" },
    };
    expect(resolveLauncher(customCfg, "gentle-shell-desktop")).toEqual({
      key: "gentle-shell-desktop",
      command: "gsd-custom",
    });
  });

  it("installMirror observes ui.setWidget and restores it on uninstall", () => {
    const origSetWidget = vi.fn();
    const ctx = fakeCtx({ ui: { setWidget: origSetWidget } });
    const broker = new Broker({
      agentId: "m1:s1",
      send: () => {},
      hasUI: true,
      classifier: new Classifier(),
      herdr: null,
    });
    const statuses = new StatusTracker(() => {}, () => {});
    const observed: Array<{ key: string; lines: string[] | undefined }> = [];
    const mirror = installMirror(ctx, broker, null, statuses, {
      dialogs: false,
      onWidget: (key, lines) => observed.push({ key, lines }),
    });

    ctx.ui.setWidget("gentle-agents", ['{"tasks":[]}'], { placement: "aboveEditor" });
    expect(observed).toEqual([{ key: "gentle-agents", lines: ['{"tasks":[]}'] }]);
    expect(origSetWidget).toHaveBeenCalledWith("gentle-agents", ['{"tasks":[]}'], { placement: "aboveEditor" });

    mirror.uninstall();
    expect(ctx.ui.setWidget).toBe(origSetWidget);
  });

  it("SubagentTracker.onGentleAgentsWidget parses activity/v1, deduplicates unchanged frames, preserves metrics, and respects redaction", () => {
    const emitted: SubagentUpdateEvent[] = [];
    let redacted = false;
    const tracker = new SubagentTracker({
      emit: (e) => emitted.push(e),
      isRedacted: () => redacted,
      now: () => 1_700_000_005_000,
    });

    const payload = JSON.stringify({
      schema: "gentle-agents.activity/v1",
      summary: { running: 1, queued: 0, waiting: 0, finished: 0 },
      tasks: [
        {
          summary: {
            id: "task-1",
            agent: "researcher",
            label: "Audit auth flow",
            status: "running",
            startedAt: 1_700_000_001_000,
            turns: 2,
            toolCalls: 3,
          },
          thread: {
            dropped: 0,
            items: [
              { kind: "text", text: "Checking..." },
              { kind: "tool", name: "read", args: "{}" },
              { kind: "tool", name: "grep", args: "{}" },
            ],
          },
        },
      ],
    });

    tracker.onGentleAgentsWidget([payload]);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      taskId: "task-1",
      agent: "researcher",
      label: "Audit auth flow",
      status: "running",
      turns: 2,
      toolCalls: 3,
      tools: ["read", "grep"],
    });

    // Identical tick -> deduplicated (no spam)
    tracker.onGentleAgentsWidget([payload]);
    expect(emitted).toHaveLength(1);

    // Attach metrics, then receive completion via widget -> preserves model & tokens
    tracker.onGentleMetrics({
      taskId: "task-1",
      launch: { selectedModelId: "claude-opus-4-6", selectedEffort: "high" },
      responses: [{ tokens: { totalTokens: { state: "reported", value: 1200 } } }],
    });
    expect(emitted).toHaveLength(2);

    const finishedPayload = JSON.stringify({
      tasks: [
        {
          summary: {
            id: "task-1",
            agent: "researcher",
            label: "Audit auth flow",
            status: "done",
            startedAt: 1_700_000_001_000,
            endedAt: 1_700_000_004_200,
            turns: 3,
            toolCalls: 4,
          },
        },
      ],
    });
    redacted = true;
    tracker.onGentleAgentsWidget([finishedPayload]);
    expect(emitted).toHaveLength(3);
    expect(emitted[2]).toMatchObject({
      taskId: "task-1",
      status: "completed",
      model: "claude-opus-4-6",
      thinking: "high",
      durationMs: 3200,
      label: "[redacted]",
      tokens: { total: 1200 },
    });
  });

  it("Runtime advertises gentle-shell-desktop launcher and host:gentle-desktop feature in interactive RPC mode and notifies Desktop on remote win", async () => {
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
    const ctx = fakeCtx({
      ui: {
        confirm: vi.fn((_title: string, _msg: string, opts?: { signal?: AbortSignal }) => {
          return new Promise<boolean>((resolve) => {
            opts?.signal?.addEventListener("abort", () => resolve(false));
          });
        }),
      },
    });
    const env = detectStaticEnv({
      PI_CODING_AGENT_DIR: "/home/u/.gentle-shell/agent",
      GENTLE_SHELL_INTERACTIVE_HOST: "1",
    });
    const rt = new Runtime(pi, ctx, baseConfig("http://127.0.0.1:1"), env, "startup", {
      connectionFactory: () => fakeConn as any,
      detectTheme: () => null,
    });
    rt.start();

    const hello = rt.makeHello();
    expect(hello.launcher).toBe("gentle-shell-desktop");
    expect(hello.plugin.features).toContain("host:gentle-desktop");
    expect(rt.describe().launcher).toBe("gentle-shell-desktop");

    // Widget updates flow into subagent_update events
    ctx.ui.setWidget("gentle-agents", [
      JSON.stringify({
        tasks: [{ summary: { id: "w-1", agent: "explorer", label: "Scan repo", status: "running" } }],
      }),
    ]);
    const subEvent = sent.find((m) => m.t === "agent.event" && m.d?.e?.type === "subagent_update");
    expect(subEvent?.d.e).toMatchObject({ taskId: "w-1", agent: "explorer", status: "running" });

    // Mobile wins dialog race -> Desktop gets concise toast notification
    const pending = ctx.ui.confirm("Run command?", "rm -rf build");
    const open = sent.find((m) => m.t === "prompt.open");
    rt.broker.handleAnswer(open!.d.promptId, { confirmed: true });
    await expect(pending).resolves.toBe(true);
    expect(ctx.ui.notify).toHaveBeenCalledWith("Answered from phone", "info");

    await rt.dispose();
  });

  it("Forwarder and normalizeMessage preserve gentle_ui structured details up to 64 KiB and strip under redaction", () => {
    const rows = Array.from({ length: 360 }, (_, i) => ({
      id: `row-${i}`,
      cells: { name: `Test suite item number ${i} with descriptive label`, status: i % 2 === 0 ? "passing" : "failing", duration: `${i * 12}ms` },
    }));
    const surface = {
      id: "flaky-tests",
      version: 2,
      kind: "table",
      title: "Flaky tests",
      spec: {
        columns: [
          { key: "name", label: "Test", type: "text", align: "left" },
          { key: "status", label: "Status", type: "status", align: "left" },
          { key: "duration", label: "Duration", type: "number", align: "right" },
        ],
        rows,
      },
    };
    const surfaceBytes = Buffer.byteLength(JSON.stringify(surface), "utf8");
    expect(surfaceBytes).toBeGreaterThan(LIMITS.resultMaxBytes);
    expect(surfaceBytes).toBeLessThan(LIMITS.gentleUiDetailsMaxBytes);

    const emitted: any[] = [];
    const fwd = new Forwarder({ send: (e) => emitted.push(e), redact: false });
    fwd.handle("tool_execution_end", {
      toolCallId: "tc-genui-1",
      toolName: "gentle_ui",
      isError: false,
      result: { content: [{ type: "text", text: "Shown table" }], details: surface },
    });
    expect(emitted).toHaveLength(1);
    expect(emitted[0].result.details).toEqual(surface);
    expect(emitted[0].truncated).toBeUndefined();

    // Snapshot / message_end normalization also preserves gentle_ui toolResult details up to 64 KiB
    const normalized = normalizeMessage({
      role: "toolResult",
      toolCallId: "tc-genui-1",
      toolName: "gentle_ui",
      content: [{ type: "text", text: "Shown table" }],
      details: surface,
    });
    expect(normalized.details).toEqual(surface);
    expect(normalized.truncated).toBeUndefined();

    // Redacted mode still strips gentle_ui result completely
    const redactedEmitted: any[] = [];
    const redactedFwd = new Forwarder({ send: (e) => redactedEmitted.push(e), redact: true });
    redactedFwd.handle("tool_execution_end", {
      toolCallId: "tc-genui-2",
      toolName: "gentle_ui",
      isError: false,
      result: { content: [{ type: "text", text: "Secret table" }], details: surface },
    });
    expect(redactedEmitted).toHaveLength(1);
    expect(redactedEmitted[0].result).toBeUndefined();
  });

  it("Runtime.terminalWait skips editor events when mirror.dialogs is true and tracks them when false (JD-S3)", async () => {
    const makeRuntime = (mirrorDialogs: boolean) => {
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
      const rt = new Runtime(pi, ctx, baseConfig("http://127.0.0.1:1", { mirrorDialogs }), env, "startup", {
        connectionFactory: () => fakeConn as any,
        detectTheme: () => null,
      });
      rt.start();
      return { rt, sent };
    };

    const mirrored = makeRuntime(true);
    expect(mirrored.rt.mirror.dialogs).toBe(true);
    mirrored.rt.terminalWait({ kind: "editor", title: "Edit notes" }, true);
    mirrored.rt.terminalWait({ kind: "editor", title: "Edit notes" }, false);
    expect(mirrored.sent.filter((m) => m.t === "agent.event" && m.d?.e?.type === "terminal_wait")).toHaveLength(0);
    // Custom dialogs are still tracked when mirror.dialogs is true
    mirrored.rt.terminalWait({ kind: "custom", title: "Custom" }, true);
    mirrored.rt.terminalWait({ kind: "custom", title: "Custom" }, false);
    expect(mirrored.sent.filter((m) => m.t === "agent.event" && m.d?.e?.type === "terminal_wait")).toHaveLength(2);
    await mirrored.rt.dispose();

    const unmirrored = makeRuntime(false);
    expect(unmirrored.rt.mirror.dialogs).toBe(false);
    unmirrored.rt.terminalWait({ kind: "editor", title: "Edit notes" }, true);
    expect(unmirrored.rt.statuses.current).toBe("waiting_input");
    unmirrored.rt.terminalWait({ kind: "editor", title: "Edit notes" }, false);
    expect(unmirrored.rt.statuses.current).toBe("idle");
    const unmirroredWaits = unmirrored.sent.filter((m) => m.t === "agent.event" && m.d?.e?.type === "terminal_wait");
    expect(unmirroredWaits).toHaveLength(2);
    expect(unmirroredWaits[0]!.d.e).toMatchObject({ type: "terminal_wait", kind: "editor", active: true });
    expect(unmirroredWaits[1]!.d.e).toMatchObject({ type: "terminal_wait", kind: "editor", active: false });
    await unmirrored.rt.dispose();
  });
});
