import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgyTranscriptReader } from "../src/host/agy-transcript.ts";
import { readTranscriptChunk } from "../src/host/bridge/agy-normalize.ts";
import { AGY_TAIL_WINDOW_BYTES } from "../src/host/bridge/agy-paths.ts";
import { findTranscriptOffsetBeforeTail, readEarlierTranscriptPage } from "../src/host/bridge/earlier-history.ts";
import { ClaudeTranscriptReader } from "../src/host/claude-transcript.ts";
import { CodexTranscriptReader } from "../src/host/codex-transcript.ts";

const tmpDirs: string[] = [];

function makeTmpDir(prefix = "rp-4r-transcripts-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function jsonl(rows: unknown[]): string {
  return rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("4R hardening T2 — transcripts, earlier-history pager & readTranscriptChunk", () => {
  describe("C-07: reverse-chunk pager handles JSONL lines > 256 KiB without stalling", () => {
    it("reads across a >256 KiB JSONL line and continues to earlier lines", () => {
      const dir = makeTmpDir("rp-c07-");
      const filePath = path.join(dir, "claude-large-line.jsonl");

      const earlyLine = JSON.stringify({
        type: "user",
        uuid: "u-early",
        timestamp: "2026-04-01T10:00:00.000Z",
        message: { role: "user", content: "Early prompt before huge line" },
      });
      const hugeLine = JSON.stringify({
        type: "assistant",
        uuid: "a-huge",
        timestamp: "2026-04-01T10:00:01.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "H".repeat(360 * 1024) }] },
      });
      const latestLine = JSON.stringify({
        type: "user",
        uuid: "u-latest",
        timestamp: "2026-04-01T10:00:02.000Z",
        message: { role: "user", content: "Latest prompt" },
      });

      expect(Buffer.byteLength(hugeLine, "utf8")).toBeGreaterThan(256 * 1024);
      fs.writeFileSync(filePath, `${earlyLine}\n${hugeLine}\n${latestLine}\n`, "utf8");

      const latestOffset = Buffer.byteLength(`${earlyLine}\n${hugeLine}\n`, "utf8");
      const page = readEarlierTranscriptPage({
        transcriptPath: filePath,
        format: "claude",
        beforeCursor: `off:${latestOffset}`,
        limit: 10,
        redact: false,
      });

      expect(page.entries.map((e) => e.eid)).toEqual(["claude:u-early", "claude:a-huge"]);
      expect(page.hasMore).toBe(false);
      expect(page.historyBefore).toBeNull();

      // Also verify findTranscriptOffsetBeforeTail traverses >256 KiB lines cleanly
      const tailCursor = findTranscriptOffsetBeforeTail({
        transcriptPath: filePath,
        format: "claude",
        tailCount: 2,
        redact: false,
      });
      expect(tailCursor).toBe(`off:${Buffer.byteLength(`${earlyLine}\n`, "utf8")}`);
    });

    it("handles a >256 KiB line preceded by >256 KiB of history (doubling from non-zero start)", () => {
      const dir = makeTmpDir("rp-c07-mid-");
      const filePath = path.join(dir, "agy-large-mid.jsonl");

      const lines: string[] = [];
      for (let i = 0; i < 40; i++) {
        lines.push(
          JSON.stringify({
            step_index: i,
            type: "PLANNER_RESPONSE",
            created_at: new Date(1_770_000_000_000 + i * 1000).toISOString(),
            content: `prefix-${i}-${"P".repeat(8 * 1024)}`,
          }),
        );
      }
      const hugeStep = JSON.stringify({
        step_index: 40,
        type: "PLANNER_RESPONSE",
        created_at: new Date(1_770_000_040_000).toISOString(),
        content: "B".repeat(320 * 1024),
      });
      const tailStep = JSON.stringify({
        step_index: 41,
        type: "USER_INPUT",
        created_at: new Date(1_770_000_041_000).toISOString(),
        content: "<USER_REQUEST>after huge</USER_REQUEST>",
      });
      lines.push(hugeStep, tailStep);

      const content = lines.join("\n") + "\n";
      fs.writeFileSync(filePath, content, "utf8");
      const tailByteStart = Buffer.byteLength(lines.slice(0, 41).join("\n") + "\n", "utf8");

      const page1 = readEarlierTranscriptPage({
        transcriptPath: filePath,
        format: "agy",
        beforeCursor: `off:${tailByteStart}`,
        limit: 5,
        redact: false,
      });
      expect(page1.entries.some((e) => e.eid === "agy:40")).toBe(true);
      expect(page1.entries.some((e) => e.eid === "agy:39")).toBe(true);
      expect(page1.hasMore).toBe(true);
    });
  });

  describe("C-08: mid-line multi-block JSONL siblings in ClaudeTranscriptReader.readSnapshot & findTranscriptOffsetBeforeTail", () => {
    it("emits anchored off:<byteStart>:<eid> in ClaudeTranscriptReader.readSnapshot when snapshot trims mid-line (byteStart > 0)", () => {
      const dir = makeTmpDir("rp-c08-nonzero-");
      const filePath = path.join(dir, "claude-midline.jsonl");

      const earlierLine = JSON.stringify({
        type: "user",
        uuid: "u-first",
        timestamp: "2026-04-01T10:00:00.000Z",
        message: { role: "user", content: "First prompt" },
      });
      // Multi-block line whose serialized entries exceed MAX_SNAPSHOT_BYTES (~220 KiB)
      const bigBlockText = "R".repeat(30_000);
      const multiBlocks = Array.from({ length: 12 }, (_, idx) => ({
        type: "tool_result",
        tool_use_id: `tc-${idx}`,
        content: `block-${idx}-${bigBlockText}`,
      }));
      const multiLine = JSON.stringify({
        type: "user",
        uuid: "u-multi",
        timestamp: "2026-04-01T10:00:05.000Z",
        message: { role: "user", content: multiBlocks },
      });

      fs.writeFileSync(filePath, `${earlierLine}\n${multiLine}\n`, "utf8");
      const multiByteStart = Buffer.byteLength(`${earlierLine}\n`, "utf8");

      const reader = new ClaudeTranscriptReader(filePath);
      const snap = reader.readSnapshot();

      expect(snap.truncated).toBe(true);
      expect(snap.entries.length).toBeLessThan(12);
      const oldestEid = snap.entries[0]!.eid;
      expect(snap.historyBefore).toBe(`off:${multiByteStart}:${oldestEid}`);

      // Paging backward from snapshot's historyBefore recovers ALL dropped siblings + the earlier line
      const collected = [...snap.entries];
      let cursor = snap.historyBefore;
      while (cursor) {
        const page = reader.readEarlierHistory(cursor, 50);
        collected.unshift(...page.entries);
        cursor = page.hasMore ? page.historyBefore : null;
      }

      expect(collected.map((e) => e.eid)).toEqual([
        "claude:u-first",
        ...Array.from({ length: 12 }, (_, idx) => `claude:u-multi:tr:${idx}`),
      ]);
    });

    it("emits anchored off:0:<eid> in ClaudeTranscriptReader.readSnapshot when multi-block line starts at byte 0", () => {
      const dir = makeTmpDir("rp-c08-zero-");
      const filePath = path.join(dir, "claude-byte0.jsonl");

      const bigBlockText = "Z".repeat(30_000);
      const multiBlocks = Array.from({ length: 12 }, (_, idx) => ({
        type: "tool_result",
        tool_use_id: `tc0-${idx}`,
        content: `zero-${idx}-${bigBlockText}`,
      }));
      const multiLine = JSON.stringify({
        type: "user",
        uuid: "u-zero",
        timestamp: "2026-04-01T10:00:00.000Z",
        message: { role: "user", content: multiBlocks },
      });
      fs.writeFileSync(filePath, `${multiLine}\n`, "utf8");

      const reader = new ClaudeTranscriptReader(filePath);
      const snap = reader.readSnapshot();

      expect(snap.truncated).toBe(true);
      expect(snap.entries.length).toBeLessThan(12);
      const oldestEid = snap.entries[0]!.eid;
      expect(snap.historyBefore).toBe(`off:0:${oldestEid}`);

      const collected = [...snap.entries];
      let cursor = snap.historyBefore;
      while (cursor) {
        const page = reader.readEarlierHistory(cursor, 50);
        collected.unshift(...page.entries);
        cursor = page.hasMore ? page.historyBefore : null;
      }
      expect(collected.map((e) => e.eid)).toEqual(
        Array.from({ length: 12 }, (_, idx) => `claude:u-zero:tr:${idx}`),
      );
    });

    it("emits anchored off:<byteStart>:<eid> in findTranscriptOffsetBeforeTail for multi-block siblings at byte 0 and byte > 0", () => {
      const dir = makeTmpDir("rp-c08-tail-");

      // Case 1: byteStart === 0
      const byteZeroFile = path.join(dir, "byte0.jsonl");
      const multiLine = JSON.stringify({
        type: "user",
        uuid: "u-b0",
        timestamp: "2026-04-01T10:00:00.000Z",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "t0", content: "r0" },
            { type: "tool_result", tool_use_id: "t1", content: "r1" },
            { type: "tool_result", tool_use_id: "t2", content: "r2" },
            { type: "text", text: "after" },
          ],
        },
      });
      fs.writeFileSync(byteZeroFile, `${multiLine}\n`, "utf8");

      const cursor0 = findTranscriptOffsetBeforeTail({
        transcriptPath: byteZeroFile,
        format: "claude",
        tailCount: 2,
        redact: false,
      });
      expect(cursor0).toBe("off:0:claude:u-b0:tr:2");
      const page0 = readEarlierTranscriptPage({
        transcriptPath: byteZeroFile,
        format: "claude",
        beforeCursor: cursor0!,
        limit: 10,
        redact: false,
      });
      expect(page0.entries.map((e) => e.eid)).toEqual(["claude:u-b0:tr:0", "claude:u-b0:tr:1"]);
      expect(page0.hasMore).toBe(false);

      // Case 2: byteStart > 0
      const nonZeroFile = path.join(dir, "nonzero.jsonl");
      const earlierLine = JSON.stringify({
        type: "user",
        uuid: "u-earlier",
        timestamp: "2026-04-01T09:59:00.000Z",
        message: { role: "user", content: "Earlier" },
      });
      fs.writeFileSync(nonZeroFile, `${earlierLine}\n${multiLine}\n`, "utf8");
      const multiOffset = Buffer.byteLength(`${earlierLine}\n`, "utf8");

      const cursorNz = findTranscriptOffsetBeforeTail({
        transcriptPath: nonZeroFile,
        format: "claude",
        tailCount: 2,
        redact: false,
      });
      expect(cursorNz).toBe(`off:${multiOffset}:claude:u-b0:tr:2`);
      const pageNz = readEarlierTranscriptPage({
        transcriptPath: nonZeroFile,
        format: "claude",
        beforeCursor: cursorNz!,
        limit: 10,
        redact: false,
      });
      expect(pageNz.entries.map((e) => e.eid)).toEqual([
        "claude:u-earlier",
        "claude:u-b0:tr:0",
        "claude:u-b0:tr:1",
      ]);
      expect(pageNz.hasMore).toBe(false);
    });
  });

  describe("C-09: raw-Buffer readTranscriptChunk, exact UTF-8 byte offsets, inode rotation & symlink rejection", () => {
    it("reassembles multi-byte UTF-8 characters split across incremental polls with exact byte offsets", () => {
      const dir = makeTmpDir("rp-c09-split-utf8-");
      const filePath = path.join(dir, "split.jsonl");

      const line1 = JSON.stringify({ text: "hello 🎉🚀 café" });
      const line2 = JSON.stringify({ text: "second 日本語 line" });
      const line1Buf = Buffer.from(`${line1}\n`, "utf8");
      const line2Buf = Buffer.from(`${line2}\n`, "utf8");

      // Split strictly inside the 4-byte UTF-8 sequence of 🎉 (0xf0 0x9f 0x8e 0x89)
      const emojiIdx = line1Buf.indexOf(Buffer.from("🎉", "utf8"));
      expect(emojiIdx).toBeGreaterThan(0);
      const splitPos = emojiIdx + 2;

      fs.writeFileSync(filePath, line1Buf.subarray(0, splitPos));
      const chunk1 = readTranscriptChunk(filePath, { offset: 0, remainder: Buffer.alloc(0) });
      expect(chunk1).not.toBeNull();
      expect(chunk1!.lines).toEqual([]);
      expect(chunk1!.nextOffset).toBe(splitPos);
      expect(chunk1!.nextRemainder.equals(line1Buf.subarray(0, splitPos))).toBe(true);

      fs.appendFileSync(filePath, Buffer.concat([line1Buf.subarray(splitPos), line2Buf]));
      const chunk2 = readTranscriptChunk(filePath, {
        offset: chunk1!.nextOffset,
        remainder: chunk1!.nextRemainder,
        ino: chunk1!.ino,
        dev: chunk1!.dev,
      });
      expect(chunk2).not.toBeNull();
      expect(chunk2!.reset).toBe(false);
      expect(chunk2!.lines).toEqual([line1, line2]);
      expect(chunk2!.lineByteStarts).toEqual([0, line1Buf.length]);
      expect(chunk2!.nextRemainder.length).toBe(0);
    });

    it("computes exact raw byte offsets when midLineSeek lands inside a multi-byte UTF-8 character", () => {
      const dir = makeTmpDir("rp-c09-midchar-");
      const filePath = path.join(dir, "midchar.jsonl");

      // Build a >512 KiB file where (size - AGY_TAIL_WINDOW_BYTES) falls strictly inside a 4-byte emoji
      const emojiLine = JSON.stringify({
        type: "user",
        uuid: "u-pad",
        timestamp: "2026-04-01T10:00:00.000Z",
        message: { role: "user", content: "🎉".repeat(600) },
      });
      const emojiLineBytes = Buffer.byteLength(`${emojiLine}\n`, "utf8");
      const repeatCount = Math.ceil((AGY_TAIL_WINDOW_BYTES + 20_000) / emojiLineBytes);
      const chunks: Buffer[] = [];
      let totalSize = 0;
      for (let i = 0; i < repeatCount; i++) {
        const line = JSON.stringify({
          type: "user",
          uuid: `u-${i}`,
          timestamp: new Date(1_770_000_000_000 + i * 1000).toISOString(),
          message: { role: "user", content: "🎉".repeat(600) },
        });
        const b = Buffer.from(`${line}\n`, "utf8");
        chunks.push(b);
        totalSize += b.length;
      }

      // Adjust the final line length by 0..3 bytes until (totalSize - AGY_TAIL_WINDOW_BYTES) lands on a UTF-8 continuation byte (0x80..0xbf)
      let fullBuf = Buffer.concat(chunks);
      let seekOffset = fullBuf.length - AGY_TAIL_WINDOW_BYTES;
      let pad = 0;
      while ((fullBuf[seekOffset]! & 0xc0) !== 0x80 && pad < 16) {
        pad += 1;
        const tailLine = Buffer.from(
          JSON.stringify({
            type: "assistant",
            uuid: "u-tail",
            timestamp: "2026-04-01T11:00:00.000Z",
            message: { role: "assistant", content: [{ type: "text", text: "X".repeat(pad) }] },
          }) + "\n",
          "utf8",
        );
        fullBuf = Buffer.concat([...chunks, tailLine]);
        seekOffset = fullBuf.length - AGY_TAIL_WINDOW_BYTES;
      }
      expect(fullBuf[seekOffset]! & 0xc0).toBe(0x80);
      fs.writeFileSync(filePath, fullBuf);

      const res = readTranscriptChunk(filePath, { offset: 0, remainder: Buffer.alloc(0) });
      expect(res).not.toBeNull();
      expect(res!.skippedLeadingBytes).toBe(true);
      expect(res!.lines.length).toBeGreaterThan(0);

      // Ground truth: first complete line starts immediately after the first 0x0a at or after seekOffset
      const expectedFirstStart = fullBuf.indexOf(0x0a, seekOffset) + 1;
      expect(res!.lineByteStarts[0]).toBe(expectedFirstStart);
      const expectedFirstLine = fullBuf
        .subarray(expectedFirstStart, fullBuf.indexOf(0x0a, expectedFirstStart))
        .toString("utf8");
      expect(res!.lines[0]).toBe(expectedFirstLine);

      // Verify ClaudeTranscriptReader's off:<byteStart> cursor points to exact line start and paginates earlier history cleanly
      const reader = new ClaudeTranscriptReader(filePath);
      const snap = reader.readSnapshot();
      expect(snap.truncated).toBe(true);
      expect(snap.historyBefore).toMatch(/^off:\d+$/);
      const earlier = reader.readEarlierHistory(snap.historyBefore!, 5);
      expect(earlier.entries).toHaveLength(5);
    });

    it("detects inode rotation even when the new file has size >= previous offset across all three readers", () => {
      const dir = makeTmpDir("rp-c09-inode-");

      // 1. ClaudeTranscriptReader
      const claudePath = path.join(dir, "claude.jsonl");
      fs.writeFileSync(
        claudePath,
        jsonl([
          {
            type: "user",
            uuid: "old-u1",
            timestamp: "2026-04-01T10:00:00.000Z",
            message: { role: "user", content: "Old Claude session" },
          },
        ]),
      );
      const claudeReader = new ClaudeTranscriptReader(claudePath);
      expect(claudeReader.readSnapshot().entries).toHaveLength(1);
      expect(claudeReader.getSessionTopic()).toBe("Old Claude session");

      const claudeTmp = path.join(dir, "claude.rotated.tmp");
      fs.writeFileSync(
        claudeTmp,
        jsonl([
          {
            type: "user",
            uuid: "new-u1",
            timestamp: "2026-04-01T11:00:00.000Z",
            message: { role: "user", content: "Rotated Claude session with longer payload " + "A".repeat(200) },
          },
        ]),
      );
      fs.renameSync(claudeTmp, claudePath);

      const claudeSnap2 = claudeReader.readSnapshot();
      expect(claudeSnap2.entries).toHaveLength(1);
      expect(claudeSnap2.entries[0]!.eid).toBe("claude:new-u1");
      expect(claudeReader.getSessionTopic()).toContain("Rotated Claude session");

      // 2. CodexTranscriptReader
      const codexPath = path.join(dir, "codex.jsonl");
      fs.writeFileSync(
        codexPath,
        jsonl([
          {
            timestamp: "2026-04-01T10:00:00.000Z",
            type: "event_msg",
            payload: { type: "user_message", message: "Old Codex session" },
          },
        ]),
      );
      const codexReader = new CodexTranscriptReader(codexPath);
      expect(codexReader.readSnapshot().entries).toHaveLength(1);
      expect(codexReader.getSessionTopic()).toBe("Old Codex session");

      const codexTmp = path.join(dir, "codex.rotated.tmp");
      fs.writeFileSync(
        codexTmp,
        jsonl([
          {
            timestamp: "2026-04-01T11:00:00.000Z",
            type: "event_msg",
            payload: { type: "user_message", message: "Rotated Codex session with longer payload " + "B".repeat(200) },
          },
        ]),
      );
      fs.renameSync(codexTmp, codexPath);

      const codexSnap2 = codexReader.readSnapshot();
      expect(codexSnap2.entries).toHaveLength(1);
      expect((codexSnap2.entries[0]!.msg as any).content[0].text).toContain("Rotated Codex session");
      expect(codexReader.getSessionTopic()).toContain("Rotated Codex session");

      // 3. AgyTranscriptReader
      const agyPath = path.join(dir, "transcript.jsonl");
      fs.writeFileSync(
        agyPath,
        jsonl([
          {
            step_index: 0,
            type: "USER_INPUT",
            created_at: "2026-04-01T10:00:00.000Z",
            content: "<USER_REQUEST>Old AGY session</USER_REQUEST>",
          },
        ]),
      );
      const agyReader = new AgyTranscriptReader(agyPath);
      expect(agyReader.readSnapshot().entries).toHaveLength(1);
      expect(agyReader.getSessionTopic()).toBe("Old AGY session");

      const agyTmp = path.join(dir, "agy.rotated.tmp");
      fs.writeFileSync(
        agyTmp,
        jsonl([
          {
            step_index: 0,
            type: "USER_INPUT",
            created_at: "2026-04-01T11:00:00.000Z",
            content: "<USER_REQUEST>Rotated AGY session with longer payload " + "C".repeat(200) + "</USER_REQUEST>",
          },
        ]),
      );
      fs.renameSync(agyTmp, agyPath);

      const agySnap2 = agyReader.readSnapshot();
      expect(agySnap2.entries).toHaveLength(1);
      expect((agySnap2.entries[0]!.msg as any).content[0].text).toContain("Rotated AGY session");
      expect(agyReader.getSessionTopic()).toContain("Rotated AGY session");
    });

    it("rejects symlinks in readTranscriptChunk and all three transcript readers", () => {
      const dir = makeTmpDir("rp-c09-symlink-");
      const realFile = path.join(dir, "real.jsonl");
      const linkFile = path.join(dir, "link.jsonl");
      fs.writeFileSync(
        realFile,
        jsonl([
          {
            type: "user",
            uuid: "u-secret",
            timestamp: "2026-04-01T10:00:00.000Z",
            message: { role: "user", content: "Secret target" },
          },
        ]),
      );
      fs.symlinkSync(realFile, linkFile);

      expect(readTranscriptChunk(linkFile, { offset: 0, remainder: Buffer.alloc(0) })).toBeNull();
      expect(new ClaudeTranscriptReader(linkFile).readSnapshot().entries).toEqual([]);
      expect(new CodexTranscriptReader(linkFile).readSnapshot().entries).toEqual([]);
      expect(new AgyTranscriptReader(linkFile).readSnapshot().entries).toEqual([]);
    });
  });

  describe("W-05: cross-chunk dedupe, tool correlation & Codex parity in earlier-history.ts", () => {
    it("correlates AGY PLANNER_RESPONSE tool_calls with GENERIC tool_result across a 256 KiB chunk boundary", () => {
      const dir = makeTmpDir("rp-w05-agy-");
      const filePath = path.join(dir, "agy-cross-chunk.jsonl");

      const rows: unknown[] = [
        {
          step_index: 0,
          type: "USER_INPUT",
          created_at: "2026-04-01T10:00:00.000Z",
          content: "<USER_REQUEST>Run tests</USER_REQUEST>",
        },
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: "2026-04-01T10:00:01.000Z",
          content: "Running tests",
          tool_calls: [{ id: "tc-agy-cross", name: "run_command", args: { CommandLine: '"npm test"' } }],
        },
      ];
      // Add ignored SYSTEM_MESSAGE padding (~10 KiB) or position the boundary so step 1 is in chunk 1 and step 2 is in chunk 2
      rows.push({
        step_index: 2,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-04-01T10:00:02.000Z",
        content: "All 42 tests passed",
      });
      // Append ~256 KiB of ignored SYSTEM_MESSAGE records after step 2 so step 2 falls strictly
      // at the start of reverse chunk 1 (last 256 KiB) while step 1 lies strictly in reverse chunk 2.
      let approxTailBytes = Buffer.byteLength(JSON.stringify(rows[rows.length - 1]) + "\n", "utf8");
      let idx = 3;
      while (approxTailBytes < 256 * 1024 - 120) {
        const rec = {
          step_index: idx,
          type: "SYSTEM_MESSAGE",
          created_at: new Date(1_775_037_600_000 + idx * 1000).toISOString(),
          content: `ignored-${idx}-${"X".repeat(16 * 1024)}`,
        };
        approxTailBytes += Buffer.byteLength(JSON.stringify(rec) + "\n", "utf8");
        rows.push(rec);
        idx++;
      }

      const text = jsonl(rows);
      fs.writeFileSync(filePath, text, "utf8");

      const page = readEarlierTranscriptPage({
        transcriptPath: filePath,
        format: "agy",
        beforeCursor: `off:${Buffer.byteLength(text, "utf8")}`,
        limit: 50,
        redact: false,
      });

      const toolResult = page.entries.find((e) => e.eid === "agy:2");
      expect(toolResult).toBeDefined();
      expect(toolResult!.msg).toMatchObject({
        role: "toolResult",
        toolCallId: "tc-agy-cross",
        toolName: "bash",
        isError: false,
      });
    });

    it("correlates Claude tool_use->tool_result and deduplicates compact_boundary+isCompactSummary across a 256 KiB chunk boundary", () => {
      const dir = makeTmpDir("rp-w05-claude-");
      const filePath = path.join(dir, "claude-cross-chunk.jsonl");

      const rows: unknown[] = [
        {
          type: "assistant",
          uuid: "a-tool",
          timestamp: "2026-04-01T10:00:00.000Z",
          message: {
            role: "assistant",
            content: [{ type: "tool_use", id: "toolu_cross", name: "Bash", input: { command: "git status" } }],
          },
        },
        {
          type: "system",
          subtype: "compact_boundary",
          uuid: "c-bound",
          timestamp: "2026-04-01T10:00:01.000Z",
          compactMetadata: { preTokens: 45_000 },
        },
      ];

      // Put enough ignored progress noise (~255 KiB) or newer entries so c-bound + a-tool are in chunk 1
      // while the duplicate isCompactSummary + tool_result are in chunk 2!
      const postBoundaryRows: unknown[] = [
        {
          type: "user",
          uuid: "c-dup-summary",
          isCompactSummary: true,
          timestamp: "2026-04-01T10:00:02.000Z",
          message: { role: "user", content: "Duplicate compaction summary within 5s" },
        },
        {
          type: "user",
          uuid: "u-tr",
          timestamp: "2026-04-01T10:00:03.000Z",
          message: {
            role: "user",
            content: [
              { type: "text", text: "Also check docs" },
              { type: "tool_result", tool_use_id: "toolu_cross", content: "clean tree" },
            ],
          },
        },
      ];

      let tailBytes = Buffer.byteLength(jsonl(postBoundaryRows), "utf8");
      let n = 0;
      while (tailBytes < 256 * 1024 - 200) {
        const rec = {
          type: "progress",
          uuid: `prog-${n++}`,
          timestamp: "2026-04-01T10:00:04.000Z",
          data: "P".repeat(16 * 1024),
        };
        postBoundaryRows.push(rec);
        tailBytes += Buffer.byteLength(JSON.stringify(rec) + "\n", "utf8");
      }

      const content = jsonl([...rows, ...postBoundaryRows]);
      fs.writeFileSync(filePath, content, "utf8");

      const page = readEarlierTranscriptPage({
        transcriptPath: filePath,
        format: "claude",
        beforeCursor: `off:${Buffer.byteLength(content, "utf8")}`,
        limit: 20,
        redact: false,
      });

      // Compaction must NOT be duplicated across the chunk boundary
      expect(page.entries.filter((e) => e.kind === "compaction")).toHaveLength(1);
      // tool_result must resolve real toolName ("bash") from chunk 1 AND appear before companion text block
      const trIdx = page.entries.findIndex((e) => e.eid === "claude:u-tr:tr:1");
      const txtIdx = page.entries.findIndex((e) => e.eid === "claude:u-tr:txt:0");
      expect(trIdx).toBeGreaterThanOrEqual(0);
      expect(txtIdx).toBeGreaterThan(trIdx);
      expect(page.entries[trIdx]!.msg).toMatchObject({
        role: "toolResult",
        toolCallId: "toolu_cross",
        toolName: "bash",
      });
    });

    it("supports Codex reasoning, exit-code error detection, cross-chunk dedupe/tool correlation, and live/pager EID parity", () => {
      const dir = makeTmpDir("rp-w05-codex-");
      const filePath = path.join(dir, "rollout-codex.jsonl");

      const preBoundary: unknown[] = [
        {
          timestamp: "2026-04-01T10:00:00.000Z",
          type: "response_item",
          payload: {
            type: "reasoning",
            summary: [{ type: "summary_text", text: "Planning the migration steps" }],
          },
        },
        {
          timestamp: "2026-04-01T10:00:01.000Z",
          type: "response_item",
          payload: {
            type: "function_call",
            call_id: "call_cross_1",
            name: "exec_command",
            arguments: JSON.stringify({ cmd: "npm test" }),
          },
        },
        {
          timestamp: "2026-04-01T10:00:02.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Cross-chunk duplicate user prompt" }],
          },
        },
      ];

      // Post-boundary records: duplicate event_msg user_message + tool outputs with exit codes + filler to exceed 256 KiB
      const postBoundary: unknown[] = [
        {
          timestamp: "2026-04-01T10:00:02.000Z",
          type: "event_msg",
          payload: { type: "user_message", message: "Cross-chunk duplicate user prompt" },
        },
        {
          timestamp: "2026-04-01T10:00:03.000Z",
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "call_cross_1",
            output: "Process exited with code 2\nOutput:\nTest suite failed",
          },
        },
        {
          timestamp: "2026-04-01T10:00:04.000Z",
          type: "response_item",
          payload: {
            type: "function_call",
            call_id: "call_ok_json",
            name: "exec_command",
            arguments: JSON.stringify({ cmd: "echo ok" }),
          },
        },
        {
          timestamp: "2026-04-01T10:00:05.000Z",
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "call_ok_json",
            output: JSON.stringify({ output: "exit code: 1 inside stdout", metadata: { exit_code: 0 } }),
          },
        },
        {
          timestamp: "2026-04-01T10:00:06.000Z",
          type: "response_item",
          payload: {
            type: "custom_tool_call",
            call_id: "call_neg_json",
            name: "apply_patch",
            input: "*** Begin Patch\n*** Update File: src/a.ts\n*** End Patch",
          },
        },
        {
          timestamp: "2026-04-01T10:00:07.000Z",
          type: "response_item",
          payload: {
            type: "custom_tool_call_output",
            call_id: "call_neg_json",
            output: JSON.stringify({ output: "killed", metadata: { exit_code: -9 } }),
          },
        },
      ];

      // Pad with ignored turn_context lines so postBoundary is ~256 KiB and forces a chunk split right between preBoundary and postBoundary
      let postBytes = Buffer.byteLength(jsonl(postBoundary), "utf8");
      while (postBytes < 256 * 1024 - 100) {
        const padRec = {
          timestamp: "2026-04-01T10:00:08.000Z",
          type: "turn_context",
          payload: { model: "gpt-5.4", pad: "T".repeat(16 * 1024) },
        };
        postBoundary.push(padRec);
        postBytes += Buffer.byteLength(JSON.stringify(padRec) + "\n", "utf8");
      }

      const latestRec = {
        timestamp: "2026-04-01T10:00:09.000Z",
        type: "event_msg",
        payload: { type: "agent_message", message: "Final summary" },
      };

      const content = jsonl([...preBoundary, ...postBoundary, latestRec]);
      fs.writeFileSync(filePath, content, "utf8");

      // Compare live CodexTranscriptReader EIDs against earlier-history pager EIDs
      const liveReader = new CodexTranscriptReader(filePath);
      const liveSnap = liveReader.readSnapshot();
      const latestLiveEntry = liveSnap.entries[liveSnap.entries.length - 1]!;
      expect(latestLiveEntry.eid).toMatch(/^codex:o\d+$/);

      // Page backward using bare live EID cursor (proves EID consistency between live reader and pager!)
      const page = readEarlierTranscriptPage({
        transcriptPath: filePath,
        format: "codex",
        beforeCursor: latestLiveEntry.eid,
        limit: 50,
        redact: false,
      });

      // Exact EID match with live reader for all earlier entries
      expect(page.entries.map((e) => e.eid)).toEqual(liveSnap.entries.slice(0, -1).map((e) => e.eid));

      // Reasoning block included when redact === false
      expect(page.entries[0]!.msg).toMatchObject({
        role: "assistant",
        content: [{ type: "thinking", thinking: "Planning the migration steps" }],
      });

      // Cross-chunk user duplicate was eliminated (only 1 user entry)
      expect(page.entries.filter((e) => e.kind === "user")).toHaveLength(1);

      // Cross-chunk tool correlation & exit-code error detection match CodexTranscriptReader
      const toolResults = page.entries.filter((e) => e.kind === "tool_result").map((e) => e.msg as any);
      expect(toolResults).toEqual([
        expect.objectContaining({ toolCallId: "call_cross_1", toolName: "bash", isError: true }),
        expect.objectContaining({ toolCallId: "call_ok_json", toolName: "bash", isError: false }),
        expect.objectContaining({ toolCallId: "call_neg_json", toolName: "edit", isError: true }),
      ]);

      // Redacted earlier page omits reasoning block and never leaks secret thinking text
      const redactedPage = readEarlierTranscriptPage({
        transcriptPath: filePath,
        format: "codex",
        beforeCursor: latestLiveEntry.eid,
        limit: 50,
        redact: true,
      });
      expect(JSON.stringify(redactedPage.entries)).not.toContain("Planning the migration steps");
      expect(redactedPage.entries).toHaveLength(page.entries.length - 1);
    });
  });

  describe("S-02: resetState() completeness in ClaudeTranscriptReader & CodexTranscriptReader", () => {
    it("resets lastCompactBoundaryAt and subagentObservedAt in ClaudeTranscriptReader on truncation/rotation", () => {
      const dir = makeTmpDir("rp-s02-claude-");
      const filePath = path.join(dir, "claude-reset.jsonl");
      const baseTs = 1_775_000_000_000;

      fs.writeFileSync(
        filePath,
        jsonl([
          {
            type: "system",
            subtype: "compact_boundary",
            uuid: "c-old",
            timestamp: baseTs,
            compactMetadata: { preTokens: 50_000 },
          },
          {
            type: "assistant",
            uuid: "a-old-sub",
            timestamp: baseTs + 100,
            message: {
              role: "assistant",
              content: [
                {
                  type: "tool_use",
                  id: "sub_reused_id",
                  name: "Agent",
                  input: { subagent_type: "worker", description: "Old worker", prompt: "A".repeat(400) },
                },
              ],
            },
          },
        ]),
      );

      const reader = new ClaudeTranscriptReader(filePath);
      reader.readSnapshot();
      expect(reader.hasRunningSubagents()).toBe(true);

      // Truncate file to a fresh session whose first line is an isCompactSummary within 5s of old compact_boundary
      // plus a fresh subagent reusing the same taskId.
      fs.writeFileSync(
        filePath,
        jsonl([
          {
            type: "user",
            uuid: "u-fresh-compact",
            isCompactSummary: true,
            timestamp: baseTs + 1000,
            message: { role: "user", content: "Fresh session compaction" },
          },
          {
            type: "assistant",
            uuid: "a-fresh-sub",
            timestamp: baseTs + 2000,
            message: {
              role: "assistant",
              content: [
                {
                  type: "tool_use",
                  id: "sub_reused_id",
                  name: "Agent",
                  input: { subagent_type: "worker", description: "Fresh worker", prompt: "Fresh" },
                },
              ],
            },
          },
        ]),
      );

      const snap = reader.readSnapshot();
      // If lastCompactBoundaryAt was NOT reset, u-fresh-compact (at baseTs + 1000) would have been silently dropped!
      expect(snap.entries.some((e) => e.kind === "compaction" && e.eid === "u-fresh-compact:compact")).toBe(true);
      expect(reader.getSubagents()).toHaveLength(1);
      expect(reader.getSubagents()[0]!.label).toBe("Fresh worker");
    });

    it("resets lastCompactionAt in CodexTranscriptReader on truncation/rotation", () => {
      const dir = makeTmpDir("rp-s02-codex-");
      const filePath = path.join(dir, "codex-reset.jsonl");
      const baseTs = 1_775_000_000_000;

      fs.writeFileSync(
        filePath,
        jsonl([
          {
            timestamp: baseTs,
            type: "compacted",
            payload: { summary: "Old session compaction " + "X".repeat(400) },
          },
        ]),
      );

      const reader = new CodexTranscriptReader(filePath);
      const snap1 = reader.readSnapshot();
      expect(snap1.entries.filter((e) => e.kind === "compaction")).toHaveLength(1);

      // Truncate file to a fresh session with a compaction at baseTs + 1000 (within 5s of old lastCompactionAt)
      fs.writeFileSync(
        filePath,
        jsonl([
          {
            timestamp: baseTs + 1000,
            type: "compacted",
            payload: { summary: "Fresh session compaction" },
          },
        ]),
      );

      const snap2 = reader.readSnapshot();
      // If lastCompactionAt was NOT reset, this fresh compaction would have been silently dropped!
      expect(snap2.entries).toHaveLength(1);
      expect(snap2.entries[0]!.kind).toBe("compaction");
      expect((snap2.entries[0]!.msg as any).summary).toBe("Fresh session compaction");
    });
  });
});
