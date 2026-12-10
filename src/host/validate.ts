// Validation of everything that comes from the phone: it can choose a directory under `roots` and a launcher key, nothing else.
import fs from "node:fs";
import path from "node:path";
import { NO_ROOTS_HINT, missingRoots, type HostConfig } from "./config.ts";
import { SAFE_CONV_ID_RE, splitCommand } from "../shared/util.ts";

export { splitCommand };

export class HostError extends Error {
  constructor(public code: "bad_request" | "not_found" | "conflict" | "internal", message: string) {
    super(message);
  }
}

export function isInside(root: string, target: string, platform: NodeJS.Platform = process.platform): boolean {
  const p = platform === "win32" ? path.win32 : path.posix;
  const r = platform === "win32" ? root.toLowerCase() : root;
  const t = platform === "win32" ? target.toLowerCase() : target;
  const rel = p.relative(r, t);
  return rel === "" || (!rel.startsWith("..") && !p.isAbsolute(rel));
}

/** Canonicalize with realpath and require the result to live under one of the roots without leaking outside existence/type. */
export function resolveWithinRoots(cfg: HostConfig, requested: string, platform: NodeJS.Platform = process.platform): string {
  if (typeof requested !== "string" || !requested || requested.includes("\0")) throw new HostError("bad_request", "invalid path");
  const p = platform === "win32" ? path.win32 : path.posix;
  const resolvePath = platform === process.platform ? path.resolve : p.resolve;

  const lexicalRoots: string[] = [];
  const canonicalRoots: string[] = [];
  for (const r of cfg.roots) {
    const absRoot = resolvePath(r);
    lexicalRoots.push(absRoot);
    try {
      const realRoot = fs.realpathSync(absRoot);
      canonicalRoots.push(realRoot);
      if (realRoot !== absRoot) lexicalRoots.push(realRoot);
    } catch {
      canonicalRoots.push(absRoot);
    }
  }

  const resolvedRequested = resolvePath(requested);
  const lexicallyInside = lexicalRoots.some((r) => isInside(r, resolvedRequested, platform));

  let real: string;
  try {
    real = fs.realpathSync(resolvedRequested);
  } catch {
    // Existence must not leak from outside the workspace: only a lexically-inside path earns the
    // distinct not_found answer.
    if (!lexicallyInside) throw new HostError("bad_request", "path is outside the allowed roots");
    throw new HostError("not_found", "directory does not exist");
  }
  // Decide on the realpath, not only on the lexical form: a cwd or root reached through a symlinked
  // ancestor (/var -> /private/var on macOS, /home -> /mnt/home elsewhere) is still inside the roots,
  // and a path whose realpath escapes them is still an escape.
  if (!canonicalRoots.some((r) => isInside(r, real, platform))) {
    throw new HostError("bad_request", "path is outside the allowed roots");
  }

  let st: fs.Stats;
  try {
    st = fs.statSync(real);
  } catch {
    throw new HostError("not_found", "directory does not exist");
  }
  if (!st.isDirectory()) throw new HostError("bad_request", "not a directory");
  return real;
}

export function listDirs(cfg: HostConfig, requested: string): { path: string; dirs: string[] } {
  if (!requested || requested === "/") {
    if (missingRoots(cfg)) throw new HostError("not_found", NO_ROOTS_HINT);
    return { path: "", dirs: cfg.roots.filter((r) => fs.existsSync(r)) };
  }
  const real = resolveWithinRoots(cfg, requested);
  const dirs = fs
    .readdirSync(real, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b))
    .slice(0, 500);
  return { path: real, dirs };
}

/** Returns true when a parsed launcher command targets an external CLI (Claude Code, Codex, or Agy) rather than Pi. */
export function isExternalCliLauncher(parts: readonly string[]): boolean {
  const bin = path.basename(parts[0] ?? "").replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase();
  return bin === "claude" || bin === "codex" || bin === "agy";
}

