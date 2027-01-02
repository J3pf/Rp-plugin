import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openRegularNoFollow, readRegularFileNoFollow } from "../src/shared/path-guard.ts";
import { sanitizeChildEnv, SCRUBBED_CHILD_ENV_KEYS } from "../src/shared/util.ts";
import { validateEnvelope, validators } from "./contract.ts";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("T3.1 Foundation — S1: openRegularNoFollow & sanitizeChildEnv", () => {
  it("openRegularNoFollow / readRegularFileNoFollow reads regular files, caps bytes, and rejects symlinks & directories", () => {
    const dir = makeTmp("rp-t31-nofollow-");
    const file = path.join(dir, "sample.txt");
    const link = path.join(dir, "link.txt");
    fs.writeFileSync(file, "hello-world");
    fs.symlinkSync(file, link);

    const opened = openRegularNoFollow(file);
    expect(opened).not.toBeNull();
    try {
      expect(opened!.st.isFile()).toBe(true);
    } finally {
      if (opened) fs.closeSync(opened.fd);
    }

    expect(readRegularFileNoFollow(file, 1024)?.toString("utf8")).toBe("hello-world");
    expect(readRegularFileNoFollow(file, 5)).toBeNull(); // exceeds maxBytes
    expect(openRegularNoFollow(link)).toBeNull();
    expect(openRegularNoFollow(dir)).toBeNull();
    expect(openRegularNoFollow(path.join(dir, "missing.txt"))).toBeNull();
    expect(openRegularNoFollow(`${file}\0evil`)).toBeNull();
  });

  it("sanitizeChildEnv strips all scrubbed secrets while allowing explicit extra overrides", () => {
    expect(SCRUBBED_CHILD_ENV_KEYS).toContain("TUNNEL_TOKEN");
    expect(SCRUBBED_CHILD_ENV_KEYS).toContain("RP_SERVE_TUNNEL_TOKEN");
    expect(SCRUBBED_CHILD_ENV_KEYS).toContain("ANTIGRAVITY_CSRF_TOKEN");
    expect(SCRUBBED_CHILD_ENV_KEYS).toContain("ENGRAM_HTTP_TOKEN");

    const cleaned = sanitizeChildEnv(
      {
        PATH: "/usr/bin",
        TUNNEL_TOKEN: "secret-1",
        RP_SERVE_TUNNEL_TOKEN: "secret-2",
        ANTIGRAVITY_CSRF_TOKEN: "secret-3",
        ENGRAM_HTTP_TOKEN: "secret-4",
      },
      { TUNNEL_TOKEN: "explicit-token", REMOVE_ME: undefined },
    );
    expect(cleaned.PATH).toBe("/usr/bin");
    expect(cleaned.TUNNEL_TOKEN).toBe("explicit-token");
    expect(cleaned.RP_SERVE_TUNNEL_TOKEN).toBeUndefined();
    expect(cleaned.ANTIGRAVITY_CSRF_TOKEN).toBeUndefined();
    expect(cleaned.ENGRAM_HTTP_TOKEN).toBeUndefined();
  });
});

