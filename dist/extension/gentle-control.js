export const YOLO_HOST_UI_CHANNEL = "gentle:yolo:host-ui";
export const REVIEW_SERVICE_CHANNEL = "gentle:desktop:review-service";
export const REVIEW_SERVICE_SCHEMA = "gentle-pi.desktop-review-service/v1";
export const AGENTS_SERVICE_CHANNEL = "gentle:desktop:agents-service";
export const AGENTS_SERVICE_SCHEMA = "gentle-pi.desktop-agents-service/v1";
const DISCOVERY_TIMEOUT_MS = 150;
const MAX_ERROR_CHARS = 500;
const MAX_SUBAGENTS = 50;
const VALID_PERMISSION_MODES = new Set(["normal", "auto", "yolo", "super-yolo"]);
const ACTIVE_TOOL_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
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
            const [yoloAdapter, reviewService, agentsService] = await Promise.all([
                discoverService(pi, context, YOLO_HOST_UI_CHANNEL, isYoloUiAdapter, timeoutMs),
                discoverService(pi, context, REVIEW_SERVICE_CHANNEL, isReviewService, timeoutMs),
                discoverService(pi, context, AGENTS_SERVICE_CHANNEL, isAgentsService, timeoutMs),
            ]);
            try {
                const [permissions, review, subagents] = await Promise.all([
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
                ]);
                return { reqId, ok: true, action, permissions, review, subagents };
            }
            finally {
                safeDispose(yoloAdapter);
                safeDispose(reviewService);
                safeDispose(agentsService);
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
        default:
            return { reqId, ok: false, action, error: "Unsupported control action" };
    }
}
