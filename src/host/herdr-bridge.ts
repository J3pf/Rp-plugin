// Herdr + Antigravity CLI (agy) bridge for rp-host.
// Discovers non-Pi agents running in Herdr, bridges their transcripts/panes to Rp-relay,
// delivers prompts/aborts via Herdr CLI, and serves PreToolUse permission gating for agy.
import fs from "node:fs";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import { Connection } from "../extension/connection.ts";
import { resolveInboxDir, type RpConfig } from "../extension/config.ts";
import type { Sealer } from "../extension/sealing.ts";
import { SessionSealingController } from "../extension/sealing-session.ts";
import { relayBlobFetcher, resolveAttachments } from "../extension/attachments.ts";
import { routeInbound, pendingAnswers } from "../extension/inbound.ts";
import { Broker, parseOptionIndex, type OpenPrompt } from "../extension/prompts/broker.ts";
import { Classifier, promptContext } from "../extension/prompts/classify.ts";
import { ALLOW, ALLOW_SESSION, DENY, DENY_REASON, allowKey, compilePatterns, decide } from "../extension/prompts/gate.ts";
import { collectSnapshotToolCallIds } from "../extension/snapshot.ts";
import { pluginVersion } from "../extension/version.ts";
import { parseJson } from "./backends/herdr.ts";
import { run as realRun, type Runner } from "./runner.ts";
import {
  availableEffortsForAgyModel,
  readAgySettingsSummary,
  updateAgySettingsKey,
} from "./agy-catalog.ts";
import { validateAgyEffort, validateAgyModelId } from "./validate.ts";
import { AgyTranscriptReader, resolveAgyTranscriptPath, type ContextUsageInfo } from "./agy-transcript.ts";
import {
  applyAgyModeControl,
  buildAgyModelsPayload,
  buildAgySessionsPayload,
  compactAgyConversationsControl,
  renameAgySessionControl,
} from "./bridge/agy-control-helpers.ts";
import { parseOsc94Progress } from "./bridge/agy-normalize.ts";
import { inferAgyModelProvider, readAgyStatuslineTelemetry, type AgyStatuslineTelemetry } from "./bridge/agy-statusline.ts";
import {
  hasExplicitAgyConversationArg,
  resolveAgyConversationLineage,
  resolveAgyRootConversationId,
} from "./bridge/agy-paths.ts";
import { ClaudeTranscriptReader } from "./claude-transcript.ts";
import { CodexTranscriptReader } from "./codex-transcript.ts";
import type { AgentTranscriptReader, TranscriptMediaOptions } from "./bridge/transcript-reader.ts";
import { readGitHeadAndDirty } from "./git.ts";
import {
  findClaudeProjectJsonl,
  findCodexSessionJsonl,
  parseTerminalContextUsage,
  readExternalAgentContextUsage,
  readExternalAgentMetadata,
  readExternalAgentModel,
  readExternalAgentModelWithState,
} from "./bridge/external-metadata.ts";
import {
  AGY_GATE_PROMPT_TIMEOUT_MS,
  gateSocketPath,
  installAgyHooks,
  runAgyHook,
  sanitizeIdPart,
  type GateHookDecision,
} from "./bridge/agy-hooks.ts";
import { AgyGateServer, type GateLifecycleEvent, type GateSocketRequest } from "./bridge/gate-server.ts";
import {
  MAX_AGY_QUESTIONNAIRE_BATCH,
  buildAskQuestionKeystrokePlan,
  buildAskQuestionPromptSpec,
  deliverAskQuestionPlanWithAdapter,
  type AgyAskQuestionSpec,
  type HerdrInputStep,
} from "./bridge/agy-ask-question.ts";
import { HerdrAdapter, type MultiplexerAdapter } from "./bridge/multiplexer.ts";
import {
  extractRecentCommandOutput,
  herdrPriorityStatusRank,
  mapHerdrAgentStatus,
  normalizeProgress,
  parseHerdrAgentList,
  readHerdrPanelSortMode,
  serializeDevPortsSpec,
  sortHerdrAgentsForDisplay,
  type HerdrAgentItem,
  type HerdrDiscoveredAgent,
  type HerdrPanelSortMode,
} from "./bridge/herdr-discovery.ts";
import { configDir } from "../shared/platform.ts";
import { AgentMediaUploader } from "../shared/media-upload.ts";
import {
  encodeHerdrTabId,
  newId,
  toAgentSubagentSummaries,
  type AgentClosedReason,
  type AgentControlRequestBody,
  type AgentControlResultBody,
  type AgentHelloBody,
  type AgentHistoryEarlierRequestBody,
  type AgentStatus,
  type Answer,
  type DeliveryError,
  type Envelope,
  type UserMessageBody,
  type WelcomeBody,
} from "../shared/protocol.ts";
import { LruSet, atomicWriteFileSync, errMsg, safeUser, stripAnsi, truncateBytes } from "../shared/util.ts";

export {
  extractRecentCommandOutput,
  gateSocketPath,
  herdrPriorityStatusRank,
  installAgyHooks,
  mapHerdrAgentStatus,
  parseHerdrAgentList,
  parseTerminalContextUsage,
  readExternalAgentContextUsage,
  readExternalAgentMetadata,
  readExternalAgentModel,
  readHerdrPanelSortMode,
  runAgyHook,
  sortHerdrAgentsForDisplay,
  type HerdrAgentItem,
  type HerdrDiscoveredAgent,
  type HerdrPanelSortMode,
};

const OPTIMISTIC_WORKING_MS = 8_000;
const HERDR_FAIL_BACKOFF_MS = [5_000, 15_000, 30_000, 60_000] as const;
const DEFAULT_ADAPTER_OFFLINE_AFTER_FAILURES = 3;
const COMPACTING_MAX_MS = 180_000;
const COMPACT_CMD_RE = /^\/compact(?:\s|$)/i;
const HERDR_ZERO_SESSIONS_POLL_MS = 15_000;
const ORDER_HELLO_DEBOUNCE_MS = 1_500;
const GIT_REFRESH_DEBOUNCE_MS = 3_000;

interface BridgedSessionDeps {
  relayUrl: string;
  machineId: string;
  token: string;
  cfg: RpConfig;
  herdrSession: string | null;
  runner: Runner;
  adapter?: MultiplexerAdapter;
  onLog?: (msg: string) => void;
  connectionFactory?: (o: ConstructorParameters<typeof Connection>[0]) => Connection;
  startDelayMs?: number;
  activePollIntervalMs?: number;
  idlePollIntervalMs?: number;
  askQuestionStepDelayMs?: number;
  retireOnly?: boolean;
  homeDir?: string;
  /** Optional E2E sealer injection (or `null` to disable) for hermetic tests. */
  sealer?: Sealer | null;
  /** Optional machine key file path override (or `null` to disable E2E sealing). */
  keyPath?: string | null;
  onSessionClosedByCommand?: (sessionKey: string, paneId: string) => void;
}

export class BridgedAgentSession {
  readonly instance = newId();
  private _epoch = newId();
  get epoch(): string {
    return this._epoch;
  }
  readonly sessionKey: string;
  readonly adapter: MultiplexerAdapter;
  readonly adapterName: string;
  readonly agentId: string;
  readonly allowed = new LruSet(1000);
  readonly broker: Broker;
  readonly conn: Connection;

  private seq = 0;
  private disposed = false;
  private closing = false;
  private stopListeners: Array<() => void> = [];
  private git: { branch: string | null; dirty: boolean } | null = null;
  private gitInFlight: Promise<void> | null = null;
  private transcriptReader: AgentTranscriptReader | null = null;
  private lastTerminalSnapshot = "";
  private lastTerminalSnapshotTs = 0;
  private initialFallbackDone = false;
  private initialSnapshotSent = false;
  private lastStateSeq = -1;
  private startTimer: NodeJS.Timeout | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private pollInFlight: Promise<void> | null = null;
  private watcher: fs.FSWatcher | null = null;
  private watchDebounce: NodeJS.Timeout | null = null;
  private lastSentName = "";
  private lastSentTabId: string | null = null;
  private lastSentOrderIndex: number | undefined = undefined;
  private lastSentStatusesJson = "";
  private lastSentModelId = "";
  private lastSentThinking: string | null = null;
  private lastSentModel: { provider: string; id: string } | null = null;
  private orderHelloTimer: NodeJS.Timeout | null = null;
  private gitRefreshTimer: NodeJS.Timeout | null = null;
  private externalContextUsage: ContextUsageInfo | null = null;
  private currentStatus: AgentStatus;
  private lastEmittedStatus: AgentStatus;
  private optimisticWorkingUntilMs = 0;
  private optimisticTimer: NodeJS.Timeout | null = null;
  private compactingUntilMs = 0;
  private compactingSawWorking = false;
  private compactingTimer: NodeJS.Timeout | null = null;
  private fallbackTurnTs = 0;
  private commandTimer: NodeJS.Timeout | null = null;
  private closeTimer: NodeJS.Timeout | null = null;
  private reconnectDebounce: NodeJS.Timeout | null = null;
  private deliveryTail: Promise<void> = Promise.resolve();
  private seenClientMsgIds = new LruSet(500);
  private lastActiveTask: string | null = null;
  private lastError: string | null = null;
  private osc94Progress: number | null = null;
  private activeAskQuestion: {
    key: string;
    spec: AgyAskQuestionSpec;
    questionOffset: number;
    prompt: OpenPrompt;
  } | null = null;
  private deliveringAskQuestionKey: string | null = null;
  private handledAskQuestionKeys = new LruSet(100);
  private askQuestionPollTimer: NodeJS.Timeout | null = null;
  private readonly mediaUploader: AgentMediaUploader;
  private readonly sealing: SessionSealingController;
  private mediaPendingQueue: Array<{ eid: string; filePath: string }> = [];
  private mediaQueuedKeys = new Set<string>();
  private mediaActiveCount = 0;
  private mediaSnapshotTimer: NodeJS.Timeout | null = null;

  constructor(
    private info: HerdrDiscoveredAgent,
    private d: BridgedSessionDeps,
  ) {
    const rawKey = info.sessionId || `pane-${info.paneId}`;
    this.sessionKey = sanitizeIdPart(rawKey);
    this.adapter = d.adapter ?? new HerdrAdapter({ runner: d.runner, herdrSession: d.herdrSession });
    this.adapterName = this.adapter.name;
    this.agentId = `${d.machineId}:${this.adapterName}:${this.sessionKey}`;
    this.currentStatus = info.status;
    this.lastEmittedStatus = info.status;

    this.mediaUploader = new AgentMediaUploader({
      relayUrl: d.relayUrl,
      token: d.token,
      agentId: this.agentId,
      redact: () => this.d.cfg.redactContent,
      allowedRoots: () => {
        const roots: string[] = [];
        if (this.info.cwd) roots.push(this.info.cwd);
        const inbox = resolveInboxDir(this.d.cfg);
        if (inbox) roots.push(inbox);
        const brain = this.transcriptReader?.getConversationBrainDir?.();
        if (brain) roots.push(brain);
        return roots;
      },
      onError: (m) => this.d.onLog?.(`[${this.info.agent}:${this.info.paneId}] media upload: ${m}`),
    });

    if (!d.retireOnly) {
      this.transcriptReader = this.createTranscriptReaderForInfo(info);
    }

    this.broker = new Broker({
      agentId: this.agentId,
      send: (t, body) => this.conn.send(t, body),
      hasUI: false,
      redact: () => this.d.cfg.redactContent,
      classifier: new Classifier(),
      herdr: null,
      onChange: () => this.reconcileStatus(),
    });

    const resolvedKeyPath =
      d.keyPath !== undefined ? d.keyPath : d.connectionFactory ? null : undefined;
    this.sealing = new SessionSealingController({
      enabled: !d.retireOnly && d.cfg.e2e,
      sealer: d.sealer,
      keyPath: resolvedKeyPath,
      ctx: () => ({
        agentId: this.agentId,
        agentLabel: this.sessionDisplayName(),
        machineId: this.d.machineId,
        machineName: this.d.cfg.machine.name ?? os.hostname(),
        machineContext: this.d.cfg.machine.context ?? "personal",
      }),
      onLog: (m) => this.d.onLog?.(`[${this.info.agent}:${this.info.paneId}] ${m}`),
    });
    const makeConn = d.connectionFactory ?? ((o) => new Connection(o));
    this.conn = makeConn({
      sealer: this.sealing.sealer ?? undefined,
      relayUrl: d.relayUrl,
      token: d.token,
      agentId: this.agentId,
      instance: this.instance,
      makeHello: () => this.makeHello(),
      onWelcome: (w) => this.onWelcome(w),
      onDevicesUpdate: (u) => this.sealing.applyDeviceDirectory(u.devices),
      onMessage: (env) => this.onRelayMessage(env),
      onLog: (m) => d.onLog?.(`[${this.info.agent}:${this.info.paneId}] ${m}`),
      onSealFailure: (m) => d.onLog?.(`[${this.info.agent}:${this.info.paneId}] ${m}`),
    });

    if (!d.retireOnly) {
      void this.refreshGit();
      this.startTranscriptPolling();
    }
    if (d.startDelayMs && d.startDelayMs > 0) {
      this.startTimer = setTimeout(() => {
        this.startTimer = null;
        if (!this.disposed) this.conn.start();
      }, d.startDelayMs);
      this.startTimer.unref?.();
    } else {
      this.conn.start();
    }
  }

  get conversationId(): string | null {
    return this.info.sessionId;
  }

  onStopped(listener: () => void): void {
    if (this.disposed) {
      listener();
      return;
    }
    this.stopListeners.push(listener);
  }

