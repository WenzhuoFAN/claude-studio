// One turn of a ChatGPT lead over `codex app-server`. `codex exec` reads its input once, the server takes further
// messages while the turn is running (turn/steer). Its events are handed on in the form of `codex exec --json`, so
// both ways share one reader.
import type { Writable } from "node:stream";

export interface CodexTurn {
  /** thread to continue */
  session?: string;
  cwd: string;
  model?: string;
  /** config.toml keys, dotted. The sandbox belongs in here: as a parameter of its own it marks the folder as trusted in the user's config. */
  config: Record<string, unknown>;
  prompt: string;
}

interface Handlers {
  /** one event as `codex exec --json` prints it */
  event: (event: Record<string, unknown>) => void;
  /** the turn is running and takes messages */
  ready: () => void;
  /** the model has got this message */
  read: (sid: string) => void;
  /** nothing was sent to the model yet: the same turn can still run another way */
  refused: (reason: string) => void;
  done: () => void;
}

const snake = (name: string) => name.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase());
const input = (text: string) => [{ type: "text", text, text_elements: [] }];

export class CodexServer {
  private last = 0;
  private replies = new Map<number, (result: any, error?: string) => void>();
  private thread = "";
  private turn = "";
  private usage: Record<string, unknown> | undefined;
  /** Messages the server has accepted. The first entry is the request itself. */
  private sent: string[] = [""];
  /** The turn is over, whatever becomes of the process. */
  finished = false;
  private stdin: Writable;
  private on: Handlers;

  constructor(stdin: Writable, on: Handlers) {
    this.stdin = stdin;
    this.on = on;
  }

  start({ session, cwd, model, config, prompt }: CodexTurn) {
    const { on } = this;
    this.call("initialize", { clientInfo: { name: "starweave_studio", title: "Starweave Studio", version: "1" }, capabilities: null }, (_, error) => {
      if (error !== undefined) return on.refused(error);
      this.write({ method: "initialized" });
      const params = { cwd, approvalPolicy: "never", config, ...(model ? { model } : {}) };
      this.call(session ? "thread/resume" : "thread/start", session ? { ...params, threadId: session, excludeTurns: true } : params, (opened, failed) => {
        this.thread = opened?.thread?.id ?? "";
        if (!this.thread) return on.refused(failed ?? "没有会话编号");
        this.call("turn/start", { threadId: this.thread, input: input(prompt) }, (started, rejected) => {
          if (rejected !== undefined) return on.refused(rejected);
          this.begin(started?.turn?.id);
        });
      });
    });
  }

  /** False: the turn does not take messages (yet, or any more). An accepted one is confirmed by `read`. */
  steer(sid: string, text: string): boolean {
    if (!this.turn) return false;
    this.sent.push(sid);
    this.call("turn/steer", { threadId: this.thread, expectedTurnId: this.turn, clientUserMessageId: sid, input: input(text) }, (_, error) => {
      if (error !== undefined) this.sent = this.sent.filter((id) => id !== sid);
    });
    return true;
  }

  private begin(id?: string) {
    if (this.turn || !id) return;
    this.turn = id;
    this.on.event({ type: "thread.started", thread_id: this.thread });
    this.on.ready();
  }

  private write(message: object) {
    if (!this.stdin.destroyed && !this.stdin.writableEnded) this.stdin.write(JSON.stringify(message) + "\n");
  }

  private call(method: string, params: object, reply: (result: any, error?: string) => void) {
    this.replies.set(++this.last, reply);
    this.write({ id: this.last, method, params });
  }

  line(raw: string) {
    let message: any;
    try {
      message = JSON.parse(raw);
    } catch {
      return; // nothing but messages belongs on this channel
    }
    const { id, method, params } = message;
    if (method && id !== undefined) {
      // Approvals and questions to the user. Without a window for them `codex exec` declines as well.
      return this.write({ id, error: { code: -32601, message: "not available in this client" } });
    }
    if (!method) {
      const reply = this.replies.get(id);
      this.replies.delete(id);
      return reply?.(message.result, message.error ? String(message.error.message ?? "error") : undefined);
    }
    // Threads of Codex's own sub-agents report here too.
    if (this.thread && params?.threadId && params.threadId !== this.thread) return;
    if (method === "turn/started") this.begin(params.turn?.id);
    else if (method === "thread/tokenUsage/updated") this.usage = params.tokenUsage?.total;
    else if (method === "item/started" || method === "item/completed") this.item(method === "item/completed", params.item ?? {});
    else if (method === "turn/completed") {
      this.turn = "";
      this.finished = true;
      const { status, error } = params.turn ?? {};
      const total = this.usage;
      const usage = total && Object.fromEntries(Object.entries(total).map(([k, v]) => [snake(k), v]));
      if (status === "completed") this.on.event({ type: "turn.completed", usage });
      else this.on.event({ type: "turn.failed", usage, error: { message: [error?.message, error?.additionalDetails].filter(Boolean).join("\n") || "turn " + status } });
      this.on.done();
    } else if (method === "error" && params.willRetry) this.on.event({ type: "error", message: params.error?.message });
  }

  private item(completed: boolean, item: any) {
    if (item.type === "userMessage") {
      if (!completed || !this.sent.length) return;
      // Older servers do not repeat the id. They keep the order.
      const at = Math.max(0, this.sent.indexOf(item.clientId ?? ""));
      const [sid] = this.sent.splice(at, 1);
      if (sid) this.on.read(sid);
      return;
    }
    const { type, exitCode, aggregatedOutput, ...rest } = item;
    this.on.event({
      type: completed ? "item.completed" : "item.started",
      item: { ...rest, type: snake(type ?? ""), exit_code: exitCode, aggregated_output: aggregatedOutput },
    });
  }
}
