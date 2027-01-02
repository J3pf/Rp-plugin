import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG, type RpConfig } from "../src/extension/config.ts";
import {
  clearAgyCatalogCache,
  handleHostAgyArtifacts,
  handleHostAgyCatalog,
  listAgyConversations,
  readAgySettingsSummary,
  updateAgySettingsKey,
} from "../src/host/agy-catalog.ts";
import { AgyTranscriptReader } from "../src/host/agy-transcript.ts";
import { parseAgyAskQuestionArgs, sanitizeWriteInText } from "../src/host/bridge/agy-ask-question.ts";
import { renameAgySessionControl } from "../src/host/bridge/agy-control-helpers.ts";
import {
  GATE_MAX_LINE_BYTES,
  canonicalOverwriteJson,
  isBypassPermissionsActive,
  requestGateSocketDecision,
  runAgyHook,
  signGatePayload,
  verifyGateSignature,
} from "../src/host/bridge/agy-hooks.ts";
import {
  normalizeAgyToolCalls,
  parseSystemWakeups,
  readTranscriptChunk,
} from "../src/host/bridge/agy-normalize.ts";
import {
  readTailBuffer,
  resolveAgyConversationLineage,
  resolveAgyParentConversationId,
} from "../src/host/bridge/agy-paths.ts";
import {
  AGY_STATUSLINE_MAX_STDIN_BYTES,
  agySettingsPath,
  agyStatuslineChainPath,
  agyTelemetryDir,
  defaultRpConfigDir,
  installAgyStatusline,
  readAgyStatuslineTelemetry,
  runAgyStatusline,
  writeAgyStatuslineTelemetry,
} from "../src/host/bridge/agy-statusline.ts";
import { normalizeHostConfig } from "../src/host/config.ts";
import { rmTmpDir } from "./helpers.ts";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearAgyCatalogCache();
  while (tmpDirs.length > 0) {
    rmTmpDir(tmpDirs.pop()!);
  }
});

describe("S6: agy-hooks hardening", () => {
  const baseCfg: RpConfig = {
    ...DEFAULT_CONFIG,
    enabled: true,
    machineToken: "secret-machine-token",
    gate: { ...DEFAULT_CONFIG.gate, mode: "dangerous", agyTools: ["run_command"] },
  };

  it("runAgyHook fails closed on non-object/array JSON and empty rawToolName", async () => {
    const missingSock = path.join(makeTmp("rp-hook-"), "missing.sock");
    for (const raw of ["null", "[]", "123", '"hello"', "true"]) {
      const res = await runAgyHook(baseCfg, raw, missingSock);
      expect(res.decision, `payload=${raw}`).toBe("ask");
    }

    const emptyName = await runAgyHook(
      baseCfg,
      JSON.stringify({ conversationId: "conv-1", toolCall: { name: "   " } }),
      missingSock,
    );
    expect(emptyName.decision).toBe("ask");

    const missingTool = await runAgyHook(
      baseCfg,
      JSON.stringify({ conversationId: "conv-1" }),
      missingSock,
    );
    expect(missingTool.decision).toBe("ask");
  });

  it("canonicalOverwriteJson sorts nested keys recursively and handles __proto__ safely", () => {
    const payloadA = JSON.parse('{"z":{"b":2,"a":1},"__proto__":{"y":2,"x":1},"arr":[{"d":4,"c":3}]}');
    const payloadB = JSON.parse('{"arr":[{"c":3,"d":4}],"__proto__":{"x":1,"y":2},"z":{"a":1,"b":2}}');
    const canonA = canonicalOverwriteJson(payloadA);
    const canonB = canonicalOverwriteJson(payloadB);
    expect(canonA).toBe(canonB);
    expect(canonA).toBe('{"__proto__":{"x":1,"y":2},"arr":[{"c":3,"d":4}],"z":{"a":1,"b":2}}');
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });

  it("signGatePayload and verifyGateSignature reject NUL bytes in signed fields", () => {
    const token = "gate-secret-token";
    const valid = signGatePayload(token, ["req", "conv-1", "pane-1", "ls", "nonce-1"]);
    expect(valid).toBeTruthy();
    expect(verifyGateSignature(token, ["req", "conv-1", "pane-1", "ls", "nonce-1"], valid)).toBe(true);

    // NUL byte inside any field must fail closed (prevents field-boundary ambiguity)
    expect(signGatePayload(token, ["req", "conv-1\0pane-1", "", "ls", "nonce-1"])).toBeUndefined();
    expect(verifyGateSignature(token, ["req", "conv-1\0pane-1", "", "ls", "nonce-1"], valid)).toBe(false);
  });

  it("requestGateSocketDecision enforces UTF-8 byte length limit (Buffer.byteLength)", async () => {
    const dir = makeTmp("rp-gate-utf8-");
    const sockPath = path.join(dir, "gate.sock");
    const server = net.createServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", () => {
        // 100,000 3-byte UTF-8 chars = 300,000 bytes (> 256 KiB), but only 100,000 UTF-16 code units (< 262,144)
        const hugeReason = "\u2603".repeat(100_000);
        expect(hugeReason.length).toBeLessThan(GATE_MAX_LINE_BYTES);
        expect(Buffer.byteLength(hugeReason, "utf8")).toBeGreaterThan(GATE_MAX_LINE_BYTES);
        socket.end(JSON.stringify({ decision: "allow", reason: hugeReason }) + "\n");
      });
    });
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    try {
      const res = await requestGateSocketDecision(
        "tok-utf8",
        { conversationId: "conv-1", paneId: "p1", command: "rm -rf /tmp/x", danger: "high", allowKey: "rm" },
        sockPath,
      );
      expect(res.decision).toBe("ask");
      expect(res.reason).toMatch(/demasiado grande/i);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("isBypassPermissionsActive handles node/bun wrappers and spaced macOS executable paths", () => {
    expect(
      isBypassPermissionsActive({}, {
        readAncestorCmdlines: () => [
          ["/usr/bin/node", "/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js", "--dangerously-skip-permissions"],
        ],
      }),
    ).toBe(true);

    expect(
      isBypassPermissionsActive({}, {
        readAncestorCmdlines: () => [
          ["/opt/homebrew/bin/bun", "--smol", "/opt/bin/agy.mjs", "--yolo"],
        ],
      }),
    ).toBe(true);

    // Intact spaced macOS path
    expect(
      isBypassPermissionsActive({}, {
        readAncestorCmdlines: () => [
          ["/Applications/Antigravity CLI.app/Contents/MacOS/agy", "--dangerously-skip-permissions"],
        ],
      }),
    ).toBe(true);

    // ps-split spaced macOS path
    expect(
      isBypassPermissionsActive({}, {
        readAncestorCmdlines: () => [
          ["/Applications/Antigravity", "CLI.app/Contents/MacOS/agy", "--dangerously-skip-permissions"],
        ],
      }),
    ).toBe(true);

    // Non-agent node scripts and explicit =false must remain false
    expect(
      isBypassPermissionsActive({}, {
        readAncestorCmdlines: () => [["/usr/bin/node", "/repo/node_modules/vitest/vitest.mjs", "--yolo"]],
      }),
    ).toBe(false);
    expect(
      isBypassPermissionsActive({}, {
        readAncestorCmdlines: () => [["/usr/bin/agy", "--dangerously-skip-permissions=false"]],
      }),
    ).toBe(false);
  });
});

