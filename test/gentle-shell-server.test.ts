import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { normalizeHostConfig } from "../src/host/config.ts";
import {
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
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createMockStdio(responder: (frame: Record<string, any>, emit: (obj: Record<string, unknown>) => void) => void) {
  const sent: Record<string, any>[] = [];
  let killed = false;
  const spawnStdio = (): StdioProcess => {
    const proc = new EventEmitter() as StdioProcess;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    proc.stdin = stdin;
    proc.stdout = stdout;
    proc.stderr = stderr;
    proc.kill = () => {
      killed = true;
      return true;
    };
    let buf = "";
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
        responder(frame, (obj) => stdout.write(`${JSON.stringify(obj)}\n`));
      }
    });
    return proc;
  };
  return { spawnStdio, sent, wasKilled: () => killed };
}

describe("gentle-shell-server host bridge", () => {
  it("lists hibernated sessions, wakes a hibernated session, and filters closed sessions", async () => {
    const root = makeTmp("rp-gs-root-");
    const cfg = normalizeHostConfig({ roots: [root] });
    const mock = createMockStdio((frame, emit) => {
      if (frame.type === "list") {
        emit({
          type: "sessions",
          sessions: [
            { id: "s1", title: "RemotePi", cwd: root, state: "idle", hibernated: true },
            { id: "s2", title: "Closed one", cwd: root, closed: true },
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
    expect(listed.sessions).toHaveLength(1);
    expect(listed.sessions?.[0]).toMatchObject({ id: "s1", hibernated: true });
    expect(mock.wasKilled()).toBe(true);

    const woken = await handleHostGentleSessions(
      { machineId: "m1", action: "wake", sessionId: "s1" },
      { cfg, spawnStdio: mock.spawnStdio },
    );
    expect(woken).toEqual({ available: true, ok: true, action: "wake", sessionId: "s1" });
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
      if (frame.type === "bot_create") {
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
});
