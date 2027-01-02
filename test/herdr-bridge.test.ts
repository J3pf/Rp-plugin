import { createPrivateKey } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG, type RpConfig } from "../src/extension/config.ts";
import { rmTmpDir } from "./helpers.ts";
import { ALLOW, ALLOW_SESSION, DENY } from "../src/extension/prompts/gate.ts";
import {
  AGY_CONTEXT_WINDOW,
  AgyTranscriptReader,
  extractAgyUserText,
  normalizeAgyToolCall,
  normalizeAgyToolCalls,
  parseAgyArgs,
  resolveAgyContextWindow,
  resolveAgyTranscriptPath,
} from "../src/host/agy-transcript.ts";
import {
  BridgedAgentSession,
  HerdrAgentBridge,
  extractRecentCommandOutput,
  herdrPriorityStatusRank,
  installAgyHooks,
  mapHerdrAgentStatus,
  parseHerdrAgentList,
  parseTerminalContextUsage,
  readExternalAgentContextUsage,
  readExternalAgentModel,
  runAgyHook,
} from "../src/host/herdr-bridge.ts";
import {
  findClaudeProjectJsonl,
  readExternalAgentMetadata,
  readExternalAgentModelWithState,
} from "../src/host/bridge/external-metadata.ts";
import { Connection, type Transport, type TransportHandlers, type TransportName } from "../src/extension/connection.ts";
import { generateMachineIdentity, loadOrCreateMachineIdentity } from "../src/shared/e2e/identity.ts";
import { CAP_ENC, deriveContentKey, openJson, openText, sealText, sealedAad, type Sealed } from "../src/shared/e2e/seal.ts";
import type { Envelope } from "../src/shared/protocol.ts";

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
  receive(env: Envelope): void {
    this.h.onMessage(env);
  }
  close(): void {
    this.isOpen = false;
  }
}

let testSockSeq = 0;