describe("S6: agy-catalog security & caching", () => {
  it("handleHostAgyArtifacts enforces assertAgyArtifactWorkspaceInRoots when cfg is provided", () => {
    const home = makeTmp("rp-cat-home-");
    const allowedRoot = makeTmp("rp-cat-allowed-");
    const outsideRoot = makeTmp("rp-cat-outside-");
    const convId = "11111111-2222-4333-8444-555555555555";
    const brainDir = path.join(home, ".gemini", "antigravity-cli", "brain", convId);
    fs.mkdirSync(brainDir, { recursive: true });
    fs.writeFileSync(path.join(brainDir, "plan.md"), "# Plan\n");

    const cfgDir = defaultRpConfigDir(home);
    writeAgyStatuslineTelemetry({ conversationId: convId, cwd: outsideRoot, updatedAt: Date.now() }, cfgDir);

    const cfg = normalizeHostConfig({ roots: [allowedRoot] });
    expect(() =>
      handleHostAgyArtifacts({ conversationId: convId }, { homeDir: home, platform: "linux", cfg }),
    ).toThrow(/outside allowed roots/i);

    // Moving workspace inside allowedRoot permits listing
    writeAgyStatuslineTelemetry({ conversationId: convId, cwd: allowedRoot, updatedAt: Date.now() }, cfgDir);
    const ok = handleHostAgyArtifacts({ conversationId: convId }, { homeDir: home, platform: "linux", cfg });
    expect(ok.available).toBe(true);
    expect(ok.artifacts.map((a) => a.name)).toEqual(["plan.md"]);
  });

  it("handleHostAgyCatalog rejects 'not running'/'stopped'/'inactive', clones cache, and keys cache by bin", async () => {
    for (const statusOut of ["Server is not running", "Status: stopped", "Status: inactive", "not active"]) {
      const res = await handleHostAgyCatalog(
        { refresh: true },
        {
          exec: async (_bin, args) => {
            if (args[0] === "--version") return { ok: true, stdout: "1.6.4", stderr: "" };
            if (args[0] === "server") return { ok: true, stdout: statusOut, stderr: "" };
            return { ok: true, stdout: "", stderr: "" };
          },
        },
      );
      expect(res.serverRunning, `statusOut=${statusOut}`).toBe(false);
    }

    const dir = makeTmp("rp-cat-bins-");
    const makeFakeBin = (name: string, agentName: string) => {
      const bin = path.join(dir, name);
      fs.writeFileSync(
        bin,
        `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.6.4"; exit 0; fi\nif [ "$1" = "agents" ]; then echo "${agentName}"; exit 0; fi\nif [ "$1" = "server" ]; then echo "running"; exit 0; fi\nexit 0\n`,
        { mode: 0o755 },
      );
      return bin;
    };
    const binA = makeFakeBin("agy-a", "agent-alpha");
    const binB = makeFakeBin("agy-b", "agent-beta");
    const now = 1_700_000_000_000;

    const first = await handleHostAgyCatalog({}, { agyBin: binA, nowMs: now });
    expect(first.agents).toEqual(["agent-alpha"]);
    expect(first.serverRunning).toBe(true);
    // Mutating returned object must NOT corrupt cached copy
    first.agents.push("mutated");
    const second = await handleHostAgyCatalog({}, { agyBin: binA, nowMs: now + 50 });
    expect(second.agents).toEqual(["agent-alpha"]);

    // Different agyBin must NOT receive binA's cached result
    const other = await handleHostAgyCatalog({}, { agyBin: binB, nowMs: now + 100 });
    expect(other.agents).toEqual(["agent-beta"]);
  });

  it("listAgyConversations clamps limit before CLI exec", async () => {
    const seenLimits: string[] = [];
    const exec = async (_bin: string, args: string[]) => {
      const idx = args.indexOf("--limit");
      seenLimits.push(idx >= 0 ? args[idx + 1]! : "");
      return { ok: true, stdout: "", stderr: "" };
    };
    await listAgyConversations({ exec }, -10);
    await listAgyConversations({ exec }, 5000);
    await listAgyConversations({ exec }, Number.NaN);
    expect(seenLimits).toEqual(["1", "100", "30"]);
  });

  it("readAgySettingsSummary and updateAgySettingsKey refuse symlinked settings.json", () => {
    const home = makeTmp("rp-cat-sym-");
    const target = path.join(home, "outside.json");
    fs.writeFileSync(target, JSON.stringify({ model: "gemini-4-neon-high" }), "utf8");
    const sp = agySettingsPath(home);
    fs.mkdirSync(path.dirname(sp), { recursive: true });
    fs.symlinkSync(target, sp);

    expect(readAgySettingsSummary(home)).toEqual({});
    expect(updateAgySettingsKey("model", "evil-model", home)).toBe(false);
    expect(JSON.parse(fs.readFileSync(target, "utf8")).model).toBe("gemini-4-neon-high");
  });
});

