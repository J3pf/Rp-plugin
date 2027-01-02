// Projection, validation, and session/model helpers extracted from gentle-control.ts.
import fs from "node:fs";
import path from "node:path";
import type {
  AgentModelInfo,
  AgentModelsState,
  GentleAgentDefinition,
  GentleJobItem,
  GentleJobsState,
  GentlePermissionMode,
  GentleProfileBinding,
  GentleProfileNote,
  GentleReviewState,
  GentleReviewWireScope,
  GentleSessionItem,
  GentleSessionsScope,
  GentleSessionsState,
  GentleSubagentItem,
  GentleSubagentsState,
} from "../shared/protocol.ts";
import { isBlockedSecretPath } from "../shared/path-guard.ts";

export const MAX_CHANGE_PATH_CHARS = 1024;
export const MAX_SUBAGENT_THREAD_BYTES = 512 * 1024;
export const MAX_ERROR_CHARS = 500;
export const MAX_SUBAGENTS = 50;
export const MAX_PROFILES = 64;
export const MAX_PROFILE_NAME_CHARS = 128;
export const MAX_PROFILES_FILE_BYTES = 512 * 1024;
export const MAX_SESSIONS = 20;
export const MAX_SESSION_ID_CHARS = 256;

const VALID_PERMISSION_MODES = new Set<GentlePermissionMode>(["normal", "auto", "yolo", "super-yolo"]);
const ACTIVE_TOOL_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

export interface SessionManagerOwner {
  list(cwd: string, sessionDir?: string): Promise<readonly unknown[]>;
  listAll(sessionDir?: string): Promise<readonly unknown[]>;
  findById(cwd: string, id: string, sessionDir?: string): string | undefined;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export function validateSafeRelativeChangePath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_CHANGE_PATH_CHARS || trimmed.includes("\0")) return null;
  const normalized = trimmed.replace(/\\/g, "/");
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) return null;
  const segments = normalized.split("/");
  if (segments.some((s) => s === "..")) return null;
  const clean = segments.filter((s) => s !== "" && s !== ".");
  if (clean.length === 0) return null;
  const canonical = clean.join("/");
  if (isBlockedSecretPath(canonical)) return null;
  return canonical;
}

export function safeDispose(service: { dispose?: () => void } | null | undefined): void {
  if (!service || typeof service.dispose !== "function") return;
  try {
    service.dispose();
  } catch {
    /* ignore disposal errors */
  }
}

export function truncateStr(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

export function safeError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? "unknown error");
  return truncateStr(raw.trim() || "unknown error", MAX_ERROR_CHARS);
}

export function parsePermissionMode(value: unknown): GentlePermissionMode | undefined {
  if (typeof value !== "string") return undefined;
  return VALID_PERMISSION_MODES.has(value as GentlePermissionMode) ? (value as GentlePermissionMode) : undefined;
}

export function unavailableReview(): GentleReviewState {
  return {
    available: false,
    effective: "unknown",
    source: "unknown",
    scopes: { global: "unknown", clone: "unknown" },
  };
}

function wireReviewScope(value: unknown): GentleReviewWireScope | undefined {
  if (value === "on") return "enabled";
  if (value === "off") return "disabled";
  if (value === "") return "unset";
  return undefined;
}

export function projectReviewOutcome(outcome: unknown): GentleReviewState {
  const o = asRecord(outcome);
  if (!o || o.kind !== "status") return unavailableReview();
  const s = asRecord(o.status);
  if (!s) return unavailableReview();
  const global = wireReviewScope(s.global);
  const clone = wireReviewScope(s.cloneLocal);
  if (!global || !clone) return unavailableReview();
  if (s.effective !== "on" && s.effective !== "off") return unavailableReview();
  if (s.source !== "default" && s.source !== "global" && s.source !== "clone_local") return unavailableReview();
  return {
    available: true,
    effective: s.effective === "on" ? "enabled" : "disabled",
    source: s.source === "clone_local" ? "clone" : s.source,
    scopes: { global, clone },
  };
}

export function finiteNonNeg(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return value;
}

