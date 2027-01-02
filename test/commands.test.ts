import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { tokenize, parseFlags, pairMachine, pluginDeclaredIn, checkDeclared, formatChecks, runDoctor, formatStatus, registerCommands, PLUGIN_PACKAGE } from "../src/extension/commands.ts";
import { normalizeConfig } from "../src/extension/config.ts";
import { getActiveDirect, setActiveDirect, stopActiveDirect } from "../src/extension/direct.ts";
import rpExtension from "../src/extension/index.ts";
import { generateMachineIdentity, keyFingerprint, loadOrCreateMachineIdentity } from "../src/shared/e2e/identity.ts";
import { FakeRelay, baseConfig, makeCtx, makePi, makeUi } from "./helpers.ts";

let relay: FakeRelay | undefined;
const deviceTestDirs: string[] = [];
afterEach(async () => {
  await stopActiveDirect();
  await relay?.stop();
  relay = undefined;
  for (const dir of deviceTestDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("command parsing", () => {
  it("tokenizes with quotes", () => {
    expect(tokenize(`pair https://r CODE --name "PC Empresa" --context work`)).toEqual(["pair", "https://r", "CODE", "--name", "PC Empresa", "--context", "work"]);
    expect(tokenize("a 'b c' d")).toEqual(["a", "b c", "d"]);
    expect(tokenize("")).toEqual([]);
  });
  it("parses flags in both forms", () => {
    expect(parseFlags(["https://r", "C", "--name", "PC", "--context=work", "--persist"])).toEqual({ positional: ["https://r", "C"], flags: { name: "PC", context: "work", persist: true } });
  });
});

describe("pairing", () => {
  it("POST /v1/pair/machine and returns credentials", async () => {
    relay = await new FakeRelay().start();
    relay.httpResponses.set("/v1/pair/machine", (_r, body) => ({ status: 200, body: { machineId: "01MACH", machineToken: "tok123", echo: body } }));
    const r = await pairMachine(relay.url, "ABCD2345", { hostname: "devbox", name: "PC Empresa", context: "work" });
    expect(r).toEqual({ machineId: "01MACH", machineToken: "tok123" });
    expect(relay.httpLog[0]!.body).toEqual({ code: "ABCD2345", hostname: "devbox", name: "PC Empresa", context: "work" });
  });
  it("surfaces relay rejections", async () => {
    relay = await new FakeRelay().start();
    relay.httpResponses.set("/v1/pair/machine", () => ({ status: 400, body: { message: "code expired" } }));
    await expect(pairMachine(relay.url, "X", { hostname: "h" })).rejects.toThrow(/code expired/);
  });
});

describe("doctor helpers", () => {
  it("detects the plugin in settings.json (string or {source}), including git: sources", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rphome-"));
    expect(pluginDeclaredIn(dir)).toMatchObject({ found: false, error: "no existe" });
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ packages: ["npm:gentle-pi", `npm:${PLUGIN_PACKAGE}`] }));
    expect(pluginDeclaredIn(dir).found).toBe(true);
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ packages: [{ source: `npm:${PLUGIN_PACKAGE}@0.1.0` }] }));
    expect(pluginDeclaredIn(dir).found).toBe(true);
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ packages: ["git:github.com/J3pf/Rp-plugin@v0.4.6"] }));
    expect(pluginDeclaredIn(dir).found).toBe(true);
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ packages: [{ source: "git:github.com/J3pf/Rp-plugin" }] }));
    expect(pluginDeclaredIn(dir).found).toBe(true);
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ packages: ["git:github.com/other/unrelated"] }));
    expect(pluginDeclaredIn(dir).found).toBe(false);
    fs.writeFileSync(path.join(dir, "settings.json"), "{oops");
    expect(pluginDeclaredIn(dir).found).toBe(false);
  });
  it("checks both Pi and gentle-shell homes and tells which command to run", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "rphome2-"));
    fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
    fs.writeFileSync(path.join(home, ".pi", "agent", "settings.json"), JSON.stringify({ packages: ["git:github.com/J3pf/Rp-plugin"] }));
    const prev = process.env.HOME;
    const prevU = process.env.USERPROFILE;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    try {
      const checks = checkDeclared({});
      // os.homedir() reads HOME on POSIX
      if (process.platform !== "win32") {
        expect(checks[0]).toMatchObject({ level: "ok" });
        expect(checks[1]).toMatchObject({ level: "warn" });
        expect(checks[1]!.detail).toContain("gentle-shell install git:github.com/J3pf/Rp-plugin");
      }
    } finally {
      process.env.HOME = prev;
      process.env.USERPROFILE = prevU;
    }
  });
  it("runDoctor reports DNS/HTTP/WS/proxy against a live relay and flags a missing relay", async () => {
    relay = await new FakeRelay().start();
    const checks = await runDoctor(null, normalizeConfig({ relayUrl: relay.url, machineToken: "t" }), { HTTPS_PROXY: "http://proxy:3128", NODE_EXTRA_CA_CERTS: "/ca.pem" });
    const by = Object.fromEntries(checks.map((c) => [c.label, c]));
    expect(by["DNS"]!.level).toBe("ok");
    expect(by["HTTP /healthz"]!.level).toBe("ok");
    expect(by["WebSocket"]!.level).toBe("ok");
    expect(by["Proxy"]!.detail).toContain("HTTPS_PROXY");
    expect(by["CA corporativa"]!.detail).toContain("/ca.pem");
    expect(formatChecks(checks)).toMatch(/✓ DNS/);
    const none = await runDoctor(null, normalizeConfig({}), {});
    expect(none[0]).toMatchObject({ level: "fail", label: "Relay no configurado" });
  });
  it("WebSocket check warns when the relay rejects the upgrade with 503, fails on 401 or invalid URL", async () => {
    relay = await new FakeRelay().start();
    relay.rejectUpgrade = 503;
    const checks = await runDoctor(null, normalizeConfig({ relayUrl: relay.url, machineToken: "t" }), {});
    expect(checks.find((c) => c.label === "WebSocket")!.level).toBe("warn");
    relay.rejectUpgrade = 401;
    const checks401 = await runDoctor(null, normalizeConfig({ relayUrl: relay.url, machineToken: "t" }), {});
    expect(checks401.find((c) => c.label === "WebSocket")!.level).toBe("fail");
    const badUrl = await runDoctor(null, normalizeConfig({ relayUrl: "not-a-valid-url", machineToken: "t" }), {});
    expect(badUrl[0]).toMatchObject({ level: "fail", label: "URL del relay inválida" });
  });
  it("formatStatus without a runtime", () => {
    const text = formatStatus({ cfg: normalizeConfig({ relayUrl: "https://r", machineToken: "t", machine: { name: "PC", context: "work" } }), cfgPath: "x", getRuntime: () => undefined, startRuntime() {}, stopRuntime: async () => {} }, undefined);
    expect(text).toContain("https://r");
    expect(text).toContain("work");
    expect(text).toContain("E2E: no");
    expect(text).toContain("inactivo");
  });

  it("formatStatus reports the direct-mode endpoint so the QR can be re-issued without guessing", () => {
    const text = formatStatus(
      {
        cfg: normalizeConfig({
          relayUrl: "http://127.0.0.1:4321",
          machineToken: "t",
          direct: { publicUrl: "https://direct.example", tunnel: "cloudflared", dataDir: "/tmp/d", port: 4321, keyId: "fingerprint", updatedAt: "" },
        }),
        cfgPath: "x",
        getRuntime: () => undefined,
        startRuntime() {},
        stopRuntime: async () => {},
      },
      undefined,
    );
    expect(text).toContain("Modo directo: https://direct.example · túnel cloudflared · huella fingerprint");
  });
});

