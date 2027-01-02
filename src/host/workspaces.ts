// Optional Gentle Shell Desktop (`gsd`) workspace discovery for `rp-host`.
// Primary source: `gsd workspace list --json` (no shell).
// Fallback source: `<dataDir>/gentle-shell-gpui/workspaces.json`.
// Security invariant: every returned workspace path is canonicalized and
// verified with `resolveWithinRoots(cfg, root)` — anything outside `cfg.roots`
// is silently dropped so host root confinement can never be bypassed.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isBlockedSecretPath, realpathNative } from "../shared/path-guard.ts";
import type { HostWorkspace } from "../shared/protocol.ts";
import type { HostConfig } from "./config.ts";
import { run as execRunner } from "./runner.ts";
import { resolveWithinRoots } from "./validate.ts";

export type { HostWorkspace };

export interface DiscoverWorkspacesOpts {
  redactContent?: boolean;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  execGsd?: () => Promise<string | null>;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 2_000;
const DEFAULT_MAX_STALE_MS = 60_000;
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

async function defaultExecGsd(timeoutMs: number): Promise<string | null> {
  const res = await execRunner("gsd", ["workspace", "list", "--json"], {
    timeoutMs,
    maxBuffer: MAX_BUFFER_BYTES,
  });
  if (res.code !== 0 || !res.stdout.trim()) return null;
  return res.stdout;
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

function parseGsdCliOutput(stdout: string): RawWorkspaceCandidate[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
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
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(filePath, flags);
  } catch {
    return [];
  }
  let rawText: string;
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_WORKSPACES_FILE_BYTES) return [];
    const buf = Buffer.allocUnsafe(st.size + 1);
    let offset = 0;
    while (offset < buf.length) {
      const n = fs.readSync(fd, buf, offset, buf.length - offset, offset);
      if (n <= 0) break;
      offset += n;
      if (offset > MAX_WORKSPACES_FILE_BYTES) return [];
    }
    rawText = buf.subarray(0, offset).toString("utf8");
  } catch {
    return [];
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      /* ignore */
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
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
    if (isBlockedSecretPath(resolved, platform)) continue;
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
  let gsdSucceeded = false;
  try {
    const stdout = await execGsd();
    if (stdout !== null) {
      const parsed = parseGsdCliOutput(stdout);
      if (parsed !== null) {
        candidates = parsed;
        gsdSucceeded = true;
      }
    }
  } catch {
    candidates = [];
    gsdSucceeded = false;
  }

  if (!gsdSucceeded) {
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

export interface WorkspaceDiscovererOptions {
  maxStaleMs?: number;
  now?: () => number;
}

function canonicalRootsKey(cfg: HostConfig, platform: NodeJS.Platform): string {
  const p = platform === "win32" ? path.win32 : path.posix;
  const resolvePath = platform === process.platform ? path.resolve : p.resolve;
  const canonical = (cfg.roots ?? []).map((r) => {
    const abs = resolvePath(r);
    let resolved = abs;
    try {
      resolved = realpathNative(abs);
    } catch {
      /* keep lexical abs */
    }
    return platform === "win32" ? resolved.toLowerCase() : resolved;
  });
  canonical.sort();
  return JSON.stringify(canonical);
}

function cloneWorkspaces(items: HostWorkspace[]): HostWorkspace[] {
  return items.map((item) => ({ ...item }));
}

export function createWorkspaceDiscoverer(
  ttlMs = 5_000,
  discovererOpts: WorkspaceDiscovererOptions = {},
): WorkspaceDiscoverer {
  const maxStaleMs = Math.max(ttlMs, discovererOpts.maxStaleMs ?? DEFAULT_MAX_STALE_MS);
  const now = discovererOpts.now ?? Date.now;
  let cached: { key: string; at: number; items: HostWorkspace[] } | null = null;
  let inFlight: { key: string; promise: Promise<HostWorkspace[]> } | null = null;

  const refresh = (cfg: HostConfig, opts: DiscoverWorkspacesOpts, key: string): Promise<HostWorkspace[]> => {
    if (inFlight && inFlight.key === key) return inFlight.promise;
    const promise = discoverGentleWorkspaces(cfg, opts)
      .then((items) => {
        const copied = cloneWorkspaces(items);
        if (!inFlight || inFlight.promise === promise) {
          cached = { key, at: now(), items: copied };
        }
        return copied;
      })
      .catch(() => {
        if (cached && cached.key === key && now() - cached.at < maxStaleMs) {
          return cloneWorkspaces(cached.items);
        }
        return [];
      })
      .finally(() => {
        if (inFlight?.promise === promise) {
          inFlight = null;
        }
      });
    inFlight = { key, promise };
    return promise;
  };

  const fn = (async (cfg: HostConfig, opts: DiscoverWorkspacesOpts = {}): Promise<HostWorkspace[]> => {
    if (opts.redactContent) return [];
    const platform = opts.platform ?? process.platform;
    const key = canonicalRootsKey(cfg, platform);
    const ts = now();
    if (cached && cached.key === key) {
      const age = ts - cached.at;
      if (age < maxStaleMs) {
        if (age >= ttlMs) {
          // Stale-while-revalidate: return cached copy immediately and refresh in background.
          void refresh(cfg, opts, key);
        }
        return cloneWorkspaces(cached.items);
      }
      cached = null;
    } else if (cached && cached.key !== key) {
      cached = null;
    }
    return cloneWorkspaces(await refresh(cfg, opts, key));
  }) as WorkspaceDiscoverer;

  fn.warm = (cfg: HostConfig, opts: DiscoverWorkspacesOpts = {}): void => {
    if (opts.redactContent) return;
    const platform = opts.platform ?? process.platform;
    const key = canonicalRootsKey(cfg, platform);
    void refresh(cfg, opts, key);
  };

  return fn;
}