  private buildTranscriptMediaOptions(): TranscriptMediaOptions {
    return {
      inboxDir: resolveInboxDir(this.d.cfg),
      cwd: () => this.info.cwd || null,
      resolveCachedMedia: (filePath) => this.mediaUploader.getCachedByPath(filePath),
      onMediaCandidate: (eid, filePath) => this.enqueueMediaUpload(eid, filePath),
    };
  }

  private resolveTranscriptPathForInfo(info: HerdrDiscoveredAgent): string | null {
    const home = this.d.homeDir ?? os.homedir();
    if (info.agent === "agy" && info.sessionId) {
      try {
        const targetId = hasExplicitAgyConversationArg(info.title, info.sessionId)
          ? info.sessionId
          : resolveAgyRootConversationId(info.sessionId, home);
        return resolveAgyTranscriptPath(targetId, home);
      } catch {
        return null;
      }
    }
    if (info.agent === "claude" && info.cwd) {
      return findClaudeProjectJsonl(info.cwd, info.sessionId, home);
    }
    if (info.agent === "codex" && (info.cwd || info.sessionId)) {
      return findCodexSessionJsonl(info.cwd, info.sessionId, home);
    }
    return null;
  }

  private createTranscriptReaderForInfo(info: HerdrDiscoveredAgent): AgentTranscriptReader | null {
    const target = this.resolveTranscriptPathForInfo(info);
    if (!target) return null;
    if (info.agent === "agy") {
      return this.createAgyTranscriptReader(target);
    }
    if (info.agent === "claude") {
      return new ClaudeTranscriptReader(target, () => this.d.cfg.redactContent, this.buildTranscriptMediaOptions());
    }
    if (info.agent === "codex") {
      return new CodexTranscriptReader(target, () => this.d.cfg.redactContent, this.buildTranscriptMediaOptions());
    }
    return null;
  }