export function safeNonNegInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return undefined;
  return value;
}

export function mapJobItem(raw: unknown): GentleJobItem | null {
  const r = asRecord(raw);
  if (!r || typeof r.id !== "string" || !r.id) return null;
  return {
    id: truncateStr(r.id, 128),
    label: truncateStr(String(r.label ?? r.command ?? r.id), 256),
    status: truncateStr(String(r.status ?? "running"), 32),
    ...(typeof r.startedAt === "number" && Number.isFinite(r.startedAt) ? { startedAt: r.startedAt } : {}),
    ...(typeof r.elapsedMs === "number" && Number.isFinite(r.elapsedMs) ? { elapsedMs: r.elapsedMs } : {}),
    ...(typeof r.finishedAt === "number" && Number.isFinite(r.finishedAt) ? { finishedAt: r.finishedAt } : {}),
    ...(typeof r.exitCode === "number" && Number.isInteger(r.exitCode) ? { exitCode: r.exitCode } : {}),
  };
}

export function mapJobsData(data: unknown): GentleJobsState {
  const d = asRecord(data);
  const running = Array.isArray(d?.running)
    ? d.running.map(mapJobItem).filter((x): x is GentleJobItem => x !== null).slice(0, 50)
    : [];
  const recent = Array.isArray(d?.recent)
    ? d.recent.map(mapJobItem).filter((x): x is GentleJobItem => x !== null).slice(0, 50)
    : [];
  return { available: true, running, recent };
}

function extractThinkingLevelMap(raw: unknown): Record<string, string> | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(rec)) {
    if (count >= 32) break;
    if (typeof v === "string" && k.trim() && v.trim()) {
      out[truncateStr(k.trim(), 32)] = truncateStr(v.trim(), 64);
      count++;
    }
  }
  return count > 0 ? out : undefined;
}

export function listAvailableModels(context: unknown): AgentModelsState {
  const ctx = asRecord(context);
  const model = asRecord(ctx?.model);
  const activeProvider = typeof model?.provider === "string" ? model.provider : null;
  const activeModelId = typeof model?.id === "string" ? model.id : null;
  const registry = asRecord(ctx?.modelRegistry);
  const getter = registry?.getAvailable;
  if (!registry || typeof getter !== "function") {
    return { available: false, activeProvider, activeModelId, items: [] };
  }
  try {
    const rawList = (getter as () => unknown[]).call(registry);
    const items: AgentModelInfo[] = [];
    if (Array.isArray(rawList)) {
      for (const entry of rawList) {
        if (items.length >= 500) break;
        const m = asRecord(entry);
        if (!m || typeof m.provider !== "string" || typeof m.id !== "string") continue;
        const cost = asRecord(m.cost);
        const thinkingLevelMap = extractThinkingLevelMap(m.thinkingLevelMap ?? m.thinking_level_map);
        const inputCost = finiteNonNeg(cost?.input);
        const outputCost = finiteNonNeg(cost?.output);
        const cacheReadCost = finiteNonNeg(cost?.cacheRead);
        const cacheWriteCost = finiteNonNeg(cost?.cacheWrite);
        items.push({
          provider: truncateStr(m.provider, 128),
          id: truncateStr(m.id, 256),
          name: truncateStr(typeof m.name === "string" && m.name ? m.name : m.id, 256),
          ...(typeof m.reasoning === "boolean" ? { reasoning: m.reasoning } : {}),
          ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
          ...(inputCost !== undefined ? { inputCost } : {}),
          ...(outputCost !== undefined ? { outputCost } : {}),
          ...(cacheReadCost !== undefined ? { cacheReadCost } : {}),
          ...(cacheWriteCost !== undefined ? { cacheWriteCost } : {}),
          active: m.provider === activeProvider && m.id === activeModelId,
        });
      }
    }
    return { available: true, activeProvider, activeModelId, items };
  } catch {
    return { available: false, activeProvider, activeModelId, items: [] };
  }
}

