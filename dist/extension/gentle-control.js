import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hasDesktopRpcCommand } from "./desktop-rpc.js";
import { isBlockedSecretPath } from "../shared/path-guard.js";
const MAX_CHANGE_PATH_CHARS = 1024;
const MAX_SUBAGENT_THREAD_BYTES = 512 * 1024;
function validateSafeRelativeChangePath(raw) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > MAX_CHANGE_PATH_CHARS || trimmed.includes("\0"))
        return null;
    const normalized = trimmed.replace(/\\/g, "/");
    if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized))
        return null;
    const segments = normalized.split("/");
    if (segments.some((s) => s === ".."))
        return null;
    if (isBlockedSecretPath(normalized))
        return null;
    return normalized;
}
export const YOLO_HOST_UI_CHANNEL = "gentle:yolo:host-ui";
export const REVIEW_SERVICE_CHANNEL = "gentle:desktop:review-service";
export const REVIEW_SERVICE_SCHEMA = "gentle-pi.desktop-review-service/v1";
export const AGENTS_SERVICE_CHANNEL = "gentle:desktop:agents-service";
export const AGENTS_SERVICE_SCHEMA = "gentle-pi.desktop-agents-service/v1";
export const PROFILES_SERVICE_CHANNEL = "gentle:desktop:profiles-service";
export const PROFILES_SERVICE_SCHEMA = "gentle-pi.desktop-profiles-service/v1";
const DISCOVERY_TIMEOUT_MS = 150;
const MAX_ERROR_CHARS = 500;
const MAX_SUBAGENTS = 50;
const MAX_PROFILES = 64;
const MAX_PROFILE_NAME_CHARS = 128;
const MAX_PROFILES_FILE_BYTES = 512 * 1024;
const MAX_SESSIONS = 20;
const MAX_SESSION_ID_CHARS = 256;
const VALID_PERMISSION_MODES = new Set(["normal", "auto", "yolo", "super-yolo"]);
const ACTIVE_TOOL_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
function mapJobItem(raw) {
    if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || !raw.id)
        return null;
    return {
        id: truncateStr(raw.id, 128),
        label: truncateStr(String(raw.label ?? raw.command ?? raw.id), 256),
        status: truncateStr(String(raw.status ?? "running"), 32),
        ...(typeof raw.startedAt === "number" && Number.isFinite(raw.startedAt) ? { startedAt: raw.startedAt } : {}),
        ...(typeof raw.elapsedMs === "number" && Number.isFinite(raw.elapsedMs) ? { elapsedMs: raw.elapsedMs } : {}),
        ...(typeof raw.finishedAt === "number" && Number.isFinite(raw.finishedAt) ? { finishedAt: raw.finishedAt } : {}),
        ...(typeof raw.exitCode === "number" && Number.isInteger(raw.exitCode) ? { exitCode: raw.exitCode } : {}),
    };
}
function mapJobsData(data) {
    const running = Array.isArray(data?.running)
        ? data.running.map(mapJobItem).filter((x) => x !== null).slice(0, 50)
        : [];
    const recent = Array.isArray(data?.recent)
        ? data.recent.map(mapJobItem).filter((x) => x !== null).slice(0, 50)
        : [];
    return { available: true, running, recent };
}
function extractThinkingLevelMap(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        return undefined;
    const out = {};
    let count = 0;
    for (const [k, v] of Object.entries(raw)) {
        if (count >= 32)
            break;
        if (typeof v === "string" && k.trim() && v.trim()) {
            out[truncateStr(k.trim(), 32)] = truncateStr(v.trim(), 64);
            count++;
        }
    }
    return count > 0 ? out : undefined;
}
function listAvailableModels(context) {
    const ctx = context;
    const activeProvider = typeof ctx?.model?.provider === "string" ? ctx.model.provider : null;
    const activeModelId = typeof ctx?.model?.id === "string" ? ctx.model.id : null;
    const registry = ctx?.modelRegistry;
    const getter = registry?.getAvailable;
    if (!registry || typeof getter !== "function") {
        return { available: false, activeProvider, activeModelId, items: [] };
    }
    try {
        const rawList = getter.call(registry);
        const items = Array.isArray(rawList)
            ? rawList
                .filter((m) => m && typeof m.provider === "string" && typeof m.id === "string")
                .slice(0, 500)
                .map((m) => {
                const cost = m.cost && typeof m.cost === "object" ? m.cost : undefined;
                const thinkingLevelMap = extractThinkingLevelMap(m.thinkingLevelMap ?? m.thinking_level_map);
                return {
                    provider: truncateStr(m.provider, 128),
                    id: truncateStr(m.id, 256),
                    name: truncateStr(typeof m.name === "string" && m.name ? m.name : m.id, 256),
                    ...(typeof m.reasoning === "boolean" ? { reasoning: m.reasoning } : {}),
                    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
                    ...(typeof cost?.input === "number" && Number.isFinite(cost.input) && cost.input >= 0 ? { inputCost: cost.input } : {}),
                    ...(typeof cost?.output === "number" && Number.isFinite(cost.output) && cost.output >= 0 ? { outputCost: cost.output } : {}),
                    ...(typeof cost?.cacheRead === "number" && Number.isFinite(cost.cacheRead) && cost.cacheRead >= 0 ? { cacheReadCost: cost.cacheRead } : {}),
                    ...(typeof cost?.cacheWrite === "number" && Number.isFinite(cost.cacheWrite) && cost.cacheWrite >= 0 ? { cacheWriteCost: cost.cacheWrite } : {}),
                    active: m.provider === activeProvider && m.id === activeModelId,
                };
            })
            : [];
        return { available: true, activeProvider, activeModelId, items };
    }
    catch {
        return { available: false, activeProvider, activeModelId, items: [] };
    }
}
function safeDispose(service) {
    if (!service || typeof service.dispose !== "function")
        return;
    try {
        service.dispose();
    }
    catch {
        /* ignore disposal errors */
    }
}
function truncateStr(text, max) {
    return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}
