import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_HOST_CONFIG } from "../src/host/config.ts";
import { discoverGentleWorkspaces, resolveGentleDesktopDataDir } from "../src/host/workspaces.ts";
import { realpathNative } from "../src/shared/path-guard.ts";

const tmpDirs: string[] = [];

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("host/workspaces (Gentle Shell Desktop discovery)", () => {
  it("parses gsd workspace list --json output and confines strictly to cfg.roots", async () => {
    const allowedRoot = mkTmp("rp-ws-root-");
    const outsideRoot = mkTmp("rp-ws-outside-");
    const projectA = path.join(allowedRoot, "RemotePi");
    const projectB = path.join(allowedRoot, "webapp");
    const outsideProject = path.join(outsideRoot, "secret");
    fs.mkdirSync(projectA);
    fs.mkdirSync(projectB);
    fs.mkdirSync(outsideProject);

    // Symlink inside allowedRoot that escapes to outsideRoot
    const escapingLink = path.join(allowedRoot, "escape-link");
    fs.symlinkSync(outsideProject, escapingLink);

    const cfg = { ...DEFAULT_HOST_CONFIG, roots: [allowedRoot] };

    const result = await discoverGentleWorkspaces(cfg, {
      execGsd: async () =>
        JSON.stringify([
          { name: "RemotePi", root: projectA, active: true, tabs: 3 },
          { name: "WebApp", root: projectB, active: false, tabs: 1 },
          { name: "Outside", root: outsideProject, active: false, tabs: 2 },
          { name: "Escape", root: escapingLink, active: false, tabs: 1 },
          { name: "Missing", root: path.join(allowedRoot, "does-not-exist"), active: false, tabs: 0 },
          { name: "Duplicate", root: projectA, active: false, tabs: 1 },
        ]),
    });

    expect(result).toEqual([
      {
        name: "RemotePi",
        path: realpathNative(projectA),
        active: true,
        tabs: 3,
        source: "gentle-shell-desktop",
      },
      {
        name: "WebApp",
        path: realpathNative(projectB),
        active: false,
        tabs: 1,
        source: "gentle-shell-desktop",
      },
    ]);
  });

  it("falls back to workspaces.json under GENTLE_SHELL_GPUI_DATA_DIR when gsd is unavailable", async () => {
    const allowedRoot = mkTmp("rp-ws-root-");
    const dataDir = mkTmp("rp-gsd-data-");
    const proj1 = path.join(allowedRoot, "alpha");
    const proj2 = path.join(allowedRoot, "beta");
    fs.mkdirSync(proj1);
    fs.mkdirSync(proj2);

    fs.writeFileSync(
      path.join(dataDir, "workspaces.json"),
      JSON.stringify({
        current: 1,
        workspaces: [
          { name: "Alpha", root: proj1, tabs: [{}] },
          { name: "Beta", root: proj2, tabs: [{}, {}] },
        ],
      }),
    );

    const cfg = { ...DEFAULT_HOST_CONFIG, roots: [allowedRoot] };
    const result = await discoverGentleWorkspaces(cfg, {
      execGsd: async () => null,
      env: { GENTLE_SHELL_GPUI_DATA_DIR: dataDir },
    });

    expect(result).toEqual([
      {
        name: "Alpha",
        path: realpathNative(proj1),
        active: false,
        tabs: 1,
        source: "gentle-shell-desktop",
      },
      {
        name: "Beta",
        path: realpathNative(proj2),
        active: true,
        tabs: 2,
        source: "gentle-shell-desktop",
      },
    ]);
  });

  it("returns empty when redactContent is enabled", async () => {
    const allowedRoot = mkTmp("rp-ws-root-");
    const proj = path.join(allowedRoot, "app");
    fs.mkdirSync(proj);
    const cfg = { ...DEFAULT_HOST_CONFIG, roots: [allowedRoot] };

    const result = await discoverGentleWorkspaces(cfg, {
      redactContent: true,
      execGsd: async () => JSON.stringify([{ name: "App", root: proj, active: true, tabs: 1 }]),
    });

    expect(result).toEqual([]);
  });

  it("resolves default data directories per platform", () => {
    expect(resolveGentleDesktopDataDir({}, "linux", "/home/dev")).toBe("/home/dev/.local/share/gentle-shell-gpui");
    expect(resolveGentleDesktopDataDir({ XDG_DATA_HOME: "/xdg" }, "linux", "/home/dev")).toBe("/xdg/gentle-shell-gpui");
    expect(resolveGentleDesktopDataDir({}, "darwin", "/Users/dev")).toBe(
      "/Users/dev/Library/Application Support/gentle-shell-gpui",
    );
    expect(resolveGentleDesktopDataDir({ APPDATA: "C:\\Users\\dev\\AppData\\Roaming" }, "win32", "C:\\Users\\dev")).toBe(
      "C:\\Users\\dev\\AppData\\Roaming\\gentle-shell-gpui",
    );
  });
});