export function projectSubagentItem(raw: unknown): GentleSubagentItem | null {
  const r = asRecord(raw);
  if (!r || typeof r.id !== "string" || !r.id.trim()) return null;
  const id = truncateStr(r.id.trim(), 128);
  const agent = typeof r.agent === "string" ? truncateStr(r.agent, 200) : "subagent";
  const status = typeof r.status === "string" ? truncateStr(r.status, 32) : "unknown";
  const model = typeof r.model === "string" ? truncateStr(r.model, 128) : "";
  const lastStep = typeof r.lastStep === "string" ? truncateStr(r.lastStep, 64) : status;

  const rawUsage = asRecord(r.usage) ?? {};
  const usage: GentleSubagentItem["usage"] = {
    total: finiteNonNeg(rawUsage.total) ?? 0,
    cost: finiteNonNeg(rawUsage.cost) ?? 0,
  };
  const input = finiteNonNeg(rawUsage.input);
  const output = finiteNonNeg(rawUsage.output);
  const cache = finiteNonNeg(rawUsage.cache);
  const reasoning = finiteNonNeg(rawUsage.reasoning);
  if (input !== undefined) usage.input = input;
  if (output !== undefined) usage.output = output;
  if (cache !== undefined) usage.cache = cache;
  if (reasoning !== undefined) usage.reasoning = reasoning;

  const item: GentleSubagentItem = { id, agent, status, model, lastStep, usage };
  if (typeof r.modelSource === "string" && r.modelSource) item.modelSource = truncateStr(r.modelSource, 64);
  if (typeof r.fallbackFrom === "string" && r.fallbackFrom) item.fallbackFrom = truncateStr(r.fallbackFrom, 128);
  if (typeof r.thinking === "string" && r.thinking) item.thinking = truncateStr(r.thinking, 32);
  const turns = safeNonNegInt(r.turns);
  const toolCalls = safeNonNegInt(r.toolCalls);
  if (turns !== undefined) item.turns = turns;
  if (toolCalls !== undefined) item.toolCalls = toolCalls;
  if (typeof r.activeTool === "string" && ACTIVE_TOOL_RE.test(r.activeTool)) item.activeTool = r.activeTool;
  return item;
}

export function projectSubagentsRead(raw: unknown): GentleSubagentsState {
  const rec = asRecord(raw);
  if (!rec) return { available: true, items: [] };
  const list = rec.agents;
  if (!Array.isArray(list)) return { available: true, items: [] };
  const items: GentleSubagentItem[] = [];
  for (const entry of list) {
    if (items.length >= MAX_SUBAGENTS) break;
    const projected = projectSubagentItem(entry);
    if (projected) items.push(projected);
  }
  return { available: true, items };
}

export function readSavedProfilesDisk(
  env: NodeJS.ProcessEnv,
  homeDir: string,
): { active: string | null; profiles: Record<string, unknown>; workflow: unknown } {
  const candidates: string[] = [];
  const cfgHome = env.GENTLE_SHELL_CONFIG_HOME?.trim();
  if (cfgHome) candidates.push(path.join(cfgHome, "profiles.json"));
  const agentDir = env.PI_CODING_AGENT_DIR?.trim();
  if (agentDir) {
    candidates.push(path.join(path.dirname(agentDir), "config", "profiles.json"));
    candidates.push(path.join(agentDir, "profiles.json"));
  }
  if (homeDir) {
    candidates.push(path.join(homeDir, ".gentle-shell", "config", "profiles.json"));
    candidates.push(path.join(homeDir, ".config", "gentle-ai", "profiles.json"));
  }
  for (const filePath of candidates) {
    let st: fs.Stats;
    try {
      st = fs.statSync(filePath);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size <= 0 || st.size > MAX_PROFILES_FILE_BYTES) continue;
    try {
      const parsed = asRecord(JSON.parse(fs.readFileSync(filePath, "utf8")));
      const rawProfiles = asRecord(parsed?.profiles);
      if (!parsed || !rawProfiles) continue;
      const profiles: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rawProfiles)) {
        const trimmed = k.trim();
        if (!trimmed || trimmed.length > MAX_PROFILE_NAME_CHARS) continue;
        profiles[trimmed] = v;
        if (Object.keys(profiles).length >= 128) break;
      }
      const active =
        typeof parsed.active === "string" && parsed.active.trim().length > 0 && parsed.active.trim().length <= MAX_PROFILE_NAME_CHARS
          ? parsed.active.trim()
          : null;
      return { active, profiles, workflow: parsed.workflow ?? null };
    } catch {
      continue;
    }
  }
  return { active: null, profiles: {}, workflow: null };
}

