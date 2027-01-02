// Windows backends: Windows Terminal (`wt.exe`) and direct detached console spawn.
// Neither passes environment variables, so the id travels as the `--rp-spawn-id` flag registered by the plugin for Pi launchers.
import { spawn } from "node:child_process";
import path from "node:path";
import { HostError, isExternalCliLauncher, splitCommand, validateSessionId, validateSpawnId } from "../validate.ts";
import type { Backend, BackendDeps, SpawnRecord, SpawnRequest } from "./types.ts";

function isWinExternalCliLauncher(parts: readonly string[]): boolean {
  if (parts.length === 0) return false;
  return isExternalCliLauncher([path.win32.basename(parts[0]!), ...parts.slice(1)]);
}

const CMD_META_RE = /[&|<>^%\r\n\0"!]/;
const WIN_BATCH_RE = /\.(?:cmd|bat)$/i;

export interface ConsoleSpawnOptions {
  cwd: string;
  detached: true;
  stdio: "ignore";
  windowsHide: false;
  windowsVerbatimArguments?: boolean;
}

export type ConsoleSpawner = (
  cmd: string,
  args: string[],
  opts: ConsoleSpawnOptions,
) => Promise<number | undefined | void> | number | undefined | void;

export function isWindowsBatchShim(cmd: string): boolean {
  return WIN_BATCH_RE.test(cmd.trim());
}

function quoteCmdToken(token: string): string {
  // All tokens are pre-validated against CMD_META_RE (no &|<>^%\r\n\0"!).
  if (!/[\s();,=]/.test(token)) return token;
  return `"${token}"`;
}

function defaultSpawnDetached(cmd: string, args: string[], opts: ConsoleSpawnOptions): Promise<number | undefined> {
  return new Promise<number | undefined>((resolve, reject) => {
    const child = spawn(cmd, args, opts);
    let settled = false;
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      reject(new HostError("internal", `console spawn failed: ${err.message}`));
    });
    child.once("spawn", () => {
      if (settled) return;
      settled = true;
      const pid = typeof child.pid === "number" && Number.isInteger(child.pid) && child.pid > 0 ? child.pid : undefined;
      child.unref();
      resolve(pid);
    });
  });
}

export function wtArgs(req: SpawnRequest): string[] {
  const spawnId = validateSpawnId(req.spawnId);
  if (req.sessionId !== undefined) validateSessionId(req.sessionId);
  if (req.cwd.includes(";") || /[\r\n\0]/.test(req.cwd)) {
    throw new HostError("bad_request", "cwd with ';' or control chars is not supported by Windows Terminal");
  }
  const cleanName = req.name.replace(/[\r\n\0;]/g, " ");
  const parts = req.launcherArgs ?? splitCommand(req.launcherCommand);
  if (parts.some((p) => p.includes(";") || /[\r\n\0]/.test(p))) {
    throw new HostError("bad_request", "launcher arguments with ';' or control chars are not supported by Windows Terminal");
  }
  const spawnFlag = isWinExternalCliLauncher(parts) ? [] : ["--rp-spawn-id", spawnId];
  return ["-w", "rp", "new-tab", "-d", req.cwd, "--title", cleanName, ...parts, ...spawnFlag];
}

function consoleSpawnSpec(req: SpawnRequest): { cmd: string; args: string[]; externalCli: boolean } {
  const spawnId = validateSpawnId(req.spawnId);
  if (req.sessionId !== undefined) validateSessionId(req.sessionId);
  const parts = req.launcherArgs ?? splitCommand(req.launcherCommand);
  if (parts.length === 0) {
    throw new HostError("bad_request", "empty launcher command");
  }
  if (CMD_META_RE.test(req.cwd) || parts.some((p) => CMD_META_RE.test(p))) {
    throw new HostError("bad_request", "unsafe characters for Windows console backend");
  }
  const externalCli = isWinExternalCliLauncher(parts);
  const spawnFlag = externalCli ? [] : ["--rp-spawn-id", spawnId];
  return { cmd: parts[0]!, args: [...parts.slice(1), ...spawnFlag], externalCli };
}

/** Safe legacy `cmd.exe /c start` arg builder: uses constant empty title `""` and never interpolates `req.name`. */
export function consoleArgs(req: SpawnRequest): string[] {
  const { cmd, args } = consoleSpawnSpec(req);
  return ["/c", "start", "", "/D", req.cwd, cmd, ...args];
}

/** PowerShell that stops the processes whose command line carries the spawn id (ids are validated alphanumeric → injection-safe). */
export function killScript(spawnId: string): string {
  const safeId = validateSpawnId(spawnId);
  return `Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*--rp-spawn-id ${safeId}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`;
}

