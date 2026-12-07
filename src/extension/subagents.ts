import type { SubagentToolCall, SubagentUpdateEvent } from "../shared/protocol.ts";
import { safeDurationMs, toEpochMs, truncateBytes } from "../shared/util.ts";

const MAX_SUBAGENT_TASKS = 100;
const MAX_SUBAGENT_TOOLS = 100;
const MAX_SUBAGENT_RESULT_BYTES = 4096;
const CHILD_TOOL_COALESCE_MS = 250;

function toolsEqual(a: string[] | undefined, b: string[]): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < b.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export interface SubagentTrackerDeps {
  emit: (event: SubagentUpdateEvent) => void;
  isRedacted?: () => boolean;
  now?: () => number;
}

export class SubagentTracker {
  private tasks = new Map<string, SubagentUpdateEvent>();
  private childTools = new Map<string, SubagentToolCall[]>();
  private callToTaskId = new Map<string, string>();
  private pendingChildTimers = new Map<string, NodeJS.Timeout>();
  private now: () => number;

  constructor(private deps: SubagentTrackerDeps) {
    this.now = deps.now ?? (() => Date.now());
  }

  private clearChildTimer(taskId: string): void {
    const timer = this.pendingChildTimers.get(taskId);
    if (timer) {
      clearTimeout(timer);
      this.pendingChildTimers.delete(taskId);
    }
  }

  private scheduleChildEmit(taskId: string): void {
    if (this.pendingChildTimers.has(taskId)) return;
    const timer = setTimeout(() => {
      this.pendingChildTimers.delete(taskId);
      const task = this.tasks.get(taskId);
      if (task) this.deps.emit(this.sanitizeTask(task));
    }, CHILD_TOOL_COALESCE_MS);
    timer.unref?.();
    this.pendingChildTimers.set(taskId, timer);
  }

  dispose(): void {
    for (const [taskId, timer] of [...this.pendingChildTimers.entries()]) {
      clearTimeout(timer);
      this.pendingChildTimers.delete(taskId);
      const task = this.tasks.get(taskId);
      if (task) this.deps.emit(this.sanitizeTask(task));
    }
  }

  onAgentSettled(aborted = false): void {
    const endedAt = toEpochMs(this.now(), this.now());
    const settledStatus = aborted ? "aborted" : "completed";
    for (const [taskId, task] of this.tasks.entries()) {
      if (task.status !== "running") continue;
      this.clearChildTimer(taskId);
      for (const [callId, mappedId] of Array.from(this.callToTaskId.entries())) {
        if (mappedId === taskId || callId === taskId) {
          this.callToTaskId.delete(callId);
        }
      }
      task.status = settledStatus;
      task.endedAt = endedAt;
      task.durationMs = safeDurationMs(task.startedAt, endedAt);
      this.deps.emit(this.sanitizeTask(task));
    }
  }

  private isRedacted(): boolean {
    return !!this.deps.isRedacted?.();
  }

  private sanitizeTask(task: SubagentUpdateEvent): SubagentUpdateEvent {
    const copy: SubagentUpdateEvent = {
      ...task,
      ...(task.tools ? { tools: [...task.tools] } : {}),
      ...(task.tokens ? { tokens: { ...task.tokens } } : {}),
    };
    if (this.isRedacted()) {
      copy.label = "[redacted]";
      delete copy.result;
      delete copy.error;
    }
    return copy;
  }

  private setTask(taskId: string, task: SubagentUpdateEvent): void {
    this.tasks.delete(taskId);
    this.tasks.set(taskId, task);
    while (this.tasks.size > MAX_SUBAGENT_TASKS) {
      let victimId: string | undefined;
      for (const [id, t] of this.tasks) {
        if (t.status !== "running") {
          victimId = id;
          break;
        }
      }
      if (!victimId) {
        victimId = this.tasks.keys().next().value;
      }
      if (!victimId) break;
      this.clearChildTimer(victimId);
      this.tasks.delete(victimId);
      this.childTools.delete(victimId);
      for (const [callId, mappedId] of this.callToTaskId) {
        if (mappedId === victimId || callId === victimId) {
          this.callToTaskId.delete(callId);
        }
      }
    }
  }

