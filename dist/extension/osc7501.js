const MAX_MSG_BYTES = 512;
export function shouldEmitOsc7501(env = process.env, isTTY = Boolean(process.stdout?.isTTY)) {
    if (!isTTY)
        return false;
    if (env.REX_BLOCK)
        return true;
    const termProgram = (env.TERM_PROGRAM ?? "").trim().toLowerCase();
    return termProgram === "rex" || termProgram === "ghostty";
}
function sanitizeToken(raw) {
    return (raw ?? "").replace(/[^A-Za-z0-9._-]/g, "").slice(0, 64);
}
function encodeMsg(raw) {
    if (!raw)
        return null;
    const singleLine = raw.replace(/[\r\n\u0000-\u001f\u007f]+/g, " ").trim();
    if (!singleLine)
        return null;
    let buf = Buffer.from(singleLine, "utf8");
    if (buf.length > MAX_MSG_BYTES) {
        let end = MAX_MSG_BYTES;
        while (end > 0 && (buf[end] & 0xc0) === 0x80) {
            end--;
        }
        buf = buf.subarray(0, end);
    }
    return buf.length > 0 ? buf.toString("base64") : null;
}
export function formatOsc7501(payload) {
    const parts = [`state=${payload.state}`];
    if (payload.state === "blocked" && payload.kind) {
        parts.push(`kind=${payload.kind}`);
    }
    const app = sanitizeToken(payload.app);
    if (app)
        parts.push(`app=${app}`);
    if (payload.state !== "clear") {
        const encoded = encodeMsg(payload.msg);
        if (encoded)
            parts.push(`msg=${encoded}`);
    }
    return `\x1b]7501;${parts.join(":")}\x1b\\`;
}
export class Osc7501Emitter {
    enabled;
    app;
    writeFn;
    lastSeq = "";
    constructor(opts = {}) {
        this.enabled = opts.enabled ?? shouldEmitOsc7501();
        this.app = sanitizeToken(opts.app) || "pi";
        this.writeFn = opts.write ?? ((seq) => {
            try {
                process.stdout.write(seq);
            }
            catch {
                /* ignore broken pipe */
            }
        });
    }
    emitStatus(status, msg, kind) {
        if (!this.enabled)
            return;
        const state = status === "waiting_input"
            ? "blocked"
            : status === "working"
                ? "working"
                : status === "done"
                    ? "done"
                    : status === "error"
                        ? "error"
                        : "idle";
        const seq = formatOsc7501({
            state,
            kind: state === "blocked" ? kind : undefined,
            app: this.app,
            msg: state === "idle" ? undefined : msg,
        });
        if (seq === this.lastSeq)
            return;
        this.lastSeq = seq;
        this.writeFn(seq);
    }
    clear() {
        if (!this.enabled)
            return;
        const seq = formatOsc7501({ state: "clear", app: this.app });
        if (seq === this.lastSeq)
            return;
        this.lastSeq = seq;
        this.writeFn(seq);
    }
}
