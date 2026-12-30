// What an item of 待我处理 asks of the user, in plain words. The title of delegated work is the instruction one
// agent wrote for another, which says nothing about that.
import type { ActionItem } from "../../shared/actions";
import { who } from "./derive";

/** One sentence for alike items of a conversation. */
export function needText(item: ActionItem, count = 1): string {
  const tasks = count > 1 ? count + " 项任务" : item.who ? who(item.who).name + " 的任务" : "任务";
  if (item.key === "coordination") return item.title;
  switch (item.kind) {
    case "approval": return "等你批准：" + item.title;
    case "question": return "组长在问：" + item.title;
    case "review": return count > 1 ? count + " 份改动等你审查" : "改动做好了，等你审查";
    case "interrupted": return item.taskId ? tasks + "做到一半中断了，可以接着做" : "对话中断了，可以接着做";
    case "verification": return item.manualHold ? tasks + "多次返工仍未通过，等你决定" : item.stale ? tasks + "验证后又改过文件，需要重新验证" : tasks + "没有通过验证";
    case "failed": return tasks + "没有完成" + (count === 1 && item.detail ? "：" + item.detail : "");
    case "conflict": return tasks + "在等别处用完文件";
    case "stall": return tasks + "很久没有新进展";
    case "quota": return item.quotaPause?.state === "scheduled" ? "额度用完了，恢复后会自动接着做" : "额度恢复后没有自动接上，等你核对";
  }
}

/** What the user presses to get there. */
export const NEED_ACTION: Record<ActionItem["kind"], string> = {
  approval: "去审批", question: "去回复", review: "去审查", interrupted: "继续任务", verification: "查看验证",
  failed: "查看原因", conflict: "查看任务", stall: "查看任务", quota: "查看安排",
};

export interface Need {
  runId: string;
  /** the most urgent item, which decides colour, words and button */
  item: ActionItem;
  /** items of the same kind, this one included */
  alike: number;
  /** items of other kinds */
  others: number;
  blocked: number;
}

/** One entry per conversation, in the order of its most urgent item. */
export function needsByRun(items: ActionItem[]): Need[] {
  const runs = new Map<string, Need>();
  for (const item of items) {
    const key = item.key === "coordination" ? item.runId + ":coordination" : item.runId;
    const need = runs.get(key);
    if (!need) runs.set(key, { runId: item.runId, item, alike: 1, others: 0, blocked: item.blocked });
    else {
      need.blocked += item.blocked;
      if (need.item.kind === item.kind) need.alike++;
      else need.others++;
    }
  }
  return [...runs.values()];
}

/** An agent's instruction as a label: without the heading the app puts before a talk with the deputy. */
export const taskLabel = (title: string) => title.replace(/^\[组长·副组长讨论\]\s*(你是这个工作组的副组长。.*?字以内）：)?/s, "与副组长讨论：").trim();
