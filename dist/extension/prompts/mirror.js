import { withSignal } from "./broker.js";
import { getSharedUi, mirrorTookEffect, warnOnce } from "../compat.js";
export function installMirror(ctx, broker, custom, statuses, opts) {
    if (!ctx.hasUI)
        return { uninstall: () => { }, installed: false, dialogs: false }; // print/json: noOpUIContext is a module singleton → never touch it
    const ui = getSharedUi(ctx);
    if (!ui || ui.__rp)
        return { uninstall: () => { }, installed: false, dialogs: false };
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
    let selectWrapper;
    let confirmWrapper;
    let inputWrapper;
    let editorWrapper;
    let customWrapper;
    if (opts.dialogs) {
        selectWrapper = (title, options, o) => broker.race({ kind: "select", title, options, opts: o }, (s) => orig.select.call(ui, title, options, withSignal(o, s)));
        confirmWrapper = (title, message, o) => broker.race({ kind: "confirm", title, message, opts: o }, (s) => orig.confirm.call(ui, title, message, withSignal(o, s)));
        inputWrapper = (title, placeholder, o) => broker.race({ kind: "input", title, placeholder, opts: o }, (s) => orig.input.call(ui, title, placeholder, withSignal(o, s)));
        ui.select = selectWrapper;
        ui.confirm = confirmWrapper;
        ui.input = inputWrapper;
        if (hasEditor && orig.editor) {
            const origEditor = orig.editor;
            editorWrapper = (title, prefill, o) => broker.race({ kind: "input", title, prefill, opts: o }, (s) => origEditor.call(ui, title, prefill, withSignal(o, s)));
            ui.editor = editorWrapper;
        }
        if (custom) {
            customWrapper = (factory, o) => custom.active()
                ? custom.customMirror
                    ? custom.customMirror(factory, o, (f) => orig.custom.call(ui, f, o))
                    : custom.race(factory, o, (f) => orig.custom.call(ui, f, o))
                : orig.custom.call(ui, factory, o);
            ui.custom = customWrapper;
        }
    }
    ui.setStatus = (k, v) => {
        statuses.observe(k, v);
        return orig.setStatus.call(ui, k, v);
    };
    let widgetWrapper;
    if (hasSetWidget && orig.setWidget) {
        const origSetWidget = orig.setWidget;
        widgetWrapper = (k, lines, widgetOpts) => {
            try {
                opts.onWidget?.(k, Array.isArray(lines) ? lines : undefined);
            }
            catch {
                /* widget observation must never break Pi */
            }
            return origSetWidget.call(ui, k, lines, widgetOpts);
        };
        ui.setWidget = widgetWrapper;
    }
    ui.__rp = true;
    const wrapper = ui.setStatus;
    const uninstall = () => {
        if (!ui.__rp)
            return;
        // only restore what is still ours (another extension may have wrapped on top of us)
        if (opts.dialogs) {
            if (selectWrapper && ui.select === selectWrapper)
                ui.select = orig.select;
            if (confirmWrapper && ui.confirm === confirmWrapper)
                ui.confirm = orig.confirm;
            if (inputWrapper && ui.input === inputWrapper)
                ui.input = orig.input;
            if (editorWrapper && ui.editor === editorWrapper)
                ui.editor = orig.editor;
            if (customWrapper && ui.custom === customWrapper)
                ui.custom = orig.custom;
        }
        if (ui.setStatus === wrapper)
            ui.setStatus = orig.setStatus;
        if (widgetWrapper && ui.setWidget === widgetWrapper)
            ui.setWidget = orig.setWidget;
        delete ui.__rp;
    };
    // compat check (R1): the wrapper must be what callers see
    const ctxUi = ctx.ui;
    if (opts.dialogs &&
        (!mirrorTookEffect(ctx, ui.select) ||
            ctxUi?.confirm !== ui.confirm ||
            ctxUi?.input !== ui.input ||
            (hasEditor && ctxUi?.editor !== ui.editor))) {
        uninstall();
        warnOnce(ctx, "mirror", "RP: no se pudo interceptar los diálogos de Pi (versión incompatible); se desactiva el espejo.");
        return { uninstall: () => { }, installed: false, dialogs: false };
    }
    return { uninstall, installed: true, dialogs: opts.dialogs };
}
