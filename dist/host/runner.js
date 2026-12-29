import { execFile } from "node:child_process";
import { errMsg } from "../shared/util.js";
export const run = (cmd, args, opts = {}) => new Promise((resolve) => {
    const timeoutMs = opts.timeoutMs ?? 15_000;
    let settled = false;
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
        clearTimeout(killTimer);
        if (err) {
            const rawCode = err.code;
            const code = typeof rawCode === "number" ? rawCode : -1;
            const spawnErrorCode = typeof rawCode === "string" ? rawCode : undefined;
            const killed = Boolean(err.killed);
            const signal = err.signal;
            const timedOut = killed && Boolean(signal);
            resolve({
                code,
                stdout: String(stdout ?? ""),
                stderr: String(stderr || errMsg(err)),
                ...(spawnErrorCode ? { spawnErrorCode } : {}),
                ...(timedOut ? { timedOut: true } : {}),
            });
        }
        else {
            resolve({ code: 0, stdout: String(stdout), stderr: String(stderr) });
        }
    });
    const killTimer = setTimeout(() => {
        if (settled)
            return;
        settled = true;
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
