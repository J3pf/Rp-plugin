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
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json", "x-test": "ok" });
      res.end(
        JSON.stringify({
          method: req.method,
          url: req.url,
          host: req.headers.host,
          auth: req.headers.authorization ?? null,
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
        headers: { "content-type": "text/plain", authorization: "Bearer leak" },
        bodyBase64: Buffer.from("ping", "utf8").toString("base64"),
      },
      { redactContent: false, allowedPorts: () => new Set([port]) },
    );

    expect(res.status).toBe(200);
    expect(res.headers["x-test"]).toBe("ok");
    const parsed = JSON.parse(Buffer.from(res.bodyBase64!, "base64").toString("utf8"));
    expect(parsed).toEqual({
      method: "POST",
      url: "/api/hello?q=1",
      host: `localhost:${port}`,
      auth: null,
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
});
