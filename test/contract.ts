// Validators mirrored from Rp-relay/packages/protocol/src/{common,agent,host,envelope,e2e}.ts.
// They stand in for @j3pf/rp-protocol so Rp-plugin stays zero-dependency on unpublished sibling packages.
const isStr = (v: unknown) => typeof v === "string" && v.length > 0;
const isAnyStr = (v: unknown) => typeof v === "string";
const isNum = (v: unknown) => typeof v === "number" && Number.isFinite(v);
const isInt = (v: unknown) => typeof v === "number" && Number.isInteger(v);
const isNonNegInt = (v: unknown) => isInt(v) && (v as number) >= 0;
const isNonNegNum = (v: unknown) => isNum(v) && (v as number) >= 0;
const isBool = (v: unknown) => typeof v === "boolean";
const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
const oneOf = (...vals: unknown[]) => (v: unknown) => vals.includes(v);
const nullable = (f: (v: unknown) => boolean) => (v: unknown) => v === null || f(v);
const opt = (f: (v: unknown) => boolean) => (v: unknown) => v === undefined || f(v);
const optNullable = (f: (v: unknown) => boolean) => (v: unknown) => v === undefined || v === null || f(v);
const arrayOf = (f: (v: unknown) => boolean) => (v: unknown) => Array.isArray(v) && v.every(f);
const recordOf = (f: (v: unknown) => boolean) => (v: unknown) => isObj(v) && Object.values(v).every(f);
const isId = (v: unknown) => isStr(v) && (v as string).length <= 256;

type Rule = (v: unknown) => boolean;
type Shape = Record<string, Rule | undefined>;

export function check(value: unknown, shape: Shape, where: string, optional: string[] = []): string[] {
  const errs: string[] = [];
  if (!isObj(value)) return [`${where}: not an object`];
  for (const [k, rule] of Object.entries(shape)) {
    if (rule === undefined) continue;
    if (!(k in value) || value[k] === undefined) {
      if (!optional.includes(k)) errs.push(`${where}.${k}: missing`);
      continue;
    }
    if (!rule(value[k])) errs.push(`${where}.${k}: invalid (${JSON.stringify(value[k])?.slice(0, 80)})`);
  }
  return errs;
}

const status = oneOf("idle", "working", "waiting_input", "compacting", "done", "error");
const promptKind = oneOf("confirm", "select", "input", "questionnaire");
const category = oneOf("permission", "question", "dialog");
const danger = oneOf("low", "medium", "high");
const entryKind = oneOf("user", "assistant", "tool_result", "bash", "custom", "compaction", "branch_summary", "model_change");

const paceStatus = oneOf("reserve", "on-pace", "deficit");
const quotaProvenance = oneOf("live-api", "cli-usage", "statusline", "sticky-cache");
const isQuotaSpend = (s: unknown) =>
  isObj(s) &&
  isNum(s.used) &&
  optNullable(isNum)(s.limit) &&
  optNullable(isAnyStr)(s.currency);

export const isQuotaWindow = (w: unknown) =>
  isObj(w) &&
  isAnyStr(w.id) &&
  optNullable(isAnyStr)(w.label) &&
  isNum(w.usedPercent) &&
  isNum(w.remainingPercent) &&
  optNullable(isAnyStr)(w.resetsAt) &&
  optNullable(isInt)(w.resetsInSec) &&
  optNullable(isAnyStr)(w.note) &&
  optNullable(isAnyStr)(w.sparkline) &&
  optNullable(isNum)(w.burnPctPerHour) &&
  optNullable(paceStatus)(w.paceStatus) &&
  optNullable(isInt)(w.runsOutInSec) &&
  opt(isBool)(w.unlimited);

export const isMachineQuota = (q: unknown) =>
  isObj(q) &&
  isAnyStr(q.family) &&
  isAnyStr(q.label) &&
  optNullable(isAnyStr)(q.plan) &&
  isBool(q.ok) &&
  opt(isBool)(q.notConfigured) &&
  optNullable(isAnyStr)(q.error) &&
  optNullable(isAnyStr)(q.primaryWindowId) &&
  arrayOf(isQuotaWindow)(q.windows) &&
  optNullable(isAnyStr)(q.updatedAt) &&
  opt(isBool)(q.recommended) &&
  optNullable(isAnyStr)(q.recommendedReason) &&
  optNullable(isNum)(q.resetCredits) &&
  optNullable(isInt)(q.staleAgeSec) &&
  optNullable(isAnyStr)(q.incident) &&
  optNullable(quotaProvenance)(q.provenance) &&
  optNullable(isQuotaSpend)(q.spend);

export const isCommEvent = (v: unknown) =>
  isObj(v) &&
  v.type === "comm" &&
  typeof v.commId === "string" &&
  oneOf("out", "in")(v.direction) &&
  oneOf("intercom", "orchestrator")(v.channel) &&
  (v.channel !== "orchestrator" || v.action === "message") &&
  oneOf("send", "ask", "reply", "handover", "message")(v.action) &&
  isObj(v.peer) &&
  nullable(isAnyStr)(v.peer.sessionId) &&
  nullable(isAnyStr)(v.peer.name) &&
  nullable(isAnyStr)(v.peer.cwd) &&
  nullable(isAnyStr)(v.peer.ref) &&
  nullable(isAnyStr)(v.messageId) &&
  nullable(isAnyStr)(v.replyTo) &&
  isBool(v.expectsReply) &&
  nullable(isAnyStr)(v.text) &&
  isBool(v.truncated) &&
  (v.direction === "in"
    ? !("delivered" in v) || v.delivered === undefined
    : "delivered" in v && (v.delivered === null || typeof v.delivered === "boolean")) &&
  isNum(v.at);

export const isAgentSubagentSummary = (v: unknown) =>
  isObj(v) &&
  isStr(v.taskId) &&
  v.taskId.length <= 128 &&
  isStr(v.agent) &&
  v.agent.length <= 200 &&
  optNullable((x) => isAnyStr(x) && (x as string).length <= 200)(v.label) &&
  isStr(v.status) &&
  v.status.length <= 32 &&
  optNullable(isNum)(v.startedAt) &&
  optNullable(isNum)(v.endedAt);

export const isSubagentUpdateEvent = (v: unknown) =>
  isObj(v) &&
  v.type === "subagent_update" &&
  isStr(v.taskId) &&
  isStr(v.agent) &&
  opt(isAnyStr)(v.label) &&
  isStr(v.status) &&
  optNullable((x) => isObj(x) && Object.values(x).every((n) => n === undefined || isNum(n)))(v.tokens) &&
  optNullable(arrayOf(isAnyStr))(v.tools);

export const isTodoUpdateEvent = (v: unknown) =>
  isObj(v) &&
  v.type === "todo_update" &&
  arrayOf((t) => isObj(t) && (isNum(t.id) || isStr(t.id)) && isAnyStr(t.title) && isStr(t.status))(v.tasks);

