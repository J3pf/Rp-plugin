import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { normalizeHostConfig } from "../src/host/config.ts";
import {
  disposeGentleServerHolds,
  handleHostGentleBots,
  handleHostGentleSessions,
  type StdioProcess,
} from "../src/host/gentle-shell-server.ts";
import { HostError } from "../src/host/validate.ts";

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  disposeGentleServerHolds();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createMockStdio(responder: (frame: Record<string, any>, emit: (obj: Record<string, unknown>) => void) => void) {
  const sent: Record<string, any>[] = [];
  let spawnCount = 0;
  let killed = false;
  let killedCount = 0;
  const spawnStdio = (): StdioProcess => {
    spawnCount += 1;
    const proc = new EventEmitter() as StdioProcess;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    proc.stdin = stdin;
    proc.stdout = stdout;
    proc.stderr = stderr;
    let procKilled = false;
    proc.kill = () => {
      if (!procKilled) {
        procKilled = true;
        killed = true;
        killedCount += 1;
      }
      return true;
    };
    let buf = "";
    let helloSeen = false;
    stdin.on("data", (chunk) => {
      buf += String(chunk);
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        nl = buf.indexOf("\n");
        if (!line) continue;
        const frame = JSON.parse(line);
        sent.push(frame);
        if (!helloSeen) {
          if (frame.type !== "hello" || frame.version !== 1) {
            stdout.write(`${JSON.stringify({ type: "refused", message: "a client starts with hello in version 1" })}\n`);
            continue;
          }
          helloSeen = true;
        }
        responder(frame, (obj) => stdout.write(`${JSON.stringify(obj)}\n`));
      }
    });
    return proc;
  };
  return {
    spawnStdio,
    sent,
    wasKilled: () => killed,
    spawnCount: () => spawnCount,
    killedCount: () => killedCount,
  };
}

