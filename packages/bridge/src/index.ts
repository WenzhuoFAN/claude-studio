#!/usr/bin/env node
// Stdio MCP server: exposes delegate_to_codex / delegate_to_deepseek to Claude Code,
// plus project-coordination tools when launched by the desktop app (MAO_BOARD_PATH set).
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { DEFAULT_TIMEOUT_SEC, checkCwd, delegateToCodex, delegateToDeepseek, formatResult } from "./agents.js";
import { cliHealthy, isAgyAgent, readAgents, runCliAgent, runOpenAiAgent, type AgentDef } from "./registry.js";
import { ensureAgentLogin } from "./auth.js";
import { claimFiles, collabEnabled, delegationConflicts, postNote, projectStatus, readNotes, releaseFiles, takeUnread, waitForFiles } from "./collab.js";
import { cancellers, delegationScope, preCancelled, type AgentResult } from "./runner.js";
import { markBusy, markIdle, pickSession, saveSession } from "./sessions.js";
import { readFileSync } from "node:fs";
import { useManagedPath } from "./locate.js";
import { otherEnded, otherStarted, pruneStore, review, stageAfter, stageBefore } from "./review.js";
import path from "node:path";

const server = new McpServer({ name: "mao-bridge", version: "0.3.0" });

const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], isError });

const toolResult = (r: AgentResult) =>
  // Text only: Claude Code shows structuredContent instead of text when both exist,
  // and the formatted text already carries every field.
  text(formatResult(r) + delegationConflicts(r.filesChanged) + takeUnread(), !r.ok);
const toolError = (e: unknown) => text(`bridge error: ${e instanceof Error ? e.message : String(e)}`, true);

/** 工作组 of this conversation (set by the desktop app): only its members may be delegated to. */
const GROUP: { name?: string; lead?: string; deputy?: string; members: { id: string; role: string }[] } | null = (() => {
  try {
    const g = JSON.parse(process.env.MAO_GROUP ?? "");
    return g && Array.isArray(g.members) ? g : null;
  } catch {
    return null;
  }
})();
/**
 * Ask the desktop app whether a member can take work now (logged in, key / balance, quota). An unavailable
 * one is refused at once — no process started, no tokens spent — with the members that are available.
 */
async function unavailableReason(id: string): Promise<ToolOut | null> {
  const url = process.env.MAO_APP_URL;
  if (!url || !process.env.MAO_APP_TOKEN) return null;
  try {
    const r = await fetch(`${url}/status`, { headers: { authorization: `Bearer ${process.env.MAO_APP_TOKEN}` }, signal: AbortSignal.timeout(3000) });
    const j: any = await r.json();
    const un: Record<string, string> = j?.unavailable ?? {};
    if (!un[id]) return null;
    const ok = readAgents()
      .filter((a) => a.enabled && a.id !== id && !un[a.id] && inGroup(a.id))
      .map((a) => {
        const r = String(GROUP?.members.find((m) => m.id === a.id)?.role ?? a.role ?? "");
        return `${a.id}（${r.length > 16 ? r.slice(0, 16) + "…" : r}）`;
      });
    return text(`bridge error: ${id} 现在不可用：${un[id]}。这次委派没有执行。${ok.length ? `可以改派给：${ok.join("、")}，或者自己做。` : "没有其他可用成员，自己做或告诉用户。"}`, true);
  } catch {
    return null; // app not reachable: let the delegation try
  }
}
const inGroup = (id: string) => !GROUP || GROUP.members.some((m) => m.id === id);
const notInGroup = (id: string) =>
  text(`bridge error: ${id} 不在这个对话的工作组「${GROUP?.name ?? ""}」里。可以委派的成员：${GROUP?.members.map((m) => `${m.id}（${m.role}）`).join("、") || "（没有）"}`, true);

const guard = async (f: () => Promise<{ content: { type: "text"; text: string }[]; isError: boolean }> | { content: { type: "text"; text: string }[]; isError: boolean }) => {
  try {
    return await f();
  } catch (e) {
    return toolError(e);
  }
};

