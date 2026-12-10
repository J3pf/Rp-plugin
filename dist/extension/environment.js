import fs from "node:fs";
import path from "node:path";
/** Resolve host UI classification combining static environment hints with Pi's runtime mode (`rpc` vs `tui`). */
export function detectHostUi(env, mode) {
    if (env.launcher === "gentle-shell" && env.gentleDesktopHost && (mode === undefined || mode === "rpc")) {
        return "gentle-desktop";
    }
    if (env.gentleServerHost) {
        return "gentle-server";
    }
    if (env.launcher === "gentle-shell" && mode === "rpc" && !env.gentleDesktopHost) {
        return "gentle-server";
    }
    return "terminal";
}
/** Everything detectable from the process environment alone (no Pi API needed). */
export function detectStaticEnv(env = process.env, platform = process.platform) {
    const agentDir = env.PI_CODING_AGENT_DIR ?? "";
    const normalized = agentDir.replace(/\\/g, "/");
    const gentleDesktopHost = env.GENTLE_SHELL_INTERACTIVE_HOST === "1";
    const gentleServerHost = !gentleDesktopHost && (env.GENTLE_SHELL_SERVER === "1" || env.GENTLE_SHELL_HEADLESS === "1");
    const viaGentleShell = !!env.GENTLE_SHELL_USER_PI_HOME ||
        gentleServerHost ||
        /(^|\/)\.gentle-shell\/agent\/?$/.test(normalized) ||
        path.basename(path.dirname(normalized)) === ".gentle-shell";
    const launcher = viaGentleShell ? "gentle-shell" : "pi";
    const inHerdr = env.HERDR_ENV === "1" && !!env.HERDR_PANE_ID;
    const rexBlockId = env.REX_BLOCK || null;
    return {
        isGentleChild: env.GENTLE_PI_AGENTS_CHILD === "1",
        launcher,
        gentleDesktopHost,
        gentleServerHost,
        hostUi: detectHostUi({ launcher, gentleDesktopHost, gentleServerHost }),
        herdr: inHerdr
            ? {
                paneId: env.HERDR_PANE_ID,
                tabId: env.HERDR_TAB_ID ?? null,
                workspaceId: env.HERDR_WORKSPACE_ID ?? null,
                session: env.HERDR_SESSION ?? null,
            }
            : null,
        rex: rexBlockId ? { blockId: rexBlockId } : null,
        spawnId: env.RP_SPAWN_ID || null,
        platform,
    };
}
function defaultIsNullStdinFd() {
    try {
        return fs.fstatSync(0).isCharacterDevice();
    }
    catch {
        return false;
    }
}
/**
 * Detects ephemeral `--mode rpc --no-session` prewarm runs (such as Gentle Shell Desktop's
 * `LaunchSpec::prewarm`, which closes stdin via `Stdio::null()` to warm extension caches).
 * Real RPC sessions use a piped stdin (`isFIFO`), so they are never skipped.
 */
export function isEphemeralRpcPrewarm(ctx, opts = {}) {
    if (ctx.mode !== "rpc")
        return false;
    let sessionFile;
    try {
        sessionFile = ctx.sessionManager?.getSessionFile?.() ?? null;
    }
    catch {
        sessionFile = null;
    }
    if (sessionFile)
        return false;
    const stdin = opts.stdin ?? process.stdin;
    if (!stdin)
        return true;
    if (stdin.readableEnded || stdin.destroyed)
        return true;
    if (stdin.isTTY)
        return false;
    return (opts.isNullFd ?? defaultIsNullStdinFd)();
}
/** Parse the footer status gentle-pi publishes: "Permissions: AUTO|NORMAL|YOLO|SUPER-YOLO" (COMPATIBILIDAD P5). */
export function parseGentleMode(text) {
    if (!text)
        return "unknown";
    const m = /permissions:\s*(super-yolo|auto|normal|yolo)/i.exec(text);
    return m ? m[1].toLowerCase() : "unknown";
}
export const GENTLE_ASK_TOOLS = ["ask_user_choice", "ask_user_question"];
export function isAskLikeTool(name) {
    return /^ask_user/i.test(name) || /^question/i.test(name);
}