function makeTestSocketPath(dir: string, name = "agy-gate.sock"): string {
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\rp-test-hb-${process.pid}-${Date.now()}-${++testSockSeq}`;
  }
  return path.join(dir, name);
}

describe("agy-transcript", () => {
  const tmpDirs: string[] = [];
  afterEach(() => {
    while (tmpDirs.length) {
      const dir = tmpDirs.pop()!;
      rmTmpDir(dir);
    }
  });

  it("extracts clean user request text and skips system wakeups", () => {
    expect(
      extractAgyUserText(
        "<USER_REQUEST>\nHola desde agy\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nTime\n</ADDITIONAL_METADATA>",
      ),
    ).toEqual({ kind: "user", text: "Hola desde agy" });

    expect(
      extractAgyUserText("The following is a <SYSTEM_MESSAGE>\nTask finished\n</SYSTEM_MESSAGE>"),
    ).toEqual({ kind: "skip", text: "" });

    expect(extractAgyUserText("<CONTEXT_SUMMARY>\nSummary\n</CONTEXT_SUMMARY>")).toEqual({
      kind: "compaction",
      text: "Contexto de conversación compactado",
    });
  });

  it("normalizes agy protojson tool arguments and tool names", () => {
    expect(
       parseAgyArgs({
        CommandLine: '"npm test"',
        WaitMsBeforeAsync: "5000",
        IsDaemon: "false",
      }),
    ).toEqual({
      CommandLine: "npm test",
      WaitMsBeforeAsync: 5000,
      IsDaemon: false,
    });

    const bashCall = normalizeAgyToolCall(10, 0, {
      name: "run_command",
      args: { CommandLine: '"git status"', Cwd: '"/repo"' },
    });
    expect(bashCall).toEqual({
      toolCallId: "agy:10:0",
      name: "bash",
      args: { command: "git status", cwd: "/repo" },
    });

    const editCall = normalizeAgyToolCall(11, 0, {
      name: "replace_file_content",
      args: {
        TargetFile: '"/repo/a.ts"',
        TargetContent: '"const x = 1;"',
        ReplacementContent: '"const x = 2;"',
      },
    });
    expect(editCall).toEqual({
      toolCallId: "agy:11:0",
      name: "edit",
      args: {
        path: "/repo/a.ts",
        oldText: "const x = 1;",
        newText: "const x = 2;",
      },
    });

    const subCall = normalizeAgyToolCall(12, 0, {
      name: "invoke_subagent",
      args: {
        Subagents: JSON.stringify([{ Role: "Auditor", TypeName: "research", Prompt: "Audit repo" }]),
      },
    });
    expect(subCall.name).toBe("subagent_run");
    expect(subCall.subagentSpec).toEqual({
      role: "Auditor",
      typeName: "research",
      prompt: "Audit repo",
    });

    const editFileCall = normalizeAgyToolCall(13, 0, {
      name: "edit_file",
      args: {
        Path: '"/repo/src/main.ts"',
        Target: '"old"',
        Replacement: '"new"',
      },
    });
    expect(editFileCall).toEqual({
      toolCallId: "agy:13:0",
      name: "edit",
      args: {
        path: "/repo/src/main.ts",
        oldText: "old",
        newText: "new",
      },
    });

    const summaryBash = normalizeAgyToolCall(14, 0, {
      name: "run_command",
      args: { CommandLine: '"npm test"', toolSummary: '"Unit test execution"' },
    });
    expect(summaryBash.args).toEqual({
      command: "npm test",
      toolSummary: "Unit test execution",
    });
  });

  it("tracks getActiveTask while a tool call is pending and clears on generic result", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-agy-active-task-"));
    tmpDirs.push(dir);
    const tPath = path.join(dir, "transcript.jsonl");

    fs.writeFileSync(
      tPath,
      JSON.stringify({
        step_index: 0,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-10-19T10:00:01Z",
        tool_calls: [{ name: "run_command", args: { CommandLine: '"npm test"', toolSummary: '"Unit test execution"' } }],
      }) + "\n",
    );

    const reader = new AgyTranscriptReader(tPath);
    reader.pollNewEvents();
    expect(reader.getActiveTask()).toBe("Unit test execution");

    fs.appendFileSync(
      tPath,
      JSON.stringify({
        step_index: 1,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-10-19T10:00:02Z",
        content: "ok",
      }) + "\n",
    );
    reader.pollNewEvents();
    expect(reader.getActiveTask()).toBeNull();
  });

  it("reads transcript.jsonl and resolves truncated_fields from transcript_full.jsonl", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-agy-transcript-"));
    tmpDirs.push(dir);
    const tPath = path.join(dir, "transcript.jsonl");
    const fullPath = path.join(dir, "transcript_full.jsonl");

    const steps = [
      {
        step_index: 0,
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-10-19T10:00:00Z",
        content: "<USER_REQUEST>\nRevisar archivos\n</USER_REQUEST>",
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-10-19T10:00:01Z",
        thinking: "Voy a listar archivos",
        content: "Truncated...",
        truncated_fields: ["content"],
        tool_calls: [{ name: "run_command", args: { CommandLine: '"ls -la"' } }],
      },
      {
        step_index: 2,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-10-19T10:00:02Z",
        content: "total 4\nREADME.md",
      },
    ];

    const fullSteps = [
      steps[0],
      {
        ...steps[1],
        content: "Respuesta completa desde transcript_full.jsonl",
        truncated_fields: undefined,
      },
      steps[2],
    ];

    fs.writeFileSync(tPath, steps.map((s) => JSON.stringify(s)).join("\n") + "\n");
    fs.writeFileSync(fullPath, fullSteps.map((s) => JSON.stringify(s)).join("\n") + "\n");

    const reader = new AgyTranscriptReader(tPath);
    const snap = reader.readSnapshot();
    expect(snap.entries).toHaveLength(3);
    expect(snap.entries[0]!.kind).toBe("user");
    expect(snap.entries[1]!.kind).toBe("assistant");
    const assistantMsg = snap.entries[1]!.msg as any;
    expect(assistantMsg.content).toEqual([
      { type: "thinking", thinking: "Voy a listar archivos" },
      { type: "text", text: "Respuesta completa desde transcript_full.jsonl" },
      { type: "toolCall", id: "agy:1:0", name: "bash", arguments: { command: "ls -la" } },
    ]);
    expect(snap.entries[2]!.kind).toBe("tool_result");
    expect((snap.entries[2]!.msg as any).toolCallId).toBe("agy:1:0");
  });

  it("computes getLastActivityAt from entries or mtime and attaches to snapshot", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-agy-activity-"));
    tmpDirs.push(dir);
    const tPath = path.join(dir, "transcript.jsonl");

    // File doesn't exist yet
    const readerMissing = new AgyTranscriptReader(tPath);
    expect(readerMissing.getLastActivityAt()).toBeNull();

    // Empty file: falls back to stat mtime
    fs.writeFileSync(tPath, "");
    const stat = fs.statSync(tPath);
    const readerEmpty = new AgyTranscriptReader(tPath);
    expect(readerEmpty.getLastActivityAt()).toBe(Math.floor(stat.mtimeMs));

    // File with entries: returns highest timestamp
    const t1 = 1729000000000;
    const t2 = 1729000050000;
    const steps = [
      { step_index: 0, type: "USER_INPUT", created_at: new Date(t1).toISOString(), content: "<USER_REQUEST>Hola</USER_REQUEST>" },
      { step_index: 1, type: "PLANNER_RESPONSE", created_at: new Date(t2).toISOString(), content: "Mundo" },
    ];
    fs.writeFileSync(tPath, steps.map((s) => JSON.stringify(s)).join("\n") + "\n");
    const readerWithEntries = new AgyTranscriptReader(tPath);
    const snap = readerWithEntries.readSnapshot();
    expect(snap.entries.length).toBe(2);
    // created_at + step_index offset
    expect(readerWithEntries.getLastActivityAt()).toBe(t2 + 1);
  });

  it("rejects path traversal in resolveAgyTranscriptPath", () => {
    expect(() => resolveAgyTranscriptPath("../etc/passwd", "/tmp/home")).toThrow(/invalid conversationId/);
    expect(() => resolveAgyTranscriptPath("conv/../../secret", "/tmp/home")).toThrow(/invalid conversationId/);
    expect(resolveAgyTranscriptPath("conv-123", "/tmp/home")).toBe(
      path.resolve("/tmp/home", ".gemini", "antigravity-cli", "brain", "conv-123", ".system_generated", "logs", "transcript.jsonl"),
    );
  });

  it("extracts context usage tokens and percent from PLANNER_RESPONSE steps and attaches usage to assistant messages", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-agy-context-"));
    tmpDirs.push(dir);
    const tPath = path.join(dir, "transcript.jsonl");

    const steps = [
      {
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-11-11T10:00:00Z",
        content: "<USER_REQUEST>Hola</USER_REQUEST>",
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-11T10:00:05Z",
        content: "Respuesta con tokens",
        input_tokens: 12_000,
        cache_read_tokens: 115_000,
        output_tokens: 1_000,
      },
    ];
    fs.writeFileSync(tPath, steps.map((s) => JSON.stringify(s)).join("\n") + "\n");

    const reader = new AgyTranscriptReader(tPath);
    const snap = reader.readSnapshot();
    expect(reader.getContextUsage()).toEqual({
      tokens: 128_000,
      contextWindow: AGY_CONTEXT_WINDOW,
      percent: 50,
    });
    const assistantMsg = snap.entries[1]!.msg as any;
    expect(assistantMsg.usage).toEqual({
      input: 12_000,
      output: 1_000,
      cacheRead: 115_000,
      cacheWrite: 0,
      totalTokens: 128_000,
      contextWindow: AGY_CONTEXT_WINDOW,
      contextPercent: 50,
    });
  });

  it("resolves model-specific AGY context windows for Gemini, Claude, GPT-OSS, and mid-session switches", () => {
    expect(resolveAgyContextWindow("gemini-4-hydrogen-xhigh")).toBe(1_048_576);
    expect(resolveAgyContextWindow("Gemini 4 Carbon (Medium)")).toBe(1_048_576);
    expect(resolveAgyContextWindow("gemini-3.8-flash-medium")).toBe(1_048_576);
    expect(resolveAgyContextWindow("gemini-pro-orchestrator")).toBe(1_048_576);
    expect(resolveAgyContextWindow("Orchestrator (Argon)")).toBe(1_048_576);
    expect(resolveAgyContextWindow("claude-opus-5-5-medium")).toBe(1_000_000);
    expect(resolveAgyContextWindow("Claude Sonnet 5.5 (High)")).toBe(1_000_000);
    expect(resolveAgyContextWindow("gpt-oss-120b-medium")).toBe(131_072);
    expect(resolveAgyContextWindow("GPT-OSS 120B (Medium)")).toBe(131_072);
    expect(resolveAgyContextWindow(null)).toBe(AGY_CONTEXT_WINDOW);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-agy-model-win-"));
    tmpDirs.push(dir);
    const tPath = path.join(dir, "transcript.jsonl");
    fs.writeFileSync(
      tPath,
      [
        {
          step_index: 0,
          type: "USER_INPUT",
          content: "<USER_REQUEST>Analizar arquitectura</USER_REQUEST>",
        },
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          content: "Paso 1",
          input_tokens: 4_400,
          cache_read_tokens: 429_000,
          output_tokens: 1_000,
        },
      ]
        .map((s) => JSON.stringify(s))
        .join("\n") + "\n",
    );

    const reader = new AgyTranscriptReader(tPath, () => false, () => "gemini-4-hydrogen-xhigh");
    const snap = reader.readSnapshot();
    expect(reader.getContextUsage()).toEqual({
      tokens: 434_400,
      contextWindow: 1_048_576,
      percent: 41,
    });
    expect((snap.entries[1]!.msg as any).usage.contextWindow).toBe(1_048_576);
    expect((snap.entries[1]!.msg as any).usage.contextPercent).toBe(41);

    // Mid-session switch via USER_SETTINGS_CHANGE without external callback override
    const standalone = new AgyTranscriptReader(tPath);
    standalone.readSnapshot();
    fs.appendFileSync(
      tPath,
      [
        {
          step_index: 2,
          type: "USER_INPUT",
          content:
            "<USER_REQUEST>Cambiar modelo</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from Gemini 4 Hydrogen (XHigh) to GPT-OSS 120B (Medium).\n</USER_SETTINGS_CHANGE>",
        },
        {
          step_index: 3,
          type: "PLANNER_RESPONSE",
          content: "Paso 2",
          input_tokens: 1_000,
          cache_read_tokens: 33_500,
          output_tokens: 500,
        },
      ]
        .map((s) => JSON.stringify(s))
        .join("\n") + "\n",
    );
    standalone.pollNewEvents();
    expect(standalone.getContextUsage()).toEqual({
      tokens: 35_000,
      contextWindow: 131_072,
      percent: 27,
    });
  });

  it("expands parallel Subagents arrays via normalizeAgyToolCalls and resolves truncated invoke_subagent tool_calls from transcript_full.jsonl", () => {
    const norms = normalizeAgyToolCalls(20, 0, {
      name: "invoke_subagent",
      args: {
        Subagents: JSON.stringify([
          { Role: "Explorer", TypeName: "explore", Prompt: "Find files" },
          { role: "Reviewer", typeName: "review", prompt: "Check diffs" },
        ]),
      },
    });
    expect(norms).toHaveLength(2);
    expect(norms[0]).toMatchObject({
      toolCallId: "agy:20:0:sub:0",
      name: "subagent_run",
      args: { agent: "explore", label: "Explorer", task: "Find files" },
      subagentSpec: { role: "Explorer", typeName: "explore", prompt: "Find files" },
    });
    expect(norms[1]).toMatchObject({
      toolCallId: "agy:20:0:sub:1",
      name: "subagent_run",
      args: { agent: "review", label: "Reviewer", task: "Check diffs" },
      subagentSpec: { role: "Reviewer", typeName: "review", prompt: "Check diffs" },
    });

    // Single-element Subagents preserves baseId for backwards compatibility
    const single = normalizeAgyToolCalls(21, 0, {
      name: "invoke_subagent",
      args: { Subagents: [{ Role: "Solo", TypeName: "worker", Prompt: "Do it" }] },
    });
    expect(single).toHaveLength(1);
    expect(single[0]!.toolCallId).toBe("agy:21:0");

    // Truncated invoke_subagent more than 5 lines from tail still resolves from transcript_full.jsonl
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-agy-sub-trunc-"));
    tmpDirs.push(dir);
    const parentDir = path.join(dir, "parent-conv");
    fs.mkdirSync(parentDir, { recursive: true });
    const tPath = path.join(parentDir, "transcript.jsonl");
    const fullPath = path.join(parentDir, "transcript_full.jsonl");

    const paddingSteps = Array.from({ length: 7 }, (_, i) => ({
      step_index: i + 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: `2026-11-14T10:00:0${i + 1}Z`,
      content: `Note ${i}`,
    }));
    const truncatedSpawnStep = {
      step_index: 0,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-11-14T10:00:00Z",
      truncated_fields: ["tool_calls"],
      tool_calls: [{ name: "invoke_subagent", args: { Subagents: "[]" } }],
    };
    const fullSpawnStep = {
      ...truncatedSpawnStep,
      truncated_fields: undefined,
      tool_calls: [
        {
          name: "invoke_subagent",
          args: {
            Subagents: JSON.stringify([
              { Role: "Alpha", TypeName: "explore", Prompt: "Scan A" },
              { Role: "Beta", TypeName: "research", Prompt: "Scan B" },
            ]),
          },
        },
      ],
    };

    fs.writeFileSync(tPath, [truncatedSpawnStep, ...paddingSteps].map((s) => JSON.stringify(s)).join("\n") + "\n");
    fs.writeFileSync(fullPath, [fullSpawnStep, ...paddingSteps].map((s) => JSON.stringify(s)).join("\n") + "\n");

    const reader = new AgyTranscriptReader(tPath);
    const events = reader.pollNewEvents();
    const subs = events.filter((e) => e.type === "subagent_update");
    expect(subs).toHaveLength(2);
    expect(subs.map((s) => s.taskId)).toEqual(["agy:0:0:sub:0", "agy:0:0:sub:1"]);
    expect(subs.map((s) => s.label)).toEqual(["Alpha", "Beta"]);
    expect(reader.hasRunningSubagents()).toBe(true);
  });

  it("tracks async GENERIC spawn ack, live child transcript telemetry, and SYSTEM_MESSAGE completion", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-agy-sub-life-"));
    tmpDirs.push(dir);
    const parentDir = path.join(dir, "parent-conv");
    const child1Dir = path.join(dir, "child-conv-1");
    const child2Dir = path.join(dir, "child-conv-2");
    fs.mkdirSync(parentDir, { recursive: true });
    fs.mkdirSync(child1Dir, { recursive: true });
    fs.mkdirSync(child2Dir, { recursive: true });

    const parentPath = path.join(parentDir, "transcript.jsonl");
    const parentFullPath = path.join(parentDir, "transcript_full.jsonl");
    const child1Path = path.join(child1Dir, "transcript.jsonl");
    const child2Path = path.join(child2Dir, "transcript.jsonl");

    const step0 = {
      step_index: 0,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-11-14T10:00:00.000Z",
      tool_calls: [
        {
          name: "invoke_subagent",
          args: {
            Subagents: JSON.stringify([
              { Role: "Auditor", TypeName: "research", Prompt: "Audit code" },
              { Role: "Tester", TypeName: "test", Prompt: "Run checks" },
            ]),
          },
        },
      ],
    };
    const step1 = {
      step_index: 1,
      type: "GENERIC",
      status: "DONE",
      created_at: "2026-11-14T10:00:01.000Z",
      content:
        "Created the following subagents:\n" +
        JSON.stringify({ conversationId: "child-conv-1", logAbsoluteUri: pathToFileURL(child1Path).href }) +
        "\n" +
        JSON.stringify({ conversationId: "child-conv-2", logAbsoluteUri: pathToFileURL(child2Path).href }),
    };

    fs.writeFileSync(parentPath, [step0, step1].map((s) => JSON.stringify(s)).join("\n") + "\n");

    const reader = new AgyTranscriptReader(parentPath);
    const initialEvents = reader.pollNewEvents();
    // GENERIC ack keeps both subagents running and emits tool_execution_end for each
    expect(initialEvents.filter((e) => e.type === "tool_execution_end").map((e) => e.toolCallId)).toEqual([
      "agy:0:0:sub:0",
      "agy:0:0:sub:1",
    ]);
    expect(reader.hasRunningSubagents()).toBe(true);
    expect(reader.getSubagents().every((s) => s.status === "running")).toBe(true);

    // Child 1 writes steps while parent transcript has NO new bytes (deltaBytes === 0)
    fs.writeFileSync(
      child1Path,
      [
        {
          step_index: 0,
          type: "USER_INPUT",
          content: "User changed setting `Model Selection` from Gemini 2.5 Flash to Claude Sonnet 4.5.",
        },
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-14T10:00:02.000Z",
          thinking: "Inspecting repository layout",
          input_tokens: 1200,
          output_tokens: 300,
          cache_read_tokens: 5000,
          cache_write_tokens: 200,
          tool_calls: [{ name: "view_file", args: { AbsolutePath: '"/repo/a.ts"' } }],
        },
        {
          step_index: 2,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-14T10:00:03.000Z",
          input_tokens: 800,
          output_tokens: 150,
          tool_calls: [{ name: "run_command", args: { CommandLine: '"npm test"' } }],
        },
      ]
        .map((s) => JSON.stringify(s))
        .join("\n") + "\n",
    );

    const childPollEvents = reader.pollNewEvents();
    const child1Update = childPollEvents.find((e) => e.type === "subagent_update" && e.taskId === "agy:0:0:sub:0") as any;
    expect(child1Update).toBeDefined();
    expect(child1Update.status).toBe("running");
    expect(child1Update.model).toBe("Claude Sonnet 4.5");
    expect(child1Update.thinking).toBe("Inspecting repository layout");
    expect(child1Update.turns).toBe(2);
    expect(child1Update.toolCalls).toBe(2);
    expect(child1Update.tools).toEqual(["read", "bash"]);
    expect(child1Update.tokens).toEqual({
      input: 2000,
      output: 450,
      cacheRead: 5000,
      cacheWrite: 200,
      total: 7650,
    });

    // Child 1 finishes via SYSTEM_MESSAGE (with truncated_fields resolved from transcript_full.jsonl)
    // and Child 2 writes final tool before SYSTEM_MESSAGE arrives
    fs.writeFileSync(
      child2Path,
      JSON.stringify({
        step_index: 0,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-14T10:00:04.000Z",
        tool_calls: [{ name: "grep_search", args: { Query: '"TODO"' } }],
      }) + "\n",
    );
    const sys1Trunc = {
      step_index: 2,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      created_at: "2026-11-14T10:00:10.000Z",
      truncated_fields: ["content"],
      content: "<SYSTEM_MESSAGE>\n[Message] sender=child-conv-1 content=Trunc...",
    };
    const sys1Full = {
      ...sys1Trunc,
      truncated_fields: undefined,
      content:
        "The following is a <SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-14T10:00:10Z sender=child-conv-1 priority=HIGH content=Full audit findings from child 1\n</SYSTEM_MESSAGE>",
    };
    const sys2 = {
      step_index: 3,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      created_at: "2026-11-14T10:00:15.000Z",
      content:
        "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-14T10:00:15Z sender=child-conv-2 content=All checks green\n</SYSTEM_MESSAGE>",
    };
    fs.writeFileSync(parentFullPath, [step0, step1, sys1Full, sys2].map((s) => JSON.stringify(s)).join("\n") + "\n");
    fs.appendFileSync(parentPath, [sys1Trunc, sys2].map((s) => JSON.stringify(s)).join("\n") + "\n");

    const doneEvents = reader.pollNewEvents();
    const done1 = doneEvents.find((e) => e.type === "subagent_update" && e.taskId === "agy:0:0:sub:0") as any;
    const done2 = doneEvents.find((e) => e.type === "subagent_update" && e.taskId === "agy:0:0:sub:1") as any;
    expect(done1).toMatchObject({
      status: "completed",
      result: "Full audit findings from child 1",
      turns: 2,
      toolCalls: 2,
    });
    expect(done1.durationMs).toBeGreaterThanOrEqual(10_000);
    expect(done2).toMatchObject({
      status: "completed",
      result: "All checks green",
      tools: ["grep"],
      toolCalls: 1,
      turns: 1,
    });
    expect(reader.hasRunningSubagents()).toBe(false);
  });

  it("stops running subagents on manage_subagents kill and kill_all without overwriting completed ones", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-agy-sub-kill-"));
    tmpDirs.push(dir);
    const parentDir = path.join(dir, "parent");
    const c1Dir = path.join(dir, "child-f1");
    const c2Dir = path.join(dir, "child-f2");
    const c3Dir = path.join(dir, "child-f3");
    for (const d of [parentDir, c1Dir, c2Dir, c3Dir]) fs.mkdirSync(d, { recursive: true });

    const parentPath = path.join(parentDir, "transcript.jsonl");
    const c1Path = path.join(c1Dir, "transcript.jsonl");
    const c2Path = path.join(c2Dir, "transcript.jsonl");
    const c3Path = path.join(c3Dir, "transcript.jsonl");
    fs.writeFileSync(c1Path, "");
    fs.writeFileSync(
      c2Path,
      JSON.stringify({
        step_index: 0,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-05T03:30:20Z",
        input_tokens: 1000,
        output_tokens: 200,
        tool_calls: [{ name: "read_file", args: { Path: "/tmp/a.ts" } }],
      }) + "\n",
    );
    fs.writeFileSync(c3Path, "");

    const steps = [
      {
        step_index: 0,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-05T03:30:00Z",
        tool_calls: [
          { id: "call-f1", name: "invoke_subagent", args: { Role: "Unit F1", TypeName: "jd-fix-agent", Prompt: "Fix F1" } },
          { id: "call-f2", name: "invoke_subagent", args: { Role: "Unit F2", TypeName: "jd-fix-agent", Prompt: "Fix F2" } },
          { id: "call-f3", name: "invoke_subagent", args: { Role: "Unit F3", TypeName: "jd-fix-agent", Prompt: "Fix F3" } },
        ],
      },
      {
        step_index: 1,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-05T03:30:02Z",
        content: JSON.stringify({ conversationId: "child-f1", logAbsoluteUri: `file://${c1Path}` }),
      },
      {
        step_index: 2,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-05T03:30:03Z",
        content: JSON.stringify({ conversationId: "child-f2", logAbsoluteUri: `file://${c2Path}` }),
      },
      {
        step_index: 3,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-05T03:30:04Z",
        content: JSON.stringify({ conversationId: "child-f3", logAbsoluteUri: `file://${c3Path}` }),
      },
      // F1 finishes via SYSTEM_MESSAGE before kill
      {
        step_index: 4,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        created_at: "2026-12-05T03:30:57Z",
        content: "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-05T03:30:57Z sender=child-f1 priority=MESSAGE_PRIORITY_HIGH content=BLOCKED: missing write tools\n</SYSTEM_MESSAGE>",
      },
      // Parent kills all 3 conversationIds via manage_subagents (exact agy JSON-in-string args format)
      {
        step_index: 5,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-05T03:30:58Z",
        tool_calls: [
          {
            id: "call-kill",
            name: "manage_subagents",
            args: { Action: '"kill"', ConversationIds: '["child-f1", "child-f2", "child-f3"]' },
          },
        ],
      },
      {
        step_index: 6,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-05T03:31:05Z",
        content: "Successfully killed 3 subagent(s) and their descendants.",
      },
    ];
    fs.writeFileSync(parentPath, steps.map((s) => JSON.stringify(s)).join("\n") + "\n");

    const reader = new AgyTranscriptReader(parentPath);
    reader.readSnapshot();

    const byId = new Map(reader.getSubagents().map((s) => [s.taskId, s]));
    expect(byId.get("call-f1")).toMatchObject({ status: "completed", result: "BLOCKED: missing write tools" });
    expect(byId.get("call-f2")).toMatchObject({ status: "stopped", turns: 1, toolCalls: 1 });
    expect(byId.get("call-f3")).toMatchObject({ status: "stopped" });
    expect(reader.hasRunningSubagents()).toBe(false);

    // Spawn another subagent and stop it via manage_subagents kill_all
    const c4Dir = path.join(dir, "child-f4");
    fs.mkdirSync(c4Dir, { recursive: true });
    const c4Path = path.join(c4Dir, "transcript.jsonl");
    fs.writeFileSync(c4Path, "");
    fs.appendFileSync(
      parentPath,
      [
        {
          step_index: 7,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-05T03:31:10Z",
          tool_calls: [{ id: "call-f4", name: "invoke_subagent", args: { Role: "Unit F4", TypeName: "worker", Prompt: "Go" } }],
        },
        {
          step_index: 8,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-12-05T03:31:11Z",
          content: JSON.stringify({ conversationId: "child-f4", logAbsoluteUri: `file://${c4Path}` }),
        },
        {
          step_index: 9,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-05T03:31:20Z",
          tool_calls: [{ id: "call-kill-all", name: "manage_subagents", args: { Action: '"kill_all"' } }],
        },
        {
          step_index: 10,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-12-05T03:31:21Z",
          content: "Successfully killed all subagents.",
        },
      ]
        .map((s) => JSON.stringify(s))
        .join("\n") + "\n",
    );

    const killAllEvents = reader.pollNewEvents();
    expect(killAllEvents.some((e) => e.type === "subagent_update" && e.taskId === "call-f4" && e.status === "stopped")).toBe(true);
    expect(reader.hasRunningSubagents()).toBe(false);
  });

  it("stops running subagents and background tasks on server restart SYSTEM_MESSAGE notice", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-agy-sub-restart-"));
    tmpDirs.push(dir);
    const parentDir = path.join(dir, "parent");
    const childDir = path.join(dir, "child-r");
    fs.mkdirSync(parentDir, { recursive: true });
    fs.mkdirSync(childDir, { recursive: true });
    const parentPath = path.join(parentDir, "transcript.jsonl");
    const childPath = path.join(childDir, "transcript.jsonl");
    fs.writeFileSync(childPath, "");

    const steps = [
      {
        step_index: 0,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-06T18:10:00Z",
        tool_calls: [
          { id: "call-sub", name: "invoke_subagent", args: { Role: "Worker", TypeName: "worker", Prompt: "Work" } },
          { id: "call-cmd", name: "run_command", args: { CommandLine: "sleep 60" } },
        ],
      },
      {
        step_index: 1,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-06T18:10:01Z",
        content: JSON.stringify({ conversationId: "child-r", logAbsoluteUri: `file://${childPath}` }),
      },
      {
        step_index: 2,
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-06T18:10:02Z",
        content: "Tool is running as a background task with task id: parent/task-99\n",
      },
    ];
    fs.writeFileSync(parentPath, steps.map((s) => JSON.stringify(s)).join("\n") + "\n");

    const reader = new AgyTranscriptReader(parentPath);
    reader.readSnapshot();
    expect(reader.hasRunningSubagents()).toBe(true);
    expect(reader.hasRunningBackgroundTasks()).toBe(true);

    fs.appendFileSync(
      parentPath,
      JSON.stringify({
        step_index: 3,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        created_at: "2026-12-06T18:12:41Z",
        content:
          "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-06T18:12:41Z sender=system priority=MESSAGE_PRIORITY_LOW content=[Notice] All your subagents and background tasks have been stopped due to server restart. If you want a subagent to continue working, you must invoke a new one.\n</SYSTEM_MESSAGE>",
      }) + "\n",
    );

    const events = reader.pollNewEvents();
    expect(events.some((e) => e.type === "subagent_update" && e.taskId === "call-sub" && e.status === "stopped")).toBe(true);
    expect(events.some((e) => e.type === "tool_execution_end" && e.toolCallId === "call-cmd")).toBe(true);
    expect(reader.hasRunningSubagents()).toBe(false);
    expect(reader.hasRunningBackgroundTasks()).toBe(false);
  });

  it("completes all subagents when multiple [Message] wakeups are batched in a single SYSTEM_MESSAGE", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-agy-sub-batch-"));
    tmpDirs.push(dir);
    const parentDir = path.join(dir, "parent");
    const c1Dir = path.join(dir, "child-a");
    const c2Dir = path.join(dir, "child-b");
    for (const d of [parentDir, c1Dir, c2Dir]) fs.mkdirSync(d, { recursive: true });
    const parentPath = path.join(parentDir, "transcript.jsonl");
    const c1Path = path.join(c1Dir, "transcript.jsonl");
    const c2Path = path.join(c2Dir, "transcript.jsonl");
    fs.writeFileSync(c1Path, "");
    fs.writeFileSync(c2Path, "");

    const steps = [
      {
        step_index: 0,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-06T18:00:00Z",
        tool_calls: [
          { id: "call-a", name: "invoke_subagent", args: { Role: "Worker A", TypeName: "worker", Prompt: "A" } },
          { id: "call-b", name: "invoke_subagent", args: { Role: "Worker B", TypeName: "worker", Prompt: "B" } },
        ],
      },
      {
        step_index: 1,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-06T18:00:01Z",
        content: JSON.stringify({ conversationId: "child-a", logAbsoluteUri: `file://${c1Path}` }),
      },
      {
        step_index: 2,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-06T18:00:02Z",
        content: JSON.stringify({ conversationId: "child-b", logAbsoluteUri: `file://${c2Path}` }),
      },
      {
        step_index: 3,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        created_at: "2026-12-06T18:01:00Z",
        content:
          "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-06T18:00:58Z sender=child-a priority=MESSAGE_PRIORITY_HIGH content=Result from A\n[Message] timestamp=2026-12-06T18:01:00Z sender=child-b priority=MESSAGE_PRIORITY_HIGH content=Result from B\n</SYSTEM_MESSAGE>",
      },
    ];
    fs.writeFileSync(parentPath, steps.map((s) => JSON.stringify(s)).join("\n") + "\n");

    const reader = new AgyTranscriptReader(parentPath);
    reader.readSnapshot();

    const byId = new Map(reader.getSubagents().map((s) => [s.taskId, s]));
    expect(byId.get("call-a")).toMatchObject({ status: "completed", result: "Result from A" });
    expect(byId.get("call-b")).toMatchObject({ status: "completed", result: "Result from B" });
    expect(reader.hasRunningSubagents()).toBe(false);
  });

  it("masks subagent label, thinking, result, and error when redactContent is enabled, and marks GENERIC error cleanly", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-agy-sub-redact-"));
    tmpDirs.push(dir);
    const parentDir = path.join(dir, "parent");
    const childDir = path.join(dir, "child-r1");
    fs.mkdirSync(parentDir, { recursive: true });
    fs.mkdirSync(childDir, { recursive: true });
    const parentPath = path.join(parentDir, "transcript.jsonl");
    const childPath = path.join(childDir, "transcript.jsonl");

    fs.writeFileSync(
      parentPath,
      [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-14T10:00:00Z",
          tool_calls: [{ name: "invoke_subagent", args: { Role: "SecretRole", TypeName: "worker", Prompt: "Secret" } }],
        },
        {
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-11-14T10:00:01Z",
          content: JSON.stringify({ conversationId: "child-r1", logAbsoluteUri: pathToFileURL(childPath).href }),
        },
        {
          step_index: 2,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-14T10:00:02Z",
          tool_calls: [{ name: "invoke_subagent", args: { Role: "FailRole", TypeName: "worker", Prompt: "Fail" } }],
        },
        {
          step_index: 3,
          type: "GENERIC",
          status: "ERROR",
          created_at: "2026-11-14T10:00:03Z",
          content: "sensitive error message",
        },
      ]
        .map((s) => JSON.stringify(s))
        .join("\n") + "\n",
    );
    fs.writeFileSync(
      childPath,
      JSON.stringify({
        step_index: 0,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-14T10:00:02Z",
        thinking: "Secret thoughts",
        tool_calls: [{ name: "run_command", args: { CommandLine: '"ls"' } }],
      }) + "\n",
    );

    const reader = new AgyTranscriptReader(parentPath, () => true);
    reader.pollNewEvents();
    fs.appendFileSync(
      parentPath,
      JSON.stringify({
        step_index: 4,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        created_at: "2026-11-14T10:00:05Z",
        content: "<SYSTEM_MESSAGE>\n[Message] sender=child-r1 content=secret output\n</SYSTEM_MESSAGE>",
      }) + "\n",
    );
    reader.pollNewEvents();

    const subs = reader.getSubagents();
    expect(subs).toHaveLength(2);
    expect(subs[0]!.label).toBe("[redacted]");
    expect(subs[0]!.thinking).toBeUndefined();
    expect(subs[0]!.result).toBeUndefined();
    expect(subs[0]!.tools).toEqual(["bash"]);
    expect(subs[1]!.status).toBe("error");
    expect(subs[1]!.label).toBe("[redacted]");
    expect(subs[1]!.error).toBeUndefined();
  });

  it("rejects path traversal and out-of-scope logAbsoluteUri in GENERIC spawn ack", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-agy-sub-sec-"));
    tmpDirs.push(dir);
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-agy-sub-home-"));
    tmpDirs.push(homeDir);
    const homeSpy = vi.spyOn(os, "homedir").mockReturnValue(homeDir);

    try {
      const parentDir = path.join(dir, "parent");
      const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-agy-outside-"));
      tmpDirs.push(outsideDir);
      fs.mkdirSync(parentDir, { recursive: true });

      const parentPath = path.join(parentDir, "transcript.jsonl");
      const outsideTranscript = path.join(outsideDir, "transcript.jsonl");
      fs.writeFileSync(
        outsideTranscript,
        JSON.stringify({
          step_index: 0,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-14T10:00:01Z",
          thinking: "LEAKED_OUTSIDE_THINKING",
          tool_calls: [{ name: "run_command", args: { CommandLine: '"cat /etc/shadow"' } }],
        }) + "\n",
      );

      fs.writeFileSync(
        parentPath,
        [
          {
            step_index: 0,
            type: "PLANNER_RESPONSE",
            created_at: "2026-11-14T10:00:00Z",
            tool_calls: [
              {
                name: "invoke_subagent",
                args: {
                  Subagents: JSON.stringify([
                    { Role: "OutsideUri", TypeName: "worker", Prompt: "Test 1" },
                    { Role: "TraversalId", TypeName: "worker", Prompt: "Test 2" },
                  ]),
                },
              },
            ],
          },
          {
            step_index: 1,
            type: "GENERIC",
            status: "DONE",
            created_at: "2026-11-14T10:00:01Z",
            content:
              JSON.stringify({ conversationId: "valid-child-id", logAbsoluteUri: pathToFileURL(outsideTranscript).href }) +
              "\n" +
              JSON.stringify({ conversationId: "../../etc/passwd", logAbsoluteUri: "file:///etc/passwd" }),
          },
        ]
          .map((s) => JSON.stringify(s))
          .join("\n") + "\n",
      );

      const reader = new AgyTranscriptReader(parentPath);
      reader.pollNewEvents();
      const subs = reader.getSubagents();
      // Neither subagent should ever read from outsideTranscript or /etc/passwd
      expect(subs.every((s) => !s.thinking?.includes("LEAKED_OUTSIDE_THINKING"))).toBe(true);
      expect(subs[0]!.tools).toEqual([]);
      // Invalid conversationId "../../etc/passwd" is rejected as non-ack -> done, not running
      expect(subs[1]!.status).toBe("done");
    } finally {
      homeSpy.mockRestore();
    }
  });


  it("reads external context usage for claude, codex, and terminal footers", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "rp-ext-ctx-"));
    tmpDirs.push(home);
    const cwd = path.resolve("/mnt/repo/demo");
    const claudeDir = path.join(home, ".claude", "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(
      path.join(claudeDir, "sess-claude.jsonl"),
      JSON.stringify({
        type: "assistant",
        message: {
          usage: {
            input_tokens: 10_000,
            cache_creation_input_tokens: 20_000,
            cache_read_input_tokens: 49_000,
            output_tokens: 1_000,
          },
        },
      }) + "\n",
    );
    expect(readExternalAgentContextUsage("claude", cwd, "sess-claude", "", home)).toEqual({
      tokens: 80_000,
      contextWindow: 200_000,
      percent: 40,
    });

    const codexDir = path.join(home, ".codex", "sessions", "2026", "11", "11");
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(
      path.join(codexDir, "rollout-sess-codex.jsonl"),
      JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { total_tokens: 64_600 },
            model_context_window: 258_400,
          },
        },
      }) + "\n",
    );
    expect(readExternalAgentContextUsage("codex", cwd, "sess-codex", "", home)).toEqual({
      tokens: 64_600,
      contextWindow: 258_400,
      percent: 25,
    });

    expect(parseTerminalContextUsage("Footer: 92k / 200k tokens")).toEqual({
      tokens: 92_000,
      contextWindow: 200_000,
      percent: 46,
    });
    expect(parseTerminalContextUsage("65% context left", 200_000)).toEqual({
      tokens: 70_000,
      contextWindow: 200_000,
      percent: 35,
    });

    const agyDir = path.join(home, ".gemini", "antigravity-cli");
    fs.mkdirSync(agyDir, { recursive: true });
    fs.writeFileSync(path.join(agyDir, "settings.json"), JSON.stringify({ model: "Gemini 4 Hydrogen (Medium)" }));
    expect(readExternalAgentModel("agy", cwd, null, home)).toEqual({
      provider: "google",
      id: "Gemini 4 Hydrogen (Medium)",
    });

    // Per-session model from transcript USER_SETTINGS_CHANGE overrides global settings.json
    const sessionA = "conv-argon";
    const tPathA = resolveAgyTranscriptPath(sessionA, home);
    fs.mkdirSync(path.dirname(tPathA), { recursive: true });
    fs.writeFileSync(
      tPathA,
      JSON.stringify({
        step_index: 1,
        type: "USER_INPUT",
        content: "<USER_REQUEST>Hola</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from Gemini 4 Hydrogen (Medium) to Gemini 4 Argon (Medium).\n</USER_SETTINGS_CHANGE>",
      }) + "\n",
    );
    expect(readExternalAgentModel("agy", cwd, sessionA, home)).toEqual({
      provider: "google",
      id: "Gemini 4 Argon (Medium)",
    });

    const codexHomeDir = path.join(home, ".codex");
    fs.mkdirSync(codexHomeDir, { recursive: true });
    fs.writeFileSync(path.join(codexHomeDir, "config.toml"), 'model = "gpt-5.3-codex"\n');
    expect(readExternalAgentModel("codex", cwd, null, home)).toEqual({
      provider: "openai",
      id: "gpt-5.3-codex",
    });

    // Codex session JSONL turn_context.model overrides config.toml
    fs.writeFileSync(
      path.join(codexDir, "rollout-sess-codex-model.jsonl"),
      [
        JSON.stringify({ type: "session_meta", payload: { cwd } }),
        JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.6-luna" } }),
        JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.6-sol" } }),
      ].join("\n") + "\n",
    );
    expect(readExternalAgentModel("codex", cwd, "sess-codex-model", home)).toEqual({
      provider: "openai",
      id: "gpt-5.6-sol",
    });

    // Claude 1M context window + ignores <synthetic> model records
    fs.writeFileSync(
      path.join(claudeDir, "sess-claude-1m.jsonl"),
      [
        JSON.stringify({
          type: "assistant",
          message: {
            model: "claude-opus-4-6[1m]",
            usage: { input_tokens: 200_000, output_tokens: 50_000 },
          },
        }),
        JSON.stringify({
          type: "assistant",
          message: { model: "<synthetic>", content: [{ type: "text", text: "error" }] },
        }),
      ].join("\n") + "\n",
    );
    const claude1m = readExternalAgentMetadata("claude", cwd, "sess-claude-1m", "", home);
    expect(claude1m.model).toEqual({ provider: "anthropic", id: "claude-opus-4-6[1m]" });
    expect(claude1m.usage).toEqual({ tokens: 250_000, contextWindow: 1_000_000, percent: 25 });
  });

  it("getSessionTopic skips short confirmations and locks onto the first substantive prompt", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-agy-topic-"));
    tmpDirs.push(dir);
    const tPath = path.join(dir, "transcript.jsonl");

    fs.writeFileSync(
      tPath,
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-11-15T10:00:00Z",
        content: "<USER_REQUEST>\nsiii\n</USER_REQUEST>",
      }) + "\n",
    );

    const reader = new AgyTranscriptReader(tPath);
    reader.readSnapshot();
    expect(reader.getSessionTopic()).toBeNull();

    fs.appendFileSync(
      tPath,
      [
        {
          step_index: 1,
          type: "USER_INPUT",
          status: "DONE",
          created_at: "2026-11-15T10:01:00Z",
          content: "<USER_REQUEST>\nok si hagamole!\n</USER_REQUEST>",
        },
        {
          step_index: 2,
          type: "USER_INPUT",
          status: "DONE",
          created_at: "2026-11-15T10:02:00Z",
          content: "<USER_REQUEST>\nAdelante!\n</USER_REQUEST>",
        },
      ]
        .map((s) => JSON.stringify(s))
        .join("\n") + "\n",
    );
    reader.pollNewEvents();
    expect(reader.getSessionTopic()).toBeNull();

    fs.appendFileSync(
      tPath,
      JSON.stringify({
        step_index: 3,
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-11-15T10:03:00Z",
        content: "<USER_REQUEST>\nOk,\nCompactar tarjetas del panel de agentes\n</USER_REQUEST>",
      }) + "\n",
    );
    reader.pollNewEvents();
    expect(reader.getSessionTopic()).toBe("Compactar tarjetas del panel de agentes");

    fs.appendFileSync(
      tPath,
      JSON.stringify({
        step_index: 4,
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-11-15T10:04:00Z",
        content: "<USER_REQUEST>\nCambiar completamente de tema después\n</USER_REQUEST>",
      }) + "\n",
    );
    reader.pollNewEvents();
    expect(reader.getSessionTopic()).toBe("Compactar tarjetas del panel de agentes");
  });
});

