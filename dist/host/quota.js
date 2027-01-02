import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { errMsg } from "../shared/util.js";
import { run as realRun } from "./runner.js";
import { splitCommand } from "./validate.js";
const DEFAULT_MISSING_BACKOFF_MS = 30 * 60 * 1000;
function isMissingBinaryError(res) {
    if (res.timedOut)
        return false;
    if (res.spawnErrorCode !== undefined) {
        return res.spawnErrorCode === "ENOENT" || res.spawnErrorCode === "EACCES";
    }
    return res.code === -1 && /\b(?:ENOENT|EACCES)\b/.test(res.stderr);
}
function isMissingScriptError(res) {
    if (res.timedOut || res.code === 0)
        return false;
    return /MODULE_NOT_FOUND|Cannot find module|ERR_MODULE_NOT_FOUND|\bENOENT\b/i.test(res.stderr);
}
function parseNum(val, fallback) {
    if (typeof val === "number" && Number.isFinite(val))
        return val;
    if (typeof val === "string") {
        const parsed = Number(val);
        if (Number.isFinite(parsed))
            return parsed;
    }
    return fallback;
}
function parseOptInt(val) {
    if (val === null || val === undefined)
        return null;
    const n = parseNum(val, NaN);
    return Number.isFinite(n) ? Math.floor(n) : null;
}
function parseOptStr(val) {
    return typeof val === "string" ? val : null;
}
function parsePaceStatus(pace) {
    if (!pace || typeof pace !== "object")
        return null;
    const status = pace.status;
    if (status === "reserve" || status === "on-pace" || status === "deficit")
        return status;
    return null;
}
function parseProvenance(val) {
    if (val === "live-api" || val === "cli-usage" || val === "statusline" || val === "sticky-cache")
        return val;
    return null;
}
function parseQuotaSpend(extraUsage, spend) {
    const round2 = (n) => Math.round(n * 100) / 100;
    const fromShape = (raw, usedKey, limitKey) => {
        if (!raw || typeof raw !== "object")
            return null;
        const obj = raw;
        const used = parseNum(obj[usedKey], NaN);
        const limitRaw = parseNum(obj[limitKey], NaN);
        const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? round2(limitRaw) : null;
        if (!Number.isFinite(used) || used < 0)
            return null;
        if (used === 0 && limit === null)
            return null;
        const currency = parseOptStr(obj.currency)?.trim() || null;
        const out = { used: round2(used) };
        if (limit !== null)
            out.limit = limit;
        if (currency !== null)
            out.currency = currency;
        return out;
    };
    return fromShape(extraUsage, "used", "limit") ?? fromShape(spend, "amount", "cap");
}
function parseRunsOutInSec(pace) {
    if (!pace || typeof pace !== "object")
        return null;
    const runsOutInSec = parseOptInt(pace.runsOutInSec);
    return runsOutInSec !== null && runsOutInSec > 0 ? runsOutInSec : null;
}
function parseOptFinitePositive(val) {
    if (val === null || val === undefined)
        return null;
    const n = parseNum(val, NaN);
    if (!Number.isFinite(n) || n <= 0)
        return null;
    const rounded = Math.round(n * 10) / 10;
    return rounded > 0 ? rounded : null;
}
function parseResetCreditsAvailable(raw) {
    if (!raw || typeof raw !== "object")
        return null;
    const available = parseNum(raw.available, NaN);
    return Number.isFinite(available) && available > 0 ? available : null;
}
function parseIncidentText(incident) {
    if (!incident || typeof incident !== "object")
        return null;
    const inc = incident;
    const desc = parseOptStr(inc.description)?.trim();
    if (desc)
        return desc;
    const indicator = parseOptStr(inc.indicator)?.trim();
    if (indicator && indicator !== "none")
        return indicator;
    return null;
}
/**
 * Maps raw JSON output from `piquota --json` to MachineQuota[].
 * Returns an empty array if raw is malformed or has no valid providers.
 */
