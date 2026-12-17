import { describe, expect, it } from "vitest";
import { buildLauncherCommand } from "../src/host/manager.ts";

describe("buildLauncherCommand", () => {
  it("appends --continue for Pi and gentle-shell launchers when continueLast is true", () => {
    expect(buildLauncherCommand("pi", { continueLast: true })).toBe("pi --continue");
    expect(buildLauncherCommand("gentle-shell --theme dark", { continueLast: true })).toBe("gentle-shell --theme dark --continue");
  });

  it("appends --continue for Claude Code and resume --last for Codex", () => {
    expect(buildLauncherCommand("claude", { continueLast: true })).toBe("claude --continue");
    expect(buildLauncherCommand("codex --full-auto", { continueLast: true })).toBe("codex --full-auto resume --last");
  });

  it("leaves agy unchanged because agy CLI has no --continue flag", () => {
    expect(buildLauncherCommand("agy", { continueLast: true })).toBe("agy");
  });

  it("does not duplicate --continue or conflict with sessionId or worktree", () => {
    expect(buildLauncherCommand("pi --continue", { continueLast: true })).toBe("pi --continue");
    expect(buildLauncherCommand("pi", { sessionId: "sess-123", continueLast: true })).toBe("pi --session sess-123");
    expect(buildLauncherCommand("pi", { continueLast: true, hasWorktree: true })).toBe("pi");
    expect(buildLauncherCommand("pi", { continueLast: false })).toBe("pi");
  });
});
