// Per-session state: created in session_start, destroyed in session_shutdown (PLAN §5).
import fs from "node:fs";
import os from "node:os";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CLOSE, newId, type AgentControlRequestBody, type AgentEventPayload, type AgentHelloBody, type AgentHistoryEarlierRequestBody, type AgentStatus, type Answer, type Envelope, type GentleMode, type PromptOpen, type TodoTask, type WelcomeBody } from "../shared/protocol.ts";
import { hasSealed } from "../shared/e2e/seal.ts";
import { parseTodoTasks, redactTodoTasks, replayTodoBranch } from "./todos.ts";
import { LruSet, errMsg, preview, safeUser, sha256 } from "../shared/util.ts";
import { AgentMediaUploader, MAX_RAW_IMAGE_BYTES, type ImageRef } from "../shared/media-upload.ts";
import { readGitHeadAndDirty } from "../host/git.ts";
import type { RpConfig } from "./config.ts";
import { resolveInboxDir } from "./config.ts";
import { detectHostUi, GENTLE_ASK_TOOLS, type GentleHostUi, type StaticEnv, type HerdrLocation } from "./environment.ts";
import { detectPiVersion, detectGentleVersion, detectActiveTheme, gentleFreeTextByDefault, gentleRangeLabel, gentleVersionSupported, terminalStdin, toolNames, warnOnce } from "./compat.ts";
import { Connection, type ConnState, type TransportName } from "./connection.ts";
import { createSealer, type Sealer } from "./sealing.ts";
import type { DeviceKey } from "../shared/e2e/directory.ts";
import { loadOrCreateMachineIdentity, readDevicePins, type DevicePin } from "../shared/e2e/identity.ts";
import { machineKeyPath } from "../shared/platform.ts";
import { Forwarder, type ForwardedEvent } from "./forwarder.ts";
import { buildEarlierHistoryEntries, buildSnapshotEntries, collectSnapshotToolCallIds } from "./snapshot.ts";
import { StatusTracker } from "./status.ts";
import { HerdrBlocker, herdrHello } from "./herdr.ts";
import { Osc7501Emitter } from "./osc7501.ts";
import { Broker } from "./prompts/broker.ts";
import { Classifier } from "./prompts/classify.ts";
import { installMirror, type MirrorResult } from "./prompts/mirror.ts";
import { AdapterRegistry } from "./prompts/adapters/index.ts";
import { Gate, allowedFromBranch, effectiveMode, type EffectiveGateMode } from "./prompts/gate.ts";
import { askUserToolDefinition, shouldRegisterAskUser } from "./prompts/askUser.ts";
import { Deliverer } from "./delivery/index.ts";
import { normalizeText, type InteractiveDeps } from "./delivery/interactive.ts";
import { relayBlobFetcher } from "./attachments.ts";
import { routeInbound, pendingAnswers } from "./inbound.ts";
import { pluginVersion } from "./version.ts";
import { SubagentTracker } from "./subagents.ts";
import { CommTracker } from "./comm.ts";
import { DesktopRpcBridge, DESKTOP_RPC_WIDGET_KEY } from "./desktop-rpc.ts";
import { handleGentleControl, type SessionManagerOwner } from "./gentle-control.ts";

interface Waiter<T> {
  resolve: (v: T) => void;
}

export interface RuntimeDescription {
  agentId: string;
  instance: string;
  epoch: string;
  connected: boolean;
  state: ConnState;
  transport: TransportName;
  queued: number;
  openPrompts: number;
  launcher: string;
  hostUi: GentleHostUi;
  herdr: HerdrLocation | null;
  gentle: { version: string | null; mode: GentleMode } | null;
  features: string[];
  gateMode: EffectiveGateMode;
  fatal: { code: number; reason: string } | null;
  preview: string;
}

export interface RuntimeOptions {
  /** Test seam: replace the connection. */
  connectionFactory?: (o: ConstructorParameters<typeof Connection>[0]) => Connection;
  detectTheme?: () => string | null;
  sessionManager?: SessionManagerOwner | null;
}

export class Runtime {
  readonly instance = newId();
  readonly epoch = newId();
  readonly agentId: string;
  readonly sessionId: string;
  readonly conn: Connection;
  readonly broker: Broker;
  readonly statuses: StatusTracker;
  readonly classifier = new Classifier();
  readonly adapters: AdapterRegistry;
  readonly deliverer: Deliverer;
  readonly forwarder: Forwarder;
  readonly subagents: SubagentTracker;
  readonly comm: CommTracker;
  readonly allowed: LruSet;

  mirror: MirrorResult = { uninstall: () => {}, installed: false, dialogs: false };
  askUserRegistered = false;
  fatal: { code: number; reason: string } | null = null;
  currentTodos: TodoTask[] = [];

  private seq = 0;
  private disposed = false;
  private lastError: string | null = null;
  private git: { branch: string | null; dirty: boolean } | null = null;
  private model: { provider: string; id: string } | null = null;
  private thinking: string | null = null;
  private dialogDepth = 0;
  private terminalWaits = 0;
  private terminalWaitTracked: boolean[] = [];
  private gitInFlight: Promise<void> | null = null;
  private dialogWaiters: Array<Waiter<boolean>> = [];
  private settledWaiters: Array<Waiter<void>> = [];
  private inputWaiters: Array<{ text: string; resolve: (v: boolean) => void; timer: NodeJS.Timeout }> = [];
  private gate: Gate;
  private herdrBlocker: HerdrBlocker;
  private readonly osc7501: Osc7501Emitter;
  private everConnected = false;
  private lastCtx: ExtensionContext;
  private detectTheme: () => string | null;
  private sessionManager?: SessionManagerOwner | null;
  private pendingSwitchControlReqId: string | null = null;
  private desktopRpc = new DesktopRpcBridge();
  private initialBranch: any[] | null = null;
  private cachedToolCount = -1;
  private cachedToolMap: Map<string, any> | null = null;
  private cachedHasGentleAskTools = false;
  private cachedGentleVersion: string | null | undefined = undefined;
  private readonly mediaUploader: AgentMediaUploader | null = null;
  private mediaRefreshTimer: NodeJS.Timeout | null = null;
  /** Static facts copied from ctx: reading a stale ctx (after reload/dispose) throws in Pi. */
  private info: { mode: string; cwd: string; hasUI: boolean; sessionFile: string | null; sessionName: string | null };
  /** Content sealing for protocol v2; absent when no machine key can be loaded. */
  private sealer: Sealer | null = null;

