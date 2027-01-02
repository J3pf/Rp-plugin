import type { DevicePin, MachineIdentity } from "../shared/e2e/identity.ts";
import { keyFingerprint, keyIdForPubkey } from "../shared/e2e/identity.ts";
import { type DeviceKey, announcedDeviceCount, parseDevices, sealTarget, sealedDevices } from "../shared/e2e/directory.ts";
import { CAP_ENC, type Sealed, deriveContentKey, hasSealed, isSealed, openText, sealJson, sealText, sealedAad } from "../shared/e2e/seal.ts";
import type { PromptOpen } from "../shared/protocol.ts";
import { errMsg } from "../shared/util.ts";

export interface SealingContext {
  agentId: string;
  agentLabel: string;
  machineId: string;
  machineName: string;
  machineContext: string;
}

export interface Sealer {
  /** Advertised in `agent.hello`: sealed content is possible as soon as we know the devices. */
  caps: string[];
  updateDevices(raw: unknown, opts?: { trustFirstUse?: boolean }): void;
  devices(): DeviceKey[];
  /**
   * True when sealing is selected for this machine (a pin exists) but the directory has announced nothing
   * yet: the only state where waiting for the welcome changes the outcome. Always false for keyless v1.
   */
  awaitDirectory(): boolean;
  pins(): DevicePin[];
  /** Reloads device pins from disk (when `loadPins` is provided) and re-evaluates the advertised directory. */
  reloadPins(): void;
  issues(): string[];
  /** True when persisting first-use device pins failed and sealing is refused fail-closed. */
  pinPersistenceFailed(): boolean;
  rePairCandidate(deviceId: string): DeviceKey | null;
  /** Replaces/adds one pin only if the currently advertised key still matches the confirmed key. */
  rePairDevice(deviceId: string, expectedPubkey: string): boolean;
  target(): DeviceKey | null;
  /** Seals a single `prompt.open` body synchronously; throws when sealing is refused. */
  sealPromptOpen(d: PromptOpen): PromptOpen;
  sealPromptOpen(d: Record<string, unknown>): Record<string, unknown>;
  /** Seals the content fields of one outbound envelope body. Unknown types pass through untouched. */
  transform(t: string, d: unknown, opts?: { id?: string }): Promise<unknown>;
  /** Unseals sealed content fields on one inbound envelope body (`user.message`, `prompt.answer`). Throws on pin/auth failure. */
  unsealInbound(t: string, d: unknown, opts?: { id?: string }): unknown;
}

export interface SealerOptions {
  identity: MachineIdentity;
  pins: DevicePin[];
  savePins: (pins: DevicePin[]) => void;
  loadPins?: () => DevicePin[];
  ctx: () => SealingContext;
  onLog?: (line: string) => void;
}

/** Shapes of the push body, mirroring what the relay built for v1 so the phone renders the same thing. */
interface PushBody {
  promptId: string;
  agentId: string;
  agentLabel: string;
  machineId: string;
  machineName: string;
  machineContext: string;
  kind: string;
  category?: string;
  title: string;
  message: string | null;
  options: Array<{ id: string; label: string }>;
  allowFreeText: boolean;
  danger?: string;
}

const encoder = (v: unknown): string | null => (typeof v === "string" ? v : null);

/**
 * Content sealing for protocol v2 (PROTOCOLO-V2.md §4, §10).
 *
 * Everything that would leak the conversation is sealed here, at the single place where a body
 * becomes an envelope. Ids, types, kind, category, danger, sizes and times stay readable: the
 * relay needs them to route, store and page.
 */
