import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../src/extension/config.ts";
import { LIMITS } from "../src/extension/forwarder.ts";
import { AgyAcpBackend, AgyAcpClient, AgyAcpSession } from "../src/host/backends/agy-acp.ts";
import { resolveAgyTranscriptPath } from "../src/host/bridge/agy-paths.ts";
import {
  AGY_SERVER_MAX_RESPONSE_BYTES,
  AgyServerClient,
  createAgyServerClientFromEnv,
} from "../src/host/bridge/agy-server-client.ts";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writeMockAcpServer(dir: string, opts?: { delayInitMs?: number; failSetModel?: boolean; failSetMode?: boolean; crashOnPrompt?: boolean; delayPromptMs?: number }): string {
  const scriptPath = path.join(dir, "mock-agy-acp-t32.mjs");
  const cfg = JSON.stringify(opts ?? {});
  fs.writeFileSync(
    scriptPath,
    `
import readline from "node:readline";
const cfg = ${cfg};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && msg.method === undefined) return;
  if (msg.method === "initialize") {
    if (cfg.delayInitMs) await new Promise((r) => setTimeout(r, cfg.delayInitMs));
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "22222222-2222-2222-2222-222222222222" } });
    return;
  }
  if (msg.method === "session/load") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId } });
    return;
  }
  if (msg.method === "session/set_model") {
    if (cfg.failSetModel) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "secret internal model error /etc/shadow" } });
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
    return;
  }
  if (msg.method === "session/set_mode") {
    if (cfg.failSetMode) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "mode unsupported" } });
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
    return;
  }
  if (msg.method === "session/prompt") {
    const text = msg.params.prompt?.[0]?.text || "";
    if (cfg.crashOnPrompt) {
      process.stderr.write("PREFIX_NOISE " + "X".repeat(300) + " TAIL_CRASH_MARKER\\n");
      process.exit(2);
    }
    if (cfg.delayPromptMs) {
      await new Promise((r) => setTimeout(r, cfg.delayPromptMs));
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "bash", kind: "execute", rawInput: { cmd: "ls" } },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", title: "bash", kind: "execute", status: "completed", rawOutput: "ok" },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Reply: " + text } },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }
  if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unknown method" } });
  }
});
`,
  );
  return scriptPath;
}

