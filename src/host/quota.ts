import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import type { MachineQuota, QuotaWindow } from "../shared/protocol.ts";
import { errMsg } from "../shared/util.ts";
import { run as realRun, type Runner } from "./runner.ts";
import { splitCommand } from "./validate.ts";

const DEFAULT_MISSING_BACKOFF_MS = 30 * 60 * 1000;

export interface QuotaCollectorOptions {
  runner?: Runner;
  /** Test seam: where to look for the piquota script when it is not on PATH. */
  fallbackScripts?: () => string[];
  command?: string;
  timeoutMs?: number;
  missingBackoffMs?: number;
  now?: () => number;
  onLog?: (msg: string) => void;
}

function parseNum(val: unknown, fallback: number): number {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string") {
    const parsed = Number(val);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function parseOptInt(val: unknown): number | null {
  if (val === null || val === undefined) return null;
  const n = parseNum(val, NaN);
  return Number.isFinite(n) ? Math.floor(n) : null;
}

function parseOptStr(val: unknown): string | null {
  return typeof val === "string" ? val : null;
}

function formatCompactDuration(totalSec: number): string {
  const sec = Math.max(60, Math.round(totalSec));
  const days = Math.floor(sec / 86400);
  const hours = Math.floor((sec % 86400) / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return `${Math.max(1, mins)}m`;
}

function joinNotes(parts: Array<string | null | undefined>): string | null {
  const filtered = parts.map((p) => (typeof p === "string" ? p.trim() : "")).filter((p) => p.length > 0);
  return filtered.length > 0 ? filtered.join(" · ") : null;
}

function formatPaceNote(pace: unknown): string | null {
  if (!pace || typeof pace !== "object") return null;
  const p = pace as Record<string, unknown>;
  if (p.status !== "deficit") return null;
  const runsOutInSec = parseNum(p.runsOutInSec, NaN);
  if (!Number.isFinite(runsOutInSec) || runsOutInSec <= 0) return null;
  return `Runs out in ${formatCompactDuration(runsOutInSec)}`;
}

function formatIncidentNote(incident: unknown): string | null {
  if (!incident || typeof incident !== "object") return null;
  const inc = incident as Record<string, unknown>;
  const desc = parseOptStr(inc.description);
  const indicator = parseOptStr(inc.indicator);
  if (desc) return `Incident: ${desc}`;
  if (indicator && indicator !== "none") return `Incident: ${indicator}`;
  return null;
}

/**
 * Maps raw JSON output from `piquota --json` to MachineQuota[].
 * Returns an empty array if raw is malformed or has no valid providers.
 */
export function mapPiquotaJsonToMachineQuotas(raw: unknown): MachineQuota[] {
  let data: any = raw;
  if (typeof raw === "string") {
    try {
      data = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!data || typeof data !== "object") return [];

  const providers = Array.isArray(data.providers) ? data.providers : [];
  const result: MachineQuota[] = [];

  for (const p of providers) {
    if (!p || typeof p !== "object" || typeof p.family !== "string" || !p.family) continue;

    const primaryWindowId = parseOptStr(p.primaryWindowId);
    const staleAgeSec = parseNum(p.staleAgeSec, NaN);
    const staleNote = Number.isFinite(staleAgeSec) && staleAgeSec >= 60 ? `Cached ${formatCompactDuration(staleAgeSec)}` : null;
    const incidentNote = formatIncidentNote(p.providerIncident);

    const windows: QuotaWindow[] = [];
    if (Array.isArray(p.windows)) {
      const clampPct = (n: number) => Math.min(100, Math.max(0, n));
      for (const w of p.windows) {
        if (!w || typeof w !== "object" || typeof w.id !== "string" || !w.id) continue;
        const rawUsed = parseNum(w.usedPercent, NaN);
        const rawRem = parseNum(w.remainingPercent, NaN);
        const usedPercent = Number.isFinite(rawUsed)
          ? clampPct(rawUsed)
          : Number.isFinite(rawRem)
            ? clampPct(100 - rawRem)
            : 0;
        const remainingPercent = Number.isFinite(rawRem)
          ? clampPct(rawRem)
          : Number.isFinite(rawUsed)
            ? clampPct(100 - rawUsed)
            : 100;
        const baseNote = parseOptStr(w.note);
        const paceNote = formatPaceNote(w.pace);
        windows.push({
          id: String(w.id),
          label: parseOptStr(w.label),
          usedPercent,
          remainingPercent,
          resetsAt: parseOptStr(w.resetsAt),
          resetsInSec: parseOptInt(w.resetsInSec),
          note: joinNotes([baseNote, paceNote]),
        });
      }
    }

    if (windows.length > 0 && (staleNote || incidentNote)) {
      const primaryIdx = primaryWindowId ? windows.findIndex((w) => w.id === primaryWindowId) : -1;
      const targetIdx = primaryIdx >= 0 ? primaryIdx : 0;
      const target = windows[targetIdx]!;
      windows[targetIdx] = {
        ...target,
        note: joinNotes([target.note, staleNote, incidentNote]),
      };
    }

    const ok = typeof p.ok === "boolean" ? p.ok : true;
    const rawError = parseOptStr(p.error);
    const error = !ok ? joinNotes([rawError, incidentNote]) : rawError;

    result.push({
      family: String(p.family),
      label: typeof p.label === "string" && p.label ? p.label : String(p.family),
      plan: parseOptStr(p.plan),
      ok,
      notConfigured: typeof p.notConfigured === "boolean" ? p.notConfigured : false,
      error,
      primaryWindowId,
      windows,
      updatedAt: parseOptStr(p.updatedAt) ?? parseOptStr(data.generatedAt) ?? null,
    });
  }

  return result;
}

/**
 * Resolves the bundled `@j3pf/piquota` CLI script shipped in Rp-plugin's own dependencies.
 * Returns null if the package cannot be resolved (for example in stripped environments).
 */
export function bundledPiquotaScript(): string | null {
  try {
    const req = createRequire(import.meta.url);
    const pkgPath = req.resolve("@j3pf/piquota/package.json");
    return path.join(path.dirname(pkgPath), "bin", "piquota.js");
  } catch {
    return null;
  }
}

/**
 * Resolve `piquota` script candidates for deterministic execution of Rp-plugin's
 * pinned `@j3pf/piquota` dependency (and fallback in service environments where
 * `piquota` is not on PATH). Prefers the `@j3pf/piquota` package bundled with
 * Rp-plugin first, then `PI_CODING_AGENT_DIR`, then Pi / gentle-shell agent installs.
 */
export function piquotaScriptCandidates(
  env: NodeJS.ProcessEnv = process.env,
  home = os.homedir(),
  bundled: string | null = bundledPiquotaScript(),
): string[] {
  const toScript = (dir: string) => path.join(dir, "npm", "node_modules", "@j3pf", "piquota", "bin", "piquota.js");
  const candidates: string[] = [];
  if (bundled) {
    candidates.push(bundled);
  }
  if (env.PI_CODING_AGENT_DIR) {
    candidates.push(toScript(env.PI_CODING_AGENT_DIR));
  }
  candidates.push(toScript(path.join(home, ".pi", "agent")));
  candidates.push(toScript(path.join(home, ".gentle-shell", "agent")));
  return [...new Set(candidates)];
}

export class QuotaCollector {
  private runner: Runner;
  private command: string;
  private timeoutMs: number;
  private missingBackoffMs: number;
  private now: () => number;
  private onLog?: (msg: string) => void;
  private fallbackScripts: () => string[];
  private lastQuotas: MachineQuota[] | null = null;
  private resolvedCmd: { bin: string; args: string[] } | null = null;
  private missingUntil = 0;

  constructor(opts: QuotaCollectorOptions = {}) {
    this.runner = opts.runner ?? realRun;
    this.command = opts.command ?? "piquota --json --incidents";
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.missingBackoffMs = opts.missingBackoffMs ?? DEFAULT_MISSING_BACKOFF_MS;
    this.now = opts.now ?? (() => Date.now());
    this.onLog = opts.onLog;
    this.fallbackScripts = opts.fallbackScripts ?? (() => piquotaScriptCandidates());
  }

  getLastQuotas(): MachineQuota[] | null {
    return this.lastQuotas;
  }

  async collect(): Promise<MachineQuota[] | null> {
    const parts = splitCommand(this.command);
    if (!parts.length) {
      this.onLog?.("empty quota command");
      return this.lastQuotas;
    }
    const now = this.now();
    if (this.missingUntil > 0 && now < this.missingUntil) {
      return this.lastQuotas;
    }
    const [bin, ...args] = parts;

    try {
      let res: Awaited<ReturnType<Runner>> | null = null;
      if (this.resolvedCmd) {
        res = await this.runner(this.resolvedCmd.bin, this.resolvedCmd.args, { timeoutMs: this.timeoutMs });
        if (res.code === -1) {
          this.resolvedCmd = null;
          res = null;
        }
      }
      if (!res) {
        if (bin === "piquota") {
          // Prefer Rp-plugin's bundled @j3pf/piquota (deterministic version, works in services without PATH).
          const script = this.fallbackScripts().find((f) => fs.existsSync(f));
          if (script) {
            const scriptArgs = [script, ...args];
            const scriptRes = await this.runner(process.execPath, scriptArgs, { timeoutMs: this.timeoutMs });
            if (scriptRes.code !== -1) {
              res = scriptRes;
              this.resolvedCmd = { bin: process.execPath, args: scriptArgs };
              this.missingUntil = 0;
            }
          }
        }
        if (!res) {
          res = await this.runner(bin!, args, { timeoutMs: this.timeoutMs });
          if (res.code !== -1) {
            this.resolvedCmd = { bin: bin!, args };
            this.missingUntil = 0;
          }
        }
      }
      if (res.code === -1) {
        this.missingUntil = now + this.missingBackoffMs;
      }
      if (res.code !== 0) {
        const errSnippet = (res.stderr || res.stdout || "").trim().slice(0, 200);
        this.onLog?.(`quota command "${this.command}" failed (exit ${res.code}): ${errSnippet}`);
        return this.lastQuotas;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(res.stdout);
      } catch (e) {
        this.onLog?.(`quota command returned invalid JSON: ${errMsg(e)}`);
        return this.lastQuotas;
      }

      const quotas = mapPiquotaJsonToMachineQuotas(parsed);
      this.lastQuotas = quotas;
      return quotas;
    } catch (e) {
      this.onLog?.(`quota collection exception: ${errMsg(e)}`);
      return this.lastQuotas;
    }
  }
}
