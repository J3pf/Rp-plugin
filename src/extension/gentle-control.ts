// Gentle Control Plane (`agent.control`): owner-service bridge + Desktop RPC delegation.
import os from "node:os";
import type {
  AgentControlAction,
  AgentControlRequestBody,
  AgentControlResultBody,
  GentlePermissionMode,
  GentlePermissionsState,
  GentleProfileApplyResult,
  GentleProfileMode,
  GentleProfilesState,
  GentleReviewScope,
  GentleReviewState,
  GentleSubagentsState,
} from "../shared/protocol.ts";
import { hasDesktopRpcCommand, type DesktopRpcBridge, type DesktopRpcSender } from "./desktop-rpc.ts";
import {
  MAX_PROFILE_NAME_CHARS,
  listSessionsState,
  parsePermissionMode,
  projectProfileNotes,
  projectReviewOutcome,
  projectSubagentsRead,
  readSavedProfilesSummary,
  safeDispose,
  safeError,
  truncateStr,
  unavailableReview,
  type SessionManagerOwner,
} from "./gentle-control-helpers.ts";
import {
  handleBackgroundSubagents,
  handleChangesAction,
  handleJobsAction,
  handleModelsAction,
  handleProfileEditorGet,
  handleProfileSave,
  handleQueueAction,
  handleSessionsAction,
  handleSubagentThread,
  handleUpdateStatus,
  type DesktopActionCtx,
} from "./gentle-control-desktop.ts";

export type { SessionManagerOwner };

export const YOLO_HOST_UI_CHANNEL = "gentle:yolo:host-ui";
export const REVIEW_SERVICE_CHANNEL = "gentle:desktop:review-service";
export const REVIEW_SERVICE_SCHEMA = "gentle-pi.desktop-review-service/v1";
export const AGENTS_SERVICE_CHANNEL = "gentle:desktop:agents-service";
export const AGENTS_SERVICE_SCHEMA = "gentle-pi.desktop-agents-service/v1";
export const PROFILES_SERVICE_CHANNEL = "gentle:desktop:profiles-service";
export const PROFILES_SERVICE_SCHEMA = "gentle-pi.desktop-profiles-service/v1";

const DISCOVERY_TIMEOUT_MS = 150;

interface YoloUiAdapter {
  read(): Promise<string>;
  readMode?(): Promise<string>;
  readSnapshot?(): Promise<{ yolo: string; mode: string; defaultMode: string }>;
  setMode?(mode: GentlePermissionMode): Promise<boolean>;
  toggle(): Promise<void>;
  observe(refresh: () => void): () => void;
  dispose(): void;
}

interface ReviewOwnerStatus {
  global: "on" | "off" | "";
  cloneLocal: "on" | "off" | "";
  effective: "on" | "off";
  source: "default" | "global" | "clone_local";
}

type ReviewOwnerOutcome =
  | { kind: "status"; status: ReviewOwnerStatus }
  | { kind: "unknown" }
  | { kind: "unavailable" }
  | { kind: "failed" };

interface ReviewService {
  readonly schema: typeof REVIEW_SERVICE_SCHEMA;
  read(): Promise<ReviewOwnerOutcome>;
  write(request: { enabled: boolean; scope: GentleReviewScope }): Promise<ReviewOwnerOutcome>;
  dispose(): void;
}

interface AgentsService {
  readonly schema: typeof AGENTS_SERVICE_SCHEMA;
  read(): { sessionId: string; agents: unknown[] };
  cancel(id: string):
    | { kind: "ok"; agent?: unknown; requested: boolean; changed: boolean }
    | { kind: "not_found" };
  dispose(): void;
}

type ProfileApplyOwnerResult =
  | { status: "confirmation_required"; title: string; message: string; confirmation: string }
  | { status: "applied" | "not_applied"; notes?: Array<{ level?: unknown; text?: unknown }> }
  | { status: "unknown_profile" }
  | { status: "busy" };

interface ProfilesService {
  readonly schema: typeof PROFILES_SERVICE_SCHEMA;
  apply(request: { profile: string; mode: GentleProfileMode; confirmation?: string }): Promise<ProfileApplyOwnerResult>;
  clear?(): Promise<{ status: "cleared" | "unchanged" | "not_cleared" | "busy" }>;
  dispose(): void;
}

