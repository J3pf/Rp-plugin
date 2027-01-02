// "First answer wins": terminal dialog vs. phone answer (PLAN §8.2).
import { newId, type Answer, type Danger, type PromptCategory, type PromptContext, type PromptKind, type PromptOpen, type PromptOption, type PromptQuestion, type ResolvedBy } from "../../shared/protocol.ts";
import type { Classification, Classifier } from "./classify.ts";
import { GATE_TOOL_SOURCES } from "./gate.ts";
import type { HerdrBlocker } from "../herdr.ts";

export interface DialogOpts {
  signal?: AbortSignal;
  timeout?: number;
}

export type DialogRequest =
  | { kind: "select"; title: string; options: string[]; opts?: DialogOpts; allowFreeText?: boolean }
  | { kind: "confirm"; title: string; message: string; opts?: DialogOpts }
  | { kind: "input"; title: string; placeholder?: string; prefill?: string; opts?: DialogOpts };

/** Request coming from an adapter (custom() dialogs): fully described already. */
export interface AdapterPromptSpec {
  kind: PromptKind;
  title: string;
  message?: string;
  context?: PromptContext<string> | null;
  options?: PromptOption[];
  allowFreeText?: boolean;
  questions?: PromptQuestion[];
  source?: { extension?: string; tool?: string; subagent?: boolean };
  category?: PromptCategory;
  danger?: Danger;
  herdrReported?: boolean;
}

export interface OpenPrompt {
  id: string;
  body: PromptOpen;
  req: DialogRequest | null;
  isAdapter: boolean;
  hasLocalUi: boolean;
  closed: boolean;
  /** A phone answer was already accepted for this prompt. */
  answered: boolean;
  /** Cancelled by relay prompt.cancel or local shutdown (not a phone answer, so no prompt.ack). */
  cancelledBySystem?: boolean;
  remoteAnswer: Promise<Answer>;
  resolveRemote: (a: Answer) => void;
  openedAt: number;
}

export interface BrokerDeps {
  agentId: string;
  send: (t: string, d: unknown) => void;
  hasUI: boolean;
  classifier: Classifier;
  herdr: HerdrBlocker | null;
  redact?: () => boolean;
  onChange?: (openCount: number) => void;
  /** Optional hook fired when the phone resolves a prompt that also had an active local UI dialog. */
  onRemoteWin?: (p: OpenPrompt) => void;
  now?: () => number;
}

export function withSignal<O extends DialogOpts | undefined>(opts: O, extra: AbortSignal): DialogOpts {
  const signal = opts?.signal ? AbortSignal.any([opts.signal, extra]) : extra;
  return { ...(opts ?? {}), signal };
}

export class Broker {
  private prompts = new Map<string, OpenPrompt>();

  constructor(private d: BrokerDeps) {}

  get openCount(): number {
    return this.prompts.size;
  }

  /** Bodies of currently open prompts, for agent.hello.openPrompts. */
  openPrompts(): PromptOpen[] {
    return [...this.prompts.values()].map((p) => p.body);
  }

  /** Whether any prompt originated from an adapter (suppresses the "waiting on terminal" notice for its custom() dialog). */
  hasAdapterPrompt(): boolean {
    for (const p of this.prompts.values()) if (p.isAdapter) return true;
    return false;
  }

  private build(req: DialogRequest): { body: Omit<PromptOpen, "promptId" | "agentId">; cls: Classification } {
    const message = req.kind === "confirm" ? req.message : req.kind === "input" ? req.prefill : undefined;
    const cls = this.d.classifier.classifyDialog(req.kind, req.title, message);
    const redact = !!this.d.redact?.();
    let options: PromptOption[] | undefined;
    if (req.kind === "select") {
      const keepLabels = typeof cls.source?.tool === "string" && GATE_TOOL_SOURCES.has(cls.source.tool);
      options = req.options.map((label, i) => ({
        id: String(i),
        label: redact && !keepLabels ? `[option ${i + 1}]` : label,
      }));
    } else if (req.kind === "confirm") {
      const perm = cls.category === "permission";
      options = [
        { id: "yes", label: perm ? "Permitir" : "Sí" },
        { id: "no", label: perm ? "Denegar" : "No" },
      ];
    }
    const expiresAt = req.opts?.timeout ? (this.d.now ?? Date.now)() + req.opts.timeout : null;
    const rawMsg = cls.message ?? message;
    const title = redact
      ? (cls.tool ? `⚠ ${cls.tool.name}: [redacted]` : "[redacted]")
      : req.title;
    return {
      cls,
      body: {
        kind: req.kind,
        category: cls.category,
        title,
        message: redact && rawMsg ? "[redacted]" : rawMsg,
        options,
        allowFreeText: req.kind === "input" || (req.kind === "select" && !!req.allowFreeText),
        placeholder: req.kind === "input" ? (redact && req.placeholder ? "[redacted]" : (req.placeholder ?? null)) : null,
        questions: null,
        source: cls.source,
        tool: cls.tool ? (redact && cls.tool.args ? { ...cls.tool, args: { redacted: true } } : cls.tool) : undefined,
        danger: cls.danger,
        expiresAt,
      },
    };
  }