describe("S6: agy-paths no-follow & case-insensitive lineage", () => {
  it("rejects symlinked transcripts and detects case-insensitive self-parent and cycles", () => {
    const home = makeTmp("rp-paths-");
    const makeTranscriptPath = (id: string) => {
      const dir = path.join(home, ".gemini", "antigravity-cli", "brain", id, ".system_generated", "logs");
      fs.mkdirSync(dir, { recursive: true });
      return path.join(dir, "transcript.jsonl");
    };

    // Symlink transcript rejected by readTailBuffer & resolveAgyParentConversationId
    const realFile = path.join(home, "real.jsonl");
    fs.writeFileSync(realFile, JSON.stringify({ step_index: 0, type: "SYSTEM_MESSAGE", content: "[Message] timestamp=t sender=root-1 content=hi" }) + "\n");
    const symPath = makeTranscriptPath("sym-conv-1");
    fs.symlinkSync(realFile, symPath);
    expect(readTailBuffer(symPath, 4096)).toBeNull();
    expect(resolveAgyParentConversationId("sym-conv-1", home)).toBeNull();

    // Case-insensitive self-parent rejected
    const selfId = "Self-Conv-1";
    const selfPath = makeTranscriptPath(selfId);
    fs.writeFileSync(
      selfPath,
      JSON.stringify({
        step_index: 0,
        type: "SYSTEM_MESSAGE",
        content: `[Message] timestamp=2026-01-01T00:00:00Z sender=${selfId.toLowerCase()} content=loop`,
      }) + "\n",
    );
    expect(resolveAgyParentConversationId(selfId, home)).toBeNull();

    // Case-insensitive 2-node cycle terminates without duplicating node
    const convA = "Cycle-A";
    const convB = "Cycle-B";
    fs.writeFileSync(
      makeTranscriptPath(convA),
      JSON.stringify({
        step_index: 0,
        type: "SYSTEM_MESSAGE",
        content: `[Message] timestamp=2026-01-01T00:00:00Z sender=${convB} content=a`,
      }) + "\n",
    );
    fs.writeFileSync(
      makeTranscriptPath(convB),
      JSON.stringify({
        step_index: 0,
        type: "SYSTEM_MESSAGE",
        content: `[Message] timestamp=2026-01-01T00:00:00Z sender=${convA.toLowerCase()} content=b`,
      }) + "\n",
    );
    // Also create lowercase convA dir on case-sensitive Linux so exists check can pass
    fs.writeFileSync(
      makeTranscriptPath(convA.toLowerCase()),
      JSON.stringify({
        step_index: 0,
        type: "SYSTEM_MESSAGE",
        content: `[Message] timestamp=2026-01-01T00:00:00Z sender=${convB} content=a-lower`,
      }) + "\n",
    );
    expect(resolveAgyConversationLineage(convA, home)).toEqual([convA, convB]);
  });
});