// ---------------------------------------------------------------- steering-aware delegations
// The app bumps steer.json (in this run's log folder) when the user sends a message mid-task.
// Claude only sees that message after the current tool call returns, so a long delegation hands
// control back early and keeps running in the background (wait_delegation / cancel_delegation).
type ToolOut = { content: { type: "text"; text: string }[]; isError: boolean };
interface Tracked {
  id: string;
  who: string;
  promise: Promise<ToolOut>;
  done: boolean;
  result?: ToolOut;
}
const tracked = new Map<string, Tracked>();
let nextDelegation = 1;
const STEER_FILE = process.env.MAO_LOG_DIR ? path.join(process.env.MAO_LOG_DIR, "steer.json") : "";
const steerSeq = () => {
  if (!STEER_FILE) return 0;
  try {
    return Number(JSON.parse(readFileSync(STEER_FILE, "utf8")).seq) || 0;
  } catch {
    return 0;
  }
};
const withId = (id: string, r: ToolOut): ToolOut => ({ ...r, content: [{ type: "text", text: `delegation: ${id}\n${r.content.map((c) => c.text).join("\n")}` }] });

function track(who: string, run: () => Promise<ToolOut>): Promise<ToolOut> {
  const id = `d${nextDelegation++}`;
  const t: Tracked = { id, who, done: false, promise: undefined as unknown as Promise<ToolOut> };
  t.promise = delegationScope.run(id, () => guard(run)).then((r) => {
    t.done = true;
    t.result = withId(id, r);
    return t.result;
  });
  tracked.set(id, t);
  return waitOrSteer(t);
}

async function waitOrSteer(t: Tracked): Promise<ToolOut> {
  if (!STEER_FILE) return t.promise;
  const seq0 = steerSeq();
  let timer: NodeJS.Timeout | undefined;
  const steered = new Promise<"steer">((res) => {
    timer = setInterval(() => steerSeq() > seq0 && res("steer"), 1000);
  });
  try {
    const r = await Promise.race([t.promise, steered]);
    if (r !== "steer") return r;
    return text(
      `DETACHED delegation: ${t.id}\n` +
        `⏸ 用户刚发来一条任务中引导消息（紧跟在这条工具结果之后，你马上会看到）。为了让你立刻看到它，这次委派（${t.who}）已转到后台继续运行，还没有结束。\n` +
        `读完引导后决定：\n` +
        `- 引导不影响这项工作 → 调用 wait_delegation({ id: "${t.id}" }) 继续等它完成并拿到结果；\n` +
        `- 引导让它过时或方向不对 → 调用 cancel_delegation({ id: "${t.id}", reason: "…" })，再按新要求重新委派。\n` +
        `结束本轮回复前，后台委派必须都等完或取消。`,
    );
  } finally {
    clearInterval(timer);
  }
}

server.registerTool(
  "wait_delegation",
  {
    title: "Wait for delegation",
    description:
      "Keep waiting for a delegation that was moved to the background because the user sent a steering message (its id is in the DETACHED notice). Returns its normal result.",
    inputSchema: { id: z.string().describe('Delegation id, e.g. "d3"') },
  },
  ({ id }) =>
    guard(async () => {
      const t = tracked.get(id);
      if (!t) return toolError(`没有编号为 ${id} 的委派`);
      return t.done ? t.result! : waitOrSteer(t);
    }),
);

server.registerTool(
  "cancel_delegation",
  {
    title: "Cancel delegation",
    description:
      "Stop a delegation running in the background (e.g. the user's steering message made it obsolete). Files it already changed stay changed: check them before re-delegating.",
    inputSchema: {
      id: z.string().describe('Delegation id, e.g. "d3"'),
      reason: z.string().describe("Short reason, shown to the user"),
    },
  },
  ({ id, reason }) =>
    guard(async () => {
      const t = tracked.get(id);
      if (!t) return toolError(`没有编号为 ${id} 的委派`);
      if (t.done) return text(`委派 ${id} 已经结束，无法取消。它的结果：\n${t.result!.content[0].text}`);
      const why = `用户引导：${reason}`;
      const c = cancellers.get(id);
      if (c) c(why);
      else preCancelled.set(id, why); // not started yet (e.g. waiting for a login)
      const r = await Promise.race([t.promise, new Promise<null>((res) => setTimeout(() => res(null), 20_000))]);
      return r ?? text(`已请求取消委派 ${id}（它还没启动，例如在等登录）；它不会再开始工作。`);
    }),
);

