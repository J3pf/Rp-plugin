import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Connection, type Transport, type TransportHandlers } from "../src/extension/connection.ts";
import { createSealer } from "../src/extension/sealing.ts";
import { startDirectMode, stopActiveDirect } from "../src/extension/direct.ts";
import { formatStatus, registerCommands, runDoctor } from "../src/extension/commands.ts";
import rpExtension from "../src/extension/index.ts";
import { Deliverer } from "../src/extension/delivery/index.ts";
import { Runtime } from "../src/extension/runtime.ts";
import { validateSafeRelativeChangePath } from "../src/extension/gentle-control-helpers.ts";
import { handleBackgroundSubagents, handleQueueAction } from "../src/extension/gentle-control-desktop.ts";
import { truncateJsonValue } from "../src/extension/forwarder.ts";
import { buildSnapshotEntries } from "../src/extension/snapshot.ts";
import { lookupInboxBlobMeta, resolveAttachments } from "../src/extension/attachments.ts";
import { installMirror } from "../src/extension/prompts/mirror.ts";
import { Broker } from "../src/extension/prompts/broker.ts";
import { Classifier } from "../src/extension/prompts/classify.ts";
import { AdapterRegistry } from "../src/extension/prompts/adapters/index.ts";
import type { CustomDialogAdapter } from "../src/extension/prompts/adapters/types.ts";
import { StatusTracker } from "../src/extension/status.ts";
import { generateMachineIdentity, keyFingerprint, loadOrCreateMachineIdentity } from "../src/shared/e2e/identity.ts";
import { CAP_ENC } from "../src/shared/e2e/seal.ts";
import { envelope, type Envelope } from "../src/shared/protocol.ts";
import { FakeRelay, baseConfig, makeCtx, makePi, makeUi, noEnv } from "./helpers.ts";