  getSnapshot(): SubagentUpdateEvent[] {
    return Array.from(this.tasks.values(), (t) => this.sanitizeTask(t));
  }

  getTask(id: string): SubagentUpdateEvent | undefined {
    const task = this.tasks.get(id);
    return task ? this.sanitizeTask(task) : undefined;
  }

  getTaskToolCalls(id: string): SubagentToolCall[] {
    return (this.childTools.get(id) ?? []).map((t) => ({ ...t }));
  }

  onToolStart(name: string, args: unknown, toolCallId?: string, parentToolCallId?: string): void {
    if (name === "subagent_run" && toolCallId) {
      const taskId = toolCallId;
      this.callToTaskId.set(toolCallId, taskId);
      const a = args as Record<string, unknown> | undefined;
      const agent = typeof a?.agent === "string" ? a.agent : "subagent";
      const label = this.isRedacted()
        ? "[redacted]"
        : typeof a?.label === "string"
          ? a.label
          : typeof a?.task === "string"
            ? a.task.slice(0, 72)
            : "Subagent task";
      const task: SubagentUpdateEvent = {
        type: "subagent_update",
        taskId,
        agent,
        label,
        status: "running",
        startedAt: toEpochMs(this.now(), this.now()),
        tools: [],
      };
      this.childTools.set(taskId, []);
      this.setTask(taskId, task);
      this.deps.emit(this.sanitizeTask(task));
      return;
    }

    if (parentToolCallId && toolCallId) {
      const taskId = this.callToTaskId.get(parentToolCallId) ?? parentToolCallId;
      const task = this.tasks.get(taskId);
      if (task) {
        const list = this.childTools.get(taskId) ?? [];
        list.push({
          toolCallId,
          name,
          status: "running",
        });
        while (list.length > MAX_SUBAGENT_TOOLS) {
          list.shift();
        }
        this.childTools.set(taskId, list);
        task.tools = list.map((t) => t.name);
        task.toolCalls = (task.toolCalls ?? 0) + 1;
        this.scheduleChildEmit(taskId);
      }
    }
  }

  onToolEnd(
    name: string,
    result: unknown,
    isError: boolean,
    toolCallId?: string,
    durationMs?: number,
    parentToolCallId?: string,
  ): void {
    if (name === "subagent_run" && toolCallId) {
      const taskId = this.callToTaskId.get(toolCallId) ?? toolCallId;
      this.callToTaskId.delete(toolCallId);
      this.clearChildTimer(taskId);
      const task = this.tasks.get(taskId);
      if (task) {
        task.status = isError ? "failed" : "completed";
        task.endedAt = toEpochMs(this.now(), this.now());
        task.durationMs = safeDurationMs(task.startedAt, task.endedAt, durationMs);
        if (!this.isRedacted()) {
          const raw = typeof result === "string" ? result : JSON.stringify(result) ?? String(result);
          const text = truncateBytes(raw, MAX_SUBAGENT_RESULT_BYTES).text;
          if (isError) {
            task.error = text;
          } else {
            task.result = text;
          }
        }
        this.deps.emit(this.sanitizeTask(task));
      }
      return;
    }

    if (parentToolCallId && toolCallId) {
      const taskId = this.callToTaskId.get(parentToolCallId) ?? parentToolCallId;
      const task = this.tasks.get(taskId);
      const list = this.childTools.get(taskId);
      if (task && list) {
        const t = list.find((x) => x.toolCallId === toolCallId);
        if (t) {
          t.status = isError ? "error" : "completed";
          if (typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0) {
            t.durationMs = Math.round(durationMs);
          }
        }
        const nextTools = list.map((x) => x.name);
        if (!toolsEqual(task.tools, nextTools)) {
          task.tools = nextTools;
          this.scheduleChildEmit(taskId);
        }
      }
    }
  }

