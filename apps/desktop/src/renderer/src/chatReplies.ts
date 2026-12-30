import type { RunEvent } from "../../shared/types";
import { splitSuggestions } from "../../shared/suggestions.ts";
import { taskState, type Activity as WorkerAct, type deriveTasks } from "./derive.ts";

export type ChatTool = { ev: Extract<RunEvent, { k: "tool" }>; result?: Extract<RunEvent, { k: "tool_result" }>; pending: boolean; endedAt?: number };

export type ChatItem =
  | { type: "user"; ev: RunEvent & { k: "user" }; acked?: boolean }
  | { type: "text"; ev: RunEvent & { k: "text" }; final?: boolean }
  | { type: "tools"; items: ChatTool[] }
  | { type: "delegate"; ev: RunEvent & { k: "delegate" }; result?: RunEvent & { k: "delegate_result" }; last?: WorkerAct; acts: number; detached?: boolean; ended?: string; endedT?: number }
  | { type: "verdict"; ev: RunEvent & { k: "verdict" } }
  | { type: "note"; ev: RunEvent & { k: "note" } }
  | { type: "result"; ev: RunEvent & { k: "result" }; start: number; aborted?: boolean; usedByReply?: boolean }
  | { type: "stderr"; seq: number; lines: string[] }
  | { type: "notice"; ev: RunEvent & { k: "notice" } }
  | { type: "exit"; ev: RunEvent & { k: "exit" }; stderr: string[] };

type Receipt = Extract<ChatItem, { type: "result" }>;
type Reply = Extract<ChatItem, { type: "text" }>;
type Process = { type: "process"; seq: number; items: ChatItem[]; tools: number; tasks: number; updates: number };
export type ChatRow = ChatItem | Process | { type: "delivery"; ev: Receipt["ev"]; files: string[] };

// Only hide the protocol lines which the lead parser displays as separate verdicts.
export function stripVerdict(text: string) {
  return text.replace(/^[ \t]*审查结论[:：][ \t]*(?:\[d[\w-]+\][ \t]*)?(?:通过|需返工|不通过).*$/gm, "").trim();
}

function findReply(turn: ChatItem[], ev: Receipt["ev"]): Reply | undefined {
  if (ev.answerSeq === null) return;
  const echo = splitSuggestions(ev.text || "").text.trim();
  // Older Claude runs sometimes stored the conclusion only in result.text.
  // Other adapters didn't echo it. Don't promote a pre-tool progress update.
  for (let i = turn.length - 1; i >= 0; i--) {
    const item = turn[i];
    if (ev.answerSeq === undefined && (item.type === "tools" || item.type === "delegate")) break;
    if (item.type !== "text" || (item.ev.who ?? "claude") !== (ev.who ?? "claude")) continue;
    if (ev.answerSeq !== undefined ? item.ev.seq === ev.answerSeq : !echo || item.ev.text.trim() === echo) return item;
  }
  if (echo) return { type: "text", ev: { k: "text", text: echo, seq: ev.seq, who: ev.who, t: ev.t } };
}

/** Some leads give the whole conclusion, tick off a list or save a file, and
 * sign off with one line. That line is the last answer, but folding the
 * conclusion away with the work would hide what the user asked for. */
function conclusionBefore(turn: ChatItem[], reply: Reply): ChatItem | undefined {
  const size = (item: Reply) => stripVerdict(item.ev.text).length;
  const closing = size(reply);
  if (closing > 200) return;
  let tools = 0;
  const end = turn.indexOf(reply);
  for (let i = (end === -1 ? turn.length : end) - 1; i >= 0; i--) {
    const item = turn[i];
    if (item.type === "tools") tools += item.items.length;
    // Real work followed, so the text was a plan or a report on the way.
    if (tools > 3 || item.type === "user" || item.type === "delegate") return;
    if (item.type === "text" && (item.ev.who ?? "claude") === (reply.ev.who ?? "claude") && size(item) >= Math.max(300, closing * 3)) return item;
  }
}

interface ReplyOptions {
  paused?: ChatItem;
  foldThrough: number;
  assignments: ReturnType<typeof deriveTasks>["byId"];
  ordinaryTools: (items: ChatTool[]) => boolean;
}

