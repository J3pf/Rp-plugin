// Shared Antigravity CLI (agy) agent.control helpers reused by both `herdr-bridge.ts` and `agy-acp.ts`.
import type { AgentModelsState, AgyExecutionMode, GentleSessionsState } from "../../shared/protocol.ts";
import {
  compactAgyConversations,
  listAgyConversations,
  listAgyModels,
  updateAgySettingsKey,
} from "../agy-catalog.ts";
import { validateAgyMode } from "../validate.ts";
import { createAgyServerClientFromEnv } from "./agy-server-client.ts";
import { inferAgyModelProvider } from "./agy-statusline.ts";

export interface AcpListedSession {
  sessionId: string;
  cwd?: string;
  title?: string;
  updatedAt?: string;
}

/** Strips control characters and validates a remote session rename input (1..120 chars). */
export function sanitizeAgySessionName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/[\r\n\x00-\x1f]/g, " ").trim();
  if (!cleaned || cleaned.length > 120) return null;
  return cleaned;
}

/** Builds the `models` section of `agent.control.result` for AGY sessions. */
export async function buildAgyModelsPayload(activeModelId: string | null): Promise<AgentModelsState> {
  const models = await listAgyModels();
  const activeProvider = activeModelId ? inferAgyModelProvider(activeModelId) : "google";
  return {
    available: models.length > 0,
    activeProvider,
    activeModelId,
    items: models.map((m) => ({
      ...m,
      active: activeModelId !== null && m.id === activeModelId,
    })),
  };
}

/** Builds the `sessions` section of `agent.control.result`, preferring live ACP listings when supplied. */
export async function buildAgySessionsPayload(opts: {
  redactContent: boolean;
  cwd: string;
  currentSessionId: string | null;
  acpSessions?: readonly AcpListedSession[];
  limit?: number;
}): Promise<GentleSessionsState> {
  if (opts.acpSessions && opts.acpSessions.length > 0) {
    return {
      available: true,
      canSwitch: false,
      items: opts.acpSessions.map((s) => ({
        id: s.sessionId,
        name: opts.redactContent ? "[redacted]" : s.title || s.sessionId.slice(0, 8),
        modified: s.updatedAt ? Date.parse(s.updatedAt) || 0 : 0,
        firstMessage: opts.redactContent ? "[redacted]" : s.title || "",
        project: s.cwd || opts.cwd,
        current: s.sessionId === opts.currentSessionId,
      })),
    };
  }

  const convs = await listAgyConversations({ redactContent: opts.redactContent }, opts.limit ?? 30);
  return {
    available: true,
    canSwitch: false,
    items: convs.map((c) => ({
      id: c.id,
      name: c.title,
      modified: c.modifiedAt ? Date.parse(c.modifiedAt.replace(" ", "T")) || 0 : 0,
      firstMessage: c.sizeLabel ? `${c.title} (${c.sizeLabel})` : c.title,
      project: opts.cwd,
      current: c.id === opts.currentSessionId,
    })),
  };
}

/** Renames an AGY session via the local server API when available, falling back to an optional TUI command. */
export async function renameAgySessionControl(opts: {
  sessionId: string | null;
  rawName: unknown;
  fallbackDeliver?: (name: string) => Promise<boolean>;
  serverClient?: { updateConversation(id: string, body: { title: string }): Promise<unknown> } | null;
}): Promise<{ ok: true; name: string } | { ok: false; error: string }> {
  const name = sanitizeAgySessionName(opts.rawName);
  if (!name) return { ok: false, error: "invalid session name" };

  const serverClient =
    opts.serverClient !== undefined
      ? opts.serverClient
      : opts.sessionId
        ? createAgyServerClientFromEnv()
        : null;
  if (serverClient && opts.sessionId) {
    try {
      await serverClient.updateConversation(opts.sessionId, { title: name });
      return { ok: true, name };
    } catch (err) {
      if (!opts.fallbackDeliver) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      /* fall back to TUI /rename */
    }
  }

  if (opts.fallbackDeliver) {
    const sent = await opts.fallbackDeliver(name);
    if (!sent) return { ok: false, error: "failed to deliver /rename command" };
    return { ok: true, name };
  }
  return { ok: false, error: "no rename transport available" };
}

/** Validates and triggers AGY conversation compaction. */
export async function compactAgyConversationsControl(
  conversationIds: unknown,
): Promise<{ ok: boolean; error?: string }> {
  const ids = Array.isArray(conversationIds) ? conversationIds : [];
  const res = await compactAgyConversations(ids);
  return { ok: res.ok, ...(res.error ? { error: res.error } : {}) };
}

/** Validates and applies an AGY execution mode via ACP RPC or persistent `settings.json`. */
export async function applyAgyModeControl(opts: {
  rawMode: unknown;
  applyAcp?: (mode: AgyExecutionMode) => Promise<void>;
  homeDir?: string;
}): Promise<{ ok: true; mode: AgyExecutionMode } | { ok: false; error: string }> {
  const mode = validateAgyMode(opts.rawMode);
  if (opts.applyAcp) {
    await opts.applyAcp(mode);
    return { ok: true, mode };
  }
  if (!updateAgySettingsKey("agentMode", mode === "default" ? "" : mode, opts.homeDir)) {
    return { ok: false, error: "failed to update agy settings.json" };
  }
  return { ok: true, mode };
}