describe("herdr-bridge & PreToolUse gate", () => {
  const tmpDirs: string[] = [];
  afterEach(() => {
    while (tmpDirs.length) {
      const dir = tmpDirs.pop()!;
      rmTmpDir(dir);
    }
  });

  it("parses herdr agent list and filters out pi and gentle-shell", () => {
    const raw = JSON.stringify({
      result: {
        agents: [
          {
            agent: "pi",
            pane_id: "w1:p1",
            cwd: "/repo/pi",
            agent_status: "idle",
          },
          {
            agent: "agy",
            pane_id: "w2:p1",
            tab_id: "w2:t1",
            workspace_id: "w2",
            cwd: "/repo/rempi",
            agent_status: "working",
            agent_session: {
              agent: "agy",
              kind: "id",
              value: "714f3508-72d1-45fb-bae6-89ddfec13d7a",
            },
            state_change_seq: 42,
          },
        ],
      },
    });
    const parsed = parseHerdrAgentList(raw);
    expect(parsed).toEqual([
      {
        agent: "agy",
        sessionId: "714f3508-72d1-45fb-bae6-89ddfec13d7a",
        status: "working",
        cwd: "/repo/rempi",
        paneId: "w2:p1",
        tabId: "w2:t1",
        workspaceId: "w2",
        title: null,
        stateChangeSeq: 42,
      },
    ]);
  });

  it("maps herdr agent status to Rp status preserving done", () => {
    expect(mapHerdrAgentStatus("working")).toBe("working");
    expect(mapHerdrAgentStatus("done")).toBe("done");
    expect(mapHerdrAgentStatus("blocked")).toBe("waiting_input");
    expect(mapHerdrAgentStatus("error")).toBe("error");
    expect(mapHerdrAgentStatus("idle")).toBe("idle");
    expect(mapHerdrAgentStatus(null)).toBe("idle");
    expect(mapHerdrAgentStatus(undefined)).toBe("idle");

    expect(herdrPriorityStatusRank({ status: "waiting_input" })).toBe(5);
    expect(herdrPriorityStatusRank({ status: "working" })).toBe(4);
    expect(herdrPriorityStatusRank({ status: "error" })).toBe(3);
    expect(herdrPriorityStatusRank({ status: "idle" })).toBe(2);
    expect(herdrPriorityStatusRank({ status: "done" })).toBe(2);
  });

  it("sends agent.closed once after a discovered pane disappears, then stops its connection", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-herdr-closed-"));
    tmpDirs.push(dir);
    let listPoll = 0;
    const transports = new Map<string, FakeTransport>();
    const runner = async (cmd: string, args: string[]) => {
      if (cmd === "herdr" && args[0] === "agent" && args[1] === "list") {
        listPoll++;
        return {
          code: 0,
          stdout: JSON.stringify({
            result: {
              agents: listPoll === 1 ? [{ agent: "claude", pane_id: "wS:p1", cwd: dir, agent_status: "idle" }] : [],
            },
          }),
          stderr: "",
        };
      }
      return { code: 0, stdout: "{}", stderr: "" };
    };
    const cfg: RpConfig = { ...DEFAULT_CONFIG, relayUrl: "https://relay.example.com", machineId: "M1", machineToken: "T1" };
    const bridge = new HerdrAgentBridge({
      relayUrl: "https://relay.example.com",
      machineId: "M1",
      token: "T1",
      cfg,
      herdrSession: null,
      runner,
      socketPath: makeTestSocketPath(dir, "agy-gate.sock"),
      pollIntervalMs: 60_000,
      connectionFactory: (opts) =>
        new Connection({
          ...opts,
          transportFactory: (_name, handlers) => {
            const transport = new FakeTransport("ws", handlers);
            transports.set(opts.agentId, transport);
            return transport;
          },
        }),
    });

    try {
      await bridge.poll();
      const session = bridge.getActiveSessions()[0]!;
      const transport = transports.get(session.agentId)!;
      transport.open();
      transport.receive({ v: 1, id: "w1", t: "agent.welcome", ts: Date.now(), d: { serverTime: Date.now(), lastSeq: null, pendingAnswers: [] } });
      expect(transport.sent.filter((env) => env.t === "agent.closed")).toHaveLength(0);
      expect(bridge.getActiveSessions()).toContain(session);

      const closeOriginal = session.closeFromHerdr.bind(session);
      const close = vi.spyOn(session, "closeFromHerdr");
      close.mockImplementation((reason, _graceMs) => closeOriginal(reason, 20));

      await bridge.poll();
      expect(transport.sent.filter((env) => env.t === "agent.closed")).toHaveLength(0);
      expect(bridge.getActiveSessions()).toContain(session);
      await bridge.poll();

      const closed = transport.sent.filter((env) => env.t === "agent.closed");
      expect(closed).toHaveLength(1);
      expect(closed[0]!.d).toEqual({ reason: "pane_closed" });
      expect(close).toHaveBeenCalledTimes(1);
      expect(bridge.getActiveSessions()).not.toContain(session);
      expect(session.conn.state).toBe("connected");
      await vi.waitFor(() => expect(session.conn.state).toBe("stopped"), { timeout: 1_000, interval: 5 });
    } finally {
      bridge.stop();
    }
  });

  it("never sends agent.closed while the pane is still listed", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-herdr-still-listed-"));
    tmpDirs.push(dir);
    const transports = new Map<string, FakeTransport>();
    const runner = async (cmd: string, args: string[]) => {
      if (cmd === "herdr" && args[0] === "agent" && args[1] === "list") {
        return {
          code: 0,
          stdout: JSON.stringify({
            result: { agents: [{ agent: "claude", pane_id: "wL:p1", cwd: dir, agent_status: "idle" }] },
          }),
          stderr: "",
        };
      }
      return { code: 0, stdout: "{}", stderr: "" };
    };
    const cfg: RpConfig = { ...DEFAULT_CONFIG, relayUrl: "https://relay.example.com", machineId: "M1", machineToken: "T1" };
    const bridge = new HerdrAgentBridge({
      relayUrl: "https://relay.example.com",
      machineId: "M1",
      token: "T1",
      cfg,
      herdrSession: null,
      runner,
      socketPath: makeTestSocketPath(dir, "agy-gate.sock"),
      pollIntervalMs: 60_000,
      connectionFactory: (opts) =>
        new Connection({
          ...opts,
          transportFactory: (_name, handlers) => {
            const transport = new FakeTransport("ws", handlers);
            transports.set(opts.agentId, transport);
            return transport;
          },
        }),
    });

    try {
      await bridge.poll();
      const session = bridge.getActiveSessions()[0]!;
      const transport = transports.get(session.agentId)!;
      transport.open();
      transport.receive({ v: 1, id: "w1", t: "agent.welcome", ts: Date.now(), d: { serverTime: Date.now(), lastSeq: null, pendingAnswers: [] } });

      await bridge.poll();
      await bridge.poll();
      await bridge.poll();

      expect(transport.sent.filter((env) => env.t === "agent.closed")).toHaveLength(0);
      expect(bridge.getActiveSessions()).toContain(session);
      expect(session.conn.state).toBe("connected");
    } finally {
      bridge.stop();
    }
  });

  it("keeps a vanished pane with an open prompt and does not send agent.closed", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-herdr-closed-prompt-"));
    tmpDirs.push(dir);
    let listPoll = 0;
    const transports = new Map<string, FakeTransport>();
    const runner = async (cmd: string, args: string[]) => {
      if (cmd === "herdr" && args[0] === "agent" && args[1] === "list") {
        listPoll++;
        return {
          code: 0,
          stdout: JSON.stringify({
            result: {
              agents: listPoll === 1 ? [{ agent: "claude", pane_id: "wS:p2", cwd: dir, agent_status: "idle" }] : [],
            },
          }),
          stderr: "",
        };
      }
      return { code: 0, stdout: "{}", stderr: "" };
    };
    const cfg: RpConfig = { ...DEFAULT_CONFIG, relayUrl: "https://relay.example.com", machineId: "M1", machineToken: "T1" };
    const bridge = new HerdrAgentBridge({
      relayUrl: "https://relay.example.com",
      machineId: "M1",
      token: "T1",
      cfg,
      herdrSession: null,
      runner,
      socketPath: makeTestSocketPath(dir, "agy-gate.sock"),
      pollIntervalMs: 60_000,
      connectionFactory: (opts) =>
        new Connection({
          ...opts,
          transportFactory: (_name, handlers) => {
            const transport = new FakeTransport("ws", handlers);
            transports.set(opts.agentId, transport);
            return transport;
          },
        }),
    });

    try {
      await bridge.poll();
      const session = bridge.getActiveSessions()[0]!;
      const transport = transports.get(session.agentId)!;
      transport.open();
      transport.receive({ v: 1, id: "w1", t: "agent.welcome", ts: Date.now(), d: { serverTime: Date.now(), lastSeq: null, pendingAnswers: [] } });
      session.broker.open({ kind: "confirm", title: "Confirm", message: "Keep pane open?" });

      await bridge.poll();
      await bridge.poll();

      expect(transport.sent.filter((env) => env.t === "agent.closed")).toHaveLength(0);
      expect(bridge.getActiveSessions()).toContain(session);
    } finally {
      bridge.stop();
    }
  });

  it("bridges discovered agy agents, delivers prompts via herdr, and gates dangerous commands via PreToolUse", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-herdr-bridge-"));
    tmpDirs.push(dir);
    const sockPath = makeTestSocketPath(dir, "agy-gate.sock");

    const transports = new Map<string, FakeTransport>();
    const calls: Array<{ cmd: string; args: string[] }> = [];

    const runner = async (cmd: string, args: string[]) => {
      calls.push({ cmd, args });
      if (cmd === "herdr" && args[0] === "agent" && args[1] === "list") {
        return {
          code: 0,
          stdout: JSON.stringify({
            result: {
              agents: [
                {
                  agent: "agy",
                  pane_id: "wS:p1",
                  tab_id: "wS:t1",
                  workspace_id: "wS",
                  cwd: dir,
                  agent_status: "idle",
                  agent_session: { value: "conv-123" },
                  state_change_seq: 1,
                },
              ],
            },
          }),
          stderr: "",
        };
      }
      return { code: 0, stdout: "{}", stderr: "" };
    };

    const cfg: RpConfig = { ...DEFAULT_CONFIG, relayUrl: "https://relay.example.com", machineId: "M1", machineToken: "T1" };

    const bridge = new HerdrAgentBridge({
      relayUrl: "https://relay.example.com",
      machineId: "M1",
      token: "T1",
      cfg,
      herdrSession: null,
      runner,
      socketPath: sockPath,
      pollIntervalMs: 60_000,
      connectionFactory: (opts) =>
        new Connection({
          ...opts,
          transportFactory: (_name, handlers) => {
            const t = new FakeTransport("ws", handlers);
            transports.set(opts.agentId, t);
            return t;
          },
        }),
    });

    bridge.start();
    try {
      await bridge.poll();
      const t = transports.get("M1:herdr:conv-123");
      expect(t).toBeDefined();
      t!.open();
      expect(t!.sent[0]?.t).toBe("agent.hello");
      expect((t!.sent[0]?.d as any).kind).toBe("agy");
      expect((t!.sent[0]?.d as any).herdr).toEqual({
        paneId: "wS:p1",
        tabId: "#0001|wS:t1",
        workspaceId: "wS",
        session: null,
      });

      t!.receive({ v: 1, id: "w1", t: "agent.welcome", ts: Date.now(), d: { serverTime: Date.now(), lastSeq: null, pendingAnswers: [] } });
      expect(t!.sent.some((e) => e.t === "agent.snapshot")).toBe(true);

      // Test user.message delivery to Herdr pane
      t!.receive({
        v: 1,
        id: "m1",
        t: "user.message",
        ts: Date.now(),
        d: { clientMsgId: "c1", text: "Hola agy" },
      });
      await vi.waitFor(() => {
        expect(calls).toContainEqual({ cmd: "herdr", args: ["agent", "prompt", "wS:p1", "Hola agy"] });
        expect(t!.sent.some((e) => e.t === "user.message.ack" && (e.d as any).disposition === "typed")).toBe(true);
      }, { timeout: 3_000, interval: 10 });

      // Fast-path PreToolUse: safe command returns allow immediately
      const safeRes = await runAgyHook(
        cfg,
        JSON.stringify({
          conversationId: "conv-123",
          toolCall: { name: "run_command", args: { CommandLine: '"npm test"' } },
        }),
        sockPath,
      );
      expect(safeRes).toEqual({ decision: "allow" });

      // Slow-path PreToolUse: dangerous command (sudo) opens prompt on relay and waits for phone answer
      const gatePromise = runAgyHook(
        cfg,
        JSON.stringify({
          conversationId: "conv-123",
          toolCall: { name: "run_command", args: { CommandLine: '"sudo rm -rf /tmp/test"' } },
        }),
        sockPath,
      );

      await vi.waitFor(() => {
        const promptEnv = t!.sent.find((e) => e.t === "prompt.open");
        expect(promptEnv).toBeDefined();
      }, { timeout: 3_000, interval: 10 });
      const promptEnv = t!.sent.find((e) => e.t === "prompt.open")!;
      const promptId = (promptEnv.d as any).promptId as string;

      // Simulate user tapping "Permitir siempre en esta sesión" (option index "1" -> ALLOW_SESSION) on phone
      t!.receive({
        v: 1,
        id: "pa1",
        t: "prompt.answer",
        ts: Date.now(),
        d: { promptId, clientMsgId: "ca1", answer: { optionIds: ["1"] } },
      });

      const gateRes = await gatePromise;
      expect(gateRes).toEqual({ decision: "allow" });

      // Subsequent identical dangerous command in same session is auto-allowed
      const cachedRes = await runAgyHook(
        cfg,
        JSON.stringify({
          conversationId: "conv-123",
          toolCall: { name: "run_command", args: { CommandLine: '"sudo rm -rf /tmp/test"' } },
        }),
        sockPath,
      );
      expect(cachedRes).toEqual({ decision: "allow" });

      // Test denying another dangerous command from phone
      const denyPromise = runAgyHook(
        cfg,
        JSON.stringify({
          conversationId: "conv-123",
          toolCall: { name: "run_command", args: { CommandLine: '"sudo reboot"' } },
        }),
        sockPath,
      );
      await vi.waitFor(() => {
        const denyPrompt = t!.sent.filter((e) => e.t === "prompt.open").at(-1);
        expect(denyPrompt).toBeDefined();
        expect((denyPrompt!.d as any).promptId).not.toBe(promptId);
      }, { timeout: 3_000, interval: 10 });
      const denyPrompt = t!.sent.filter((e) => e.t === "prompt.open").at(-1)!;
      t!.receive({
        v: 1,
        id: "pa2",
        t: "prompt.answer",
        ts: Date.now(),
        d: { promptId: (denyPrompt!.d as any).promptId, clientMsgId: "ca2", answer: { optionIds: ["2"] } },
      });
      const denyRes = await denyPromise;
      expect(denyRes).toEqual({ decision: "deny", reason: "Denegado desde RP móvil" });
    } finally {
      bridge.stop();
    }
  });

  it("installs rp-gate in ~/.gemini/config/hooks.json while preserving existing hooks", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-agy-hooks-"));
    tmpDirs.push(dir);
    const cfgDir = path.join(dir, ".gemini", "config");
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(
      path.join(cfgDir, "hooks.json"),
      JSON.stringify({
        herdr: { PreInvocation: [{ command: "herdr-hook", type: "command" }] },
      }),
    );

    const writtenPath = installAgyHooks("/usr/bin/node", "/opt/rp-plugin/bin/rp-host.mjs", dir, "linux");
    const content = JSON.parse(fs.readFileSync(writtenPath, "utf8"));
    expect(content.herdr).toBeDefined();
    expect(content["rp-gate"]).toEqual({
      enabled: true,
      PreToolUse: [
        {
          matcher: "run_command",
          hooks: [
            {
              type: "command",
              command: "'/usr/bin/node' '/opt/rp-plugin/bin/rp-host.mjs' agy-hook PreToolUse",
              timeout: 300,
            },
          ],
        },
      ],
      Stop: [
        {
          type: "command",
          command: "'/usr/bin/node' '/opt/rp-plugin/bin/rp-host.mjs' agy-hook Stop",
          timeout: 5,
        },
      ],
      SessionStart: [
        {
          type: "command",
          command: "'/usr/bin/node' '/opt/rp-plugin/bin/rp-host.mjs' agy-hook SessionStart",
          timeout: 5,
        },
      ],
    });

    // Test Windows quoting
    const winPath = installAgyHooks("C:\\Program Files\\nodejs\\node.exe", "C:\\opt\\rp\\bin\\rp-host.mjs", dir, "win32");
    const winContent = JSON.parse(fs.readFileSync(winPath, "utf8"));
    expect(winContent["rp-gate"].PreToolUse[0].hooks[0].command).toBe(
      '"C:\\Program Files\\nodejs\\node.exe" "C:\\opt\\rp\\bin\\rp-host.mjs" agy-hook PreToolUse',
    );
  });

  it("fails closed on malformed input, missing command, or broken socket request", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-herdr-bridge-failclose-"));
    tmpDirs.push(dir);
    const sockPath = makeTestSocketPath(dir, "agy-gate.sock");
    const cfg: RpConfig = { ...DEFAULT_CONFIG, relayUrl: "https://relay.example.com", machineId: "M1", machineToken: "T1" };

    // Malformed JSON stdin to runAgyHook fails closed
    const badJsonRes = await runAgyHook(cfg, "not valid json {", sockPath);
    expect(badJsonRes.decision).toBe("ask");

    // Disabled config or gate.mode === "off" returns "ask" instead of auto-allowing run_command
    const disabledRes = await runAgyHook(
      { ...cfg, enabled: false },
      JSON.stringify({
        conversationId: "conv-disabled",
        toolCall: { name: "run_command", args: { CommandLine: '"sudo rm -rf /tmp/test"' } },
      }),
      sockPath,
    );
    expect(disabledRes.decision).toBe("ask");

    const offModeRes = await runAgyHook(
      { ...cfg, gate: { ...cfg.gate, mode: "off" } },
      JSON.stringify({
        conversationId: "conv-off",
        toolCall: { name: "run_command", args: { CommandLine: '"sudo rm -rf /tmp/test"' } },
      }),
      sockPath,
    );
    expect(offModeRes.decision).toBe("ask");

    // run_command with empty / unparseable command fails closed
    const emptyCmdRes = await runAgyHook(
      cfg,
      JSON.stringify({
        conversationId: "conv-fail",
        toolCall: { name: "run_command", args: {} },
      }),
      sockPath,
    );
    expect(emptyCmdRes.decision).toBe("ask");

    // Start a bridge to test socket fail-closed behavior
    const bridge = new HerdrAgentBridge({
      relayUrl: "https://relay.example.com",
      machineId: "M1",
      token: "T1",
      cfg,
      herdrSession: null,
      runner: async () => ({ code: 0, stdout: '{"result":{"agents":[]}}', stderr: "" }),
      socketPath: sockPath,
      pollIntervalMs: 60_000,
    });
    bridge.start();

    try {
      // Connect directly to the gate socket and send malformed line
      const client = net.createConnection(sockPath);
      const respPromise = new Promise<any>((resolve) => {
        let buf = "";
        client.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          const nl = buf.indexOf("\n");
          if (nl >= 0) resolve(JSON.parse(buf.slice(0, nl).trim()));
        });
      });
      client.write("broken json line\n");
      const resp = await respPromise;
      expect(resp.decision).toBe("ask");
      client.destroy();

      // Send JSON missing conversationId or command
      const client2 = net.createConnection(sockPath);
      const respPromise2 = new Promise<any>((resolve) => {
        let buf = "";
        client2.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          const nl = buf.indexOf("\n");
          if (nl >= 0) resolve(JSON.parse(buf.slice(0, nl).trim()));
        });
      });
      client2.write(JSON.stringify({ conversationId: "", command: "" }) + "\n");
      const resp2 = await respPromise2;
      expect(resp2.decision).toBe("ask");
      client2.destroy();
    } finally {
      bridge.stop();
    }
  });

  it("extractRecentCommandOutput returns snippet from last command occurrence", () => {
    const term = "Previous history\nline 2\n> /usage\n  Model: gemini-3.8-flash\n  Tokens: 120";
    expect(extractRecentCommandOutput(term, "/usage")).toBe("> /usage\n  Model: gemini-3.8-flash\n  Tokens: 120");
    expect(extractRecentCommandOutput(term, "/nonexistent")).toBe(term);
    expect(extractRecentCommandOutput(term)).toBe(term);
  });

  it("captures slash command output via pane fallback and settles without infinite thinking", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-slash-cmd-"));
    tmpDirs.push(dir);
    const sockPath = makeTestSocketPath(dir, "agy-gate.sock");
    const transports = new Map<string, FakeTransport>();
    const calls: Array<{ cmd: string; args: string[] }> = [];

    const runner = async (cmd: string, args: string[]) => {
      calls.push({ cmd, args });
      if (cmd === "herdr" && args[0] === "agent" && args[1] === "list") {
        return {
          code: 0,
          stdout: JSON.stringify({
            result: {
              agents: [
                {
                  agent: "claude",
                  pane_id: "wS:p2",
                  cwd: dir,
                  agent_status: "idle",
                  state_change_seq: 1,
                },
              ],
            },
          }),
          stderr: "",
        };
      }
      if (cmd === "herdr" && args[0] === "pane" && args[1] === "read") {
        return {
          code: 0,
          stdout: JSON.stringify({
            result: {
              text: "Previous logs\n> /usage\n  Claude 3.7 Sonnet: 450 tokens\n",
            },
          }),
          stderr: "",
        };
      }
      return { code: 0, stdout: "{}", stderr: "" };
    };

    const cfg: RpConfig = { ...DEFAULT_CONFIG, relayUrl: "https://relay.example.com", machineId: "M1", machineToken: "T1" };
    const bridge = new HerdrAgentBridge({
      relayUrl: "https://relay.example.com",
      machineId: "M1",
      token: "T1",
      cfg,
      herdrSession: null,
      runner,
      socketPath: sockPath,
      pollIntervalMs: 60_000,
      connectionFactory: (opts) =>
        new Connection({
          ...opts,
          transportFactory: (_name, handlers) => {
            const t = new FakeTransport("ws", handlers);
            transports.set(opts.agentId, t);
            return t;
          },
        }),
    });

    bridge.start();
    try {
      await bridge.poll();
      const t = transports.get("M1:herdr:pane-wS:p2");
      expect(t).toBeDefined();
      t!.open();
      t!.receive({ v: 1, id: "w1", t: "agent.welcome", ts: Date.now(), d: { serverTime: Date.now(), lastSeq: null, pendingAnswers: [] } });

      // Deliver slash command with asCommand: true
      t!.receive({
        v: 1,
        id: "m2",
        t: "user.message",
        ts: Date.now(),
        d: { clientMsgId: "c2", text: "/usage", asCommand: true },
      });

      // Verify immediate send-text + send-keys Enter and ack
      await vi.waitFor(() => {
        expect(calls).toContainEqual({ cmd: "herdr", args: ["pane", "send-text", "wS:p2", "/usage"] });
        expect(calls).toContainEqual({ cmd: "herdr", args: ["pane", "send-keys", "wS:p2", "--", "Enter"] });
        expect(t!.sent.some((e) => e.t === "user.message.ack" && (e.d as any).disposition === "command")).toBe(true);
      }, { timeout: 3_000, interval: 10 });

      // Wait for the slash command fallback timer to fire and settle
      await vi.waitFor(() => {
        const userEnd = t!.sent.find(
          (e) => e.t === "agent.event" && (e.d as any).e?.type === "message_end" && (e.d as any).e?.message?.role === "user",
        );
        expect(userEnd).toBeDefined();
        const msgEnd = t!.sent.find(
          (e) => e.t === "agent.event" && (e.d as any).e?.type === "message_end" && (e.d as any).e?.message?.role === "assistant",
        );
        expect(msgEnd).toBeDefined();
        const content = ((msgEnd!.d as any).e.message.content[0] as any).text;
        expect(content).toContain("> /usage\n  Claude 3.7 Sonnet: 450 tokens");

        const settled = t!.sent.find((e) => e.t === "agent.event" && (e.d as any).e?.type === "agent_settled");
        expect(settled).toBeDefined();
      }, { timeout: 4_000, interval: 25 });

      // Test /term live terminal peek without typing /term into the pane
      t!.sent.length = 0;
      calls.length = 0;
      t!.receive({
        v: 1,
        id: "m3",
        t: "user.message",
        ts: Date.now(),
        d: { clientMsgId: "c3", text: "/term", asCommand: true },
      });

      await vi.waitFor(() => {
        expect(calls).not.toContainEqual({ cmd: "herdr", args: ["pane", "send-text", "wS:p2", "/term"] });
        expect(calls).toContainEqual({ cmd: "herdr", args: ["pane", "read", "--source", "recent", "--lines", "60", "wS:p2"] });
        const termEnd = t!.sent.find(
          (e) => e.t === "agent.event" && (e.d as any).e?.type === "message_end" && (e.d as any).e?.message?.role === "assistant",
        );
        expect(termEnd).toBeDefined();
        const termText = ((termEnd!.d as any).e.message.content[0] as any).text;
        expect(termText).toContain("Claude 3.7 Sonnet: 450 tokens");
      }, { timeout: 2_000, interval: 20 });
    } finally {
      bridge.stop();
    }
  });

  it("avoids fake timestamps on initial terminal snapshot and defers message_end on initial poll", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-no-fake-ts-"));
    tmpDirs.push(dir);
    const sockPath = makeTestSocketPath(dir, "agy-gate.sock");
    const transports = new Map<string, FakeTransport>();

    const runner = async (cmd: string, args: string[]) => {
      if (cmd === "herdr" && args[0] === "agent" && args[1] === "list") {
        return {
          code: 0,
          stdout: JSON.stringify({
            result: {
              agents: [
                {
                  agent: "codex",
                  pane_id: "wS:p3",
                  cwd: dir,
                  agent_status: "idle",
                  state_change_seq: 1,
                },
              ],
            },
          }),
          stderr: "",
        };
      }
      if (cmd === "herdr" && args[0] === "pane" && args[1] === "read") {
        return {
          code: 0,
          stdout: JSON.stringify({ result: { text: "Existing terminal contents\n" } }),
          stderr: "",
        };
      }
      return { code: 0, stdout: "{}", stderr: "" };
    };

    const cfg: RpConfig = { ...DEFAULT_CONFIG, relayUrl: "https://relay.example.com", machineId: "M1", machineToken: "T1" };
    const bridge = new HerdrAgentBridge({
      relayUrl: "https://relay.example.com",
      machineId: "M1",
      token: "T1",
      cfg,
      herdrSession: null,
      runner,
      socketPath: sockPath,
      pollIntervalMs: 60_000,
      connectionFactory: (opts) =>
        new Connection({
          ...opts,
          transportFactory: (_name, handlers) => {
            const t = new FakeTransport("ws", handlers);
            transports.set(opts.agentId, t);
            return t;
          },
        }),
    });

    bridge.start();
    try {
      await bridge.poll();
      const t = transports.get("M1:herdr:pane-wS:p3");
      expect(t).toBeDefined();
      t!.open();
      t!.receive({ v: 1, id: "w1", t: "agent.welcome", ts: Date.now(), d: { serverTime: Date.now(), lastSeq: null, pendingAnswers: [] } });

      // The initial snapshot must NOT have fake timestamps or entries before any turn
      const snapshotEnv = t!.sent.find((e) => e.t === "agent.snapshot");
      expect(snapshotEnv).toBeDefined();
      expect((snapshotEnv!.d as any).entries).toEqual([]);
      expect((snapshotEnv!.d as any).lastActivityAt).toBeUndefined();

      // Trigger poll now - initial poll must establish baseline without emitting message_end
      const session = bridge.getActiveSessions()[0]!;
      await session.pollTranscriptNow();

      const initialMessageEnd = t!.sent.find((e) => e.t === "agent.event" && (e.d as any).e?.type === "message_end");
      expect(initialMessageEnd).toBeUndefined();
    } finally {
      bridge.stop();
    }
  });

  it("does not produce an unhandled rejection if transcript reader throws during polling", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-throw-transcript-"));
    tmpDirs.push(dir);

    let unhandled: any = null;
    const onUnhandled = (reason: any) => {
      unhandled = reason;
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const cfg: RpConfig = { ...DEFAULT_CONFIG, relayUrl: "https://relay.example.com", machineId: "M1", machineToken: "T1" };
      const logs: string[] = [];
      const session = new BridgedAgentSession(
        {
          agent: "agy",
          sessionId: "conv-throw",
          status: "idle",
          cwd: dir,
          paneId: "wS:p9",
          tabId: null,
          workspaceId: null,
          title: null,
          stateChangeSeq: 1,
        },
        {
          relayUrl: "https://relay.example.com",
          machineId: "M1",
          token: "T1",
          cfg,
          herdrSession: null,
          runner: async () => ({ code: 0, stdout: "{}", stderr: "" }),
          onLog: (m) => logs.push(m),
        },
      );

      const brokenReader = (session as any).transcriptReader;
      brokenReader.pollNewEvents = () => {
        throw new Error("simulated disk error in pollNewEvents");
      };

      // Call pollTranscriptNow() without await
      session.pollTranscriptNow();

      // Give event loop ticks to see if unhandledRejection is triggered
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setTimeout(r, 10));

      expect(unhandled).toBeNull();
      expect(logs.some((l) => l.includes("simulated disk error"))).toBe(true);

      session.stop();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("preserves Herdr visual order, closes pane fallback on migration, retires persisted orphans, and handles notifyPaneClosed", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-herdr-lifecycle-"));
    tmpDirs.push(dir);
    const stateFile = path.join(dir, "herdr-active-sessions.json");
    fs.writeFileSync(
      stateFile,
      JSON.stringify([
        {
          agent: "agy",
          sessionId: "orphan-session",
          status: "idle",
          cwd: dir,
          paneId: "wOrphan:p1",
          tabId: "wOrphan:t1",
          workspaceId: "wOrphan",
          title: null,
          stateChangeSeq: 0,
        },
      ]),
    );

    let pollStep = 0;
    const transports = new Map<string, FakeTransport>();
    const runner = async (cmd: string, args: string[]) => {
      if (cmd === "herdr" && args[0] === "agent" && args[1] === "list") {
        pollStep++;
        const agents =
          pollStep === 1
            ? [
                { agent: "agy", pane_id: "w1:p1", tab_id: "w1:t1", workspace_id: "w1", cwd: dir, agent_status: "idle" },
                {
                  agent: "agy",
                  pane_id: "w2:p1",
                  tab_id: "w2:t1",
                  workspace_id: "w2",
                  cwd: dir,
                  agent_status: "working",
                  agent_session: { value: "conv-second" },
                },
              ]
            : [
                {
                  agent: "agy",
                  pane_id: "w1:p1",
                  tab_id: "w1:t1",
                  workspace_id: "w1",
                  cwd: dir,
                  agent_status: "idle",
                  agent_session: { value: "conv-first" },
                },
                {
                  agent: "agy",
                  pane_id: "w2:p1",
                  tab_id: "w2:t1",
                  workspace_id: "w2",
                  cwd: dir,
                  agent_status: "idle",
                  agent_session: { value: "conv-second" },
                },
              ];
        return { code: 0, stdout: JSON.stringify({ result: { agents } }), stderr: "" };
      }
      return { code: 0, stdout: "{}", stderr: "" };
    };

    const cfg: RpConfig = { ...DEFAULT_CONFIG, relayUrl: "https://relay.example.com", machineId: "M1", machineToken: "T1" };
    const bridge = new HerdrAgentBridge({
      relayUrl: "https://relay.example.com",
      machineId: "M1",
      token: "T1",
      cfg,
      herdrSession: null,
      runner,
      socketPath: makeTestSocketPath(dir, "agy-gate.sock"),
      stateFile,
      pollIntervalMs: 60_000,
      connectionFactory: (opts) =>
        new Connection({
          ...opts,
          transportFactory: (_name, handlers) => {
            const t = new FakeTransport("ws", handlers);
            transports.set(opts.agentId, t);
            return t;
          },
        }),
    });

    try {
      await bridge.poll();

      // 1. Orphan session from previous run connects and sends agent.closed
      const orphanT = transports.get("M1:herdr:orphan-session");
      expect(orphanT).toBeDefined();
      orphanT!.open();
      orphanT!.receive({ v: 1, id: "wo", t: "agent.welcome", ts: Date.now(), d: { serverTime: Date.now(), lastSeq: null, pendingAnswers: [] } });
      await vi.waitFor(() => {
        expect(orphanT!.sent.some((e) => e.t === "agent.closed" && (e.d as any).reason === "pane_closed")).toBe(true);
      }, { timeout: 2_000, interval: 10 });

      // 2. Priority sort places the working session (w2:p1) first (#0001) and the idle fallback (w1:p1) second (#0002)
      const fallbackT = transports.get("M1:herdr:pane-w1:p1");
      const secondT = transports.get("M1:herdr:conv-second");
      expect(fallbackT).toBeDefined();
      expect(secondT).toBeDefined();
      fallbackT!.open();
      fallbackT!.receive({ v: 1, id: "wf", t: "agent.welcome", ts: Date.now(), d: { serverTime: Date.now(), lastSeq: null, pendingAnswers: [] } });
      secondT!.open();
      secondT!.receive({ v: 1, id: "ws", t: "agent.welcome", ts: Date.now(), d: { serverTime: Date.now(), lastSeq: null, pendingAnswers: [] } });
      expect((secondT!.sent[0]?.d as any).herdr.tabId).toBe("#0001|w2:t1");
      expect((fallbackT!.sent[0]?.d as any).herdr.tabId).toBe("#0002|w1:t1");

      // 3. On poll 2, w1:p1 gets sessionId "conv-first" -> pane-w1:p1 sends agent.closed
      await bridge.poll();
      expect(fallbackT!.sent.some((e) => e.t === "agent.closed" && (e.d as any).reason === "pane_closed")).toBe(true);

      const firstT = transports.get("M1:herdr:conv-first");
      expect(firstT).toBeDefined();
      firstT!.open();
      firstT!.receive({ v: 1, id: "w1", t: "agent.welcome", ts: Date.now(), d: { serverTime: Date.now(), lastSeq: null, pendingAnswers: [] } });

      // 4. notifyPaneClosed immediately sends agent.closed and suppresses revival on poll
      bridge.notifyPaneClosed("w2:p1");
      expect(secondT!.sent.some((e) => e.t === "agent.closed" && (e.d as any).reason === "pane_closed")).toBe(true);
    } finally {
      bridge.stop();
    }
  });

  it("deduplicates user.message by clientMsgId, rejects agent_blocked without send-text, expires optimistic working, rejects unauthenticated gate IPC, and defers promotion while gate prompts are open", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-herdr-hardening-"));
    tmpDirs.push(dir);
    const sockPath = makeTestSocketPath(dir, "gate.sock");
    const calls: Array<{ cmd: string; args: string[] }> = [];
    let pollStep = 0;

    const runner = async (cmd: string, args: string[]) => {
      calls.push({ cmd, args });
      if (cmd === "herdr" && args[0] === "agent" && args[1] === "list") {
        pollStep++;
        const agents =
          pollStep === 1
            ? [{ agent: "agy", pane_id: "w1:p1", tab_id: "w1:t1", workspace_id: "w1", cwd: dir, agent_status: "idle" }]
            : [
                {
                  agent: "agy",
                  pane_id: "w1:p1",
                  tab_id: "w1:t1",
                  workspace_id: "w1",
                  cwd: dir,
                  agent_status: "idle",
                  agent_session: { value: "conv-promoted" },
                },
              ];
        return { code: 0, stdout: JSON.stringify({ result: { agents } }), stderr: "" };
      }
      if (cmd === "herdr" && args[0] === "agent" && args[1] === "prompt") {
        if (args.includes("blocked prompt")) {
          return { code: 1, stdout: "", stderr: "agent_blocked: dialog open" };
        }
        return { code: 0, stdout: "{}", stderr: "" };
      }
      return { code: 0, stdout: "{}", stderr: "" };
    };

    const cfg: RpConfig = { ...DEFAULT_CONFIG, relayUrl: "https://relay.example.com", machineId: "M1", machineToken: "T1" };
    const transports = new Map<string, FakeTransport>();
    const bridge = new HerdrAgentBridge({
      relayUrl: "https://relay.example.com",
      machineId: "M1",
      token: "T1",
      cfg,
      herdrSession: null,
      runner,
      socketPath: sockPath,
      stateFile: null,
      pollIntervalMs: 60_000,
      connectionFactory: (opts) =>
        new Connection({
          ...opts,
          transportFactory: (_name, handlers) => {
            const t = new FakeTransport("ws", handlers);
            transports.set(opts.agentId, t);
            return t;
          },
        }),
    });

    bridge.start();
    try {
      await bridge.poll();
      const t1 = transports.get("M1:herdr:pane-w1:p1")!;
      t1.open();
      t1.receive({ v: 1, id: "w1", t: "agent.welcome", ts: Date.now(), d: { serverTime: Date.now(), lastSeq: null, pendingAnswers: [] } });

      // 1. clientMsgId deduplication prevents duplicate prompt injection
      t1.receive({ v: 1, id: "m1", t: "user.message", ts: Date.now(), d: { clientMsgId: "dup-1", text: "first prompt" } });
      await vi.waitFor(() => {
        expect(t1.sent.some((e) => e.t === "user.message.ack" && (e.d as any).clientMsgId === "dup-1")).toBe(true);
      });
      t1.receive({ v: 1, id: "m2", t: "user.message", ts: Date.now(), d: { clientMsgId: "dup-1", text: "first prompt" } });
      await new Promise((r) => setTimeout(r, 30));
      const promptCalls = calls.filter((c) => c.cmd === "herdr" && c.args[0] === "agent" && c.args[1] === "prompt" && c.args.includes("first prompt"));
      expect(promptCalls).toHaveLength(1);
      expect(t1.sent.filter((e) => e.t === "user.message.ack" && (e.d as any).clientMsgId === "dup-1")).toHaveLength(2);

      // 2. agent_blocked rejects cleanly without pane send-text fallback
      t1.receive({ v: 1, id: "m3", t: "user.message", ts: Date.now(), d: { clientMsgId: "blk-1", text: "blocked prompt" } });
      await vi.waitFor(() => {
        expect(t1.sent.some((e) => e.t === "user.message.ack" && (e.d as any).clientMsgId === "blk-1")).toBe(true);
      });
      const blkAck = t1.sent.find((e) => e.t === "user.message.ack" && (e.d as any).clientMsgId === "blk-1")!;
      expect(blkAck.d).toEqual({ clientMsgId: "blk-1", disposition: "rejected", method: "herdr", error: "agent_blocked" });
      expect(calls.some((c) => c.cmd === "herdr" && c.args[0] === "pane" && c.args[1] === "send-text")).toBe(false);

      // 3. Unauthenticated gate socket client request fails closed without opening a prompt
      const rawResp = await new Promise<any>((resolve, reject) => {
        const client = net.createConnection(sockPath);
        client.setEncoding("utf8");
        let out = "";
        client.on("connect", () => {
          client.write(JSON.stringify({ conversationId: "conv-unauth", paneId: "w1:p1", command: "sudo ls", nonce: "n1", sig: "0000" }) + "\n");
        });
        client.on("data", (chunk) => {
          out += chunk;
          if (out.includes("\n")) {
            client.destroy();
            resolve(JSON.parse(out.trim()));
          }
        });
        client.on("error", reject);
      });
      expect(rawResp.decision).toBe("ask");
      expect(t1.sent.some((e) => e.t === "prompt.open")).toBe(false);

      // 4. Open gate prompt on pane fallback defers pane promotion across poll, then completes once resolved
      const prevPaneEnv = process.env.HERDR_PANE_ID;
      process.env.HERDR_PANE_ID = "w1:p1";
      let gatePromise: ReturnType<typeof runAgyHook>;
      try {
        gatePromise = runAgyHook(
          cfg,
          JSON.stringify({ conversationId: "conv-during-gate", toolCall: { name: "run_command", args: { CommandLine: '"sudo ls"' } } }),
          sockPath,
        );
      } finally {
        if (prevPaneEnv === undefined) delete process.env.HERDR_PANE_ID;
        else process.env.HERDR_PANE_ID = prevPaneEnv;
      }
      await vi.waitFor(() => {
        expect(t1.sent.some((e) => e.t === "prompt.open")).toBe(true);
      });
      const promptId = (t1.sent.find((e) => e.t === "prompt.open")!.d as any).promptId as string;

      // Poll while gate prompt is open -> pane-w1:p1 stays alive, no agent.closed yet
      await bridge.poll();
      expect(t1.sent.some((e) => e.t === "agent.closed")).toBe(false);
      expect(transports.has("M1:herdr:conv-promoted")).toBe(false);

      t1.receive({ v: 1, id: "pa-defer", t: "prompt.answer", ts: Date.now(), d: { promptId, answer: { optionIds: ["0"] } } });
      await expect(gatePromise).resolves.toEqual({ decision: "allow" });

      // Next poll after prompt closes completes promotion seamlessly
      await bridge.poll();
      expect(t1.sent.some((e) => e.t === "agent.closed" && (e.d as any).reason === "pane_closed")).toBe(true);
      expect(transports.has("M1:herdr:conv-promoted")).toBe(true);
    } finally {
      bridge.stop();
    }
  });

  it("expires optimistic working state and emits agent_settled when Herdr stays idle", async () => {
    vi.useFakeTimers();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-herdr-optimistic-"));
    tmpDirs.push(dir);
    try {
      const cfg: RpConfig = { ...DEFAULT_CONFIG, relayUrl: "https://relay.example.com", machineId: "M1", machineToken: "T1" };
      const t = { instance: null as FakeTransport | null };
      const runner = async () => ({ code: 0, stdout: "{}", stderr: "" });
      const session = new BridgedAgentSession(
        { agent: "codex", sessionId: null, status: "idle", cwd: dir, paneId: "w9:p1", tabId: null, workspaceId: "w9", title: null, stateChangeSeq: 0 },
        {
          relayUrl: "https://relay.example.com",
          machineId: "M1",
          token: "T1",
          cfg,
          herdrSession: null,
          runner,
          connectionFactory: (opts) =>
            new Connection({
              ...opts,
              transportFactory: (_name, handlers) => {
                const ft = new FakeTransport("ws", handlers);
                t.instance = ft;
                return ft;
              },
            }),
        },
      );
      try {
        t.instance!.open();
        t.instance!.receive({ v: 1, id: "w", t: "agent.welcome", ts: Date.now(), d: { serverTime: Date.now(), lastSeq: null, pendingAnswers: [] } });
        t.instance!.receive({ v: 1, id: "u", t: "user.message", ts: Date.now(), d: { clientMsgId: "opt-1", text: "ping" } });
        await vi.waitFor(() => {
          expect(t.instance!.sent.some((e) => e.t === "agent.status" && (e.d as any).status === "working")).toBe(true);
        });
        await vi.advanceTimersByTimeAsync(8_200);
        const statuses = t.instance!.sent.filter((e) => e.t === "agent.status").map((e) => (e.d as any).status);
        expect(statuses[statuses.length - 1]).toBe("idle");
        expect(t.instance!.sent.some((e) => e.t === "agent.event" && (e.d as any).e?.type === "agent_settled")).toBe(true);
      } finally {
        session.stop();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-emits AGY subagents after early pollTranscriptNow on snapshot/resync and keeps fast 900ms polling while running", async () => {
    vi.useFakeTimers();
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-herdr-sub-home-"));
    tmpDirs.push(homeDir);
    const homeSpy = vi.spyOn(os, "homedir").mockReturnValue(homeDir);
    try {
      const parentConv = "conv-parent-sub";
      const childConv = "conv-child-sub";
      const parentPath = resolveAgyTranscriptPath(parentConv, homeDir);
      const childPath = resolveAgyTranscriptPath(childConv, homeDir);
      fs.mkdirSync(path.dirname(parentPath), { recursive: true });
      fs.mkdirSync(path.dirname(childPath), { recursive: true });

      fs.writeFileSync(
        parentPath,
        [
          {
            step_index: 0,
            type: "PLANNER_RESPONSE",
            created_at: "2026-11-14T10:00:00Z",
            tool_calls: [{ name: "invoke_subagent", args: { Role: "Researcher", TypeName: "research", Prompt: "Check" } }],
          },
          {
            step_index: 1,
            type: "GENERIC",
            status: "DONE",
            created_at: "2026-11-14T10:00:01Z",
            content: JSON.stringify({ conversationId: childConv, logAbsoluteUri: pathToFileURL(childPath).href }),
          },
        ]
          .map((s) => JSON.stringify(s))
          .join("\n") + "\n",
      );

      const cfg: RpConfig = { ...DEFAULT_CONFIG, relayUrl: "https://relay.example.com", machineId: "M1", machineToken: "T1" };
      const t = { instance: null as FakeTransport | null };
      const session = new BridgedAgentSession(
        { agent: "agy", sessionId: parentConv, status: "idle", cwd: homeDir, paneId: "w1:p1", tabId: null, workspaceId: "w1", title: null, stateChangeSeq: 0 },
        {
          relayUrl: "https://relay.example.com",
          machineId: "M1",
          token: "T1",
          cfg,
          herdrSession: null,
          runner: async () => ({ code: 0, stdout: "{}", stderr: "" }),
          connectionFactory: (opts) =>
            new Connection({
              ...opts,
              transportFactory: (_name, handlers) => {
                const ft = new FakeTransport("ws", handlers);
                t.instance = ft;
                return ft;
              },
            }),
        },
      );

      try {
        // Early poll before welcome queues events that dropQueuedEventsUpTo(this.seq) clears
        await session.pollTranscriptNow();

        t.instance!.open();
        t.instance!.receive({ v: 1, id: "w", t: "agent.welcome", ts: Date.now(), d: { serverTime: Date.now(), lastSeq: null, pendingAnswers: [] } });

        const snap = t.instance!.sent.find((e) => e.t === "agent.snapshot");
        expect(snap).toBeDefined();
        const snapSeq = (snap!.d as any).seq as number;
        const subEventsAfterSnap = t.instance!.sent.filter(
          (e) => e.t === "agent.event" && (e.d as any).e?.type === "subagent_update" && (e.d as any).seq > snapSeq,
        );
        expect(subEventsAfterSnap).toHaveLength(1);
        expect((subEventsAfterSnap[0]!.d as any).e).toMatchObject({
          taskId: "agy:0:0",
          label: "Researcher",
          status: "running",
        });

        // Fast 900ms polling runs even though session status is "idle", picking up child transcript updates
        fs.writeFileSync(
          childPath,
          JSON.stringify({
            step_index: 0,
            type: "PLANNER_RESPONSE",
            created_at: "2026-11-14T10:00:02Z",
            tool_calls: [{ name: "view_file", args: { AbsolutePath: '"/repo/x.ts"' } }],
          }) + "\n",
        );
        await vi.advanceTimersByTimeAsync(950);
        const childUpdated = t.instance!.sent.filter(
          (e) => e.t === "agent.event" && (e.d as any).e?.type === "subagent_update" && ((e.d as any).e?.tools?.length ?? 0) > 0,
        );
        expect(childUpdated.length).toBeGreaterThanOrEqual(1);
        expect((childUpdated[childUpdated.length - 1]!.d as any).e.tools).toEqual(["read"]);

        // Resync (sendSnapshot(false)) also emits current subagents after the new agent.snapshot
        const prevSentCount = t.instance!.sent.length;
        t.instance!.receive({ v: 1, id: "r1", t: "agent.resync", ts: Date.now(), d: {} });
        const afterResync = t.instance!.sent.slice(prevSentCount);
        const resyncSnap = afterResync.find((e) => e.t === "agent.snapshot");
        expect(resyncSnap).toBeDefined();
        const resyncSnapSeq = (resyncSnap!.d as any).seq as number;
        const resyncSub = afterResync.find(
          (e) => e.t === "agent.event" && (e.d as any).e?.type === "subagent_update" && (e.d as any).seq > resyncSnapSeq,
        );
        expect(resyncSub).toBeDefined();
        expect((resyncSub!.d as any).e.tools).toEqual(["read"]);
      } finally {
        session.stop();
      }
    } finally {
      homeSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("tracks child subagent model from requested Model arg and child session db instead of locking global settings.json", () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-agy-sub-model-"));
    tmpDirs.push(homeDir);
    const homeSpy = vi.spyOn(os, "homedir").mockReturnValue(homeDir);
    try {
      const agyCliDir = path.join(homeDir, ".gemini", "antigravity-cli");
    fs.mkdirSync(path.join(agyCliDir, "conversations"), { recursive: true });
    fs.writeFileSync(path.join(agyCliDir, "settings.json"), JSON.stringify({ model: "Gemini 4 Hydrogen (High)" }));

    const parentConv = "conv-parent-model";
    const childConv = "conv-child-flash";
    const parentPath = resolveAgyTranscriptPath(parentConv, homeDir);
    const childPath = resolveAgyTranscriptPath(childConv, homeDir);
    fs.mkdirSync(path.dirname(parentPath), { recursive: true });
    fs.mkdirSync(path.dirname(childPath), { recursive: true });

    fs.writeFileSync(
      parentPath,
      [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-14T10:00:00Z",
          tool_calls: [
            {
              name: "invoke_subagent",
              args: { Role: "Flash Probe", TypeName: "research", Model: "flash", Prompt: "Check" },
            },
          ],
        },
        {
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-11-14T10:00:01Z",
          content: JSON.stringify({ conversationId: childConv, logAbsoluteUri: pathToFileURL(childPath).href }),
        },
      ]
        .map((s) => JSON.stringify(s))
        .join("\n") + "\n",
    );

    const reader = new AgyTranscriptReader(parentPath);
    const firstEvents = reader.pollNewEvents();
    const initialSub = firstEvents.find((e) => e.type === "subagent_update") as any;
    expect(initialSub?.model).toBe("flash");
    expect(reader.getSubagents()[0]?.model).toBe("flash");

    // Once the child conversation writes gen_metadata to its own sqlite db, poll upgrades model cleanly
    const db = new DatabaseSync(path.join(agyCliDir, "conversations", `${childConv}.db`));
    try {
      db.exec("CREATE TABLE gen_metadata (idx INTEGER, data BLOB)");
      const modelId = "gemini-3.8-flash-tiered";
      const blob = Buffer.concat([Buffer.from([0xaa, 0x01, modelId.length]), Buffer.from(modelId, "utf8")]);
      db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(1, blob);
    } finally {
      db.close();
    }

    fs.writeFileSync(
      childPath,
      JSON.stringify({
        step_index: 0,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-14T10:00:02Z",
        tool_calls: [{ name: "read_file", args: { Path: "/repo/a.ts" } }],
      }) + "\n",
    );

    const secondEvents = reader.pollNewEvents();
    const upgradedSub = secondEvents.find((e) => e.type === "subagent_update") as any;
    expect(upgradedSub?.model).toBe("gemini-3.8-flash-tiered");
    expect(reader.getSubagents()[0]?.model).toBe("gemini-3.8-flash-tiered");
    } finally {
      homeSpy.mockRestore();
    }
  });

  it("omits completed pre-snapshot subagents after agent.snapshot while retaining recent and running ones", () => {
    vi.useFakeTimers();
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-herdr-sub-trunc-"));
    tmpDirs.push(homeDir);
    const homeSpy = vi.spyOn(os, "homedir").mockReturnValue(homeDir);
    try {
      const parentConv = "conv-parent-trunc";
      const oldChildConv = "conv-child-old";
      const recentChildConv = "conv-child-recent";
      const parentPath = resolveAgyTranscriptPath(parentConv, homeDir);
      const oldChildPath = resolveAgyTranscriptPath(oldChildConv, homeDir);
      const recentChildPath = resolveAgyTranscriptPath(recentChildConv, homeDir);
      fs.mkdirSync(path.dirname(parentPath), { recursive: true });
      fs.mkdirSync(path.dirname(oldChildPath), { recursive: true });
      fs.mkdirSync(path.dirname(recentChildPath), { recursive: true });

      const steps: unknown[] = [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-14T10:00:00Z",
          tool_calls: [{ name: "invoke_subagent", args: { Role: "Old Worker", TypeName: "odd-worker", Prompt: "Old" } }],
        },
        {
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-11-14T10:00:01Z",
          content: JSON.stringify({ conversationId: oldChildConv, logAbsoluteUri: pathToFileURL(oldChildPath).href }),
        },
        {
          step_index: 2,
          type: "SYSTEM_MESSAGE",
          created_at: "2026-11-14T10:00:02Z",
          content: `[Message] timestamp=2026-11-14T10:00:02Z sender=${oldChildConv} priority=MESSAGE_PRIORITY_HIGH content=Old finished`,
        },
      ];
      // Push enough subsequent turns to evict the old completed worker out of SNAPSHOT_LIMIT (200 entries)
      let idx = 3;
      for (let i = 0; i < 210; i++) {
        steps.push({
          step_index: idx++,
          type: "USER_INPUT",
          created_at: "2026-11-14T10:01:00Z",
          content: `<USER_REQUEST>msg ${i}</USER_REQUEST>`,
        });
      }
      steps.push(
        {
          step_index: idx++,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-14T10:02:00Z",
          tool_calls: [{ name: "invoke_subagent", args: { Role: "Recent Worker", TypeName: "research", Prompt: "New" } }],
        },
        {
          step_index: idx++,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-11-14T10:02:01Z",
          content: JSON.stringify({ conversationId: recentChildConv, logAbsoluteUri: pathToFileURL(recentChildPath).href }),
        },
        {
          step_index: idx++,
          type: "SYSTEM_MESSAGE",
          created_at: "2026-11-14T10:02:02Z",
          content: `[Message] timestamp=2026-11-14T10:02:02Z sender=${recentChildConv} priority=MESSAGE_PRIORITY_HIGH content=Recent finished`,
        },
      );
      fs.writeFileSync(parentPath, steps.map((s) => JSON.stringify(s)).join("\n") + "\n");

      const cfg: RpConfig = { ...DEFAULT_CONFIG, relayUrl: "https://relay.example.com", machineId: "M1", machineToken: "T1" };
      const t = { instance: null as FakeTransport | null };
      const session = new BridgedAgentSession(
        { agent: "agy", sessionId: parentConv, status: "idle", cwd: homeDir, paneId: "w1:p1", tabId: null, workspaceId: "w1", title: null, stateChangeSeq: 0 },
        {
          relayUrl: "https://relay.example.com",
          machineId: "M1",
          token: "T1",
          cfg,
          herdrSession: null,
          runner: async () => ({ code: 0, stdout: "{}", stderr: "" }),
          connectionFactory: (opts) =>
            new Connection({
              ...opts,
              transportFactory: (_name, handlers) => {
                const ft = new FakeTransport("ws", handlers);
                t.instance = ft;
                return ft;
              },
            }),
        },
      );

      try {
        t.instance!.open();
        t.instance!.receive({ v: 1, id: "w", t: "agent.welcome", ts: Date.now(), d: { serverTime: Date.now(), lastSeq: null, pendingAnswers: [] } });

        const snap = t.instance!.sent.find((e) => e.t === "agent.snapshot");
        expect(snap).toBeDefined();
        expect((snap!.d as any).truncated).toBe(true);
        const snapSeq = (snap!.d as any).seq as number;
        const postSnapSubs = t.instance!.sent
          .filter((e) => e.t === "agent.event" && (e.d as any).e?.type === "subagent_update" && (e.d as any).seq > snapSeq)
          .map((e) => (e.d as any).e.label);

        expect(postSnapSubs).toEqual(["Recent Worker"]);
        expect(postSnapSubs).not.toContain("Old Worker");
      } finally {
        session.stop();
      }
    } finally {
      homeSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe("agy background run_command tasks", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmTmpDir(d);
  });

  function setupBgWorkspace() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rp-agy-bg-"));
    dirs.push(tmp);
    const homeDir = path.join(tmp, "home");
    const convId = "bgparent-1111-2222-3333-444455556666";
    const transcriptPath = path.join(
      homeDir,
      ".gemini",
      "antigravity-cli",
      "brain",
      convId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const tasksDir = path.join(
      homeDir,
      ".gemini",
      "antigravity-cli",
      "brain",
      convId,
      ".system_generated",
      "tasks",
    );
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    fs.mkdirSync(tasksDir, { recursive: true });
    return { homeDir, convId, transcriptPath, tasksDir };
  }

  it("keeps background run_command running with live log tails until completion SYSTEM_MESSAGE", () => {
    const { convId, transcriptPath, tasksDir } = setupBgWorkspace();
    const taskId = "task-10";
    const taskSender = `${convId}/${taskId}`;
    const logPath = path.join(tasksDir, `${taskId}.log`);
    fs.writeFileSync(logPath, "Building project...\n");

    const appendSteps = (steps: unknown[]) => {
      fs.appendFileSync(transcriptPath, steps.map((s) => JSON.stringify(s)).join("\n") + "\n");
    };

    appendSteps([
      {
        step_index: 0,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-11-14T22:00:00Z",
        tool_calls: [
          {
            id: "call-deploy-1",
            name: "run_command",
            args: { CommandLine: '"npm run deploy"', toolSummary: '"Deploy cloud functions"' },
          },
        ],
      },
      {
        step_index: 1,
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-11-14T22:00:05Z",
        content: [
          "Created At: 2026-11-14T22:00:00-05:00",
          `Tool is running as a background task with task id: ${taskSender}`,
          "Task Description: npm run deploy",
          `Task logs are available at: ${pathToFileURL(logPath).href}`,
          "Log output:",
          "Building project...",
        ].join("\n"),
      },
    ]);

    const reader = new AgyTranscriptReader(transcriptPath);
    const snap = reader.readSnapshot();
    expect(snap.events.some((e) => e.type === "tool_execution_end")).toBe(false);
    expect(reader.hasRunningBackgroundTasks()).toBe(true);
    expect(reader.getActiveTask()).toBe("Deploy cloud functions");
    const startUpdates = snap.events.filter((e) => e.type === "tool_execution_update");
    expect(startUpdates.length).toBeGreaterThanOrEqual(1);
    expect((startUpdates.at(-1) as any).partialResult.content[0].text).toContain("Building project...");

    // Log grows asynchronously before transcript.jsonl appends anything new
    fs.appendFileSync(logPath, "Deploying endpoint alpha...\n");
    const poll1 = reader.pollNewEvents();
    expect(poll1.some((e) => e.type === "tool_execution_end")).toBe(false);
    const update1 = poll1.find((e) => e.type === "tool_execution_update") as any;
    expect(update1).toBeDefined();
    expect(update1.toolCallId).toBe("call-deploy-1");
    expect(update1.partialResult.content[0].text).toContain("Deploying endpoint alpha...");

    // Intermediate stabilization notice must NOT finish the background task
    appendSteps([
      {
        step_index: 2,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-11-14T22:00:15Z",
        content: `[Message] timestamp=2026-11-14T22:00:15Z sender=${taskSender} priority=MESSAGE_PRIORITY_HIGH content=The command output has stabilized for 5s. The output delta since last report is:\nStill deploying...`,
      },
    ]);
    const poll2 = reader.pollNewEvents();
    expect(poll2.some((e) => e.type === "tool_execution_end")).toBe(false);
    expect(reader.hasRunningBackgroundTasks()).toBe(true);

    // Final completion notice finishes the tool cleanly
    appendSteps([
      {
        step_index: 3,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-11-14T22:00:30Z",
        content: `[Message] timestamp=2026-11-14T22:00:30Z sender=${taskSender} priority=MESSAGE_PRIORITY_HIGH content=Task id "${taskSender}" finished with result:\n\nCommand exited with code 0.\n\nCommand output:\nDeployed OK`,
      },
    ]);
    const poll3 = reader.pollNewEvents();
    const endEv = poll3.find((e) => e.type === "tool_execution_end") as any;
    expect(endEv).toBeDefined();
    expect(endEv.toolCallId).toBe("call-deploy-1");
    expect(endEv.toolName).toBe("bash");
    expect(endEv.isError).toBe(false);
    expect(endEv.durationMs).toBe(30_003);
    expect(endEv.result.content[0].text).toContain("Deployed OK");
    expect(reader.hasRunningBackgroundTasks()).toBe(false);
  });

  it("handles non-zero exit code, safe log path confinement, daemons, kill, and redactContent", () => {
    const { convId, transcriptPath, tasksDir } = setupBgWorkspace();
    const taskFail = `${convId}/task-11`;
    const taskDaemon = `${convId}/task-12`;
    const taskKill = `${convId}/task-13`;
    const canonicalFailLog = path.join(tasksDir, "task-11.log");
    const daemonLog = path.join(tasksDir, "task-12.log");
    fs.writeFileSync(canonicalFailLog, "Safe log line\n");
    fs.writeFileSync(daemonLog, "Server listening on 3000\n");

    const lines = [
      // Traversal URI should fall back to canonical tasksDir/task-11.log
      {
        step_index: 0,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-11-14T22:01:00Z",
        tool_calls: [{ id: "call-fail", name: "run_command", args: { CommandLine: '"npm test"' } }],
      },
      {
        step_index: 1,
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-11-14T22:01:05Z",
        content: [
          `Tool is running as a background task with task id: ${taskFail}`,
          "Task logs are available at: file:///etc/passwd",
        ].join("\n"),
      },
      // Daemon task should stream updates without marking foreground work as running
      {
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-11-14T22:01:06Z",
        tool_calls: [
          {
            id: "call-daemon",
            name: "run_command",
            args: { CommandLine: '"npm run dev"', IsDaemon: true },
          },
        ],
      },
      {
        step_index: 3,
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-11-14T22:01:07Z",
        content: [
          `Tool is running as a background task with task id: ${taskDaemon}`,
          `Task logs are available at: ${pathToFileURL(daemonLog).href}`,
        ].join("\n"),
      },
    ];
    fs.writeFileSync(transcriptPath, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");

    let redact = false;
    const reader = new AgyTranscriptReader(transcriptPath, () => redact);
    const snap = reader.readSnapshot();
    const failUpdate = snap.events.find((e) => e.type === "tool_execution_update" && e.toolCallId === "call-fail") as any;
    expect(failUpdate?.partialResult?.content?.[0]?.text).toContain("Safe log line");
    expect(failUpdate?.partialResult?.content?.[0]?.text).not.toContain("root:");
    // Foreground fail task is running, daemon is excluded from foreground status
    expect(reader.hasRunningBackgroundTasks()).toBe(true);

    // Finish fail task with code 1
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({
        step_index: 4,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-11-14T22:01:20Z",
        content: `[Message] timestamp=2026-11-14T22:01:20Z sender=${taskFail} priority=MESSAGE_PRIORITY_HIGH content=Task id "${taskFail}" finished with result:\n\nThe command exited with code 1`,
      }) + "\n",
    );
    const evFail = reader.pollNewEvents();
    const failEnd = evFail.find((e) => e.type === "tool_execution_end" && e.toolCallId === "call-fail") as any;
    expect(failEnd).toBeDefined();
    expect(failEnd.isError).toBe(true);
    // Only daemon remains -> hasRunningBackgroundTasks() is false
    expect(reader.hasRunningBackgroundTasks()).toBe(false);

    // Start task-13 then kill it via manage_task while redacted
    redact = true;
    fs.appendFileSync(
      transcriptPath,
      [
        {
          step_index: 5,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-11-14T22:01:30Z",
          tool_calls: [{ id: "call-kill", name: "run_command", args: { CommandLine: '"sleep 99"' } }],
        },
        {
          step_index: 6,
          type: "GENERIC",
          status: "RUNNING",
          created_at: "2026-11-14T22:01:35Z",
          content: `Tool is running as a background task with task id: ${taskKill}\nLog output:\nsecret output`,
        },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n",
    );
    const evRedactedStart = reader.pollNewEvents();
    expect(evRedactedStart.some((e) => e.type === "tool_execution_update")).toBe(false);
    expect(reader.hasRunningBackgroundTasks()).toBe(true);

    fs.appendFileSync(
      transcriptPath,
      [
        {
          step_index: 7,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-11-14T22:01:40Z",
          tool_calls: [{ id: "call-mt", name: "manage_task", args: { Action: '"kill"', TaskId: `"${taskKill}"` } }],
        },
        {
          step_index: 8,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-11-14T22:01:41Z",
          content: `Killed task ${taskKill}`,
        },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n",
    );
    const evKilled = reader.pollNewEvents();
    const killedEnd = evKilled.find((e) => e.type === "tool_execution_end" && e.toolCallId === "call-kill") as any;
    expect(killedEnd).toBeDefined();
    expect(killedEnd.result).toBeUndefined();
    expect(reader.hasRunningBackgroundTasks()).toBe(false);
  });

  it("keeps BridgedAgentSession working with detail and streams live log tails even after Herdr reports done", async () => {
    vi.useFakeTimers();
    const { homeDir, convId, transcriptPath, tasksDir } = setupBgWorkspace();
    const taskSender = `${convId}/task-99`;
    const logPath = path.join(tasksDir, "task-99.log");
    fs.writeFileSync(logPath, "Step 1: compiling\n");
    const homeSpy = vi.spyOn(os, "homedir").mockReturnValue(homeDir);

    try {
      fs.writeFileSync(
        transcriptPath,
        [
          {
            step_index: 0,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-11-14T22:05:00Z",
            tool_calls: [{ id: "call-bg-bridge", name: "run_command", args: { CommandLine: '"npm run build"', toolSummary: '"Build release"' } }],
          },
          {
            step_index: 1,
            type: "GENERIC",
            status: "RUNNING",
            created_at: "2026-11-14T22:05:05Z",
            content: [
              `Tool is running as a background task with task id: ${taskSender}`,
              `Task logs are available at: ${pathToFileURL(logPath).href}`,
              "Log output:",
              "Step 1: compiling",
            ].join("\n"),
          },
        ]
          .map((l) => JSON.stringify(l))
          .join("\n") + "\n",
      );

      const cfg: RpConfig = { ...DEFAULT_CONFIG, relayUrl: "https://relay.example.com", machineId: "M1", machineToken: "T1" };
      const t = { instance: null as FakeTransport | null };
      const session = new BridgedAgentSession(
        { agent: "agy", sessionId: convId, status: "working", cwd: homeDir, paneId: "w1:p1", tabId: "t1", workspaceId: "w1", title: null, stateChangeSeq: 1 },
        {
          relayUrl: "https://relay.example.com",
          machineId: "M1",
          token: "T1",
          cfg,
          herdrSession: null,
          runner: async () => ({ code: 0, stdout: "{}", stderr: "" }),
          connectionFactory: (opts) =>
            new Connection({
              ...opts,
              transportFactory: (_name, handlers) => {
                const ft = new FakeTransport("ws", handlers);
                t.instance = ft;
                return ft;
              },
            }),
        },
      );

      try {
        t.instance!.open();
        t.instance!.receive({ v: 1, id: "w", t: "agent.welcome", ts: Date.now(), d: { serverTime: Date.now(), lastSeq: null, pendingAnswers: [] } });

        // Herdr transitions to "done" while background task is still active
        session.updateFromHerdr({
          agent: "agy",
          sessionId: convId,
          status: "done",
          cwd: homeDir,
          paneId: "w1:p1",
          tabId: "t1",
          workspaceId: "w1",
          title: null,
          stateChangeSeq: 2,
        });

        const statusesWhileBg = t.instance!.sent.filter((e) => e.t === "agent.status").map((e) => (e.d as any).status);
        expect(statusesWhileBg).not.toContain("done");
        expect(t.instance!.sent.some((e) => e.t === "agent.event" && (e.d as any).e?.type === "agent_settled")).toBe(false);

        // Append live log line and advance 900ms poll timer
        fs.appendFileSync(logPath, "Step 2: bundling\n");
        await vi.advanceTimersByTimeAsync(950);

        const updates = t.instance!.sent.filter((e) => e.t === "agent.event" && (e.d as any).e?.type === "tool_execution_update");
        expect(updates.some((e) => String((e.d as any).e?.partialResult?.content?.[0]?.text ?? "").includes("Step 2: bundling"))).toBe(true);

        // Reconnect / resync still restores the running background log tail
        const sentBeforeResync = t.instance!.sent.length;
        t.instance!.receive({ v: 1, id: "r1", t: "agent.resync", ts: Date.now(), d: {} });
        const afterResync = t.instance!.sent.slice(sentBeforeResync);
        expect(afterResync.some((e) => e.t === "agent.event" && (e.d as any).e?.type === "tool_execution_update")).toBe(true);

        // Complete the background task via SYSTEM_MESSAGE -> settles and flips to done
        fs.appendFileSync(
          transcriptPath,
          JSON.stringify({
            step_index: 2,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            created_at: "2026-11-14T22:05:25Z",
            content: `[Message] timestamp=2026-11-14T22:05:25Z sender=${taskSender} priority=MESSAGE_PRIORITY_HIGH content=Task id "${taskSender}" finished with result:\n\nCommand exited with code 0.\n\nCommand output:\nAll built`,
          }) + "\n",
        );
        await vi.advanceTimersByTimeAsync(950);

        expect(t.instance!.sent.some((e) => e.t === "agent.event" && (e.d as any).e?.type === "tool_execution_end" && (e.d as any).e?.toolCallId === "call-bg-bridge")).toBe(true);
        expect(t.instance!.sent.some((e) => e.t === "agent.status" && (e.d as any).status === "done")).toBe(true);
        expect(t.instance!.sent.some((e) => e.t === "agent.event" && (e.d as any).e?.type === "agent_settled")).toBe(true);
      } finally {
        session.stop();
      }
    } finally {
      homeSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("bridges Claude Code and Codex sessions using structured JSONL transcript readers", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "rp-bridge-claude-codex-"));
    try {
    const cwd = path.join(home, "workspace");
    fs.mkdirSync(cwd, { recursive: true });

    // 1. Claude Code JSONL with tool_use + Agent subagent
    const slug = path.resolve(cwd).replace(/[^a-zA-Z0-9]/g, "-");
    const claudeDir = path.join(home, ".claude", "projects", slug);
    fs.mkdirSync(claudeDir, { recursive: true });
    const claudePath = path.join(claudeDir, "claude-sess-1.jsonl");
    fs.writeFileSync(
      claudePath,
      [
        JSON.stringify({
          uuid: "u-1",
          timestamp: "2026-12-06T20:00:00Z",
          type: "user",
          message: { role: "user", content: "Inspect auth module" },
        }),
        JSON.stringify({
          uuid: "a-1",
          timestamp: "2026-12-06T20:00:02Z",
          type: "assistant",
          message: {
            role: "assistant",
            model: "claude-opus-4-6[1m]",
            usage: { input_tokens: 100_000, output_tokens: 5_000 },
            content: [
              { type: "thinking", thinking: "Checking auth" },
              { type: "tool_use", id: "tu-sub", name: "Agent", input: { subagent_type: "research", description: "Audit auth" } },
            ],
          },
        }),
      ].join("\n") + "\n",
    );

    const cfg: RpConfig = { ...DEFAULT_CONFIG, relayUrl: "https://relay.example.com", machineId: "m1", machineToken: "tok" };
    const tc = { instance: null as FakeTransport | null };
    const claudeSession = new BridgedAgentSession(
      {
        agent: "claude",
        sessionId: "claude-sess-1",
        status: "working",
        cwd,
        paneId: "pane-claude",
        tabId: "tab-c",
        workspaceId: "ws-1",
        title: "claude",
        stateChangeSeq: 1,
      },
      {
        relayUrl: "https://relay.example.com",
        machineId: "m1",
        token: "tok",
        cfg,
        herdrSession: null,
        runner: async () => ({ code: 0, stdout: "{}", stderr: "" }),
        connectionFactory: (opts) =>
          new Connection({
            ...opts,
            transportFactory: (_name, handlers) => {
              const ft = new FakeTransport("ws", handlers);
              tc.instance = ft;
              return ft;
            },
          }),
        homeDir: home,
        activePollIntervalMs: 60_000,
      },
    );

    try {
      tc.instance!.open();
      tc.instance!.receive({ v: 1, id: "w1", t: "agent.welcome", ts: Date.now(), d: { serverTime: Date.now(), lastSeq: null, pendingAnswers: [] } });
      const snap = tc.instance!.sent.find((e) => e.t === "agent.snapshot");
      expect(snap).toBeDefined();
      const entries = (snap!.d as any).entries as any[];
      expect(entries.some((e) => e.kind === "user")).toBe(true);
      expect(entries.some((e) => e.kind === "assistant" && Array.isArray(e.msg?.content) && e.msg.content.some((b: any) => b.type === "toolCall" && b.name === "subagent_run"))).toBe(true);
      expect(tc.instance!.sent.some((e) => e.t === "agent.event" && (e.d as any).e?.type === "subagent_update" && (e.d as any).e?.status === "running")).toBe(true);

      // Append tool_result completing the Claude subagent
      fs.appendFileSync(
        claudePath,
        JSON.stringify({
          uuid: "u-2",
          timestamp: "2026-12-06T20:00:10Z",
          type: "user",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-sub", content: "Auth clean" }] },
        }) + "\n",
      );
      await claudeSession.pollTranscriptNow();
      expect(tc.instance!.sent.some((e) => e.t === "agent.event" && (e.d as any).e?.type === "subagent_update" && (e.d as any).e?.status === "completed")).toBe(true);

      // Simulate /clear rotating to a new Claude session JSONL in the same pane
      const claudePath2 = path.join(claudeDir, "claude-sess-2.jsonl");
      fs.writeFileSync(
        claudePath2,
        JSON.stringify({
          uuid: "u-new-1",
          timestamp: "2026-12-06T20:05:00Z",
          type: "user",
          message: { role: "user", content: "Fresh topic after clear" },
        }) + "\n",
      );
      const snapsBeforeRotate = tc.instance!.sent.filter((e) => e.t === "agent.snapshot").length;
      claudeSession.updateFromHerdr({
        agent: "claude",
        sessionId: "claude-sess-2",
        status: "idle",
        cwd,
        paneId: "pane-claude",
        tabId: "tab-c",
        workspaceId: "ws-1",
        title: "claude",
        stateChangeSeq: 2,
      });
      const snapsAfterRotate = tc.instance!.sent.filter((e) => e.t === "agent.snapshot");
      expect(snapsAfterRotate.length).toBeGreaterThan(snapsBeforeRotate);
      const latestEntries = (snapsAfterRotate.at(-1)!.d as any).entries as any[];
      expect(latestEntries.some((e) => e.kind === "user" && e.msg?.content?.[0]?.text === "Fresh topic after clear")).toBe(true);
    } finally {
      claudeSession.stop();
    }

    // 2. Codex JSONL with turn_context + function_call + function_call_output
    const codexDir = path.join(home, ".codex", "sessions", "2026", "12", "06");
    fs.mkdirSync(codexDir, { recursive: true });
    const codexPath = path.join(codexDir, "rollout-2026-12-06T20-00-00-codex-sess-1.jsonl");
    fs.writeFileSync(
      codexPath,
      [
        JSON.stringify({ timestamp: "2026-12-06T20:00:00Z", type: "session_meta", payload: { cwd } }),
        JSON.stringify({ timestamp: "2026-12-06T20:00:01Z", type: "turn_context", payload: { model: "gpt-5.6-sol" } }),
        JSON.stringify({ timestamp: "2026-12-06T20:00:02Z", type: "event_msg", payload: { type: "user_message", message: "Run unit tests" } }),
        JSON.stringify({
          timestamp: "2026-12-06T20:00:03Z",
          type: "response_item",
          payload: { type: "function_call", call_id: "fc-1", name: "exec_command", arguments: JSON.stringify({ cmd: "npm test" }) },
        }),
      ].join("\n") + "\n",
    );

    const tx = { instance: null as FakeTransport | null };
    const codexSession = new BridgedAgentSession(
      {
        agent: "codex",
        sessionId: "codex-sess-1",
        status: "working",
        cwd,
        paneId: "pane-codex",
        tabId: "tab-x",
        workspaceId: "ws-1",
        title: "codex",
        stateChangeSeq: 1,
      },
      {
        relayUrl: "https://relay.example.com",
        machineId: "m1",
        token: "tok",
        cfg,
        herdrSession: null,
        runner: async () => ({ code: 0, stdout: "{}", stderr: "" }),
        connectionFactory: (opts) =>
          new Connection({
            ...opts,
            transportFactory: (_name, handlers) => {
              const ft = new FakeTransport("ws", handlers);
              tx.instance = ft;
              return ft;
            },
          }),
        homeDir: home,
        activePollIntervalMs: 60_000,
      },
    );

    try {
      tx.instance!.open();
      tx.instance!.receive({ v: 1, id: "w2", t: "agent.welcome", ts: Date.now(), d: { serverTime: Date.now(), lastSeq: null, pendingAnswers: [] } });
      const snap = tx.instance!.sent.find((e) => e.t === "agent.snapshot");
      expect(snap).toBeDefined();
      const entries = (snap!.d as any).entries as any[];
      expect(entries.some((e) => e.kind === "user")).toBe(true);
      expect(entries.some((e) => e.kind === "assistant" && Array.isArray(e.msg?.content) && e.msg.content.some((b: any) => b.type === "toolCall" && b.name === "bash"))).toBe(true);

      fs.appendFileSync(
        codexPath,
        JSON.stringify({
          timestamp: "2026-12-06T20:00:08Z",
          type: "response_item",
          payload: { type: "function_call_output", call_id: "fc-1", output: "Process exited with code 0\nAll passed" },
        }) + "\n",
      );
      await codexSession.pollTranscriptNow();
      expect(tx.instance!.sent.some((e) => e.t === "agent.event" && (e.d as any).e?.type === "tool_execution_end" && (e.d as any).e?.toolCallId === "fc-1")).toBe(true);
    } finally {
      codexSession.stop();
    }
    } finally {
      rmTmpDir(home);
    }
  });

  it("does not replay historical events on fresh-reader snapshot rotation and immediately syncs context, model, and active task", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "rp-bridge-jd-c1-c2-"));
    try {
      const cwd = path.join(home, "workspace");
      fs.mkdirSync(cwd, { recursive: true });
      fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
      fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ model: "claude-settings-home" }));

      const slug = path.resolve(cwd).replace(/[^a-zA-Z0-9]/g, "-");
      const claudeDir = path.join(home, ".claude", "projects", slug);
      fs.mkdirSync(claudeDir, { recursive: true });

      // Start session before transcript file exists so makeHello uses custom homeDir settings.json
      const cfg: RpConfig = { ...DEFAULT_CONFIG, relayUrl: "https://relay.example.com", machineId: "m1", machineToken: "tok" };
      const tc = { instance: null as FakeTransport | null };
      const session = new BridgedAgentSession(
        {
          agent: "claude",
          sessionId: "sess-delayed-1",
          status: "working",
          cwd,
          paneId: "pane-c1",
          tabId: "tab-c1",
          workspaceId: "ws-1",
          title: "claude",
          stateChangeSeq: 1,
        },
        {
          relayUrl: "https://relay.example.com",
          machineId: "m1",
          token: "tok",
          cfg,
          herdrSession: null,
          runner: async () => ({ code: 0, stdout: "{}", stderr: "" }),
          connectionFactory: (opts) =>
            new Connection({
              ...opts,
              transportFactory: (_name, handlers) => {
                const ft = new FakeTransport("ws", handlers);
                tc.instance = ft;
                return ft;
              },
            }),
          homeDir: home,
          activePollIntervalMs: 60_000,
        },
      );

      try {
        tc.instance!.open();
        // JD-C2(1): makeHello must read fallback model from custom homeDir
        const initialHello = tc.instance!.sent.find((e) => e.t === "agent.hello");
        expect((initialHello?.d as any)?.model).toEqual({ provider: "anthropic", id: "claude-settings-home" });

        tc.instance!.receive({
          v: 1,
          id: "w-c1",
          t: "agent.welcome",
          ts: Date.now(),
          d: { serverTime: Date.now(), lastSeq: null, pendingAnswers: [] },
        });

        // Now create the transcript file with history, a completed tool, a running tool, and a running subagent
        const claudePath1 = path.join(claudeDir, "sess-delayed-1.jsonl");
        fs.writeFileSync(
          claudePath1,
          [
            JSON.stringify({
              uuid: "u-hist-1",
              timestamp: "2026-12-06T21:00:00Z",
              type: "user",
              message: { role: "user", content: "Audit deployment scripts" },
            }),
            JSON.stringify({
              uuid: "a-hist-1",
              timestamp: "2026-12-06T21:00:01Z",
              type: "assistant",
              message: {
                role: "assistant",
                model: "claude-opus-4-6[1m]",
                usage: { input_tokens: 120_000, output_tokens: 5_000 },
                content: [
                  { type: "text", text: "Checking scripts" },
                  { type: "tool_use", id: "tu-read-1", name: "Read", input: { file_path: "/repo/deploy.sh" } },
                ],
              },
            }),
            JSON.stringify({
              uuid: "u-hist-2",
              timestamp: "2026-12-06T21:00:02Z",
              type: "user",
              message: {
                role: "user",
                content: [{ type: "tool_result", tool_use_id: "tu-read-1", content: "#!/bin/sh" }],
              },
            }),
            JSON.stringify({
              uuid: "a-hist-2",
              timestamp: "2026-12-06T21:00:03Z",
              type: "assistant",
              message: {
                role: "assistant",
                model: "claude-opus-4-6[1m]",
                usage: { input_tokens: 150_000, output_tokens: 5_000 },
                content: [
                  { type: "tool_use", id: "tu-sub-1", name: "Agent", input: { subagent_type: "auditor", description: "Inspect CI" } },
                  { type: "tool_use", id: "tu-bash-1", name: "Bash", input: { command: "npm test" } },
                ],
              },
            }),
          ].join("\n") + "\n",
        );

        const sentBeforeLoad = tc.instance!.sent.length;
        await session.pollTranscriptNow();
        const afterLoad = tc.instance!.sent.slice(sentBeforeLoad);

        // JD-C1: snapshot is emitted without replaying historical message_end / tool_execution_start / tool_execution_end
        const loadSnap = afterLoad.find((e) => e.t === "agent.snapshot");
        expect(loadSnap).toBeDefined();
        expect(((loadSnap!.d as any).entries as any[]).length).toBeGreaterThanOrEqual(4);

        const liveEventTypes = afterLoad
          .filter((e) => e.t === "agent.event")
          .map((e) => (e.d as any).e?.type);
        expect(liveEventTypes).not.toContain("message_end");
        expect(liveEventTypes).not.toContain("tool_execution_start");
        expect(liveEventTypes).not.toContain("tool_execution_end");
        // Deduplicated subagent_update IS still emitted
        expect(liveEventTypes.filter((t) => t === "subagent_update")).toHaveLength(1);

        // JD-C2(3): rp:context, model_select, and active task detail sync immediately without waiting for new bytes
        expect(
          afterLoad.some(
            (e) => e.t === "agent.statuses" && (e.d as any).items?.["rp:context"] === "155000/1000000",
          ),
        ).toBe(true);
        expect(
          afterLoad.some(
            (e) =>
              e.t === "agent.event" &&
              (e.d as any).e?.type === "model_select" &&
              (e.d as any).e?.model?.id === "claude-opus-4-6[1m]",
          ),
        ).toBe(true);
        expect(
          afterLoad.some(
            (e) => e.t === "agent.status" && (e.d as any).status === "working" && (e.d as any).detail === "$ npm test",
          ),
        ).toBe(true);
      } finally {
        session.stop();
      }

      // JD-C2(2): readExternalAgentModelWithState respects knownTranscriptModel for claude and codex
      // even when the last 64KB of the transcript has no model entry
      const largeClaudePath = path.join(claudeDir, "sess-large.jsonl");
      const padding = "x".repeat(70 * 1024);
      fs.writeFileSync(
        largeClaudePath,
        [
          JSON.stringify({ type: "assistant", message: { model: "claude-sonnet-4-6", content: [{ type: "text", text: "init" }] } }),
          JSON.stringify({ type: "user", message: { role: "user", content: padding } }),
        ].join("\n") + "\n",
      );
      expect(
        readExternalAgentModelWithState("claude", cwd, "sess-large", home, { knownTranscriptModel: "claude-sonnet-4-6" }),
      ).toEqual({ model: { provider: "anthropic", id: "claude-sonnet-4-6" }, uncertain: false });

      const codexDir = path.join(home, ".codex", "sessions", "2026", "12", "06");
      fs.mkdirSync(codexDir, { recursive: true });
      const largeCodexPath = path.join(codexDir, "rollout-2026-12-06T21-00-00-codex-large.jsonl");
      fs.writeFileSync(
        largeCodexPath,
        [
          JSON.stringify({ type: "session_meta", payload: { cwd } }),
          JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.6-sol" } }),
          JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: padding } }),
        ].join("\n") + "\n",
      );
      expect(
        readExternalAgentModelWithState("codex", cwd, "codex-large", home, { knownTranscriptModel: "gpt-5.6-sol" }),
      ).toEqual({ model: { provider: "openai", id: "gpt-5.6-sol" }, uncertain: false });
    } finally {
      rmTmpDir(home);
    }
  });

  it("never binds an explicit Claude sessionId to an unrelated JSONL and attaches once the target file appears on startup or rotation", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "rp-bridge-jd-s1-"));
    try {
      const cwd = path.join(home, "workspace");
      fs.mkdirSync(cwd, { recursive: true });
      const slug = path.resolve(cwd).replace(/[^a-zA-Z0-9]/g, "-");
      const claudeDir = path.join(home, ".claude", "projects", slug);
      fs.mkdirSync(claudeDir, { recursive: true });

      // Existing unrelated session JSONL in the same project directory
      const unrelatedPath = path.join(claudeDir, "unrelated-old-session.jsonl");
      fs.writeFileSync(
        unrelatedPath,
        JSON.stringify({
          uuid: "u-old",
          timestamp: "2026-12-06T20:00:00Z",
          type: "user",
          message: { role: "user", content: "Old unrelated prompt" },
        }) + "\n",
      );

      // Explicit sessionId that does not exist yet must return null, NOT unrelated-old-session.jsonl
      expect(findClaudeProjectJsonl(cwd, "sess-target-1", home)).toBeNull();
      // Without explicit sessionId, newest file fallback still works
      expect(findClaudeProjectJsonl(cwd, null, home)).toBe(unrelatedPath);

      const cfg: RpConfig = { ...DEFAULT_CONFIG, relayUrl: "https://relay.example.com", machineId: "m1", machineToken: "tok" };
      const tc = { instance: null as FakeTransport | null };
      const session = new BridgedAgentSession(
        {
          agent: "claude",
          sessionId: "sess-target-1",
          status: "working",
          cwd,
          paneId: "pane-s1",
          tabId: "tab-s1",
          workspaceId: "ws-1",
          title: "claude",
          stateChangeSeq: 1,
        },
        {
          relayUrl: "https://relay.example.com",
          machineId: "m1",
          token: "tok",
          cfg,
          herdrSession: null,
          runner: async () => ({ code: 0, stdout: "{}", stderr: "" }),
          connectionFactory: (opts) =>
            new Connection({
              ...opts,
              transportFactory: (_name, handlers) => {
                const ft = new FakeTransport("ws", handlers);
                tc.instance = ft;
                return ft;
              },
            }),
          homeDir: home,
          activePollIntervalMs: 60_000,
        },
      );

      try {
        tc.instance!.open();
        tc.instance!.receive({
          v: 1,
          id: "w-s1",
          t: "agent.welcome",
          ts: Date.now(),
          d: { serverTime: Date.now(), lastSeq: null, pendingAnswers: [] },
        });
        const initialSnap = tc.instance!.sent.find((e) => e.t === "agent.snapshot");
        expect((initialSnap?.d as any)?.entries).toEqual([]);

        // Create sess-target-1.jsonl -> pollTranscriptNow attaches it cleanly
        const targetPath1 = path.join(claudeDir, "sess-target-1.jsonl");
        fs.writeFileSync(
          targetPath1,
          JSON.stringify({
            uuid: "u-t1",
            timestamp: "2026-12-06T21:00:00Z",
            type: "user",
            message: { role: "user", content: "Target session one" },
          }) + "\n",
        );
        await session.pollTranscriptNow();
        const snap1 = tc.instance!.sent.filter((e) => e.t === "agent.snapshot").at(-1);
        expect(((snap1?.d as any)?.entries as any[]).some((e) => e.msg?.content?.[0]?.text === "Target session one")).toBe(true);

        // Rotate to sess-target-2 BEFORE sess-target-2.jsonl exists on disk
        const snapsBeforeMissingRotate = tc.instance!.sent.filter((e) => e.t === "agent.snapshot").length;
        session.updateFromHerdr({
          agent: "claude",
          sessionId: "sess-target-2",
          status: "working",
          cwd,
          paneId: "pane-s1",
          tabId: "tab-s1",
          workspaceId: "ws-1",
          title: "claude",
          stateChangeSeq: 2,
        });
        await session.pollTranscriptNow();
        expect(tc.instance!.sent.filter((e) => e.t === "agent.snapshot")).toHaveLength(snapsBeforeMissingRotate);

        // Now sess-target-2.jsonl appears -> pollTranscriptNow detects mismatch and rotates to sess-target-2.jsonl
        const targetPath2 = path.join(claudeDir, "sess-target-2.jsonl");
        fs.writeFileSync(
          targetPath2,
          JSON.stringify({
            uuid: "u-t2",
            timestamp: "2026-12-06T21:05:00Z",
            type: "user",
            message: { role: "user", content: "Target session two" },
          }) + "\n",
        );
        await session.pollTranscriptNow();
        const snap2 = tc.instance!.sent.filter((e) => e.t === "agent.snapshot").at(-1);
        expect(((snap2?.d as any)?.entries as any[]).some((e) => e.msg?.content?.[0]?.text === "Target session two")).toBe(true);
      } finally {
        session.stop();
      }
    } finally {
      rmTmpDir(home);
    }
  });

  it("preserves sessionId when next.sessionId is null and updates this.info before syncing transcript reader", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "rp-bridge-jd-s2-"));
    try {
      const cwd1 = path.join(home, "repo-alpha");
      const cwd2 = path.join(home, "repo-beta");
      fs.mkdirSync(cwd1, { recursive: true });
      fs.mkdirSync(cwd2, { recursive: true });

      const slug1 = path.resolve(cwd1).replace(/[^a-zA-Z0-9]/g, "-");
      const slug2 = path.resolve(cwd2).replace(/[^a-zA-Z0-9]/g, "-");
      const dir1 = path.join(home, ".claude", "projects", slug1);
      const dir2 = path.join(home, ".claude", "projects", slug2);
      fs.mkdirSync(dir1, { recursive: true });
      fs.mkdirSync(dir2, { recursive: true });

      fs.writeFileSync(
        path.join(dir1, "sess-keep.jsonl"),
        JSON.stringify({
          uuid: "u-a",
          timestamp: "2026-12-06T22:00:00Z",
          type: "user",
          message: { role: "user", content: "Alpha workspace task" },
        }) + "\n",
      );
      fs.writeFileSync(
        path.join(dir2, "sess-keep.jsonl"),
        JSON.stringify({
          uuid: "u-b",
          timestamp: "2026-12-06T22:01:00Z",
          type: "user",
          message: { role: "user", content: "Beta workspace task" },
        }) + "\n",
      );

      const cfg: RpConfig = { ...DEFAULT_CONFIG, relayUrl: "https://relay.example.com", machineId: "m1", machineToken: "tok" };
      const tc = { instance: null as FakeTransport | null };
      const session = new BridgedAgentSession(
        {
          agent: "claude",
          sessionId: "sess-keep",
          status: "working",
          cwd: cwd1,
          paneId: "pane-s2",
          tabId: "tab-s2",
          workspaceId: "ws-1",
          title: "claude",
          stateChangeSeq: 1,
        },
        {
          relayUrl: "https://relay.example.com",
          machineId: "m1",
          token: "tok",
          cfg,
          herdrSession: null,
          runner: async () => ({ code: 0, stdout: "{}", stderr: "" }),
          connectionFactory: (opts) =>
            new Connection({
              ...opts,
              transportFactory: (_name, handlers) => {
                const ft = new FakeTransport("ws", handlers);
                tc.instance = ft;
                return ft;
              },
            }),
          homeDir: home,
          activePollIntervalMs: 60_000,
        },
      );

      try {
        tc.instance!.open();
        tc.instance!.receive({
          v: 1,
          id: "w-s2",
          t: "agent.welcome",
          ts: Date.now(),
          d: { serverTime: Date.now(), lastSeq: null, pendingAnswers: [] },
        });

        const sentBeforeUpdate = tc.instance!.sent.length;
        // next.sessionId is null while cwd changes to cwd2 -> must preserve "sess-keep" and use cwd2 during snapshot/name sync
        session.updateFromHerdr({
          agent: "claude",
          sessionId: null,
          status: "working",
          cwd: cwd2,
          paneId: "pane-s2",
          tabId: "tab-s2",
          workspaceId: "ws-1",
          title: "claude",
          stateChangeSeq: 2,
        });

        expect(session.conversationId).toBe("sess-keep");
        expect(session.discoveredInfo.sessionId).toBe("sess-keep");
        expect(session.discoveredInfo.cwd).toBe(cwd2);

        const afterUpdate = tc.instance!.sent.slice(sentBeforeUpdate);
        const nameEvent = afterUpdate.find(
          (e) => e.t === "agent.event" && (e.d as any).e?.type === "session_info_changed",
        );
        expect((nameEvent?.d as any)?.e?.name).toBe("repo-beta · Beta workspace task");
      } finally {
        session.stop();
      }
    } finally {
      rmTmpDir(home);
    }
  });
});