  constructor(
    readonly pi: ExtensionAPI,
    ctx: ExtensionContext,
    readonly cfg: RpConfig,
    readonly env: StaticEnv,
    readonly reason: string,
    opts: RuntimeOptions = {},
  ) {
    this.lastCtx = ctx;
    this.info = { mode: "print", cwd: process.cwd(), hasUI: false, sessionFile: null, sessionName: null };
    this.readInfo(ctx);
    this.sessionId = ctx.sessionManager.getSessionId();
    this.agentId = `${cfg.machineId}:${this.sessionId}`;
    const branch = this.safeBranch();
    this.initialBranch = branch;
    this.allowed = allowedFromBranch(branch);
    this.currentTodos = replayTodoBranch(branch);
    this.herdrBlocker = new HerdrBlocker(pi.events as any, !!env.herdr);
    this.osc7501 = new Osc7501Emitter({ app: env.launcher === "gentle-shell" ? "gentle-shell" : "pi" });
    this.detectTheme = opts.detectTheme ?? (() => detectActiveTheme());
    this.sessionManager = opts.sessionManager;

    this.statuses = new StatusTracker(
      (status, detail) => {
        this.conn.send("agent.status", { status, ...(detail ? { detail } : {}) });
        const openPrompt = status === "waiting_input" ? this.broker.openPrompts()[0] : undefined;
        const kind = openPrompt?.category === "permission" ? "permission" : "question";
        const msg = this.cfg.redactContent ? undefined : (openPrompt?.title || detail || undefined);
        this.osc7501.emitStatus(status, msg, status === "waiting_input" ? kind : undefined);
      },
      (items) => {
        const filtered = this.filterStatuses(items);
        if (Object.keys(filtered).length || !this.cfg.redactContent) {
          this.conn.send("agent.statuses", { items: filtered });
        }
      },
    );

    this.broker = new Broker({
      agentId: this.agentId,
      send: (t, d) => this.conn.send(t, d),
      hasUI: ctx.hasUI,
      classifier: this.classifier,
      herdr: this.herdrBlocker,
      redact: () => this.cfg.redactContent,
      onChange: () => this.updateWaiting(),
      onRemoteWin: () => {
        if (this.isGentleDesktop()) {
          this.notify("Answered from phone", "info");
        }
      },
    });
    this.adapters = new AdapterRegistry(this.broker);
    this.subagents = new SubagentTracker({
      emit: (event) => this.emitEvent(event),
      isRedacted: () => this.cfg.redactContent,
    });
    this.comm = new CommTracker({
      emit: (event) => this.emitEvent(event),
      isRedacted: () => this.cfg.redactContent,
    });

    if (cfg.relayUrl && cfg.machineToken) {
      this.mediaUploader = new AgentMediaUploader({
        relayUrl: cfg.relayUrl,
        token: cfg.machineToken,
        agentId: this.agentId,
        redact: () => this.cfg.redactContent,
        allowedRoots: () => [this.info.cwd, resolveInboxDir(this.cfg)],
        onError: (m) => this.log(`media upload: ${m}`),
      });
    }

    this.forwarder = new Forwarder({
      redact: cfg.redactContent,
      send: (e) => this.emitEvent(e),
      resolveImageBlock: (b) => this.resolvePiImageBlock(b),
      inboxDir: resolveInboxDir(cfg),
      onAgentStart: () => {
        this.lastError = null;
        this.statuses.working();
      },
      onAgentSettled: (aborted) => {
        this.comm.onAgentSettled(aborted);
        this.subagents.onAgentSettled(aborted);
        this.statuses.idle();
        this.syncContextUsage();
        void this.refreshGit();
        const w = this.settledWaiters.splice(0);
        for (const x of w) x.resolve();
      },
      onToolStart: (name, args, toolCallId, parentToolCallId) => {
        this.statuses.working(`${name}${this.cfg.redactContent ? "" : toolDetail(name, args)}`);
        this.comm.onToolStart(name, args, toolCallId);
        this.subagents.onToolStart(name, args, toolCallId, parentToolCallId);
      },
      onToolEnd: (name, result, isError, toolCallId, durationMs, parentToolCallId) => {
        this.comm.onToolEnd(name, result, isError, toolCallId);
        if (name === "todo" && !isError) {
          const tasks = parseTodoTasks(result?.details ?? result);
          if (tasks) {
            this.currentTodos = tasks;
            this.emitEvent({
              type: "todo_update",
              tasks: this.cfg.redactContent ? redactTodoTasks(tasks) : tasks,
            });
          }
        }
        this.subagents.onToolEnd(name, result, isError, toolCallId, durationMs, parentToolCallId);
      },
    });

    this.gate = new Gate({
      mode: () => this.gateMode(),
      cfg: () => this.cfg.gate,
      hasApprover: () => this.info.hasUI || this.conn.connected || this.conn.whenConnected(this.cfg.gate.approverWaitMs),
      askSelect: (title, options) => this.askSelect(title, options),
      askInput: (title, placeholder) => this.askInput(title, placeholder),
      toolInfo: (name) => this.toolInfo(name),
      persistAllow: (key) => {
        try {
          this.pi.appendEntry("rp.allow", { key });
        } catch {
          /* ignore */
        }
      },
      allowed: this.allowed,
    });

    this.deliverer = new Deliverer({
      pi,
      ctx: () => this.lastCtx,
      cfg: () => this.cfg,
      herdr: env.herdr,
      gentleMode: () => this.statuses.gentleMode,
      gentlePresent: () => !!this.gentleInfo(),
      fetchBlob: cfg.relayUrl && cfg.machineToken ? relayBlobFetcher(cfg.relayUrl, cfg.machineToken) : null,
      inboxDir: () => resolveInboxDir(cfg),
      sessionId: () => this.sessionId,
      interactive: () => this.interactiveDeps(),
      sendAck: (ack) => this.conn.send("user.message.ack", ack),
      notify: (m, l) => this.notify(m, l),
      askSelect: (title, options) => this.askSelect(title, options),
      onThinkingSelected: (level) => {
        if (this.thinking !== level) {
          const previousLevel = this.thinking ?? undefined;
          this.thinking = level;
          this.forwarder.handle("thinking_level_select", { level, previousLevel });
        }
      },
      onInlineAttachments: (metas) => {
        if (!this.mediaUploader) return;
        for (const m of metas) {
          if (!m.sha256 || !m.blobId) continue;
          this.mediaUploader.remember(m.sha256, {
            type: "image_ref",
            blobId: m.blobId,
            mimeType: m.mime,
            bytes: m.size,
            filename: m.name,
            ...(m.width ? { width: m.width } : {}),
            ...(m.height ? { height: m.height } : {}),
            sha256: m.sha256,
          });
        }
      },
    });

    this.sealer = this.buildSealer();
    const connOpts: ConstructorParameters<typeof Connection>[0] = {
      sealer: this.sealer ?? undefined,
      relayUrl: cfg.relayUrl!,
      token: cfg.machineToken!,
      agentId: this.agentId,
      instance: this.instance,
      makeHello: () => this.makeHello(),
      onWelcome: (w) => this.onWelcome(w),
      onDevicesUpdate: (u) => this.applyDeviceDirectory(u.devices),
      onMessage: (env) => this.onRelayMessage(env),
      onState: (s, t, d) => this.onConnState(s, t, d),
      onFatal: (code, reason) => this.onFatal(code, reason),
      onLog: (m) => this.log(m),
      onSealFailure: (m) => this.notify(m, "error"),
    };
    this.conn = opts.connectionFactory ? opts.connectionFactory(connOpts) : new Connection(connOpts);
  }