export interface GentleControlPi extends DesktopRpcSender {
  events?: {
    emit(channel: string, data: unknown): void;
  };
  setModel?(model: unknown): Promise<boolean> | boolean;
}

export interface GentleControlOpts {
  redactContent: boolean;
  discoveryTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  desktopRpc?: DesktopRpcBridge;
  sessionManager?: SessionManagerOwner | null;
}

function isYoloUiAdapter(value: unknown): value is YoloUiAdapter {
  if (!value || typeof value !== "object") return false;
  const a = value as Partial<YoloUiAdapter>;
  return (
    typeof a.read === "function" &&
    typeof a.toggle === "function" &&
    typeof a.observe === "function" &&
    typeof a.dispose === "function"
  );
}

function isReviewService(value: unknown): value is ReviewService {
  if (!value || typeof value !== "object") return false;
  const s = value as Partial<ReviewService>;
  return (
    s.schema === REVIEW_SERVICE_SCHEMA &&
    typeof s.read === "function" &&
    typeof s.write === "function" &&
    typeof s.dispose === "function"
  );
}

function isAgentsService(value: unknown): value is AgentsService {
  if (!value || typeof value !== "object") return false;
  const s = value as Partial<AgentsService>;
  return (
    s.schema === AGENTS_SERVICE_SCHEMA &&
    typeof s.read === "function" &&
    typeof s.cancel === "function" &&
    typeof s.dispose === "function"
  );
}

function isProfilesService(value: unknown): value is ProfilesService {
  if (!value || typeof value !== "object") return false;
  const s = value as Partial<ProfilesService>;
  return (
    s.schema === PROFILES_SERVICE_SCHEMA &&
    typeof s.apply === "function" &&
    typeof s.dispose === "function"
  );
}

function discoverService<T extends { dispose(): void }>(
  pi: GentleControlPi,
  context: unknown,
  channel: string,
  guard: (value: unknown) => value is T,
  timeoutMs = DISCOVERY_TIMEOUT_MS,
): Promise<T | undefined> {
  if (!pi?.events || typeof pi.events.emit !== "function") return Promise.resolve(undefined);
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(undefined);
    }, timeoutMs);
    timer.unref?.();

    const respond = (value: unknown) => {
      if (!guard(value)) return;
      if (settled) {
        safeDispose(value);
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    try {
      pi.events!.emit(channel, { context, respond });
    } catch {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(undefined);
      }
    }
  });
}

async function readPermissionsFromAdapter(adapter: YoloUiAdapter): Promise<GentlePermissionsState> {
  if (typeof adapter.readSnapshot === "function") {
    const snap = await adapter.readSnapshot();
    const mode = parsePermissionMode(snap?.mode);
    const defaultMode = parsePermissionMode(snap?.defaultMode);
    const yolo = snap?.yolo === "ON" || mode === "yolo" || mode === "super-yolo";
    return {
      available: true,
      ...(mode ? { mode } : {}),
      ...(defaultMode ? { defaultMode } : {}),
      yolo,
    };
  }
  const mode = typeof adapter.readMode === "function" ? parsePermissionMode(await adapter.readMode()) : undefined;
  const display = await adapter.read();
  const yolo = display === "ON" || mode === "yolo" || mode === "super-yolo";
  return {
    available: true,
    ...(mode ? { mode } : {}),
    yolo,
  };
}

