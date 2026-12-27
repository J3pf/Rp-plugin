// Antigravity CLI (agy v1.6.4+) catalog discovery, confined Brain artifact listing,
// conversation compaction, and atomic settings helpers.
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  AgentModelInfo,
  AgyEffortLevel,
  AgyExecutionMode,
  HostAgyArtifact,
  HostAgyArtifactsResult,
  HostAgyCatalogResult,
  HostAgyConversation,
} from "../shared/protocol.ts";
import { isBlockedSecretPath, isInside, realpathNative } from "../shared/path-guard.ts";
import { agySettingsPath, inferAgyModelProvider } from "./bridge/agy-statusline.ts";
import { createAgyServerClientFromEnv } from "./bridge/agy-server-client.ts";
import {
  AGY_ARTIFACT_EXPORT_RE,
  AGY_ARTIFACT_MD_RE,
  AGY_ARTIFACT_UUID_RE,
  validateAgyConversationId,
} from "./validate.ts";

export type ExecFileFn = (
  file: string,
  args: string[],
  timeoutMs: number,
) => Promise<{ ok: boolean; stdout: string; stderr: string }>;

function defaultExecAgy(file: string, args: string[], timeoutMs: number): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, encoding: "utf8" }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: typeof stdout === "string" ? stdout : "",
        stderr: typeof stderr === "string" ? stderr : "",
      });
    });
  });
}

export function parseAgyModelsOutput(stdout: string): AgentModelInfo[] {
  const items: AgentModelInfo[] = [];
  const seen = new Set<string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("Fetching ") || !line.includes("\t")) continue;
    const [idRaw, ...nameParts] = line.split("\t");
    const id = (idRaw ?? "").trim();
    const name = nameParts.join(" ").trim() || id;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    items.push({
      provider: inferAgyModelProvider(id),
      id,
      name,
      reasoning: true,
    });
  }
  return items;
}