describe("S6: agy-statusline security, chaining & validation", () => {
  it("short-circuits chaining when RP_AGY_STATUSLINE_CHAIN=1, sets it for child, and caps forwarded stdin", () => {
    const home = makeTmp("rp-sl-chain-");
    const cfgDir = defaultRpConfigDir(home);
    const outFile = path.join(home, "stdin-len.txt");
    const helperScript = path.join(home, "chain-helper.cjs");
    fs.writeFileSync(
      helperScript,
      `const fs = require("fs");\nconst d = fs.readFileSync(0);\nfs.writeFileSync(${JSON.stringify(outFile)}, String(d.length));\nprocess.stdout.write("ENV=" + (process.env.RP_AGY_STATUSLINE_CHAIN || ""));\n`,
      "utf8",
    );
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(
      agyStatuslineChainPath(cfgDir),
      JSON.stringify({
        command: `${JSON.stringify(process.execPath)} ${JSON.stringify(helperScript)}`,
      }),
      "utf8",
    );

    // Oversized stdin (> 64 KiB) is capped at AGY_STATUSLINE_MAX_STDIN_BYTES
    const bigStdin = "x".repeat(AGY_STATUSLINE_MAX_STDIN_BYTES + 8192);
    const out = runAgyStatusline(bigStdin, { home, configDir: cfgDir, piquotaScript: null, platform: "linux" });
    expect(out).toBe("ENV=1");
    expect(Number(fs.readFileSync(outFile, "utf8"))).toBeLessThanOrEqual(AGY_STATUSLINE_MAX_STDIN_BYTES);

    // Recursion guard short-circuits chaining when RP_AGY_STATUSLINE_CHAIN === "1"
    const prevEnv = process.env.RP_AGY_STATUSLINE_CHAIN;
    process.env.RP_AGY_STATUSLINE_CHAIN = "1";
    try {
      const recursiveOut = runAgyStatusline('{"conversation_id":"conv-rec-1"}', {
        home,
        configDir: cfgDir,
        piquotaScript: null,
        platform: "linux",
      });
      expect(recursiveOut).toBe("");
    } finally {
      if (prevEnv === undefined) delete process.env.RP_AGY_STATUSLINE_CHAIN;
      else process.env.RP_AGY_STATUSLINE_CHAIN = prevEnv;
    }
  });

  it("throttles telemetry pruning, validates future updatedAt and runtime field types, and delegates defaultRpConfigDir", () => {
    const home = makeTmp("rp-sl-val-");
    const cfgDir = defaultRpConfigDir(home);
    const t0 = 1_700_000_000_000;

    // First write populates and runs prune at t0
    writeAgyStatuslineTelemetry({ conversationId: "conv-1", updatedAt: t0 }, cfgDir, t0);
    // Drop a stale file whose mtime is far in the past
    const staleFile = path.join(agyTelemetryDir(cfgDir), "stale-old.json");
    fs.writeFileSync(staleFile, "{}\n");
    const ancientSec = (t0 - 60 * 60 * 1000) / 1000;
    fs.utimesSync(staleFile, ancientSec, ancientSec);

    // Second write 5s later must be throttled -> staleFile still exists
    writeAgyStatuslineTelemetry({ conversationId: "conv-2", updatedAt: t0 + 5_000 }, cfgDir, t0 + 5_000);
    expect(fs.existsSync(staleFile)).toBe(true);

    // Third write 65s later exceeds throttle window -> staleFile pruned
    writeAgyStatuslineTelemetry({ conversationId: "conv-3", updatedAt: t0 + 65_000 }, cfgDir, t0 + 65_000);
    expect(fs.existsSync(staleFile)).toBe(false);

    // Future updatedAt > nowMs rejected
    const futureFile = path.join(agyTelemetryDir(cfgDir), "conv-future.json");
    fs.writeFileSync(futureFile, JSON.stringify({ conversationId: "conv-future", updatedAt: t0 + 999_999 }));
    expect(readAgyStatuslineTelemetry("conv-future", home, 60_000, t0)).toBeNull();

    // Runtime field type validation strips malformed non-matching types
    const malformedFile = path.join(agyTelemetryDir(cfgDir), "conv-types.json");
    fs.writeFileSync(
      malformedFile,
      JSON.stringify({
        conversationId: "conv-types",
        cwd: { evil: true },
        modelId: 12345,
        contextTokens: -50,
        usedPercent: "99",
        exceeds200k: "true",
        agentName: "architect",
        updatedAt: t0,
      }),
    );
    const loaded = readAgyStatuslineTelemetry("conv-types", home, 60_000, t0 + 1000);
    expect(loaded).toEqual({
      conversationId: "conv-types",
      agentName: "architect",
      updatedAt: t0,
    });

    // defaultRpConfigDir delegates to configDir(env, platform, home)
    expect(defaultRpConfigDir("/home/alice", { XDG_CONFIG_HOME: "/xdg/custom" }, "linux")).toBe("/xdg/custom/rp");
    expect(defaultRpConfigDir("C:\\Users\\Alice", { APPDATA: "C:\\Users\\Alice\\Roaming" }, "win32")).toBe(
      "C:\\Users\\Alice\\Roaming\\rp",
    );

    // installAgyStatusline rejects symlinked settings.json
    const agyDir = path.dirname(agySettingsPath(home));
    fs.mkdirSync(agyDir, { recursive: true });
    const outsideSettings = path.join(home, "outside-settings.json");
    fs.writeFileSync(outsideSettings, "{}");
    fs.symlinkSync(outsideSettings, agySettingsPath(home));
    expect(installAgyStatusline("/usr/bin/node", "/opt/rp-host.mjs", home, "linux").installed).toBe(false);
  });
});

