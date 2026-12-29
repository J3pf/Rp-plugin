// gentle-pi 4.1.0 extensions/ask-user-choice.ts
//   params : { question, options:[{label,description,value}] (2..4), allowCustomResponse? }
//   result : { value, label, index /* 1-based */ } | { customResponse } | undefined (cancelled)
// gentle-pi 5.0.0 keeps both shapes and flips the free-text default: the "Type your answer" row is
// offered unless `allowCustomResponse` is false (4.x required true). `caps.freeTextByDefault` carries that.
import type { PromptContext } from "../../../shared/protocol.ts";
import { parseOptionIndex } from "../broker.ts";
import { DEFAULT_ADAPTER_CAPS, type AdapterCaps, type CustomDialogAdapter } from "./types.ts";

const MAX_PROMPT_CONTEXT_FIELD_CHARS = 500;

export function extractPromptContext(raw: unknown): PromptContext<string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const clip = (val: unknown): string | undefined => {
    if (typeof val !== "string") return undefined;
    const trimmed = val.trim();
    return trimmed ? trimmed.slice(0, MAX_PROMPT_CONTEXT_FIELD_CHARS) : undefined;
  };
  const happening = clip(obj.happening);
  const done = clip(obj.done);
  const risk = clip(obj.risk);
  const recommendation = clip(obj.recommendation);
  const ifUnanswered = clip(obj.ifUnanswered ?? obj.if_unanswered);
  if (!happening && !done && !risk && !recommendation && !ifUnanswered) return undefined;
  return {
    ...(happening ? { happening } : {}),
    ...(done ? { done } : {}),
    ...(risk ? { risk } : {}),
    ...(recommendation ? { recommendation } : {}),
    ...(ifUnanswered ? { ifUnanswered } : {}),
  };
}

interface ChoiceOption {
  label: string;
  description: string;
  value: string;
}
interface ChoiceArgs {
  question: string;
  options: ChoiceOption[];
  allowCustomResponse?: boolean;
  context?: unknown;
}

/** Mirrors the default the loaded gentle-pi applies for the free-text row. */
function freeTextAllowed(a: ChoiceArgs, caps: AdapterCaps): boolean {
  return caps.freeTextByDefault ? a.allowCustomResponse !== false : a.allowCustomResponse === true;
}

export const gentleAskUserChoice: CustomDialogAdapter = {
  tool: "ask_user_choice",
  extension: "gentle-pi",
  accepts(args) {
    const a = args as ChoiceArgs;
    return (
      !!a &&
      typeof a.question === "string" &&
      Array.isArray(a.options) &&
      a.options.length >= 2 &&
      a.options.every((o) => o && typeof o.label === "string" && typeof o.value === "string")
    );
  },
  toPrompt(args, caps: AdapterCaps = DEFAULT_ADAPTER_CAPS) {
    const a = args as ChoiceArgs;
    const context = extractPromptContext(a.context);
    return {
      kind: "select",
      title: a.question,
      ...(context ? { context } : {}),
      options: a.options.map((o, i) => ({ id: String(i), label: o.label, description: o.description })),
      allowFreeText: freeTextAllowed(a, caps),
      source: { extension: "gentle-pi", tool: "ask_user_choice", subagent: false },
      category: "question",
      danger: "low",
    };
  },
  toResult(args, answer, caps: AdapterCaps = DEFAULT_ADAPTER_CAPS) {
    const a = args as ChoiceArgs;
    const any = answer as any;
    if (any.cancelled) return undefined;
    if (Array.isArray(any.optionIds) && any.optionIds.length) {
      const idx = parseOptionIndex(any.optionIds[0]);
      const o = idx >= 0 ? a.options[idx] : undefined;
      if (o) return { value: o.value, label: o.label, index: idx + 1 };
      return undefined;
    }
    if (typeof any.text === "string" && any.text.trim() && freeTextAllowed(a, caps)) return { customResponse: any.text };
    return undefined;
  },
  fromResult(_args, result) {
    const r = result as any;
    if (r === undefined || r === null) return { cancelled: true };
    if (typeof r.customResponse === "string") return { text: r.customResponse };
    if (typeof r.index === "number") return { optionIds: [String(r.index - 1)] };
    return { cancelled: true };
  },
};
