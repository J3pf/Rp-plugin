import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { quotaSemanticSignature } from "../src/host/connection.ts";
import { bundledPiquotaScript, mapPiquotaJsonToMachineQuotas, piquotaScriptCandidates, QuotaCollector } from "../src/host/quota.ts";
import { run } from "../src/host/runner.ts";
import type { Runner } from "../src/host/runner.ts";

const SAMPLE_PIQUOTA_OUTPUT = {
  engine: "pi-quota",
  schemaVersion: 1,
  readOnly: true,
  generatedAt: "2026-10-15T05:43:14.794Z",
  providers: [
    {
      family: "antigravity",
      label: "Antigravity (Pi)",
      account: "user@example.com",
      plan: null,
      windows: [
        {
          id: "gemini-weekly",
          label: "Gemini · weekly",
          usedPercent: 31.10427,
          remainingPercent: 68.89573,
          resetsAt: "2026-10-20T20:27:33.000Z",
          resetsInSec: 485020,
          note: "Weekly limit note",
        },
        {
          id: "gemini-5h",
          label: "Gemini · 5h",
          usedPercent: 8.78,
          remainingPercent: 91.22,
          resetsAt: "2026-10-15T09:45:22.000Z",
          resetsInSec: 14489,
          note: null,
        },
      ],
      error: null,
      ok: true,
      notConfigured: false,
      updatedAt: "2026-10-15T05:43:14.794Z",
      primaryWindowId: "gemini-5h",
    },
    {
      family: "claude",
      label: "Claude (Pi)",
      plan: "pro",
      windows: [],
      error: "Token expired",
      ok: false,
      notConfigured: false,
      updatedAt: "2026-10-15T05:43:17.733Z",
      primaryWindowId: null,
    },
  ],
};

function fakeRunner(result: { code?: number; stdout?: string; stderr?: string }): { runner: Runner; calls: any[] } {
  const calls: any[] = [];
  const runner: Runner = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return {
      code: result.code ?? 0,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    };
  };
  return { runner, calls };
}

