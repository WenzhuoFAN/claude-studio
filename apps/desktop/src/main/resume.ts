// 「继续上次的任务」: the message that continues an interrupted conversation (app quit / crash / restart).
// Built from what is on disk: the board's last step, the worker logs of delegations that never got a result
// (with the Codex thread / Antigravity conversation they can be continued in), and the files in the
// project folder that changed since the last turn started. Claude's own session is continued with --resume.
import { reverseLines } from "./history";
import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { readBoard } from "../../../../packages/bridge/src/board";
import type { RunEvent, RunMeta } from "../shared/types";
import { RUNS, boardPath } from "./paths";

interface Cut {
  agent: string;
  task: string;
  resumeId?: string;
}

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "out", ".next", ".cache", ".venv", "venv", "__pycache__", "target", ".npm-cache"]);

/** Delegations whose worker log has a call but no result / timeout / cancel record. */
function interruptedDelegations(runDir: string, since: number): Cut[] {
  const out: Cut[] = [];
  let files: string[] = [];
  try {
    files = readdirSync(runDir).filter((f) => /_[\w-]+\.jsonl$/.test(f) && f !== "events.jsonl" && f !== "claude.jsonl");
  } catch {
    return out;
  }
  for (const f of files.sort()) {
    let call: any = null;
    let resumeId: string | undefined;
    let claudeSession: string | undefined;
    try {
      const file = path.join(runDir, f);
      if (statSync(file).mtimeMs < since) continue;
      // Most worker logs are already finished. Their last record is enough.
      for (const line of reverseLines(file)) {
        let j: any;
        try {
          j = JSON.parse(line);
        } catch {
          continue;
        }
        if (j?.kind === "call") {
          call = j;
          break;
        }
        if (j?.kind === "result" || j?.kind === "timeout" || j?.kind === "cancelled") break;
        if (j?.kind === "event") {
          const ev = j.ev ?? {};
          // Codex: {"type":"thread.started","thread_id":…}; Antigravity: {"event":"init","conversation_id":…}
          const id = ev.thread_id ?? ev.conversation_id ?? ev.init?.conversation_id ?? ev.step_update?.conversation_id;
          // Scanning backwards, the earliest valid session wins.
          if (typeof id === "string" && /^[\w-]{8,80}$/.test(id)) resumeId = id;
          if (typeof ev.session_id === "string" && /^[\w-]{8,80}$/.test(ev.session_id)) claudeSession = ev.session_id;
        }
      }
    } catch {
      continue;
    }
    if (!call || !(Date.parse(call.t) >= since)) continue;
    if (call.agent === "claude") resumeId ??= claudeSession;
    // An isolated worker session refers to a disposable working directory. Never resume it in the original project.
    const task = String(call.task ?? "");
    out.push({
      agent: String(call.agent ?? "?"),
      task: call.isolated ? task.replaceAll(String(call.cwd), "当前工作目录") : task,
      resumeId: call.isolated ? undefined : resumeId,
    });
  }
  return out;
}

/** Files under dir changed after `since` (relative paths, newest first, at most `max`). */
export function changedSince(dir: string, since: number, max = 30): string[] {
  const hits: { p: string; t: number }[] = [];
  let seen = 0;
  const walk = (d: string, depth: number) => {
    if (depth > 8 || seen > 20000) return;
    let ents: import("node:fs").Dirent[] = [];
    try {
      ents = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      seen++;
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) walk(p, depth + 1);
      } else if (e.isFile()) {
        try {
          const t = statSync(p).mtimeMs;
          if (t >= since) hits.push({ p: path.relative(dir, p), t });
        } catch {
          /* gone */
        }
      }
    }
  };
  walk(dir, 0);
  return hits.sort((a, b) => b.t - a.t).slice(0, max).map((h) => h.p);
}

const WHO: Record<string, string> = { codex: "Codex", deepseek: "DeepSeek", gemini: "Gemini", claude: "Claude" };
/** The delegated task without the bridge's worker preamble / extra-paths note. */
const taskText = (t: string) => {
  const i = t.lastIndexOf("[Subtask]\n");
  return i >= 0 ? t.slice(i + "[Subtask]\n".length) : t.replace(/^\[(Role|Extra paths)\][\s\S]*?\n\n/, "");
};
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + "…" : s);

/** The checkpoint message for an interrupted conversation. */
export function resumeMessage(meta: RunMeta, events: RunEvent[], { quotaHandoff = false } = {}): string {
  const head = quotaHandoff ? "前任组长停下时的情况：" : "[中断后继续] 上一轮在中途被中断了（应用被关闭、崩溃或电脑重启），现在接着做。中断时的情况：";
  const runDir = path.join(RUNS, meta.id);
  // start of the turn that was cut off: the last user message (or steering) before the end
  const lastUser = [...events].reverse().find((e) => e.k === "user") as any;
  const turnStart = Number(lastUser?.t) || meta.startedAt;
  const cuts = interruptedDelegations(runDir, turnStart - 60_000);
  let step = "";
  try {
    if (meta.projectId) step = readBoard(boardPath(meta.projectId)).conversations?.[meta.id]?.planStep ?? "";
  } catch {
    /* no board */
  }
  const changed = changedSince(meta.workdir, turnStart);
  const L: string[] = [head];
  if (step && !/^(已完成|已停止|已失败)$/.test(step)) L.push(`- 进行到的步骤：${step}`);
  // Quota handoffs already include the pending user messages verbatim.
  if (!quotaHandoff && lastUser?.text) L.push(`- 当时在处理的消息：${clip(String(lastUser.text).replace(/\s+/g, " "), 200)}`);
  if (cuts.length) {
    L.push("- 被打断的委派（它们没有返回结果）：");
    for (const c of cuts) {
      const how = c.resumeId
        ? c.agent === "codex"
          ? `可以接着它原来的线程继续：delegate_to_codex 传 resumeThreadId: "${c.resumeId}"`
          : `可以接着它原来的会话继续：delegate_to_agent 传 resumeId: "${c.resumeId}"`
        : "没有可继续的会话，需要的话重新委派";
      L.push(`  · ${WHO[c.agent] ?? c.agent}：${clip(taskText(c.task).replace(/\s+/g, " "), 240)}（${how}）`);
    }
  } else L.push("- 没有被打断的委派。");
  L.push(changed.length ? `- 这一轮开始后改动过的文件（可能只改了一半）：${changed.join("、")}` : "- 这一轮开始后项目文件夹里没有文件被改动。");
  L.push(
    "请先检查现状（读上面这些文件、git status / git diff、看测试是否通过），确认哪些已经做完、哪些只做了一半，再从断点继续，不要从头重做。被打断的委派：能接着原会话的就接着做（告诉对方继续完成刚才的任务），否则重新委派并说明哪些部分已经完成。",
  );
  return L.join("\n");
}