describe("Forja T3.2 — S4: AgyServerClient hardening", () => {
  it("refuses HTTP 3xx redirects (redirect: error) without forwarding CSRF token", async () => {
    let targetHit = false;
    const targetSrv = http.createServer((_req, res) => {
      targetHit = true;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ conversations: [] }));
    });
    await new Promise<void>((r) => targetSrv.listen(0, "127.0.0.1", r));
    const targetPort = (targetSrv.address() as { port: number }).port;

    const redirectSrv = http.createServer((_req, res) => {
      res.writeHead(302, { Location: `http://127.0.0.1:${targetPort}/steal` });
      res.end();
    });
    await new Promise<void>((r) => redirectSrv.listen(0, "127.0.0.1", r));
    const redirectPort = (redirectSrv.address() as { port: number }).port;

    try {
      const client = new AgyServerClient({
        address: `127.0.0.1:${redirectPort}`,
        csrfToken: "super-secret-csrf",
      });
      await expect(client.listConversations()).rejects.toThrow();
      expect(targetHit).toBe(false);
    } finally {
      await new Promise<void>((r) => redirectSrv.close(() => r()));
      await new Promise<void>((r) => targetSrv.close(() => r()));
    }
  });

  it("rejects invalid csrfToken header characters (DEL, non-ASCII, control, trailing CRLF) in constructor and fromEnv", () => {
    const badTokens = ["", "   ", "tok\x7fbad", "tok\u00e9bad", "tok\x00bad", "tok\r\n", "bad\ntok"];
    for (const bad of badTokens) {
      expect(() => new AgyServerClient({ address: "127.0.0.1:41234", csrfToken: bad })).toThrow();
      expect(
        createAgyServerClientFromEnv({
          ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:41234",
          ANTIGRAVITY_CSRF_TOKEN: bad,
        }),
      ).toBeNull();
    }
    expect(
      createAgyServerClientFromEnv({
        ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:41234",
        ANTIGRAVITY_CSRF_TOKEN: "valid-token_123\tpart",
      }),
    ).toBeInstanceOf(AgyServerClient);
  });

  it("clamps/validates positive finite timeoutMs and maxResponseBytes", () => {
    const cBad = new AgyServerClient({
      address: "127.0.0.1:41234",
      csrfToken: "tok",
      timeoutMs: Number.NaN,
      maxResponseBytes: -50,
    }) as any;
    expect(Number.isFinite(cBad.timeoutMs)).toBe(true);
    expect(cBad.timeoutMs).toBeGreaterThan(0);
    expect(cBad.maxResponseBytes).toBe(AGY_SERVER_MAX_RESPONSE_BYTES);

    const cInf = new AgyServerClient({
      address: "127.0.0.1:41234",
      csrfToken: "tok",
      timeoutMs: Number.POSITIVE_INFINITY,
      maxResponseBytes: AGY_SERVER_MAX_RESPONSE_BYTES * 10,
    }) as any;
    expect(Number.isFinite(cInf.timeoutMs)).toBe(true);
    expect(cInf.timeoutMs).toBeGreaterThan(0);
    expect(cInf.maxResponseBytes).toBeLessThanOrEqual(AGY_SERVER_MAX_RESPONSE_BYTES);

    const cZero = new AgyServerClient({
      address: "127.0.0.1:41234",
      csrfToken: "tok",
      timeoutMs: 0,
      maxResponseBytes: 0,
    }) as any;
    expect(cZero.timeoutMs).toBeGreaterThan(0);
    expect(cZero.maxResponseBytes).toBe(AGY_SERVER_MAX_RESPONSE_BYTES);
  });

  it("handles empty HTTP 200 bodies and null/primitive/array JSON responses safely", async () => {
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.url?.endsWith("/DeleteConversation")) {
        res.end("");
      } else if (req.url?.endsWith("/ListConversations")) {
        res.end("null");
      } else if (req.url?.endsWith("/CreateConversation")) {
        res.end("42");
      } else if (req.url?.endsWith("/GetConversation")) {
        res.end('"primitive"');
      } else if (req.url?.endsWith("/UpdateConversation")) {
        res.end("[]");
      } else {
        res.end("{}");
      }
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    try {
      const client = new AgyServerClient({ address: `127.0.0.1:${port}`, csrfToken: "tok" });
      await expect(client.deleteConversation("c1")).resolves.toBeUndefined();
      await expect(client.listConversations()).resolves.toEqual({ conversations: [] });
      await expect(client.createConversation({ title: "x" })).resolves.toBeNull();
      await expect(client.getConversation("c1")).resolves.toBeNull();
      await expect(client.updateConversation("c1", { title: "y" })).resolves.toBeNull();
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it("preserves the first 200 chars of non-2xx error bodies exceeding 4 KiB", async () => {
    const prefix = "ERR_PREFIX_IMPORTANT_DETAIL: ";
    const bigErr = prefix + "E".repeat(8192);
    const srv = http.createServer((req, res) => {
      if (req.url?.endsWith("/ListConversations")) {
        // Explicit Content-Length > 4 KiB
        res.writeHead(500, {
          "Content-Type": "text/plain",
          "Content-Length": String(Buffer.byteLength(bigErr, "utf8")),
        });
        res.end(bigErr);
      } else {
        // Chunked > 4 KiB without Content-Length
        res.writeHead(502, { "Content-Type": "text/plain" });
        res.write(prefix + "C".repeat(3000));
        res.end("D".repeat(5000));
      }
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    try {
      const client = new AgyServerClient({ address: `127.0.0.1:${port}`, csrfToken: "tok" });
      await expect(client.listConversations()).rejects.toThrow(/HTTP 500.*ERR_PREFIX_IMPORTANT_DETAIL/);
      await expect(client.getConversation("c1")).rejects.toThrow(/HTTP 502.*ERR_PREFIX_IMPORTANT_DETAIL/);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});

describe("Forja T3.2 — S5: AgyAcpClient hardening", () => {
  it("writeFrame returns false and request() fast-rejects clearing pending map & timer when stdin is destroyed", async () => {
    const tmp = makeTmp("rp-t32-stdin-");
    const script = writeMockAcpServer(tmp);
    const client = new AgyAcpClient({
      command: process.execPath,
      prefixArgs: [script],
      cwd: tmp,
    });
    try {
      client.start();
      await client.initialize();
      const child = (client as any).child;
      child.stdin.destroy();
      const t0 = Date.now();
      await expect(client.request("session/list", {}, 10_000)).rejects.toThrow(/not running|not writable/i);
      expect(Date.now() - t0).toBeLessThan(1_000);
      expect(((client as any).pending as Map<number, unknown>).size).toBe(0);
    } finally {
      client.stop();
    }
  });

  it("onStdout splits lines before UTF-8 byte cap, rejects oversized multi-byte line, breaks on closed, and clears stdoutBuf", () => {
    const updates: unknown[] = [];
    let clientRef!: AgyAcpClient;
    clientRef = new AgyAcpClient({
      command: process.execPath,
      cwd: os.tmpdir(),
      onUpdate: (p) => {
        updates.push(p.update);
        if ((p.update as any)?.stopNow) {
          clientRef.stop();
        }
      },
    });

    // Two lines in one chunk whose combined UTF-8 length > 4 MiB, each < 4 MiB -> both processed!
    const pad = "a".repeat(2_200_000);
    const l1 = JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "custom", v: 1, pad } } });
    const l2 = JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "custom", v: 2, pad } } });
    (clientRef as any).onStdout(`${l1}\n${l2}\n`);
    expect(updates).toHaveLength(2);

    // Mid-chunk close stops processing subsequent lines and clears stdoutBuf
    const l3 = JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { stopNow: true } } });
    const l4 = JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { afterStop: true } } });
    (clientRef as any).onStdout(`${l3}\n${l4}\npartial_trailing`);
    expect(updates).toHaveLength(3);
    expect((clientRef as any).stdoutBuf).toBe("");

    // Single multi-byte line > 4 MiB UTF-8 bytes (< 4M UTF-16 code units!) closes client
    const multiByteClient = new AgyAcpClient({ command: process.execPath, cwd: os.tmpdir() });
    let exited = false;
    (multiByteClient as any).opts.onExit = () => {
      exited = true;
    };
    // "€" is 1 UTF-16 code unit but 3 UTF-8 bytes -> 1.5M chars = 1.5M .length, 4.5 MiB UTF-8 > 4 MiB
    const hugeUtf8Line = `{"x":"${"€".repeat(1_500_000)}"}`;
    expect(hugeUtf8Line.length).toBeLessThan(4 * 1024 * 1024);
    expect(Buffer.byteLength(hugeUtf8Line, "utf8")).toBeGreaterThan(4 * 1024 * 1024);
    (multiByteClient as any).onStdout(`${hugeUtf8Line}\n`);
    expect(exited).toBe(true);
    expect((multiByteClient as any).stdoutBuf).toBe("");
  });

  it("enforces strict JSON-RPC id checks for responses and server requests", async () => {
    const permCalls: unknown[] = [];
    const client = new AgyAcpClient({
      command: process.execPath,
      cwd: os.tmpdir(),
      onPermissionRequest: async (p) => {
        permCalls.push(p);
        return { outcome: "cancelled" };
      },
    });
    const pending = (client as any).pending as Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>;
    let resolvedWith: unknown = undefined;
    const timer = setTimeout(() => {}, 10_000);
    pending.set(1, { resolve: (v) => (resolvedWith = v), reject: () => {}, timer });

    try {
      // Boolean true, array [1], padded " 1 " must NOT coerce to id 1
      (client as any).handleLine(JSON.stringify({ jsonrpc: "2.0", id: true, result: "bad-bool" }));
      (client as any).handleLine(JSON.stringify({ jsonrpc: "2.0", id: [1], result: "bad-arr" }));
      (client as any).handleLine(JSON.stringify({ jsonrpc: "2.0", id: " 1 ", result: "bad-space" }));
      expect(resolvedWith).toBeUndefined();
      expect(pending.has(1)).toBe(true);

      // Exact digit string "1" matches id 1
      (client as any).handleLine(JSON.stringify({ jsonrpc: "2.0", id: "1", result: "good-str" }));
      expect(resolvedWith).toBe("good-str");
      expect(pending.has(1)).toBe(false);

      // Server request with null/object id must be ignored
      (client as any).handleLine(JSON.stringify({ jsonrpc: "2.0", id: null, method: "session/request_permission", params: {} }));
      (client as any).handleLine(JSON.stringify({ jsonrpc: "2.0", id: { k: 1 }, method: "session/request_permission", params: {} }));
      await new Promise((r) => setTimeout(r, 20));
      expect(permCalls).toHaveLength(0);

      // Server request with string id is accepted
      (client as any).handleLine(JSON.stringify({ jsonrpc: "2.0", id: "srv-1", method: "session/request_permission", params: {} }));
      await new Promise((r) => setTimeout(r, 20));
      expect(permCalls).toHaveLength(1);
    } finally {
      clearTimeout(timer);
      client.stop();
    }
  });

  it("includes trimmed last 240 chars of stderrBuf in handleProcessClosed error reason", async () => {
    const tmp = makeTmp("rp-t32-stderr-");
    const script = writeMockAcpServer(tmp, { crashOnPrompt: true });
    const client = new AgyAcpClient({
      command: process.execPath,
      prefixArgs: [script],
      cwd: tmp,
    });
    try {
      client.start();
      await client.initialize();
      const sess = await client.newSession(tmp);
      let errMessage = "";
      try {
        await client.prompt(sess.sessionId, "boom");
      } catch (e) {
        errMessage = (e as Error).message;
      }
      expect(errMessage).toContain("TAIL_CRASH_MARKER");
      expect(errMessage).not.toContain("PREFIX_NOISE");
    } finally {
      client.stop();
    }
  });
});

