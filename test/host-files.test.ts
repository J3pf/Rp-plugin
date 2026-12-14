import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { normalizeHostConfig } from "../src/host/config.ts";
import { listHostFiles, readHostFile } from "../src/host/files.ts";
import { HostError } from "../src/host/validate.ts";

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("host files list & read", () => {
  it("lists repo files, filters by query, and hides secret files + symlinks in both git and non-git dirs", async () => {
    const root = makeTmp("rp-files-root-");
    const outside = makeTmp("rp-files-out-");
    const repo = path.join(root, "proj");
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src", "App.kt"), "fun main() = println(\"hi\")\n");
    fs.writeFileSync(path.join(repo, "src", "Helper.kt"), "fun help() = 1\n");
    fs.writeFileSync(path.join(repo, "README.md"), "# docs\n");
    fs.writeFileSync(path.join(repo, ".env"), "SECRET=1\n");
    fs.writeFileSync(path.join(repo, "id_rsa"), "PRIVATE KEY\n");
    const extFile = path.join(outside, "leak.txt");
    fs.writeFileSync(extFile, "leak");
    fs.symlinkSync(extFile, path.join(repo, "escape.txt"));

    const cfg = normalizeHostConfig({ roots: [root] });

    // Non-git listing
    const nonGit = await listHostFiles(cfg, repo);
    const nonGitPaths = nonGit.files.map((f) => f.path);
    expect(nonGitPaths).toContain("src/App.kt");
    expect(nonGitPaths).toContain("README.md");
    expect(nonGitPaths).not.toContain(".env");
    expect(nonGitPaths).not.toContain("id_rsa");
    expect(nonGitPaths).not.toContain("escape.txt");

    // Initialize git repo and test git ls-files path + query scoring
    execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "pipe" });
    const queried = await listHostFiles(cfg, repo, { query: "app" });
    expect(queried.files.map((f) => f.path)).toEqual(["src/App.kt"]);

    // redactContent blocks listing
    await expect(listHostFiles(cfg, repo, { redactContent: true })).rejects.toThrow(HostError);
  });

  it("reads text files safely with truncation, detects binary files, and blocks secrets/symlinks/redacted mode", () => {
    const root = makeTmp("rp-read-root-");
    const outside = makeTmp("rp-read-out-");
    const repo = path.join(root, "proj");
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(repo, "notes.txt"), "hello world 0123456789");
    fs.writeFileSync(path.join(repo, "bin.dat"), Buffer.from([0x89, 0x50, 0x00, 0x01]));
    fs.writeFileSync(path.join(repo, ".env.local"), "TOKEN=abc");
    const ext = path.join(outside, "secret.txt");
    fs.writeFileSync(ext, "nope");
    fs.symlinkSync(ext, path.join(repo, "link.txt"));

    const cfg = normalizeHostConfig({ roots: [root] });

    const ok = readHostFile(cfg, repo, "notes.txt");
    expect(ok).toMatchObject({ path: "notes.txt", content: "hello world 0123456789", truncated: false });

    const trunc = readHostFile(cfg, repo, "notes.txt", { maxBytes: 5 });
    expect(trunc).toMatchObject({ content: "hello", truncated: true, size: 22 });

    // Cutting mid-multi-byte UTF-8 char trims incomplete trailing bytes cleanly (no U+FFFD).
    fs.writeFileSync(path.join(repo, "utf8.md"), "café — listo 🚀");
    const utf8Trunc = readHostFile(cfg, repo, "utf8.md", { maxBytes: 4 }); // "caf" (3) + first byte of "é" (1)
    expect(utf8Trunc.content).toBe("caf");
    expect(utf8Trunc.content).not.toContain("\uFFFD");
    expect(utf8Trunc.truncated).toBe(true);

    const bin = readHostFile(cfg, repo, "bin.dat");
    expect(bin).toMatchObject({ binary: true, content: "" });

    expect(() => readHostFile(cfg, repo, ".env.local")).toThrow(HostError);
    expect(() => readHostFile(cfg, repo, "link.txt")).toThrow(HostError);
    expect(() => readHostFile(cfg, repo, "../outside.txt")).toThrow(HostError);
    expect(() => readHostFile(cfg, repo, "notes.txt", { redactContent: true })).toThrow(HostError);
  });

  it("blocks listing when cwd is inside a secret/VCS directory and enforces GIT_CEILING_DIRECTORIES above roots", async () => {
    const outer = makeTmp("rp-files-ceiling-");
    execFileSync("git", ["init", "-b", "main"], { cwd: outer, stdio: "pipe" });
    // Put a .gitignore in the parent repo ABOVE roots that ignores *.txt;
    // if git escapes above roots, git ls-files would respect the parent repo and omit visible.txt!
    fs.writeFileSync(path.join(outer, ".gitignore"), "*.txt\n");
    const root = path.join(outer, "allowed-root");
    const sshDir = path.join(root, ".ssh");
    const repo = path.join(root, "repo");
    fs.mkdirSync(sshDir, { recursive: true });
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(sshDir, "config"), "Host secret\n");
    fs.writeFileSync(path.join(sshDir, "authorized_keys"), "ssh-ed25519 AAAA\n");
    execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "pipe" });
    const sub = path.join(root, "plain");
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, "visible.txt"), "ok\n");

    const cfg = normalizeHostConfig({ roots: [root] });

    await expect(listHostFiles(cfg, sshDir)).rejects.toThrow(HostError);
    await expect(listHostFiles(cfg, path.join(repo, ".git"))).rejects.toThrow(HostError);

    // Parent .git above roots must NOT be consulted: walkBoundedFiles sees visible.txt
    const listed = await listHostFiles(cfg, sub);
    expect(listed.files.map((f) => f.path)).toEqual(["visible.txt"]);
  });

  it("allows reading direct Antigravity .md artifacts under brain/<uuid>/ while blocking nested logs, non-md, symlinks, and secrets", () => {
    const root = makeTmp("rp-agy-art-root-");
    const fakeHome = makeTmp("rp-agy-home-");
    const outside = makeTmp("rp-agy-outside-");
    const repo = path.join(root, "proj");
    fs.mkdirSync(repo, { recursive: true });

    const convId = "714f3508-72d1-45fb-bae6-89ddfec13d7a";
    const convDir = path.join(fakeHome, ".gemini", "antigravity-cli", "brain", convId);
    fs.mkdirSync(path.join(convDir, ".system_generated", "logs"), { recursive: true });
    fs.mkdirSync(path.join(convDir, "scratch"), { recursive: true });

    const mdArtifact = path.join(convDir, "competitive_new_features_audit.md");
    fs.writeFileSync(mdArtifact, "# Audit\n\nAll good.\n");
    const txtFile = path.join(convDir, "notes.txt");
    fs.writeFileSync(txtFile, "not markdown");
    const dotMd = path.join(convDir, ".env.md");
    fs.writeFileSync(dotMd, "SECRET=1");
    const nestedLog = path.join(convDir, ".system_generated", "logs", "transcript.md");
    fs.writeFileSync(nestedLog, "transcript");
    const scratchMd = path.join(convDir, "scratch", "tmp.md");
    fs.writeFileSync(scratchMd, "scratch");
    const settingsJson = path.join(fakeHome, ".gemini", "antigravity-cli", "settings.json");
    fs.writeFileSync(settingsJson, "{}");
    const extMd = path.join(outside, "escape.md");
    fs.writeFileSync(extMd, "escaped");
    const symlinkMd = path.join(convDir, "link.md");
    fs.symlinkSync(extMd, symlinkMd);

    const cfg = normalizeHostConfig({ roots: [root] });

    // Valid direct .md artifact under brain/<uuid>/ is readable and returns clean basename
    const res = readHostFile(cfg, repo, mdArtifact, { homeDir: fakeHome });
    expect(res).toMatchObject({
      path: "competitive_new_features_audit.md",
      content: "# Audit\n\nAll good.\n",
      truncated: false,
    });

    // Blocked: redactContent, invalid cwd, non-md, dotfiles, nested dirs, symlinks, non-uuid dirs, settings.json
    expect(() => readHostFile(cfg, repo, mdArtifact, { homeDir: fakeHome, redactContent: true })).toThrow(HostError);
    expect(() => readHostFile(cfg, outside, mdArtifact, { homeDir: fakeHome })).toThrow(HostError);
    expect(() => readHostFile(cfg, repo, txtFile, { homeDir: fakeHome })).toThrow(HostError);
    expect(() => readHostFile(cfg, repo, dotMd, { homeDir: fakeHome })).toThrow(HostError);
    expect(() => readHostFile(cfg, repo, nestedLog, { homeDir: fakeHome })).toThrow(HostError);
    expect(() => readHostFile(cfg, repo, scratchMd, { homeDir: fakeHome })).toThrow(HostError);
    expect(() => readHostFile(cfg, repo, symlinkMd, { homeDir: fakeHome })).toThrow(HostError);
    expect(() => readHostFile(cfg, repo, settingsJson, { homeDir: fakeHome })).toThrow(HostError);

    // Existence-oracle parity: missing disallowed paths MUST return bad_request (not not_found),
    // while a missing valid `<uuid>/<name>.md` returns not_found.
    for (const disallowedMissing of [
      path.join(convDir, "missing.txt"),
      path.join(convDir, ".system_generated", "logs", "missing.md"),
      path.join(fakeHome, ".gemini", "antigravity-cli", "brain", "not-a-uuid", "missing.md"),
    ]) {
      try {
        readHostFile(cfg, repo, disallowedMissing, { homeDir: fakeHome });
        expect.unreachable("should have thrown");
      } catch (err) {
        expect(err).toBeInstanceOf(HostError);
        expect((err as HostError).code).toBe("bad_request");
      }
    }
    try {
      readHostFile(cfg, repo, path.join(convDir, "missing.md"), { homeDir: fakeHome });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(HostError);
      expect((err as HostError).code).toBe("not_found");
    }

    // <uuid>-level symlink escape is blocked
    const uuid2 = "814f3508-72d1-45fb-bae6-89ddfec13d7b";
    fs.symlinkSync(outside, path.join(fakeHome, ".gemini", "antigravity-cli", "brain", uuid2));
    expect(() =>
      readHostFile(cfg, repo, path.join(fakeHome, ".gemini", "antigravity-cli", "brain", uuid2, "escape.md"), {
        homeDir: fakeHome,
      }),
    ).toThrow(HostError);

    // brain-level symlink escape is blocked
    const symlinkHome = makeTmp("rp-agy-brain-sym-");
    fs.mkdirSync(path.join(symlinkHome, ".gemini", "antigravity-cli"), { recursive: true });
    const fakeBrainTarget = path.join(outside, "fake-brain");
    fs.mkdirSync(path.join(fakeBrainTarget, convId), { recursive: true });
    fs.writeFileSync(path.join(fakeBrainTarget, convId, "escaped.md"), "nope");
    fs.symlinkSync(fakeBrainTarget, path.join(symlinkHome, ".gemini", "antigravity-cli", "brain"));
    expect(() =>
      readHostFile(cfg, repo, path.join(symlinkHome, ".gemini", "antigravity-cli", "brain", convId, "escaped.md"), {
        homeDir: symlinkHome,
      }),
    ).toThrow(HostError);

    // Open error (EACCES) never leaks the full host path (POSIX non-root)
    if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
      const noRead = path.join(convDir, "unreadable.md");
      fs.writeFileSync(noRead, "secret");
      fs.chmodSync(noRead, 0o000);
      try {
        readHostFile(cfg, repo, noRead, { homeDir: fakeHome });
        expect.unreachable("should have thrown");
      } catch (err) {
        expect(err).toBeInstanceOf(HostError);
        expect((err as HostError).message).toBe("cannot open file");
        expect((err as HostError).message).not.toContain(fakeHome);
      } finally {
        fs.chmodSync(noRead, 0o600);
      }
    }
  });
});
