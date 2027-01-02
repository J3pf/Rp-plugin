import fs from "node:fs";
import path from "node:path";
import { realpathNative } from "../shared/path-guard.ts";
import { atomicWriteFileSync, errMsg } from "../shared/util.ts";
import { expandHome, hostConfigPath } from "../shared/platform.ts";
import { type ServeConfig, TUNNEL_PROVIDERS } from "./serve/index.ts";

export type BackendName = "herdr" | "rex" | "tmux" | "wt" | "console" | "acp";
export type BackendSetting = "auto" | BackendName;

export interface HostConfig {
  roots: string[];
  backend: BackendSetting;
  launchers: Record<string, string>;
  defaultLauncher: string;
  herdrSession: string | null;
  rexServer?: string | null;
  quotaEnabled: boolean;
  quotaCommand: string;
  quotaIntervalSec: number;
  serve: ServeConfig;
}

export const DEFAULT_HOST_CONFIG: HostConfig = {
  roots: ["~/proyectos"],
  backend: "auto",
  launchers: { "gentle-shell": "gentle-shell", pi: "pi", agy: "agy", claude: "claude", codex: "codex" },
  defaultLauncher: "gentle-shell",
  herdrSession: null,
  rexServer: null,
  quotaEnabled: true,
  quotaCommand: "piquota --json --incidents",
  quotaIntervalSec: 300,
  serve: {
    tunnel: "cloudflared",
    relayCommand: null,
    relayPath: null,
    dataDir: null,
    lanHost: null,
    tunnelToken: null,
    publicUrl: null,
    tlsCert: null,
    tlsKey: null,
  },
};

const BACKENDS: BackendSetting[] = ["auto", "herdr", "rex", "tmux", "wt", "console", "acp"];

/** Validate optional `rex hosts` server name for safe `-S <server>` CLI forwarding (rejects flag injection and control/whitespace chars). */
export function sanitizeRexServer(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) return null;
  if (trimmed.startsWith("-")) return null;
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return trimmed;
}

export function normalizeHostConfig(raw: any, home?: string): HostConfig {
  const r = raw && typeof raw === "object" ? raw : {};
  const d = DEFAULT_HOST_CONFIG;
  const launchersIn = r.launchers && typeof r.launchers === "object" ? r.launchers : d.launchers;
  const launchers: Record<string, string> = {};
  for (const [k, v] of Object.entries(launchersIn)) if (typeof v === "string" && v.trim()) launchers[k] = v.trim();
  if (!Object.keys(launchers).length) Object.assign(launchers, d.launchers);
  const defaultLauncher = typeof r.defaultLauncher === "string" && launchers[r.defaultLauncher] ? r.defaultLauncher : (launchers[d.defaultLauncher] ? d.defaultLauncher : Object.keys(launchers)[0]!);
  const rootsIn: string[] = Array.isArray(r.roots) && r.roots.every((x: unknown) => typeof x === "string") && r.roots.length ? r.roots : d.roots;
  const quotaEnabled = typeof r.quotaEnabled === "boolean" ? r.quotaEnabled : d.quotaEnabled;
  const quotaCommand = typeof r.quotaCommand === "string" && r.quotaCommand.trim() ? r.quotaCommand.trim() : d.quotaCommand;
  const quotaIntervalSec = typeof r.quotaIntervalSec === "number" && Number.isFinite(r.quotaIntervalSec) ? Math.max(0, Math.floor(r.quotaIntervalSec)) : d.quotaIntervalSec;
  const serveIn = r.serve && typeof r.serve === "object" ? r.serve : {};
  const rawTunnel = typeof serveIn.tunnel === "string" ? serveIn.tunnel.trim().toLowerCase() : "";
  const tunnel = TUNNEL_PROVIDERS.includes(rawTunnel as (typeof TUNNEL_PROVIDERS)[number])
    ? (rawTunnel as (typeof TUNNEL_PROVIDERS)[number])
    : d.serve.tunnel;
  const serve: ServeConfig = {
    tunnel,
    relayCommand: typeof serveIn.relayCommand === "string" && serveIn.relayCommand.trim() ? serveIn.relayCommand.trim() : null,
    relayPath: typeof serveIn.relayPath === "string" && serveIn.relayPath.trim() ? path.resolve(expandHome(serveIn.relayPath.trim(), home)) : null,
    dataDir: typeof serveIn.dataDir === "string" && serveIn.dataDir.trim() ? path.resolve(expandHome(serveIn.dataDir.trim(), home)) : null,
    lanHost: typeof serveIn.lanHost === "string" && serveIn.lanHost.trim() ? serveIn.lanHost.trim() : null,
    tunnelToken: typeof serveIn.tunnelToken === "string" && serveIn.tunnelToken.trim() ? serveIn.tunnelToken.trim() : null,
    publicUrl: typeof serveIn.publicUrl === "string" && serveIn.publicUrl.trim() ? serveIn.publicUrl.trim() : null,
    tlsCert: typeof serveIn.tlsCert === "string" && serveIn.tlsCert.trim() ? path.resolve(expandHome(serveIn.tlsCert.trim(), home)) : null,
    tlsKey: typeof serveIn.tlsKey === "string" && serveIn.tlsKey.trim() ? path.resolve(expandHome(serveIn.tlsKey.trim(), home)) : null,
  };
  return {
    roots: rootsIn.map((p) => path.resolve(expandHome(p, home))),
    backend: BACKENDS.includes(r.backend) ? r.backend : d.backend,
    launchers,
    defaultLauncher,
    herdrSession: typeof r.herdrSession === "string" && r.herdrSession ? r.herdrSession : null,
    rexServer: sanitizeRexServer(r.rexServer),
    quotaEnabled,
    quotaCommand,
    quotaIntervalSec,
    serve,
  };
}