export function mapPiquotaJsonToMachineQuotas(raw) {
    let data = raw;
    if (typeof raw === "string") {
        try {
            data = JSON.parse(raw);
        }
        catch {
            return [];
        }
    }
    if (!data || typeof data !== "object")
        return [];
    const providers = Array.isArray(data.providers) ? data.providers : [];
    const recommendedBest = data.recommended && typeof data.recommended === "object" && data.recommended.best && typeof data.recommended.best === "object"
        ? data.recommended.best
        : null;
    const recFamily = parseOptStr(recommendedBest?.family);
    const recLabel = parseOptStr(recommendedBest?.label);
    const recSourceKind = parseOptStr(recommendedBest?.sourceKind);
    const recReason = parseOptStr(recommendedBest?.reason)?.trim() || null;
    let recommendedAssigned = false;
    const result = [];
    for (const p of providers) {
        if (!p || typeof p !== "object" || typeof p.family !== "string" || !p.family)
            continue;
        const ok = typeof p.ok === "boolean" ? p.ok : true;
        const notConfigured = typeof p.notConfigured === "boolean" ? p.notConfigured : false;
        const primaryWindowId = parseOptStr(p.primaryWindowId);
        const staleAgeRaw = parseOptInt(p.staleAgeSec);
        const staleAgeSec = staleAgeRaw !== null && staleAgeRaw >= 60 ? staleAgeRaw : null;
        const incidentText = parseIncidentText(p.providerIncident);
        const resetCredits = parseResetCreditsAvailable(p.resetCredits);
        const provenance = parseProvenance(p.provenance);
        const spend = parseQuotaSpend(p.extraUsage, p.spend);
        const providerLabel = typeof p.label === "string" && p.label ? p.label : String(p.family);
        const providerSourceKind = parseOptStr(p.sourceKind);
        const matchesRecommended = !recommendedAssigned &&
            ok &&
            !notConfigured &&
            recFamily !== null &&
            String(p.family) === recFamily &&
            (recSourceKind === null || providerSourceKind === recSourceKind) &&
            (recLabel === null || providerLabel === recLabel);
        if (matchesRecommended) {
            recommendedAssigned = true;
        }
        const windows = [];
        if (Array.isArray(p.windows)) {
            const clampPct = (n) => Math.min(100, Math.max(0, n));
            for (const w of p.windows) {
                if (!w || typeof w !== "object" || typeof w.id !== "string" || !w.id)
                    continue;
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
                const sparkline = parseOptStr(w.sparkline)?.trim() || null;
                const burnPctPerHour = parseOptFinitePositive(w.recentBurnPctPerHour);
                const paceStatus = parsePaceStatus(w.pace);
                const runsOutInSec = parseRunsOutInSec(w.pace);
                const note = parseOptStr(w.note);
                const unlimited = w.unlimited === true || (typeof note === "string" && note.trim().toLowerCase() === "unlimited");
                const win = {
                    id: String(w.id),
                    label: parseOptStr(w.label),
                    usedPercent,
                    remainingPercent,
                    resetsAt: parseOptStr(w.resetsAt),
                    resetsInSec: parseOptInt(w.resetsInSec),
                    note,
                };
                if (sparkline !== null)
                    win.sparkline = sparkline;
                if (burnPctPerHour !== null)
                    win.burnPctPerHour = burnPctPerHour;
                if (paceStatus !== null)
                    win.paceStatus = paceStatus;
                if (runsOutInSec !== null)
                    win.runsOutInSec = runsOutInSec;
                if (unlimited)
                    win.unlimited = true;
                windows.push(win);
            }
        }
        const rawError = parseOptStr(p.error);
        const error = !ok ? rawError ?? incidentText : rawError;
        const entry = {
            family: String(p.family),
            label: providerLabel,
            plan: parseOptStr(p.plan),
            ok,
            notConfigured,
            error,
            primaryWindowId,
            windows,
            updatedAt: parseOptStr(p.updatedAt) ?? parseOptStr(data.generatedAt) ?? null,
        };
        if (matchesRecommended) {
            entry.recommended = true;
            if (recReason)
                entry.recommendedReason = recReason;
        }
        if (resetCredits !== null)
            entry.resetCredits = resetCredits;
        if (staleAgeSec !== null)
            entry.staleAgeSec = staleAgeSec;
        if (incidentText !== null)
            entry.incident = incidentText;
        if (provenance !== null)
            entry.provenance = provenance;
        if (spend !== null)
            entry.spend = spend;
        result.push(entry);
    }
    // Fallback if recommended.best didn't match label/sourceKind exactly: match first healthy provider of recFamily.
    if (!recommendedAssigned && recFamily !== null) {
        const fallback = result.find((entry) => entry.family === recFamily && entry.ok && !entry.notConfigured);
        if (fallback) {
            fallback.recommended = true;
            if (recReason)
                fallback.recommendedReason = recReason;
        }
    }
    return result;
}
/**
 * Resolves the bundled `@j3pf/piquota` CLI script shipped in Rp-plugin's own dependencies.
 * Returns null if the package cannot be resolved (for example in stripped environments).
 */
export function bundledPiquotaScript() {
    try {
        const req = createRequire(import.meta.url);
        const pkgPath = req.resolve("@j3pf/piquota/package.json");
        return path.join(path.dirname(pkgPath), "bin", "piquota.js");
    }
    catch {
        return null;
    }
}
/**
 * Resolve `piquota` script candidates for deterministic execution of Rp-plugin's
 * pinned `@j3pf/piquota` dependency (and fallback in service environments where
 * `piquota` is not on PATH). Prefers the `@j3pf/piquota` package bundled with
 * Rp-plugin first, then `PI_CODING_AGENT_DIR`, then Pi / gentle-shell agent installs.
 */
