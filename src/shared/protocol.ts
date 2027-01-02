// Local mirror of the RP wire protocol v1 (rp-relay/docs/PROTOCOLO.md).
// Kept dependency-free so the plugin works without @j3pf/rp-protocol being published.
import { ulid } from "ulid";
import type { Sealed, SealedText } from "./e2e/seal.ts";

export type { Sealed, SealedText };

export const PROTOCOL_VERSION = 1;

export interface Envelope<D = any> {
  v: number;
  t: string;
  id?: string;
  re?: string;
  ts: number;
  d: D;
}

export function newId(): string {
  return ulid();
}

export function envelope<D>(t: string, d: D, opts: { id?: string; re?: string } = {}): Envelope<D> {
  const e: Envelope<D> = { v: PROTOCOL_VERSION, t, ts: Date.now(), d };
  if (opts.id) e.id = opts.id;
  if (opts.re) e.re = opts.re;
  return e;
}

export function parseEnvelope(raw: unknown): Envelope | null {
  let o: unknown = raw;
  if (typeof raw === "string") {
    if (Buffer.byteLength(raw, "utf8") > MAX_FRAME_BYTES) return null;
    try {
      o = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!o || typeof o !== "object" || Array.isArray(o)) return null;
  const rec = o as Record<string, unknown>;
  if (typeof rec.v !== "number" || !Number.isInteger(rec.v) || rec.v < 1) return null;
  if (typeof rec.t !== "string" || rec.t.length < 1 || rec.t.length > 64) return null;
  if (rec.id !== undefined && (typeof rec.id !== "string" || rec.id.length < 1 || rec.id.length > 128)) return null;
  if (rec.re !== undefined && (typeof rec.re !== "string" || rec.re.length < 1 || rec.re.length > 128)) return null;
  if (rec.ts !== undefined && (typeof rec.ts !== "number" || !Number.isFinite(rec.ts))) return null;
  if (rec.d !== undefined && (rec.d === null || typeof rec.d !== "object" || Array.isArray(rec.d))) return null;
  return {
    v: rec.v,
    t: rec.t,
    id: rec.id as string | undefined,
    re: rec.re as string | undefined,
    ts: typeof rec.ts === "number" ? rec.ts : Date.now(),
    d: (rec.d ?? {}) as Record<string, unknown>,
  };
}

export const CLOSE = {
  NORMAL: 1000,
  SERVICE_RESTART: 1012,
  TRY_AGAIN_LATER: 1013,
  INVALID_TOKEN: 4001,
  INCOMPATIBLE: 4002,
  REPLACED: 4003,
  BAD_FRAME: 4008,
} as const;

export const MAX_FRAME_BYTES = 1024 * 1024;

export type AgentStatus = "idle" | "working" | "waiting_input" | "compacting" | "error" | "done";
export type CommChannel = "intercom" | "orchestrator";
export type CommAction = "send" | "ask" | "reply" | "handover" | "message";
export type CommDirection = "out" | "in";

export interface CommPeer {
  sessionId: string | null;
  name: string | null;
  cwd: string | null;
  ref: string | null;
}

export interface CommEvent {
  type: "comm";
  commId: string;
  direction: CommDirection;
  channel: CommChannel;
  action: CommAction;
  peer: CommPeer;
  messageId: string | null;
  replyTo: string | null;
  expectsReply: boolean;
  text: string | null;
  truncated: boolean;
  delivered?: boolean | null;
  at: number;
}
export type AgentEventPayload = CommEvent | SubagentUpdateEvent | TodoUpdateEvent | Record<string, unknown>;
export type GentleMode = "normal" | "auto" | "yolo" | "super-yolo" | "unknown";
export type GentlePermissionMode = "normal" | "auto" | "yolo" | "super-yolo";
export type GentleReviewScope = "clone" | "global";
export type GentleReviewWireScope = "enabled" | "disabled" | "unset" | "unknown";
export type GentleProfileMode = "session" | "default";
export type GentleSessionsScope = "project" | "all";
export type GentleBackgroundPolicy = "on" | "off";
export type AgentQueueKind = "steer" | "followUp";
export type AgentControlAction =
  | "get_state"
  | "set_permission_mode"
  | "set_review_mode"
  | "cancel_subagent"
  | "apply_profile"
  | "clear_profile"
  | "get_profile_editor"
  | "save_profile"
  | "list_sessions"
  | "switch_session"
  | "list_jobs"
  | "get_job_output"
  | "cancel_job"
  | "get_changes"
  | "get_change_diff"
  | "get_subagent_thread"
  | "get_background_subagents"
  | "set_background_subagents"
  | "get_update_status"
  | "list_models"
  | "set_model"
  | "get_queue"
  | "edit_queued"
  | "send_queued_now"
  | "set_effort"
  | "set_thinking"
  | "set_agy_mode"
  | "rename_session"
  | "compact_conversations";

export interface GentleProfileDraft {
  config: Record<string, unknown>;
  orchestratorMode?: string | null;
  controlledEngineering?: boolean | null;
}

export type AgyEffortLevel = "none" | "low" | "medium" | "high" | "xhigh" | "max";
export type AgyExecutionMode = "default" | "accept-edits" | "auto" | "plan";

export interface AgyControlState {
  available: boolean;
  effort?: AgyEffortLevel | null;
  availableEfforts?: AgyEffortLevel[];
  showThinking?: boolean;
  mode?: AgyExecutionMode | null;
  conversationId?: string | null;
  conversationTitle?: string | null;
  acpBacked?: boolean;
  serverAvailable?: boolean;
}

export interface AgentControlRequestBody {
  reqId: string;
  deviceId: string;
  action: AgentControlAction;
  mode?: GentlePermissionMode;
  enabled?: boolean;
  scope?: GentleReviewScope;
  taskId?: string;
  profile?: string;
  profileMode?: GentleProfileMode;
  profileDraft?: GentleProfileDraft;
  profileBase?: Record<string, unknown> | null;
  confirmation?: string;
  sessionScope?: GentleSessionsScope;
  sessionId?: string;
  jobId?: string;
  rootId?: string;
  filePath?: string;
  sinceVersion?: number;
  policy?: GentleBackgroundPolicy;
  provider?: string;
  modelId?: string;
  queueKind?: AgentQueueKind;
  queueIndex?: number;
  effort?: AgyEffortLevel;
  agyMode?: AgyExecutionMode;
  name?: string;
  conversationIds?: string[];
}

export interface GentlePermissionsState {
  available: boolean;
  mode?: GentlePermissionMode;
  defaultMode?: GentlePermissionMode;
  yolo?: boolean;
}

export interface GentleReviewState {
  available: boolean;
  effective: "enabled" | "disabled" | "unknown";
  source: "default" | "global" | "clone" | "unknown";
  scopes: {
    global: GentleReviewWireScope;
    clone: GentleReviewWireScope;
  };
}

export interface GentleSubagentUsage {
  total: number;
  cost: number;
  input?: number;
  output?: number;
  cache?: number;
  reasoning?: number;
}

export interface GentleSubagentItem {
  id: string;
  agent: string;
  status: string;
  model: string;
  modelSource?: string;
  fallbackFrom?: string;
  thinking?: string;
  lastStep: string;
  usage: GentleSubagentUsage;
  turns?: number;
  toolCalls?: number;
  activeTool?: string;
}

export interface GentleSubagentsState {
  available: boolean;
  items: GentleSubagentItem[];
}

export interface GentleSubagentCancelResult {
  taskId: string;
  requested: boolean;
  changed: boolean;
}

export interface GentleProfileNote {
  level: "info" | "warning" | "error";
  text: string;
}

export interface GentleProfilesState {
  available: boolean;
  active?: string | null;
  items: string[];
}

export interface GentleProfileApplyResult {
  status:
    | "applied"
    | "not_applied"
    | "confirmation_required"
    | "cleared"
    | "unchanged"
    | "unknown_profile"
    | "busy";
  profile?: string;
  mode?: GentleProfileMode;
  title?: string;
  message?: string;
  confirmation?: string;
  notes?: GentleProfileNote[];
}

export interface GentleSessionItem {
  id: string;
  name?: string;
  modified: number;
  messageCount?: number;
  firstMessage: string;
  project: string;
  current: boolean;
}

export interface GentleSessionsState {
  available: boolean;
  canSwitch: boolean;
  items: GentleSessionItem[];
}

export interface GentleJobItem {
  id: string;
  label: string;
  status: string;
  startedAt?: number;
  elapsedMs?: number;
  finishedAt?: number;
  exitCode?: number | null;
}

export interface GentleJobsState {
  available: boolean;
  running: GentleJobItem[];
  recent: GentleJobItem[];
}

export interface GentleJobOutput {
  id: string;
  label?: string;
  status?: string;
  output: string;
  truncated: boolean;
}

export interface GentleChangeRoot {
  id: string;
  label: string;
}

export interface GentleChangeFile {
  root: string;
  path: string;
  status: string;
  added?: number;
  deleted?: number;
}

export interface GentleChangesState {
  available: boolean;
  roots: GentleChangeRoot[];
  files: GentleChangeFile[];
  truncated: boolean;
}

export interface GentleChangeDiff {
  root: string;
  path: string;
  diff: string;
  truncated: boolean;
}

export interface GentleSubagentThreadItem {
  kind: string;
  text?: string;
  name?: string;
  args?: string;
  running?: boolean;
  isError?: boolean;
  output?: string;
}

export interface GentleSubagentThread {
  id: string;
  version: number;
  items: GentleSubagentThreadItem[];
  dropped?: number;
  truncated: boolean;
}

export interface GentleBackgroundSubagentsState {
  available: boolean;
  effective: boolean;
  source?: string;
  capability?: string;
  status?: string;
  confirmation?: string;
  message?: string;
}

export interface GentleUpdateStatus {
  available: boolean;
  current?: string;
  latest?: string;
  updateAvailable?: boolean;
  notes?: string;
}

export interface AgentModelInfo {
  provider: string;
  id: string;
  name: string;
  reasoning?: boolean;
  thinkingLevelMap?: Record<string, string> | null;
  inputCost?: number;
  outputCost?: number;
  cacheReadCost?: number;
  cacheWriteCost?: number;
  active?: boolean;
}

export interface GentleProfileBinding {
  session?: string | null;
  default?: string | null;
  repo?: string | null;
  effective?: string | null;
  source?: string | null;
}

export interface GentleAgentDefinition {
  name: string;
  role?: string | null;
  description?: string | null;
  job?: string | null;
  defaultModel?: string | null;
  defaultThinking?: string | null;
}

export interface GentleProfileEditorState {
  canEdit: boolean;
  profiles: Record<string, unknown>;
  workflow?: unknown;
  active?: string | null;
  binding?: GentleProfileBinding | null;
  agentDefinitions?: GentleAgentDefinition[];
  models?: AgentModelInfo[];
  revision?: string | null;
}

export interface GentleProfileSaveResult {
  profile?: string;
  status: "saved" | "stale" | "not_saved";
  notes?: GentleProfileNote[];
}

export interface AgentModelsState {
  available: boolean;
  activeProvider?: string | null;
  activeModelId?: string | null;
  items: AgentModelInfo[];
}

export interface AgentQueueState {
  available: boolean;
  canEdit: boolean;
  steering: string[];
  followUp: string[];
  poppedText?: string | null;
}

export interface AgentControlResultBody {
  reqId: string;
  agentId?: string;
  ok: boolean;
  action: AgentControlAction;
  permissions?: GentlePermissionsState;
  review?: GentleReviewState;
  subagents?: GentleSubagentsState;
  cancelled?: GentleSubagentCancelResult;
  profiles?: GentleProfilesState;
  profileResult?: GentleProfileApplyResult;
  profileEditor?: GentleProfileEditorState;
  profileSave?: GentleProfileSaveResult;
  sessions?: GentleSessionsState;
  jobs?: GentleJobsState;
  jobOutput?: GentleJobOutput;
  changes?: GentleChangesState;
  changeDiff?: GentleChangeDiff;
  subagentThread?: GentleSubagentThread;
  backgroundSubagents?: GentleBackgroundSubagentsState;
  updateStatus?: GentleUpdateStatus;
  models?: AgentModelsState;
  queue?: AgentQueueState;
  agy?: AgyControlState;
  desktopRpcAvailable?: boolean;
  error?: string;
}

export interface HostAgyConversation {
  id: string;
  title: string;
  status?: string | null;
  sizeLabel?: string | null;
  modifiedAt?: string | null;
}

export interface HostAgyCatalogResult {
  available: boolean;
  models: AgentModelInfo[];
  agents: string[];
  conversations: HostAgyConversation[];
  acpAvailable?: boolean;
  serverRunning?: boolean;
  error?: string;
}

export interface HostAgyArtifact {
  name: string;
  path: string;
  size: number;
  mtimeMs: number;
  kind: "markdown" | "image" | "other";
}

export interface HostAgyArtifactsResult {
  available: boolean;
  conversationId: string;
  artifacts: HostAgyArtifact[];
  error?: string;
}
export type PromptKind = "confirm" | "select" | "input" | "questionnaire";
export type PromptCategory = "permission" | "question" | "dialog";
export type Danger = "low" | "medium" | "high";
export type DeliveryMethod = "api" | "interactive" | "herdr";
export type Disposition =
  | "sent"
  | "queued_steer"
  | "queued_followup"
  | "typed"
  | "typed_after_dialog"
  | "command"
  | "duplicate"
  | "rejected";
export type DeliveryError = null | "agent_blocked" | "herdr_unavailable" | "interactive_unavailable" | "e2e_unseal_failed";

export type TodoStatus = "pending" | "in_progress" | "blocked" | "done" | "dropped";

export interface TodoTask {
  id: string | number;
  title: string;
  status: TodoStatus;
  note?: string | null;
}

export interface TodoUpdateEvent {
  type: "todo_update";
  tasks: TodoTask[];
}

export interface SubagentToolCall {
  toolCallId: string;
  name: string;
  status: string;
  durationMs?: number;
}

export interface SubagentTokens {
  prompt?: number;
  completion?: number;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  total?: number;
  cost?: number;
}

export interface SubagentUpdateEvent {
  type: "subagent_update";
  taskId: string;
  agent: string;
  label?: string;
  status: string;
  model?: string;
  thinking?: string;
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
  turns?: number;
  toolCalls?: number;
  tokens?: SubagentTokens;
  cost?: number;
  error?: string;
  result?: unknown;
  tools?: string[];
  swarmRole?: string;
  workflowPhase?: string;
}

export interface PromptOption {
  id: string;
  label: SealedText;
  description?: string;
  preview?: string;
}

export interface PromptQuestion {
  question: SealedText;
  header?: SealedText;
  multiSelect?: boolean;
  allowFreeText?: boolean;
  options: PromptOption[];
}

export interface PromptContext<TText extends SealedText = SealedText> {
  happening?: TText | null;
  done?: TText | null;
  risk?: TText | null;
  recommendation?: TText | null;
  ifUnanswered?: TText | null;
}

export interface PromptSealedView {
  deviceId: string;
  title: SealedText;
  message?: SealedText | null;
  context?: PromptContext | null;
  options?: PromptOption[];
  questions?: PromptQuestion[] | null;
  allowFreeText?: boolean;
}

export interface PromptOpen {
  promptId: string;
  agentId?: string;
  kind: PromptKind;
  category: PromptCategory;
  title: SealedText;
  message?: SealedText | null;
  context?: PromptContext | null;
  options?: PromptOption[];
  allowFreeText?: boolean;
  placeholder?: string | null;
  questions?: PromptQuestion[] | null;
  sealedFor?: string;
  sealedViews?: PromptSealedView[];
  push?: Array<{ deviceId: string; body: Sealed }>;
  source?: { extension?: string; tool?: string; subagent?: boolean };
  tool?: { name: string; args?: unknown };
  danger?: Danger;
  expiresAt?: number | null;
}

export type Answer =
  | { optionIds: string[]; text?: SealedText }
  | { confirmed: boolean }
  | { text: SealedText }
  | { cancelled: boolean }
  | { answers: Array<{ questionIndex: number; optionIds?: string[]; text?: SealedText }> };

export type ResolvedBy = "local" | "remote" | "timeout" | "cancelled";

export interface UserMessageBody<TText extends SealedText = string> {
  clientMsgId: string;
  deviceId?: string;
  text: TText;
  attachments?: Array<{ blobId: string; name: string; mime: string; size: number; sha256?: string }>;
  delivery?: "auto" | "steer" | "followUp";
  method?: "auto" | "api" | "interactive" | "herdr";
  asCommand?: boolean;
}

/** Wire-level `user.message` body before E2E unsealing (`text` may be plaintext or `Sealed`). */
export type WireUserMessageBody = UserMessageBody<SealedText>;

export interface AgentHerdrLocation {
  paneId: string;
  /**
   * Raw Herdr tab ID, or for bridged sessions optionally prefixed with
   * `[#<4-digit order>][~done][@<tokens>/<contextWindow>]|<tabId>` for card ordering/badges.
   */
  tabId?: string | null;
  workspaceId?: string | null;
  session?: string | null;
}

/** Encode optional panel display metadata into `AgentHerdrLocation.tabId` for bridged sessions. */
export function encodeHerdrTabId(opts: {
  tabId: string | null;
  orderIndex?: number | null;
  isDone?: boolean;
  context?: { tokens: number; contextWindow: number } | null;
}): string | null {
  const idx = opts.orderIndex;
  const hasOrder = typeof idx === "number" && Number.isFinite(idx) && idx > 0;
  const isDone = !!opts.isDone;
  const ctx = opts.context;
  const hasCtx = !!ctx && ctx.tokens > 0 && ctx.contextWindow > 0;
  if (!hasOrder && !isDone && !hasCtx) {
    return opts.tabId;
  }
  const orderPart = hasOrder ? `#${String(Math.floor(idx!)).padStart(4, "0")}` : "";
  const donePart = isDone ? "~done" : "";
  const ctxPart = hasCtx ? `@${ctx!.tokens}/${ctx!.contextWindow}` : "";
  return `${orderPart}${donePart}${ctxPart}|${opts.tabId ?? ""}`;
}

export type AgentClosedReason = "pane_closed";

export interface AgentClosedBody {
  reason: AgentClosedReason;
}

export interface AgentSubagentSummary {
  taskId: string;
  agent: string;
  label?: string | null;
  status: string;
  startedAt?: number | null;
  endedAt?: number | null;
}

export const MAX_HELLO_SUBAGENTS = 20;

/**
 * Projects `SubagentUpdateEvent[]` into bounded `AgentSubagentSummary[]` matching
 * `Rp-relay/packages/protocol/src/agent.ts` (`maxItems: 20`, clipped field lengths).
 */
export function toAgentSubagentSummaries(events: readonly SubagentUpdateEvent[]): AgentSubagentSummary[] {
  const valid: AgentSubagentSummary[] = [];
  for (const ev of events) {
    const taskId = typeof ev.taskId === "string" ? ev.taskId.trim().slice(0, 128) : "";
    const agent = typeof ev.agent === "string" ? ev.agent.trim().slice(0, 200) : "";
    const status = typeof ev.status === "string" ? ev.status.trim().slice(0, 32) : "";
    if (!taskId || !agent || !status) continue;
    const summary: AgentSubagentSummary = { taskId, agent, status };
    if (typeof ev.label === "string") {
      summary.label = ev.label.slice(0, 200);
    }
    if (typeof ev.startedAt === "number" && Number.isFinite(ev.startedAt)) {
      summary.startedAt = ev.startedAt;
    }
    if (typeof ev.endedAt === "number" && Number.isFinite(ev.endedAt)) {
      summary.endedAt = ev.endedAt;
    }
    valid.push(summary);
  }
  return valid.length > MAX_HELLO_SUBAGENTS ? valid.slice(-MAX_HELLO_SUBAGENTS) : valid;
}

export interface AgentSnapshotEntry {
  eid: string;
  kind: string;
  at: number;
  msg: unknown;
}

export interface AgentSnapshotBody {
  epoch: string;
  seq: number;
  entries: AgentSnapshotEntry[];
  truncated?: boolean;
  historyBefore?: string | null;
  lastActivityAt?: number | null;
}

export interface AgentHistoryEarlierRequestBody {
  reqId: string;
  deviceId?: string;
  beforeCursor: string;
  limit?: number;
}

export interface AgentHistoryEarlierResultBody {
  reqId: string;
  entries: AgentSnapshotEntry[];
  historyBefore?: string | null;
  hasMore: boolean;
  error?: string;
}

export interface AgentHelloBody {
  agentId: string;
  kind: string;
  instance: string;
  /** Capabilities of this agent (PROTOCOLO-V2 §6); `enc1` means sealed content is available. */
  caps?: string[];
  epoch: string;
  pi: { version: string; mode: string };
  plugin: { version: string; features: string[] };
  session: { id: string; file: string | null; name: string | null };
  host: { hostname: string; user: string; pid: number; os: string };
  launcher: string;
  herdr: AgentHerdrLocation | null;
  gentle: { version: string | null; mode: GentleMode } | null;
  transport: "ws" | "longpoll";
  redacted: boolean;
  cwd: string;
  spawnId: string | null;
  git: { branch: string | null; dirty: boolean };
  model: { provider: string; id: string } | null;
  thinking: string | null;
  status: AgentStatus;
  lastError?: string | null;
  openPrompts: PromptOpen[];
  todos?: { tasks: TodoTask[] } | null;
  subagents?: AgentSubagentSummary[];
}

export interface DevPort {
  port: number;
  label?: string | null;
}

export interface AgentSummary {
  agentId: string;
  machineId: string;
  machineName: string;
  machineContext: string;
  machineColor: string;
  sessionName?: string | null;
  cwd?: string | null;
  gitBranch?: string | null;
  model?: string | null;
  status: AgentStatus;
  online: boolean;
  lastSeenAt: number;
  openPromptCount: number;
  lastMessagePreview?: string | null;
  launcher?: string | null;
  herdr?: unknown;
  gentleMode?: string | null;
  redacted: boolean;
  spawnedByHost: boolean;
  kind?: string;
  activeTask?: string | null;
  contextTokens?: number | null;
  contextWindow?: number | null;
  contextPercent?: number | null;
  devPorts?: DevPort[];
  progress?: number | null;
  lastError?: string | null;
  lastSeq?: number | null;
  lastDoneSeq?: number | null;
  subagentSummaries?: AgentSubagentSummary[];
  caps?: string[];
}

export interface AgentDeviceEntry {
  deviceId: string;
  pubkey: string;
  caps?: string[];
}

export interface WelcomeBody {
  serverTime?: number;
  lastSeq?: number | null;
  pendingAnswers?: Array<{ promptId: string; answer: Answer; deviceId?: string }>;
  relayId?: string;
  caps?: string[];
  devices?: AgentDeviceEntry[];
}

export interface AgentDevicesUpdateBody {
  devices: AgentDeviceEntry[];
}

export type QuotaPaceStatus = "reserve" | "on-pace" | "deficit";
export type QuotaProvenance = "live-api" | "cli-usage" | "statusline" | "sticky-cache";

export interface QuotaSpend {
  used: number;
  limit?: number | null;
  currency?: string | null;
}

export interface QuotaWindow {
  id: string;
  label: string | null;
  usedPercent: number;
  remainingPercent: number;
  resetsAt: string | null;
  resetsInSec: number | null;
  note: string | null;
  sparkline?: string | null;
  burnPctPerHour?: number | null;
  paceStatus?: QuotaPaceStatus | null;
  runsOutInSec?: number | null;
  unlimited?: boolean;
}

export interface MachineQuota {
  family: string;
  label: string;
  plan: string | null;
  ok: boolean;
  notConfigured?: boolean;
  error: string | null;
  primaryWindowId: string | null;
  windows: QuotaWindow[];
  updatedAt: string | null;
  recommended?: boolean;
  recommendedReason?: string | null;
  resetCredits?: number | null;
  staleAgeSec?: number | null;
  incident?: string | null;
  provenance?: QuotaProvenance | null;
  spend?: QuotaSpend | null;
}

export interface HostHelloBody {
  machineId: string;
  hostname: string;
  roots: string[];
  backends: {
    herdr: string | null;
    rex?: string | null;
    tmux: string | null;
    wt?: boolean;
    console?: boolean;
    acp?: string | null;
  };
  defaultBackend?: "herdr" | "rex" | "tmux" | "wt" | "console" | "acp";
  launchers: string[];
  defaultLauncher?: string;
  quotas?: MachineQuota[];
}

export interface HostQuotasBody {
  quotas: MachineQuota[];
}

export interface HostWorkspace {
  name: string;
  path: string;
  active?: boolean;
  tabs?: number;
  source?: string;
}

export interface GitDiffFile {
  path: string;
  status: "modified" | "added" | "deleted" | "renamed";
  additions: number;
  deletions: number;
  binary?: boolean;
  patch: string;
  truncated?: boolean;
}

export interface GitDiffResult {
  cwd?: string;
  branch?: string | null;
  files: GitDiffFile[];
  totalAdditions: number;
  totalDeletions: number;
}

export interface GitDiscardResult {
  cwd?: string;
  path: string;
  ok: boolean;
}

export interface HostFileExport {
  machineId: string;
  cwd: string;
  path: string;
}

export interface HostFileExportResult {
  blobId: string;
  name: string;
  mime: string;
  size: number;
  sha256: string;
}

export type HostGentleSessionsAction =
  | "list"
  | "wake"
  | "hibernate"
  | "close"
  | "undo"
  | "details"
  | "get_close_asleep"
  | "set_close_asleep"
  | "hold"
  | "restart_if_idle";

export interface HostGentleSessionsRequest {
  machineId: string;
  action: HostGentleSessionsAction;
  sessionId?: string;
  undoSeconds?: number;
  seconds?: number;
  subagentId?: string;
  cwd?: string;
  resume?: string;
}

export interface HostGentleSessionTodo {
  done: number;
  doing: number;
  blocked: number;
  total: number;
  now?: string | null;
}

export interface HostGentleSessionQuestion {
  id: string;
  method: string;
  title: string;
}

export interface HostGentleSessionSubagent {
  id: string;
  name: string;
  agent: string;
  state: string;
  task?: string | null;
}

export interface HostGentleSessionSubagents {
  shown: HostGentleSessionSubagent[];
  more: number;
}

export interface HostGentleSessionItem {
  id: string;
  title: string;
  cwd?: string | null;
  state?: string | null;
  since?: number;
  error?: string | null;
  hibernated?: boolean;
  restored?: boolean;
  closed?: boolean;
  failed?: string | null;
  todo?: HostGentleSessionTodo | null;
  question?: HostGentleSessionQuestion | null;
  subagents?: HostGentleSessionSubagents | null;
  sessionFile?: string | null;
}

export interface HostGentleSessionDetails {
  asked?: string | null;
  did?: unknown;
  said?: string | null;
  context?: unknown;
  todo?: HostGentleSessionTodo | null;
  subagents?: HostGentleSessionSubagents | null;
  question?: HostGentleSessionQuestion | null;
  dialog?: unknown;
  subagent?: unknown;
}

export interface HostGentleSessionsCapabilities {
  closeUndo?: boolean;
  closeAsleep?: boolean;
  holdsAsleep?: boolean;
  restartIfIdle?: boolean;
}

export interface HostGentleSessionsResult {
  available: boolean;
  ok: boolean;
  action: HostGentleSessionsAction;
  sessions?: HostGentleSessionItem[];
  sessionId?: string;
  details?: HostGentleSessionDetails | null;
  closeAsleepSeconds?: number | null;
  capabilities?: HostGentleSessionsCapabilities;
  error?: string;
}

export type HostGentleBotsAction =
  | "list"
  | "create"
  | "delete"
  | "list_assignments"
  | "submit_assignment"
  | "start_assignment"
  | "list_replies"
  | "append_reply"
  | "get_daily"
  | "set_daily";

export interface HostGentleBotsRequest {
  machineId: string;
  action: HostGentleBotsAction;
  botId?: string;
  name?: string;
  instructions?: string;
  cwd?: string;
  assignmentId?: string;
  text?: string;
  workKey?: string;
  time?: string;
  days?: number[];
  enabled?: boolean;
}

export interface HostGentleBot {
  id: string;
  name: string;
  instructions: string;
  cwd: string;
}

export interface HostGentleBotAssignment {
  id: string;
  botId: string;
  text: string;
  state: string;
  runState?: string | null;
  sessionId?: string | null;
  sessionAvailable?: boolean;
  reason?: string | null;
}

export interface HostGentleBotReply {
  id: string;
  text: string;
  createdAt?: number;
}

export interface HostGentleBotDaily {
  enabled: boolean;
  workKey?: string;
  text?: string;
  time?: string;
  days?: number[];
  clockTime?: string;
}

export interface HostGentleBotsResult {
  available: boolean;
  ok: boolean;
  action: HostGentleBotsAction;
  bots?: HostGentleBot[];
  bot?: HostGentleBot | null;
  assignments?: HostGentleBotAssignment[];
  assignment?: HostGentleBotAssignment | null;
  replies?: HostGentleBotReply[];
  daily?: HostGentleBotDaily | null;
  error?: string;
}

/** Message types the plugin sends that must never be dropped from the outbound queue. */
export const CRITICAL_TYPES = new Set([
  "agent.hello",
  "prompt.open",
  "prompt.resolved",
  "prompt.ack",
  "user.message.ack",
]);