describe("T3.1 Foundation — S2: standalone e2e-vector.json & contract parity bounds", () => {
  it("ships frozen test/fixtures/e2e-vector.json for standalone CI", () => {
    const localVec = path.resolve(import.meta.dirname, "fixtures/e2e-vector.json");
    expect(fs.existsSync(localVec)).toBe(true);
    const parsed = JSON.parse(fs.readFileSync(localVec, "utf8")) as { plaintext: string; sealed: { s: number } };
    expect(parsed.sealed.s).toBe(1);
    expect(parsed.plaintext).toContain("RemotePi");
  });

  it("enforces all S2 contract bounds non-vacuously (valid baseline passes, single over-bound mutation fails)", () => {
    const pub = "A".repeat(90);

    // 1. agent.devices.update <= 64
    const devices64 = Array.from({ length: 64 }, (_, i) => ({ deviceId: `d${i}`, pubkey: pub, caps: ["enc1"] }));
    expect(validators["agent.devices.update"]!({ devices: devices64 })).toEqual([]);
    const devices65 = [...devices64, { deviceId: "d64", pubkey: pub, caps: ["enc1"] }];
    expect(validators["agent.devices.update"]!({ devices: devices65 }).join(" ")).toContain("devices");

    // 2. agent.hello: lastError <= 140, caps <= 16 & cap <= 32
    const validHello = {
      agentId: "m1:s1",
      instance: "inst-1",
      epoch: "e1",
      pi: { version: "1.2.0", mode: "tui" },
      plugin: { version: "0.12.1", features: [] },
      session: { id: "s1", file: "/tmp/s1.jsonl" },
      host: { hostname: "devbox", user: "dev", pid: 4242, os: "linux" },
      status: "idle",
      lastError: "x".repeat(140),
      caps: Array.from({ length: 16 }, (_, i) => `cap-${i}`),
    };
    expect(validators["agent.hello"]!(validHello)).toEqual([]);
    expect(validators["agent.hello"]!({ ...validHello, lastError: "x".repeat(141) }).join(" ")).toContain("lastError");
    expect(
      validators["agent.hello"]!({ ...validHello, caps: Array.from({ length: 17 }, (_, i) => `cap-${i}`) }).join(" "),
    ).toContain("caps");
    expect(validators["agent.hello"]!({ ...validHello, caps: ["c".repeat(33)] }).join(" ")).toContain("caps");

    // 3. prompt.open.agentId <= 256
    const validPrompt = {
      promptId: "P1",
      agentId: `m1:${"a".repeat(250)}`,
      kind: "confirm",
      category: "permission",
      title: "Run?",
    };
    expect(validators["prompt.open"]!(validPrompt)).toEqual([]);
    expect(validators["prompt.open"]!({ ...validPrompt, agentId: `m1:${"a".repeat(260)}` }).join(" ")).toContain("agentId");

    // 4. validateEnvelope length bounds (t <= 64, id <= 128, re <= 128)
    expect(validateEnvelope({ v: 1, t: "ack", id: "i".repeat(128), re: "r".repeat(128), d: {} })).toEqual([]);
    expect(validateEnvelope({ v: 1, t: "x".repeat(65), d: {} }).join(" ")).toContain("envelope.t");
    expect(validateEnvelope({ v: 1, t: "ack", id: "i".repeat(129), d: {} }).join(" ")).toContain("envelope.id");
    expect(validateEnvelope({ v: 1, t: "ack", re: "r".repeat(129), d: {} }).join(" ")).toContain("envelope.re");

    // 5. agent.control: conversationIds <= 50
    const validControl = { reqId: "r1", deviceId: "d1", action: "compact_conversations", conversationIds: Array.from({ length: 50 }, (_, i) => `c${i}`) };
    expect(validators["agent.control"]!(validControl)).toEqual([]);
    expect(
      validators["agent.control"]!({ ...validControl, conversationIds: Array.from({ length: 51 }, (_, i) => `c${i}`) }).join(" "),
    ).toContain("conversationIds");

    // 6. agent.control.result: agy.availableEfforts <= 8
    const validCtrlRes = {
      reqId: "r1",
      ok: true,
      action: "get_state",
      agy: { available: true, availableEfforts: ["none", "low", "medium", "high", "xhigh", "max"] },
    };
    expect(validators["agent.control.result"]!(validCtrlRes)).toEqual([]);
    expect(
      validators["agent.control.result"]!({
        ...validCtrlRes,
        agy: { available: true, availableEfforts: Array.from({ length: 9 }, () => "low") },
      }).join(" "),
    ).toContain("agy");

    // 7. host.spawn: addDirs <= 16
    const validSpawn = { machineId: "m1", cwd: "/repo", addDirs: Array.from({ length: 16 }, (_, i) => `/d${i}`) };
    expect(validators["host.spawn"]!(validSpawn)).toEqual([]);
    expect(
      validators["host.spawn"]!({ ...validSpawn, addDirs: Array.from({ length: 17 }, (_, i) => `/d${i}`) }).join(" "),
    ).toContain("addDirs");

    // 8. host.dirs: workspaces <= 64
    const validDirs = { path: "/repo", dirs: [], workspaces: Array.from({ length: 64 }, (_, i) => ({ name: `w${i}`, path: `/w${i}` })) };
    expect(validators["host.dirs"]!(validDirs)).toEqual([]);
    expect(
      validators["host.dirs"]!({
        ...validDirs,
        workspaces: Array.from({ length: 65 }, (_, i) => ({ name: `w${i}`, path: `/w${i}` })),
      }).join(" "),
    ).toContain("workspaces");

    // 9. host.gentle_sessions.result: sessions <= 200
    const mkSess = (i: number) => ({ id: `s${i}`, title: `t${i}`, cwd: "/repo", alive: true, state: "idle" });
    const validGsRes = { available: true, ok: true, action: "list", sessions: Array.from({ length: 200 }, (_, i) => mkSess(i)) };
    expect(validators["host.gentle_sessions.result"]!(validGsRes)).toEqual([]);
    expect(
      validators["host.gentle_sessions.result"]!({
        ...validGsRes,
        sessions: Array.from({ length: 201 }, (_, i) => mkSess(i)),
      }).join(" "),
    ).toContain("sessions");

    // 10. host.gentle_bots & host.gentle_bots.result: days <= 7 (valid integer weekdays 0..6)
    const validBotsReq = { machineId: "m1", action: "set_daily", botId: "b1", days: [0, 1, 2, 3, 4, 5, 6] };
    expect(validators["host.gentle_bots"]!(validBotsReq)).toEqual([]);
    expect(validators["host.gentle_bots"]!({ ...validBotsReq, days: [0, 1, 2, 3, 4, 5, 6, 0] }).join(" ")).toContain("days");

    const validBotsRes = {
      available: true,
      ok: true,
      action: "get_daily",
      daily: { enabled: true, days: [0, 1, 2, 3, 4, 5, 6] },
    };
    expect(validators["host.gentle_bots.result"]!(validBotsRes)).toEqual([]);
    expect(
      validators["host.gentle_bots.result"]!({
        ...validBotsRes,
        daily: { enabled: true, days: [0, 1, 2, 3, 4, 5, 6, 0] },
      }).join(" "),
    ).toContain("daily");

    // 11. host.term.input: keys <= 16 (top-level paneId)
    const validTerm = { machineId: "m1", paneId: "p1", keys: Array.from({ length: 16 }, () => "Enter") };
    expect(validators["host.term.input"]!(validTerm)).toEqual([]);
    expect(
      validators["host.term.input"]!({ ...validTerm, keys: Array.from({ length: 17 }, () => "Enter") }).join(" "),
    ).toContain("keys");
  });
});