async function handleGetState(
  pi: GentleControlPi,
  context: unknown,
  reqId: string,
  action: AgentControlAction,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
  homeDir: string,
  opts: GentleControlOpts,
): Promise<AgentControlResultBody> {
  const [yoloAdapter, reviewService, agentsService, profilesService] = await Promise.all([
    discoverService(pi, context, YOLO_HOST_UI_CHANNEL, isYoloUiAdapter, timeoutMs),
    discoverService(pi, context, REVIEW_SERVICE_CHANNEL, isReviewService, timeoutMs),
    discoverService(pi, context, AGENTS_SERVICE_CHANNEL, isAgentsService, timeoutMs),
    discoverService(pi, context, PROFILES_SERVICE_CHANNEL, isProfilesService, timeoutMs),
  ]);

  try {
    const [permissions, review, subagents, sessions] = await Promise.all([
      (async (): Promise<GentlePermissionsState> => {
        if (!yoloAdapter) return { available: false };
        try {
          return await readPermissionsFromAdapter(yoloAdapter);
        } catch {
          return { available: false };
        }
      })(),
      (async (): Promise<GentleReviewState> => {
        if (!reviewService) return unavailableReview();
        try {
          return projectReviewOutcome(await reviewService.read());
        } catch {
          return unavailableReview();
        }
      })(),
      (async (): Promise<GentleSubagentsState> => {
        if (!agentsService) return { available: false, items: [] };
        try {
          return projectSubagentsRead(agentsService.read());
        } catch {
          return { available: false, items: [] };
        }
      })(),
      listSessionsState(context, "project", opts.sessionManager),
    ]);

    const savedProfiles = readSavedProfilesSummary(env, homeDir);
    const profiles: GentleProfilesState = {
      available: !!profilesService,
      active: savedProfiles.active,
      items: savedProfiles.items,
    };

    const desktopRpcAvailable = !!opts.desktopRpc && hasDesktopRpcCommand(pi);
    return { reqId, ok: true, action, permissions, review, subagents, profiles, sessions, desktopRpcAvailable };
  } finally {
    safeDispose(yoloAdapter);
    safeDispose(reviewService);
    safeDispose(agentsService);
    safeDispose(profilesService);
  }
}

async function handleSetPermissionMode(
  pi: GentleControlPi,
  context: unknown,
  req: AgentControlRequestBody,
  reqId: string,
  action: AgentControlAction,
  timeoutMs: number,
): Promise<AgentControlResultBody> {
  const targetMode = parsePermissionMode(req.mode);
  if (!targetMode) {
    return { reqId, ok: false, action, error: "Invalid permission mode" };
  }
  const adapter = await discoverService(pi, context, YOLO_HOST_UI_CHANNEL, isYoloUiAdapter, timeoutMs);
  if (!adapter) {
    return {
      reqId,
      ok: false,
      action,
      permissions: { available: false },
      error: "Permissions owner unavailable for this session",
    };
  }
  try {
    if (typeof adapter.setMode !== "function") {
      const permissions = await readPermissionsFromAdapter(adapter).catch(() => ({ available: false }));
      return {
        reqId,
        ok: false,
        action,
        permissions,
        error: "Session permissions adapter does not support changing mode",
      };
    }
    const applied = await adapter.setMode(targetMode);
    const permissions = await readPermissionsFromAdapter(adapter).catch((): GentlePermissionsState =>
      applied ? { available: true, mode: targetMode } : { available: true },
    );
    if (!applied) {
      return {
        reqId,
        ok: false,
        action,
        permissions,
        error: "Permission mode change was not applied",
      };
    }
    return { reqId, ok: true, action, permissions };
  } catch (err) {
    return { reqId, ok: false, action, error: safeError(err) };
  } finally {
    safeDispose(adapter);
  }
}

async function handleSetReviewMode(
  pi: GentleControlPi,
  context: unknown,
  req: AgentControlRequestBody,
  reqId: string,
  action: AgentControlAction,
  timeoutMs: number,
): Promise<AgentControlResultBody> {
  if (typeof req.enabled !== "boolean") {
    return { reqId, ok: false, action, error: "Invalid review mode enabled flag" };
  }
  const scope: GentleReviewScope | null =
    req.scope === "global" ? "global" : req.scope === "clone" || req.scope === undefined ? "clone" : null;
  if (!scope) {
    return { reqId, ok: false, action, error: "Invalid review mode scope" };
  }
  const service = await discoverService(pi, context, REVIEW_SERVICE_CHANNEL, isReviewService, timeoutMs);
  if (!service) {
    return {
      reqId,
      ok: false,
      action,
      review: unavailableReview(),
      error: "Review mode owner unavailable for this session",
    };
  }
  try {
    const outcome = await service.write({ enabled: req.enabled, scope });
    const review = projectReviewOutcome(outcome);
    if (!review.available) {
      return {
        reqId,
        ok: false,
        action,
        review,
        error: "Review mode change did not confirm",
      };
    }
    return { reqId, ok: true, action, review };
  } catch (err) {
    return { reqId, ok: false, action, review: unavailableReview(), error: safeError(err) };
  } finally {
    safeDispose(service);
  }
}

