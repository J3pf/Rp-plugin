import { describe, expect, it, vi } from "vitest";
import { DESKTOP_RPC_COMMAND, DESKTOP_RPC_SCHEMA, DesktopRpcBridge } from "../src/extension/desktop-rpc.ts";
import { handleGentleControl } from "../src/extension/gentle-control.ts";

function makeRpcHarness(responder: (method: string, params: Record<string, any>) => { ok: boolean; data?: any; error?: any }) {
  const bridge = new DesktopRpcBridge();
  const pi = {
    events: { emit: () => {}, on: () => () => {} },
    getCommands: () => [{ name: "gentle:desktop", source: "extension" }],
    sendUserMessage: (content: string) => {
      if (!content.startsWith(`${DESKTOP_RPC_COMMAND} `)) return;
      const req = JSON.parse(content.slice(DESKTOP_RPC_COMMAND.length + 1));
      const resp = responder(req.method, req.params);
      queueMicrotask(() => {
        bridge.onWidget([
          JSON.stringify({
            schema: DESKTOP_RPC_SCHEMA,
            requestId: req.requestId,
            ok: resp.ok,
            ...(resp.data !== undefined ? { data: resp.data } : {}),
            ...(resp.error !== undefined ? { error: resp.error } : {}),
          }),
        ]);
      });
    },
    setModel: async (m: any) => !!m,
  };
  return { bridge, pi };
}

