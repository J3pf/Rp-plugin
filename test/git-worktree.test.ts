import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { normalizeHostConfig } from "../src/host/config.ts";
import { cleanupHostWorktree, createGitWorktree } from "../src/host/git.ts";
import { HostManager } from "../src/host/manager.ts";
import { HostError, validateGitRefName } from "../src/host/validate.ts";
import { realpathNative } from "../src/shared/path-guard.ts";
import { rmTmpDir } from "./helpers.ts";

const tempDirs: string[] = [];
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
  fs.writeFileSync(path.join(dir, "README.md"), "# repo\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "pipe" });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmTmpDir(tempDirs.pop()!);
  }
});

describe("git worktree spawn", () => {
  it("validates git branch and baseRef names strictly against injection", () => {
    expect(validateGitRefName("feat/my-branch_1")).toBe("feat/my-branch_1");
    expect(validateGitRefName("main")).toBe("main");

    for (const bad of ["", "   ", "-flag", "--exec=sh", "../evil", "a..b", "foo.lock", "a//b", "a b", "foo@{0}", "bar/", ".hidden"]) {
      expect(() => validateGitRefName(bad)).toThrow(HostError);
    }
  });

  it("creates an isolated worktree inside allowed roots and spawns agent inside it", async () => {
    const root = makeTmp("rp-wt-root-");
    const repoDir = path.join(root, "my-app");
    initGitRepo(repoDir);
    const cfg = normalizeHostConfig({ roots: [root], backend: "tmux" });

    const created = await createGitWorktree(cfg, repoDir, { branch: "feat/isolated-wt", baseRef: "main" });
    expect(created.branch).toBe("feat/isolated-wt");
    expect(created.worktreePath.startsWith(realpathNative(root))).toBe(true);
    expect(fs.existsSync(path.join(created.worktreePath, "README.md"))).toBe(true);

    // Branch inside worktree matches requested name
    const currentBranch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: created.worktreePath,
      encoding: "utf8",
    }).trim();
    expect(currentBranch).toBe("feat/isolated-wt");

    // Duplicate branch fails cleanly with HostError
    await expect(createGitWorktree(cfg, repoDir, { branch: "feat/isolated-wt" })).rejects.toThrow(/already exists/i);

    // Non-git dir fails cleanly
    const plainDir = path.join(root, "plain");
    fs.mkdirSync(plainDir);
    await expect(createGitWorktree(cfg, plainDir, { branch: "feat/x" })).rejects.toThrow(/not a git repository/i);

    // HostManager.spawn passes the new worktree path to backend and returns worktreePath/worktreeBranch
    let spawnedCwd = "";
    const mgr = new HostManager(cfg, {
      platform: "linux",
      storeFile: path.join(root, "spawns.json"),
      run: async (cmd, args) => {
        if (cmd === "tmux" && args[0] === "-V") return { code: 0, stdout: "tmux 3.4\n", stderr: "" };
        if (cmd === "tmux" && args[0] === "new-session") {
          const cIdx = args.indexOf("-c");
          if (cIdx >= 0) spawnedCwd = args[cIdx + 1] ?? "";
          return { code: 0, stdout: "", stderr: "" };
        }
        return { code: 1, stdout: "", stderr: "unavailable" };
      },
    });
    const rec = await mgr.spawn({
      cwd: repoDir,
      backend: "tmux",
      worktree: { branch: "feat/from-manager" },
    });
    expect(rec.worktreeBranch).toBe("feat/from-manager");
    expect(rec.worktreePath).toBeTruthy();
    expect(spawnedCwd).toBe(rec.worktreePath);
    expect(fs.existsSync(path.join(rec.worktreePath!, "README.md"))).toBe(true);
  });

  it("validates sessionId before creating a worktree and rolls back worktree/branch on backend spawn failure", async () => {
    const root = makeTmp("rp-wt-rollback-");
    const repoDir = path.join(root, "my-app");
    initGitRepo(repoDir);
    const cfg = normalizeHostConfig({ roots: [root], backend: "tmux" });

    // 1. Invalid sessionId must reject BEFORE any git worktree or branch is created
    const mgrInvalid = new HostManager(cfg, {
      platform: "linux",
      storeFile: path.join(root, "spawns-1.json"),
      run: async (cmd, args) => {
        if (cmd === "tmux" && args[0] === "-V") return { code: 0, stdout: "tmux 3.4\n", stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    await expect(
      mgrInvalid.spawn({
        cwd: repoDir,
        backend: "tmux",
        sessionId: "../invalid/session!",
        worktree: { branch: "feat/never-created" },
      }),
    ).rejects.toThrow(HostError);

    const branchesAfterInvalid = execFileSync("git", ["branch", "--list", "feat/never-created"], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim();
    expect(branchesAfterInvalid).toBe("");
    expect(fs.existsSync(path.join(root, ".rp-worktrees"))).toBe(false);

    // 2. Backend spawn failure must remove the created worktree and delete the created branch before rethrowing
    let attemptedCwd = "";
    const mgrFail = new HostManager(cfg, {
      platform: "linux",
      storeFile: path.join(root, "spawns-2.json"),
      run: async (cmd, args) => {
        if (cmd === "tmux" && args[0] === "-V") return { code: 0, stdout: "tmux 3.4\n", stderr: "" };
        if (cmd === "tmux" && args[0] === "new-session") {
          const cIdx = args.indexOf("-c");
          if (cIdx >= 0) attemptedCwd = args[cIdx + 1] ?? "";
          return { code: 1, stdout: "", stderr: "tmux failed to start" };
        }
        return { code: 1, stdout: "", stderr: "unavailable" };
      },
    });

    await expect(
      mgrFail.spawn({
        cwd: repoDir,
        backend: "tmux",
        worktree: { branch: "feat/rolled-back" },
      }),
    ).rejects.toThrow(/tmux/i);

    expect(attemptedCwd).toBeTruthy();
    expect(fs.existsSync(attemptedCwd)).toBe(false);
    const branchesAfterFail = execFileSync("git", ["branch", "--list", "feat/rolled-back"], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim();
    expect(branchesAfterFail).toBe("");
    const worktreesList = execFileSync("git", ["worktree", "list", "--porcelain"], {
      cwd: repoDir,
      encoding: "utf8",
    });
    expect(worktreesList).not.toContain("feat/rolled-back");
  });

  it("cleans up clean worktrees inside .rp-worktrees, blocks dirty ones unless forced, and rejects non-worktree dirs", async () => {
    const root = makeTmp("rp-wt-cleanup-");
    const repoDir = path.join(root, "my-app");
    initGitRepo(repoDir);
    const cfg = normalizeHostConfig({ roots: [root] });

    // Non-.rp-worktrees directory is strictly rejected
    await expect(cleanupHostWorktree(cfg, repoDir)).rejects.toThrow(/\.rp-worktrees/i);

    // Clean worktree is removed along with its branch
    const cleanWt = await createGitWorktree(cfg, repoDir, { branch: "feat/clean-rm" });
    const cleanRes = await cleanupHostWorktree(cfg, cleanWt.worktreePath);
    expect(cleanRes).toEqual({ ok: true, path: cleanWt.worktreePath, branch: "feat/clean-rm" });
    expect(fs.existsSync(cleanWt.worktreePath)).toBe(false);
    expect(
      execFileSync("git", ["branch", "--list", "feat/clean-rm"], { cwd: repoDir, encoding: "utf8" }).trim(),
    ).toBe("");

    // Dirty worktree is refused when force is false, and removed when force is true
    const dirtyWt = await createGitWorktree(cfg, repoDir, { branch: "feat/dirty-rm" });
    fs.writeFileSync(path.join(dirtyWt.worktreePath, "wip.txt"), "uncommitted\n");

    const refused = await cleanupHostWorktree(cfg, dirtyWt.worktreePath, { force: false });
    expect(refused).toMatchObject({ ok: false, dirty: true });
    expect(fs.existsSync(dirtyWt.worktreePath)).toBe(true);

    const forced = await cleanupHostWorktree(cfg, dirtyWt.worktreePath, { force: true });
    expect(forced).toEqual({ ok: true, path: dirtyWt.worktreePath, branch: "feat/dirty-rm" });
    expect(fs.existsSync(dirtyWt.worktreePath)).toBe(false);
  });
});
