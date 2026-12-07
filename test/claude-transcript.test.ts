import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_SNAPSHOT_BYTES, SNAPSHOT_LIMIT } from "../src/extension/snapshot.ts";
import { ClaudeTranscriptReader } from "../src/host/claude-transcript.ts";

const tmpDirs: string[] = [];

function makeTempTranscript(name = "session.jsonl"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-claude-transcript-"));
  tmpDirs.push(dir);
  return path.join(dir, name);
}

function writeJsonl(filePath: string, rows: unknown[]): void {
  fs.writeFileSync(filePath, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
}

function appendJsonl(filePath: string, rows: unknown[]): void {
  fs.appendFileSync(filePath, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("ClaudeTranscriptReader", () => {
  it("builds initial snapshot and incrementally polls user, assistant, normalized tools, and tool_results", () => {
    const tPath = makeTempTranscript();
    const baseTs = "2026-12-06T10:00:00.000Z";

    fs.writeFileSync(
      tPath,
      [
        "not valid json at all",
        JSON.stringify({ type: "queue-operation", uuid: "skip-1", timestamp: baseTs }),
        JSON.stringify({ type: "last-prompt", uuid: "skip-2", timestamp: baseTs }),
        JSON.stringify({ type: "attachment", uuid: "skip-3", timestamp: baseTs }),
        JSON.stringify({ type: "atis-latch", uuid: "skip-4", timestamp: baseTs }),
        JSON.stringify({ type: "progress", uuid: "skip-5", timestamp: baseTs }),
        JSON.stringify({ type: "system", uuid: "skip-6", timestamp: baseTs }),
        JSON.stringify({ type: "file-history-snapshot", uuid: "skip-7", timestamp: baseTs }),
        JSON.stringify({
          type: "user",
          uuid: "skip-meta",
          isMeta: true,
          timestamp: baseTs,
          message: { role: "user", content: "Hidden meta prompt" },
        }),
        JSON.stringify({
          type: "user",
          uuid: "skip-cmd",
          timestamp: baseTs,
          message: {
            role: "user",
            content: "<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>",
          },
        }),
        JSON.stringify({
          type: "user",
          uuid: "skip-stdout",
          timestamp: baseTs,
          message: { role: "user", content: "<local-command-stdout>  </local-command-stdout>" },
        }),
        JSON.stringify({
          type: "user",
          uuid: "u-1",
          timestamp: baseTs,
          message: { role: "user", content: "Refactor authentication middleware" },
        }),
        // Duplicate uuid must be ignored
        JSON.stringify({
          type: "user",
          uuid: "u-1",
          timestamp: baseTs,
          message: { role: "user", content: "Duplicate prompt" },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "a-1",
          timestamp: baseTs,
          message: {
            role: "assistant",
            model: "claude-sonnet-4-6",
            usage: {
              input_tokens: 1000,
              cache_creation_input_tokens: 200,
              cache_read_input_tokens: 300,
              output_tokens: 500,
            },
            content: [
              { type: "thinking", thinking: "Inspecting auth files first." },
              { type: "text", text: "Let me check the middleware." },
              { type: "tool_use", id: "toolu_read", name: "Read", input: { file_path: "/repo/src/auth.ts", offset: 10, limit: 50 } },
              {
                type: "tool_use",
                id: "toolu_edit",
                name: "Edit",
                input: { file_path: "/repo/src/auth.ts", old_string: "old()", new_string: "new()" },
              },
              {
                type: "tool_use",
                id: "toolu_multi",
                name: "MultiEdit",
                input: {
                  file_path: "/repo/src/auth.ts",
                  edits: [
                    { old_string: "a", new_string: "b" },
                    { old_string: "c", new_string: "d" },
                  ],
                },
              },
              { type: "tool_use", id: "toolu_write", name: "Write", input: { file_path: "/repo/src/new.ts", content: "export {}" } },
              { type: "tool_use", id: "toolu_bash", name: "Bash", input: { command: "npm test", description: "Run test suite" } },
              { type: "tool_use", id: "toolu_grep", name: "Grep", input: { pattern: "verifyToken", path: "/repo/src" } },
              { type: "tool_use", id: "toolu_glob", name: "Glob", input: { pattern: "**/*.ts", path: "/repo/src" } },
              { type: "tool_use", id: "toolu_custom", name: "WebFetch", input: { url: "https://example.com" } },
            ],
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const reader = new ClaudeTranscriptReader(tPath);
    const snap = reader.readSnapshot();

    expect(snap.truncated).toBe(false);
    expect(snap.entries).toHaveLength(2);
    expect(reader.byteOffset).toBeGreaterThan(0);

    // Monotonic timestamps even when entries share the exact same ISO timestamp
    expect(snap.entries[0]!.at).toBe(Date.parse(baseTs));
    expect(snap.entries[1]!.at).toBe(Date.parse(baseTs) + 1);

    // User entry
    expect(snap.entries[0]!.kind).toBe("user");
    expect((snap.entries[0]!.msg as any).content).toEqual([
      { type: "text", text: "Refactor authentication middleware" },
    ]);

    // Assistant entry with thinking, text, and normalized toolCall blocks
    expect(snap.entries[1]!.kind).toBe("assistant");
    const assistantMsg = snap.entries[1]!.msg as any;
    expect(assistantMsg.usage).toEqual({
      input: 1000,
      output: 500,
      cacheRead: 300,
      cacheWrite: 200,
      totalTokens: 2000,
      contextWindow: 200_000,
      contextPercent: 1,
    });
    expect(assistantMsg.content).toEqual([
      { type: "thinking", thinking: "Inspecting auth files first." },
      { type: "text", text: "Let me check the middleware." },
      { type: "toolCall", id: "toolu_read", name: "read", arguments: { path: "/repo/src/auth.ts", offset: 10, limit: 50 } },
      { type: "toolCall", id: "toolu_edit", name: "edit", arguments: { path: "/repo/src/auth.ts", oldText: "old()", newText: "new()" } },
      {
        type: "toolCall",
        id: "toolu_multi",
        name: "edit",
        arguments: {
          path: "/repo/src/auth.ts",
          oldText: "a",
          newText: "b",
          edits: [
            { oldText: "a", newText: "b" },
            { oldText: "c", newText: "d" },
          ],
        },
      },
      { type: "toolCall", id: "toolu_write", name: "write", arguments: { path: "/repo/src/new.ts" } },
      { type: "toolCall", id: "toolu_bash", name: "bash", arguments: { command: "npm test", toolSummary: "Run test suite" } },
      { type: "toolCall", id: "toolu_grep", name: "grep", arguments: { pattern: "verifyToken", path: "/repo/src" } },
      { type: "toolCall", id: "toolu_glob", name: "find", arguments: { pattern: "**/*.ts", path: "/repo/src" } },
      { type: "toolCall", id: "toolu_custom", name: "WebFetch", arguments: { url: "https://example.com" } },
    ]);

    // Live events emitted during initial poll
    const startEvents = snap.events.filter((e) => e.type === "tool_execution_start");
    expect(startEvents).toHaveLength(8);
    expect(startEvents[0]).toEqual({
      type: "tool_execution_start",
      toolCallId: "toolu_read",
      toolName: "read",
      args: { path: "/repo/src/auth.ts", offset: 10, limit: 50 },
    });

    // Polling again with no new data produces no duplicate events
    expect(reader.pollNewEvents()).toEqual([]);

    // Incrementally append tool_results (both string and array content) + a user text block in the same message
    appendJsonl(tPath, [
      {
        type: "user",
        uuid: "u-2",
        timestamp: "2026-12-06T10:00:05.000Z",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "toolu_read", content: "export function verifyToken() {}" },
            {
              type: "tool_result",
              tool_use_id: "toolu_bash",
              is_error: true,
              content: [{ type: "text", text: "FAIL test/auth.test.ts" }, { type: "text", text: "Exit code 1" }],
            },
            { type: "text", text: "Please fix that failing test too" },
          ],
        },
      },
    ]);

    const newEvents = reader.pollNewEvents();
    expect(newEvents).toHaveLength(3);
    expect(newEvents[0]).toMatchObject({
      type: "tool_execution_end",
      toolCallId: "toolu_read",
      toolName: "read",
      isError: false,
      result: { content: [{ type: "text", text: "export function verifyToken() {}" }] },
    });
    expect(typeof newEvents[0]!.durationMs).toBe("number");
    expect(newEvents[1]).toMatchObject({
      type: "tool_execution_end",
      toolCallId: "toolu_bash",
      toolName: "bash",
      isError: true,
      result: { content: [{ type: "text", text: "FAIL test/auth.test.ts\nExit code 1" }] },
    });
    expect(newEvents[2]).toMatchObject({
      type: "message_end",
      message: {
        role: "user",
        content: [{ type: "text", text: "Please fix that failing test too" }],
      },
    });

    const snap2 = reader.readSnapshot();
    expect(snap2.entries).toHaveLength(5);
    expect(snap2.entries[2]!.kind).toBe("tool_result");
    expect(snap2.entries[3]!.kind).toBe("tool_result");
    expect(snap2.entries[4]!.kind).toBe("user");
  });

  it("tracks Agent and Task subagent lifecycles (running -> completed / error) and enforces 100-item cap", () => {
    const tPath = makeTempTranscript();
    writeJsonl(tPath, [
      {
        type: "assistant",
        uuid: "a-sub-1",
        timestamp: "2026-12-06T11:00:00.000Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "sub_agent_1",
              name: "Agent",
              input: {
                subagent_type: "Explore",
                description: "Scan router modules",
                prompt: "Find all HTTP route registrations.",
              },
            },
            {
              type: "tool_use",
              id: "sub_task_2",
              name: "Task",
              input: {
                subagent_type: "code-reviewer",
                description: "Audit auth checks",
                prompt: "Review token validation.",
              },
            },
          ],
        },
      },
    ]);

    const reader = new ClaudeTranscriptReader(tPath);
    const events1 = reader.pollNewEvents();

    expect(reader.hasRunningSubagents()).toBe(true);
    expect(reader.hasRunningBackgroundTasks()).toBe(false);
    expect(reader.hasRunningWork()).toBe(true);
    expect(reader.getRunningBackgroundUpdates()).toEqual([]);

    const subEvents1 = events1.filter((e) => e.type === "subagent_update");
    expect(subEvents1).toHaveLength(2);
    expect(subEvents1[0]).toMatchObject({
      type: "subagent_update",
      taskId: "sub_agent_1",
      agent: "Explore",
      label: "Scan router modules",
      status: "running",
    });
    expect(subEvents1[1]).toMatchObject({
      type: "subagent_update",
      taskId: "sub_task_2",
      agent: "code-reviewer",
      label: "Audit auth checks",
      status: "running",
    });

    // Complete first subagent and fail second subagent
    appendJsonl(tPath, [
      {
        type: "user",
        uuid: "u-sub-res",
        timestamp: "2026-12-06T11:00:10.000Z",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "sub_agent_1", content: "Found 4 route files." },
            { type: "tool_result", tool_use_id: "sub_task_2", is_error: true, content: "Timeout reached" },
          ],
        },
      },
    ]);

    const events2 = reader.pollNewEvents();
    const subEvents2 = events2.filter((e) => e.type === "subagent_update");
    expect(subEvents2).toHaveLength(2);
    expect(subEvents2[0]).toMatchObject({
      type: "subagent_update",
      taskId: "sub_agent_1",
      status: "completed",
      result: "Found 4 route files.",
    });
    expect(subEvents2[0]!.durationMs).toBeGreaterThanOrEqual(10_000);
    expect(subEvents2[1]).toMatchObject({
      type: "subagent_update",
      taskId: "sub_task_2",
      status: "error",
      error: "Timeout reached",
    });

    expect(reader.hasRunningSubagents()).toBe(false);
    expect(reader.hasRunningWork()).toBe(false);
    expect(reader.getSubagents()).toHaveLength(2);

    // Cap at 100 subagents, evicting oldest finished first while keeping running subagents
    const manyRows: unknown[] = [
      {
        type: "assistant",
        uuid: "a-running-keep",
        timestamp: "2026-12-06T11:01:00.000Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "sub_running_keep",
              name: "Agent",
              input: { subagent_type: "worker", description: "Long running worker", prompt: "Keep running" },
            },
          ],
        },
      },
    ];
    for (let i = 0; i < 105; i++) {
      manyRows.push({
        type: "assistant",
        uuid: `a-cap-${i}`,
        timestamp: 1_765_000_000_000 + i * 10,
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: `sub_cap_${i}`,
              name: "Task",
              input: { subagent_type: "worker", description: `Batch ${i}`, prompt: "Do work" },
            },
          ],
        },
      });
      manyRows.push({
        type: "user",
        uuid: `u-cap-${i}`,
        timestamp: 1_765_000_000_005 + i * 10,
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: `sub_cap_${i}`, content: "done" }],
        },
      });
    }
    appendJsonl(tPath, manyRows);
    reader.pollNewEvents();

    const subs = reader.getSubagents();
    expect(subs).toHaveLength(100);
    expect(subs.some((s) => s.taskId === "sub_running_keep" && s.status === "running")).toBe(true);
    expect(subs.some((s) => s.taskId === "sub_agent_1")).toBe(false);
  });

  it("tracks model (ignoring <synthetic>), 200k vs 1M context windows, session topic, active task, and last activity", () => {
    const missingPath = makeTempTranscript("missing.jsonl");
    const missingReader = new ClaudeTranscriptReader(missingPath);
    expect(missingReader.getLastActivityAt()).toBeNull();
    expect(missingReader.getLastModel()).toBeNull();
    expect(missingReader.getContextUsage()).toBeNull();
    expect(missingReader.getSessionTopic()).toBeNull();
    expect(missingReader.getActiveTask()).toBeNull();

    const tPath = makeTempTranscript();
    writeJsonl(tPath, [
      {
        type: "user",
        uuid: "u-triv-1",
        timestamp: "2026-12-06T12:00:00.000Z",
        message: { role: "user", content: "ok" },
      },
      {
        type: "user",
        uuid: "u-triv-2",
        timestamp: "2026-12-06T12:00:01.000Z",
        message: { role: "user", content: "yes, go ahead" },
      },
      {
        type: "user",
        uuid: "u-real-topic",
        timestamp: "2026-12-06T12:00:02.000Z",
        message: { role: "user", content: "Implement Claude transcript reader" },
      },
      {
        type: "user",
        uuid: "u-later-topic",
        timestamp: "2026-12-06T12:00:03.000Z",
        message: { role: "user", content: "This later prompt should not overwrite topic" },
      },
      {
        type: "assistant",
        uuid: "a-synth",
        timestamp: "2026-12-06T12:00:04.000Z",
        message: {
          role: "assistant",
          model: "<SYNTHETIC>",
          usage: { input_tokens: 50_000, output_tokens: 10_000 },
          content: [{ type: "text", text: "Synthetic notice" }],
        },
      },
    ]);

    const reader = new ClaudeTranscriptReader(tPath);
    reader.pollNewEvents();

    expect(reader.getSessionTopic()).toBe("Implement Claude transcript reader");
    expect(reader.getLastModel()).toBeNull();
    expect(reader.getContextUsage()).toEqual({ tokens: 60_000, contextWindow: 200_000, percent: 30 });
    expect(reader.getLastActivityAt()).toBe(Date.parse("2026-12-06T12:00:04.000Z"));

    // Real 200k model + pending tool
    appendJsonl(tPath, [
      {
        type: "assistant",
        uuid: "a-200k",
        timestamp: "2026-12-06T12:00:10.000Z",
        message: {
          role: "assistant",
          model: "claude-opus-4-6",
          usage: { input_tokens: 40_000, cache_read_input_tokens: 50_000, output_tokens: 10_000 },
          content: [
            { type: "tool_use", id: "toolu_active", name: "Read", input: { file_path: "/repo/src/index.ts" } },
          ],
        },
      },
    ]);
    reader.pollNewEvents();

    expect(reader.getLastModel()).toBe("claude-opus-4-6");
    expect(reader.getContextUsage()).toEqual({ tokens: 100_000, contextWindow: 200_000, percent: 50 });
    expect(reader.getActiveTask()).toBe("Read: index.ts");

    // Resolve tool -> active task clears
    appendJsonl(tPath, [
      {
        type: "user",
        uuid: "u-res-active",
        timestamp: "2026-12-06T12:00:11.000Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_active", content: "console.log(1)" }],
        },
      },
    ]);
    reader.pollNewEvents();
    expect(reader.getActiveTask()).toBeNull();

    // Switch to 1M context window model
    appendJsonl(tPath, [
      {
        type: "assistant",
        uuid: "a-1m",
        timestamp: "2026-12-06T12:00:12.000Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-6[1m]",
          usage: { input_tokens: 200_000, cache_creation_input_tokens: 40_000, output_tokens: 10_000 },
          content: [{ type: "text", text: "Using 1M window" }],
        },
      },
    ]);
    reader.pollNewEvents();

    expect(reader.getLastModel()).toBe("claude-sonnet-4-6[1m]");
    expect(reader.getContextUsage()).toEqual({ tokens: 250_000, contextWindow: 1_000_000, percent: 25 });
  });

  it("masks user/assistant content, tool args/results, active task, session topic, and subagent fields when redactContent is enabled", () => {
    const tPath = makeTempTranscript();
    writeJsonl(tPath, [
      {
        type: "user",
        uuid: "u-sec",
        timestamp: "2026-12-06T13:00:00.000Z",
        message: { role: "user", content: "Top secret credentials check" },
      },
      {
        type: "assistant",
        uuid: "a-sec-text",
        timestamp: "2026-12-06T13:00:01.000Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [
            { type: "thinking", thinking: "Private reasoning about token" },
            { type: "text", text: "Private response body" },
          ],
        },
      },
      {
        type: "assistant",
        uuid: "a-sec-tools",
        timestamp: "2026-12-06T13:00:02.000Z",
        message: {
          role: "assistant",
          content: [
            { type: "tool_use", id: "t_bash", name: "Bash", input: { command: "cat ~/.ssh/id_rsa", description: "Read key" } },
            {
              type: "tool_use",
              id: "t_sub_ok",
              name: "Agent",
              input: { subagent_type: "auditor", description: "Secret audit", prompt: "Inspect secret file" },
            },
            {
              type: "tool_use",
              id: "t_sub_err",
              name: "Task",
              input: { subagent_type: "auditor", description: "Failing secret audit", prompt: "Fail on secret" },
            },
          ],
        },
      },
    ]);

    const reader = new ClaudeTranscriptReader(tPath, () => true);
    const snap1 = reader.readSnapshot();

    expect(reader.getSessionTopic()).toBeNull();
    expect(reader.getActiveTask()).toBeNull();
    expect(snap1.entries).toHaveLength(3);
    expect(snap1.events.filter((e) => e.type === "message_end")).toHaveLength(0);

    const startEvents = snap1.events.filter((e) => e.type === "tool_execution_start");
    expect(startEvents).toHaveLength(3);
    for (const ev of startEvents) {
      expect(ev.args).toBeUndefined();
    }

    appendJsonl(tPath, [
      {
        type: "user",
        uuid: "u-sec-res",
        timestamp: "2026-12-06T13:00:05.000Z",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "t_bash", content: "PRIVATE KEY DATA" },
            { type: "tool_result", tool_use_id: "t_sub_ok", content: "Sensitive subagent result" },
            { type: "tool_result", tool_use_id: "t_sub_err", is_error: true, content: "Sensitive subagent error" },
          ],
        },
      },
    ]);

    const events2 = reader.pollNewEvents();
    const endEvents = events2.filter((e) => e.type === "tool_execution_end");
    expect(endEvents).toHaveLength(3);
    for (const ev of endEvents) {
      expect(ev.result).toBeUndefined();
    }

    const subs = reader.getSubagents();
    expect(subs).toHaveLength(2);
    expect(subs[0]!.label).toBe("[redacted]");
    expect(subs[0]!.status).toBe("completed");
    expect(subs[0]!.result).toBeUndefined();
    expect(subs[1]!.label).toBe("[redacted]");
    expect(subs[1]!.status).toBe("error");
    expect(subs[1]!.error).toBeUndefined();

    // Ensure no secret string leaked anywhere in snapshot entries, events, or subagents
    const fullSerialized = JSON.stringify({
      entries: reader.readSnapshot().entries,
      events1: snap1.events,
      events2,
      subs,
    });
    for (const secret of [
      "Top secret",
      "Private reasoning",
      "Private response",
      "id_rsa",
      "Read key",
      "Secret audit",
      "PRIVATE KEY DATA",
      "Sensitive subagent",
    ]) {
      expect(fullSerialized).not.toContain(secret);
    }
  });

  it("enforces snapshot count/byte limits and handles file truncation/reset cleanly", () => {
    // 1. Entry count truncation (SNAPSHOT_LIMIT)
    const countPath = makeTempTranscript("count.jsonl");
    const countRows: unknown[] = [];
    for (let i = 0; i < SNAPSHOT_LIMIT + 35; i++) {
      countRows.push({
        type: "user",
        uuid: `u-cnt-${i}`,
        timestamp: 1_765_000_000_000 + i * 10,
        message: { role: "user", content: `Prompt number ${i}` },
      });
    }
    writeJsonl(countPath, countRows);

    const countReader = new ClaudeTranscriptReader(countPath);
    const countSnap = countReader.readSnapshot();
    expect(countSnap.truncated).toBe(true);
    expect(countSnap.entries).toHaveLength(SNAPSHOT_LIMIT);
    expect((countSnap.entries[countSnap.entries.length - 1]!.msg as any).content[0].text).toBe(
      `Prompt number ${SNAPSHOT_LIMIT + 34}`,
    );

    // 2. Byte budget truncation (MAX_SNAPSHOT_BYTES)
    const bytesPath = makeTempTranscript("bytes.jsonl");
    const bigText = "X".repeat(12_000);
    const byteRows: unknown[] = [];
    for (let i = 0; i < 30; i++) {
      byteRows.push({
        type: "assistant",
        uuid: `a-big-${i}`,
        timestamp: 1_765_000_100_000 + i * 10,
        message: { role: "assistant", content: [{ type: "text", text: `${i}:${bigText}` }] },
      });
    }
    writeJsonl(bytesPath, byteRows);

    const byteReader = new ClaudeTranscriptReader(bytesPath);
    const byteSnap = byteReader.readSnapshot();
    expect(byteSnap.truncated).toBe(true);
    expect(byteSnap.entries.length).toBeGreaterThan(0);
    expect(byteSnap.entries.length).toBeLessThan(30);
    expect(Buffer.byteLength(JSON.stringify(byteSnap.entries), "utf8")).toBeLessThanOrEqual(MAX_SNAPSHOT_BYTES);

    // 3. File truncation / reset clears state cleanly
    const resetPath = makeTempTranscript("reset.jsonl");
    writeJsonl(resetPath, [
      {
        type: "user",
        uuid: "u-old-1",
        timestamp: "2026-12-06T14:00:00.000Z",
        message: { role: "user", content: "Old session topic with lots of padding " + "A".repeat(400) },
      },
      {
        type: "assistant",
        uuid: "a-old-1",
        timestamp: "2026-12-06T14:00:01.000Z",
        message: {
          role: "assistant",
          model: "claude-opus-4-6",
          usage: { input_tokens: 10_000, output_tokens: 1_000 },
          content: [
            {
              type: "tool_use",
              id: "old_sub",
              name: "Agent",
              input: { subagent_type: "worker", description: "Old worker", prompt: "Old prompt" },
            },
          ],
        },
      },
    ]);

    const resetReader = new ClaudeTranscriptReader(resetPath);
    resetReader.readSnapshot();
    expect(resetReader.getLastModel()).toBe("claude-opus-4-6");
    expect(resetReader.hasRunningSubagents()).toBe(true);
    expect(resetReader.getActiveTask()).toBe("Subagent: Old worker");

    // Truncate file to a shorter fresh session
    writeJsonl(resetPath, [
      {
        type: "user",
        uuid: "u-fresh-1",
        timestamp: "2026-12-06T15:00:00.000Z",
        message: { role: "user", content: "Fresh session start" },
      },
    ]);

    const freshSnap = resetReader.readSnapshot();
    expect(freshSnap.entries).toHaveLength(1);
    expect((freshSnap.entries[0]!.msg as any).content[0].text).toBe("Fresh session start");
    expect(resetReader.getSessionTopic()).toBe("Fresh session start");
    expect(resetReader.getLastModel()).toBeNull();
    expect(resetReader.getContextUsage()).toBeNull();
    expect(resetReader.getSubagents()).toEqual([]);
    expect(resetReader.hasRunningSubagents()).toBe(false);
    expect(resetReader.getActiveTask()).toBeNull();
  });

  it("settles orphaned synchronous subagents on next user prompt while preserving run_in_background subagents and supports inline media", () => {
    const tPath = makeTempTranscript("orphan-media.jsonl");
    const cwdDir = path.dirname(tPath);
    const candidates: Array<{ eid: string; filePath: string }> = [];
    writeJsonl(tPath, [
      {
        type: "assistant",
        uuid: "a-sub-1",
        timestamp: "2026-12-06T16:00:00.000Z",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "Generated diagram:\n![arch](./diagram.png)" },
            {
              type: "tool_use",
              id: "sub_sync_orphan",
              name: "Agent",
              input: { subagent_type: "worker", description: "Sync worker", prompt: "Do sync" },
            },
            {
              type: "tool_use",
              id: "sub_bg_keep",
              name: "Agent",
              input: {
                subagent_type: "worker",
                description: "Bg worker",
                prompt: "Do bg",
                run_in_background: true,
              },
            },
          ],
        },
      },
    ]);

    const reader = new ClaudeTranscriptReader(tPath, () => false, {
      cwd: () => cwdDir,
      onMediaCandidate: (eid, filePath) => candidates.push({ eid, filePath }),
    });
    reader.readSnapshot();

    expect(candidates).toEqual([{ eid: "claude:a-sub-1", filePath: path.resolve(cwdDir, "diagram.png") }]);
    const mediaEv = reader.attachUploadedMedia("claude:a-sub-1", path.resolve(cwdDir, "diagram.png"), {
      type: "image_ref",
      blobId: "blob_claude_1",
      mimeType: "image/png",
      bytes: 120,
      filename: "diagram.png",
    });
    expect(mediaEv).toMatchObject({ type: "message_end" });
    expect(((mediaEv as any).message.content as any[]).some((b) => b.type === "image_ref" && b.blobId === "blob_claude_1")).toBe(true);

    // User sends a new conversational prompt (after aborting sync subagent without tool_result)
    appendJsonl(tPath, [
      {
        type: "user",
        uuid: "u-next-1",
        timestamp: "2026-12-06T16:00:10.000Z",
        message: { role: "user", content: "Never mind, try another approach" },
      },
    ]);
    const events = reader.pollNewEvents();
    const byId = new Map(reader.getSubagents().map((s) => [s.taskId, s]));
    expect(byId.get("sub_sync_orphan")).toMatchObject({ status: "stopped" });
    expect(byId.get("sub_bg_keep")).toMatchObject({ status: "running" });
    expect(events.some((e) => e.type === "subagent_update" && e.taskId === "sub_sync_orphan" && e.status === "stopped")).toBe(true);
  });

  it("processes tool_result blocks before companion text without evicting sibling pending tools or stopping running subagents", () => {
    const tPath = makeTempTranscript("mixed-user-blocks.jsonl");
    writeJsonl(tPath, [
      {
        type: "assistant",
        uuid: "a-par-1",
        timestamp: "2026-12-06T17:00:00.000Z",
        message: {
          role: "assistant",
          content: [
            { type: "tool_use", id: "tool_bash_1", name: "Bash", input: { command: "npm run lint" } },
            {
              type: "tool_use",
              id: "sub_sync_1",
              name: "Agent",
              input: { subagent_type: "worker", description: "Check routes", prompt: "Inspect routes" },
            },
            {
              type: "tool_use",
              id: "sub_sync_2",
              name: "Agent",
              input: { subagent_type: "worker", description: "Check auth", prompt: "Inspect auth" },
            },
          ],
        },
      },
      // User entry where companion text precedes tool_result blocks AND sub_sync_2 is still pending
      {
        type: "user",
        uuid: "u-mixed-1",
        timestamp: "2026-12-06T17:00:05.000Z",
        message: {
          role: "user",
          content: [
            { type: "text", text: "Also double-check edge cases once done" },
            { type: "tool_result", tool_use_id: "tool_bash_1", content: "Lint passed" },
            { type: "tool_result", tool_use_id: "sub_sync_1", content: "Routes verified" },
          ],
        },
      },
    ]);

    const reader = new ClaudeTranscriptReader(tPath);
    const snap = reader.readSnapshot();

    const bashEnd = snap.events.find((e) => e.type === "tool_execution_end" && e.toolCallId === "tool_bash_1");
    expect(bashEnd).toMatchObject({
      type: "tool_execution_end",
      toolCallId: "tool_bash_1",
      toolName: "bash",
      isError: false,
    });
    expect(typeof bashEnd?.durationMs).toBe("number");

    const byId = new Map(reader.getSubagents().map((s) => [s.taskId, s]));
    expect(byId.get("sub_sync_1")).toMatchObject({ status: "completed", result: "Routes verified" });
    // Sibling subagent whose tool_result has not arrived yet must remain running
    expect(byId.get("sub_sync_2")).toMatchObject({ status: "running" });
    expect(reader.hasRunningSubagents()).toBe(true);
    expect(reader.getActiveTask()).toBe("Subagent: Check auth");

    // Subsequent tool_result for sibling sub_sync_2 completes cleanly
    appendJsonl(tPath, [
      {
        type: "user",
        uuid: "u-mixed-2",
        timestamp: "2026-12-06T17:00:08.000Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "sub_sync_2", content: "Auth verified" }],
        },
      },
    ]);
    const events2 = reader.pollNewEvents();
    expect(events2.some((e) => e.type === "subagent_update" && e.taskId === "sub_sync_2" && e.status === "completed")).toBe(true);
    expect(reader.hasRunningSubagents()).toBe(false);
    expect(reader.getActiveTask()).toBeNull();

    // Pure array-text user entry (no tool_result) still settles orphaned sync subagents
    appendJsonl(tPath, [
      {
        type: "assistant",
        uuid: "a-par-2",
        timestamp: "2026-12-06T17:00:10.000Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "sub_sync_orphan_arr",
              name: "Agent",
              input: { subagent_type: "worker", description: "Orphan array", prompt: "Work" },
            },
          ],
        },
      },
      {
        type: "user",
        uuid: "u-pure-arr",
        timestamp: "2026-12-06T17:00:12.000Z",
        message: {
          role: "user",
          content: [{ type: "text", text: "Cancel that and move on" }],
        },
      },
    ]);
    reader.pollNewEvents();
    const afterPure = new Map(reader.getSubagents().map((s) => [s.taskId, s]));
    expect(afterPure.get("sub_sync_orphan_arr")).toMatchObject({ status: "stopped" });
  });

  it("filters Claude command noise starting with command-message or command-args tags", () => {
    const tPath = makeTempTranscript("cmd-noise.jsonl");
    writeJsonl(tPath, [
      {
        type: "user",
        uuid: "u-noise-msg",
        timestamp: "2026-12-06T18:00:00.000Z",
        message: { role: "user", content: "<command-message>compact</command-message>\n<command-args></command-args>" },
      },
      {
        type: "user",
        uuid: "u-noise-args",
        timestamp: "2026-12-06T18:00:01.000Z",
        message: { role: "user", content: "<command-args>--verbose</command-args>" },
      },
      {
        type: "user",
        uuid: "u-real-prompt",
        timestamp: "2026-12-06T18:00:02.000Z",
        message: { role: "user", content: "Summarize recent changes" },
      },
    ]);

    const reader = new ClaudeTranscriptReader(tPath);
    const snap = reader.readSnapshot();
    expect(snap.entries).toHaveLength(1);
    expect((snap.entries[0]!.msg as any).content).toEqual([{ type: "text", text: "Summarize recent changes" }]);
    expect(reader.getSessionTopic()).toBe("Summarize recent changes");
  });
});
