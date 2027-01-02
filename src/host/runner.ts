import { execFile } from "node:child_process";
import { errMsg } from "../shared/util.ts";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  /** POSIX/Node spawn error code (e.g. "ENOENT", "EACCES") when process spawn failed. */
  spawnErrorCode?: string;
  /** True when execution was terminated due to timeout (SIGTERM or SIGKILL escalation). */
  timedOut?: boolean;
  /** True when execution was terminated via AbortSignal. */
  aborted?: boolean;
}
export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** When true, pass `env` directly instead of merging on top of `process.env`. */
  replaceEnv?: boolean;
  timeoutMs?: number;
  maxBuffer?: number;
  signal?: AbortSignal;
}
/** Runs a program without a shell. Never rejects: spawn errors come back as code -1. */
export type Runner = (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>;

export const run: Runner = (cmd, args, opts = {}) =>
  new Promise((resolve) => {
    const abortSignal = opts.signal;
    if (abortSignal?.aborted) {
      resolve({ code: -1, stdout: "", stderr: "command aborted", aborted: true });
      return;
    }
    const timeoutMs = opts.timeoutMs ?? 15_000;
    let settled = false;
    let abortKillTimer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = () => {
      clearTimeout(killTimer);
      if (abortKillTimer) {
        clearTimeout(abortKillTimer);
        abortKillTimer = null;
      }
      abortSignal?.removeEventListener("abort", onAbort);
    };
    const child = execFile(
      cmd,
      args,
      {
        cwd: opts.cwd,
        env: opts.env ? (opts.replaceEnv ? opts.env : { ...process.env, ...opts.env }) : process.env,
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: opts.maxBuffer ?? 4 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) {
          const rawCode = (err as NodeJS.ErrnoException).code;
          const code = typeof rawCode === "number" ? rawCode : -1;
          const spawnErrorCode = typeof rawCode === "string" ? rawCode : undefined;
          const killed = Boolean((err as { killed?: boolean }).killed);
          const signal = (err as { signal?: string | null }).signal;
          const timedOut = killed && Boolean(signal) && !abortSignal?.aborted;
          resolve({
            code,
            stdout: String(stdout ?? ""),
            stderr: String(stderr || errMsg(err)),
            ...(spawnErrorCode ? { spawnErrorCode } : {}),
            ...(timedOut ? { timedOut: true } : {}),
            ...(abortSignal?.aborted ? { aborted: true } : {}),
          });
        } else {
          resolve({ code: 0, stdout: String(stdout), stderr: String(stderr) });
        }
      },
    );
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        child.kill("SIGTERM");
      } catch {
        /* ignore */
      }
      abortKillTimer = setTimeout(() => {
        try {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
      }, 250);
      abortKillTimer.unref?.();
      child.once("exit", () => {
        if (abortKillTimer) {
          clearTimeout(abortKillTimer);
          abortKillTimer = null;
        }
      });
      resolve({ code: -1, stdout: "", stderr: "command aborted", aborted: true });
    };
    abortSignal?.addEventListener("abort", onAbort, { once: true });
    const killTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
      resolve({ code: -1, stdout: "", stderr: "command timed out (SIGKILL)", timedOut: true });
    }, timeoutMs + 2_000);
    killTimer.unref?.();
  });