  private resetTranscriptWatcher(): void {
    if (this.watchDebounce) {
      clearTimeout(this.watchDebounce);
      this.watchDebounce = null;
    }
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        /* ignore */
      }
      this.watcher = null;
    }
  }

  private isTranscriptReaderMismatched(): boolean {
    if (!this.transcriptReader) return true;
    const sid = this.info.sessionId;
    if (!sid) return true;
    if (this.info.agent === "agy") {
      const expected = this.resolveTranscriptPathForInfo(this.info);
      return expected !== null && this.transcriptReader.transcriptPath !== expected;
    }
    const base = path.basename(this.transcriptReader.transcriptPath);
    if (this.info.agent === "claude") return base !== `${sid}.jsonl`;
    if (this.info.agent === "codex") return !base.includes(sid);
    return false;
  }

  private rotateEpochAndResync(): void {
    this._epoch = newId();
    this.seq = 0;
    this.conn.dropQueuedEventsUpTo(Number.MAX_SAFE_INTEGER);
    if (this.conn.connected && this.initialSnapshotSent) {
      const helloOk = this.conn.sendDirect("agent.hello", this.makeHello());
      const snapOk = this.sendSnapshot(true, true);
      if (!helloOk || !snapOk) {
        this.conn.needsSnapshot = true;
      }
      this.syncStatusesIfChanged(false);
      this.syncModelIfChanged();
      this.reconcileStatus();
    } else {
      this.conn.needsSnapshot = true;
    }
  }

  private syncTranscriptReader(info: HerdrDiscoveredAgent = this.info): boolean {
    if (this.d.retireOnly) return false;
    const target = this.resolveTranscriptPathForInfo(info);
    if (!target) return false;
    if (this.transcriptReader && this.transcriptReader.transcriptPath === target) return false;
    const reader = this.createTranscriptReaderForInfo(info);
    if (!reader) return false;
    this.resetTranscriptWatcher();
    this.externalContextUsage = null;
    this.transcriptReader = reader;
    this.setupFileWatcher();
    this.rotateEpochAndResync();
    return true;
  }

  private createAgyTranscriptReader(transcriptPath: string): AgyTranscriptReader {
    return new AgyTranscriptReader(
      transcriptPath,
      () => this.d.cfg.redactContent,
      () => this.activeAgyModelId(),
      this.buildTranscriptMediaOptions(),
    );
  }

  private enqueueMediaUpload(eid: string, filePath: string): void {
    if (this.disposed || this.d.cfg.redactContent || this.d.retireOnly) return;
    const key = `${eid}\0${filePath}`;
    if (this.mediaQueuedKeys.has(key) || this.mediaPendingQueue.length >= 32) return;
    this.mediaQueuedKeys.add(key);
    this.mediaPendingQueue.push({ eid, filePath });
    this.drainMediaQueue();
  }

  private drainMediaQueue(): void {
    while (!this.disposed && this.mediaActiveCount < 2 && this.mediaPendingQueue.length > 0) {
      const item = this.mediaPendingQueue.shift()!;
      const key = `${item.eid}\0${item.filePath}`;
      this.mediaActiveCount++;
      void this.mediaUploader
        .uploadFile(item.filePath)
        .then((ref) => {
          if (!ref || this.disposed || this.d.cfg.redactContent || !this.transcriptReader) return;
          const ev = this.transcriptReader.attachUploadedMedia?.(item.eid, item.filePath, ref) ?? null;
          if (ev && this.conn.connected && this.initialSnapshotSent) {
            this.scheduleMediaSnapshotRefresh();
          }
        })
        .catch(() => {})
        .finally(() => {
          this.mediaActiveCount--;
          this.mediaQueuedKeys.delete(key);
          this.drainMediaQueue();
        });
    }
  }

  private scheduleMediaSnapshotRefresh(): void {
    if (this.mediaSnapshotTimer || this.disposed) return;
    this.mediaSnapshotTimer = setTimeout(() => {
      this.mediaSnapshotTimer = null;
      if (!this.disposed && !this.d.cfg.redactContent && this.conn.connected && this.initialSnapshotSent) {
        this.sendSnapshot(false);
      }
    }, 400);
    this.mediaSnapshotTimer.unref?.();
  }

  get paneId(): string {
    return this.info.paneId;
  }

  get discoveredInfo(): HerdrDiscoveredAgent {
    return { ...this.info };
  }

  get terminalAdapter(): MultiplexerAdapter {
    return this.adapter;
  }

  hasOpenGatePrompts(): boolean {
    return this.broker.openCount > 0;
  }

  private readLiveAgyTelemetry(): AgyStatuslineTelemetry | null {
    if (this.info.agent !== "agy" || !this.info.sessionId) return null;
    return readAgyStatuslineTelemetry(this.info.sessionId, this.d.homeDir);
  }

  getContextUsage(): ContextUsageInfo | null {
    const live = this.readLiveAgyTelemetry();
    if (live && live.contextWindow && live.contextWindow > 0 && live.contextTokens !== undefined) {
      return {
        tokens: live.contextTokens,
        contextWindow: live.contextWindow,
        percent: live.usedPercent ?? Math.min(100, Math.max(0, Math.round((live.contextTokens / live.contextWindow) * 100))),
      };
    }
    return this.transcriptReader?.getContextUsage() ?? this.externalContextUsage;
  }

  private encodedTabId(): string | null {
    return encodeHerdrTabId({
      tabId: this.info.tabId,
      orderIndex: this.info.orderIndex,
      isDone: this.effectiveStatus() === "done",
      context: this.getContextUsage(),
    });
  }

  private activeAgyModelId(): string | null {
    const fromTranscript = this.transcriptReader?.getLastModel();
    if (fromTranscript) return fromTranscript;
    if (this.lastSentModelId) return this.lastSentModelId;
    const { model } = readExternalAgentModelWithState(
      this.info.agent,
      this.info.cwd,
      this.info.sessionId,
      this.d.homeDir,
      this.transcriptReader ? { knownTranscriptModel: null } : undefined,
    );
    return model.id || null;
  }

  private buildMergedStatuses(): Record<string, string> {
    const items: Record<string, string> = {};
    const ctx = this.getContextUsage();
    if (ctx && ctx.tokens > 0 && ctx.contextWindow > 0) {
      items["rp:context"] = `${ctx.tokens}/${ctx.contextWindow}`;
    }
    if (!this.d.cfg.redactContent) {
      const portsSpec = serializeDevPortsSpec(this.info.devPorts);
      if (portsSpec) {
        items["rp:ports"] = portsSpec;
      }
    }
    const status = this.effectiveStatus();
    if (status === "working" || status === "waiting_input") {
      const progress = normalizeProgress(this.info.progress) ?? normalizeProgress(this.osc94Progress);
      if (progress !== null) {
        items["rp:progress"] = String(progress);
      }
    }
    return items;
  }

  private updateOsc94Progress(rawCapture: string): void {
    const nextOsc = parseOsc94Progress(rawCapture);
    if (nextOsc !== this.osc94Progress) {
      this.osc94Progress = nextOsc;
      this.syncStatusesIfChanged();
    }
  }

  private syncStatusesIfChanged(direct = false, force = false): void {
    if (!direct && !this.conn.connected) return;
    const items = this.buildMergedStatuses();
    const serialized = JSON.stringify(items);
    if (!force && this.lastSentStatusesJson === "" && serialized === "{}") return;
    if (force || serialized !== this.lastSentStatusesJson) {
      if (this.conn.sendDirect("agent.statuses", { items })) {
        this.lastSentStatusesJson = serialized;
      }
    }
  }

  private sessionDisplayName(): string {
    if (this.d.cfg.redactContent) return "[redacted]";
    const base = path.basename(this.info.cwd || "") || this.info.paneId;
    const liveTitle = this.readLiveAgyTelemetry()?.conversationTitle;
    if (liveTitle) return `${base} · ${liveTitle}`;
    const topic = this.transcriptReader?.getSessionTopic();
    if (topic) return `${base} · ${topic}`;
    return `${base} (${this.info.agent})`;
  }

  private syncSessionNameIfChanged(): void {
    const nextName = this.sessionDisplayName();
    if (nextName && nextName !== this.lastSentName) {
      this.lastSentName = nextName;
      this.sendEvent({ type: "session_info_changed", name: nextName });
    }
  }

  private applyExternalModel(nextModel: { provider: string; id: string }, uncertain: boolean): void {
    if (!this.conn.connected || !this.initialSnapshotSent) return;
    if (uncertain || !nextModel.id || nextModel.id === this.lastSentModelId) return;
    this.lastSentModel = nextModel;
    this.lastSentModelId = nextModel.id;
    this.syncStatusesIfChanged(false);
    this.conn.sendDirect("agent.hello", this.makeHello());
    this.sendEvent({ type: "model_select", model: nextModel });
  }

  private syncModelIfChanged(): void {
    if (!this.conn.connected || !this.initialSnapshotSent) return;
    const live = this.readLiveAgyTelemetry();
    if (live) {
      const liveModelId = live.modelId || live.modelDisplayName;
      if (liveModelId) {
        this.applyExternalModel({ provider: inferAgyModelProvider(liveModelId), id: liveModelId }, false);
      }
      const nextThinking = live.effort ?? null;
      if (nextThinking && nextThinking !== this.lastSentThinking) {
        this.lastSentThinking = nextThinking;
        this.conn.sendDirect("agent.hello", this.makeHello());
        this.sendEvent({ type: "thinking_level_select", level: nextThinking });
      }
      if (liveModelId) return;
    }
    const transcriptModel = this.transcriptReader?.getLastModel();
    if (transcriptModel && (this.info.agent === "claude" || this.info.agent === "codex")) {
      const provider = this.info.agent === "claude" ? "anthropic" : "openai";
      this.applyExternalModel({ provider, id: transcriptModel }, false);
      return;
    }
    const { model: nextModel, uncertain } = readExternalAgentModelWithState(
      this.info.agent,
      this.info.cwd,
      this.info.sessionId,
      this.d.homeDir,
      this.transcriptReader ? { knownTranscriptModel: transcriptModel } : undefined,
    );
    this.applyExternalModel(nextModel, uncertain);
  }

  private clearOrderHelloTimer(): void {
    if (this.orderHelloTimer) {
      clearTimeout(this.orderHelloTimer);
      this.orderHelloTimer = null;
    }
  }

  private scheduleOrderHello(): void {
    if (this.disposed || !this.conn.connected || !this.initialSnapshotSent) return;
    this.clearOrderHelloTimer();
    this.orderHelloTimer = setTimeout(() => {
      this.orderHelloTimer = null;
      if (this.disposed || !this.conn.connected || !this.initialSnapshotSent) return;
      if (this.info.orderIndex !== this.lastSentOrderIndex) {
        this.conn.sendDirect("agent.hello", this.makeHello());
      }
    }, ORDER_HELLO_DEBOUNCE_MS);
    this.orderHelloTimer.unref?.();
  }

  private effectiveStatus(): AgentStatus {
    if (this.broker.openCount > 0) return "waiting_input";
    if (Date.now() < this.compactingUntilMs) return "compacting";
    if (
      (this.currentStatus === "idle" || this.currentStatus === "done") &&
      (Date.now() < this.optimisticWorkingUntilMs ||
        (this.transcriptReader?.hasRunningWork() ?? false))
    ) {
      return "working";
    }
    return this.currentStatus;
  }

  private hasRunningTranscriptWork(): boolean {
    return this.transcriptReader?.hasRunningWork() ?? false;
  }

  private clearCompacting(): void {
    this.compactingUntilMs = 0;
    this.compactingSawWorking = false;
    if (this.compactingTimer) {
      clearTimeout(this.compactingTimer);
      this.compactingTimer = null;
    }
  }

  private armCompacting(): void {
    this.clearOptimisticWorking();
    this.compactingUntilMs = Date.now() + COMPACTING_MAX_MS;
    this.compactingSawWorking = false;
    if (this.compactingTimer) clearTimeout(this.compactingTimer);
    this.compactingTimer = setTimeout(() => {
      this.compactingTimer = null;
      this.compactingUntilMs = 0;
      this.compactingSawWorking = false;
      this.reconcileStatus();
    }, COMPACTING_MAX_MS + 50);
    this.compactingTimer.unref?.();
  }

  private clearOptimisticWorking(): void {
    this.optimisticWorkingUntilMs = 0;
    if (this.optimisticTimer) {
      clearTimeout(this.optimisticTimer);
      this.optimisticTimer = null;
    }
  }

  private armOptimisticWorking(): void {
    this.clearCompacting();
    this.optimisticWorkingUntilMs = Date.now() + OPTIMISTIC_WORKING_MS;
    if (this.optimisticTimer) clearTimeout(this.optimisticTimer);
    this.optimisticTimer = setTimeout(() => {
      this.optimisticTimer = null;
      this.reconcileStatus();
    }, OPTIMISTIC_WORKING_MS + 50);
    this.optimisticTimer.unref?.();
  }

  private resolveErrorDetail(): string | null {
    if (this.d.cfg.redactContent) return null;
    const raw = (this.info.errorDetail ?? this.lastError ?? "").replace(/\s+/g, " ").trim();
    return raw ? raw.slice(0, 140) : null;
  }

  private syncStatus(): void {
    if (this.disposed || this.closing) return;
    const status = this.effectiveStatus();
    const detail =
      status === "working"
        ? (this.transcriptReader?.getActiveTask() ?? null)
        : status === "error"
          ? this.resolveErrorDetail()
          : null;
    this.lastActiveTask = status === "working" ? detail : null;
    this.lastEmittedStatus = status;
    this.conn.send("agent.status", { status, ...(detail ? { detail } : {}) });
    this.scheduleNextPoll();
  }

  private reconcileStatus(): void {
    if (this.disposed || this.closing) return;
    const prev = this.lastEmittedStatus;
    const next = this.effectiveStatus();
    const nextTask = next === "working" ? (this.transcriptReader?.getActiveTask() ?? null) : null;
    if (next === prev && nextTask === this.lastActiveTask) return;
    this.syncStatus();
    if (next !== prev && this.conn.connected && this.initialSnapshotSent) {
      this.syncStatusesIfChanged(false);
    }
    if (next === "working" && prev !== "working") {
      this.lastError = null;
      this.sendEvent({ type: "agent_start" });
    } else if ((prev === "working" || prev === "compacting") && (next === "idle" || next === "done")) {
      this.lastError = null;
      void this.pollTranscriptNow();
      void this.refreshGit();
      this.sendEvent({ type: "agent_settled", aborted: false });
    }
  }

  updateFromHerdr(next: HerdrDiscoveredAgent): void {
    const prevCwd = this.info.cwd;
    const prevWorkspace = this.info.workspaceId;
    const prevPane = this.info.paneId;
    const prevSessionId = this.info.sessionId;
    const prevTabId = this.info.tabId;
    const prevOrderIndex = this.info.orderIndex;
    const prevIsDone = this.effectiveStatus() === "done";
    const prevEmitted = this.lastEmittedStatus;
    const seqChanged = next.stateChangeSeq !== this.lastStateSeq;
    this.lastStateSeq = next.stateChangeSeq;

    const effectiveSessionId = next.sessionId || prevSessionId;
    this.info = {
      ...this.info,
      ...next,
      sessionId: effectiveSessionId,
      devPorts: next.devPorts ?? [],
      progress: next.progress ?? null,
    };
    this.currentStatus = next.status;
    if (next.status === "error") {
      if (!this.d.cfg.redactContent && typeof next.errorDetail === "string" && next.errorDetail.trim()) {
        this.lastError = next.errorDetail.replace(/\s+/g, " ").trim().slice(0, 140);
      }
    } else if (next.status === "working" || next.status === "done") {
      this.lastError = null;
    }

    if (next.status !== "idle" && next.status !== "done") {
      this.clearOptimisticWorking();
      if (Date.now() < this.compactingUntilMs && next.status === "working") {
        this.compactingSawWorking = true;
      }
    } else {
      this.osc94Progress = null;
      this.transcriptReader?.pruneStaleBackgroundTasks?.();
      this.transcriptReader?.pruneStaleSubagents?.();
      if (Date.now() < this.compactingUntilMs && this.compactingSawWorking) {
        void this.pollTranscriptNow().finally(() => {
          if (this.disposed) return;
          this.clearCompacting();
          this.reconcileStatus();
        });
      }
    }

    if (!this.transcriptReader || effectiveSessionId !== prevSessionId || next.cwd !== prevCwd || this.isTranscriptReaderMismatched()) {
      this.syncTranscriptReader(this.info);
    }

    const nextIsDone = this.effectiveStatus() === "done";

    if (this.conn.connected && this.initialSnapshotSent) {
      if (prevTabId !== this.info.tabId || prevIsDone !== nextIsDone) {
        this.clearOrderHelloTimer();
        this.conn.sendDirect("agent.hello", this.makeHello());
      } else if (prevOrderIndex !== this.info.orderIndex) {
        this.scheduleOrderHello();
      }
      this.syncStatusesIfChanged(false);
    }

    if (
      this.conn.connected &&
      (this.info.workspaceId !== prevWorkspace || this.info.paneId !== prevPane)
    ) {
      if (this.reconnectDebounce) clearTimeout(this.reconnectDebounce);
      this.reconnectDebounce = setTimeout(() => {
        this.reconnectDebounce = null;
        if (!this.disposed) this.conn.reconnectNow();
      }, 250);
      this.reconnectDebounce.unref?.();
    }

    if (prevCwd !== next.cwd) {
      void this.refreshGit();
    }
    this.reconcileStatus();
    if (this.lastEmittedStatus === prevEmitted && seqChanged) {
      void this.pollTranscriptNow();
    }
  }

  makeHello(): AgentHelloBody {
    this.clearOrderHelloTimer();
    const subagents = toAgentSubagentSummaries(this.transcriptReader?.getSubagents() ?? []);
    const todos = this.transcriptReader?.getTodos?.() ?? [];
    const name = this.sessionDisplayName();
    this.lastSentName = name;
    const encodedTab = this.encodedTabId();
    this.lastSentTabId = encodedTab;
    this.lastSentOrderIndex = this.info.orderIndex;
    const rawBranch = this.git?.branch ?? null;
    const gitDirty = this.git?.dirty ?? false;
    const formattedBranch =
      rawBranch && gitDirty && !rawBranch.endsWith(" *") ? `${rawBranch} *` : rawBranch;
    let model = this.lastSentModel;
    const live = this.readLiveAgyTelemetry();
    const liveModelId = live?.modelId || live?.modelDisplayName || null;
    if (liveModelId) {
      model = { provider: inferAgyModelProvider(liveModelId), id: liveModelId };
      this.lastSentModel = model;
      this.lastSentModelId = model.id;
    } else if (!model) {
      model = readExternalAgentModel(
        this.info.agent,
        this.info.cwd,
        this.info.sessionId,
        this.d.homeDir,
        this.transcriptReader ? { knownTranscriptModel: this.transcriptReader.getLastModel() } : undefined,
      );
      this.lastSentModel = model;
      this.lastSentModelId = model.id;
    }
    const thinking = live?.effort ?? this.lastSentThinking;
    if (thinking) this.lastSentThinking = thinking;
    return {
      agentId: this.agentId,
      kind: this.info.agent,
      instance: this.instance,
      epoch: this.epoch,
      pi: { version: this.info.agent, mode: "tui" },
      plugin: { version: pluginVersion(), features: ["attachments", "statuses", "deliver_herdr", "gate"] },
      session: {
        id: this.sessionKey,
        file: this.transcriptReader?.transcriptPath ?? null,
        name,
      },
      host: { hostname: os.hostname(), user: safeUser(), pid: process.pid, os: process.platform },
      launcher: this.info.agent,
      herdr: {
        paneId: this.info.paneId,
        tabId: encodedTab,
        workspaceId: this.info.workspaceId,
        session: this.adapter.session,
      },
      gentle: null,
      transport: this.conn?.transportName ?? "ws",
      redacted: this.d.cfg.redactContent,
      cwd: this.info.cwd,
      spawnId: null,
      git: { branch: formattedBranch, dirty: gitDirty },
      model,
      thinking,
      status: this.effectiveStatus(),
      ...(this.resolveErrorDetail() ? { lastError: this.resolveErrorDetail() } : {}),
      caps: this.sealing.caps,
      openPrompts: this.sealing.buildHelloOpenPrompts(this.broker.openPrompts()),
      todos: todos.length > 0 ? { tasks: todos } : null,
      ...(subagents.length > 0 ? { subagents } : {}),
    };
  }

  private onWelcome(w: WelcomeBody): void {
    this.sealing.applyDeviceDirectory((w as { devices?: unknown }).devices);
    if (this.closing) return;
    const canSkipSnapshot =
      this.initialSnapshotSent &&
      !this.conn.needsSnapshot &&
      typeof w.lastSeq === "number" &&
      w.lastSeq >= this.seq;
    let snapshotOk = true;
    if (canSkipSnapshot) {
      this.conn.dropQueuedEventsUpTo(w.lastSeq!);
    } else {
      snapshotOk = this.sendSnapshot(true);
    }
    const status = this.effectiveStatus();
    const detail =
      status === "working"
        ? (this.transcriptReader?.getActiveTask() ?? null)
        : status === "error"
          ? this.resolveErrorDetail()
          : null;
    this.lastActiveTask = status === "working" ? detail : null;
    this.lastEmittedStatus = status;
    this.conn.sendDirect("agent.status", { status, ...(detail ? { detail } : {}) });
    this.syncStatusesIfChanged(true, true);
    this.syncModelIfChanged();
    this.conn.needsSnapshot = !snapshotOk;
    for (const p of pendingAnswers(w)) {
      const unsealed = this.sealing.unsealPendingAnswer(p.promptId, p.answer, p.deviceId);
      if (unsealed) this.broker.handleAnswer(unsealed.promptId, unsealed.answer);
    }
  }

  private sendSnapshotBody(direct: boolean, body: Record<string, unknown>): boolean {
    if (direct) {
      this.conn.dropQueuedEventsUpTo(this.seq);
      const sent = this.conn.sendDirect("agent.snapshot", { ...body, seq: this.seq });
      if (!sent) {
        this.conn.needsSnapshot = true;
      }
      return sent;
    }
    this.conn.send("agent.snapshot", body);
    return true;
  }

  private emitSnapshotFollowupEvents(
    skipHistoryReplay: boolean,
    events: Record<string, unknown>[],
    entries: { kind: string; msg?: unknown }[],
  ): void {
    if (!this.transcriptReader) return;
    const snapshotToolIds = collectSnapshotToolCallIds(entries);
    const emittedUpdateToolIds = new Set<string>();

    if (skipHistoryReplay) {
      for (const sub of this.dedupeSubagentUpdates(events, this.transcriptReader.getSubagents(), snapshotToolIds)) {
        this.sendEvent(sub);
      }
    } else {
      const emittedSubIds = new Set<string>();
      for (const ev of events) {
        if (ev.type === "subagent_update" && typeof ev.taskId === "string") {
          if (ev.status !== "running" && !snapshotToolIds.has(ev.taskId)) continue;
          emittedSubIds.add(ev.taskId);
        } else if (ev.type === "tool_execution_update" && typeof ev.toolCallId === "string") {
          emittedUpdateToolIds.add(ev.toolCallId);
        }
        this.sendEvent(ev);
      }
      for (const sub of this.transcriptReader.getSubagents()) {
        if (emittedSubIds.has(sub.taskId)) continue;
        if (sub.status === "running" || snapshotToolIds.has(sub.taskId)) {
          this.sendEvent(sub as unknown as Record<string, unknown>);
        }
      }
    }

    for (const upd of this.transcriptReader.getRunningBackgroundUpdates(snapshotToolIds)) {
      const toolId = upd.toolCallId;
      if (typeof toolId === "string" && emittedUpdateToolIds.has(toolId)) continue;
      this.sendEvent(upd);
    }

    const todos = this.transcriptReader.getTodos?.() ?? [];
    if (todos.length > 0 && !events.some((ev) => ev.type === "todo_update")) {
      this.sendEvent({ type: "todo_update", tasks: todos });
    }
  }

  private sendSnapshot(direct: boolean, skipHistoryReplay = direct): boolean {
    this.initialSnapshotSent = true;
    if (this.transcriptReader) {
      let hadRunning = false;
      let prevOffset = 0;
      let snap: ReturnType<AgentTranscriptReader["readSnapshot"]>;
      let lastActivityAt: number | null = null;
      let readerReset = false;
      try {
        hadRunning = this.hasRunningTranscriptWork();
        prevOffset = this.transcriptReader.byteOffset;
        snap = this.transcriptReader.readSnapshot();
        readerReset =
          (this.transcriptReader.consumeReset?.() ?? false) ||
          (prevOffset > 0 && this.transcriptReader.byteOffset < prevOffset);
        lastActivityAt = this.transcriptReader.getLastActivityAt();
      } catch (e) {
        this.d.onLog?.(`sendSnapshot transcript read error: ${errMsg(e)}`);
        return this.sendSnapshotBody(direct, { epoch: this.epoch, seq: this.seq, entries: [], truncated: false });
      }
      if (readerReset) {
        this._epoch = newId();
        this.seq = 0;
        this.conn.dropQueuedEventsUpTo(Number.MAX_SAFE_INTEGER);
        const helloOk = this.conn.sendDirect("agent.hello", this.makeHello());
        const snapOk = this.sendSnapshotBody(true, {
          epoch: this.epoch,
          seq: this.seq,
          entries: snap.entries,
          truncated: snap.truncated,
          ...(snap.historyBefore ? { historyBefore: snap.historyBefore } : {}),
          ...(lastActivityAt ? { lastActivityAt } : {}),
        });
        if (!helloOk || !snapOk) this.conn.needsSnapshot = true;
        this.emitSnapshotFollowupEvents(true, snap.events, snap.entries);
        this.reconcileAskQuestion();
        if (!hadRunning && this.hasRunningTranscriptWork()) {
          this.scheduleNextPoll();
        }
        this.syncSessionNameIfChanged();
        this.syncStatusesIfChanged(false);
        this.syncModelIfChanged();
        this.reconcileStatus();
        return helloOk && snapOk;
      }
      const { entries, truncated, historyBefore, events } = snap;
      const sent = this.sendSnapshotBody(direct, {
        epoch: this.epoch,
        seq: this.seq,
        entries,
        truncated,
        ...(historyBefore ? { historyBefore } : {}),
        ...(lastActivityAt ? { lastActivityAt } : {}),
      });
      this.emitSnapshotFollowupEvents(skipHistoryReplay || prevOffset === 0, events, entries);
      this.reconcileAskQuestion();
      if (!hadRunning && this.hasRunningTranscriptWork()) {
        this.scheduleNextPoll();
      }
      this.syncSessionNameIfChanged();
      if (!direct) {
        this.syncStatusesIfChanged(false);
        this.syncModelIfChanged();
        this.reconcileStatus();
      }
      return sent;
    }
    const entryAt = this.lastTerminalSnapshotTs || null;
    return this.sendSnapshotBody(direct, {
      epoch: this.epoch,
      seq: this.seq,
      entries:
        !this.d.cfg.redactContent && this.lastTerminalSnapshot && entryAt
          ? [
              {
                eid: "pane:latest",
                kind: "assistant" as const,
                at: entryAt,
                msg: {
                  role: "assistant",
                  timestamp: entryAt,
                  content: [{ type: "text", text: "```text\n" + this.lastTerminalSnapshot + "\n```" }],
                },
              },
            ]
          : [],
      truncated: false,
      ...(entryAt ? { lastActivityAt: entryAt } : {}),
    });
  }

  private sendEvent(e: Record<string, unknown>): void {
    if (this.disposed || this.closing) return;
    this.seq += 1;
    this.conn.send("agent.event", { epoch: this.epoch, seq: this.seq, e });
  }

  private setupFileWatcher(): void {
    if (this.disposed || this.watcher || !this.transcriptReader) return;
    const dir = path.dirname(this.transcriptReader.transcriptPath);
    const targetName = path.basename(this.transcriptReader.transcriptPath);
    if (!fs.existsSync(dir)) return;
    try {
      this.watcher = fs.watch(dir, { persistent: false }, (_event, filename) => {
        if (this.disposed) return;
        if (filename && filename !== targetName) return;
        if (this.watchDebounce) return;
        this.watchDebounce = setTimeout(() => {
          this.watchDebounce = null;
          void this.pollTranscriptNow();
        }, 150);
        this.watchDebounce.unref?.();
      });
      this.watcher.on("error", () => {
        try {
          this.watcher?.close();
        } catch {
          /* ignore */
        }
        this.watcher = null;
      });
    } catch {
      /* fallback to timer */
    }
  }

  private dedupeSubagentUpdates(
    events: Record<string, unknown>[],
    subagents: ReturnType<AgentTranscriptReader["getSubagents"]>,
    snapshotToolIds: Set<string>,
  ): Record<string, unknown>[] {
    const byId = new Map<string, Record<string, unknown>>();
    for (const sub of subagents) {
      if (sub.status === "running" || snapshotToolIds.has(sub.taskId)) {
        byId.set(sub.taskId, sub as unknown as Record<string, unknown>);
      }
    }
    for (const ev of events) {
      if (ev.type === "subagent_update" && typeof ev.taskId === "string") {
        if (ev.status === "running" || snapshotToolIds.has(ev.taskId)) {
          byId.set(ev.taskId, ev);
        } else {
          byId.delete(ev.taskId);
        }
      }
    }
    return [...byId.values()];
  }

  private scheduleNextPoll(): void {
    if (this.disposed || this.closing) return;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    const status = this.effectiveStatus();
    const isActive =
      status === "working" || status === "waiting_input" || status === "compacting" || this.hasRunningTranscriptWork();
    const delayMs = isActive
      ? (this.d.activePollIntervalMs ?? (this.transcriptReader ? 900 : 2_000))
      : (this.d.idlePollIntervalMs ?? (this.watcher ? 15_000 : 20_000));
    this.pollTimer = setTimeout(() => {
      void this.pollTranscriptNow().finally(() => this.scheduleNextPoll());
    }, delayMs);
    this.pollTimer.unref?.();
  }

  private startTranscriptPolling(): void {
    this.setupFileWatcher();
    this.scheduleNextPoll();
  }

  private syncExternalMetadata(terminalText: string, rawTerminalText?: string): void {
    const meta = readExternalAgentMetadata(
      this.info.agent,
      this.info.cwd,
      this.info.sessionId,
      terminalText,
      this.d.homeDir,
    );
    if (meta.usage) {
      this.externalContextUsage = meta.usage;
      this.syncStatusesIfChanged();
    }
    if (rawTerminalText !== undefined) {
      this.updateOsc94Progress(rawTerminalText);
    }
    this.applyExternalModel(meta.model, meta.uncertain);
  }

  private willPollPaneFallback(commandText?: string): boolean {
    if (this.disposed || !this.info.paneId || this.d.cfg.redactContent) return false;
    if (this.initialFallbackDone && !commandText && this.effectiveStatus() !== "working") return false;
    return true;
  }

  private drainTranscriptEvents(reconcileAsk = true): void {
    if (this.disposed || this.closing || !this.transcriptReader) return;
    if (!this.watcher) this.setupFileWatcher();
    const hadRunning = this.hasRunningTranscriptWork();
    const prevIsDone = this.effectiveStatus() === "done";
    const prevOffset = this.transcriptReader.byteOffset;
    const events = this.transcriptReader.pollNewEvents();
    const readerReset =
      (this.transcriptReader.consumeReset?.() ?? false) ||
      (prevOffset > 0 && this.transcriptReader.byteOffset < prevOffset);
    if (readerReset) {
      this.rotateEpochAndResync();
      return;
    }
    const prunedBg =
      this.currentStatus === "idle" || this.currentStatus === "done"
        ? (this.transcriptReader.pruneStaleBackgroundTasks?.() ?? 0)
        : 0;
    const prunedSubs =
      this.currentStatus === "idle" || this.currentStatus === "done"
        ? (this.transcriptReader.pruneStaleSubagents?.(Date.now(), undefined, events) ?? 0)
        : 0;
    const offsetAdvanced = this.transcriptReader.byteOffset !== prevOffset;
    let shouldRefreshGit = false;
    let sawCompact = false;
    for (const ev of events) {
      this.sendEvent(ev);
      if (ev.type === "error" && !this.d.cfg.redactContent) {
        const rawErr = typeof ev.message === "string" ? ev.message : typeof ev.error === "string" ? ev.error : "";
        const cleaned = rawErr.replace(/\s+/g, " ").trim().slice(0, 140);
        if (cleaned) this.lastError = cleaned;
      }
      if (ev.type === "session_compact") {
        sawCompact = true;
      }
      if (
        ev.type === "tool_execution_end" &&
        (ev.toolName === "edit" || ev.toolName === "write" || ev.toolName === "bash")
      ) {
        shouldRefreshGit = true;
      }
    }
    if (sawCompact) {
      this.clearCompacting();
    }
    if (!hadRunning && this.hasRunningTranscriptWork()) {
      this.scheduleNextPoll();
    }
    if (reconcileAsk) {
      this.reconcileAskQuestion();
    }
    if (offsetAdvanced || events.length > 0) {
      this.syncSessionNameIfChanged();
      this.syncStatusesIfChanged();
      this.syncModelIfChanged();
    }
    if (events.length > 0 || prunedBg > 0 || prunedSubs > 0) {
      this.reconcileStatus();
      const nextIsDone = this.effectiveStatus() === "done";
      if (this.conn.connected && this.initialSnapshotSent && nextIsDone !== prevIsDone) {
        this.conn.sendDirect("agent.hello", this.makeHello());
      }
      if (shouldRefreshGit) {
        this.scheduleGitRefresh();
      }
    }
  }

  pollTranscriptNow(): Promise<void> {
    if (this.disposed || this.closing) return Promise.resolve();
    if (this.pollInFlight) return this.pollInFlight;
    const p = (async () => {
      try {
        if (
          (this.info.agent === "claude" || this.info.agent === "codex") &&
          this.isTranscriptReaderMismatched()
        ) {
          if (this.syncTranscriptReader()) {
            return;
          }
        }
        if (this.transcriptReader) {
          this.drainTranscriptEvents(true);
          return;
        }
        if (this.willPollPaneFallback()) {
          const polled = await this.pollPaneFallback();
          if (!polled) {
            this.syncExternalMetadata(this.lastTerminalSnapshot);
          }
        } else {
          this.syncExternalMetadata(this.lastTerminalSnapshot);
        }
      } catch (e) {
        this.d.onLog?.(`poll transcript error: ${errMsg(e)}`);
      }
    })().finally(() => {
      if (this.pollInFlight === p) this.pollInFlight = null;
    });
    this.pollInFlight = p;
    return p;
  }

  private async pollPaneFallback(commandText?: string): Promise<boolean> {
    if (!this.willPollPaneFallback(commandText)) return false;
    try {
      const captured = await this.adapter.capturePane(this.info.paneId, 60);
      if (captured === null) return false;
      this.updateOsc94Progress(captured);
      const text = stripAnsi(captured.trim()).trim();
      if (!text) return false;
      const snippet = extractRecentCommandOutput(text, commandText);
      this.syncExternalMetadata(text, captured);
      if (snippet === this.lastTerminalSnapshot) return true;
      this.lastTerminalSnapshot = truncateBytes(snippet, 16 * 1024).text;
      if (!this.initialFallbackDone) {
        this.initialFallbackDone = true;
        return true;
      }
      this.lastTerminalSnapshotTs = Date.now();
      if (!this.fallbackTurnTs) {
        this.fallbackTurnTs = this.lastTerminalSnapshotTs;
      }
      if (commandText) {
        this.sendEvent({
          type: "message_end",
          message: {
            role: "user",
            timestamp: this.fallbackTurnTs,
            content: [{ type: "text", text: commandText }],
          },
        });
      }
      this.sendEvent({
        type: "message_end",
        message: {
          role: "assistant",
          timestamp: this.fallbackTurnTs,
          content: [{ type: "text", text: "```text\n" + this.lastTerminalSnapshot + "\n```" }],
        },
      });
      return true;
    } catch {
      return false;
    }
  }

  private async handleTermCommand(rawCommand: string): Promise<void> {
    if (this.disposed || !this.info.paneId || this.d.cfg.redactContent) return;
    const arg = rawCommand.slice(5).trim().toLowerCase();
    try {
      if (arg) {
        if (arg === "enter") {
          await this.adapter.sendKeys(this.info.paneId, ["Enter"], 3_000);
        } else if (arg === "esc" || arg === "escape") {
          await this.adapter.sendKeys(this.info.paneId, ["Escape"], 3_000);
        } else if (arg === "ctrl+c" || arg === "c-c") {
          await this.adapter.sendKeys(this.info.paneId, ["C-c"], 3_000);
        } else if (arg === "tab") {
          await this.adapter.sendKeys(this.info.paneId, ["Tab"], 3_000);
        } else if (arg === "y" || arg === "n") {
          await this.adapter.sendText(this.info.paneId, arg, 3_000);
          await this.adapter.sendKeys(this.info.paneId, ["Enter"], 3_000);
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      const captured = await this.adapter.capturePane(this.info.paneId, 60);
      if (this.disposed) return;
      const now = Date.now();
      this.sendEvent({
        type: "message_end",
        message: {
          role: "user",
          timestamp: now,
          content: [{ type: "text", text: rawCommand }],
        },
      });
      if (captured !== null) {
        const cleaned = stripAnsi(captured.trim()).trim();
        const lines = cleaned
          .split(/\r?\n/)
          .map((l) => l.trimEnd())
          .filter((l, idx, arr) => l.length > 0 || (idx > 0 && arr[idx - 1]!.length > 0));
        const snippet = truncateBytes(lines.slice(-45).join("\n") || "(terminal vacía)", 16 * 1024).text;
        this.sendEvent({
          type: "message_end",
          message: {
            role: "assistant",
            timestamp: now,
            content: [{ type: "text", text: "```text\n" + snippet + "\n```" }],
          },
        });
      }
      if (this.currentStatus === "idle") {
        this.optimisticWorkingUntilMs = 0;
        this.syncStatus();
        this.sendEvent({ type: "agent_settled", aborted: false });
      }
    } catch {
      /* ignore */
    }
  }

  private onRelayMessage(env: Envelope): void {
    if (this.disposed || this.closing) return;
    routeInbound(env, {
      userMessage: (b) => void this.handleUserMessage(b),
      agentControl: (req) => void this.handleAgentControl(req),
      agentHistoryEarlier: (req) => this.handleEarlierHistory(req),
      abort: () => void this.handleAbort(),
      promptAnswer: (id, answer) => void this.broker.handleAnswer(id, answer),
      promptCancel: (id) => this.broker.handleCancel(id),
      resync: () => this.sendSnapshot(false),
      error: (code, message) => this.d.onLog?.(`[${this.agentId}] relay error ${code}: ${message}`),
    });
  }

  private handleEarlierHistory(req: AgentHistoryEarlierRequestBody): void {
    if (this.disposed) return;
    if (!this.transcriptReader?.readEarlierHistory) {
      this.conn.sendDirect("agent.history.earlier.result", {
        reqId: req.reqId,
        entries: [],
        historyBefore: null,
        hasMore: false,
      });
      return;
    }
    try {
      const page = this.transcriptReader.readEarlierHistory(req.beforeCursor, req.limit);
      this.conn.sendDirect("agent.history.earlier.result", {
        reqId: req.reqId,
        entries: page.entries,
        historyBefore: page.historyBefore,
        hasMore: page.hasMore,
      });
    } catch (e) {
      this.d.onLog?.(`[${this.agentId}] earlier history read error: ${errMsg(e)}`);
      this.conn.sendDirect("agent.history.earlier.result", {
        reqId: req.reqId,
        entries: [],
        historyBefore: null,
        hasMore: false,
      });
    }
  }

  private deliverAgySlashCommand(cmd: string): Promise<boolean> {
    const run = this.deliveryTail.then(
      () => this.doDeliverAgySlashCommand(cmd),
      () => this.doDeliverAgySlashCommand(cmd),
    );
    this.deliveryTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async doDeliverAgySlashCommand(cmd: string): Promise<boolean> {
    if (this.disposed || !this.info.paneId) return false;
    const sent = await this.adapter.sendText(this.info.paneId, cmd, 5_000);
    if (!sent) return false;
    return await this.adapter.sendKeys(this.info.paneId, ["Enter"], 3_000);
  }

  private buildAgyControlState() {
    const live = this.readLiveAgyTelemetry();
    const settings = readAgySettingsSummary(this.d.homeDir);
    const activeModel = live?.modelId || live?.modelDisplayName || this.lastSentModelId || settings.model || null;
    const rawEffort = (live?.effort ?? this.lastSentThinking) as
      | "none"
      | "low"
      | "medium"
      | "high"
      | "xhigh"
      | "max"
      | null;
    return {
      available: true,
      effort: rawEffort,
      availableEfforts: availableEffortsForAgyModel(activeModel),
      showThinking: settings.showThinking,
      mode: settings.agentMode ?? null,
      conversationId: this.info.sessionId ?? live?.conversationId ?? null,
      conversationTitle: this.d.cfg.redactContent ? "[redacted]" : (live?.conversationTitle ?? this.transcriptReader?.getSessionTopic() ?? null),
      acpBacked: false,
    };
  }

  private async handleAgentControl(req: AgentControlRequestBody): Promise<void> {
    if (this.disposed || this.closing) return;
    const reply = (body: Omit<AgentControlResultBody, "reqId" | "action">) => {
      this.conn.send("agent.control.result", {
        reqId: req.reqId,
        action: req.action,
        ...body,
      });
    };

    if (this.info.agent !== "agy") {
      return reply({ ok: false, error: `control unsupported for ${this.info.agent}` });
    }

    try {
      const live = this.readLiveAgyTelemetry();
      const activeModelId = live?.modelId || this.lastSentModelId || readAgySettingsSummary(this.d.homeDir).model || null;

      switch (req.action) {
        case "get_state":
        case "list_models": {
          const models = await buildAgyModelsPayload(activeModelId);
          return reply({ ok: true, agy: this.buildAgyControlState(), models });
        }
        case "set_model": {
          const modelId = validateAgyModelId(req.modelId);
          if (!updateAgySettingsKey("model", modelId, this.d.homeDir)) {
            return reply({ ok: false, error: "failed to update agy settings.json" });
          }
          const effortMatch = /-(low|medium|high|xhigh|max)$/i.exec(modelId);
          if (effortMatch && activeModelId && modelId.replace(/-(low|medium|high|xhigh|max)$/i, "") === activeModelId.replace(/-(low|medium|high|xhigh|max)$/i, "")) {
            await this.deliverAgySlashCommand(`/effort ${effortMatch[1]!.toLowerCase()}`);
          }
          const models = await buildAgyModelsPayload(modelId);
          return reply({ ok: true, agy: this.buildAgyControlState(), models });
        }
        case "set_effort": {
          const effort = validateAgyEffort(req.effort);
          const sent = await this.deliverAgySlashCommand(`/effort ${effort}`);
          if (!sent) return reply({ ok: false, error: "failed to deliver /effort command" });
          this.lastSentThinking = effort;
          this.conn.sendDirect("agent.hello", this.makeHello());
          this.sendEvent({ type: "thinking_level_select", level: effort });
          return reply({ ok: true, agy: { ...this.buildAgyControlState(), effort } });
        }
        case "set_thinking": {
          const enabled = req.enabled === true;
          const sent = await this.deliverAgySlashCommand(`/thinking ${enabled ? "on" : "off"}`);
          if (!sent) return reply({ ok: false, error: "failed to deliver /thinking command" });
          if (!updateAgySettingsKey("showThinking", enabled, this.d.homeDir)) {
            return reply({ ok: false, error: "failed to update agy settings.json" });
          }
          return reply({ ok: true, agy: { ...this.buildAgyControlState(), showThinking: enabled } });
        }
        case "set_agy_mode": {
          const res = await applyAgyModeControl({ rawMode: req.agyMode, homeDir: this.d.homeDir });
          if (!res.ok) return reply({ ok: false, error: res.error });
          return reply({ ok: true, agy: { ...this.buildAgyControlState(), mode: res.mode } });
        }
        case "rename_session": {
          const res = await renameAgySessionControl({
            sessionId: this.info.sessionId,
            rawName: req.name,
            fallbackDeliver: (name) => this.deliverAgySlashCommand(`/rename ${name}`),
          });
          if (!res.ok) return reply({ ok: false, error: res.error });
          return reply({ ok: true, agy: { ...this.buildAgyControlState(), conversationTitle: res.name } });
        }
        case "list_sessions": {
          const sessions = await buildAgySessionsPayload({
            redactContent: this.d.cfg.redactContent,
            cwd: this.info.cwd || "",
            currentSessionId: this.info.sessionId,
          });
          return reply({ ok: true, agy: this.buildAgyControlState(), sessions });
        }
        case "compact_conversations": {
          const res = await compactAgyConversationsControl(req.conversationIds);
          return reply({ ok: res.ok, ...(res.error ? { error: res.error } : {}), agy: this.buildAgyControlState() });
        }
        default:
          return reply({ ok: false, error: `action ${req.action} is not supported for agy` });
      }
    } catch (e) {
      return reply({ ok: false, error: errMsg(e) });
    }
  }

  private handleUserMessage(b: UserMessageBody): Promise<void> {
    const run = this.deliveryTail.then(
      () => this.deliverUserMessage(b),
      () => this.deliverUserMessage(b),
    );
    this.deliveryTail = run.catch(() => {});
    return run;
  }

  private async deliverUserMessage(b: UserMessageBody): Promise<void> {
    if (this.disposed || this.closing) return;
    const sendAck = (
      disposition: "typed" | "command" | "rejected",
      method: "herdr",
      error: DeliveryError = null,
    ) =>
      this.conn.send("user.message.ack", {
        clientMsgId: b.clientMsgId,
        disposition,
        method,
        error,
      });

    if (b.clientMsgId && this.seenClientMsgIds.has(b.clientMsgId)) {
      sendAck(b.asCommand ? "command" : "typed", "herdr", null);
      return;
    }

    let text = b.text ?? "";
    if (b.attachments?.length) {
      const att = await resolveAttachments(b.attachments, {
        inboxDir: resolveInboxDir(this.d.cfg),
        fetchBlob: relayBlobFetcher(this.d.relayUrl, this.d.token),
        sessionId: this.sessionKey,
        inlineImages: false,
      });
      if (att.lines.length) text = (text ? text + "\n\n" : "") + att.lines.join("\n");
    }
    text = text.trim();
    if (!text) return sendAck("rejected", "herdr", "herdr_unavailable");

    if (b.asCommand && (text === "/quit" || text === "/exit")) {
      if (b.clientMsgId) this.seenClientMsgIds.add(b.clientMsgId);
      sendAck("command", "herdr", null);
      if (this.info.paneId) {
        try {
          await this.adapter.closePane(this.info.paneId);
        } catch {
          /* ignore */
        }
      }
      this.closeFromHerdr("pane_closed");
      this.d.onSessionClosedByCommand?.(this.sessionKey, this.info.paneId);
      return;
    }
    if (b.asCommand && (text.toLowerCase() === "/term" || text.toLowerCase().startsWith("/term "))) {
      if (!this.info.paneId || this.d.cfg.redactContent) {
        return sendAck("rejected", "herdr", "herdr_unavailable");
      }
      if (b.clientMsgId) this.seenClientMsgIds.add(b.clientMsgId);
      sendAck("command", "herdr", null);
      await this.handleTermCommand(text);
      return;
    }

    try {
      if (!b.asCommand) {
        const res = await this.adapter.deliverPrompt(this.info.paneId, text);
        if (!res.ok) {
          this.d.onLog?.(
            `[${this.info.agent}:${this.info.paneId}] deliverPrompt failed (${this.adapter.name}, error=${res.error ?? "unavailable"})${res.detail ? `: ${res.detail}` : ""}`,
          );
          if (res.error === "agent_blocked") {
            return sendAck("rejected", "herdr", "agent_blocked");
          }
          return sendAck("rejected", "herdr", "herdr_unavailable");
        }
      } else {
        const sent = await this.adapter.sendText(this.info.paneId, text, 5_000);
        if (!sent) {
          this.d.onLog?.(`[${this.info.agent}:${this.info.paneId}] sendText failed (${this.adapter.name})`);
          return sendAck("rejected", "herdr", "herdr_unavailable");
        }
        const entered = await this.adapter.sendKeys(this.info.paneId, ["Enter"], 5_000);
        if (!entered) {
          this.d.onLog?.(`[${this.info.agent}:${this.info.paneId}] sendKeys(Enter) failed (${this.adapter.name})`);
          return sendAck("rejected", "herdr", "herdr_unavailable");
        }
      }
      if (b.clientMsgId) this.seenClientMsgIds.add(b.clientMsgId);
      const isCompactCommand = COMPACT_CMD_RE.test(text);
      this.fallbackTurnTs = 0;
      this.lastTerminalSnapshot = "";
      this.lastTerminalSnapshotTs = Date.now();
      this.initialFallbackDone = true;
      if (isCompactCommand) {
        this.armCompacting();
      } else {
        this.armOptimisticWorking();
      }
      this.reconcileStatus();
      void this.pollTranscriptNow();
      sendAck(b.asCommand ? "command" : "typed", "herdr", null);

      if (this.commandTimer) clearTimeout(this.commandTimer);
      this.commandTimer = setTimeout(async () => {
        this.commandTimer = null;
        if (this.disposed) return;
        try {
          if (this.transcriptReader) {
            const prevOffset = this.transcriptReader.byteOffset;
            const prevSeq = this.seq;
            await this.pollTranscriptNow();
            if (this.disposed) return;
            if (this.transcriptReader.byteOffset !== prevOffset || this.seq !== prevSeq) {
              return;
            }
          }
          if (b.asCommand && !isCompactCommand) {
            await this.pollPaneFallback(text);
            if (this.currentStatus === "idle" || this.currentStatus === "done") {
              this.clearOptimisticWorking();
              this.reconcileStatus();
            }
          }
        } catch (e) {
          this.d.onLog?.(`commandTimer error: ${errMsg(e)}`);
        }
      }, 800);
      this.commandTimer.unref?.();
      return;
    } catch (e) {
      this.d.onLog?.(`[${this.info.agent}:${this.info.paneId}] message delivery error (${this.adapter.name}): ${errMsg(e)}`);
      return sendAck("rejected", "herdr", "herdr_unavailable");
    }
  }

  private async handleAbort(): Promise<void> {
    if (!this.info.paneId) return;
    try {
      await this.adapter.sendKeys(this.info.paneId, ["Escape"], 3_000);
      await this.adapter.sendKeys(this.info.paneId, ["C-c"], 3_000);
    } catch {
      /* ignore */
    }
  }

  /** Ask the mobile phone to approve/deny a PreToolUse tool execution in agy. */
  async requestGateApproval(req: {
    toolName: string;
    command: string;
    danger: "low" | "medium" | "high";
    key: string;
    signal: AbortSignal;
  }): Promise<GateHookDecision> {
    if (this.disposed || this.closing) return { decision: "ask", reason: "RP: sesión cerrada; confirmar en terminal" };
    if (this.allowed.has(req.key)) return { decision: "allow" };
    if (!this.conn.connected && !(await this.conn.whenConnected(this.d.cfg.gate.approverWaitMs))) {
      return { decision: "ask", reason: "RP: sin conexión al relay; confirmar en terminal" };
    }

    const gateToolSource = this.info.agent === "claude" ? "claude-gate" : "agy-gate";
    const displayCmd = this.d.cfg.redactContent ? "[redacted]" : req.command;
    const summary = displayCmd.length > 120 ? displayCmd.slice(0, 119) + "…" : displayCmd;
    const title = `⚠ ${req.toolName}: ${summary}`;
    const allowEditCommand = this.info.agent === "agy" && req.toolName === "bash" && !this.d.cfg.redactContent;
    const options = [ALLOW, ALLOW_SESSION, DENY, DENY_REASON];
    try {
      const rawAnswer = await promptContext.run(
        {
          category: "permission",
          danger: req.danger,
          tool: { name: req.toolName, args: this.d.cfg.redactContent ? { redacted: true } : { command: req.command } },
          message: displayCmd,
          source: { extension: "rp", tool: gateToolSource },
        },
        () =>
          this.broker.raceRaw({
            kind: "select",
            title,
            options,
            allowFreeText: allowEditCommand,
            opts: { timeout: AGY_GATE_PROMPT_TIMEOUT_MS, signal: req.signal },
          }),
      );

      if (!rawAnswer || (rawAnswer as { cancelled?: boolean }).cancelled) {
        return { decision: "ask", reason: "RP: sin respuesta en móvil; confirmar en terminal" };
      }
      const anyAnswer = rawAnswer as { optionIds?: string[]; text?: string };
      let choice: string | undefined;
      if (Array.isArray(anyAnswer.optionIds) && anyAnswer.optionIds.length > 0) {
        const idx = parseOptionIndex(anyAnswer.optionIds[0]);
        if (idx >= 0 && idx < options.length) choice = options[idx];
      }
      const extraText = typeof anyAnswer.text === "string" ? anyAnswer.text.trim() : "";

      if (choice === ALLOW) {
        if (allowEditCommand && extraText && extraText !== req.command.trim()) {
          return { decision: "allow", overwrite: { CommandLine: extraText } };
        }
        return { decision: "allow" };
      }
      if (choice === ALLOW_SESSION) {
        this.allowed.add(req.key);
        return { decision: "allow" };
      }
      if (choice === DENY_REASON) {
        let reason = extraText;
        if (!reason) {
          reason =
            (await promptContext.run(
              { category: "question", danger: "low", source: { extension: "rp", tool: gateToolSource } },
              () =>
                this.broker.race<string | undefined>(
                  {
                    kind: "input",
                    title: "Motivo de la denegación",
                    placeholder: "Explica por qué se deniega",
                    opts: { timeout: 60_000, signal: req.signal },
                  },
                  null,
                ),
            ))?.trim() ?? "";
        }
        return {
          decision: "deny",
          reason: reason ? `Denegado desde RP móvil: ${reason}` : "Denegado desde RP móvil",
        };
      }
      if (choice === DENY) {
        return {
          decision: "deny",
          reason: extraText ? `Denegado desde RP móvil: ${extraText}` : "Denegado desde RP móvil",
        };
      }
      // Timeout or cancelled: let agy ask in terminal
      return { decision: "ask", reason: "RP: sin respuesta en móvil; confirmar en terminal" };
    } catch (e) {
      return { decision: "ask", reason: `RP: error procesando autorización (${errMsg(e)}); confirmar en terminal` };
    }
  }

  private clearAskQuestionPollTimer(): void {
    if (this.askQuestionPollTimer) {
      clearTimeout(this.askQuestionPollTimer);
      this.askQuestionPollTimer = null;
    }
  }

  private scheduleAskQuestionFollowupPoll(): void {
    if (this.disposed) return;
    this.clearAskQuestionPollTimer();
    this.askQuestionPollTimer = setTimeout(() => {
      this.askQuestionPollTimer = null;
      if (!this.disposed) void this.pollTranscriptNow();
    }, 300);
    this.askQuestionPollTimer.unref?.();
  }

  /**
   * Mirror pending agy `ask_question` tool calls to the mobile PromptSheet and dismiss them
   * immediately when resolved locally in the terminal.
   */
  private reconcileAskQuestion(): void {
    if (this.disposed || this.closing || !this.transcriptReader?.getPendingAskQuestion) return;
    const pending = this.transcriptReader.getPendingAskQuestion();

    if (this.activeAskQuestion && (!pending || pending.key !== this.activeAskQuestion.key)) {
      const prev = this.activeAskQuestion;
      this.activeAskQuestion = null;
      if (!prev.prompt.closed) {
        if (prev.prompt.answered && !prev.prompt.cancelledBySystem) {
          this.broker.ack(prev.prompt.id, false);
        }
        this.broker.close(prev.prompt);
        this.broker.resolved(prev.prompt, "local", null);
      }
    }

    if (
      pending &&
      this.info.paneId &&
      !this.activeAskQuestion &&
      this.deliveringAskQuestionKey !== pending.key &&
      !this.handledAskQuestionKeys.has(pending.key)
    ) {
      this.openAskQuestionBatch(pending.key, pending.spec, 0);
    }
  }

  private openAskQuestionBatch(key: string, spec: AgyAskQuestionSpec, questionOffset: number): void {
    if (this.disposed) return;
    const promptSpec = buildAskQuestionPromptSpec(spec, questionOffset);
    const prompt = this.broker.openSpec(promptSpec, true);
    this.activeAskQuestion = { key, spec, questionOffset, prompt };
    void prompt.remoteAnswer.then((answer) => {
      this.handleAskQuestionRemoteAnswer(key, spec, questionOffset, prompt, answer);
    });
  }

  private isAskQuestionStillPendingOnDisk(key: string): boolean {
    if (this.disposed || !this.transcriptReader) return false;
    try {
      this.drainTranscriptEvents(false);
    } catch (e) {
      this.d.onLog?.(`ask_question disk sync error: ${errMsg(e)}`);
    }
    return this.transcriptReader.getPendingAskQuestion?.()?.key === key;
  }

  private handleAskQuestionRemoteAnswer(
    key: string,
    spec: AgyAskQuestionSpec,
    questionOffset: number,
    prompt: OpenPrompt,
    answer: Answer,
  ): void {
    if (this.disposed || prompt.cancelledBySystem || prompt.closed) return;
    if (this.activeAskQuestion?.prompt.id !== prompt.id) return;

    if (!this.isAskQuestionStillPendingOnDisk(key)) {
      this.activeAskQuestion = null;
      this.broker.ack(prompt.id, false);
      this.broker.close(prompt);
      this.broker.resolved(prompt, "local", null);
      this.reconcileAskQuestion();
      return;
    }

    const plan = buildAskQuestionKeystrokePlan(spec, answer, questionOffset);
    if (!plan || !this.info.paneId) {
      this.d.onLog?.(`[${this.agentId}] rejected malformed or undeliverable ask_question answer`);
      if (questionOffset > 0 || !this.info.paneId) {
        // Earlier batches were already typed into the TUI (or pane is unavailable): never reset back to offset 0.
        this.handledAskQuestionKeys.add(key);
      }
      this.activeAskQuestion = null;
      this.broker.ack(prompt.id, false);
      this.broker.close(prompt);
      this.broker.resolved(prompt, "cancelled", null);
      return;
    }

    const cancelled = (answer as { cancelled?: boolean }).cancelled === true;
    const nextOffset = questionOffset + MAX_AGY_QUESTIONNAIRE_BATCH;
    const hasMoreBatches = !cancelled && nextOffset < spec.questions.length;
    if (!hasMoreBatches) {
      this.handledAskQuestionKeys.add(key);
    }

    this.activeAskQuestion = null;
    this.deliveringAskQuestionKey = key;
    this.broker.ack(prompt.id, true);
    this.broker.close(prompt);
    this.broker.resolved(prompt, "remote", answer);

    const env: Record<string, string> = this.d.herdrSession ? { HERDR_SESSION: this.d.herdrSession } : {};
    const run = this.deliveryTail.then(
      () => this.deliverAskQuestionBatch(key, spec, nextOffset, hasMoreBatches, plan, env),
      () => this.deliverAskQuestionBatch(key, spec, nextOffset, hasMoreBatches, plan, env),
    );
    this.deliveryTail = run.catch(() => {});
  }

  private async deliverAskQuestionBatch(
    key: string,
    spec: AgyAskQuestionSpec,
    nextOffset: number,
    hasMoreBatches: boolean,
    plan: readonly HerdrInputStep[],
    env: Record<string, string>,
  ): Promise<void> {
    try {
      if (this.disposed) return;
      if (!this.isAskQuestionStillPendingOnDisk(key)) return;

      const ok = await deliverAskQuestionPlanWithAdapter(this.adapter, this.info.paneId, plan, {
        stepDelayMs: this.d.askQuestionStepDelayMs,
        shouldAbort: () => this.disposed || !this.isAskQuestionStillPendingOnDisk(key),
      });
      if (!ok) {
        this.handledAskQuestionKeys.add(key);
        this.d.onLog?.(`[${this.agentId}] failed to deliver ask_question answer to pane ${this.info.paneId}`);
        return;
      }
      if (this.disposed) return;

      if (hasMoreBatches) {
        if (this.isAskQuestionStillPendingOnDisk(key)) {
          this.openAskQuestionBatch(key, spec, nextOffset);
        }
        return;
      }

      this.armOptimisticWorking();
      this.reconcileStatus();
      this.scheduleAskQuestionFollowupPoll();
    } finally {
      if (this.deliveringAskQuestionKey === key) {
        this.deliveringAskQuestionKey = null;
      }
      if (!this.disposed && !this.activeAskQuestion) {
        this.reconcileAskQuestion();
      }
    }
  }

  private clearGitRefreshTimer(): void {
    if (this.gitRefreshTimer) {
      clearTimeout(this.gitRefreshTimer);
      this.gitRefreshTimer = null;
    }
  }

  private scheduleGitRefresh(): void {
    if (this.disposed) return;
    if (this.git?.dirty === true && this.effectiveStatus() === "working") return;
    this.clearGitRefreshTimer();
    this.gitRefreshTimer = setTimeout(() => {
      this.gitRefreshTimer = null;
      if (!this.disposed) void this.refreshGit();
    }, GIT_REFRESH_DEBOUNCE_MS);
    this.gitRefreshTimer.unref?.();
  }

  private refreshGit(): Promise<void> {
    this.clearGitRefreshTimer();
    const cwd = this.info.cwd;
    if (!cwd) return Promise.resolve();
    if (this.gitInFlight) return this.gitInFlight;
    const prevBranch = this.git?.branch ?? null;
    const prevDirty = this.git?.dirty ?? false;
    const p = (async () => {
      const next = (await readGitHeadAndDirty(cwd, false)) ?? { branch: null, dirty: false };
      if (this.disposed) return;
      this.git = next;
      if (this.conn.connected && (next.branch !== prevBranch || next.dirty !== prevDirty)) {
        this.conn.sendDirect("agent.hello", this.makeHello());
      }
    })().finally(() => {
      if (this.gitInFlight === p) this.gitInFlight = null;
    });
    this.gitInFlight = p;
    return p;
  }

  private teardownActivity(): void {
    this.clearCompacting();
    this.clearOptimisticWorking();
    this.clearOrderHelloTimer();
    this.clearGitRefreshTimer();
    this.clearAskQuestionPollTimer();
    this.activeAskQuestion = null;
    this.deliveringAskQuestionKey = null;
    if (this.mediaSnapshotTimer) clearTimeout(this.mediaSnapshotTimer);
    this.mediaSnapshotTimer = null;
    this.mediaPendingQueue = [];
    this.mediaQueuedKeys.clear();
    this.mediaUploader.dispose();
    if (this.reconnectDebounce) clearTimeout(this.reconnectDebounce);
    this.reconnectDebounce = null;
    if (this.commandTimer) clearTimeout(this.commandTimer);
    this.commandTimer = null;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
    if (this.watchDebounce) clearTimeout(this.watchDebounce);
    this.watchDebounce = null;
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        /* ignore */
      }
      this.watcher = null;
    }
    this.broker.shutdown();
  }

  closeFromHerdr(reason: AgentClosedReason = "pane_closed", graceMs = 250): void {
    if (this.disposed || this.closing || this.closeTimer) return;
    this.closing = true;
    this.teardownActivity();
    if (this.startTimer) {
      clearTimeout(this.startTimer);
      this.startTimer = null;
      this.conn.start();
    }
    const finishClose = () => {
      if (this.disposed || this.closeTimer) return;
      this.conn.sendDirect("agent.closed", { reason });
      this.closeTimer = setTimeout(() => {
        this.closeTimer = null;
        this.stop();
      }, graceMs);
      this.closeTimer.unref?.();
    };
    if (this.conn.connected) {
      finishClose();
    } else {
      void this.conn.whenConnected(3_000).then((ok) => {
        if (this.disposed) return;
        if (ok) finishClose();
        else this.stop();
      });
    }
  }

  stop(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.closing = true;
    if (this.closeTimer) clearTimeout(this.closeTimer);
    this.closeTimer = null;
    if (this.startTimer) clearTimeout(this.startTimer);
    this.startTimer = null;
    this.teardownActivity();
    this.conn.stop();
    const listeners = this.stopListeners.splice(0, this.stopListeners.length);
    for (const fn of listeners) {
      try {
        fn();
      } catch {
        /* ignore */
      }
    }
  }
}

