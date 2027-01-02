// Relay connection: WebSocket (through proxy) with automatic fallback to HTTP long-poll, reconnection and a bounded queue.
import WebSocket from "ws";
import { CLOSE, CRITICAL_TYPES, MAX_FRAME_BYTES, envelope, newId, parseEnvelope, type AgentDevicesUpdateBody, type Envelope, type WelcomeBody } from "../shared/protocol.ts";
import { hasSealed, isSealed } from "../shared/e2e/seal.ts";
import { backoffDelay, errMsg } from "../shared/util.ts";
import { WsKeepalive, createRelayWebSocket, httpRequest, isFatalCloseCode, toHttpUrl, toWsUrl } from "../shared/http.ts";

export type TransportName = "ws" | "longpoll";
export type ConnState = "idle" | "connecting" | "connected" | "stopped";

export interface Transport {
  readonly name: TransportName;
  start(): void;
  /** Returns false if the message could not be accepted (transport not open). */
  send(env: Envelope, payload?: string): boolean;
  drainUnsent?(): Envelope[];
  isSending?(): boolean;
  close(): void;
}

export interface TransportHandlers {
  onOpen(): void;
  onMessage(env: Envelope): void;
  /** `opened` tells whether the transport had established itself before closing; `unsent` are messages never delivered. */
  onClose(info: { code: number; reason: string; opened: boolean; unsent: Envelope[] }): void;
}

export interface ConnectionOptions {
  relayUrl: string;
  token: string;
  /** Called on every (re)connect to build the body of agent.hello. */
  makeHello: () => unknown;
  /** Called after agent.welcome; send the snapshot from here (before the queue is flushed). */
  onWelcome: (w: WelcomeBody) => void;
  /** Called on live device-directory broadcasts (`agent.devices.update`). */
  onDevicesUpdate?: (u: AgentDevicesUpdateBody) => void;
  onMessage: (env: Envelope) => void;
  onState?: (state: ConnState, transport: TransportName, detail?: string) => void;
  /** Called once when the connection gives up for good (4001/4002/4003). */
  onFatal?: (code: number, reason: string) => void;
  /** Seals outbound bodies and unseals inbound bodies (protocol v2). */
  sealer?: {
    transform(t: string, d: unknown, opts?: { id?: string }): Promise<unknown>;
    /** Unseals sealed content fields on inbound envelopes (`user.message`, `prompt.answer`). */
    unsealInbound?: (t: string, d: unknown, opts?: { id?: string }) => unknown;
    /** Updates the peer device directory from `agent.welcome` or `agent.devices.update`. */
    updateDevices?: (raw: unknown, opts?: { trustFirstUse?: boolean }) => void;
    /** Reloads device pins from disk and re-evaluates the advertised directory. */
    reloadPins?: () => void;
    /** Current sealing/pinning issues refusing outbound/inbound sealing. */
    issues?: () => string[];
    /** True when persisting first-use pins failed and sealing is refused fail-closed. */
    pinPersistenceFailed?: () => boolean;
    /** Currently trusted pinned enc1 devices in the directory. */
    devices?: () => Array<{ deviceId?: unknown; pubkey?: unknown }>;
    /** Pinned device keys currently configured on this machine. */
    pins?: () => Array<{ deviceId?: unknown; pubkey?: unknown }>;
    /** Non-null only when there is a pinned, single, enc1 peer to seal for: the condition for a safe retry. */
    target?: () => unknown;
    /**
     * True when sealing is selected for this machine but the directory has not announced the peer yet: the
     * only state in which waiting for the welcome changes the outcome. Never true for a keyless v1 pairing.
     */
    awaitDirectory?: () => boolean;
  };
  onLog?: (msg: string) => void;
  /**
   * How long a queued send may wait for the directory to settle before it fails visibly instead of leaving
   * in clear. Bounded on purpose: a queue that waits forever is the same defect with another face.
   */
  directoryWaitMs?: number;
  /** Sealing was selected and failed: the send was aborted so no plaintext escapes. Must reach the user. */
  onSealFailure?: (message: string) => void;
  /** Identify this agent to the long-poll endpoints. */
  agentId: string;
  instance: string;
  maxQueueMessages?: number;
  maxQueueBytes?: number;
  wsFailuresBeforeLongPoll?: number;
  wsRetryMs?: number;
  stabilityWindowMs?: number;
  backoff?: (attempt: number) => number;
  transportFactory?: (name: TransportName, handlers: TransportHandlers) => Transport;
}

const WS_KEEPALIVE_WATCHDOG_MS = 60_000;
const WS_BACKPRESSURE_LIMIT_BYTES = 1_000_000;
const WS_CRITICAL_BACKPRESSURE_LIMIT_BYTES = 4 * MAX_FRAME_BYTES;
const WS_CLOSE_TERMINATE_FALLBACK_MS = 500;

const LONG_POLL_OUTBOX_MAX_MESSAGES = 500;
const LONG_POLL_OUTBOX_MAX_BYTES = 2 * 1024 * 1024;
const LONG_POLL_BATCH_SIZE = 50;
const LONG_POLL_BATCH_BYTES = 750 * 1024;
const LONG_POLL_TIMEOUT_MS = 25_000;
const LONG_POLL_HTTP_TIMEOUT_MS = 35_000;
const LONG_POLL_SEND_TIMEOUT_MS = 20_000;
const LONG_POLL_FAST_POLL_THRESHOLD_MS = 500;
const LONG_POLL_FAST_POLL_BASE_BACKOFF_MS = 100;
const LONG_POLL_FAST_POLL_MAX_BACKOFF_MS = 5_000;

const DEFAULT_STABILITY_WINDOW_MS = 5_000;
/**
 * How long a queued send waits for the device directory before failing visibly. Generous by design: the v1
 * welcome arrives immediately after `agent.hello`, so this only fires when it never arrives at all.
 */
const DEFAULT_DIRECTORY_WAIT_MS = 3_000;
const DEFAULT_MAX_QUEUE_MESSAGES = 500;
const DEFAULT_MAX_QUEUE_BYTES = 2 * 1024 * 1024;
const DEFAULT_WS_FAILURES_BEFORE_LONG_POLL = 3;
const DEFAULT_WS_RETRY_MS = 15_000;
const MAX_WS_RETRY_MS = 600_000;
const WS_RETRY_BUSY_DEFER_MS = 250;
const SERVICE_RESTART_MIN_DELAY_MS = 250;
const SERVICE_RESTART_JITTER_RANGE_MS = 1_251;

const DIRECT_LIFECYCLE_TYPES = new Set([
  "agent.closed",
  "agent.hello",
  "agent.status",
  "prompt.ack",
  "user.message.ack",
]);