const tempDirs: string[] = [];
let relay: FakeRelay | undefined;

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await stopActiveDirect();
  await relay?.stop();
  relay = undefined;
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      /* ignore */
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("S5: E2E fail-closed & Direct Mode pinning", () => {
  it("blocks content-bearing sendDirect frames when sealer is fail-closed while allowing lifecycle and error results", async () => {
    const machine = generateMachineIdentity();
    const pinnedPhone = generateMachineIdentity();
    const rotatedPhone = generateMachineIdentity();
    const sent: Envelope[] = [];
    const failures: string[] = [];
    const logs: string[] = [];
    let handlers!: TransportHandlers;

    const transport: Transport = {
      name: "ws",
      start: () => handlers.onOpen(),
      send: (env) => {
        sent.push(env);
        return true;
      },
      close: () => {},
    };

    const sealer = createSealer({
      identity: machine,
      pins: [{ deviceId: "dev-1", pubkey: pinnedPhone.pubkey }],
      savePins: () => {},
      ctx: () => ({ agentId: "a1", agentLabel: "pi", machineId: "m1", machineName: "pc", machineContext: "personal" }),
    });

    const conn = new Connection({
      relayUrl: "http://127.0.0.1:9999",
      token: "tok",
      agentId: "a1",
      instance: "i1",
      sealer,
      transportFactory: (_name, h) => {
        handlers = h;
        return transport;
      },
      makeHello: () => ({ agentId: "a1" }),
      onWelcome: (w) => sealer.updateDevices((w as { devices?: unknown }).devices, { trustFirstUse: true }),
      onMessage: () => {},
      onSealFailure: (m) => failures.push(m),
      onLog: (m) => logs.push(m),
    });

    conn.start();
    // Announce rotated key -> issues.length > 0 && devices.length === 0 (fail-closed)
    handlers.onMessage(
      envelope("agent.welcome", {
        serverTime: Date.now(),
        lastSeq: null,
        pendingAnswers: [],
        devices: [{ deviceId: "dev-1", pubkey: rotatedPhone.pubkey, caps: [CAP_ENC] }],
      }),
    );
    sent.length = 0;

    // Content-bearing direct frames MUST be blocked
    expect(conn.sendDirect("agent.snapshot", { epoch: "e1", seq: 1, entries: [{ eid: "1", kind: "user", at: 1, msg: "secret" }] })).toBe(false);
    expect(conn.sendDirect("agent.statuses", { items: { custom: "secret-status" } })).toBe(false);
    expect(conn.sendDirect("agent.control.result", { reqId: "r1", agentId: "a1", ok: true, action: "get_changes" })).toBe(false);
    expect(conn.sendDirect("agent.history.earlier.result", { reqId: "h1", entries: [], hasMore: false })).toBe(false);
    expect(sent).toHaveLength(0);
    // Coalesced notification for repeated direct blocks under the same reason, with clear logs
    expect(failures).toHaveLength(1);
    expect(logs.filter((l) => l.includes("blocking direct frame")).length).toBe(4);

    // Lifecycle & error results MUST still be allowed
    expect(conn.sendDirect("agent.hello", { agentId: "a1" })).toBe(true);
    expect(conn.sendDirect("agent.closed", { reason: "pane_closed" })).toBe(true);
    expect(conn.sendDirect("prompt.ack", { promptId: "p1", accepted: false })).toBe(true);
    expect(conn.sendDirect("user.message.ack", { clientMsgId: "c1", disposition: "rejected", error: "e2e_unseal_failed" })).toBe(true);
    expect(conn.sendDirect("agent.control.result", { reqId: "r2", agentId: "a1", ok: false, action: "get_state", error: "blocked" })).toBe(true);
    expect(conn.sendDirect("agent.history.earlier.result", { reqId: "h2", entries: [], hasMore: false, error: "device_not_trusted" })).toBe(true);
    expect(sent.map((e) => e.t)).toEqual([
      "agent.hello",
      "agent.closed",
      "prompt.ack",
      "user.message.ack",
      "agent.control.result",
      "agent.history.earlier.result",
    ]);

    // Also verify pinPersistenceFailed blocks sendDirect even if issues were otherwise empty
    const persistSealer = createSealer({
      identity: machine,
      pins: [],
      savePins: () => {
        throw new Error("disk full");
      },
      ctx: () => ({ agentId: "a1", agentLabel: "pi", machineId: "m1", machineName: "pc", machineContext: "personal" }),
    });
    const sent2: Envelope[] = [];
    let handlers2!: TransportHandlers;
    const conn2 = new Connection({
      relayUrl: "http://127.0.0.1:9999",
      token: "tok",
      agentId: "a1",
      instance: "i1",
      sealer: persistSealer,
      transportFactory: (_name, h) => {
        handlers2 = h;
        return { name: "ws", start: () => handlers2.onOpen(), send: (e) => { sent2.push(e); return true; }, close: () => {} };
      },
      makeHello: () => ({ agentId: "a1" }),
      onWelcome: (w) => persistSealer.updateDevices((w as { devices?: unknown }).devices, { trustFirstUse: true }),
      onMessage: () => {},
    });
    conn2.start();
    handlers2.onMessage(
      envelope("agent.welcome", {
        serverTime: Date.now(),
        lastSeq: null,
        pendingAnswers: [],
        devices: [{ deviceId: "dev-1", pubkey: pinnedPhone.pubkey, caps: [CAP_ENC] }],
      }),
    );
    sent2.length = 0;
    expect(conn2.sendDirect("agent.snapshot", { epoch: "e1", seq: 1, entries: [] })).toBe(false);
    expect(sent2).toHaveLength(0);
    conn.stop();
    conn2.stop();
  });

  it("Sealer.reloadPins re-evaluates when announced > 0 with 0 keyed devices, and resets issues/devices when announced === 0", () => {
    const machine = generateMachineIdentity();
    const phone = generateMachineIdentity();
    let diskPins = [{ deviceId: "dev-1", pubkey: phone.pubkey }];

    const sealer = createSealer({
      identity: machine,
      pins: diskPins,
      savePins: (next) => {
        diskPins = next;
      },
      loadPins: () => diskPins,
      ctx: () => ({ agentId: "a1", agentLabel: "pi", machineId: "m1", machineName: "pc", machineContext: "personal" }),
    });

    // Case 1: relay announces 1 keyless device (announced === 1, advertised.length === 0)
    sealer.updateDevices([{ deviceId: "keyless-1", caps: [] }]);
    expect(sealer.issues().some((i) => i.includes("unpinned or keyless"))).toBe(true);

    // Clearing pins on disk and reloading must re-run applyAdvertised -> clears the keyless issue
    diskPins = [];
    sealer.reloadPins();
    expect(sealer.issues()).toEqual([]);

    // Adding a pin back on disk and reloading must re-run applyAdvertised -> flags the keyless device again
    diskPins = [{ deviceId: "dev-1", pubkey: phone.pubkey }];
    sealer.reloadPins();
    expect(sealer.issues().some((i) => i.includes("unpinned or keyless"))).toBe(true);

    // Case 2: announced === 0 after pinPersistenceFailed -> reloadPins clears stale issues/devices
    let failSave = true;
    const sealer2 = createSealer({
      identity: machine,
      pins: [],
      savePins: () => {
        if (failSave) throw new Error("read-only");
      },
      loadPins: () => [],
      ctx: () => ({ agentId: "a1", agentLabel: "pi", machineId: "m1", machineName: "pc", machineContext: "personal" }),
    });
    sealer2.updateDevices([{ deviceId: "dev-1", pubkey: phone.pubkey, caps: [CAP_ENC] }], { trustFirstUse: true });
    expect(sealer2.issues().some((i) => i.includes("pin persistence failed"))).toBe(true);
    // Simulate announced === 0 by calling updateDevices([]) then failing save again isn't needed: test direct reloadPins on announced === 0
    const sealer3 = createSealer({
      identity: machine,
      pins: [{ deviceId: "dev-1", pubkey: phone.pubkey }],
      savePins: () => {},
      loadPins: () => [],
      ctx: () => ({ agentId: "a1", agentLabel: "pi", machineId: "m1", machineName: "pc", machineContext: "personal" }),
    });
    sealer3.updateDevices([]);
    sealer3.reloadPins();
    expect(sealer3.issues()).toEqual([]);
    expect(sealer3.devices()).toEqual([]);
  });

  it("/rp serve --no-e2e sets c.e2e = false and restores prior e2e on stop; startDirectMode re-pairs when keyId changes", async () => {
    const dir = mkTmp("rp-serve-e2e-restore-");
    const cfgPath = path.join(dir, "config.json");
    const cfg = baseConfig("https://vps.example", {
      machineId: "vps-m",
      machineToken: "vps-tok",
      e2e: true,
    });
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

    const stopRun = vi.fn(async () => {});
    const startDirect = vi.fn(async () => ({
      publicUrl: "https://direct.example",
      localUrl: "http://127.0.0.1:4339",
      port: 4339,
      dataDir: dir,
      tunnel: "none" as const,
      pubkey: "",
      keyId: "",
      machineId: "dir-m",
      machineToken: "dir-tok",
      machinePaired: true,
      qr: "QR",
      uri: "rp://pair?u=https%3A%2F%2Fdirect.example&c=CODE&k=direct",
      deviceCode: "CODE",
      stop: stopRun,
    }));
    const ui = makeUi();
    const { pi, commands } = makePi();
    registerCommands(pi as never, {
      cfg: cfg as never,
      cfgPath,
      getRuntime: () => undefined,
      startRuntime: vi.fn(),
      stopRuntime: vi.fn(async () => {}),
      startDirect: startDirect as never,
    });

    await commands.get("rp")!.handler("serve --tunnel none --no-e2e", makeCtx({ ui }) as never);
    const during = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    expect(during.e2e).toBe(false);
    expect(cfg.e2e).toBe(false);
    expect(during.direct.previousRelay).toEqual({
      relayUrl: "https://vps.example",
      machineId: "vps-m",
      machineToken: "vps-tok",
      e2e: true,
    });

    await stopActiveDirect();
    const restored = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    expect(restored.e2e).toBe(true);
    expect(cfg.e2e).toBe(true);
    expect(restored.relayUrl).toBe("https://vps.example");

    // startDirectMode re-pairs when toggling between e2e: true and e2e: false
    const directDir = mkTmp("rp-direct-repair-");
    const pairedBodies: Array<Record<string, unknown>> = [];
    let pairCount = 0;
    const makeDeps = () => ({
      startServe: vi.fn(async () => ({
        publicUrl: "https://direct.example",
        port: 4340,
        dataDir: directDir,
        relayConfigPath: path.join(directDir, "relay.json"),
        provider: "none" as const,
        stopped: () => false,
        stop: vi.fn(async () => {}),
      })) as never,
      relayCli: (async (args: string[]) => {
        if (args[0] === "pair" && args[1] === "machine") return { code: 0, stdout: JSON.stringify({ code: "MACH1" }), stderr: "" };
        if (args[0] === "pair" && args[1] === "device") return { code: 0, stdout: JSON.stringify({ code: "DEV1" }), stderr: "" };
        if (args[0] === "qr") return { code: 0, stdout: "QR", stderr: "" };
        return { code: 1, stdout: "", stderr: "unexpected" };
      }) as never,
      pairMachine: (async (_url: string, _code: string, body: Record<string, unknown>) => {
        pairCount++;
        pairedBodies.push(body);
        return { machineId: `mach-${pairCount}`, machineToken: `tok-${pairCount}` };
      }) as never,
      hostname: "devbox",
    });

    const run1 = await startDirectMode({
      dataDir: directDir,
      keyPath: path.join(directDir, "machine.key"),
      tunnel: "none",
      e2e: true,
      onLog: () => {},
      deps: makeDeps(),
    });
    expect(run1.machinePaired).toBe(true);
    expect(typeof pairedBodies[0]?.pubkey).toBe("string");
    await run1.stop();

    // Toggling to --no-e2e MUST re-pair because stored.keyId !== ""
    const run2 = await startDirectMode({
      dataDir: directDir,
      keyPath: path.join(directDir, "machine.key"),
      tunnel: "none",
      e2e: false,
      onLog: () => {},
      deps: makeDeps(),
    });
    expect(run2.machinePaired).toBe(true);
    expect(pairedBodies).toHaveLength(2);
    expect(pairedBodies[1]?.pubkey).toBeUndefined();
    expect(run2.machineId).toBe("mach-2");
    await run2.stop();

    // Toggling back to e2e: true MUST re-pair because stored.keyId === "" !== identity.keyId
    const run3 = await startDirectMode({
      dataDir: directDir,
      keyPath: path.join(directDir, "machine.key"),
      tunnel: "none",
      e2e: true,
      onLog: () => {},
      deps: makeDeps(),
    });
    expect(run3.machinePaired).toBe(true);
    expect(pairedBodies).toHaveLength(3);
    expect(typeof pairedBodies[2]?.pubkey).toBe("string");
    await run3.stop();
  });

  it("/rp pair fails closed when cfg.e2e is true and machine.key cannot be loaded", async () => {
    relay = await new FakeRelay().start();
    relay.httpResponses.set("/v1/pair/machine", () => ({ status: 200, body: { machineId: "M", machineToken: "T" } }));
    const dir = mkTmp("rp-pair-failclosed-");
    const cfgPath = path.join(dir, "config.json");
    // Corrupt machine.key so loadOrCreateMachineIdentity throws
    fs.writeFileSync(path.join(dir, "machine.key"), "{corrupt-json", { mode: 0o600 });

    const cfg = baseConfig("http://127.0.0.1:1", { machineToken: null, e2e: true });
    const startRuntime = vi.fn();
    const { pi, commands } = makePi();
    registerCommands(pi as never, {
      cfg: cfg as never,
      cfgPath,
      getRuntime: () => undefined,
      startRuntime,
      stopRuntime: vi.fn(async () => {}),
    });
    const ctx = makeCtx();
    await commands.get("rp")!.handler(`pair ${relay.url} ABCD2345 --name PC --context work`, ctx as never);

    expect(relay.httpLog).toHaveLength(0);
    expect(startRuntime).not.toHaveBeenCalled();
    expect(cfg.machineToken).toBeNull();
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringMatching(/E2E|clave/i), "error");
  });
});

