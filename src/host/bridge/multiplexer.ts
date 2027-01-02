// Pluggable multiplexer adapter contract for bridging external coding agents (Herdr, Rex, etc.).
import { parseJson } from "../backends/herdr.ts";
import type { Runner } from "../runner.ts";
import {
  parseHerdrAgentList,
  readHerdrPanelSortMode,
  sortHerdrAgentsForDisplay,
  type HerdrDiscoveredAgent,
  type HerdrPanelSortMode,
} from "./herdr-discovery.ts";

export interface MultiplexerPromptResult {
  ok: boolean;
  error?: "agent_blocked" | "unavailable";
  detail?: string;
}

export type MultiplexerListResult =
  | { ok: true; agents: HerdrDiscoveredAgent[] }
  | { ok: false; code?: number; detail?: string };

export interface MultiplexerAdapter {
  readonly name: string;
  readonly session: string | null;
  listAgents(): Promise<MultiplexerListResult>;
  deliverPrompt(paneId: string, text: string): Promise<MultiplexerPromptResult>;
  sendText(paneId: string, text: string, timeoutMs?: number): Promise<boolean>;
  sendKeys(paneId: string, keys: readonly string[], timeoutMs?: number): Promise<boolean>;
  capturePane(paneId: string, lines?: number): Promise<string | null>;
  closePane(paneId: string): Promise<boolean>;
  sortAgents?(agents: readonly HerdrDiscoveredAgent[]): HerdrDiscoveredAgent[];
  subscribe?(onChange: () => void): () => void;
}

export interface HerdrAdapterOptions {
  runner: Runner;
  herdrSession: string | null;
  panelSortMode?: HerdrPanelSortMode;
}

export class HerdrAdapter implements MultiplexerAdapter {
  readonly name = "herdr";
  readonly session: string | null;
  private runner: Runner;
  private panelSortMode?: HerdrPanelSortMode;

  constructor(opts: HerdrAdapterOptions) {
    this.runner = opts.runner;
    this.session = opts.herdrSession;
    this.panelSortMode = opts.panelSortMode;
  }

  private env(): Record<string, string> {
    return this.session ? { HERDR_SESSION: this.session } : {};
  }

  async listAgents(): Promise<MultiplexerListResult> {
    const res = await this.runner("herdr", ["agent", "list"], { timeoutMs: 5_000, env: this.env() });
    if (res.code !== 0) {
      const detail = (res.stderr || res.stdout || "").trim().slice(0, 200);
      return { ok: false, code: res.code, detail };
    }
    return { ok: true, agents: parseHerdrAgentList(res.stdout) };
  }

  sortAgents(agents: readonly HerdrDiscoveredAgent[]): HerdrDiscoveredAgent[] {
    const sortMode = this.panelSortMode ?? readHerdrPanelSortMode();
    return sortHerdrAgentsForDisplay(agents, sortMode);
  }

  private isValidPaneId(paneId: string): boolean {
    return !!paneId && !paneId.startsWith("-");
  }

  async deliverPrompt(paneId: string, text: string): Promise<MultiplexerPromptResult> {
    if (!this.isValidPaneId(paneId)) return { ok: false, error: "unavailable", detail: "invalid paneId" };
    const textArgs = text.startsWith("-") ? ["--", text] : [text];
    const res = await this.runner("herdr", ["agent", "prompt", paneId, ...textArgs], {
      timeoutMs: 10_000,
      env: this.env(),
    });
    if (res.code !== 0) {
      const out = `${res.stderr ?? ""}\n${res.stdout ?? ""}`;
      const detail = (res.stderr || res.stdout || `exit code ${res.code}`).trim().slice(0, 200);
      if (/agent_blocked/i.test(out)) return { ok: false, error: "agent_blocked", detail };
      return { ok: false, error: "unavailable", detail };
    }
    return { ok: true };
  }

  async sendText(paneId: string, text: string, timeoutMs = 5_000): Promise<boolean> {
    if (!this.isValidPaneId(paneId)) return false;
    const textArgs = text.startsWith("-") ? ["--", text] : [text];
    const res = await this.runner("herdr", ["pane", "send-text", paneId, ...textArgs], {
      timeoutMs,
      env: this.env(),
    });
    return res.code === 0;
  }

  async sendKeys(paneId: string, keys: readonly string[], timeoutMs = 5_000): Promise<boolean> {
    if (!this.isValidPaneId(paneId)) return false;
    if (!keys.length) return true;
    const res = await this.runner("herdr", ["pane", "send-keys", paneId, "--", ...keys], {
      timeoutMs,
      env: this.env(),
    });
    return res.code === 0;
  }

  async capturePane(paneId: string, lines = 60): Promise<string | null> {
    if (!this.isValidPaneId(paneId)) return null;
    const res = await this.runner("herdr", ["pane", "read", "--source", "recent", "--lines", String(lines), paneId], {
      timeoutMs: 3_000,
      env: this.env(),
    });
    if (res.code !== 0) return null;
    const parsed = parseJson(res.stdout);
    return typeof parsed?.result?.text === "string" ? parsed.result.text : res.stdout;
  }

  async closePane(paneId: string): Promise<boolean> {
    if (!this.isValidPaneId(paneId)) return false;
    const res = await this.runner("herdr", ["pane", "close", paneId], {
      timeoutMs: 5_000,
      env: this.env(),
    });
    return res.code === 0;
  }
}