describe("mapPiquotaJsonToMachineQuotas", () => {
  it("maps valid piquota JSON output to MachineQuota[] matching protocol", () => {
    const quotas = mapPiquotaJsonToMachineQuotas(SAMPLE_PIQUOTA_OUTPUT);
    expect(quotas).toHaveLength(2);

    const antigravity = quotas[0]!;
    expect(antigravity.family).toBe("antigravity");
    expect(antigravity.label).toBe("Antigravity (Pi)");
    expect(antigravity.plan).toBeNull();
    expect(antigravity.ok).toBe(true);
    expect(antigravity.notConfigured).toBe(false);
    expect(antigravity.error).toBeNull();
    expect(antigravity.primaryWindowId).toBe("gemini-5h");
    expect(antigravity.updatedAt).toBe("2026-10-15T05:43:14.794Z");
    expect(antigravity.windows).toHaveLength(2);

    const w1 = antigravity.windows[0]!;
    expect(w1.id).toBe("gemini-weekly");
    expect(w1.label).toBe("Gemini · weekly");
    expect(w1.usedPercent).toBe(31.10427);
    expect(w1.remainingPercent).toBe(68.89573);
    expect(w1.resetsAt).toBe("2026-10-20T20:27:33.000Z");
    expect(w1.resetsInSec).toBe(485020);
    expect(w1.note).toBe("Weekly limit note");

    const claude = quotas[1]!;
    expect(claude.family).toBe("claude");
    expect(claude.ok).toBe(false);
    expect(claude.error).toBe("Token expired");
    expect(claude.plan).toBe("pro");
    expect(claude.windows).toEqual([]);
  });

  it("handles string input and parses JSON", () => {
    const quotas = mapPiquotaJsonToMachineQuotas(JSON.stringify(SAMPLE_PIQUOTA_OUTPUT));
    expect(quotas).toHaveLength(2);
  });

  it("handles empty or malformed inputs without throwing", () => {
    expect(mapPiquotaJsonToMachineQuotas(null)).toEqual([]);
    expect(mapPiquotaJsonToMachineQuotas({})).toEqual([]);
    expect(mapPiquotaJsonToMachineQuotas("not json")).toEqual([]);
    expect(mapPiquotaJsonToMachineQuotas({ providers: "not array" })).toEqual([]);
    expect(mapPiquotaJsonToMachineQuotas({ providers: [{ notAProvider: 1 }] })).toEqual([]);
  });

  it("defensively sanitizes window values (numbers, nulls)", () => {
    const raw = {
      providers: [
        {
          family: "test",
          label: "Test Provider",
          windows: [
            {
              id: "w1",
              label: "W1",
              usedPercent: "invalid",
              remainingPercent: NaN,
              resetsInSec: 12.34,
            },
            {
              id: "w2",
              label: "Only usedPercent",
              usedPercent: 75,
            },
            {
              id: "w3",
              label: "Only remainingPercent clamped",
              remainingPercent: 120,
            },
          ],
        },
      ],
    };
    const quotas = mapPiquotaJsonToMachineQuotas(raw);
    expect(quotas).toHaveLength(1);
    expect(quotas[0]!.windows[0]!.usedPercent).toBe(0);
    expect(quotas[0]!.windows[0]!.remainingPercent).toBe(100);
    expect(quotas[0]!.windows[0]!.resetsInSec).toBe(12);
    expect(quotas[0]!.windows[1]!.usedPercent).toBe(75);
    expect(quotas[0]!.windows[1]!.remainingPercent).toBe(25);
    expect(quotas[0]!.windows[2]!.remainingPercent).toBe(100);
    expect(quotas[0]!.windows[2]!.usedPercent).toBe(0);
  });

  it("clamps negative and >100 percentages, parses numeric strings, propagates notConfigured, and applies label/updatedAt fallbacks", () => {
    const raw = {
      generatedAt: "2026-11-24T12:00:00.000Z",
      providers: [
        {
          family: "codex",
          notConfigured: true,
          windows: [
            { id: "", usedPercent: 10 }, // invalid id skipped
            null,
            { id: "neg-used", usedPercent: -15, remainingPercent: 140 },
            { id: "over-used", usedPercent: 150, remainingPercent: -20 },
            { id: "str-used-only", usedPercent: "42.5" },
            { id: "str-rem-only", remainingPercent: "30" },
          ],
        },
      ],
    };

    const quotas = mapPiquotaJsonToMachineQuotas(raw);
    expect(quotas).toHaveLength(1);
    const codex = quotas[0]!;
    expect(codex.label).toBe("codex");
    expect(codex.ok).toBe(true);
    expect(codex.notConfigured).toBe(true);
    expect(codex.updatedAt).toBe("2026-11-24T12:00:00.000Z");
    expect(codex.windows).toHaveLength(4);
    expect(codex.windows[0]).toMatchObject({ id: "neg-used", usedPercent: 0, remainingPercent: 100 });
    expect(codex.windows[1]).toMatchObject({ id: "over-used", usedPercent: 100, remainingPercent: 0 });
    expect(codex.windows[2]).toMatchObject({ id: "str-used-only", usedPercent: 42.5, remainingPercent: 57.5 });
    expect(codex.windows[3]).toMatchObject({ id: "str-rem-only", usedPercent: 70, remainingPercent: 30 });
  });
});