export interface HerdrBridgeOptions {
  relayUrl: string;
  machineId: string;
  token: string;
  cfg: RpConfig;
  herdrSession: string | null;
  runner?: Runner;
  adapters?: MultiplexerAdapter[];
  pollIntervalMs?: number;
  socketPath?: string;
  stateFile?: string | null;
  panelSortMode?: HerdrPanelSortMode;
  onLog?: (msg: string) => void;
  connectionFactory?: (o: ConstructorParameters<typeof Connection>[0]) => Connection;
  /** Optional E2E sealer injection (or `null` to disable) for hermetic tests. */
  sealer?: Sealer | null;
  /** Optional machine key file path override (or `null` to disable E2E sealing). */
  keyPath?: string | null;
  /** Optional home directory override for transcript discovery in tests. */
  homeDir?: string;
  /** Consecutive listAgents() failures before disconnecting that adapter's bridged sessions as offline (default 3). */
  adapterOfflineAfterFailures?: number;
}

interface PersistedBridgedSession extends HerdrDiscoveredAgent {
  adapterName?: string;
}

export class HerdrAgentBridge {
  private sessionsByKey = new Map<string, BridgedAgentSession>();
  private missingPolls = new Map<string, number>();
  private gateCreatedAt = new Map<string, number>();
  private closedPanesUntil = new Map<string, number>();
  private persistedSessions = new Map<string, PersistedBridgedSession>();
  private retiringOrphans = new Set<BridgedAgentSession>();
  private orphanTimers = new Set<NodeJS.Timeout>();
  private pollTimer: NodeJS.Timeout | null = null;
  private eventDebounceTimer: NodeJS.Timeout | null = null;
  private pollPromise: Promise<void> | null = null;
  private stopped = false;
  private consecutiveListFailures = 0;
  private adapterListFailures = new Map<string, number>();
  private failingAdapters = new Set<string>();
  private readonly adapterOfflineThreshold: number;
  private gate: AgyGateServer;
  private runner: Runner;
  private adapters: MultiplexerAdapter[];
  private adapterByName = new Map<string, MultiplexerAdapter>();
  private unsubscribes: Array<() => void> = [];
  private stateFile: string | null;
  private lastSavedSessionsJson = "";

