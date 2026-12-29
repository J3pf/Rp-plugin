import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_SNAPSHOT_BYTES } from "../src/extension/snapshot.ts";
import { CODEX_DEFAULT_WINDOW } from "../src/host/bridge/external-metadata.ts";
import {
  CodexTranscriptReader,
  extractCodexPatchPath,
  normalizeCodexToolCall,
} from "../src/host/codex-transcript.ts";

function jsonl(records: Record<string, unknown>[]): string {
  return records.map((r) => JSON.stringify(r)).join("\n") + "\n";
}

describe("codex-transcript", () => {
  const tmpDirs: string[] = [];

  function makeTranscriptPath(prefix = "rp-codex-transcript-"): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return path.join(dir, "rollout-2026-04-01T10-00-00-abc.jsonl");
  }

  afterEach(() => {
    while (tmpDirs.length > 0) {
      const dir = tmpDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads initial snapshot and incremental events across messages, model, tokens, reasoning, and tools", () => {
    const filePath = makeTranscriptPath();
    fs.writeFileSync(
      filePath,
      jsonl([
        {
          timestamp: "2026-04-01T10:00:00.000Z",
          type: "session_meta",
          payload: { id: "sess-1", cwd: "/repo" },
        },
        {
          timestamp: "2026-04-01T10:00:00.000Z",
          type: "world_state",
          payload: { cwd: "/repo" },
        },
        {
          timestamp: "2026-04-01T10:00:00.100Z",
          type: "turn_context",
          payload: { model: "gpt-5.4" },
        },
        {
          timestamp: "2026-04-01T10:00:00.100Z",
          type: "event_msg",
          payload: { type: "task_started" },
        },
        {
          timestamp: "2026-04-01T10:00:00.100Z",
          type: "event_msg",
          payload: { type: "user_message", message: "Fix the authentication retry loop" },
        },
        {
          timestamp: "2026-04-01T10:00:00.100Z",
          type: "response_item",
          payload: {
            type: "reasoning",
            summary: [{ type: "summary_text", text: "Checking auth retry implementation" }],
            encrypted_content: "gAAAA_opaque_ciphertext_should_be_ignored",
          },
        },
        {
          timestamp: "2026-04-01T10:00:00.100Z",
          type: "response_item",
          payload: {
            type: "function_call",
            call_id: "call_exec_1",
            name: "exec_command",
            arguments: JSON.stringify({ cmd: "npm test", workdir: "/repo" }),
          },
        },
        {
          timestamp: "2026-04-01T10:00:01.000Z",
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "call_exec_1",
            output: "Process exited with code 0\nAll tests passed",
          },
        },
        {
          timestamp: "2026-04-01T10:00:01.500Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              model_context_window: 200_000,
              last_token_usage: {
                input_tokens: 40_000,
                cached_input_tokens: 8_000,
                output_tokens: 2_000,
                total_tokens: 50_000,
              },
            },
          },
        },
        {
          timestamp: "2026-04-01T10:00:02.000Z",
          type: "event_msg",
          payload: { type: "agent_message", message: "The test suite is green." },
        },
      ]),
    );

    const reader = new CodexTranscriptReader(filePath);
    const snap = reader.readSnapshot();

    expect(snap.truncated).toBe(false);
    expect(snap.entries).toHaveLength(5);
    expect(snap.entries.map((e) => e.kind)).toEqual([
      "user",
      "assistant",
      "assistant",
      "tool_result",
      "assistant",
    ]);

    // Verify strictly increasing timestamps even when input timestamps collided
    for (let i = 1; i < snap.entries.length; i++) {
      expect(snap.entries[i]!.at).toBeGreaterThan(snap.entries[i - 1]!.at);
    }

    // Reasoning entry contains summary_text and never leaks encrypted_content
    const reasoningMsg = snap.entries[1]!.msg as any;
    expect(reasoningMsg.content).toEqual([
      { type: "thinking", thinking: "Checking auth retry implementation" },
    ]);
    expect(JSON.stringify(snap.entries)).not.toContain("gAAAA_opaque_ciphertext");

    // Function call entry normalized to bash
    const toolCallMsg = snap.entries[2]!.msg as any;
    expect(toolCallMsg.content).toEqual([
      {
        type: "toolCall",
        id: "call_exec_1",
        name: "bash",
        arguments: { command: "npm test", cwd: "/repo" },
      },
    ]);

    // Tool result entry
    const toolResultMsg = snap.entries[3]!.msg as any;
    expect(toolResultMsg).toEqual({
      role: "toolResult",
      toolCallId: "call_exec_1",
      toolName: "bash",
      isError: false,
      content: [{ type: "text", text: "Process exited with code 0\nAll tests passed" }],
    });

    // Final assistant message includes latest usage
    const finalAssistantMsg = snap.entries[4]!.msg as any;
    expect(finalAssistantMsg.content).toEqual([{ type: "text", text: "The test suite is green." }]);
    expect(finalAssistantMsg.usage).toEqual({
      input: 40_000,
      output: 2_000,
      cacheRead: 8_000,
      cacheWrite: 0,
      totalTokens: 50_000,
      contextWindow: 200_000,
      contextPercent: 25,
    });

    // Metadata & default non-subagent contract methods
    expect(reader.getLastModel()).toBe("gpt-5.4");
    expect(reader.getContextUsage()).toEqual({ tokens: 50_000, contextWindow: 200_000, percent: 25 });
    expect(reader.getSessionTopic()).toBe("Fix the authentication retry loop");
    expect(reader.getActiveTask()).toBeNull();
    expect(reader.getLastActivityAt()).toBe(snap.entries[4]!.at);
    expect(reader.getSubagents()).toEqual([]);
    expect(reader.hasRunningSubagents()).toBe(false);
    expect(reader.hasRunningBackgroundTasks()).toBe(false);
    expect(reader.hasRunningWork()).toBe(false);
    expect(reader.getRunningBackgroundUpdates()).toEqual([]);
    expect(reader.byteOffset).toBeGreaterThan(0);

    // Incremental poll with custom_tool_call apply_patch + output
    const patch = [
      "*** Begin Patch",
      "*** Update File: src/auth/retry.ts",
      "@@",
      "-const retries = 1;",
      "+const retries = 3;",
      "*** End Patch",
    ].join("\n");

    fs.appendFileSync(
      filePath,
      jsonl([
        {
          timestamp: "2026-04-01T10:00:03.000Z",
          type: "response_item",
          payload: {
            type: "custom_tool_call",
            call_id: "call_patch_1",
            name: "apply_patch",
            input: patch,
          },
        },
        {
          timestamp: "2026-04-01T10:00:03.500Z",
          type: "response_item",
          payload: {
            type: "custom_tool_call_output",
            call_id: "call_patch_1",
            output: JSON.stringify({ output: "Success. Updated src/auth/retry.ts", metadata: { exit_code: 0 } }),
          },
        },
      ]),
    );

    const incEvents = reader.pollNewEvents();
    expect(incEvents.map((e) => e.type)).toEqual([
      "message_end",
      "tool_execution_start",
      "tool_execution_end",
    ]);
    expect(incEvents[1]).toEqual({
      type: "tool_execution_start",
      toolCallId: "call_patch_1",
      toolName: "edit",
      args: { path: "src/auth/retry.ts", newText: patch },
    });
    expect(incEvents[2]).toMatchObject({
      type: "tool_execution_end",
      toolCallId: "call_patch_1",
      toolName: "edit",
      isError: false,
    });
  });

  it("deduplicates matching event_msg and response_item messages in either order and skips developer/system roles", () => {
    const filePath = makeTranscriptPath();
    fs.writeFileSync(
      filePath,
      jsonl([
        {
          timestamp: "2026-04-01T10:00:00Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "developer",
            content: [{ type: "input_text", text: "Internal developer instructions" }],
          },
        },
        {
          timestamp: "2026-04-01T10:00:01Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "system",
            content: [{ type: "input_text", text: "System prompt" }],
          },
        },
        // Order A: response_item user -> event_msg user_message (same text)
        {
          timestamp: "2026-04-01T10:00:02Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Inspect database migrations" }],
          },
        },
        {
          timestamp: "2026-04-01T10:00:02Z",
          type: "event_msg",
          payload: { type: "user_message", message: "Inspect database migrations" },
        },
        // Order B: event_msg agent_message -> response_item assistant (same text, token_count in between)
        {
          timestamp: "2026-04-01T10:00:03Z",
          type: "event_msg",
          payload: { type: "agent_message", message: "All migrations look consistent." },
        },
        {
          timestamp: "2026-04-01T10:00:03Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: { last_token_usage: { total_tokens: 12_920 } },
          },
        },
        {
          timestamp: "2026-04-01T10:00:03Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "All migrations look consistent." }],
          },
        },
        // Next turn: event_msg user_message -> response_item user (same text again, allowed across turns)
        {
          timestamp: "2026-04-01T10:00:04Z",
          type: "event_msg",
          payload: { type: "user_message", message: "Inspect database migrations" },
        },
        {
          timestamp: "2026-04-01T10:00:04Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Inspect database migrations" }],
          },
        },
        // Response-only assistant message (no event_msg counterpart)
        {
          timestamp: "2026-04-01T10:00:05Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Verified a second time." }],
          },
        },
      ]),
    );

    const reader = new CodexTranscriptReader(filePath);
    const snap = reader.readSnapshot();

    expect(snap.entries).toHaveLength(4);
    expect(snap.entries.map((e) => e.kind)).toEqual(["user", "assistant", "user", "assistant"]);
    expect((snap.entries[0]!.msg as any).content[0].text).toBe("Inspect database migrations");
    expect((snap.entries[1]!.msg as any).content[0].text).toBe("All migrations look consistent.");
    expect((snap.entries[2]!.msg as any).content[0].text).toBe("Inspect database migrations");
    expect((snap.entries[3]!.msg as any).content[0].text).toBe("Verified a second time.");

    // Token count without explicit model_context_window falls back to CODEX_DEFAULT_WINDOW
    expect(reader.getContextUsage()).toEqual({
      tokens: 12_920,
      contextWindow: CODEX_DEFAULT_WINDOW,
      percent: Math.round((12_920 / CODEX_DEFAULT_WINDOW) * 100),
    });
  });

  it("normalizes Codex tool calls and detects non-zero exit code and is_error failures", () => {
    expect(
      normalizeCodexToolCall(
        { call_id: "c1", name: "exec_command", arguments: JSON.stringify({ cmd: "git status" }) },
        1,
      ),
    ).toEqual({ toolCallId: "c1", name: "bash", args: { command: "git status" } });

    expect(
      normalizeCodexToolCall(
        { call_id: "c2", name: "shell_command", arguments: JSON.stringify({ command: "pnpm lint" }) },
        2,
      ),
    ).toEqual({ toolCallId: "c2", name: "bash", args: { command: "pnpm lint" } });

    expect(
      normalizeCodexToolCall(
        { call_id: "c3", name: "shell", arguments: JSON.stringify({ command: ["bash", "-lc", "echo ok"] }) },
        3,
      ),
    ).toEqual({ toolCallId: "c3", name: "bash", args: { command: "bash -lc echo ok" } });

    expect(
      normalizeCodexToolCall(
        { call_id: "c4", name: "container.exec", arguments: { cmd: ["ls", "-la"] } },
        4,
      ),
    ).toEqual({ toolCallId: "c4", name: "bash", args: { command: "ls -la" } });

    const patchBody = "*** Begin Patch\n*** Add File: src/new-helper.ts\n+export const x = 1;\n*** End Patch";
    expect(extractCodexPatchPath(patchBody)).toBe("src/new-helper.ts");
    expect(
      normalizeCodexToolCall({ call_id: "c5", name: "apply_patch", input: patchBody }, 5),
    ).toEqual({
      toolCallId: "c5",
      name: "edit",
      args: { path: "src/new-helper.ts", newText: patchBody },
    });

    expect(
      normalizeCodexToolCall({ call_id: "c6", name: "read_file", arguments: { file_path: "/repo/a.ts" } }, 6),
    ).toEqual({ toolCallId: "c6", name: "read", args: { path: "/repo/a.ts" } });

    expect(
      normalizeCodexToolCall({ call_id: "c7", name: "write_file", arguments: { path: "/repo/b.ts" } }, 7),
    ).toEqual({ toolCallId: "c7", name: "write", args: { path: "/repo/b.ts" } });

    expect(
      normalizeCodexToolCall({ call_id: "c8", name: "search_files", arguments: { query: "TokenBucket" } }, 8),
    ).toEqual({ toolCallId: "c8", name: "grep", args: { pattern: "TokenBucket" } });

    const longVal = "x".repeat(4000);
    const customNorm = normalizeCodexToolCall(
      { name: "custom_mcp_tool", arguments: { note: longVal } },
      9,
    );
    expect(customNorm.toolCallId).toBe("codex:9");
    expect(customNorm.name).toBe("custom_mcp_tool");
    expect(Buffer.byteLength(String(customNorm.args.note), "utf8")).toBeLessThanOrEqual(2048);

    // Error detection via exit codes and is_error flag in transcript stream
    const filePath = makeTranscriptPath();
    fs.writeFileSync(
      filePath,
      jsonl([
        {
          timestamp: 1_700_000_000_000,
          type: "response_item",
          payload: { type: "function_call", call_id: "err1", name: "exec_command", arguments: '{"cmd":"false"}' },
        },
        {
          timestamp: 1_700_000_000_100,
          type: "response_item",
          payload: { type: "function_call_output", call_id: "err1", output: "Process exited with code 1\nfailed" },
        },
        {
          timestamp: 1_700_000_000_200,
          type: "response_item",
          payload: { type: "function_call", call_id: "err2", name: "shell_command", arguments: '{"command":"bad"}' },
        },
        {
          timestamp: 1_700_000_000_300,
          type: "response_item",
          payload: { type: "function_call_output", call_id: "err2", output: "Command finished with exit code: 127" },
        },
        {
          timestamp: 1_700_000_000_400,
          type: "response_item",
          payload: { type: "custom_tool_call", call_id: "err3", name: "apply_patch", input: patchBody },
        },
        {
          timestamp: 1_700_000_000_500,
          type: "response_item",
          payload: { type: "custom_tool_call_output", call_id: "err3", output: "patch rejected", is_error: true },
        },
      ]),
    );

    const reader = new CodexTranscriptReader(filePath);
    const events = reader.pollNewEvents();
    const ends = events.filter((e) => e.type === "tool_execution_end");
    expect(ends).toHaveLength(3);
    expect(ends.map((e) => ({ id: e.toolCallId, name: e.toolName, isError: e.isError }))).toEqual([
      { id: "err1", name: "bash", isError: true },
      { id: "err2", name: "bash", isError: true },
      { id: "err3", name: "edit", isError: true },
    ]);
  });

  it("tracks getActiveTask while a function_call is pending and clears on output or task_complete", () => {
    const filePath = makeTranscriptPath();
    fs.writeFileSync(
      filePath,
      jsonl([
        {
          timestamp: "2026-04-01T10:00:00Z",
          type: "response_item",
          payload: {
            type: "function_call",
            call_id: "call_1",
            name: "exec_command",
            arguments: JSON.stringify({ cmd: "vitest run test/codex-transcript.test.ts" }),
          },
        },
      ]),
    );

    const reader = new CodexTranscriptReader(filePath);
    reader.pollNewEvents();
    expect(reader.getActiveTask()).toBe("$ vitest run test/codex-transcript.test.ts");

    fs.appendFileSync(
      filePath,
      jsonl([
        {
          timestamp: "2026-04-01T10:00:01Z",
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "call_1",
            output: "Process exited with code 0",
          },
        },
      ]),
    );
    reader.pollNewEvents();
    expect(reader.getActiveTask()).toBeNull();

    // Pending tool that never gets an output is defensively cleared by task_complete
    fs.appendFileSync(
      filePath,
      jsonl([
        {
          timestamp: "2026-04-01T10:00:02Z",
          type: "response_item",
          payload: {
            type: "custom_tool_call",
            call_id: "call_stale",
            name: "apply_patch",
            input: "*** Begin Patch\n*** Update File: src/host/codex-transcript.ts\n*** End Patch",
          },
        },
      ]),
    );
    reader.pollNewEvents();
    expect(reader.getActiveTask()).toBe("Edit: codex-transcript.ts");

    fs.appendFileSync(
      filePath,
      jsonl([
        {
          timestamp: "2026-04-01T10:00:03Z",
          type: "event_msg",
          payload: { type: "task_complete" },
        },
      ]),
    );
    reader.pollNewEvents();
    expect(reader.getActiveTask()).toBeNull();
  });

  it("enforces redactContent = true safety without leaking user text, assistant text, reasoning, tool args, or outputs", () => {
    const filePath = makeTranscriptPath();
    fs.writeFileSync(
      filePath,
      jsonl([
        {
          timestamp: "2026-04-01T10:00:00Z",
          type: "turn_context",
          payload: { model: "gpt-5.4" },
        },
        {
          timestamp: "2026-04-01T10:00:01Z",
          type: "event_msg",
          payload: { type: "user_message", message: "SECRET_USER_PROMPT_TOKEN" },
        },
        {
          timestamp: "2026-04-01T10:00:02Z",
          type: "response_item",
          payload: {
            type: "reasoning",
            summary: [{ type: "summary_text", text: "SECRET_THINKING_TEXT" }],
          },
        },
        {
          timestamp: "2026-04-01T10:00:03Z",
          type: "response_item",
          payload: {
            type: "function_call",
            call_id: "call_secret",
            name: "exec_command",
            arguments: JSON.stringify({ cmd: "echo SECRET_CMD_ARG" }),
          },
        },
        {
          timestamp: "2026-04-01T10:00:04Z",
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "call_secret",
            output: "SECRET_TOOL_OUTPUT",
          },
        },
        {
          timestamp: "2026-04-01T10:00:05Z",
          type: "event_msg",
          payload: { type: "agent_message", message: "SECRET_ASSISTANT_REPLY" },
        },
      ]),
    );

    const reader = new CodexTranscriptReader(filePath, () => true);
    const snap = reader.readSnapshot();
    const serialized = JSON.stringify(snap);

    expect(serialized).not.toContain("SECRET_USER_PROMPT_TOKEN");
    expect(serialized).not.toContain("SECRET_THINKING_TEXT");
    expect(serialized).not.toContain("SECRET_CMD_ARG");
    expect(serialized).not.toContain("SECRET_TOOL_OUTPUT");
    expect(serialized).not.toContain("SECRET_ASSISTANT_REPLY");

    // Reasoning entry is omitted while redacted; user, toolCall, toolResult, assistant entries remain structural
    expect(snap.entries.map((e) => e.kind)).toEqual(["user", "assistant", "tool_result", "assistant"]);
    expect((snap.entries[1]!.msg as any).content).toEqual([
      { type: "toolCall", id: "call_secret", name: "bash", arguments: {} },
    ]);
    expect((snap.entries[2]!.msg as any).content).toBeUndefined();

    // Live events exclude message_end and omit tool args/result
    expect(snap.events.map((e) => e.type)).toEqual(["tool_execution_start", "tool_execution_end"]);
    expect(snap.events[0]).toEqual({
      type: "tool_execution_start",
      toolCallId: "call_secret",
      toolName: "bash",
    });
    expect(snap.events[1]).toMatchObject({
      type: "tool_execution_end",
      toolCallId: "call_secret",
      toolName: "bash",
      isError: false,
    });
    expect("result" in snap.events[1]!).toBe(false);

    expect(reader.getSessionTopic()).toBeNull();
    expect(reader.getActiveTask()).toBeNull();
    expect(reader.getLastModel()).toBe("gpt-5.4");
  });

  it("enforces snapshot byte budget, skips malformed JSON lines, handles partial lines, and resets on file truncation", () => {
    const filePath = makeTranscriptPath();
    const bigText = "A".repeat(20_000);
    const lines: string[] = ["not-json-at-all", "{malformed json"];
    for (let i = 0; i < 20; i++) {
      lines.push(
        JSON.stringify({
          timestamp: 1_700_000_000_000 + i * 1000,
          type: "event_msg",
          payload: { type: "agent_message", message: `msg-${i}-${bigText}` },
        }),
      );
    }
    fs.writeFileSync(filePath, lines.join("\n") + "\n");

    const reader = new CodexTranscriptReader(filePath);
    const snap = reader.readSnapshot();
    expect(snap.truncated).toBe(true);
    expect(snap.entries.length).toBeGreaterThan(0);
    expect(snap.entries.length).toBeLessThan(20);
    expect(Buffer.byteLength(JSON.stringify(snap.entries), "utf8")).toBeLessThanOrEqual(MAX_SNAPSHOT_BYTES);

    // Partial line without trailing newline is buffered until completed
    const splitLine = JSON.stringify({
      timestamp: 1_700_000_100_000,
      type: "event_msg",
      payload: { type: "user_message", message: "Partial line completed" },
    });
    const midpoint = Math.floor(splitLine.length / 2);
    fs.appendFileSync(filePath, splitLine.slice(0, midpoint));
    expect(reader.pollNewEvents()).toEqual([]);

    fs.appendFileSync(filePath, splitLine.slice(midpoint) + "\n");
    const completedEvents = reader.pollNewEvents();
    expect(completedEvents).toHaveLength(1);
    expect(completedEvents[0]!.type).toBe("message_end");
    expect((completedEvents[0]!.message as any).content[0].text).toBe("Partial line completed");

    // File truncation/reset clears prior state and replays new file cleanly
    fs.writeFileSync(
      filePath,
      jsonl([
        {
          timestamp: "2026-04-02T09:00:00Z",
          type: "turn_context",
          payload: { model: "gpt-5.3-codex" },
        },
        {
          timestamp: "2026-04-02T09:00:01Z",
          type: "event_msg",
          payload: { type: "user_message", message: "Fresh session after truncation" },
        },
      ]),
    );

    const resetSnap = reader.readSnapshot();
    expect(resetSnap.truncated).toBe(false);
    expect(resetSnap.entries).toHaveLength(1);
    expect((resetSnap.entries[0]!.msg as any).content[0].text).toBe("Fresh session after truncation");
    expect(reader.getLastModel()).toBe("gpt-5.3-codex");
    expect(reader.getSessionTopic()).toBe("Fresh session after truncation");
    expect(reader.getContextUsage()).toBeNull();
  });

  it("extracts local Markdown image candidates and attaches uploaded image_ref blocks", () => {
    const filePath = makeTranscriptPath("media.jsonl");
    const cwdDir = path.dirname(filePath);
    const candidates: Array<{ eid: string; filePath: string }> = [];
    fs.writeFileSync(
      filePath,
      jsonl([
        {
          timestamp: "2026-04-02T10:00:00Z",
          type: "event_msg",
          payload: { type: "agent_message", message: "Here is the plot:\n![plot](./chart.png)" },
        },
      ]),
    );

    const reader = new CodexTranscriptReader(filePath, () => false, {
      cwd: () => cwdDir,
      onMediaCandidate: (eid, fp) => candidates.push({ eid, filePath: fp }),
    });
    reader.readSnapshot();

    expect(candidates).toEqual([{ eid: "codex:o0", filePath: path.resolve(cwdDir, "chart.png") }]);
    const mediaEv = reader.attachUploadedMedia("codex:o0", path.resolve(cwdDir, "chart.png"), {
      type: "image_ref",
      blobId: "blob_codex_1",
      mimeType: "image/png",
      bytes: 256,
      filename: "chart.png",
    });
    expect(mediaEv).toMatchObject({ type: "message_end" });
    expect(((mediaEv as any).message.content as any[]).some((b) => b.type === "image_ref" && b.blobId === "blob_codex_1")).toBe(true);
  });

  it("parses structured JSON exit_code and anchored exit headers without false positives on exit-0 stdout or misses on negative exit codes", () => {
    const filePath = makeTranscriptPath("exit-codes.jsonl");
    fs.writeFileSync(
      filePath,
      jsonl([
        // Exit 0 command whose stdout contains "exit code: 1" and "Process exited with code 2"
        {
          timestamp: 1_700_000_000_000,
          type: "response_item",
          payload: { type: "function_call", call_id: "ok_plain", name: "exec_command", arguments: '{"cmd":"grep exit"}' },
        },
        {
          timestamp: 1_700_000_000_100,
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "ok_plain",
            output: "Process exited with code 0\nOutput:\nsome log line with exit code: 1\nProcess exited with code 2",
          },
        },
        // Exit 0 structured JSON whose output string contains exit code: 1
        {
          timestamp: 1_700_000_000_200,
          type: "response_item",
          payload: { type: "function_call", call_id: "ok_json", name: "exec_command", arguments: '{"cmd":"echo"}' },
        },
        {
          timestamp: 1_700_000_000_300,
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "ok_json",
            output: JSON.stringify({ output: "exit code: 1\nProcess exited with code 1", metadata: { exit_code: 0 } }),
          },
        },
        // Plain output without exit header mentioning exit code: 1 inline
        {
          timestamp: 1_700_000_000_400,
          type: "response_item",
          payload: { type: "function_call", call_id: "ok_inline", name: "exec_command", arguments: '{"cmd":"cat log"}' },
        },
        {
          timestamp: 1_700_000_000_500,
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "ok_inline",
            output: "test fixture asserts exit code: 1 on invalid input",
          },
        },
        // Negative exit code in anchored plain-text header (-15)
        {
          timestamp: 1_700_000_000_600,
          type: "response_item",
          payload: { type: "function_call", call_id: "err_neg_hdr", name: "exec_command", arguments: '{"cmd":"sleep 99"}' },
        },
        {
          timestamp: 1_700_000_000_700,
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "err_neg_hdr",
            output: "Process exited with code -15\nOutput:\nTerminated",
          },
        },
        // Negative exit code in structured JSON metadata (-1)
        {
          timestamp: 1_700_000_000_800,
          type: "response_item",
          payload: { type: "custom_tool_call", call_id: "err_neg_json", name: "apply_patch", input: "*** Begin Patch\n*** End Patch" },
        },
        {
          timestamp: 1_700_000_000_900,
          type: "response_item",
          payload: {
            type: "custom_tool_call_output",
            call_id: "err_neg_json",
            output: JSON.stringify({ output: "killed", metadata: { exit_code: -1 } }),
          },
        },
        // Anchored "Exit code: -9" header
        {
          timestamp: 1_700_000_001_000,
          type: "response_item",
          payload: { type: "function_call", call_id: "err_exit_colon", name: "exec_command", arguments: '{"cmd":"kill -9 $$"}' },
        },
        {
          timestamp: 1_700_000_001_100,
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "err_exit_colon",
            output: "Exit code: -9\nWall time: 0.1s\nOutput:\nKilled",
          },
        },
      ]),
    );

    const reader = new CodexTranscriptReader(filePath);
    const ends = reader.pollNewEvents().filter((e) => e.type === "tool_execution_end");
    expect(ends.map((e) => ({ id: e.toolCallId, isError: e.isError }))).toEqual([
      { id: "ok_plain", isError: false },
      { id: "ok_json", isError: false },
      { id: "ok_inline", isError: false },
      { id: "err_neg_hdr", isError: true },
      { id: "err_neg_json", isError: true },
      { id: "err_exit_colon", isError: true },
    ]);
  });
});
