// Optional Gentle Shell Desktop (`gsd`) workspace discovery for `rp-host`.
// Primary source: `gsd workspace list --json` (no shell).
// Fallback source: `<dataDir>/gentle-shell-gpui/workspaces.json`.
// Security invariant: every returned workspace path is canonicalized and
// verified with `resolveWithinRoots(cfg, root)` — anything outside `cfg.roots`
// is silently dropped so host root confinement can never be bypassed.

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { HostConfig } from "./config.ts";
import { resolveWithinRoots } from "./validate.ts";

export interface HostWorkspace {
  name: string;
  path: string;
  active?: boolean;
  tabs?: number;
  source?: string;
}

export interface DiscoverWorkspacesOpts {
  redactContent?: boolean;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  execGsd?: () => Promise<string | null>;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 2_000;
const MAX_BUFFER_BYTES = 256 * 1024;
const MAX_WORKSPACES_FILE_BYTES = 512 * 1024;
const MAX_WORKSPACES = 64;
const MAX_NAME_LEN = 120;
const MAX_PATH_LEN = 1024;
const WORKSPACE_SOURCE = "gentle-shell-desktop";

interface RawWorkspaceCandidate {
  name: string;
  root: string;
  active?: boolean;
  tabs?: number;
}

function defaultExecGsd(timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "gsd",
      ["workspace", "list", "--json"],
      {
        timeout: timeoutMs,
        maxBuffer: MAX_BUFFER_BYTES,
        windowsHide: true,
      },
      (err, stdout) => {
        if (err || typeof stdout !== "string" || !stdout.trim()) {
          resolve(null);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

export function resolveGentleDesktopDataDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir: string = os.homedir(),
): string | null {
  const override = env.GENTLE_SHELL_GPUI_DATA_DIR?.trim();
  if (override) return override;
  const p = platform === "win32" ? path.win32 : path.posix;
  if (platform === "darwin") {
    return homeDir ? p.join(homeDir, "Library", "Application Support", "gentle-shell-gpui") : null;
  }
  if (platform === "win32") {
    const appData = env.APPDATA?.trim();
    if (appData) return p.join(appData, "gentle-shell-gpui");
    return homeDir ? p.join(homeDir, "AppData", "Roaming", "gentle-shell-gpui") : null;
  }
  const xdg = env.XDG_DATA_HOME?.trim();
  if (xdg) return p.join(xdg, "gentle-shell-gpui");
  return homeDir ? p.join(homeDir, ".local", "share", "gentle-shell-gpui") : null;
}

function parseGsdCliOutput(stdout: string): RawWorkspaceCandidate[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: RawWorkspaceCandidate[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const name = typeof rec.name === "string" ? rec.name.trim() : "";
    const root = typeof rec.root === "string" ? rec.root.trim() : "";
    if (!name || !root) continue;
    const active = typeof rec.active === "boolean" ? rec.active : undefined;
    const tabs = typeof rec.tabs === "number" && Number.isSafeInteger(rec.tabs) && rec.tabs >= 0 ? rec.tabs : undefined;
    out.push({ name, root, active, tabs });
  }
  return out;
}

function readSavedWorkspacesFile(filePath: string): RawWorkspaceCandidate[] {
  let st: fs.Stats;
  try {
    st = fs.statSync(filePath);
  } catch {
    return [];
  }
  if (!st.isFile() || st.size <= 0 || st.size > MAX_WORKSPACES_FILE_BYTES) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];
  const obj = parsed as { current?: unknown; workspaces?: unknown };
  if (!Array.isArray(obj.workspaces)) return [];
  const currentIdx =
    typeof obj.current === "number" && Number.isSafeInteger(obj.current) && obj.current >= 0 ? obj.current : -1;
  const out: RawWorkspaceCandidate[] = [];
  for (let i = 0; i < obj.workspaces.length; i++) {
    const item = obj.workspaces[i];
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const name = typeof rec.name === "string" ? rec.name.trim() : "";
    const root = typeof rec.root === "string" ? rec.root.trim() : "";
    if (!name || !root) continue;
    const tabs = Array.isArray(rec.tabs) ? rec.tabs.length : undefined;
    out.push({ name, root, active: i === currentIdx, tabs });
  }
  return out;
}

function filterAndProject(
  cfg: HostConfig,
  candidates: RawWorkspaceCandidate[],
  platform: NodeJS.Platform,
): HostWorkspace[] {
  const byPath = new Map<string, HostWorkspace>();
  for (const c of candidates) {
    if (byPath.size >= MAX_WORKSPACES) break;
    let resolved: string;
    try {
      resolved = resolveWithinRoots(cfg, c.root, platform);
    } catch {
      continue;
    }
    if (!resolved || resolved.length > MAX_PATH_LEN) continue;
    const key = platform === "win32" ? resolved.toLowerCase() : resolved;
    const existing = byPath.get(key);
    if (existing) {
      if (c.active) existing.active = true;
      continue;
    }
    const cleanName = c.name.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, MAX_NAME_LEN);
    if (!cleanName) continue;
    const entry: HostWorkspace = {
      name: cleanName,
      path: resolved,
      source: WORKSPACE_SOURCE,
    };
    if (c.active !== undefined) entry.active = c.active;
    if (c.tabs !== undefined) entry.tabs = c.tabs;
    byPath.set(key, entry);
  }
  return [...byPath.values()];
}

export async function discoverGentleWorkspaces(
  cfg: HostConfig,
  opts: DiscoverWorkspacesOpts = {},
): Promise<HostWorkspace[]> {
  if (opts.redactContent) return [];
  if (!cfg.roots || cfg.roots.length === 0) return [];

  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? os.homedir();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const execGsd = opts.execGsd ?? (() => defaultExecGsd(timeoutMs));
  let candidates: RawWorkspaceCandidate[] = [];
  try {
    const stdout = await execGsd();
    if (stdout) {
      candidates = parseGsdCliOutput(stdout);
    }
  } catch {
    candidates = [];
  }

  if (candidates.length === 0) {
    const dataDir = resolveGentleDesktopDataDir(env, platform, homeDir);
    if (dataDir) {
      const p = platform === "win32" ? path.win32 : path.posix;
      candidates = readSavedWorkspacesFile(p.join(dataDir, "workspaces.json"));
    }
  }

  return filterAndProject(cfg, candidates, platform);
}

export interface WorkspaceDiscoverer {
  (cfg: HostConfig, opts?: DiscoverWorkspacesOpts): Promise<HostWorkspace[]>;
  warm(cfg: HostConfig, opts?: DiscoverWorkspacesOpts): void;
}

export function createWorkspaceDiscoverer(ttlMs = 5_000): WorkspaceDiscoverer {
  let cached: { at: number; items: HostWorkspace[] } | null = null;
  let inFlight: Promise<HostWorkspace[]> | null = null;

  const refresh = (cfg: HostConfig, opts: DiscoverWorkspacesOpts = {}): Promise<HostWorkspace[]> => {
    if (inFlight) return inFlight;
    inFlight = discoverGentleWorkspaces(cfg, opts)
      .then((items) => {
        cached = { at: Date.now(), items };
        return items;
      })
      .catch(() => cached?.items ?? [])
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  };

  const fn = (async (cfg: HostConfig, opts: DiscoverWorkspacesOpts = {}): Promise<HostWorkspace[]> => {
    if (opts.redactContent) return [];
    const now = Date.now();
    if (cached) {
      if (now - cached.at >= ttlMs) {
        // Stale-while-revalidate: return cached immediately and refresh in background.
        void refresh(cfg, opts);
      }
      return cached.items;
    }
    return refresh(cfg, opts);
  }) as WorkspaceDiscoverer;

  fn.warm = (cfg: HostConfig, opts: DiscoverWorkspacesOpts = {}): void => {
    if (opts.redactContent) return;
    void refresh(cfg, opts);
  };

  return fn;
}
