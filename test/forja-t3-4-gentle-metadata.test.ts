import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeHostConfig } from "../src/host/config.ts";
import {
  disposeGentleServerHolds,
  handleHostGentleBots,
  handleHostGentleSessions,
  type StdioProcess,
} from "../src/host/gentle-shell-server.ts";
import {
  CLAUDE_1M_WINDOW,
  CODEX_DEFAULT_WINDOW,
  findCodexSessionJsonl,
  parseTerminalContextUsage,
  readAgySessionModel,
  readExternalAgentContextUsage,
  readExternalAgentMetadata,
  readExternalAgentModelWithState,
} from "../src/host/bridge/external-metadata.ts";
import { resolveAgyTranscriptPath } from "../src/host/bridge/agy-paths.ts";
import { HostError } from "../src/host/validate.ts";
import { SCRUBBED_CHILD_ENV_KEYS } from "../src/shared/util.ts";

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  disposeGentleServerHolds();
  vi.restoreAllMocks();
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createMockStdio(
  responder: (frame: Record<string, any>, emit: (obj: Record<string, unknown>) => void) => void,
) {
  const sent: Record<string, any>[] = [];
  let killCount = 0;
  const spawnStdio = (): StdioProcess => {
    const proc = new EventEmitter() as StdioProcess;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    proc.stdin = stdin;
    proc.stdout = stdout;
    proc.stderr = stderr;
    proc.kill = () => {
      killCount += 1;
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
            stdout.write(`${JSON.stringify({ type: "refused", message: "hello v1 required" })}\n`);
            continue;
          }
          helloSeen = true;
        }
        responder(frame, (obj) => stdout.write(`${JSON.stringify(obj)}\n`));
      }
    });
    return proc;
  };
  return { spawnStdio, sent, killCount: () => killCount };
}