export function readSavedProfilesSummary(env: NodeJS.ProcessEnv, homeDir: string): { active: string | null; items: string[] } {
  const disk = readSavedProfilesDisk(env, homeDir);
  const items = Object.keys(disk.profiles)
    .sort((a, b) => a.localeCompare(b))
    .slice(0, MAX_PROFILES);
  return { active: disk.active, items };
}

export function mapProfileBinding(raw: unknown): GentleProfileBinding | null {
  const r = asRecord(raw);
  if (!r) return null;
  const opt = (val: unknown, max: number): string | null =>
    typeof val === "string" && val.trim() ? truncateStr(val.trim(), max) : null;
  const session = opt(r.session ?? r.sessionProfile, 128);
  const def = opt(r.default ?? r.defaultProfile, 128);
  const repo = opt(r.repo ?? r.repoProfile, 128);
  const effective = opt(r.effective ?? r.active, 128);
  const source = opt(r.source, 64);
  if (!session && !def && !repo && !effective && !source) return null;
  return { session, default: def, repo, effective, source };
}

export function mapAgentDefinitions(raw: unknown): GentleAgentDefinition[] {
  const rec = asRecord(raw);
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(rec?.definitions)
      ? rec.definitions
      : Array.isArray(rec?.agents)
        ? rec.agents
        : [];
  const out: GentleAgentDefinition[] = [];
  for (const item of list) {
    if (out.length >= 128) break;
    const r = asRecord(item);
    if (!r) continue;
    const name = typeof r.name === "string" ? r.name.trim() : typeof r.id === "string" ? r.id.trim() : "";
    if (!name) continue;
    const opt = (val: unknown, max: number): string | undefined =>
      typeof val === "string" && val.trim() ? truncateStr(val.trim(), max) : undefined;
    const def: GentleAgentDefinition = { name: truncateStr(name, 128) };
    const role = opt(r.role, 128);
    const description = opt(r.description, 500);
    const job = opt(r.job, 64);
    const defaultModel = opt(r.defaultModel ?? r.model, 256);
    const defaultThinking = opt(r.defaultThinking ?? r.thinking, 32);
    if (role) def.role = role;
    if (description) def.description = description;
    if (job) def.job = job;
    if (defaultModel) def.defaultModel = defaultModel;
    if (defaultThinking) def.defaultThinking = defaultThinking;
    out.push(def);
  }
  return out;
}

export function projectProfileNotes(raw: unknown): GentleProfileNote[] {
  if (!Array.isArray(raw)) return [];
  const out: GentleProfileNote[] = [];
  for (const item of raw) {
    if (out.length >= 20) break;
    const rec = asRecord(item);
    if (!rec) continue;
    const level = rec.level === "warning" || rec.level === "error" ? rec.level : "info";
    const text = typeof rec.text === "string" ? truncateStr(rec.text.trim(), 500) : "";
    if (text) out.push({ level, text });
  }
  return out;
}

function sessionProjectName(cwd: unknown): string {
  if (typeof cwd !== "string") return "unknown";
  const segments = cwd.split(/[\\/]+/).filter((s) => s.length > 0);
  const last = segments[segments.length - 1];
  if (!last || /^[A-Za-z]:$/.test(last)) return "unknown";
  return truncateStr(last, 128);
}

