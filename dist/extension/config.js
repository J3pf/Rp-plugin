import fs from "node:fs";
import { configPath, defaultInboxDir } from "../shared/platform.js";
import { atomicWriteFileSync, errMsg } from "../shared/util.js";
export const DEFAULT_CONFIG = {
    relayUrl: null,
    machineId: null,
    machineToken: null,
    machine: {},
    enabled: true,
    e2e: false,
    hostAutostart: true,
    redactContent: false,
    gate: {
        mode: "auto-detect",
        dangerousPatterns: [
            "\\brm\\b[^;&|\\n]*\\s(-[a-zA-Z0-9]*[rR]|--recursive\\b)",
            "\\bsudo\\b",
            "\\bgit\\s+push\\b.*(\\s--force(?:-with-lease)?|\\s-f\\b|\\s\\+[a-zA-Z0-9_./-]+)",
            "\\bgit\\s+(?:reset\\s+--hard|clean\\b[^;&|\\n]*\\s-[a-zA-Z0-9]*[fF])",
            "\\bchmod\\b.*777",
            "\\bdd\\b",
            "\\bmkfs",
        ],
        alwaysAllowTools: ["read", "grep", "find", "ls"],
        agyTools: ["run_command"],
        useAnnotations: true,
        approverWaitMs: 5000,
    },
    mirrorDialogs: true,
    delivery: { method: "auto", interactive: true },
    subagents: "skip",
    inboxDir: null,
    direct: null,
};
export const GATE_MODES = ["auto-detect", "off", "dangerous", "writes", "all"];
const DELIVERY = ["auto", "api", "interactive", "herdr"];
function bool(v, d) {
    return typeof v === "boolean" ? v : d;
}
function strArr(v, d) {
    return Array.isArray(v) && v.every((x) => typeof x === "string") ? v : d;
}
/** Merge arbitrary JSON into a fully-populated, validated config (unknown/invalid fields fall back to defaults). */
export function normalizeConfig(raw) {
    const d = DEFAULT_CONFIG;
    const r = raw && typeof raw === "object" ? raw : {};
    const g = r.gate && typeof r.gate === "object" ? r.gate : {};
    const dl = r.delivery && typeof r.delivery === "object" ? r.delivery : {};
    return {
        relayUrl: typeof r.relayUrl === "string" && r.relayUrl ? r.relayUrl : null,
        machineId: typeof r.machineId === "string" ? r.machineId : null,
        machineToken: typeof r.machineToken === "string" ? r.machineToken : null,
        machine: r.machine && typeof r.machine === "object" ? { ...r.machine } : {},
        enabled: bool(r.enabled, d.enabled),
        e2e: bool(r.e2e, d.e2e),
        ...(typeof r.e2eExplicit === "boolean" ? { e2eExplicit: r.e2eExplicit } : {}),
        hostAutostart: bool(r.hostAutostart ?? r.autoHost, d.hostAutostart),
        redactContent: bool(r.redactContent, d.redactContent),
        gate: {
            mode: GATE_MODES.includes(g.mode) ? g.mode : d.gate.mode,
            dangerousPatterns: strArr(g.dangerousPatterns, d.gate.dangerousPatterns),
            alwaysAllowTools: strArr(g.alwaysAllowTools, d.gate.alwaysAllowTools),
            agyTools: strArr(g.agyTools, d.gate.agyTools ?? ["run_command"]),
            useAnnotations: bool(g.useAnnotations, d.gate.useAnnotations),
            approverWaitMs: typeof g.approverWaitMs === "number" && g.approverWaitMs >= 0 && g.approverWaitMs <= 60_000 ? g.approverWaitMs : d.gate.approverWaitMs,
        },
        mirrorDialogs: bool(r.mirrorDialogs, d.mirrorDialogs),
        delivery: {
            method: DELIVERY.includes(dl.method) ? dl.method : d.delivery.method,
            interactive: bool(dl.interactive, d.delivery.interactive),
        },
        subagents: r.subagents === "connect" ? "connect" : "skip",
        inboxDir: typeof r.inboxDir === "string" && r.inboxDir ? r.inboxDir : null,
        direct: normalizeDirect(r.direct),
    };
}
function normalizePreviousRelay(raw) {
    if (!raw || typeof raw !== "object")
        return null;
    const p = raw;
    const relayUrl = typeof p.relayUrl === "string" && p.relayUrl ? p.relayUrl : null;
    const machineId = typeof p.machineId === "string" ? p.machineId : null;
    const machineToken = typeof p.machineToken === "string" ? p.machineToken : null;
    const e2e = typeof p.e2e === "boolean" ? p.e2e : undefined;
    if (!relayUrl && !machineId && !machineToken && e2e === undefined)
        return null;
    return {
        relayUrl,
        machineId,
        machineToken,
        ...(e2e !== undefined ? { e2e } : {}),
    };
}
function normalizeDirect(raw) {
    if (!raw || typeof raw !== "object")
        return null;
    const d = raw;
    if (typeof d.publicUrl !== "string" || !d.publicUrl)
        return null;
    const previousRelay = normalizePreviousRelay(d.previousRelay);
    return {
        publicUrl: d.publicUrl,
        tunnel: typeof d.tunnel === "string" ? d.tunnel : "cloudflared",
        dataDir: typeof d.dataDir === "string" ? d.dataDir : "",
        port: typeof d.port === "number" ? d.port : 0,
        keyId: typeof d.keyId === "string" ? d.keyId : "",
        updatedAt: typeof d.updatedAt === "string" ? d.updatedAt : "",
        ...(previousRelay ? { previousRelay } : {}),
    };
}
/** Sync, read-only load (the extension factory must not do I/O beyond this). Applies env overrides. */
export function loadConfig(env = process.env, platform = process.platform) {
    const p = configPath(env, platform);
    let raw = {};
    let error;
    try {
        const text = fs.readFileSync(p, "utf8");
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            raw = parsed;
        }
        else {
            error = "config.json root must be a JSON object";
        }
    }
    catch (err) {
        if (err?.code !== "ENOENT") {
            error = errMsg(err);
        }
        raw = {};
    }
    const cfg = normalizeConfig(raw);
    if (env.RP_RELAY_URL)
        cfg.relayUrl = env.RP_RELAY_URL;
    if (env.RP_DISABLED === "1" || env.RP_DISABLED === "true")
        cfg.enabled = false;
    if (env.RP_E2E === "1" || env.RP_E2E === "true")
        cfg.e2e = true;
    else if (env.RP_E2E === "0" || env.RP_E2E === "false")
        cfg.e2e = false;
    return error ? { cfg, path: p, error } : { cfg, path: p };
}
/** Atomic write with 0600 permissions. Persisted file never contains env overrides applied at load. */
export function saveConfig(p, cfg) {
    atomicWriteFileSync(p, JSON.stringify(cfg, null, 2) + "\n", 0o600);
}
/** Read the on-disk config without env overrides, apply a mutation, and write it back. */
export function updateConfigFile(p, mutate) {
    let raw = {};
    try {
        raw = JSON.parse(fs.readFileSync(p, "utf8"));
    }
    catch (err) {
        if (err?.code === "ENOENT") {
            raw = {};
        }
        else {
            throw err;
        }
    }
    const cfg = normalizeConfig(raw);
    mutate(cfg);
    saveConfig(p, cfg);
    return cfg;
}
export function resolveInboxDir(cfg, env = process.env, platform = process.platform) {
    return cfg.inboxDir || defaultInboxDir(env, platform);
}