export function parseAgyAgentsOutput(stdout: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("Fetching ") || line.startsWith("No ")) continue;
    const token = line.split(/\s+/)[0] ?? "";
    if (!token || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(token) || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

const CONV_ROW_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s+([0-9.]+\s+[KMG]?B)\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+(\S+)\s*(.*)$/i;

export function parseAgyConversationsOutput(stdout: string): HostAgyConversation[] {
  const out: HostAgyConversation[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    const m = CONV_ROW_RE.exec(line);
    if (!m) continue;
    const [, id, sizeLabel, modifiedAt, status, rawTitle] = m;
    out.push({
      id: id!,
      title: (rawTitle ?? "").trim() || id!.slice(0, 8),
      status: status!.trim(),
      sizeLabel: sizeLabel!.trim(),
      modifiedAt: modifiedAt!.trim(),
    });
  }
  return out;
}

const CATALOG_CACHE_TTL_MS = 60_000;
let cachedCatalog: { at: number; result: HostAgyCatalogResult } | null = null;
let cachedModels: { at: number; items: AgentModelInfo[] } | null = null;

export function clearAgyCatalogCache(): void {
  cachedCatalog = null;
  cachedModels = null;
}

export interface AgyCatalogDeps {
  exec?: ExecFileFn;
  agyBin?: string;
  redactContent?: boolean;
  nowMs?: number;
}

export async function listAgyModels(deps: AgyCatalogDeps = {}): Promise<AgentModelInfo[]> {
  const now = deps.nowMs ?? Date.now();
  if (!deps.exec && cachedModels && now - cachedModels.at < CATALOG_CACHE_TTL_MS) {
    return cachedModels.items.map((m) => ({ ...m }));
  }
  const exec = deps.exec ?? defaultExecAgy;
  const bin = deps.agyBin ?? "agy";
  const res = await exec(bin, ["models"], 10_000);
  if (!res.ok) return [];
  const items = parseAgyModelsOutput(res.stdout);
  if (!deps.exec && items.length > 0) {
    cachedModels = { at: now, items };
  }
  return items;
}

export async function listAgyConversations(deps: AgyCatalogDeps = {}, limit = 30): Promise<HostAgyConversation[]> {
  if (!deps.exec) {
    const serverClient = createAgyServerClientFromEnv();
    if (serverClient) {
      try {
        const res = await serverClient.listConversations({ pageSize: Math.min(100, Math.max(1, limit)), includeArchived: false });
        if (res.conversations.length > 0) {
          return res.conversations.slice(0, limit).map((c) => {
            const title = (c.annotations?.title || c.state?.summary || c.id.slice(0, 8)).trim();
            const runState = c.state?.runState ?? "";
            const status =
              runState === "RUN_STATE_RUNNING"
                ? "running"
                : runState === "RUN_STATE_CANCELLING"
                  ? "cancelling"
                  : "idle";
            return {
              id: c.id,
              title: deps.redactContent ? "[redacted]" : title,
              status,
              modifiedAt: c.state?.updateTime ?? null,
            };
          });
        }
      } catch {
        /* fall back to CLI */
      }
    }
  }
  const exec = deps.exec ?? defaultExecAgy;
  const bin = deps.agyBin ?? "agy";
  const res = await exec(bin, ["conversations", "list", "--sort", "age", "--limit", String(limit)], 10_000);
  if (!res.ok) return [];
  const rows = parseAgyConversationsOutput(res.stdout);
  if (deps.redactContent) {
    return rows.map((r) => ({ ...r, title: "[redacted]" }));
  }
  return rows;
}

export async function handleHostAgyCatalog(
  d: { refresh?: boolean } = {},
  deps: AgyCatalogDeps = {},
): Promise<HostAgyCatalogResult> {
  const now = deps.nowMs ?? Date.now();
  if (!d.refresh && !deps.exec && cachedCatalog && now - cachedCatalog.at < CATALOG_CACHE_TTL_MS) {
    return cachedCatalog.result;
  }

  const exec = deps.exec ?? defaultExecAgy;
  const bin = deps.agyBin ?? "agy";
  const [verRes, modelsRes, agentsRes, convsRes, acpRes, srvRes] = await Promise.all([
    exec(bin, ["--version"], 5_000),
    exec(bin, ["models"], 10_000),
    exec(bin, ["agents"], 5_000),
    exec(bin, ["conversations", "list", "--sort", "age", "--limit", "30"], 10_000),
    exec(bin, ["acp", "--help"], 5_000),
    exec(bin, ["server", "status"], 5_000),
  ]);

  if (!verRes.ok) {
    return {
      available: false,
      models: [],
      agents: [],
      conversations: [],
      acpAvailable: false,
      serverRunning: false,
      error: "agy CLI is not installed or unavailable",
    };
  }

  const models = modelsRes.ok ? parseAgyModelsOutput(modelsRes.stdout) : [];
  if (!deps.exec && models.length > 0) {
    cachedModels = { at: now, items: models };
  }
  const agents = agentsRes.ok ? parseAgyAgentsOutput(agentsRes.stdout) : [];
  const rawConvs = convsRes.ok ? parseAgyConversationsOutput(convsRes.stdout) : [];
  const conversations = deps.redactContent
    ? rawConvs.map((c) => ({ ...c, title: "[redacted]" }))
    : rawConvs;
  const serverRunning = srvRes.ok && /\bactive\b|\brunning\b/i.test(srvRes.stdout) && !/\binactive\b/i.test(srvRes.stdout);

  const result: HostAgyCatalogResult = {
    available: true,
    models,
    agents,
    conversations,
    acpAvailable: acpRes.ok,
    serverRunning,
  };
  if (!deps.exec) {
    cachedCatalog = { at: now, result };
  }
  return result;
}

/**
 * Strictly confined listing of top-level Antigravity Brain artifacts under
 * `~/.gemini/antigravity-cli/brain/<uuid>/*` (`.md`, `.mdx`, `.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`).
 * Excludes subdirectories (including `scratch/`), hidden files, symlinks, and secret paths.
 */
export function handleHostAgyArtifacts(
  d: { conversationId?: unknown },
  opts: { homeDir?: string; platform?: NodeJS.Platform; redactContent?: boolean } = {},
): HostAgyArtifactsResult {
  const convId = validateAgyConversationId(d.conversationId);
  if (opts.redactContent) {
    return { available: false, conversationId: convId, artifacts: [], error: "redacted" };
  }

  const homeDir = opts.homeDir ?? os.homedir();
  const platform = opts.platform ?? process.platform;
  const p = platform === "win32" ? path.win32 : path.posix;

  let realHome: string;
  try {
    realHome = realpathNative(p.resolve(homeDir));
  } catch {
    return { available: false, conversationId: convId, artifacts: [] };
  }

  // Verify `.gemini`, `antigravity-cli`, `brain`, and `<uuid>` are real non-symlink directories.
  let cursor = realHome;
  for (const seg of [".gemini", "antigravity-cli", "brain", convId]) {
    cursor = p.join(cursor, seg);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cursor);
    } catch {
      return { available: true, conversationId: convId, artifacts: [] };
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { available: false, conversationId: convId, artifacts: [], error: "invalid brain directory" };
    }
  }

  const realBrainRoot = p.join(realHome, ".gemini", "antigravity-cli", "brain");
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(cursor, { withFileTypes: true });
  } catch {
    return { available: true, conversationId: convId, artifacts: [] };
  }

  const artifacts: HostAgyArtifact[] = [];
  for (const ent of entries) {
    const name = ent.name;
    if (!name || name.startsWith(".") || !AGY_ARTIFACT_EXPORT_RE.test(name)) continue;
    if (ent.isSymbolicLink() || !ent.isFile()) continue;
    const candidate = p.join(cursor, name);
    if (isBlockedSecretPath(candidate, platform)) continue;
    let st: fs.Stats;
    let realPath: string;
    try {
      st = fs.lstatSync(candidate);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      realPath = realpathNative(candidate);
    } catch {
      continue;
    }
    if (!isInside(realBrainRoot, realPath, platform) || isBlockedSecretPath(realPath, platform)) continue;
    const relParts = p.relative(realBrainRoot, realPath).split(/[\\/]+/).filter(Boolean);
    if (relParts.length !== 2 || !AGY_ARTIFACT_UUID_RE.test(relParts[0]!)) continue;

    artifacts.push({
      name: name.slice(0, 256),
      path: realPath,
      size: st.size,
      mtimeMs: Math.floor(st.mtimeMs),
      kind: AGY_ARTIFACT_MD_RE.test(name) ? "markdown" : "image",
    });
  }

  artifacts.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return {
    available: true,
    conversationId: convId,
    artifacts: artifacts.slice(0, 200),
  };
}