const isSealed = (v: unknown) =>
  isObj(v) &&
  v.s === 1 &&
  typeof v.k === "string" &&
  /^[A-Za-z0-9_-]{22}$/.test(v.k) &&
  typeof v.n === "string" &&
  /^[A-Za-z0-9_-]{16}$/.test(v.n) &&
  typeof v.c === "string" &&
  v.c.length <= 1_048_576 &&
  /^[A-Za-z0-9_-]{22,}$/.test(v.c);
const isSealedText = (v: unknown) => typeof v === "string" || isSealed(v);
const isPromptContext = (v: unknown) =>
  isObj(v) &&
  optNullable(isSealedText)(v.happening) &&
  optNullable(isSealedText)(v.done) &&
  optNullable(isSealedText)(v.risk) &&
  optNullable(isSealedText)(v.recommendation) &&
  optNullable(isSealedText)(v.ifUnanswered);

const isPromptOption = (o: unknown) =>
  isObj(o) &&
  isStr(o.id) &&
  isSealedText(o.label) &&
  opt(isAnyStr)(o.description) &&
  opt(isAnyStr)(o.preview);

const isPromptQuestion = (q: unknown) =>
  isObj(q) &&
  (isStr(q.question) || isSealed(q.question)) &&
  opt(isSealedText)(q.header) &&
  opt(isBool)(q.multiSelect) &&
  opt(isBool)(q.allowFreeText) &&
  arrayOf(isPromptOption)(q.options);

const isPromptQuestions = (v: unknown) =>
  v === null || (Array.isArray(v) && v.length >= 1 && v.length <= 4 && v.every(isPromptQuestion));

const isPromptSealedView = (v: unknown) =>
  isObj(v) &&
  isId(v.deviceId) &&
  (isStr(v.title) || isSealed(v.title)) &&
  optNullable(isSealedText)(v.message) &&
  optNullable(isPromptContext)(v.context) &&
  opt(arrayOf(isPromptOption))(v.options) &&
  (v.questions === undefined || isPromptQuestions(v.questions)) &&
  opt(isBool)(v.allowFreeText);

export const promptOpenShape: Shape = {
  promptId: isId,
  agentId: (v) => isId(v) && String(v).includes(":"),
  kind: promptKind,
  category,
  title: (v) => isStr(v) || isSealed(v),
  message: nullable(isSealedText),
  context: nullable(isPromptContext),
  sealedFor: isId,
  sealedViews: (v) => Array.isArray(v) && v.length <= 64 && v.every(isPromptSealedView),
  options: arrayOf(isPromptOption),
  allowFreeText: isBool,
  placeholder: nullable(isAnyStr),
  questions: isPromptQuestions,
  source: (v) => isObj(v) && opt(isAnyStr)(v.extension) && opt(isAnyStr)(v.tool) && opt(isBool)(v.subagent),
  tool: (v) => isObj(v) && isStr(v.name),
  danger,
  expiresAt: nullable(isNum),
  push: (v) =>
    Array.isArray(v) &&
    v.length <= 64 &&
    v.every((p) => isObj(p) && isId(p.deviceId) && isSealed(p.body)),
};

const promptOpenOptional = [
  "agentId",
  "message",
  "context",
  "sealedFor",
  "sealedViews",
  "options",
  "allowFreeText",
  "placeholder",
  "questions",
  "source",
  "tool",
  "danger",
  "expiresAt",
  "push",
];

const isEntry = (e: unknown) =>
  isObj(e) && isAnyStr(e.eid) && entryKind(e.kind) && isNum(e.at) && "msg" in e;

const isOptionId = (v: unknown) => typeof v === "string" && v.length <= 256;
const isOptionIdArray = (v: unknown) => Array.isArray(v) && v.length <= 64 && v.every(isOptionId);

const isQuestionAnswerItem = (item: unknown) =>
  isObj(item) &&
  isNonNegInt(item.questionIndex) &&
  ((Array.isArray(item.optionIds) && isOptionIdArray(item.optionIds) && opt(isSealedText)(item.text)) ||
    (item.optionIds === undefined && isSealedText(item.text)));

const answerOk = (v: unknown) =>
  isObj(v) &&
  ((Array.isArray(v.optionIds) && isOptionIdArray(v.optionIds) && opt(isSealedText)(v.text)) ||
    isBool(v.confirmed) ||
    isSealedText(v.text) ||
    isBool(v.cancelled) ||
    (Array.isArray(v.answers) && v.answers.length >= 1 && v.answers.length <= 16 && v.answers.every(isQuestionAnswerItem)));

const isAnswerBody = (v: unknown) =>
  isObj(v) && isId(v.promptId) && answerOk(v.answer) && opt(isId)(v.deviceId);

const isAttachment = (a: unknown) =>
  isObj(a) && isId(a.blobId) && isAnyStr(a.name) && isAnyStr(a.mime) && isNonNegNum(a.size);

const isPubKey = (v: unknown) => typeof v === "string" && /^[A-Za-z0-9_-]{75,200}$/.test(v);
const isCap = (v: unknown) => typeof v === "string" && v.length >= 1 && v.length <= 32;
const isCaps = (v: unknown) => Array.isArray(v) && v.length <= 16 && v.every(isCap);
const boundedArray = (fn: (x: unknown) => boolean, max: number) => (v: unknown) =>
  Array.isArray(v) && v.length <= max && v.every(fn);
const isAgentDeviceEntry = (dev: unknown) =>
  isObj(dev) && isId(dev.deviceId) && isPubKey(dev.pubkey) && opt(isCaps)(dev.caps);
const isDeviceDirectory = (v: unknown) => Array.isArray(v) && v.length <= 64 && v.every(isAgentDeviceEntry);

// ---- Agent Control schemas ----
const gentlePermissionMode = oneOf("normal", "auto", "yolo", "super-yolo");
const gentleReviewScope = oneOf("clone", "global");
const gentleReviewWireScope = oneOf("enabled", "disabled", "unset", "unknown");
const gentleProfileMode = oneOf("session", "default");
const gentleSessionsScope = oneOf("project", "all");
const gentleBackgroundPolicy = oneOf("on", "off");
const agentQueueKind = oneOf("steer", "followUp");
const agyEffortLevel = oneOf("none", "low", "medium", "high", "xhigh", "max");
const agyExecutionMode = oneOf("default", "accept-edits", "auto", "plan");
const agentControlAction = oneOf(
  "get_state",
  "set_permission_mode",
  "set_review_mode",
  "cancel_subagent",
  "apply_profile",
  "clear_profile",
  "get_profile_editor",
  "save_profile",
  "list_sessions",
  "switch_session",
  "list_jobs",
  "get_job_output",
  "cancel_job",
  "get_changes",
  "get_change_diff",
  "get_subagent_thread",
  "get_background_subagents",
  "set_background_subagents",
  "get_update_status",
  "list_models",
  "set_model",
  "get_queue",
  "edit_queued",
  "send_queued_now",
  "set_effort",
  "set_thinking",
  "set_agy_mode",
  "rename_session",
  "compact_conversations",
);

