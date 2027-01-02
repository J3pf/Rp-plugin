// Superlogical Rex backend (Linux/macOS/FreeBSD/Windows server with `rex` CLI).
import { sanitizeRexServer } from "../config.js";
import { HostError, isExternalCliLauncher, splitCommand } from "../validate.js";
export function parseRexVersion(out) {
    const m = /^\s*rex\s+([^\s]+)/im.exec(out);
    return m ? m[1] : null;
}
export function rexSessionLabel(name, spawnId) {
    const suffix = spawnId.slice(-4).toLowerCase();
    const base = name.replace(/^[-\s]+/, "").trim() || "rp";
    const maxBase = Math.max(1, 128 - suffix.length - 1);
    return `${base.slice(0, maxBase)}-${suffix}`;
}
export function parseRexCreated(stdout) {
    try {
        const parsed = JSON.parse(stdout);
        if (!parsed || typeof parsed !== "object")
            return null;
        const sessionId = typeof parsed.session_id === "string" && parsed.session_id ? parsed.session_id : null;
        const firstWin = Array.isArray(parsed.initial_windows) ? parsed.initial_windows[0] : undefined;
        const windowId = typeof firstWin?.window_id === "string" && firstWin.window_id ? firstWin.window_id : null;
        const blockId = Array.isArray(firstWin?.block_ids) && typeof firstWin.block_ids[0] === "string" && firstWin.block_ids[0]
            ? firstWin.block_ids[0]
            : null;
        if (!sessionId || !blockId)
            return null;
        return { sessionId, windowId, blockId };
    }
    catch {
        return null;
    }
}
export class RexBackend {
    d;
    name = "rex";
    constructor(d) {
        this.d = d;
    }
    serverArgs() {
        const server = sanitizeRexServer(this.d.rexServer);
        return server ? ["-S", server] : [];
    }
    async detect() {
        const r = await this.d.run("rex", ["version"]);
        if (r.code !== 0)
            return null;
        return parseRexVersion(r.stdout);
    }
    async spawn(req) {
        const parts = req.launcherArgs ?? splitCommand(req.launcherCommand);
        const cmd = parts.length ? parts : ["pi"];
        const label = rexSessionLabel(req.name, req.spawnId);
        const cmdArgs = this.d.platform === "win32"
            ? isExternalCliLauncher(cmd)
                ? cmd
                : [...cmd, "--rp-spawn-id", req.spawnId]
            : ["env", `RP_SPAWN_ID=${req.spawnId}`, ...cmd];
        const args = [...this.serverArgs(), "new", label, "-c", req.cwd, "--json", "--", ...cmdArgs];
        const r = await this.d.run("rex", args);
        if (r.code !== 0)
            throw new HostError("internal", `rex failed: ${(r.stderr || r.stdout).trim()}`);
        const loc = parseRexCreated(r.stdout);
        if (!loc)
            throw new HostError("internal", "rex returned unexpected session payload");
        return {
            spawnId: req.spawnId,
            backend: "rex",
            herdr: null,
            tmuxSession: null,
            rex: loc,
            createdAt: Date.now(),
            name: req.name,
        };
    }
    async kill(rec) {
        if (!rec.rex?.sessionId)
            return;
        const r = await this.d.run("rex", [...this.serverArgs(), "kill", "--", rec.rex.sessionId]);
        if (r.code !== 0) {
            const msg = `${r.stderr}\n${r.stdout}`.trim();
            if (/not found|no session|no such session|already exited|does not exist/i.test(msg))
                return;
            throw new HostError("internal", `rex kill failed: ${msg || `exit ${r.code}`}`);
        }
    }
    async closeBlock(blockId) {
        const r = await this.d.run("rex", [...this.serverArgs(), "block", "close", "--", blockId]);
        if (r.code === 0)
            return { ok: true, error: null };
        const msg = `${r.stderr}\n${r.stdout}`.trim();
        if (/not found|no block/i.test(msg))
            return { ok: false, error: "pane_not_found" };
        return { ok: false, error: msg.slice(0, 200) || "rex_close_failed" };
    }
}