export function piquotaScriptCandidates(env = process.env, home = os.homedir(), bundled = bundledPiquotaScript()) {
    const toScript = (dir) => path.join(dir, "npm", "node_modules", "@j3pf", "piquota", "bin", "piquota.js");
    const candidates = [];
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
    runner;
    command;
    timeoutMs;
    missingBackoffMs;
    now;
    onLog;
    fallbackScripts;
    lastQuotas = null;
    resolvedCmd = null;
    missingUntil = 0;
    _lastSuccessAt = 0;
    _lastCollectFresh = false;
    inFlight = null;
    constructor(opts = {}) {
        this.runner = opts.runner ?? realRun;
        this.command = opts.command ?? "piquota --json --incidents";
        this.timeoutMs = opts.timeoutMs ?? 15_000;
        this.missingBackoffMs = opts.missingBackoffMs ?? DEFAULT_MISSING_BACKOFF_MS;
        this.now = opts.now ?? (() => Date.now());
        this.onLog = opts.onLog;
        this.fallbackScripts = opts.fallbackScripts ?? (() => piquotaScriptCandidates());
    }
    getLastQuotas() {
        return this.lastQuotas;
    }
    get lastSuccessAt() {
        return this._lastSuccessAt;
    }
    getLastSuccessAt() {
        return this._lastSuccessAt;
    }
    wasLastCollectFresh() {
        return this._lastCollectFresh;
    }
    async collect() {
        if (this.inFlight)
            return this.inFlight;
        const promise = this.collectInternal().finally(() => {
            if (this.inFlight === promise) {
                this.inFlight = null;
            }
        });
        this.inFlight = promise;
        return promise;
    }
    async collectInternal() {
        this._lastCollectFresh = false;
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
            let res = null;
            let lastFailedRes = null;
            if (this.resolvedCmd) {
                res = await this.runner(this.resolvedCmd.bin, this.resolvedCmd.args, { timeoutMs: this.timeoutMs });
                if (isMissingBinaryError(res) || isMissingScriptError(res)) {
                    this.resolvedCmd = null;
                    res = null;
                }
            }
            if (!res) {
                if (bin === "piquota") {
                    // Prefer Rp-plugin's bundled @j3pf/piquota, trying all existing fallback scripts in order.
                    for (const script of this.fallbackScripts()) {
                        if (!fs.existsSync(script))
                            continue;
                        const scriptArgs = [script, ...args];
                        const scriptRes = await this.runner(process.execPath, scriptArgs, { timeoutMs: this.timeoutMs });
                        if (scriptRes.code === 0) {
                            res = scriptRes;
                            this.resolvedCmd = { bin: process.execPath, args: scriptArgs };
                            this.missingUntil = 0;
                            break;
                        }
                        lastFailedRes = scriptRes;
                    }
                }
                if (!res) {
                    const pathRes = await this.runner(bin, args, { timeoutMs: this.timeoutMs });
                    if (pathRes.code === 0) {
                        res = pathRes;
                        this.resolvedCmd = { bin: bin, args };
                        this.missingUntil = 0;
                    }
                    else if (lastFailedRes &&
                        !isMissingBinaryError(lastFailedRes) &&
                        !isMissingScriptError(lastFailedRes) &&
                        isMissingBinaryError(pathRes)) {
                        res = lastFailedRes;
                    }
                    else {
                        res = pathRes;
                    }
                }
            }
            if (isMissingBinaryError(res)) {
                this.missingUntil = now + this.missingBackoffMs;
            }
            if (res.code !== 0) {
                const errSnippet = (res.stderr || res.stdout || "").trim().slice(0, 200);
                this.onLog?.(`quota command "${this.command}" failed (exit ${res.code}): ${errSnippet}`);
                return this.lastQuotas;
            }
            let parsed;
            try {
                parsed = JSON.parse(res.stdout);
            }
            catch (e) {
                this.onLog?.(`quota command returned invalid JSON: ${errMsg(e)}`);
                return this.lastQuotas;
            }
            if (!parsed ||
                typeof parsed !== "object" ||
                Array.isArray(parsed) ||
                !Array.isArray(parsed.providers)) {
                this.onLog?.("quota command returned invalid schema (missing providers array)");
                return this.lastQuotas;
            }
            const quotas = mapPiquotaJsonToMachineQuotas(parsed);
            if (parsed.providers.length > 0 && quotas.length === 0) {
                this.onLog?.("quota command returned invalid schema (no valid providers)");
                return this.lastQuotas;
            }
            this.lastQuotas = quotas;
            this._lastSuccessAt = this.now();
            this._lastCollectFresh = true;
            return quotas;
        }
        catch (e) {
            this.onLog?.(`quota collection exception: ${errMsg(e)}`);
            return this.lastQuotas;
        }
    }
}
