import http from "node:http";
import { describe, expect, it } from "vitest";
import {
  AgyServerClient,
  createAgyServerClientFromEnv,
  normalizeLoopbackLsAddress,
} from "../src/host/bridge/agy-server-client.ts";

describe("Phase 5: AgyServerClient (ConversationService Connect HTTP+JSON)", () => {
  it("normalizeLoopbackLsAddress accepts only loopback host:port", () => {
    expect(normalizeLoopbackLsAddress("127.0.0.1:41234")).toBe("http://127.0.0.1:41234");
    expect(normalizeLoopbackLsAddress("localhost:8080")).toBe("http://localhost:8080");
    expect(normalizeLoopbackLsAddress("[::1]:9000")).toBe("http://[::1]:9000");

    expect(normalizeLoopbackLsAddress("192.168.0.10:8080")).toBeNull();
    expect(normalizeLoopbackLsAddress("evil.example.com:443")).toBeNull();
    expect(normalizeLoopbackLsAddress("http://127.0.0.1:8080")).toBeNull();
    expect(normalizeLoopbackLsAddress("127.0.0.1:99999")).toBeNull();
    expect(normalizeLoopbackLsAddress("")).toBeNull();
  });

  it("createAgyServerClientFromEnv returns null when env vars are missing or non-loopback", () => {
    expect(createAgyServerClientFromEnv({})).toBeNull();
    expect(
      createAgyServerClientFromEnv({
        ANTIGRAVITY_LS_ADDRESS: "10.0.0.5:8080",
        ANTIGRAVITY_CSRF_TOKEN: "tok",
      }),
    ).toBeNull();
    expect(
      createAgyServerClientFromEnv({
        ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:8080",
        ANTIGRAVITY_CSRF_TOKEN: "bad\ntoken",
      }),
    ).toBeNull();
  });

  it("calls Create/List/Get/Update/DeleteConversation with Connect headers", async () => {
    const calls: Array<{ url: string; csrf: string; connect: string; body: any }> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        calls.push({
          url: req.url || "",
          csrf: String(req.headers["x-antigravity-csrf-token"] || ""),
          connect: String(req.headers["connect-protocol-version"] || ""),
          body,
        });
        res.setHeader("Content-Type", "application/json");
        if (req.url?.endsWith("/CreateConversation")) {
          res.end(JSON.stringify({ conversation: { id: "conv-new", annotations: { title: body.title } } }));
        } else if (req.url?.endsWith("/ListConversations")) {
          res.end(
            JSON.stringify({
              conversations: [{ id: "conv-1", annotations: { title: "Audit" }, state: { runState: "RUN_STATE_IDLE" } }],
            }),
          );
        } else if (req.url?.endsWith("/GetConversation")) {
          res.end(JSON.stringify({ id: body.conversationId, state: { runState: "RUN_STATE_RUNNING" } }));
        } else if (req.url?.endsWith("/UpdateConversation")) {
          res.end(JSON.stringify({ id: body.conversationId, annotations: body.annotations }));
        } else if (req.url?.endsWith("/DeleteConversation")) {
          res.end(JSON.stringify({}));
        } else {
          res.statusCode = 404;
          res.end("{}");
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("unexpected address");
      const client = new AgyServerClient({
        address: `127.0.0.1:${addr.port}`,
        csrfToken: "csrf-secret-123",
      });

      const created = await client.createConversation({ title: "Nightly", model: "flash" });
      expect(created?.id).toBe("conv-new");

      const listed = await client.listConversations({ pageSize: 10 });
      expect(listed.conversations).toHaveLength(1);
      expect(listed.conversations[0]!.annotations?.title).toBe("Audit");

      const fetched = await client.getConversation("conv-1");
      expect(fetched?.state?.runState).toBe("RUN_STATE_RUNNING");

      const updated = await client.updateConversation("conv-1", { title: "Renamed", pinned: true });
      expect(updated?.annotations?.title).toBe("Renamed");

      await client.deleteConversation("conv-1");

      expect(calls).toHaveLength(5);
      for (const c of calls) {
        expect(c.csrf).toBe("csrf-secret-123");
        expect(c.connect).toBe("1");
      }
    } finally {
      server.close();
    }
  });
});