  onGentleNotification(d: unknown): void {
    if (!d || typeof d !== "object") return;
    const ev = d as Record<string, unknown>;
    if (ev.source !== "subagent" || typeof ev.taskId !== "string") return;

    const existing = this.tasks.get(ev.taskId);
    const task: SubagentUpdateEvent = existing ?? {
      type: "subagent_update",
      taskId: ev.taskId,
      agent: "subagent",
      label: this.isRedacted() ? "[redacted]" : ev.taskId,
      status: typeof ev.status === "string" ? ev.status : "running",
      startedAt: toEpochMs(ev.occurredAt, this.now()),
      tools: [],
    };

    if (typeof ev.status === "string") {
      task.status = ev.status;
    }
    const isFinished =
      task.status === "completed" ||
      task.status === "failed" ||
      task.status === "cancelled" ||
      task.status === "timed_out";
    if (isFinished) {
      task.endedAt = toEpochMs(ev.occurredAt, this.now());
      const sourceDuration =
        typeof ev.durationMs === "number"
          ? ev.durationMs
          : typeof ev.duration === "number"
            ? ev.duration
            : undefined;
      task.durationMs = safeDurationMs(task.startedAt, task.endedAt, sourceDuration);
    }

    this.clearChildTimer(ev.taskId);
    this.setTask(ev.taskId, task);
    this.deps.emit(this.sanitizeTask(task));
  }

  onGentleMetrics(d: unknown): void {
    if (!d || typeof d !== "object") return;
    const ev = d as Record<string, unknown>;
    if (typeof ev.taskId !== "string") return;

    const task = this.tasks.get(ev.taskId);
    if (!task) return;

    const launch = ev.launch as Record<string, unknown> | undefined;
    if (launch) {
      if (typeof launch.agentClass === "string") task.agent = launch.agentClass;
      if (typeof launch.selectedModelId === "string") task.model = launch.selectedModelId;
      if (typeof launch.selectedEffort === "string" && launch.selectedEffort !== "unavailable") {
        task.thinking = launch.selectedEffort;
      }
    }

    if (Array.isArray(ev.responses)) {
      let totalTokens = 0;
      let inputTokens = 0;
      let outputTokens = 0;
      for (const item of ev.responses) {
        const res = item as Record<string, unknown>;
        const tokens = res.tokens as Record<string, { state?: string; value?: number }> | undefined;
        if (tokens?.totalTokens?.state === "reported" && typeof tokens.totalTokens.value === "number") {
          totalTokens += tokens.totalTokens.value;
        }
        if (tokens?.inputTokens?.state === "reported" && typeof tokens.inputTokens.value === "number") {
          inputTokens += tokens.inputTokens.value;
        }
        if (tokens?.outputTokens?.state === "reported" && typeof tokens.outputTokens.value === "number") {
          outputTokens += tokens.outputTokens.value;
        }
      }
      if (totalTokens > 0 || inputTokens > 0 || outputTokens > 0) {
        task.tokens = {
          total: totalTokens || inputTokens + outputTokens,
          ...(inputTokens > 0 ? { input: inputTokens } : {}),
          ...(outputTokens > 0 ? { output: outputTokens } : {}),
        };
      }
      task.turns = (task.turns ?? 0) + ev.responses.length;
    }

    this.clearChildTimer(ev.taskId);
    this.deps.emit(this.sanitizeTask(task));
  }