  constructor(private o: HerdrBridgeOptions) {
    this.runner = o.runner ?? realRun;
    this.adapterOfflineThreshold = Math.max(1, o.adapterOfflineAfterFailures ?? DEFAULT_ADAPTER_OFFLINE_AFTER_FAILURES);
    this.adapters =
      o.adapters && o.adapters.length > 0
        ? [...o.adapters]
        : [
            new HerdrAdapter({
              runner: this.runner,
              herdrSession: o.herdrSession,
              panelSortMode: o.panelSortMode,
            }),
          ];
    for (const adapter of this.adapters) {
      this.adapterByName.set(adapter.name, adapter);
    }
    const sockPath = o.socketPath ?? gateSocketPath();
    this.gate = new AgyGateServer({
      sockPath,
      token: o.token,
      onRequest: (req, signal) => this.handleGateApprovalRequest(req, signal),
      onLifecycleEvent: (ev) => this.handleGateLifecycleEvent(ev),
      onLog: o.onLog,
    });
    this.stateFile =
      o.stateFile !== undefined
        ? o.stateFile
        : o.connectionFactory
          ? null
          : path.join(configDir(), "herdr-active-sessions.json");
    this.loadPersistedSessions();
  }

  private sessionMapKey(adapterName: string, sessionKey: string): string {
    return adapterName === "herdr" ? sessionKey : `${adapterName}:${sessionKey}`;
  }