function safeError(err) {
    const raw = err instanceof Error ? err.message : String(err ?? "unknown error");
    return truncateStr(raw.trim() || "unknown error", MAX_ERROR_CHARS);
}
function parsePermissionMode(value) {
    if (typeof value !== "string")
        return undefined;
    return VALID_PERMISSION_MODES.has(value) ? value : undefined;
}
function unavailableReview() {
    return {
        available: false,
        effective: "unknown",
        source: "unknown",
        scopes: { global: "unknown", clone: "unknown" },
    };
}
function wireReviewScope(value) {
    if (value === "on")
        return "enabled";
    if (value === "off")
        return "disabled";
    if (value === "")
        return "unset";
    return undefined;
}
function projectReviewOutcome(outcome) {
    if (!outcome || typeof outcome !== "object")
        return unavailableReview();
    const o = outcome;
    if (o.kind !== "status" || !o.status || typeof o.status !== "object")
        return unavailableReview();
    const s = o.status;
    const global = wireReviewScope(s.global);
    const clone = wireReviewScope(s.cloneLocal);
    if (!global || !clone)
        return unavailableReview();
    if (s.effective !== "on" && s.effective !== "off")
        return unavailableReview();
    if (s.source !== "default" && s.source !== "global" && s.source !== "clone_local")
        return unavailableReview();
    return {
        available: true,
        effective: s.effective === "on" ? "enabled" : "disabled",
        source: s.source === "clone_local" ? "clone" : s.source,
        scopes: { global, clone },
    };
}
function finiteNonNeg(value) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
        return undefined;
    return value;
}
function safeNonNegInt(value) {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
        return undefined;
    return value;
}
function projectSubagentItem(raw) {
    if (!raw || typeof raw !== "object")
        return null;
    const r = raw;
    if (typeof r.id !== "string" || !r.id.trim())
        return null;
    const id = truncateStr(r.id.trim(), 128);
    const agent = typeof r.agent === "string" ? truncateStr(r.agent, 200) : "subagent";
    const status = typeof r.status === "string" ? truncateStr(r.status, 32) : "unknown";
    const model = typeof r.model === "string" ? truncateStr(r.model, 128) : "";
    const lastStep = typeof r.lastStep === "string" ? truncateStr(r.lastStep, 64) : status;
    const rawUsage = r.usage && typeof r.usage === "object" ? r.usage : {};
    const usage = {
        total: finiteNonNeg(rawUsage.total) ?? 0,
        cost: finiteNonNeg(rawUsage.cost) ?? 0,
    };
    const input = finiteNonNeg(rawUsage.input);
    const output = finiteNonNeg(rawUsage.output);
    const cache = finiteNonNeg(rawUsage.cache);
    const reasoning = finiteNonNeg(rawUsage.reasoning);
    if (input !== undefined)
        usage.input = input;
    if (output !== undefined)
        usage.output = output;
    if (cache !== undefined)
        usage.cache = cache;
    if (reasoning !== undefined)
        usage.reasoning = reasoning;
    const item = { id, agent, status, model, lastStep, usage };
    if (typeof r.modelSource === "string" && r.modelSource)
        item.modelSource = truncateStr(r.modelSource, 64);
    if (typeof r.fallbackFrom === "string" && r.fallbackFrom)
        item.fallbackFrom = truncateStr(r.fallbackFrom, 128);
    if (typeof r.thinking === "string" && r.thinking)
        item.thinking = truncateStr(r.thinking, 32);
    const turns = safeNonNegInt(r.turns);
    const toolCalls = safeNonNegInt(r.toolCalls);
    if (turns !== undefined)
        item.turns = turns;
    if (toolCalls !== undefined)
        item.toolCalls = toolCalls;
    if (typeof r.activeTool === "string" && ACTIVE_TOOL_RE.test(r.activeTool))
        item.activeTool = r.activeTool;
    return item;
}
function projectSubagentsRead(raw) {
    if (!raw || typeof raw !== "object")
        return { available: true, items: [] };
    const list = raw.agents;
    if (!Array.isArray(list))
        return { available: true, items: [] };
    const items = [];
    for (const entry of list) {
        if (items.length >= MAX_SUBAGENTS)
            break;
        const projected = projectSubagentItem(entry);
        if (projected)
            items.push(projected);
    }
    return { available: true, items };
}
function readSavedProfilesDisk(env, homeDir) {
    const candidates = [];
    const cfgHome = env.GENTLE_SHELL_CONFIG_HOME?.trim();
    if (cfgHome)
        candidates.push(path.join(cfgHome, "profiles.json"));
    const agentDir = env.PI_CODING_AGENT_DIR?.trim();
    if (agentDir) {
        candidates.push(path.join(path.dirname(agentDir), "config", "profiles.json"));
        candidates.push(path.join(agentDir, "profiles.json"));
    }
    if (homeDir) {
        candidates.push(path.join(homeDir, ".gentle-shell", "config", "profiles.json"));
        candidates.push(path.join(homeDir, ".config", "gentle-ai", "profiles.json"));
    }
    for (const filePath of candidates) {
        let st;
        try {
            st = fs.statSync(filePath);
        }
        catch {
            continue;
        }
        if (!st.isFile() || st.size <= 0 || st.size > MAX_PROFILES_FILE_BYTES)
            continue;
        try {
            const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
            if (!parsed || typeof parsed !== "object" || !parsed.profiles || typeof parsed.profiles !== "object" || Array.isArray(parsed.profiles)) {
                continue;
            }
            const profiles = {};
            for (const [k, v] of Object.entries(parsed.profiles)) {
                const trimmed = k.trim();
                if (!trimmed || trimmed.length > MAX_PROFILE_NAME_CHARS)
                    continue;
                profiles[trimmed] = v;
                if (Object.keys(profiles).length >= 128)
                    break;
            }
            const active = typeof parsed.active === "string" && parsed.active.trim().length > 0 && parsed.active.trim().length <= MAX_PROFILE_NAME_CHARS
                ? parsed.active.trim()
                : null;
            return { active, profiles, workflow: parsed.workflow ?? null };
        }
        catch {
            continue;
        }
    }
    return { active: null, profiles: {}, workflow: null };
}
function readSavedProfilesSummary(env, homeDir) {
    const disk = readSavedProfilesDisk(env, homeDir);
    const items = Object.keys(disk.profiles)
        .sort((a, b) => a.localeCompare(b))
        .slice(0, MAX_PROFILES);
    return { active: disk.active, items };
}
function mapProfileBinding(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        return null;
    const r = raw;
    const opt = (val, max) => typeof val === "string" && val.trim() ? truncateStr(val.trim(), max) : null;
    const session = opt(r.session ?? r.sessionProfile, 128);
    const def = opt(r.default ?? r.defaultProfile, 128);
    const repo = opt(r.repo ?? r.repoProfile, 128);
    const effective = opt(r.effective ?? r.active, 128);
    const source = opt(r.source, 64);
    if (!session && !def && !repo && !effective && !source)
        return null;
    return { session, default: def, repo, effective, source };
}
function mapAgentDefinitions(raw) {
    const list = Array.isArray(raw)
        ? raw
        : raw && typeof raw === "object"
            ? Array.isArray(raw.definitions)
                ? raw.definitions
                : Array.isArray(raw.agents)
                    ? raw.agents
                    : []
            : [];
    const out = [];
    for (const item of list) {
        if (out.length >= 128)
            break;
        if (!item || typeof item !== "object" || Array.isArray(item))
            continue;
        const r = item;
        const name = typeof r.name === "string" ? r.name.trim() : typeof r.id === "string" ? r.id.trim() : "";
        if (!name)
            continue;
        const opt = (val, max) => typeof val === "string" && val.trim() ? truncateStr(val.trim(), max) : undefined;
        const def = { name: truncateStr(name, 128) };
        const role = opt(r.role, 128);
        const description = opt(r.description, 500);
        const job = opt(r.job, 64);
        const defaultModel = opt(r.defaultModel ?? r.model, 256);
        const defaultThinking = opt(r.defaultThinking ?? r.thinking, 32);
        if (role)
            def.role = role;
        if (description)
            def.description = description;
        if (job)
            def.job = job;
        if (defaultModel)
            def.defaultModel = defaultModel;
        if (defaultThinking)
            def.defaultThinking = defaultThinking;
        out.push(def);
    }
    return out;
}
function projectProfileNotes(raw) {
    if (!Array.isArray(raw))
        return [];
    const out = [];
    for (const item of raw) {
        if (out.length >= 20)
            break;
        if (!item || typeof item !== "object")
            continue;
        const rec = item;
        const level = rec.level === "warning" || rec.level === "error" ? rec.level : "info";
        const text = typeof rec.text === "string" ? truncateStr(rec.text.trim(), 500) : "";
        if (text)
            out.push({ level, text });
    }
    return out;
}
function sessionProjectName(cwd) {
    if (typeof cwd !== "string")
        return "unknown";
    const segments = cwd.split(/[\\/]+/).filter((s) => s.length > 0);
    const last = segments[segments.length - 1];
    if (!last || /^[A-Za-z]:$/.test(last))
        return "unknown";
    return truncateStr(last, 128);
}
function projectSessionItem(raw, currentId) {
    if (!raw || typeof raw !== "object")
        return null;
    const r = raw;
    if (typeof r.id !== "string" || !r.id.trim() || r.id.length > MAX_SESSION_ID_CHARS)
        return null;
    const modRaw = r.modified instanceof Date ? r.modified.getTime() : typeof r.modified === "number" ? r.modified : NaN;
    if (!Number.isFinite(modRaw) || modRaw < 0)
        return null;
    const name = typeof r.name === "string" && r.name.trim().length > 0
        ? truncateStr(r.name.replace(/\s+/g, " ").trim(), 200)
        : undefined;
    const firstMessage = typeof r.firstMessage === "string"
        ? truncateStr(r.firstMessage.replace(/\s+/g, " ").trim(), 200)
        : "";
    const messageCount = safeNonNegInt(r.messageCount);
    const item = {
        id: r.id.trim(),
        modified: modRaw,
        firstMessage,
        project: sessionProjectName(r.cwd),
        current: r.id.trim() === currentId,
    };
    if (name)
        item.name = name;
    if (messageCount !== undefined)
        item.messageCount = messageCount;
    return item;
}
let cachedSessionManager;
async function resolveSessionManager(override) {
    if (override !== undefined)
        return override;
    if (cachedSessionManager !== undefined)
        return cachedSessionManager;
    try {
        const mod = (await import("@earendil-works/pi-coding-agent"));
        const sm = mod?.SessionManager;
        if (sm && typeof sm.list === "function" && typeof sm.listAll === "function" && typeof sm.findById === "function") {
            cachedSessionManager = sm;
            return cachedSessionManager;
        }
    }
    catch {
        /* ignore */
    }
    cachedSessionManager = null;
    return null;
}
function readSessionContext(context) {
    if (!context || typeof context !== "object")
        return null;
    const ctx = context;
    const mgr = ctx.sessionManager;
    const call = (name) => {
        if (!mgr || typeof mgr[name] !== "function")
            return undefined;
        try {
            return mgr[name].call(mgr);
        }
        catch {
            return undefined;
        }
    };
    const cwd = (typeof call("getCwd") === "string" ? call("getCwd") : undefined) ?? (typeof ctx.cwd === "string" ? ctx.cwd : "");
    if (!cwd)
        return null;
    const sessionDir = typeof call("getSessionDir") === "string" ? call("getSessionDir") : undefined;
    const usesDefaultRaw = call("usesDefaultSessionDir");
    const usesDefault = typeof usesDefaultRaw === "boolean" ? usesDefaultRaw : undefined;
    const currentId = typeof call("getSessionId") === "string" ? call("getSessionId") : "";
    const switchSession = typeof ctx.switchSession === "function"
        ? (sessionPath) => ctx.switchSession.call(ctx, sessionPath)
        : undefined;
    return { cwd, sessionDir, usesDefault, currentId, switchSession };
}
async function listSessionsState(context, scope, override) {
    const sCtx = readSessionContext(context);
    const sm = await resolveSessionManager(override);
    if (!sCtx || !sm)
        return { available: false, canSwitch: false, items: [] };
    try {
        const rawList = scope === "all"
            ? await sm.listAll(sCtx.usesDefault === false ? sCtx.sessionDir : undefined)
            : await sm.list(sCtx.cwd, sCtx.sessionDir);
        const items = [];
        if (Array.isArray(rawList)) {
            for (const entry of rawList) {
                const projected = projectSessionItem(entry, sCtx.currentId);
                if (projected)
                    items.push(projected);
            }
        }
        items.sort((a, b) => b.modified - a.modified);
        return {
            available: true,
            canSwitch: typeof sCtx.switchSession === "function",
            items: items.slice(0, MAX_SESSIONS),
        };
    }
    catch {
        return { available: false, canSwitch: false, items: [] };
    }
}
function isYoloUiAdapter(value) {
    if (!value || typeof value !== "object")
        return false;
    const a = value;
    return (typeof a.read === "function" &&
        typeof a.toggle === "function" &&
        typeof a.observe === "function" &&
        typeof a.dispose === "function");
}
function isReviewService(value) {
    if (!value || typeof value !== "object")
        return false;
    const s = value;
    return (s.schema === REVIEW_SERVICE_SCHEMA &&
        typeof s.read === "function" &&
        typeof s.write === "function" &&
        typeof s.dispose === "function");
}
function isAgentsService(value) {
    if (!value || typeof value !== "object")
        return false;
    const s = value;
    return (s.schema === AGENTS_SERVICE_SCHEMA &&
        typeof s.read === "function" &&
        typeof s.cancel === "function" &&
        typeof s.dispose === "function");
}
function isProfilesService(value) {
    if (!value || typeof value !== "object")
        return false;
    const s = value;
    return (s.schema === PROFILES_SERVICE_SCHEMA &&
        typeof s.apply === "function" &&
        typeof s.dispose === "function");
}
function discoverService(pi, context, channel, guard, timeoutMs = DISCOVERY_TIMEOUT_MS) {
    if (!pi?.events || typeof pi.events.emit !== "function")
        return Promise.resolve(undefined);
    return new Promise((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (settled)
                return;
            settled = true;
            resolve(undefined);
        }, timeoutMs);
        timer.unref?.();
        const respond = (value) => {
            if (!guard(value))
                return;
            if (settled) {
                safeDispose(value);
                return;
            }
            settled = true;
            clearTimeout(timer);
            resolve(value);
        };
        try {
            pi.events.emit(channel, { context, respond });
        }
        catch {
            if (!settled) {
                settled = true;
                clearTimeout(timer);
                resolve(undefined);
            }
        }
    });
}
async function readPermissionsFromAdapter(adapter) {
    if (typeof adapter.readSnapshot === "function") {
        const snap = await adapter.readSnapshot();
        const mode = parsePermissionMode(snap?.mode);
        const defaultMode = parsePermissionMode(snap?.defaultMode);
        const yolo = snap?.yolo === "ON" || mode === "yolo" || mode === "super-yolo";
        return {
            available: true,
            ...(mode ? { mode } : {}),
            ...(defaultMode ? { defaultMode } : {}),
            yolo,
        };
    }
    const mode = typeof adapter.readMode === "function" ? parsePermissionMode(await adapter.readMode()) : undefined;
    const display = await adapter.read();
    const yolo = display === "ON" || mode === "yolo" || mode === "super-yolo";
    return {
        available: true,
        ...(mode ? { mode } : {}),
        yolo,
    };
}
export async function handleGentleControl(pi, context, req, opts) {
    const reqId = req.reqId;
    const action = req.action;
    const timeoutMs = opts.discoveryTimeoutMs ?? DISCOVERY_TIMEOUT_MS;
    const env = opts.env ?? process.env;
    const homeDir = opts.homeDir ?? os.homedir();
    if (opts.redactContent) {
        return {
            reqId,
            ok: false,
            action,
            error: "Gentle Control is disabled while redactContent is enabled",
        };
    }
    switch (action) {
        case "get_state": {
            const [yoloAdapter, reviewService, agentsService, profilesService] = await Promise.all([
                discoverService(pi, context, YOLO_HOST_UI_CHANNEL, isYoloUiAdapter, timeoutMs),
                discoverService(pi, context, REVIEW_SERVICE_CHANNEL, isReviewService, timeoutMs),
                discoverService(pi, context, AGENTS_SERVICE_CHANNEL, isAgentsService, timeoutMs),
                discoverService(pi, context, PROFILES_SERVICE_CHANNEL, isProfilesService, timeoutMs),
            ]);
            try {
                const [permissions, review, subagents, sessions] = await Promise.all([
                    (async () => {
                        if (!yoloAdapter)
                            return { available: false };
                        try {
                            return await readPermissionsFromAdapter(yoloAdapter);
                        }
                        catch {
                            return { available: false };
                        }
                    })(),
                    (async () => {
                        if (!reviewService)
                            return unavailableReview();
                        try {
                            return projectReviewOutcome(await reviewService.read());
                        }
                        catch {
                            return unavailableReview();
                        }
                    })(),
                    (async () => {
                        if (!agentsService)
                            return { available: false, items: [] };
                        try {
                            return projectSubagentsRead(agentsService.read());
                        }
                        catch {
                            return { available: false, items: [] };
                        }
                    })(),
                    listSessionsState(context, "project", opts.sessionManager),
                ]);
                const savedProfiles = readSavedProfilesSummary(env, homeDir);
                const profiles = {
                    available: !!profilesService,
                    active: savedProfiles.active,
                    items: savedProfiles.items,
                };
                const desktopRpcAvailable = !!opts.desktopRpc && hasDesktopRpcCommand(pi);
                return { reqId, ok: true, action, permissions, review, subagents, profiles, sessions, desktopRpcAvailable };
            }
            finally {
                safeDispose(yoloAdapter);
                safeDispose(reviewService);
                safeDispose(agentsService);
                safeDispose(profilesService);
            }
        }
        case "set_permission_mode": {
            const targetMode = parsePermissionMode(req.mode);
            if (!targetMode) {
                return { reqId, ok: false, action, error: "Invalid permission mode" };
            }
            const adapter = await discoverService(pi, context, YOLO_HOST_UI_CHANNEL, isYoloUiAdapter, timeoutMs);
            if (!adapter) {
                return {
                    reqId,
                    ok: false,
                    action,
                    permissions: { available: false },
                    error: "Permissions owner unavailable for this session",
                };
            }
            try {
                if (typeof adapter.setMode !== "function") {
                    const permissions = await readPermissionsFromAdapter(adapter).catch(() => ({ available: false }));
                    return {
                        reqId,
                        ok: false,
                        action,
                        permissions,
                        error: "Session permissions adapter does not support changing mode",
                    };
                }
                const applied = await adapter.setMode(targetMode);
                const permissions = await readPermissionsFromAdapter(adapter).catch(() => applied ? { available: true, mode: targetMode } : { available: true });
                if (!applied) {
                    return {
                        reqId,
                        ok: false,
                        action,
                        permissions,
                        error: "Permission mode change was not applied",
                    };
                }
                return { reqId, ok: true, action, permissions };
            }
            catch (err) {
                return { reqId, ok: false, action, error: safeError(err) };
            }
            finally {
                safeDispose(adapter);
            }
        }
        case "set_review_mode": {
            if (typeof req.enabled !== "boolean") {
                return { reqId, ok: false, action, error: "Invalid review mode enabled flag" };
            }
            const scope = req.scope === "global" ? "global" : req.scope === "clone" || req.scope === undefined ? "clone" : "";
            if (scope !== "clone" && scope !== "global") {
                return { reqId, ok: false, action, error: "Invalid review mode scope" };
            }
            const service = await discoverService(pi, context, REVIEW_SERVICE_CHANNEL, isReviewService, timeoutMs);
            if (!service) {
                return {
                    reqId,
                    ok: false,
                    action,
                    review: unavailableReview(),
                    error: "Review mode owner unavailable for this session",
                };
            }
            try {
                const outcome = await service.write({ enabled: req.enabled, scope });
                const review = projectReviewOutcome(outcome);
                if (!review.available) {
                    return {
                        reqId,
                        ok: false,
                        action,
                        review,
                        error: "Review mode change did not confirm",
                    };
                }
                return { reqId, ok: true, action, review };
            }
            catch (err) {
                return { reqId, ok: false, action, review: unavailableReview(), error: safeError(err) };
            }
            finally {
                safeDispose(service);
            }
        }
        case "cancel_subagent": {
            const taskId = typeof req.taskId === "string" ? req.taskId.trim() : "";
            if (!taskId || taskId.length > 128) {
                return { reqId, ok: false, action, error: "Invalid subagent taskId" };
            }
            const service = await discoverService(pi, context, AGENTS_SERVICE_CHANNEL, isAgentsService, timeoutMs);
            if (!service) {
                return {
                    reqId,
                    ok: false,
                    action,
                    subagents: { available: false, items: [] },
                    error: "Subagents owner unavailable for this session",
                };
            }
            try {
                const outcome = service.cancel(taskId);
                const subagents = projectSubagentsRead(service.read());
                if (!outcome || outcome.kind !== "ok") {
                    return {
                        reqId,
                        ok: false,
                        action,
                        subagents,
                        error: "Subagent not found in this session",
                    };
                }
                return {
                    reqId,
                    ok: true,
                    action,
                    subagents,
                    cancelled: {
                        taskId,
                        requested: Boolean(outcome.requested),
                        changed: Boolean(outcome.changed),
                    },
                };
            }
            catch (err) {
                return { reqId, ok: false, action, error: safeError(err) };
            }
            finally {
                safeDispose(service);
            }
        }
        case "apply_profile": {
            const profile = typeof req.profile === "string" ? req.profile.trim() : "";
            if (!profile || profile.length > MAX_PROFILE_NAME_CHARS) {
                return { reqId, ok: false, action, error: "Invalid profile name" };
            }
            const mode = req.profileMode === "default" ? "default" : "session";
            const confirmation = typeof req.confirmation === "string" && req.confirmation.trim().length > 0
                ? req.confirmation.trim().slice(0, 128)
                : undefined;
            const service = await discoverService(pi, context, PROFILES_SERVICE_CHANNEL, isProfilesService, timeoutMs);
            if (!service) {
                return {
                    reqId,
                    ok: false,
                    action,
                    profiles: { available: false, items: [] },
                    error: "Profiles owner unavailable for this session",
                };
            }
            try {
                const raw = await service.apply({ profile, mode, ...(confirmation ? { confirmation } : {}) });
                const saved = readSavedProfilesSummary(env, homeDir);
                const profiles = {
                    available: true,
                    active: raw?.status === "applied" ? profile : saved.active,
                    items: saved.items,
                };
                if (raw?.status === "confirmation_required") {
                    const confirmationToken = typeof raw.confirmation === "string" ? truncateStr(raw.confirmation.trim(), 128) : "";
                    if (!confirmationToken) {
                        return { reqId, ok: false, action, profiles, error: "Profile confirmation token missing" };
                    }
                    const profileResult = {
                        status: "confirmation_required",
                        profile,
                        mode,
                        title: truncateStr(String(raw.title ?? "Confirm profile change"), 200),
                        message: truncateStr(String(raw.message ?? ""), 1000),
                        confirmation: confirmationToken,
                    };
                    return { reqId, ok: true, action, profiles, profileResult };
                }
                if (raw?.status === "applied") {
                    return {
                        reqId,
                        ok: true,
                        action,
                        profiles,
                        profileResult: { status: "applied", profile, mode, notes: projectProfileNotes(raw.notes) },
                    };
                }
                if (raw?.status === "not_applied") {
                    return {
                        reqId,
                        ok: false,
                        action,
                        profiles,
                        profileResult: { status: "not_applied", profile, mode, notes: projectProfileNotes(raw.notes) },
                        error: "Profile was not applied",
                    };
                }
                if (raw?.status === "unknown_profile") {
                    return {
                        reqId,
                        ok: false,
                        action,
                        profiles,
                        profileResult: { status: "unknown_profile", profile, mode },
                        error: "No saved profile with that name",
                    };
                }
                if (raw?.status === "busy") {
                    return {
                        reqId,
                        ok: false,
                        action,
                        profiles,
                        profileResult: { status: "busy", profile, mode },
                        error: "Another profile apply is in progress",
                    };
                }
                return { reqId, ok: false, action, profiles, error: "Unexpected profile apply response" };
            }
            catch (err) {
                return { reqId, ok: false, action, error: safeError(err) };
            }
            finally {
                safeDispose(service);
            }
        }
        case "clear_profile": {
            const service = await discoverService(pi, context, PROFILES_SERVICE_CHANNEL, isProfilesService, timeoutMs);
            if (!service || typeof service.clear !== "function") {
                safeDispose(service);
                return { reqId, ok: false, action, error: "Profiles clear unavailable for this session" };
            }
            try {
                const raw = await service.clear();
                const saved = readSavedProfilesSummary(env, homeDir);
                const profiles = { available: true, active: saved.active, items: saved.items };
                if (raw?.status === "cleared" || raw?.status === "unchanged") {
                    return { reqId, ok: true, action, profiles, profileResult: { status: raw.status } };
                }
                return { reqId, ok: false, action, profiles, error: "Could not clear session profile" };
            }
            catch (err) {
                return { reqId, ok: false, action, error: safeError(err) };
            }
            finally {
                safeDispose(service);
            }
        }
        case "get_profile_editor": {
            const models = listAvailableModels(context).items;
            const rpc = opts.desktopRpc;
            if (!rpc || !hasDesktopRpcCommand(pi)) {
                const disk = readSavedProfilesDisk(env, homeDir);
                const profileEditor = {
                    canEdit: false,
                    profiles: disk.profiles,
                    workflow: disk.workflow,
                    active: disk.active,
                    binding: null,
                    agentDefinitions: [],
                    models,
                    revision: null,
                };
                return { reqId, ok: true, action, profileEditor };
            }
            const [configRes, defsRes, bindingRes] = await Promise.all([
                rpc.call(pi, "get_config", { store: "profiles" }),
                rpc.call(pi, "list_agent_definitions", {}),
                rpc.call(pi, "get_profile_binding", {}),
            ]);
            const binding = bindingRes?.ok ? mapProfileBinding(bindingRes.data) : null;
            const agentDefinitions = defsRes?.ok ? mapAgentDefinitions(defsRes.data) : [];
            if (configRes?.ok && configRes.data && typeof configRes.data === "object") {
                const cfgData = configRes.data;
                const rawStore = (cfgData.value && typeof cfgData.value === "object" && !Array.isArray(cfgData.value)
                    ? cfgData.value
                    : cfgData.config && typeof cfgData.config === "object" && !Array.isArray(cfgData.config)
                        ? cfgData.config
                        : cfgData);
                const rawProfiles = rawStore.profiles && typeof rawStore.profiles === "object" && !Array.isArray(rawStore.profiles)
                    ? rawStore.profiles
                    : {};
                const profiles = {};
                for (const [k, v] of Object.entries(rawProfiles)) {
                    const trimmed = k.trim();
                    if (!trimmed || trimmed.length > MAX_PROFILE_NAME_CHARS)
                        continue;
                    profiles[trimmed] = v;
                    if (Object.keys(profiles).length >= 128)
                        break;
                }
                const active = typeof rawStore.active === "string" && rawStore.active.trim()
                    ? truncateStr(rawStore.active.trim(), MAX_PROFILE_NAME_CHARS)
                    : binding?.effective ?? null;
                const revision = typeof cfgData.revision === "string" && cfgData.revision.trim()
                    ? truncateStr(cfgData.revision.trim(), 128)
                    : typeof cfgData.etag === "string" && cfgData.etag.trim()
                        ? truncateStr(cfgData.etag.trim(), 128)
                        : null;
                const profileEditor = {
                    canEdit: true,
                    profiles,
                    workflow: rawStore.workflow ?? cfgData.workflow ?? null,
                    active,
                    binding,
                    agentDefinitions,
                    models,
                    revision,
                };
                return { reqId, ok: true, action, profileEditor };
            }
            // Clean fallback when `/gentle:desktop` timed out or returned `unsupported_method`
            const disk = readSavedProfilesDisk(env, homeDir);
            const profileEditor = {
                canEdit: false,
                profiles: disk.profiles,
                workflow: disk.workflow,
                active: disk.active ?? binding?.effective ?? null,
                binding,
                agentDefinitions,
                models,
                revision: null,
            };
            return { reqId, ok: true, action, profileEditor };
        }
        case "save_profile": {
            const profile = typeof req.profile === "string" ? req.profile.trim() : "";
            if (!profile || profile.length > MAX_PROFILE_NAME_CHARS) {
                return { reqId, ok: false, action, error: "Invalid profile name" };
            }
            if (!req.profileDraft ||
                typeof req.profileDraft !== "object" ||
                Array.isArray(req.profileDraft) ||
                !req.profileDraft.config ||
                typeof req.profileDraft.config !== "object" ||
                Array.isArray(req.profileDraft.config)) {
                return { reqId, ok: false, action, error: "Invalid profileDraft" };
            }
            const rpc = opts.desktopRpc;
            if (!rpc || !hasDesktopRpcCommand(pi)) {
                const profileSave = {
                    profile,
                    status: "not_saved",
                    notes: [{ level: "warning", text: "Desktop RPC unavailable" }],
                };
                return { reqId, ok: false, action, profileSave, error: "Desktop RPC unavailable" };
            }
            const draft = {
                config: req.profileDraft.config,
                ...(typeof req.profileDraft.orchestratorMode === "string"
                    ? { orchestratorMode: truncateStr(req.profileDraft.orchestratorMode.trim(), 64) }
                    : req.profileDraft.orchestratorMode === null
                        ? { orchestratorMode: null }
                        : {}),
                ...(typeof req.profileDraft.controlledEngineering === "boolean"
                    ? { controlledEngineering: req.profileDraft.controlledEngineering }
                    : req.profileDraft.controlledEngineering === null
                        ? { controlledEngineering: null }
                        : {}),
            };
            const base = req.profileBase && typeof req.profileBase === "object" && !Array.isArray(req.profileBase)
                ? req.profileBase
                : undefined;
            // Security invariant: NEVER forward `confirmation` from mobile so global routing refresh stays desktop-gated.
            const res = await rpc.call(pi, "save_profile", {
                profile,
                draft,
                ...(base ? { base } : {}),
            });
            if (!res) {
                const profileSave = { profile, status: "not_saved" };
                return { reqId, ok: false, action, profileSave, error: "Desktop RPC timed out or unavailable" };
            }
            if (!res.ok) {
                const code = res.error?.code;
                if (code === "unsupported_method") {
                    const profileSave = {
                        profile,
                        status: "not_saved",
                        notes: [{ level: "warning", text: "Gentle Shell does not support save_profile" }],
                    };
                    return { reqId, ok: false, action, profileSave, error: "unsupported_method" };
                }
                if (code === "stale") {
                    const msg = truncateStr(res.error?.message ?? "Profile changed on disk", MAX_ERROR_CHARS);
                    const profileSave = {
                        profile,
                        status: "stale",
                        notes: [{ level: "warning", text: msg }],
                    };
                    return { reqId, ok: false, action, profileSave, error: msg };
                }
                const msg = truncateStr(res.error?.message ?? "save_profile failed", MAX_ERROR_CHARS);
                const profileSave = {
                    profile,
                    status: "not_saved",
                    notes: [{ level: "error", text: msg }],
                };
                return { reqId, ok: false, action, profileSave, error: msg };
            }
            const rawStatus = typeof res.data?.status === "string" ? res.data.status : "saved";
            const notes = projectProfileNotes(res.data?.notes);
            if (rawStatus === "saved") {
                const profileSave = {
                    profile,
                    status: "saved",
                    ...(notes.length > 0 ? { notes } : {}),
                };
                return { reqId, ok: true, action, profileSave };
            }
            if (rawStatus === "stale") {
                const profileSave = {
                    profile,
                    status: "stale",
                    ...(notes.length > 0 ? { notes } : {}),
                };
                return { reqId, ok: false, action, profileSave, error: "Profile changed on disk; reload before saving" };
            }
            const profileSave = {
                profile,
                status: "not_saved",
                ...(notes.length > 0 ? { notes } : {}),
            };
            return {
                reqId,
                ok: false,
                action,
                profileSave,
                error: truncateStr(String(res.data?.message ?? "Profile was not saved"), MAX_ERROR_CHARS),
            };
        }
        case "list_sessions": {
            const scope = req.sessionScope === "all" ? "all" : "project";
            const sessions = await listSessionsState(context, scope, opts.sessionManager);
            return {
                reqId,
                ok: sessions.available,
                action,
                sessions,
                ...(sessions.available ? {} : { error: "Sessions unavailable for this agent" }),
            };
        }
        case "switch_session": {
            const sessionId = typeof req.sessionId === "string" ? req.sessionId.trim() : "";
            if (!sessionId || sessionId.length > MAX_SESSION_ID_CHARS) {
                return { reqId, ok: false, action, error: "Invalid sessionId" };
            }
            const sCtx = readSessionContext(context);
            const sm = await resolveSessionManager(opts.sessionManager);
            if (!sCtx || !sm || typeof sCtx.switchSession !== "function") {
                return { reqId, ok: false, action, error: "In-place session switching is not available in this context" };
            }
            try {
                const foundPath = sm.findById(sCtx.cwd, sessionId, sCtx.sessionDir);
                if (!foundPath) {
                    return { reqId, ok: false, action, error: "Session not found" };
                }
                const outcome = await sCtx.switchSession(foundPath);
                if (outcome && typeof outcome === "object" && outcome.cancelled === true) {
                    return { reqId, ok: false, action, error: "Session switch was cancelled" };
                }
                return { reqId, ok: true, action };
            }
            catch (err) {
                return { reqId, ok: false, action, error: safeError(err) };
            }
        }
        case "list_jobs": {
            const rpc = opts.desktopRpc;
            if (!rpc)
                return { reqId, ok: false, action, jobs: { available: false, running: [], recent: [] }, error: "Desktop RPC unavailable" };
            const res = await rpc.call(pi, "list_jobs", {});
            if (!res)
                return { reqId, ok: true, action, jobs: { available: false, running: [], recent: [] } };
            if (!res.ok)
                return { reqId, ok: false, action, jobs: { available: false, running: [], recent: [] }, error: truncateStr(res.error?.message ?? "list_jobs failed", MAX_ERROR_CHARS) };
            return { reqId, ok: true, action, jobs: mapJobsData(res.data) };
        }
        case "get_job_output": {
            const jobId = typeof req.jobId === "string" ? req.jobId.trim().slice(0, 128) : "";
            if (!jobId)
                return { reqId, ok: false, action, error: "Missing jobId" };
            const rpc = opts.desktopRpc;
            if (!rpc)
                return { reqId, ok: false, action, error: "Desktop RPC unavailable" };
            const res = await rpc.call(pi, "get_job_output", { id: jobId });
            if (!res || !res.ok)
                return { reqId, ok: false, action, error: truncateStr(res?.error?.message ?? "Job output unavailable", MAX_ERROR_CHARS) };
            const job = res.data?.job;
            const jobOutput = {
                id: jobId,
                ...(typeof job?.label === "string" ? { label: truncateStr(job.label, 256) } : {}),
                ...(typeof job?.status === "string" ? { status: truncateStr(job.status, 32) } : {}),
                output: truncateStr(String(res.data?.output ?? ""), 131_072),
                truncated: res.data?.truncated === true,
            };
            return { reqId, ok: true, action, jobOutput };
        }
        case "cancel_job": {
            const jobId = typeof req.jobId === "string" ? req.jobId.trim().slice(0, 128) : "";
            if (!jobId)
                return { reqId, ok: false, action, error: "Missing jobId" };
            const rpc = opts.desktopRpc;
            if (!rpc)
                return { reqId, ok: false, action, error: "Desktop RPC unavailable" };
            const res = await rpc.call(pi, "cancel_job", { id: jobId });
            if (!res || !res.ok)
                return { reqId, ok: false, action, error: truncateStr(res?.error?.message ?? "cancel_job failed", MAX_ERROR_CHARS) };
            const refreshed = await rpc.call(pi, "list_jobs", {});
            return { reqId, ok: true, action, ...(refreshed?.ok ? { jobs: mapJobsData(refreshed.data) } : {}) };
        }
        case "get_changes": {
            const rpc = opts.desktopRpc;
            if (!rpc)
                return { reqId, ok: false, action, changes: { available: false, roots: [], files: [], truncated: false }, error: "Desktop RPC unavailable" };
            const res = await rpc.call(pi, "get_changes", {});
            if (!res)
                return { reqId, ok: true, action, changes: { available: false, roots: [], files: [], truncated: false } };
            if (!res.ok)
                return { reqId, ok: false, action, changes: { available: false, roots: [], files: [], truncated: false }, error: truncateStr(res.error?.message ?? "get_changes failed", MAX_ERROR_CHARS) };
            const roots = Array.isArray(res.data?.roots)
                ? res.data.roots
                    .filter((r) => r && typeof r.id === "string")
                    .slice(0, 32)
                    .map((r) => ({ id: truncateStr(r.id, 128), label: truncateStr(String(r.label ?? r.id), 256) }))
                : [];
            const files = Array.isArray(res.data?.files)
                ? res.data.files
                    .filter((f) => f && typeof f.path === "string" && validateSafeRelativeChangePath(f.path) !== null)
                    .slice(0, 250)
                    .map((f) => ({
                    root: truncateStr(String(f.root ?? roots[0]?.id ?? "main"), 128),
                    path: truncateStr(f.path, MAX_CHANGE_PATH_CHARS),
                    status: truncateStr(String(f.status ?? "modified"), 32),
                    ...(typeof f.added === "number" && Number.isInteger(f.added) && f.added >= 0 ? { added: f.added } : {}),
                    ...(typeof f.deleted === "number" && Number.isInteger(f.deleted) && f.deleted >= 0 ? { deleted: f.deleted } : {}),
                }))
                : [];
            const changes = { available: true, roots, files, truncated: res.data?.truncated === true };
            return { reqId, ok: true, action, changes };
        }
        case "get_change_diff": {
            const safeFilePath = typeof req.filePath === "string" ? validateSafeRelativeChangePath(req.filePath) : null;
            const rootId = typeof req.rootId === "string" && req.rootId.trim() ? req.rootId.trim().slice(0, 128) : "main";
            if (!safeFilePath)
                return { reqId, ok: false, action, error: "Blocked or invalid filePath" };
            const rpc = opts.desktopRpc;
            if (!rpc)
                return { reqId, ok: false, action, error: "Desktop RPC unavailable" };
            const res = await rpc.call(pi, "get_change_diff", { root: rootId, path: safeFilePath });
            if (!res || !res.ok)
                return { reqId, ok: false, action, error: truncateStr(res?.error?.message ?? "get_change_diff failed", MAX_ERROR_CHARS) };
            const changeDiff = {
                root: truncateStr(String(res.data?.root ?? rootId), 128),
                path: truncateStr(String(res.data?.path ?? safeFilePath), MAX_CHANGE_PATH_CHARS),
                diff: truncateStr(String(res.data?.diff ?? ""), 131_072),
                truncated: res.data?.truncated === true,
            };
            return { reqId, ok: true, action, changeDiff };
        }
        case "get_subagent_thread": {
            const taskId = typeof req.taskId === "string" ? req.taskId.trim().slice(0, 128) : "";
            if (!taskId)
                return { reqId, ok: false, action, error: "Missing taskId" };
            const rpc = opts.desktopRpc;
            if (!rpc)
                return { reqId, ok: false, action, error: "Desktop RPC unavailable" };
            const res = await rpc.call(pi, "get_subagent_thread", {
                id: taskId,
                ...(typeof req.sinceVersion === "number" ? { sinceVersion: req.sinceVersion } : {}),
            });
            if (!res || !res.ok)
                return { reqId, ok: false, action, error: truncateStr(res?.error?.message ?? "get_subagent_thread failed", MAX_ERROR_CHARS) };
            const rawItems = Array.isArray(res.data?.items)
                ? res.data.items.filter((it) => it && typeof it === "object").slice(0, 200)
                : [];
            const items = [];
            let totalBytes = 0;
            let budgetTruncated = false;
            for (const it of rawItems) {
                const mapped = {
                    kind: truncateStr(String(it.kind ?? "text"), 32),
                    ...(typeof it.text === "string" ? { text: truncateStr(it.text, 16_384) } : {}),
                    ...(typeof it.name === "string" ? { name: truncateStr(it.name, 128) } : {}),
                    ...(typeof it.args === "string" ? { args: truncateStr(it.args, 4096) } : {}),
                    ...(typeof it.running === "boolean" ? { running: it.running } : {}),
                    ...(typeof it.isError === "boolean" ? { isError: it.isError } : {}),
                    ...(typeof it.output === "string" ? { output: truncateStr(it.output, 16_384) } : {}),
                };
                const itemBytes = Buffer.byteLength(JSON.stringify(mapped), "utf8");
                if (totalBytes + itemBytes > MAX_SUBAGENT_THREAD_BYTES) {
                    budgetTruncated = true;
                    break;
                }
                totalBytes += itemBytes;
                items.push(mapped);
            }
            const subagentThread = {
                id: taskId,
                version: typeof res.data?.version === "number" && Number.isInteger(res.data.version) ? res.data.version : 0,
                items,
                ...(typeof res.data?.dropped === "number" && Number.isInteger(res.data.dropped) ? { dropped: res.data.dropped } : {}),
                truncated: res.data?.truncated === true || budgetTruncated,
            };
            return { reqId, ok: true, action, subagentThread };
        }
        case "get_background_subagents":
        case "set_background_subagents": {
            const rpc = opts.desktopRpc;
            if (!rpc) {
                return { reqId, ok: false, action, backgroundSubagents: { available: false, effective: false }, error: "Desktop RPC unavailable" };
            }
            const method = action;
            const params = action === "set_background_subagents"
                ? {
                    policy: req.policy === "on" ? "on" : "off",
                    ...(typeof req.confirmation === "string" && req.confirmation.trim()
                        ? { confirmationToken: req.confirmation.trim() }
                        : {}),
                }
                : {};
            const res = await rpc.call(pi, method, params);
            if (!res) {
                return { reqId, ok: true, action, backgroundSubagents: { available: false, effective: false } };
            }
            if (!res.ok) {
                return {
                    reqId,
                    ok: false,
                    action,
                    backgroundSubagents: { available: false, effective: false },
                    error: truncateStr(res.error?.message ?? `${action} failed`, MAX_ERROR_CHARS),
                };
            }
            const st = res.data?.state && typeof res.data.state === "object" ? res.data.state : res.data;
            const backgroundSubagents = {
                available: true,
                effective: st?.effective === true || st?.effective === "on",
                ...(typeof st?.source === "string" ? { source: truncateStr(st.source, 32) } : {}),
                ...(typeof st?.capability === "string" ? { capability: truncateStr(st.capability, 32) } : {}),
                ...(typeof res.data?.status === "string" ? { status: truncateStr(res.data.status, 64) } : {}),
                ...(typeof res.data?.confirmationToken === "string" ? { confirmation: truncateStr(res.data.confirmationToken, 128) } : {}),
                ...(typeof res.data?.message === "string" ? { message: truncateStr(res.data.message, 500) } : {}),
            };
            return { reqId, ok: true, action, backgroundSubagents };
        }
        case "get_update_status": {
            const rpc = opts.desktopRpc;
            if (!rpc)
                return { reqId, ok: true, action, updateStatus: { available: false } };
            const res = await rpc.call(pi, "get_update_status", {});
            if (!res || !res.ok)
                return { reqId, ok: true, action, updateStatus: { available: false } };
            const updateStatus = {
                available: true,
                ...(typeof res.data?.current === "string" ? { current: truncateStr(res.data.current, 64) } : {}),
                ...(typeof res.data?.latest === "string" ? { latest: truncateStr(res.data.latest, 64) } : {}),
                ...(typeof res.data?.updateAvailable === "boolean" ? { updateAvailable: res.data.updateAvailable } : {}),
                ...(typeof res.data?.notes === "string" ? { notes: truncateStr(res.data.notes, 1000) } : {}),
            };
            return { reqId, ok: true, action, updateStatus };
        }
        case "list_models": {
            const models = listAvailableModels(context);
            return { reqId, ok: models.available, action, models, ...(models.available ? {} : { error: "Model registry unavailable" }) };
        }
        case "set_model": {
            const provider = typeof req.provider === "string" ? req.provider.trim() : "";
            const modelId = typeof req.modelId === "string" ? req.modelId.trim() : "";
            if (!provider || !modelId)
                return { reqId, ok: false, action, error: "provider and modelId are required" };
            const ctx = context;
            const setModel = pi?.setModel;
            const available = ctx?.modelRegistry?.getAvailable?.() ?? [];
            const found = available.find((m) => m?.provider === provider && m?.id === modelId);
            if (!found || typeof setModel !== "function") {
                return { reqId, ok: false, action, error: "Model not found or setModel unavailable" };
            }
            try {
                const applied = await setModel.call(pi, found);
                if (applied === false)
                    return { reqId, ok: false, action, error: "Model change rejected" };
                const refreshed = listAvailableModels(context);
                return {
                    reqId,
                    ok: true,
                    action,
                    models: {
                        ...refreshed,
                        activeProvider: provider,
                        activeModelId: modelId,
                        items: refreshed.items.map((it) => ({ ...it, active: it.provider === provider && it.id === modelId })),
                    },
                };
            }
            catch (err) {
                return { reqId, ok: false, action, error: safeError(err) };
            }
        }
        case "get_queue":
        case "edit_queued":
        case "send_queued_now": {
            const ctx = context;
            if (action === "send_queued_now") {
                try {
                    ctx?.abort?.();
                }
                catch {
                    /* ignore */
                }
            }
            const hasPending = typeof ctx?.hasPendingMessages === "function" ? !!ctx.hasPendingMessages() : false;
            return {
                reqId,
                ok: true,
                action,
                queue: {
                    available: hasPending,
                    canEdit: false,
                    steering: [],
                    followUp: [],
                    poppedText: null,
                },
            };
        }
        default:
            return { reqId, ok: false, action, error: "Unsupported control action" };
    }
}
