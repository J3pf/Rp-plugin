import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  detectLanIpv4,
  funnelUrlFromDnsName,
  parseCloudflaredUrl,
  parseTailscaleDnsName,
  startTunnel,
  validateNamedPublicUrl,
} from "../src/host/serve/tunnel.ts";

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

  it("detects a private LAN IPv4 and prefers physical interfaces over docker/virtual ones", () => {
    const detected = detectLanIpv4({
      lo: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "", internal: true, cidr: "127.0.0.1/8" }],
      docker0: [{ address: "172.17.0.1", netmask: "255.255.0.0", family: "IPv4", mac: "", internal: false, cidr: "172.17.0.1/16" }],
      wlan0: [{ address: "192.168.1.42", netmask: "255.255.255.0", family: "IPv4", mac: "", internal: false, cidr: "192.168.1.42/24" }],
    });
    expect(detected).toBe("192.168.1.42");
  });

  it("exposes http://<lan-ip>:<port> for the lan provider using auto-detection or explicit lanHost", async () => {
    const logs: string[] = [];
    const autoHandle = await startTunnel({
      provider: "lan",
      localPort: 4321,
      onLog: (l) => logs.push(l),
      networkInterfaces: () => ({
        en0: [{ address: "192.168.10.25", netmask: "255.255.255.0", family: "IPv4", mac: "", internal: false, cidr: "192.168.10.25/24" }],
      }),
    });
    expect(autoHandle.provider).toBe("lan");
    expect(autoHandle.publicUrl).toBe("http://192.168.10.25:4321");
    expect(logs.some((l) => l.includes("local network HTTP"))).toBe(true);
    await autoHandle.stop();
    expect(autoHandle.stopped()).toBe(true);

    const explicitHandle = await startTunnel({
      provider: "lan",
      localPort: 5000,
      lanHost: "10.0.0.88",
      onLog: () => {},
    });
    expect(explicitHandle.publicUrl).toBe("http://10.0.0.88:5000");
    await explicitHandle.stop();

    await expect(
      startTunnel({
        provider: "lan",
        localPort: 5000,
        onLog: () => {},
        networkInterfaces: () => ({
          lo: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "", internal: true, cidr: "127.0.0.1/8" }],
        }),
      }),
    ).rejects.toThrow(/could not detect a local IPv4 address/);
  });

  it("runs cloudflare-named with TUNNEL_TOKEN only in env (never argv or logs) and keeps stable publicUrl across restarts", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rpnamed-"));
    const capturedFile = path.join(dir, "captured.json");
    const countFile = path.join(dir, "count.txt");
    const secretToken = "eyJhIjoiU0VDUkVUX1RPS0VOX1ZBTFVFIiwicCI6InRlc3QifQ==";
    const script = `
      const fs = require("node:fs");
      const countFile = ${JSON.stringify(countFile)};
      const n = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8")) + 1 : 1;
      fs.writeFileSync(countFile, String(n));
      fs.writeFileSync(${JSON.stringify(capturedFile)}, JSON.stringify({ argv: process.argv.slice(1), envToken: process.env.TUNNEL_TOKEN, runs: n }));
      console.error("INF echoed token=" + process.env.TUNNEL_TOKEN);
      console.error("INF Registered tunnel connection connIndex=0");
      if (n === 1) setTimeout(() => process.exit(1), 40);
      else setInterval(() => {}, 1000);
    `;
    const logs: string[] = [];
    const handle = await startTunnel({
      provider: "cloudflare-named",
      localPort: 4321,
      tunnelToken: secretToken,
      publicUrl: "https://rp.example.com/",
      onLog: (l) => logs.push(l),
      command: [process.execPath, "-e", script],
    });

    try {
      expect(handle.provider).toBe("cloudflare-named");
      expect(handle.publicUrl).toBe("https://rp.example.com");

      // Wait for supervisor auto-restart to complete second run.
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        if (fs.existsSync(countFile) && Number(fs.readFileSync(countFile, "utf8")) >= 2) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      const captured = JSON.parse(fs.readFileSync(capturedFile, "utf8"));
      expect(captured.runs).toBeGreaterThanOrEqual(2);
      expect(captured.envToken).toBe(secretToken);
      expect(captured.argv).toEqual(["tunnel", "--no-autoupdate", "run"]);
      expect(JSON.stringify(captured.argv)).not.toContain(secretToken);
      // Token must NEVER appear in logs even if cloudflared echoed it.
      expect(logs.join("\n")).not.toContain(secretToken);
      expect(logs.join("\n")).toContain("[REDACTED]");
      expect(handle.publicUrl).toBe("https://rp.example.com");
    } finally {
      await handle.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates missing tunnelToken and invalid publicUrl before spawning cloudflare-named", async () => {
    expect(validateNamedPublicUrl("https://rp.example.com/")).toBe("https://rp.example.com");
    await expect(
      startTunnel({
        provider: "cloudflare-named",
        localPort: 4321,
        tunnelToken: "",
        publicUrl: "https://rp.example.com",
        onLog: () => {},
      }),
    ).rejects.toThrow(/requires a non-empty tunnel token/);

    await expect(
      startTunnel({
        provider: "cloudflare-named",
        localPort: 4321,
        tunnelToken: "secret-token-value",
        publicUrl: "http://insecure.example.com",
        onLog: () => {},
      }),
    ).rejects.toThrow(/must be a clean https:\/\/ URL/);

    await expect(
      startTunnel({
        provider: "cloudflare-named",
        localPort: 4321,
        tunnelToken: "secret-token-value",
        publicUrl: "",
        onLog: () => {},
      }),
    ).rejects.toThrow(/requires a valid https:\/\/ public URL/);
  });

  it("advertises https:// in lan mode when tls is enabled, and notes debug/local-network requirement on http:// (JD-02)", async () => {
    const httpsLogs: string[] = [];
    const httpsHandle = await startTunnel({
      provider: "lan",
      localPort: 8787,
      lanHost: "192.168.1.50",
      tls: true,
      onLog: (l) => httpsLogs.push(l),
    });
    expect(httpsHandle.publicUrl).toBe("https://192.168.1.50:8787");
    expect(httpsLogs.join("\n")).toContain("HTTPS");
    await httpsHandle.stop();

    const httpLogs: string[] = [];
    const httpHandle = await startTunnel({
      provider: "lan",
      localPort: 8787,
      lanHost: "192.168.1.50",
      onLog: (l) => httpLogs.push(l),
    });
    expect(httpHandle.publicUrl).toBe("http://192.168.1.50:8787");
    expect(httpLogs.join("\n")).toMatch(/debug\/local-network/i);
    expect(httpLogs.join("\n")).toContain("--tls-cert");
    expect(httpLogs.join("\n")).toContain("--tls-key");
    await httpHandle.stop();
  });
});
