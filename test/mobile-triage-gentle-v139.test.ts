import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Connection, type Transport, type TransportHandlers } from "../src/extension/connection.ts";
import { DESKTOP_RPC_COMMAND, DESKTOP_RPC_SCHEMA, DesktopRpcBridge } from "../src/extension/desktop-rpc.ts";
import { handleGentleControl } from "../src/extension/gentle-control.ts";
import { gentleAskUserChoice } from "../src/extension/prompts/adapters/gentle-ask-user-choice.ts";
import { gentleAskUserQuestion } from "../src/extension/prompts/adapters/gentle-ask-user-question.ts";
import { Broker } from "../src/extension/prompts/broker.ts";
import { Classifier } from "../src/extension/prompts/classify.ts";
import { createSealer } from "../src/extension/sealing.ts";
import { buildEarlierHistoryEntries, buildSnapshotEntries } from "../src/extension/snapshot.ts";
import { StatusTracker } from "../src/extension/status.ts";
import { AgyTranscriptReader } from "../src/host/agy-transcript.ts";
import { ClaudeTranscriptReader } from "../src/host/claude-transcript.ts";
import { CodexTranscriptReader } from "../src/host/codex-transcript.ts";
import { quotaSemanticSignature } from "../src/host/connection.ts";
import { BridgedAgentSession } from "../src/host/herdr-bridge.ts";
import { mapPiquotaJsonToMachineQuotas } from "../src/host/quota.ts";
import { generateMachineIdentity } from "../src/shared/e2e/identity.ts";
import { CAP_ENC, carriesSealedText, deriveContentKey, isSealed, openText, sealedAad } from "../src/shared/e2e/seal.ts";
import type { Envelope } from "../src/shared/protocol.ts";
import { AgyAcpSession } from "../src/host/backends/agy-acp.ts";
import { findTranscriptOffsetBeforeTail, readEarlierTranscriptPage } from "../src/host/bridge/earlier-history.ts";
import { Runtime } from "../src/extension/runtime.ts";
import { baseConfig, makeCtx, makePi } from "./helpers.ts";

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Phase 2 — PromptContext extraction, redaction, E2E sealing & QuotaWindow.unlimited", () => {
  it("extracts and clips PromptContext (<=500 chars) on gentle ask adapters and strips it under redactContent", () => {
    const longText = "x".repeat(650);
    const choicePrompt = gentleAskUserChoice.toPrompt({
      question: "Proceed with migration?",
      options: [
        { label: "Yes", description: "Run it", value: "yes" },
        { label: "No", description: "Skip", value: "no" },
      ],
      context: {
        happening: longText,
        done: "Backed up schema",
        risk: "Downtime 5s",
        recommendation: "Run off-peak",
        if_unanswered: "Paused until approved",
      },
    });
    expect(choicePrompt.context?.happening?.length).toBe(500);
    expect(choicePrompt.context?.done).toBe("Backed up schema");
    expect(choicePrompt.context?.ifUnanswered).toBe("Paused until approved");

    const qPrompt = gentleAskUserQuestion.toPrompt({
      questions: [
        {
          question: "Target env?",
          header: "Env",
          options: [
            { label: "Staging", description: "Safe" },
            { label: "Prod", description: "Live" },
          ],
        },
      ],
      context: { happening: "Preparing deploy", risk: "Affects live users" },
    });
    expect(qPrompt.context).toEqual({ happening: "Preparing deploy", risk: "Affects live users" });

    // Broker passes context when redact=false and strips completely when redact=true
    const sentOpen: any[] = [];
    const brokerPlain = new Broker({
      agentId: "m1:s1",
      send: (t, d) => {
        if (t === "prompt.open") sentOpen.push(d);
      },
      hasUI: false,
      classifier: new Classifier(),
      herdr: null,
      redact: () => false,
    });
    brokerPlain.openSpec(choicePrompt);
    expect(sentOpen[0].context).toEqual(choicePrompt.context);

    const sentRedacted: any[] = [];
    const brokerRedacted = new Broker({
      agentId: "m1:s1",
      send: (t, d) => {
        if (t === "prompt.open") sentRedacted.push(d);
      },
      hasUI: false,
      classifier: new Classifier(),
      herdr: null,
      redact: () => true,
    });
    brokerRedacted.openSpec(choicePrompt);
    expect(sentRedacted[0].context).toBeUndefined();
    expect(sentRedacted[0].title).toBe("[redacted]");
  });

  it("seals every non-null PromptContext field with AAD (machineKeyId, 'prompt.open', promptId) for single and multi-device", () => {
    const machine = generateMachineIdentity();
    const devA = generateMachineIdentity();
    const devB = generateMachineIdentity();
    const sealer = createSealer({
      identity: machine,
      pins: [
        { deviceId: "dev-a", pubkey: devA.pubkey },
        { deviceId: "dev-b", pubkey: devB.pubkey },
      ],
      savePins: () => {},
      ctx: () => ({
        agentId: "m1:s1",
        agentLabel: "Agent A",
        machineId: "m1",
        machineName: "PC",
        machineContext: "work",
      }),
    });

    const rawPrompt = {
      promptId: "p-ctx-1",
      agentId: "m1:s1",
      kind: "select",
      category: "question",
      title: "Run migration?",
      message: "Details here",
      context: {
        happening: "Schema v5 ready",
        done: "Tests green",
        risk: "Table lock",
        recommendation: "Apply now",
        ifUnanswered: "Blocked",
      },
      options: [{ id: "0", label: "Yes" }],
    };

    // Single trusted device -> top-level context sealed with AAD (machine.keyId, "prompt.open", promptId)
    sealer.updateDevices([{ deviceId: "dev-a", pubkey: devA.pubkey, caps: [CAP_ENC] }]);
    const single = sealer.sealPromptOpen(rawPrompt) as Record<string, any>;
    expect(single.sealedFor).toBe("dev-a");
    expect(carriesSealedText(single)).toBe(true);
    const keyA = deriveContentKey(devA.privateKeyPem, machine.pubkey, devA.keyId);
    const aad = sealedAad(machine.keyId, "prompt.open", "p-ctx-1");
    const wrongAad = sealedAad(machine.keyId, "prompt.open", "p-other");
    for (const [field, expected] of Object.entries(rawPrompt.context)) {
      const box = single.context[field];
      expect(isSealed(box), `context.${field} must be sealed`).toBe(true);
      expect(openText(keyA, box, aad)).toBe(expected);
      expect(openText(keyA, box, wrongAad)).toBeNull();
    }
    expect(carriesSealedText({ title: "plain", context: { risk: single.context.risk } })).toBe(true);
    expect(carriesSealedText({ title: "plain", context: { risk: "plain" } })).toBe(false);

    // Multi-device -> top-level context MUST be null (zero plaintext leak), each view seals context for its device
    sealer.updateDevices([
      { deviceId: "dev-a", pubkey: devA.pubkey, caps: [CAP_ENC] },
      { deviceId: "dev-b", pubkey: devB.pubkey, caps: [CAP_ENC] },
    ]);
    const multi = sealer.sealPromptOpen(rawPrompt) as Record<string, any>;
    expect(multi.sealedFor).toBeUndefined();
    expect(multi.context).toBeNull();
    expect(multi.sealedViews).toHaveLength(2);
    const viewB = multi.sealedViews.find((v: any) => v.deviceId === "dev-b");
    const keyB = deriveContentKey(devB.privateKeyPem, machine.pubkey, devB.keyId);
    expect(isSealed(viewB.context.happening)).toBe(true);
    expect(openText(keyB, viewB.context.happening, aad)).toBe("Schema v5 ready");
    expect(openText(keyA, viewB.context.happening, aad)).toBeNull();
  });

  it("maps QuotaWindow.unlimited from explicit boolean or note='unlimited' without failing when usedPercent is missing", () => {
    const quotas = mapPiquotaJsonToMachineQuotas({
      providers: [
        {
          family: "anthropic",
          label: "Claude Max",
          ok: true,
          windows: [
            { id: "session", label: "5h", usedPercent: null, remainingPercent: null, unlimited: true },
            { id: "extra", label: "Extra", note: "unlimited" },
            { id: "weekly", label: "7d", usedPercent: 42, remainingPercent: 58 },
          ],
        },
      ],
    });
    expect(quotas).toHaveLength(1);
    expect(quotas[0]!.windows[0]).toMatchObject({ id: "session", unlimited: true, usedPercent: 0, remainingPercent: 100 });
    expect(quotas[0]!.windows[1]).toMatchObject({ id: "extra", unlimited: true, note: "unlimited" });
    expect(quotas[0]!.windows[2]!.unlimited).toBeUndefined();

    const sig1 = quotaSemanticSignature(quotas);
    const toggled = [{ ...quotas[0]!, windows: quotas[0]!.windows.map((w, i) => (i === 0 ? { ...w, unlimited: false } : w)) }];
    expect(quotaSemanticSignature(toggled)).not.toBe(sig1);
  });

  it("emits detail on StatusTracker.error()", () => {
    const emitted: Array<{ status: string; detail?: string }> = [];
    const tracker = new StatusTracker(
      (status, detail) => emitted.push({ status, detail }),
      () => {},
    );
    tracker.error("Rate limit exceeded");
    expect(emitted).toEqual([{ status: "error", detail: "Rate limit exceeded" }]);
  });
});