// The conversation ended (Claude exited): don't leave background workers running.
process.stdin.on("close", () => {
  for (const c of cancellers.values()) c("对话已结束");
  setTimeout(() => process.exit(0), 1500).unref();
});

server.registerTool(
  "delegate_to_codex",
  {
    title: "Delegate to Codex",
    description:
      "Run a self-contained task with OpenAI Codex (codex exec) in a directory. Best for well-defined implementation and refactoring. " +
      "The task text must contain ALL context Codex needs (it cannot see this conversation). " +
      "Returns Codex's final answer, files changed, duration and token usage. Always review the changed files afterwards.",
    inputSchema: {
      task: z.string().min(1).describe("Complete, self-contained instructions for Codex"),
      cwd: z.string().describe("Absolute path of the working directory Codex operates in"),
      mode: z.enum(["read-only", "workspace-write"]).describe("read-only for analysis/review, workspace-write to allow edits inside cwd"),
      allowNetwork: z.boolean().optional().describe("workspace-write only: allow network inside Codex's sandbox (e.g. for npm install). Default true (same reach as the lead); pass false to keep a task offline"),
      model: z.string().optional().describe("Codex model slug. Omit to use the user's configured default"),
      reasoningEffort: z.enum(["minimal", "low", "medium", "high", "xhigh", "max", "ultra"]).optional().describe("Codex reasoning effort. Omit for the default"),
      timeoutSec: z.number().int().positive().max(3600).optional().describe("Kill after this many seconds (default 900)"),
      fresh: z.boolean().optional().describe("Start a new member session instead of continuing this member's previous one in this conversation (use when the task is unrelated to the previous one)"),
      images: z
        .array(z.string())
        .max(10)
        .optional()
        .describe("Absolute paths of images (e.g. the user's attached screenshots) for Codex to see. Must be inside cwd or the conversation's attachments folder"),
      resumeThreadId: z
        .string()
        .optional()
        .describe("Continue an INTERRUPTED Codex delegation in its own thread (the id comes from the [中断后继续] message). task = what to do now, e.g. 'continue where you stopped and finish'. Falls back to a fresh run if the thread is gone."),
    },
  },
  async (args) => (!inGroup("codex") ? notInGroup("codex") : ((await unavailableReason("codex")) ?? track("Codex", async () => {
          const r = await delegateWithFailover("codex", { ...args, resumeId: args.resumeThreadId });
          return typeof r === "string" ? toolError(r) : toolResult(r);
        }))),
);

server.registerTool(
  "delegate_to_deepseek",
  {
    title: "Delegate to DeepSeek",
    description:
      "Run a self-contained task with DeepSeek Harness (dsh headless) in a directory; it may edit files only inside cwd. " +
      "Cheaper: use for boilerplate, tests, docs and second-opinion reviews. " +
      "The task text must contain ALL context it needs. Returns final answer, files changed, duration and token usage. Always review the result.",
    inputSchema: {
      task: z.string().min(1).describe("Complete, self-contained instructions for DeepSeek"),
      cwd: z.string().describe("Absolute path of the working directory"),
      timeoutSec: z.number().int().positive().max(3600).optional().describe("Kill after this many seconds (default 900)"),
      model: z.string().optional().describe("DeepSeek model (deepseek-flash / deepseek-v4-pro). Omit to use the user's default"),
    },
  },
  async (args) => (!inGroup("deepseek") ? notInGroup("deepseek") : ((await unavailableReason("deepseek")) ?? track("DeepSeek", async () => {
          const r = await delegateWithFailover("deepseek", { ...args, mode: "workspace-write" });
          return typeof r === "string" ? toolError(r) : toolResult(r);
        }))),
);

