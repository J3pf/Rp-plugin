// Shared stateful transcript reader contract, bounded snapshot compaction, and inline media helpers
// for bridged external coding agents (agy, claude, codex).
import fs from "node:fs";
import path from "node:path";
import { IMAGE_MIMES, lookupInboxBlobMeta, parseMobileAttachmentPaths } from "../../extension/attachments.ts";
import { truncateJsonValue } from "../../extension/forwarder.ts";
import { MAX_SNAPSHOT_BYTES, SNAPSHOT_LIMIT, type SnapshotEntry } from "../../extension/snapshot.ts";
import { extractLocalImagePathsFromMarkdown, type ImageRef } from "../../shared/media-upload.ts";
import type { SubagentUpdateEvent, TodoTask } from "../../shared/protocol.ts";
import { truncateBytes } from "../../shared/util.ts";
import type { PendingAgyAskQuestion } from "./agy-ask-question.ts";
import type { ContextUsageInfo } from "./agy-paths.ts";
import type { EarlierHistoryPage } from "./earlier-history.ts";

export interface TranscriptReaderSnapshot {
  entries: SnapshotEntry[];
  truncated: boolean;
  historyBefore?: string | null;
  events: Record<string, unknown>[];
}

export interface TranscriptMediaOptions {
  inboxDir?: string;
  cwd?: () => string | null;
  resolveCachedMedia?: (filePath: string) => ImageRef | null;
  onMediaCandidate?: (eid: string, filePath: string) => void;
}

export interface AgentTranscriptReader {
  readonly transcriptPath: string;
  readonly byteOffset: number;
  readSnapshot(): TranscriptReaderSnapshot;
  pollNewEvents(): Record<string, unknown>[];
  consumeReset?(): boolean;
  getLastActivityAt(): number | null;
  getActiveTask(): string | null;
  getSessionTopic(): string | null;
  getLastModel(): string | null;
  getContextUsage(): ContextUsageInfo | null;
  getSubagents(): SubagentUpdateEvent[];
  getTodos?(): TodoTask[];
  hasRunningSubagents(): boolean;
  hasRunningBackgroundTasks(): boolean;
  hasRunningWork(): boolean;
  getRunningBackgroundUpdates(snapshotToolIds?: Set<string>): Record<string, unknown>[];
  pruneStaleBackgroundTasks?(nowMs?: number, maxIdleMs?: number): number;
  pruneStaleSubagents?(nowMs?: number, maxIdleMs?: number, outEvents?: Record<string, unknown>[]): number;
  getPendingAskQuestion?(): PendingAgyAskQuestion | null;
  getConversationBrainDir?(): string | null;
  attachUploadedMedia?(eid: string, filePath: string, ref: ImageRef): Record<string, unknown> | null;
  readEarlierHistory?(beforeCursor: string, limit?: number, maxBytes?: number): EarlierHistoryPage;
}

export function compactSnapshotEntry(entry: SnapshotEntry, isRecent: boolean): SnapshotEntry {
  if (isRecent || entry.kind !== "tool_result" || !entry.msg || typeof entry.msg !== "object") return entry;
  const msg = entry.msg as Record<string, unknown>;
  const content = Array.isArray(msg.content) ? msg.content : null;
  if (!content || content.length === 0) return entry;
  const first = content[0] as Record<string, unknown> | undefined;
  if (!first || first.type !== "text" || typeof first.text !== "string" || first.text.length <= 1024) return entry;
  const mediaBlocks = content.slice(1).filter((b: any) => b?.type === "image_ref");
  return {
    ...entry,
    msg: {
      ...msg,
      content: [{ type: "text", text: truncateBytes(first.text, 1024).text }, ...mediaBlocks],
    },
  };
}

export function buildBoundedTranscriptSnapshot(
  entries: readonly SnapshotEntry[],
  maxEntries = SNAPSHOT_LIMIT,
  maxBytes = MAX_SNAPSHOT_BYTES,
): { entries: SnapshotEntry[]; truncated: boolean } {
  const picked: SnapshotEntry[] = [];
  let bytesUsed = 0;
  let truncated = false;
  const recentThreshold = Math.max(0, entries.length - 12);
  for (let i = entries.length - 1; i >= 0; i--) {
    if (picked.length >= maxEntries) {
      truncated = true;
      break;
    }
    let entry = compactSnapshotEntry(entries[i]!, i >= recentThreshold);
    let entryBytes = Buffer.byteLength(JSON.stringify(entry), "utf8") + 2;
    if (bytesUsed + entryBytes > maxBytes) {
      if (picked.length > 0) {
        truncated = true;
        break;
      }
      // Newest single entry exceeds maxBytes: compact/bound msg instead of exceeding maxBytes or dropping it.
      entry = compactSnapshotEntry(entry, false);
      entryBytes = Buffer.byteLength(JSON.stringify(entry), "utf8") + 2;
      if (entryBytes > maxBytes) {
        const minimal: SnapshotEntry = { ...entry, msg: {} };
        const shellBytes = Buffer.byteLength(JSON.stringify(minimal), "utf8") + 2;
        let msgBudget = Math.max(0, maxBytes - shellBytes);
        let bounded: SnapshotEntry = minimal;
        for (let attempt = 0; attempt < 4 && msgBudget >= 16; attempt++) {
          const candidate: SnapshotEntry = {
            ...entry,
            msg: truncateJsonValue(entry.msg, msgBudget).value,
          };
          const candidateBytes = Buffer.byteLength(JSON.stringify(candidate), "utf8") + 2;
          if (candidateBytes <= maxBytes) {
            bounded = candidate;
            break;
          }
          msgBudget = Math.floor(msgBudget / 2);
        }
        entry = bounded;
        entryBytes = Buffer.byteLength(JSON.stringify(entry), "utf8") + 2;
      }
    }
    picked.push(entry);
    bytesUsed += entryBytes;
  }
  picked.reverse();
  return { entries: picked, truncated };
}