export function createSealer(o: SealerOptions): Sealer {
  let pins = o.pins.map((pin) => ({ ...pin }));
  let advertised: DeviceKey[] = [];
  let devices: DeviceKey[] = [];
  let announced = 0;
  let issues: string[] = [];
  let deviceIssues = new Map<string, string>();
  let pinPersistenceFailed = false;
  let cache: { deviceId: string; key: Buffer } | null = null;

  const applyAdvertised = (nextAdvertised: DeviceKey[]): void => {
    const next: DeviceKey[] = [];
    const nextIssues: string[] = [];
    const nextDeviceIssues = new Map<string, string>();
    if (pins.length > 0 && announced > nextAdvertised.length) {
      nextIssues.push(
        `unpinned or keyless device(s) announced (${announced - nextAdvertised.length}); sealing refused`,
      );
    }
    for (const device of nextAdvertised) {
      const pin = pins.find((candidate) => candidate.deviceId === device.deviceId);
      if (!pin) {
        if (pins.length > 0 || device.caps.includes(CAP_ENC)) {
          const msg = `unknown device, re-pair required: ${device.deviceId} (SHA-256 ${keyFingerprint(device.pubkey)})`;
          nextIssues.push(msg);
          nextDeviceIssues.set(device.deviceId, msg);
        }
      } else if (pin.pubkey !== device.pubkey) {
        const msg = `device key changed, re-pair required: ${device.deviceId} (SHA-256 ${keyFingerprint(device.pubkey)})`;
        nextIssues.push(msg);
        nextDeviceIssues.set(device.deviceId, msg);
      } else if (!device.caps.includes(CAP_ENC)) {
        const msg = `pinned device omitted ${CAP_ENC} capability: ${device.deviceId}`;
        nextIssues.push(msg);
        nextDeviceIssues.set(device.deviceId, msg);
      } else {
        next.push(device);
      }
    }
    if (next.length !== devices.length || next.some((d, i) => d.deviceId !== devices[i]?.deviceId || d.pubkey !== devices[i]?.pubkey)) {
      o.onLog?.(`e2e: ${next.length} pinned device key(s) known, ${sealedDevices(next).length} with ${CAP_ENC}`);
    }
    advertised = nextAdvertised;
    devices = next;
    issues = nextIssues;
    deviceIssues = nextDeviceIssues;
    cache = null;
  };

  const keyFor = (device: DeviceKey): Buffer => {
    if (cache && cache.deviceId === device.deviceId) return cache.key;
    const key = deriveContentKey(o.identity.privateKeyPem, device.pubkey, o.identity.keyId);
    cache = { deviceId: device.deviceId, key };
    return key;
  };

  const sealString = (value: unknown, device: DeviceKey, t: string, id?: string): unknown => {
    const text = encoder(value);
    if (text === null) return value;
    return sealText(keyFor(device), o.identity.keyId, text, sealedAad(o.identity.keyId, t, id));
  };

  const sealOptions = (options: unknown, device: DeviceKey, t: string, id?: string): unknown => {
    if (!Array.isArray(options)) return options;
    return options.map((option) => {
      if (!option || typeof option !== "object") return option;
      const { description: _d, preview: _p, ...rest } = option as Record<string, unknown>;
      const label = sealString(rest.label, device, t, id);
      return { ...rest, label };
    });
  };

  const sealQuestions = (questions: unknown, device: DeviceKey, t: string, id?: string): unknown => {
    if (!Array.isArray(questions)) return questions;
    return questions.map((entry) => {
      if (!entry || typeof entry !== "object") return entry;
      const q = entry as Record<string, unknown>;
      const out: Record<string, unknown> = { ...q };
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

  const pushBodies = (body: Record<string, unknown>, promptId: string): Array<{ deviceId: string; body: Sealed }> => {
    const ctx = o.ctx();
    const push: PushBody = {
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
        ? (body.options as Array<{ id?: unknown; label?: unknown }>).slice(0, 3).map((option) => ({ id: String(option.id ?? ""), label: String(option.label ?? "") }))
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

  const sealContext = (context: unknown, device: DeviceKey, t: string, id?: string): unknown => {
    if (!context || typeof context !== "object" || Array.isArray(context)) return context;
    const src = context as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of ["happening", "done", "risk", "recommendation", "ifUnanswered"] as const) {
      if (!(key in src)) continue;
      const val = src[key];
      if (val === undefined) continue;
      out[key] = val === null ? null : sealString(val, device, t, id);
    }
    return out;
  };

  const buildSealedViews = (d: Record<string, unknown>, promptId: string, targets: DeviceKey[]): Array<Record<string, unknown>> =>
    targets.map((device) => {
      const view: Record<string, unknown> = {
        deviceId: device.deviceId,
        title: sealString(d.title, device, "prompt.open", promptId),
      };
      if (d.message !== undefined && d.message !== null) {
        view.message = sealString(d.message, device, "prompt.open", promptId);
      }
      if (d.context !== undefined && d.context !== null) {
        view.context = sealContext(d.context, device, "prompt.open", promptId);
      }
      if (Array.isArray(d.options)) {
        view.options = sealOptions(d.options, device, "prompt.open", promptId);
      }
      if (Array.isArray(d.questions)) {
        view.questions = sealQuestions(d.questions, device, "prompt.open", promptId);
      }
      if (d.allowFreeText !== undefined) {
        view.allowFreeText = d.allowFreeText === true;
      }
      return view;
    });

  function sealPromptOpen(d: PromptOpen): PromptOpen;
  function sealPromptOpen(d: Record<string, unknown>): Record<string, unknown>;
  function sealPromptOpen(d: PromptOpen | Record<string, unknown>): PromptOpen | Record<string, unknown> {
    const src = d as Record<string, unknown>;
    if (pinPersistenceFailed) {
      throw new Error(`sealing refused: ${issues.join("; ")}`);
    }
    const promptId = String(src.promptId ?? "");
    const trustedEnc = sealedDevices(devices);
    const target = sealTarget(devices, announced);

    // Single trusted enc1 device and it is the only announced peer -> standard single-device sealedFor shape.
    if (target) {
      const out: Record<string, unknown> = { ...src };
      delete out.tool;
      delete out.placeholder;
      out.push = pushBodies(src, promptId);
      out.sealedFor = target.deviceId;
      out.title = sealString(src.title, target, "prompt.open", promptId);
      if (src.message !== undefined && src.message !== null) out.message = sealString(src.message, target, "prompt.open", promptId);
      if (src.context !== undefined && src.context !== null) out.context = sealContext(src.context, target, "prompt.open", promptId);
      out.options = sealOptions(src.options, target, "prompt.open", promptId);
      if (Array.isArray(src.questions)) out.questions = sealQuestions(src.questions, target, "prompt.open", promptId);
      return out;
    }

    // Multiple trusted enc1 peers, OR trusted enc1 peer(s) alongside unknown/changed/keyless peers:
    // isolate per device via sealedViews[] + push[] with redacted top-level fields (zero plaintext leak).
    if (trustedEnc.length > 0) {
      const out: Record<string, unknown> = { ...src };
      delete out.sealedFor;
      delete out.tool;
      delete out.placeholder;
      out.title = o.ctx().agentLabel;
      out.message = null;
      if ("context" in out) out.context = null;
      out.options = [];
      out.questions = null;
      out.allowFreeText = false;
      out.push = pushBodies(src, promptId);
      out.sealedViews = buildSealedViews(src, promptId, trustedEnc);
      return out;
    }

    // Fail closed when pins are active or keyed/pin issues exist and zero trusted enc1 peers remain.
    if (issues.length > 0) {
      throw new Error(`sealing refused: ${issues.join("; ")}`);
    }
    if (pins.length > 0) {
      throw new Error("sealing refused: no trusted single enc1 peer available");
    }

    // Pure legacy v1 / keyless pairing with no pins and no issues -> clear passthrough.
    const out: Record<string, unknown> = { ...src };
    out.push = [];
    return out;
  }

  const hasUnsealedAnswerText = (ans: unknown): boolean => {
    if (!ans || typeof ans !== "object") return false;
    const a = ans as Record<string, unknown>;
    if (typeof a.text === "string" && a.text.length > 0) return true;
    if (Array.isArray(a.answers)) {
      for (const entry of a.answers) {
        if (entry && typeof entry === "object") {
          const text = (entry as Record<string, unknown>).text;
          if (typeof text === "string" && text.length > 0) return true;
        }
      }
    }
    return false;
  };

  const findInboundDevice = (senderKeyId: string, senderDeviceId?: string): DeviceKey => {
    if (pinPersistenceFailed) {
      throw new Error(`unsealing refused: ${issues.join("; ")}`);
    }
    if (senderDeviceId && deviceIssues.has(senderDeviceId)) {
      throw new Error(`unsealing refused: ${deviceIssues.get(senderDeviceId)}`);
    }
    const device = devices.find(
      (candidate) =>
        keyIdForPubkey(candidate.pubkey) === senderKeyId &&
        (!senderDeviceId || candidate.deviceId === senderDeviceId),
    );
    if (!device) {
      if (devices.length === 0 && issues.length > 0) {
        throw new Error(`unsealing refused: ${issues.join("; ")}`);
      }
      throw new Error(`unknown or unpinned sender key ${senderKeyId}`);
    }
    return device;
  };

  const openSealedField = (box: Sealed, t: string, id: string, senderDeviceId?: string): string => {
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
    updateDevices(raw: unknown, opts: { trustFirstUse?: boolean } = {}) {
      announced = announcedDeviceCount(raw);
      const nextAdvertised = parseDevices(raw);
      if (opts.trustFirstUse && pins.length === 0 && nextAdvertised.length > 0) {
        const encPeers = sealedDevices(nextAdvertised);
        if (encPeers.length > 0) {
          const firstUsePins = encPeers.map(({ deviceId, pubkey }) => ({ deviceId, pubkey }));
          try {
            o.savePins(firstUsePins);
            pins = firstUsePins;
          } catch (err) {
            // Fail closed. The pins did not persist, so no device is trusted: without this the sealer would
            // have no devices and no issues, cap would still advertise enc1, and the content would leave in
            // clear. Never report a defence that did not engage.
            applyAdvertised(nextAdvertised);
            devices = [];
            pinPersistenceFailed = true;
            issues = [`pin persistence failed, sealing refused: ${errMsg(err)}`];
            return;
          }
        }
      }
      pinPersistenceFailed = false;
      applyAdvertised(nextAdvertised);
    },
    devices: () => devices,
    pins: () => pins.map((pin) => ({ ...pin })),
    reloadPins() {
      if (!o.loadPins) return;
      pins = o.loadPins().map((pin) => ({ ...pin }));
      pinPersistenceFailed = false;
      if (announced > 0 || advertised.length > 0) {
        applyAdvertised(advertised);
      } else {
        issues = [];
        deviceIssues.clear();
        devices = [];
        cache = null;
      }
    },
    // Sealing is selected (a pin exists) and the directory has announced nothing at all yet, so waiting for
    // the welcome changes the outcome. A keyless v1 pairing returns false here and keeps the clear path.
    awaitDirectory: () => pins.length > 0 && !pinPersistenceFailed && issues.length === 0 && announced === 0,
    issues: () => [...issues],
    pinPersistenceFailed: () => pinPersistenceFailed,
    rePairCandidate(deviceId: string) {
      const candidate = advertised.find((device) => device.deviceId === deviceId);
      return candidate && pins.find((pin) => pin.deviceId === deviceId)?.pubkey !== candidate.pubkey ? candidate : null;
    },
    rePairDevice(deviceId: string, expectedPubkey: string) {
      const candidate = advertised.find((device) => device.deviceId === deviceId && device.pubkey === expectedPubkey);
      if (!candidate) return false;
      const nextPins = [...pins.filter((pin) => pin.deviceId !== deviceId), { deviceId, pubkey: expectedPubkey }];
      o.savePins(nextPins);
      pins = nextPins;
      pinPersistenceFailed = false;
      applyAdvertised(advertised);
      return true;
    },
    // R1-003 and R1-001 together: seal only when the single enc1 candidate is the only announced peer,
    // counting peers dropped for an unknown or changed pin as still-present pairings.
    target: () => sealTarget(devices, announced),
    sealPromptOpen,
    async transform(t: string, d: unknown, _opts?: { id?: string }) {
      if (!d || typeof d !== "object") return d;
      const body = d as Record<string, unknown>;

      switch (t) {
        case "prompt.open":
          return sealPromptOpen(body);
        case "prompt.resolved": {
          if (pinPersistenceFailed || (sealedDevices(devices).length === 0 && issues.length > 0)) {
            throw new Error(`sealing refused: ${issues.join("; ")}`);
          }
          if (
            (pins.length > 0 || sealedDevices(devices).length > 0) &&
            body.answer !== null &&
            body.answer !== undefined &&
            (!hasSealed(body.answer) || hasUnsealedAnswerText(body.answer))
          ) {
            return { ...body, answer: null };
          }
          return d;
        }
        default:
          if (pinPersistenceFailed || (sealedDevices(devices).length === 0 && issues.length > 0)) {
            throw new Error(`sealing refused: ${issues.join("; ")}`);
          }
          return d;
      }
    },
    unsealInbound(t: string, d: unknown, opts?: { id?: string }) {
      if (!d || typeof d !== "object") return d;
      if (t !== "user.message" && t !== "prompt.answer") return d;
      if (pinPersistenceFailed) {
        throw new Error(`unsealing refused: ${issues.join("; ")}`);
      }
      if (pins.length > 0 && announced === 0) {
        throw new Error("unsealing refused: device directory has not settled yet");
      }
      if (devices.length === 0 && issues.length > 0) {
        throw new Error(`unsealing refused: ${issues.join("; ")}`);
      }
      const requireSealed = pins.length > 0 && (sealedDevices(devices).length > 0 || issues.length > 0);
      const body = d as Record<string, unknown>;
      const senderDeviceId = typeof body.deviceId === "string" && body.deviceId ? body.deviceId : undefined;

      const assertTrustedSenderDevice = (kind: string): void => {
        if (!requireSealed) return;
        if (!senderDeviceId) {
          throw new Error(`unsealing refused: missing deviceId on ${kind} while E2E is pinned`);
        }
        if (deviceIssues.has(senderDeviceId)) {
          throw new Error(`unsealing refused: ${deviceIssues.get(senderDeviceId)}`);
        }
        if (!devices.some((candidate) => candidate.deviceId === senderDeviceId)) {
          throw new Error(`unsealing refused: untrusted or unpinned device ${senderDeviceId}`);
        }
      };

      switch (t) {
        case "user.message": {
          if (isSealed(body.text)) {
            const clientMsgId = typeof body.clientMsgId === "string" ? body.clientMsgId : (opts?.id ?? "");
            const plain = openSealedField(body.text, "user.message", clientMsgId, senderDeviceId);
            return { ...body, text: plain };
          }
          if (requireSealed) {
            throw new Error("unsealing refused: unsealed user.message.text rejected while E2E is pinned");
          }
          assertTrustedSenderDevice("user.message");
          return d;
        }
        case "prompt.answer": {
          const promptId = typeof body.promptId === "string" ? body.promptId : (opts?.id ?? "");
          let nextBody: Record<string, unknown> = body;
          let changed = false;

          if (body.answer && typeof body.answer === "object") {
            const ans = body.answer as Record<string, unknown>;
            let nextAns: Record<string, unknown> = ans;
            let ansChanged = false;

            if (isSealed(ans.text)) {
              const plain = openSealedField(ans.text, "prompt.answer", promptId, senderDeviceId);
              nextAns = { ...nextAns, text: plain };
              ansChanged = true;
            } else if (
              requireSealed &&
              ans.text !== undefined &&
              ans.text !== null &&
              (typeof ans.text !== "string" || ans.text.length > 0)
            ) {
              throw new Error("unsealing refused: unsealed prompt.answer text rejected while E2E is pinned");
            }

            if (Array.isArray(ans.answers)) {
              let answersChanged = false;
              const nextAnswers = ans.answers.map((entry) => {
                if (!entry || typeof entry !== "object") return entry;
                const item = entry as Record<string, unknown>;
                if (isSealed(item.text)) {
                  answersChanged = true;
                  return { ...item, text: openSealedField(item.text, "prompt.answer", promptId, senderDeviceId) };
                }
                if (
                  requireSealed &&
                  item.text !== undefined &&
                  item.text !== null &&
                  (typeof item.text !== "string" || item.text.length > 0)
                ) {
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
          } else if (
            requireSealed &&
            body.text !== undefined &&
            body.text !== null &&
            (typeof body.text !== "string" || body.text.length > 0)
          ) {
            throw new Error("unsealing refused: unsealed prompt.answer body.text rejected while E2E is pinned");
          }

          if (!changed) {
            assertTrustedSenderDevice("prompt.answer");
          }

          return changed ? nextBody : d;
        }
      }
    },
  };
}
