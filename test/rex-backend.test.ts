import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { normalizeHostConfig } from "../src/host/config.ts";
import { RexBackend, parseRexCreated, parseRexVersion, rexSessionLabel } from "../src/host/backends/rex.ts";
import { HostManager } from "../src/host/manager.ts";
import { HostConnection } from "../src/host/connection.ts";
import type { Runner } from "../src/host/runner.ts";
import { envelope } from "../src/shared/protocol.ts";
import { FakeRelay, waitUntil } from "./helpers.ts";
import { validateEnvelope } from "./contract.ts";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "rprex-"));

function fakeRun(handlers: Record<string, (args: string[]) => { code?: number; stdout?: string; stderr?: string }> = {}) {
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const run: Runner = async (cmd, args) => {
    calls.push({ cmd, args });
    const key = Object.keys(handlers).find((k) => `${cmd} ${args.join(" ")}`.startsWith(k));
    const r = key ? handlers[key]!(args) : { code: 127, stderr: "not found" };
    return { code: r.code ?? 0, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
  return { run, calls };
}

const SAMPLE_CREATED = JSON.stringify({
  session_id: "session:01a21d57-93f1-7ae7-89a5-a9a54a224205",
  initial_windows: [
    {
      window_id: "window:01a21d57-9400-78f3-b4d8-4fe14a5773d7",
      block_ids: ["block:01a21d57-93f1-7c4e-9473-ce6f8c11641d"],
      revision: 1,
    },
  ],
});

describe("rex backend", () => {
  it("parses rex version output and session creation JSON", () => {
    expect(parseRexVersion("rex 0.1.0-preview.25\ncommit: b070aa\napi: revision 24\n")).toBe("0.1.0-preview.25");
    expect(parseRexVersion("rex 1.2.3\n")).toBe("1.2.3");
    expect(parseRexVersion("unknown output")).toBeNull();

    expect(parseRexCreated(SAMPLE_CREATED)).toEqual({
      sessionId: "session:01a21d57-93f1-7ae7-89a5-a9a54a224205",
      windowId: "window:01a21d57-9400-78f3-b4d8-4fe14a5773d7",
      blockId: "block:01a21d57-93f1-7c4e-9473-ce6f8c11641d",
    });
    expect(parseRexCreated("not json")).toBeNull();
    expect(parseRexCreated("{}")).toBeNull();
    expect(rexSessionLabel("api", "01JABCDEFGHJKMNPQRSTVWXYZ0")).toBe("api-xyz0");
  });

  it("detects via `rex version` (not --version), spawns with RP_SPAWN_ID, and kills by session_id", async () => {
    const f = fakeRun({
      "rex version": () => ({ stdout: "rex 0.1.0-preview.25\ncommit: abc\napi: revision 24\n" }),
      "rex new": () => ({ stdout: SAMPLE_CREATED }),
      "rex kill": () => ({ code: 0 }),
    });
    const b = new RexBackend({ run: f.run, platform: "linux", herdrSession: null, rexServer: null });

    expect(await b.detect()).toBe("0.1.0-preview.25");
    expect(f.calls[0]).toEqual({ cmd: "rex", args: ["version"] });

    const rec = await b.spawn({
      cwd: "/tmp/proj",
      name: "api",
      launcherCommand: "pi --model sonnet",
      spawnId: "01JABCDEFGHJKMNPQRSTVWXYZ0",
    });
    expect(rec.backend).toBe("rex");
    expect(rec.herdr).toBeNull();
    expect(rec.tmuxSession).toBeNull();
    expect(rec.rex).toEqual({
      sessionId: "session:01a21d57-93f1-7ae7-89a5-a9a54a224205",
      windowId: "window:01a21d57-9400-78f3-b4d8-4fe14a5773d7",
      blockId: "block:01a21d57-93f1-7c4e-9473-ce6f8c11641d",
    });
    expect(f.calls[1]).toEqual({
      cmd: "rex",
      args: [
        "new",
        "api-xyz0",
        "-c",
        "/tmp/proj",
        "--json",
        "--",
        "env",
        "RP_SPAWN_ID=01JABCDEFGHJKMNPQRSTVWXYZ0",
        "pi",
        "--model",
        "sonnet",
      ],
    });

    await b.kill(rec);
    expect(f.calls[2]).toEqual({
      cmd: "rex",
      args: ["kill", "--", "session:01a21d57-93f1-7ae7-89a5-a9a54a224205"],
    });
  });

  it("passes -S <rexServer> when rexServer is configured", async () => {
    const f = fakeRun({
      "rex -S devbox new": () => ({ stdout: SAMPLE_CREATED }),
      "rex -S devbox kill": () => ({ code: 0 }),
    });
    const b = new RexBackend({ run: f.run, platform: "linux", herdrSession: null, rexServer: "devbox" });
    const rec = await b.spawn({
      cwd: "/tmp/proj",
      name: "api",
      launcherCommand: "pi",
      spawnId: "01JABCDEFGHJKMNPQRSTVWXYZ0",
    });
    expect(f.calls[0]!.args.slice(0, 3)).toEqual(["-S", "devbox", "new"]);
    await b.kill(rec);
    expect(f.calls[1]!.args).toEqual(["-S", "devbox", "kill", "--", "session:01a21d57-93f1-7ae7-89a5-a9a54a224205"]);
  });

  it("wires rex into config, HostManager detection/resolution, and HostConnection protocol", async () => {
    const root = tmp();
    const proj = path.join(root, "api");
    fs.mkdirSync(proj);
    const cfg = normalizeHostConfig({ roots: [root], backend: "rex", rexServer: "local", launchers: { pi: "pi" } });
    expect(cfg.backend).toBe("rex");
    expect(cfg.rexServer).toBe("local");

    const f = fakeRun({
      "rex version": () => ({ stdout: "rex 0.1.0-preview.25\n" }),
      "rex -S local new": () => ({ stdout: SAMPLE_CREATED }),
      "rex -S local kill": () => ({ code: 0 }),
    });
    const mgr = new HostManager(cfg, { run: f.run, platform: "linux", storeFile: path.join(tmp(), "spawns.json") });
    const rep = await mgr.detect(true);
    expect(rep.rex).toBe("0.1.0-preview.25");
    expect(await mgr.defaultBackend()).toBe("rex");

    const relay = await new FakeRelay().start();
    const conn = new HostConnection({
      relayUrl: relay.url,
      machineId: "01JA0000000000000000000001",
      token: "tok",
      cfg,
      manager: mgr,
    });
    try {
      conn.start();
      const hello = await waitUntil(() => relay.of("host.hello")[0]);
      expect(hello.d.backends.rex).toBe("0.1.0-preview.25");
      expect(hello.d.defaultBackend).toBe("rex");
      expect(validateEnvelope(hello)).toEqual([]);

      const req = envelope("host.spawn", {
        machineId: "01JA0000000000000000000001",
        cwd: proj,
        name: "api",
        launcher: "pi",
        backend: "rex",
      });
      relay.push(req.t, req.d, { id: req.id });
      const spawned = await waitUntil(() => relay.of("host.spawned")[0]);
      expect(spawned.d.backend).toBe("rex");
      expect(spawned.d.rex).toEqual({
        sessionId: "session:01a21d57-93f1-7ae7-89a5-a9a54a224205",
        windowId: "window:01a21d57-9400-78f3-b4d8-4fe14a5773d7",
        blockId: "block:01a21d57-93f1-7c4e-9473-ce6f8c11641d",
      });
      expect(validateEnvelope(spawned)).toEqual([]);

      const killReq = envelope("host.kill", {
        machineId: "01JA0000000000000000000001",
        spawnId: spawned.d.spawnId,
      });
      relay.push(killReq.t, killReq.d, { id: killReq.id });
      await waitUntil(() => relay.of("ack").length === 1);
      expect(f.calls.some((c) => c.cmd === "rex" && c.args.includes("kill"))).toBe(true);
    } finally {
      conn.stop();
      await relay.stop();
    }
  });
});
