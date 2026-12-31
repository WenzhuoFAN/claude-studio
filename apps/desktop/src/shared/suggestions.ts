// 建议指令: the instruction that moves the user's project on best, offered under the reply and typed with Tab.
// One decision made by the lead, not a list to choose from. The lead writes it itself, so no extra model request is
// needed: a ```next-steps block at the end of its final answer, which is taken out before the reply is stored or shown.
import type { RunEvent } from "./types";

const MAX_LENGTH = 300;

// Sent with every turn and part of the lead prompt budget (test/claude-prompt.test.mjs), hence this short.
export const SUGGEST_RULES =
  "\nEnd final answer (if format is free) with\n```next-steps\none line, user's voice: the order that now advances the whole project goal most. Decide yourself. Concrete, no options or questions\n```\nOmit if nothing is left.\n";

const FENCE = /^[ \t]*```next-steps[ \t]*\r?\n([\s\S]*?)(?:^[ \t]*```[ \t]*$|(?![\s\S]))/gm;

/** A lead that lists several all the same has put its choice first. */
function first(lines: string[]): string | undefined {
  return lines
    .map((l) => l.trim().replace(/^(?:[-*•]|\d+[.、)])\s*/, "").replace(/^「([^「」]*)」$/, "$1").trim())
    .find((l) => l && l.length <= MAX_LENGTH);
}

/** The reply without its block. A reply that is nothing but the block stays as it is. */
export function splitSuggestions(raw: string): { text: string; suggestions?: string[] } {
  if (!raw.includes("```next-steps")) return { text: raw };
  let block = "";
  const text = raw.replace(FENCE, (_all, body: string) => ((block = body), "")).replace(/\n{3,}/g, "\n\n").trim();
  if (!text) return { text: raw };
  const suggestion = first(block.split("\n"));
  return suggestion ? { text, suggestions: [suggestion] } : { text };
}

/** Replies without a block (older conversations, or a model that left it out): the wording the reply itself asks for, as in 告诉我「直接上线」. Between several the user has to choose, so none is offered. */
function quoted(text: string): string | undefined {
  const offer = /(?:告诉我|回复我?|回我|跟我说|对我说|发送)[ \t]*(?:一声|一句)?[ \t]*[:：]?[ \t]*\**((?:「[^「」\n]{1,60}」\**(?:[ \t]*(?:或者?|还是|、|\/|，)[ \t]*\**(?=「))?)+)/g;
  const last = [...text.matchAll(offer)].at(-1);
  const offers = last ? [...last[1].matchAll(/「([^「」]+)」/g)] : [];
  return offers.length === 1 ? first([offers[0][1]]) : undefined;
}

/** The suggestion of the latest finished turn. seq identifies the reply it belongs to. */
export function latestSuggestion(events: RunEvent[]): { seq: number; text: string } | undefined {
  let answerSeq: number | undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.k === "transfer" || e.k === "user" || (e.k === "exit" && (e.stopped || e.code !== 0))) return;
    if (e.k === "result") {
      if (!e.ok || e.answerSeq === null || answerSeq !== undefined) return;
      answerSeq = e.answerSeq;
    }
    if (e.k !== "text" || (answerSeq !== undefined && e.seq !== answerSeq)) continue;
    // Up to v2.9.2 the lead listed the options of a question here. One of several is not a decision.
    const [text = quoted(e.text), ...others] = e.suggestions ?? [];
    if (others.length) return;
    return text ? { seq: e.seq, text } : undefined;
  }
}
