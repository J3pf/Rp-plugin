// Spawns and tracks agents created from the phone; picks the backend (herdr > rex > tmux/wt > console).
import fs from "node:fs";
import path from "node:path";
import { newId, type MachineQuota } from "../shared/protocol.ts";
import { atomicWriteFileSync, splitCommand } from "../shared/util.ts";
import { configDir } from "../shared/platform.ts";
import type { BackendName, HostConfig } from "./config.ts";
import type { Backend, HerdrTarget, SpawnRecord } from "./backends/types.ts";
import { HerdrBackend } from "./backends/herdr.ts";
import { RexBackend } from "./backends/rex.ts";
import { TmuxBackend } from "./backends/tmux.ts";
import { ConsoleBackend, WindowsTerminalBackend } from "./backends/windows.ts";
import { AgyAcpBackend, type AgyAcpBackendDeps } from "./backends/agy-acp.ts";
import { run as realRun, type Runner } from "./runner.ts";
import {
  HostError,
  isExternalCliLauncher,
  resolveLauncher,
  resolveWithinRoots,
  sanitizeLabel,
  validateAgyAgentName,
  validateAgyConversationId,
  validateAgyEffort,
  validateAgyMode,
  validateAgyModelId,
  validatePaneId,
  validateSessionId,
  validateSpawnId,
} from "./validate.ts";
import { createGitWorktree, removeGitWorktree, type GitWorktreeSpec } from "./git.ts";
import { QuotaCollector } from "./quota.ts";

export interface BackendReport {
  herdr: string | null;
  rex: string | null;
  tmux: string | null;
  wt: boolean;
  console: boolean;
  acp: string | null;
}

export interface SpawnParams {
  cwd: string;
  name?: string;
  launcher?: string;
  backend?: BackendName;
  herdrTarget?: HerdrTarget;
  sessionId?: string;
  continueLast?: boolean;
  worktree?: GitWorktreeSpec;
  model?: string;
  effort?: string;
  mode?: string;
  sandbox?: boolean;
  agent?: string;
  addDirs?: string[];
  resumeConversationId?: string;
}

