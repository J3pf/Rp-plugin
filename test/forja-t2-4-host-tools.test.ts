import { execFileSync, execSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { normalizeHostConfig, DEFAULT_HOST_CONFIG } from "../src/host/config.ts";
import {
  defaultRpConfigDir,
  readAgyStatuslineTelemetry,
  writeAgyStatuslineTelemetry,
} from "../src/host/bridge/agy-statusline.ts";
import { exportHostFile } from "../src/host/file-export.ts";
import { assertAgyArtifactWorkspaceInRoots, listHostFiles, readHostFile } from "../src/host/files.ts";
import {
  cleanupHostWorktree,
  createGitWorktree,
  execGit,
  gitDiff,
  gitDiscard,
  matchPorcelainEntry,
  readGitHeadAndDirty,
  removeGitWorktree,
} from "../src/host/git.ts";
import { queryHostMemory } from "../src/host/memory.ts";
import { QuotaCollector } from "../src/host/quota.ts";
import type { Runner } from "../src/host/runner.ts";
import { HostError } from "../src/host/validate.ts";
import { createWorkspaceDiscoverer, discoverGentleWorkspaces } from "../src/host/workspaces.ts";
import { realpathNative } from "../src/shared/path-guard.ts";
import { rmTmpDir } from "./helpers.ts";

const tempDirs: string[] = [];
const servers: http.Server[] = [];

function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: dir, stdio: "pipe" });
  fs.writeFileSync(path.join(dir, "README.md"), "# repo\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "pipe" });
}

async function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  return `http://127.0.0.1:${addr.port}`;
}

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    rmTmpDir(tempDirs.pop()!);
  }
});