/** The phone sends a launcher *key*, never a command. */
export function resolveLauncher(cfg: HostConfig, key: string | undefined): { key: string; command: string } {
  let k = key ?? cfg.defaultLauncher;
  if (!Object.prototype.hasOwnProperty.call(cfg.launchers, k)) {
    if (
      (k === "gentle-shell-desktop" || k === "gentle-shell-server") &&
      Object.prototype.hasOwnProperty.call(cfg.launchers, "gentle-shell")
    ) {
      k = "gentle-shell";
    } else {
      throw new HostError("bad_request", `unknown launcher "${k}"`);
    }
  }
  return { key: k, command: cfg.launchers[k]! };
}

function cleanLabelValue(value: string | undefined): string {
  return (value ?? "")
    .replace(/[\u0000-\u001f\u007f;"`$\\&|^%<>()]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[-\s]+/, "")
    .slice(0, 60)
    .trim();
}

/** Labels end up in CLI args and terminal titles: strip control chars, metacharacters, and leading dashes. */
export function sanitizeLabel(name: string | undefined, fallback: string): string {
  return cleanLabelValue(name) || cleanLabelValue(fallback) || "agent";
}

export function validateSpawnId(id: unknown): string {
  if (typeof id !== "string" || !/^[0-9A-Za-z]{10,40}$/.test(id)) throw new HostError("bad_request", "invalid spawnId");
  return id;
}

export function validateSessionId(id: unknown): string {
  if (typeof id !== "string" || !SAFE_CONV_ID_RE.test(id)) {
    throw new HostError("bad_request", "invalid sessionId");
  }
  return id;
}

export const MAX_EXPORT_FILE_BYTES = 25 * 1024 * 1024;

const BLOCKED_SECRET_DIRS = new Set([".ssh", ".gnupg", ".aws", ".docker", ".git", ".rp", ".pi"]);
const BLOCKED_SECRET_EXACT = new Set([
  ".env",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".pgpass",
  "keystore.properties",
  "google-services.json",
  "googleservice-info.plist",
  "host.json",
  "credentials",
  "credentials.json",
  "secrets.json",
  "secrets.yaml",
  "secrets.yml",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
]);
const BLOCKED_SECRET_EXTS = new Set([".pem", ".key", ".p8", ".p12", ".pfx", ".jks", ".keystore"]);

/** Returns true if any path segment or filename matches known secret, key, or VCS credential patterns. */
export function isBlockedSecretPath(filePath: string, platform: NodeJS.Platform = process.platform): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0) return true;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!.toLowerCase();
    if (BLOCKED_SECRET_DIRS.has(seg)) return true;
    if (i === segments.length - 1) {
      if (BLOCKED_SECRET_EXACT.has(seg)) return true;
      if (seg.startsWith(".env")) return true;
      if (/^id_(?:rsa|ed25519|ecdsa|dsa)(?:\..+)?$/.test(seg)) return true;
      const ext = (platform === "win32" ? path.win32 : path.posix).extname(seg);
      if (ext && BLOCKED_SECRET_EXTS.has(ext)) return true;
    }
  }
  return false;
}

const EXPORT_MIME_BY_EXT: Record<string, string> = {
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".html": "text/html",
  ".htm": "text/html",
  ".xml": "application/xml",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".apk": "application/vnd.android.package-archive",
  ".ts": "text/plain",
  ".tsx": "text/plain",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".kt": "text/plain",
  ".kts": "text/plain",
  ".py": "text/plain",
  ".go": "text/plain",
  ".rs": "text/plain",
  ".sh": "text/plain",
  ".yaml": "text/yaml",
  ".yml": "text/yaml",
  ".toml": "text/plain",
};

export function guessExportMime(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  return EXPORT_MIME_BY_EXT[ext] ?? "application/octet-stream";
}

export interface ResolvedExportFile {
  realPath: string;
  name: string;
  size: number;
  mime: string;
  dev: number;
  ino: number;
}

/**
 * Two-pass lexical + realpath validation for exporting a regular file within an agent's cwd and host roots,
 * enforcing size limits and blocking secret/credential files before and after symlink resolution.
 */