describe("/rp command", () => {
  function setup(over: Record<string, unknown> = {}) {
    const { pi, commands } = makePi();
    const cfgPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rpcmd-")), "config.json");
    const cfg = baseConfig("http://127.0.0.1:1", { machineToken: null, ...over });
    let started = 0;
    let stopped = 0;
    registerCommands(pi, { cfg, cfgPath, getRuntime: () => undefined, startRuntime: () => void started++, stopRuntime: async () => void stopped++ });
    const ctx: any = makeCtx();
    const run = (args: string) => commands.get("rp").handler(args, ctx);
    return { run, ctx, cfg, cfgPath, counts: () => ({ started, stopped }), commands };
  }
  it("registers a single /rp command with completions", () => {
    const { commands } = setup();
    expect(commands.get("rp").getArgumentCompletions("p").map((c: any) => c.value)).toEqual(["pair"]);
    expect(commands.get("rp").getArgumentCompletions("e").map((c: any) => c.value)).toEqual(["e2e"]);
    expect(commands.get("rp").getArgumentCompletions("zz")).toBeNull();
  });
  it("pair: stores credentials (0600), sends machine pubkey when e2e is enabled, updates the live config and starts the runtime", async () => {
    relay = await new FakeRelay().start();
    relay.httpResponses.set("/v1/pair/machine", () => ({ status: 200, body: { machineId: "01M", machineToken: "T0K" } }));
    const s = setup({ e2e: true });
    await s.run(`pair ${relay.url} abcd2345 --name "PC Empresa" --context work`);
    expect(relay.httpLog[0]!.body.code).toBe("ABCD2345");
    const expectedPubkey = loadOrCreateMachineIdentity(path.join(path.dirname(s.cfgPath), "machine.key")).identity.pubkey;
    expect(relay.httpLog[0]!.body.pubkey).toBe(expectedPubkey);
    const saved = JSON.parse(fs.readFileSync(s.cfgPath, "utf8"));
    expect(saved).toMatchObject({ relayUrl: relay.url, machineId: "01M", machineToken: "T0K", machine: { name: "PC Empresa", context: "work" } });
    if (process.platform !== "win32") expect(fs.statSync(s.cfgPath).mode & 0o777).toBe(0o600);
    expect(s.cfg.machineToken).toBe("T0K");
    expect(s.counts()).toEqual({ started: 1, stopped: 1 });
  });
  it("pair: omits pubkey and does not create machine.key when e2e is disabled", async () => {
    relay = await new FakeRelay().start();
    relay.httpResponses.set("/v1/pair/machine", () => ({ status: 200, body: { machineId: "01M", machineToken: "T0K" } }));
    const s = setup({ e2e: false });
    await s.run(`pair ${relay.url} abcd2345 --name "PC Clear" --context personal`);
    expect(relay.httpLog[0]!.body.pubkey).toBeUndefined();
    expect(fs.existsSync(path.join(path.dirname(s.cfgPath), "machine.key"))).toBe(false);
  });
  it("e2e: toggles e2e persistently in config.json and restarts active runtime", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rpe2ecmd-"));
    deviceTestDirs.push(dir);
    const cfgPath = path.join(dir, "config.json");
    const cfg = baseConfig("http://127.0.0.1:1", { e2e: false });
    fs.writeFileSync(cfgPath, JSON.stringify(cfg));
    let started = 0;
    let stopped = 0;
    const { pi, commands } = makePi();
    registerCommands(pi, {
      cfg,
      cfgPath,
      getRuntime: () => ({} as never),
      startRuntime: () => void started++,
      stopRuntime: async () => void stopped++,
    });
    const ctx: any = makeCtx();
    await commands.get("rp")!.handler("e2e on", ctx);
    expect(cfg.e2e).toBe(true);
    expect(JSON.parse(fs.readFileSync(cfgPath, "utf8")).e2e).toBe(true);
    expect(stopped).toBe(1);
    expect(started).toBe(1);

    await commands.get("rp")!.handler("e2e off", ctx);
    expect(cfg.e2e).toBe(false);
    expect(JSON.parse(fs.readFileSync(cfgPath, "utf8")).e2e).toBe(false);
    expect(stopped).toBe(2);
    expect(started).toBe(2);

    await commands.get("rp")!.handler("e2e", ctx);
    expect(ctx.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("deshabilitado"), "info");
    await commands.get("rp")!.handler("e2e bogus", ctx);
    expect(ctx.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("Uso: /rp e2e"), "warning");
  });
  it("device re-pair: informs when e2e is disabled and no candidate is present", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rpdevice-off-"));
    deviceTestDirs.push(dir);
    const cfgPath = path.join(dir, "config.json");
    const cfg = baseConfig("http://127.0.0.1:1", { e2e: false });
    const { pi, commands } = makePi();
    registerCommands(pi, {
      cfg,
      cfgPath,
      getRuntime: () => ({ devicePins: () => [], deviceRePairCandidate: () => null } as never),
      startRuntime: () => {},
      stopRuntime: async () => {},
    });
    const ctx: any = makeCtx();
    await commands.get("rp")!.handler("device re-pair phone-1", ctx);
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("cifrado E2E está deshabilitado"), "warning");
  });
  it("pair with a bad code reports an error and keeps the config untouched", async () => {
    relay = await new FakeRelay().start();
    relay.httpResponses.set("/v1/pair/machine", () => ({ status: 400, body: { message: "bad code" } }));
    const s = setup();
    await s.run(`pair ${relay.url} NOPE --name x --context work`);
    expect(s.ctx.ui.notify).toHaveBeenCalledWith(expect.stringMatching(/bad code/), "error");
    expect(fs.existsSync(s.cfgPath)).toBe(false);
    expect(s.cfg.machineToken).toBeNull();
  });
  it("pair asks for missing pieces through the UI", async () => {
    relay = await new FakeRelay().start();
    relay.httpResponses.set("/v1/pair/machine", () => ({ status: 200, body: { machineId: "M", machineToken: "T" } }));
    const s = setup();
    s.ctx.ui.input = async (title: string) => (title.startsWith("URL") ? relay!.url : title.startsWith("Código") ? "CODE1234" : "Mi PC");
    s.ctx.ui.select = async () => "work";
    await s.run("pair");
    expect(JSON.parse(fs.readFileSync(s.cfgPath, "utf8"))).toMatchObject({ machine: { name: "Mi PC", context: "work" } });
  });
  it("gate / off --persist / on / unpair persist what they should", async () => {
    const s = setup();
    await s.run("gate writes");
    expect(s.cfg.gate.mode).toBe("writes");
    expect(JSON.parse(fs.readFileSync(s.cfgPath, "utf8")).gate.mode).toBe("writes");
    await s.run("gate nonsense");
    expect(s.ctx.ui.notify).toHaveBeenLastCalledWith(expect.stringMatching(/Uso: \/rp gate/), "warning");
    await s.run("off");
    expect(s.cfg.enabled).toBe(false);
    expect(JSON.parse(fs.readFileSync(s.cfgPath, "utf8")).enabled).toBe(true); // session-only
    await s.run("off --persist");
    expect(JSON.parse(fs.readFileSync(s.cfgPath, "utf8")).enabled).toBe(false);
    s.cfg.machineToken = "t";
    await s.run("on");
    expect(s.cfg.enabled).toBe(true);
    expect(s.counts().started).toBe(1);
    await s.run("unpair");
    const after = JSON.parse(fs.readFileSync(s.cfgPath, "utf8"));
    expect(after.machineToken).toBeNull();
    expect(s.cfg.machineToken).toBeNull();
  });
  it("status / unknown subcommand / test without runtime are friendly", async () => {
    const s = setup();
    await s.run("status");
    expect(s.ctx.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("SIN emparejar"), "info");
    await s.run("bogus");
    expect(s.ctx.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("desconocido"), "warning");
    await s.run("test");
    expect(s.ctx.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("no está activo"), "warning");
  });
  it("device trust lists saved device ids and full fingerprints", async () => {
    const { pi, commands } = makePi();
    const pin = { deviceId: "phone-1", pubkey: generateMachineIdentity().pubkey };
    const deviceDir = fs.mkdtempSync(path.join(os.tmpdir(), "rpdevice-"));
    deviceTestDirs.push(deviceDir);
    const cfgPath = path.join(deviceDir, "config.json");
    registerCommands(pi as never, {
      cfg: baseConfig("https://relay.example") as never,
      cfgPath,
      getRuntime: () => ({ devicePins: () => [pin] } as never),
      startRuntime() {},
      stopRuntime: async () => {},
    });
    const ctx = makeCtx();
    await commands.get("rp")!.handler("device trust", ctx as never);
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("phone-1"), "info");
    expect(ctx.ui.notify.mock.calls[0]![0]).toContain(keyFingerprint(pin.pubkey));
  });
  it("device re-pair displays the full fingerprint and only replaces after confirmation", async () => {
    const { pi, commands } = makePi();
    const candidate = { deviceId: "phone-1", pubkey: generateMachineIdentity().pubkey };
    const rePairDevice = vi.fn(() => true);
    const runtime = { devicePins: () => [], deviceRePairCandidate: () => candidate, rePairDevice };
    const deviceDir = fs.mkdtempSync(path.join(os.tmpdir(), "rpdevice2-"));
    deviceTestDirs.push(deviceDir);
    const cfgPath = path.join(deviceDir, "config.json");
    registerCommands(pi as never, {
      cfg: baseConfig("https://relay.example") as never,
      cfgPath,
      getRuntime: () => runtime as never,
      startRuntime() {},
      stopRuntime: async () => {},
    });
    const ctx = makeCtx();
    ctx.ui.confirm = vi.fn(async () => true);
    await commands.get("rp")!.handler("device re-pair phone-1", ctx as never);
    expect(ctx.ui.confirm.mock.calls[0]![1]).toContain("phone-1");
    expect(ctx.ui.confirm.mock.calls[0]![1]).toContain(keyFingerprint(candidate.pubkey));
    expect(rePairDevice).toHaveBeenCalledWith("phone-1", candidate.pubkey);
  });
  it("device re-pair cancellation leaves the pin untouched", async () => {
    const { pi, commands } = makePi();
    const candidate = { deviceId: "phone-1", pubkey: generateMachineIdentity().pubkey };
    const rePairDevice = vi.fn(() => true);
    const deviceDir = fs.mkdtempSync(path.join(os.tmpdir(), "rpdevice3-"));
    deviceTestDirs.push(deviceDir);
    const cfgPath = path.join(deviceDir, "config.json");
    registerCommands(pi as never, {
      cfg: baseConfig("https://relay.example") as never,
      cfgPath,
      getRuntime: () => ({ devicePins: () => [], deviceRePairCandidate: () => candidate, rePairDevice } as never),
      startRuntime() {},
      stopRuntime: async () => {},
    });
    const ctx = makeCtx();
    ctx.ui.confirm = vi.fn(async () => false);
    await commands.get("rp")!.handler("device re-pair phone-1", ctx as never);
    expect(rePairDevice).not.toHaveBeenCalled();
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("cancelado"), "info");
  });
});