describe("S9: Host Tools Security & Isolation", () => {
  it("normalizes conversationId case in assertAgyArtifactWorkspaceInRoots and readAgyStatuslineTelemetry", async () => {
    const root = makeTmp("rp-s9-agy-root-");
    const outside = makeTmp("rp-s9-agy-out-");
    const fakeHome = makeTmp("rp-s9-agy-home-");
    const allowedRepo = path.join(root, "allowed");
    const privateRepo = path.join(outside, "private");
    fs.mkdirSync(allowedRepo, { recursive: true });
    fs.mkdirSync(privateRepo, { recursive: true });

    const lowerConvId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const upperConvId = lowerConvId.toUpperCase();
    const brainDir = path.join(fakeHome, ".gemini", "antigravity-cli", "brain", lowerConvId);
    fs.mkdirSync(brainDir, { recursive: true });
    fs.writeFileSync(path.join(brainDir, "plan.md"), "# Secret Plan\n");

    // Telemetry stored with lowercase conversationId -> points to privateRepo (outside roots)
    const rpCfgDir = defaultRpConfigDir(fakeHome);
    writeAgyStatuslineTelemetry(
      { conversationId: lowerConvId, cwd: privateRepo, updatedAt: Date.now() },
      rpCfgDir,
    );

    const cfg = normalizeHostConfig({ roots: [root] });
    const upperBrainPath = path.join(fakeHome, ".gemini", "antigravity-cli", "brain", upperConvId, "plan.md");

    // Uppercase convId must not bypass cross-workspace confinement
    expect(() => assertAgyArtifactWorkspaceInRoots(cfg, upperBrainPath, fakeHome)).toThrow(/outside allowed roots/i);
    expect(() => readHostFile(cfg, allowedRepo, upperBrainPath, { homeDir: fakeHome })).toThrow(/outside allowed roots/i);
    await expect(
      exportHostFile({
        relayUrl: "http://127.0.0.1:1",
        token: "tok",
        cfg,
        cwd: allowedRepo,
        path: upperBrainPath,
        homeDir: fakeHome,
      }),
    ).rejects.toThrow(/outside allowed roots/i);

    // readAgyStatuslineTelemetry compares raw.conversationId case-insensitively
    const telFile = path.join(rpCfgDir, "agy-telemetry", `${lowerConvId}.json`);
    fs.writeFileSync(
      telFile,
      JSON.stringify({ conversationId: upperConvId, cwd: privateRepo, updatedAt: Date.now() }) + "\n",
      "utf8",
    );
    const loaded = readAgyStatuslineTelemetry(lowerConvId, fakeHome, 60_000);
    expect(loaded?.cwd).toBe(privateRepo);
  });

  it("gates cleanupHostWorktree behind redactContent", async () => {
    const root = makeTmp("rp-s9-wt-redact-");
    const repoDir = path.join(root, "app");
    initGitRepo(repoDir);
    const cfg = normalizeHostConfig({ roots: [root] });
    const wt = await createGitWorktree(cfg, repoDir, { branch: "feat/redact-check" });

    await expect(cleanupHostWorktree(cfg, wt.worktreePath, { redactContent: true })).rejects.toThrow(
      "worktree removal is disabled in redactContent mode",
    );
    expect(fs.existsSync(wt.worktreePath)).toBe(true);
  });

  it("queryHostMemory fails closed on ambiguous /project/current, distinguishes redirect/TLS vs ECONNREFUSED, and fast-rejects Content-Length", async () => {
    const root = makeTmp("rp-s9-mem-");
    const projectDir = path.join(root, "proj");
    fs.mkdirSync(projectDir, { recursive: true });
    const cfg = { ...DEFAULT_HOST_CONFIG, roots: [root] };

    // 1. Fail closed when available_projects is non-empty EVEN IF project is non-empty
    const seenUrls: string[] = [];
    const ambigRes1 = await queryHostMemory(
      cfg,
      { cwd: projectDir },
      {
        env: { ENGRAM_URL: "http://127.0.0.1:7437" },
        fetchImpl: async (url) => {
          seenUrls.push(String(url));
          return new Response(
            JSON.stringify({ project: "guessed-proj", available_projects: ["repo-a", "repo-b"] }),
            { status: 200 },
          );
        },
      },
    );
    expect(ambigRes1).toEqual({ project: null, observations: [], hasMore: false });
    expect(seenUrls).toHaveLength(1);

    // 2. Fail closed when project_source === "ambiguous" EVEN IF project is non-empty
    const ambigRes2 = await queryHostMemory(
      cfg,
      { cwd: projectDir },
      {
        env: { ENGRAM_URL: "http://127.0.0.1:7437" },
        fetchImpl: async () =>
          new Response(JSON.stringify({ project: "guessed-proj", project_source: "ambiguous" }), { status: 200 }),
      },
    );
    expect(ambigRes2).toEqual({ project: null, observations: [], hasMore: false });

    // 3. Redirect error is distinguished from ECONNREFUSED ("not running")
    const redirRes = await queryHostMemory(
      cfg,
      { allProjects: true },
      {
        env: { ENGRAM_URL: "http://127.0.0.1:7437" },
        fetchImpl: async () => {
          throw new TypeError("fetch failed", { cause: new Error("unexpected redirect") });
        },
      },
    );
    expect(redirRes.error).toMatch(/redirect/i);
    expect(redirRes.error).not.toMatch(/not running/i);

    // 4. TLS error is distinguished from ECONNREFUSED ("not running")
    const tlsRes = await queryHostMemory(
      cfg,
      { allProjects: true },
      {
        env: { ENGRAM_URL: "https://engram.example.com" },
        fetchImpl: async () => {
          const cause = Object.assign(new Error("self-signed certificate"), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" });
          throw new TypeError("fetch failed", { cause });
        },
      },
    );
    expect(tlsRes.error).toMatch(/tls|cert/i);
    expect(tlsRes.error).not.toMatch(/not running/i);

    // 5. ECONNREFUSED includes baseUrl and engram serve hint
    const connRefusedRes = await queryHostMemory(
      cfg,
      { allProjects: true },
      {
        env: { ENGRAM_URL: "http://127.0.0.1:7499" },
        fetchImpl: async () => {
          const cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:7499"), { code: "ECONNREFUSED" });
          throw new TypeError("fetch failed", { cause });
        },
      },
    );
    expect(connRefusedRes.error).toMatch(/not running/i);
    expect(connRefusedRes.error).toContain("http://127.0.0.1:7499");
    expect(connRefusedRes.error).toMatch(/engram serve/i);

    // 6. Fast-reject Content-Length > maxBytes without consuming the body stream
    let bodyRead = false;
    const hugeHeaderRes = await queryHostMemory(
      cfg,
      { allProjects: true },
      {
        env: { ENGRAM_URL: "http://127.0.0.1:7437" },
        fetchImpl: async () =>
          ({
            ok: true,
            status: 200,
            headers: new Headers({ "content-length": String(10 * 1024 * 1024) }),
            body: {
              getReader() {
                bodyRead = true;
                throw new Error("should not read body when Content-Length exceeds limit");
              },
              async cancel() {},
            },
          }) as unknown as Response,
      },
    );
    expect(bodyRead).toBe(false);
    expect(hugeHeaderRes.error).toMatch(/exceeded/i);
  });

  it("workspaces.ts filters secret dirs, tracks gsdSucceeded separately from [], rejects symlink workspaces.json, keys cache by roots, enforces 60s max staleness, and returns shallow copies", async () => {
    const rootA = makeTmp("rp-s9-ws-a-");
    const rootB = makeTmp("rp-s9-ws-b-");
    const dataDir = makeTmp("rp-s9-ws-data-");
    const projA = path.join(rootA, "proj-a");
    const sshDir = path.join(rootA, ".ssh");
    const projB = path.join(rootB, "proj-b");
    fs.mkdirSync(projA, { recursive: true });
    fs.mkdirSync(sshDir, { recursive: true });
    fs.mkdirSync(projB, { recursive: true });

    // Write valid workspaces.json
    const wsJson = path.join(dataDir, "workspaces.json");
    fs.writeFileSync(
      wsJson,
      JSON.stringify({ current: 0, workspaces: [{ name: "FromFile", root: projA, tabs: [{}] }] }),
    );

    const cfgA = { ...DEFAULT_HOST_CONFIG, roots: [rootA] };
    const cfgB = { ...DEFAULT_HOST_CONFIG, roots: [rootB] };

    // 1. Filters out blocked secret paths like .ssh
    const filtered = await discoverGentleWorkspaces(cfgA, {
      execGsd: async () =>
        JSON.stringify([
          { name: "SSH", root: sshDir, active: false },
          { name: "ProjA", root: projA, active: true },
        ]),
    });
    expect(filtered.map((w) => w.name)).toEqual(["ProjA"]);

    // 2. When gsd succeeds with "[]", do NOT fall back to stale workspaces.json
    const emptyFromGsd = await discoverGentleWorkspaces(cfgA, {
      execGsd: async () => "[]",
      env: { GENTLE_SHELL_GPUI_DATA_DIR: dataDir },
    });
    expect(emptyFromGsd).toEqual([]);

    // 3. Symlinked workspaces.json is rejected (O_NOFOLLOW)
    const symDataDir = makeTmp("rp-s9-ws-sym-");
    fs.symlinkSync(wsJson, path.join(symDataDir, "workspaces.json"));
    const fromSymlink = await discoverGentleWorkspaces(cfgA, {
      execGsd: async () => null,
      env: { GENTLE_SHELL_GPUI_DATA_DIR: symDataDir },
    });
    expect(fromSymlink).toEqual([]);

    // 4. Cache keyed by canonicalized cfg.roots, enforces 60_000 ms max staleness, and returns shallow copies
    let now = 10_000;
    let calls = 0;
    const discoverer = createWorkspaceDiscoverer(5_000, { now: () => now });
    const execGsd = async () => {
      calls++;
      return JSON.stringify([
        { name: `A-${calls}`, root: projA, active: true },
        { name: `B-${calls}`, root: projB, active: false },
      ]);
    };

    const first = await discoverer(cfgA, { execGsd });
    expect(first).toHaveLength(1);
    expect(first[0]!.name).toBe("A-1");
    expect(calls).toBe(1);

    // Mutate returned array/object -> must not corrupt cache
    first[0]!.name = "MUTATED";
    first.push({ name: "INJECTED", path: "/fake", source: "gentle-shell-desktop" });

    const cachedHit = await discoverer(cfgA, { execGsd });
    expect(cachedHit).toHaveLength(1);
    expect(cachedHit[0]!.name).toBe("A-1");
    expect(calls).toBe(1);

    // Changing cfg.roots invalidates cache immediately
    const forRootB = await discoverer(cfgB, { execGsd });
    expect(forRootB).toHaveLength(1);
    expect(forRootB[0]!.name).toBe("B-2");
    expect(calls).toBe(2);

    // Exceeding 60_000 ms max staleness blocks and awaits fresh discovery (does not return stale cache)
    now += 61_000;
    const refreshed = await discoverer(cfgB, { execGsd });
    expect(refreshed[0]!.name).toBe("B-3");
    expect(calls).toBe(3);
  });

  it("files.ts & file-export.ts preserve in-workspace errors (no AGY fallback masking), support >25 MiB preview reads, guard non-finite limit/maxBytes, and verify export SHA-256/size & cleanup", async () => {
    const root = makeTmp("rp-s9-files-");
    const repo = path.join(root, "proj");
    fs.mkdirSync(path.join(repo, "sub"), { recursive: true });
    const envFile = path.join(repo, ".env");
    fs.writeFileSync(envFile, "SECRET=1\n");
    const subDir = path.join(repo, "sub");
    const smallFile = path.join(repo, "hello.txt");
    fs.writeFileSync(smallFile, "hello world\n");

    const cfg = normalizeHostConfig({ roots: [root] });

    // 1. In-workspace secret/directory errors must NOT be overwritten by AGY fallback
    expect(() => readHostFile(cfg, repo, envFile)).toThrow(/secret or credential/i);
    expect(() => readHostFile(cfg, repo, subDir)).toThrow(/not a regular file/i);
    await expect(
      exportHostFile({ relayUrl: "http://127.0.0.1:1", token: "t", cfg, cwd: repo, path: envFile }),
    ).rejects.toThrow(/secret or credential/i);
    await expect(
      exportHostFile({ relayUrl: "http://127.0.0.1:1", token: "t", cfg, cwd: repo, path: smallFile, maxBytes: 4 }),
    ).rejects.toThrow(/exceeds maximum export size/i);

    // 2. Preview read on >25 MiB sparse file succeeds with bounded slice
    const bigLog = path.join(repo, "huge.log");
    const fd = fs.openSync(bigLog, "w");
    fs.writeSync(fd, "START-OF-HUGE-LOG\n");
    fs.ftruncateSync(fd, 26 * 1024 * 1024);
    fs.closeSync(fd);
    const preview = readHostFile(cfg, repo, "huge.log", { maxBytes: 18 });
    expect(preview.content).toBe("START-OF-HUGE-LOG\n");
    expect(preview.size).toBe(26 * 1024 * 1024);
    expect(preview.truncated).toBe(true);

    // 3. Non-finite limit / maxBytes are guarded safely
    const listedNan = await listHostFiles(cfg, repo, { limit: Number.NaN });
    expect(listedNan.files.length).toBeGreaterThan(0);
    const readNan = readHostFile(cfg, repo, "hello.txt", { maxBytes: Number.NaN });
    expect(readNan.content).toBe("hello world\n");

    // 4. Anti-FIFO TOCTOU (O_NONBLOCK) on POSIX: opening a FIFO fails immediately instead of hanging
    if (process.platform !== "win32") {
      const fifoPath = path.join(repo, "pipe.fifo");
      try {
        execFileSync("mkfifo", [fifoPath], { stdio: "pipe" });
        const t0 = Date.now();
        expect(() => readHostFile(cfg, repo, fifoPath)).toThrow(HostError);
        expect(Date.now() - t0).toBeLessThan(1_000);
      } catch {
        /* skip if mkfifo unavailable */
      }
    }

    // 5. exportHostFile verifies relay sha256 and size against streaming hash of uploaded chunks
    const badHashUrl = await startServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            blobId: "01JBADHASH",
            sha256: "0".repeat(64),
            size: Buffer.byteLength("hello world\n"),
            mime: "text/plain",
          }),
        );
      });
    });
    await expect(
      exportHostFile({ relayUrl: badHashUrl, token: "t", cfg, cwd: repo, path: "hello.txt" }),
    ).rejects.toThrow(/sha256|size|integrity/i);

    const badSizeUrl = await startServer((req, res) => {
      req.resume();
      req.on("end", () => {
        const realSha = crypto.createHash("sha256").update("hello world\n").digest("hex");
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ blobId: "01JBADSIZE", sha256: realSha, size: 999, mime: "text/plain" }));
      });
    });
    await expect(
      exportHostFile({ relayUrl: badSizeUrl, token: "t", cfg, cwd: repo, path: "hello.txt" }),
    ).rejects.toThrow(/sha256|size|integrity/i);

    // 6. Synchronous throw in lib.request setup (e.g., invalid CRLF token header) rejects cleanly via done(err)
    await expect(
      exportHostFile({
        relayUrl: badHashUrl,
        token: "bad\r\ntoken",
        cfg,
        cwd: repo,
        path: "hello.txt",
      }),
    ).rejects.toThrow(HostError);

    // 7. Early relay error response (413) destroys req and fileStream cleanly without hanging
    const earlyRejectUrl = await startServer((_req, res) => {
      res.writeHead(413, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "payload too large early" } }));
    });
    const medFile = path.join(repo, "med.txt");
    fs.writeFileSync(medFile, "Z".repeat(256 * 1024));
    await expect(
      exportHostFile({
        relayUrl: earlyRejectUrl,
        token: "t",
        cfg,
        cwd: repo,
        path: "med.txt",
      }),
    ).rejects.toThrow(/payload too large early/i);
  });
});