  private register(
    body: PromptOpen,
    req: DialogRequest | null,
    herdrReported: boolean,
    isAdapter = false,
    hasLocalUi = false,
  ): OpenPrompt {
    let resolveRemote!: (a: Answer) => void;
    const remoteAnswer = new Promise<Answer>((r) => (resolveRemote = r));
    const p: OpenPrompt = {
      id: body.promptId,
      body,
      req,
      isAdapter,
      hasLocalUi,
      closed: false,
      answered: false,
      remoteAnswer,
      resolveRemote,
      openedAt: (this.d.now ?? Date.now)(),
    };
    this.prompts.set(p.id, p);
    this.d.send("prompt.open", body);
    this.d.herdr?.block(p.id, typeof body.title === "string" ? body.title : "", herdrReported);
    this.d.onChange?.(this.prompts.size);
    return p;
  }

  open(req: DialogRequest, hasLocalUi = false): OpenPrompt {
    const { body, cls } = this.build(req);
    return this.register({ promptId: newId(), agentId: this.d.agentId, ...body }, req, cls.herdrReported, false, hasLocalUi);
  }

  /** Open a prompt described by an adapter (custom() dialogs). */
  openSpec(spec: AdapterPromptSpec, hasLocalUi = true): OpenPrompt {
    const redact = !!this.d.redact?.();
    const sanitizeOptions = (opts?: PromptOption[]) =>
      redact && opts
        ? opts.map(({ preview: _p, description: _d, ...rest }, i) => ({
            ...rest,
            label: `[option ${i + 1}]`,
          }))
        : opts;
    const body: PromptOpen = {
      promptId: newId(),
      agentId: this.d.agentId,
      kind: spec.kind,
      category: spec.category ?? "question",
      title: redact ? "[redacted]" : spec.title,
      message: redact && spec.message ? "[redacted]" : spec.message,
      ...(!redact && spec.context ? { context: spec.context } : {}),
      options: sanitizeOptions(spec.options),
      allowFreeText: !!spec.allowFreeText,
      placeholder: null,
      questions: spec.questions
        ? spec.questions.map((q, qi) => ({
            ...q,
            question: redact ? `[question ${qi + 1}]` : q.question,
            header: redact && q.header ? "[redacted]" : q.header,
            options: sanitizeOptions(q.options) ?? [],
          }))
        : null,
      source: spec.source,
      danger: spec.danger ?? "low",
      expiresAt: null,
    };
    const herdrReported = spec.herdrReported ?? (spec.source?.extension !== "@eko24ive/pi-ask");
    return this.register(body, null, herdrReported, true, hasLocalUi);
  }

  close(p: OpenPrompt): void {
    if (p.closed) return;
    p.closed = true;
    this.prompts.delete(p.id);
    this.d.herdr?.unblock(p.id);
    this.d.onChange?.(this.prompts.size);
  }

  resolved(p: OpenPrompt, by: ResolvedBy, answer: Answer | null): void {
    let safeAnswer = answer;
    if (safeAnswer && this.d.redact?.()) {
      const any = safeAnswer as any;
      if (typeof any.text === "string") safeAnswer = { ...any, text: "[redacted]" };
      else if (Array.isArray(any.answers)) {
        safeAnswer = {
          ...any,
          answers: any.answers.map((a: any) => (typeof a?.text === "string" ? { ...a, text: "[redacted]" } : a)),
        };
      }
    }
    this.d.send("prompt.resolved", { promptId: p.id, by, answer: safeAnswer });
  }

