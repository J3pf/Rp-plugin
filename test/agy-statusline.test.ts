import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  agySettingsPath,
  agyStatuslineChainPath,
  defaultRpConfigDir,
  installAgyStatusline,
  parseAgyStatuslinePayload,
  readAgyStatuslineTelemetry,
  runAgyStatusline,
} from "../src/host/bridge/agy-statusline.ts";

const tmpDirs: string[] = [];
function makeTmpHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-agy-sl-"));
  tmpDirs.push(dir);
  fs.mkdirSync(path.join(dir, ".gemini", "antigravity-cli"), { recursive: true });
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("agy statusLine telemetry & chaining", () => {
  it("parses agy 1.6.4 statusLine JSON payload accurately", () => {
    const payload = JSON.stringify({
      conversation_id: "714f3508-72d1-45fb-bae6-89ddfec13d7a",
      conversation_title: "AGY Integration",
      transcript_path: "/tmp/transcript.jsonl",
      cwd: "/repo",
      model: { id: "gemini-4-neon-high", display_name: "Gemini Neon (High)", effort: "high" },
      context_window: {
        total_input_tokens: 42000,
        total_output_tokens: 3000,
        context_window_size: 1000000,
        used_percentage: 18,
      },
      exceeds_200k_tokens: false,
      agent: { name: "architect" },
      quota: { gemini: { remaining_fraction: 0.85 } },
    });

    const { telemetry, hasQuota } = parseAgyStatuslinePayload(payload, 1_700_000_000_000);
    expect(hasQuota).toBe(true);
    expect(telemetry).toEqual({
      conversationId: "714f3508-72d1-45fb-bae6-89ddfec13d7a",
      conversationTitle: "AGY Integration",
      transcriptPath: "/tmp/transcript.jsonl",
      cwd: "/repo",
      modelId: "gemini-4-neon-high",
      modelDisplayName: "Gemini Neon (High)",
      effort: "high",
      agentName: "architect",
      contextTokens: 45000,
      contextWindow: 1000000,
      usedPercent: 18,
      exceeds200k: false,
      updatedAt: 1_700_000_000_000,
    });
  });

  it("rejects path traversal conversation_id and malformed JSON without throwing", () => {
    expect(parseAgyStatuslinePayload('{"conversation_id":"../etc/passwd"}').telemetry).toBeNull();
    expect(parseAgyStatuslinePayload("{not valid json").telemetry).toBeNull();
  });

  it("installs statusLine with stack_with_default=true when empty and chains pre-existing user script", () => {
    const home = makeTmpHome();
    const sp = agySettingsPath(home);
    fs.writeFileSync(
      sp,
      JSON.stringify({ model: "gemini-4-neon-high", statusLine: { type: "", command: "", enabled: true } }),
      "utf8",
    );

    const first = installAgyStatusline("/usr/bin/node", "/opt/rp-host.mjs", home, "linux");
    expect(first.installed).toBe(true);
    expect(first.chainedCommand).toBeUndefined();
    const afterFirst = JSON.parse(fs.readFileSync(sp, "utf8"));
    expect(afterFirst.statusLine.type).toBe("command");
    expect(afterFirst.statusLine.stack_with_default).toBe(true);
    expect(afterFirst.statusLine.command).toContain("agy-statusline");

    // Simulate a pre-existing custom user script
    fs.writeFileSync(
      sp,
      JSON.stringify({ statusLine: { type: "command", command: "echo CUSTOM_SL", enabled: true } }),
      "utf8",
    );
    const second = installAgyStatusline("/usr/bin/node", "/opt/rp-host.mjs", home, "linux");
    expect(second.installed).toBe(true);
    expect(second.chainedCommand).toBe("echo CUSTOM_SL");
    const chain = JSON.parse(fs.readFileSync(agyStatuslineChainPath(defaultRpConfigDir(home)), "utf8"));
    expect(chain.command).toBe("echo CUSTOM_SL");

    // Run statusline and verify both atomic telemetry write AND chained stdout pass-through
    const now = Date.now();
    const stdin = JSON.stringify({
      conversation_id: "conv-chain-1",
      conversation_title: "Chained Session",
      model: { id: "claude-opus-5-5-high", effort: "high" },
      context_window: { context_window_size: 1000000, used_percentage: 27 },
    });
    const out = runAgyStatusline(stdin, { home, piquotaScript: null, nowMs: now, platform: "linux" });
    expect(out.trim()).toBe("CUSTOM_SL");

    const loaded = readAgyStatuslineTelemetry("conv-chain-1", home, 60_000, now + 1000);
    expect(loaded?.modelId).toBe("claude-opus-5-5-high");
    expect(loaded?.effort).toBe("high");
    expect(loaded?.usedPercent).toBe(27);
    expect(loaded?.contextTokens).toBe(270000);
  });

  it("ignores symlinked telemetry files and expired telemetry snapshots", () => {
    const home = makeTmpHome();
    const now = 1_700_000_000_000;
    const stdin = JSON.stringify({ conversation_id: "conv-exp-1", model: { id: "gemini-4-neon-low", effort: "low" } });
    runAgyStatusline(stdin, { home, piquotaScript: null, nowMs: now, platform: "linux" });

    expect(readAgyStatuslineTelemetry("conv-exp-1", home, 5_000, now + 10_000)).toBeNull();

    const secret = path.join(home, "secret.json");
    fs.writeFileSync(secret, JSON.stringify({ conversationId: "conv-sym-1", updatedAt: now }), "utf8");
    const symPath = path.join(defaultRpConfigDir(home), "agy-telemetry", "conv-sym-1.json");
    fs.symlinkSync(secret, symPath);
    expect(readAgyStatuslineTelemetry("conv-sym-1", home, 60_000, now)).toBeNull();
  });
});
