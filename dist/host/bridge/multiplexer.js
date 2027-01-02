// Pluggable multiplexer adapter contract for bridging external coding agents (Herdr, Rex, etc.).
import { parseJson } from "../backends/herdr.js";
import { parseHerdrAgentList, readHerdrPanelSortMode, sortHerdrAgentsForDisplay, } from "./herdr-discovery.js";
export class HerdrAdapter {
    name = "herdr";
    session;
    runner;
    panelSortMode;
    constructor(opts) {
        this.runner = opts.runner;
        this.session = opts.herdrSession;
        this.panelSortMode = opts.panelSortMode;
    }
    env() {
        return this.session ? { HERDR_SESSION: this.session } : {};
    }
    async listAgents() {
        const res = await this.runner("herdr", ["agent", "list"], { timeoutMs: 5_000, env: this.env() });
        if (res.code !== 0) {
            const detail = (res.stderr || res.stdout || "").trim().slice(0, 200);
            return { ok: false, code: res.code, detail };
        }
        return { ok: true, agents: parseHerdrAgentList(res.stdout) };
    }
    sortAgents(agents) {
        const sortMode = this.panelSortMode ?? readHerdrPanelSortMode();
        return sortHerdrAgentsForDisplay(agents, sortMode);
    }
    isValidPaneId(paneId) {
        return !!paneId && !paneId.startsWith("-");
    }
    async deliverPrompt(paneId, text) {
        if (!this.isValidPaneId(paneId))
            return { ok: false, error: "unavailable", detail: "invalid paneId" };
        const textArgs = text.startsWith("-") ? ["--", text] : [text];
        const res = await this.runner("herdr", ["agent", "prompt", paneId, ...textArgs], {
            timeoutMs: 10_000,
            env: this.env(),
        });
        if (res.code !== 0) {
            const out = `${res.stderr ?? ""}\n${res.stdout ?? ""}`;
            const detail = (res.stderr || res.stdout || `exit code ${res.code}`).trim().slice(0, 200);
            if (/agent_blocked/i.test(out))
                return { ok: false, error: "agent_blocked", detail };
            return { ok: false, error: "unavailable", detail };
        }
        return { ok: true };
    }
    async sendText(paneId, text, timeoutMs = 5_000) {
        if (!this.isValidPaneId(paneId))
            return false;
        const textArgs = text.startsWith("-") ? ["--", text] : [text];
        const res = await this.runner("herdr", ["pane", "send-text", paneId, ...textArgs], {
            timeoutMs,
            env: this.env(),
        });
        return res.code === 0;
    }
    async sendKeys(paneId, keys, timeoutMs = 5_000) {
        if (!this.isValidPaneId(paneId))
            return false;
        if (!keys.length)
            return true;
        const res = await this.runner("herdr", ["pane", "send-keys", paneId, "--", ...keys], {
            timeoutMs,
            env: this.env(),
        });
        return res.code === 0;
    }
    async capturePane(paneId, lines = 60) {
        if (!this.isValidPaneId(paneId))
            return null;
        const res = await this.runner("herdr", ["pane", "read", "--source", "recent", "--lines", String(lines), paneId], {
            timeoutMs: 3_000,
            env: this.env(),
        });
        if (res.code !== 0)
            return null;
        const parsed = parseJson(res.stdout);
        return typeof parsed?.result?.text === "string" ? parsed.result.text : res.stdout;
    }
    async closePane(paneId) {
        if (!this.isValidPaneId(paneId))
            return false;
        const res = await this.runner("herdr", ["pane", "close", paneId], {
            timeoutMs: 5_000,
            env: this.env(),
        });
        return res.code === 0;
    }
}