function isDirectFrameAllowedWhenFailClosed(t: string, d: unknown): boolean {
  if (DIRECT_LIFECYCLE_TYPES.has(t)) return true;
  if (t === "agent.control.result" || t === "agent.history.earlier.result") {
    if (d && typeof d === "object" && !Array.isArray(d)) {
      const rec = d as { ok?: unknown; error?: unknown };
      if (rec.ok === false) return true;
      if (typeof rec.error === "string" && rec.error.trim().length > 0) return true;
    }
  }
  return false;
}

function frameByteLength(payload: string): number {
  return payload.length * 3 <= MAX_FRAME_BYTES ? payload.length : Buffer.byteLength(payload, "utf8");
}

function sleepUnref(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    t.unref?.();
    function done() {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

export class WsTransport implements Transport {
  readonly name = "ws" as const;
  private ws: WebSocket | null = null;
  private opened = false;
  private closed = false;
  /** The relay pings every 25 s; client pings only after 40 s of silence, watchdog terminates at 60 s. */
  private keepalive = new WsKeepalive(WS_KEEPALIVE_WATCHDOG_MS);

  constructor(private url: string, private token: string, private h: TransportHandlers) {}

  start(): void {
    void this.connect();
  }

  private async connect(): Promise<void> {
    let ws: WebSocket | null;
    try {
      ws = await createRelayWebSocket(this.url, this.token, {
        keepalive: this.keepalive,
        isCancelled: () => this.closed,
        isStale: (sock) => this.ws !== sock,
      });
    } catch (e) {
      if (this.closed) return;
      this.h.onClose({ code: 1006, reason: errMsg(e), opened: false, unsent: [] });
      return;
    }
    if (!ws) return;
    this.ws = ws;
    ws.on("open", () => {
      if (this.closed || this.ws !== ws) {
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
        return;
      }
      this.opened = true;
      // RP must never keep Pi alive: an open socket alone does not hold the event loop
      (ws as any)._socket?.unref?.();
      this.h.onOpen();
    });
    ws.on("message", (data) => {
      const env = parseEnvelope(data.toString("utf8"));
      if (env) this.h.onMessage(env);
    });
    ws.on("error", () => {
      /* 'close' always follows */
    });
    ws.on("close", (code, reason) => {
      this.keepalive.stop();
      if (this.closed && !this.opened) return;
      this.closed = true;
      this.h.onClose({ code, reason: reason.toString("utf8"), opened: this.opened, unsent: [] });
    });
    ws.on("unexpected-response", (_req, res) => {
      // HTTP-level rejection of the upgrade. Without aborting here `ws` would wait forever.
      res.resume();
      if (res.statusCode === 401 || res.statusCode === 403) {
        this.closed = true;
        this.h.onClose({ code: CLOSE.INVALID_TOKEN, reason: `http ${res.statusCode}`, opened: false, unsent: [] });
      }
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
    });
  }

  send(env: Envelope, preSerialized?: string): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    // backpressure: drop non-critical frames when the socket buffer is saturated, and cap critical frames at 4x MAX_FRAME_BYTES
    if (this.ws.bufferedAmount > WS_CRITICAL_BACKPRESSURE_LIMIT_BYTES) return false;
    if (this.ws.bufferedAmount > WS_BACKPRESSURE_LIMIT_BYTES && !CRITICAL_TYPES.has(env.t)) return false;
    try {
      const payload = preSerialized ?? JSON.stringify(env);
      if (frameByteLength(payload) > MAX_FRAME_BYTES) return false;
      this.ws.send(payload);
      this.keepalive.markActivity();
      return true;
    } catch {
      return false;
    }
  }

  close(): void {
    this.closed = true;
    this.keepalive.stop();
    const ws = this.ws;
    if (!ws) return;
    if (ws.readyState === WebSocket.CLOSED) return;
    if (ws.readyState === WebSocket.CONNECTING) {
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
      return;
    }
    const fallback = setTimeout(() => {
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
    }, WS_CLOSE_TERMINATE_FALLBACK_MS);
    fallback.unref?.();
    ws.once("close", () => clearTimeout(fallback));
    try {
      ws.close(1000);
    } catch {
      clearTimeout(fallback);
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
    }
  }
}

interface OutboxItem {
  env: Envelope;
  payload: string;
  bytes: number;
}

export class LongPollTransport implements Transport {
  readonly name = "longpoll" as const;
  private closed = false;
  private outbox: OutboxItem[] = [];
  private outboxBytes = 0;
  private inFlight: OutboxItem[] = [];
  private flushing = false;
  private flushScheduled = false;
  private ac = new AbortController();

  constructor(
    private base: string,
    private token: string,
    private ids: { agentId: string; instance: string },
    private h: TransportHandlers,
    private onLog?: (msg: string) => void,
  ) {}

  private headers() {
    return {
      authorization: `Bearer ${this.token}`,
      "x-rp-agent-id": this.ids.agentId,
      "x-rp-instance": this.ids.instance,
    };
  }

  start(): void {
    queueMicrotask(() => {
      if (this.closed) return;
      this.h.onOpen();
      void this.flush().then(() => {
        if (!this.closed) void this.pollLoop();
      });
    });
  }

  drainUnsent(): Envelope[] {
    this.outboxBytes = 0;
    return [...this.inFlight.splice(0), ...this.outbox.splice(0)].map((item) => item.env);
  }

  isSending(): boolean {
    return this.flushing;
  }

  private fail(res: { status: number; json?: any } | null, err?: unknown): boolean {
    if (this.closed) return true;
    this.closed = true;
    this.ac.abort();
    let code = 1006;
    if (res?.status === 401 || res?.status === 403) code = CLOSE.INVALID_TOKEN;
    else if (res?.status === 426) code = CLOSE.INCOMPATIBLE;
    else if (res?.status === 409) code = CLOSE.REPLACED;
    else if (res?.status === 410) {
      code = typeof res.json?.closeCode === "number" ? res.json.closeCode : CLOSE.REPLACED;
    }
    const unsent = this.drainUnsent();
    const reason = err ? errMsg(err) : res ? `http ${res.status}` : "unknown error";
    this.h.onClose({ code, reason, opened: true, unsent });
    return true;
  }

  private async pollLoop(): Promise<void> {
    let fastEmptyPolls = 0;
    while (!this.closed) {
      const t0 = Date.now();
      try {
        const res = await httpRequest(this.base + "/v1/agent/poll", {
          method: "POST",
          headers: this.headers(),
          body: {
            agentId: this.ids.agentId,
            instance: this.ids.instance,
            timeout: LONG_POLL_TIMEOUT_MS,
          },
          timeoutMs: LONG_POLL_HTTP_TIMEOUT_MS,
          signal: this.ac.signal,
        });
        if (this.closed) return;
        if (res.status < 200 || res.status >= 300) {
          this.fail(res);
          return;
        }
        if (res.body.length > 0 && res.json === undefined) {
          this.fail(res, new Error("non-JSON response on long-poll"));
          return;
        }
        const list = Array.isArray(res.json) ? res.json : Array.isArray(res.json?.messages) ? res.json.messages : [];
        for (const m of list) {
          const env = parseEnvelope(m);
          if (env) this.h.onMessage(env);
        }
        if (list.length === 0 && Date.now() - t0 < LONG_POLL_FAST_POLL_THRESHOLD_MS) {
          fastEmptyPolls++;
          const waitMs = Math.min(
            LONG_POLL_FAST_POLL_MAX_BACKOFF_MS,
            LONG_POLL_FAST_POLL_BASE_BACKOFF_MS * 2 ** Math.min(fastEmptyPolls - 1, 6),
          );
          await sleepUnref(waitMs, this.ac.signal);
        } else {
          fastEmptyPolls = 0;
        }
      } catch (e) {
        this.fail(null, e);
        return;
      }
    }
  }

  send(env: Envelope, preSerialized?: string): boolean {
    if (this.closed) return false;
    const payload = preSerialized ?? JSON.stringify(env);
    const bytes = frameByteLength(payload);
    if (bytes > MAX_FRAME_BYTES) return false;
    if (this.outbox.length >= LONG_POLL_OUTBOX_MAX_MESSAGES || this.outboxBytes + bytes > LONG_POLL_OUTBOX_MAX_BYTES) {
      return false;
    }
    this.outbox.push({ env, payload, bytes });
    this.outboxBytes += bytes;
    if (!this.flushScheduled && !this.flushing) {
      this.flushScheduled = true;
      setImmediate(() => {
        this.flushScheduled = false;
        void this.flush();
      });
    }
    return true;
  }

  private async flush(): Promise<void> {
    if (this.flushing || this.closed) return;
    this.flushing = true;
    try {
      while (this.outbox.length && !this.closed) {
        const batch: OutboxItem[] = [];
        let batchBytes = 2; // []
        while (this.outbox.length && batch.length < LONG_POLL_BATCH_SIZE) {
          const next = this.outbox[0]!;
          const extra = next.bytes + (batch.length > 0 ? 1 : 0);
          if (batch.length > 0 && batchBytes + extra > LONG_POLL_BATCH_BYTES) break;
          this.outbox.shift();
          this.outboxBytes = Math.max(0, this.outboxBytes - next.bytes);
          batch.push(next);
          batchBytes += extra;
        }
        this.inFlight = [...batch];
        try {
          const res = await httpRequest(this.base + "/v1/agent/send", {
            method: "POST",
            headers: { ...this.headers(), "content-type": "application/json" },
            body: `[${batch.map((item) => item.payload).join(",")}]`,
            timeoutMs: LONG_POLL_SEND_TIMEOUT_MS,
            signal: this.ac.signal,
          });
          if (res.status < 200 || res.status >= 300) {
            if (!this.closed) {
              const restored = this.inFlight.splice(0);
              for (const item of restored) this.outboxBytes += item.bytes;
              this.outbox.unshift(...restored);
              this.fail(res);
            }
            return;
          }
          if (typeof res.json?.rejected === "number" && res.json.rejected > 0) {
            this.inFlight = [];
            const msg = `long-poll send rejected ${res.json.rejected} message(s)`;
            this.onLog?.(msg);
            if (!this.closed) this.fail(null, new Error(msg));
            return;
          }
          this.inFlight = [];
        } catch (e) {
          if (!this.closed) {
            const restored = this.inFlight.splice(0);
            for (const item of restored) this.outboxBytes += item.bytes;
            this.outbox.unshift(...restored);
            this.fail(null, e);
          }
          return;
        }
      }
    } finally {
      this.inFlight = [];
      this.flushing = false;
    }
  }

  close(): void {
    this.closed = true;
    this.ac.abort();
  }
}

interface Queued {
  env: Envelope;
  payload: string;
  critical: boolean;
  bytes: number;
  /**
   * A body still awaiting sealing. Pre-welcome sends keep their RAW body here and are sealed when the queue
   * is flushed, because the directory that decides sealing is populated by the welcome. `payload` is only a
   * size estimate until then.
   */
  pending?: { t: string; d: unknown; opts: { id?: string; re?: string } };
}

export class Connection {
  state: ConnState = "idle";
  transportName: TransportName = "ws";
  /** Set when events were dropped from the queue; the next snapshot covers it. */
  needsSnapshot = false;

  private t: Transport | null = null;
  private welcomed = false;
  private stopped = false;
  private attempt = 0;
  private wsFailures = 0;
  private wsRetryFailures = 0;
  private consecutiveServiceRestarts = 0;
  private forceLongPoll = false;
  private wsRetryTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stabilityTimer: NodeJS.Timeout | null = null;
  private probingWs = false;
  private connectedWaiters: Array<(ok: boolean) => void> = [];
  private queue: Queued[] = [];
  private queueBytes = 0;
  private readonly maxMsgs: number;
  private readonly maxBytes: number;

  constructor(private o: ConnectionOptions) {
    this.maxMsgs = o.maxQueueMessages ?? DEFAULT_MAX_QUEUE_MESSAGES;
    this.maxBytes = o.maxQueueBytes ?? DEFAULT_MAX_QUEUE_BYTES;
  }

  get connected(): boolean {
    return this.state === "connected" && this.welcomed;
  }
  get queued(): number {
    return this.queue.length;
  }

  start(): void {
    if (this.stopped) return;
    this.open();
  }

  /** Reopen the transport immediately so updated `agent.hello` metadata is registered cleanly. */
  reconnectNow(): void {
    if (this.stopped) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.clearStabilityTimer();
    const prev = this.t;
    this.t = null;
    this.welcomed = false;
    prev?.close();
    this.open();
  }

  /** Resolves true as soon as the relay has welcomed us, false after `ms` (or when stopped). */
  whenConnected(ms: number): Promise<boolean> {
    if (this.connected) return Promise.resolve(true);
    if (this.stopped || ms <= 0) return Promise.resolve(false);
    return new Promise((resolve) => {
      const t = setTimeout(() => done(false), ms);
      t.unref?.();
      const done = (ok: boolean) => {
        clearTimeout(t);
        const i = this.connectedWaiters.indexOf(done);
        if (i >= 0) this.connectedWaiters.splice(i, 1);
        resolve(ok);
      };
      this.connectedWaiters.push(done);
    });
  }

  stop(): void {
    this.stopped = true;
    this.setState("stopped");
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.wsRetryTimer) clearTimeout(this.wsRetryTimer);
    this.clearStabilityTimer();
    this.suspendDirectoryWait();
    this.reconnectTimer = this.wsRetryTimer = null;
    this.queue = [];
    this.queueBytes = 0;
    this.t?.close();
    this.t = null;
    for (const w of this.connectedWaiters.splice(0)) w(false);
  }

  private clearStabilityTimer(): void {
    if (this.stabilityTimer) {
      clearTimeout(this.stabilityTimer);
      this.stabilityTimer = null;
    }
  }

  private log(m: string) {
    this.o.onLog?.(m);
  }

  private setState(s: ConnState, detail?: string) {
    this.state = s;
    this.o.onState?.(s, this.transportName, detail);
  }

  private makeTransport(name: TransportName, h: TransportHandlers): Transport {
    if (this.o.transportFactory) return this.o.transportFactory(name, h);
    if (name === "ws") return new WsTransport(toWsUrl(this.o.relayUrl, "/ws/agent"), this.o.token, h);
    return new LongPollTransport(
      toHttpUrl(this.o.relayUrl, ""),
      this.o.token,
      { agentId: this.o.agentId, instance: this.o.instance },
      h,
      (m) => this.log(m),
    );
  }

  private open(): void {
    if (this.stopped) return;
    const name: TransportName = this.forceLongPoll ? "longpoll" : "ws";
    this.transportName = name;
    this.welcomed = false;
    this.setState("connecting");
    const probe = this.probingWs;
    const handlers: TransportHandlers = {
      onOpen: () => {
        if (this.t !== t) return;
        this.sendHello();
        // A welcome is now expectable: if sends are queued waiting for the directory, their bound starts here,
        // not when they were queued offline.
        if (this.o.sealer?.awaitDirectory?.() && this.queue.some((item) => item.pending)) this.armDirectoryWait();
      },
      onMessage: (env) => {
        if (this.t !== t) return;
        this.handle(env);
      },
      onClose: (info) => {
        if (this.t !== t) return;
        this.t = null;
        const wasWelcomed = this.welcomed;
        this.welcomed = false;
        // Offline: no welcome can arrive, so the bound must not keep running out on queued sends.
        this.suspendDirectoryWait();
        this.onTransportClosed(info, probe, wasWelcomed);
      },
    };
    const t = this.makeTransport(name, handlers);
    this.t = t;
    t.start();
  }

  private sendHello(): void {
    const env = envelope("agent.hello", this.o.makeHello(), { id: newId() });
    this.t?.send(env, JSON.stringify(env));
  }

  private handle(env: Envelope): void {
    if (env.t === "agent.welcome") {
      this.welcomed = true;
      this.probingWs = false;
      this.clearStabilityTimer();
      const stabilityMs = this.o.stabilityWindowMs ?? DEFAULT_STABILITY_WINDOW_MS;
      const welcomedTransport = this.transportName;
      if (stabilityMs <= 0) {
        this.attempt = 0;
        this.consecutiveServiceRestarts = 0;
        if (welcomedTransport === "ws") {
          this.wsFailures = 0;
          this.wsRetryFailures = 0;
        }
      } else {
        this.stabilityTimer = setTimeout(() => {
          this.stabilityTimer = null;
          if (!this.stopped && this.welcomed) {
            this.attempt = 0;
            this.consecutiveServiceRestarts = 0;
            if (this.transportName === "ws") {
              this.wsFailures = 0;
              this.wsRetryFailures = 0;
            }
          }
        }, stabilityMs);
        this.stabilityTimer.unref?.();
      }
      this.setState("connected");
      if (this.transportName === "longpoll") this.scheduleWsRetry();
      this.inWelcome = true;
      try {
        this.o.onWelcome(env.d as WelcomeBody);
      } finally {
        this.inWelcome = false;
      }
      // S30 / R4-002: re-arm AFTER the directory has been recomputed, and only when there is a pinned,
      // single, enc1 peer to seal for. Clearing the latch before that let a hostile relay answer a pin
      // mismatch with a keyless welcome, empty the issue list and silently restore clear-text sending.
      const targetSig = this.currentTargetSig();
      if (this.sealFailure && targetSig !== null && targetSig !== this.sealFailureTargetSig) {
        this.sealFailure = null;
        this.sealFailureTargetSig = null;
        this.directSealFailureNotifiedReason = null;
        this.o.onLog?.("e2e: a pinned enc1 peer is available again, re-arming the sealing latch");
      }
      this.flush();
      for (const w of this.connectedWaiters.splice(0)) w(true);
      return;
    }
    if (env.t === "agent.devices.update") {
      const body = (env.d ?? {}) as AgentDevicesUpdateBody;
      if (this.o.onDevicesUpdate) {
        this.o.onDevicesUpdate(body);
      } else {
        this.o.sealer?.updateDevices?.(body.devices, { trustFirstUse: true });
      }
      const targetSig = this.currentTargetSig();
      if (this.sealFailure && targetSig !== null && targetSig !== this.sealFailureTargetSig) {
        this.sealFailure = null;
        this.sealFailureTargetSig = null;
        this.directSealFailureNotifiedReason = null;
        this.o.onLog?.("e2e: a pinned enc1 peer is available again, re-arming the sealing latch");
      }
      if (!this.o.sealer?.awaitDirectory?.()) {
        this.clearDirectoryTimer();
        this.directoryDeadline = null;
      }
      if (this.queue.some((item) => item.pending)) {
        this.flush();
      }
      return;
    }
    if (env.t === "user.message" || env.t === "prompt.answer") {
      const unsealed = this.unsealInboundEnvelope(env);
      if (!unsealed) return;
      this.o.onMessage(unsealed);
      return;
    }
    if (env.t === "agent.control") {
      const d = (env.d ?? {}) as { reqId?: unknown; action?: unknown; deviceId?: unknown };
      const senderDeviceId = typeof d.deviceId === "string" && d.deviceId ? d.deviceId : undefined;
      const blockedReason = this.checkInboundControlAllowed(senderDeviceId);
      if (blockedReason) {
        const reqId = typeof d.reqId === "string" ? d.reqId : "";
        const action = typeof d.action === "string" ? d.action : "unknown";
        this.log(`e2e: rejecting inbound agent.control (${action}): ${blockedReason}`);
        this.o.onSealFailure?.(`RP: se rechazó agent.control entrante (${blockedReason})`);
        if (reqId) {
          this.sendDirect("agent.control.result", {
            reqId,
            agentId: this.o.agentId,
            ok: false,
            action,
            error: `E2E sealing blocked: ${blockedReason}`,
          });
        }
        return;
      }
    }
    if (env.t === "agent.history.earlier") {
      const d = (env.d ?? {}) as { reqId?: unknown; deviceId?: unknown };
      const senderDeviceId = typeof d.deviceId === "string" && d.deviceId ? d.deviceId : undefined;
      const blockedReason = this.checkInboundControlAllowed(senderDeviceId);
      if (blockedReason) {
        const reqId = typeof d.reqId === "string" ? d.reqId : "";
        this.log(`e2e: rejecting inbound agent.history.earlier: ${blockedReason}`);
        this.o.onSealFailure?.(`RP: se rechazó agent.history.earlier entrante (${blockedReason})`);
        if (reqId) {
          this.sendDirect("agent.history.earlier.result", {
            reqId,
            entries: [],
            hasMore: false,
            error: "device_not_trusted",
          });
        }
        return;
      }
    }
    this.o.onMessage(env);
  }

  private currentTargetSig(): string | null {
    const sealer = this.o.sealer;
    if (!sealer) return null;
    if (typeof sealer.devices === "function") {
      const devices = sealer.devices();
      if (!Array.isArray(devices) || devices.length === 0) return null;
      const sigs = devices
        .filter(
          (d): d is { deviceId: string; pubkey: string } =>
            Boolean(d) && typeof d.deviceId === "string" && typeof d.pubkey === "string",
        )
        .map((d) => `${d.deviceId}:${d.pubkey}`)
        .sort();
      return sigs.length > 0 ? sigs.join("|") : null;
    }
    if ((sealer.issues?.().length ?? 0) > 0) return null;
    const t = sealer.target?.() as { deviceId?: unknown; pubkey?: unknown } | null | undefined;
    if (!t || typeof t.deviceId !== "string" || typeof t.pubkey !== "string") return null;
    return `${t.deviceId}:${t.pubkey}`;
  }

  checkInboundControlAllowed(senderDeviceId?: string): string | null {
    const sealer = this.o.sealer;
    if (!sealer) return null;
    this.tryRecoverSealFailure();
    const evalBlocked = (): string | null => {
      if (this.sealFailure) return this.sealFailure;
      const issues = sealer.issues?.() ?? [];
      const trusted = typeof sealer.devices === "function" ? sealer.devices() : [];
      const pins = typeof sealer.pins === "function" ? sealer.pins() : [];
      if (issues.length > 0 && trusted.length === 0) return issues.join("; ");
      if (sealer.awaitDirectory?.()) return "device directory has not settled yet";
      if (pins.length > 0) {
        if (!senderDeviceId) {
          return issues.length > 0 ? issues.join("; ") : "missing deviceId on agent.control while E2E is pinned";
        }
        if (!trusted.some((d) => d.deviceId === senderDeviceId)) {
          return `untrusted or unpinned device ${senderDeviceId}`;
        }
      }
      return null;
    };
    const blocked = evalBlocked();
    if (!blocked) return null;
    if (
      !this.sealFailure &&
      (sealer.issues?.().length ?? 0) > 0 &&
      this.tryRecoverSealFailure({ reloadOnIssues: true })
    ) {
      return evalBlocked();
    }
    return blocked;
  }

  /**
   * Attempts to recover from a latched sealing failure or pin mismatch by reloading device pins from disk
   * (e.g. after `/rp device re-pair <deviceId>` updates `machine.key` without triggering a relay broadcast).
   * Performs zero disk I/O on the healthy hot path (including S3 per-device isolation when a trusted peer
   * remains active) and stays strictly fail-closed unless the trusted target signature actually changes.
   */
  tryRecoverSealFailure(opts?: { reloadOnIssues?: boolean }): boolean {
    const sealer = this.o.sealer;
    if (!sealer) return false;
    const hasIssues = (sealer.issues?.().length ?? 0) > 0;
    const targetSigNow = this.currentTargetSig();
    if (this.sealFailure !== null && targetSigNow !== null && targetSigNow !== this.sealFailureTargetSig) {
      this.sealFailure = null;
      this.sealFailureTargetSig = null;
      this.directSealFailureNotifiedReason = null;
      this.log("e2e: a pinned enc1 peer is available again, re-arming the sealing latch");
      return true;
    }
    if (!hasIssues) return false;
    if (this.sealFailure === null && targetSigNow !== null && !opts?.reloadOnIssues) {
      return false;
    }
    if (!sealer.reloadPins) return false;
    try {
      sealer.reloadPins();
    } catch (err) {
      this.log(`e2e: failed to reload device pins from disk (${errMsg(err)})`);
      return false;
    }
    const targetSig = this.currentTargetSig();
    if (this.sealFailure !== null) {
      if (targetSig !== null && targetSig !== this.sealFailureTargetSig) {
        this.sealFailure = null;
        this.sealFailureTargetSig = null;
        this.directSealFailureNotifiedReason = null;
        this.log("e2e: reloaded device pins; a pinned enc1 peer is available again, re-arming the sealing latch");
        return true;
      }
      return false;
    }
    return targetSig !== null && targetSig !== targetSigNow;
  }

  private unsealInboundEnvelope(env: Envelope): Envelope | null {
    const sealer = this.o.sealer;
    const unseal = sealer?.unsealInbound;
    if (unseal) {
      this.tryRecoverSealFailure();
      try {
        const body = unseal(env.t, env.d, { id: env.id });
        return body === env.d ? env : { ...env, d: body };
      } catch (err) {
        if (
          !this.sealFailure &&
          (sealer.issues?.().length ?? 0) > 0 &&
          this.tryRecoverSealFailure({ reloadOnIssues: true })
        ) {
          try {
            const body = unseal(env.t, env.d, { id: env.id });
            return body === env.d ? env : { ...env, d: body };
          } catch (retryErr) {
            this.handleInboundUnsealFailure(env, errMsg(retryErr));
            return null;
          }
        }
        this.handleInboundUnsealFailure(env, errMsg(err));
        return null;
      }
    }
    const d = env.d as Record<string, unknown> | null | undefined;
    const sealedInbound =
      (env.t === "user.message" && isSealed(d?.text)) ||
      (env.t === "prompt.answer" && (hasSealed(d?.answer) || isSealed(d?.text)));
    if (sealedInbound) {
      this.handleInboundUnsealFailure(env, "no E2E sealer configured");
      return null;
    }
    return env;
  }

  private handleInboundUnsealFailure(env: Envelope, reason: string): void {
    this.log(`e2e: failed to unseal inbound ${env.t}: ${reason}`);
    this.o.onSealFailure?.(`RP: no se pudo descifrar ${env.t} entrante (${reason})`);
    if (env.t === "user.message") {
      const clientMsgId =
        typeof (env.d as { clientMsgId?: unknown } | null)?.clientMsgId === "string"
          ? (env.d as { clientMsgId: string }).clientMsgId
          : "";
      if (clientMsgId) {
        // Send protocol-valid rejection ack directly so the mobile client fails fast with a clear reason.
        this.sendEnvelope("user.message.ack", {
          clientMsgId,
          disposition: "rejected",
          error: "e2e_unseal_failed",
        });
      }
    } else if (env.t === "prompt.answer") {
      const body = env.d as { promptId?: unknown; deviceId?: unknown } | null;
      const rawPromptId = body?.promptId;
      const promptId = typeof rawPromptId === "string" && rawPromptId.trim().length > 0 ? rawPromptId : "";
      if (promptId) {
        const trusted = typeof this.o.sealer?.devices === "function" ? this.o.sealer.devices() : [];
        const senderDeviceId = typeof body?.deviceId === "string" && body.deviceId.trim().length > 0 ? body.deviceId : "";
        if (this.o.sealer && trusted.length > 0 && !trusted.some((d) => d.deviceId === senderDeviceId)) {
          this.log(
            `e2e: dropping untrusted prompt.answer for ${promptId} from ${senderDeviceId || "unknown"} without closing prompt`,
          );
          return;
        }
        // Send protocol-valid rejection ack directly so relay/mobile do not leave the prompt stranded.
        this.sendEnvelope("prompt.ack", {
          promptId,
          accepted: false,
        });
      }
    }
  }

  private rescueUnsent(unsent: Envelope[]): void {
    for (let i = unsent.length - 1; i >= 0; i--) {
      const e = unsent[i]!;
      if (CRITICAL_TYPES.has(e.t) && e.t !== "agent.hello") this.enqueue(e, true, true);
    }
  }

  private onTransportClosed(info: { code: number; reason: string; opened: boolean; unsent: Envelope[] }, probe: boolean, wasWelcomed = false): void {
    this.clearStabilityTimer();
    // keep critical messages that never made it out (in original FIFO order)
    this.rescueUnsent(info.unsent);
    if (this.stopped) return;
    const { code } = info;
    const isArchivedClose = code === 1000 && info.reason === "agent archived";
    if (isFatalCloseCode(code) || isArchivedClose) {
      this.stopped = true;
      if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
      if (this.wsRetryTimer) clearTimeout(this.wsRetryTimer);
      this.suspendDirectoryWait();
      this.reconnectTimer = this.wsRetryTimer = null;
      this.queue = [];
      this.queueBytes = 0;
      for (const w of this.connectedWaiters.splice(0)) w(false);
      this.setState("stopped", `${code} ${info.reason}`);
      this.o.onFatal?.(code, info.reason);
      return;
    }
    this.log(`transport ${this.transportName} closed: ${code} ${info.reason}`);
    if (this.transportName === "ws") {
      if (!info.opened || !wasWelcomed) this.wsFailures++;
      if (probe) {
        // WS probe from long-poll failed: go back to long-poll with exponential backoff
        this.wsRetryFailures++;
        this.probingWs = false;
        this.forceLongPoll = true;
        this.scheduleWsRetry();
      } else if (this.wsFailures >= (this.o.wsFailuresBeforeLongPoll ?? DEFAULT_WS_FAILURES_BEFORE_LONG_POLL)) {
        this.forceLongPoll = true;
        this.log("falling back to long-poll transport");
        this.scheduleWsRetry();
      }
    } else {
      // Long-poll failed or closed: clear pending WS retry timer and let next reconnect cycle retry WebSocket
      if (this.wsRetryTimer) {
        clearTimeout(this.wsRetryTimer);
        this.wsRetryTimer = null;
      }
      this.forceLongPoll = false;
      this.probingWs = false;
    }
    this.setState("connecting", "reconnecting");
    let delay: number;
    if (code === CLOSE.SERVICE_RESTART) {
      this.consecutiveServiceRestarts++;
      if (this.consecutiveServiceRestarts === 1) {
        delay = SERVICE_RESTART_MIN_DELAY_MS + Math.floor(Math.random() * SERVICE_RESTART_JITTER_RANGE_MS);
      } else {
        delay = (this.o.backoff ?? backoffDelay)(this.attempt++);
      }
    } else {
      this.consecutiveServiceRestarts = 0;
      delay = (this.o.backoff ?? backoffDelay)(this.attempt++);
    }
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.open(), delay);
    this.reconnectTimer.unref?.();
  }

  private nextWsRetryDelayMs(): number {
    const base = this.o.wsRetryMs ?? DEFAULT_WS_RETRY_MS;
    const cap = Math.max(base, MAX_WS_RETRY_MS);
    return Math.min(cap, base * 2 ** Math.min(this.wsRetryFailures, 10));
  }

  /** While on long-poll, retry WebSocket with exponential backoff (base -> 2x -> ... -> 10 min cap). */
  private scheduleWsRetry(delayMs = this.nextWsRetryDelayMs()): void {
    if (this.wsRetryTimer) return;
    this.wsRetryTimer = setTimeout(() => {
      this.wsRetryTimer = null;
      if (this.stopped || this.transportName !== "longpoll") return;
      if (this.t?.isSending?.()) {
        this.scheduleWsRetry(WS_RETRY_BUSY_DEFER_MS);
        return;
      }
      this.forceLongPoll = false;
      this.probingWs = true;
      if (this.t?.drainUnsent) this.rescueUnsent(this.t.drainUnsent());
      this.t?.close();
      this.t = null;
      this.welcomed = false;
      this.open();
    }, delayMs);
    this.wsRetryTimer.unref?.();
  }

  /** Drop queued non-critical `agent.event` envelopes already covered by a snapshot up to `maxSeq`. */
  dropQueuedEventsUpTo(maxSeq: number): void {
    if (maxSeq <= 0) return;
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const q = this.queue[i]!;
      if (q.env.t === "agent.event") {
        const seq = (q.env.d as { seq?: unknown } | undefined)?.seq;
        if (typeof seq === "number" && seq <= maxSeq) {
          this.queue.splice(i, 1);
          this.queueBytes -= q.bytes;
        }
      }
    }
  }

  /** Lowest `seq` among currently queued `agent.event` envelopes, or `null` if none. */
  minQueuedEventSeq(): number | null {
    let min: number | null = null;
    for (const q of this.queue) {
      if (q.env.t === "agent.event") {
        const seq = (q.env.d as { seq?: unknown } | undefined)?.seq;
        if (typeof seq === "number" && (min === null || seq < min)) {
          min = seq;
        }
      }
    }
    return min;
  }

  /** Send now if connected, otherwise queue. Bodies are sealed when the connection can address the directory. */
  send<D>(t: string, d: D, opts: { id?: string; re?: string } = {}): void {
    if (this.stopped) return;
    const sealer = this.o.sealer;
    if (!sealer) {
      this.sendEnvelope(t, d, opts);
      return;
    }
    const mustWait = sealer.awaitDirectory?.() === true;
    const pipelineBusy = this.drainInFlight !== null || this.queue.length > 0 || this.sealPending > 0 || this.inWelcome;
    if (this.connected && !mustWait && !pipelineBusy) {
      const trustedCount = typeof sealer.devices === "function" ? sealer.devices().length : 0;
      // Bypass sealChain allocation on high-frequency unsealed frames when the pipeline is idle and healthy.
      // `prompt.open` and `prompt.resolved` always pass through `sealer.transform` so E2E sealing/stripping runs.
      if (
        t !== "prompt.open" &&
        t !== "prompt.resolved" &&
        !this.sealFailure &&
        ((sealer.issues?.().length ?? 0) === 0 || trustedCount > 0)
      ) {
        this.sendEnvelope(t, d, opts);
        return;
      }
      // Single-hop sealed fast path when pipeline is idle. Any frames arriving while this seal is in flight
      // route into the bounded `this.queue` and flush in FIFO order once `sealPending` returns to 0.
      this.sealPending++;
      this.sealChain = this.sealChain.then(async () => {
        try {
          if (this.stopped) return;
          this.tryRecoverSealFailure(t === "prompt.open" ? { reloadOnIssues: true } : undefined);
          if (this.sealFailure) {
            // S31 / R3-002: every drop is surfaced, not just the first, and not only through onLog.
            this.log(`e2e: not sending ${t}, an earlier sealing failure is latched`);
            this.o.onSealFailure?.(`${this.sealFailure} (${t} también bloqueado)`);
            return;
          }
          let body: unknown = d;
          try {
            body = await sealer.transform(t, d, { id: opts.id });
          } catch (err) {
            // Fail closed: sealing was selected, so this is not the documented clear-text degradation.
            const detail = errMsg(err);
            const message = `RP: no se pudo cifrar ${t}; el envío se canceló para no mandarlo en claro (${detail})`;
            this.sealFailure = message;
            this.sealFailureTargetSig = this.currentTargetSig();
            this.log(`e2e: sealing ${t} failed, send aborted: ${detail}`);
            this.o.onSealFailure?.(message);
            return;
          }
          if (this.stopped) return;
          this.sendEnvelope(t, body, opts, true);
        } catch (err) {
          this.log(`e2e: unexpected sealChain error for ${t}: ${errMsg(err)}`);
        } finally {
          this.sealPending = Math.max(0, this.sealPending - 1);
          if (!this.stopped && this.sealPending === 0 && this.queue.length > 0 && (this.connected || this.o.sealer?.awaitDirectory?.())) {
            this.flush();
          }
        }
      });
      return;
    }
    // Otherwise route through the bounded queue so `sealChain` never grows unbounded past maxQueueMessages/maxQueueBytes
    // and pre-welcome / in-flight sends preserve exact call order.
    const env = envelope(t, d, opts);
    this.enqueue(env, CRITICAL_TYPES.has(t), false, JSON.stringify(env), undefined, { t, d, opts });
    if (mustWait) this.armDirectoryWait();
    if (!this.inWelcome && this.sealPending === 0 && (mustWait || this.connected)) this.flush();
  }

  /** One ordered pipeline for sealed sends and queue drains: sealing order is call order. */
  private sealChain: Promise<void> = Promise.resolve();
  private sealPending = 0;
  private inWelcome = false;
  /** Set on the first sealing failure: nothing silently continues in clear for this session. */
  private sealFailure: string | null = null;
  /** Target signature (`deviceId:pubkey`) active when `sealFailure` latched, preventing false recovery on the same bad key. */
  private sealFailureTargetSig: string | null = null;
  /** Coalesces repeated `onSealFailure` notifications from `sendDirect()` while the same fail-closed reason holds. */
  private directSealFailureNotifiedReason: string | null = null;

  private directFailClosedReason(): string | null {
    const sealer = this.o.sealer;
    if (!sealer) return null;
    if (this.sealFailure) return this.sealFailure;
    if (sealer.pinPersistenceFailed?.()) {
      const issues = sealer.issues?.() ?? [];
      return issues.length > 0 ? issues.join("; ") : "pin persistence failed";
    }
    const issues = sealer.issues?.() ?? [];
    const devices = typeof sealer.devices === "function" ? sealer.devices() : [];
    if (issues.length > 0 && devices.length === 0) {
      return issues.join("; ");
    }
    return null;
  }

  private sendEnvelope<D>(t: string, d: D, opts: { id?: string; re?: string } = {}, front = false): void {
    const env = envelope(t, d, opts);
    const payload = JSON.stringify(env);
    const bytes = frameByteLength(payload);
    if (bytes > MAX_FRAME_BYTES) {
      this.log(`dropping oversized frame ${t} (${bytes} bytes > MAX_FRAME_BYTES ${MAX_FRAME_BYTES})`);
      if (t === "agent.event") this.needsSnapshot = true;
      return;
    }
    const critical = CRITICAL_TYPES.has(t);
    if (this.connected && this.t?.send(env, payload)) return;
    this.enqueue(env, critical, front, payload, bytes);
  }

  /** Send during the onWelcome callback (before the queue is flushed). */
  sendDirect<D>(t: string, d: D): boolean {
    if (!this.t) return false;
    if (!isDirectFrameAllowedWhenFailClosed(t, d)) {
      const blockedReason = this.directFailClosedReason();
      if (blockedReason) {
        this.log(`e2e: blocking direct frame ${t}: ${blockedReason}`);
        if (this.directSealFailureNotifiedReason !== blockedReason) {
          this.directSealFailureNotifiedReason = blockedReason;
          this.o.onSealFailure?.(`RP: se bloqueó ${t} para no enviarlo en claro (${blockedReason})`);
        }
        return false;
      }
      this.directSealFailureNotifiedReason = null;
    }
    const env = envelope(t, d);
    const payload = JSON.stringify(env);
    const bytes = frameByteLength(payload);
    if (bytes > MAX_FRAME_BYTES) {
      this.log(`dropping oversized direct frame ${t} (${bytes} bytes > MAX_FRAME_BYTES ${MAX_FRAME_BYTES})`);
      if (t === "agent.event") this.needsSnapshot = true;
      return false;
    }
    return this.t.send(env, payload);
  }

  private enqueue(env: Envelope, critical: boolean, front: boolean, payload?: string, bytes?: number, pending?: Queued["pending"]): void {
    const serialized = payload ?? JSON.stringify(env);
    const size = bytes ?? frameByteLength(serialized);
    const item: Queued = { env, payload: serialized, critical, bytes: size };
    if (pending) item.pending = pending;
    if (front) this.queue.unshift(item);
    else this.queue.push(item);
    this.queueBytes += size;
    while (this.queue.length > this.maxMsgs || this.queueBytes > this.maxBytes) {
      const i = this.queue.findIndex((q) => !q.critical);
      if (i < 0) break;
      const [dropped] = this.queue.splice(i, 1);
      this.queueBytes -= dropped!.bytes;
      this.needsSnapshot = true;
    }
    while (this.queue.length > this.maxMsgs * 2 || this.queueBytes > this.maxBytes * 2) {
      const [dropped] = this.queue.splice(0, 1);
      if (!dropped) break;
      this.queueBytes -= dropped.bytes;
      this.needsSnapshot = true;
    }
  }

  private drainInFlight: Promise<void> | null = null;
  private drainRunning = false;
  private drainSealFailureNotified = false;
  private directoryDeadline: number | null = null;
  private directoryTimer: NodeJS.Timeout | null = null;

  /** A transport exists, so a welcome or live `agent.devices.update` can still arrive to settle the directory. */
  private awaitingDirectory(): boolean {
    return this.t !== null;
  }

  private clearDirectoryTimer(): void {
    if (this.directoryTimer) {
      clearTimeout(this.directoryTimer);
      this.directoryTimer = null;
    }
  }

  /**
   * Starts the one bounded wait a queued send may spend on a directory that has announced nothing yet. It is
   * anchored to "a directory update can still arrive", never to "a send was queued": an offline prompt must not burn
   * the bound, because the connection it is waiting for may come minutes later.
   */
  private armDirectoryWait(): void {
    if (!this.awaitingDirectory()) return;
    const waitMs = this.o.directoryWaitMs ?? DEFAULT_DIRECTORY_WAIT_MS;
    if (this.directoryDeadline === null) {
      this.directoryDeadline = Date.now() + waitMs;
    }
    if (this.directoryTimer) return;
    const delay = Math.max(1, this.directoryDeadline - Date.now());
    this.directoryTimer = setTimeout(() => {
      this.directoryTimer = null;
      this.flush();
    }, delay);
    this.directoryTimer.unref?.();
  }

  /** Offline suspends the bound instead of spending it: there is no welcome to wait for yet. */
  private suspendDirectoryWait(): void {
    this.clearDirectoryTimer();
    this.directoryDeadline = null;
  }

  /**
   * Starts the drain synchronously (callers and tests observe a welcome's flush without an extra tick). A caller
   * that needs to run after the queue - the sealed fast path - awaits startDrain(), which returns the drain in
   * flight instead of racing it, so a queued send is never overtaken.
   */
  private flush(): void {
    if (this.sealPending > 0) return;
    void this.startDrain();
  }

  private startDrain(): Promise<void> {
    if (this.drainInFlight) return this.drainInFlight;
    this.drainRunning = true;
    const p = this.runDrain();
    // A drain with nothing to await finishes synchronously; keeping its resolved promise would block the next one.
    if (this.drainRunning) this.drainInFlight = p;
    return p;
  }

  /**
   * Drains the queue in call order, sealing each pending body at flush time. A body whose sealing decision
   * needs a directory that has not announced anything yet waits here, bounded by `directoryWaitMs`.
   */
  private async runDrain(): Promise<void> {
    this.drainSealFailureNotified = false;
    try {
      while (this.queue.length) {
        const item = this.queue[0]!;
        const outcome = item.pending ? await this.sealQueued(item) : "ready";
        if (outcome === "defer") return;
        // The queue can be mutated while a transform is pending; never drop a different item than the sealed one.
        if (this.queue[0] !== item) continue;
        this.queue.shift();
        this.queueBytes = Math.max(0, this.queueBytes - item.bytes);
        if (outcome === "drop") continue;
        // A refused hand-off stops the drain: re-queueing the item and continuing would spin forever on the
        // same head while the transport is closed, freezing the event loop instead of failing a test.
        if (!this.transmit(item.env, item.payload, item.critical)) return;
      }
    } finally {
      this.drainSealFailureNotified = false;
      this.drainRunning = false;
      this.drainInFlight = null;
    }
  }

  /** Shared by both sealed paths, so the oversized-frame guard cannot be lost by one of them again. */
  private transmit(env: Envelope, payload: string, critical = CRITICAL_TYPES.has(env.t)): boolean {
    const bytes = frameByteLength(payload);
    if (bytes > MAX_FRAME_BYTES) {
      this.log(`dropping oversized frame ${env.t} (${bytes} bytes > MAX_FRAME_BYTES ${MAX_FRAME_BYTES})`);
      if (env.t === "agent.event") this.needsSnapshot = true;
      return true;
    }
    if (this.connected && this.t?.send(env, payload)) return true;
    this.enqueue(env, critical, true, payload, bytes);
    return false;
  }

  private async sealQueued(item: Queued): Promise<"ready" | "defer" | "drop"> {
    const sealer = this.o.sealer;
    const pending = item.pending!;
    if (!sealer) {
      item.pending = undefined;
      return "ready";
    }
    this.tryRecoverSealFailure(pending.t === "prompt.open" ? { reloadOnIssues: true } : undefined);
    if (this.sealFailure) {
      // R4-001: the latch must not keep a spent deadline alive. A send queued after the bound was reached
      // would otherwise never arm a fresh timer and could sit in the queue mute, which is the same defect
      // the bound exists to prevent. Report the drop (coalesced per drain) and let the next send start its own window.
      this.clearDirectoryTimer();
      this.directoryDeadline = null;
      this.log(`e2e: not sending ${pending.t}, an earlier sealing failure is latched`);
      if (!this.drainSealFailureNotified) {
        this.drainSealFailureNotified = true;
        this.o.onSealFailure?.(`${this.sealFailure} (${pending.t} también bloqueado)`);
      }
      return "drop";
    }
    // Waiting is only worth it while a pin exists and the directory has announced nothing at all: a keyless
    // v1 pairing has nothing to wait for, and an announced-but-unusable peer is settled (it aborts or clears).
    if (sealer.awaitDirectory?.()) {
      const waitMs = this.o.directoryWaitMs ?? DEFAULT_DIRECTORY_WAIT_MS;
      this.armDirectoryWait();
      // No bound running means no welcome can arrive yet (offline): defer, and let the transport opening arm it.
      if (this.directoryDeadline === null) return "defer";
      const left = this.directoryDeadline - Date.now();
      if (left > 0) return "defer";
      // The bound was reached. Never resolve the wait by sending clear, and never go mute.
      this.sealFailure = `RP: el directorio de dispositivos no asentó en ${waitMs} ms; ${this.queue.length} envío(s) no se mandaron para no salir en claro`;
      this.sealFailureTargetSig = this.currentTargetSig();
      this.clearDirectoryTimer();
      this.directoryDeadline = null;
      this.log(`e2e: directory did not settle within ${waitMs} ms, dropping ${this.queue.length} queued send(s)`);
      if (!this.drainSealFailureNotified) {
        this.drainSealFailureNotified = true;
        this.o.onSealFailure?.(this.sealFailure);
      }
      return "drop";
    }
    if (!this.connected) return "defer";
    this.directoryDeadline = null;
    this.clearDirectoryTimer();
    try {
      const body = await sealer.transform(pending.t, pending.d, { id: pending.opts.id });
      item.env = envelope(pending.t, body, pending.opts);
      item.payload = JSON.stringify(item.env);
      item.bytes = frameByteLength(item.payload);
      item.pending = undefined;
      return "ready";
    } catch (err) {
      const detail = errMsg(err);
      const message = `RP: no se pudo cifrar ${pending.t}; el envío se canceló para no mandarlo en claro (${detail})`;
      this.sealFailure = message;
      this.sealFailureTargetSig = this.currentTargetSig();
      this.log(`e2e: sealing ${pending.t} failed, send aborted: ${detail}`);
      if (!this.drainSealFailureNotified) {
        this.drainSealFailureNotified = true;
        this.o.onSealFailure?.(message);
      }
      return "drop";
    }
  }
}
