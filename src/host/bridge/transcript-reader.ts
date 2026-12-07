// Shared stateful transcript reader contract for bridged external coding agents (agy, claude, codex).
import type { SnapshotEntry } from "../../extension/snapshot.ts";
import type { ImageRef } from "../../shared/media-upload.ts";
import type { SubagentUpdateEvent } from "../../shared/protocol.ts";
import type { PendingAgyAskQuestion } from "./agy-ask-question.ts";
import type { ContextUsageInfo } from "./agy-paths.ts";

export interface TranscriptReaderSnapshot {
  entries: SnapshotEntry[];
  truncated: boolean;
  events: Record<string, unknown>[];
}

export interface AgentTranscriptReader {
  readonly transcriptPath: string;
  readonly byteOffset: number;
  readSnapshot(): TranscriptReaderSnapshot;
  pollNewEvents(): Record<string, unknown>[];
  getLastActivityAt(): number | null;
  getActiveTask(): string | null;
  getSessionTopic(): string | null;
  getLastModel(): string | null;
  getContextUsage(): ContextUsageInfo | null;
  getSubagents(): SubagentUpdateEvent[];
  hasRunningSubagents(): boolean;
  hasRunningBackgroundTasks(): boolean;
  hasRunningWork(): boolean;
  getRunningBackgroundUpdates(snapshotToolIds?: Set<string>): Record<string, unknown>[];
  pruneStaleBackgroundTasks?(nowMs?: number, maxIdleMs?: number): number;
  getPendingAskQuestion?(): PendingAgyAskQuestion | null;
  getConversationBrainDir?(): string | null;
  attachUploadedMedia?(eid: string, filePath: string, ref: ImageRef): Record<string, unknown> | null;
}