describe("Phase 3 — Stateless Pre-Compaction Earlier History & Pinning Guard", () => {
  it("enforces Connection.checkInboundControlAllowed on agent.history.earlier before routing", () => {
    const machine = generateMachineIdentity();
    const devA = generateMachineIdentity();
    const sealer = createSealer({
      identity: machine,
      pins: [{ deviceId: "dev-a", pubkey: devA.pubkey }],
      savePins: () => {},
      ctx: () => ({
        agentId: "m1:s1",
        agentLabel: "Agent",
        machineId: "m1",
        machineName: "PC",
        machineContext: "work",
      }),
    });

    let handlers!: TransportHandlers;
    const sent: Envelope[] = [];
    const forwarded: Envelope[] = [];
    const conn = new Connection({
      relayUrl: "http://127.0.0.1:9999",
      token: "tok",
      agentId: "m1:s1",
      instance: "inst-1",
      sealer,
      makeHello: () => ({}),
      onWelcome: (w) => sealer.updateDevices(w.devices, { trustFirstUse: true }),
      onMessage: (env) => forwarded.push(env),
      transportFactory: (_name, h): Transport => {
        handlers = h;
        return {
          name: "ws",
          start: () => h.onOpen(),
          send: (env) => {
            sent.push(env);
            return true;
          },
          close: () => {},
        };
      },
    });
    conn.start();
    handlers.onMessage({
      v: 1,
      t: "agent.welcome",
      ts: Date.now(),
      d: { serverTime: Date.now(), lastSeq: 0, pendingAnswers: [], devices: [{ deviceId: "dev-a", pubkey: devA.pubkey, caps: [CAP_ENC] }] },
    });

    // Untrusted device must be rejected fail-closed with error: "device_not_trusted"
    handlers.onMessage({
      v: 1,
      t: "agent.history.earlier",
      ts: Date.now(),
      d: { reqId: "req-bad", deviceId: "dev-evil", beforeCursor: "e10", limit: 20 },
    });
    expect(forwarded).toHaveLength(0);
    const rej = sent.find((e) => e.t === "agent.history.earlier.result" && e.d.reqId === "req-bad");
    expect(rej?.d).toEqual({ reqId: "req-bad", entries: [], hasMore: false, error: "device_not_trusted" });

    // Trusted pinned device passes through to onMessage
    handlers.onMessage({
      v: 1,
      t: "agent.history.earlier",
      ts: Date.now(),
      d: { reqId: "req-ok", deviceId: "dev-a", beforeCursor: "e10", limit: 20 },
    });
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]!.t).toBe("agent.history.earlier");
    conn.stop();
  });

  it("pages Pi getBranch() backward past compaction boundaries, caps bytes/limit, and honors redactContent", () => {
    const branch: any[] = [];
    for (let i = 1; i <= 250; i++) {
      if (i === 100) {
        branch.push({ type: "compaction", id: `e${i}`, timestamp: i * 1000, summary: "Pre-compaction summary" });
      } else {
        branch.push({
          type: "message",
          id: `e${i}`,
          timestamp: i * 1000,
          message: { role: i % 2 === 1 ? "user" : "assistant", content: [{ type: "text", text: `Turn ${i}` }] },
        });
      }
    }

    const snap = buildSnapshotEntries(branch, false);
    expect(snap.truncated).toBe(true);
    expect(snap.entries).toHaveLength(200);
    expect(snap.historyBefore).toBe("e51");

    const page1 = buildEarlierHistoryEntries(branch, snap.historyBefore!, false, 30);
    expect(page1.entries).toHaveLength(30);
    expect(page1.entries[0]!.eid).toBe("e21");
    expect(page1.entries[29]!.eid).toBe("e50");
    expect(page1.hasMore).toBe(true);
    expect(page1.historyBefore).toBe("e21");

    const page2 = buildEarlierHistoryEntries(branch, page1.historyBefore!, false, 50);
    expect(page2.entries).toHaveLength(20);
    expect(page2.entries[0]!.eid).toBe("e1");
    expect(page2.entries[19]!.eid).toBe("e20");
    expect(page2.hasMore).toBe(false);
    expect(page2.historyBefore).toBeNull();

    // Redaction produces { role } stubs without leaking plaintext
    const redacted = buildEarlierHistoryEntries(branch, "e102", true, 5);
    expect(redacted.entries.map((e) => e.eid)).toEqual(["e97", "e98", "e99", "e100", "e101"]);
    expect(redacted.entries[3]).toMatchObject({ eid: "e100", kind: "compaction", msg: {} });
    expect(redacted.entries[0]).toMatchObject({ eid: "e97", kind: "user", msg: { role: "user" } });
    expect(JSON.stringify(redacted.entries)).not.toContain("Turn 97");
    expect(JSON.stringify(redacted.entries)).not.toContain("Pre-compaction summary");

    // Byte budget cap (<= 180 KB)
    const bigBranch = Array.from({ length: 40 }, (_, i) => ({
      type: "message",
      id: `b${i + 1}`,
      timestamp: (i + 1) * 1000,
      message: { role: "assistant", content: [{ type: "text", text: "Z".repeat(20_000) }] },
    }));
    const bounded = buildEarlierHistoryEntries(bigBranch, "b40", false, 200, 180_000);
    expect(Buffer.byteLength(JSON.stringify(bounded.entries), "utf8")).toBeLessThanOrEqual(180_000);
    expect(bounded.hasMore).toBe(true);
  });

  it("reads AGY, Claude Code, and Codex transcripts statelessly without mutating live reader state", () => {
    const dir = makeTmp("rp-earlier-jsonl-");

    // 1. AGY transcript (220 steps + checkpoint)
    const agyFile = path.join(dir, "agy.jsonl");
    const agyLines: string[] = [];
    for (let i = 0; i < 220; i++) {
      if (i === 10) {
        agyLines.push(JSON.stringify({ step_index: i, type: "CHECKPOINT", status: "DONE", content: "Compacted earlier" }));
      } else {
        agyLines.push(
          JSON.stringify({
            step_index: i,
            type: i % 2 === 0 ? "USER_INPUT" : "PLANNER_RESPONSE",
            created_at: new Date(1_700_000_000_000 + i * 1000).toISOString(),
            content: i % 2 === 0 ? `<USER_REQUEST>AGY msg ${i}</USER_REQUEST>` : `AGY reply ${i}`,
          }),
        );
      }
    }
    fs.writeFileSync(agyFile, agyLines.join("\n") + "\n");
    const agyReader = new AgyTranscriptReader(agyFile, () => false);
    const agySnap = agyReader.readSnapshot();
    expect(agySnap.truncated).toBe(true);
    expect(agySnap.historyBefore).toBeTruthy();
    const savedAgyOffset = agyReader.byteOffset;

    const agyPage = agyReader.readEarlierHistory(agySnap.historyBefore!, 50);
    expect(agyReader.byteOffset).toBe(savedAgyOffset);
    expect(agyPage.entries.length).toBe(20);
    expect(agyPage.entries[0]!.eid).toBe("agy:0");
    expect(agyPage.entries.some((e) => e.kind === "compaction")).toBe(true);
    expect(agyPage.hasMore).toBe(false);

    // Redacted AGY reader emits stubs with zero leaked prose
    const agyRedacted = new AgyTranscriptReader(agyFile, () => true);
    const agyRedactedPage = agyRedacted.readEarlierHistory(agySnap.historyBefore!, 50);
    expect(agyRedactedPage.entries.length).toBe(20);
    expect(JSON.stringify(agyRedactedPage.entries)).not.toContain("AGY msg");

    // 1b. AGY ACP tail boundary calculation must point strictly before the retained 200-entry tail (never EOF)
    const acpTailCursor = findTranscriptOffsetBeforeTail({
      transcriptPath: agyFile,
      format: "agy",
      tailCount: 200,
      redact: false,
    });
    expect(acpTailCursor).toMatch(/^off:\d+$/);
    const acpEarlierPage = readEarlierTranscriptPage({
      transcriptPath: agyFile,
      format: "agy",
      beforeCursor: acpTailCursor!,
      limit: 50,
      redact: false,
    });
    expect(acpEarlierPage.entries.length).toBe(20);
    expect(acpEarlierPage.entries[0]!.eid).toBe("agy:0");
    expect(acpEarlierPage.entries[19]!.eid).toBe("agy:19");
    expect(acpEarlierPage.hasMore).toBe(false);
    // When retained tail covers the entire transcript, no earlier cursor is emitted
    expect(
      findTranscriptOffsetBeforeTail({
        transcriptPath: agyFile,
        format: "agy",
        tailCount: 220,
        redact: false,
      }),
    ).toBeNull();

    // 2. Claude Code transcript (220 entries)
    const claudeFile = path.join(dir, "claude.jsonl");
    const claudeLines: string[] = [];
    for (let i = 0; i < 220; i++) {
      claudeLines.push(
        JSON.stringify({
          type: i % 2 === 0 ? "user" : "assistant",
          uuid: `u-${i}`,
          timestamp: new Date(1_700_000_000_000 + i * 1000).toISOString(),
          message: { role: i % 2 === 0 ? "user" : "assistant", content: `Claude msg ${i}` },
        }),
      );
    }
    fs.writeFileSync(claudeFile, claudeLines.join("\n") + "\n");
    const claudeReader = new ClaudeTranscriptReader(claudeFile, () => false);
    const claudeSnap = claudeReader.readSnapshot();
    expect(claudeSnap.truncated).toBe(true);
    expect(claudeSnap.historyBefore).toBeTruthy();
    const savedClaudeOffset = claudeReader.byteOffset;

    const claudePage = claudeReader.readEarlierHistory(claudeSnap.historyBefore!, 10);
    expect(claudeReader.byteOffset).toBe(savedClaudeOffset);
    expect(claudePage.entries).toHaveLength(10);
    expect(claudePage.entries[0]!.eid).toBe("claude:u-10");
    expect(claudePage.hasMore).toBe(true);
    expect(claudePage.historyBefore).toMatch(/^off:\d+$/);

    const claudePage2 = claudeReader.readEarlierHistory(claudePage.historyBefore!, 20);
    expect(claudePage2.entries).toHaveLength(10);
    expect(claudePage2.entries[0]!.eid).toBe("claude:u-0");
    expect(claudePage2.hasMore).toBe(false);

    // 3. Codex transcript (220 entries)
    const codexFile = path.join(dir, "codex.jsonl");
    const codexLines: string[] = [];
    for (let i = 0; i < 220; i++) {
      codexLines.push(
        JSON.stringify({
          type: "event_msg",
          timestamp: new Date(1_700_000_000_000 + i * 1000).toISOString(),
          payload: { type: i % 2 === 0 ? "user_message" : "agent_message", message: `Codex msg ${i}` },
        }),
      );
    }
    fs.writeFileSync(codexFile, codexLines.join("\n") + "\n");
    const codexReader = new CodexTranscriptReader(codexFile, () => false);
    const codexSnap = codexReader.readSnapshot();
    expect(codexSnap.truncated).toBe(true);
    expect(codexSnap.historyBefore).toBeTruthy();
    const savedCodexOffset = codexReader.byteOffset;

    const codexPage = codexReader.readEarlierHistory(codexSnap.historyBefore!, 50);
    expect(codexReader.byteOffset).toBe(savedCodexOffset);
    expect(codexPage.entries).toHaveLength(20);
    expect(codexPage.hasMore).toBe(false);
  });

  it("preserves all sibling entries from a multi-block Claude JSONL line when paging cuts mid-line (JD-02)", () => {
    const dir = makeTmp("rp-claude-multiblock-");
    const claudeFile = path.join(dir, "claude-multiblock.jsonl");
    const earlierLine = JSON.stringify({
      type: "user",
      uuid: "u-earlier",
      timestamp: "2026-01-01T00:00:01.000Z",
      message: { role: "user", content: "Earlier prompt" },
    });
    const multiBlockLine = JSON.stringify({
      type: "user",
      uuid: "u-multi",
      timestamp: "2026-01-01T00:00:02.000Z",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "tc-1", content: "result 1" },
          { type: "tool_result", tool_use_id: "tc-2", content: "result 2" },
          { type: "tool_result", tool_use_id: "tc-3", content: "result 3" },
          { type: "text", text: "Follow-up user text" },
        ],
      },
    });
    const newestLine = JSON.stringify({
      type: "assistant",
      uuid: "u-newest",
      timestamp: "2026-01-01T00:00:03.000Z",
      message: { role: "assistant", content: [{ type: "text", text: "Latest reply" }] },
    });
    fs.writeFileSync(claudeFile, `${earlierLine}\n${multiBlockLine}\n${newestLine}\n`);

    const multiBlockByteStart = Buffer.byteLength(`${earlierLine}\n`, "utf8");

    // Page 1 before newest entry with limit 2 cuts mid-line inside `u-multi`:
    // MUST emit anchored `off:<byteStart>:<eid>` cursor so earlier siblings in `u-multi` are preserved without EOF scan.
    const page1 = readEarlierTranscriptPage({
      transcriptPath: claudeFile,
      format: "claude",
      beforeCursor: "claude:u-newest",
      limit: 2,
      redact: false,
    });
    expect(page1.entries.map((e) => e.eid)).toEqual(["claude:u-multi:tr:2", "claude:u-multi:txt:3"]);
    expect(page1.hasMore).toBe(true);
    expect(page1.historyBefore).toBe(`off:${multiBlockByteStart}:claude:u-multi:tr:2`);

    // Page 2 resumes from the anchored mid-line cursor and yields the remaining 2 earlier siblings from `u-multi`.
    const page2 = readEarlierTranscriptPage({
      transcriptPath: claudeFile,
      format: "claude",
      beforeCursor: page1.historyBefore!,
      limit: 2,
      redact: false,
    });
    expect(page2.entries.map((e) => e.eid)).toEqual(["claude:u-multi:tr:0", "claude:u-multi:tr:1"]);
    expect(page2.hasMore).toBe(true);
    expect(page2.historyBefore).toBe(`off:${multiBlockByteStart}`);

    // Page 3 crosses to the earlier line at byteStart 0.
    const page3 = readEarlierTranscriptPage({
      transcriptPath: claudeFile,
      format: "claude",
      beforeCursor: page2.historyBefore!,
      limit: 2,
      redact: false,
    });
    expect(page3.entries.map((e) => e.eid)).toEqual(["claude:u-earlier"]);
    expect(page3.hasMore).toBe(false);
    expect(page3.historyBefore).toBeNull();

    // Combining pages in chronological order yields all 4 multi-block entries + earlier entry with zero drops.
    const combined = [...page3.entries, ...page2.entries, ...page1.entries].map((e) => e.eid);
    expect(combined).toEqual([
      "claude:u-earlier",
      "claude:u-multi:tr:0",
      "claude:u-multi:tr:1",
      "claude:u-multi:tr:2",
      "claude:u-multi:txt:3",
    ]);
  });

  it("recovers earlier siblings and preceding history across a >8 MiB tail via anchored off:<byteStart>:<eid> cursor (R1-01)", () => {
    const dir = makeTmp("rp-claude-multiblock-deep-");
    const claudeFile = path.join(dir, "claude-deep.jsonl");
    const earlierLine = JSON.stringify({
      type: "user",
      uuid: "u-earlier",
      timestamp: "2026-01-01T00:00:01.000Z",
      message: { role: "user", content: "Oldest prompt before deep tail" },
    });
    const multiBlockLine = JSON.stringify({
      type: "user",
      uuid: "u-multi",
      timestamp: "2026-01-01T00:00:02.000Z",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "tc-1", content: "result 1" },
          { type: "tool_result", tool_use_id: "tc-2", content: "result 2" },
          { type: "tool_result", tool_use_id: "tc-3", content: "result 3" },
          { type: "text", text: "Follow-up user text" },
        ],
      },
    });
    const prefix = `${earlierLine}\n${multiBlockLine}\n`;
    const multiBlockByteStart = Buffer.byteLength(`${earlierLine}\n`, "utf8");
    const afterMultiBlockOffset = Buffer.byteLength(prefix, "utf8");

    // Append > 8 MiB (exceeding MAX_REVERSE_SCAN_BYTES) of newer padding after the multi-block line.
    const padChunk = "P".repeat(128 * 1024);
    const padLines: string[] = [];
    for (let i = 0; i < 68; i++) {
      padLines.push(
        JSON.stringify({
          type: "assistant",
          uuid: `u-pad-${i}`,
          timestamp: new Date(1_767_225_610_000 + i * 1000).toISOString(),
          message: { role: "assistant", content: [{ type: "text", text: padChunk }] },
        }),
      );
    }
    const padding = padLines.join("\n") + "\n";
    expect(Buffer.byteLength(padding, "utf8")).toBeGreaterThan(8 * 1024 * 1024);
    fs.writeFileSync(claudeFile, prefix + padding);

    // Confirm a bare eid cursor fails because the target line is > 8 MiB before EOF.
    const bareScan = readEarlierTranscriptPage({
      transcriptPath: claudeFile,
      format: "claude",
      beforeCursor: "claude:u-multi:tr:2",
      limit: 10,
      redact: false,
    });
    expect(bareScan).toEqual({ entries: [], historyBefore: null, hasMore: false });

    // Page 1 starts just after the multi-block line with limit 2 -> cuts mid-line inside `u-multi`.
    const page1 = readEarlierTranscriptPage({
      transcriptPath: claudeFile,
      format: "claude",
      beforeCursor: `off:${afterMultiBlockOffset}`,
      limit: 2,
      redact: false,
    });
    expect(page1.entries.map((e) => e.eid)).toEqual(["claude:u-multi:tr:2", "claude:u-multi:txt:3"]);
    expect(page1.hasMore).toBe(true);
    expect(page1.historyBefore).toBe(`off:${multiBlockByteStart}:claude:u-multi:tr:2`);
    expect(Buffer.byteLength(page1.historyBefore!, "utf8")).toBeLessThanOrEqual(256);

    // Next page using the anchored cursor directly reads the line at byteStart and recovers ALL earlier siblings + preceding history.
    const page2 = readEarlierTranscriptPage({
      transcriptPath: claudeFile,
      format: "claude",
      beforeCursor: page1.historyBefore!,
      limit: 10,
      redact: false,
    });
    expect(page2.entries.map((e) => e.eid)).toEqual([
      "claude:u-earlier",
      "claude:u-multi:tr:0",
      "claude:u-multi:tr:1",
    ]);
    expect(page2.hasMore).toBe(false);
    expect(page2.historyBefore).toBeNull();

    // Missing eid in an anchored cursor falls back safely to reading strictly before byteStart.
    const fallback = readEarlierTranscriptPage({
      transcriptPath: claudeFile,
      format: "claude",
      beforeCursor: `off:${multiBlockByteStart}:claude:nonexistent`,
      limit: 10,
      redact: false,
    });
    expect(fallback.entries.map((e) => e.eid)).toEqual(["claude:u-earlier"]);
    expect(fallback.hasMore).toBe(false);
  });

  it("OpenCode bridged session cleanly returns empty earlier history", () => {
    let handlers!: TransportHandlers;
    const sent: Envelope[] = [];
    const session = new BridgedAgentSession(
      {
        agent: "opencode",
        sessionId: "oc-1",
        status: "idle",
        cwd: process.cwd(),
        paneId: "pane-oc",
        tabId: null,
        workspaceId: null,
        title: "OpenCode",
        stateChangeSeq: 1,
      },
      {
        relayUrl: "http://127.0.0.1:9999",
        machineId: "m1",
        token: "tok",
        cfg: baseConfig("http://127.0.0.1:9999"),
        herdrSession: null,
        runner: async () => ({ code: 0, stdout: "", stderr: "" }),
        sealer: null,
        connectionFactory: (o) =>
          new Connection({
            ...o,
            transportFactory: (_name, h): Transport => {
              handlers = h;
              return {
                name: "ws",
                start: () => h.onOpen(),
                send: (env) => {
                  sent.push(env);
                  return true;
                },
                close: () => {},
              };
            },
          }),
      },
    );
    handlers.onMessage({ v: 1, t: "agent.welcome", ts: Date.now(), d: { serverTime: Date.now(), lastSeq: 0, pendingAnswers: [] } });
    handlers.onMessage({ v: 1, t: "agent.history.earlier", ts: Date.now(), d: { reqId: "oc-req", beforeCursor: "pane:latest", limit: 20 } });

    const res = sent.find((e) => e.t === "agent.history.earlier.result" && e.d.reqId === "oc-req");
    expect(res?.d).toEqual({ reqId: "oc-req", entries: [], historyBefore: null, hasMore: false });
    session.stop();
  });

  it("rejects symlinks in stateless JSONL reader and handles Runtime error/earlier-history and AgyAcp brain transcript", async () => {
    const dir = makeTmp("rp-symlink-and-acp-");
    const realFile = path.join(dir, "real.jsonl");
    const linkFile = path.join(dir, "link.jsonl");
    fs.writeFileSync(
      realFile,
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>secret</USER_REQUEST>" }) + "\n",
    );
    fs.symlinkSync(realFile, linkFile);
    expect(
      readEarlierTranscriptPage({ transcriptPath: linkFile, format: "agy", beforeCursor: "off:100", redact: false }),
    ).toEqual({ entries: [], historyBefore: null, hasMore: false });

    // Runtime lastError + redaction + agent.history.earlier
    let rtHandlers!: TransportHandlers;
    const rtSent: Envelope[] = [];
    const branch = [
      { type: "message", id: "e1", timestamp: 1000, message: { role: "user", content: [{ type: "text", text: "First" }] } },
      { type: "compaction", id: "e2", timestamp: 2000, summary: "Compacted" },
      { type: "message", id: "e3", timestamp: 3000, message: { role: "assistant", content: [{ type: "text", text: "Latest" }] } },
    ];
    const f = makePi([]);
    const ctx = makeCtx({ branch });
    const cfg = baseConfig("http://127.0.0.1:9999");
    const rt = new Runtime(
      f.pi,
      ctx,
      cfg,
      { launcher: "pi", herdr: null, isGentleChild: false, term: "xterm" } as any,
      "startup",
      {
        connectionFactory: (o) =>
          new Connection({
            ...o,
            transportFactory: (_name, h): Transport => {
              rtHandlers = h;
              return {
                name: "ws",
                start: () => h.onOpen(),
                send: (env) => {
                  rtSent.push(env);
                  return true;
                },
                close: () => {},
              };
            },
          }),
      },
    );
    rt.start();
    rtHandlers.onMessage({ v: 1, t: "agent.welcome", ts: Date.now(), d: { serverTime: Date.now(), lastSeq: 0, pendingAnswers: [] } });
    rt.forward("message_end", { message: { role: "assistant", stopReason: "error", errorMessage: "API 529 overloaded" } }, ctx);
    expect(rt.makeHello().lastError).toBe("API 529 overloaded");
    expect(rtSent.some((e) => e.t === "agent.status" && e.d.status === "error" && e.d.detail === "API 529 overloaded")).toBe(true);
    rt.forward("agent_start", {}, ctx);
    expect(rt.makeHello().lastError).toBeUndefined();

    rtHandlers.onMessage({ v: 1, t: "agent.history.earlier", ts: Date.now(), d: { reqId: "pi-eh-1", beforeCursor: "e3", limit: 10 } });
    const piRes = rtSent.find((e) => e.t === "agent.history.earlier.result" && e.d.reqId === "pi-eh-1");
    expect(piRes?.d.entries.map((e: any) => e.eid)).toEqual(["e1", "e2"]);
    expect(piRes?.d.hasMore).toBe(false);
    await rt.dispose();

    // AgyAcpSession with confined brain transcript.jsonl delegates statelessly
    const fakeHome = makeTmp("rp-acp-home-");
    const convId = "12345678-1234-1234-1234-123456789abc";
    const brainLogs = path.join(fakeHome, ".gemini", "antigravity-cli", "brain", convId, ".system_generated", "logs");
    fs.mkdirSync(brainLogs, { recursive: true });
    const brainTranscript = path.join(brainLogs, "transcript.jsonl");
    const line1 = JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>Before compact</USER_REQUEST>" }) + "\n";
    const line2 = JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "Old reply" }) + "\n";
    fs.writeFileSync(brainTranscript, line1 + line2);

    let acpHandlers!: TransportHandlers;
    const acpSent: Envelope[] = [];
    const acpSession = new AgyAcpSession({
      spawnId: "sp-1",
      cwd: dir,
      name: "ACP test",
      relayUrl: "http://127.0.0.1:9999",
      machineId: "m1",
      token: "tok",
      cfg: baseConfig("http://127.0.0.1:9999"),
      homeDir: fakeHome,
      sealer: null,
      connectionFactory: (o) =>
        new Connection({
          ...o,
          transportFactory: (_name, h): Transport => {
            acpHandlers = h;
            return {
              name: "ws",
              start: () => h.onOpen(),
              send: (env) => {
                acpSent.push(env);
                return true;
              },
              close: () => {},
            };
          },
        }),
    });
    // Set initialized ACP sessionId & open connection without spawning real `agy`
    (acpSession as any).sessionId = convId;
    (acpSession as any).conn.start();
    acpHandlers.onMessage({ v: 1, t: "agent.welcome", ts: Date.now(), d: { serverTime: Date.now(), lastSeq: 0, pendingAnswers: [] } });
    acpHandlers.onMessage({
      v: 1,
      t: "agent.history.earlier",
      ts: Date.now(),
      d: { reqId: "acp-eh-1", beforeCursor: `off:${Buffer.byteLength(line1 + line2, "utf8")}`, limit: 10 },
    });
    const acpRes = acpSent.find((e) => e.t === "agent.history.earlier.result" && e.d.reqId === "acp-eh-1");
    expect(acpRes?.d.entries.map((e: any) => e.eid)).toEqual(["agy:0", "agy:1"]);
    expect(acpRes?.d.hasMore).toBe(false);

    // When brain transcript does not exist, AgyAcpSession returns empty
    (acpSession as any).sessionId = "00000000-0000-0000-0000-000000000000";
    acpHandlers.onMessage({
      v: 1,
      t: "agent.history.earlier",
      ts: Date.now(),
      d: { reqId: "acp-eh-2", beforeCursor: "off:100", limit: 10 },
    });
    const acpEmpty = acpSent.find((e) => e.t === "agent.history.earlier.result" && e.d.reqId === "acp-eh-2");
    expect(acpEmpty?.d).toEqual({ reqId: "acp-eh-2", entries: [], historyBefore: null, hasMore: false });
    acpSession.stop();
  });
});