  private get gateServer(): net.Server | null {
    return this.gate.server;
  }

  private get ownsGateSocket(): boolean {
    return this.gate.ownsSocket;
  }

  private loadPersistedSessions(): void {
    if (!this.stateFile) return;
    try {
      const arr = JSON.parse(fs.readFileSync(this.stateFile, "utf8"));
      if (!Array.isArray(arr)) return;
      for (const item of arr) {
        if (!item || typeof item !== "object" || typeof item.paneId !== "string" || typeof item.agent !== "string") continue;
        const adapterName = typeof item.adapterName === "string" && item.adapterName ? item.adapterName : "herdr";
        const sessionKey = sanitizeIdPart((typeof item.sessionId === "string" && item.sessionId) || `pane-${item.paneId}`);
        const key = this.sessionMapKey(adapterName, sessionKey);
        this.persistedSessions.set(key, {
          agent: item.agent,
          sessionId: typeof item.sessionId === "string" ? item.sessionId : null,
          status: "idle",
          cwd: typeof item.cwd === "string" ? item.cwd : process.cwd(),
          paneId: item.paneId,
          tabId: typeof item.tabId === "string" ? item.tabId : null,
          workspaceId: typeof item.workspaceId === "string" ? item.workspaceId : null,
          title: typeof item.title === "string" ? item.title : null,
          stateChangeSeq: 0,
          adapterName,
        });
      }
    } catch {
      /* first run or missing state file */
    }
  }

