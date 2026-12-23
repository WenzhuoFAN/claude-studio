// 建议指令: what the user will most likely want to say next, offered under the reply and typed with Tab.
// The lead writes them itself, so no extra model request is needed: a ```next-steps block at the end of its
// final answer, which is taken out of the text before the reply is stored or shown.
import type { RunEvent } from "./types";

const MAX = 3;
const MAX_LENGTH = 300;

export const SUGGEST_RULES =
  "\n[建议指令] If the final answer leaves the user a choice or next step, end it with a ```next-steps fence: 1-3 lines, each a self-contained reply in the user's voice and language, " +
  "safest first. The app hides it and offers the lines as input. Omit it in progress updates, if nothing is pending or the user fixed the output format.\n";

const FENCE = /^[ \t]*```next-steps[ \t]*\r?\n([\s\S]*?)(?:^[ \t]*```[ \t]*$|(?![\s\S]))/gm;

function clean(lines: string[]): string[] {
  const out = lines
    .map((l) => l.trim().replace(/^(?:[-*•]|\d+[.、)])\s*/, "").replace(/^「([^「」]*)」$/, "$1").trim())
    .filter((l) => l && l.length <= MAX_LENGTH);
  return [...new Set(out)].slice(0, MAX);
}

/** The reply without its block. A reply that is nothing but the block stays as it is. */
export function splitSuggestions(raw: string): { text: string; suggestions?: string[] } {
  if (!raw.includes("```next-steps")) return { text: raw };
  let block = "";
  const text = raw.replace(FENCE, (_all, body: string) => ((block = body), "")).replace(/\n{3,}/g, "\n\n").trim();
  if (!text) return { text: raw };
  const suggestions = clean(block.split("\n"));
  return suggestions.length ? { text, suggestions } : { text };
}

/** Replies without a block (older conversations, or a model that left it out): wording the reply itself offers, as in 告诉我「模拟部署」或「直接上线」. */
function quoted(text: string): string[] {
  const offer = /(?:告诉我|回复我?|回我|跟我说|对我说|发送)[ \t]*(?:一声|一句)?[ \t]*[:：]?[ \t]*\**((?:「[^「」\n]{1,60}」\**(?:[ \t]*(?:或者?|还是|、|\/|，)[ \t]*\**(?=「))?)+)/g;
  const last = [...text.matchAll(offer)].at(-1);
  return last ? clean([...last[1].matchAll(/「([^「」]+)」/g)].map((m) => m[1])) : [];
}

/** Suggestions of the latest finished turn. seq identifies the reply they belong to. */
export function latestSuggestions(events: RunEvent[]): { seq: number; items: string[] } | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.k === "user" || (e.k === "exit" && (e.stopped || e.code !== 0))) return;
    if (e.k !== "text") continue;
    const items = e.suggestions ?? quoted(e.text);
    return items.length ? { seq: e.seq, items } : undefined;
  }
}
