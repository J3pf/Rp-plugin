import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  handleHostAgyArtifacts,
  handleHostAgyCatalog,
  parseAgyAgentsOutput,
  parseAgyConversationsOutput,
  parseAgyModelsOutput,
} from "../src/host/agy-catalog.ts";
import { buildLauncherCommand } from "../src/host/manager.ts";
import {
  validateAgyAgentName,
  validateAgyConversationId,
  validateAgyEffort,
  validateAgyMode,
  validateAgyModelId,
} from "../src/host/validate.ts";

const tmpDirs: string[] = [];
function makeTmpHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-agy-p3-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("AGY Phase 3 validators & buildLauncherCommand", () => {
  it("builds validated agy spawn flags and prefers --conversation over --continue", () => {
    const cmd = buildLauncherCommand("agy", {
      continueLast: true,
      resumeConversationId: "714f3508-72d1-45fb-bae6-89ddfec13d7a",
      model: "gemini-4-neon-high",
      effort: "xhigh",
      mode: "accept-edits",
      sandbox: true,
      agent: "jd-judge-a",
      addDirs: ["/repo/sub", "/repo/dir with space"],
    });
    expect(cmd).toBe(
      "agy --conversation 714f3508-72d1-45fb-bae6-89ddfec13d7a --model gemini-4-neon-high --effort xhigh --mode accept-edits --sandbox --agent jd-judge-a --add-dir /repo/sub --add-dir '/repo/dir with space'",
    );
  });

  it("omits --mode when mode is default", () => {
    expect(buildLauncherCommand("agy", { mode: "default" })).toBe("agy");
  });

  it("rejects option injection and invalid values", () => {
    expect(() => validateAgyModelId("--evil")).toThrow();
    expect(() => validateAgyModelId("foo; rm -rf /")).toThrow();
    expect(() => validateAgyEffort("turbo")).toThrow();
    expect(() => validateAgyMode("yolo")).toThrow();
    expect(() => validateAgyAgentName("../escape")).toThrow();
    expect(() => validateAgyConversationId("not-a-uuid")).toThrow();
  });
});

describe("AGY Phase 3 catalog parsers & confined Brain artifacts", () => {
  it("parses agy models, agents, and conversations list output", () => {
    const models = parseAgyModelsOutput(
      "Fetching available models...\ngemini-4-neon-high\tGemini Neon (High)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n",
    );
    expect(models).toEqual([
      { provider: "google", id: "gemini-4-neon-high", name: "Gemini Neon (High)", reasoning: true },
      { provider: "anthropic", id: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)", reasoning: true },
    ]);

    expect(parseAgyAgentsOutput("jd-fix-agent\njd-judge-a\n")).toEqual(["jd-fix-agent", "jd-judge-a"]);

    const convs = parseAgyConversationsOutput(
      "Saved conversations: 2 (total 10 MB)\n\nID                                    SIZE      MODIFIED          STATUS  TITLE\n714f3508-72d1-45fb-bae6-89ddfec13d7a  474.3 MB  2026-12-27 13:41  active  AGY Integration\n",
    );
    expect(convs).toEqual([
      {
        id: "714f3508-72d1-45fb-bae6-89ddfec13d7a",
        title: "AGY Integration",
        status: "active",
        sizeLabel: "474.3 MB",
        modifiedAt: "2026-12-27 13:41",
      },
    ]);
  });

  it("lists only confined top-level markdown/image brain artifacts and excludes scratch, hidden, and symlinks", () => {
    const home = makeTmpHome();
    const convId = "714f3508-72d1-45fb-bae6-89ddfec13d7a";
    const convDir = path.join(home, ".gemini", "antigravity-cli", "brain", convId);
    fs.mkdirSync(path.join(convDir, "scratch"), { recursive: true });
    fs.writeFileSync(path.join(convDir, "plan.md"), "# Plan\n", "utf8");
    fs.writeFileSync(path.join(convDir, "shot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(path.join(convDir, ".hidden.md"), "nope", "utf8");
    fs.writeFileSync(path.join(convDir, "scratch", "temp.md"), "nope", "utf8");
    const outside = path.join(home, "outside.md");
    fs.writeFileSync(outside, "secret", "utf8");
    fs.symlinkSync(outside, path.join(convDir, "linked.md"));

    const res = handleHostAgyArtifacts({ conversationId: convId }, { homeDir: home, platform: "linux" });
    expect(res.available).toBe(true);
    expect(res.artifacts.map((a) => a.name).sort()).toEqual(["plan.md", "shot.png"]);
    expect(res.artifacts.find((a) => a.name === "plan.md")?.kind).toBe("markdown");
    expect(res.artifacts.find((a) => a.name === "shot.png")?.kind).toBe("image");
  });

  it("handles host.agy_catalog gracefully via injected exec", async () => {
    const res = await handleHostAgyCatalog(
      { refresh: true },
      {
        exec: async (_bin, args) => {
          if (args[0] === "--version") return { ok: true, stdout: "1.6.4\n", stderr: "" };
          if (args[0] === "models") return { ok: true, stdout: "gemini-4-neon-high\tGemini Neon (High)\n", stderr: "" };
          if (args[0] === "agents") return { ok: true, stdout: "jd-judge-a\n", stderr: "" };
          if (args[0] === "conversations") return { ok: true, stdout: "", stderr: "" };
          if (args[0] === "acp") return { ok: true, stdout: "Usage: agy acp", stderr: "" };
          if (args[0] === "server") return { ok: true, stdout: "Status: active\n", stderr: "" };
          return { ok: false, stdout: "", stderr: "" };
        },
      },
    );
    expect(res.available).toBe(true);
    expect(res.acpAvailable).toBe(true);
    expect(res.serverRunning).toBe(true);
    expect(res.models).toHaveLength(1);
    expect(res.agents).toEqual(["jd-judge-a"]);
  });
});