  /**
   * Loads (or creates) the machine key and builds the sealer. A missing or unreadable key must not
   * break the session: the plugin then runs in clear, exactly like a v1 client.
   */
  private buildSealer(): Sealer | null {
    if (!this.cfg.e2e) return null;
    const keyPath = machineKeyPath();
    try {
      const stored = loadOrCreateMachineIdentity(keyPath);
      return createSealer({
        identity: stored.identity,
        pins: stored.devicePins,
        savePins: stored.saveDevicePins,
        loadPins: () => {
          if (!fs.existsSync(keyPath)) {
            throw new Error(`machine key at ${keyPath} is missing; refusing to reload device pins`);
          }
          const reloaded = loadOrCreateMachineIdentity(keyPath);
          if (reloaded.identity.keyId !== stored.identity.keyId) {
            throw new Error(`machine key at ${keyPath} changed; refusing to reload device pins`);
          }
          return reloaded.devicePins;
        },
        ctx: () => ({
          agentId: this.agentId,
          agentLabel: this.info.sessionName ?? `pi@${os.hostname()}`,
          machineId: this.cfg.machineId ?? "",
          machineName: this.cfg.machine.name ?? os.hostname(),
          machineContext: this.cfg.machine.context ?? "personal",
        }),
        onLog: (m) => this.notify(m, "info"),
      });
    } catch (err) {
      this.notify(`RP: sin cifrado de extremo a extremo (${errMsg(err)})`, "warning");
      return null;
    }
  }

  /** Pins currently accepted by this runtime; disk fallback is read-only and does not create a key. */
  devicePins(): DevicePin[] {
    return this.sealer?.pins() ?? readDevicePins(machineKeyPath());
  }

  deviceRePairCandidate(deviceId: string): DeviceKey | null {
    return this.sealer?.rePairCandidate(deviceId) ?? null;
  }

  rePairDevice(deviceId: string, expectedPubkey: string): boolean {
    const ok = this.sealer?.rePairDevice(deviceId, expectedPubkey) ?? false;
    if (ok) this.conn.tryRecoverSealFailure();
    return ok;
  }

  // ---------- lifecycle ----------

  start(): void {
    const ctx = this.lastCtx;
    const branch = this.initialBranch ?? this.safeBranch();
    this.initialBranch = null;
    this.comm.reset();
    this.comm.seedSeen(branch);
    this.adapters.enabled = this.adaptersAllowed();
    // gentle-pi 5.0.0 flipped the ask_user_choice free-text default; the mobile prompt must mirror it.
    this.adapters.caps = { freeTextByDefault: gentleFreeTextByDefault(this.cachedGentleVer()) };
    // always installed (setStatus/setWidget are observed); dialogs are patched only when mirrorDialogs is on
    this.mirror = installMirror(ctx, this.broker, this.adapters, this.statuses, {
      dialogs: this.cfg.mirrorDialogs,
      onWidget: (key, lines) => {
        if (key === "gentle-agents") {
          this.subagents.onGentleAgentsWidget(lines);
        } else if (key === DESKTOP_RPC_WIDGET_KEY) {
          this.desktopRpc.onWidget(lines);
        }
      },
    });
    this.maybeRegisterAskUser();
    this.model = ctx.model ? { provider: (ctx.model as any).provider, id: (ctx.model as any).id } : null;
    this.thinking = ctx.thinkingLevel ?? null;
    const theme = this.detectTheme();
    if (theme) this.statuses.observe("pi:theme", theme);
    this.syncContextUsage(branch);
    void this.refreshGit();
    this.conn.start();
  }