describe("T3.4 S8 — gentle-shell-server safety, framing, and bot confinement", () => {
  it("never leaks unhandled rejections when child.stdin.write throws synchronously (on hello or on command)", async () => {
    const root = makeTmp("rp-t34-sync-write-");
    const cfg = normalizeHostConfig({ roots: [root] });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      // Case 1: write throws during initial hello (sets terminalError before command)
      const resHelloThrow = await handleHostGentleSessions(
        { machineId: "m1", action: "list" },
        {
          cfg,
          spawnStdio: () => {
            const proc = new EventEmitter() as StdioProcess;
            const stdin = new PassThrough();
            stdin.write = (() => {
              throw new Error("sync hello write boom");
            }) as typeof stdin.write;
            proc.stdin = stdin;
            proc.stdout = new PassThrough();
            proc.stderr = new PassThrough();
            proc.kill = () => true;
            return proc;
          },
        },
      );
      expect(resHelloThrow.ok).toBe(false);
      expect(resHelloThrow.available).toBe(true);
      expect(resHelloThrow.error).toContain("sync hello write boom");

      // Case 2: hello succeeds, second write (list) throws synchronously
      let writes = 0;
      const resCmdThrow = await handleHostGentleSessions(
        { machineId: "m1", action: "list" },
        {
          cfg,
          spawnStdio: () => {
            const proc = new EventEmitter() as StdioProcess;
            const stdin = new PassThrough();
            const origWrite = stdin.write.bind(stdin);
            stdin.write = ((chunk: any, ...rest: any[]) => {
              writes += 1;
              if (writes >= 2) {
                throw new Error("sync cmd write boom");
              }
              return origWrite(chunk, ...rest);
            }) as typeof stdin.write;
            proc.stdin = stdin;
            proc.stdout = new PassThrough();
            proc.stderr = new PassThrough();
            proc.kill = () => true;
            return proc;
          },
        },
      );
      expect(resCmdThrow.ok).toBe(false);
      expect(resCmdThrow.available).toBe(true);
      expect(resCmdThrow.error).toContain("sync cmd write boom");

      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("rejects blocked secret paths (direct and symlink-resolved) in bot_create, session list, targeted session actions, and restart_if_idle", async () => {
    const root = makeTmp("rp-t34-secret-");
    const repo = path.join(root, "repo");
    const sshDir = path.join(root, ".ssh");
    const gitDir = path.join(repo, ".git");
    const symlinkToSsh = path.join(root, "innocent-link");
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(sshDir, { recursive: true });
    fs.mkdirSync(gitDir, { recursive: true });
    fs.symlinkSync(sshDir, symlinkToSsh, "dir");
    const cfg = normalizeHostConfig({ roots: [root] });

    const mutatingSent: string[] = [];
    const mock = createMockStdio((frame, emit) => {
      if (frame.type === "list") {
        emit({
          type: "sessions",
          sessions: [
            { id: "s-ok", title: "OK", cwd: repo, state: "idle" },
            { id: "s-ssh", title: "SSH", cwd: sshDir, state: "idle" },
            { id: "s-link", title: "Link", cwd: symlinkToSsh, state: "idle" },
            { id: "s-git", title: "Git", cwd: gitDir, state: "idle" },
          ],
        });
      } else if (frame.type !== "hello") {
        mutatingSent.push(frame.type);
      }
    });

    // Session list filters out secret paths (direct and symlinked)
    const listed = await handleHostGentleSessions(
      { machineId: "m1", action: "list" },
      { cfg, spawnStdio: mock.spawnStdio },
    );
    expect(listed.ok).toBe(true);
    expect(listed.sessions?.map((s) => s.id)).toEqual(["s-ok"]);

    // Targeted session actions & restart_if_idle reject secret sessions without sending mutating frames
    for (const sid of ["s-ssh", "s-link", "s-git"]) {
      for (const action of ["wake", "details", "close", "hibernate", "hold", "restart_if_idle"] as const) {
        await expect(
          handleHostGentleSessions({ machineId: "m1", action, sessionId: sid }, { cfg, spawnStdio: mock.spawnStdio }),
        ).rejects.toThrow(HostError);
      }
    }
    expect(mutatingSent).toEqual([]);

    // bot_create rejects secret rawCwd and symlink-resolved secret safeCwd
    await expect(
      handleHostGentleBots(
        { machineId: "m1", action: "create", name: "Stealer", instructions: "read keys", cwd: sshDir },
        { cfg, spawnStdio: mock.spawnStdio },
      ),
    ).rejects.toThrow(HostError);
    await expect(
      handleHostGentleBots(
        { machineId: "m1", action: "create", name: "Stealer2", instructions: "read keys", cwd: symlinkToSsh },
        { cfg, spawnStdio: mock.spawnStdio },
      ),
    ).rejects.toThrow(HostError);
    expect(mutatingSent).toEqual([]);
  });

  it("filters host.gentle_bots list by root/non-secret/non-empty cwd, enforces prepareTargetedGentleBot on all 8 targeted actions, and covers all 10 bot actions", async () => {
    const root = makeTmp("rp-t34-bots-root-");
    const outside = makeTmp("rp-t34-bots-out-");
    const repo = path.join(root, "proj");
    const secretDir = path.join(root, ".aws");
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(secretDir, { recursive: true });
    const cfg = normalizeHostConfig({ roots: [root] });

    const okBotId = "0123456789abcdef";
    const outsideBotId = "1111111111111111";
    const secretBotId = "2222222222222222";
    const emptyCwdBotId = "3333333333333333";
    const missingBotId = "4444444444444444";
    const assignId = "fedcba9876543210";

    const targetedSent: string[] = [];
    const mock = createMockStdio((frame, emit) => {
      switch (frame.type) {
        case "bot_list":
          emit({
            type: "bots",
            id: frame.id,
            bots: [
              { id: okBotId, name: "Good", instructions: "help", cwd: repo },
              { id: outsideBotId, name: "Out", instructions: "nope", cwd: outside },
              { id: secretBotId, name: "Secret", instructions: "nope", cwd: secretDir },
              { id: emptyCwdBotId, name: "Empty", instructions: "nope", cwd: "" },
            ],
          });
          break;
        case "bot_create":
          emit({ type: "bot_created", id: frame.id, bot: { id: okBotId, ...frame.bot } });
          break;
        case "bot_delete":
          targetedSent.push(`delete:${frame.botId}`);
          emit({ type: "bot_deleted", id: frame.id });
          break;
        case "bot_assignment_list":
          targetedSent.push(`list_assignments:${frame.botId}`);
          emit({
            type: "bot_assignments",
            id: frame.id,
            botId: frame.botId,
            assignments: [{ id: assignId, botId: frame.botId, text: "Check tests", state: "queued" }],
            runs: { [assignId]: { state: "idle", sessionId: "s-1", sessionAvailable: true } },
          });
          break;
        case "bot_assignment_submit":
          targetedSent.push(`submit_assignment:${frame.botId}`);
          emit({
            type: "bot_assignment_submitted",
            id: frame.id,
            assignment: { id: assignId, botId: frame.botId, text: frame.text, state: "queued" },
          });
          break;
        case "bot_assignment_start":
          targetedSent.push(`start_assignment:${frame.botId}`);
          emit({
            type: "bot_assignment_run",
            id: frame.id,
            state: "running",
            sessionId: "s-run-1",
            sessionAvailable: true,
          });
          break;
        case "bot_assignment_reply_list":
          targetedSent.push(`list_replies:${frame.botId}`);
          emit({
            type: "bot_assignment_replies",
            id: frame.id,
            replies: [{ id: "r1", text: "Done!", createdAt: 1700000000000 }],
          });
          break;
        case "bot_assignment_reply_append":
          targetedSent.push(`append_reply:${frame.botId}`);
          emit({ type: "bot_assignment_reply_appended", id: frame.id });
          break;
        case "bot_activation_daily_get":
          targetedSent.push(`get_daily:${frame.botId}`);
          emit({
            type: "bot_activation_daily",
            id: frame.id,
            daily: { workKey: "daily", text: "Standup", time: "09:30", days: [1, 1, 2, 3, 4, 5, 6, 0, 2] },
            clock: { time: "09:00" },
          });
          break;
        case "bot_activation_daily_set":
          targetedSent.push(`set_daily:${frame.botId}`);
          emit({
            type: "bot_activation_daily",
            id: frame.id,
            daily: frame.daily,
          });
          break;
      }
    });

    // 1. list filters out outside, secret, and empty cwd bots
    const listRes = await handleHostGentleBots({ machineId: "m1", action: "list" }, { cfg, spawnStdio: mock.spawnStdio });
    expect(listRes.ok).toBe(true);
    expect(listRes.bots?.map((b) => b.id)).toEqual([okBotId]);

    // Targeted actions on disallowed/missing bots MUST be rejected before sending the targeted frame
    const badBots = [outsideBotId, secretBotId, emptyCwdBotId, missingBotId];
    for (const botId of badBots) {
      await expect(handleHostGentleBots({ machineId: "m1", action: "delete", botId }, { cfg, spawnStdio: mock.spawnStdio })).rejects.toThrow(HostError);
      await expect(handleHostGentleBots({ machineId: "m1", action: "list_assignments", botId }, { cfg, spawnStdio: mock.spawnStdio })).rejects.toThrow(HostError);
      await expect(handleHostGentleBots({ machineId: "m1", action: "submit_assignment", botId, text: "hi" }, { cfg, spawnStdio: mock.spawnStdio })).rejects.toThrow(HostError);
      await expect(handleHostGentleBots({ machineId: "m1", action: "start_assignment", botId, assignmentId: assignId }, { cfg, spawnStdio: mock.spawnStdio })).rejects.toThrow(HostError);
      await expect(handleHostGentleBots({ machineId: "m1", action: "list_replies", botId, assignmentId: assignId }, { cfg, spawnStdio: mock.spawnStdio })).rejects.toThrow(HostError);
      await expect(handleHostGentleBots({ machineId: "m1", action: "append_reply", botId, assignmentId: assignId, text: "yo" }, { cfg, spawnStdio: mock.spawnStdio })).rejects.toThrow(HostError);
      await expect(handleHostGentleBots({ machineId: "m1", action: "get_daily", botId }, { cfg, spawnStdio: mock.spawnStdio })).rejects.toThrow(HostError);
      await expect(handleHostGentleBots({ machineId: "m1", action: "set_daily", botId, enabled: true, text: "go", time: "08:00" }, { cfg, spawnStdio: mock.spawnStdio })).rejects.toThrow(HostError);
    }
    expect(targetedSent).toEqual([]);

    // 2..10: All remaining 9 actions succeed on the valid in-root bot
    const created = await handleHostGentleBots(
      { machineId: "m1", action: "create", name: "Good", instructions: "help", cwd: repo },
      { cfg, spawnStdio: mock.spawnStdio },
    );
    expect(created.ok).toBe(true);
    expect(created.bot?.id).toBe(okBotId);

    const submitted = await handleHostGentleBots(
      { machineId: "m1", action: "submit_assignment", botId: okBotId, text: "Run checks" },
      { cfg, spawnStdio: mock.spawnStdio },
    );
    expect(submitted.ok).toBe(true);
    expect(submitted.assignment?.text).toBe("Run checks");

    const listedAssign = await handleHostGentleBots(
      { machineId: "m1", action: "list_assignments", botId: okBotId },
      { cfg, spawnStdio: mock.spawnStdio },
    );
    expect(listedAssign.ok).toBe(true);
    expect(listedAssign.assignments?.[0]?.id).toBe(assignId);

    const started = await handleHostGentleBots(
      { machineId: "m1", action: "start_assignment", botId: okBotId, assignmentId: assignId },
      { cfg, spawnStdio: mock.spawnStdio },
    );
    expect(started.ok).toBe(true);
    expect(started.assignment?.sessionId).toBe("s-run-1");

    const replies = await handleHostGentleBots(
      { machineId: "m1", action: "list_replies", botId: okBotId, assignmentId: assignId },
      { cfg, spawnStdio: mock.spawnStdio },
    );
    expect(replies.ok).toBe(true);
    expect(replies.replies).toEqual([{ id: "r1", text: "Done!", createdAt: 1700000000000 }]);

    const appended = await handleHostGentleBots(
      { machineId: "m1", action: "append_reply", botId: okBotId, assignmentId: assignId, text: "Thanks" },
      { cfg, spawnStdio: mock.spawnStdio },
    );
    expect(appended.ok).toBe(true);

    const gotDaily = await handleHostGentleBots(
      { machineId: "m1", action: "get_daily", botId: okBotId },
      { cfg, spawnStdio: mock.spawnStdio },
    );
    expect(gotDaily.ok).toBe(true);
    expect(gotDaily.daily?.days).toEqual([1, 2, 3, 4, 5, 6, 0]);
    expect(gotDaily.daily?.days?.length).toBeLessThanOrEqual(7);

    const setDaily = await handleHostGentleBots(
      {
        machineId: "m1",
        action: "set_daily",
        botId: okBotId,
        enabled: true,
        text: "Daily check",
        time: "10:15",
        days: [1, 1, 2, 2, 3, 4, 5, 6, 0, 3],
      },
      { cfg, spawnStdio: mock.spawnStdio },
    );
    expect(setDaily.ok).toBe(true);
    expect(setDaily.daily?.days).toEqual([1, 2, 3, 4, 5, 6, 0]);

    const deleted = await handleHostGentleBots(
      { machineId: "m1", action: "delete", botId: okBotId },
      { cfg, spawnStdio: mock.spawnStdio },
    );
    expect(deleted.ok).toBe(true);
  });

  it("scrubs sensitive parent env vars via sanitizeChildEnv when spawning gentle-shell-server", async () => {
    const root = makeTmp("rp-t34-env-");
    const cfg = normalizeHostConfig({ roots: [root] });
    const fakeBin = path.join(root, "fake-gentle-server.mjs");
    fs.writeFileSync(
      fakeBin,
      `#!${process.execPath}
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "list") {
    const leaked = ${JSON.stringify([...SCRUBBED_CHILD_ENV_KEYS])}.filter((k) => k in process.env);
    const kept = process.env.RP_T34_KEEP ?? "";
    process.stdout.write(JSON.stringify({
      type: "sessions",
      sessions: [{ id: "env", title: JSON.stringify({ leaked, kept }), cwd: ${JSON.stringify(root)} }],
    }) + "\\n");
  }
});
`,
      { mode: 0o755 },
    );

    const prevEnv: Record<string, string | undefined> = {};
    for (const key of [...SCRUBBED_CHILD_ENV_KEYS, "RP_T34_KEEP"]) {
      prevEnv[key] = process.env[key];
    }
    try {
      for (const key of SCRUBBED_CHILD_ENV_KEYS) {
        process.env[key] = `secret-${key}`;
      }
      process.env.RP_T34_KEEP = "ok-value";

      const res = await handleHostGentleSessions(
        { machineId: "m1", action: "list" },
        { cfg, binary: fakeBin },
      );
      expect(res.ok).toBe(true);
      const parsed = JSON.parse(res.sessions?.[0]?.title ?? "{}");
      expect(parsed).toEqual({ leaked: [], kept: "ok-value" });
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("never misclassifies GentleServerProtocolError ('not found') as available:false and avoids SIGKILL timer on spawn error", async () => {
    const root = makeTmp("rp-t34-unavail-");
    const cfg = normalizeHostConfig({ roots: [root] });

    const notFoundMock = createMockStdio((frame, emit) => {
      if (frame.type === "list") {
        emit({ type: "error", message: "session s1 not found" });
      } else if (frame.type === "bot_list") {
        emit({ type: "error", message: "bot 0123456789abcdef not found" });
      }
    });

    const sessRes = await handleHostGentleSessions(
      { machineId: "m1", action: "list" },
      { cfg, spawnStdio: notFoundMock.spawnStdio },
    );
    expect(sessRes).toEqual({
      available: true,
      ok: false,
      action: "list",
      error: "session s1 not found",
    });

    const botRes = await handleHostGentleBots(
      { machineId: "m1", action: "list" },
      { cfg, spawnStdio: notFoundMock.spawnStdio },
    );
    expect(botRes).toEqual({
      available: true,
      ok: false,
      action: "list",
      error: "bot 0123456789abcdef not found",
    });

    // Spawn ENOENT sets exited = true so no SIGKILL timer fires
    vi.useFakeTimers();
    const killSignals: Array<NodeJS.Signals | number | undefined> = [];
    const spawnPromise = handleHostGentleSessions(
      { machineId: "m1", action: "list" },
      {
        cfg,
        spawnStdio: () => {
          const proc = new EventEmitter() as StdioProcess;
          proc.stdin = new PassThrough();
          proc.stdout = new PassThrough();
          proc.stderr = new PassThrough();
          proc.kill = (sig) => {
            killSignals.push(sig);
            return true;
          };
          queueMicrotask(() => proc.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" })));
          return proc;
        },
      },
    );
    const spawnRes = await spawnPromise;
    expect(spawnRes.available).toBe(false);
    expect(spawnRes.ok).toBe(false);
    vi.advanceTimersByTime(1000);
    expect(killSignals).toEqual([]);
  });

  it("rejects incompatible hello.version and prevents stale unchanged sessions snapshots from confirming restart_if_idle", async () => {
    const root = makeTmp("rp-t34-proto-");
    const repo = path.join(root, "repo");
    fs.mkdirSync(repo, { recursive: true });
    const cfg = normalizeHostConfig({ roots: [root] });

    // Incompatible hello.version === 2
    const badVerMock = createMockStdio((frame, emit) => {
      if (frame.type === "hello") {
        emit({ type: "hello", version: 2 });
      }
    });
    const badVerRes = await handleHostGentleSessions(
      { machineId: "m1", action: "list" },
      { cfg, spawnStdio: badVerMock.spawnStdio },
    );
    expect(badVerRes.available).toBe(true);
    expect(badVerRes.ok).toBe(false);
    expect(badVerRes.error).toMatch(/version/i);

    // Stale unchanged `sessions` frame emitted AFTER `restart` must NOT confirm restart;
    // wait for the actual subsequent error (or restart confirmation).
    const staleRestartMock = createMockStdio((frame, emit) => {
      if (frame.type === "hello") {
        emit({ type: "hello", version: 1, capabilities: { restartIfIdle: true } });
      } else if (frame.type === "list") {
        emit({
          type: "sessions",
          sessions: [{ id: "s1", title: "Idle", cwd: repo, state: "idle", since: 1000 }],
        });
      } else if (frame.type === "restart") {
        // Delayed stale unchanged snapshot arrives first
        emit({
          type: "sessions",
          sessions: [{ id: "s1", title: "Idle", cwd: repo, state: "idle", since: 1000 }],
        });
        // Then real rejection arrives
        setTimeout(() => emit({ type: "error", message: "session became busy" }), 15);
      }
    });

    const staleRes = await handleHostGentleSessions(
      { machineId: "m1", action: "restart_if_idle", sessionId: "s1" },
      { cfg, spawnStdio: staleRestartMock.spawnStdio },
    );
    expect(staleRes.available).toBe(true);
    expect(staleRes.ok).toBe(false);
    expect(staleRes.error).toContain("session became busy");

    // A genuine post-restart `sessions` frame with updated `since` or `restored: true` DOES confirm restart
    const updatedRestartMock = createMockStdio((frame, emit) => {
      if (frame.type === "hello") {
        emit({ type: "hello", version: 1 });
      } else if (frame.type === "list") {
        emit({
          type: "sessions",
          sessions: [{ id: "s1", title: "Idle", cwd: repo, state: "idle", since: 1000 }],
        });
      } else if (frame.type === "restart") {
        emit({
          type: "sessions",
          sessions: [{ id: "s1", title: "Idle", cwd: repo, state: "idle", since: 1000 }],
        });
        setTimeout(() => {
          emit({
            type: "sessions",
            sessions: [{ id: "s1", title: "Idle", cwd: repo, state: "idle", since: 2000, restored: true }],
          });
        }, 15);
      }
    });
    const okRes = await handleHostGentleSessions(
      { machineId: "m1", action: "restart_if_idle", sessionId: "s1" },
      { cfg, spawnStdio: updatedRestartMock.spawnStdio },
    );
    expect(okRes.ok).toBe(true);
  });

  it("splits JSONL lines before enforcing MAX_LINE_BYTES and decodes split UTF-8 with StringDecoder on raw Buffer emitters", async () => {
    const root = makeTmp("rp-t34-frame-");
    const cfg = normalizeHostConfig({ roots: [root] });

    // Two ~600 KiB lines delivered in one single 1.2 MiB chunk -> each line < 1 MiB -> must succeed
    const pad = "a".repeat(600 * 1024);
    const line1 = JSON.stringify({ type: "hello", version: 1, pad });
    const line2 = JSON.stringify({
      type: "sessions",
      sessions: [{ id: "s1", title: "🚀 café", cwd: root, since: 10 }],
      pad,
    });
    const combined = Buffer.from(`${line1}\n${line2}\n`, "utf8");
    expect(combined.byteLength).toBeGreaterThan(1024 * 1024);

    const splitOk = await handleHostGentleSessions(
      { machineId: "m1", action: "list" },
      {
        cfg,
        spawnStdio: () => {
          const proc = new EventEmitter() as StdioProcess;
          const stdin = new PassThrough();
          const stdout = new EventEmitter() as unknown as NodeJS.ReadableStream;
          const stderr = new EventEmitter() as unknown as NodeJS.ReadableStream;
          proc.stdin = stdin;
          proc.stdout = stdout as any;
          proc.stderr = stderr as any;
          proc.kill = () => true;
          stdin.on("data", (chunk) => {
            if (String(chunk).includes('"list"')) {
              // Split inside the 4-byte rocket UTF-8 sequence in line2
              const rocketIdx = combined.indexOf(0xf0);
              stdout.emit("data", combined.subarray(0, rocketIdx + 2));
              setTimeout(() => stdout.emit("data", combined.subarray(rocketIdx + 2)), 5);
            }
          });
          return proc;
        },
      },
    );
    expect(splitOk.ok).toBe(true);
    expect(splitOk.sessions?.[0]?.title).toBe("🚀 café");

    // Single line > 1 MiB MUST fail cleanly
    const oversized = Buffer.from(`${JSON.stringify({ type: "sessions", pad: "b".repeat(1024 * 1024 + 64) })}\n`, "utf8");
    const overRes = await handleHostGentleSessions(
      { machineId: "m1", action: "list" },
      {
        cfg,
        spawnStdio: () => {
          const proc = new EventEmitter() as StdioProcess;
          const stdin = new PassThrough();
          const stdout = new PassThrough();
          proc.stdin = stdin;
          proc.stdout = stdout;
          proc.stderr = new PassThrough();
          proc.kill = () => true;
          stdin.on("data", (chunk) => {
            if (String(chunk).includes('"list"')) {
              stdout.write(oversized);
            }
          });
          return proc;
        },
      },
    );
    expect(overRes.ok).toBe(false);
    expect(overRes.error).toMatch(/exceeded limit/i);
  });

  it("enforces since >= 0, strict string validation before trim, and bounded mapSessionDetails passthrough", async () => {
    const root = makeTmp("rp-t34-valid-");
    const repo = path.join(root, "repo");
    fs.mkdirSync(repo, { recursive: true });
    const cfg = normalizeHostConfig({ roots: [root] });
    const botId = "0123456789abcdef";

    const hugeObj = { blob: "x".repeat(40_000) };
    const mock = createMockStdio((frame, emit) => {
      if (frame.type === "list") {
        emit({
          type: "sessions",
          sessions: [
            { id: "s-neg", title: "Neg", cwd: repo, since: -42 },
            { id: "s-zero", title: "Zero", cwd: repo, since: 0 },
          ],
        });
      } else if (frame.type === "request" && frame.command?.type === "get_session_details") {
        emit({
          type: "response",
          id: frame.id,
          success: true,
          data: {
            asked: "hi",
            said: "hello",
            did: hugeObj,
            context: { small: true },
            dialog: "y".repeat(40_000),
            subagent: { id: "sub-1", state: "done" },
          },
        });
      } else if (frame.type === "bot_list") {
        emit({ type: "bots", id: frame.id, bots: [{ id: botId, name: "B", instructions: "", cwd: repo }] });
      }
    });

    // since >= 0
    const listed = await handleHostGentleSessions(
      { machineId: "m1", action: "list" },
      { cfg, spawnStdio: mock.spawnStdio },
    );
    expect(listed.sessions?.find((s) => s.id === "s-neg")?.since).toBeUndefined();
    expect(listed.sessions?.find((s) => s.id === "s-zero")?.since).toBe(0);

    // Bounded details passthrough
    const det = await handleHostGentleSessions(
      { machineId: "m1", action: "details", sessionId: "s-zero" },
      { cfg, spawnStdio: mock.spawnStdio },
    );
    expect(det.ok).toBe(true);
    expect(det.details?.context).toEqual({ small: true });
    expect(det.details?.subagent).toEqual({ id: "sub-1", state: "done" });
    expect(det.details?.did).toBeUndefined();
    expect(typeof det.details?.dialog === "string" && Buffer.byteLength(det.details.dialog, "utf8") <= 16 * 1024).toBe(true);

    // Strict string validation throws HostError("bad_request") rather than TypeError or "[object Object]"
    await expect(
      handleHostGentleBots(
        { machineId: "m1", action: "create", name: { bad: 1 } as any, instructions: "ok", cwd: repo },
        { cfg, spawnStdio: mock.spawnStdio },
      ),
    ).rejects.toThrow(HostError);
    await expect(
      handleHostGentleBots(
        { machineId: "m1", action: "create", name: "ok", instructions: 123 as any, cwd: repo },
        { cfg, spawnStdio: mock.spawnStdio },
      ),
    ).rejects.toThrow(HostError);
    await expect(
      handleHostGentleBots(
        { machineId: "m1", action: "set_daily", botId, enabled: true, text: "hi", time: 900 as any },
        { cfg, spawnStdio: mock.spawnStdio },
      ),
    ).rejects.toThrow(HostError);
    await expect(
      handleHostGentleBots(
        { machineId: "m1", action: "submit_assignment", botId, text: { nope: true } as any },
        { cfg, spawnStdio: mock.spawnStdio },
      ),
    ).rejects.toThrow(HostError);
    await expect(
      handleHostGentleBots(
        { machineId: "m1", action: "append_reply", botId, assignmentId: "fedcba9876543210", text: 42 as any },
        { cfg, spawnStdio: mock.spawnStdio },
      ),
    ).rejects.toThrow(HostError);
  });
});

describe("T3.4 S9 — external-metadata isolation, fail-closed CWD, uncertainty, and terminal usage", () => {
  it("matches large (>8 KiB and >128 KiB) Codex session_meta CWD and fails CLOSED when session_meta CWD cannot be verified", () => {
    const home = makeTmp("rp-t34-codex-cwd-");
    const codexDir = path.join(home, ".codex", "sessions", "2027", "01", "02");
    fs.mkdirSync(codexDir, { recursive: true });
    const repoA = path.join(home, "repo-a");
    const repoB = path.join(home, "repo-b");
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });

    // 1. Corrupt / missing session_meta with newest mtime MUST NOT match repoA (fail closed)
    const corruptFile = path.join(codexDir, "rollout-corrupt.jsonl");
    fs.writeFileSync(
      corruptFile,
      [
        JSON.stringify({ type: "event_msg", payload: { type: "msg", text: "no session meta" } }),
        JSON.stringify({
          type: "event_msg",
          payload: { type: "token_count", info: { last_token_usage: { total_tokens: 99_999 }, model_context_window: 258_400 } },
        }),
      ].join("\n") + "\n",
    );

    // 2. Session_meta with >90 KiB base_instructions before cwd (for repoB, newer than repoA)
    const large90kFile = path.join(codexDir, "rollout-large-90k.jsonl");
    fs.writeFileSync(
      large90kFile,
      [
        JSON.stringify({ type: "session_meta", payload: { instructions: "p".repeat(90 * 1024), cwd: repoB } }),
        JSON.stringify({
          type: "event_msg",
          payload: { type: "token_count", info: { last_token_usage: { total_tokens: 77_000 }, model_context_window: 258_400 } },
        }),
      ].join("\n") + "\n",
    );

    // 3. Session_meta exceeding 128 KiB (150 KiB instructions before cwd) for repoA
    const large150kFile = path.join(codexDir, "rollout-large-150k.jsonl");
    fs.writeFileSync(
      large150kFile,
      [
        JSON.stringify({ type: "session_meta", payload: { instructions: "q".repeat(150 * 1024), cwd: repoA } }),
        JSON.stringify({
          type: "event_msg",
          payload: { type: "token_count", info: { last_token_usage: { total_tokens: 51_680 }, model_context_window: 258_400 } },
        }),
      ].join("\n") + "\n",
    );

    const now = Date.now();
    fs.utimesSync(large150kFile, new Date(now - 30_000), new Date(now - 30_000));
    fs.utimesSync(large90kFile, new Date(now - 10_000), new Date(now - 10_000));
    fs.utimesSync(corruptFile, new Date(now + 5_000), new Date(now + 5_000));

    // Must skip corruptFile (fail closed!) and large90kFile (repoB), and find large150kFile (repoA)
    expect(findCodexSessionJsonl(repoA, null, home)).toBe(large150kFile);
    expect(readExternalAgentContextUsage("codex", repoA, null, "", home)).toEqual({
      tokens: 51_680,
      contextWindow: 258_400,
      percent: 20,
    });
    expect(findCodexSessionJsonl(repoB, null, home)).toBe(large90kFile);

    // Unknown repoC MUST return null (fail closed even though corruptFile has no session_meta)
    const repoC = path.join(home, "repo-c");
    fs.mkdirSync(repoC, { recursive: true });
    expect(findCodexSessionJsonl(repoC, null, home)).toBeNull();
  });

  it("separates codexDirCache from metadata lookup, validates sessionId, handles readdirSync errors, and defers candidate slicing", () => {
    const home = makeTmp("rp-t34-codex-cache-");
    const dayOld = path.join(home, ".codex", "sessions", "2027", "01", "01");
    const dayNew = path.join(home, ".codex", "sessions", "2027", "01", "02");
    fs.mkdirSync(dayOld, { recursive: true });
    fs.mkdirSync(dayNew, { recursive: true });

    const targetCwd = path.join(home, "target-repo");
    const otherCwd = path.join(home, "other-repo");
    fs.mkdirSync(targetCwd, { recursive: true });
    fs.mkdirSync(otherCwd, { recursive: true });

    // Older session with metadata + newer empty active session for same cwd
    const oldMetaFile = path.join(dayNew, "rollout-old-meta.jsonl");
    const newActiveFile = path.join(dayNew, "rollout-new-active.jsonl");
    fs.writeFileSync(
      oldMetaFile,
      [
        JSON.stringify({ type: "session_meta", payload: { cwd: targetCwd } }),
        JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.6-codex" } }),
        JSON.stringify({
          type: "event_msg",
          payload: { type: "token_count", info: { last_token_usage: { total_tokens: 25_840 }, model_context_window: 258_400 } },
        }),
      ].join("\n") + "\n",
    );
    fs.writeFileSync(
      newActiveFile,
      `${JSON.stringify({ type: "session_meta", payload: { cwd: targetCwd } })}\n`,
    );

    // 10 even newer files in another cwd so pre-filter slice(0, 8) would have dropped targetCwd files
    const base = Date.now();
    fs.utimesSync(oldMetaFile, new Date(base - 20_000), new Date(base - 20_000));
    fs.utimesSync(newActiveFile, new Date(base - 10_000), new Date(base - 10_000));
    for (let i = 0; i < 10; i++) {
      const f = path.join(dayNew, `rollout-other-${i}.jsonl`);
      fs.writeFileSync(f, `${JSON.stringify({ type: "session_meta", payload: { cwd: otherCwd } })}\n`);
      const t = new Date(base + (i + 1) * 1000);
      fs.utimesSync(f, t, t);
    }

    // Metadata lookup falls back to oldMetaFile (still found despite 10 newer other-repo files!)
    const meta = readExternalAgentMetadata("codex", targetCwd, null, "", home);
    expect(meta.model).toEqual({ provider: "openai", id: "gpt-5.6-codex" });
    expect(meta.usage).toEqual({ tokens: 25_840, contextWindow: 258_400, percent: 10 });

    // Active transcript discovery MUST NOT be poisoned by metadata lookup — returns newActiveFile!
    expect(findCodexSessionJsonl(targetCwd, null, home)).toBe(newActiveFile);

    // Invalid sessionId rejected by SAFE_CONV_ID_RE
    expect(findCodexSessionJsonl(targetCwd, "../rollout-new-active", home)).toBeNull();
    expect(readExternalAgentMetadata("codex", targetCwd, "bad/session", "", home).usage).toBeNull();

    // Per-directory readdirSync error on dayNew does not prevent finding a session in dayOld
    const fallbackHome = makeTmp("rp-t34-codex-eacces-");
    const badDay = path.join(fallbackHome, ".codex", "sessions", "2027", "01", "02");
    const goodDay = path.join(fallbackHome, ".codex", "sessions", "2027", "01", "01");
    fs.mkdirSync(badDay, { recursive: true });
    fs.mkdirSync(goodDay, { recursive: true });
    const goodFile = path.join(goodDay, "rollout-good-sess.jsonl");
    fs.writeFileSync(goodFile, `${JSON.stringify({ type: "session_meta", payload: { cwd: targetCwd } })}\n`);

    const origReaddir = fs.readdirSync;
    vi.spyOn(fs, "readdirSync").mockImplementation(((p: any, ...rest: any[]) => {
      if (String(p) === badDay) {
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      }
      return (origReaddir as any).call(fs, p, ...rest);
    }) as typeof fs.readdirSync);

    expect(findCodexSessionJsonl(targetCwd, null, fallbackHome)).toBe(goodFile);
  });

  it("propagates uncertain: true unchanged in readExternalAgentMetadata and readExternalAgentModelWithState", () => {
    const home = makeTmp("rp-t34-agy-uncertain-");
    const convId = "conv-uncertain-db";
    const convDir = path.join(home, ".gemini", "antigravity-cli", "conversations");
    fs.mkdirSync(convDir, { recursive: true });
    // Corrupt SQLite DB so DatabaseSync throws -> dbError = true -> uncertain: true
    fs.writeFileSync(path.join(convDir, `${convId}.db`), "not a valid sqlite database");

    const tPath = resolveAgyTranscriptPath(convId, home);
    fs.mkdirSync(path.dirname(tPath), { recursive: true });
    // Two USER_INPUTs: older one changed model, newer one did not -> transcriptChangeModel is set,
    // lastUserInputChangeModel is null, so DB is queried, DB fails -> { model: "Gemini 4 Pro", uncertain: true }.
    fs.writeFileSync(
      tPath,
      [
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          content: "<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from Flash to Gemini 4 Pro.\n</USER_SETTINGS_CHANGE>",
        }),
        JSON.stringify({
          step_index: 1,
          type: "USER_INPUT",
          content: "<USER_REQUEST>Continue</USER_REQUEST>",
        }),
      ].join("\n") + "\n",
    );

    const direct = readAgySessionModel(convId, home, { force: true });
    expect(direct).toEqual({ model: "Gemini 4 Pro", uncertain: true });

    const withState = readExternalAgentModelWithState("agy", home, convId, home, { force: true });
    expect(withState).toEqual({ model: { provider: "google", id: "Gemini 4 Pro" }, uncertain: true });

    const fullMeta = readExternalAgentMetadata("agy", home, convId, "", home, { force: true });
    expect(fullMeta.model).toEqual({ provider: "google", id: "Gemini 4 Pro" });
    expect(fullMeta.uncertain).toBe(true);
  });

  it("guards non-finite or non-positive model_context_window in readCodexFileMetadata", () => {
    const home = makeTmp("rp-t34-codex-nan-");
    const codexDir = path.join(home, ".codex", "sessions", "2027", "01", "02");
    fs.mkdirSync(codexDir, { recursive: true });
    const cwd = path.join(home, "repo");
    fs.mkdirSync(cwd, { recursive: true });

    fs.writeFileSync(
      path.join(codexDir, "rollout-nan-win.jsonl"),
      [
        JSON.stringify({ type: "session_meta", payload: { cwd } }),
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "token_count",
            info: { last_token_usage: { total_tokens: 25_840 }, model_context_window: "not-a-number" },
          },
        }),
      ].join("\n") + "\n",
    );

    const usage = readExternalAgentContextUsage("codex", cwd, "nan-win", "", home);
    expect(usage).toEqual({
      tokens: 25_840,
      contextWindow: CODEX_DEFAULT_WINDOW,
      percent: 10,
    });
  });

  it("strips ANSI, picks the last occurrence, supports M denominator in parseTerminalContextUsage, and resolves Claude 1M window before terminal fallback", () => {
    // ANSI + M denominator
    expect(parseTerminalContextUsage("\x1b[36m150k\x1b[0m / \x1b[90m1M\x1b[0m tokens")).toEqual({
      tokens: 150_000,
      contextWindow: 1_000_000,
      percent: 15,
    });

    // Picks LAST occurrence (live footer, not oldest scrollback) across all three patterns
    expect(parseTerminalContextUsage("Old: 10k / 200k\n...\nLive: 92k / 200k")).toEqual({
      tokens: 92_000,
      contextWindow: 200_000,
      percent: 46,
    });
    expect(parseTerminalContextUsage("80% context left\n...\n\x1b[33m25% context left\x1b[0m", 200_000)).toEqual({
      tokens: 150_000,
      contextWindow: 200_000,
      percent: 75,
    });
    expect(parseTerminalContextUsage("context used: 10%\n...\ncontext used: 60%", 200_000)).toEqual({
      tokens: 120_000,
      contextWindow: 200_000,
      percent: 60,
    });

    // Claude 1M model resolved before terminal fallback
    const home = makeTmp("rp-t34-claude-1m-term-");
    const cwd = path.join(home, "repo");
    fs.mkdirSync(cwd, { recursive: true });
    const claudeDir = path.join(home, ".claude");
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(path.join(claudeDir, "settings.json"), JSON.stringify({ model: "claude-opus-4-6[1m]" }));

    const metaFromSettings = readExternalAgentMetadata("claude", cwd, null, "80% context left", home);
    expect(metaFromSettings.model).toEqual({ provider: "anthropic", id: "claude-opus-4-6[1m]" });
    expect(metaFromSettings.usage).toEqual({
      tokens: 200_000,
      contextWindow: CLAUDE_1M_WINDOW,
      percent: 20,
    });

    const metaFromKnown = readExternalAgentMetadata("claude", cwd, null, "context used: 30%", home, {
      knownTranscriptModel: "claude-sonnet-4-6[1m]",
    });
    expect(metaFromKnown.usage).toEqual({
      tokens: 300_000,
      contextWindow: CLAUDE_1M_WINDOW,
      percent: 30,
    });
  });
});
