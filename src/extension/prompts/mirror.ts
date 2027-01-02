// Patches the shared ctx.ui in place so every extension's select/confirm/input goes through the broker (PLAN §8.1).
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Broker, DialogOpts } from "./broker.ts";
import { withSignal } from "./broker.ts";
import type { StatusTracker } from "../status.ts";
import { getSharedUi, mirrorTookEffect, warnOnce } from "../compat.ts";

export type CustomDialogFactory = (...args: unknown[]) => unknown;

export interface CustomInterceptor {
  active(): boolean;
  race<T>(factory: CustomDialogFactory, options: unknown, runOrig: (factory: CustomDialogFactory) => Promise<T>): Promise<T>;
  customMirror?<T>(factory: CustomDialogFactory, options: unknown, runOrig: (factory: CustomDialogFactory) => Promise<T>): Promise<T>;
}

export interface MirrorResult {
  uninstall: () => void;
  /** The shared ui was patched (setStatus is observed). */
  installed: boolean;
  /** select/confirm/input/custom are routed through the broker. */
  dialogs: boolean;
}

interface PatchableUi {
  __rp?: boolean;
  select: (title: string, options: string[], o?: DialogOpts) => Promise<string | undefined>;
  confirm: (title: string, message: string, o?: DialogOpts) => Promise<boolean>;
  input: (title: string, placeholder?: string, o?: DialogOpts) => Promise<string | undefined>;
  editor?: (title: string, prefill?: string, o?: DialogOpts) => Promise<string | undefined>;
  custom: <T = unknown>(factory: CustomDialogFactory, o?: unknown) => Promise<T>;
  setStatus: (k: string, v: string | undefined) => unknown;
  setWidget?: (k: string, lines: unknown, widgetOpts?: unknown) => unknown;
}

export function installMirror(
  ctx: ExtensionContext,
  broker: Broker,
  custom: CustomInterceptor | null,
  statuses: StatusTracker,
  opts: { dialogs: boolean; onWidget?: (key: string, lines: string[] | undefined) => void },
): MirrorResult {
  if (!ctx.hasUI) return { uninstall: () => {}, installed: false, dialogs: false }; // print/json: noOpUIContext is a module singleton → never touch it
  const ui = getSharedUi(ctx) as PatchableUi | null;
  if (!ui || ui.__rp) return { uninstall: () => {}, installed: false, dialogs: false };

  const orig = {
    select: ui.select,
    confirm: ui.confirm,
    input: ui.input,
    editor: ui.editor,
    custom: ui.custom,
    setStatus: ui.setStatus,
    setWidget: ui.setWidget,
  };
  const hasEditor = typeof orig.editor === "function";
  const hasSetWidget = typeof orig.setWidget === "function";

  let selectWrapper: PatchableUi["select"] | undefined;
  let confirmWrapper: PatchableUi["confirm"] | undefined;
  let inputWrapper: PatchableUi["input"] | undefined;
  let editorWrapper: NonNullable<PatchableUi["editor"]> | undefined;
  let customWrapper: PatchableUi["custom"] | undefined;
  if (opts.dialogs) {
    selectWrapper = (title: string, options: string[], o?: DialogOpts) =>
      broker.race({ kind: "select", title, options, opts: o }, (s) => orig.select.call(ui, title, options, withSignal(o, s)));
    confirmWrapper = (title: string, message: string, o?: DialogOpts) =>
      broker.race({ kind: "confirm", title, message, opts: o }, (s) => orig.confirm.call(ui, title, message, withSignal(o, s)));
    inputWrapper = (title: string, placeholder?: string, o?: DialogOpts) =>
      broker.race({ kind: "input", title, placeholder, opts: o }, (s) => orig.input.call(ui, title, placeholder, withSignal(o, s)));
    ui.select = selectWrapper;
    ui.confirm = confirmWrapper;
    ui.input = inputWrapper;
    if (hasEditor && orig.editor) {
      const origEditor = orig.editor;
      editorWrapper = (title: string, prefill?: string, o?: DialogOpts) =>
        broker.race({ kind: "input", title, prefill, opts: o }, (s) => origEditor.call(ui, title, prefill, withSignal(o, s)));
      ui.editor = editorWrapper;
    }
    if (custom) {
      customWrapper = <T = unknown>(factory: CustomDialogFactory, o?: unknown): Promise<T> =>
        custom.active()
          ? custom.customMirror
            ? custom.customMirror<T>(factory, o, (f) => orig.custom.call(ui, f, o) as Promise<T>)
            : custom.race<T>(factory, o, (f) => orig.custom.call(ui, f, o) as Promise<T>)
          : (orig.custom.call(ui, factory, o) as Promise<T>);
      ui.custom = customWrapper;
    }
  }
  ui.setStatus = (k: string, v: string | undefined) => {
    statuses.observe(k, v);
    return orig.setStatus.call(ui, k, v);
  };
  let widgetWrapper: NonNullable<PatchableUi["setWidget"]> | undefined;
  if (hasSetWidget && orig.setWidget) {
    const origSetWidget = orig.setWidget;
    widgetWrapper = (k: string, lines: unknown, widgetOpts?: unknown) => {
      try {
        opts.onWidget?.(k, Array.isArray(lines) ? (lines as string[]) : undefined);
      } catch {
        /* widget observation must never break Pi */
      }
      return origSetWidget.call(ui, k, lines, widgetOpts);
    };
    ui.setWidget = widgetWrapper;
  }
  ui.__rp = true;

  const wrapper = ui.setStatus;
  const uninstall = () => {
    if (!ui.__rp) return;
    // only restore what is still ours (another extension may have wrapped on top of us)
    if (opts.dialogs) {
      if (selectWrapper && ui.select === selectWrapper) ui.select = orig.select;
      if (confirmWrapper && ui.confirm === confirmWrapper) ui.confirm = orig.confirm;
      if (inputWrapper && ui.input === inputWrapper) ui.input = orig.input;
      if (editorWrapper && ui.editor === editorWrapper) ui.editor = orig.editor;
      if (customWrapper && ui.custom === customWrapper) ui.custom = orig.custom;
    }
    if (ui.setStatus === wrapper) ui.setStatus = orig.setStatus;
    if (widgetWrapper && ui.setWidget === widgetWrapper) ui.setWidget = orig.setWidget;
    delete ui.__rp;
  };

  // compat check (R1): the wrapper must be what callers see
  const ctxUi = ctx.ui as unknown as Partial<PatchableUi> | undefined;
  if (
    opts.dialogs &&
    (!mirrorTookEffect(ctx, ui.select) ||
      ctxUi?.confirm !== ui.confirm ||
      ctxUi?.input !== ui.input ||
      (hasEditor && ctxUi?.editor !== ui.editor))
  ) {
    uninstall();
    warnOnce(ctx, "mirror", "RP: no se pudo interceptar los diálogos de Pi (versión incompatible); se desactiva el espejo.");
    return { uninstall: () => {}, installed: false, dialogs: false };
  }
  return { uninstall, installed: true, dialogs: opts.dialogs };
}
