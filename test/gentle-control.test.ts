import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  AGENTS_SERVICE_CHANNEL,
  AGENTS_SERVICE_SCHEMA,
  PROFILES_SERVICE_CHANNEL,
  PROFILES_SERVICE_SCHEMA,
  REVIEW_SERVICE_CHANNEL,
  REVIEW_SERVICE_SCHEMA,
  YOLO_HOST_UI_CHANNEL,
  handleGentleControl,
} from "../src/extension/gentle-control.ts";
import { parseGentleMode } from "../src/extension/environment.ts";
import { routeInbound } from "../src/extension/inbound.ts";
import { Runtime } from "../src/extension/runtime.ts";
import { envelope } from "../src/shared/protocol.ts";
import { baseConfig, makeCtx, makePi, noEnv, waitUntil } from "./helpers.ts";

function fakePi(handlers: Record<string, (data: any) => void>) {
  return {
    events: {
      emit(channel: string, data: unknown) {
        handlers[channel]?.(data);
      },
    },
  };
}

describe("gentle-control", () => {
  it("parses super-yolo in parseGentleMode", () => {
    expect(parseGentleMode("Permissions: SUPER-YOLO")).toBe("super-yolo");
    expect(parseGentleMode("Permissions: AUTO")).toBe("auto");
    expect(parseGentleMode("Permissions: NORMAL")).toBe("normal");
    expect(parseGentleMode("Permissions: YOLO")).toBe("yolo");
  });

  it("routes agent.control in routeInbound", () => {
    const spy = vi.fn();
    const ok = routeInbound(
      envelope("agent.control", { reqId: "r1", deviceId: "d1", action: "get_state" }),
      {
        userMessage: vi.fn(),
        agentControl: spy,
        abort: vi.fn(),
        promptAnswer: vi.fn(),
        promptCancel: vi.fn(),
        resync: vi.fn(),
      },
    );
    expect(ok).toBe(true);
    expect(spy).toHaveBeenCalledWith({ reqId: "r1", deviceId: "d1", action: "get_state" });
  });

  it("blocks all control actions when redactContent is true", async () => {
    const emit = vi.fn();
    const res = await handleGentleControl(
      { events: { emit } },
      {},
      { reqId: "r1", deviceId: "d1", action: "set_permission_mode", mode: "yolo" },
      { redactContent: true },
    );
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/redactContent/i);
    expect(emit).not.toHaveBeenCalled();
  });

  it("reads permissions, review, and whitelisted subagents and disposes every owner service", async () => {
    const yoloDispose = vi.fn();
    const reviewDispose = vi.fn();
    const agentsDispose = vi.fn();

    const pi = fakePi({
      [YOLO_HOST_UI_CHANNEL]: ({ respond }) => {
        respond({
          read: async () => "OFF",
          readSnapshot: async () => ({ yolo: "OFF", mode: "auto", defaultMode: "normal" }),
          setMode: async () => true,
          toggle: async () => {},
          observe: () => () => {},
          dispose: yoloDispose,
        });
      },
      [REVIEW_SERVICE_CHANNEL]: ({ respond }) => {
        respond({
          schema: REVIEW_SERVICE_SCHEMA,
          read: async () => ({
            kind: "status",
            status: { global: "on", cloneLocal: "", effective: "on", source: "global" },
          }),
          write: async () => ({ kind: "unavailable" }),
          dispose: reviewDispose,
        });
      },
      [AGENTS_SERVICE_CHANNEL]: ({ respond }) => {
        respond({
          schema: AGENTS_SERVICE_SCHEMA,
          read: () => ({
            sessionId: "sess-1",
            agents: [
              {
                id: "t1",
                agent: "research",
                status: "running",
                model: "claude-sonnet",
                lastStep: "writing",
                usage: { total: 1200, cost: 0.005, input: 800, output: 400 },
                turns: 3,
                toolCalls: 5,
                activeTool: "read",
                // Extra sensitive fields that MUST NOT leak
                prompt: "SECRET_PROMPT",
                cwd: "/home/secret",
              },
              {
                id: "t2",
                agent: "bad-tool",
                status: "running",
                model: "gpt-5",
                lastStep: "running",
                usage: { total: Number.NaN, cost: -5 },
                activeTool: "bad tool name with spaces!",
              },
            ],
          }),
          cancel: () => ({ kind: "not_found" }),
          dispose: agentsDispose,
        });
      },
    });

    const res = await handleGentleControl(
      pi,
      {},
      { reqId: "r-get", deviceId: "d1", action: "get_state" },
      { redactContent: false, discoveryTimeoutMs: 20 },
    );

    expect(res.ok).toBe(true);
    expect(res.permissions).toEqual({ available: true, mode: "auto", defaultMode: "normal", yolo: false });
    expect(res.review).toEqual({
      available: true,
      effective: "enabled",
      source: "global",
      scopes: { global: "enabled", clone: "unset" },
    });
    expect(res.subagents?.available).toBe(true);
    expect(res.subagents?.items).toHaveLength(2);
    expect(res.subagents?.items[0]).toEqual({
      id: "t1",
      agent: "research",
      status: "running",
      model: "claude-sonnet",
      lastStep: "writing",
      usage: { total: 1200, cost: 0.005, input: 800, output: 400 },
      turns: 3,
      toolCalls: 5,
      activeTool: "read",
    });
    expect((res.subagents?.items[0] as any).prompt).toBeUndefined();
    expect((res.subagents?.items[0] as any).cwd).toBeUndefined();
    expect(res.subagents?.items[1]?.usage).toEqual({ total: 0, cost: 0 });
    expect(res.subagents?.items[1]?.activeTool).toBeUndefined();

    expect(yoloDispose).toHaveBeenCalledTimes(1);
    expect(reviewDispose).toHaveBeenCalledTimes(1);
    expect(agentsDispose).toHaveBeenCalledTimes(1);
  });

  it("changes permission mode, review mode, and cancels subagent with disposal guarantees", async () => {
    let currentMode: "normal" | "auto" | "yolo" | "super-yolo" = "normal";
    const yoloDispose = vi.fn();
    const reviewDispose = vi.fn();
    const agentsDispose = vi.fn();
    const writeSpy = vi.fn(async ({ enabled, scope }: { enabled: boolean; scope: "clone" | "global" }) => ({
      kind: "status" as const,
      status: {
        global: scope === "global" ? (enabled ? "on" : "off") : "on",
        cloneLocal: scope === "clone" ? (enabled ? "on" : "off") : "",
        effective: enabled ? "on" : "off",
        source: scope === "clone" ? "clone_local" : "global",
      },
    }));
    const cancelSpy = vi.fn((id: string) =>
      id === "t1"
        ? { kind: "ok" as const, requested: true, changed: false }
        : { kind: "not_found" as const },
    );

    const pi = fakePi({
      [YOLO_HOST_UI_CHANNEL]: ({ respond }) => {
        respond({
          read: async () => (currentMode === "yolo" || currentMode === "super-yolo" ? "ON" : "OFF"),
          readSnapshot: async () => ({
            yolo: currentMode === "yolo" || currentMode === "super-yolo" ? "ON" : "OFF",
            mode: currentMode,
            defaultMode: "normal",
          }),
          setMode: async (m: typeof currentMode) => {
            currentMode = m;
            return true;
          },
          toggle: async () => {},
          observe: () => () => {},
          dispose: yoloDispose,
        });
      },
      [REVIEW_SERVICE_CHANNEL]: ({ respond }) => {
        respond({
          schema: REVIEW_SERVICE_SCHEMA,
          read: async () => ({ kind: "unavailable" }),
          write: writeSpy,
          dispose: reviewDispose,
        });
      },
      [AGENTS_SERVICE_CHANNEL]: ({ respond }) => {
        respond({
          schema: AGENTS_SERVICE_SCHEMA,
          read: () => ({ sessionId: "s1", agents: [] }),
          cancel: cancelSpy,
          dispose: agentsDispose,
        });
      },
    });

    const pRes = await handleGentleControl(
      pi,
      {},
      { reqId: "r-perm", deviceId: "d1", action: "set_permission_mode", mode: "super-yolo" },
      { redactContent: false, discoveryTimeoutMs: 20 },
    );
    expect(pRes.ok).toBe(true);
    expect(pRes.permissions).toEqual({
      available: true,
      mode: "super-yolo",
      defaultMode: "normal",
      yolo: true,
    });
    expect(yoloDispose).toHaveBeenCalledTimes(1);

    const revRes = await handleGentleControl(
      pi,
      {},
      { reqId: "r-rev", deviceId: "d1", action: "set_review_mode", enabled: false, scope: "clone" },
      { redactContent: false, discoveryTimeoutMs: 20 },
    );
    expect(revRes.ok).toBe(true);
    expect(writeSpy).toHaveBeenCalledWith({ enabled: false, scope: "clone" });
    expect(revRes.review).toEqual({
      available: true,
      effective: "disabled",
      source: "clone",
      scopes: { global: "enabled", clone: "disabled" },
    });
    expect(reviewDispose).toHaveBeenCalledTimes(1);

    const cancelOk = await handleGentleControl(
      pi,
      {},
      { reqId: "r-c1", deviceId: "d1", action: "cancel_subagent", taskId: "t1" },
      { redactContent: false, discoveryTimeoutMs: 20 },
    );
    expect(cancelOk.ok).toBe(true);
    expect(cancelOk.cancelled).toEqual({ taskId: "t1", requested: true, changed: false });

    const cancelMissing = await handleGentleControl(
      pi,
      {},
      { reqId: "r-c2", deviceId: "d1", action: "cancel_subagent", taskId: "missing" },
      { redactContent: false, discoveryTimeoutMs: 20 },
    );
    expect(cancelMissing.ok).toBe(false);
    expect(cancelMissing.error).toMatch(/not found/i);
    expect(agentsDispose).toHaveBeenCalledTimes(2);
  });

  it("ignores wrong schema responders and disposes late responders", async () => {
    const lateDispose = vi.fn();
    const pi = fakePi({
      [REVIEW_SERVICE_CHANNEL]: ({ respond }) => {
        respond({ schema: "wrong-schema/v99", read: vi.fn(), write: vi.fn(), dispose: vi.fn() });
        setTimeout(() => {
          respond({
            schema: REVIEW_SERVICE_SCHEMA,
            read: async () => ({ kind: "unavailable" }),
            write: async () => ({ kind: "unavailable" }),
            dispose: lateDispose,
          });
        }, 30);
      },
    });

    const res = await handleGentleControl(
      pi,
      {},
      { reqId: "r-late", deviceId: "d1", action: "get_state" },
      { redactContent: false, discoveryTimeoutMs: 10 },
    );
    expect(res.ok).toBe(true);
    expect(res.review?.available).toBe(false);
    await new Promise((r) => setTimeout(r, 50));
    expect(lateDispose).toHaveBeenCalledTimes(1);
  });

  it("handles apply_profile confirmation flow, clear_profile, and whitelisted list_sessions/switch_session", async () => {
    const tmpCfg = fs.mkdtempSync(path.join(os.tmpdir(), "rp-profiles-"));
    try {
      fs.writeFileSync(
        path.join(tmpCfg, "profiles.json"),
        JSON.stringify({
          kind: "gentle-pi.agent_model_profiles",
          version: 1,
          active: "default",
          profiles: { default: {}, "fast-local": {} },
        }),
      );

      const profileDispose = vi.fn();
      const applySpy = vi.fn(async ({ profile, confirmation }: { profile: string; confirmation?: string }) => {
        if (!confirmation) {
          return {
            status: "confirmation_required" as const,
            title: "Apply profile",
            message: `Switch to ${profile}?`,
            confirmation: "tok-123",
          };
        }
        return {
          status: "applied" as const,
          notes: [{ level: "info" as const, text: "Applied cleanly" }],
        };
      });
      const clearSpy = vi.fn(async () => ({ status: "cleared" as const }));

      const pi = fakePi({
        [PROFILES_SERVICE_CHANNEL]: ({ respond }) => {
          respond({
            schema: PROFILES_SERVICE_SCHEMA,
            apply: applySpy,
            clear: clearSpy,
            dispose: profileDispose,
          });
        },
      });

      const switchSpy = vi.fn(async () => {});
      const ctx = {
        cwd: "/home/dev/RemotePi",
        sessionManager: {
          getCwd: () => "/home/dev/RemotePi",
          getSessionDir: () => "/tmp/sessions",
          getSessionId: () => "sess-1",
        },
        switchSession: switchSpy,
      };
      const sessionManager = {
        list: async () => [
          {
            id: "sess-1",
            cwd: "/home/dev/RemotePi",
            path: "/secret/path/sess-1.jsonl",
            name: "Main work",
            modified: 1_760_342_400_000,
            messageCount: 10,
            firstMessage: "Build phase 4",
          },
          {
            id: "sess-2",
            cwd: "/home/dev/RemotePi",
            modified: 1_760_342_500_000,
            firstMessage: "Polish features",
          },
        ],
        listAll: async () => [],
        findById: (_cwd: string, id: string) => (id === "sess-2" ? "/tmp/sessions/sess-2.jsonl" : undefined),
      };

      const stateRes = await handleGentleControl(
        pi,
        ctx,
        { reqId: "r-st", deviceId: "d1", action: "get_state" },
        { redactContent: false, discoveryTimeoutMs: 20, env: { GENTLE_SHELL_CONFIG_HOME: tmpCfg }, sessionManager },
      );
      expect(stateRes.ok).toBe(true);
      expect(stateRes.profiles).toEqual({ available: true, active: "default", items: ["default", "fast-local"] });
      expect(stateRes.sessions?.available).toBe(true);
      expect(stateRes.sessions?.canSwitch).toBe(true);
      expect(stateRes.sessions?.items.map((s) => s.id)).toEqual(["sess-2", "sess-1"]);
      expect(stateRes.sessions?.items[1]?.project).toBe("RemotePi");
      expect((stateRes.sessions?.items[1] as any).path).toBeUndefined();
      expect((stateRes.sessions?.items[1] as any).cwd).toBeUndefined();

      const confirmRes = await handleGentleControl(
        pi,
        ctx,
        { reqId: "r-p1", deviceId: "d1", action: "apply_profile", profile: "fast-local", profileMode: "session" },
        { redactContent: false, discoveryTimeoutMs: 20, env: { GENTLE_SHELL_CONFIG_HOME: tmpCfg } },
      );
      expect(confirmRes.ok).toBe(true);
      expect(confirmRes.profileResult?.status).toBe("confirmation_required");
      expect(confirmRes.profileResult?.confirmation).toBe("tok-123");

      const appliedRes = await handleGentleControl(
        pi,
        ctx,
        {
          reqId: "r-p2",
          deviceId: "d1",
          action: "apply_profile",
          profile: "fast-local",
          profileMode: "session",
          confirmation: "tok-123",
        },
        { redactContent: false, discoveryTimeoutMs: 20, env: { GENTLE_SHELL_CONFIG_HOME: tmpCfg } },
      );
      expect(appliedRes.ok).toBe(true);
      expect(appliedRes.profileResult?.status).toBe("applied");

      const clearRes = await handleGentleControl(
        pi,
        ctx,
        { reqId: "r-cl", deviceId: "d1", action: "clear_profile" },
        { redactContent: false, discoveryTimeoutMs: 20, env: { GENTLE_SHELL_CONFIG_HOME: tmpCfg } },
      );
      expect(clearRes.ok).toBe(true);
      expect(clearRes.profileResult?.status).toBe("cleared");
      expect(profileDispose).toHaveBeenCalledTimes(4);

      const swRes = await handleGentleControl(
        pi,
        ctx,
        { reqId: "r-sw", deviceId: "d1", action: "switch_session", sessionId: "sess-2" },
        { redactContent: false, discoveryTimeoutMs: 20, sessionManager },
      );
      expect(swRes.ok).toBe(true);
      expect(switchSpy).toHaveBeenCalledWith("/tmp/sessions/sess-2.jsonl");
    } finally {
      fs.rmSync(tmpCfg, { recursive: true, force: true });
    }
  });

  it("returns cancelled error when switchSession resolves with { cancelled: true } (JD-C1)", async () => {
    const ctx = {
      cwd: "/home/dev/RemotePi",
      sessionManager: {
        getCwd: () => "/home/dev/RemotePi",
        getSessionDir: () => "/tmp/sessions",
        getSessionId: () => "sess-1",
      },
      switchSession: vi.fn(async () => ({ cancelled: true })),
    };
    const sessionManager = {
      list: async () => [],
      listAll: async () => [],
      findById: (_cwd: string, id: string) => (id === "sess-2" ? "/tmp/sessions/sess-2.jsonl" : undefined),
    };
    const res = await handleGentleControl(
      { events: { emit: vi.fn() } },
      ctx,
      { reqId: "r-cancel-sw", deviceId: "d1", action: "switch_session", sessionId: "sess-2" },
      { redactContent: false, discoveryTimeoutMs: 20, sessionManager },
    );
    expect(res).toEqual({
      reqId: "r-cancel-sw",
      ok: false,
      action: "switch_session",
      error: "Session switch was cancelled",
    });
  });

  it("flushes switch_session result once before conn.stop() when Runtime disposes during switch (JD-C1)", async () => {
    const events: Array<{ op: string; t?: string; d?: any }> = [];
    let onMessage!: (env: any) => void;
    const fakeConn = {
      connected: true,
      transportName: "ws" as const,
      start: vi.fn(),
      stop: vi.fn(() => events.push({ op: "stop" })),
      send: (t: string, d: any) => events.push({ op: "send", t, d }),
      sendDirect: (t: string, d: any) => events.push({ op: "sendDirect", t, d }),
      whenConnected: async () => true,
    };
    const { pi } = makePi();
    let resolveSwitch!: (v: unknown) => void;
    const ctx = makeCtx({ sessionId: "sess-old" });
    ctx.sessionManager.getCwd = () => "/home/dev/RemotePi";
    ctx.sessionManager.getSessionDir = () => "/tmp/sessions";
    ctx.switchSession = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveSwitch = resolve;
        }),
    );
    const sessionManager = {
      list: async () => [],
      listAll: async () => [],
      findById: (_cwd: string, id: string) => (id === "sess-new" ? "/tmp/sessions/sess-new.jsonl" : undefined),
    };

    const rt = new Runtime(pi, ctx, baseConfig("http://127.0.0.1:1"), noEnv, "startup", {
      connectionFactory: (opts) => {
        onMessage = opts.onMessage;
        return fakeConn as any;
      },
      detectTheme: () => null,
      sessionManager,
    });
    rt.start();

    onMessage(envelope("agent.control", { reqId: "r-sw-dispose", deviceId: "d1", action: "switch_session", sessionId: "sess-new" }));
    await waitUntil(() => ctx.switchSession.mock.calls.length === 1, 2000, "switchSession called");

    await rt.dispose();
    resolveSwitch({ cancelled: false });
    await new Promise((r) => setTimeout(r, 20));

    const results = events.filter((e) => e.op === "sendDirect" && e.t === "agent.control.result");
    expect(results).toHaveLength(1);
    expect(results[0]!.d).toEqual({
      reqId: "r-sw-dispose",
      agentId: rt.agentId,
      ok: true,
      action: "switch_session",
    });
    const resultIdx = events.indexOf(results[0]!);
    const stopIdx = events.findIndex((e) => e.op === "stop");
    expect(stopIdx).toBeGreaterThan(resultIdx);
  });

  it("propagates set_permission_mode safely on longpoll and ws and attaches agentId to agent.control.result (JD-S1, JD-S2)", async () => {
    for (const transport of ["longpoll", "ws"] as const) {
      const sentDirect: Array<{ t: string; d: any }> = [];
      let onMessage!: (env: any) => void;
      const fakeConn = {
        connected: true,
        transportName: transport,
        start: vi.fn(),
        stop: vi.fn(),
        send: vi.fn(),
        sendDirect: (t: string, d: any) => sentDirect.push({ t, d }),
        whenConnected: async () => true,
      };
      const { pi, events } = makePi();
      let mode = "normal";
      events.on(YOLO_HOST_UI_CHANNEL, ({ respond }: any) => {
        respond({
          read: async () => (mode === "yolo" || mode === "super-yolo" ? "ON" : "OFF"),
          readSnapshot: async () => ({ yolo: "ON", mode, defaultMode: "normal" }),
          setMode: async (m: string) => {
            mode = m;
            return true;
          },
          toggle: async () => {},
          observe: () => () => {},
          dispose: vi.fn(),
        });
      });

      const rt = new Runtime(pi, makeCtx({ sessionId: `sess-${transport}` }), baseConfig("http://127.0.0.1:1"), noEnv, "startup", {
        connectionFactory: (opts) => {
          onMessage = opts.onMessage;
          return fakeConn as any;
        },
        detectTheme: () => null,
      });
      rt.start();

      onMessage(envelope("agent.control", { reqId: `r-mode-${transport}`, deviceId: "d1", action: "set_permission_mode", mode: "super-yolo" }));
      await waitUntil(() => sentDirect.some((m) => m.t === "agent.control.result"), 2000, "control result");

      const statusMsg = sentDirect.find((m) => m.t === "agent.statuses");
      expect(statusMsg?.d?.items?.["gentle:mode"]).toBe("Permissions: SUPER-YOLO");

      const helloMsg = sentDirect.find((m) => m.t === "agent.hello");
      if (transport === "longpoll") {
        expect(helloMsg).toBeUndefined();
      } else {
        expect(helloMsg).toBeDefined();
        expect(helloMsg?.d?.gentle?.mode).toBe("super-yolo");
      }

      const resultMsg = sentDirect.find((m) => m.t === "agent.control.result");
      expect(resultMsg?.d).toMatchObject({
        reqId: `r-mode-${transport}`,
        agentId: rt.agentId,
        ok: true,
        action: "set_permission_mode",
      });

      await rt.dispose();
    }
  });

  it("passes undefined to listAll when usesDefaultSessionDir is true or absent, and sessionDir when false (JD-S6)", async () => {
    const listAll = vi.fn(async () => []);
    const sessionManager = {
      list: vi.fn(async () => []),
      listAll,
      findById: () => undefined,
    };

    const defaultCtx = {
      cwd: "/home/dev/RemotePi",
      sessionManager: {
        getCwd: () => "/home/dev/RemotePi",
        getSessionDir: () => "/home/dev/.pi/sessions/--home-dev-RemotePi--",
        getSessionId: () => "s1",
        usesDefaultSessionDir: () => true,
      },
    };
    await handleGentleControl(
      { events: { emit: vi.fn() } },
      defaultCtx,
      { reqId: "r-all-default", deviceId: "d1", action: "list_sessions", sessionScope: "all" },
      { redactContent: false, discoveryTimeoutMs: 20, sessionManager },
    );
    expect(listAll).toHaveBeenLastCalledWith(undefined);

    const customCtx = {
      cwd: "/home/dev/RemotePi",
      sessionManager: {
        getCwd: () => "/home/dev/RemotePi",
        getSessionDir: () => "/custom/sessions",
        getSessionId: () => "s1",
        usesDefaultSessionDir: () => false,
      },
    };
    await handleGentleControl(
      { events: { emit: vi.fn() } },
      customCtx,
      { reqId: "r-all-custom", deviceId: "d1", action: "list_sessions", sessionScope: "all" },
      { redactContent: false, discoveryTimeoutMs: 20, sessionManager },
    );
    expect(listAll).toHaveBeenLastCalledWith("/custom/sessions");
  });

  it("rejects confirmation_required when profile confirmation token is blank (JD-S4)", async () => {
    const pi = fakePi({
      [PROFILES_SERVICE_CHANNEL]: ({ respond }) => {
        respond({
          schema: PROFILES_SERVICE_SCHEMA,
          apply: async () => ({
            status: "confirmation_required" as const,
            title: "Confirm",
            message: "Apply?",
            confirmation: "   ",
          }),
          dispose: vi.fn(),
        });
      },
    });
    const res = await handleGentleControl(
      pi,
      {},
      { reqId: "r-blank-tok", deviceId: "d1", action: "apply_profile", profile: "fast-local", profileMode: "session" },
      { redactContent: false, discoveryTimeoutMs: 20, env: {}, homeDir: "/nonexistent-rp-test-home" },
    );
    expect(res.ok).toBe(false);
    expect(res.error).toBe("Profile confirmation token missing");
  });
});
