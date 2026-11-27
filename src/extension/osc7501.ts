// OSC 7501 Program Status Protocol emitter for Rex / Ghostty terminals.
// Spec: ESC ] 7501 ; key=value[:key=value...] ESC \
import type { AgentStatus } from "../shared/protocol.ts";

export type Osc7501State = "idle" | "working" | "blocked" | "done" | "error" | "clear";
export type Osc7501BlockedKind = "permission" | "question" | "auth";

export interface Osc7501Payload {
  state: Osc7501State;
  kind?: Osc7501BlockedKind;
  app?: string;
  msg?: string;
}

const MAX_MSG_BYTES = 512;

export function shouldEmitOsc7501(
  env: NodeJS.ProcessEnv = process.env,
  isTTY: boolean = Boolean(process.stdout?.isTTY),
): boolean {
  if (!isTTY) return false;
  if (env.REX_BLOCK) return true;
  const termProgram = (env.TERM_PROGRAM ?? "").trim().toLowerCase();
  return termProgram === "rex" || termProgram === "ghostty";
}

function sanitizeToken(raw: string | undefined): string {
  return (raw ?? "").replace(/[^A-Za-z0-9._-]/g, "").slice(0, 64);
}

function encodeMsg(raw: string | undefined): string | null {
  if (!raw) return null;
  const singleLine = raw.replace(/[\r\n\u0000-\u001f\u007f]+/g, " ").trim();
  if (!singleLine) return null;
  let buf = Buffer.from(singleLine, "utf8");
  if (buf.length > MAX_MSG_BYTES) {
    let end = MAX_MSG_BYTES;
    while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
      end--;
    }
    buf = buf.subarray(0, end);
  }
  return buf.length > 0 ? buf.toString("base64") : null;
}

export function formatOsc7501(payload: Osc7501Payload): string {
  const parts: string[] = [`state=${payload.state}`];
  if (payload.state === "blocked" && payload.kind) {
    parts.push(`kind=${payload.kind}`);
  }
  const app = sanitizeToken(payload.app);
  if (app) parts.push(`app=${app}`);
  if (payload.state !== "clear") {
    const encoded = encodeMsg(payload.msg);
    if (encoded) parts.push(`msg=${encoded}`);
  }
  return `\x1b]7501;${parts.join(":")}\x1b\\`;
}

export interface Osc7501EmitterOptions {
  enabled?: boolean;
  app?: string;
  write?: (seq: string) => void;
}

export class Osc7501Emitter {
  private readonly enabled: boolean;
  private readonly app: string;
  private readonly writeFn: (seq: string) => void;
  private lastSeq = "";

  constructor(opts: Osc7501EmitterOptions = {}) {
    this.enabled = opts.enabled ?? shouldEmitOsc7501();
    this.app = sanitizeToken(opts.app) || "pi";
    this.writeFn = opts.write ?? ((seq) => {
      try {
        process.stdout.write(seq);
      } catch {
        /* ignore broken pipe */
      }
    });
  }

  emitStatus(status: AgentStatus, msg?: string, kind?: Osc7501BlockedKind): void {
    if (!this.enabled) return;
    const state: Osc7501State =
      status === "waiting_input"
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
    if (seq === this.lastSeq) return;
    this.lastSeq = seq;
    this.writeFn(seq);
  }

  clear(): void {
    if (!this.enabled) return;
    const seq = formatOsc7501({ state: "clear", app: this.app });
    if (seq === this.lastSeq) return;
    this.lastSeq = seq;
    this.writeFn(seq);
  }
}
