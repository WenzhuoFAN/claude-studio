import type { RunEvent } from "./types";

/**
 * The delegated tasks of turns the lead brought to a proper end. Whatever such a turn left behind, for example a task
 * that still queued when the lead gave its answer, was dropped by the lead. The scheduler cannot tell that from a lost
 * connection and records it as interrupted, but nobody has to pick it up.
 */
export class FinishedTasks {
  private turn: string[] = [];
  private ok = false;
  private done = new Set<string>();

  accept(e: RunEvent) {
    if (e.k === "delegate") this.turn.push(e.id);
    else if (e.k === "result") this.ok = e.ok;
    else if (e.k === "exit" || e.k === "transfer") {
      if (e.k === "exit" && this.ok && e.code === 0 && !e.stopped && !e.redirect) for (const id of this.turn) this.done.add(id);
      this.turn = [];
      this.ok = false;
    }
  }

  has(id: string) {
    return this.done.has(id);
  }
}