describe("S6: Delivery, Control Plane, Snapshot & UX hardening", () => {
  it("Deliverer.dispose() aborts queued/in-flight delivery before process(), after resolveFor(), and in Runtime.dispose()", async () => {
    let resolveBlob!: (v: { status: number; body: Buffer; headers: Record<string, string> }) => void;
    const blobPromise = new Promise<{ status: number; body: Buffer; headers: Record<string, string> }>((r) => {
      resolveBlob = r;
    });
    const sendUserMessage = vi.fn();
    const sendAck = vi.fn();
    const inboxDir = mkTmp("rp-deliv-dispose-");

    const deliverer = new Deliverer({
      pi: { sendUserMessage, appendEntry: vi.fn(), exec: vi.fn() } as never,
      ctx: () => ({ mode: "print", hasUI: false, isIdle: () => true }) as never,
      cfg: () => baseConfig("https://r"),
      herdr: null,
      gentleMode: () => null,
      fetchBlob: () => blobPromise,
      inboxDir: () => inboxDir,
      sessionId: () => "sess-1",
      interactive: () => ({} as never),
      sendAck,
      notify: vi.fn(),
    });

    // In-flight message waiting on attachments.resolveFor()
    const inflight = deliverer.handle({
      clientMsgId: "m-inflight",
      text: "hello",
      attachments: [{ blobId: "b1", name: "a.txt", mime: "text/plain", size: 2 }],
    });
    // Queue a second message behind it
    const queued = deliverer.handle({ clientMsgId: "m-queued", text: "second" });

    // Dispose before attachment resolves
    deliverer.dispose();
    resolveBlob({ status: 200, body: Buffer.from("hi"), headers: {} });
    await Promise.all([inflight, queued]);

    expect(sendUserMessage).not.toHaveBeenCalled();
    expect(sendAck).not.toHaveBeenCalled();

    // Runtime.dispose() also disposes its deliverer
    const { pi } = makePi();
    const ctx = makeCtx();
    const rt = new Runtime(pi as never, ctx as never, baseConfig("http://127.0.0.1:1"), noEnv, "startup", {
      connectionFactory: (o) =>
        new Connection({
          ...o,
          transportFactory: () => ({ name: "ws", start: () => {}, send: () => true, close: () => {} }),
        }),
    });
    const disposeSpy = vi.spyOn(rt.deliverer, "dispose");
    await rt.dispose();
    expect(disposeSpy).toHaveBeenCalledOnce();
  });

  it("validateSafeRelativeChangePath canonicalizes/rejects dot segments before isBlockedSecretPath", () => {
    expect(validateSafeRelativeChangePath(".")).toBeNull();
    expect(validateSafeRelativeChangePath("./")).toBeNull();
    expect(validateSafeRelativeChangePath("./.env")).toBeNull();
    expect(validateSafeRelativeChangePath(".env/.")).toBeNull();
    expect(validateSafeRelativeChangePath("src/./.env")).toBeNull();
    expect(validateSafeRelativeChangePath("server.key/.")).toBeNull();
    expect(validateSafeRelativeChangePath(".git/./config")).toBeNull();
    expect(validateSafeRelativeChangePath("src/./../.env")).toBeNull();
    expect(validateSafeRelativeChangePath("./src/./app.ts")).toBe("src/app.ts");
    expect(validateSafeRelativeChangePath("src/app.ts")).toBe("src/app.ts");
  });

  it("truncateJsonValue guarantees JSON-serialized UTF-8 byte length <= maxBytes after escaping, preserving single snapshot entries", () => {
    // 1. Quotes & control chars string (heavy JSON escaping: 2x and 6x expansion)
    for (const raw of ["\"".repeat(2000), "\\".repeat(2000), "\u0000".repeat(2000), "😀\"".repeat(1000)]) {
      const res = truncateJsonValue(raw, 256);
      expect(res.truncated).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(res.value), "utf8")).toBeLessThanOrEqual(256);
    }

    // 2. Deeply nested object with quotes/newlines that falls back to { _truncated, preview }
    const heavyObj = {
      nested: Array.from({ length: 200 }, (_, i) => ({
        line: `"escaped\\path\\${i}\n\u0001"`,
      })),
    };
    const resObj = truncateJsonValue(heavyObj, 512);
    expect(resObj.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(resObj.value), "utf8")).toBeLessThanOrEqual(512);

    // 3. Oversized single snapshot entry with quote-heavy payload must NOT be silently dropped
    const branch = [
      {
        id: "e-heavy",
        type: "message",
        timestamp: Date.now(),
        message: {
          role: "toolResult",
          toolName: "gentle_ui",
          content: [{ type: "text", text: "ok" }],
          details: { html: Array.from({ length: 300 }, () => `"<div class=\\"x\\">\n"`).join("") },
        },
      },
    ];
    const snap = buildSnapshotEntries(branch, false, 1500);
    expect(snap.entries).toHaveLength(1);
    expect(snap.entries[0]!.eid).toBe("e-heavy");
    expect(Buffer.byteLength(JSON.stringify(snap.entries), "utf8")).toBeLessThanOrEqual(1500);
  });

  it("handleBackgroundSubagents validates policy, caps confirmation to 128 chars, and fails closed on RPC null for mutations", async () => {
    const rpcCall = vi.fn(async () => ({ ok: true, data: { state: { effective: true } } }));
    const rpc = { call: rpcCall } as never;

    // Invalid policy rejected without calling RPC
    const badPolicy = await handleBackgroundSubagents({
      pi: {} as never,
      context: {},
      req: { reqId: "b1", deviceId: "d1", action: "set_background_subagents", policy: "bogus" as never },
      reqId: "b1",
      action: "set_background_subagents",
      env: {},
      homeDir: "",
      desktopRpc: rpc,
    });
    expect(badPolicy.ok).toBe(false);
    expect(rpcCall).not.toHaveBeenCalled();

    // Confirmation capped at 128 chars
    const longToken = "x".repeat(300);
    const okSet = await handleBackgroundSubagents({
      pi: {} as never,
      context: {},
      req: { reqId: "b2", deviceId: "d1", action: "set_background_subagents", policy: "on", confirmation: longToken },
      reqId: "b2",
      action: "set_background_subagents",
      env: {},
      homeDir: "",
      desktopRpc: rpc,
    });
    expect(okSet.ok).toBe(true);
    expect(rpcCall).toHaveBeenCalledWith(expect.anything(), "set_background_subagents", {
      policy: "on",
      confirmationToken: "x".repeat(128),
    });

    // RPC null -> ok: false for set_background_subagents, ok: true for get_background_subagents
    const nullRpc = { call: vi.fn(async () => null) } as never;
    const setNull = await handleBackgroundSubagents({
      pi: {} as never,
      context: {},
      req: { reqId: "b3", deviceId: "d1", action: "set_background_subagents", policy: "off" },
      reqId: "b3",
      action: "set_background_subagents",
      env: {},
      homeDir: "",
      desktopRpc: nullRpc,
    });
    expect(setNull.ok).toBe(false);
    expect(setNull.error).toBeTruthy();

    const getNull = await handleBackgroundSubagents({
      pi: {} as never,
      context: {},
      req: { reqId: "b4", deviceId: "d1", action: "get_background_subagents" },
      reqId: "b4",
      action: "get_background_subagents",
      env: {},
      homeDir: "",
      desktopRpc: nullRpc,
    });
    expect(getNull.ok).toBe(true);
    expect(getNull.backgroundSubagents?.available).toBe(false);
  });

  it("handleQueueAction returns ok: false with unsupported error for edit_queued while keeping get_queue ok: true", () => {
    const editRes = handleQueueAction({
      pi: {} as never,
      context: { hasPendingMessages: () => true },
      req: { reqId: "q1", deviceId: "d1", action: "edit_queued" },
      reqId: "q1",
      action: "edit_queued",
      env: {},
      homeDir: "",
    });
    expect(editRes.ok).toBe(false);
    expect(editRes.error).toMatch(/not supported|unsupported/i);

    const getRes = handleQueueAction({
      pi: {} as never,
      context: { hasPendingMessages: () => true },
      req: { reqId: "q2", deviceId: "d1", action: "get_queue" },
      reqId: "q2",
      action: "get_queue",
      env: {},
      homeDir: "",
    });
    expect(getRes.ok).toBe(true);
    expect(getRes.queue?.canEdit).toBe(false);
  });

  it("attachments.ts caches .rp-blobs.json by (realInbox, mtimeMs, size) and invalidates on write", async () => {
    const inboxDir = mkTmp("rp-blob-cache-");
    const r1 = await resolveAttachments(
      [{ blobId: "blob-1", name: "doc.txt", mime: "text/plain", size: 5 }],
      {
        fetchBlob: async () => ({ status: 200, body: Buffer.from("hello"), headers: {} }),
        inboxDir,
        sessionId: "s1",
        inlineImages: false,
      },
    );
    const file1 = /\[Archivo adjunto desde el móvil:\s*(.+?)\s+\(/.exec(r1.lines[0]!)![1]!;

    const readSpy = vi.spyOn(fs, "readFileSync");
    expect(lookupInboxBlobMeta(file1, inboxDir)?.blobId).toBe("blob-1");
    expect(lookupInboxBlobMeta(file1, inboxDir)?.blobId).toBe("blob-1");
    expect(lookupInboxBlobMeta(file1, inboxDir)?.blobId).toBe("blob-1");
    // Only 1 readFileSync across 3 lookups of unchanged .rp-blobs.json
    expect(readSpy).toHaveBeenCalledTimes(1);

    // Writing a second attachment invalidates the cache so the new entry is immediately visible
    const r2 = await resolveAttachments(
      [{ blobId: "blob-2", name: "doc2.txt", mime: "text/plain", size: 5 }],
      {
        fetchBlob: async () => ({ status: 200, body: Buffer.from("world"), headers: {} }),
        inboxDir,
        sessionId: "s1",
        inlineImages: false,
      },
    );
    const file2 = /\[Archivo adjunto desde el móvil:\s*(.+?)\s+\(/.exec(r2.lines[0]!)![1]!;
    expect(lookupInboxBlobMeta(file2, inboxDir)?.blobId).toBe("blob-2");
    expect(readSpy).toHaveBeenCalledTimes(2);
  });

  it("installMirror.uninstall() preserves wrappers installed on top of select/confirm/input/custom by another extension", () => {
    const ui: any = {
      select: vi.fn(async () => "orig-select"),
      confirm: vi.fn(async () => true),
      input: vi.fn(async () => "orig-input"),
      custom: vi.fn(async () => "orig-custom"),
      setStatus: vi.fn(),
    };
    const origSelect = ui.select;
    const origConfirm = ui.confirm;
    const origInput = ui.input;
    const origCustom = ui.custom;

    const ctx = { hasUI: true, ui } as never;
    const broker = new Broker({ agentId: "a1", send: () => {}, hasUI: true, classifier: new Classifier(), herdr: null });
    const statuses = new StatusTracker(() => {}, () => {});
    const customInterceptor = { active: () => false, race: async <T,>(_f: any, _o: any, r: any): Promise<T> => r(_f) };

    const mirror = installMirror(ctx, broker, customInterceptor, statuses, { dialogs: true });
    expect(mirror.installed).toBe(true);

    // Another extension wraps select and custom on top of RP's wrappers
    const thirdPartySelect = vi.fn(async () => "other-select");
    const thirdPartyCustom = vi.fn(async () => "other-custom");
    ui.select = thirdPartySelect;
    ui.custom = thirdPartyCustom;

    mirror.uninstall();

    // Third-party wrappers MUST remain intact; untouched RP wrappers MUST be restored to orig
    expect(ui.select).toBe(thirdPartySelect);
    expect(ui.custom).toBe(thirdPartyCustom);
    expect(ui.confirm).toBe(origConfirm);
    expect(ui.input).toBe(origInput);
    expect(origSelect).not.toBe(thirdPartySelect);
    expect(origCustom).not.toBe(thirdPartyCustom);
  });

  it("AdapterRegistry calls broker.ack(id, false) on .catch() before resolved/close, and triggers onRemoteWin on remote success", async () => {
    const events: Array<{ t: string; d: any }> = [];
    const remoteWins: string[] = [];
    const broker = new Broker({
      agentId: "a1",
      send: (t, d) => events.push({ t, d }),
      hasUI: true,
      classifier: new Classifier(),
      herdr: null,
      onRemoteWin: (p) => remoteWins.push(p.id),
    });

    // 1. Failing toResult -> .catch() must send prompt.ack(false) BEFORE prompt.resolved(cancelled)
    const throwingAdapter: CustomDialogAdapter = {
      tool: "throw_tool",
      extension: "test-ext",
      accepts: () => true,
      toPrompt: () => ({ kind: "select", title: "Pick", options: [{ id: "0", label: "A" }] }),
      toResult: () => {
        throw new Error("boom in toResult");
      },
      fromResult: () => ({ cancelled: true }),
    };
    const registry = new AdapterRegistry(broker, [throwingAdapter]);
    registry.onStart({ toolCallId: "tc-1", toolName: "throw_tool", args: {} });

    let finishOrig!: (v: unknown) => void;
    const raceP = registry.race(
      (_tui, _theme, _kb, _done) => ({}),
      {},
      (wrapped) =>
        new Promise((resolve) => {
          finishOrig = resolve;
          wrapped({}, {}, {}, resolve);
        }),
    );
    const openId = events.find((e) => e.t === "prompt.open")!.d.promptId as string;
    broker.handleAnswer(openId, { optionIds: ["0"] });
    await vi.waitFor(() => expect(events.some((e) => e.t === "prompt.resolved")).toBe(true));
    const ackIdx = events.findIndex((e) => e.t === "prompt.ack" && e.d.promptId === openId && e.d.accepted === false);
    const resolvedIdx = events.findIndex((e) => e.t === "prompt.resolved" && e.d.promptId === openId);
    expect(ackIdx).toBeGreaterThan(-1);
    expect(ackIdx).toBeLessThan(resolvedIdx);
    finishOrig("fallback");
    await raceP;

    // 2. Successful remote answer -> triggers onRemoteWin
    const okAdapter: CustomDialogAdapter = {
      tool: "ok_tool",
      extension: "test-ext",
      accepts: () => true,
      toPrompt: () => ({ kind: "select", title: "Pick", options: [{ id: "0", label: "A" }] }),
      toResult: () => "chosen-A",
      fromResult: () => ({ cancelled: true }),
    };
    registry.register(okAdapter);
    registry.onStart({ toolCallId: "tc-2", toolName: "ok_tool", args: {} });
    const raceOk = registry.race(
      (_tui, _theme, _kb, _done) => ({}),
      {},
      (wrapped) =>
        new Promise((resolve) => {
          wrapped({}, {}, {}, resolve);
        }),
    );
    const openId2 = events.filter((e) => e.t === "prompt.open")[1]!.d.promptId as string;
    broker.handleAnswer(openId2, { optionIds: ["0"] });
    await expect(raceOk).resolves.toBe("chosen-A");
    expect(remoteWins).toContain(openId2);
  });

  it("Connection coalesces onSealFailure notifications per drain when multiple queued frames drop", async () => {
    const machine = generateMachineIdentity();
    const phone = generateMachineIdentity();
    const failures: string[] = [];
    let handlers!: TransportHandlers;

    const sealer = createSealer({
      identity: machine,
      pins: [{ deviceId: "dev-1", pubkey: phone.pubkey }],
      savePins: () => {},
      ctx: () => ({ agentId: "a1", agentLabel: "pi", machineId: "m1", machineName: "pc", machineContext: "personal" }),
    });

    const conn = new Connection({
      relayUrl: "http://127.0.0.1:9999",
      token: "tok",
      agentId: "a1",
      instance: "i1",
      sealer,
      directoryWaitMs: 25,
      transportFactory: (_name, h) => {
        handlers = h;
        return { name: "ws", start: () => handlers.onOpen(), send: () => true, close: () => {} };
      },
      makeHello: () => ({ agentId: "a1" }),
      onWelcome: () => {},
      onMessage: () => {},
      onSealFailure: (m) => failures.push(m),
    });

    conn.start();
    // Enqueue 5 frames before welcome while directory never settles
    for (let i = 0; i < 5; i++) {
      conn.send("prompt.open", { promptId: `P${i}`, kind: "confirm", title: "T", message: "M", options: [{ id: "yes", label: "Yes" }] });
    }
    await vi.waitFor(() => expect(failures.length).toBe(1), { timeout: 2000 });
    await new Promise((r) => setTimeout(r, 40));
    // All 5 dropped in the same drain -> only 1 coalesced notification, NOT 5
    expect(failures).toHaveLength(1);
    expect(conn.queued).toBe(0);
    conn.stop();
  });

  it("surfaces loadConfig().error once on session_start and in /rp status + /rp doctor, warns in /rp e2e on, and resolves machine.key from cfgPath in /rp device trust", async () => {
    const dir = mkTmp("rp-cfgerr-");
    const cfgPath = path.join(dir, "config.json");
    fs.writeFileSync(cfgPath, "{broken json");

    // 1. session_start notifies once on malformed config.json
    const prevCfg = process.env.RP_CONFIG;
    process.env.RP_CONFIG = cfgPath;
    try {
      const { pi, handlers, commands } = makePi();
      rpExtension(pi as never);
      const ctx1 = makeCtx();
      await handlers.get("session_start")?.[0]?.({ reason: "startup" }, ctx1);
      expect(ctx1.ui.notify).toHaveBeenCalledWith(expect.stringContaining("config.json"), "warning");
      ctx1.ui.notify.mockClear();
      await handlers.get("session_start")?.[0]?.({ reason: "reload" }, ctx1);
      expect(ctx1.ui.notify).not.toHaveBeenCalled();

      // /rp status surfaces cfgError
      await commands.get("rp")!.handler("status", ctx1);
      expect(ctx1.ui.notify).toHaveBeenCalledWith(expect.stringContaining("config.json"), "info");
    } finally {
      if (prevCfg === undefined) delete process.env.RP_CONFIG;
      else process.env.RP_CONFIG = prevCfg;
    }

    // 2. formatStatus and runDoctor surface cfgError directly
    const statusText = formatStatus(
      {
        cfg: baseConfig("https://r"),
        cfgPath,
        cfgError: "Unexpected token",
        getRuntime: () => undefined,
        startRuntime: () => {},
        stopRuntime: async () => {},
      },
      undefined,
    );
    expect(statusText).toContain("Unexpected token");

    const docChecks = await runDoctor(null, baseConfig("http://127.0.0.1:1", { relayUrl: null }), {}, "Unexpected token", cfgPath);
    expect(docChecks[0]).toMatchObject({ level: "fail" });
    expect(docChecks[0]!.detail).toContain("Unexpected token");

    // 3. /rp e2e on warns when already paired on non-direct relay without prior E2E
    const dir2 = mkTmp("rp-e2e-warn-");
    const cfgPath2 = path.join(dir2, "config.json");
    const cfg2 = baseConfig("https://vps.example", { machineId: "m1", machineToken: "tok1", e2e: false, direct: null });
    fs.writeFileSync(cfgPath2, JSON.stringify(cfg2));
    const { pi: pi2, commands: cmds2 } = makePi();
    registerCommands(pi2 as never, {
      cfg: cfg2 as never,
      cfgPath: cfgPath2,
      getRuntime: () => undefined,
      startRuntime: () => {},
      stopRuntime: async () => {},
    });
    const ctx2 = makeCtx();
    await cmds2.get("rp")!.handler("e2e on", ctx2 as never);
    expect(ctx2.ui.notify).toHaveBeenCalledWith(expect.stringMatching(/\/rp pair/), "warning");

    // 4. /rp device trust resolves machine.key from h.cfgPath (not global machineKeyPath())
    const keyDir = mkTmp("rp-trust-cfgpath-");
    const keyCfgPath = path.join(keyDir, "config.json");
    const stored = loadOrCreateMachineIdentity(path.join(keyDir, "machine.key"));
    const phone = generateMachineIdentity();
    stored.saveDevicePins([{ deviceId: "phone-from-cfgdir", pubkey: phone.pubkey }]);
    const { pi: pi3, commands: cmds3 } = makePi();
    registerCommands(pi3 as never, {
      cfg: baseConfig("https://vps.example") as never,
      cfgPath: keyCfgPath,
      getRuntime: () => undefined,
      startRuntime: () => {},
      stopRuntime: async () => {},
    });
    const ctx3 = makeCtx();
    await cmds3.get("rp")!.handler("device trust", ctx3 as never);
    expect(ctx3.ui.notify).toHaveBeenCalledWith(expect.stringContaining("phone-from-cfgdir"), "info");
    expect(ctx3.ui.notify.mock.calls[0]![0]).toContain(keyFingerprint(phone.pubkey));
  });
});