// ---------------------------------------------------------------- registry-driven agents
const agentSummary = (a: AgentDef) =>
  `- ${a.id}（${a.name}）${a.enabled ? "" : "【已停用】"}：${a.role || "（未填写擅长）"}；` +
  `${a.type === "openai" ? "API 文本型：只返回文字/代码，不能直接改文件或运行命令，由你来落地" : `${a.canEdit ? "能改文件" : "不能改文件"}，${a.canRun ? "能运行命令" : "不能运行命令"}`}`;

server.registerTool(
  "list_agents",
  {
    title: "List agents",
    description: "List every agent the user has registered (built-in Codex / DeepSeek plus any added later): id, name, strengths and abilities. Use the id with delegate_to_agent.",
    inputSchema: {},
  },
  () =>
    guard(() =>
      text(
        readAgents()
          .filter((a) => inGroup(a.id))
          .map((a) => {
            const role = GROUP?.members.find((m) => m.id === a.id)?.role;
            return agentSummary(role ? { ...a, role } : a);
          })
          .join("\n") || "（没有可委派的成员）",
      ),
    ),
);

/** Run one delegation on one member. An error message (string) when it could not start at all. */
async function runMember(agentId: string, a: { task: string; cwd: string; mode?: "read-only" | "workspace-write"; model?: string; timeoutSec?: number; resumeId?: string; fresh?: boolean; images?: string[]; allowNetwork?: boolean; reasoningEffort?: string }): Promise<AgentResult | string> {
  const def = readAgents().find((x) => x.id === agentId);
  if (agentId === "deepseek" || def?.builtin === "deepseek") {
    // DeepSeek's edits wait for the lead's review (see review.ts)
    const stage = stageBefore(path.resolve(a.cwd));
    let r: AgentResult | undefined;
    try {
      r = await delegateToDeepseek({ task: a.task, cwd: a.cwd, timeoutSec: a.timeoutSec, model: a.model });
    } finally {
      const note = stageAfter(stage);
      if (r && note) r = { ...r, finalAnswer: r.finalAnswer + note };
    }
    return r;
  }
  const codex = agentId === "codex" || def?.builtin === "codex";
  const key = codex || (def?.type === "cli" && isAgyAgent(def)) ? {
    cwd: a.cwd,
    mode: a.mode ?? "workspace-write",
    model: a.model || (codex ? process.env.MAO_CODEX_MODEL : def?.defaultModel) || "",
  } : undefined;
  const autoResumeId = key && a.resumeId === undefined && !a.fresh ? pickSession(agentId, key) : undefined;
  otherStarted();
  if (key) markBusy(agentId);
  try {
    const r = await runOther(agentId, def, { ...a, resumeId: a.resumeId ?? autoResumeId }, !!autoResumeId);
    if (key && typeof r !== "string") saveSession(agentId, key, r);
    return r;
  } finally {
    if (key) markIdle(agentId);
    otherEnded();
  }
}

async function runOther(agentId: string, def: AgentDef | undefined, a: Parameters<typeof runMember>[1], autoResume: boolean): Promise<AgentResult | string> {
  if (agentId === "codex" || def?.builtin === "codex")
    return delegateToCodex({ task: a.task, cwd: a.cwd, mode: a.mode ?? "workspace-write", model: a.model, timeoutSec: a.timeoutSec, resumeThreadId: a.resumeId, autoResume, images: a.images, allowNetwork: a.allowNetwork, reasoningEffort: a.reasoningEffort });
  if (!def) return `没有 id 为 ${agentId} 的智能体。可用：${readAgents().map((x) => x.id).join(", ")}`;
  if (!def.enabled) return `智能体 ${def.name} 已被用户停用`;
  const dir = checkCwd(a.cwd);
  const t = a.timeoutSec ?? DEFAULT_TIMEOUT_SEC;
  if (def.type === "cli") {
    const wait = await ensureAgentLogin(def.id, def.name, () => cliHealthy(def), Number(process.env.MAO_LOGIN_WAIT_SEC ?? 600));
    if (wait) return wait;
    return runCliAgent(def, a.task, dir, t, a.model, a.resumeId, a.mode === "read-only", autoResume);
  }
  if (def.type === "openai") return runOpenAiAgent(def, a.task, dir, t, a.model);
  return `不支持的智能体类型：${def.type}`;
}

