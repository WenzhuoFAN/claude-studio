// What every running conversation is doing, for the projects in progress in the sidebar.
// The chat keeps only the events of the conversation on screen, this keeps a few of each one.
import type { RunEvent, RunMeta } from "../../shared/types";
import { deriveCards, deriveTasks } from "./derive.ts";
import { summarizeToolGroup } from "./toolActivity.ts";

export interface Progress {
  /** when this turn began, unless the window opened later */
  since?: number;
  /** members at work, empty while the lead works by itself */
  members: string[];
  /** tasks done if there are several, and the present step */
  text: string;
}

interface Turn {
  since?: number;
  /** delegated work of this turn */
  work: RunEvent[];
  /** the lead's latest step */
  step: string;
}

/** What decides the state of a delegated task, so that the count here is the one of the dispatch panel. */
const WORK = new Set<RunEvent["k"]>(["delegate", "task_started", "task_interrupted", "delegate_result", "task_review", "task_review_progress", "verification", "verdict"]);
const WAITING = /(^|__)(wait_delegation|wait_any|wait_all)$/;

/** The first line of a reply or a task as plain text, without the numbers of delegated tasks. */
const firstLine = (text: string) =>
  text.replace(/\[d[\w-]{6,}\]\s*/g, "").split("\n").map((l) => l.replace(/^[#*\->\s]+/, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*`]/g, "").trim()).find(Boolean)?.slice(0, 120) ?? "";

/** Files by their name alone: a row in the sidebar has no room for folders. */
const withoutFolders = (step: string) =>
  step.replace(/(?<=(?:文件|目录)（)[^（）]+/g, (paths) => paths.split("、").map((p) => p.replace(/^.*[\\/](?=[^\\/])/, "")).join("、"));

function describe({ since, work, step }: Turn): Progress {
  const cards = deriveCards(work);
  const { tasks, counts } = deriveTasks(cards);
  const open = cards.filter((c) => c.status === "running");
  const active = open.filter((c) => !c.queued);
  const now =
    active.length > 1 ? ""
    : active.length ? (active[0].mode === "discuss" ? "与副组长讨论" : firstLine(active[0].task))
    : open.length ? "任务排队中"
    : step || "思考中";
  const count = tasks.length > 1 ? `已完成 ${counts.done}/${tasks.length} 项` : "";
  return { since, members: [...new Set(active.map((c) => c.who))], text: [count, now].filter(Boolean).join(" · ") || "处理委派的任务" };
}

export class ProgressStore {
  private turns = new Map<string, Turn>();
  private shown = new Map<string, Progress>();
  private changed = new Set<string>();
  private listeners = new Set<() => void>();
  private timer?: ReturnType<typeof setTimeout>;
  private delay: number;

  constructor(delay = 300) {
    this.delay = delay;
  }

  accept(id: string, ev: RunEvent) {
    if (ev.k === "exit") {
      this.turns.delete(id);
      this.publish(id);
      return;
    }
    // A queued message is recorded in the turn before its own, which begins by confirming it.
    const begins = (ev.k === "user" && !ev.steer) || ev.k === "steer_ack";
    const lead = ev.k === "tool" || ev.k === "text";
    if (!begins && !lead && !WORK.has(ev.k)) return;
    const turn = this.turns.get(id) ?? { work: [], step: "" };
    this.turns.set(id, turn);
    if (begins) turn.since ??= ev.t;
    else if (ev.k === "text") turn.step = firstLine(ev.text) || turn.step;
    else if (ev.k === "tool") turn.step = WAITING.test(ev.name) ? "" : withoutFolders(summarizeToolGroup([ev]));
    else turn.work.push(ev.k === "delegate_result" ? { ...ev, answer: "" } : ev);
    this.publish(id);
  }

  get = (id: string) => this.shown.get(id);

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Tool calls come in bursts. The sidebar follows a few times a second. */
  private publish(id: string) {
    this.changed.add(id);
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      for (const key of this.changed) {
        const turn = this.turns.get(key);
        if (!turn) this.shown.delete(key);
        else {
          const next = describe(turn);
          if (JSON.stringify(next) !== JSON.stringify(this.shown.get(key))) this.shown.set(key, next);
        }
      }
      this.changed.clear();
      for (const listener of this.listeners) listener();
    }, this.delay);
  }
}

export const progress = new ProgressStore();

/** In progress: running, waiting for the user (an item in 待处理), or ended and not opened yet. */
export const inProgress = (run: RunMeta, pending: ReadonlySet<string>, unseen: readonly string[]) =>
  !run.archivedAt && (run.status === "running" || pending.has(run.id) || unseen.includes(run.id));

type Listed = { project: { createdAt: number }; runs: RunMeta[]; live: RunMeta[] };

/**
 * Projects in progress keep their usual order, so that nothing moves while the user goes from one to the next.
 * The others follow by last use.
 */
export function splitProjects<T extends Listed>(list: T[]): { live: T[]; rest: T[] } {
  const used = ({ project, runs }: T) => runs.reduce((at, r) => Math.max(at, r.lastAt ?? r.startedAt), project.createdAt || 0);
  return {
    live: list.filter((p) => p.live.length),
    rest: list.filter((p) => !p.live.length).map((p) => ({ p, at: used(p) })).sort((a, b) => b.at - a.at).map(({ p }) => p),
  };
}