async function handleCancelSubagent(
  pi: GentleControlPi,
  context: unknown,
  req: AgentControlRequestBody,
  reqId: string,
  action: AgentControlAction,
  timeoutMs: number,
): Promise<AgentControlResultBody> {
  const taskId = typeof req.taskId === "string" ? req.taskId.trim() : "";
  if (!taskId || taskId.length > 128) {
    return { reqId, ok: false, action, error: "Invalid subagent taskId" };
  }
  const service = await discoverService(pi, context, AGENTS_SERVICE_CHANNEL, isAgentsService, timeoutMs);
  if (!service) {
    return {
      reqId,
      ok: false,
      action,
      subagents: { available: false, items: [] },
      error: "Subagents owner unavailable for this session",
    };
  }
  try {
    const outcome = service.cancel(taskId);
    const subagents = projectSubagentsRead(service.read());
    if (!outcome || outcome.kind !== "ok") {
      return {
        reqId,
        ok: false,
        action,
        subagents,
        error: "Subagent not found in this session",
      };
    }
    return {
      reqId,
      ok: true,
      action,
      subagents,
      cancelled: {
        taskId,
        requested: Boolean(outcome.requested),
        changed: Boolean(outcome.changed),
      },
    };
  } catch (err) {
    return { reqId, ok: false, action, error: safeError(err) };
  } finally {
    safeDispose(service);
  }
}

async function handleApplyProfile(
  pi: GentleControlPi,
  context: unknown,
  req: AgentControlRequestBody,
  reqId: string,
  action: AgentControlAction,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
  homeDir: string,
): Promise<AgentControlResultBody> {
  const profile = typeof req.profile === "string" ? req.profile.trim() : "";
  if (!profile || profile.length > MAX_PROFILE_NAME_CHARS) {
    return { reqId, ok: false, action, error: "Invalid profile name" };
  }
  const mode: GentleProfileMode = req.profileMode === "default" ? "default" : "session";
  const confirmation =
    typeof req.confirmation === "string" && req.confirmation.trim().length > 0
      ? req.confirmation.trim().slice(0, 128)
      : undefined;
  const service = await discoverService(pi, context, PROFILES_SERVICE_CHANNEL, isProfilesService, timeoutMs);
  if (!service) {
    return {
      reqId,
      ok: false,
      action,
      profiles: { available: false, items: [] },
      error: "Profiles owner unavailable for this session",
    };
  }
  try {
    const raw = await service.apply({ profile, mode, ...(confirmation ? { confirmation } : {}) });
    const saved = readSavedProfilesSummary(env, homeDir);
    const profiles: GentleProfilesState = {
      available: true,
      active: raw?.status === "applied" ? profile : saved.active,
      items: saved.items,
    };
    if (raw?.status === "confirmation_required") {
      const confirmationToken =
        typeof raw.confirmation === "string" ? truncateStr(raw.confirmation.trim(), 128) : "";
      if (!confirmationToken) {
        return { reqId, ok: false, action, profiles, error: "Profile confirmation token missing" };
      }
      const profileResult: GentleProfileApplyResult = {
        status: "confirmation_required",
        profile,
        mode,
        title: truncateStr(String(raw.title ?? "Confirm profile change"), 200),
        message: truncateStr(String(raw.message ?? ""), 1000),
        confirmation: confirmationToken,
      };
      return { reqId, ok: true, action, profiles, profileResult };
    }
    if (raw?.status === "applied") {
      return {
        reqId,
        ok: true,
        action,
        profiles,
        profileResult: { status: "applied", profile, mode, notes: projectProfileNotes(raw.notes) },
      };
    }
    if (raw?.status === "not_applied") {
      return {
        reqId,
        ok: false,
        action,
        profiles,
        profileResult: { status: "not_applied", profile, mode, notes: projectProfileNotes(raw.notes) },
        error: "Profile was not applied",
      };
    }
    if (raw?.status === "unknown_profile") {
      return {
        reqId,
        ok: false,
        action,
        profiles,
        profileResult: { status: "unknown_profile", profile, mode },
        error: "No saved profile with that name",
      };
    }
    if (raw?.status === "busy") {
      return {
        reqId,
        ok: false,
        action,
        profiles,
        profileResult: { status: "busy", profile, mode },
        error: "Another profile apply is in progress",
      };
    }
    return { reqId, ok: false, action, profiles, error: "Unexpected profile apply response" };
  } catch (err) {
    return { reqId, ok: false, action, error: safeError(err) };
  } finally {
    safeDispose(service);
  }
}

