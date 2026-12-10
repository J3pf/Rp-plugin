import fs from "node:fs";
import path from "node:path";
import type { GentleMode } from "../shared/protocol.ts";

export type { GentleMode };
export type Launcher = "pi" | "gentle-shell";
export type GentleHostUi = "gentle-desktop" | "gentle-server" | "terminal";

export interface HerdrLocation {
  paneId: string;
  tabId: string | null;
  workspaceId: string | null;
  session: string | null;
}

export interface RexLocation {
  blockId: string;
}

export interface StaticEnv {
  isGentleChild: boolean;
  launcher: Launcher;
  /** True when launched by an interactive RPC host such as Gentle Shell Desktop (`GENTLE_SHELL_INTERACTIVE_HOST=1`). */
  gentleDesktopHost: boolean;
  /** True when launched by a headless Gentle Shell RPC server (`GENTLE_SHELL_SERVER=1` or `GENTLE_SHELL_HEADLESS=1`). */
  gentleServerHost: boolean;
  /** Resolved host UI environment detectable from process env alone (`"gentle-desktop"`, `"gentle-server"`, or `"terminal"`). */
  hostUi: GentleHostUi;
  herdr: HerdrLocation | null;
  rex?: RexLocation | null;
  spawnId: string | null;
  platform: NodeJS.Platform;
}

/** Resolve host UI classification combining static environment hints with Pi's runtime mode (`rpc` vs `tui`). */
export function detectHostUi(
  env: Pick<StaticEnv, "launcher" | "gentleDesktopHost" | "gentleServerHost">,
  mode?: string,
): GentleHostUi {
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
export function detectStaticEnv(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): StaticEnv {
  const agentDir = env.PI_CODING_AGENT_DIR ?? "";
  const normalized = agentDir.replace(/\\/g, "/");
  const gentleDesktopHost = env.GENTLE_SHELL_INTERACTIVE_HOST === "1";
  const gentleServerHost = !gentleDesktopHost && (env.GENTLE_SHELL_SERVER === "1" || env.GENTLE_SHELL_HEADLESS === "1");
  const viaGentleShell =
    !!env.GENTLE_SHELL_USER_PI_HOME ||
    gentleServerHost ||
    /(^|\/)\.gentle-shell\/agent\/?$/.test(normalized) ||
    path.basename(path.dirname(normalized)) === ".gentle-shell";
  const launcher: Launcher = viaGentleShell ? "gentle-shell" : "pi";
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
          paneId: env.HERDR_PANE_ID!,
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

export interface PrewarmCheckOpts {
  stdin?: Pick<NodeJS.ReadStream, "isTTY" | "readableEnded" | "destroyed">;
  isNullFd?: () => boolean;
}

function defaultIsNullStdinFd(): boolean {
  try {
    return fs.fstatSync(0).isCharacterDevice();
  } catch {
    return false;
  }
}

/**
 * Detects ephemeral `--mode rpc --no-session` prewarm runs (such as Gentle Shell Desktop's
 * `LaunchSpec::prewarm`, which closes stdin via `Stdio::null()` to warm extension caches).
 * Real RPC sessions use a piped stdin (`isFIFO`), so they are never skipped.
 */
export function isEphemeralRpcPrewarm(
  ctx: { mode?: string; sessionManager?: { getSessionFile?: () => string | null | undefined } },
  opts: PrewarmCheckOpts = {},
): boolean {
  if (ctx.mode !== "rpc") return false;
  let sessionFile: string | null | undefined;
  try {
    sessionFile = ctx.sessionManager?.getSessionFile?.() ?? null;
  } catch {
    sessionFile = null;
  }
  if (sessionFile) return false;
  const stdin = opts.stdin ?? process.stdin;
  if (!stdin) return true;
  if (stdin.readableEnded || stdin.destroyed) return true;
  if (stdin.isTTY) return false;
  return (opts.isNullFd ?? defaultIsNullStdinFd)();
}

/** Parse the footer status gentle-pi publishes: "Permissions: AUTO|NORMAL|YOLO|SUPER-YOLO" (COMPATIBILIDAD P5). */
export function parseGentleMode(text: string | undefined): GentleMode {
  if (!text) return "unknown";
  const m = /permissions:\s*(super-yolo|auto|normal|yolo)/i.exec(text);
  return m ? (m[1]!.toLowerCase() as GentleMode) : "unknown";
}

export const GENTLE_ASK_TOOLS = ["ask_user_choice", "ask_user_question"] as const;

export function isAskLikeTool(name: string): boolean {
  return /^ask_user/i.test(name) || /^question/i.test(name);
}