  ack(promptId: string, accepted: boolean): void {
    this.d.send("prompt.ack", { promptId, accepted });
  }

  /** Notify the optional `onRemoteWin` hook when the phone resolved a prompt that had an active local UI dialog. */
  notifyRemoteWin(p: OpenPrompt): void {
    if (p.hasLocalUi && !p.cancelledBySystem) {
      try {
        this.d.onRemoteWin?.(p);
      } catch {
        /* notification must never break prompt resolution */
      }
    }
  }

  /** Relay → plugin: prompt.answer. Always replies with prompt.ack. */
  handleAnswer(promptId: string, answer: Answer): boolean {
    const p = this.prompts.get(promptId);
    if (!p || p.closed || p.answered) {
      this.ack(promptId, false);
      return false;
    }
    p.answered = true;
    p.resolveRemote(answer);
    return true;
  }

  /** Relay → plugin: prompt.cancel (expired by the relay). */
  handleCancel(promptId: string): void {
    const p = this.prompts.get(promptId);
    if (p && !p.answered) {
      p.answered = true;
      p.cancelledBySystem = true;
      if (p.hasLocalUi) {
        // Retire only the mobile mirror so an active local PC dialog stays open for the user.
        this.close(p);
      } else {
        p.resolveRemote({ cancelled: true });
      }
    }
  }

  /**
   * Race the local dialog against the phone. `runLocal` is null when there is no local UI
   * (json/print modes): then only the phone can answer.
   */
  async race<T>(req: DialogRequest, runLocal: ((signal: AbortSignal) => Promise<T>) | null): Promise<T> {
    const p = this.open(req, runLocal !== null);
    const ac = new AbortController();
    const started = (this.d.now ?? Date.now)();
    const timeoutMs = req.opts?.timeout;
    const callerSignal = req.opts?.signal;

    type Outcome = { src: "local"; v: T } | { src: "remote"; a: Answer } | { src: "timeout" } | { src: "cancelled" };
    const racers: Promise<Outcome>[] = [p.remoteAnswer.then((a) => ({ src: "remote", a }) as Outcome)];
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    if (runLocal) {
      racers.push(runLocal(ac.signal).then((v) => ({ src: "local", v }) as Outcome));
    } else {
      // headless: Pi's own timeout/signal never fire for us, so honor them here
      if (timeoutMs) {
        racers.push(
          new Promise<Outcome>((r) => {
            timer = setTimeout(() => r({ src: "timeout" }), timeoutMs);
            timer.unref?.();
          }),
        );
      }
      if (callerSignal) {
        racers.push(
          new Promise<Outcome>((r) => {
            if (callerSignal.aborted) r({ src: "cancelled" });
            else {
              onAbort = () => r({ src: "cancelled" });
              callerSignal.addEventListener("abort", onAbort, { once: true });
            }
          }),
        );
      }
    }
    let w: Outcome;
    try {
      w = await Promise.race(racers);
    } catch (e) {
      if (!p.closed) this.resolved(p, "cancelled", null);
      this.close(p);
      throw e;
    } finally {
      if (timer) clearTimeout(timer);
      if (callerSignal && onAbort) callerSignal.removeEventListener("abort", onAbort);
    }

    if (w.src === "remote") {
      ac.abort();
      if (!p.cancelledBySystem) this.ack(p.id, true);
      this.close(p);
      this.notifyRemoteWin(p);
      return toLocalValue(req, w.a) as T;
    }
    if (w.src === "timeout") {
      if (!p.closed) this.resolved(p, "timeout", null);
      this.close(p);
      return emptyValue(req) as T;
    }
    if (w.src === "cancelled") {
      if (!p.closed) this.resolved(p, "cancelled", null);
      this.close(p);
      return emptyValue(req) as T;
    }
    // local answer
    const v = w.v;
    let by: ResolvedBy = "local";
    if (callerSignal?.aborted) by = "cancelled";
    else if (timeoutMs && (v === undefined || v === false) && (this.d.now ?? Date.now)() - started >= timeoutMs - 50) by = "timeout";
    if (!p.closed) this.resolved(p, by, by === "local" ? fromLocal(req, v) : null);
    this.close(p);
    return v;
  }

