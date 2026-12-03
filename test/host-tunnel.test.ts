import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handleTunnelHttpRequest } from "../src/host/tunnel.ts";

let server: http.Server;
let port = 0;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url === "/oversized") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("x".repeat(700 * 1024));
      return;
    }
    if (req.url === "/huge") {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(Buffer.alloc(11 * 1024 * 1024, 0x42));
      return;
    }
    if (req.url === "/stream") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(": start\n\n");
      const iv = setInterval(() => {
        if (!res.destroyed && !res.writableEnded) {
          res.write("data: tick\n\n");
        }
      }, 150);
      res.on("close", () => clearInterval(iv));
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      res.writeHead(200, {
        "content-type": "application/json",
        "x-test": "ok",
        "set-cookie": ["a=1; Path=/", "b=2; Path=/"],
      });
      res.end(
        JSON.stringify({
          method: req.method,
          url: req.url,
          host: req.headers.host,
          auth: req.headers.authorization ?? null,
          cookie: req.headers.cookie ?? null,
          body: Buffer.concat(chunks).toString("utf8"),
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("host localhost preview tunnel", () => {
  it("proxies allowlisted loopback devPort requests and strips sensitive headers", async () => {
    const res = await handleTunnelHttpRequest(
      {
        port,
        method: "POST",
        path: "/api/hello?q=1",
        headers: { "content-type": "text/plain", authorization: "Bearer leak", cookie: "session=secret" },
        bodyBase64: Buffer.from("ping", "utf8").toString("base64"),
      },
      { redactContent: false, allowedPorts: () => new Set([port]) },
    );

    expect(res.status).toBe(200);
    expect(res.headers["x-test"]).toBe("ok");
    expect(res.headers["set-cookie"]).toBeUndefined();
    const parsed = JSON.parse(Buffer.from(res.bodyBase64!, "base64").toString("utf8"));
    expect(parsed).toEqual({
      method: "POST",
      url: "/api/hello?q=1",
      host: `localhost:${port}`,
      auth: null,
      cookie: null,
      body: "ping",
    });
  });

  it("enforces redactContent, port allowlist, path validation, and response byte cap", async () => {
    await expect(
      handleTunnelHttpRequest(
        { port, method: "GET", path: "/", headers: {} },
        { redactContent: true, allowedPorts: () => new Set([port]) },
      ),
    ).rejects.toThrow(/redactContent/i);

    await expect(
      handleTunnelHttpRequest(
        { port: port + 1, method: "GET", path: "/", headers: {} },
        { redactContent: false, allowedPorts: () => new Set([port]) },
      ),
    ).rejects.toThrow(/allowlist/i);

    await expect(
      handleTunnelHttpRequest(
        { port, method: "GET", path: "//evil.example/steal", headers: {} },
        { redactContent: false, allowedPorts: () => new Set([port]) },
      ),
    ).rejects.toThrow(/invalid tunnel request path/i);

    const oversized = await handleTunnelHttpRequest(
      { port, method: "GET", path: "/oversized", headers: {} },
      { redactContent: false, allowedPorts: () => new Set([port]) },
    );
    expect(oversized.status).toBe(413);
  });

  it("enforces an overall wall-clock deadline on streaming/SSE responses with HTTP 504", async () => {
    const started = Date.now();
    const res = await handleTunnelHttpRequest(
      { port, method: "GET", path: "/stream", headers: {} },
      { redactContent: false, allowedPorts: () => new Set([port]), timeoutMs: 1_000 },
    );
    const elapsed = Date.now() - started;
    expect(res.status).toBe(504);
    expect(res.error).toMatch(/timed out/i);
    expect(elapsed).toBeLessThan(3_000);
  });

  it("splits >512 KiB responses into 512 KiB chunks up to 10 MiB and rejects >10 MiB with HTTP 413", async () => {
    let emitted: Array<{ streamId: string; seq: number; dataBase64: string; done: boolean }> = [];
    const res = await handleTunnelHttpRequest(
      { port, method: "GET", path: "/oversized", headers: {} },
      {
        redactContent: false,
        allowedPorts: () => new Set([port]),
        onChunks: (chunks) => {
          emitted = chunks;
        },
      },
    );
    expect(res.status).toBe(200);
    expect(res.streamId).toBeTruthy();
    expect(res.bodyBase64).toBeUndefined();
    expect(emitted.length).toBe(2);
    expect(emitted[0]!.done).toBe(false);
    expect(emitted[1]!.done).toBe(true);
    const reassembled = Buffer.concat(emitted.map((c) => Buffer.from(c.dataBase64, "base64")));
    expect(reassembled.length).toBe(700 * 1024);

    let hugeEmitted = 0;
    const hugeRes = await handleTunnelHttpRequest(
      { port, method: "GET", path: "/huge", headers: {} },
      {
        redactContent: false,
        allowedPorts: () => new Set([port]),
        onChunks: (chunks) => {
          hugeEmitted = chunks.length;
        },
      },
    );
    expect(hugeRes.status).toBe(413);
    expect(hugeEmitted).toBe(0);
  });
});