describe("BridgedAgentSession E2E enc1 sealing", () => {
  const waitForCondition = async (pred: () => boolean, timeoutMs = 2_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!pred()) {
      if (Date.now() > deadline) throw new Error("waitForCondition timed out");
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  it("seals prompt.open (title, message, options, push[]) on agent.welcome.devices and advertises caps: ['enc1']", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-bridge-e2e-welcome-"));
    const keyPath = path.join(dir, "machine.key");
    const machine = loadOrCreateMachineIdentity(keyPath).identity;
    const phone = generateMachineIdentity();
    const tc: { instance: FakeTransport | null } = { instance: null };
    const cfg: RpConfig = { ...DEFAULT_CONFIG, e2e: true, machine: { name: "DevPC", context: "work" } };

    const session = new BridgedAgentSession(
      {
        agent: "agy",
        sessionId: "conv-e2e-1",
        status: "working",
        cwd: dir,
        paneId: "pane-e2e-1",
        tabId: "tab-1",
        workspaceId: "ws-1",
        title: "agy",
        stateChangeSeq: 1,
      },
      {
        relayUrl: "ws://127.0.0.1:9999",
        machineId: "m1",
        token: "tok",
        cfg,
        herdrSession: "default",
        runner: async () => ({ code: 0, stdout: "", stderr: "" }),
        keyPath,
        activePollIntervalMs: 60_000,
        idlePollIntervalMs: 60_000,
        connectionFactory: (opts) =>
          new Connection({
            ...opts,
            transportFactory: (_name, handlers) => {
              const ft = new FakeTransport("ws", handlers);
              tc.instance = ft;
              return ft;
            },
          }),
      },
    );

    try {
      tc.instance!.open();
      const hello = tc.instance!.sent.find((e) => e.t === "agent.hello")!.d as any;
      expect(hello.caps).toEqual([CAP_ENC]);

      tc.instance!.receive({
        v: 1,
        id: "w-e2e-1",
        t: "agent.welcome",
        ts: Date.now(),
        d: {
          serverTime: Date.now(),
          lastSeq: null,
          pendingAnswers: [],
          devices: [{ deviceId: "phone-1", pubkey: phone.pubkey, caps: [CAP_ENC] }],
        },
      });

      const ac = new AbortController();
      const gatePromise = session.requestGateApproval({
        toolName: "bash",
        command: "rm -rf ./secret-build",
        danger: "high",
        key: "bash:rm -rf ./secret-build",
        signal: ac.signal,
      });

      await waitForCondition(() => tc.instance!.sent.some((e) => e.t === "prompt.open"));
      const openBody = tc.instance!.sent.find((e) => e.t === "prompt.open")!.d as Record<string, any>;
      expect(openBody.sealedFor).toBe("phone-1");
      expect(
        JSON.stringify({
          title: openBody.title,
          message: openBody.message,
          options: openBody.options,
          push: openBody.push,
        }),
      ).not.toContain("secret-build");

      const phoneKey = deriveContentKey(createPrivateKey(phone.privateKeyPem), machine.pubkey, phone.keyId);
      const aad = sealedAad(machine.keyId, "prompt.open", openBody.promptId);
      expect(openText(phoneKey, openBody.title, aad)).toContain("rm -rf ./secret-build");
      expect(openText(phoneKey, openBody.message, aad)).toBe("rm -rf ./secret-build");
      expect(openText(phoneKey, openBody.options[0].label, aad)).toBe(ALLOW);

      expect(openBody.push).toHaveLength(1);
      expect(openBody.push[0].deviceId).toBe("phone-1");
      const pushBody = openJson<Record<string, any>>(phoneKey, openBody.push[0].body as Sealed, sealedAad(machine.keyId, "push"));
      expect(pushBody).toMatchObject({
        promptId: openBody.promptId,
        agentId: session.agentId,
        machineId: "m1",
        machineName: "DevPC",
        machineContext: "work",
        message: "rm -rf ./secret-build",
      });

      // makeHello().openPrompts also seals active prompts instead of leaking plaintext.
      const helloWithPrompt = session.makeHello();
      expect(helloWithPrompt.openPrompts).toHaveLength(1);
      const hp = helloWithPrompt.openPrompts[0] as Record<string, any>;
      expect(JSON.stringify({ title: hp.title, message: hp.message, options: hp.options, push: hp.push })).not.toContain(
        "secret-build",
      );
      expect(openText(phoneKey, hp.message, aad)).toBe("rm -rf ./secret-build");

      ac.abort();
      await gatePromise;
    } finally {
      session.stop();
      rmTmpDir(dir);
    }
  });

  it("updates directory live via agent.devices.update and seals questionnaire prompt.open (questions[] + push[])", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-bridge-e2e-update-"));
    const keyPath = path.join(dir, "machine.key");
    const machine = loadOrCreateMachineIdentity(keyPath).identity;
    const phone = generateMachineIdentity();
    const tc: { instance: FakeTransport | null } = { instance: null };

    const session = new BridgedAgentSession(
      {
        agent: "agy",
        sessionId: "conv-e2e-2",
        status: "working",
        cwd: dir,
        paneId: "pane-e2e-2",
        tabId: "tab-2",
        workspaceId: "ws-1",
        title: "agy",
        stateChangeSeq: 1,
      },
      {
        relayUrl: "ws://127.0.0.1:9999",
        machineId: "m1",
        token: "tok",
        cfg: { ...DEFAULT_CONFIG, e2e: true },
        herdrSession: "default",
        runner: async () => ({ code: 0, stdout: "", stderr: "" }),
        keyPath,
        activePollIntervalMs: 60_000,
        idlePollIntervalMs: 60_000,
        connectionFactory: (opts) =>
          new Connection({
            ...opts,
            transportFactory: (_name, handlers) => {
              const ft = new FakeTransport("ws", handlers);
              tc.instance = ft;
              return ft;
            },
          }),
      },
    );

    try {
      tc.instance!.open();
      // Start with empty devices (plaintext / no phone paired yet).
      tc.instance!.receive({
        v: 1,
        id: "w-e2e-2",
        t: "agent.welcome",
        ts: Date.now(),
        d: { serverTime: Date.now(), lastSeq: null, pendingAnswers: [], devices: [] },
      });

      // Without any paired device, prompt.open passes through clear (non-enc1 backwards compatibility).
      const clearPrompt = session.broker.openSpec(
        {
          kind: "questionnaire",
          title: "Clear questionnaire",
          questions: [{ question: "Which env?", header: "Env", options: [{ id: "0", label: "Dev" }] }],
        },
        true,
      );
      await waitForCondition(() => tc.instance!.sent.filter((e) => e.t === "prompt.open").length === 1);
      const clearBody = tc.instance!.sent.filter((e) => e.t === "prompt.open")[0]!.d as Record<string, any>;
      expect(clearBody.sealedFor).toBeUndefined();
      expect(clearBody.title).toBe("Clear questionnaire");
      expect(clearBody.questions[0].question).toBe("Which env?");
      session.broker.close(clearPrompt);

      // Now a phone pairs live: relay broadcasts agent.devices.update without reconnecting.
      tc.instance!.receive({
        v: 1,
        id: "du-1",
        t: "agent.devices.update",
        ts: Date.now(),
        d: { devices: [{ deviceId: "phone-live", pubkey: phone.pubkey, caps: [CAP_ENC] }] },
      });

      const sealedPrompt = session.broker.openSpec(
        {
          kind: "questionnaire",
          title: "Deploy target",
          questions: [
            {
              question: "Deploy production database?",
              header: "Database",
              options: [
                { id: "0", label: "Yes, migrate" },
                { id: "1", label: "Skip" },
              ],
            },
          ],
        },
        true,
      );
      await waitForCondition(() => tc.instance!.sent.filter((e) => e.t === "prompt.open").length === 2);
      const sealedBody = tc.instance!.sent.filter((e) => e.t === "prompt.open")[1]!.d as Record<string, any>;
      expect(sealedBody.sealedFor).toBe("phone-live");
      expect(JSON.stringify(sealedBody)).not.toContain("Deploy production database?");
      expect(JSON.stringify(sealedBody)).not.toContain("Yes, migrate");

      const phoneKey = deriveContentKey(createPrivateKey(phone.privateKeyPem), machine.pubkey, phone.keyId);
      const aad = sealedAad(machine.keyId, "prompt.open", sealedBody.promptId);
      expect(openText(phoneKey, sealedBody.title, aad)).toBe("Deploy target");
      expect(openText(phoneKey, sealedBody.questions[0].question, aad)).toBe("Deploy production database?");
      expect(openText(phoneKey, sealedBody.questions[0].header, aad)).toBe("Database");
      expect(openText(phoneKey, sealedBody.questions[0].options[0].label, aad)).toBe("Yes, migrate");
      expect(sealedBody.push).toHaveLength(1);
      expect(sealedBody.push[0].deviceId).toBe("phone-live");
      session.broker.close(sealedPrompt);
    } finally {
      session.stop();
      rmTmpDir(dir);
    }
  });

  it("fails closed on device key mismatch: logs error and never emits plaintext prompt.open or hello.openPrompts", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-bridge-e2e-mismatch-"));
    const keyPath = path.join(dir, "machine.key");
    const stored = loadOrCreateMachineIdentity(keyPath);
    const trustedPhone = generateMachineIdentity();
    const attackerPhone = generateMachineIdentity();
    stored.saveDevicePins([{ deviceId: "phone-1", pubkey: trustedPhone.pubkey }]);

    const tc: { instance: FakeTransport | null } = { instance: null };
    const logs: string[] = [];

    const session = new BridgedAgentSession(
      {
        agent: "claude",
        sessionId: "conv-e2e-3",
        status: "working",
        cwd: dir,
        paneId: "pane-e2e-3",
        tabId: "tab-3",
        workspaceId: "ws-1",
        title: "claude",
        stateChangeSeq: 1,
      },
      {
        relayUrl: "ws://127.0.0.1:9999",
        machineId: "m1",
        token: "tok",
        cfg: { ...DEFAULT_CONFIG, e2e: true },
        herdrSession: "default",
        runner: async () => ({ code: 0, stdout: "", stderr: "" }),
        keyPath,
        onLog: (m) => logs.push(m),
        activePollIntervalMs: 60_000,
        idlePollIntervalMs: 60_000,
        connectionFactory: (opts) =>
          new Connection({
            ...opts,
            transportFactory: (_name, handlers) => {
              const ft = new FakeTransport("ws", handlers);
              tc.instance = ft;
              return ft;
            },
          }),
      },
    );

    try {
      tc.instance!.open();
      tc.instance!.receive({
        v: 1,
        id: "w-e2e-3",
        t: "agent.welcome",
        ts: Date.now(),
        d: {
          serverTime: Date.now(),
          lastSeq: null,
          pendingAnswers: [],
          // Hostile relay substitutes attacker's pubkey for pinned phone-1.
          devices: [{ deviceId: "phone-1", pubkey: attackerPhone.pubkey, caps: [CAP_ENC] }],
        },
      });

      const prompt = session.broker.openSpec(
        { kind: "confirm", title: "TOP_SECRET_CMD", message: "cat /etc/shadow" },
        true,
      );

      await waitForCondition(() => logs.some((l) => l.includes("sealing refused") || l.includes("no se pudo cifrar")));
      // Give the event loop a tick to be certain nothing leaked afterwards.
      await new Promise((r) => setTimeout(r, 30));

      expect(tc.instance!.sent.filter((e) => e.t === "prompt.open")).toHaveLength(0);
      expect(JSON.stringify(tc.instance!.sent)).not.toContain("TOP_SECRET_CMD");
      expect(JSON.stringify(tc.instance!.sent)).not.toContain("/etc/shadow");

      // makeHello() must also omit openPrompts instead of leaking plaintext on mismatch.
      expect(session.makeHello().openPrompts).toEqual([]);
      expect(logs.some((l) => l.includes("device key changed"))).toBe(true);

      session.broker.close(prompt);
    } finally {
      session.stop();
      rmTmpDir(dir);
    }
  });

  it("unseals inbound user.message for bridged sessions and rejects undecryptable sealed messages fast (JD-01)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-bridge-e2e-inbound-"));
    const keyPath = path.join(dir, "machine.key");
    const machine = loadOrCreateMachineIdentity(keyPath).identity;
    const phone = generateMachineIdentity();
    const unknown = generateMachineIdentity();
    const tc: { instance: FakeTransport | null } = { instance: null };
    const delivered: Array<{ paneId: string; text: string }> = [];

    const session = new BridgedAgentSession(
      {
        agent: "claude",
        sessionId: "conv-e2e-in-1",
        status: "idle",
        cwd: dir,
        paneId: "pane-in-1",
        tabId: "tab-in-1",
        workspaceId: "ws-1",
        title: "claude",
        stateChangeSeq: 1,
      },
      {
        relayUrl: "ws://127.0.0.1:9999",
        machineId: "m1",
        token: "tok",
        cfg: { ...DEFAULT_CONFIG, e2e: true },
        herdrSession: "default",
        runner: async () => ({ code: 0, stdout: "", stderr: "" }),
        adapter: {
          name: "herdr",
          session: "default",
          listAgents: async () => ({ ok: true, agents: [] }),
          deliverPrompt: async (paneId, text) => {
            delivered.push({ paneId, text });
            return { ok: true };
          },
          sendText: async () => true,
          sendKeys: async () => true,
          capturePane: async () => "",
          closePane: async () => true,
        },
        keyPath,
        activePollIntervalMs: 60_000,
        idlePollIntervalMs: 60_000,
        connectionFactory: (opts) =>
          new Connection({
            ...opts,
            transportFactory: (_name, handlers) => {
              const ft = new FakeTransport("ws", handlers);
              tc.instance = ft;
              return ft;
            },
          }),
      },
    );

    try {
      tc.instance!.open();
      tc.instance!.receive({
        v: 1,
        id: "w-in-1",
        t: "agent.welcome",
        ts: Date.now(),
        d: {
          serverTime: Date.now(),
          lastSeq: null,
          pendingAnswers: [],
          devices: [{ deviceId: "phone-1", pubkey: phone.pubkey, caps: [CAP_ENC] }],
        },
      });

      const phoneKey = deriveContentKey(createPrivateKey(phone.privateKeyPem), machine.pubkey, phone.keyId);
      const validBox = sealText(phoneKey, phone.keyId, "Please refactor auth.ts", sealedAad(phone.keyId, "user.message", "m-ok"));
      tc.instance!.receive({
        v: 1,
        id: "env-in-1",
        t: "user.message",
        ts: Date.now(),
        d: { clientMsgId: "m-ok", deviceId: "phone-1", text: validBox, delivery: "auto" },
      });

      await waitForCondition(() => delivered.length === 1);
      expect(delivered[0]).toEqual({ paneId: "pane-in-1", text: "Please refactor auth.ts" });
      await waitForCondition(() =>
        tc.instance!.sent.some((e) => e.t === "user.message.ack" && (e.d as any).clientMsgId === "m-ok"),
      );
      const okAck = tc.instance!.sent.find((e) => e.t === "user.message.ack" && (e.d as any).clientMsgId === "m-ok")!.d as any;
      expect(okAck.disposition).toBe("typed");

      // Unknown sender key -> must NOT be delivered and must emit rejected ack immediately.
      const unknownKey = deriveContentKey(createPrivateKey(unknown.privateKeyPem), machine.pubkey, unknown.keyId);
      const badBox = sealText(unknownKey, unknown.keyId, "evil cmd", sealedAad(unknown.keyId, "user.message", "m-bad"));
      tc.instance!.receive({
        v: 1,
        id: "env-in-2",
        t: "user.message",
        ts: Date.now(),
        d: { clientMsgId: "m-bad", deviceId: "phone-2", text: badBox, delivery: "auto" },
      });

      await waitForCondition(() =>
        tc.instance!.sent.some((e) => e.t === "user.message.ack" && (e.d as any).clientMsgId === "m-bad"),
      );
      const badAck = tc.instance!.sent.find((e) => e.t === "user.message.ack" && (e.d as any).clientMsgId === "m-bad")!.d as any;
      expect(badAck).toEqual({ clientMsgId: "m-bad", disposition: "rejected", error: "e2e_unseal_failed" });
      expect(delivered).toHaveLength(1);
    } finally {
      session.stop();
      rmTmpDir(dir);
    }
  });

  it("recovers from latched sealFailure after /rp device re-pair without reconnect or duplicate agent.devices.update (JD-S5)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-bridge-e2e-reload-"));
    const keyPath = path.join(dir, "machine.key");
    const stored = loadOrCreateMachineIdentity(keyPath);
    const machine = stored.identity;
    const oldPhone = generateMachineIdentity();
    const newPhone = generateMachineIdentity();
    const thirdPhone = generateMachineIdentity();
    stored.saveDevicePins([{ deviceId: "phone-1", pubkey: oldPhone.pubkey }]);

    const tc: { instance: FakeTransport | null } = { instance: null };
    const logs: string[] = [];
    const delivered: Array<{ paneId: string; text: string }> = [];

    const session = new BridgedAgentSession(
      {
        agent: "claude",
        sessionId: "conv-e2e-reload",
        status: "working",
        cwd: dir,
        paneId: "pane-reload",
        tabId: "tab-reload",
        workspaceId: "ws-1",
        title: "claude",
        stateChangeSeq: 1,
      },
      {
        relayUrl: "ws://127.0.0.1:9999",
        machineId: "m1",
        token: "tok",
        cfg: { ...DEFAULT_CONFIG, e2e: true },
        herdrSession: "default",
        runner: async () => ({ code: 0, stdout: "", stderr: "" }),
        adapter: {
          name: "herdr",
          session: "default",
          listAgents: async () => ({ ok: true, agents: [] }),
          deliverPrompt: async (paneId, text) => {
            delivered.push({ paneId, text });
            return { ok: true };
          },
          sendText: async () => true,
          sendKeys: async () => true,
          capturePane: async () => "",
          closePane: async () => true,
        },
        keyPath,
        onLog: (m) => logs.push(m),
        activePollIntervalMs: 60_000,
        idlePollIntervalMs: 60_000,
        connectionFactory: (opts) =>
          new Connection({
            ...opts,
            transportFactory: (_name, handlers) => {
              const ft = new FakeTransport("ws", handlers);
              tc.instance = ft;
              return ft;
            },
          }),
      },
    );

    try {
      const initialTransport = tc.instance!;
      initialTransport.open();
      // First welcome brings rotated phone key -> pin mismatch -> sealing refused and sealFailure latched.
      initialTransport.receive({
        v: 1,
        id: "w-reload-1",
        t: "agent.welcome",
        ts: Date.now(),
        d: {
          serverTime: Date.now(),
          lastSeq: null,
          pendingAnswers: [],
          devices: [{ deviceId: "phone-1", pubkey: newPhone.pubkey, caps: [CAP_ENC] }],
        },
      });
      const refusedPrompt = session.broker.openSpec({ kind: "confirm", title: "BLOCKED_BEFORE_REPAIR" }, true);
      await waitForCondition(() => logs.some((l) => l.includes("sealing refused")));
      expect(initialTransport.sent.filter((e) => e.t === "prompt.open")).toHaveLength(0);

      // Negative check: while machine.key is NOT updated, subsequent outbound sends stay strictly fail-closed
      // (never downgraded to plaintext), inbound sealed messages are rejected, and hello omits openPrompts.
      const stillBlockedPrompt = session.broker.openSpec({ kind: "confirm", title: "STILL_BLOCKED_NO_REPAIR" }, true);
      await waitForCondition(() => logs.some((l) => l.includes("earlier sealing failure is latched")));
      expect(initialTransport.sent.filter((e) => e.t === "prompt.open")).toHaveLength(0);
      expect(JSON.stringify(initialTransport.sent)).not.toContain("BLOCKED_BEFORE_REPAIR");
      expect(JSON.stringify(initialTransport.sent)).not.toContain("STILL_BLOCKED_NO_REPAIR");
      expect(session.makeHello().openPrompts).toEqual([]);

      const newPhoneKey = deriveContentKey(createPrivateKey(newPhone.privateKeyPem), machine.pubkey, newPhone.keyId);
      const blockedInbound = sealText(
        newPhoneKey,
        newPhone.keyId,
        "Inbound before re-pair",
        sealedAad(newPhone.keyId, "user.message", "m-before-repair"),
      );
      initialTransport.receive({
        v: 1,
        id: "env-before-repair",
        t: "user.message",
        ts: Date.now(),
        d: { clientMsgId: "m-before-repair", deviceId: "phone-1", text: blockedInbound, delivery: "auto" },
      });
      await waitForCondition(() =>
        initialTransport.sent.some((e) => e.t === "user.message.ack" && (e.d as any).clientMsgId === "m-before-repair"),
      );
      expect(
        initialTransport.sent.find((e) => e.t === "user.message.ack" && (e.d as any).clientMsgId === "m-before-repair")!.d,
      ).toEqual({ clientMsgId: "m-before-repair", disposition: "rejected", error: "e2e_unseal_failed" });
      expect(delivered).toHaveLength(0);

      session.broker.close(refusedPrompt);
      session.broker.close(stillBlockedPrompt);

      // Operator runs `/rp device re-pair phone-1` in Pi: updates machine.key on disk ONLY.
      // No reconnect and NO duplicate agent.devices.update frame from the relay!
      loadOrCreateMachineIdentity(keyPath).saveDevicePins([{ deviceId: "phone-1", pubkey: newPhone.pubkey }]);

      // 1) Outbound prompt.open immediately recovers on the already-connected session and sends sealed.
      const okPrompt = session.broker.openSpec({ kind: "confirm", title: "ALLOWED_AFTER_REPAIR" }, true);
      await waitForCondition(() => initialTransport.sent.some((e) => e.t === "prompt.open"));
      expect(tc.instance).toBe(initialTransport);

      const sentOpen = initialTransport.sent.find((e) => e.t === "prompt.open")!.d as Record<string, any>;
      expect(sentOpen.sealedFor).toBe("phone-1");
      expect(JSON.stringify(sentOpen)).not.toContain("ALLOWED_AFTER_REPAIR");
      expect(openText(newPhoneKey, sentOpen.title, sealedAad(machine.keyId, "prompt.open", sentOpen.promptId))).toBe(
        "ALLOWED_AFTER_REPAIR",
      );

      // 2) Inbound sealed user.message also decrypts and delivers immediately on the same connection.
      const okInbound = sealText(
        newPhoneKey,
        newPhone.keyId,
        "Run npm test after re-pair",
        sealedAad(newPhone.keyId, "user.message", "m-after-repair"),
      );
      initialTransport.receive({
        v: 1,
        id: "env-after-repair",
        t: "user.message",
        ts: Date.now(),
        d: { clientMsgId: "m-after-repair", deviceId: "phone-1", text: okInbound, delivery: "auto" },
      });
      await waitForCondition(() => delivered.length === 1);
      expect(delivered[0]).toEqual({ paneId: "pane-reload", text: "Run npm test after re-pair" });
      await waitForCondition(() =>
        initialTransport.sent.some((e) => e.t === "user.message.ack" && (e.d as any).clientMsgId === "m-after-repair"),
      );
      expect(
        (initialTransport.sent.find((e) => e.t === "user.message.ack" && (e.d as any).clientMsgId === "m-after-repair")!.d as any)
          .disposition,
      ).toBe("typed");
      session.broker.close(okPrompt);

      // 3) Verify inbound-first recovery after another rotation + local re-pair
      //    (latched sealFailure cleared directly by inbound unseal without any duplicate directory frame).
      initialTransport.receive({
        v: 1,
        id: "du-rotate-3",
        t: "agent.devices.update",
        ts: Date.now(),
        d: { devices: [{ deviceId: "phone-1", pubkey: thirdPhone.pubkey, caps: [CAP_ENC] }] },
      });
      const refusalsBeforeRot3 = logs.filter((l) => l.includes("sealing refused")).length;
      const blockedPrompt3 = session.broker.openSpec({ kind: "confirm", title: "BLOCKED_ROTATION_3" }, true);
      await waitForCondition(() => logs.filter((l) => l.includes("sealing refused")).length > refusalsBeforeRot3);
      expect(initialTransport.sent.filter((e) => e.t === "prompt.open")).toHaveLength(1);
      expect(session.makeHello().openPrompts).toEqual([]);

      // Update machine.key locally for thirdPhone (NO duplicate agent.devices.update, NO reconnect).
      loadOrCreateMachineIdentity(keyPath).saveDevicePins([{ deviceId: "phone-1", pubkey: thirdPhone.pubkey }]);

      // Inbound sealed user.message arrives FIRST -> reloads pins, decrypts, and clears latched sealFailure.
      const thirdPhoneKey = deriveContentKey(createPrivateKey(thirdPhone.privateKeyPem), machine.pubkey, thirdPhone.keyId);
      const inbound3 = sealText(
        thirdPhoneKey,
        thirdPhone.keyId,
        "Inbound first after rotation 3",
        sealedAad(thirdPhone.keyId, "user.message", "m-rot-3"),
      );
      initialTransport.receive({
        v: 1,
        id: "env-rot-3",
        t: "user.message",
        ts: Date.now(),
        d: { clientMsgId: "m-rot-3", deviceId: "phone-1", text: inbound3, delivery: "auto" },
      });
      await waitForCondition(() => delivered.length === 2);
      expect(delivered[1]).toEqual({ paneId: "pane-reload", text: "Inbound first after rotation 3" });

      // Subsequent outbound prompt.open succeeds sealed on the same transport.
      const okPrompt3 = session.broker.openSpec({ kind: "confirm", title: "ALLOWED_ROTATION_3" }, true);
      await waitForCondition(() => initialTransport.sent.filter((e) => e.t === "prompt.open").length === 2);
      const sentOpen3 = initialTransport.sent.filter((e) => e.t === "prompt.open")[1]!.d as Record<string, any>;
      expect(sentOpen3.sealedFor).toBe("phone-1");
      expect(openText(thirdPhoneKey, sentOpen3.title, sealedAad(machine.keyId, "prompt.open", sentOpen3.promptId))).toBe(
        "ALLOWED_ROTATION_3",
      );
      expect(tc.instance).toBe(initialTransport);
      session.broker.close(blockedPrompt3);
      session.broker.close(okPrompt3);

      // 4) Verify buildHelloOpenPrompts() reloads pins directly when issues().length > 0 without any send/receive first.
      initialTransport.receive({
        v: 1,
        id: "du-rotate-4",
        t: "agent.devices.update",
        ts: Date.now(),
        d: { devices: [{ deviceId: "phone-1", pubkey: oldPhone.pubkey, caps: [CAP_ENC] }] },
      });
      const refusalsBeforeRot4 = logs.filter((l) => l.includes("sealing refused")).length;
      const helloPrompt = session.broker.openSpec({ kind: "confirm", title: "HELLO_AFTER_REPAIR" }, true);
      await waitForCondition(() => logs.filter((l) => l.includes("sealing refused")).length > refusalsBeforeRot4);
      expect(session.makeHello().openPrompts).toEqual([]);
      loadOrCreateMachineIdentity(keyPath).saveDevicePins([{ deviceId: "phone-1", pubkey: oldPhone.pubkey }]);
      const helloOpen = session.makeHello().openPrompts as unknown as Array<Record<string, any>>;
      expect(helloOpen).toHaveLength(1);
      expect(helloOpen[0]!.sealedFor).toBe("phone-1");
      const oldPhoneKey = deriveContentKey(createPrivateKey(oldPhone.privateKeyPem), machine.pubkey, oldPhone.keyId);
      expect(openText(oldPhoneKey, helloOpen[0]!.title, sealedAad(machine.keyId, "prompt.open", helloOpen[0]!.promptId))).toBe(
        "HELLO_AFTER_REPAIR",
      );
      session.broker.close(helloPrompt);
    } finally {
      session.stop();
      rmTmpDir(dir);
    }
  });

  it("disables BridgedAgentSession sealing when cfg.e2e is false even with pinned machine.key", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-bridge-e2e-off-"));
    const keyPath = path.join(dir, "machine.key");
    const stored = loadOrCreateMachineIdentity(keyPath);
    const phone = generateMachineIdentity();
    stored.saveDevicePins([{ deviceId: "phone-1", pubkey: phone.pubkey }]);
    const tc: { instance: FakeTransport | null } = { instance: null };
    const delivered: Array<{ paneId: string; text: string }> = [];

    const session = new BridgedAgentSession(
      {
        agent: "agy",
        sessionId: "conv-e2e-off",
        status: "working",
        cwd: dir,
        paneId: "pane-e2e-off",
        tabId: "tab-e2e-off",
        workspaceId: "ws-e2e-off",
        title: "agy",
        stateChangeSeq: 1,
      },
      {
        relayUrl: "ws://127.0.0.1:9999",
        machineId: "m1",
        token: "tok",
        cfg: { ...DEFAULT_CONFIG, e2e: false },
        herdrSession: "default",
        runner: async () => ({ code: 0, stdout: "", stderr: "" }),
        adapter: {
          name: "herdr",
          session: "default",
          listAgents: async () => ({ ok: true, agents: [] }),
          deliverPrompt: async (paneId, text) => {
            delivered.push({ paneId, text });
            return { ok: true };
          },
          sendText: async () => true,
          sendKeys: async () => true,
          capturePane: async () => "",
          closePane: async () => true,
        },
        keyPath,
        activePollIntervalMs: 60_000,
        idlePollIntervalMs: 60_000,
        connectionFactory: (opts) =>
          new Connection({
            ...opts,
            transportFactory: (_name, handlers) => {
              const ft = new FakeTransport("ws", handlers);
              tc.instance = ft;
              return ft;
            },
          }),
      },
    );
    try {
      const t = tc.instance!;
      t.open();
      const hello = t.sent.find((e) => e.t === "agent.hello")!.d as Record<string, any>;
      expect(hello.caps).toEqual([]);
      t.receive({
        v: 1,
        id: "w-e2e-off",
        t: "agent.welcome",
        ts: Date.now(),
        d: {
          serverTime: Date.now(),
          lastSeq: null,
          pendingAnswers: [],
          devices: [{ deviceId: "phone-1", pubkey: phone.pubkey, caps: [CAP_ENC] }],
        },
      });
      t.receive({
        v: 1,
        id: "u-e2e-off",
        t: "user.message",
        ts: Date.now(),
        d: { clientMsgId: "m-clear-off", deviceId: "phone-1", text: "clear message", delivery: "auto" },
      });
      await waitForCondition(() => delivered.length === 1);
      expect(delivered[0]).toEqual({ paneId: "pane-e2e-off", text: "clear message" });
    } finally {
      session.stop();
      rmTmpDir(dir);
    }
  });
});
