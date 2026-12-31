// The bridge announces per-task log files in a turn-specific stream.
// Never enumerate the run directory or match a prompt against historical tasks.
import { closeSync, openSync, readSync, fstatSync } from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { RunEventBody, Worker } from "../shared/types";

type Emit = (body: RunEventBody | { k: "task_collected"; id: string } | { k: "steer_read"; id: string }) => void;
const clip = (s: string, n = 220) => {
  const one = String(s ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return one.length > n ? one.slice(0, n) + "…" : one;
};

/** Codex runs shell commands as `powershell.exe -Command "<script>"`; show just the script. */
function codexCommand(cmd: string): string {
  const dq = cmd.match(/-Command\s+"([\s\S]*)"\s*$/);
  if (dq) return clip(dq[1].replace(/\\"/g, '"'));
  const sq = cmd.match(/-Command\s+'([\s\S]*)'\s*$/);
  if (sq) return clip(sq[1].replace(/''/g, "'"));
  return clip(cmd);
}

class Cursor {
  offset = 0;
  decoder = new StringDecoder("utf8");
  partial = "";
  read(file: string, accept: (line: string) => void, drain = false) {
    let fd;
    try {
      fd = openSync(file, "r");
      const size = fstatSync(fd).size;
      while (this.offset < size) {
        const bytes = Buffer.allocUnsafe(Math.min(size - this.offset, 512 * 1024));
        const n = readSync(fd, bytes, 0, bytes.length, this.offset);
        if (!n) break;
        this.offset += n;
        const lines = (this.partial + this.decoder.write(bytes.subarray(0, n))).split("\n");
        this.partial = lines.pop() ?? "";
        for (const line of lines) if (line) accept(line);
        if (!drain) break;
      }
    } catch (err: any) {
      if (err.code !== "ENOENT") throw err;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
}
interface FileState {
  cursor: Cursor;
  who: Worker;
  delegateId: string;
  tokens?: number;
}

export class WorkerTail {
  private stream = new Cursor();
  private files = new Map<string, FileState>();
  private timer: NodeJS.Timeout | null = null;
  private runDir: string;
  private emit: Emit;
  private turn: string;
  private claudeQuota?: (info: unknown, at: number) => void;
  constructor(runDir: string, emit: Emit, turn: string, claudeQuota?: (info: unknown, at: number) => void) {
    this.claudeQuota = claudeQuota;
    this.runDir = runDir;
    this.emit = emit;
    this.turn = turn;
  }
  start() {
    this.timer = setInterval(() => this.flush(), 350);
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.flush(true);
  }

  flush(final = false) {
    try {
      this.stream.read(
        path.join(this.runDir, "tasks-" + this.turn + ".jsonl"),
        (line) => {
          let ev;
          try {
            ev = JSON.parse(line);
          } catch {
            return;
          }
          if (typeof ev.id !== "string") return;
          if (ev.k === "worker_tokens") {
            if (Number.isSafeInteger(ev.tokens) && ev.tokens >= 0)
              this.emit({ k: "worker_tokens", id: ev.id, tokens: ev.tokens });
            return;
          }
          if (ev.k === "log") {
            // An API member announces the same append-only log on every model call.
            if (typeof ev.file === "string" && !this.files.has(ev.file) && path.basename(ev.file) === ev.file && ev.file.endsWith(".jsonl"))
              this.files.set(ev.file, { cursor: new Cursor(), who: ev.who, delegateId: ev.id });
            return;
          }
          if (!["delegate", "task_wait", "task_responsive", "task_suspended", "task_started", "delegate_detached", "delegate_result", "task_collected", "steer_read", "task_review_progress", "task_review", "verification", "rework"].includes(ev.k)) return;
          if (ev.k === "delegate_result") this.logs(true, ev.id);
          this.emit(ev);
        },
        true,
      );
      this.logs(final);
    } catch (e) {
      this.emit({ k: "stderr", text: "任务日志读取失败 " + String(e) });
    }
  }

  private logs(final: boolean, id?: string) {
    for (const [name, st] of this.files) {
      if (id && st.delegateId !== id) continue;
      st.cursor.read(path.join(this.runDir, name), (line) => this.line(st, line), final);
      if (final) this.files.delete(name);
    }
  }

  private line(st: FileState, line: string) {
    let rec: any;
    try {
      rec = JSON.parse(line);
    } catch {
      return;
    }
    const id = st.delegateId;
    if (!id) return;
    const out = (kind: "cmd" | "tool" | "say" | "file" | "error", text: string) => text && this.emit({ k: "worker", id, who: st.who, kind, text });

    if (rec.kind === "timeout") return out("error", `超时（${rec.afterSec}s），已结束进程`);
    // DeepSeek command supervision (bridge cmdpolicy): one line per command with its verdict.
    if (rec.kind === "cmd_check") {
      const c = clip(String(rec.command ?? ""), 200);
      if (rec.verdict === "block") return out("error", `⛔ 拦截：${c}${rec.reason ? ` — ${rec.reason}` : ""}`);
      if (rec.verdict === "review") return out("cmd", `❓ 需复查：${c}${rec.reason ? ` — ${rec.reason}` : ""}`);
      return out("cmd", `✓ ${c}`);
    }
    if (rec.kind === "abort") return out("error", `已终止 DeepSeek：${clip(String(rec.reason ?? ""), 200)}`);
    if (rec.kind === "sandbox_acl") return out("error", "DeepSeek 无法在隔离副本中准备沙箱，命令未执行");
    // A delegated Claude reports the same limits as a lead. Its log can be
    // tailed later than a newer live read, so retain the runner's timestamp.
    if (st.who === "claude" && rec.kind === "event" && rec.ev?.type === "rate_limit_event") {
      const at = Date.parse(rec.t);
      if (Number.isFinite(at) && at <= Date.now()) this.claudeQuota?.(rec.ev.rate_limit_info, at);
      return;
    }
    // Registry agents (not codex / deepseek): show plain output lines as they come.
    if (st.who !== "codex" && st.who !== "deepseek") {
      if (rec.kind === "stdout") out("say", clip(rec.line));
      else if (rec.kind === "event") out("say", clip(JSON.stringify(rec.ev), 160));
      return;
    }
    if (rec.kind !== "event") return;
    const ev = rec.ev;
    if (st.who === "codex") {
      const it = ev?.item;
      if (ev?.type === "item.started" && it?.type === "command_execution") out("cmd", codexCommand(it.command ?? ""));
      else if (ev?.type === "item.completed" && it?.type === "command_execution" && it.exit_code && it.exit_code !== 0) out("error", `命令退出码 ${it.exit_code}`);
      else if (ev?.type === "item.completed" && it?.type === "agent_message") out("say", clip(it.text));
      else if (ev?.type === "item.completed" && it?.type === "file_change") {
        const files = (it.changes ?? []).map((c: any) => `${c.kind === "add" ? "+" : c.kind === "delete" ? "-" : "~"} ${path.basename(String(c.path ?? ""))}`);
        out("file", files.join("  "));
      } else if (ev?.type === "turn.failed") out("error", clip(ev.error?.message ?? "turn failed"));
    } else {
      if (ev?.type === "status" && ev.phase === "step_end" && ev.usage) {
        const total = (st.tokens ?? 0) + (ev.usage.totalTokens ?? 0);
        st.tokens = total;
        this.emit({ k: "worker_tokens", id, tokens: total });
        return;
      }
      if (ev?.type === "tool_call" && /^(pwsh|powershell|bash|shell|sh|cmd|exec|run)$/i.test(String(ev.tool ?? "")) && ev.input?.command) {
        return; // shown by its cmd_check record
      } else if (ev?.type === "tool_result" && ev.error?.code === "SANDBOX_PREPARATION_FAILED") {
        return; // shown by the sandbox_acl record
      } else if (ev?.type === "tool_call") {
        const inp = ev.input ?? {};
        const target = inp.command ?? inp.file_path ?? inp.path ?? inp.pattern ?? "";
        const isWrite = /write|edit|patch/i.test(String(ev.tool));
        out(isWrite ? "file" : "tool", `${ev.tool} ${clip(isWrite ? path.basename(String(target)) : String(target), 180)}`);
      } else if (ev?.type === "tool_result" && ev.status === "error") out("error", clip(ev.result ?? "", 180));
      else if (ev?.type === "text") out("say", clip(ev.text));
    }
  }
}