/** The member stopped for a reason of its own (quota, login, crash, timeout) — not because the task was wrong. */
function stoppedByItself(r: AgentResult | string): string | null {
  if (typeof r === "string") return /停用|没有 id/.test(r) ? null : r.slice(0, 200);
  if (r.ok || r.status === "cancelled") return null;
  const why = [...r.errors, r.stderrTail].join("\n");
  if (r.status === "auth_required" || r.status === "spawn_error" || r.status === "timeout") return `${r.status === "timeout" ? "超时" : r.status === "auth_required" ? "需要登录" : "没能启动"}${why ? "：" + why.slice(0, 160) : ""}`;
  const m = why.match(/usage limit|limit reached|hit your (usage )?limit|rate.?limit|quota|insufficient (balance|quota)|余额不足|额度|unauthori[sz]ed|401|not logged in|login|ENOENT|ECONNRESET|network error|socket hang up|killed|signal|crash|panic|segmentation/i);
  return m ? why.slice(0, 200) : null;
}

/**
 * 断点续传 for a delegation: when the member stops by itself, the same task goes on to the next available
 * member of the group (group order), with what the previous one changed and said, up to 3 handovers. The
 * lead is not involved (no tokens) and sees one result, with the handover noted at the top.
 */
async function delegateWithFailover(first: string, a: Parameters<typeof runMember>[1]): Promise<AgentResult | string> {
  const tried: string[] = [first];
  const notes: string[] = [];
  let r = await runMember(first, a);
  if (process.env.MAO_FAILOVER === "0") return r;
  for (let hop = 0; hop < 3; hop++) {
    const why = stoppedByItself(r);
    if (!why) break;
    const next = await nextMember(tried, a.mode !== "read-only");
    if (!next) {
      notes.push(`${tried[tried.length - 1]} 中途停止（${why.split("\n")[0].slice(0, 80)}），组里没有其他可用的成员能接手。`);
      break;
    }
    const prev = tried[tried.length - 1];
    const staged = typeof r !== "string" && r.finalAnswer.includes("改动已暂存");
    const done = typeof r === "string" || staged ? [] : [...r.filesChanged.added.map((f) => "+ " + f), ...r.filesChanged.modified.map((f) => "~ " + f), ...r.filesChanged.deleted.map((f) => "- " + f)];
    const partial = typeof r === "string" ? "" : r.finalAnswer.trim().slice(-1500);
    const brief =
      `[接手] 这个子任务原本交给 ${prev}，它中途停止了（${why.split("\n")[0].slice(0, 120)}）。` +
      (done.length ? `它已经改动了这些文件（可能只做了一半）：${done.join("、")}。先检查这些文件的现状，在此基础上继续，不要从头重做。` : "它还没有改动任何文件。") +
      (partial ? `\n它停止前最后的输出：\n${partial}` : "") +
      `\n\n原任务：\n`;
    notes.push(`${prev} 中途停止（${why.split("\n")[0].slice(0, 80)}）→ 已自动转交 ${next} 继续`);
    tried.push(next);
    r = await runMember(next, { ...a, task: brief + a.task, resumeId: undefined, fresh: true, model: undefined });
  }
  if (notes.length && typeof r !== "string") r = { ...r, finalAnswer: `⚡ 断点续传：${notes.join("；")}。\n\n${r.finalAnswer}` };
  else if (notes.length && typeof r === "string") r = `${r}\n⚡ ${notes.join("；")}`;
  return r;
}

/** Next member for a handover: group order, available now, not tried yet, able to edit files when the task does. */
async function nextMember(tried: string[], needsEdit: boolean): Promise<string | null> {
  let un: Record<string, string> = {};
  try {
    if (process.env.MAO_APP_URL && process.env.MAO_APP_TOKEN) {
      const res = await fetch(`${process.env.MAO_APP_URL}/status`, { headers: { authorization: `Bearer ${process.env.MAO_APP_TOKEN}` }, signal: AbortSignal.timeout(3000) });
      un = ((await res.json()) as any)?.unavailable ?? {};
    }
  } catch {
    /* app not reachable: try anyway */
  }
  const agents = readAgents().filter((x) => x.enabled);
  const order = GROUP ? GROUP.members.map((m) => m.id) : agents.map((x) => x.id);
  for (const id of order) {
    const def = agents.find((x) => x.id === id);
    if (!def || tried.includes(id) || un[id]) continue;
    if (needsEdit && (def.type === "openai" || def.canEdit === false)) continue;
    return id;
  }
  return null;
}