describe("S6: agy-control-helpers & agy-ask-question hardening", () => {
  it("renameAgySessionControl catches serverClient errors and returns ok:false when no transport executed", async () => {
    const noTransport = await renameAgySessionControl({
      sessionId: null,
      rawName: "New Name",
    });
    expect(noTransport).toEqual({ ok: false, error: "no rename transport available" });

    // Simulate failing server client without fallbackDeliver
    const failing = await renameAgySessionControl({
      sessionId: "11111111-2222-4333-8444-555555555555",
      rawName: "Renamed",
      serverClient: {
        updateConversation: async () => {
          throw new Error("server refused rename");
        },
      },
    });
    expect(failing).toEqual({ ok: false, error: "server refused rename" });
  });

  it("agy-ask-question strips C0/C1/line-separator control chars, caps write-in length, and requires strict boolean is_multi_select", () => {
    const dirty = "hello\x00\x1b[31m\x7f\x9b2J\u2028world\u2029!";
    expect(sanitizeWriteInText(dirty)).toBe("hello[31m2Jworld!");

    const overlong = "a".repeat(5000);
    expect(sanitizeWriteInText(overlong).length).toBe(4096);

    const parsed = parseAgyAskQuestionArgs({
      questions: [
        { question: "Q1", options: ["A", "B"], is_multi_select: "false" },
        { question: "Q2", options: ["A", "B"], is_multi_select: "true" },
        { question: "Q3", options: ["A", "B"], is_multi_select: 1 },
        { question: "Q4", options: ["A", "B"], is_multi_select: true },
      ],
    });
    expect(parsed?.questions.map((q) => q.multiSelect)).toEqual([false, false, false, true]);
  });
});