function deliveredFiles(turn: ChatItem[], assignments: ReplyOptions["assignments"]) {
  const files = new Set<string>();
  for (const item of turn) {
    if (item.type === "delegate") {
      const review = assignments.get(item.ev.id)?.card.fileReviews;
      for (const file of review ?? []) {
        if (file.status === "approved_written" || file.status === "needs_reverify") files.add(file.path);
      }
    }
    if (item.type !== "tools") continue;
    for (const { ev, result } of item.items) {
      if (!result || result.isError || !/^(Edit|Write|MultiEdit|NotebookEdit|write_to_file|replace_file_content|multi_replace_file_content|write_file|edit_file)$/.test(ev.name)) continue;
      if (ev.summary && !ev.summary.startsWith("{")) files.add(ev.summary);
    }
  }
  return [...files];
}

function canFold(item: ChatItem, options: ReplyOptions) {
  if (item.type === "text") return !item.ev.text.includes("⚠");
  if (item.type === "tools") return !item.items.some(t => t.result?.isError) && options.ordinaryTools(item.items);
  if (item.type === "verdict") return item.ev.pass;
  if (item.type !== "delegate") return false;
  const card = options.assignments.get(item.ev.id)?.card;
  return !!card && taskState(card).tone === "done";
}

/** Only completed turns are condensed. Keep user input, warnings and actions
 * in order, starting another disclosure after each of them. */
export function groupReplies(items: ChatItem[], options: ReplyOptions): ChatRow[] {
  const rows: ChatRow[] = [];
  let cursor = 0;
  for (let i = 0; i < items.length; i++) {
    const receipt = items[i];
    if (receipt.type !== "result" || !receipt.ev.ok || receipt.aborted || options.paused === receipt || receipt.ev.seq > options.foldThrough) continue;
    const turn = items.slice(receipt.start, i);
    const reply = findReply(turn, receipt.ev);
    const files = reply ? [] : deliveredFiles(turn, options.assignments);
    // A page can start between the answer and the receipt. Never substitute
    // an unrelated reply or claim a delivery without evidence.
    if (!reply && receipt.ev.answerSeq !== null && !files.length) continue;
    // The user can queue another message between the last answer and the
    // process receipt. Keep it below the answer it could not have prompted.
    const queued = reply ? turn.findIndex(item => item.type === "user" && item.ev.seq > reply.ev.seq) : -1;
    const next = queued === -1 ? [] : turn.splice(queued);
    for (; cursor < receipt.start; cursor++) rows.push(items[cursor]);
    // When the verdict itself is the entire answer, retain the lead's
    // wording and avoid displaying the extracted status a second time.
    const verdictOnly = reply && !stripVerdict(reply.ev.text);
    const conclusion = reply && conclusionBefore(turn, reply);
    let group: Process | undefined;
    for (const item of turn) {
      if (item === reply || (item.type === "text" && !stripVerdict(item.ev.text))) continue;
      if (verdictOnly && item.type === "verdict" && item.ev.seq > reply.ev.seq) continue;
      if (item === conclusion || !canFold(item, options)) {
        rows.push(item);
        group = undefined;
        continue;
      }
      if (!group) {
        const seq = item.type === "tools" ? item.items[0].ev.seq : item.type === "stderr" ? item.seq : item.ev.seq;
        group = { type: "process", seq, items: [], tools: 0, tasks: 0, updates: 0 };
        rows.push(group);
      }
      group.items.push(item);
      if (item.type === "tools") group.tools += item.items.length;
      else if (item.type === "delegate") group.tasks++;
      else if (item.type === "text") group.updates++;
    }
    rows.push(reply ? { ...reply, final: true } : { type: "delivery", ev: receipt.ev, files });
    rows.push(reply?.ev.seq === receipt.ev.seq ? { ...receipt, usedByReply: true } : receipt);
    for (const item of next) rows.push(item);
    cursor = i + 1;
  }
  for (; cursor < items.length; cursor++) rows.push(items[cursor]);
  return rows;
}