  private savePersistedSessions(): void {
    if (!this.stateFile) return;
    try {
      const items = [...this.persistedSessions.values()].map((item) => ({
        agent: item.agent,
        sessionId: item.sessionId,
        paneId: item.paneId,
        cwd: item.cwd,
        tabId: item.tabId,
        workspaceId: item.workspaceId,
        title: item.title,
        ...(item.adapterName && item.adapterName !== "herdr" ? { adapterName: item.adapterName } : {}),
      }));
      const serialized = JSON.stringify(items, null, 2);
      if (serialized === this.lastSavedSessionsJson) return;
      atomicWriteFileSync(this.stateFile, serialized, 0o600);
      this.lastSavedSessionsJson = serialized;
    } catch {
      /* best effort */
    }
  }

  private closeAndTrackSession(
    session: BridgedAgentSession,
    reason: AgentClosedReason = "pane_closed",
    fallbackMs = 5_000,
  ): void {
    this.retiringOrphans.add(session);
    let timer: NodeJS.Timeout | null = null;
    const cleanup = () => {
      this.retiringOrphans.delete(session);
      if (timer) {
        clearTimeout(timer);
        this.orphanTimers.delete(timer);
        timer = null;
      }
    };
    session.onStopped(cleanup);
    session.closeFromHerdr(reason);
    if (!this.retiringOrphans.has(session)) return;
    const t = setTimeout(() => {
      this.orphanTimers.delete(t);
      timer = null;
      session.stop();
      this.retiringOrphans.delete(session);
    }, fallbackMs);
    timer = t;
    this.orphanTimers.add(t);
    t.unref?.();
  }

  /** Immediately close and suppress any bridged session running in `paneId` when closed via rp-host. */
  notifyPaneClosed(paneId: string): void {
    if (!paneId) return;
    this.closedPanesUntil.set(paneId, Date.now() + 10_000);
    let changed = false;
    for (const [key, session] of this.sessionsByKey.entries()) {
      if (session.paneId === paneId) {
        this.closeAndTrackSession(session, "pane_closed");
        this.sessionsByKey.delete(key);
        this.missingPolls.delete(key);
        this.gateCreatedAt.delete(key);
        if (this.persistedSessions.delete(key)) changed = true;
      }
    }
    if (changed) this.savePersistedSessions();
  }

  private scheduleNextBridgePoll(): void {
    if (this.stopped) return;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    let interval: number;
    if (this.o.pollIntervalMs !== undefined) {
      interval = this.o.pollIntervalMs;
    } else if (this.consecutiveListFailures > 0) {
      const idx = Math.min(this.consecutiveListFailures - 1, HERDR_FAIL_BACKOFF_MS.length - 1);
      interval = HERDR_FAIL_BACKOFF_MS[idx]!;
    } else if (this.sessionsByKey.size === 0) {
      interval = HERDR_ZERO_SESSIONS_POLL_MS;
    } else {
      const hasActiveSession = [...this.sessionsByKey.values()].some(
        (s) => s.discoveredInfo.status === "working" || s.discoveredInfo.status === "waiting_input",
      );
      interval = hasActiveSession ? 2_500 : 5_000;
    }
    this.pollTimer = setTimeout(() => {
      void this.poll().finally(() => this.scheduleNextBridgePoll());
    }, interval);
    this.pollTimer.unref?.();
  }

  /** Wake the bridge poll loop immediately (e.g. after spawning a new Herdr session) and reschedule. */
  triggerPoll(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    return this.poll().finally(() => this.scheduleNextBridgePoll());
  }

  private scheduleEventPoll(): void {
    if (this.stopped || this.eventDebounceTimer) return;
    this.eventDebounceTimer = setTimeout(() => {
      this.eventDebounceTimer = null;
      void this.triggerPoll();
    }, 150);
    this.eventDebounceTimer.unref?.();
  }

  start(): void {
    this.gate.start();
    for (const adapter of this.adapters) {
      if (adapter.subscribe) {
        this.unsubscribes.push(adapter.subscribe(() => this.scheduleEventPoll()));
      }
    }
    void this.poll().finally(() => this.scheduleNextBridgePoll());
  }

  stop(): void {
    this.stopped = true;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
    if (this.eventDebounceTimer) clearTimeout(this.eventDebounceTimer);
    this.eventDebounceTimer = null;
    for (const unsub of this.unsubscribes) {
      try {
        unsub();
      } catch {
        /* ignore */
      }
    }
    this.unsubscribes = [];
    this.gate.stop();
    for (const t of this.orphanTimers) clearTimeout(t);
    this.orphanTimers.clear();
    for (const s of this.sessionsByKey.values()) s.stop();
    this.sessionsByKey.clear();
    for (const s of [...this.retiringOrphans]) s.stop();
    this.retiringOrphans.clear();
    this.missingPolls.clear();
    this.gateCreatedAt.clear();
    this.closedPanesUntil.clear();
    this.adapterListFailures.clear();
    this.failingAdapters.clear();
  }

  getActiveSessions(): BridgedAgentSession[] {
    return [...this.sessionsByKey.values()];
  }

  async poll(): Promise<void> {
    if (this.stopped) return;
    if (this.pollPromise) return this.pollPromise;
    this.pollPromise = this.runPoll().finally(() => {
      this.pollPromise = null;
    });
    return this.pollPromise;
  }

  private retireOrphanSession(info: PersistedBridgedSession): void {
    const adapter = this.adapterByName.get(info.adapterName ?? "herdr") ?? this.adapters[0];
    const orphan = new BridgedAgentSession(info, {
      relayUrl: this.o.relayUrl,
      machineId: this.o.machineId,
      token: this.o.token,
      cfg: this.o.cfg,
      herdrSession: this.o.herdrSession,
      runner: this.runner,
      adapter,
      onLog: this.o.onLog,
      connectionFactory: this.o.connectionFactory,
      sealer: null,
      retireOnly: true,
    });
    this.closeAndTrackSession(orphan, "pane_closed", 5_000);
  }

  private disconnectAdapterSessions(adapterName: string, failures: number): void {
    let disconnected = 0;
    for (const [key, session] of this.sessionsByKey.entries()) {
      if (session.adapterName !== adapterName) continue;
      // Stop the relay WebSocket cleanly so the agent is marked offline without sending agent.closed.
      // persistedSessions is kept intact so sessions reconnect automatically once the multiplexer recovers.
      session.stop();
      this.sessionsByKey.delete(key);
      this.missingPolls.delete(key);
      this.gateCreatedAt.delete(key);
      disconnected += 1;
    }
    if (disconnected > 0) {
      this.o.onLog?.(
        `disconnected ${disconnected} ${adapterName} session(s) after ${failures} consecutive list failures`,
      );
    }
  }