describe("serve (modo directo)", () => {
  it("persists the endpoint, prints the QR and restarts the runtime against the embedded relay", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rpservecmd-"));
    const cfgPath = path.join(dir, "config.json");
    const cfg = baseConfig("https://relay.example");
    fs.writeFileSync(cfgPath, JSON.stringify(cfg));
    const startRuntime = vi.fn();
    const stopRuntime = vi.fn(async () => {});
    const startDirect = vi.fn(async () => ({
      publicUrl: "https://direct.example",
      localUrl: "http://127.0.0.1:4321",
      port: 4321,
      dataDir: path.join(dir, "direct"),
      tunnel: "cloudflared" as const,
      pubkey: "PUBKEY",
      keyId: "fingerprint0123456789",
      machineId: "mach-9",
      machineToken: "tok-9",
      machinePaired: true,
      qr: "▄▀▄▀",
      uri: "rp://pair?u=https%3A%2F%2Fdirect.example&c=DEVI2345&k=direct&f=fingerprint0123456789",
      deviceCode: "DEVI2345",
      stop: vi.fn(async () => {}),
    }));
    const { pi, commands, sent } = makePi();
    registerCommands(pi as never, {
      cfg: cfg as never,
      cfgPath,
      getRuntime: () => undefined,
      startRuntime,
      stopRuntime,
      startDirect: startDirect as never,
    });
    const ctx = makeCtx() as never;

    await commands.get("rp")!.handler("serve --tunnel none --name MiPC", ctx);

    expect(startDirect).toHaveBeenCalledOnce();
    expect((startDirect.mock.calls[0] as unknown[])[0]).toMatchObject({ tunnel: "none", name: "MiPC", e2e: true });
    expect(stopRuntime).toHaveBeenCalled();
    expect(startRuntime).toHaveBeenCalledOnce();

    const saved = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    expect(saved.relayUrl).toBe("http://127.0.0.1:4321");
    expect(saved.e2e).toBe(true);
    expect(saved.machineId).toBe("mach-9");
    expect(saved.direct).toMatchObject({ publicUrl: "https://direct.example", tunnel: "cloudflared", keyId: "fingerprint0123456789" });
    expect(sent.at(-1)!.message.content).toContain("▄▀▄▀");
    expect(sent.at(-1)!.message.content).toContain("https://direct.example");
  });

  it("warns that the app must rescan when the public URL changed", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rpservecmd2-"));
    const cfgPath = path.join(dir, "config.json");
    const withDirect = baseConfig("https://relay.example", {
      direct: { publicUrl: "https://old.example", tunnel: "cloudflared", dataDir: dir, port: 1, keyId: "k", updatedAt: "" },
    });
    fs.writeFileSync(cfgPath, JSON.stringify(withDirect));
    const ui = makeUi();
    const { pi, commands } = makePi();
    registerCommands(pi as never, {
      cfg: withDirect as never,
      cfgPath,
      getRuntime: () => undefined,
      startRuntime: vi.fn(),
      stopRuntime: vi.fn(async () => {}),
      startDirect: (async () => ({
        publicUrl: "https://new.example",
        localUrl: "http://127.0.0.1:4322",
        port: 4322,
        dataDir: dir,
        tunnel: "cloudflared" as const,
        pubkey: "P",
        keyId: "kkkkkkkkkkkkkkkkkkkkkk",
        machineId: "m",
        machineToken: "t",
        machinePaired: false,
        qr: "QR",
        uri: "rp://pair?u=x",
        deviceCode: "D",
        stop: vi.fn(async () => {}),
      })) as never,
    });
    await commands.get("rp")!.handler("serve", makeCtx({ ui }) as never);
    expect(ui.mocks.notify.mock.calls.some((c: any[]) => String(c[0]).includes("La URL cambió"))).toBe(true);
  });

  it("rejects an unknown tunnel provider without starting anything", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rpservecmd3-"));
    const cfgPath = path.join(dir, "config.json");
    fs.writeFileSync(cfgPath, JSON.stringify(baseConfig("https://relay.example")));
    const ui = makeUi();
    const startDirect = vi.fn();
    const { pi, commands } = makePi();
    registerCommands(pi as never, {
      cfg: baseConfig("https://relay.example") as never,
      cfgPath,
      getRuntime: () => undefined,
      startRuntime: vi.fn(),
      stopRuntime: vi.fn(async () => {}),
      startDirect: startDirect as never,
    });
    await commands.get("rp")!.handler("serve --tunnel ngrok", makeCtx({ ui }) as never);
    expect(startDirect).not.toHaveBeenCalled();
    expect(ui.mocks.notify.mock.calls.some((c: any[]) => String(c[0]).includes("unknown serve.tunnel"))).toBe(true);
  });
});

