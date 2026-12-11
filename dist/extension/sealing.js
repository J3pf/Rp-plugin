import { keyFingerprint, keyIdForPubkey } from "../shared/e2e/identity.js";
import { announcedDeviceCount, parseDevices, sealTarget, sealedDevices } from "../shared/e2e/directory.js";
import { CAP_ENC, deriveContentKey, isSealed, openText, sealJson, sealText, sealedAad } from "../shared/e2e/seal.js";
import { errMsg } from "../shared/util.js";
const encoder = (v) => (typeof v === "string" ? v : null);
/**
 * Content sealing for protocol v2 (PROTOCOLO-V2.md §4, §10).
 *
 * Everything that would leak the conversation is sealed here, at the single place where a body
 * becomes an envelope. Ids, types, kind, category, danger, sizes and times stay readable: the
 * relay needs them to route, store and page.
 */
export function createSealer(o) {
    let pins = o.pins.map((pin) => ({ ...pin }));
    let advertised = [];
    let devices = [];
    let announced = 0;
    let issues = [];
    let cache = null;
    const applyAdvertised = (nextAdvertised) => {
        const next = [];
        const nextIssues = [];
        if (pins.length > 0 && announced > nextAdvertised.length) {
            nextIssues.push(`unpinned or keyless device(s) announced (${announced - nextAdvertised.length}); sealing refused`);
        }
        for (const device of nextAdvertised) {
            const pin = pins.find((candidate) => candidate.deviceId === device.deviceId);
            if (!pin) {
                if (pins.length > 0 || device.caps.includes(CAP_ENC)) {
                    nextIssues.push(`unknown device, re-pair required: ${device.deviceId} (SHA-256 ${keyFingerprint(device.pubkey)})`);
                }
            }
            else if (pin.pubkey !== device.pubkey) {
                nextIssues.push(`device key changed, re-pair required: ${device.deviceId} (SHA-256 ${keyFingerprint(device.pubkey)})`);
            }
            else if (!device.caps.includes(CAP_ENC)) {
                nextIssues.push(`pinned device omitted ${CAP_ENC} capability: ${device.deviceId}`);
            }
            else {
                next.push(device);
            }
        }
        if (next.length !== devices.length || next.some((d, i) => d.deviceId !== devices[i]?.deviceId || d.pubkey !== devices[i]?.pubkey)) {
            o.onLog?.(`e2e: ${next.length} pinned device key(s) known, ${sealedDevices(next).length} with ${CAP_ENC}`);
        }
        advertised = nextAdvertised;
        devices = next;
        issues = nextIssues;
        cache = null;
    };
    const keyFor = (device) => {
        if (cache && cache.deviceId === device.deviceId)
            return cache.key;
        const key = deriveContentKey(o.identity.privateKeyPem, device.pubkey, o.identity.keyId);
        cache = { deviceId: device.deviceId, key };
        return key;
    };
    const sealString = (value, device, t, id) => {
        const text = encoder(value);
        if (text === null)
            return value;
        return sealText(keyFor(device), o.identity.keyId, text, sealedAad(o.identity.keyId, t, id));
    };
    const sealOptions = (options, device, t, id) => {
        if (!Array.isArray(options))
            return options;
        return options.map((option) => {
            if (!option || typeof option !== "object")
                return option;
            const label = sealString(option.label, device, t, id);
            return { ...option, label };
        });
    };
    const sealQuestions = (questions, device, t, id) => {
        if (!Array.isArray(questions))
            return questions;
        return questions.map((entry) => {
            if (!entry || typeof entry !== "object")
                return entry;
            const q = entry;
            const out = { ...q };
            if (q.question !== undefined && q.question !== null) {
                out.question = sealString(q.question, device, t, id);
            }
            if (q.header !== undefined && q.header !== null) {
                out.header = sealString(q.header, device, t, id);
            }
            if (Array.isArray(q.options)) {
                out.options = sealOptions(q.options, device, t, id);
            }
            return out;
        });
    };
    const pushBodies = (body, promptId) => {
        const ctx = o.ctx();
        const push = {
            promptId,
            agentId: ctx.agentId,
            agentLabel: ctx.agentLabel,
            machineId: ctx.machineId,
            machineName: ctx.machineName,
            machineContext: ctx.machineContext,
            kind: String(body.kind ?? "confirm"),
            category: encoder(body.category) ?? undefined,
            title: String(body.title ?? ""),
            message: encoder(body.message),
            options: Array.isArray(body.options)
                ? body.options.slice(0, 3).map((option) => ({ id: String(option.id ?? ""), label: String(option.label ?? "") }))
                : [],
            allowFreeText: body.allowFreeText === true,
            danger: encoder(body.danger) ?? undefined,
        };
        // No id: the relay assigns pushId after this body is sealed and the device only learns the
        // promptId by decrypting, so the AAD cannot bind to either. PROTOCOLO-V2 §3 fixes this.
        const aad = sealedAad(o.identity.keyId, "push");
        // Fan-out per device: N copies of one body, each readable only by its owner (§10).
        return sealedDevices(devices).map((device) => ({
            deviceId: device.deviceId,
            body: sealJson(keyFor(device), o.identity.keyId, push, aad),
        }));
    };
    const isMultiPinnedEncFanOut = () => pins.length > 0 &&
        issues.length === 0 &&
        announced > 1 &&
        devices.length === announced &&
        sealedDevices(devices).length === devices.length;
    const sealPromptOpen = (d) => {
        if (issues.length > 0) {
            throw new Error(`sealing refused: ${issues.join("; ")}`);
        }
        const promptId = String(d.promptId ?? "");
        const target = sealTarget(devices, announced);
        if (pins.length > 0 && !target && !isMultiPinnedEncFanOut()) {
            throw new Error("sealing refused: no trusted single enc1 peer available");
        }
        const out = { ...d };
        out.push = pushBodies(d, promptId);
        if (!target)
            return out;
        // The content key is derived per (machine, device), so the relay can only route the sealed
        // websocket payload when it knows the intended device. Omitting this is silent: push keeps
        // working while the app channel quietly degrades to the redacted shape (sealedFor S2).
        out.sealedFor = target.deviceId;
        out.title = sealString(d.title, target, "prompt.open", promptId);
        if (d.message !== undefined && d.message !== null)
            out.message = sealString(d.message, target, "prompt.open", promptId);
        out.options = sealOptions(d.options, target, "prompt.open", promptId);
        if (Array.isArray(d.questions))
            out.questions = sealQuestions(d.questions, target, "prompt.open", promptId);
        return out;
    };
    const findInboundDevice = (senderKeyId, senderDeviceId) => {
        if (issues.length > 0) {
            throw new Error(`unsealing refused: ${issues.join("; ")}`);
        }
        const device = devices.find((candidate) => keyIdForPubkey(candidate.pubkey) === senderKeyId &&
            (!senderDeviceId || candidate.deviceId === senderDeviceId));
        if (!device) {
            throw new Error(`unknown or unpinned sender key ${senderKeyId}`);
        }
        return device;
    };
    const openSealedField = (box, t, id, senderDeviceId) => {
        const device = findInboundDevice(box.k, senderDeviceId);
        const plain = openText(keyFor(device), box, sealedAad(box.k, t, id));
        if (plain === null) {
            throw new Error(`authentication failed for ${t}`);
        }
        return plain;
    };
    return {
        get caps() {
            return o.identity ? [CAP_ENC] : [];
        },
        updateDevices(raw, opts = {}) {
            announced = announcedDeviceCount(raw);
            const nextAdvertised = parseDevices(raw);
            if (opts.trustFirstUse && pins.length === 0 && nextAdvertised.length > 0) {
                const encPeers = sealedDevices(nextAdvertised);
                if (encPeers.length > 0) {
                    const firstUsePins = encPeers.map(({ deviceId, pubkey }) => ({ deviceId, pubkey }));
                    try {
                        o.savePins(firstUsePins);
                        pins = firstUsePins;
                    }
                    catch (err) {
                        // Fail closed. The pins did not persist, so no device is trusted: without this the sealer would
                        // have no devices and no issues, cap would still advertise enc1, and the content would leave in
                        // clear. Never report a defence that did not engage.
                        applyAdvertised(nextAdvertised);
                        devices = [];
                        issues = [`pin persistence failed, sealing refused: ${errMsg(err)}`];
                        return;
                    }
                }
            }
            applyAdvertised(nextAdvertised);
        },
        devices: () => devices,
        pins: () => pins.map((pin) => ({ ...pin })),
        reloadPins() {
            if (!o.loadPins)
                return;
            pins = o.loadPins().map((pin) => ({ ...pin }));
            if (advertised.length > 0) {
                applyAdvertised(advertised);
            }
            else {
                cache = null;
            }
        },
        // Sealing is selected (a pin exists) and the directory has announced nothing at all yet, so waiting for
        // the welcome changes the outcome. A keyless v1 pairing returns false here and keeps the clear path.
        awaitDirectory: () => pins.length > 0 && issues.length === 0 && announced === 0,
        issues: () => [...issues],
        rePairCandidate(deviceId) {
            const candidate = advertised.find((device) => device.deviceId === deviceId);
            return candidate && pins.find((pin) => pin.deviceId === deviceId)?.pubkey !== candidate.pubkey ? candidate : null;
        },
        rePairDevice(deviceId, expectedPubkey) {
            const candidate = advertised.find((device) => device.deviceId === deviceId && device.pubkey === expectedPubkey);
            if (!candidate)
                return false;
            const nextPins = [...pins.filter((pin) => pin.deviceId !== deviceId), { deviceId, pubkey: expectedPubkey }];
            o.savePins(nextPins);
            pins = nextPins;
            applyAdvertised(advertised);
            return true;
        },
        // R1-003 and R1-001 together: seal only when the single enc1 candidate is the only announced peer,
        // counting peers dropped for an unknown or changed pin as still-present pairings.
        target: () => sealTarget(devices, announced),
        sealPromptOpen,
        async transform(t, d, _opts) {
            if (!d || typeof d !== "object")
                return d;
            // Fail closed on a pin problem. Returning a null target would take the documented clear path,
            // which is exactly the downgrade a hostile relay could induce by changing an advertised key.
            // R1-001, R1-002 and R1-003 are one property: seal only to a pinned, single, enc1 peer; if
            // sealing was selected and cannot happen, nothing is sent at all.
            if (issues.length > 0) {
                throw new Error(`sealing refused: ${issues.join("; ")}`);
            }
            const body = d;
            switch (t) {
                case "prompt.open":
                    return sealPromptOpen(body);
                default:
                    return d;
            }
        },
        unsealInbound(t, d, opts) {
            if (!d || typeof d !== "object")
                return d;
            if (t !== "user.message" && t !== "prompt.answer")
                return d;
            if (issues.length > 0) {
                throw new Error(`unsealing refused: ${issues.join("; ")}`);
            }
            if (pins.length > 0 && announced === 0) {
                throw new Error("unsealing refused: device directory has not settled yet");
            }
            const requireSealed = pins.length > 0 && sealedDevices(devices).length > 0;
            const body = d;
            const senderDeviceId = typeof body.deviceId === "string" && body.deviceId ? body.deviceId : undefined;
            switch (t) {
                case "user.message": {
                    if (isSealed(body.text)) {
                        const clientMsgId = typeof body.clientMsgId === "string" ? body.clientMsgId : (opts?.id ?? "");
                        const plain = openSealedField(body.text, "user.message", clientMsgId, senderDeviceId);
                        return { ...body, text: plain };
                    }
                    if (requireSealed && body.text !== undefined && body.text !== null && (typeof body.text !== "string" || body.text.length > 0)) {
                        throw new Error("unsealing refused: unsealed user.message.text rejected while E2E is pinned");
                    }
                    return d;
                }
                case "prompt.answer": {
                    const promptId = typeof body.promptId === "string" ? body.promptId : (opts?.id ?? "");
                    let nextBody = body;
                    let changed = false;
                    if (body.answer && typeof body.answer === "object") {
                        const ans = body.answer;
                        let nextAns = ans;
                        let ansChanged = false;
                        if (isSealed(ans.text)) {
                            const plain = openSealedField(ans.text, "prompt.answer", promptId, senderDeviceId);
                            nextAns = { ...nextAns, text: plain };
                            ansChanged = true;
                        }
                        else if (requireSealed &&
                            ans.text !== undefined &&
                            ans.text !== null &&
                            (typeof ans.text !== "string" || ans.text.length > 0)) {
                            throw new Error("unsealing refused: unsealed prompt.answer text rejected while E2E is pinned");
                        }
                        if (Array.isArray(ans.answers)) {
                            let answersChanged = false;
                            const nextAnswers = ans.answers.map((entry) => {
                                if (!entry || typeof entry !== "object")
                                    return entry;
                                const item = entry;
                                if (isSealed(item.text)) {
                                    answersChanged = true;
                                    return { ...item, text: openSealedField(item.text, "prompt.answer", promptId, senderDeviceId) };
                                }
                                if (requireSealed &&
                                    item.text !== undefined &&
                                    item.text !== null &&
                                    (typeof item.text !== "string" || item.text.length > 0)) {
                                    throw new Error("unsealing refused: unsealed questionnaire answer text rejected while E2E is pinned");
                                }
                                return entry;
                            });
                            if (answersChanged) {
                                nextAns = { ...nextAns, answers: nextAnswers };
                                ansChanged = true;
                            }
                        }
                        if (ansChanged) {
                            nextBody = { ...nextBody, answer: nextAns };
                            changed = true;
                        }
                    }
                    if (isSealed(body.text)) {
                        const plain = openSealedField(body.text, "prompt.answer", promptId, senderDeviceId);
                        nextBody = { ...nextBody, text: plain };
                        changed = true;
                    }
                    else if (requireSealed &&
                        body.text !== undefined &&
                        body.text !== null &&
                        (typeof body.text !== "string" || body.text.length > 0)) {
                        throw new Error("unsealing refused: unsealed prompt.answer body.text rejected while E2E is pinned");
                    }
                    return changed ? nextBody : d;
                }
            }
        },
    };
}
