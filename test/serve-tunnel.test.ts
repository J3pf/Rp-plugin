import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { funnelUrlFromDnsName, parseCloudflaredUrl, parseTailscaleDnsName, startTunnel } from "../src/host/serve/tunnel.ts";

const BANNER = "console.error('|  https://fake-tunnel.trycloudflare.com  |'); setInterval(() => {}, 1000);";

describe("tunnel URL parsing", () => {
  it("reads the assigned quick-tunnel host from a cloudflared banner line", () => {
    expect(parseCloudflaredUrl("|  https://fake-tunnel.trycloudflare.com  |")).toBe("https://fake-tunnel.trycloudflare.com");
    expect(parseCloudflaredUrl("INF Requesting new quick Tunnel on trycloudflare.com...")).toBeNull();
    expect(parseCloudflaredUrl("https://example.com")).toBeNull();
  });

  it("builds the funnel URL from the tailscale DNS name", () => {
    expect(parseTailscaleDnsName('{"Self":{"DNSName":"pc.tail1234.ts.net."}}')).toBe("pc.tail1234.ts.net.");
    expect(parseTailscaleDnsName("not json")).toBeNull();
    expect(parseTailscaleDnsName('{"Self":{}}')).toBeNull();
    expect(funnelUrlFromDnsName("pc.tail1234.ts.net.")).toBe("https://pc.tail1234.ts.net");
    expect(funnelUrlFromDnsName("")).toBeNull();
  });
});

describe("startTunnel", () => {
  it("returns the loopback URL for the none provider", async () => {
    const handle = await startTunnel({ provider: "none", localPort: 4321, onLog: () => {} });
    expect(handle.publicUrl).toBe("http://127.0.0.1:4321");
    await handle.stop();
  });

  it("waits for the cloudflared banner and stops the child afterwards", async () => {
    const lines: string[] = [];
    const handle = await startTunnel({
      provider: "cloudflared",
      localPort: 4321,
      onLog: (l) => lines.push(l),
      command: [process.execPath, "-e", BANNER],
    });

    expect(handle.publicUrl).toBe("https://fake-tunnel.trycloudflare.com");
    expect(lines.some((l) => l.includes("trycloudflare"))).toBe(true);
    await handle.stop();
    expect(handle.stopped()).toBe(true);
  });

  it("updates publicUrl and calls onUrlChange when cloudflared restarts with a new URL", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rptunnel-restart-"));
    const marker = path.join(dir, "count.txt");
    const script = `
      const fs = require("node:fs");
      const marker = ${JSON.stringify(marker)};
      const n = fs.existsSync(marker) ? Number(fs.readFileSync(marker, "utf8")) + 1 : 1;
      fs.writeFileSync(marker, String(n));
      if (n === 1) {
        console.error("|  https://first-run.trycloudflare.com  |");
        setTimeout(() => process.exit(1), 50);
      } else {
        console.error("|  https://second-run.trycloudflare.com  |");
        setInterval(() => {}, 1000);
      }
    `;
    const changed: string[] = [];
    const handle = await startTunnel({
      provider: "cloudflared",
      localPort: 4321,
      onLog: () => {},
      onUrlChange: (url) => changed.push(url),
      command: [process.execPath, "-e", script],
    });

    try {
      expect(handle.publicUrl).toBe("https://first-run.trycloudflare.com");
      const deadline = Date.now() + 10_000;
      while (changed.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(changed).toEqual(["https://second-run.trycloudflare.com"]);
      expect(handle.publicUrl).toBe("https://second-run.trycloudflare.com");
    } finally {
      await handle.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails with an actionable message when cloudflared never prints a URL", async () => {
    await expect(
      startTunnel({
        provider: "cloudflared",
        localPort: 4321,
        onLog: () => {},
        timeoutMs: 200,
        command: [process.execPath, "-e", "setInterval(() => {}, 1000);"],
      }),
    ).rejects.toThrow(/cloudflared did not report a public URL/);
  });

  it("runs tailscale funnel and uses scoped teardown instead of global reset", async () => {
    const calls: string[][] = [];
    const handle = await startTunnel({
      provider: "tailscale",
      localPort: 4321,
      onLog: () => {},
      run: async (cmd, args) => {
        calls.push([cmd, ...args]);
        if (args[0] === "status") return { code: 0, stdout: '{"Self":{"DNSName":"pc.tail1234.ts.net."}}', stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      },
    });

    expect(handle.publicUrl).toBe("https://pc.tail1234.ts.net");
    expect(calls[0]).toEqual(["tailscale", "funnel", "--bg", "4321"]);
    await handle.stop();
    expect(calls.at(-1)).toEqual(["tailscale", "funnel", "--https=443", "off"]);
    expect(calls.some((c) => c.includes("reset"))).toBe(false);
  });

  it("falls back to tailscale funnel reset only if scoped teardown fails", async () => {
    const calls: string[][] = [];
    const handle = await startTunnel({
      provider: "tailscale",
      localPort: 4321,
      onLog: () => {},
      run: async (cmd, args) => {
        calls.push([cmd, ...args]);
        if (args[0] === "status") return { code: 0, stdout: '{"Self":{"DNSName":"pc.tail1234.ts.net."}}', stderr: "" };
        if (args[0] === "funnel" && args[1] === "--https=443") return { code: 1, stdout: "", stderr: "unknown flag" };
        return { code: 0, stdout: "", stderr: "" };
      },
    });

    await handle.stop();
    expect(calls.slice(-2)).toEqual([
      ["tailscale", "funnel", "--https=443", "off"],
      ["tailscale", "funnel", "reset"],
    ]);
  });

  it("runs tailscale-serve for private tailnet HTTPS with scoped teardown", async () => {
    const calls: string[][] = [];
    const handle = await startTunnel({
      provider: "tailscale-serve",
      localPort: 4321,
      onLog: () => {},
      run: async (cmd, args) => {
        calls.push([cmd, ...args]);
        if (args[0] === "status") return { code: 0, stdout: '{"Self":{"DNSName":"pc.tail1234.ts.net."}}', stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      },
    });

    expect(handle.provider).toBe("tailscale-serve");
    expect(handle.publicUrl).toBe("https://pc.tail1234.ts.net");
    expect(calls[0]).toEqual(["tailscale", "serve", "--bg", "4321"]);
    await handle.stop();
    expect(calls.at(-1)).toEqual(["tailscale", "serve", "--https=443", "off"]);
  });

  it("surfaces the tailscale error when funnel is not enabled on the tailnet", async () => {
    await expect(
      startTunnel({
        provider: "tailscale",
        localPort: 4321,
        onLog: () => {},
        run: async () => ({ code: 1, stdout: "", stderr: "funnel is not enabled for this tailnet" }),
      }),
    ).rejects.toThrow(/funnel is not enabled for this tailnet/);
  });
});
