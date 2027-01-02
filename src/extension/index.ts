// Entry point of the Pi package. The factory only registers handlers/commands/flags: no sockets, no timers here.
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "./config.ts";
import { detectStaticEnv, isEphemeralRpcPrewarm } from "./environment.ts";
import { FORWARDED_EVENTS } from "./forwarder.ts";
import { Runtime } from "./runtime.ts";
import { registerCommands } from "./commands.ts";
import { stopActiveDirect } from "./direct.ts";
import { ensureHostAutostart } from "./host-autostart.ts";

export default function rp(pi: ExtensionAPI): void {
  const env = detectStaticEnv(process.env);
  const { cfg, path: cfgPath, error: cfgError } = loadConfig(process.env);
  let cfgErrorNotified = false;

  pi.registerFlag("rp-off", { type: "boolean", description: "Disable RP for this run" });
  pi.registerFlag("rp-no-auto-host", { type: "boolean", description: "Disable automatic host service check/start for this run" });
  pi.registerFlag("rp-spawn-id", { type: "string", description: "Internal: id assigned by rp-host" });

  // Gentle Agents children are never registered as agents; their questions arrive through the parent (G4/G5).
  if (env.isGentleChild && cfg.subagents === "skip") return;

  let rt: Runtime | undefined;
  let lastReason = "startup";
  let shuttingDown = false;
  let lifecycle = Promise.resolve();

  const enqueueLifecycle = (fn: () => Promise<void> | void): Promise<void> => {
    const next = lifecycle.then(fn, fn);
    lifecycle = next.catch(() => {});
    return next;
  };

  const canRun = () => cfg.enabled && !!cfg.machineToken && !!cfg.relayUrl && !pi.getFlag("rp-off");

  const start = (ctx: ExtensionContext, reason = lastReason) => {
    if (rt || shuttingDown || !canRun() || isEphemeralRpcPrewarm(ctx)) return;
    rt = new Runtime(pi, ctx, cfg, env, reason);
    rt.start();
  };
  const stop = async (closeInHerdr = false, keepLocalPrompts = false) => {
    const r = rt;
    rt = undefined;
    await r?.dispose(closeInHerdr, keepLocalPrompts);
  };

  registerCommands(pi, {
    cfg,
    cfgPath,
    ...(cfgError ? { cfgError } : {}),
    getRuntime: () => rt,
    startRuntime: (ctx: ExtensionCommandContext) => {
      shuttingDown = false;
      void enqueueLifecycle(() => {
        void ensureHostAutostart({ cfg, pi });
        start(ctx);
      });
    },
    stopRuntime: () => enqueueLifecycle(() => stop(false, true)),
  });

  pi.on("session_start", async (ev, ctx) => {
    shuttingDown = false;
    lastReason = ev.reason;
    await enqueueLifecycle(async () => {
      if (shuttingDown || isEphemeralRpcPrewarm(ctx)) return;
      if (cfgError && !cfgErrorNotified) {
        cfgErrorNotified = true;
        try {
          ctx.ui.notify(`RP: error al leer ${cfgPath} (${cfgError}); usando configuración por defecto.`, "warning");
        } catch {
          /* ignore */
        }
      }
      void ensureHostAutostart({ cfg, pi });
      let nextSid: string | undefined;
      try {
        nextSid = ctx.sessionManager.getSessionId();
      } catch {
        nextSid = undefined;
      }
      const switchedSession = !!(rt && nextSid && rt.sessionId !== nextSid);
      await stop(switchedSession, false); // a reload or session switch leaves the previous runtime invalid
      start(ctx, ev.reason);
    });
  });
  pi.on("session_shutdown", async () => {
    shuttingDown = true;
    await enqueueLifecycle(async () => {
      try {
        await stop(true, false);
      } finally {
        await stopActiveDirect();
      }
    });
  });

  for (const name of FORWARDED_EVENTS) pi.on(name as any, (ev: any, ctx: ExtensionContext) => rt?.forward(name, ev, ctx));
  pi.on("session_before_compact", (_ev, ctx) => {
    rt?.touch(ctx);
    rt?.onCompactStart();
  });
  pi.on("session_compact_failed", () => rt?.statuses.setCompacting(false));

  pi.on("tool_call", (ev, ctx) => rt?.onToolCall(ev, ctx));
  pi.on("tool_execution_start", (ev) => rt?.adapters.onStart(ev));
  pi.on("tool_execution_end", (ev) => rt?.adapters.onEnd(ev));
  pi.on("input", (ev, ctx) => {
    rt?.onInput(ev, ctx);
  });
  pi.on("ui_prompt_start", (ev) => rt?.terminalWait(ev, true));
  pi.on("ui_prompt_end", (ev) => rt?.terminalWait(ev, false));
  pi.events.on("pi-permission-system:permission-request", (d) => {
    try {
      rt?.classifier.onPermissionRequest(d);
    } catch {
      /* ignore malformed event */
    }
  }); // gentle-pi P1
  pi.events.on("gentle-pi:notification:source", (d) => {
    try {
      rt?.subagents.onGentleNotification(d);
    } catch {
      /* ignore malformed event */
    }
  });
  pi.events.on("gentle:runtime-metrics:child/v1", (d) => {
    try {
      rt?.subagents.onGentleMetrics(d);
    } catch {
      /* ignore malformed event */
    }
  });
}
