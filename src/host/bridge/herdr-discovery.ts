// Herdr pane discovery, status mapping, panel sorting, and terminal output extraction.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentStatus } from "../../shared/protocol.ts";
import { LruMap, SAFE_CONV_ID_RE } from "../../shared/util.ts";
import { parseJson, pick } from "../backends/herdr.ts";

export type HerdrPanelSortMode = "priority" | "spaces";

export interface DiscoveredDevPort {
  port: number;
  label: string | null;
}

export interface HerdrDiscoveredAgent {
  agent: string;
  sessionId: string | null;
  status: AgentStatus;
  cwd: string;
  paneId: string;
  tabId: string | null;
  workspaceId: string | null;
  title: string | null;
  stateChangeSeq: number;
  orderIndex?: number;
  devPorts?: DiscoveredDevPort[];
  progress?: number | null;
  errorDetail?: string | null;
}

/** Validate and normalize OSC 7501 progress into an integer in 0..100, or null if invalid/absent. */
export function normalizeProgress(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  if (raw < 0 || raw > 100) return null;
  return Math.round(raw);
}

export function serializeDevPortsSpec(ports?: readonly DiscoveredDevPort[] | null): string | null {
  if (!Array.isArray(ports) || ports.length === 0) return null;
  const seen = new Set<number>();
  const normalized: DiscoveredDevPort[] = [];
  for (const entry of ports) {
    const port = entry?.port;
    if (!Number.isInteger(port) || port < 1 || port > 65535 || seen.has(port)) continue;
    seen.add(port);
    const cleanLabel =
      typeof entry.label === "string"
        ? entry.label.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 32) || null
        : null;
    normalized.push({ port, label: cleanLabel });
  }
  if (normalized.length === 0) return null;
  normalized.sort((a, b) => a.port - b.port);
  return normalized
    .slice(0, 8)
    .map((p) => (p.label ? `${p.port}:${p.label}` : String(p.port)))
    .join(",");
}

export type HerdrAgentItem = HerdrDiscoveredAgent;

const CONV_RE = /--conversation\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

export function mapHerdrAgentStatus(rawStatus: string | null | undefined): AgentStatus {
  switch (rawStatus) {
    case "working":
      return "working";
    case "done":
      return "done";
    case "blocked":
      return "waiting_input";
    case "error":
      return "error";
    default:
      return "idle";
  }
}

export function herdrPriorityStatusRank(item: Pick<HerdrDiscoveredAgent, "status">): number {
  switch (item.status) {
    case "waiting_input":
      return 4;
    case "working":
      return 3;
    case "idle":
    case "done":
      return 2;
    default:
      return 1;
  }
}

interface PanelSortModeCacheEntry {
  mtimeMs: number;
  size: number;
  mode: HerdrPanelSortMode;
}

const panelSortModeCache = new LruMap<string, PanelSortModeCacheEntry>(32);

export function readHerdrPanelSortMode(env: NodeJS.ProcessEnv = process.env): HerdrPanelSortMode {
  const cfgPath = env.HERDR_CONFIG_PATH || path.join(os.homedir(), ".config", "herdr", "config.toml");
  try {
    const st = fs.statSync(cfgPath, { throwIfNoEntry: false });
    if (!st || !st.isFile()) {
      panelSortModeCache.delete(cfgPath);
      return "priority";
    }
    const cached = panelSortModeCache.get(cfgPath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.mode;
    }
    const text = fs.readFileSync(cfgPath, "utf8");
    const m = /^\s*agent_panel_sort\s*=\s*["']?(priority|spaces|workspaces)["']?/m.exec(text);
    const mode: HerdrPanelSortMode =
      m?.[1] === "spaces" || m?.[1] === "workspaces" ? "spaces" : "priority";
    panelSortModeCache.set(cfgPath, { mtimeMs: st.mtimeMs, size: st.size, mode });
    return mode;
  } catch {
    /* ignore missing config */
  }
  return "priority";
}

export function sortHerdrAgentsForDisplay(
  agents: readonly HerdrDiscoveredAgent[],
  mode: HerdrPanelSortMode,
): HerdrDiscoveredAgent[] {
  if (mode === "spaces") return [...agents];
  return agents
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const rankDiff = herdrPriorityStatusRank(b.item) - herdrPriorityStatusRank(a.item);
      if (rankDiff !== 0) return rankDiff;
      const seqDiff = (b.item.stateChangeSeq ?? 0) - (a.item.stateChangeSeq ?? 0);
      if (seqDiff !== 0) return seqDiff;
      return a.index - b.index;
    })
    .map((entry) => entry.item);
}

export function extractRecentCommandOutput(terminalText: string, commandText?: string): string {
  if (!commandText) return terminalText;
  const cmd = commandText.trim();
  const idx = terminalText.lastIndexOf(cmd);
  if (idx >= 0) {
    const lineStart = terminalText.lastIndexOf("\n", idx);
    const sliceStart = lineStart >= 0 ? lineStart + 1 : idx;
    const snippet = terminalText.slice(sliceStart).trim();
    if (snippet) return snippet;
  }
  return terminalText;
}

export function parseHerdrAgentList(stdout: string): HerdrDiscoveredAgent[] {
  const json = parseJson(stdout);
  const list: any[] = Array.isArray(json?.result?.agents)
    ? json.result.agents
    : Array.isArray(json?.agents)
      ? json.agents
      : [];
  const out: HerdrDiscoveredAgent[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const agent = pick(item, ["agent", "kind"]);
    // Pi and gentle-shell sessions already connect via their native in-process Rp-plugin extension
    if (!agent || agent === "pi" || agent === "gentle-shell") continue;
    const paneId = pick(item, ["pane_id", "paneId"]);
    if (!paneId || paneId.startsWith("-")) continue;
    const title = pick(item, ["terminal_title_stripped", "terminal_title", "title"]);
    let sessionId = pick(item, ["agent_session.value", "session_id"]);
    if (!sessionId && title) {
      const m = CONV_RE.exec(title);
      if (m) sessionId = m[1]!;
    }
    if (sessionId && !SAFE_CONV_ID_RE.test(sessionId)) {
      sessionId = null;
    }
    const cwd = pick(item, ["foreground_cwd", "cwd"]) ?? process.cwd();
    const rawStatus = pick(item, ["agent_status", "status"]);
    const mappedStatus = mapHerdrAgentStatus(rawStatus);
    const rawError = mappedStatus === "error" ? pick(item, ["error_message", "error", "status_detail", "status_message"]) : null;
    out.push({
      agent,
      sessionId,
      status: mappedStatus,
      cwd,
      paneId,
      tabId: pick(item, ["tab_id", "tabId"]),
      workspaceId: pick(item, ["workspace_id", "workspaceId"]),
      title,
      stateChangeSeq: typeof item.state_change_seq === "number" ? item.state_change_seq : 0,
      ...(rawError ? { errorDetail: rawError } : {}),
    });
  }
  return out;
}
