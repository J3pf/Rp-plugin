import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_HOST_CONFIG, type HostConfig } from "../src/host/config.ts";
import { queryHostMemory, resolveEngramBaseUrl } from "../src/host/memory.ts";

let server: http.Server | null = null;
let tmpDir: string | null = null;

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  }
  if (tmpDir) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = null;
  }
});

function makeTmpCfg(): { cfg: HostConfig; projectDir: string } {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-memory-"));
  const projectDir = path.join(tmpDir, "demo-app");
  fs.mkdirSync(projectDir, { recursive: true });
  return {
    cfg: { ...DEFAULT_HOST_CONFIG, roots: [tmpDir] },
    projectDir,
  };
}

async function startFakeEngram(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<string> {
  server = http.createServer(handler);
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  return `http://127.0.0.1:${addr.port}`;
}

describe("host.memory.query (Engram bridge)", () => {
  it("resolveEngramBaseUrl enforces loopback on http, allows https remote, and rejects credentials/query/hash/non-http", () => {
    expect(resolveEngramBaseUrl({})).toBe("http://127.0.0.1:7437");
    expect(resolveEngramBaseUrl({ ENGRAM_PORT: "8088" })).toBe("http://127.0.0.1:8088");
    expect(resolveEngramBaseUrl({ ENGRAM_URL: "http://127.0.0.1:9999/" })).toBe("http://127.0.0.1:9999");
    expect(resolveEngramBaseUrl({ ENGRAM_URL: "http://localhost:7437/api/" })).toBe("http://localhost:7437/api");
    expect(resolveEngramBaseUrl({ ENGRAM_URL: "http://[::1]:7437/" })).toBe("http://[::1]:7437");
    expect(resolveEngramBaseUrl({ ENGRAM_URL: "https://engram.example.com/v1/" })).toBe("https://engram.example.com/v1");
    expect(() => resolveEngramBaseUrl({ ENGRAM_URL: "http://engram.example.com:7437" })).toThrow(/must use https/i);
    expect(() => resolveEngramBaseUrl({ ENGRAM_URL: "http://user:pass@127.0.0.1:7437" })).toThrow(/credentials/i);
    expect(() => resolveEngramBaseUrl({ ENGRAM_URL: "http://127.0.0.1:7437?foo=1" })).toThrow(/query/i);
    expect(() => resolveEngramBaseUrl({ ENGRAM_URL: "http://127.0.0.1:7437#frag" })).toThrow(/hash/i);
    expect(() => resolveEngramBaseUrl({ ENGRAM_URL: "file:///etc/passwd" })).toThrow(/http or https/i);
  });

  it("blocks memory queries when redactContent is enabled", async () => {
    const { cfg, projectDir } = makeTmpCfg();
    await expect(
      queryHostMemory(cfg, { cwd: projectDir }, { redactContent: true }),
    ).rejects.toThrow(/redacted mode/i);
  });

  it("enforces root confinement for cwd", async () => {
    const { cfg } = makeTmpCfg();
    const outside = os.tmpdir();
    await expect(
      queryHostMemory(cfg, { cwd: outside }, { env: { ENGRAM_URL: "http://127.0.0.1:1" } }),
    ).rejects.toThrow(/root|outside|permitid/i);
  });

  it("resolves project from cwd, fetches recent observations with hasMore pagination, and sends Bearer token", async () => {
    const { cfg, projectDir } = makeTmpCfg();
    const seenAuth: string[] = [];
    const seenUrls: string[] = [];
    const baseUrl = await startFakeEngram((req, res) => {
      seenUrls.push(req.url ?? "");
      if (req.headers.authorization) seenAuth.push(req.headers.authorization);
      res.setHeader("Content-Type", "application/json");
      if (req.url?.startsWith("/project/current?")) {
        res.end(JSON.stringify({ project: "demo-app" }));
        return;
      }
      if (req.url?.startsWith("/observations/recent?")) {
        res.end(
          JSON.stringify([
            {
              id: 1,
              type: "decision",
              title: "Use KMP",
              content: "What: Shared UI across Android and iOS.",
              project: "demo-app",
              scope: "project",
              topic_key: "arch/kmp",
              revision_count: 2,
              created_at: "2026-12-01T00:00:00Z",
            },
            {
              id: 2,
              type: "bugfix",
              title: "Fix WS backoff",
              content: "What: Added jitter.",
              project: "demo-app",
            },
            {
              id: 3,
              type: "pattern",
              title: "Extra row indicating hasMore",
              content: "Extra",
              project: "demo-app",
            },
          ]),
        );
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not found" }));
    });

    const result = await queryHostMemory(
      cfg,
      { cwd: projectDir, limit: 2 },
      { env: { ENGRAM_URL: baseUrl, ENGRAM_HTTP_TOKEN: "secret-tok" } },
    );
    expect(result.error).toBeUndefined();
    expect(result.project).toBe("demo-app");
    expect(result.hasMore).toBe(true);
    expect(result.observations).toHaveLength(2);
    expect(result.observations[0]).toMatchObject({
      id: 1,
      type: "decision",
      title: "Use KMP",
      topicKey: "arch/kmp",
      revisionCount: 2,
    });
    expect(seenAuth).toEqual(["Bearer secret-tok", "Bearer secret-tok"]);
    expect(seenUrls[1]).toContain("project=demo-app");
    expect(seenUrls[1]).toContain("limit=3");
  });

  it("queries /search when query text is non-empty and returns graceful error when Engram is unreachable", async () => {
    const { cfg, projectDir } = makeTmpCfg();
    let searchUrl = "";
    const baseUrl = await startFakeEngram((req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.url?.startsWith("/search?")) {
        searchUrl = req.url;
        res.end(JSON.stringify([{ id: 10, type: "discovery", title: "OAuth flow", content: "Uses PKCE" }]));
        return;
      }
      res.end(JSON.stringify({ project: "demo-app" }));
    });

    const found = await queryHostMemory(
      cfg,
      { cwd: projectDir, query: "PKCE", limit: 15 },
      { env: { ENGRAM_URL: baseUrl } },
    );
    expect(searchUrl).toContain("/search?q=PKCE&project=demo-app&limit=15");
    expect(found.observations).toHaveLength(1);
    expect(found.hasMore).toBe(false);

    const offline = await queryHostMemory(
      cfg,
      { allProjects: true },
      {
        env: { ENGRAM_URL: "http://127.0.0.1:1" },
        fetchImpl: async () => {
          throw new Error("ECONNREFUSED");
        },
      },
    );
    expect(offline.observations).toEqual([]);
    expect(offline.error).toMatch(/not running/i);
  });

  it("never escalates unresolved project-scoped queries to all_projects=true", async () => {
    const { cfg, projectDir } = makeTmpCfg();
    const seenUrls: string[] = [];
    const baseUrl = await startFakeEngram((req, res) => {
      seenUrls.push(req.url ?? "");
      res.setHeader("Content-Type", "application/json");
      if (req.url?.startsWith("/project/current?")) {
        // Ambiguous / empty project response
        res.end(JSON.stringify({ project: "", available_projects: ["repo-a", "repo-b"] }));
        return;
      }
      res.end(JSON.stringify([{ id: 99, type: "decision", title: "Leaked other project", content: "Secret" }]));
    });

    const ambiguous = await queryHostMemory(cfg, { cwd: projectDir }, { env: { ENGRAM_URL: baseUrl } });
    expect(ambiguous).toEqual({ project: null, observations: [], hasMore: false });
    expect(seenUrls).toHaveLength(1);
    expect(seenUrls[0]).toContain("/project/current?");

    // Neither cwd nor project with allProjects=false also fails closed without hitting /observations/recent
    const emptyScope = await queryHostMemory(cfg, {}, { env: { ENGRAM_URL: baseUrl } });
    expect(emptyScope).toEqual({ project: null, observations: [], hasMore: false });
    expect(seenUrls).toHaveLength(1);
  });

  it("preserves response-size overflow error, handles timeouts, rejects redirects, and truncates oversized content", async () => {
    const { cfg, projectDir } = makeTmpCfg();

    // Oversized response -> reports size error (NOT 'not running')
    const bigRes = await queryHostMemory(
      cfg,
      { allProjects: true },
      {
        env: { ENGRAM_URL: "http://127.0.0.1:7437" },
        fetchImpl: async () => new Response("x".repeat(600 * 1024), { status: 200 }),
      },
    );
    expect(bigRes.error).toMatch(/exceeded/i);

    // Timeout -> reports timed out
    const timeoutRes = await queryHostMemory(
      cfg,
      { allProjects: true },
      {
        env: { ENGRAM_URL: "http://127.0.0.1:7437" },
        timeoutMs: 25,
        fetchImpl: (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              const err = new Error("Aborted");
              err.name = "AbortError";
              reject(err);
            });
          }),
      },
    );
    expect(timeoutRes.error).toMatch(/timed out/i);

    // Verify redirect: "error" is passed and oversized title/content are truncated
    let seenRedirect: string | undefined;
    const truncatedRes = await queryHostMemory(
      cfg,
      { cwd: projectDir, project: "demo-app" },
      {
        env: { ENGRAM_URL: "http://127.0.0.1:7437" },
        fetchImpl: async (_url, init) => {
          seenRedirect = init?.redirect;
          return new Response(
            JSON.stringify([
              { id: 7, type: "note", title: "T".repeat(500), content: "C".repeat(12_000), project: "demo-app" },
            ]),
            { status: 200 },
          );
        },
      },
    );
    expect(seenRedirect).toBe("error");
    expect(truncatedRes.observations).toHaveLength(1);
    expect(Buffer.byteLength(truncatedRes.observations[0]!.title, "utf8")).toBeLessThanOrEqual(240);
    expect(Buffer.byteLength(truncatedRes.observations[0]!.content, "utf8")).toBeLessThanOrEqual(8 * 1024);
  });
});