describe("Phase 5 — Gentle Shell Profiles v2 (get_profile_editor, save_profile, honest get_queue)", () => {
  function makeRpcHarness(responder: (method: string, params: Record<string, any>) => { ok: boolean; data?: any; error?: any }) {
    const bridge = new DesktopRpcBridge();
    const calls: Array<{ method: string; params: Record<string, any> }> = [];
    const pi = {
      events: { emit: () => {}, on: () => () => {} },
      getCommands: () => [{ name: "gentle:desktop", source: "extension" }],
      sendUserMessage: (content: string) => {
        if (!content.startsWith(`${DESKTOP_RPC_COMMAND} `)) return;
        const req = JSON.parse(content.slice(DESKTOP_RPC_COMMAND.length + 1));
        calls.push({ method: req.method, params: req.params });
        const resp = responder(req.method, req.params);
        queueMicrotask(() => {
          bridge.onWidget([
            JSON.stringify({
              schema: DESKTOP_RPC_SCHEMA,
              requestId: req.requestId,
              ok: resp.ok,
              ...(resp.data !== undefined ? { data: resp.data } : {}),
              ...(resp.error !== undefined ? { error: resp.error } : {}),
            }),
          ]);
        });
      },
    };
    return { bridge, pi, calls };
  }

  it("bundles config, agent definitions, binding, and model thinkingLevelMap in get_profile_editor", async () => {
    const { bridge, pi } = makeRpcHarness((method, params) => {
      if (method === "get_config" && params.store === "profiles") {
        return {
          ok: true,
          data: {
            revision: "rev-42",
            value: {
              active: "deep",
              profiles: { deep: { orchestrator: { model: "anthropic/claude-opus-4" } } },
              workflow: { orchestratorMode: "sdd" },
            },
          },
        };
      }
      if (method === "list_agent_definitions") {
        return {
          ok: true,
          data: {
            definitions: [{ name: "build", role: "Builder", job: "Build", defaultModel: "openai/gpt-5.4", defaultThinking: "high" }],
          },
        };
      }
      if (method === "get_profile_binding") {
        return {
          ok: true,
          data: { session: "deep", default: "fast", repo: null, effective: "deep", source: "session" },
        };
      }
      return { ok: false, error: { code: "unsupported_method", message: "unknown" } };
    });

    const ctx = {
      model: { provider: "anthropic", id: "claude-opus-4" },
      modelRegistry: {
        getAvailable: () => [
          {
            provider: "anthropic",
            id: "claude-opus-4",
            name: "Claude Opus 4",
            reasoning: true,
            thinkingLevelMap: { low: "low", high: "high", max: "max" },
          },
        ],
      },
    };

    const res = await handleGentleControl(
      pi as any,
      ctx,
      { reqId: "pe-1", deviceId: "d1", action: "get_profile_editor" },
      { redactContent: false, desktopRpc: bridge },
    );
    expect(res.ok).toBe(true);
    expect(res.profileEditor).toMatchObject({
      canEdit: true,
      active: "deep",
      revision: "rev-42",
      binding: { session: "deep", default: "fast", effective: "deep", source: "session" },
      profiles: { deep: { orchestrator: { model: "anthropic/claude-opus-4" } } },
      agentDefinitions: [{ name: "build", role: "Builder", job: "Build" }],
      models: [{ provider: "anthropic", id: "claude-opus-4", reasoning: true, thinkingLevelMap: { low: "low", high: "high", max: "max" } }],
    });
    bridge.dispose();
  });

  it("falls back cleanly with canEdit:false and disk profiles.json when desktop RPC is unavailable or unsupported", async () => {
    const cfgHome = makeTmp("rp-profiles-disk-");
    fs.writeFileSync(
      path.join(cfgHome, "profiles.json"),
      JSON.stringify({ active: "local-dev", profiles: { "local-dev": { build: { model: "openai/gpt-5.4" } } } }),
    );
    const ctx = {
      modelRegistry: { getAvailable: () => [{ provider: "openai", id: "gpt-5.4", name: "GPT-5.4", reasoning: true }] },
    };

    // Case 1: /gentle:desktop unregistered
    const piNoCmd = { events: { emit: () => {} }, getCommands: () => [], sendUserMessage: vi.fn() };
    const fallback1 = await handleGentleControl(
      piNoCmd as any,
      ctx,
      { reqId: "pe-fb1", deviceId: "d1", action: "get_profile_editor" },
      { redactContent: false, env: { GENTLE_SHELL_CONFIG_HOME: cfgHome }, homeDir: cfgHome },
    );
    expect(fallback1.ok).toBe(true);
    expect(fallback1.profileEditor?.canEdit).toBe(false);
    expect(fallback1.profileEditor?.active).toBe("local-dev");
    expect(fallback1.profileEditor?.profiles).toHaveProperty("local-dev");
    expect(fallback1.profileEditor?.models).toHaveLength(1);

    // Case 2: get_config returns unsupported_method
    const { bridge, pi } = makeRpcHarness(() => ({ ok: false, error: { code: "unsupported_method", message: "old version" } }));
    const fallback2 = await handleGentleControl(
      pi as any,
      ctx,
      { reqId: "pe-fb2", deviceId: "d1", action: "get_profile_editor" },
      { redactContent: false, desktopRpc: bridge, env: { GENTLE_SHELL_CONFIG_HOME: cfgHome }, homeDir: cfgHome },
    );
    expect(fallback2.ok).toBe(true);
    expect(fallback2.profileEditor?.canEdit).toBe(false);
    expect(fallback2.profileEditor?.profiles).toHaveProperty("local-dev");
    bridge.dispose();
  });

  it("saves profiles without forwarding confirmation token, and handles stale, not_saved, and unsupported_method", async () => {
    let mode: "saved" | "stale" | "unsupported" | "not_saved" = "saved";
    const { bridge, pi, calls } = makeRpcHarness((method, _params) => {
      if (method !== "save_profile") return { ok: false, error: { code: "unknown", message: "unknown" } };
      if (mode === "unsupported") return { ok: false, error: { code: "unsupported_method", message: "not supported" } };
      if (mode === "stale") return { ok: true, data: { status: "stale", notes: [{ level: "warning", text: "Changed on disk" }] } };
      if (mode === "not_saved") return { ok: true, data: { status: "not_saved", message: "Desktop confirmation required" } };
      return { ok: true, data: { status: "saved", notes: [{ level: "info", text: "Saved" }] } };
    });

    const baseReq = {
      reqId: "sp-1",
      deviceId: "d1",
      action: "save_profile" as const,
      profile: "work",
      profileDraft: { config: { build: { model: "openai/gpt-5.4" } }, orchestratorMode: "sdd" },
      profileBase: { build: { model: "anthropic/claude-sonnet-4" } },
      confirmation: "MUST-NOT-BE-FORWARDED",
    };

    const saved = await handleGentleControl(pi as any, {}, baseReq, { redactContent: false, desktopRpc: bridge });
    expect(saved.ok).toBe(true);
    expect(saved.profileSave).toEqual({ profile: "work", status: "saved", notes: [{ level: "info", text: "Saved" }] });
    expect(calls[0]!.method).toBe("save_profile");
    expect(calls[0]!.params).not.toHaveProperty("confirmation");
    expect(calls[0]!.params).toMatchObject({
      profile: "work",
      draft: { config: { build: { model: "openai/gpt-5.4" } }, orchestratorMode: "sdd" },
      base: { build: { model: "anthropic/claude-sonnet-4" } },
    });

    mode = "stale";
    const stale = await handleGentleControl(pi as any, {}, { ...baseReq, reqId: "sp-2" }, { redactContent: false, desktopRpc: bridge });
    expect(stale.ok).toBe(false);
    expect(stale.profileSave?.status).toBe("stale");

    mode = "unsupported";
    const unsup = await handleGentleControl(pi as any, {}, { ...baseReq, reqId: "sp-3" }, { redactContent: false, desktopRpc: bridge });
    expect(unsup.ok).toBe(false);
    expect(unsup.profileSave?.status).toBe("not_saved");
    expect(unsup.error).toBe("unsupported_method");

    mode = "not_saved";
    const notSaved = await handleGentleControl(pi as any, {}, { ...baseReq, reqId: "sp-4" }, { redactContent: false, desktopRpc: bridge });
    expect(notSaved.ok).toBe(false);
    expect(notSaved.profileSave?.status).toBe("not_saved");

    // Queue actions stay honest (canEdit: false)
    const queue = await handleGentleControl(
      pi as any,
      { hasPendingMessages: () => true },
      { reqId: "q-1", deviceId: "d1", action: "get_queue" },
      { redactContent: false, desktopRpc: bridge },
    );
    expect(queue.ok).toBe(true);
    expect(queue.queue?.canEdit).toBe(false);
    bridge.dispose();
  });
});