const WIN_SHELL_META_RE = /[&|<>^%\r\n\0"!;`$'(){}]/;

function quoteCliDir(dir: string, platform: NodeJS.Platform = process.platform): string {
  if (/[\r\n\0]/.test(dir)) {
    throw new HostError("bad_request", "directory path contains control characters");
  }
  if (platform === "win32") {
    if (WIN_SHELL_META_RE.test(dir) || dir.endsWith("\\")) {
      throw new HostError("bad_request", "directory path contains unsafe characters for Windows shell");
    }
    return /\s/.test(dir) ? `"${dir}"` : dir;
  }
  if (/^[A-Za-z0-9_./:-]+$/.test(dir)) return dir;
  return `'${dir.replace(/'/g, "'\\''")}'`;
}

/**
 * Builds the exact argv array for a spawned launcher without shell-quoting distortion.
 * Only appends allowlist-validated flags — never unvalidated raw user input.
 */
export function buildLauncherArgs(
  baseCommand: string,
  opts: {
    sessionId?: string;
    continueLast?: boolean;
    hasWorktree?: boolean;
    model?: string;
    effort?: string;
    mode?: string;
    sandbox?: boolean;
    agent?: string;
    addDirs?: string[];
    resumeConversationId?: string;
  } = {},
): string[] {
  const parts = splitCommand(baseCommand);
  const bin = path.basename(parts[0] ?? "").replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase();
  const isExternalCli = isExternalCliLauncher(parts);

  if (bin === "agy") {
    const extra: string[] = [];
    if (opts.resumeConversationId && !opts.hasWorktree && !parts.includes("--conversation") && !parts.includes("-r") && !parts.includes("--resume")) {
      extra.push("--conversation", validateAgyConversationId(opts.resumeConversationId));
    } else if (opts.continueLast && !opts.hasWorktree && !parts.includes("--continue") && !parts.includes("-c") && !parts.includes("resume")) {
      extra.push("--continue");
    }
    if (opts.model && !parts.includes("--model")) {
      extra.push("--model", validateAgyModelId(opts.model));
    }
    if (opts.effort && !parts.includes("--effort")) {
      extra.push("--effort", validateAgyEffort(opts.effort));
    }
    if (opts.mode && !parts.includes("--mode")) {
      const m = validateAgyMode(opts.mode);
      if (m !== "default") extra.push("--mode", m);
    }
    if (opts.sandbox && !parts.includes("--sandbox")) {
      extra.push("--sandbox");
    }
    if (opts.agent && !parts.includes("--agent")) {
      extra.push("--agent", validateAgyAgentName(opts.agent));
    }
    if (Array.isArray(opts.addDirs)) {
      for (const dir of opts.addDirs) {
        if (!dir) continue;
        if (/[\r\n\0]/.test(dir)) {
          throw new HostError("bad_request", "addDir contains control characters");
        }
        extra.push("--add-dir", dir);
      }
    }
    return [...parts, ...extra];
  }

  if (opts.sessionId && !isExternalCli) {
    return [...parts, "--session", validateSessionId(opts.sessionId)];
  }
  if (!opts.continueLast || opts.hasWorktree) {
    return parts;
  }
  if (parts.includes("--continue") || parts.includes("-c") || parts.includes("resume")) {
    return parts;
  }
  if (bin === "codex") {
    return parts.slice(1).every((arg) => arg.startsWith("-")) ? [...parts, "resume", "--last"] : parts;
  }
  return [...parts, "--continue"];
}

/**
 * Builds the shell-safe launcher command string for shell-based backends (`herdr`, `tmux`).
 */
export function buildLauncherCommand(
  baseCommand: string,
  opts: {
    sessionId?: string;
    continueLast?: boolean;
    hasWorktree?: boolean;
    model?: string;
    effort?: string;
    mode?: string;
    sandbox?: boolean;
    agent?: string;
    addDirs?: string[];
    resumeConversationId?: string;
    platform?: NodeJS.Platform;
  } = {},
): string {
  const baseParts = splitCommand(baseCommand);
  const fullArgs = buildLauncherArgs(baseCommand, opts);
  if (fullArgs.length <= baseParts.length) return baseCommand;
  const extra = fullArgs.slice(baseParts.length);
  const formattedExtra: string[] = [];
  for (let i = 0; i < extra.length; i++) {
    const tok = extra[i]!;
    if (tok === "--add-dir" && i + 1 < extra.length) {
      formattedExtra.push("--add-dir", quoteCliDir(extra[i + 1]!, opts.platform));
      i++;
    } else {
      formattedExtra.push(tok);
    }
  }
  return `${baseCommand} ${formattedExtra.join(" ")}`;
}

export class HostManager {
  private backends: Record<BackendName, Backend>;
  private records = new Map<string, SpawnRecord>();
  private report: BackendReport | null = null;
  private storeFile: string;
  private quotaCollector: QuotaCollector;
  private lastQuotaCollectFresh = true;
  private onPaneClosed?: (paneId: string) => void;
  private onSpawn?: (rec: SpawnRecord) => void;

  constructor(
    private cfg: HostConfig,
    opts: {
      run?: Runner;
      platform?: NodeJS.Platform;
      storeFile?: string;
      quotaCollector?: QuotaCollector;
      onLog?: (m: string) => void;
      onPaneClosed?: (paneId: string) => void;
      onSpawn?: (rec: SpawnRecord) => void;
      acpRelay?: AgyAcpBackendDeps["relay"];
      acpCommand?: string;
      acpPrefixArgs?: string[];
    } = {},
  ) {
    const run = opts.run ?? realRun;
    const platform = opts.platform ?? process.platform;
    const deps = { run, platform, herdrSession: cfg.herdrSession, rexServer: cfg.rexServer };
    this.platform = platform;
    this.onPaneClosed = opts.onPaneClosed;
    this.onSpawn = opts.onSpawn;
    this.backends = {
      herdr: new HerdrBackend(deps),
      rex: new RexBackend(deps),
      tmux: new TmuxBackend(deps),
      wt: new WindowsTerminalBackend(deps),
      console: new ConsoleBackend(deps),
      acp: new AgyAcpBackend({
        ...deps,
        relay: opts.acpRelay,
        acpCommand: opts.acpCommand,
        acpPrefixArgs: opts.acpPrefixArgs,
      }),
    };
    this.storeFile = opts.storeFile ?? path.join(configDir(), "host-spawns.json");
    this.quotaCollector = opts.quotaCollector ?? new QuotaCollector({
      runner: run,
      command: cfg.quotaCommand,
      onLog: opts.onLog,
    });
    this.load();
  }
  private platform: NodeJS.Platform;

  private trimRecords(): void {
    while (this.records.size > 200) {
      const oldest = this.records.keys().next().value;
      if (oldest === undefined) break;
      this.records.delete(oldest);
    }
  }
  private load(): void {
    try {
      const arr: SpawnRecord[] = JSON.parse(fs.readFileSync(this.storeFile, "utf8"));
      if (!Array.isArray(arr)) return;
      for (const r of arr) {
        if (!r || typeof r !== "object" || !r.spawnId) continue;
        try {
          const validId = validateSpawnId(r.spawnId);
          this.records.set(validId, { ...r, spawnId: validId });
        } catch {
          /* skip invalid persisted record */
        }
      }
      this.trimRecords();
    } catch {
      /* first run */
    }
  }
  private save(): void {
    try {
      atomicWriteFileSync(this.storeFile, JSON.stringify([...this.records.values()], null, 2), 0o600);
    } catch {
      /* best effort */
    }
  }

  async detect(force = false): Promise<BackendReport> {
    if (this.report && !force) return this.report;
    const [herdr, rex, tmux, wt, con, acp] = await Promise.all([
      this.backends.herdr.detect(),
      this.backends.rex.detect(),
      this.backends.tmux.detect(),
      this.backends.wt.detect(),
      this.backends.console.detect(),
      this.backends.acp.detect(),
    ]);
    this.report = {
      herdr: herdr ? String(herdr) : null,
      rex: rex ? String(rex) : null,
      tmux: tmux ? String(tmux) : null,
      wt: !!wt,
      console: !!con,
      acp: acp ? String(acp) : null,
    };
    return this.report;
  }

  /** `auto`: herdr if present; else rex; else tmux on Linux/macOS, Windows Terminal then console on Windows. `acp` is opt-in. */
  async resolveBackend(requested?: BackendName): Promise<BackendName> {
    const rep = await this.detect();
    const avail = (b: BackendName) =>
      b === "herdr"
        ? !!rep.herdr
        : b === "rex"
          ? !!rep.rex
          : b === "tmux"
            ? !!rep.tmux
            : b === "wt"
              ? rep.wt
              : b === "acp"
                ? !!rep.acp
                : rep.console;
    const want = requested ?? (this.cfg.backend === "auto" ? undefined : this.cfg.backend);
    if (want) {
      if (!avail(want)) throw new HostError("bad_request", `backend "${want}" is not available on this machine`);
      return want;
    }
    const order: BackendName[] = this.platform === "win32" ? ["herdr", "rex", "wt", "console"] : ["herdr", "rex", "tmux"];
    const found = order.find(avail);
    if (!found) throw new HostError("internal", "no backend available (install herdr, rex, or tmux ≥ 3.2)");
    return found;
  }

  async defaultBackend(): Promise<BackendName | null> {
    try {
      return await this.resolveBackend();
    } catch {
      return null;
    }
  }

  async spawn(p: SpawnParams): Promise<SpawnRecord> {
    const origCwd = resolveWithinRoots(this.cfg, p.cwd);
    let cwd = origCwd;
    const launcher = resolveLauncher(this.cfg, p.launcher);
    const backendName = await this.resolveBackend(p.backend);
    if (p.herdrTarget && backendName !== "herdr") throw new HostError("bad_request", "herdrTarget requires the herdr backend");
    const sessionId = p.sessionId ? validateSessionId(p.sessionId) : undefined;
    let worktreePath: string | null = null;
    let worktreeBranch: string | null = null;
    if (p.worktree) {
      const created = await createGitWorktree(this.cfg, cwd, p.worktree);
      cwd = created.worktreePath;
      worktreePath = created.worktreePath;
      worktreeBranch = created.branch;
    }
    const name = sanitizeLabel(p.name, worktreeBranch ? `${path.basename(p.cwd)}@${worktreeBranch}` : path.basename(cwd) || "agent");
    const spawnId = newId();
    const validatedAddDirs = Array.isArray(p.addDirs)
      ? p.addDirs.slice(0, 16).map((dir) => resolveWithinRoots(this.cfg, dir))
      : undefined;
    const launcherOpts = {
      sessionId,
      continueLast: p.continueLast === true,
      hasWorktree: !!p.worktree,
      model: p.model,
      effort: p.effort,
      mode: p.mode,
      sandbox: p.sandbox === true,
      agent: p.agent,
      addDirs: validatedAddDirs,
      resumeConversationId: p.resumeConversationId,
    };
    const launcherArgs = buildLauncherArgs(launcher.command, launcherOpts);
    const launcherCommand =
      backendName === "herdr" || backendName === "tmux"
        ? buildLauncherCommand(launcher.command, { ...launcherOpts, platform: this.platform })
        : launcher.command;
    let spawned: SpawnRecord;
    try {
      spawned = await this.backends[backendName].spawn({
        cwd,
        name,
        launcherCommand,
        launcherArgs,
        spawnId,
        herdrTarget: p.herdrTarget,
        sessionId,
        agyOptions: {
          model: p.model,
          effort: p.effort,
          mode: p.mode,
          sandbox: p.sandbox === true,
          agent: p.agent,
          addDirs: validatedAddDirs,
          resumeConversationId: p.worktree ? undefined : p.resumeConversationId,
        },
      });
    } catch (err) {
      if (worktreePath && worktreeBranch) {
        await removeGitWorktree(this.cfg, origCwd, worktreePath, worktreeBranch).catch(() => {});
      }
      throw err;
    }
    const rec: SpawnRecord = {
      ...spawned,
      ...(worktreePath ? { worktreePath, worktreeBranch } : {}),
    };
    this.records.set(spawnId, rec);
    this.trimRecords();
    this.save();
    this.onSpawn?.(rec);
    return rec;
  }

  async kill(spawnId: unknown): Promise<void> {
    const id = validateSpawnId(spawnId);
    const rec = this.records.get(id);
    if (!rec) throw new HostError("not_found", "unknown spawnId (only agents created by rp-host can be killed)");
    await this.backends[rec.backend].kill(rec);
    this.records.delete(id);
    this.save();
  }

  async herdrLayout() {
    const rep = await this.detect();
    if (!rep.herdr) throw new HostError("bad_request", "herdr is not available");
    await (this.backends.herdr as HerdrBackend).ensureServer();
    return (this.backends.herdr as HerdrBackend).layout();
  }

  async herdrClose(paneId: unknown): Promise<{ paneId: string; ok: boolean; error: string | null }> {
    const id = validatePaneId(paneId);
    const rep = await this.detect();
    if (id.startsWith("block:")) {
      if (!rep.rex) return { paneId: id, ok: false, error: "rex_unavailable" };
      const result = await (this.backends.rex as RexBackend).closeBlock(id);
      if (result.ok || result.error === "pane_not_found") {
        this.onPaneClosed?.(id);
      }
      return { paneId: id, ...result };
    }
    if (!rep.herdr) return { paneId: id, ok: false, error: "herdr_unavailable" };
    const result = await (this.backends.herdr as HerdrBackend).closePane(id);
    if (result.ok || result.error === "pane_not_found") {
      this.onPaneClosed?.(id);
    }
    return { paneId: id, ...result };
  }

  stopAllAcpSessions(): void {
    (this.backends.acp as AgyAcpBackend).stopAll();
  }

  list(): SpawnRecord[] {
    return [...this.records.values()];
  }

  getLastQuotas(): MachineQuota[] | null {
    if (!this.cfg.quotaEnabled) return null;
    return this.quotaCollector.getLastQuotas();
  }

  async collectQuotas(): Promise<MachineQuota[] | null> {
    if (!this.cfg.quotaEnabled) return null;
    const res = await this.quotaCollector.collect();
    this.lastQuotaCollectFresh = this.quotaCollector.wasLastCollectFresh();
    return res;
  }

  wasLastQuotaCollectFresh(): boolean {
    return this.lastQuotaCollectFresh;
  }
}