export function resolveFileWithinRoots(
  cfg: HostConfig,
  cwd: string,
  requestedPath: string,
  maxBytes = MAX_EXPORT_FILE_BYTES,
  platform: NodeJS.Platform = process.platform,
): ResolvedExportFile {
  if (typeof requestedPath !== "string" || !requestedPath.trim() || requestedPath.length > 1024 || requestedPath.includes("\0")) {
    throw new HostError("bad_request", "invalid file path");
  }
  const realCwd = resolveWithinRoots(cfg, cwd, platform);
  const p = platform === "win32" ? path.win32 : path.posix;
  const resolvePath = platform === process.platform ? path.resolve : p.resolve;
  const lexicalCwd = resolvePath(cwd);

  let candidate = p.isAbsolute(requestedPath) ? resolvePath(requestedPath) : resolvePath(realCwd, requestedPath);
  if (!isInside(realCwd, candidate, platform) && !isInside(lexicalCwd, candidate, platform)) {
    // The absolute path may be expressed through a symlinked ancestor of the cwd. Decide on its
    // realpath: the containment checks below re-verify it against the canonical cwd, the canonical
    // roots, and re-run the secret denylist on the resolved file.
    let earlyReal: string;
    try {
      earlyReal = fs.realpathSync(candidate);
    } catch {
      throw new HostError("bad_request", "file path is outside the agent workspace");
    }
    if (!isInside(realCwd, earlyReal, platform)) {
      throw new HostError("bad_request", "file path is outside the agent workspace");
    }
    candidate = earlyReal;
  }
  if (isBlockedSecretPath(candidate, platform)) {
    throw new HostError("bad_request", "exporting secret or credential files is forbidden");
  }

  let real: string;
  try {
    real = fs.realpathSync(candidate);
  } catch {
    throw new HostError("not_found", "file does not exist");
  }
  if (!isInside(realCwd, real, platform)) {
    throw new HostError("bad_request", "file path escapes the agent workspace");
  }
  const canonicalRoots = cfg.roots.map((r) => {
    const absRoot = resolvePath(r);
    try {
      return fs.realpathSync(absRoot);
    } catch {
      return absRoot;
    }
  });
  if (!canonicalRoots.some((r) => isInside(r, real, platform))) {
    throw new HostError("bad_request", "file path is outside the allowed roots");
  }
  if (isBlockedSecretPath(real, platform)) {
    throw new HostError("bad_request", "exporting secret or credential files is forbidden");
  }

  let st: fs.Stats;
  try {
    st = fs.statSync(real);
  } catch {
    throw new HostError("not_found", "file does not exist");
  }
  if (!st.isFile()) throw new HostError("bad_request", "target is not a regular file");
  if (st.size > maxBytes) {
    throw new HostError("bad_request", `file exceeds maximum export size of ${maxBytes} bytes`);
  }

  const name = p.basename(real).slice(0, 200) || "file";
  return {
    realPath: real,
    name,
    size: st.size,
    mime: guessExportMime(name),
    dev: st.dev,
    ino: st.ino,
  };
}

export function validatePaneId(id: unknown): string {
  if (typeof id !== "string" || !/^[0-9A-Za-z][0-9A-Za-z_.:-]{0,63}$/.test(id)) {
    throw new HostError("bad_request", "invalid paneId");
  }
  return id;
}

const SAFE_GIT_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/;

/** Validates a git branch name or baseRef strictly against option/path/ref injection. */
export function validateGitRefName(ref: unknown, label = "branch"): string {
  if (typeof ref !== "string") {
    throw new HostError("bad_request", `invalid git ${label}`);
  }
  const trimmed = ref.trim();
  if (
    !SAFE_GIT_REF_RE.test(trimmed) ||
    trimmed.startsWith("-") ||
    trimmed.startsWith(".") ||
    trimmed.endsWith("/") ||
    trimmed.endsWith(".") ||
    trimmed.endsWith(".lock") ||
    trimmed.includes("..") ||
    trimmed.includes("//") ||
    trimmed.includes("/.") ||
    trimmed.includes(".lock/") ||
    trimmed.includes("@{")
  ) {
    throw new HostError("bad_request", `invalid git ${label}`);
  }
  return trimmed;
}