/** Usual project folders, most specific first; the default `~/proyectos` is only a guess. */
const COMMON_ROOTS = ["~/proyectos", "~/Projects", "~/projects", "~/dev", "~/code", "~/src", "~/workspace", "~/repos", "~/Developer"];

/**
 * When the roots are still the shipped default and that folder does not exist, use every usual
 * project folder that does (deduplicated by real path, so `~/Projects` and `~/projects` on a
 * case-insensitive disk count once). Roots the user chose explicitly are never replaced.
 */
export function withDetectedRoots(cfg: HostConfig, home?: string): HostConfig {
  const isDefault = cfg.roots.length === DEFAULT_HOST_CONFIG.roots.length && cfg.roots.every((r, i) => r === path.resolve(expandHome(DEFAULT_HOST_CONFIG.roots[i]!, home)));
  if (!isDefault || cfg.roots.some((r) => fs.existsSync(r))) return cfg;
  const found = new Map<string, string>();
  for (const c of COMMON_ROOTS) {
    const dir = path.resolve(expandHome(c, home));
    try {
      if (fs.statSync(dir).isDirectory()) {
        const real = realpathNative(dir); // native: also folds case on case-insensitive disks
        if (!found.has(real)) found.set(real, dir);
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "EACCES" && code !== "EPERM") {
        throw err;
      }
    }
  }
  return found.size ? { ...cfg, roots: [...found.values()] } : cfg;
}

/** Human hint when no configured root exists on disk (the phone's folder picker would be empty). */
export const NO_ROOTS_HINT = "no project folder found: run `rp-host roots add <path>` on the PC";

export function missingRoots(cfg: HostConfig): boolean {
  return !cfg.roots.some((r) => fs.existsSync(r));
}