  async dispose(closeInHerdr = false, keepLocalPrompts = false): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.desktopRpc.dispose();
    const hadOpenPrompts = this.broker.openCount > 0;
    const pendingSwitchReqId = this.pendingSwitchControlReqId;
    this.pendingSwitchControlReqId = null;
    const shouldSendSwitchResult = !!pendingSwitchReqId && this.conn.connected;
    const shouldSendClosed = closeInHerdr && !!this.env.herdr?.paneId && this.conn.connected;
    this.comm.reset();
    try {
      this.broker.shutdown({ keepLocal: keepLocalPrompts });
      this.herdrBlocker.releaseAll();
      this.forwarder.dispose();
      if (this.mediaRefreshTimer) {
        clearTimeout(this.mediaRefreshTimer);
        this.mediaRefreshTimer = null;
      }
      this.subagents.dispose();
      this.statuses.dispose();
      this.mirror.uninstall();
      this.osc7501.clear();
      if (shouldSendSwitchResult && pendingSwitchReqId) {
        this.conn.sendDirect("agent.control.result", {
          reqId: pendingSwitchReqId,
          agentId: this.agentId,
          ok: true,
          action: "switch_session",
        });
      }
      if (shouldSendClosed) {
        this.conn.sendDirect("agent.closed", { reason: "pane_closed" });
      }
      for (const w of this.inputWaiters.splice(0)) {
        clearTimeout(w.timer);
        w.resolve(false);
      }
      for (const w of this.dialogWaiters.splice(0)) w.resolve(false);
      for (const w of this.settledWaiters.splice(0)) w.resolve();
      try {
        this.lastCtx.ui.setStatus("rp", undefined);
      } catch {
        /* ctx may be stale */
      }
    } finally {
      if (hadOpenPrompts || shouldSendClosed || shouldSendSwitchResult) {
        // give the socket a tick to flush prompt.resolved / agent.closed / agent.control.result before closing
        await new Promise<void>((r) => {
          const t = setTimeout(r, 50);
          t.unref?.();
        });
      }
      this.conn.stop();
    }
  }

  touch(ctx: ExtensionContext): void {
    this.lastCtx = ctx;
    this.readInfo(ctx);
  }

  private readInfo(ctx: ExtensionContext): void {
    try {
      this.info = {
        mode: ctx.mode,
        cwd: ctx.cwd,
        hasUI: ctx.hasUI,
        sessionFile: ctx.sessionManager.getSessionFile() ?? null,
        sessionName: ctx.sessionManager.getSessionName() ?? null,
      };
    } catch {
      /* stale ctx: keep the last known values */
    }
  }

  // ---------- Pi → relay ----------

  forward(name: ForwardedEvent, ev: any, ctx: ExtensionContext): void {
    if (this.disposed) return;
    if (name === "message_update" || name === "tool_execution_update") {
      this.lastCtx = ctx;
    } else {
      this.touch(ctx);
    }
    if (name === "model_select" && ev?.model) {
      this.model = { provider: ev.model.provider, id: ev.model.id };
      this.syncContextUsage();
    }
    if (name === "thinking_level_select") this.thinking = ev?.level ?? null;
    if (name === "session_compact") {
      this.statuses.setCompacting(false);
      this.syncContextUsage();
    }
    try {
      if (name === "message_end") {
        this.comm.onMessage(ev?.message);
        const msg = ev?.message as { stopReason?: unknown; errorMessage?: unknown } | undefined;
        if (msg && (msg.stopReason === "error" || (typeof msg.errorMessage === "string" && msg.errorMessage.trim()))) {
          const rawErr =
            typeof msg.errorMessage === "string" && msg.errorMessage.trim()
              ? msg.errorMessage.replace(/\s+/g, " ").trim().slice(0, 140)
              : "Agent error";
          this.lastError = this.cfg.redactContent ? null : rawErr;
          this.statuses.error(this.cfg.redactContent ? undefined : rawErr);
          this.emitEvent({ type: "error", message: this.cfg.redactContent ? "[redacted]" : rawErr });
        }
      }
    } catch {
      /* message observation must never break Pi */
    }
    try {
      this.forwarder.handle(name, ev);
    } catch {
      /* forwarding must never break Pi */
    }
  }

  onCompactStart(): void {
    this.statuses.setCompacting(true);
  }

  private emitEvent(e: AgentEventPayload): void {
    this.seq++;
    this.conn.send("agent.event", { epoch: this.epoch, seq: this.seq, e });
  }

  async onToolCall(ev: any, ctx: ExtensionContext): Promise<{ block: true; reason: string } | undefined> {
    if (this.disposed) return undefined;
    this.touch(ctx);
    try {
      return await this.gate.onToolCall(ev);
    } catch (e) {
      return { block: true, reason: `RP gate error: ${errMsg(e)}` };
    }
  }

  onInput(ev: any, ctx: ExtensionContext): void {
    this.touch(ctx);
    if (ev?.source !== "interactive") return;
    const text = normalizeText(String(ev.text ?? ""));
    let i = this.inputWaiters.findIndex((w) => w.text === text);
    if (i < 0 && text.length > 0 && this.inputWaiters.length === 1 && text.endsWith(this.inputWaiters[0]!.text)) i = 0;
    if (i >= 0) {
      const [w] = this.inputWaiters.splice(i, 1);
      clearTimeout(w!.timer);
      w!.resolve(true);
    }
  }

  /** ui_prompt_start / ui_prompt_end: any blocking dialog (also ones we do not mirror). */
  terminalWait(ev: any, active: boolean): void {
    if (this.disposed) return;
    if (active) this.dialogDepth++;
    else this.dialogDepth = Math.max(0, this.dialogDepth - 1);
    if (this.dialogDepth === 0) for (const w of this.dialogWaiters.splice(0)) w.resolve(true);
    const kind = ev?.kind;
    if (kind === "custom" || (kind === "editor" && !this.mirror.dialogs)) {
      let track: boolean;
      if (active) {
        track = !this.adapters.active() && !this.broker.hasAdapterPrompt();
        this.terminalWaitTracked.push(track);
      } else {
        track = this.terminalWaitTracked.pop() ?? (!this.broker.hasAdapterPrompt() && this.terminalWaits > 0);
      }
      if (track) {
        this.terminalWaits = Math.max(0, this.terminalWaits + (active ? 1 : -1));
        this.updateWaiting();
        this.emitEvent({
          type: "terminal_wait",
          kind,
          title: this.cfg.redactContent ? null : (ev?.title ?? null),
          active,
        });
      }
    }
  }

  private updateWaiting(): void {
    this.statuses.setWaiting(this.broker.openCount + this.terminalWaits);
  }

  // ---------- relay → Pi ----------

  private onRelayMessage(env: Envelope): void {
    routeInbound(env, {
      userMessage: (b) => void this.deliverer.handle(b),
      agentControl: (b) => void this.handleControl(b),
      agentHistoryEarlier: (req) => this.handleEarlierHistory(req),
      abort: () => {
        try {
          this.lastCtx.abort();
        } catch {
          /* ignore */
        }
      },
      promptAnswer: (id, answer) => void this.broker.handleAnswer(id, answer),
      promptCancel: (id) => this.broker.handleCancel(id),
      resync: () => this.sendSnapshot(false),
      error: (code, message) => this.log(`relay error ${code}: ${message}`),
    });
  }

  private handleEarlierHistory(req: AgentHistoryEarlierRequestBody): void {
    if (this.disposed) return;
    const page = buildEarlierHistoryEntries(
      this.safeBranch(),
      req.beforeCursor,
      this.cfg.redactContent,
      req.limit,
      undefined,
      {
        resolveImageBlock: (b) => this.resolvePiImageBlock(b),
        inboxDir: resolveInboxDir(this.cfg),
      },
    );
    if (this.conn?.connected) {
      this.conn.sendDirect("agent.history.earlier.result", {
        reqId: req.reqId,
        entries: page.entries,
        historyBefore: page.historyBefore,
        hasMore: page.hasMore,
      });
    }
  }

  private async handleControl(req: AgentControlRequestBody): Promise<void> {
    if (this.disposed) return;
    const isSwitch = req.action === "switch_session";
    if (isSwitch) {
      this.pendingSwitchControlReqId = req.reqId;
    }
    let res;
    try {
      res = await handleGentleControl(this.pi, this.lastCtx, req, {
        redactContent: this.cfg.redactContent,
        desktopRpc: this.desktopRpc,
        ...(this.sessionManager !== undefined ? { sessionManager: this.sessionManager } : {}),
      });
    } finally {
      if (isSwitch && this.pendingSwitchControlReqId === req.reqId) {
        this.pendingSwitchControlReqId = null;
      }
    }
    if (this.disposed) return;
    if (req.action === "set_permission_mode" && res.ok && res.permissions?.mode) {
      const mode = res.permissions.mode;
      this.statuses.observe("gentle:mode", `Permissions: ${mode.toUpperCase()}`);
      this.statuses.gentleMode = mode;
      this.statuses.sawGentleStatus = true;
      if (this.conn?.connected) {
        const items = this.filterStatuses(this.statuses.snapshot());
        if (Object.keys(items).length) {
          this.conn.sendDirect("agent.statuses", { items });
        }
        if (this.conn.transportName === "ws") {
          this.conn.sendDirect("agent.hello", this.makeHello());
        }
      }
    }
    if (this.conn?.connected) {
      this.conn.sendDirect("agent.control.result", { ...res, agentId: this.agentId });
    }
  }

  private applyDeviceDirectory(devices: unknown): void {
    if (!this.sealer) return;
    try {
      this.sealer.reloadPins?.();
    } catch (err) {
      this.log(`e2e: failed to reload device pins from disk (${errMsg(err)})`);
    }
    try {
      this.sealer.updateDevices(devices, { trustFirstUse: true });
      for (const issue of this.sealer.issues()) this.notify(`RP: ${issue}`, "error");
    } catch (err) {
      this.notify(`RP: no se pudieron guardar las claves de dispositivos; el cifrado se rechaza y no se envía contenido en claro (${errMsg(err)})`, "error");
    }
  }

  private onWelcome(w: WelcomeBody): void {
    this.applyDeviceDirectory((w as { devices?: unknown }).devices);
    this.sendSnapshot(true, w.lastSeq);
    this.conn.sendDirect("agent.status", { status: this.statuses.current });
    const items = this.filterStatuses(this.statuses.snapshot());
    if (Object.keys(items).length) this.conn.sendDirect("agent.statuses", { items });
    this.conn.needsSnapshot = false;
    for (const p of pendingAnswers(w)) {
      const unsealed = this.unsealPendingAnswer(p);
      if (unsealed) this.broker.handleAnswer(unsealed.promptId, unsealed.answer);
    }
  }

  private unsealPendingAnswer(p: { promptId: string; answer: Answer; deviceId?: string }): { promptId: string; answer: Answer } | null {
    if (this.sealer) {
      try {
        const res = this.sealer.unsealInbound("prompt.answer", p) as { promptId: string; answer: Answer };
        return res;
      } catch (err) {
        const msg = `RP: no se pudo descifrar prompt.answer pendiente (${errMsg(err)})`;
        this.log(`e2e: failed to unseal pending prompt.answer ${p.promptId}: ${errMsg(err)}`);
        this.notify(msg, "error");
        return null;
      }
    }
    if (hasSealed(p.answer)) {
      const msg = "RP: no se pudo descifrar prompt.answer pendiente (sin cifrado E2E activo)";
      this.log(`e2e: dropping sealed pending prompt.answer ${p.promptId} without sealer`);
      this.notify(msg, "error");
      return null;
    }
    return p;
  }

  private resolvePiImageBlock(block: { type: "image"; data?: string; mimeType?: string }): ImageRef | null {
    if (this.disposed || this.cfg.redactContent || !this.mediaUploader || typeof block.data !== "string" || !block.data) {
      return null;
    }
    const estimated = Math.floor((block.data.length * 3) / 4);
    if (estimated <= 0 || estimated > MAX_RAW_IMAGE_BYTES) return null;
    const rawBuf = Buffer.from(block.data, "base64");
    const hash = sha256(rawBuf);
    const cached = this.mediaUploader.getCachedBySha256(hash);
    if (cached) return cached;
    void this.mediaUploader.uploadBase64(block.data, block.mimeType).then((uploaded) => {
      if (uploaded && !this.disposed && !this.cfg.redactContent && this.conn.connected) {
        this.scheduleMediaSnapshotRefresh();
      }
    });
    return null;
  }

  private scheduleMediaSnapshotRefresh(): void {
    if (this.mediaRefreshTimer || this.disposed) return;
    this.mediaRefreshTimer = setTimeout(() => {
      this.mediaRefreshTimer = null;
      if (!this.disposed && !this.cfg.redactContent && this.conn.connected) {
        this.sendSnapshot(false);
      }
    }, 400);
    this.mediaRefreshTimer.unref?.();
  }

  private sendSnapshot(direct: boolean, lastAckSeq?: number | null): void {
    const { entries, truncated, historyBefore } = buildSnapshotEntries(this.safeBranch(), this.cfg.redactContent, undefined, {
      resolveImageBlock: (b) => this.resolvePiImageBlock(b),
      inboxDir: resolveInboxDir(this.cfg),
    });
    const extra = historyBefore ? { historyBefore } : {};
    if (direct) {
      if (this.conn.needsSnapshot) {
        this.conn.dropQueuedEventsUpTo(this.seq);
        this.conn.sendDirect("agent.snapshot", { epoch: this.epoch, seq: this.seq, entries, truncated, ...extra });
      } else {
        if (typeof lastAckSeq === "number" && lastAckSeq > 0) {
          this.conn.dropQueuedEventsUpTo(Math.min(this.seq, lastAckSeq));
        }
        const minQueued = this.conn.minQueuedEventSeq();
        const snapSeq = minQueued !== null ? Math.max(0, minQueued - 1) : this.seq;
        this.conn.sendDirect("agent.snapshot", { epoch: this.epoch, seq: snapSeq, entries, truncated, ...extra });
      }
    } else {
      this.conn.send("agent.snapshot", { epoch: this.epoch, seq: this.seq, entries, truncated, ...extra });
    }
    this.replaySubagentsAfterSnapshot(entries);
  }

  private replaySubagentsAfterSnapshot(entries: { kind: string; msg?: unknown }[]): void {
    const subs = this.subagents.getSnapshot();
    if (subs.length === 0) return;
    const snapshotToolIds = collectSnapshotToolCallIds(entries);
    for (const sub of subs) {
      if (sub.status === "running" || snapshotToolIds.has(sub.taskId)) {
        this.emitEvent(sub);
      }
    }
  }

  private filterStatuses(items: Record<string, string>): Record<string, string> {
    if (!this.cfg.redactContent) return items;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(items)) {
      if (/^(gentle:mode|gentle:vim|vim|pi:theme|rp|rp:context)$/i.test(k)) {
        out[k] = v;
      } else if (/^rp:progress$/i.test(k)) {
        const trimmed = typeof v === "string" ? v.trim() : "";
        if (/^\d{1,3}$/.test(trimmed)) {
          const n = Number.parseInt(trimmed, 10);
          if (n >= 0 && n <= 100) out[k] = String(n);
        }
      }
    }
    return out;
  }

  private readContextUsage(branch?: any[]): { tokens: number; contextWindow: number } | null {
    try {
      const cu = (this.lastCtx as any)?.getContextUsage?.();
      if (
        cu &&
        typeof cu.tokens === "number" &&
        Number.isFinite(cu.tokens) &&
        cu.tokens > 0 &&
        typeof cu.contextWindow === "number" &&
        Number.isFinite(cu.contextWindow) &&
        cu.contextWindow > 0
      ) {
        return { tokens: Math.floor(cu.tokens), contextWindow: Math.floor(cu.contextWindow) };
      }
    } catch {
      /* ignore */
    }
    const entries = branch ?? this.safeBranch();
    for (let i = entries.length - 1; i >= 0; i--) {
      const m = entries[i]?.message;
      const u = m?.usage;
      if (m?.role === "assistant" && u && typeof u === "object") {
        const total =
          typeof u.totalTokens === "number" && u.totalTokens > 0
            ? u.totalTokens
            : (Number(u.input ?? 0) || 0) +
              (Number(u.output ?? 0) || 0) +
              (Number(u.cacheRead ?? 0) || 0) +
              (Number(u.cacheWrite ?? 0) || 0);
        if (total > 0) {
          const cw = Number((this.lastCtx as any)?.model?.contextWindow ?? 200_000) || 200_000;
          return { tokens: Math.floor(total), contextWindow: Math.floor(cw) };
        }
      }
    }
    return null;
  }

  private syncContextUsage(branch?: any[]): void {
    const cu = this.readContextUsage(branch);
    if (cu) {
      this.statuses.observe("rp:context", `${cu.tokens}/${cu.contextWindow}`);
    }
  }

  private safeBranch(): any[] {
    try {
      return this.lastCtx.sessionManager.getBranch() as any[];
    } catch {
      return [];
    }
  }

  // ---------- hello ----------

  private syncToolsCache(): void {
    let tools: any[];
    try {
      const raw = this.pi.getAllTools();
      tools = Array.isArray(raw) ? raw : [];
    } catch {
      this.cachedToolCount = 0;
      this.cachedToolMap = new Map();
      this.cachedHasGentleAskTools = false;
      this.cachedGentleVersion = null;
      return;
    }
    if (tools.length === this.cachedToolCount && this.cachedToolMap !== null) return;
    const map = new Map<string, any>();
    for (const t of tools) {
      if (t && typeof t.name === "string") map.set(t.name, t);
    }
    this.cachedToolCount = tools.length;
    this.cachedToolMap = map;
    this.cachedHasGentleAskTools = GENTLE_ASK_TOOLS.some((n) => map.has(n));
    this.cachedGentleVersion = undefined;
  }

  private hasGentleTools(): boolean {
    this.syncToolsCache();
    return this.cachedHasGentleAskTools;
  }

  private cachedGentleVer(): string | null {
    this.syncToolsCache();
    if (this.cachedGentleVersion === undefined) {
      this.cachedGentleVersion = detectGentleVersion(this.pi);
    }
    return this.cachedGentleVersion;
  }

  gentleInfo(): { version: string | null; mode: GentleMode } | null {
    const present = this.hasGentleTools() || this.statuses.sawGentleStatus;
    if (!present) return null;
    return { version: this.cachedGentleVer(), mode: this.statuses.gentleMode ?? "unknown" };
  }

  hostUi(): GentleHostUi {
    return detectHostUi(this.env, this.info.mode);
  }

  isGentleDesktop(): boolean {
    return this.hostUi() === "gentle-desktop";
  }

  isGentleServer(): boolean {
    return this.hostUi() === "gentle-server";
  }

  private resolvedLauncher(): string {
    if (this.isGentleDesktop()) return "gentle-shell-desktop";
    if (this.isGentleServer()) return "gentle-shell-server";
    return this.env.launcher;
  }

  features(): string[] {
    const f = ["attachments", "statuses", "comm"];
    if (this.mirror.dialogs) f.push("mirror_ui");
    if (this.adapters.enabled && this.gentleInfo()) f.push("adapters:gentle-ask");
    if (this.gateMode() !== "off") f.push("gate");
    if (this.askUserRegistered) f.push("rp_ask_user");
    if (this.info.mode === "tui" && this.cfg.delivery.interactive) f.push("deliver_terminal");
    if (this.env.herdr) f.push("deliver_herdr");
    if (this.isGentleDesktop()) f.push("host:gentle-desktop");
    if (this.isGentleServer()) f.push("host:gentle-server");
    if (this.gentleInfo()) f.push("gentle_control");
    return f;
  }

  private buildHelloOpenPrompts(): PromptOpen[] {
    const open = this.broker.openPrompts();
    if (!this.sealer || open.length === 0) return open;
    if (this.sealer.issues().length > 0) {
      try {
        this.sealer.reloadPins?.();
      } catch (err) {
        this.log(`e2e: failed to reload device pins from disk (${errMsg(err)})`);
      }
    }
    if ((this.sealer.issues().length > 0 && this.sealer.devices().length === 0) || this.sealer.awaitDirectory()) {
      this.log(`e2e: omitting ${open.length} openPrompt(s) from agent.hello until device directory is trusted`);
      return [];
    }
    if (this.sealer.pins().length === 0 && this.sealer.devices().length === 0) return open;
    const sealed: PromptOpen[] = [];
    for (const prompt of open) {
      try {
        sealed.push(this.sealer.sealPromptOpen(prompt as unknown as Record<string, unknown>) as unknown as PromptOpen);
      } catch (err) {
        this.log(`e2e: refusing to emit unsealed openPrompt in agent.hello (${errMsg(err)})`);
      }
    }
    return sealed;
  }

  makeHello(): AgentHelloBody {
    const { mode, cwd, sessionFile, sessionName } = this.info;
    const gentle = this.gentleInfo();
    const subs = this.subagents.getSnapshot();
    return {
      agentId: this.agentId,
      kind: "pi",
      instance: this.instance,
      epoch: this.epoch,
      pi: { version: detectPiVersion(), mode },
      plugin: { version: pluginVersion(), features: this.features() },
      session: { id: this.sessionId, file: sessionFile, name: this.cfg.redactContent ? null : sessionName },
      host: { hostname: os.hostname(), user: safeUser(), pid: process.pid, os: process.platform },
      launcher: this.resolvedLauncher(),
      herdr: herdrHello(this.env.herdr),
      gentle: gentle ? { version: gentle.version, mode: gentle.mode } : null,
      transport: this.conn?.transportName ?? "ws",
      redacted: this.cfg.redactContent,
      cwd,
      spawnId: this.env.spawnId ?? spawnIdFlag(this.pi),
      git: this.git ?? { branch: null, dirty: false },
      model: this.model,
      thinking: this.thinking,
      status: this.statuses.current as AgentStatus,
      ...(this.lastError && !this.cfg.redactContent ? { lastError: this.lastError } : {}),
      caps: this.sealer?.caps ?? [],
      openPrompts: this.buildHelloOpenPrompts(),
      todos: this.currentTodos.length > 0 ? { tasks: this.cfg.redactContent ? redactTodoTasks(this.currentTodos) : this.currentTodos } : null,
      subagents: subs.length > 0 ? subs.slice(-20) : undefined,
    };
  }

  private refreshGit(): Promise<void> {
    if (this.gitInFlight) return this.gitInFlight;
    const cwd = this.info.cwd;
    const prev = this.git;
    const run = (async () => {
      const next = await readGitHeadAndDirty(cwd, true);
      if (this.disposed) return;
      this.git = next;
      const changed =
        prev !== null &&
        (prev.branch !== (next?.branch ?? null) || prev.dirty !== (next?.dirty ?? false));
      if (changed && this.conn?.connected) {
        this.conn.sendDirect("agent.hello", this.makeHello());
      }
    })().finally(() => {
      if (this.gitInFlight === run) this.gitInFlight = null;
    });
    this.gitInFlight = run;
    return run;
  }

  // ---------- dialogs helpers used by gate / rp_ask_user ----------

  private askSelect(title: string, options: string[]): Promise<string | undefined> {
    const ctx = this.lastCtx;
    if (this.info.hasUI && this.mirror.dialogs) return ctx.ui.select(title, options);
    if (this.info.hasUI) return this.broker.race({ kind: "select", title, options }, (signal) => ctx.ui.select(title, options, { signal }));
    return this.broker.race<string | undefined>({ kind: "select", title, options }, null);
  }

  private askInput(title: string, placeholder?: string): Promise<string | undefined> {
    const ctx = this.lastCtx;
    if (this.info.hasUI && this.mirror.dialogs) return ctx.ui.input(title, placeholder);
    if (this.info.hasUI) return this.broker.race({ kind: "input", title, placeholder }, (signal) => ctx.ui.input(title, placeholder, { signal }));
    return this.broker.race<string | undefined>({ kind: "input", title, placeholder }, null);
  }

  private maybeRegisterAskUser(): void {
    try {
      if (!shouldRegisterAskUser(toolNames(this.pi))) return;
      this.pi.registerTool(
        askUserToolDefinition(() => (this.disposed ? null : { askSelect: (t, o) => this.askSelect(t, o), askInput: (t, p) => this.askInput(t, p) })) as any,
      );
      this.askUserRegistered = true;
    } catch (e) {
      this.log(`rp_ask_user not registered: ${errMsg(e)}`);
    }
  }

  private gateMode(): EffectiveGateMode {
    const gentle = this.hasGentleTools() || this.statuses.sawGentleStatus;
    return effectiveMode(this.cfg.gate.mode, gentle);
  }

  private safeIdle(): boolean {
    try {
      return this.lastCtx.isIdle();
    } catch {
      return true;
    }
  }

  private toolInfo(name: string) {
    this.syncToolsCache();
    return this.cachedToolMap?.get(name);
  }

  private adaptersAllowed(): boolean {
    const v = this.cachedGentleVer();
    if (v === null) return true; // shape guards in each adapter protect us
    if (!gentleVersionSupported(v)) {
      warnOnce(this.lastCtx, "gentle-range", `RP: gentle-pi ${v} fuera del rango probado (${gentleRangeLabel()}); las preguntas de ask_user_* se notificarán como "esperando en la terminal".`);
      return false;
    }
    return true;
  }

  // ---------- interactive delivery wiring ----------

  private interactiveDeps(): InteractiveDeps {
    return {
      ctx: () => this.lastCtx,
      stdin: () => terminalStdin(),
      dialogOpen: () => this.dialogDepth > 0,
      waitNoDialog: (maxMs) =>
        new Promise<boolean>((resolve) => {
          if (this.dialogDepth === 0) return resolve(true);
          const t = setTimeout(() => {
            const i = this.dialogWaiters.indexOf(w);
            if (i >= 0) this.dialogWaiters.splice(i, 1);
            resolve(false);
          }, maxMs);
          t.unref?.();
          const w: Waiter<boolean> = {
            resolve: (v) => {
              clearTimeout(t);
              resolve(v);
            },
          };
          this.dialogWaiters.push(w);
        }),
      waitSettled: () =>
        new Promise<void>((resolve) => {
          if (this.safeIdle()) return resolve();
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(t);
            const i = this.settledWaiters.indexOf(w);
            if (i >= 0) this.settledWaiters.splice(i, 1);
            resolve();
          };
          const w: Waiter<void> = { resolve: finish };
          const t = setTimeout(finish, 15_000);
          t.unref?.();
          this.settledWaiters.push(w);
        }),
      expectInput: (text, ms) =>
        new Promise<boolean>((resolve) => {
          const norm = normalizeText(text);
          const timer = setTimeout(() => {
            const i = this.inputWaiters.findIndex((w) => w.timer === timer);
            if (i >= 0) this.inputWaiters.splice(i, 1);
            resolve(false);
          }, ms);
          timer.unref?.();
          this.inputWaiters.push({ text: norm, resolve, timer });
        }),
      statuses: () => this.statuses.snapshot(),
      enabled: () => !this.disposed && this.cfg.delivery.interactive,
    };
  }

  // ---------- connection state ----------

  private onConnState(state: ConnState, transport: TransportName, detail?: string): void {
    try {
      const ui = this.lastCtx.ui;
      if (state === "connected") {
        this.everConnected = true;
        ui.setStatus("rp", transport === "longpoll" ? "📱~" : "📱");
      } else if (state === "connecting") {
        if (this.everConnected) ui.setStatus("rp", "RP …");
      } else if (state === "stopped" && this.fatal) {
        ui.setStatus("rp", "RP ✗");
      }
    } catch {
      /* stale ctx */
    }
    if (detail) this.log(`${state}: ${detail}`);
  }

  private onFatal(code: number, reason: string): void {
    this.fatal = { code, reason };
    const why =
      code === CLOSE.INVALID_TOKEN
        ? "credenciales inválidas o revocadas; vuelve a emparejar con /rp pair"
        : code === CLOSE.INCOMPATIBLE
          ? "versión de protocolo incompatible; actualiza @j3pf/pi-rp o el relay"
          : code === 1000 && reason === "agent archived"
            ? "sesión archivada desde el relay"
            : "otra instancia abrió la misma sesión";
    this.notify(`RP desconectado (${code}): ${why}`, "warning");
    try {
      this.lastCtx.ui.setStatus("rp", "RP ✗");
    } catch {
      /* ignore */
    }
  }

  notify(msg: string, level: "info" | "warning" | "error" = "info"): void {
    try {
      this.lastCtx.ui.notify(msg, level);
    } catch {
      /* ignore */
    }
  }

  private log(m: string): void {
    if (process.env.RP_DEBUG) process.stderr.write(`[rp] ${m}\n`);
  }

  // ---------- introspection for /rp status ----------

  describe(): RuntimeDescription {
    return {
      agentId: this.agentId,
      instance: this.instance,
      epoch: this.epoch,
      connected: this.conn.connected,
      state: this.conn.state,
      transport: this.conn.transportName,
      queued: this.conn.queued,
      openPrompts: this.broker.openCount,
      launcher: this.resolvedLauncher(),
      hostUi: this.hostUi(),
      herdr: this.env.herdr,
      gentle: this.gentleInfo(),
      features: this.features(),
      gateMode: this.gateMode(),
      fatal: this.fatal,
      preview: preview(this.sessionId),
    };
  }
}