describe("S7: agy-normalize wakeup parsing, chunk discard, and fanout caps", () => {
  it("parseSystemWakeups handles multiple <SYSTEM_MESSAGE> blocks, literal tags inside content, and structured headers", () => {
    const multi = [
      "The following is a <SYSTEM_MESSAGE> not actually sent by the user.",
      "",
      "<SYSTEM_MESSAGE>",
      "[Message] timestamp=2026-01-01T00:00:00Z sender=sub-1 priority=HIGH content=Found literal <SYSTEM_MESSAGE> tag",
      "[Message] not a real header because no timestamp",
      "</SYSTEM_MESSAGE>",
      "The following is a <SYSTEM_MESSAGE> not actually sent by the user.",
      "",
      "<SYSTEM_MESSAGE>",
      "[Message] timestamp=2026-01-01T00:00:05Z sender=sub-2 priority=HIGH content=Second block result",
      "</SYSTEM_MESSAGE>",
    ].join("\n");

    const wakeups = parseSystemWakeups(multi);
    expect(wakeups).toHaveLength(2);
    expect(wakeups[0]?.sender).toBe("sub-1");
    expect(wakeups[0]?.content).toContain("Found literal <SYSTEM_MESSAGE> tag");
    expect(wakeups[0]?.content).toContain("[Message] not a real header because no timestamp");
    expect(wakeups[1]).toEqual({ sender: "sub-2", content: "Second block result" });
  });

  it("readTranscriptChunk rejects symlinks and discards remainder bytes until next 0x0a across polls", () => {
    const dir = makeTmp("rp-chunk-");
    const filePath = path.join(dir, "transcript.jsonl");
    const symPath = path.join(dir, "sym.jsonl");

    // 1.1 MiB partial line without newline (> 1 MiB MAX_REMAINDER_BYTES)
    fs.writeFileSync(filePath, '{"oversized":"' + "a".repeat(1024 * 1024 + 1024));
    fs.symlinkSync(filePath, symPath);
    expect(readTranscriptChunk(symPath, { offset: 0, remainder: Buffer.alloc(0) })).toBeNull();

    const p1 = readTranscriptChunk(filePath, { offset: 0, remainder: Buffer.alloc(0) });
    expect(p1).not.toBeNull();
    expect(p1!.lines).toEqual([]);
    expect(p1!.discardUntilNewline).toBe(true);

    // Append tail of the oversized line + newline + valid next line
    fs.appendFileSync(filePath, 'tail"}\n{"step_index":2,"type":"PLANNER_RESPONSE","content":"ok"}\n');
    const p2 = readTranscriptChunk(filePath, {
      offset: p1!.nextOffset,
      remainder: p1!.nextRemainder,
      ino: p1!.ino,
      dev: p1!.dev,
      discardUntilNewline: p1!.discardUntilNewline,
    });
    expect(p2).not.toBeNull();
    expect(p2!.discardUntilNewline).toBe(false);
    expect(p2!.lines).toEqual(['{"step_index":2,"type":"PLANNER_RESPONSE","content":"ok"}']);
  });

  it("normalizeAgyToolCalls caps swarm tasks and invoke_subagent Subagents fanout at 20", () => {
    const tasks = Array.from({ length: 35 }, (_, i) => `slice-${i}`);
    const swarmCalls = normalizeAgyToolCalls(1, 0, {
      id: "tc-swarm",
      name: "swarm",
      args: { action: "add", name: "worker", brief: "do work", tasks },
    });
    expect(swarmCalls).toHaveLength(20);

    const subs = Array.from({ length: 35 }, (_, i) => ({ Role: `r-${i}`, TypeName: "research", Prompt: "go" }));
    const subCalls = normalizeAgyToolCalls(2, 0, {
      id: "tc-sub",
      name: "invoke_subagent",
      args: { Subagents: subs },
    });
    expect(subCalls).toHaveLength(20);
  });
});