const isGentleProfileNote = (v: unknown) =>
  isObj(v) && oneOf("info", "warning", "error")(v.level) && isAnyStr(v.text);

const isAgentModelInfo = (v: unknown) =>
  isObj(v) &&
  isStr(v.provider) &&
  isStr(v.id) &&
  isAnyStr(v.name) &&
  opt(isBool)(v.reasoning) &&
  optNullable(recordOf(isAnyStr))(v.thinkingLevelMap) &&
  opt(isNonNegNum)(v.inputCost) &&
  opt(isNonNegNum)(v.outputCost) &&
  opt(isNonNegNum)(v.cacheReadCost) &&
  opt(isNonNegNum)(v.cacheWriteCost) &&
  opt(isBool)(v.active);

const isGentlePermissionsState = (v: unknown) =>
  isObj(v) &&
  isBool(v.available) &&
  opt(gentlePermissionMode)(v.mode) &&
  opt(gentlePermissionMode)(v.defaultMode) &&
  opt(isBool)(v.yolo);

const isGentleReviewState = (v: unknown) =>
  isObj(v) &&
  isBool(v.available) &&
  oneOf("enabled", "disabled", "unknown")(v.effective) &&
  oneOf("default", "global", "clone", "unknown")(v.source) &&
  isObj(v.scopes) &&
  gentleReviewWireScope(v.scopes.global) &&
  gentleReviewWireScope(v.scopes.clone);

const isGentleSubagentItem = (v: unknown) =>
  isObj(v) &&
  isStr(v.id) &&
  isAnyStr(v.agent) &&
  isAnyStr(v.status) &&
  isAnyStr(v.model) &&
  opt(isAnyStr)(v.modelSource) &&
  opt(isAnyStr)(v.fallbackFrom) &&
  opt(isAnyStr)(v.thinking) &&
  isAnyStr(v.lastStep) &&
  isObj(v.usage) &&
  isNonNegNum(v.usage.total) &&
  isNonNegNum(v.usage.cost) &&
  opt(isNonNegNum)(v.usage.input) &&
  opt(isNonNegNum)(v.usage.output) &&
  opt(isNonNegNum)(v.usage.cache) &&
  opt(isNonNegNum)(v.usage.reasoning) &&
  opt(isNonNegInt)(v.turns) &&
  opt(isNonNegInt)(v.toolCalls) &&
  opt(isAnyStr)(v.activeTool);

const isGentleSubagentsState = (v: unknown) =>
  isObj(v) && isBool(v.available) && arrayOf(isGentleSubagentItem)(v.items);

const isGentleSubagentCancelResult = (v: unknown) =>
  isObj(v) && isStr(v.taskId) && isBool(v.requested) && isBool(v.changed);

const isGentleProfilesState = (v: unknown) =>
  isObj(v) && isBool(v.available) && optNullable(isAnyStr)(v.active) && arrayOf(isStr)(v.items);

const isGentleProfileApplyResult = (v: unknown) =>
  isObj(v) &&
  oneOf("applied", "not_applied", "confirmation_required", "cleared", "unchanged", "unknown_profile", "busy")(v.status) &&
  opt(isAnyStr)(v.profile) &&
  opt(gentleProfileMode)(v.mode) &&
  opt(isAnyStr)(v.title) &&
  opt(isAnyStr)(v.message) &&
  opt(isAnyStr)(v.confirmation) &&
  opt(arrayOf(isGentleProfileNote))(v.notes);

const isGentleProfileBinding = (v: unknown) =>
  isObj(v) &&
  optNullable(isAnyStr)(v.session) &&
  optNullable(isAnyStr)(v.default) &&
  optNullable(isAnyStr)(v.repo) &&
  optNullable(isAnyStr)(v.effective) &&
  optNullable(isAnyStr)(v.source);

const isGentleAgentDefinition = (v: unknown) =>
  isObj(v) &&
  isStr(v.name) &&
  optNullable(isAnyStr)(v.role) &&
  optNullable(isAnyStr)(v.description) &&
  optNullable(isAnyStr)(v.job) &&
  optNullable(isAnyStr)(v.defaultModel) &&
  optNullable(isAnyStr)(v.defaultThinking);

const isGentleProfileEditorState = (v: unknown) =>
  isObj(v) &&
  isBool(v.canEdit) &&
  isObj(v.profiles) &&
  optNullable(isAnyStr)(v.active) &&
  optNullable(isGentleProfileBinding)(v.binding) &&
  opt(arrayOf(isGentleAgentDefinition))(v.agentDefinitions) &&
  opt(arrayOf(isAgentModelInfo))(v.models) &&
  optNullable(isAnyStr)(v.revision);

const isGentleProfileSaveResult = (v: unknown) =>
  isObj(v) &&
  opt(isAnyStr)(v.profile) &&
  oneOf("saved", "stale", "not_saved")(v.status) &&
  opt(arrayOf(isGentleProfileNote))(v.notes);

const isGentleSessionItem = (v: unknown) =>
  isObj(v) &&
  isStr(v.id) &&
  opt(isAnyStr)(v.name) &&
  isNonNegNum(v.modified) &&
  opt(isNonNegInt)(v.messageCount) &&
  isAnyStr(v.firstMessage) &&
  isAnyStr(v.project) &&
  isBool(v.current);

const isGentleSessionsState = (v: unknown) =>
  isObj(v) && isBool(v.available) && isBool(v.canSwitch) && arrayOf(isGentleSessionItem)(v.items);

const isGentleJobItem = (v: unknown) =>
  isObj(v) &&
  isStr(v.id) &&
  isAnyStr(v.label) &&
  isAnyStr(v.status) &&
  opt(isNonNegNum)(v.startedAt) &&
  opt(isNonNegNum)(v.elapsedMs) &&
  opt(isNonNegNum)(v.finishedAt) &&
  optNullable(isInt)(v.exitCode);

const isGentleJobsState = (v: unknown) =>
  isObj(v) && isBool(v.available) && arrayOf(isGentleJobItem)(v.running) && arrayOf(isGentleJobItem)(v.recent);

const isGentleJobOutput = (v: unknown) =>
  isObj(v) &&
  isStr(v.id) &&
  opt(isAnyStr)(v.label) &&
  opt(isAnyStr)(v.status) &&
  isAnyStr(v.output) &&
  isBool(v.truncated);

