import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, type RpConfig } from "../src/extension/config.ts";
import { AgyGateServer } from "../src/host/bridge/gate-server.ts";
import { installClaudeHooks, runClaudeHook } from "../src/host/bridge/claude-hooks.ts";
import { makeTestSocketPath, rmTmpDir } from "./helpers.ts";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmTmpDir(tmpDirs.pop()!);
  }
});

function makeCfg(overrides: Partial<RpConfig> = {}): RpConfig {
  return {
    ...DEFAULT_CONFIG,
    enabled: true,
    relayUrl: "https://relay.example.com",
    machineId: "m1",
    machineToken: "rpm_test_secret_token",
    ...overrides,
  };
}

describe("Claude Code PreToolUse hook", () => {
  it("defers non-Bash tools to ask and allows safe Bash commands without touching the gate socket", async () => {
    const cfg = makeCfg();
    const readRes = await runClaudeHook(
      cfg,
      JSON.stringify({ session_id: "claude-1", tool_name: "Read", tool_input: { file_path: "/tmp/a.ts" } }),
      "/nonexistent/rp-gate.sock",
    );
    expect(readRes).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "ask",
      },
    });

    const safeBash = await runClaudeHook(
      cfg,
      JSON.stringify({ session_id: "claude-1", tool_name: "Bash", tool_input: { command: "git status" } }),
      "/nonexistent/rp-gate.sock",
    );
    expect(safeBash).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
      },
    });
  });

  it("fails closed to ask on malformed JSON, empty command, unsafe session_id, disabled config, or unreachable socket", async () => {
    const cfg = makeCfg();

    const malformed = await runClaudeHook(cfg, "{not-json", "/nonexistent/rp-gate.sock");
    expect(malformed.hookSpecificOutput.permissionDecision).toBe("ask");

    const missingCmd = await runClaudeHook(
      cfg,
      JSON.stringify({ session_id: "claude-1", tool_name: "Bash", tool_input: {} }),
      "/nonexistent/rp-gate.sock",
    );
    expect(missingCmd.hookSpecificOutput.permissionDecision).toBe("ask");

    const badSession = await runClaudeHook(
      cfg,
      JSON.stringify({ session_id: "../escape", tool_name: "Bash", tool_input: { command: "rm -rf /tmp/foo" } }),
      "/nonexistent/rp-gate.sock",
    );
    expect(badSession.hookSpecificOutput.permissionDecision).toBe("ask");

    const disabled = await runClaudeHook(
      makeCfg({ enabled: false }),
      JSON.stringify({ session_id: "claude-1", tool_name: "Bash", tool_input: { command: "rm -rf /tmp/foo" } }),
      "/nonexistent/rp-gate.sock",
    );
    expect(disabled.hookSpecificOutput.permissionDecision).toBe("ask");

    const offline = await runClaudeHook(
      cfg,
      JSON.stringify({ session_id: "claude-1", tool_name: "Bash", tool_input: { command: "rm -rf /tmp/foo" } }),
      "/nonexistent/rp-gate.sock",
    );
    expect(offline.hookSpecificOutput.permissionDecision).toBe("ask");

    // Non-object JSON, missing/empty/non-string tool_name, and non-string tool_input.command must NEVER fail open
    for (const badInput of [
      "null",
      "[]",
      "\"Bash\"",
      "{}",
      JSON.stringify({ session_id: "c1", tool_input: { command: "rm -rf /" } }),
      JSON.stringify({ session_id: "c1", tool_name: "   ", tool_input: { command: "rm -rf /" } }),
      JSON.stringify({ session_id: "c1", tool_name: 123, tool_input: { command: "rm -rf /" } }),
      JSON.stringify({ session_id: "c1", tool_name: "Bash", tool_input: { command: { x: 1 } } }),
      JSON.stringify({ session_id: "c1", tool_name: "Bash", tool_input: { command: ["rm", "-rf", "/"] } }),
      JSON.stringify({ session_id: "c1", tool_name: "Bash", tool_input: ["rm -rf /"] }),
    ]) {
      const res = await runClaudeHook(cfg, badInput, "/nonexistent/rp-gate.sock");
      expect(res.hookSpecificOutput.permissionDecision, `expected ask for ${badInput}`).toBe("ask");
    }
  });

  it("authenticates dangerous Bash commands against AgyGateServer with agent='claude' and relays allow/deny decisions", async () => {
    const dir = makeTmp("rp-claude-gate-");
    const sockPath = makeTestSocketPath(dir, "gate.sock");
    const cfg = makeCfg();

    const seen: Array<{ agent?: string; conversationId: string; command: string }> = [];
    let nextDecision: { decision: "allow" | "deny" | "ask"; reason?: string } = { decision: "allow" };

    const server = new AgyGateServer({
      sockPath,
      token: cfg.machineToken!,
      onRequest: async (req) => {
        seen.push({ agent: req.agent, conversationId: req.conversationId, command: req.command });
        return nextDecision;
      },
    });
    server.start();
    await new Promise((r) => setTimeout(r, 40));

    try {
      const allowOut = await runClaudeHook(
        cfg,
        JSON.stringify({
          session_id: "claude-sess-42",
          cwd: "/workspace/app",
          transcript_path: "/home/user/.claude/projects/-workspace-app/claude-sess-42.jsonl",
          tool_name: "Bash",
          tool_input: { command: "rm -rf /tmp/demo" },
        }),
        sockPath,
      );
      expect(allowOut).toEqual({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
        },
      });
      expect(seen[0]).toEqual({
        agent: "claude",
        conversationId: "claude-sess-42",
        command: "rm -rf /tmp/demo",
      });

      nextDecision = { decision: "deny", reason: "Denied from mobile" };
      const denyOut = await runClaudeHook(
        cfg,
        JSON.stringify({
          session_id: "claude-sess-42",
          tool_name: "Bash",
          tool_input: { command: "git push --force origin main" },
        }),
        sockPath,
      );
      expect(denyOut).toEqual({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: "Denied from mobile",
        },
      });

      // Wrong token must fail closed to "ask" (unauthenticated IPC rejected)
      const badTokenOut = await runClaudeHook(
        makeCfg({ machineToken: "wrong_token" }),
        JSON.stringify({
          session_id: "claude-sess-42",
          tool_name: "Bash",
          tool_input: { command: "rm -rf /tmp/demo" },
        }),
        sockPath,
      );
      expect(badTokenOut.hookSpecificOutput.permissionDecision).toBe("ask");
      expect(seen).toHaveLength(2);
    } finally {
      server.stop();
    }
  });

  it("installs PreToolUse Bash hook into ~/.claude/settings.json idempotently while preserving existing settings and hooks", () => {
    const home = makeTmp("rp-claude-install-");
    const claudeDir = path.join(home, ".claude");
    fs.mkdirSync(claudeDir, { recursive: true });
    const settingsFile = path.join(claudeDir, "settings.json");

    const initial = {
      model: "claude-opus-4-6",
      theme: "dark",
      hooks: {
        UserPromptSubmit: [{ matcher: "", hooks: [{ type: "command", command: "echo prompt" }] }],
        PreToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "echo existing-pre" }] }],
      },
    };
    fs.writeFileSync(settingsFile, JSON.stringify(initial, null, 2));

    const outPath = installClaudeHooks("/usr/bin/node", "/opt/rp/main.js", home, "linux");
    expect(outPath).toBe(settingsFile);

    const after1 = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
    expect(after1.model).toBe("claude-opus-4-6");
    expect(after1.theme).toBe("dark");
    expect(after1.hooks.UserPromptSubmit).toEqual(initial.hooks.UserPromptSubmit);
    expect(after1.hooks.PreToolUse).toHaveLength(2);
    expect(after1.hooks.PreToolUse[0]).toEqual(initial.hooks.PreToolUse[0]);
    expect(after1.hooks.PreToolUse[1]).toMatchObject({
      matcher: "Bash",
      hooks: [{ type: "command", command: "'/usr/bin/node' '/opt/rp/main.js' claude-hook PreToolUse" }],
    });

    // Re-running updates in place without duplicating
    installClaudeHooks("/usr/local/bin/node", "/opt/rp/v2/main.js", home, "linux");
    const after2 = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
    expect(after2.hooks.PreToolUse).toHaveLength(2);
    expect(after2.hooks.PreToolUse[1].hooks[0].command).toBe(
      "'/usr/local/bin/node' '/opt/rp/v2/main.js' claude-hook PreToolUse",
    );

    // Corrupt settings.json or malformed hooks structure must throw instead of clobbering user config
    fs.writeFileSync(settingsFile, JSON.stringify({ hooks: "not-an-object" }));
    expect(() => installClaudeHooks("/usr/bin/node", "/opt/rp/main.js", home, "linux")).toThrow();

    fs.writeFileSync(settingsFile, JSON.stringify({ hooks: { PreToolUse: "not-an-array" } }));
    expect(() => installClaudeHooks("/usr/bin/node", "/opt/rp/main.js", home, "linux")).toThrow();

    fs.writeFileSync(settingsFile, "{corrupt json");
    expect(() => installClaudeHooks("/usr/bin/node", "/opt/rp/main.js", home, "linux")).toThrow();
    expect(fs.readFileSync(settingsFile, "utf8")).toBe("{corrupt json");
  });

  it("preserves co-located non-RP user hooks in the same PreToolUse entry across repeated installs", () => {
    const home = makeTmp("rp-claude-colocated-");
    const claudeDir = path.join(home, ".claude");
    fs.mkdirSync(claudeDir, { recursive: true });
    const settingsFile = path.join(claudeDir, "settings.json");

    const userBashHook = { type: "command", command: "/usr/local/bin/audit-bash.sh", timeout: 30 };
    const userSharedHook = { type: "command", command: "/usr/local/bin/audit-all.sh" };
    const staleRpHook = {
      type: "command",
      command: "'/old/node' '/old/main.js' claude-hook PreToolUse",
      timeout: 180,
    };

    const initial = {
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            customFlag: true,
            hooks: [userBashHook, staleRpHook],
          },
          {
            matcher: "Bash|Write",
            hooks: [staleRpHook, userSharedHook],
          },
        ],
      },
    };
    fs.writeFileSync(settingsFile, JSON.stringify(initial, null, 2));

    installClaudeHooks("/usr/bin/node", "/opt/rp/v1/main.js", home, "linux");
    const after1 = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
    expect(after1.hooks.PreToolUse).toHaveLength(3);
    expect(after1.hooks.PreToolUse[0]).toEqual({
      matcher: "Bash",
      customFlag: true,
      hooks: [userBashHook],
    });
    expect(after1.hooks.PreToolUse[1]).toEqual({
      matcher: "Bash|Write",
      hooks: [userSharedHook],
    });
    expect(after1.hooks.PreToolUse[2]).toMatchObject({
      matcher: "Bash",
      hooks: [{ type: "command", command: "'/usr/bin/node' '/opt/rp/v1/main.js' claude-hook PreToolUse" }],
    });

    // Repeated install remains idempotent and preserves all non-RP user hooks
    installClaudeHooks("/usr/bin/node", "/opt/rp/v2/main.js", home, "linux");
    const after2 = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
    expect(after2.hooks.PreToolUse).toHaveLength(3);
    expect(after2.hooks.PreToolUse[0]).toEqual(after1.hooks.PreToolUse[0]);
    expect(after2.hooks.PreToolUse[1]).toEqual(after1.hooks.PreToolUse[1]);
    expect(after2.hooks.PreToolUse[2]).toMatchObject({
      matcher: "Bash",
      hooks: [{ type: "command", command: "'/usr/bin/node' '/opt/rp/v2/main.js' claude-hook PreToolUse" }],
    });
  });

  it("fails closed to ask for non-Bash and Bash tools when gate mode is off", async () => {
    const offCfg = makeCfg({
      gate: {
        ...DEFAULT_CONFIG.gate,
        mode: "off",
      },
    });

    const readRes = await runClaudeHook(
      offCfg,
      JSON.stringify({ session_id: "claude-off-1", tool_name: "Read", tool_input: { file_path: "/tmp/a.ts" } }),
      "/nonexistent/rp-gate.sock",
    );
    expect(readRes).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "ask",
      },
    });

    const bashRes = await runClaudeHook(
      offCfg,
      JSON.stringify({ session_id: "claude-off-1", tool_name: "Bash", tool_input: { command: "git status" } }),
      "/nonexistent/rp-gate.sock",
    );
    expect(bashRes).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "ask",
      },
    });
  });
});
