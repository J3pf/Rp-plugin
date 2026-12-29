import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "..");

function walkFiles(dir: string, ext: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walkFiles(p, ext) : p.endsWith(ext) ? [p] : [];
  });
}

// Pi installs git packages with `--omit=dev`, so nothing compiles them: dist/ ships in git.
describe("committed dist (git install has no build step)", () => {
  it("rp-host launcher target exists", () => {
    const launcher = fs.readFileSync(path.join(root, "bin/rp-host.mjs"), "utf8");
    const rel = /from "(\.\.\/dist\/[^"]+)"/.exec(launcher)?.[1];
    expect(rel).toBeTruthy();
    expect(fs.existsSync(path.resolve(root, "bin", rel!))).toBe(true);
  });

  it("every src module has a compiled counterpart (run `npm run build`)", () => {
    const missing = walkFiles(path.join(root, "src"), ".ts")
      .filter((f) => !f.endsWith(".d.ts"))
      .map((f) => path.join(root, "dist", path.relative(path.join(root, "src"), f).replace(/\.ts$/, ".js")))
      .filter((f) => !fs.existsSync(f));
    expect(missing).toEqual([]);
  });

  it("every compiled dist module has a corresponding src module (no orphan dist files)", () => {
    const orphans = walkFiles(path.join(root, "dist"), ".js")
      .map((f) => path.relative(path.join(root, "dist"), f))
      .filter((rel) => !fs.existsSync(path.join(root, "src", rel.replace(/\.js$/, ".ts"))));
    expect(orphans).toEqual([]);
  });
});