  /** Close everything on shutdown: the relay cancels orphaned prompts after 2 min, but tell it now. */
  /**
   * Race only the remote phone (no local UI) and return the raw `Answer` object
   * (preserving both `optionIds` and optional `text`, e.g. for edited command approval or inline deny reason).
   */
  async raceRaw(req: DialogRequest): Promise<Answer | null> {
    const p = this.open(req, false);
    const timeoutMs = req.opts?.timeout;
    const callerSignal = req.opts?.signal;
    type Outcome = { src: "remote"; a: Answer } | { src: "timeout" } | { src: "cancelled" };
    const racers: Promise<Outcome>[] = [p.remoteAnswer.then((a) => ({ src: "remote", a }) as Outcome)];
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    if (timeoutMs && timeoutMs > 0) {
      racers.push(
        new Promise<Outcome>((r) => {
          timer = setTimeout(() => r({ src: "timeout" }), timeoutMs);
          timer.unref?.();
        }),
      );
    }
    if (callerSignal) {
      racers.push(
        new Promise<Outcome>((r) => {
          if (callerSignal.aborted) r({ src: "cancelled" });
          else {
            onAbort = () => r({ src: "cancelled" });
            callerSignal.addEventListener("abort", onAbort, { once: true });
          }
        }),
      );
    }
    let w: Outcome;
    try {
      w = await Promise.race(racers);
    } catch (e) {
      if (!p.closed) this.resolved(p, "cancelled", null);
      this.close(p);
      throw e;
    } finally {
      if (timer) clearTimeout(timer);
      if (callerSignal && onAbort) callerSignal.removeEventListener("abort", onAbort);
    }

    if (w.src === "remote") {
      if (!p.cancelledBySystem) this.ack(p.id, true);
      this.close(p);
      return (w.a as { cancelled?: boolean })?.cancelled ? null : w.a;
    }
    if (w.src === "timeout") {
      if (!p.closed) this.resolved(p, "timeout", null);
      this.close(p);
      return null;
    }
    if (!p.closed) this.resolved(p, "cancelled", null);
    this.close(p);
    return null;
  }

  shutdown(opts: { keepLocal?: boolean } = {}): void {
    for (const p of [...this.prompts.values()]) {
      this.resolved(p, "cancelled", null);
      p.answered = true;
      p.cancelledBySystem = true;
      if (!(opts.keepLocal && p.hasLocalUi)) {
        p.resolveRemote({ cancelled: true });
      }
      this.close(p);
    }
  }
}

export function emptyValue(req: DialogRequest): unknown {
  return req.kind === "confirm" ? false : undefined;
}

/** Strictly parse a non-negative integer option index from a string; rejects empty/non-digit inputs. */
export function parseOptionIndex(raw: unknown): number {
  return typeof raw === "string" && /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : -1;
}

/** Phone Answer → value expected by the Pi dialog caller. select returns the exact option label. */
export function toLocalValue(req: DialogRequest, a: Answer): unknown {
  const any = a as any;
  if (any.cancelled) return emptyValue(req);
  if (req.kind === "select") {
    if (Array.isArray(any.optionIds) && any.optionIds.length) {
      const idx = parseOptionIndex(any.optionIds[0]);
      return idx >= 0 && idx < req.options.length ? req.options[idx] : undefined;
    }
    if (typeof any.text === "string") {
      return req.allowFreeText || req.options.includes(any.text) ? any.text : undefined;
    }
    return undefined;
  }
  if (req.kind === "confirm") {
    if (typeof any.confirmed === "boolean") return any.confirmed;
    if (Array.isArray(any.optionIds)) return any.optionIds[0] === "yes";
    return false;
  }
  if (typeof any.text === "string") return any.text;
  return undefined;
}

/** Local value → Answer for prompt.resolved. */
export function fromLocal(req: DialogRequest, v: unknown): Answer | null {
  if (req.kind === "select") {
    if (v === undefined) return { cancelled: true };
    const i = req.options.indexOf(v as string);
    return i >= 0 ? { optionIds: [String(i)] } : { text: String(v) };
  }
  if (req.kind === "confirm") return { confirmed: !!v };
  return v === undefined ? { cancelled: true } : { text: String(v) };
}
