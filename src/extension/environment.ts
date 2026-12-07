import fs from "node:fs";
import path from "node:path";
import type { GentleMode } from "../shared/protocol.ts";

export type { GentleMode };
export type Launcher = "pi" | "gentle-shell";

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
  herdr: HerdrLocation | null;
  rex?: RexLocation | null;
  spawnId: string | null;
  platform: NodeJS.Platform;
}

/** Everything detectable from the process environment alone (no Pi API needed). */
export function detectStaticEnv(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): StaticEnv {
  const agentDir = env.PI_CODING_AGENT_DIR ?? "";
  const normalized = agentDir.replace(/\\/g, "/");
  const viaGentleShell =
    !!env.GENTLE_SHELL_USER_PI_HOME || /(^|\/)\.gentle-shell\/agent\/?$/.test(normalized) || path.basename(path.dirname(normalized)) === ".gentle-shell";
  const inHerdr = env.HERDR_ENV === "1" && !!env.HERDR_PANE_ID;
  const rexBlockId = env.REX_BLOCK || null;
  return {
    isGentleChild: env.GENTLE_PI_AGENTS_CHILD === "1",
    launcher: viaGentleShell ? "gentle-shell" : "pi",
    gentleDesktopHost: env.GENTLE_SHELL_INTERACTIVE_HOST === "1",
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
