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
import { envelope } from "../src/shared/protocol.ts";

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
});