  /**
   * Observe `gentle-agents.activity/v1` payloads pushed via `ctx.ui.setWidget("gentle-agents", [json])`
   * when running inside an interactive RPC host (e.g., Gentle Shell Desktop).
   */
  onGentleAgentsWidget(lines: string[] | undefined): void {
    if (!lines || lines.length === 0) return;
    const raw = lines.join("\n").trim();
    if (!raw || !raw.startsWith("{")) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object") return;
    const tasks = (parsed as Record<string, unknown>).tasks;
    if (!Array.isArray(tasks) || tasks.length === 0) return;

    const nowMs = this.now();
    for (const item of tasks) {
      if (!item || typeof item !== "object") continue;
      const entry = item as Record<string, unknown>;
      const summary =
        entry.summary && typeof entry.summary === "object"
          ? (entry.summary as Record<string, unknown>)
          : entry;
      const id = typeof summary.id === "string" ? summary.id.trim() : "";
      if (!id) continue;

      const existing = this.tasks.get(id);
      const rawStatus = typeof summary.status === "string" ? summary.status.trim().toLowerCase() : "";
      const status =
        rawStatus === "done" || rawStatus === "completed"
          ? "completed"
          : rawStatus === "error" || rawStatus === "failed"
            ? "failed"
            : rawStatus === "cancelled" || rawStatus === "canceled" || rawStatus === "aborted"
              ? "cancelled"
              : rawStatus === "timed_out" || rawStatus === "timeout"
                ? "timed_out"
                : rawStatus === "stopped"
                  ? "stopped"
                  : rawStatus === "running" || rawStatus === "queued" || rawStatus === "waiting"
                    ? "running"
                    : existing?.status ?? "running";

      const agent =
        typeof summary.agent === "string" && summary.agent.trim()
          ? summary.agent.trim()
          : existing?.agent ?? "subagent";

      const labelSource =
        (typeof summary.label === "string" && summary.label.trim()) ||
        (typeof summary.prompt === "string" && summary.prompt.trim()) ||
        (typeof summary.lastStep === "string" && summary.lastStep.trim()) ||
        existing?.label ||
        id;
      const label = truncateBytes(labelSource, 200).text;

      const startedAt =
        existing?.startedAt ??
        toEpochMs(summary.startedAt ?? summary.createdAt, nowMs);
      const isFinished =
        status === "completed" ||
        status === "failed" ||
        status === "cancelled" ||
        status === "timed_out" ||
        status === "stopped";
      const endedAt =
        typeof summary.endedAt === "number" && Number.isFinite(summary.endedAt)
          ? toEpochMs(summary.endedAt, nowMs)
          : isFinished
            ? existing?.endedAt ?? nowMs
            : existing?.endedAt;
      const durationMs =
        endedAt !== undefined ? safeDurationMs(startedAt, endedAt) : existing?.durationMs;

      const turns =
        typeof summary.turns === "number" && Number.isFinite(summary.turns) && summary.turns >= 0
          ? summary.turns
          : existing?.turns;
      const toolCalls =
        typeof summary.toolCalls === "number" && Number.isFinite(summary.toolCalls) && summary.toolCalls >= 0
          ? summary.toolCalls
          : existing?.toolCalls;
      const error =
        typeof summary.error === "string" && summary.error.trim()
          ? truncateBytes(summary.error.trim(), 512).text
          : existing?.error;

      let nextTools = existing?.tools ? [...existing.tools] : [];
      const thread = entry.thread as Record<string, unknown> | undefined;
      if (thread && Array.isArray(thread.items)) {
        const extracted: string[] = [];
        for (const ti of thread.items) {
          if (!ti || typeof ti !== "object") continue;
          const rec = ti as Record<string, unknown>;
          if (rec.kind === "tool" && typeof rec.name === "string" && rec.name.trim()) {
            extracted.push(rec.name.trim());
            if (extracted.length >= MAX_SUBAGENT_TOOLS) break;
          }
        }
        if (extracted.length > 0) {
          nextTools = extracted;
        }
      }

      const changed =
        !existing ||
        existing.status !== status ||
        existing.agent !== agent ||
        existing.label !== label ||
        existing.endedAt !== endedAt ||
        existing.turns !== turns ||
        existing.toolCalls !== toolCalls ||
        existing.error !== error ||
        !toolsEqual(existing.tools, nextTools);

      if (!changed) continue;

      const nextTask: SubagentUpdateEvent = {
        ...(existing ?? { type: "subagent_update", taskId: id }),
        type: "subagent_update",
        taskId: id,
        agent,
        label,
        status,
        startedAt,
        ...(endedAt !== undefined ? { endedAt } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(turns !== undefined ? { turns } : {}),
        ...(toolCalls !== undefined ? { toolCalls } : {}),
        ...(error !== undefined ? { error } : {}),
        tools: nextTools,
      };
      this.clearChildTimer(id);
      this.setTask(id, nextTask);
      this.deps.emit(this.sanitizeTask(nextTask));
    }
  }
}