describe("S10: Git & Quota Hardening", () => {
  it("removeGitWorktree refuses non-.rp-worktrees and root paths (strict: true)", async () => {
    const root = makeTmp("rp-s10-rmwt-");
    const repoDir = path.join(root, "repo");
    initGitRepo(repoDir);
    const otherDir = path.join(root, "not-a-worktree");
    fs.mkdirSync(otherDir);
    const cfg = normalizeHostConfig({ roots: [root] });

    // Create a branch that must NOT be deleted when removeGitWorktree rejects an invalid path
    execFileSync("git", ["branch", "feat/keep-me"], { cwd: repoDir, stdio: "pipe" });

    await removeGitWorktree(cfg, repoDir, root, "feat/keep-me");
    await removeGitWorktree(cfg, repoDir, otherDir, "feat/keep-me");

    const branchStillExists = execFileSync("git", ["branch", "--list", "feat/keep-me"], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim();
    expect(branchStillExists).toContain("feat/keep-me");
  });

  it("readGitHeadAndDirty accepts and enforces ceilingDirs", async () => {
    const outer = makeTmp("rp-s10-ceiling-");
    initGitRepo(outer);
    const inner = path.join(outer, "sub", "plain");
    fs.mkdirSync(inner, { recursive: true });

    // Without ceilingDirs, git walks up into outer repo
    const withoutCeiling = await readGitHeadAndDirty(inner, false);
    expect(withoutCeiling?.branch).toBe("main");

    // With ceilingDirs set to outer, git stops and returns null
    const withCeiling = await readGitHeadAndDirty(inner, false, [outer]);
    expect(withCeiling).toBeNull();
  });

  it("validateRepoRelativePath blocks symlinked ancestor pointing to secret directory in gitDiff and gitDiscard", async () => {
    if (process.platform === "win32") return;
    const root = makeTmp("rp-s10-secret-sym-");
    const repoDir = path.join(root, "repo");
    initGitRepo(repoDir);
    const sshDir = path.join(repoDir, ".ssh");
    fs.mkdirSync(sshDir, { recursive: true });
    fs.writeFileSync(path.join(sshDir, "config"), "Host prod\n");
    fs.symlinkSync(sshDir, path.join(repoDir, "alias-dir"));

    const cfg = normalizeHostConfig({ roots: [root] });
    await expect(gitDiff(cfg, repoDir, "alias-dir/config")).rejects.toThrow(/secret|credential/i);
    await expect(gitDiscard(cfg, repoDir, "alias-dir/config")).rejects.toThrow(/secret|credential/i);
  });

  it("gitDiscard handles staged rename (R) explicitly by restoring original file and removing target", async () => {
    const root = makeTmp("rp-s10-rename-");
    const repoDir = path.join(root, "repo");
    initGitRepo(repoDir);
    fs.writeFileSync(path.join(repoDir, "old.txt"), "original-content\n");
    execFileSync("git", ["add", "old.txt"], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "add old"], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["mv", "old.txt", "new.txt"], { cwd: repoDir, stdio: "pipe" });

    const cfg = normalizeHostConfig({ roots: [root] });
    const res = await gitDiscard(cfg, repoDir, "new.txt");
    expect(res).toEqual({ cwd: realpathNative(repoDir), ok: true, path: "new.txt" });

    expect(fs.existsSync(path.join(repoDir, "new.txt"))).toBe(false);
    expect(fs.existsSync(path.join(repoDir, "old.txt"))).toBe(true);
    expect(fs.readFileSync(path.join(repoDir, "old.txt"), "utf8")).toBe("original-content\n");
    const status = execFileSync("git", ["status", "--porcelain"], { cwd: repoDir, encoding: "utf8" }).trim();
    expect(status).toBe("");

    // Case-insensitive matching on win32 vs case-sensitive on linux
    const entries = [{ code: " M", path: "Src/App.ts" }];
    expect(matchPorcelainEntry(entries, "src/app.ts", "", "win32")).toEqual(entries[0]);
    expect(matchPorcelainEntry(entries, "src/app.ts", "", "linux")).toBeUndefined();
  });

  it("cleanupHostWorktree detects nested untracked files with -u, returns neutral English error, and works with bare parent repo", async () => {
    const root = makeTmp("rp-s10-wt-bare-");
    const repoDir = path.join(root, "app");
    initGitRepo(repoDir);
    const cfg = normalizeHostConfig({ roots: [root] });

    // 1. Nested untracked file triggers dirty refusal with neutral English message
    const wt = await createGitWorktree(cfg, repoDir, { branch: "feat/nested-dirty" });
    fs.mkdirSync(path.join(wt.worktreePath, "nested"), { recursive: true });
    fs.writeFileSync(path.join(wt.worktreePath, "nested", "untracked.txt"), "wip\n");

    const dirtyRes = await cleanupHostWorktree(cfg, wt.worktreePath, { force: false });
    expect(dirtyRes).toMatchObject({
      ok: false,
      dirty: true,
      error: "worktree has uncommitted changes",
    });

    // 2. Bare common dir worktree removal
    const bareDir = path.join(root, "bare-app.git");
    execFileSync("git", ["clone", "--bare", repoDir, bareDir], { stdio: "pipe" });
    const bareWorktreesBase = path.join(root, ".rp-worktrees");
    fs.mkdirSync(bareWorktreesBase, { recursive: true });
    const bareWtPath = path.join(bareWorktreesBase, "bare-wt-1");
    execFileSync("git", ["worktree", "add", "-b", "feat/bare-wt", bareWtPath, "main"], {
      cwd: bareDir,
      stdio: "pipe",
    });

    const expectedBareWtReal = realpathNative(bareWtPath);
    const bareCfg = normalizeHostConfig({ roots: [bareDir, bareWorktreesBase] });
    const bareRemoved = await cleanupHostWorktree(bareCfg, bareWtPath);
    expect(bareRemoved).toEqual({
      ok: true,
      path: expectedBareWtReal,
      branch: "feat/bare-wt",
    });
    expect(fs.existsSync(bareWtPath)).toBe(false);
  });

  it("execGit surfaces err.code/err.message when stderr is empty, and gitDiff pre-stats oversized untracked files", async () => {
    const root = makeTmp("rp-s10-diff-big-");
    const repoDir = path.join(root, "repo");
    initGitRepo(repoDir);

    // 1. execGit surfaces ERR_CHILD_PROCESS_STDIO_MAXBUFFER when stdout exceeds 4 MiB and stderr is empty
    const bigTracked = path.join(repoDir, "big-tracked.txt");
    fs.writeFileSync(bigTracked, "A".repeat(5 * 1024 * 1024) + "\n");
    execFileSync("git", ["add", "big-tracked.txt"], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "add big"], { cwd: repoDir, stdio: "pipe" });
    const maxBufRes = await execGit(repoDir, ["show", "HEAD:big-tracked.txt"], 5000);
    expect(maxBufRes.code).not.toBe(0);
    expect(maxBufRes.stderr).toMatch(/ERR_CHILD_PROCESS_STDIO_MAXBUFFER|maxBuffer/i);

    // 2. gitDiff pre-stats oversized untracked text and binary files without running git diff --no-index
    const untrackedText = path.join(repoDir, "huge-untracked.txt");
    const untrackedBin = path.join(repoDir, "huge-untracked.bin");
    fs.writeFileSync(untrackedText, "x".repeat(2 * 1024 * 1024));
    const binHead = Buffer.concat([Buffer.from([0x89, 0x50, 0x00, 0x47]), Buffer.alloc(2 * 1024 * 1024, 0x61)]);
    fs.writeFileSync(untrackedBin, binHead);

    const cfg = normalizeHostConfig({ roots: [root] });
    // 3. Tracked file whose diff exceeds execGit 4 MiB maxBuffer stops fallback diffing and marks truncated
    fs.writeFileSync(bigTracked, "B".repeat(5 * 1024 * 1024) + "\n");

    const diff = await gitDiff(cfg, repoDir);
    const textEntry = diff.files.find((f) => f.path === "huge-untracked.txt");
    const binEntry = diff.files.find((f) => f.path === "huge-untracked.bin");
    const bigTrackedEntry = diff.files.find((f) => f.path === "big-tracked.txt");
    expect(textEntry).toMatchObject({ status: "added", truncated: true, binary: false, patch: "" });
    expect(binEntry).toMatchObject({ status: "added", truncated: true, binary: true, patch: "" });
    expect(bigTrackedEntry).toMatchObject({ status: "modified", truncated: true, patch: "" });
  });

  it("QuotaCollector pins only on code === 0, clears on missing-script error, tries all fallbackScripts, coalesces concurrent collect(), preserves valid cache on invalid schema, and exposes freshness", async () => {
    const dir = makeTmp("rp-s10-quota-");
    const script1 = path.join(dir, "s1.js");
    const script2 = path.join(dir, "s2.js");
    fs.writeFileSync(script1, "// s1");
    fs.writeFileSync(script2, "// s2");

    const okJson = JSON.stringify({
      providers: [{ family: "claude", label: "Claude", ok: true, windows: [] }],
    });

    // 1. Iterates all existing fallbackScripts and pins only on code === 0
    const calls1: Array<{ cmd: string; args: string[] }> = [];
    let script2Deleted = false;
    let now = 1000;
    const collector1 = new QuotaCollector({
      now: () => now,
      fallbackScripts: () => [script1, script2],
      runner: async (cmd, args) => {
        calls1.push({ cmd, args });
        if (args[0] === script1) return { code: 1, stdout: "", stderr: "broken s1" };
        if (args[0] === script2) {
          if (script2Deleted) return { code: 1, stdout: "", stderr: "Error: Cannot find module 's2.js'" };
          return { code: 0, stdout: okJson, stderr: "" };
        }
        return { code: 0, stdout: okJson, stderr: "" }; // PATH piquota
      },
    });

    const first = await collector1.collect();
    expect(first).toHaveLength(1);
    expect(calls1.map((c) => c.args[0])).toEqual([script1, script2]);
    expect(collector1.getLastSuccessAt()).toBe(1000);
    expect(collector1.wasLastCollectFresh()).toBe(true);

    // Pinned to script2 on second call
    now = 2000;
    await collector1.collect();
    expect(calls1).toHaveLength(3);
    expect(calls1[2]!.args[0]).toBe(script2);
    expect(collector1.getLastSuccessAt()).toBe(2000);

    // When script2 fails with missing-script error, resolvedCmd is cleared and re-probed to PATH
    script2Deleted = true;
    now = 3000;
    const recovered = await collector1.collect();
    expect(recovered).toHaveLength(1);
    expect(calls1[calls1.length - 1]!.cmd).toBe("piquota");
    expect(collector1.getLastSuccessAt()).toBe(3000);
    expect(collector1.wasLastCollectFresh()).toBe(true);

    // 2. Invalid schema JSON does NOT overwrite valid lastQuotas or advance lastSuccessAt
    let mode: "ok" | "bad-schema" | "fail" = "ok";
    let t = 5000;
    let concurrentSpawns = 0;
    const collector2 = new QuotaCollector({
      command: "custom-piquota --json",
      now: () => t,
      runner: async () => {
        concurrentSpawns++;
        await new Promise((r) => setTimeout(r, 25));
        if (mode === "bad-schema") return { code: 0, stdout: JSON.stringify({ error: "rate limited" }), stderr: "" };
        if (mode === "fail") return { code: 1, stdout: "", stderr: "transient failure" };
        return { code: 0, stdout: okJson, stderr: "" };
      },
    });

    // Coalesces 3 concurrent collect() calls into 1 runner invocation
    const [r1, r2, r3] = await Promise.all([collector2.collect(), collector2.collect(), collector2.collect()]);
    expect(concurrentSpawns).toBe(1);
    expect(r1).toHaveLength(1);
    expect(r2).toEqual(r1);
    expect(r3).toEqual(r1);
    expect(collector2.getLastSuccessAt()).toBe(5000);
    expect(collector2.wasLastCollectFresh()).toBe(true);

    // Invalid schema preserves lastQuotas and does NOT advance lastSuccessAt
    t = 9000;
    mode = "bad-schema";
    const afterBadSchema = await collector2.collect();
    expect(afterBadSchema).toEqual(r1);
    expect(collector2.getLastQuotas()).toEqual(r1);
    expect(collector2.getLastSuccessAt()).toBe(5000);
    expect(collector2.wasLastCollectFresh()).toBe(false);

    // Failed run preserves lastQuotas and does NOT advance lastSuccessAt
    t = 12000;
    mode = "fail";
    const afterFail = await collector2.collect();
    expect(afterFail).toEqual(r1);
    expect(collector2.getLastSuccessAt()).toBe(5000);
    expect(collector2.wasLastCollectFresh()).toBe(false);
  });
});