function readRawHostConfig(p: string): Record<string, unknown> {
  let text: string;
  try {
    text = fs.readFileSync(p, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return {};
    throw new Error(`could not read host.json at ${p} (${errMsg(err)}); refusing to overwrite it`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`host.json at ${p} is malformed JSON (${errMsg(err)}); refusing to overwrite it`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`host.json at ${p} must be a JSON object; refusing to overwrite it`);
  }
  return raw as Record<string, unknown>;
}

function writeRawHostConfig(p: string, raw: Record<string, unknown>): void {
  atomicWriteFileSync(p, JSON.stringify(raw, null, 2) + "\n", 0o600);
}

/** Roots written in the file, minus the untouched default when it is missing on disk (it is only a guess). */
function explicitRoots(raw: Record<string, unknown>, home?: string): string[] {
  const roots = Array.isArray(raw.roots) && raw.roots.every((x) => typeof x === "string") ? (raw.roots as string[]) : [];
  const dflt = DEFAULT_HOST_CONFIG.roots.map((r) => path.resolve(expandHome(r, home)));
  const isDefault = roots.length === dflt.length && roots.every((r, i) => path.resolve(expandHome(r, home)) === dflt[i]);
  return isDefault && !dflt.some((d) => fs.existsSync(d)) ? [] : roots;
}

/** Adds an existing directory to `roots` in host.json, keeping every other setting. Returns the resulting roots. */
export function addRoot(p: string, dir: string, home?: string): string[] {
  const abs = path.resolve(expandHome(dir, home));
  let st: fs.Stats;
  try {
    st = fs.statSync(abs);
  } catch {
    throw new Error(`not found: ${abs}`);
  }
  if (!st.isDirectory()) throw new Error(`not a directory: ${abs}`);
  if (abs === path.parse(abs).root) throw new Error("refusing to use the filesystem root as a project folder");
  const raw = readRawHostConfig(p);
  const real = realpathNative(abs);
  const roots = explicitRoots(raw, home);
  if (!roots.some((r) => { try { return realpathNative(path.resolve(expandHome(r, home))) === real; } catch { return false; } })) roots.push(abs);
  writeRawHostConfig(p, { ...raw, roots });
  return roots.map((r) => path.resolve(expandHome(r, home)));
}

function canonicalRootKey(dir: string, platform: NodeJS.Platform = process.platform): string {
  let resolved = dir;
  try {
    resolved = realpathNative(dir);
  } catch {
    // Folder may no longer exist on disk; fall back to lexical resolved path.
  }
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** Removes a root from host.json. Returns the resulting roots (empty means "back to autodetect/default"). */
export function removeRoot(
  p: string,
  dir: string,
  home?: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const abs = path.resolve(expandHome(dir, home));
  const targetKey = canonicalRootKey(abs, platform);
  const raw = readRawHostConfig(p);
  const roots = explicitRoots(raw, home).filter((r) => {
    const resolved = path.resolve(expandHome(r, home));
    if (resolved === abs) return false;
    if (platform === "win32" && resolved.toLowerCase() === abs.toLowerCase()) return false;
    return canonicalRootKey(resolved, platform) !== targetKey;
  });
  const { roots: _old, ...rest } = raw;
  writeRawHostConfig(p, roots.length ? { ...rest, roots } : { roots: DEFAULT_HOST_CONFIG.roots, ...rest });
  return roots.map((r) => path.resolve(expandHome(r, home)));
}

export function loadHostConfig(env: NodeJS.ProcessEnv = process.env): {
  cfg: HostConfig;
  path: string;
  exists: boolean;
  error?: string;
} {
  const p = hostConfigPath(env);
  let text: string;
  try {
    text = fs.readFileSync(p, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { cfg: withDetectedRoots(normalizeHostConfig({})), path: p, exists: false };
    }
    return {
      cfg: withDetectedRoots(normalizeHostConfig({})),
      path: p,
      exists: true,
      error: `could not read host.json (${errMsg(err)})`,
    };
  }
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        cfg: withDetectedRoots(normalizeHostConfig({})),
        path: p,
        exists: true,
        error: "host.json root must be a JSON object",
      };
    }
    return { cfg: withDetectedRoots(normalizeHostConfig(parsed)), path: p, exists: true };
  } catch (err) {
    return {
      cfg: withDetectedRoots(normalizeHostConfig({})),
      path: p,
      exists: true,
      error: `malformed host.json (${errMsg(err)})`,
    };
  }
}

export function writeDefaultHostConfig(p: string): void {
  const body = {
    roots: DEFAULT_HOST_CONFIG.roots,
    backend: "auto",
    launchers: DEFAULT_HOST_CONFIG.launchers,
    defaultLauncher: DEFAULT_HOST_CONFIG.defaultLauncher,
    herdrSession: null,
    rexServer: null,
    quotaEnabled: DEFAULT_HOST_CONFIG.quotaEnabled,
    quotaCommand: DEFAULT_HOST_CONFIG.quotaCommand,
    quotaIntervalSec: DEFAULT_HOST_CONFIG.quotaIntervalSec,
  };
  atomicWriteFileSync(p, JSON.stringify(body, null, 2) + "\n", 0o600);
}