describe("gentle-shell-server host bridge", () => {
  it("lists hibernated and recently closed sessions with enriched metadata and hello capabilities, and wakes/undoes via attach", async () => {
    const root = makeTmp("rp-gs-root-");
    const cfg = normalizeHostConfig({ roots: [root] });
    const mock = createMockStdio((frame, emit) => {
      emit({
        type: "hello",
        capabilities: { closeUndo: true, closeAsleep: true, holdsAsleep: true, restartIfIdle: true },
      });
      if (frame.type === "list") {
        emit({
          type: "sessions",
          sessions: [
            {
              id: "s1",
              title: "RemotePi",
              cwd: root,
              state: "idle",
              hibernated: true,
              todo: { done: 2, doing: 1, blocked: 0, total: 5, now: "Run tests" },
              question: { id: "q1", method: "ask_user_choice", title: "Ship now?" },
              subagents: {
                shown: [{ id: "sub1", name: "Builder", agent: "build", state: "running", task: "Compile" }],
                more: 1,
              },
            },
            { id: "s2", title: "Closed one", cwd: root, closed: true, failed: "Exited with 1" },
          ],
        });
      } else if (frame.type === "attach") {
        emit({ type: "snapshot", session: frame.session, messages: [], state: "idle", questions: [] });
      }
    });

    const listed = await handleHostGentleSessions(
      { machineId: "m1", action: "list" },
      { cfg, spawnStdio: mock.spawnStdio },
    );
    expect(listed.available).toBe(true);
    expect(listed.ok).toBe(true);
    expect(listed.capabilities).toEqual({
      closeUndo: true,
      closeAsleep: true,
      holdsAsleep: true,
      restartIfIdle: true,
    });
    expect(listed.sessions).toHaveLength(2);
    expect(listed.sessions?.[0]).toMatchObject({
      id: "s1",
      hibernated: true,
      closed: false,
      todo: { done: 2, doing: 1, blocked: 0, total: 5, now: "Run tests" },
      question: { id: "q1", method: "ask_user_choice", title: "Ship now?" },
      subagents: { shown: [{ id: "sub1", name: "Builder", agent: "build", state: "running", task: "Compile" }], more: 1 },
    });
    expect(listed.sessions?.[1]).toMatchObject({ id: "s2", closed: true, failed: "Exited with 1" });
    expect(mock.wasKilled()).toBe(true);

    const woken = await handleHostGentleSessions(
      { machineId: "m1", action: "wake", sessionId: "s1" },
      { cfg, spawnStdio: mock.spawnStdio },
    );
    expect(woken).toMatchObject({ available: true, ok: true, action: "wake", sessionId: "s1" });

    const undone = await handleHostGentleSessions(
      { machineId: "m1", action: "undo", sessionId: "s2" },
      { cfg, spawnStdio: mock.spawnStdio },
    );
    expect(undone).toMatchObject({ available: true, ok: true, action: "undo", sessionId: "s2" });
    expect(mock.sent[mock.sent.length - 1]).toEqual({ type: "attach", session: "s2" });
  });

  it("supports wake-free details (redaction-gated), close_asleep, hold, and server-resolved restart_if_idle", async () => {
    const root = makeTmp("rp-gs-v139-root-");
    const outside = makeTmp("rp-gs-v139-outside-");
    const repo = path.join(root, "repo");
    fs.mkdirSync(repo, { recursive: true });
    const cfg = normalizeHostConfig({ roots: [root] });

    const mock = createMockStdio((frame, emit) => {
      if (frame.type === "request" && frame.command?.type === "get_session_details") {
        emit({
          type: "response",
          id: frame.id,
          success: true,
          data: {
            asked: "Fix the build",
            said: "All tests pass now.",
            todo: { done: 1, doing: 0, blocked: 0, total: 1, now: null },
            subagent: frame.command.subagent ? { id: frame.command.subagent, state: "done" } : undefined,
          },
        });
      } else if (frame.type === "close_asleep") {
        emit({ type: "close_asleep", id: frame.id, seconds: frame.seconds ?? 7200 });
      } else if (frame.type === "hold") {
        emit({ type: "held", session: frame.session });
      } else if (frame.type === "list") {
        emit({
          type: "sessions",
          sessions: [
            { id: "s-idle", title: "Idle", cwd: repo, sessionFile: "/tmp/session-1.jsonl", state: "idle" },
            { id: "s-escape", title: "Escape", cwd: outside, state: "idle" },
          ],
        });
      } else if (frame.type === "restart") {
        emit({ type: "restarted", session: frame.session });
      }
    });

    // Wake-free details (never sends attach; sends hello v1 first)
    const det = await handleHostGentleSessions(
      { machineId: "m1", action: "details", sessionId: "s-idle", subagentId: "sub-9" },
      { cfg, spawnStdio: mock.spawnStdio },
    );
    expect(det.ok).toBe(true);
    expect(det.details).toMatchObject({ asked: "Fix the build", said: "All tests pass now.", subagent: { id: "sub-9" } });
    expect(mock.sent[0]).toEqual({ type: "hello", version: 1 });
    expect(mock.sent[1]).toEqual({ type: "list" });
    expect(mock.sent[2]).toMatchObject({
      type: "request",
      session: "s-idle",
      command: { type: "get_session_details", subagent: "sub-9" },
    });

    // Redact content refuses details without spawning
    const sentBefore = mock.sent.length;
    const redactedDet = await handleHostGentleSessions(
      { machineId: "m1", action: "details", sessionId: "s-idle" },
      { cfg, redactContent: true, spawnStdio: mock.spawnStdio },
    );
    expect(redactedDet.ok).toBe(false);
    expect(mock.sent.length).toBe(sentBefore);

    // get_close_asleep / set_close_asleep + validation
    const gotClose = await handleHostGentleSessions(
      { machineId: "m1", action: "get_close_asleep" },
      { cfg, spawnStdio: mock.spawnStdio },
    );
    expect(gotClose.ok).toBe(true);
    expect(gotClose.closeAsleepSeconds).toBe(7200);

    const setClose = await handleHostGentleSessions(
      { machineId: "m1", action: "set_close_asleep", seconds: 3600 },
      { cfg, spawnStdio: mock.spawnStdio },
    );
    expect(setClose.ok).toBe(true);
    expect(setClose.closeAsleepSeconds).toBe(3600);

    await expect(
      handleHostGentleSessions(
        { machineId: "m1", action: "set_close_asleep", seconds: 604_801 },
        { cfg, spawnStdio: mock.spawnStdio },
      ),
    ).rejects.toThrow(HostError);

    // hold keeps the stdio connection alive across return until released/TTL expires
    const killsBeforeHold = mock.killedCount();
    const held = await handleHostGentleSessions(
      { machineId: "m1", action: "hold", sessionId: "s-idle" },
      { cfg, holdTtlMs: 60_000, spawnStdio: mock.spawnStdio },
    );
    expect(held.ok).toBe(true);
    expect(mock.sent[mock.sent.length - 1]).toEqual({ type: "hold", session: "s-idle" });
    expect(mock.killedCount()).toBe(killsBeforeHold);

    // restart_if_idle releases active hold, ignores client-supplied cwd/resume, and uses ONE stdio session
    const spawnsBeforeRestart = mock.spawnCount();
    const restarted = await handleHostGentleSessions(
      { machineId: "m1", action: "restart_if_idle", sessionId: "s-idle", cwd: outside, resume: "/etc/passwd" },
      { cfg, spawnStdio: mock.spawnStdio },
    );
    expect(restarted.ok).toBe(true);
    expect(mock.spawnCount() - spawnsBeforeRestart).toBe(1);
    expect(mock.killedCount()).toBe(killsBeforeHold + 2); // prior hold + restart session closed
    const restartFrame = mock.sent[mock.sent.length - 1];
    expect(restartFrame).toEqual({
      type: "restart",
      session: "s-idle",
      cwd: fs.realpathSync(repo),
      resume: "/tmp/session-1.jsonl",
      ifIdle: true,
    });

    // Rejects session whose server-side cwd escapes configured roots
    await expect(
      handleHostGentleSessions(
        { machineId: "m1", action: "restart_if_idle", sessionId: "s-escape" },
        { cfg, spawnStdio: mock.spawnStdio },
      ),
    ).rejects.toThrow(HostError);
  });

  it("returns available:false cleanly when gentle-shell-server binary is missing", async () => {
    const root = makeTmp("rp-gs-missing-");
    const cfg = normalizeHostConfig({ roots: [root] });
    const res = await handleHostGentleSessions(
      { machineId: "m1", action: "list" },
      {
        cfg,
        spawnStdio: () => {
          const proc = new EventEmitter() as StdioProcess;
          proc.stdin = new PassThrough();
          proc.stdout = new PassThrough();
          proc.kill = () => true;
          queueMicrotask(() => proc.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" })));
          return proc;
        },
      },
    );
    expect(res.available).toBe(false);
    expect(res.ok).toBe(false);
  });

  it("enforces root confinement on bot_create, validates 16-hex botId, and blocks when redactContent is enabled", async () => {
    const root = makeTmp("rp-gs-bots-root-");
    const outside = makeTmp("rp-gs-bots-outside-");
    const repo = path.join(root, "app");
    fs.mkdirSync(repo, { recursive: true });
    const cfg = normalizeHostConfig({ roots: [root] });

    const mock = createMockStdio((frame, emit) => {
      if (frame.type === "bot_list") {
        emit({
          type: "bots",
          id: frame.id,
          bots: [{ id: "0123456789abcdef", name: "Reviewer", instructions: "Audit diffs", cwd: repo }],
        });
      } else if (frame.type === "bot_create") {
        emit({ type: "bot_created", id: frame.id, bot: { id: "0123456789abcdef", ...frame.bot } });
      } else if (frame.type === "bot_assignment_list") {
        emit({
          type: "bot_assignments",
          id: frame.id,
          botId: frame.botId,
          assignments: [{ id: "fedcba9876543210", botId: frame.botId, text: "Check PR", state: "queued" }],
          runs: { fedcba9876543210: { state: "running", sessionId: "sess-bot-1", sessionAvailable: true } },
        });
      } else if (frame.type === "bot_activation_daily_set") {
        emit({ type: "bot_activation_daily", id: frame.id, botId: frame.botId, daily: frame.daily });
      }
    });

    // Reject cwd outside roots
    await expect(
      handleHostGentleBots(
        { machineId: "m1", action: "create", name: "Evil", instructions: "x", cwd: outside },
        { cfg, spawnStdio: mock.spawnStdio },
      ),
    ).rejects.toThrow(HostError);

    // Reject invalid non-16-hex botId
    await expect(
      handleHostGentleBots(
        { machineId: "m1", action: "list_assignments", botId: "../bad" },
        { cfg, spawnStdio: mock.spawnStdio },
      ),
    ).rejects.toThrow(HostError);

    // Redact content blocks bots
    const redacted = await handleHostGentleBots(
      { machineId: "m1", action: "list" },
      { cfg, redactContent: true, spawnStdio: mock.spawnStdio },
    );
    expect(redacted.ok).toBe(false);

    // Valid bot_create, list_assignments (merges run state), and set_daily
    const created = await handleHostGentleBots(
      { machineId: "m1", action: "create", name: "Reviewer", instructions: "Audit diffs", cwd: repo },
      { cfg, spawnStdio: mock.spawnStdio },
    );
    expect(created.ok).toBe(true);
    expect(created.bot?.id).toBe("0123456789abcdef");

    const assignments = await handleHostGentleBots(
      { machineId: "m1", action: "list_assignments", botId: "0123456789abcdef" },
      { cfg, spawnStdio: mock.spawnStdio },
    );
    expect(assignments.ok).toBe(true);
    expect(assignments.assignments?.[0]).toMatchObject({
      id: "fedcba9876543210",
      runState: "running",
      sessionId: "sess-bot-1",
      sessionAvailable: true,
    });

    const daily = await handleHostGentleBots(
      { machineId: "m1", action: "set_daily", botId: "0123456789abcdef", enabled: true, time: "09:00", days: [1, 2, 3, 4, 5], text: "Daily digest" },
      { cfg, spawnStdio: mock.spawnStdio },
    );
    expect(daily.ok).toBe(true);
    expect(daily.daily).toMatchObject({ enabled: true, time: "09:00", days: [1, 2, 3, 4, 5] });
  });

  it("handles async child.stdin EPIPE errors cleanly without crashing rp-host", async () => {
    const root = makeTmp("rp-gs-epipe-");
    const cfg = normalizeHostConfig({ roots: [root] });
    const res = await handleHostGentleSessions(
      { machineId: "m1", action: "list" },
      {
        cfg,
        spawnStdio: () => {
          const proc = new EventEmitter() as StdioProcess;
          const stdin = new PassThrough();
          proc.stdin = stdin;
          proc.stdout = new PassThrough();
          proc.stderr = new PassThrough();
          proc.kill = () => true;
          const origWrite = stdin.write.bind(stdin);
          stdin.write = ((chunk: any, ...rest: any[]) => {
            queueMicrotask(() => {
              stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
            });
            return origWrite(chunk, ...rest);
          }) as typeof stdin.write;
          return proc;
        },
      },
    );
    expect(res.ok).toBe(false);
    expect(res.available).toBe(true);
    expect(res.error).toContain("EPIPE");
  });

  it("drains stale unsolicited sessions frames before awaiting restart_if_idle response (SUSP-03)", async () => {
    const root = makeTmp("rp-gs-stale-root-");
    const repo = path.join(root, "repo");
    fs.mkdirSync(repo, { recursive: true });
    const cfg = normalizeHostConfig({ roots: [root] });

    // Case 1: server emits an extra unsolicited `sessions` frame right after `list`, then rejects `restart` with `error`.
    const errMock = createMockStdio((frame, emit) => {
      if (frame.type === "list") {
        emit({
          type: "sessions",
          sessions: [{ id: "s-busy", title: "Busy", cwd: repo, state: "idle" }],
        });
        // Extra unsolicited sessions frame buffered before `restart` is written.
        emit({
          type: "sessions",
          sessions: [{ id: "s-busy", title: "Busy", cwd: repo, state: "working" }],
        });
      } else if (frame.type === "restart") {
        emit({ type: "error", message: "session is busy" });
      }
    });

    const busyRes = await handleHostGentleSessions(
      { machineId: "m1", action: "restart_if_idle", sessionId: "s-busy" },
      { cfg, spawnStdio: errMock.spawnStdio },
    );
    expect(busyRes).toEqual({
      available: true,
      ok: false,
      action: "restart_if_idle",
      error: "session is busy",
    });

    // Case 2: server emits an extra unsolicited `sessions` frame right after `list`, then responds asynchronously to `restart`.
    let restartAckSent = false;
    const okMock = createMockStdio((frame, emit) => {
      if (frame.type === "list") {
        emit({
          type: "sessions",
          sessions: [{ id: "s-idle", title: "Idle", cwd: repo, state: "idle" }],
        });
        emit({
          type: "sessions",
          sessions: [{ id: "s-idle", title: "Idle", cwd: repo, state: "idle" }],
        });
      } else if (frame.type === "restart") {
        setTimeout(() => {
          restartAckSent = true;
          emit({ type: "restarted", session: frame.session });
        }, 25);
      }
    });

    const restarted = await handleHostGentleSessions(
      { machineId: "m1", action: "restart_if_idle", sessionId: "s-idle" },
      { cfg, spawnStdio: okMock.spawnStdio },
    );
    expect(restarted.ok).toBe(true);
    expect(restartAckSent).toBe(true);
  });
});
