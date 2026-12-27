import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgyTranscriptReader } from "../src/host/agy-transcript.ts";
import {
  parseAgyScheduleInfo,
  parseAgyUpdateSteps,
  parseOsc94Progress,
} from "../src/host/bridge/agy-normalize.ts";

const tmpDirs: string[] = [];
function makeTmpTranscript(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-agy-p1-"));
  tmpDirs.push(dir);
  const logsDir = path.join(dir, ".gemini", "antigravity-cli", "brain", "conv-p1-1", ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  return path.join(logsDir, "transcript.jsonl");
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("AGY Phase 1 parsers", () => {
  it("parses update_steps stringified JSON into 1-based numeric TodoTask list", () => {
    const tasks = parseAgyUpdateSteps({
      steps: JSON.stringify([
        { title: "Inspect bridge", status: "done" },
        { title: "Implement fix", status: "in_progress" },
        { title: "Optional cleanup", status: "skipped" },
        { title: "Failing step", status: "failed" },
        { title: "Final check", status: "pending" },
      ]),
    });
    expect(tasks).toEqual([
      { id: 1, title: "Inspect bridge", status: "done" },
      { id: 2, title: "Implement fix", status: "in_progress" },
      { id: 3, title: "Optional cleanup", status: "dropped" },
      { id: 4, title: "Failing step", status: "blocked" },
      { id: 5, title: "Final check", status: "pending" },
    ]);
  });

  it("parses schedule timer and cron arguments into compact labels", () => {
    expect(
      parseAgyScheduleInfo({
        DurationSeconds: "30",
        toolSummary: '"Wait for remaining subagents"',
      }),
    ).toEqual({
      label: "Timer 30s: Wait for remaining subagents",
      durationSec: 30,
      isCron: false,
    });

    expect(
      parseAgyScheduleInfo({
        CronExpression: '"*/5 * * * *"',
        Prompt: '"Check CI status"',
      }),
    ).toEqual({
      label: "Cron (*/5 * * * *): Check CI status",
      isCron: true,
    });
  });

  it("parses OSC 9;4 progress sequences and clears on state 0", () => {
    expect(parseOsc94Progress("hello \x1b]9;4;1;42\x07 world")).toBe(42);
    expect(parseOsc94Progress("\x1b]9;4;1;30\x07...\x1b]9;4;1;85\x1b\\")).toBe(85);
    expect(parseOsc94Progress("\x1b]9;4;1;85\x07...\x1b]9;4;0;0\x07")).toBeNull();
    expect(parseOsc94Progress("plain output")).toBeNull();
  });
});

describe("AgyTranscriptReader Phase 1 integration", () => {
  it("emits todo_update from update_steps, error from ERROR_MESSAGE, and schedule activeTask", () => {
    const tPath = makeTmpTranscript();
    const lines = [
      JSON.stringify({
        step_index: 1,
        type: "USER_INPUT",
        created_at: "2026-12-27T14:00:00Z",
        content: "<USER_REQUEST>Run full plan</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-27T14:00:01Z",
        tool_calls: [
          {
            id: "tc-steps",
            name: "update_steps",
            args: {
              steps: JSON.stringify([
                { title: "Step A", status: "done" },
                { title: "Step B", status: "in_progress" },
              ]),
            },
          },
          {
            id: "tc-sched",
            name: "schedule",
            args: {
              DurationSeconds: "120",
              toolSummary: '"Wait for build"',
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 3,
        type: "ERROR_MESSAGE",
        created_at: "2026-12-27T14:00:02Z",
        status: "DONE",
        error: "API error (attempt 1): connection reset by peer",
      }),
    ];
    fs.writeFileSync(tPath, lines.join("\n") + "\n", "utf8");

    const reader = new AgyTranscriptReader(tPath);
    const snap = reader.readSnapshot();

    expect(reader.getTodos()).toEqual([
      { id: 1, title: "Step A", status: "done" },
      { id: 2, title: "Step B", status: "in_progress" },
    ]);
    expect(snap.events.some((e) => e.type === "todo_update")).toBe(true);
    expect(snap.events.some((e) => e.type === "error" && String(e.message).includes("connection reset"))).toBe(true);
    expect(snap.entries.some((e) => e.kind === "custom" && (e.msg as Record<string, unknown>)?.kind === "error")).toBe(true);
    expect(reader.getActiveTask()).toContain("Timer 2m: Wait for build");
  });

  it("redacts todos and ERROR_MESSAGE when redactContent is enabled", () => {
    const tPath = makeTmpTranscript();
    fs.writeFileSync(
      tPath,
      [
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          tool_calls: [
            {
              id: "tc-steps",
              name: "update_steps",
              args: { steps: JSON.stringify([{ title: "Secret task", status: "in_progress" }]) },
            },
          ],
        }),
        JSON.stringify({
          step_index: 2,
          type: "ERROR_MESSAGE",
          error: "Secret token expired",
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const reader = new AgyTranscriptReader(tPath, () => true);
    const snap = reader.readSnapshot();
    expect(reader.getTodos()).toEqual([]);
    const errEv = snap.events.find((e) => e.type === "error");
    expect(errEv?.message).toBe("[redacted]");
  });
});