  private async runPoll(): Promise<void> {
    try {
      const results = await Promise.all(
        this.adapters.map(async (adapter) => ({
          adapter,
          res: await adapter.listAgents().catch((e) => ({ ok: false as const, code: undefined, detail: errMsg(e) })),
        })),
      );
      if (this.stopped) return;

      const successfulAdapters = new Set<string>();
      for (const { adapter, res } of results) {
        if (res.ok) {
          successfulAdapters.add(adapter.name);
          this.adapterListFailures.delete(adapter.name);
          if (this.failingAdapters.delete(adapter.name)) {
            this.o.onLog?.(`${adapter.name} agent list recovered`);
          }
        } else {
          const failures = (this.adapterListFailures.get(adapter.name) ?? 0) + 1;
          this.adapterListFailures.set(adapter.name, failures);
          if (!this.failingAdapters.has(adapter.name)) {
            this.failingAdapters.add(adapter.name);
            this.o.onLog?.(
              `${adapter.name} agent list failed (code=${res.code ?? "err"})${res.detail ? `: ${res.detail}` : ""}`,
            );
          }
          if (failures >= this.adapterOfflineThreshold) {
            this.disconnectAdapterSessions(adapter.name, failures);
          }
        }
      }

      if (successfulAdapters.size === 0) {
        this.consecutiveListFailures += 1;
        this.expireIdleGateSessions(Date.now());
        return;
      }
      this.consecutiveListFailures = 0;

      const now = Date.now();
      for (const [paneId, until] of this.closedPanesUntil.entries()) {
        if (now >= until) this.closedPanesUntil.delete(paneId);
      }

      const rawDiscovered: Array<{ adapter: MultiplexerAdapter; item: HerdrDiscoveredAgent; isRoot: boolean }> = [];
      for (const { adapter, res } of results) {
        if (!res.ok) continue;
        const filtered = res.agents.filter((item) => {
          const until = this.closedPanesUntil.get(item.paneId);
          return !until || now >= until;
        });
        const sorted = adapter.sortAgents ? adapter.sortAgents(filtered) : filtered;
        for (const rawItem of sorted) {
          const keepExplicit =
            rawItem.agent === "agy" &&
            rawItem.sessionId != null &&
            hasExplicitAgyConversationArg(rawItem.title, rawItem.sessionId);
          const resolvedSessionId =
            rawItem.agent === "agy" && rawItem.sessionId && !keepExplicit
              ? resolveAgyRootConversationId(rawItem.sessionId, this.o.homeDir)
              : rawItem.sessionId;
          const item =
            resolvedSessionId !== rawItem.sessionId ? { ...rawItem, sessionId: resolvedSessionId } : rawItem;
          rawDiscovered.push({ adapter, item, isRoot: resolvedSessionId === rawItem.sessionId });
        }
      }

      const discoveredByKey = new Map<
        string,
        { idx: number; adapter: MultiplexerAdapter; item: HerdrDiscoveredAgent; isRoot: boolean }
      >();
      const discoveredEntries: Array<{ adapter: MultiplexerAdapter; item: HerdrDiscoveredAgent }> = [];
      for (const candidate of rawDiscovered) {
        const rawSessionKey = sanitizeIdPart(candidate.item.sessionId || `pane-${candidate.item.paneId}`);
        const key = this.sessionMapKey(candidate.adapter.name, rawSessionKey);
        const prev = discoveredByKey.get(key);
        if (!prev) {
          const idx = discoveredEntries.length;
          discoveredEntries.push({ adapter: candidate.adapter, item: candidate.item });
          discoveredByKey.set(key, { idx, ...candidate });
        } else {
          const prevRank = herdrPriorityStatusRank(prev.item);
          const nextRank = herdrPriorityStatusRank(candidate.item);
          const prefersCandidate =
            (candidate.isRoot && !prev.isRoot) ||
            (candidate.isRoot === prev.isRoot &&
              (nextRank > prevRank ||
                (nextRank === prevRank && (candidate.item.stateChangeSeq ?? 0) > (prev.item.stateChangeSeq ?? 0))));
          if (prefersCandidate) {
            discoveredEntries[prev.idx] = { adapter: candidate.adapter, item: candidate.item };
            discoveredByKey.set(key, { idx: prev.idx, ...candidate });
          }
        }
      }

      const discoveredKeys = new Set(
        discoveredEntries.map(({ adapter, item }) =>
          this.sessionMapKey(adapter.name, sanitizeIdPart(item.sessionId || `pane-${item.paneId}`)),
        ),
      );
      const seenKeys = new Set<string>();
      let newCount = 0;

      for (let idx = 0; idx < discoveredEntries.length; idx++) {
        const { adapter, item: rawItem } = discoveredEntries[idx]!;
        const item: HerdrDiscoveredAgent = { ...rawItem, orderIndex: idx + 1 };
        const rawSessionKey = sanitizeIdPart(item.sessionId || `pane-${item.paneId}`);
        const key = this.sessionMapKey(adapter.name, rawSessionKey);
        seenKeys.add(key);
        this.missingPolls.delete(key);

        const existing = this.sessionsByKey.get(key);
        if (existing) {
          existing.updateFromHerdr(item);
        } else {
          // If an on-demand fallback or previous session occupied this pane and was superseded,
          // wait while it has open gate prompts so an active approval cannot be severed mid-flight.
          let deferredByOpenGate = false;
          const inheritedAllowed: string[] = [];
          for (const [prevKey, prevSession] of this.sessionsByKey.entries()) {
            if (
              prevKey !== key &&
              prevSession.adapterName === adapter.name &&
              prevSession.paneId === item.paneId &&
              !discoveredKeys.has(prevKey)
            ) {
              if (prevSession.hasOpenGatePrompts()) {
                deferredByOpenGate = true;
                seenKeys.add(prevKey);
                break;
              }
              for (const k of prevSession.allowed.keys()) inheritedAllowed.push(k);
              this.closeAndTrackSession(prevSession, "pane_closed");
              this.sessionsByKey.delete(prevKey);
              this.missingPolls.delete(prevKey);
              this.gateCreatedAt.delete(prevKey);
              this.persistedSessions.delete(prevKey);
            }
          }
          if (deferredByOpenGate) continue;
          const startDelayMs = !this.o.connectionFactory ? newCount * 35 : 0;
          newCount++;
          const session = new BridgedAgentSession(item, {
            relayUrl: this.o.relayUrl,
            machineId: this.o.machineId,
            token: this.o.token,
            cfg: this.o.cfg,
            herdrSession: this.o.herdrSession,
            runner: this.runner,
            adapter,
            onLog: this.o.onLog,
            connectionFactory: this.o.connectionFactory,
            sealer: this.o.sealer,
            keyPath: this.o.keyPath,
            homeDir: this.o.homeDir,
            startDelayMs,
            onSessionClosedByCommand: (_closedKey, closedPaneId) => {
              this.notifyPaneClosed(closedPaneId);
            },
          });
          for (const k of inheritedAllowed) session.allowed.add(k);
          this.sessionsByKey.set(key, session);
        }
        this.persistedSessions.set(key, { ...item, adapterName: adapter.name });
      }

      for (const [key, session] of this.sessionsByKey.entries()) {
        if (!successfulAdapters.has(session.adapterName)) continue;
        if (seenKeys.has(key)) {
          this.gateCreatedAt.delete(key);
          continue;
        }
        const gateAge = Date.now() - (this.gateCreatedAt.get(key) ?? 0);
        if (session.broker.openCount > 0 || gateAge < 30_000) continue;
        const misses = (this.missingPolls.get(key) ?? 0) + 1;
        if (misses >= 2) {
          this.closeAndTrackSession(session, "pane_closed");
          this.sessionsByKey.delete(key);
          this.missingPolls.delete(key);
          this.gateCreatedAt.delete(key);
          this.persistedSessions.delete(key);
        } else {
          this.missingPolls.set(key, misses);
        }
      }

      this.expireIdleGateSessions(now, seenKeys);

      // Retire any session persisted from a previous rp-host run that is no longer present in its multiplexer
      for (const [key, persisted] of this.persistedSessions.entries()) {
        const persistedAdapter = persisted.adapterName ?? "herdr";
        if (!successfulAdapters.has(persistedAdapter)) continue;
        if (!seenKeys.has(key) && !this.sessionsByKey.has(key)) {
          this.persistedSessions.delete(key);
          this.retireOrphanSession(persisted);
        }
      }

      this.savePersistedSessions();
    } catch (e) {
      this.consecutiveListFailures += 1;
      this.o.onLog?.(`herdr bridge poll error: ${errMsg(e)}`);
    }
  }

  /**
   * Idle-expires on-demand gate-created sessions even when their multiplexer adapter is unavailable
   * (e.g. `herdr` not running), preventing unbounded BridgedAgentSession leaks.
   */
  private expireIdleGateSessions(now: number, seenKeys?: Set<string>): void {
    const idleTtlMs = 10 * 60 * 1000;
    for (const [key, createdAt] of this.gateCreatedAt.entries()) {
      if (seenKeys?.has(key)) {
        this.gateCreatedAt.delete(key);
        continue;
      }
      const session = this.sessionsByKey.get(key);
      if (!session) {
        this.gateCreatedAt.delete(key);
        continue;
      }
      if (session.broker.openCount > 0) continue;
      if (now - createdAt >= idleTtlMs) {
        this.closeAndTrackSession(session, "pane_closed");
        this.sessionsByKey.delete(key);
        this.missingPolls.delete(key);
        this.gateCreatedAt.delete(key);
        this.persistedSessions.delete(key);
      }
    }
  }

  private findActiveSessionByConversationLineage(
    conversationId: string,
    agent: "agy" | "claude" = "agy",
  ): { session: BridgedAgentSession; matchedKey: string } | null {
    const candidates =
      agent === "claude"
        ? [conversationId]
        : resolveAgyConversationLineage(conversationId, this.o.homeDir);
    for (const candidateId of candidates) {
      const rawKey = sanitizeIdPart(candidateId);
      const direct = this.sessionsByKey.get(rawKey);
      if (direct) return { session: direct, matchedKey: rawKey };
      for (const adapter of this.adapters) {
        const mapKey = this.sessionMapKey(adapter.name, rawKey);
        const mapped = this.sessionsByKey.get(mapKey);
        if (mapped) return { session: mapped, matchedKey: mapKey };
      }
    }
    return null;
  }

  private handleGateLifecycleEvent(ev: GateLifecycleEvent): void {
    if (this.stopped) return;
    if (ev.hookEvent === "SessionStart") {
      void this.triggerPoll();
      return;
    }
    if (ev.hookEvent === "Stop") {
      let session = this.findActiveSessionByConversationLineage(ev.conversationId, "agy")?.session;
      if (!session && ev.paneId) {
        for (const existing of this.sessionsByKey.values()) {
          if (existing.paneId === ev.paneId) {
            session = existing;
            break;
          }
        }
      }
      if (session) {
        void session.pollTranscriptNow();
      }
      if (ev.fullyIdle) {
        void this.triggerPoll();
      }
    }
  }

  private resolveValidGateCwd(workspacePaths: unknown): string {
    if (Array.isArray(workspacePaths)) {
      for (const candidate of workspacePaths) {
        if (typeof candidate !== "string") continue;
        const trimmed = candidate.trim();
        if (!trimmed || trimmed.includes("\0")) continue;
        try {
          if (fs.statSync(trimmed).isDirectory()) {
            return trimmed;
          }
        } catch {
          /* ignore invalid or non-existent directory */
        }
      }
    }
    return process.cwd();
  }

  private async handleGateApprovalRequest(
    req: GateSocketRequest,
    signal: AbortSignal,
  ): Promise<GateHookDecision> {
    if (this.stopped) {
      return { decision: "ask", reason: "RP: bridge detenido; confirmar en terminal" };
    }
    const { paneId, command } = req;
    const expectedAgent: "agy" | "claude" = req.agent === "claude" ? "claude" : "agy";
    const matched = this.findActiveSessionByConversationLineage(req.conversationId, expectedAgent);
    const conversationId =
      expectedAgent === "claude" ? req.conversationId : resolveAgyRootConversationId(req.conversationId, this.o.homeDir);
    const rawKey = sanitizeIdPart(conversationId);
    let session = matched?.session;
    let matchedKey: string | null = matched?.matchedKey ?? null;
    if (!session && paneId) {
      for (const [mapKey, existing] of this.sessionsByKey.entries()) {
        if (existing.paneId === paneId && existing.discoveredInfo.agent === expectedAgent) {
          session = existing;
          matchedKey = mapKey;
          break;
        }
      }
    }
    if (session && matchedKey && this.gateCreatedAt.has(matchedKey)) {
      this.gateCreatedAt.set(matchedKey, Date.now());
    }
    if (!session) {
      const maxSessions = 128;
      if (this.sessionsByKey.size >= maxSessions) {
        this.expireIdleGateSessions(Date.now());
        if (this.sessionsByKey.size >= maxSessions) {
          // Evict oldest idle gate-created session to enforce bounded memory.
          let oldestKey: string | null = null;
          let oldestTs = Infinity;
          for (const [k, ts] of this.gateCreatedAt.entries()) {
            const candidate = this.sessionsByKey.get(k);
            if (candidate && candidate.broker.openCount === 0 && ts < oldestTs) {
              oldestTs = ts;
              oldestKey = k;
            }
          }
          if (oldestKey) {
            const oldestSession = this.sessionsByKey.get(oldestKey);
            if (oldestSession) this.closeAndTrackSession(oldestSession, "pane_closed");
            this.sessionsByKey.delete(oldestKey);
            this.missingPolls.delete(oldestKey);
            this.gateCreatedAt.delete(oldestKey);
            this.persistedSessions.delete(oldestKey);
          } else {
            return { decision: "ask", reason: "RP: demasiadas sesiones activas en bridge; confirmar en terminal" };
          }
        }
      }
      const adapter =
        (paneId.startsWith("block:") ? this.adapterByName.get("rex") : undefined) ??
        this.adapterByName.get("herdr") ??
        this.adapters[0]!;
      const key = this.sessionMapKey(adapter.name, rawKey);
      const cwd = this.resolveValidGateCwd(req.workspacePaths);
      session = new BridgedAgentSession(
        {
          agent: req.agent === "claude" ? "claude" : "agy",
          sessionId: conversationId,
          status: "working",
          cwd,
          paneId,
          tabId: null,
          workspaceId: null,
          title: null,
          stateChangeSeq: 0,
        },
        {
          relayUrl: this.o.relayUrl,
          machineId: this.o.machineId,
          token: this.o.token,
          cfg: this.o.cfg,
          herdrSession: this.o.herdrSession,
          runner: this.runner,
          adapter,
          onLog: this.o.onLog,
          connectionFactory: this.o.connectionFactory,
          sealer: this.o.sealer,
          keyPath: this.o.keyPath,
          homeDir: this.o.homeDir,
          onSessionClosedByCommand: (closedKey, closedPaneId) => {
            if (closedPaneId) {
              this.notifyPaneClosed(closedPaneId);
            }
            const mapKey = this.sessionMapKey(adapter.name, closedKey);
            const existing = this.sessionsByKey.get(mapKey);
            if (existing) {
              this.closeAndTrackSession(existing, "pane_closed");
              this.sessionsByKey.delete(mapKey);
              this.missingPolls.delete(mapKey);
              this.gateCreatedAt.delete(mapKey);
              if (this.persistedSessions.delete(mapKey)) this.savePersistedSessions();
            }
          },
        },
      );
      this.sessionsByKey.set(key, session);
      this.gateCreatedAt.set(key, Date.now());
    }

    const toolName = typeof req.toolName === "string" && req.toolName.trim() ? req.toolName.trim() : "bash";
    const mode = this.o.cfg.gate.mode === "auto-detect" || this.o.cfg.gate.mode === "off" ? "dangerous" : this.o.cfg.gate.mode;
    const dec =
      toolName === "bash"
        ? decide(mode, this.o.cfg.gate, compilePatterns(this.o.cfg.gate.dangerousPatterns), "bash", { command })
        : { danger: req.danger === "high" ? ("high" as const) : ("medium" as const) };
    const serverDanger =
      dec.danger === "high" || req.danger === "high"
        ? "high"
        : req.danger === "medium" || dec.danger === "medium"
          ? "medium"
          : "high";
    const serverKey =
      toolName === "bash" && serverDanger === "high"
        ? `bash:${command.trim()}`
        : allowKey(toolName, { command });

    return session.requestGateApproval({
      toolName,
      command,
      danger: serverDanger,
      key: serverKey,
      signal,
    });
  }

  getAdapter(name: string): MultiplexerAdapter | null {
    return this.adapterByName.get(name) ?? null;
  }

  resolveTerminalPane(paneId: string, backend?: string): { adapter: MultiplexerAdapter; paneId: string } | null {
    for (const session of this.sessionsByKey.values()) {
      if (session.paneId !== paneId) continue;
      if (backend && session.terminalAdapter.name !== backend) continue;
      return { adapter: session.terminalAdapter, paneId: session.paneId };
    }
    return null;
  }

  getActiveDevPorts(): Set<number> {
    const ports = new Set<number>();
    for (const session of this.sessionsByKey.values()) {
      for (const entry of session.discoveredInfo.devPorts ?? []) {
        if (Number.isInteger(entry.port) && entry.port >= 1 && entry.port <= 65535) {
          ports.add(entry.port);
        }
      }
    }
    return ports;
  }
}