describe("serve usage and relay overrides", () => {
  function wire(startDirect: any) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rpserveusage-"));
    const cfgPath = path.join(dir, "config.json");
    fs.writeFileSync(cfgPath, JSON.stringify(baseConfig("https://relay.example")));
    const ui = makeUi();
    const { pi, commands } = makePi();
    registerCommands(pi as never, {
      cfg: baseConfig("https://relay.example") as never,
      cfgPath,
      getRuntime: () => undefined,
      startRuntime: vi.fn(),
      stopRuntime: vi.fn(async () => {}),
      startDirect,
    });
    return { run: (args: string) => commands.get("rp")!.handler(args, makeCtx({ ui }) as never), ui, dir };
  }

  const okRun = {
    publicUrl: "https://direct.example",
    localUrl: "http://127.0.0.1:4333",
    port: 4333,
    tunnel: "none" as const,
    pubkey: "PUBKEY",
    keyId: "fingerprint0123456789",
    machineId: "mach-9",
    machineToken: "tok-9",
    machinePaired: true,
    qr: "QR",
    uri: "rp://pair?u=x",
    deviceCode: "DEVI2345",
    stop: vi.fn(async () => {}),
  };

  it("prints the serve usage instead of booting when asked for help", async () => {
    const startDirect = vi.fn();
    const { run, ui } = wire(startDirect as never);

    await run("serve help");

    expect(startDirect).not.toHaveBeenCalled();
    const usage = ui.mocks.notify.mock.calls.map((c: any[]) => String(c[0])).join("\n");
    expect(usage).toContain("--funnel");
    expect(usage).toContain("--tunnel");
    expect(usage).toContain("cloudflared");
    expect(usage).toContain("cloudflare-named");
    expect(usage).toContain("tailscale");
    expect(usage).toContain("lan");
    expect(usage).toContain("--host");
    expect(usage).toContain("--tunnel-token");
    expect(usage).toContain("--public-url");
    expect(usage).toContain("--relay-path");
  });

  it("forwards lan and cloudflare-named flags to startDirect without leaking tunnelToken in notices", async () => {
    const startDirect = vi.fn(async () => ({ ...okRun, tunnel: "cloudflare-named" as const, dataDir: os.tmpdir() }));
    const { run, ui } = wire(startDirect as never);
    const secret = "cmd-secret-cf-token";

    await run(`serve --tunnel cloudflare-named --tunnel-token ${secret} --public-url https://rp.example.com --host 192.168.1.44`);

    expect(startDirect).toHaveBeenCalledOnce();
    expect((startDirect.mock.calls[0] as unknown[])[0]).toMatchObject({
      tunnel: "cloudflare-named",
      tunnelToken: secret,
      publicUrl: "https://rp.example.com",
      lanHost: "192.168.1.44",
    });
    const notices = ui.mocks.notify.mock.calls.map((c: any[]) => String(c[0])).join("\n");
    expect(notices).not.toContain(secret);
  });

  it("forwards --relay-path and --relay-command to the direct stack", async () => {
    const startDirect = vi.fn(async () => ({ ...okRun, dataDir: os.tmpdir() }));
    const { run } = wire(startDirect as never);

    await run("serve --tunnel none --relay-path /opt/rp-relay/dist/cli/index.js --relay-command custom-relay");

    expect(startDirect).toHaveBeenCalledOnce();
    expect((startDirect.mock.calls[0] as unknown[])[0]).toMatchObject({
      relayPath: "/opt/rp-relay/dist/cli/index.js",
      relayCommand: "custom-relay",
    });
  });

  it("stops an active direct stack before starting a second /rp serve and passes --port / remembered port", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rpservetwice-"));
    deviceTestDirs.push(dir);
    const cfgPath = path.join(dir, "config.json");
    const cfg = baseConfig("https://vps.example", { machineId: "vps-m", machineToken: "vps-tok" });
    fs.writeFileSync(cfgPath, JSON.stringify(cfg));
    const stop1 = vi.fn(async () => {});
    const stop2 = vi.fn(async () => {});
    let call = 0;
    const startDirect = vi.fn(async (req: any) => {
      call += 1;
      return {
        ...okRun,
        publicUrl: `https://run-${call}.example`,
        localUrl: `http://127.0.0.1:${req.preferredPort ?? 4333}`,
        port: req.preferredPort ?? 4333,
        dataDir: dir,
        stop: call === 1 ? stop1 : stop2,
      };
    });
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

    await commands.get("rp")!.handler("serve --tunnel none --port 4888", makeCtx({ ui }) as never);
    expect(startDirect.mock.calls[0]![0]).toMatchObject({ preferredPort: 4888 });
    expect(stop1).not.toHaveBeenCalled();

    // Second /rp serve stops the first stack first and reuses remembered direct.port when --port is omitted.
    await commands.get("rp")!.handler("serve --tunnel none", makeCtx({ ui }) as never);
    expect(stop1).toHaveBeenCalledOnce();
    expect(startDirect.mock.calls[1]![0]).toMatchObject({ preferredPort: 4888 });
    expect(stop2).not.toHaveBeenCalled();

    await stopActiveDirect();
    expect(stop2).toHaveBeenCalledOnce();
  });

  it("saves previousRelay before writing loopback config and restores it on stopActiveDirect unless config changed", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rpserverestore-"));
    deviceTestDirs.push(dir);
    const cfgPath = path.join(dir, "config.json");
    const cfg = baseConfig("https://vps.example", { machineId: "vps-m", machineToken: "vps-tok" });
    fs.writeFileSync(cfgPath, JSON.stringify(cfg));
    const stopRun = vi.fn(async () => {});
    const startDirect = vi.fn(async () => ({
      ...okRun,
      localUrl: "http://127.0.0.1:4333",
      port: 4333,
      dataDir: dir,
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

    await commands.get("rp")!.handler("serve --tunnel none", makeCtx({ ui }) as never);
    const during = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    expect(during.relayUrl).toBe("http://127.0.0.1:4333");
    expect(during.direct.previousRelay).toEqual({
      relayUrl: "https://vps.example",
      machineId: "vps-m",
      machineToken: "vps-tok",
      e2e: false,
    });

    await stopActiveDirect();
    expect(stopRun).toHaveBeenCalledOnce();
    const restored = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    expect(restored.relayUrl).toBe("https://vps.example");
    expect(restored.machineId).toBe("vps-m");
    expect(restored.machineToken).toBe("vps-tok");
    expect(restored.direct.previousRelay).toBeUndefined();
    expect(cfg.relayUrl).toBe("https://vps.example");

    // If config.json was repointed to another relay while direct mode was active, stopActiveDirect must NOT clobber it.
    await commands.get("rp")!.handler("serve --tunnel none", makeCtx({ ui }) as never);
    const repointed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    repointed.relayUrl = "https://other-vps.example";
    repointed.machineId = "other-m";
    repointed.machineToken = "other-tok";
    fs.writeFileSync(cfgPath, JSON.stringify(repointed));

    await stopActiveDirect();
    const afterExternalEdit = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    expect(afterExternalEdit.relayUrl).toBe("https://other-vps.example");
    expect(afterExternalEdit.machineId).toBe("other-m");
    expect(afterExternalEdit.machineToken).toBe("other-tok");
  });

  it("updates config.json, status bar, and notifies user when cloudflared restarts with a new URL", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rpserveurlchg-"));
    deviceTestDirs.push(dir);
    const cfgPath = path.join(dir, "config.json");
    const cfg = baseConfig("https://vps.example");
    fs.writeFileSync(cfgPath, JSON.stringify(cfg));
    let capturedOnUrlChange: ((url: string) => void) | undefined;
    const startDirect = vi.fn(async (req: any) => {
      capturedOnUrlChange = req.onUrlChange;
      return {
        ...okRun,
        publicUrl: "https://initial.trycloudflare.com",
        localUrl: "http://127.0.0.1:4333",
        port: 4333,
        tunnel: "cloudflared" as const,
        dataDir: dir,
        stop: vi.fn(async () => {}),
      };
    });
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

    await commands.get("rp")!.handler("serve", makeCtx({ ui }) as never);
    expect(capturedOnUrlChange).toBeTypeOf("function");

    capturedOnUrlChange!("https://restarted.trycloudflare.com");
    const updated = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    expect(updated.direct.publicUrl).toBe("https://restarted.trycloudflare.com");
    expect(getActiveDirect()?.publicUrl).toBe("https://restarted.trycloudflare.com");
    expect(ui.mocks.setStatus).toHaveBeenLastCalledWith("rp", "RP: modo directo https://restarted.trycloudflare.com");
    expect(ui.mocks.notify.mock.calls.some((c: any[]) => String(c[0]).includes("https://restarted.trycloudflare.com"))).toBe(true);
  });

  it("stops active direct stack on Pi session_shutdown", async () => {
    const stopDirect = vi.fn(async () => {});
    setActiveDirect({ publicUrl: "https://direct.example", stop: stopDirect });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rpextshut-"));
    deviceTestDirs.push(dir);
    const prevCfg = process.env.RP_CONFIG;
    process.env.RP_CONFIG = path.join(dir, "config.json");
    try {
      const f = makePi();
      rpExtension(f.pi);
      await f.fire("session_shutdown", {}, makeCtx());
      expect(stopDirect).toHaveBeenCalledOnce();
      expect(getActiveDirect()).toBeNull();
    } finally {
      if (prevCfg === undefined) delete process.env.RP_CONFIG;
      else process.env.RP_CONFIG = prevCfg;
    }
  });

  it("registers active direct stack before pi.sendMessage and cleans up + restores previousRelay if sendMessage throws (JD-03)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rpserve-jd03-err-"));
    deviceTestDirs.push(dir);
    const cfgPath = path.join(dir, "config.json");
    const cfg = baseConfig("https://old.relay.example", {
      machineId: "m-old",
      machineToken: "tok-old",
    });
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

    const stopRun = vi.fn(async () => {});
    const startDirect = vi.fn(async () => ({
      ...okRun,
      publicUrl: "https://direct.example",
      localUrl: "http://127.0.0.1:4344",
      port: 4344,
      tunnel: "cloudflared" as const,
      dataDir: dir,
      stop: stopRun,
    }));
    const ui = makeUi();
    const { pi, commands } = makePi();
    pi.sendMessage = vi.fn(async () => {
      throw new Error("TUI sendMessage failed");
    }) as any;
    const startRuntime = vi.fn();
    const stopRuntime = vi.fn(async () => {});

    registerCommands(pi as never, {
      cfg: cfg as never,
      cfgPath,
      getRuntime: () => undefined,
      startRuntime,
      stopRuntime,
      startDirect: startDirect as never,
    });

    await commands.get("rp")!.handler("serve", makeCtx({ ui }) as never);

    expect(stopRun).toHaveBeenCalledOnce();
    expect(getActiveDirect()).toBeNull();
    expect(startRuntime).not.toHaveBeenCalled();
    const restored = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    expect(restored.relayUrl).toBe("https://old.relay.example");
    expect(restored.machineId).toBe("m-old");
    expect(restored.machineToken).toBe("tok-old");
    expect(cfg.relayUrl).toBe("https://old.relay.example");
    expect(ui.mocks.notify.mock.calls.some((c: any[]) => String(c[0]).includes("TUI sendMessage failed") && c[1] === "error")).toBe(true);
  });

  it("tears down direct stack and restores previousRelay if session_shutdown fires mid-flight during pi.sendMessage (JD-03)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rpserve-jd03-shut-"));
    deviceTestDirs.push(dir);
    const cfgPath = path.join(dir, "config.json");
    const cfg = baseConfig("https://old.relay.example", {
      machineId: "m-old",
      machineToken: "tok-old",
    });
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

    const stopRun = vi.fn(async () => {});
    const startDirect = vi.fn(async () => ({
      ...okRun,
      publicUrl: "https://direct.example",
      localUrl: "http://127.0.0.1:4345",
      port: 4345,
      tunnel: "cloudflared" as const,
      dataDir: dir,
      stop: stopRun,
    }));
    const ui = makeUi();
    const { pi, commands } = makePi();
    let resolveSend!: () => void;
    const sendStarted = new Promise<void>((r) => {
      pi.sendMessage = vi.fn(async () => {
        r();
        await new Promise<void>((res) => {
          resolveSend = res;
        });
      }) as any;
    });
    const startRuntime = vi.fn();
    const stopRuntime = vi.fn(async () => {});

    registerCommands(pi as never, {
      cfg: cfg as never,
      cfgPath,
      getRuntime: () => undefined,
      startRuntime,
      stopRuntime,
      startDirect: startDirect as never,
    });

    const servePromise = commands.get("rp")!.handler("serve", makeCtx({ ui }) as never);
    await sendStarted;

    // Active direct handle is already registered while pi.sendMessage is in flight.
    expect(getActiveDirect()?.publicUrl).toBe("https://direct.example");
    // Simulate session_shutdown stopping the active direct stack before pi.sendMessage resolves.
    await stopActiveDirect();
    expect(stopRun).toHaveBeenCalledOnce();

    resolveSend();
    await servePromise;

    expect(startRuntime).not.toHaveBeenCalled();
    const restored = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    expect(restored.relayUrl).toBe("https://old.relay.example");
    expect(restored.machineId).toBe("m-old");
    expect(restored.machineToken).toBe("tok-old");
  });

  it("supports --tls-cert / --tls-key on /rp serve --tunnel lan, validates pair, and notes HTTP debug requirement without TLS (JD-02)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rpserve-jd02-"));
    deviceTestDirs.push(dir);
    const cfgPath = path.join(dir, "config.json");
    const cfg = baseConfig("https://vps.example");
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

    const startDirect = vi.fn(async (req: any) => ({
      ...okRun,
      publicUrl: req.tlsCert ? "https://192.168.1.50:8787" : "http://192.168.1.50:8787",
      localUrl: req.tlsCert ? "https://192.168.1.50:8787" : "http://127.0.0.1:8787",
      port: 8787,
      tunnel: "lan" as const,
      dataDir: dir,
      stop: vi.fn(async () => {}),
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

    // Unpaired --tls-cert without --tls-key is rejected.
    await commands.get("rp")!.handler("serve --tunnel lan --tls-cert /tmp/lan.crt", makeCtx({ ui }) as never);
    expect(startDirect).not.toHaveBeenCalled();
    expect(ui.mocks.notify.mock.calls.some((c: any[]) => String(c[0]).includes("--tls-cert") && c[1] === "error")).toBe(true);

    // Paired --tls-cert + --tls-key + explicit --port forwards strictPort and TLS paths.
    await commands.get("rp")!.handler(
      "serve --tunnel lan --host 192.168.1.50 --port 8787 --tls-cert /tmp/lan.crt --tls-key /tmp/lan.key",
      makeCtx({ ui }) as never,
    );
    expect(startDirect).toHaveBeenCalledWith(
      expect.objectContaining({
        tunnel: "lan",
        lanHost: "192.168.1.50",
        preferredPort: 8787,
        strictPort: true,
        tlsCert: path.resolve("/tmp/lan.crt"),
        tlsKey: path.resolve("/tmp/lan.key"),
      }),
    );

    // Plain --tunnel lan without TLS prints the clear debug/local-network + --tls-cert/--tls-key note.
    ui.mocks.notify.mockClear();
    await commands.get("rp")!.handler("serve --tunnel lan --host 192.168.1.50", makeCtx({ ui }) as never);
    expect(
      ui.mocks.notify.mock.calls.some(
        (c: any[]) => String(c[0]).includes("http://") && String(c[0]).includes("--tls-cert") && c[1] === "warning",
      ),
    ).toBe(true);
    await stopActiveDirect();
  });

  it("respects explicit E2E opt-out via --no-e2e or /rp e2e off in /rp serve (W-04)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rpserve-e2e-optout-"));
    deviceTestDirs.push(dir);
    const cfgPath = path.join(dir, "config.json");
    const cfg = baseConfig("https://vps.example");
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

    const startDirect = vi.fn(async () => ({
      ...okRun,
      dataDir: dir,
      stop: vi.fn(async () => {}),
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
    expect((startDirect.mock.calls[0] as unknown[])[0]).toMatchObject({ e2e: false });
    await stopActiveDirect();

    await commands.get("rp")!.handler("e2e off", makeCtx({ ui }) as never);
    await commands.get("rp")!.handler("serve --tunnel none", makeCtx({ ui }) as never);
    expect((startDirect.mock.calls[1] as unknown[])[0]).toMatchObject({ e2e: false });
    await stopActiveDirect();
  });
});
