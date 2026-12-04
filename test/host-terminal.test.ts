import { describe, expect, it } from "vitest";
import { sendHostTerminalInput, snapshotHostTerminal, type ResolvedTerminalPane } from "../src/host/terminal.ts";

function makeFakePane(overrides?: Partial<ResolvedTerminalPane["adapter"]>): {
  pane: ResolvedTerminalPane;
  sentText: string[];
  sentKeys: string[][];
} {
  const sentText: string[] = [];
  const sentKeys: string[][] = [];
  const pane: ResolvedTerminalPane = {
    paneId: "pane-7",
    adapter: {
      name: "herdr",
      capturePane: async () => "\u001b[32m$ npm test\u001b[0m\r\nOK\r\n",
      sendText: async (_id, text) => {
        sentText.push(text);
        return true;
      },
      sendKeys: async (_id, keys) => {
        sentKeys.push([...keys]);
        return true;
      },
      ...overrides,
    },
  };
  return { pane, sentText, sentKeys };
}

describe("host terminal snapshot and input", () => {
  it("captures managed pane output with ANSI stripped and sends validated text/keys", async () => {
    const { pane, sentText, sentKeys } = makeFakePane();
    const deps = {
      redactContent: false,
      resolvePane: (id: string) => (id === "pane-7" ? pane : null),
    };

    const snap = await snapshotHostTerminal({ paneId: "pane-7", lines: 80 }, deps);
    expect(snap).toMatchObject({ paneId: "pane-7", content: "$ npm test\nOK\n", ok: true });
    expect(snap.etag).toMatch(/^[0-9a-f]{16}$/);

    const unchangedSnap = await snapshotHostTerminal({ paneId: "pane-7", lines: 80, ifNoneMatch: snap.etag }, deps);
    expect(unchangedSnap).toEqual({ paneId: "pane-7", content: "", ok: true, etag: snap.etag, unchanged: true });

    const res = await sendHostTerminalInput({ paneId: "pane-7", text: "echo hi", keys: ["Enter", "C-c"] }, deps);
    expect(res).toEqual({ ok: true });
    expect(sentText).toEqual(["echo hi"]);
    expect(sentKeys).toEqual([["Enter", "C-c"]]);
  });

  it("enforces redactContent, pane ownership, key allowlist, NUL rejection, and size cap", async () => {
    const { pane } = makeFakePane({
      capturePane: async () => `${"line\n".repeat(10_000)}TAIL-MARKER\n`,
    });
    const deps = {
      redactContent: false,
      resolvePane: (id: string) => (id === "pane-7" ? pane : null),
    };

    await expect(
      snapshotHostTerminal({ paneId: "pane-7" }, { ...deps, redactContent: true }),
    ).rejects.toThrow(/redactContent/i);

    await expect(
      sendHostTerminalInput({ paneId: "pane-7", keys: ["Enter"] }, { ...deps, redactContent: true }),
    ).rejects.toThrow(/redactContent/i);

    await expect(snapshotHostTerminal({ paneId: "unmanaged-pane" }, deps)).rejects.toThrow(/unmanaged/i);
    await expect(sendHostTerminalInput({ paneId: "-flag-injection", keys: ["Enter"] }, deps)).rejects.toThrow(/invalid paneId/i);
    await expect(sendHostTerminalInput({ paneId: "pane-7", keys: ["F1; rm -rf /"] }, deps)).rejects.toThrow(/unsupported terminal key/i);
    await expect(sendHostTerminalInput({ paneId: "pane-7", text: "bad\0byte" }, deps)).rejects.toThrow(/NUL/i);

    const capped = await snapshotHostTerminal({ paneId: "pane-7" }, deps);
    expect(capped.ok).toBe(true);
    expect(capped.truncated).toBe(true);
    expect(Buffer.byteLength(capped.content, "utf8")).toBeLessThanOrEqual(32 * 1024);
    expect(capped.content).toContain("TAIL-MARKER");
  });

  it("supports HostManager-spawned Herdr and Rex panes while still rejecting unmanaged panes", async () => {
    const herdrFake = makeFakePane({ name: "herdr", capturePane: async (id) => `herdr:${id}\n` });
    const rexFake = makeFakePane({ name: "rex", capturePane: async (id) => `rex:${id}\n` });
    const deps = {
      redactContent: false,
      manager: {
        list: () => [
          {
            spawnId: "sp-1",
            backend: "herdr" as const,
            cwd: "/tmp/a",
            createdAt: 1,
            herdr: { workspaceId: "w1", paneId: "hp-9" },
            tmuxSession: null,
          },
          {
            spawnId: "sp-2",
            backend: "rex" as const,
            cwd: "/tmp/b",
            createdAt: 2,
            herdr: null,
            tmuxSession: null,
            rex: { sessionId: "rs-1", blockId: "rb-4" },
          },
        ],
      },
      resolveAdapter: (name: "herdr" | "rex") => (name === "herdr" ? herdrFake.pane.adapter : rexFake.pane.adapter),
    };

    const herdrSnap = await snapshotHostTerminal({ paneId: "hp-9" }, deps);
    expect(herdrSnap).toMatchObject({ paneId: "hp-9", content: "herdr:hp-9\n", ok: true });

    const rexSnap = await snapshotHostTerminal({ paneId: "rb-4" }, deps);
    expect(rexSnap).toMatchObject({ paneId: "rb-4", content: "rex:rb-4\n", ok: true });

    await expect(snapshotHostTerminal({ paneId: "random-pane" }, deps)).rejects.toThrow(/unmanaged/i);
  });
});
