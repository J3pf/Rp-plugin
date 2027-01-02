import { execFile } from "node:child_process";
import { errMsg } from "../shared/util.js";
export const run = (cmd, args, opts = {}) => new Promise((resolve) => {
    const abortSignal = opts.signal;
    if (abortSignal?.aborted) {
        resolve({ code: -1, stdout: "", stderr: "command aborted", aborted: true });
        return;
    }
    const timeoutMs = opts.timeoutMs ?? 15_000;
    let settled = false;
    let abortKillTimer = null;
    const cleanup = () => {
        clearTimeout(killTimer);
        if (abortKillTimer) {
            clearTimeout(abortKillTimer);
            abortKillTimer = null;
        }
        abortSignal?.removeEventListener("abort", onAbort);
    };
    const child = execFile(cmd, args, {
        cwd: opts.cwd,
        env: opts.env ? (opts.replaceEnv ? opts.env : { ...process.env, ...opts.env }) : process.env,
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: opts.maxBuffer ?? 4 * 1024 * 1024,
    }, (err, stdout, stderr) => {
        if (settled)
            return;
        settled = true;
        cleanup();
        if (err) {
            const rawCode = err.code;
            const code = typeof rawCode === "number" ? rawCode : -1;
            const spawnErrorCode = typeof rawCode === "string" ? rawCode : undefined;
            const killed = Boolean(err.killed);
            const signal = err.signal;
            const timedOut = killed && Boolean(signal) && !abortSignal?.aborted;
            resolve({
                code,
                stdout: String(stdout ?? ""),
                stderr: String(stderr || errMsg(err)),
                ...(spawnErrorCode ? { spawnErrorCode } : {}),
                ...(timedOut ? { timedOut: true } : {}),
                ...(abortSignal?.aborted ? { aborted: true } : {}),
            });
        }
        else {
            resolve({ code: 0, stdout: String(stdout), stderr: String(stderr) });
        }
    });
    const onAbort = () => {
        if (settled)
            return;
        settled = true;
        cleanup();
        try {
            child.kill("SIGTERM");
        }
        catch {
            /* ignore */
        }
        abortKillTimer = setTimeout(() => {
            try {
                if (child.exitCode === null && child.signalCode === null)
                    child.kill("SIGKILL");
            }
            catch {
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
        if (settled)
            return;
        settled = true;
        cleanup();
        try {
            child.kill("SIGKILL");
        }
        catch {
            /* ignore */
        }
        resolve({ code: -1, stdout: "", stderr: "command timed out (SIGKILL)", timedOut: true });
    }, timeoutMs + 2_000);
    killTimer.unref?.();
});