export async function compactAgyConversations(
  conversationIds: unknown[],
  deps: AgyCatalogDeps = {},
): Promise<{ ok: boolean; error?: string }> {
  const validIds: string[] = [];
  for (const raw of conversationIds.slice(0, 50)) {
    validIds.push(validateAgyConversationId(raw));
  }
  if (validIds.length === 0) return { ok: false, error: "no valid conversationIds" };
  const exec = deps.exec ?? defaultExecAgy;
  const bin = deps.agyBin ?? "agy";
  const res = await exec(bin, ["conversations", "compact", "--yes", ...validIds], 30_000);
  return res.ok ? { ok: true } : { ok: false, error: (res.stderr || res.stdout || "compact failed").trim().slice(0, 300) };
}

export interface AgySettingsSummary {
  model?: string;
  agentMode?: AgyExecutionMode;
  showThinking?: boolean;
}

export function readAgySettingsSummary(home = os.homedir()): AgySettingsSummary {
  const sp = agySettingsPath(home);
  try {
    const parsed = JSON.parse(fs.readFileSync(sp, "utf8")) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: AgySettingsSummary = {};
    if (typeof parsed.model === "string" && parsed.model.trim()) out.model = parsed.model.trim();
    if (typeof parsed.agentMode === "string") {
      const m = parsed.agentMode.trim().toLowerCase();
      if (m === "" || m === "default") out.agentMode = "default";
      else if (m === "accept-edits" || m === "auto" || m === "plan") out.agentMode = m;
    }
    if (typeof parsed.showThinking === "boolean") out.showThinking = parsed.showThinking;
    return out;
  } catch {
    return {};
  }
}

export function updateAgySettingsKey(
  key: "model" | "agentMode" | "showThinking",
  value: string | boolean,
  home = os.homedir(),
): boolean {
  const sp = agySettingsPath(home);
  const dir = path.dirname(sp);
  if (!fs.existsSync(dir)) return false;
  let settings: Record<string, unknown> = {};
  if (fs.existsSync(sp)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(sp, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
      settings = parsed as Record<string, unknown>;
    } catch {
      return false;
    }
  }
  settings[key] = value;
  const tmp = `${sp}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, sp);
  return true;
}

export function availableEffortsForAgyModel(modelId: string | null | undefined): AgyEffortLevel[] {
  const m = (modelId ?? "").toLowerCase();
  if (m.includes("orchestrator")) return [];
  if (m.includes("neon") || m.includes("helium") || m.includes("hydrogen")) {
    return ["low", "medium", "high", "xhigh"];
  }
  return ["low", "medium", "high"];
}
