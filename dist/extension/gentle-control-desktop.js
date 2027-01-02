import { hasDesktopRpcCommand } from "./desktop-rpc.js";
import { MAX_CHANGE_PATH_CHARS, MAX_ERROR_CHARS, MAX_PROFILE_NAME_CHARS, MAX_SESSION_ID_CHARS, MAX_SUBAGENT_THREAD_BYTES, asRecord, listAvailableModels, listSessionsState, mapAgentDefinitions, mapJobsData, mapProfileBinding, projectProfileNotes, readSavedProfilesDisk, readSessionContext, resolveSessionManager, safeError, truncateStr, validateSafeRelativeChangePath, } from "./gentle-control-helpers.js";
export async function handleProfileEditorGet(c) {
    const { pi, context, reqId, action, env, homeDir, desktopRpc: rpc } = c;
    const models = listAvailableModels(context).items;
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
    const cfgData = configRes?.ok ? asRecord(configRes.data) : null;
    if (cfgData) {
        const rawStore = asRecord(cfgData.value) ?? asRecord(cfgData.config) ?? cfgData;
        const rawProfiles = asRecord(rawStore.profiles) ?? {};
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
export async function handleProfileSave(c) {
    const { pi, req, reqId, action, desktopRpc: rpc } = c;
    const profile = typeof req.profile === "string" ? req.profile.trim() : "";
    if (!profile || profile.length > MAX_PROFILE_NAME_CHARS) {
        return { reqId, ok: false, action, error: "Invalid profile name" };
    }
    const rawDraft = asRecord(req.profileDraft);
    const rawConfig = asRecord(rawDraft?.config);
    if (!rawDraft || !rawConfig) {
        return { reqId, ok: false, action, error: "Invalid profileDraft" };
    }
    if (!rpc || !hasDesktopRpcCommand(pi)) {
        const profileSave = {
            profile,
            status: "not_saved",
            notes: [{ level: "warning", text: "Desktop RPC unavailable" }],
        };
        return { reqId, ok: false, action, profileSave, error: "Desktop RPC unavailable" };
    }
    const draft = {
        config: rawConfig,
        ...(typeof rawDraft.orchestratorMode === "string"
            ? { orchestratorMode: truncateStr(rawDraft.orchestratorMode.trim(), 64) }
            : rawDraft.orchestratorMode === null
                ? { orchestratorMode: null }
                : {}),
        ...(typeof rawDraft.controlledEngineering === "boolean"
            ? { controlledEngineering: rawDraft.controlledEngineering }
            : rawDraft.controlledEngineering === null
                ? { controlledEngineering: null }
                : {}),
    };
    const base = asRecord(req.profileBase) ?? undefined;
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
    const resData = asRecord(res.data);
    const rawStatus = typeof resData?.status === "string" ? resData.status : "saved";
    const notes = projectProfileNotes(resData?.notes);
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
        error: truncateStr(String(resData?.message ?? "Profile was not saved"), MAX_ERROR_CHARS),
    };
}
export async function handleSessionsAction(c) {
    const { context, req, reqId, action, sessionManager } = c;
    if (action === "list_sessions") {
        const scope = req.sessionScope === "all" ? "all" : "project";
        const sessions = await listSessionsState(context, scope, sessionManager);
        return {
            reqId,
            ok: sessions.available,
            action,
            sessions,
            ...(sessions.available ? {} : { error: "Sessions unavailable for this agent" }),
        };
    }
    const sessionId = typeof req.sessionId === "string" ? req.sessionId.trim() : "";
    if (!sessionId || sessionId.length > MAX_SESSION_ID_CHARS) {
        return { reqId, ok: false, action, error: "Invalid sessionId" };
    }
    const sCtx = readSessionContext(context);
    const sm = await resolveSessionManager(sessionManager);
    if (!sCtx || !sm || typeof sCtx.switchSession !== "function") {
        return { reqId, ok: false, action, error: "In-place session switching is not available in this context" };
    }
    try {
        const foundPath = sm.findById(sCtx.cwd, sessionId, sCtx.sessionDir);
        if (!foundPath) {
            return { reqId, ok: false, action, error: "Session not found" };
        }
        const outcome = await sCtx.switchSession(foundPath);
        if (asRecord(outcome)?.cancelled === true) {
            return { reqId, ok: false, action, error: "Session switch was cancelled" };
        }
        return { reqId, ok: true, action };
    }
    catch (err) {
        return { reqId, ok: false, action, error: safeError(err) };
    }
}
export async function handleJobsAction(c) {
    const { pi, req, reqId, action, desktopRpc: rpc } = c;
    if (action === "list_jobs") {
        if (!rpc)
            return { reqId, ok: false, action, jobs: { available: false, running: [], recent: [] }, error: "Desktop RPC unavailable" };
        const res = await rpc.call(pi, "list_jobs", {});
        if (!res)
            return { reqId, ok: true, action, jobs: { available: false, running: [], recent: [] } };
        if (!res.ok)
            return { reqId, ok: false, action, jobs: { available: false, running: [], recent: [] }, error: truncateStr(res.error?.message ?? "list_jobs failed", MAX_ERROR_CHARS) };
        return { reqId, ok: true, action, jobs: mapJobsData(res.data) };
    }
    const jobId = typeof req.jobId === "string" ? req.jobId.trim().slice(0, 128) : "";
    if (!jobId)
        return { reqId, ok: false, action, error: "Missing jobId" };
    if (!rpc)
        return { reqId, ok: false, action, error: "Desktop RPC unavailable" };
    if (action === "get_job_output") {
        const res = await rpc.call(pi, "get_job_output", { id: jobId });
        if (!res || !res.ok)
            return { reqId, ok: false, action, error: truncateStr(res?.error?.message ?? "Job output unavailable", MAX_ERROR_CHARS) };
        const resData = asRecord(res.data);
        const job = asRecord(resData?.job);
        const jobOutput = {
            id: jobId,
            ...(typeof job?.label === "string" ? { label: truncateStr(job.label, 256) } : {}),
            ...(typeof job?.status === "string" ? { status: truncateStr(job.status, 32) } : {}),
            output: truncateStr(String(resData?.output ?? ""), 131_072),
            truncated: resData?.truncated === true,
        };
        return { reqId, ok: true, action, jobOutput };
    }
    const res = await rpc.call(pi, "cancel_job", { id: jobId });
    if (!res || !res.ok)
        return { reqId, ok: false, action, error: truncateStr(res?.error?.message ?? "cancel_job failed", MAX_ERROR_CHARS) };
    const refreshed = await rpc.call(pi, "list_jobs", {});
    return { reqId, ok: true, action, ...(refreshed?.ok ? { jobs: mapJobsData(refreshed.data) } : {}) };
}
export async function handleChangesAction(c) {
    const { pi, req, reqId, action, desktopRpc: rpc } = c;
    if (action === "get_changes") {
        if (!rpc)
            return { reqId, ok: false, action, changes: { available: false, roots: [], files: [], truncated: false }, error: "Desktop RPC unavailable" };
        const res = await rpc.call(pi, "get_changes", {});
        if (!res)
            return { reqId, ok: true, action, changes: { available: false, roots: [], files: [], truncated: false } };
        if (!res.ok)
            return { reqId, ok: false, action, changes: { available: false, roots: [], files: [], truncated: false }, error: truncateStr(res.error?.message ?? "get_changes failed", MAX_ERROR_CHARS) };
        const resData = asRecord(res.data);
        const roots = [];
        if (Array.isArray(resData?.roots)) {
            for (const entry of resData.roots) {
                if (roots.length >= 32)
                    break;
                const r = asRecord(entry);
                if (!r || typeof r.id !== "string")
                    continue;
                roots.push({ id: truncateStr(r.id, 128), label: truncateStr(String(r.label ?? r.id), 256) });
            }
        }
        const files = [];
        if (Array.isArray(resData?.files)) {
            for (const entry of resData.files) {
                if (files.length >= 250)
                    break;
                const f = asRecord(entry);
                if (!f || typeof f.path !== "string" || validateSafeRelativeChangePath(f.path) === null)
                    continue;
                files.push({
                    root: truncateStr(String(f.root ?? roots[0]?.id ?? "main"), 128),
                    path: truncateStr(f.path, MAX_CHANGE_PATH_CHARS),
                    status: truncateStr(String(f.status ?? "modified"), 32),
                    ...(typeof f.added === "number" && Number.isInteger(f.added) && f.added >= 0 ? { added: f.added } : {}),
                    ...(typeof f.deleted === "number" && Number.isInteger(f.deleted) && f.deleted >= 0 ? { deleted: f.deleted } : {}),
                });
            }
        }
        const changes = { available: true, roots, files, truncated: resData?.truncated === true };
        return { reqId, ok: true, action, changes };
    }
    const safeFilePath = typeof req.filePath === "string" ? validateSafeRelativeChangePath(req.filePath) : null;
    const rootId = typeof req.rootId === "string" && req.rootId.trim() ? req.rootId.trim().slice(0, 128) : "main";
    if (!safeFilePath)
        return { reqId, ok: false, action, error: "Blocked or invalid filePath" };
    if (!rpc)
        return { reqId, ok: false, action, error: "Desktop RPC unavailable" };
    const res = await rpc.call(pi, "get_change_diff", { root: rootId, path: safeFilePath });
    if (!res || !res.ok)
        return { reqId, ok: false, action, error: truncateStr(res?.error?.message ?? "get_change_diff failed", MAX_ERROR_CHARS) };
    const resData = asRecord(res.data);
    const changeDiff = {
        root: truncateStr(String(resData?.root ?? rootId), 128),
        path: truncateStr(String(resData?.path ?? safeFilePath), MAX_CHANGE_PATH_CHARS),
        diff: truncateStr(String(resData?.diff ?? ""), 131_072),
        truncated: resData?.truncated === true,
    };
    return { reqId, ok: true, action, changeDiff };
}
export async function handleSubagentThread(c) {
    const { pi, req, reqId, action, desktopRpc: rpc } = c;
    const taskId = typeof req.taskId === "string" ? req.taskId.trim().slice(0, 128) : "";
    if (!taskId)
        return { reqId, ok: false, action, error: "Missing taskId" };
    if (!rpc)
        return { reqId, ok: false, action, error: "Desktop RPC unavailable" };
    const res = await rpc.call(pi, "get_subagent_thread", {
        id: taskId,
        ...(typeof req.sinceVersion === "number" ? { sinceVersion: req.sinceVersion } : {}),
    });
    if (!res || !res.ok)
        return { reqId, ok: false, action, error: truncateStr(res?.error?.message ?? "get_subagent_thread failed", MAX_ERROR_CHARS) };
    const resData = asRecord(res.data);
    const rawItems = [];
    if (Array.isArray(resData?.items)) {
        for (const entry of resData.items) {
            if (rawItems.length >= 200)
                break;
            const rec = asRecord(entry);
            if (rec)
                rawItems.push(rec);
        }
    }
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
        version: typeof resData?.version === "number" && Number.isInteger(resData.version) ? resData.version : 0,
        items,
        ...(typeof resData?.dropped === "number" && Number.isInteger(resData.dropped) ? { dropped: resData.dropped } : {}),
        truncated: resData?.truncated === true || budgetTruncated,
    };
    return { reqId, ok: true, action, subagentThread };
}
export async function handleBackgroundSubagents(c) {
    const { pi, req, reqId, action, desktopRpc: rpc } = c;
    if (!rpc) {
        return { reqId, ok: false, action, backgroundSubagents: { available: false, effective: false }, error: "Desktop RPC unavailable" };
    }
    let params = {};
    if (action === "set_background_subagents") {
        if (req.policy !== "on" && req.policy !== "off") {
            return {
                reqId,
                ok: false,
                action,
                backgroundSubagents: { available: false, effective: false },
                error: 'Invalid policy: expected "on" or "off"',
            };
        }
        const confirmation = typeof req.confirmation === "string" ? req.confirmation.trim().slice(0, 128) : "";
        params = {
            policy: req.policy,
            ...(confirmation ? { confirmationToken: confirmation } : {}),
        };
    }
    const res = await rpc.call(pi, action, params);
    if (!res) {
        if (action === "set_background_subagents") {
            return {
                reqId,
                ok: false,
                action,
                backgroundSubagents: { available: false, effective: false },
                error: "Desktop RPC timed out or unavailable",
            };
        }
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
    const resData = asRecord(res.data);
    const st = asRecord(resData?.state) ?? resData;
    const backgroundSubagents = {
        available: true,
        effective: st?.effective === true || st?.effective === "on",
        ...(typeof st?.source === "string" ? { source: truncateStr(st.source, 32) } : {}),
        ...(typeof st?.capability === "string" ? { capability: truncateStr(st.capability, 32) } : {}),
        ...(typeof resData?.status === "string" ? { status: truncateStr(resData.status, 64) } : {}),
        ...(typeof resData?.confirmationToken === "string" ? { confirmation: truncateStr(resData.confirmationToken, 128) } : {}),
        ...(typeof resData?.message === "string" ? { message: truncateStr(resData.message, 500) } : {}),
    };
    return { reqId, ok: true, action, backgroundSubagents };
}
export async function handleUpdateStatus(c) {
    const { pi, reqId, action, desktopRpc: rpc } = c;
    if (!rpc)
        return { reqId, ok: true, action, updateStatus: { available: false } };
    const res = await rpc.call(pi, "get_update_status", {});
    if (!res || !res.ok)
        return { reqId, ok: true, action, updateStatus: { available: false } };
    const resData = asRecord(res.data);
    const updateStatus = {
        available: true,
        ...(typeof resData?.current === "string" ? { current: truncateStr(resData.current, 64) } : {}),
        ...(typeof resData?.latest === "string" ? { latest: truncateStr(resData.latest, 64) } : {}),
        ...(typeof resData?.updateAvailable === "boolean" ? { updateAvailable: resData.updateAvailable } : {}),
        ...(typeof resData?.notes === "string" ? { notes: truncateStr(resData.notes, 1000) } : {}),
    };
    return { reqId, ok: true, action, updateStatus };
}
export async function handleModelsAction(c) {
    const { pi, context, req, reqId, action } = c;
    if (action === "list_models") {
        const models = listAvailableModels(context);
        return { reqId, ok: models.available, action, models, ...(models.available ? {} : { error: "Model registry unavailable" }) };
    }
    const provider = typeof req.provider === "string" ? req.provider.trim() : "";
    const modelId = typeof req.modelId === "string" ? req.modelId.trim() : "";
    if (!provider || !modelId)
        return { reqId, ok: false, action, error: "provider and modelId are required" };
    const ctx = asRecord(context);
    const registry = asRecord(ctx?.modelRegistry);
    const getAvailable = registry?.getAvailable;
    const available = typeof getAvailable === "function" ? getAvailable.call(registry) : [];
    const found = Array.isArray(available)
        ? available.find((entry) => {
            const m = asRecord(entry);
            return m?.provider === provider && m?.id === modelId;
        })
        : undefined;
    const setModel = pi.setModel;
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
export function handleQueueAction(c) {
    const { context, reqId, action } = c;
    const ctx = asRecord(context);
    if (action === "edit_queued") {
        const hasPending = typeof ctx?.hasPendingMessages === "function" ? Boolean(ctx.hasPendingMessages.call(ctx)) : false;
        return {
            reqId,
            ok: false,
            action,
            queue: {
                available: hasPending,
                canEdit: false,
                steering: [],
                followUp: [],
                poppedText: null,
            },
            error: "Editing queued messages is not supported by this agent",
        };
    }
    if (action === "send_queued_now" && typeof ctx?.abort === "function") {
        try {
            ctx.abort.call(ctx);
        }
        catch {
            /* ignore */
        }
    }
    const hasPending = typeof ctx?.hasPendingMessages === "function" ? Boolean(ctx.hasPendingMessages.call(ctx)) : false;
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