const isGentleChangesState = (v: unknown) =>
  isObj(v) &&
  isBool(v.available) &&
  arrayOf((r) => isObj(r) && isStr(r.id) && isAnyStr(r.label))(v.roots) &&
  arrayOf(
    (f) =>
      isObj(f) &&
      isStr(f.root) &&
      isStr(f.path) &&
      isAnyStr(f.status) &&
      opt(isNonNegInt)(f.added) &&
      opt(isNonNegInt)(f.deleted),
  )(v.files) &&
  isBool(v.truncated);

const isGentleChangeDiff = (v: unknown) =>
  isObj(v) && isStr(v.root) && isStr(v.path) && isAnyStr(v.diff) && isBool(v.truncated);

const isGentleSubagentThreadItem = (v: unknown) =>
  isObj(v) &&
  isAnyStr(v.kind) &&
  opt(isAnyStr)(v.text) &&
  opt(isAnyStr)(v.name) &&
  opt(isAnyStr)(v.args) &&
  opt(isBool)(v.running) &&
  opt(isBool)(v.isError) &&
  opt(isAnyStr)(v.output);

const isGentleSubagentThread = (v: unknown) =>
  isObj(v) &&
  isStr(v.id) &&
  isNonNegInt(v.version) &&
  arrayOf(isGentleSubagentThreadItem)(v.items) &&
  opt(isNonNegInt)(v.dropped) &&
  isBool(v.truncated);

const isGentleBackgroundSubagentsState = (v: unknown) =>
  isObj(v) &&
  isBool(v.available) &&
  isBool(v.effective) &&
  opt(isAnyStr)(v.source) &&
  opt(isAnyStr)(v.capability) &&
  opt(isAnyStr)(v.status) &&
  opt(isAnyStr)(v.confirmation) &&
  opt(isAnyStr)(v.message);

const isGentleUpdateStatus = (v: unknown) =>
  isObj(v) &&
  isBool(v.available) &&
  opt(isAnyStr)(v.current) &&
  opt(isAnyStr)(v.latest) &&
  opt(isBool)(v.updateAvailable) &&
  opt(isAnyStr)(v.notes);

const isAgentModelsState = (v: unknown) =>
  isObj(v) &&
  isBool(v.available) &&
  optNullable(isAnyStr)(v.activeProvider) &&
  optNullable(isAnyStr)(v.activeModelId) &&
  arrayOf(isAgentModelInfo)(v.items);

const isAgentQueueState = (v: unknown) =>
  isObj(v) &&
  isBool(v.available) &&
  isBool(v.canEdit) &&
  arrayOf(isAnyStr)(v.steering) &&
  arrayOf(isAnyStr)(v.followUp) &&
  optNullable(isAnyStr)(v.poppedText);

const isAgyControlState = (v: unknown) =>
  isObj(v) &&
  isBool(v.available) &&
  optNullable(agyEffortLevel)(v.effort) &&
  opt(boundedArray(agyEffortLevel, 8))(v.availableEfforts) &&
  opt(isBool)(v.showThinking) &&
  optNullable(agyExecutionMode)(v.mode) &&
  optNullable(isAnyStr)(v.conversationId) &&
  optNullable(isAnyStr)(v.conversationTitle) &&
  opt(isBool)(v.acpBacked) &&
  opt(isBool)(v.serverAvailable);

const isGentleProfileDraft = (v: unknown) =>
  isObj(v) &&
  isObj(v.config) &&
  optNullable(isAnyStr)(v.orchestratorMode) &&
  optNullable(isBool)(v.controlledEngineering);

// ---- Host helper schemas ----
const hostBackendName = oneOf("herdr", "rex", "tmux", "wt", "console", "acp");
const termBackendName = oneOf("herdr", "rex", "tmux");
const hostGentleSessionsAction = oneOf(
  "list",
  "wake",
  "hibernate",
  "close",
  "undo",
  "details",
  "get_close_asleep",
  "set_close_asleep",
  "hold",
  "restart_if_idle",
);
const hostGentleBotsAction = oneOf(
  "list",
  "create",
  "delete",
  "list_assignments",
  "submit_assignment",
  "start_assignment",
  "list_replies",
  "append_reply",
  "get_daily",
  "set_daily",
);

const isHostWorkspace = (w: unknown) =>
  isObj(w) &&
  isStr(w.name) &&
  isStr(w.path) &&
  opt(isBool)(w.active) &&
  opt(isNonNegInt)(w.tabs) &&
  opt(isAnyStr)(w.source);

const isHostGentleSessionTodo = (v: unknown) =>
  isObj(v) &&
  isNonNegInt(v.done) &&
  isNonNegInt(v.doing) &&
  isNonNegInt(v.blocked) &&
  isNonNegInt(v.total) &&
  optNullable(isAnyStr)(v.now);

const isHostGentleSessionQuestion = (v: unknown) =>
  isObj(v) && isStr(v.id) && isStr(v.method) && isAnyStr(v.title);

const isHostGentleSessionSubagent = (v: unknown) =>
  isObj(v) &&
  isStr(v.id) &&
  isAnyStr(v.name) &&
  isAnyStr(v.agent) &&
  isAnyStr(v.state) &&
  optNullable(isAnyStr)(v.task);

const isHostGentleSessionSubagents = (v: unknown) =>
  isObj(v) && arrayOf(isHostGentleSessionSubagent)(v.shown) && isNonNegInt(v.more);

const isHostGentleSessionItem = (v: unknown) =>
  isObj(v) &&
  isStr(v.id) &&
  isAnyStr(v.title) &&
  optNullable(isAnyStr)(v.cwd) &&
  optNullable(isAnyStr)(v.state) &&
  opt(isNonNegNum)(v.since) &&
  optNullable(isAnyStr)(v.error) &&
  opt(isBool)(v.hibernated) &&
  opt(isBool)(v.restored) &&
  opt(isBool)(v.closed) &&
  optNullable(isAnyStr)(v.failed) &&
  optNullable(isHostGentleSessionTodo)(v.todo) &&
  optNullable(isHostGentleSessionQuestion)(v.question) &&
  optNullable(isHostGentleSessionSubagents)(v.subagents) &&
  optNullable(isAnyStr)(v.sessionFile);

const isHostGentleSessionDetails = (v: unknown) =>
  isObj(v) &&
  optNullable(isAnyStr)(v.asked) &&
  optNullable(isAnyStr)(v.said) &&
  optNullable(isHostGentleSessionTodo)(v.todo) &&
  optNullable(isHostGentleSessionSubagents)(v.subagents) &&
  optNullable(isHostGentleSessionQuestion)(v.question);

const isHostGentleSessionsCapabilities = (v: unknown) =>
  isObj(v) &&
  opt(isBool)(v.closeUndo) &&
  opt(isBool)(v.closeAsleep) &&
  opt(isBool)(v.holdsAsleep) &&
  opt(isBool)(v.restartIfIdle);

const isHostGentleBot = (v: unknown) =>
  isObj(v) && isStr(v.id) && isAnyStr(v.name) && isAnyStr(v.instructions) && isAnyStr(v.cwd);

