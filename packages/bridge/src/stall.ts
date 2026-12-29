import { statSync } from "node:fs";
import type { WaitReason } from "./delivery.js";

type Stall = Extract<WaitReason, { kind: "stalled" }>;
type Signal = "output" | "tool" | "thinking" | "compile" | "done";
interface Live {
  agentId: string;
  deep: boolean;
  since: number;
  lastOutput: number;
  lastTool: number;
  mode: Signal;
  probeAt?: number;
  warned?: boolean;
  pending?: { reason?: Stall };
  pid?: number;
  log?: string;
}
const minute = 60_000;
const watchers = new Map<string, StallWatch>();

// The adapters report activity to memory, never an extra model call or a
// polling log event. Keep the handle local; no command or output is retained.
export function heartbeat(id: string | undefined, signal: Signal, pid?: number, log?: string) {
  if (id) watchers.get(id)?.beat(id, signal, pid, log);
}

export function classifyActivity(ev: any): Signal {
  const item = ev?.item ?? ev?.content_block ?? ev?.message?.content?.[0] ?? ev?.step_update ?? ev;
  const type = String(ev?.type || ev?.event || "");
  const kind = String(item?.type || type);
  if (/completed|tool_result|tool_end|content_block_stop/.test(type + " " + kind)) return "done";
  if (/reason|thinking/.test(kind)) return "thinking";
  if (/command|tool|function_call/.test(kind)) {
    const cmd = String(item?.command ?? item?.input?.command ?? item?.input?.cmd ?? item?.name ?? "").slice(0, 512);
    return isBuild(cmd) ? "compile" : "tool";
  }
  return "output";
}

export const isBuild = (cmd: string) =>
  /\b(?:build|compile|test|check|tsc|webpack|vite|cmake|make|gradle|mvn|cargo|pytest|xcodebuild|javac|rustc|ninja|swiftc)\b/i.test(cmd);

function probeLocal(live: Live): Stall["probe"] | "progress" {
  // A log changed after the last heartbeat (buffering or a third-party
  // adapter). Give it another window even when the CLI has not flushed stdout.
  if (live.log) {
    try {
      const mtime = statSync(live.log).mtimeMs;
      if (mtime > Math.max(live.lastOutput, live.lastTool) + 1000) return "progress";
    } catch { /* No log is not proof of a dead child. */ }
  }
  if (!live.pid) return "quiet";
  try { process.kill(live.pid, 0); return "alive"; }
  catch (e: any) { return e.code === "ESRCH" ? "gone" : "quiet"; }
}

export class StallWatch {
  private live = new Map<string, Live>();
  private timer?: NodeJS.Timeout;
  private change: (id: string, reason?: Stall) => void;
  private clock: () => number;
  private probe: typeof probeLocal;
  constructor(change: (id: string, reason?: Stall) => void, clock = () => Date.now(), probe = probeLocal) {
    this.change = change;
    this.clock = clock;
    this.probe = probe;
  }

  start(id: string, agentId: string, effort?: string) {
    const now = this.clock();
    this.live.set(id, { agentId, deep: /high|max|deep|extended|ultra/i.test(effort || ""),
      since: now, lastOutput: now, lastTool: now, mode: "output" });
    watchers.set(id, this);
    if (!this.timer) this.timer = setInterval(() => this.tick(), 15_000).unref();
  }

  stop(id: string) {
    this.live.delete(id);
    watchers.delete(id);
    if (!this.live.size) { clearInterval(this.timer); this.timer = undefined; }
  }

  // Both timer callbacks and child output events run outside the request's
  // error handler. A busy local database must not take down a live worker.
  // Keep only the newest transition and retry on the ordinary local tick.
  private publish(id: string, live: Live, reason?: Stall) {
    try {
      this.change(id, reason);
      live.pending = undefined;
    } catch {
      if (!live.pending) console.warn("[dispatch] 暂时无法记录停滞状态，将在下次检查时重试");
      live.pending = { reason };
    }
  }

  beat(id: string, signal: Signal, pid?: number, log?: string) {
    const live = this.live.get(id);
    if (!live) return;
    const now = this.clock();
    if (pid) live.pid = pid;
    if (log) live.log = log;
    if (signal === "output") live.lastOutput = now;
    else {
      live.lastTool = now;
      live.mode = signal;
    }
    live.probeAt = undefined;
    if (live.warned) {
      live.warned = false;
      this.publish(id, live);
    }
  }

  tick() {
    const now = this.clock();
    for (const [id, live] of this.live) {
      if (live.pending) this.publish(id, live, live.pending.reason);
      const idle = now - Math.max(live.lastOutput, live.lastTool, live.since);
      const grace = live.mode === "compile" ? 12 : live.deep || live.mode === "thinking" ? 8 : live.mode === "tool" ? 5 : 3;
      // API progress arrives in the relay log even before a response completes.
      if (live.warned) {
        if (live.log && this.probe(live) === "progress") this.beat(id, "output");
        continue;
      }
      if (idle < grace * minute) continue;
      if (live.probeAt !== undefined && now - live.probeAt < 30_000) continue;
      const probe = this.probe(live);
      if (probe === "progress") { this.beat(id, "output"); continue; }
      if (live.probeAt === undefined || now - live.probeAt > 90_000) {
        live.probeAt = now;
        continue;
      }
      live.warned = true;
      this.publish(id, live, { kind: "stalled", agentId: live.agentId, minutes: Math.floor(idle / minute), since: now - idle, probe });
    }
  }
}