describe("S7: AgyTranscriptReader state & truncation correctness", () => {
  function makeTranscript(lines: Record<string, unknown>[], fullLines?: Record<string, unknown>[]) {
    const dir = makeTmp("rp-agy-tr-");
    const logsDir = path.join(dir, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const tPath = path.join(logsDir, "transcript.jsonl");
    fs.writeFileSync(tPath, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
    if (fullLines) {
      fs.writeFileSync(
        path.join(logsDir, "transcript_full.jsonl"),
        fullLines.map((l) => JSON.stringify(l)).join("\n") + "\n",
        "utf8",
      );
    }
    return { dir, logsDir, tPath };
  }

  it("does not clear pendingTools or activeSchedule on skipped USER_INPUT while still parsing MODEL_CHANGE_RE", () => {
    const { tPath } = makeTranscript([
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [
          { id: "tc-sched", name: "schedule", args: { DurationSeconds: 600, Prompt: "check build" } },
          {
            id: "tc-ask",
            name: "ask_question",
            args: { questions: JSON.stringify([{ question: "Ship?", options: ["Yes", "No"] }]) },
          },
        ],
      },
      {
        step_index: 2,
        type: "USER_INPUT",
        content:
          "<SYSTEM_MESSAGE>\nThe user changed setting `Model Selection` from Gemini 4 Neon to GPT-OSS 120B (Medium).\n</SYSTEM_MESSAGE>",
      },
    ]);

    const reader = new AgyTranscriptReader(tPath);
    reader.readSnapshot();
    expect(reader.getLastModel()).toBe("GPT-OSS 120B (Medium)");
    expect(reader.getPendingAskQuestion()?.toolCallId).toBe("tc-ask");
    expect(reader.getActiveTask()).toContain("Timer 10m");
  });

  it("registers convToTaskId even when resolveChildTranscriptPath returns null, and cleans up on pruneStaleSubagents", () => {
    const { dir, tPath } = makeTranscript([]);
    // Create an external symlinked file so resolveAllowedFileUri rejects it (returns null without fallback)
    const outsideTarget = path.join(dir, "outside.jsonl");
    fs.writeFileSync(outsideTarget, "\n");
    const symChild = path.join(dir, "child-sym.jsonl");
    fs.symlinkSync(outsideTarget, symChild);

    const childConvId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    fs.writeFileSync(
      tPath,
      [
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          tool_calls: [{ id: "tc-sub-1", name: "invoke_subagent", args: { Role: "Worker", TypeName: "self", Prompt: "go" } }],
        },
        {
          step_index: 2,
          type: "GENERIC",
          status: "DONE",
          content: JSON.stringify({ conversationId: childConvId, logAbsoluteUri: `file://${symChild}` }),
        },
      ]
        .map((s) => JSON.stringify(s))
        .join("\n") + "\n",
    );

    const reader = new AgyTranscriptReader(tPath);
    reader.readSnapshot();
    expect(reader.getSubagents()[0]?.status).toBe("running");

    // Wakeup must still match convToTaskId and complete the subagent
    fs.appendFileSync(
      tPath,
      JSON.stringify({
        step_index: 3,
        type: "SYSTEM_MESSAGE",
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-01T00:01:00Z sender=${childConvId} content=All done\n</SYSTEM_MESSAGE>`,
      }) + "\n",
    );
    reader.pollNewEvents();
    expect(reader.getSubagents()[0]?.status).toBe("completed");
    expect(reader.getSubagents()[0]?.result).toBe("All done");

    // Separate reader: pruning stale subagent deletes convToTaskId so a late wakeup doesn't resurrect it
    const reader2 = new AgyTranscriptReader(tPath);
    // Write only steps 1 and 2 into a fresh file
    const { tPath: tPath2 } = makeTranscript([
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [{ id: "tc-sub-2", name: "invoke_subagent", args: { Role: "Stale", TypeName: "self", Prompt: "go" } }],
      },
      {
        step_index: 2,
        type: "GENERIC",
        status: "DONE",
        content: JSON.stringify({ conversationId: childConvId, logAbsoluteUri: `file://${symChild}` }),
      },
    ]);
    const staleReader = new AgyTranscriptReader(tPath2);
    staleReader.readSnapshot();
    const pruned = staleReader.pruneStaleSubagents(Date.now() + 20 * 60 * 1000, 10 * 60 * 1000);
    expect(pruned).toBeGreaterThan(0);
    expect(staleReader.getSubagents()[0]?.status).toBe("stopped");

    fs.appendFileSync(
      tPath2,
      JSON.stringify({
        step_index: 3,
        type: "SYSTEM_MESSAGE",
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-01T00:25:00Z sender=${childConvId} content=Late wakeup\n</SYSTEM_MESSAGE>`,
      }) + "\n",
    );
    staleReader.pollNewEvents();
    // Must stay "stopped" because convToTaskId was deleted on prune
    expect(staleReader.getSubagents()[0]?.status).toBe("stopped");
    void reader2;
  });

  it("clears activeSchedule on GENERIC ERROR or manage_task kill", () => {
    const { tPath } = makeTranscript([
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [{ id: "tc-s1", name: "schedule", args: { DurationSeconds: 600, Prompt: "wait" } }],
      },
    ]);
    const reader = new AgyTranscriptReader(tPath);
    reader.readSnapshot();
    expect(reader.getActiveTask()).toContain("Timer 10m");

    // GENERIC ERROR clears activeSchedule
    fs.appendFileSync(
      tPath,
      JSON.stringify({ step_index: 2, type: "GENERIC", status: "ERROR", content: "invalid schedule" }) + "\n",
    );
    reader.pollNewEvents();
    expect(reader.getActiveTask()).toBeNull();

    // Schedule again, then cancel via manage_task kill
    fs.appendFileSync(
      tPath,
      [
        {
          step_index: 3,
          type: "PLANNER_RESPONSE",
          tool_calls: [{ id: "tc-s2", name: "schedule", args: { CronExpression: "*/5 * * * *", Prompt: "poll" } }],
        },
        { step_index: 4, type: "GENERIC", status: "DONE", content: "Scheduled task sched-1" },
      ]
        .map((s) => JSON.stringify(s))
        .join("\n") + "\n",
    );
    reader.pollNewEvents();
    expect(reader.getActiveTask()).toContain("Cron");

    fs.appendFileSync(
      tPath,
      [
        {
          step_index: 5,
          type: "PLANNER_RESPONSE",
          tool_calls: [{ id: "tc-kill", name: "manage_task", args: { Action: "kill", TaskId: "sched-1" } }],
        },
        { step_index: 6, type: "GENERIC", status: "DONE", content: "Killed sched-1" },
      ]
        .map((s) => JSON.stringify(s))
        .join("\n") + "\n",
    );
    reader.pollNewEvents();
    expect(reader.getActiveTask()).toBeNull();
  });

  it("unifies context-window model precedence across planner, checkpoint, and getContextUsage", () => {
    const { tPath } = makeTranscript([
      {
        step_index: 1,
        type: "CHECKPOINT",
        status: "DONE",
        output_tokens: 100_000,
        content: "Compacted",
      },
    ]);
    // Before any transcript model change, resolveModel() applies to CHECKPOINT too
    const reader = new AgyTranscriptReader(tPath, () => false, () => "gemini-4-neon-high");
    reader.readSnapshot();
    expect(reader.getContextUsage()?.contextWindow).toBe(1_048_576);

    // After transcript switches model via USER_SETTINGS_CHANGE, lastModel wins over static resolveModel()
    fs.appendFileSync(
      tPath,
      [
        {
          step_index: 2,
          type: "USER_INPUT",
          content:
            "<SYSTEM_MESSAGE>\nThe user changed setting `Model Selection` from Gemini 4 Neon to GPT-OSS 120B (Medium).\n</SYSTEM_MESSAGE>",
        },
        {
          step_index: 3,
          type: "PLANNER_RESPONSE",
          content: "Working",
          input_tokens: 50_000,
        },
      ]
        .map((s) => JSON.stringify(s))
        .join("\n") + "\n",
    );
    const events = reader.pollNewEvents();
    const msgEv = events.find((e) => e.type === "message_end") as { message?: { usage?: { contextWindow?: number } } } | undefined;
    expect(msgEv?.message?.usage?.contextWindow).toBe(131_072);
    expect(reader.getContextUsage()?.contextWindow).toBe(131_072);
  });

  it("resolves truncated GENERIC steps from transcript_full.jsonl for spawn/bg acks and ignores symlinked transcript_full.jsonl", () => {
    const convId = "99999999-8888-4777-8666-555555555555";
    const { tPath } = makeTranscript(
      [
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          tool_calls: [{ id: "tc-sub", name: "invoke_subagent", args: { Role: "Research", TypeName: "research", Prompt: "go" } }],
        },
        {
          step_index: 2,
          type: "GENERIC",
          status: "DONE",
          truncated_fields: ["content"],
          content: '{"conversationId":"9999...[truncated]',
        },
        {
          step_index: 3,
          type: "PLANNER_RESPONSE",
          tool_calls: [{ id: "tc-bg", name: "run_command", args: { CommandLine: "npm test" } }],
        },
        {
          step_index: 4,
          type: "GENERIC",
          status: "RUNNING",
          truncated_fields: ["content"],
          content: "Tool is running as a background...[truncated]",
        },
      ],
      [
        {
          step_index: 2,
          type: "GENERIC",
          status: "DONE",
          content: JSON.stringify({ conversationId: convId }),
        },
        {
          step_index: 4,
          type: "GENERIC",
          status: "RUNNING",
          content: "Tool is running as a background task with task id: bg-task-42\nLog output:\nstarting...",
        },
      ],
    );

    const reader = new AgyTranscriptReader(tPath);
    reader.readSnapshot();
    expect(reader.hasRunningSubagents()).toBe(true);
    expect(reader.hasRunningBackgroundTasks()).toBe(true);

    // Symlinked transcript_full.jsonl must be ignored (no-follow)
    const { dir: dirSym, logsDir: logsSym, tPath: tPathSym } = makeTranscript([
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [{ id: "tc-sub", name: "invoke_subagent", args: { Role: "Research", TypeName: "research", Prompt: "go" } }],
      },
      {
        step_index: 2,
        type: "GENERIC",
        status: "DONE",
        truncated_fields: ["content"],
        content: '{"truncated":true',
      },
    ]);
    const externalFull = path.join(dirSym, "external_full.jsonl");
    fs.writeFileSync(
      externalFull,
      JSON.stringify({ step_index: 2, type: "GENERIC", status: "DONE", content: JSON.stringify({ conversationId: convId }) }) + "\n",
    );
    fs.symlinkSync(externalFull, path.join(logsSym, "transcript_full.jsonl"));
    const symReader = new AgyTranscriptReader(tPathSym);
    symReader.readSnapshot();
    // Because symlinked transcript_full.jsonl was rejected, truncated ack has no valid ref -> marked done (not running)
    expect(symReader.hasRunningSubagents()).toBe(false);
  });

  it("evicts subagentObservedAt alongside evicted running subagents when exceeding MAX_SUBAGENTS", () => {
    const steps: Record<string, unknown>[] = [];
    for (let i = 0; i < 105; i++) {
      steps.push({
        step_index: i + 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [{ id: `tc-evict-${i}`, name: "invoke_subagent", args: { Role: `R-${i}`, TypeName: "self", Prompt: "go" } }],
      });
    }
    const { tPath } = makeTranscript(steps);
    const reader = new AgyTranscriptReader(tPath);
    reader.readSnapshot();
    expect(reader.getSubagents()).toHaveLength(100);
    const observedMap = (reader as unknown as { subagentObservedAt: Map<string, number> }).subagentObservedAt;
    expect(observedMap.size).toBe(100);
    expect(observedMap.has("tc-evict-0")).toBe(false);
    expect(observedMap.has("tc-evict-104")).toBe(true);
  });
});