export function attachUploadedMediaToEntries(
  entries: SnapshotEntry[],
  eid: string,
  filePath: string,
  ref: ImageRef,
  isRedacted: boolean,
): Record<string, unknown> | null {
  if (isRedacted || !ref.blobId) return null;
  const entry = entries.find((e) => e.eid === eid);
  if (!entry || !entry.msg || typeof entry.msg !== "object") return null;
  const msg = entry.msg as Record<string, unknown>;
  if (!Array.isArray(msg.content)) return null;
  const content = msg.content as Array<Record<string, unknown>>;
  if (content.some((b) => b?.type === "image_ref" && b.blobId === ref.blobId)) {
    return null;
  }
  const base = path.basename(filePath);
  const placeholderIdx = content.findIndex(
    (b) =>
      b?.type === "image_ref" &&
      !b.blobId &&
      (b.filename === base || (!b.filename && typeof b.mimeType === "string" && b.mimeType.startsWith("image/"))),
  );
  if (placeholderIdx >= 0) {
    content[placeholderIdx] = ref as unknown as Record<string, unknown>;
  } else {
    content.push(ref as unknown as Record<string, unknown>);
  }
  if (entry.kind === "user" || entry.kind === "assistant") {
    return { type: "message_end", message: msg };
  }
  if (entry.kind === "tool_result") {
    return {
      type: "tool_execution_end",
      toolCallId: msg.toolCallId,
      toolName: msg.toolName,
      isError: Boolean(msg.isError),
      result: { content },
    };
  }
  return null;
}

export function collectMobileAttachmentImageBlocks(
  text: string,
  eid: string,
  mediaOpts: TranscriptMediaOptions,
): unknown[] {
  if (!mediaOpts.inboxDir) return [];
  const blocks: unknown[] = [];
  const seenBlobIds = new Set<string>();
  const seenPaths = new Set<string>();
  for (const attPath of parseMobileAttachmentPaths(text)) {
    if (seenPaths.has(attPath)) continue;
    const meta = lookupInboxBlobMeta(attPath, mediaOpts.inboxDir);
    if (meta && IMAGE_MIMES.has(meta.mime) && !seenBlobIds.has(meta.blobId)) {
      seenBlobIds.add(meta.blobId);
      seenPaths.add(attPath);
      blocks.push({
        type: "image_ref",
        blobId: meta.blobId,
        mimeType: meta.mime,
        bytes: meta.size,
        filename: meta.name,
        ...(meta.width ? { width: meta.width } : {}),
        ...(meta.height ? { height: meta.height } : {}),
        ...(meta.sha256 ? { sha256: meta.sha256 } : {}),
      });
      continue;
    }
    seenPaths.add(attPath);
    const cached = mediaOpts.resolveCachedMedia?.(attPath);
    if (cached?.blobId && !seenBlobIds.has(cached.blobId)) {
      seenBlobIds.add(cached.blobId);
      blocks.push(cached);
    } else if (!cached) {
      mediaOpts.onMediaCandidate?.(eid, attPath);
    }
  }
  return blocks;
}

export const MAX_PENDING_TOOLS = 200;

/** Computes the latest activity timestamp (ms) from buffered entries, falling back to transcript file mtime. */
export function computeLastActivityAt(entries: readonly SnapshotEntry[], transcriptPath: string): number | null {
  if (entries.length > 0) {
    let maxAt = 0;
    for (const e of entries) {
      if (typeof e.at === "number" && Number.isFinite(e.at) && e.at > maxAt) {
        maxAt = e.at;
      }
    }
    if (maxAt > 0) return maxAt;
  }
  try {
    const st = fs.statSync(transcriptPath);
    if (Number.isFinite(st.mtimeMs) && st.mtimeMs > 0) return Math.floor(st.mtimeMs);
  } catch {
    /* ignore */
  }
  return null;
}

/** Clones a SubagentUpdateEvent, scrubbing sensitive fields when redactContent is enabled. */
export function cloneSubagentEvent(sub: SubagentUpdateEvent, isRedacted: boolean): SubagentUpdateEvent {
  const copy: SubagentUpdateEvent = {
    ...sub,
    ...(sub.tools ? { tools: [...sub.tools] } : {}),
    ...(sub.tokens ? { tokens: { ...sub.tokens } } : {}),
  };
  if (isRedacted) {
    copy.label = "[redacted]";
    delete copy.thinking;
    delete copy.result;
    delete copy.error;
    delete copy.swarmRole;
    delete copy.workflowPhase;
  }
  return copy;
}

export function collectMarkdownImageBlocks(
  text: string,
  eid: string,
  mediaOpts: TranscriptMediaOptions,
): unknown[] {
  const blocks: unknown[] = [];
  const paths = extractLocalImagePathsFromMarkdown(text, mediaOpts.cwd?.() ?? undefined);
  for (const filePath of paths) {
    const cached = mediaOpts.resolveCachedMedia?.(filePath);
    if (cached) {
      blocks.push(cached);
    } else {
      mediaOpts.onMediaCandidate?.(eid, filePath);
    }
  }
  return blocks;
}