export function toolDetail(name: string, args: any): string {
  if (!args || typeof args !== "object") return "";
  if (name === "subagent_run") {
    const agent = typeof args.agent === "string" ? args.agent : "";
    const label =
      typeof args.label === "string"
        ? args.label
        : typeof args.task === "string"
          ? args.task
          : "";
    const desc = agent && label ? `${agent}: ${label}` : agent || label;
    return desc ? `: ${preview(desc, 60)}` : "";
  }
  if (name === "intercom") {
    const action = typeof args.action === "string" ? args.action : "";
    const to = typeof args.to === "string" ? args.to : "";
    const desc = action && to ? `${action} → ${to}` : action || to;
    return desc ? `: ${preview(desc, 60)}` : "";
  }
  if (name === "orchestrator_send_message") {
    const to = typeof args.recipient_session_id === "string" ? args.recipient_session_id : "";
    return to ? `: → ${preview(to, 60)}` : "";
  }
  const v =
    typeof args.command === "string"
      ? args.command
      : typeof args.path === "string"
        ? args.path
        : typeof args.query === "string"
          ? args.query
          : typeof args.pattern === "string"
            ? args.pattern
            : typeof args.message === "string"
              ? args.message
              : "";
  return v ? `: ${preview(v, 60)}` : "";
}

function spawnIdFlag(pi: ExtensionAPI): string | null {
  try {
    const v = pi.getFlag("rp-spawn-id");
    return typeof v === "string" && v ? v : null;
  } catch {
    return null;
  }
}