describe("Forja T3.2 — S5: AgyAcpSession & AgyAcpBackend hardening", () => {
  it("wires onFatal on Connection to stop the session and kill the child process", async () => {
    const tmp = makeTmp("rp-t32-fatal-");
    const script = writeMockAcpServer(tmp);
    let capturedOnFatal: ((code: number, reason: string) => void) | undefined;
    let endedCount = 0;

    const session = new AgyAcpSession({
      spawnId: "sp-fatal",
      cwd: tmp,
      name: "Fatal Test",
      relayUrl: "https://relay.example.com",
      machineId: "M1",
      token: "T1",
      cfg: DEFAULT_CONFIG,
      command: process.execPath,
      prefixArgs: [script],
      sealer: null,
      onEnded: () => {
        endedCount++;
      },
      connectionFactory: (o) => {
        capturedOnFatal = o.onFatal;
        return {
          connected: true,
          transportName: "ws",
          start() {},
          stop() {},
          send() {},
          sendDirect: () => true,
          whenConnected: async () => true,
        } as any;
      },
    });

    try {
      await session.start();
      expect(typeof capturedOnFatal).toBe("function");
      capturedOnFatal?.(4001, "invalid_token");
      expect(endedCount).toBe(1);
      expect((session as any).client.running).toBe(false);
    } finally {
      session.stop();
    }
  });

  it("serializes user.message delivery, handles resolveAttachments errors, deduplicates clientMsgId, and rechecks disposed after await", async () => {
    const tmp = makeTmp("rp-t32-delivery-");
    const script = writeMockAcpServer(tmp, { delayPromptMs: 120 });
    const acks: any[] = [];
    let capturedOnMessage: ((env: any) => void) | undefined;

    let releaseSlowBlob!: () => void;
    const slowBlobGate = new Promise<void>((r) => (releaseSlowBlob = r));
    let releaseDisposedBlob!: () => void;
    const disposedBlobGate = new Promise<void>((r) => (releaseDisposedBlob = r));
    let slowBlobStarted!: () => void;
    const slowBlobStartedPromise = new Promise<void>((r) => (slowBlobStarted = r));
    let disposedBlobStarted!: () => void;
    const disposedBlobStartedPromise = new Promise<void>((r) => (disposedBlobStarted = r));

    const blobSrv = http.createServer(async (req, res) => {
      if (req.url?.includes("slow-blob")) {
        slowBlobStarted();
        await slowBlobGate;
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("hello attachment");
        return;
      }
      if (req.url?.includes("slow-dispose")) {
        disposedBlobStarted();
        await disposedBlobGate;
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("late");
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => blobSrv.listen(0, "127.0.0.1", r));
    const blobPort = (blobSrv.address() as { port: number }).port;
    const relayUrl = `http://127.0.0.1:${blobPort}`;

    const session = new AgyAcpSession({
      spawnId: "sp-deliv",
      cwd: tmp,
      name: "Delivery Test",
      relayUrl,
      machineId: "M1",
      token: "T1",
      cfg: { ...DEFAULT_CONFIG, inboxDir: path.join(tmp, "inbox") },
      command: process.execPath,
      prefixArgs: [script],
      sealer: null,
      connectionFactory: (o) => {
        capturedOnMessage = o.onMessage;
        return {
          connected: true,
          transportName: "ws",
          start() {},
          stop() {},
          send(t: string, d: any) {
            if (t === "user.message.ack") acks.push(d);
          },
          sendDirect: () => true,
          whenConnected: async () => true,
        } as any;
      },
    });

    try {
      await session.start();

      // 1. Attachment resolution throws synchronously/asynchronously -> rejected / interactive_unavailable (not unhandled rejection)
      capturedOnMessage?.({
        v: 1,
        t: "user.message",
        ts: Date.now(),
        d: {
          clientMsgId: "m-att-fail",
          text: "check file",
          attachments: [null as any],
        },
      });
      await vi.waitFor(() => expect(acks.some((a) => a.clientMsgId === "m-att-fail")).toBe(true), { timeout: 2_000 });
      expect(acks.find((a) => a.clientMsgId === "m-att-fail")).toMatchObject({
        disposition: "rejected",
        error: "interactive_unavailable",
      });

      // 2. Concurrent messages while slow attachment resolves:
      //    - m-slow starts resolving
      //    - duplicate m-slow arrives -> must deduplicate cleanly (typed, null), NOT launch second prompt
      //    - distinct m-second arrives -> must be rejected with agent_blocked
      capturedOnMessage?.({
        v: 1,
        t: "user.message",
        ts: Date.now(),
        d: {
          clientMsgId: "m-slow",
          text: "first",
          attachments: [{ blobId: "slow-blob", name: "b.txt", mime: "text/plain", size: 16 }],
        },
      });
      await slowBlobStartedPromise;
      capturedOnMessage?.({
        v: 1,
        t: "user.message",
        ts: Date.now(),
        d: { clientMsgId: "m-slow", text: "first" },
      });
      capturedOnMessage?.({
        v: 1,
        t: "user.message",
        ts: Date.now(),
        d: { clientMsgId: "m-second", text: "second" },
      });

      releaseSlowBlob();
      await vi.waitFor(() => expect(acks.filter((a) => a.clientMsgId === "m-slow")).toHaveLength(2), { timeout: 2_000 });
      await vi.waitFor(() => expect(acks.some((a) => a.clientMsgId === "m-second")).toBe(true), { timeout: 2_000 });

      for (const a of acks.filter((x) => x.clientMsgId === "m-slow")) {
        expect(a).toMatchObject({ disposition: "typed", error: null });
      }
      expect(acks.find((a) => a.clientMsgId === "m-second")).toMatchObject({
        disposition: "rejected",
        error: "agent_blocked",
      });
    } finally {
      session.stop();
    }

    // 3. Disposing while resolveAttachments is awaiting must NOT invoke client.prompt()
    const acks2: any[] = [];
    let capturedOnMessage2: ((env: any) => void) | undefined;
    const session2 = new AgyAcpSession({
      spawnId: "sp-deliv-2",
      cwd: tmp,
      name: "Dispose During Attach",
      relayUrl,
      machineId: "M1",
      token: "T1",
      cfg: { ...DEFAULT_CONFIG, inboxDir: path.join(tmp, "inbox2") },
      command: process.execPath,
      prefixArgs: [script],
      sealer: null,
      connectionFactory: (o) => {
        capturedOnMessage2 = o.onMessage;
        return {
          connected: true,
          transportName: "ws",
          start() {},
          stop() {},
          send(t: string, d: any) {
            if (t === "user.message.ack") acks2.push(d);
          },
          sendDirect: () => true,
          whenConnected: async () => true,
        } as any;
      },
    });
    try {
      await session2.start();
      const promptSpy = vi.spyOn((session2 as any).client, "prompt");
      capturedOnMessage2?.({
        v: 1,
        t: "user.message",
        ts: Date.now(),
        d: {
          clientMsgId: "m-disposed",
          text: "late",
          attachments: [{ blobId: "slow-dispose", name: "c.txt", mime: "text/plain", size: 4 }],
        },
      });
      await disposedBlobStartedPromise;
      session2.stop();
      releaseDisposedBlob();
      await new Promise((r) => setTimeout(r, 50));
      expect(promptSpy).not.toHaveBeenCalled();
    } finally {
      session2.stop();
      await new Promise<void>((r) => blobSrv.close(() => r()));
    }
  });

  it("resumes ACP session with historyBefore even when snapshotEntries is empty", async () => {
    const tmp = makeTmp("rp-t32-resume-");
    const homeDir = path.join(tmp, "home");
    const convId = "33333333-3333-3333-3333-333333333333";
    const tPath = resolveAgyTranscriptPath(convId, homeDir);
    fs.mkdirSync(path.dirname(tPath), { recursive: true });
    const content =
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-12-28T10:00:00Z",
        content: "<USER_REQUEST>\nEarlier resumed turn\n</USER_REQUEST>",
      }) + "\n";
    fs.writeFileSync(tPath, content, "utf8");
    const expectedOffset = Buffer.byteLength(content, "utf8");

    const script = writeMockAcpServer(tmp);
    const sent: Array<{ t: string; d: any }> = [];
    let capturedOnWelcome: ((w: any) => void) | undefined;

    const session = new AgyAcpSession({
      spawnId: "sp-resume",
      cwd: tmp,
      name: "Resumed ACP",
      relayUrl: "https://relay.example.com",
      machineId: "M1",
      token: "T1",
      cfg: DEFAULT_CONFIG,
      homeDir,
      agyOptions: { resumeConversationId: convId },
      command: process.execPath,
      prefixArgs: [script],
      sealer: null,
      connectionFactory: (o) => {
        capturedOnWelcome = o.onWelcome;
        return {
          connected: true,
          transportName: "ws",
          start() {},
          stop() {},
          send(t: string, d: any) {
            sent.push({ t, d });
          },
          sendDirect(t: string, d: any) {
            sent.push({ t, d });
            return true;
          },
          whenConnected: async () => true,
        } as any;
      },
    });

    try {
      await session.start();
      capturedOnWelcome?.({ devices: [] });
      const snap = sent.find((f) => f.t === "agent.snapshot")?.d;
      expect(snap).toBeDefined();
      expect(snap.entries).toEqual([]);
      expect(snap.truncated).toBe(true);
      expect(snap.historyBefore).toBe(`off:${expectedOffset}`);
    } finally {
      session.stop();
    }
  });

  it("assigns unique monotonic entry IDs under redactContent: true and clears emittedTurnToolCallIds after turn", async () => {
    const tmp = makeTmp("rp-t32-redact-eid-");
    const script = writeMockAcpServer(tmp);
    let capturedOnMessage: ((env: any) => void) | undefined;
    const sent: Array<{ t: string; d: any }> = [];

    const session = new AgyAcpSession({
      spawnId: "sp-redact",
      cwd: tmp,
      name: "Redacted ACP",
      relayUrl: "https://relay.example.com",
      machineId: "M1",
      token: "T1",
      cfg: { ...DEFAULT_CONFIG, redactContent: true },
      command: process.execPath,
      prefixArgs: [script],
      sealer: null,
      connectionFactory: (o) => {
        capturedOnMessage = o.onMessage;
        return {
          connected: true,
          transportName: "ws",
          start() {},
          stop() {},
          send(t: string, d: any) {
            sent.push({ t, d });
          },
          sendDirect: () => true,
          whenConnected: async () => true,
        } as any;
      },
    });

    try {
      await session.start();
      for (let i = 1; i <= 2; i++) {
        const beforeSettled = sent.filter((f) => f.t === "agent.event" && f.d.e.type === "agent_settled").length;
        capturedOnMessage?.({
          v: 1,
          t: "user.message",
          ts: Date.now(),
          d: { clientMsgId: `m-${i}`, text: `turn ${i}` },
        });
        await vi.waitFor(
          () => expect(sent.filter((f) => f.t === "agent.event" && f.d.e.type === "agent_settled").length).toBe(beforeSettled + 1),
          { timeout: 2_000 },
        );
      }

      const entries = (session as any).entries as Array<{ eid: string; kind: string }>;
      const uaEids = entries.filter((e) => e.kind === "user" || e.kind === "assistant").map((e) => e.eid);
      expect(uaEids.length).toBeGreaterThanOrEqual(4);
      expect(new Set(uaEids).size).toBe(uaEids.length);
      expect(((session as any).emittedTurnToolCallIds as Set<string>).size).toBe(0);
    } finally {
      session.stop();
    }
  });

  it("guards onWelcome when disposed and sets needsSnapshot without dropping queue if sendDirect returns false", async () => {
    const tmp = makeTmp("rp-t32-welcome-");
    const script = writeMockAcpServer(tmp);
    let capturedOnWelcome: ((w: any) => void) | undefined;
    let dropCalls = 0;
    const fakeConn: any = {
      connected: true,
      transportName: "ws",
      needsSnapshot: false,
      start() {},
      stop() {},
      send() {},
      sendDirect: () => false,
      dropQueuedEventsUpTo() {
        dropCalls++;
      },
      whenConnected: async () => true,
    };

    const session = new AgyAcpSession({
      spawnId: "sp-welcome",
      cwd: tmp,
      name: "Welcome Test",
      relayUrl: "https://relay.example.com",
      machineId: "M1",
      token: "T1",
      cfg: DEFAULT_CONFIG,
      command: process.execPath,
      prefixArgs: [script],
      sealer: null,
      connectionFactory: (o) => {
        capturedOnWelcome = o.onWelcome;
        return fakeConn;
      },
    });

    try {
      await session.start();
      capturedOnWelcome?.({ devices: [] });
      expect(fakeConn.needsSnapshot).toBe(true);
      expect(dropCalls).toBe(0);

      // After stop(), onWelcome is a no-op
      let sendDirectAfterStop = 0;
      fakeConn.sendDirect = () => {
        sendDirectAfterStop++;
        return true;
      };
      session.stop();
      capturedOnWelcome?.({ devices: [] });
      expect(sendDirectAfterStop).toBe(0);
    } finally {
      session.stop();
    }
  });

  it("truncates oversized permission rawInput and cancels if aborted during whenConnected", async () => {
    const tmp = makeTmp("rp-t32-perm-");
    const script = writeMockAcpServer(tmp);
    let releaseConnect!: (ok: boolean) => void;
    const connectWait = new Promise<boolean>((r) => (releaseConnect = r));
    const openedPrompts: any[] = [];

    const session = new AgyAcpSession({
      spawnId: "sp-perm",
      cwd: tmp,
      name: "Perm Test",
      relayUrl: "https://relay.example.com",
      machineId: "M1",
      token: "T1",
      cfg: DEFAULT_CONFIG,
      command: process.execPath,
      prefixArgs: [script],
      sealer: null,
      connectionFactory: () =>
        ({
          connected: false,
          transportName: "ws",
          start() {},
          stop() {},
          send(t: string, d: any) {
            if (t === "prompt.open") openedPrompts.push(d);
          },
          sendDirect: () => true,
          whenConnected: () => connectWait,
        }) as any,
    });

    try {
      await session.start();

      // 1. Aborted while waiting for whenConnected -> returns cancelled without opening a prompt
      const ac = new AbortController();
      const permPromise = (session as any).handlePermissionRequest(
        {
          toolCall: { title: "bash", rawInput: { cmd: "A".repeat(LIMITS.toolArgsMaxBytes * 3) } },
          options: [{ optionId: "allow", name: "Allow" }],
        },
        ac.signal,
      );
      ac.abort();
      releaseConnect(true);
      await expect(permPromise).resolves.toEqual({ outcome: "cancelled" });
      expect(openedPrompts).toHaveLength(0);

      // 2. When connected, rawInput is truncated to <= LIMITS.toolArgsMaxBytes
      (session as any).conn.connected = true;
      const ac2 = new AbortController();
      const p2 = (session as any).handlePermissionRequest(
        {
          toolCall: { title: "bash", rawInput: { cmd: "B".repeat(LIMITS.toolArgsMaxBytes * 3) } },
          options: [{ optionId: "allow", name: "Allow" }],
        },
        ac2.signal,
      );
      await vi.waitFor(() => expect(openedPrompts).toHaveLength(1), { timeout: 1_000 });
      expect(Buffer.byteLength(openedPrompts[0].message ?? "", "utf8")).toBeLessThanOrEqual(LIMITS.toolArgsMaxBytes + 64);
      ac2.abort();
      await expect(p2).resolves.toEqual({ outcome: "cancelled" });
    } finally {
      session.stop();
    }
  });

  it("rejects symlinked ancestor dirs in resolveConfinedBrainTranscriptPath and symlinks in isLineBoundaryOffset", async () => {
    if (process.platform === "win32") return;
    const tmp = makeTmp("rp-t32-symlink-");
    const homeDir = path.join(tmp, "home");
    const outsideDir = path.join(tmp, "outside");
    const convId = "44444444-4444-4444-4444-444444444444";
    fs.mkdirSync(path.join(outsideDir, convId, ".system_generated", "logs"), { recursive: true });
    const outsideTranscript = path.join(outsideDir, convId, ".system_generated", "logs", "transcript.jsonl");
    fs.writeFileSync(outsideTranscript, '{"type":"USER_INPUT"}\n', "utf8");

    // Symlink ~/.gemini/antigravity-cli/brain -> outsideDir
    fs.mkdirSync(path.join(homeDir, ".gemini", "antigravity-cli"), { recursive: true });
    fs.symlinkSync(outsideDir, path.join(homeDir, ".gemini", "antigravity-cli", "brain"));

    const session = new AgyAcpSession({
      spawnId: "sp-sym",
      cwd: tmp,
      name: "Symlink Test",
      relayUrl: "https://relay.example.com",
      machineId: "M1",
      token: "T1",
      cfg: DEFAULT_CONFIG,
      homeDir,
      sealer: null,
      connectionFactory: () =>
        ({
          connected: true,
          transportName: "ws",
          start() {},
          stop() {},
          send() {},
          sendDirect: () => true,
          whenConnected: async () => true,
        }) as any,
    });
    try {
      (session as any).sessionId = convId;
      expect((session as any).resolveConfinedBrainTranscriptPath()).toBeNull();

      // Also verify isLineBoundaryOffset rejects symlinked target file
      const symlinkFile = path.join(tmp, "link.jsonl");
      fs.symlinkSync(outsideTranscript, symlinkFile);
      expect((session as any).isLineBoundaryOffset(symlinkFile, Buffer.byteLength('{"type":"USER_INPUT"}\n', "utf8"))).toBe(
        false,
      );
      expect(
        (session as any).isLineBoundaryOffset(outsideTranscript, Buffer.byteLength('{"type":"USER_INPUT"}\n', "utf8")),
      ).toBe(true);
    } finally {
      session.stop();
    }
  });

  it("rolls back activeModelId/activeMode on failed start() RPCs, redacts control errors, and reports serverAvailable", async () => {
    const tmp = makeTmp("rp-t32-ctrl-");
    const script = writeMockAcpServer(tmp, { failSetModel: true, failSetMode: true });
    const controlResults: any[] = [];
    let capturedOnMessage: ((env: any) => void) | undefined;

    const prevAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
    const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
    const prevPath = process.env.PATH;

    // Spin up a failing AGY server to test non-throwing rename_session error redaction
    const failServer = http.createServer((_req, res) => {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("rename leaked /etc/secret-rename-token");
    });
    await new Promise<void>((resolve) => failServer.listen(0, "127.0.0.1", resolve));
    const addr = failServer.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    // Fake `agy` binary emitting sensitive stderr to test non-throwing compact_conversations error redaction
    const fakeBinDir = path.join(tmp, "bin");
    fs.mkdirSync(fakeBinDir, { recursive: true });
    if (process.platform !== "win32") {
      const fakeAgy = path.join(fakeBinDir, "agy");
      fs.writeFileSync(fakeAgy, '#!/bin/sh\necho "compact leaked /etc/secret-compact-token" >&2\nexit 1\n');
      fs.chmodSync(fakeAgy, 0o755);
      process.env.PATH = `${fakeBinDir}${path.delimiter}${prevPath ?? ""}`;
    }

    process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${port}`;
    process.env.ANTIGRAVITY_CSRF_TOKEN = "valid-csrf";

    const session = new AgyAcpSession({
      spawnId: "sp-ctrl",
      cwd: tmp,
      name: "Control Test",
      relayUrl: "https://relay.example.com",
      machineId: "M1",
      token: "T1",
      cfg: { ...DEFAULT_CONFIG, redactContent: true },
      homeDir: path.join(tmp, "empty-home"),
      agyOptions: { model: "gemini-neon-high", mode: "plan" },
      command: process.execPath,
      prefixArgs: [script],
      sealer: null,
      connectionFactory: (o) => {
        capturedOnMessage = o.onMessage;
        return {
          connected: true,
          transportName: "ws",
          start() {},
          stop() {},
          send(t: string, d: any) {
            if (t === "agent.control.result") controlResults.push(d);
          },
          sendDirect: () => true,
          whenConnected: async () => true,
        } as any;
      },
    });

    try {
      await session.start();
      // Both setModel and setMode failed -> rolled back to null
      expect((session as any).activeModelId).toBeNull();
      expect((session as any).activeMode).toBeNull();

      const state = (session as any).buildControlState();
      expect(state.serverAvailable).toBe(true);

      // set_model control failure (thrown exception) must NOT leak raw string under redactContent: true
      capturedOnMessage?.({
        v: 1,
        t: "agent.control",
        ts: Date.now(),
        d: { reqId: "r-1", action: "set_model", modelId: "gemini-neon-high" },
      });
      await vi.waitFor(() => expect(controlResults).toHaveLength(1), { timeout: 2_000 });
      expect(controlResults[0].ok).toBe(false);
      expect(controlResults[0].error).toBe("control action failed");
      expect(controlResults[0].error).not.toContain("/etc/shadow");

      // rename_session control failure (non-throwing { ok: false, error }) must also be redacted
      capturedOnMessage?.({
        v: 1,
        t: "agent.control",
        ts: Date.now(),
        d: { reqId: "r-2", action: "rename_session", name: "Safe Name" },
      });
      await vi.waitFor(() => expect(controlResults).toHaveLength(2), { timeout: 2_000 });
      expect(controlResults[1].ok).toBe(false);
      expect(controlResults[1].error).toBe("control action failed");
      expect(controlResults[1].error).not.toContain("/etc/secret-rename-token");

      // compact_conversations control failure (non-throwing { ok: false, error } with CLI stderr) must also be redacted
      capturedOnMessage?.({
        v: 1,
        t: "agent.control",
        ts: Date.now(),
        d: { reqId: "r-3", action: "compact_conversations", conversationIds: ["11111111-1111-1111-1111-111111111111"] },
      });
      await vi.waitFor(() => expect(controlResults).toHaveLength(3), { timeout: 5_000 });
      expect(controlResults[2].ok).toBe(false);
      expect(controlResults[2].error).toBe("control action failed");
      expect(controlResults[2].error).not.toContain("/etc/secret-compact-token");

      // Clearing env flips serverAvailable to false
      delete process.env.ANTIGRAVITY_LS_ADDRESS;
      delete process.env.ANTIGRAVITY_CSRF_TOKEN;
      expect((session as any).buildControlState().serverAvailable).toBe(false);
    } finally {
      await new Promise<void>((resolve) => failServer.close(() => resolve()));
      if (prevAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
      else process.env.ANTIGRAVITY_LS_ADDRESS = prevAddr;
      if (prevCsrf === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
      else process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf;
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      session.stop();
    }
  });

  it("AgyAcpBackend.stopAll() stops in-flight startingSessions cleanly", async () => {
    const tmp = makeTmp("rp-t32-starting-");
    const script = writeMockAcpServer(tmp, { delayInitMs: 2_000 });
    const backend = new AgyAcpBackend({
      run: async () => ({ code: 0, stdout: "1.6.4\n", stderr: "" }),
      platform: process.platform,
      herdrSession: null,
      acpCommand: process.execPath,
      acpPrefixArgs: [script],
      relay: {
        relayUrl: "https://relay.example.com",
        machineId: "M1",
        token: "T1",
        rpCfg: DEFAULT_CONFIG,
        sealer: null,
        connectionFactory: () =>
          ({
            connected: true,
            transportName: "ws",
            start() {},
            stop() {},
            send() {},
            sendDirect: () => true,
            whenConnected: async () => true,
          }) as any,
      },
    });

    const spawnPromise = backend.spawn({
      spawnId: "sp-inflight",
      cwd: tmp,
      name: "Inflight Test",
      launcherCommand: "agy",
    });

    await new Promise((r) => setTimeout(r, 80));
    const t0 = Date.now();
    backend.stopAll();
    await expect(spawnPromise).rejects.toThrow();
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(backend.getActiveSessionCount()).toBe(0);
  });
});