async function handleClearProfile(
  pi: GentleControlPi,
  context: unknown,
  reqId: string,
  action: AgentControlAction,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
  homeDir: string,
): Promise<AgentControlResultBody> {
  const service = await discoverService(pi, context, PROFILES_SERVICE_CHANNEL, isProfilesService, timeoutMs);
  if (!service || typeof service.clear !== "function") {
    safeDispose(service);
    return { reqId, ok: false, action, error: "Profiles clear unavailable for this session" };
  }
  try {
    const raw = await service.clear();
    const saved = readSavedProfilesSummary(env, homeDir);
    const profiles: GentleProfilesState = { available: true, active: saved.active, items: saved.items };
    if (raw?.status === "cleared" || raw?.status === "unchanged") {
      return { reqId, ok: true, action, profiles, profileResult: { status: raw.status } };
    }
    return { reqId, ok: false, action, profiles, error: "Could not clear session profile" };
  } catch (err) {
    return { reqId, ok: false, action, error: safeError(err) };
  } finally {
    safeDispose(service);
  }
}

export async function handleGentleControl(
  pi: GentleControlPi,
  context: unknown,
  req: AgentControlRequestBody,
  opts: GentleControlOpts,
): Promise<AgentControlResultBody> {
  const reqId = req.reqId;
  const action = req.action as AgentControlAction;
  const timeoutMs = opts.discoveryTimeoutMs ?? DISCOVERY_TIMEOUT_MS;
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? os.homedir();

  if (opts.redactContent) {
    return {
      reqId,
      ok: false,
      action,
      error: "Gentle Control is disabled while redactContent is enabled",
    };
  }

  const desktopCtx: DesktopActionCtx = {
    pi,
    context,
    req,
    reqId,
    action,
    env,
    homeDir,
    desktopRpc: opts.desktopRpc,
    sessionManager: opts.sessionManager,
  };

  switch (action) {
    case "get_state":
      return handleGetState(pi, context, reqId, action, timeoutMs, env, homeDir, opts);
    case "set_permission_mode":
      return handleSetPermissionMode(pi, context, req, reqId, action, timeoutMs);
    case "set_review_mode":
      return handleSetReviewMode(pi, context, req, reqId, action, timeoutMs);
    case "cancel_subagent":
      return handleCancelSubagent(pi, context, req, reqId, action, timeoutMs);
    case "apply_profile":
      return handleApplyProfile(pi, context, req, reqId, action, timeoutMs, env, homeDir);
    case "clear_profile":
      return handleClearProfile(pi, context, reqId, action, timeoutMs, env, homeDir);
    case "get_profile_editor":
      return handleProfileEditorGet(desktopCtx);
    case "save_profile":
      return handleProfileSave(desktopCtx);
    case "list_sessions":
    case "switch_session":
      return handleSessionsAction(desktopCtx);
    case "list_jobs":
    case "get_job_output":
    case "cancel_job":
      return handleJobsAction(desktopCtx);
    case "get_changes":
    case "get_change_diff":
      return handleChangesAction(desktopCtx);
    case "get_subagent_thread":
      return handleSubagentThread(desktopCtx);
    case "get_background_subagents":
    case "set_background_subagents":
      return handleBackgroundSubagents(desktopCtx);
    case "get_update_status":
      return handleUpdateStatus(desktopCtx);
    case "list_models":
    case "set_model":
      return handleModelsAction(desktopCtx);
    case "get_queue":
    case "edit_queued":
    case "send_queued_now":
      return handleQueueAction(desktopCtx);
    default:
      return { reqId, ok: false, action, error: "Unsupported control action" };
  }
}