server.registerTool(
  "delegate_to_agent",
  {
    title: "Delegate to agent",
    description:
      "Delegate a self-contained task to any registered agent by id (see list_agents). Codex and DeepSeek also keep their own tools. " +
      "Text-only (API) agents cannot edit files: they return text or code that YOU must apply and verify. Always review the result.",
    inputSchema: {
      agentId: z.string().describe("Agent id from list_agents"),
      task: z.string().min(1).describe("Complete, self-contained instructions"),
      cwd: z.string().describe("Absolute path of the working directory"),
      mode: z.enum(["read-only", "workspace-write"]).optional().describe("For Codex and Antigravity: read-only for analysis or review, workspace-write to allow edits"),
      model: z.string().optional().describe("Optional model override (if the agent supports {model})"),
      timeoutSec: z.number().int().positive().max(3600).optional(),
      fresh: z.boolean().optional().describe("Start a new member session instead of continuing this member's previous one in this conversation (use when the task is unrelated to the previous one)"),
      resumeId: z
        .string()
        .optional()
        .describe("Continue an INTERRUPTED delegation in its own session: Codex thread id, or Gemini (Antigravity) conversation id, from the [中断后继续] message"),
    },
  },
  async ({ agentId, ...args }) =>
    !inGroup(agentId)
      ? notInGroup(agentId)
      : ((await unavailableReason(agentId)) ??
        track(agentId, async () => {
          const r = await delegateWithFailover(agentId, args);
          return typeof r === "string" ? toolError(r) : toolResult(r);
        })),
);

server.registerTool(
  "review_changes",
  {
    title: "Review DeepSeek changes",
    description:
      "Decide on DeepSeek's changes (DeepSeek's edits wait for review; its delegation result shows a review id like r1 and the diff). " +
      "approve = write them into the project folder (only files nobody changed since; conflicts are reported), reject = drop them. " +
      "files: only these paths (relative, as listed); omit for all. Only the 组长 decides, optionally after showing the diff to the 副组长 (consult_deputy); never give DeepSeek's diff to other members to review.",
    inputSchema: {
      id: z.string().describe('Review id, e.g. "r1"'),
      decision: z.enum(["approve", "reject"]),
      files: z.array(z.string()).optional(),
      note: z.string().optional().describe("Short reason, shown to the user"),
    },
  },
  ({ id, decision, files }) => guard(() => text(review(id, decision, files))),
);

// 副组长: the group's deputy. The 组长 talks a non-trivial task over with it before splitting the work.
const DEPUTY = process.env.MAO_DEPUTY && process.env.MAO_DEPUTY !== (process.env.MAO_LEAD ?? "claude") ? process.env.MAO_DEPUTY : "";
if (DEPUTY) {
  server.registerTool(
    "consult_deputy",
    {
      title: "Consult deputy",
      description:
        `Talk the plan over with the group's 副组长 (${DEPUTY}) before splitting a non-trivial task: it reads the project (read-only, changes nothing) and answers briefly. ` +
        "Give the goal, your plan and the questions you want its view on. Then decide together and say what you decided. Skip for trivial tasks. " +
        "Also the only other reviewer allowed for DeepSeek's staged changes: put the diff in the topic and ask whether to approve.",
      inputSchema: {
        topic: z.string().min(1).describe("Goal, your plan, open questions — self-contained"),
        cwd: z.string().describe("Absolute path of the project folder"),
      },
    },
    async ({ topic, cwd }) =>
      (await unavailableReason(DEPUTY)) ??
      track(DEPUTY, async () => {
        const task =
          "[组长·副组长讨论] 你是这个工作组的副组长。组长想听听你的意见（分工前的方案讨论，或审查 DeepSeek 的改动）：请阅读需要的代码，然后用中文简短回答（300 字以内）：" +
          "方案讨论 → 你同意的部分、风险或遗漏、更好的做法、建议的分工；审查改动 → 能不能批准、要拒绝哪些文件和原因。只读讨论：不要修改任何文件，也不要运行任何命令（命令会被拒绝并中断讨论）；看代码只用读文件、列目录、搜索这类工具。\n\n" +
          topic;
        const r = await runMember(DEPUTY, { task, cwd, mode: "read-only", timeoutSec: 600, fresh: true });
        return typeof r === "string" ? toolError(r) : toolResult(r);
      }),
  );
}