const isHostGentleBotAssignment = (v: unknown) =>
  isObj(v) &&
  isStr(v.id) &&
  isStr(v.botId) &&
  isAnyStr(v.text) &&
  isAnyStr(v.state) &&
  optNullable(isAnyStr)(v.runState) &&
  optNullable(isAnyStr)(v.sessionId) &&
  opt(isBool)(v.sessionAvailable) &&
  optNullable(isAnyStr)(v.reason);

const isHostGentleBotReply = (v: unknown) =>
  isObj(v) && isAnyStr(v.id) && isAnyStr(v.text) && opt(isNonNegNum)(v.createdAt);

const isHostGentleBotDaily = (v: unknown) =>
  isObj(v) &&
  isBool(v.enabled) &&
  opt(isAnyStr)(v.workKey) &&
  opt(isAnyStr)(v.text) &&
  opt(isAnyStr)(v.time) &&
  opt(boundedArray((d) => isInt(d) && (d as number) >= 0 && (d as number) <= 6, 7))(v.days) &&
  opt(isAnyStr)(v.clockTime);

const isHostAgyConversation = (v: unknown) =>
  isObj(v) &&
  isStr(v.id) &&
  isAnyStr(v.title) &&
  optNullable(isAnyStr)(v.status) &&
  optNullable(isAnyStr)(v.sizeLabel) &&
  optNullable(isAnyStr)(v.modifiedAt);

const isHostAgyArtifact = (v: unknown) =>
  isObj(v) &&
  isStr(v.name) &&
  isStr(v.path) &&
  isNonNegInt(v.size) &&
  isNonNegNum(v.mtimeMs) &&
  oneOf("markdown", "image", "other")(v.kind);

const isHostMemoryObservation = (v: unknown) =>
  isObj(v) &&
  isInt(v.id) &&
  isAnyStr(v.type) &&
  isAnyStr(v.title) &&
  isAnyStr(v.content) &&
  optNullable(isAnyStr)(v.project) &&
  opt(isAnyStr)(v.scope) &&
  optNullable(isAnyStr)(v.topicKey) &&
  opt(isNonNegInt)(v.revisionCount) &&
  opt(isAnyStr)(v.createdAt) &&
  opt(isAnyStr)(v.updatedAt);

const isHerdrTarget = (v: unknown) =>
  isObj(v) &&
  (v.type === "workspace" ||
    (v.type === "tab" && isAnyStr(v.workspaceId)) ||
    (v.type === "split" && isAnyStr(v.paneId) && oneOf("right", "down")(v.direction)));