describe("gentle-control v0.37 desktop-rpc & model registry", () => {
  it("lists jobs, fetches job output, gets session changes + diff, and reads subagent thread", async () => {
    const { bridge, pi } = makeRpcHarness((method, params) => {
      switch (method) {
        case "list_jobs":
          return {
            ok: true,
            data: {
              running: [{ id: "j1", label: "npm test", status: "running", elapsedMs: 1200 }],
              recent: [{ id: "j0", label: "tsc", status: "done", exitCode: 0 }],
            },
          };
        case "get_job_output":
          return { ok: true, data: { job: { id: params.id, label: "npm test", status: "running" }, output: "PASS", truncated: false } };
        case "get_changes":
          return {
            ok: true,
            data: {
              roots: [{ id: "main", label: "RemotePi" }],
              files: [{ root: "main", path: "src/app.ts", status: "modified", added: 10, deleted: 2 }],
              truncated: false,
            },
          };
        case "get_change_diff":
          return { ok: true, data: { root: params.root, path: params.path, diff: "@@ -1 +1 @@\n-a\n+b", truncated: false } };
        case "get_subagent_thread":
          return {
            ok: true,
            data: {
              id: params.id,
              version: 3,
              items: [{ kind: "tool", name: "bash", args: "npm test", running: false, output: "ok" }],
              truncated: false,
            },
          };
        case "set_background_subagents":
          return {
            ok: true,
            data: {
              status: params.confirmationToken ? "applied" : "confirmation_required",
              confirmationToken: params.confirmationToken ? undefined : "tok-bg-1",
              state: { effective: params.policy === "on", source: "project", capability: "ready" },
            },
          };
        default:
          return { ok: false, error: { code: "unknown", message: "unknown" } };
      }
    });

    const jobs = await handleGentleControl(pi as any, {}, { reqId: "r1", deviceId: "d1", action: "list_jobs" }, { redactContent: false, desktopRpc: bridge });
    expect(jobs.ok).toBe(true);
    expect(jobs.jobs?.running[0]).toMatchObject({ id: "j1", label: "npm test" });

    const out = await handleGentleControl(pi as any, {}, { reqId: "r2", deviceId: "d1", action: "get_job_output", jobId: "j1" }, { redactContent: false, desktopRpc: bridge });
    expect(out.ok).toBe(true);
    expect(out.jobOutput?.output).toBe("PASS");

    const changes = await handleGentleControl(pi as any, {}, { reqId: "r3", deviceId: "d1", action: "get_changes" }, { redactContent: false, desktopRpc: bridge });
    expect(changes.ok).toBe(true);
    expect(changes.changes?.files[0]).toMatchObject({ path: "src/app.ts", added: 10 });

    const diff = await handleGentleControl(
      pi as any,
      {},
      { reqId: "r4", deviceId: "d1", action: "get_change_diff", rootId: "main", filePath: "src/app.ts" },
      { redactContent: false, desktopRpc: bridge },
    );
    expect(diff.ok).toBe(true);
    expect(diff.changeDiff?.diff).toContain("+b");

    const thread = await handleGentleControl(
      pi as any,
      {},
      { reqId: "r5", deviceId: "d1", action: "get_subagent_thread", taskId: "sub-1" },
      { redactContent: false, desktopRpc: bridge },
    );
    expect(thread.ok).toBe(true);
    expect(thread.subagentThread?.items[0]).toMatchObject({ kind: "tool", name: "bash" });

    const bgAsk = await handleGentleControl(
      pi as any,
      {},
      { reqId: "r6", deviceId: "d1", action: "set_background_subagents", policy: "on" },
      { redactContent: false, desktopRpc: bridge },
    );
    expect(bgAsk.backgroundSubagents?.status).toBe("confirmation_required");
    expect(bgAsk.backgroundSubagents?.confirmation).toBe("tok-bg-1");

    // redactContent blocks job output, changes, and subagent thread
    const redacted = await handleGentleControl(
      pi as any,
      {},
      { reqId: "r7", deviceId: "d1", action: "get_changes" },
      { desktopRpc: bridge, redactContent: true },
    );
    expect(redacted.ok).toBe(false);
    bridge.dispose();
  });

  it("lists models with pricing from modelRegistry and applies set_model", async () => {
    const { pi } = makeRpcHarness(() => ({ ok: false }));
    const ctx = {
      model: { provider: "anthropic", id: "claude-sonnet-4-5" },
      modelRegistry: {
        getAvailable: () => [
          {
            provider: "anthropic",
            id: "claude-sonnet-4-5",
            name: "Claude Sonnet 4.5",
            reasoning: true,
            cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
          },
          {
            provider: "openai",
            id: "gpt-5.4",
            name: "GPT-5.4",
            reasoning: true,
            cost: { input: 2.5, output: 10 },
          },
        ],
      },
    };
    const listed = await handleGentleControl(pi as any, ctx, { reqId: "m1", deviceId: "d1", action: "list_models" }, { redactContent: false });
    expect(listed.ok).toBe(true);
    expect(listed.models?.items).toHaveLength(2);
    expect(listed.models?.items[0]).toMatchObject({ provider: "anthropic", inputCost: 3, outputCost: 15, active: true });

    const switched = await handleGentleControl(
      pi as any,
      ctx,
      {
        reqId: "m2",
        deviceId: "d1",
        action: "set_model",
        provider: "openai",
        modelId: "gpt-5.4",
      },
      { redactContent: false },
    );
    expect(switched.ok).toBe(true);
    expect(switched.models?.activeModelId).toBe("gpt-5.4");
    expect(switched.models?.items.find((i) => i.id === "gpt-5.4")?.active).toBe(true);
  });

  it("blocks secret paths and traversal in get_changes and get_change_diff without invoking desktopRpc", async () => {
    const responder = vi.fn((method: string, params: Record<string, any>) => {
      if (method === "get_changes") {
        return {
          ok: true,
          data: {
            roots: [{ id: "main", label: "RemotePi" }],
            files: [
              { root: "main", path: ".env", status: "modified", added: 1, deleted: 0 },
              { root: "main", path: "app/google-services.json", status: "modified" },
              { root: "main", path: "../.ssh/id_rsa", status: "modified" },
              { root: "main", path: "src/app.ts", status: "modified", added: 4, deleted: 1 },
            ],
            truncated: false,
          },
        };
      }
      return { ok: true, data: { root: params.root, path: params.path, diff: "secret", truncated: false } };
    });
    const { bridge, pi } = makeRpcHarness(responder);

    const changes = await handleGentleControl(
      pi as any,
      {},
      { reqId: "sec-1", deviceId: "d1", action: "get_changes" },
      { redactContent: false, desktopRpc: bridge },
    );
    expect(changes.ok).toBe(true);
    expect(changes.changes?.files.map((f) => f.path)).toEqual(["src/app.ts"]);

    responder.mockClear();
    for (const badPath of [".env", "app/google-services.json", "../.ssh/id_rsa", "/etc/passwd", "a\0b"]) {
      const blocked = await handleGentleControl(
        pi as any,
        {},
        { reqId: "sec-2", deviceId: "d1", action: "get_change_diff", rootId: "main", filePath: badPath },
        { redactContent: false, desktopRpc: bridge },
      );
      expect(blocked.ok).toBe(false);
    }
    expect(responder).not.toHaveBeenCalled();
    bridge.dispose();
  });

  it("fails closed without sending /gentle:desktop user messages when extension command is unregistered", async () => {
    const bridge = new DesktopRpcBridge();
    const sendUserMessageA = vi.fn();
    const piEmpty = {
      events: { emit: () => {}, on: () => () => {} },
      getCommands: () => [],
      sendUserMessage: sendUserMessageA,
    };
    expect(await bridge.call(piEmpty, "list_jobs", {})).toBeNull();
    const resA = await handleGentleControl(
      piEmpty as any,
      {},
      { reqId: "compat-1", deviceId: "d1", action: "list_jobs" },
      { redactContent: false, desktopRpc: bridge },
    );
    expect(resA.ok).toBe(true);
    expect(resA.jobs).toEqual({ available: false, running: [], recent: [] });
    expect(sendUserMessageA).not.toHaveBeenCalled();

    const stateWithoutRpc = await handleGentleControl(
      piEmpty as any,
      {},
      { reqId: "compat-state-0", deviceId: "d1", action: "get_state" },
      { redactContent: false, desktopRpc: bridge },
    );
    expect(stateWithoutRpc.desktopRpcAvailable).toBe(false);

    const { bridge: bridgeReady, pi: piReady } = makeRpcHarness(() => ({ ok: true, data: {} }));
    const stateWithRpc = await handleGentleControl(
      piReady as any,
      {},
      { reqId: "compat-state-1", deviceId: "d1", action: "get_state" },
      { redactContent: false, desktopRpc: bridgeReady },
    );
    expect(stateWithRpc.desktopRpcAvailable).toBe(true);
    bridgeReady.dispose();

    const sendUserMessageB = vi.fn();
    const piNoGetCommands = {
      events: { emit: () => {}, on: () => () => {} },
      sendUserMessage: sendUserMessageB,
    };
    expect(await bridge.call(piNoGetCommands, "list_jobs", {})).toBeNull();
    expect(sendUserMessageB).not.toHaveBeenCalled();
    bridge.dispose();
  });
});