async function killByFlag(d: BackendDeps, spawnId: string): Promise<void> {
  const r = await d.run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", killScript(spawnId)]);
  if (r.code !== 0) {
    const msg = `${r.stderr}\n${r.stdout}`.trim();
    if (/cannot find a process|no process/i.test(msg)) return;
    throw new HostError("internal", `powershell kill failed: ${msg || `exit ${r.code}`}`);
  }
}

async function killByPid(d: BackendDeps, pid: number): Promise<void> {
  const r = await d.run("taskkill", ["/T", "/F", "/PID", String(pid)]);
  if (r.code !== 0) {
    const msg = `${r.stderr}\n${r.stdout}`.trim();
    if (r.code === 128 || /not found|no running instance|there is no running instance/i.test(msg)) return;
    throw new HostError("internal", `taskkill failed: ${msg || `exit ${r.code}`}`);
  }
}

export class WindowsTerminalBackend implements Backend {
  readonly name = "wt" as const;
  constructor(private d: BackendDeps) {}
  async detect(): Promise<boolean | null> {
    if (this.d.platform !== "win32") return null;
    const r = await this.d.run("where", ["wt.exe"]);
    return r.code === 0 ? true : null;
  }
  async spawn(req: SpawnRequest): Promise<SpawnRecord> {
    const parts = req.launcherArgs ?? splitCommand(req.launcherCommand);
    const externalCli = isWinExternalCliLauncher(parts);
    const r = await this.d.run("wt.exe", wtArgs(req));
    if (r.code !== 0) throw new HostError("internal", `wt.exe failed: ${r.stderr.trim()}`);
    return {
      spawnId: req.spawnId,
      backend: "wt",
      herdr: null,
      tmuxSession: null,
      ...(externalCli ? { externalCli: true } : {}),
      createdAt: Date.now(),
      name: req.name,
    };
  }
  async kill(rec: SpawnRecord): Promise<void> {
    if (rec.externalCli) {
      throw new HostError(
        "bad_request",
        "cannot kill external CLI session on Windows Terminal backend without a tracked PID",
      );
    }
    await killByFlag(this.d, rec.spawnId);
  }
}

export class ConsoleBackend implements Backend {
  readonly name = "console" as const;
  private spawnDetached: ConsoleSpawner;
  constructor(private d: BackendDeps, spawnDetached: ConsoleSpawner = defaultSpawnDetached) {
    this.spawnDetached = spawnDetached;
  }
  async detect(): Promise<boolean | null> {
    return this.d.platform === "win32" ? true : null;
  }
  async spawn(req: SpawnRequest): Promise<SpawnRecord> {
    const { cmd, args, externalCli } = consoleSpawnSpec(req);
    const opts: ConsoleSpawnOptions = {
      cwd: req.cwd,
      detached: true,
      stdio: "ignore",
      windowsHide: false,
    };
    let spawnCmd = cmd;
    let spawnArgs = args;
    if (isWindowsBatchShim(cmd)) {
      // Node >= 22 rejects direct spawn() of .cmd/.bat without shell (CVE-2024-27980).
      // All tokens were already validated against CMD_META_RE, so cmd.exe /d /s /c with verbatim outer quotes is safe.
      const cmdLine = `"${[quoteCmdToken(cmd), ...args.map(quoteCmdToken)].join(" ")}"`;
      spawnCmd = "cmd.exe";
      spawnArgs = ["/d", "/s", "/c", cmdLine];
      opts.windowsVerbatimArguments = true;
    }
    const rawPid = await this.spawnDetached(spawnCmd, spawnArgs, opts);
    const pid = typeof rawPid === "number" && Number.isInteger(rawPid) && rawPid > 0 ? rawPid : undefined;
    return {
      spawnId: req.spawnId,
      backend: "console",
      herdr: null,
      tmuxSession: null,
      ...(pid !== undefined ? { pid } : {}),
      ...(externalCli ? { externalCli: true } : {}),
      createdAt: Date.now(),
      name: req.name,
    };
  }
  async kill(rec: SpawnRecord): Promise<void> {
    if (typeof rec.pid === "number" && Number.isInteger(rec.pid) && rec.pid > 0) {
      await killByPid(this.d, rec.pid);
      return;
    }
    if (rec.externalCli) {
      throw new HostError(
        "bad_request",
        "cannot kill external CLI session on Windows console backend without a tracked PID",
      );
    }
    await killByFlag(this.d, rec.spawnId);
  }
}