if (collabEnabled()) {
  server.registerTool(
    "project_status",
    {
      title: "Project status",
      description:
        "Show the other conversations working in this same project folder right now: their goal, progress, and which files they have claimed; plus recent notes and priority decisions. Call it at the start of every run.",
      inputSchema: {},
    },
    () => guard(() => text(projectStatus() + takeUnread())),
  );
  server.registerTool(
    "claim_files",
    {
      title: "Claim files",
      description:
        "Claim files (paths relative to the project folder, or absolute; globs like src/** allowed) before you or a delegate edit them. " +
        "Returns which claims were granted and which conflict with another conversation. On conflict YOU decide priority.",
      inputSchema: {
        paths: z.array(z.string()).min(1),
        reason: z.string().describe("What you will do with them, shown to the other conversations"),
      },
    },
    ({ paths, reason }) => guard(() => text(claimFiles(paths, reason) + takeUnread())),
  );
  server.registerTool(
    "release_files",
    {
      title: "Release files",
      description: "Release claimed files when you are done with them (omit paths to release everything). Always release at the end of a run.",
      inputSchema: { paths: z.array(z.string()).optional() },
    },
    ({ paths }) => guard(() => text(releaseFiles(paths) + takeUnread())),
  );
  server.registerTool(
    "wait_for_files",
    {
      title: "Wait for files",
      description:
        "Queue behind another conversation: blocks until none of these paths is claimed by another conversation (then claims them for you) or the timeout passes. The app shows this conversation as waiting.",
      inputSchema: {
        paths: z.array(z.string()).min(1),
        reason: z.string().describe("Why you are waiting / what you will do afterwards"),
        timeoutSec: z.number().int().positive().max(3000).optional().describe("Default 600"),
      },
    },
    ({ paths, reason, timeoutSec }) => guard(async () => text((await waitForFiles(paths, timeoutSec ?? 600, reason)) + takeUnread())),
  );
  server.registerTool(
    "post_note",
    {
      title: "Post note",
      description:
        'Leave a message for another conversation (its id from project_status) or "all". Use kind "decision" to record a priority decision and its reason; the user sees it in the app.',
      inputSchema: {
        to: z.string().describe('Conversation id, or "all"'),
        text: z.string().min(1),
        kind: z.enum(["note", "decision"]).optional(),
      },
    },
    ({ to, text: t, kind }) => guard(() => text(postNote(to, t, kind ?? "note") + takeUnread())),
  );
  server.registerTool(
    "read_notes",
    { title: "Read notes", description: "Read unread messages from other conversations in this project.", inputSchema: {} },
    () => guard(() => text(readNotes())),
  );
}

// Desktop app: API keys saved in Settings (DEEPSEEK_API_KEY / GEMINI_API_KEY) and the app-managed tools on PATH.
useManagedPath();
pruneStore();
if (process.env.MAO_APP_URL && process.env.MAO_APP_TOKEN) {
  try {
    const r = await fetch(`${process.env.MAO_APP_URL}/env`, { headers: { authorization: `Bearer ${process.env.MAO_APP_TOKEN}` }, signal: AbortSignal.timeout(5000) });
    const j: any = await r.json();
    for (const [k, v] of Object.entries(j?.env ?? {})) if (/^(DEEPSEEK|GEMINI)_API_KEY$/.test(k) && typeof v === "string" && v) process.env[k] = v;
  } catch {
    /* app not reachable: keep the inherited environment */
  }
}
await server.connect(new StdioServerTransport());