describe("QuotaCollector", () => {
  it("prefers bundled @j3pf/piquota script over PATH when using the default piquota command", async () => {
    const { runner, calls } = fakeRunner({
      code: 0,
      stdout: JSON.stringify(SAMPLE_PIQUOTA_OUTPUT),
    });
    const logs: string[] = [];
    const bundled = bundledPiquotaScript();
    expect(bundled).not.toBeNull();
    const collector = new QuotaCollector({
      runner,
      command: "piquota --json",
      timeoutMs: 5000,
      onLog: (m: string) => logs.push(m),
    });

    const quotas = await collector.collect();
    expect(quotas).toHaveLength(2);
    expect(collector.getLastQuotas()).toEqual(quotas);
    expect(calls).toHaveLength(1);
    expect(calls[0].cmd).toBe(process.execPath);
    expect(calls[0].args).toEqual([bundled, "--json"]);
  });

  it("falls back to piquota on PATH when no bundled or candidate script exists", async () => {
    const { runner, calls } = fakeRunner({
      code: 0,
      stdout: JSON.stringify(SAMPLE_PIQUOTA_OUTPUT),
    });
    const collector = new QuotaCollector({
      runner,
      command: "piquota --json",
      fallbackScripts: () => ["/nope/piquota.js"],
    });

    const quotas = await collector.collect();
    expect(quotas).toHaveLength(2);
    expect(calls).toHaveLength(1);
    expect(calls[0].cmd).toBe("piquota");
    expect(calls[0].args).toEqual(["--json"]);
  });

  it("returns null and preserves cache when runner fails with non-zero exit code", async () => {
    const { runner } = fakeRunner({
      code: 127,
      stderr: "command not found: piquota",
    });
    const logs: string[] = [];
    const collector = new QuotaCollector({
      runner,
      command: "piquota --json",
      onLog: (m: string) => logs.push(m),
    });

    const quotas = await collector.collect();
    expect(quotas).toBeNull();
    expect(collector.getLastQuotas()).toBeNull();
    expect(logs.some((l) => l.includes("exit 127"))).toBe(true);
  });

  it("falls back to previous cached quotas when a refresh fails", async () => {
    let callCount = 0;
    const runner: Runner = async () => {
      callCount++;
      if (callCount === 1) {
        return { code: 0, stdout: JSON.stringify(SAMPLE_PIQUOTA_OUTPUT), stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "network timeout" };
    };

    const collector = new QuotaCollector({ runner });
    const first = await collector.collect();
    expect(first).toHaveLength(2);

    const second = await collector.collect();
    expect(second).toEqual(first); // returns cached quotas on error
    expect(collector.getLastQuotas()).toEqual(first);
  });

  it("handles malformed stdout gracefully and retains previous lastQuotas on invalid JSON refresh", async () => {
    let callCount = 0;
    const runner: Runner = async () => {
      callCount++;
      if (callCount === 1) {
        return { code: 0, stdout: JSON.stringify(SAMPLE_PIQUOTA_OUTPUT), stderr: "" };
      }
      return { code: 0, stdout: "error: unable to connect to daemon", stderr: "" };
    };
    const logs: string[] = [];
    const collector = new QuotaCollector({ runner, onLog: (m: string) => logs.push(m) });

    const first = await collector.collect();
    expect(first).toHaveLength(2);
    const second = await collector.collect();
    expect(second).toEqual(first);
    expect(collector.getLastQuotas()).toEqual(first);
    expect(logs.some((l) => l.includes("invalid JSON"))).toBe(true);
  });

  it("retains lastQuotas when runner throws or quota command is empty", async () => {
    let shouldThrow = false;
    const runner: Runner = async () => {
      if (shouldThrow) throw new Error("spawn EAGAIN");
      return { code: 0, stdout: JSON.stringify(SAMPLE_PIQUOTA_OUTPUT), stderr: "" };
    };
    const logs: string[] = [];
    const collector = new QuotaCollector({ runner, onLog: (m: string) => logs.push(m) });
    const first = await collector.collect();
    expect(first).toHaveLength(2);

    shouldThrow = true;
    expect(await collector.collect()).toEqual(first);
    expect(logs.some((l) => l.includes("spawn EAGAIN"))).toBe(true);

    const emptyLogs: string[] = [];
    const emptyCollector = new QuotaCollector({ runner, command: "   ", onLog: (m) => emptyLogs.push(m) });
    expect(await emptyCollector.collect()).toBeNull();
    expect(emptyLogs.some((l) => l.includes("empty quota command"))).toBe(true);
  });
});

describe("piquota not on PATH (service environment)", () => {
  const script = fileURLToPath(import.meta.url); // any existing file (cross-platform)
  const miss: Awaited<ReturnType<Runner>> = { code: -1, stdout: "", stderr: "spawn piquota ENOENT" };

  it("prefers the first existing candidate script run with the host's node before trying PATH", async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const runner: Runner = async (cmd, args) => {
      calls.push({ cmd, args });
      return cmd === "piquota" ? miss : { code: 0, stdout: JSON.stringify(SAMPLE_PIQUOTA_OUTPUT), stderr: "" };
    };
    const c = new QuotaCollector({ runner, fallbackScripts: () => ["/nope/piquota.js", script] });
    const quotas = await c.collect();
    expect(quotas?.map((q) => q.family)).toContain("antigravity");
    expect(calls).toEqual([{ cmd: process.execPath, args: [script, "--json", "--incidents"] }]);
  });

  it("falls back to PATH piquota when candidate script fails to spawn", async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const runner: Runner = async (cmd, args) => {
      calls.push({ cmd, args });
      return cmd === process.execPath
        ? miss
        : { code: 0, stdout: JSON.stringify(SAMPLE_PIQUOTA_OUTPUT), stderr: "" };
    };
    const c = new QuotaCollector({ runner, fallbackScripts: () => [script] });
    const quotas = await c.collect();
    expect(quotas?.map((q) => q.family)).toContain("antigravity");
    expect(calls).toEqual([
      { cmd: process.execPath, args: [script, "--json", "--incidents"] },
      { cmd: "piquota", args: ["--json", "--incidents"] },
    ]);
  });

  it("maps piquota v0.17 telemetry (sparkline, burn rate, pace, recommended, resetCredits, staleAgeSec, incident)", () => {
    const quotas = mapPiquotaJsonToMachineQuotas({
      generatedAt: "2026-12-16T12:00:00Z",
      recommended: {
        best: {
          family: "claude",
          label: "Claude",
          sourceKind: "pi",
          reason: "70% left · on-pace",
        },
      },
      providers: [
        {
          family: "claude",
          label: "Claude",
          sourceKind: "pi",
          provenance: "live-api",
          extraUsage: { used: 4.236, limit: 20, currency: "USD" },
          ok: true,
          primaryWindowId: "weekly",
          staleAgeSec: 720,
          providerIncident: { indicator: "minor", description: "Elevated API errors" },
          windows: [
            {
              id: "5h",
              label: "5h",
              usedPercent: 30,
              remainingPercent: 70,
              sparkline: "▁▂▃▄",
              recentBurnPctPerHour: 12.44,
              pace: { status: "on-pace", runsOutInSec: null },
            },
            {
              id: "weekly",
              label: "Weekly",
              usedPercent: 54,
              remainingPercent: 46,
              sparkline: "▂▃▄▅▆",
              recentBurnPctPerHour: 2.1,
              pace: { status: "deficit", runsOutInSec: 205200 },
            },
          ],
        },
        {
          family: "codex",
          label: "Codex",
          provenance: "sticky-cache",
          spend: { amount: 12.5, cap: 50, currency: "USD" },
          ok: false,
          error: "HTTP 503",
          resetCredits: { available: 2, nextExpiresAt: "2026-12-20T00:00:00Z" },
          providerIncident: { indicator: "major", description: "API outage" },
          windows: [],
        },
      ],
    });
    expect(quotas).toHaveLength(2);
    const claude = quotas[0]!;
    expect(claude.recommended).toBe(true);
    expect(claude.recommendedReason).toBe("70% left · on-pace");
    expect(claude.staleAgeSec).toBe(720);
    expect(claude.incident).toBe("Elevated API errors");
    expect(claude.provenance).toBe("live-api");
    expect(claude.spend).toEqual({ used: 4.24, limit: 20, currency: "USD" });
    expect(claude.windows[0]!.note).toBeNull();
    expect(claude.windows[0]!.sparkline).toBe("▁▂▃▄");
    expect(claude.windows[0]!.burnPctPerHour).toBe(12.4);
    expect(claude.windows[0]!.paceStatus).toBe("on-pace");
    expect(claude.windows[0]!.runsOutInSec).toBeUndefined();
    // Window note stays pure (no concatenated legacy telemetry strings)
    expect(claude.windows[1]!.note).toBeNull();
    expect(claude.windows[1]!.sparkline).toBe("▂▃▄▅▆");
    expect(claude.windows[1]!.burnPctPerHour).toBe(2.1);
    expect(claude.windows[1]!.paceStatus).toBe("deficit");
    expect(claude.windows[1]!.runsOutInSec).toBe(205200);
    const codex = quotas[1]!;
    expect(codex.recommended).toBeUndefined();
    expect(codex.resetCredits).toBe(2);
    expect(codex.incident).toBe("API outage");
    expect(codex.provenance).toBe("sticky-cache");
    expect(codex.spend).toEqual({ used: 12.5, limit: 50, currency: "USD" });
    expect(codex.error).toBe("HTTP 503");
  });

  it("tie-breaks multi-source recommended.best strictly by sourceKind + label + healthy status and filters edge values", () => {
    const quotas = mapPiquotaJsonToMachineQuotas({
      generatedAt: "2026-12-16T12:00:00Z",
      recommended: {
        best: {
          family: "claude",
          label: "Claude (Pi)",
          sourceKind: "pi",
          reason: "88% left · reserve pace",
        },
      },
      providers: [
        {
          family: "claude",
          label: "Claude (Pi)",
          sourceKind: "claude-code",
          ok: false,
          error: "token expired",
          staleAgeSec: 30,
          resetCredits: { available: 0 },
          windows: [],
        },
        {
          family: "claude",
          label: "Claude (Pi)",
          sourceKind: "pi",
          ok: true,
          primaryWindowId: "5h",
          windows: [
            {
              id: "5h",
              label: "5h",
              usedPercent: 12,
              remainingPercent: 88,
              sparkline: "   ",
              recentBurnPctPerHour: 0.01,
              pace: { status: "bogus", runsOutInSec: -5 },
            },
          ],
        },
      ],
    });
    expect(quotas).toHaveLength(2);
    expect(quotas[0]!.recommended).toBeUndefined();
    expect(quotas[0]!.staleAgeSec).toBeUndefined();
    expect(quotas[0]!.resetCredits).toBeUndefined();
    expect(quotas[1]!.recommended).toBe(true);
    expect(quotas[1]!.recommendedReason).toBe("88% left · reserve pace");
    expect(quotas[1]!.windows[0]!.sparkline).toBeUndefined();
    expect(quotas[1]!.windows[0]!.burnPctPerHour).toBeUndefined();
    expect(quotas[1]!.windows[0]!.paceStatus).toBeUndefined();
    expect(quotas[1]!.windows[0]!.runsOutInSec).toBeUndefined();
  });

  it("quotaSemanticSignature detects v0.17 telemetry-only changes (recommended, sparkline, burn rate, credits, pace)", () => {
    const base = mapPiquotaJsonToMachineQuotas({
      providers: [
        {
          family: "codex",
          label: "Codex",
          ok: true,
          primaryWindowId: "5h",
          windows: [{ id: "5h", label: "5h", usedPercent: 30, remainingPercent: 70, sparkline: "▁▂", recentBurnPctPerHour: 4.0, pace: { status: "on-pace" } }],
        },
      ],
    });
    const withRec = [{ ...base[0]!, recommended: true, recommendedReason: "70% left" }];
    const withCredits = [{ ...base[0]!, resetCredits: 2 }];
    const withSpark = [{ ...base[0]!, windows: [{ ...base[0]!.windows[0]!, sparkline: "▁▂▃▄", burnPctPerHour: 8.5, paceStatus: "reserve" as const }] }];
    expect(quotaSemanticSignature(withRec)).not.toBe(quotaSemanticSignature(base));
    expect(quotaSemanticSignature(withCredits)).not.toBe(quotaSemanticSignature(base));
    expect(quotaSemanticSignature(withSpark)).not.toBe(quotaSemanticSignature(base));
  });

  it("stays graceful when no fallback script exists", async () => {
    const logs: string[] = [];
    const runner: Runner = async () => miss;
    const c = new QuotaCollector({ runner, fallbackScripts: () => ["/nope/piquota.js"], onLog: (m) => logs.push(m) });
    expect(await c.collect()).toBeNull();
    expect(logs).toHaveLength(1);
  });

  it("does not second-guess a custom command", async () => {
    let n = 0;
    const runner: Runner = async () => (n++, miss);
    await new QuotaCollector({ runner, command: "/opt/x/piquota --json", fallbackScripts: () => [script] }).collect();
    expect(n).toBe(1);
  });

  it("prefers bundled @j3pf/piquota before PI_CODING_AGENT_DIR and agent dirs", () => {
    const got = piquotaScriptCandidates({ PI_CODING_AGENT_DIR: "/a" }, "/h", "/bundled/piquota.js");
    expect(got[0]).toBe("/bundled/piquota.js");
    expect(got[1]).toBe(path.join("/a", "npm", "node_modules", "@j3pf", "piquota", "bin", "piquota.js"));
    expect(got).toContain(path.join("/h", ".pi", "agent", "npm", "node_modules", "@j3pf", "piquota", "bin", "piquota.js"));
    expect(got).toContain(path.join("/h", ".gentle-shell", "agent", "npm", "node_modules", "@j3pf", "piquota", "bin", "piquota.js"));
  });

  it("prefers bundled @j3pf/piquota first when PI_CODING_AGENT_DIR is unset and deduplicates", () => {
    const piScript = path.join("/h", ".pi", "agent", "npm", "node_modules", "@j3pf", "piquota", "bin", "piquota.js");
    const got = piquotaScriptCandidates({}, "/h", piScript);
    expect(got[0]).toBe(piScript);
    expect(got.filter((entry) => entry === piScript)).toHaveLength(1);
  });

  it("resolves and executes the bundled @j3pf/piquota dependency script", async () => {
    const bundled = bundledPiquotaScript();
    expect(bundled).not.toBeNull();
    expect(fs.existsSync(bundled!)).toBe(true);
    const res = await run(process.execPath, [bundled!, "--version"], { timeoutMs: 10_000 });
    expect(res.code).toBe(0);
    expect(res.stdout.trim()).toMatch(/^piquota 0\.17\./);
  });
});