export const validators: Record<string, (d: any) => string[]> = {
  // ---- up (plugin -> relay) ----
  "agent.hello": (d) => [
    ...check(
      d,
      {
        agentId: (v) => isId(v) && String(v).includes(":"),
        kind: isStr,
        instance: isId,
        epoch: isId,
        pi: (v) => isObj(v) && isAnyStr(v.version) && isAnyStr(v.mode),
        plugin: (v) => isObj(v) && isAnyStr(v.version) && arrayOf(isAnyStr)(v.features),
        session: (v) =>
          isObj(v) &&
          isId(v.id) &&
          optNullable(isAnyStr)(v.file) &&
          optNullable(isAnyStr)(v.name),
        host: (v) =>
          isObj(v) &&
          isAnyStr(v.hostname) &&
          opt(isAnyStr)(v.user) &&
          opt(isInt)(v.pid) &&
          opt(isAnyStr)(v.os),
        launcher: nullable(isAnyStr),
        herdr: nullable(
          (v) =>
            isObj(v) &&
            optNullable(isAnyStr)(v.paneId) &&
            optNullable(isAnyStr)(v.tabId) &&
            optNullable(isAnyStr)(v.workspaceId) &&
            optNullable(isAnyStr)(v.session),
        ),
        gentle: nullable((v) => isObj(v) && optNullable(isAnyStr)(v.version) && opt(isAnyStr)(v.mode)),
        transport: oneOf("ws", "longpoll"),
        redacted: isBool,
        cwd: nullable(isAnyStr),
        spawnId: nullable(isAnyStr),
        git: nullable((v) => isObj(v) && optNullable(isAnyStr)(v.branch) && opt(isBool)(v.dirty)),
        model: nullable((v) => isObj(v) && isAnyStr(v.provider) && isAnyStr(v.id)),
        thinking: nullable(isAnyStr),
        status,
        lastError: nullable((v) => typeof v === "string" && v.length <= 140),
        openPrompts: arrayOf((p) => check(p, promptOpenShape, "openPrompts[]", promptOpenOptional).length === 0),
        todos: nullable((v) => isObj(v) && Array.isArray(v.tasks)),
        subagents: (v) => Array.isArray(v) && v.length <= 20 && v.every(isAgentSubagentSummary),
        caps: isCaps,
      },
      "hello",
      [
        "kind",
        "launcher",
        "herdr",
        "gentle",
        "transport",
        "redacted",
        "cwd",
        "spawnId",
        "git",
        "model",
        "thinking",
        "lastError",
        "openPrompts",
        "todos",
        "subagents",
        "caps",
      ],
    ),
  ],
  "agent.snapshot": (d) =>
    check(
      d,
      {
        epoch: isId,
        seq: isNonNegInt,
        entries: arrayOf(isEntry),
        truncated: isBool,
        historyBefore: nullable(isId),
        lastActivityAt: nullable(isNum),
      },
      "snapshot",
      ["truncated", "historyBefore", "lastActivityAt"],
    ),
  "agent.history.earlier.result": (d) =>
    check(
      d,
      {
        reqId: isId,
        entries: (v) => Array.isArray(v) && v.length <= 200 && v.every(isEntry),
        historyBefore: nullable(isId),
        hasMore: isBool,
        error: isAnyStr,
      },
      "agent.history.earlier.result",
      ["historyBefore", "error"],
    ),
  "agent.event": (d) =>
    check(
      d,
      {
        epoch: isId,
        seq: (v) => isInt(v) && (v as number) >= 1,
        e: (v) =>
          isObj(v) &&
          isStr(v.type) &&
          (v.type !== "comm" || isCommEvent(v)) &&
          (v.type !== "subagent_update" || isSubagentUpdateEvent(v)) &&
          (v.type !== "todo_update" || isTodoUpdateEvent(v)),
      },
      "event",
    ),
  "agent.closed": (d) => check(d, { reason: oneOf("pane_closed") }, "agent.closed"),
  "agent.status": (d) => check(d, { status, detail: nullable(isAnyStr) }, "status", ["detail"]),
  "agent.statuses": (d) => check(d, { items: recordOf(nullable(isAnyStr)) }, "statuses"),
  "prompt.open": (d) => check(d, promptOpenShape, "prompt.open", promptOpenOptional),
  "prompt.resolved": (d) =>
    check(
      d,
      {
        promptId: isId,
        by: oneOf("local", "remote", "timeout", "cancelled"),
        answer: nullable(answerOk),
        byDeviceId: isId,
      },
      "prompt.resolved",
      ["answer", "byDeviceId"],
    ),
  "prompt.ack": (d) => check(d, { promptId: isId, accepted: isBool }, "prompt.ack"),
  "user.message.ack": (d) =>
    check(
      d,
      {
        clientMsgId: isId,
        disposition: oneOf("sent", "queued_steer", "queued_followup", "typed", "typed_after_dialog", "command", "duplicate", "rejected"),
        method: oneOf("api", "interactive", "herdr"),
        error: nullable(oneOf("agent_blocked", "herdr_unavailable", "interactive_unavailable", "e2e_unseal_failed")),
      },
      "user.message.ack",
      ["method", "error"],
    ),
  "agent.control.result": (d) =>
    check(
      d,
      {
        reqId: isId,
        agentId: isId,
        ok: isBool,
        action: agentControlAction,
        permissions: isGentlePermissionsState,
        review: isGentleReviewState,
        subagents: isGentleSubagentsState,
        cancelled: isGentleSubagentCancelResult,
        profiles: isGentleProfilesState,
        profileResult: isGentleProfileApplyResult,
        profileEditor: isGentleProfileEditorState,
        profileSave: isGentleProfileSaveResult,
        sessions: isGentleSessionsState,
        jobs: isGentleJobsState,
        jobOutput: isGentleJobOutput,
        changes: isGentleChangesState,
        changeDiff: isGentleChangeDiff,
        subagentThread: isGentleSubagentThread,
        backgroundSubagents: isGentleBackgroundSubagentsState,
        updateStatus: isGentleUpdateStatus,
        models: isAgentModelsState,
        queue: isAgentQueueState,
        agy: isAgyControlState,
        desktopRpcAvailable: isBool,
        error: isAnyStr,
      },
      "agent.control.result",
      [
        "agentId",
        "permissions",
        "review",
        "subagents",
        "cancelled",
        "profiles",
        "profileResult",
        "profileEditor",
        "profileSave",
        "sessions",
        "jobs",
        "jobOutput",
        "changes",
        "changeDiff",
        "subagentThread",
        "backgroundSubagents",
        "updateStatus",
        "models",
        "queue",
        "agy",
        "desktopRpcAvailable",
        "error",
      ],
    ),

  // ---- down (relay -> plugin) ----
  "agent.welcome": (d) =>
    check(
      d,
      {
        serverTime: isNum,
        lastSeq: nullable(isNonNegInt),
        pendingAnswers: arrayOf(isAnswerBody),
        relayId: isAnyStr,
        caps: isCaps,
        devices: isDeviceDirectory,
      },
      "agent.welcome",
      ["relayId", "caps", "devices"],
    ),
  "agent.devices.update": (d) =>
    check(d, { devices: isDeviceDirectory }, "agent.devices.update"),
  "agent.resync": (d) => (isObj(d) ? [] : ["agent.resync: not an object"]),
  "agent.abort": (d) => (isObj(d) ? [] : ["agent.abort: not an object"]),
  "user.message": (d) =>
    check(
      d,
      {
        clientMsgId: isId,
        deviceId: isId,
        text: isSealedText,
        attachments: arrayOf(isAttachment),
        delivery: oneOf("auto", "steer", "followUp"),
        method: oneOf("auto", "api", "interactive", "herdr"),
        asCommand: isBool,
      },
      "user.message",
      ["deviceId", "attachments", "delivery", "method", "asCommand"],
    ),
  "agent.control": (d) =>
    check(
      d,
      {
        reqId: isId,
        deviceId: isId,
        action: agentControlAction,
        mode: gentlePermissionMode,
        enabled: isBool,
        scope: gentleReviewScope,
        taskId: isStr,
        profile: isStr,
        profileMode: gentleProfileMode,
        profileDraft: isGentleProfileDraft,
        profileBase: nullable(isObj),
        confirmation: isStr,
        sessionScope: gentleSessionsScope,
        sessionId: isStr,
        jobId: isStr,
        rootId: isStr,
        filePath: isStr,
        sinceVersion: isNonNegInt,
        policy: gentleBackgroundPolicy,
        provider: isStr,
        modelId: isStr,
        queueKind: agentQueueKind,
        queueIndex: (v) => isNonNegInt(v) && (v as number) <= 500,
        effort: agyEffortLevel,
        agyMode: agyExecutionMode,
        name: isStr,
        conversationIds: boundedArray(isStr, 50),
      },
      "agent.control",
      [
        "mode",
        "enabled",
        "scope",
        "taskId",
        "profile",
        "profileMode",
        "profileDraft",
        "profileBase",
        "confirmation",
        "sessionScope",
        "sessionId",
        "jobId",
        "rootId",
        "filePath",
        "sinceVersion",
        "policy",
        "provider",
        "modelId",
        "queueKind",
        "queueIndex",
        "effort",
        "agyMode",
        "name",
        "conversationIds",
      ],
    ),
  "agent.history.earlier": (d) =>
    check(
      d,
      {
        reqId: isId,
        deviceId: isId,
        beforeCursor: isId,
        limit: (v) => isInt(v) && (v as number) >= 1 && (v as number) <= 200,
      },
      "agent.history.earlier",
      ["deviceId", "limit"],
    ),
  "prompt.answer": (d) =>
    check(d, { promptId: isId, answer: answerOk, deviceId: isId }, "prompt.answer", ["deviceId"]),
  "prompt.cancel": (d) => check(d, { promptId: isId }, "prompt.cancel"),

  // ---- hostUp (rp-host -> relay) ----
  "host.hello": (d) =>
    check(
      d,
      {
        machineId: isId,
        hostname: isAnyStr,
        roots: arrayOf(isAnyStr),
        backends: (v) =>
          isObj(v) &&
          optNullable(isAnyStr)(v.herdr) &&
          optNullable(isAnyStr)(v.rex) &&
          optNullable(isAnyStr)(v.tmux) &&
          opt(isBool)(v.wt) &&
          opt(isBool)(v.console) &&
          optNullable(isAnyStr)(v.acp),
        defaultBackend: hostBackendName,
        launchers: arrayOf(isAnyStr),
        defaultLauncher: isAnyStr,
        quotas: arrayOf(isMachineQuota),
      },
      "host.hello",
      ["defaultBackend", "defaultLauncher", "quotas"],
    ),
  "host.quotas": (d) => check(d, { quotas: arrayOf(isMachineQuota) }, "host.quotas"),
  "host.dirs": (d) =>
    check(
      d,
      {
        path: isAnyStr,
        dirs: arrayOf(isAnyStr),
        workspaces: boundedArray(isHostWorkspace, 64),
      },
      "host.dirs",
      ["workspaces"],
    ),
  "host.herdr_closed": (d) =>
    check(d, { paneId: isAnyStr, ok: isBool, error: nullable(isAnyStr) }, "host.herdr_closed", ["error"]),
  "host.spawned": (d) =>
    check(
      d,
      {
        spawnId: isId,
        backend: hostBackendName,
        herdr: nullable((v) => isObj(v) && isAnyStr(v.workspaceId) && isAnyStr(v.paneId)),
        tmuxSession: nullable(isAnyStr),
        rex: nullable(
          (v) => isObj(v) && isAnyStr(v.sessionId) && optNullable(isAnyStr)(v.windowId) && isAnyStr(v.blockId),
        ),
        worktreePath: nullable(isAnyStr),
        worktreeBranch: nullable(isAnyStr),
      },
      "host.spawned",
      ["herdr", "tmuxSession", "rex", "worktreePath", "worktreeBranch"],
    ),
  "host.git_diff.result": (d) =>
    check(
      d,
      {
        cwd: isStr,
        branch: nullable(isAnyStr),
        files: arrayOf(
          (f) =>
            isObj(f) &&
            isStr(f.path) &&
            oneOf("modified", "added", "deleted", "renamed")(f.status) &&
            isNum(f.additions) &&
            isNum(f.deletions) &&
            opt(isBool)(f.binary) &&
            isAnyStr(f.patch) &&
            opt(isBool)(f.truncated),
        ),
        totalAdditions: isNum,
        totalDeletions: isNum,
      },
      "host.git_diff.result",
      ["cwd", "branch"],
    ),
  "host.git_discard.result": (d) =>
    check(
      d,
      {
        cwd: isStr,
        path: isStr,
        ok: isBool,
      },
      "host.git_discard.result",
      ["cwd"],
    ),
  "host.herdr_layout.result": (d) =>
    check(
      d,
      {
        workspaces: arrayOf(
          (w) =>
            isObj(w) &&
            isStr(w.id) &&
            isAnyStr(w.label) &&
            optNullable(isAnyStr)(w.cwd) &&
            arrayOf(
              (t) =>
                isObj(t) &&
                isStr(t.id) &&
                isAnyStr(t.label) &&
                arrayOf((p) => isObj(p) && isStr(p.id) && opt(isAnyStr)(p.agent))(t.panes),
            )(w.tabs),
        ),
      },
      "host.herdr_layout.result",
    ),
  "host.file_export.result": (d) =>
    check(
      d,
      {
        blobId: isId,
        name: isStr,
        mime: isStr,
        size: isNonNegInt,
        sha256: (v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v),
      },
      "host.file_export.result",
    ),
  "host.files.list.result": (d) =>
    check(
      d,
      {
        cwd: isAnyStr,
        files: arrayOf((f) => isObj(f) && isStr(f.path) && opt(isNonNegInt)(f.size)),
        truncated: isBool,
      },
      "host.files.list.result",
    ),
  "host.file.read.result": (d) =>
    check(
      d,
      {
        path: isAnyStr,
        content: isAnyStr,
        size: isNonNegInt,
        truncated: isBool,
        binary: isBool,
      },
      "host.file.read.result",
      ["binary"],
    ),
  "host.term.snapshot.result": (d) =>
    check(
      d,
      {
        paneId: isAnyStr,
        content: isAnyStr,
        ok: isBool,
        truncated: isBool,
        etag: isAnyStr,
        unchanged: isBool,
        error: isAnyStr,
      },
      "host.term.snapshot.result",
      ["truncated", "etag", "unchanged", "error"],
    ),
  "host.term.input.result": (d) =>
    check(d, { ok: isBool, error: isAnyStr }, "host.term.input.result", ["error"]),
  "host.tunnel.http.res": (d) =>
    check(
      d,
      {
        status: (v) => isInt(v) && (v as number) >= 100 && (v as number) <= 599,
        headers: recordOf(isAnyStr),
        bodyBase64: isAnyStr,
        streamId: isStr,
        error: isAnyStr,
      },
      "host.tunnel.http.res",
      ["bodyBase64", "streamId", "error"],
    ),
  "host.tunnel.http.chunk": (d) =>
    check(
      d,
      {
        streamId: isStr,
        seq: (v) => isNonNegInt(v) && (v as number) <= 1000,
        dataBase64: isAnyStr,
        done: isBool,
      },
      "host.tunnel.http.chunk",
    ),
  "host.worktree.remove.result": (d) =>
    check(
      d,
      {
        ok: isBool,
        path: isAnyStr,
        branch: isAnyStr,
        dirty: isBool,
        error: isAnyStr,
      },
      "host.worktree.remove.result",
      ["branch", "dirty", "error"],
    ),
  "host.memory.result": (d) =>
    check(
      d,
      {
        project: nullable(isAnyStr),
        observations: arrayOf(isHostMemoryObservation),
        hasMore: isBool,
        error: isAnyStr,
      },
      "host.memory.result",
      ["error"],
    ),
  "host.gentle_sessions.result": (d) =>
    check(
      d,
      {
        available: isBool,
        ok: isBool,
        action: hostGentleSessionsAction,
        sessions: boundedArray(isHostGentleSessionItem, 200),
        sessionId: isAnyStr,
        details: nullable(isHostGentleSessionDetails),
        closeAsleepSeconds: nullable((v) => isNonNegInt(v) && (v as number) <= 604_800),
        capabilities: isHostGentleSessionsCapabilities,
        error: isAnyStr,
      },
      "host.gentle_sessions.result",
      ["sessions", "sessionId", "details", "closeAsleepSeconds", "capabilities", "error"],
    ),
  "host.gentle_bots.result": (d) =>
    check(
      d,
      {
        available: isBool,
        ok: isBool,
        action: hostGentleBotsAction,
        bots: arrayOf(isHostGentleBot),
        bot: nullable(isHostGentleBot),
        assignments: arrayOf(isHostGentleBotAssignment),
        assignment: nullable(isHostGentleBotAssignment),
        replies: arrayOf(isHostGentleBotReply),
        daily: nullable(isHostGentleBotDaily),
        error: isAnyStr,
      },
      "host.gentle_bots.result",
      ["bots", "bot", "assignments", "assignment", "replies", "daily", "error"],
    ),
  "host.agy_catalog.result": (d) =>
    check(
      d,
      {
        available: isBool,
        models: arrayOf(isAgentModelInfo),
        agents: arrayOf(isAnyStr),
        conversations: arrayOf(isHostAgyConversation),
        acpAvailable: isBool,
        serverRunning: isBool,
        error: isAnyStr,
      },
      "host.agy_catalog.result",
      ["acpAvailable", "serverRunning", "error"],
    ),
  "host.agy_artifacts.result": (d) =>
    check(
      d,
      {
        available: isBool,
        conversationId: isStr,
        artifacts: arrayOf(isHostAgyArtifact),
        error: isAnyStr,
      },
      "host.agy_artifacts.result",
      ["error"],
    ),

  // ---- hostDown (relay -> rp-host) ----
  "host.list_dirs": (d) => check(d, { machineId: isId, path: isAnyStr }, "host.list_dirs"),
  "host.herdr_layout": (d) => check(d, { machineId: isId }, "host.herdr_layout"),
  "host.herdr_close": (d) => check(d, { machineId: isId, paneId: isStr }, "host.herdr_close"),
  "host.spawn": (d) =>
    check(
      d,
      {
        machineId: isId,
        cwd: isAnyStr,
        name: isAnyStr,
        launcher: isAnyStr,
        backend: hostBackendName,
        herdrTarget: isHerdrTarget,
        initialPrompt: isAnyStr,
        sessionId: isAnyStr,
        continueLast: isBool,
        worktree: (v) => isObj(v) && isStr(v.branch) && opt(isStr)(v.baseRef),
        model: isStr,
        effort: agyEffortLevel,
        mode: agyExecutionMode,
        sandbox: isBool,
        agent: isStr,
        addDirs: boundedArray(isStr, 16),
        resumeConversationId: isStr,
      },
      "host.spawn",
      [
        "name",
        "launcher",
        "backend",
        "herdrTarget",
        "initialPrompt",
        "sessionId",
        "continueLast",
        "worktree",
        "model",
        "effort",
        "mode",
        "sandbox",
        "agent",
        "addDirs",
        "resumeConversationId",
      ],
    ),
  "host.kill": (d) => check(d, { machineId: isId, spawnId: isId }, "host.kill"),
  "host.git_diff": (d) => check(d, { machineId: isId, cwd: isAnyStr, path: isAnyStr }, "host.git_diff", ["path"]),
  "host.git_discard": (d) => check(d, { machineId: isId, cwd: isAnyStr, path: isAnyStr }, "host.git_discard"),
  "host.file_export": (d) => check(d, { machineId: isId, cwd: isStr, path: isStr }, "host.file_export"),
  "host.files.list": (d) =>
    check(
      d,
      {
        machineId: isId,
        cwd: isStr,
        query: isAnyStr,
        limit: (v) => isInt(v) && (v as number) >= 1 && (v as number) <= 200,
      },
      "host.files.list",
      ["query", "limit"],
    ),
  "host.file.read": (d) =>
    check(
      d,
      {
        machineId: isId,
        cwd: isStr,
        path: isStr,
        maxBytes: (v) => isInt(v) && (v as number) >= 1 && (v as number) <= 131_072,
      },
      "host.file.read",
      ["maxBytes"],
    ),
  "host.term.snapshot": (d) =>
    check(
      d,
      {
        machineId: isId,
        paneId: isStr,
        backend: termBackendName,
        lines: (v) => isInt(v) && (v as number) >= 10 && (v as number) <= 500,
        ifNoneMatch: isStr,
      },
      "host.term.snapshot",
      ["backend", "lines", "ifNoneMatch"],
    ),
  "host.term.input": (d) =>
    check(
      d,
      {
        machineId: isId,
        paneId: isStr,
        backend: termBackendName,
        text: isAnyStr,
        keys: boundedArray(isStr, 16),
      },
      "host.term.input",
      ["backend", "text", "keys"],
    ),
  "host.tunnel.http.req": (d) =>
    check(
      d,
      {
        port: (v) => isInt(v) && (v as number) >= 1 && (v as number) <= 65535,
        method: isStr,
        path: isStr,
        headers: recordOf(isAnyStr),
        bodyBase64: isAnyStr,
      },
      "host.tunnel.http.req",
      ["bodyBase64"],
    ),
  "host.worktree.remove": (d) =>
    check(d, { machineId: isId, path: isStr, force: isBool }, "host.worktree.remove", ["force"]),
  "host.memory.query": (d) =>
    check(
      d,
      {
        machineId: isId,
        cwd: isStr,
        project: isStr,
        allProjects: isBool,
        query: isAnyStr,
        limit: (v) => isInt(v) && (v as number) >= 1 && (v as number) <= 100,
      },
      "host.memory.query",
      ["cwd", "project", "allProjects", "query", "limit"],
    ),
  "host.gentle_sessions": (d) =>
    check(
      d,
      {
        machineId: isId,
        action: hostGentleSessionsAction,
        sessionId: isStr,
        undoSeconds: (v) => isInt(v) && (v as number) >= 1 && (v as number) <= 600,
        seconds: (v) => isNonNegInt(v) && (v as number) <= 604_800,
        subagentId: isStr,
        cwd: isStr,
        resume: isStr,
      },
      "host.gentle_sessions",
      ["sessionId", "undoSeconds", "seconds", "subagentId", "cwd", "resume"],
    ),
  "host.gentle_bots": (d) =>
    check(
      d,
      {
        machineId: isId,
        action: hostGentleBotsAction,
        botId: isStr,
        name: isStr,
        instructions: isAnyStr,
        cwd: isStr,
        assignmentId: isStr,
        text: isAnyStr,
        workKey: isAnyStr,
        time: isAnyStr,
        days: boundedArray((day) => isInt(day) && (day as number) >= 0 && (day as number) <= 6, 7),
        enabled: isBool,
      },
      "host.gentle_bots",
      ["botId", "name", "instructions", "cwd", "assignmentId", "text", "workKey", "time", "days", "enabled"],
    ),
  "host.agy_catalog": (d) => check(d, { machineId: isId, refresh: isBool }, "host.agy_catalog", ["refresh"]),
  "host.agy_artifacts": (d) => check(d, { machineId: isId, conversationId: isStr }, "host.agy_artifacts"),

  // ---- Shared control envelopes ----
  ack: (d) => (d === undefined || isObj(d) ? [] : ["ack: not an object"]),
  error: (d) => check(d, { code: isAnyStr, message: isAnyStr, reason: isAnyStr }, "error", ["reason"]),
};

const optionalBodyTypes = new Set(["ack", "agent.abort", "agent.resync"]);

export function validateEnvelope(e: any): string[] {
  const errs = check(
    e,
    {
      v: (v) => v === 1,
      t: (v) => isStr(v) && (v as string).length <= 64,
      id: (v) => isStr(v) && (v as string).length <= 128,
      re: (v) => isStr(v) && (v as string).length <= 128,
      ts: isNum,
      d: isObj,
    },
    "envelope",
    ["id", "re", "ts", "d"],
  );
  if (errs.length) return errs;
  if (!Object.hasOwn(validators, e.t)) return [];
  const v = validators[e.t];
  if (!v) return [];
  if (e.d === undefined) {
    return optionalBodyTypes.has(e.t) ? v({}) : ["envelope.d: missing"];
  }
  return v(e.d);
}