function projectSessionItem(raw: unknown, currentId: string): GentleSessionItem | null {
  const r = asRecord(raw);
  if (!r || typeof r.id !== "string" || !r.id.trim() || r.id.length > MAX_SESSION_ID_CHARS) return null;
  const modRaw = r.modified instanceof Date ? r.modified.getTime() : typeof r.modified === "number" ? r.modified : NaN;
  if (!Number.isFinite(modRaw) || modRaw < 0) return null;
  const name =
    typeof r.name === "string" && r.name.trim().length > 0
      ? truncateStr(r.name.replace(/\s+/g, " ").trim(), 200)
      : undefined;
  const firstMessage =
    typeof r.firstMessage === "string"
      ? truncateStr(r.firstMessage.replace(/\s+/g, " ").trim(), 200)
      : "";
  const messageCount = safeNonNegInt(r.messageCount);
  const item: GentleSessionItem = {
    id: r.id.trim(),
    modified: modRaw,
    firstMessage,
    project: sessionProjectName(r.cwd),
    current: r.id.trim() === currentId,
  };
  if (name) item.name = name;
  if (messageCount !== undefined) item.messageCount = messageCount;
  return item;
}

let cachedSessionManager: SessionManagerOwner | null | undefined;

export async function resolveSessionManager(override?: SessionManagerOwner | null): Promise<SessionManagerOwner | null> {
  if (override !== undefined) return override;
  if (cachedSessionManager !== undefined) return cachedSessionManager;
  try {
    const mod = (await import("@earendil-works/pi-coding-agent")) as { SessionManager?: unknown };
    const sm = mod?.SessionManager as Partial<SessionManagerOwner> | undefined;
    if (sm && typeof sm.list === "function" && typeof sm.listAll === "function" && typeof sm.findById === "function") {
      cachedSessionManager = sm as SessionManagerOwner;
      return cachedSessionManager;
    }
  } catch {
    /* ignore */
  }
  cachedSessionManager = null;
  return null;
}

export function readSessionContext(context: unknown): {
  cwd: string;
  sessionDir?: string;
  usesDefault?: boolean;
  currentId: string;
  switchSession?: (sessionPath: string) => Promise<unknown>;
} | null {
  const ctx = asRecord(context);
  if (!ctx) return null;
  const mgr = asRecord(ctx.sessionManager);
  const call = (name: string): unknown => {
    if (!mgr || typeof mgr[name] !== "function") return undefined;
    try {
      return (mgr[name] as () => unknown).call(mgr);
    } catch {
      return undefined;
    }
  };
  const cwd = (typeof call("getCwd") === "string" ? (call("getCwd") as string) : undefined) ?? (typeof ctx.cwd === "string" ? ctx.cwd : "");
  if (!cwd) return null;
  const sessionDir = typeof call("getSessionDir") === "string" ? (call("getSessionDir") as string) : undefined;
  const usesDefaultRaw = call("usesDefaultSessionDir");
  const usesDefault = typeof usesDefaultRaw === "boolean" ? usesDefaultRaw : undefined;
  const currentId = typeof call("getSessionId") === "string" ? (call("getSessionId") as string) : "";
  const switchSession =
    typeof ctx.switchSession === "function"
      ? (sessionPath: string) => (ctx.switchSession as (p: string) => Promise<unknown>).call(ctx, sessionPath)
      : undefined;
  return { cwd, sessionDir, usesDefault, currentId, switchSession };
}

export async function listSessionsState(
  context: unknown,
  scope: GentleSessionsScope,
  override?: SessionManagerOwner | null,
): Promise<GentleSessionsState> {
  const sCtx = readSessionContext(context);
  const sm = await resolveSessionManager(override);
  if (!sCtx || !sm) return { available: false, canSwitch: false, items: [] };
  try {
    const rawList =
      scope === "all"
        ? await sm.listAll(sCtx.usesDefault === false ? sCtx.sessionDir : undefined)
        : await sm.list(sCtx.cwd, sCtx.sessionDir);
    const items: GentleSessionItem[] = [];
    if (Array.isArray(rawList)) {
      for (const entry of rawList) {
        const projected = projectSessionItem(entry, sCtx.currentId);
        if (projected) items.push(projected);
      }
    }
    items.sort((a, b) => b.modified - a.modified);
    return {
      available: true,
      canSwitch: typeof sCtx.switchSession === "function",
      items: items.slice(0, MAX_SESSIONS),
    };
  } catch {
    return { available: false, canSwitch: false, items: [] };
  }
}
