#!/usr/bin/env node
// Stdio MCP server: exposes delegate_to_codex / delegate_to_deepseek to Claude Code,
// plus project-coordination tools when launched by the desktop app (MAO_BOARD_PATH set).
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { DEFAULT_TIMEOUT_SEC, checkCwd, claudeMember, delegateToClaude, delegateToCodex, delegateToDeepseek } from "./agents.js";
import { runApiMember } from "./apiWork.js";
import { cliHealthy, isAgyAgent, memberOverrides, readAgents, runCliAgent, type AgentDef } from "./registry.js";
import { ensureAgentLogin, readAuth } from "./auth.js";
import { claimFiles, collabEnabled, postNote, projectStatus, readNotes, releaseFiles, takeUnread, waitForFiles } from "./collab.js";
import { isolatedScope, delegationScope, preCancelled, type AgentResult } from "./runner.js";
import { markBusy, markIdle, pickSession, saveSession } from "./sessions.js";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { quietAgyUpdater, useManagedPath } from "./locate.js";
import { assign, deliveryKind, summarize, taskKind } from "./ranking.js";
import { activeWorkers } from "./capacity.js";
import { previousChoice, rankingContext, getContext, setContext, stats } from "./coordination.js";
import { registerDesktopGuard } from "./desktopGuard.js";
import { registerComputerUse } from "./computer.js";
import { runComputerWorker } from "./computerWorker.js";
import { Scheduler, type Request, type Outcome } from "./tasks.js";
import { discardStage, review, reviewText, stageAfter, stageBefore } from "./review.js";
import path from "node:path";
import os from "node:os";

const server = new McpServer({ name: "mao-bridge", version: "0.3.0" });

const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], isError });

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
const automaticGlm = (a: AgentDef) => a.openai?.autoGlmPacks !== false
  && a.openai?.baseUrl.trim().replace(/\/+$/, "") === "https://open.bigmodel.cn/api/paas/v4";

async function availability(
  registry: AgentDef[],
  assigned?: string,
  model?: string,
  prepare: string[] = [],
): Promise<{ unavailable: Record<string, string>; quotas?: Record<string, string>; routes?: Record<string, string>; quotaRetryAt?: Record<string, number> }> {
  const url = process.env.MAO_APP_URL;
  if (!url || !process.env.MAO_APP_TOKEN) return { unavailable: {} };
  try {
    const pins = memberOverrides();
    const api = registry.filter(a => a.enabled && a.type === "openai" && a.openai);
    const models = Object.fromEntries(api.map(a => [a.id, a.id === assigned && model ? model : pins[a.id]?.model]));
    const efforts = Object.fromEntries(api.map(a => [a.id, a.defaultEffort]));
    const encode = (values: object) => Buffer.from(JSON.stringify(values)).toString("base64url");
    const selected = encode(models), levels = encode(efforts);
    const targets = api.filter(a => prepare.includes(a.id) && !models[a.id] && automaticGlm(a)).map(a => a.id).join(",");
    const r = await fetch(url + "/status", {
      headers: {
        authorization: "Bearer " + process.env.MAO_APP_TOKEN,
        ...(selected.length < 8000 ? { "x-studio-models": selected } : {}),
        ...(levels.length < 6000 ? { "x-studio-efforts": levels } : {}),
        ...(targets && targets.length <= 2_000 ? { "x-studio-prepare": targets } : {}),
      },
      signal: AbortSignal.timeout(3000),
    });
    const j: any = await r.json();
    const unavailable = j?.unavailable ?? {};
    // Allow one already assigned job to join an active sign-in. Automatic
    // selection still skips it. A later cancel on disk wins over an old reply.
    if (assigned === "codex" && j?.waitingForLogin?.codex && process.env.MAO_AUTH_DIR && readAuth("codex")?.state === "logging_in") delete unavailable.codex;
    const routes: Record<string, string> = Object.create(null);
    for (const a of api) {
      const route = j?.routes?.[a.id];
      if (models[a.id] || !a.openai || !automaticGlm(a)) continue;
      if (typeof route === "string" && /^glm-[\w.-]{1,42}$/i.test(route)) {
        // This is the transient registry read for this one ranking or preflight.
        // Update it before scoring so execution and model history agree.
        routes[a.id] = route;
        a.openai.model = route;
      }
    }
    return { unavailable, quotas: j?.quotas, routes, quotaRetryAt: j?.quotaRetryAt };
  } catch {
    return { unavailable: {} }; // app not reachable: let the delegation try
  }
}
function unavailableReason(id: string, un: Record<string, string>) {
  if (!un[id]) return null;
  const ok = readAgents()
    .filter((a) => a.enabled && a.id !== id && !un[a.id] && inGroup(a.id))
    .map((a) => {
      const r = String(GROUP?.members.find((m) => m.id === a.id)?.role ?? a.role ?? "");
      return `${a.id}（${r.length > 16 ? r.slice(0, 16) + "…" : r}）`;
    });
  return text(
    `bridge error: ${id} 现在不可用：${un[id]}。这次委派没有执行。${ok.length ? `可以改派给：${ok.join("、")}，或者自己做。` : "没有其他可用成员，自己做或告诉用户。"}`,
    true,
  );
}
const inGroup = (id: string) => !GROUP || GROUP.members.some((m) => m.id === id);
function currentMemberIds(registry: AgentDef[]) {
  return registry.filter(a => a.enabled && inGroup(a.id) && a.id !== GROUP?.lead && a.id !== process.env.MAO_LEAD)
    .map(a => `${a.name}（${a.id}）`).join("、") || "（没有）";
}

const guard = async (
  f: () => Promise<{ content: { type: "text"; text: string }[]; isError: boolean }> | { content: { type: "text"; text: string }[]; isError: boolean },
) => {
  try {
    return await f();
  } catch (e) {
    return toolError(e);
  }
};

const scheduler = new Scheduler(runMember, prepareMember);
const idsSchema = { ids: z.array(z.string()).min(1).max(40) };
const keySchema = z.string().trim().min(1).max(80);
const modeSchema = z.enum(["read-only", "workspace-write"]);
const isPlan = process.env.MAO_PERMISSION === "plan";

const noteFiles = registerDesktopGuard(server, scheduler);
registerComputerUse(server);

function validate(agentId: string, a: Request, registry = readAgents()) {
  const def = registry.find((x) => x.id === agentId);
  if (!def && !["codex", "deepseek"].includes(agentId))
    throw new Error(`未知成员 ${agentId}。该 ID 可能来自历史会话或另一台电脑的旧配置。当前工作组成员：${currentMemberIds(registry)}。请先调用 list_agents 确认当前 ID，再重新委派。`);
  if (!inGroup(agentId))
    throw new Error(`${agentId} 不在这个对话的工作组「${GROUP?.name ?? ""}」里。当前工作组成员：${currentMemberIds(registry)}。请调用 list_agents 后重新选择。`);
  if (def?.enabled === false) throw new Error("成员已停用 " + agentId);
  a.mode = isPlan || a.mode === "read-only" ? "read-only" : "workspace-write";
  a.cwd = checkCwd(a.cwd);
  if (process.env.MAO_PROJECT_DIR) {
    const rel = path.relative(realpathSync(process.env.MAO_PROJECT_DIR), realpathSync(a.cwd));
    if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) throw new Error("委派工作目录必须在本项目内");
  }
}

async function wait(ids: string[], any = false, legacy = false) {
  const r = await scheduler.wait(ids, any, legacy);
  return text(r.text, r.isError);
}

function dispatch(agentId: string, a: Request, discuss = false) {
  return guard(async () => {
    validate(agentId, a);
    return wait([scheduler.submit(agentId, a, true, discuss)], false, true);
  });
}

const taskFields = {
  agentId: z.string(),
  alternatives: z.array(z.string()).max(8).optional().describe("Other equally qualified, authorized members. The scheduler may select any of these."),
  task: z.string().min(1),
  cwd: z
    .string()
    .describe(
      "Smallest existing absolute directory containing all inputs and outputs. Give paths relative to it in the task. Isolated copies use the task's paths to narrow the scope.",
    ),
  mode: modeSchema,
  dependsOn: z.array(z.string()).max(20).optional(),
  requireVerified: z.boolean().optional().describe("Start only after all dependencies were approved and explicitly passed record_verification."),
  maxAutoRework: z.number().int().min(0).max(5).optional()
    .describe("Limit automatic repairs after failed verification. 0 disables them. Cannot exceed the user ceiling (default 2)."),
  kind: z.enum(["read", "edit", "test", "desktop"]).optional().describe("Task category for scoring only. This cannot grant access."),
  category: z.enum(["code", "test", "docs", "review", "desktop"]).optional().describe("Delivery category, statistics only."),
  writePaths: z
    .array(z.string().min(1).max(500))
    .max(32)
    .optional()
    .describe("Expected output paths relative to cwd. Overlapping writers are serialized. Does not grant access."),
  priority: z.number().int().min(0).max(10).optional(),
  retryOf: z
    .string()
    .optional()
    .describe("Previous delegation ID when resubmitting the same task this turn, including a retry by another member. Use dependsOn for prerequisites."),
  contextKeys: z.array(keySchema).max(6).optional(),
  timeoutSec: z.number().int().positive().max(3600).optional(),
  model: z.string().optional(),
  allowNetwork: z.boolean().optional(),
  fresh: z.boolean().optional(),
};
const submission = z.object(taskFields);
let recoveryError = "";
if (process.env.MAO_RECOVERY_ID) {
  const recoveryId = process.env.MAO_RECOVERY_ID;
  // Initialization can be retried by a lead. Only the Bridge that atomically
  // consumes this turn's user-approved handoff may start a new worker.
  server.server.oninitialized = () => {
    try {
      scheduler.redispatch(recoveryId, (who, args) => {
        submission.parse({ agentId: who, ...args });
        validate(who, args);
      });
    } catch (e) {
      recoveryError = "重新派发未启动，请勿重复派工。" + (e instanceof Error ? e.message : String(e));
    }
  };
}

function candidate(who: string, a: Request, registry: AgentDef[]) {
  const def = registry.find((d) => d.id === who);
  const model =
    a.model || (who === "codex" ? process.env.MAO_CODEX_MODEL : who === "claude" ? claudeMember()?.model : def?.openai?.model || def?.defaultModel) || "默认";
  const effort = a.reasoningEffort || (who === "codex" ? process.env.MAO_CODEX_EFFORT : def?.defaultEffort);
  return { who, kind: taskKind(a), category: deliveryKind(a), model: (model + (effort ? " · " + effort : "")).slice(0, 160), adapter: def?.type ?? "builtin" };
}

function explain(choice: ReturnType<typeof assign>[number], strategy: string, count: number) {
  if (count === 1) return "唯一可用候选";
  const mode = strategy === "speed" ? "速度优先" : strategy === "economy" ? "节省额度" : "均衡";
  const { samples: sample, measured } = choice.estimate;
  return (
    mode +
    " · " +
    count +
    " 位候选 · " +
    (choice.queue ? "预计排队 " + choice.queue + " 项" : "优先空闲时段") +
    " · " +
    (sample ? "同类验收样本约 " + sample + " 项" : "同类验收样本不足") +
    " · " +
    (measured ? "完整用量约 " + measured + " 项" : "用量样本不足")
  );
}

// Recheck only before the first execution. An unavailable or disabled candidate
// can be replaced solely by another member of the original, validated set.
async function prepareMember(who: string, args: Request, busy: string[], canWait: boolean) {
  const registry = readAgents();
  const pinned = !args.candidates?.length;
  const live = await availability(registry, pinned ? who : undefined, args.model, pinned ? [who] : args.candidates);
  // Only wait for a known reset within one ordinary wait window. Never turn a
  // sign-out, a balance error or a legacy blocking call into a long-running job.
  const retry = (ids: string[]) => {
    const now = Date.now();
    const windowMs = Math.max(1, Number(process.env.MAO_WAIT_SEC) || 45) * 1000;
    return canWait && ids.flatMap((agentId) => {
      const retryAt = live.quotaRetryAt?.[agentId];
      return live.unavailable[agentId] && retryAt && Number.isSafeInteger(retryAt) && retryAt > now && retryAt <= now + windowMs
        ? [{ kind: "quota" as const, agentId, retryAt }] : [];
    }).sort((a, b) => a.retryAt - b.retryAt)[0];
  };
  if (pinned) {
    validate(who, args, registry);
    const wait = retry([who]);
    if (wait) return wait;
    const blocked = unavailableReason(who, live.unavailable);
    if (blocked) throw new Error(blocked.content[0].text);
  } else {
    const eligible = args.candidates!.filter((id) => {
      if (live.unavailable[id]) return false;
      try {
        validate(id, { ...args }, registry);
        return true;
      } catch {
        return false;
      }
    });
    if (!eligible.length) {
      const wait = retry(args.candidates!);
      if (wait) return wait;
      throw new Error("候选成员均已不可用，任务未执行。请刷新额度或确认工作组。");
    }
    const active = activeWorkers();
    if (!eligible.includes(who) || (active.includes(who) && eligible.some((id) => !active.includes(id) && !busy.includes(id)))) {
      const env = rankingContext([...new Set([...busy, ...active])], live.quotas);
      const [choice] = assign([{ choices: eligible.map((id) => candidate(id, args, registry)) }], env);
      if (choice.who !== who)
        args.selection = "启动前改派 · " + who + (eligible.includes(who) ? " 已占用" : " 已不可用") + " · " + explain(choice, env.strategy, eligible.length);
      who = choice.who;
    }
    validate(who, args, registry);
  }
  const def = registry.find(a => a.id === who);
  args.apiRoute = def?.openai && live.routes?.[who]
    ? { baseUrl: def.openai.baseUrl, model: def.openai.model, effort: def.defaultEffort }
    : undefined;
  args.effectiveEffort = who === "codex" ? process.env.MAO_CODEX_EFFORT : def?.defaultEffort;
  args.profile = candidate(who, args, registry);
  return who;
}

async function enqueue(items: z.infer<typeof submission>[]) {
  const registry = readAgents();
  const pick = items.some((t) => t.alternatives?.length);
  const candidates = items.flatMap(t => t.alternatives?.length ? [t.agentId, ...t.alternatives] : []).filter(inGroup);
  const live = pick ? await availability(registry, undefined, undefined, candidates) : { unavailable: {} as Record<string, string> };
  const pending = scheduler.list().filter((t) => t.state === "queued" || t.state === "running");
  const local = pending.map((t) => t.agentId);
  const external = pick ? activeWorkers().filter((id) => !pending.some((t) => t.agentId === id && t.state === "running")) : [];
  const entries = items.map(({ agentId, alternatives, ...fields }) => {
    const args: Request = fields;
    const ids: string[] = [];
    if (alternatives?.length) {
      if (args.model) throw new Error("指定模型的任务不能启用自动改派");
      args.candidates = [];
      for (const id of new Set([agentId, ...alternatives])) {
        try {
          validate(id, { ...args }, registry);
        } catch {
          continue;
        }
        args.candidates.push(id);
        if (!live.unavailable[id]) ids.push(id);
      }
      if (!ids.length) throw new Error("候选成员中没有符合权限且可用的成员");
    } else ids.push(agentId);
    validate(ids[0], args, registry);
    return { who: ids[0], args, ids, choices: ids.map((id) => candidate(id, args, registry)) };
  });
  if (pick) {
    const previous = rankingContext(local);
    const env = { ...previous, queue: [...local, ...external], quota: { ...previous.quota, ...live.quotas } };
    const selected = assign(entries, env);
    entries.forEach((entry, i) => {
      const { args, ids } = entry;
      args.legacyChoice = previousChoice(ids, local, previous);
      local.push(args.legacyChoice);
      if (args.candidates) {
        entry.who = selected[i].who;
        args.selection = explain(selected[i], env.strategy, ids.length);
        validate(entry.who, args, registry);
      }
    });
  }
  const ids = scheduler.submitBatch(entries);
  return text(
    ids.map((id, i) => "delegation: " + id + " (" + entries[i].who + ")").join("\n") + "\n已提交。请用 wait_any / wait_all 收取结果，隔离改动须 review_changes。",
  );
}

const queueGuide =
  "Existing dependencies must finish and their changes be approved first. Writes are isolated, without .git, installed dependencies or external grants. Use review_changes and verify in the original project. Collect all results before ending this turn.";
server.registerTool(
  "submit_task",
  { description: "Queue one task and return its delegation id. For independent jobs use submit_tasks. " + queueGuide, inputSchema: taskFields },
  (item) => guard(() => enqueue([item])),
);
server.registerTool(
  "submit_tasks",
  {
    description:
      "Submit 2–8 independent tasks in ONE call. IDs are returned in input order. dependsOn can only reference previously submitted IDs. An invalid entry rejects the batch before launch. " +
      queueGuide,
    inputSchema: { tasks: z.array(submission).min(2).max(8) },
  },
  ({ tasks }) => guard(() => enqueue(tasks)),
);
server.registerTool(
  "begin_verification",
  {
    description: "After merging, snapshot the delivered and declared paths just before running tests. Pass this one-time token to record_verification. Does not run commands.",
    inputSchema: idsSchema,
  },
  ({ ids }) => guard(() => text(scheduler.beginVerification(ids))),
);
server.registerTool(
  "record_verification",
  {
    description:
      "Report actual tests after approval, using the token from begin_verification. Failures may enqueue an isolated repair. Collect its new ID using wait_all, review it, begin a NEW verification, rerun tests and record its result. Never duplicate a repair or retry a human hold. This tool does not run commands.",
    inputSchema: { ...idsSchema, command: z.string().min(1).max(500), passed: z.boolean(), summary: z.string().max(1500), token: z.string().min(1).optional() },
  },
  ({ ids, command, passed, summary, token }) => guard(() => text(scheduler.verify(ids, command, passed, summary, token))),
);
server.registerTool(
  "task_stats",
  {
    description: "Execution, review and token statistics by member. Use scheduling=true for aggregate local timing, coverage and acceptance metrics.",
    inputSchema: { scheduling: z.boolean().optional() },
  },
  ({ scheduling }) => guard(() => text(JSON.stringify(scheduling ? summarize(rankingContext([]).history) : Object.fromEntries(stats())))),
);
for (const name of ["wait_any", "wait_all"])
  server.registerTool(
    name,
    {
      description:
        "Wait for " +
        (name === "wait_any" ? "one" : "all") +
        " of the supplied outstanding ids. Handle required approvals (including ancestors). On PENDING (timeout or steering), wait again with the same IDs. Remove IDs only after collecting their results.",
      inputSchema: idsSchema,
    },
    ({ ids }) => guard(() => wait(ids, name === "wait_any")),
  );
server.registerTool(
  "read_task_result",
  {
    description: "Read an 8000-character page of a collected delegation result by ID.",
    inputSchema: { id: z.string(), offset: z.number().int().nonnegative().optional() },
  },
  ({ id, offset }) => guard(() => text(scheduler.page(id, offset))),
);
server.registerTool("list_tasks", { description: "Current turn tasks, ids, dependencies and outstanding approvals.", inputSchema: {} }, () =>
  recoveryError && !scheduler.list().length ? text(recoveryError, true) : text(JSON.stringify(scheduler.list())),
);
server.registerTool("wait_delegation", { description: "Continue waiting for a detached delegation.", inputSchema: { id: z.string() } }, ({ id }) =>
  guard(() => wait([id], false, true)),
);
for (const name of ["cancel_task", "cancel_delegation"])
  server.registerTool(
    name,
    {
      description: "Cancel one queued or running task and collect the cancellation result. On PENDING wait_all before retrying. Collect and review already completed work separately.",
      inputSchema: { id: z.string(), reason: z.string().min(1) },
    },
    ({ id, reason }) => guard(async () => text(await scheduler.cancelForLead(id, reason))),
  );
server.registerTool(
  "set_context",
  {
    description:
      "Save a short team fact, interface contract, decision or validation result for this conversation. Use project: prefix ONLY for facts explicitly shared with all project conversations. Never save secrets. Empty value removes it.",
    inputSchema: { key: keySchema, value: z.string().max(3000) },
  },
  ({ key, value }) => guard(async () => text(await setContext(key, value))),
);
server.registerTool(
  "get_context",
  {
    description: "List conversation context keys, or get selected values. Use contextKeys in submit_task to share selected entries.",
    inputSchema: { keys: z.array(keySchema).max(6).optional() },
  },
  ({ keys }) => guard(() => text(getContext(keys))),
);
server.registerTool(
  "read_change",
  {
    description: "Read a page of an isolated file proposal by review id and exact project-relative file path.",
    inputSchema: { id: z.string(), file: z.string(), offset: z.number().int().nonnegative().optional() },
  },
  ({ id, file, offset }) => guard(() => text(reviewText(id, file, offset))),
);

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
      allowNetwork: z
        .boolean()
        .optional()
        .describe(
          "workspace-write only: allow network inside Codex's sandbox (e.g. for npm install). Default true (same reach as the lead); pass false to keep a task offline",
        ),
      model: z.string().optional().describe("Codex model slug. Omit to use the user's configured default"),
      reasoningEffort: z.enum(["minimal", "low", "medium", "high", "xhigh", "max", "ultra"]).optional().describe("Codex reasoning effort. Omit for the default"),
      timeoutSec: z.number().int().positive().max(3600).optional().describe("Kill after this many seconds (default 900)"),
      fresh: z
        .boolean()
        .optional()
        .describe(
          "Start a new member session instead of continuing this member's previous one in this conversation (use when the task is unrelated to the previous one)",
        ),
      images: z
        .array(z.string())
        .max(10)
        .optional()
        .describe("Absolute paths of images (e.g. the user's attached screenshots) for Codex to see. Must be inside cwd or the conversation's attachments folder"),
      resumeThreadId: z
        .string()
        .optional()
        .describe(
          "Continue an INTERRUPTED Codex delegation in its own thread (the id comes from the [中断后继续] message). task = what to do now, e.g. 'continue where you stopped and finish'. Falls back to a fresh run if the thread is gone.",
        ),
    },
  },
  (args) => dispatch("codex", { ...args, resumeId: args.resumeThreadId }),
);

server.registerTool(
  "delegate_to_deepseek",
  {
    title: "Delegate to DeepSeek",
    description:
      "Run DeepSeek Harness in a private copy. Review its proposal with review_changes. Use read-only for analysis or workspace-write for edits. " +
      "Cheaper: use for boilerplate, tests, docs and second-opinion reviews. " +
      "The task text must contain ALL context it needs. Returns final answer, files changed, duration and token usage. Always review the result.",
    inputSchema: {
      task: z.string().min(1).describe("Complete, self-contained instructions for DeepSeek"),
      cwd: z.string().describe("Absolute path of the working directory"),
      mode: modeSchema.optional(),
      timeoutSec: z.number().int().positive().max(3600).optional().describe("Kill after this many seconds (default 900)"),
      model: z.string().optional().describe("DeepSeek model (deepseek-flash / deepseek-v4-pro). Omit to use the user's default"),
    },
  },
  (args) => dispatch("deepseek", { ...args, mode: args.mode ?? "workspace-write" }),
);

// ---------------------------------------------------------------- registry-driven agents
const agentSummary = (a: AgentDef) =>
  `- ${a.id}（${a.name}）${a.enabled ? "" : "【已停用】"}：${a.role || "（未填写擅长）"}；` +
  `${isPlan ? "当前只读" : "项目读写和命令遵循本轮权限"}`;

server.registerTool(
  "list_agents",
  {
    title: "List agents",
    description:
      "List every agent the user has registered (built-in Codex / DeepSeek plus any added later): id, name, strengths and abilities. Use the id with delegate_to_agent.",
    inputSchema: {},
  },
  () =>
    guard(() =>
      text(
        readAgents()
          .filter((a) => inGroup(a.id))
          .map((a) => {
            const role = GROUP?.members.find((m) => m.id === a.id)?.role;
            return agentSummary({ ...a, role: role || a.role, ...(isPlan ? { canEdit: false, canRun: false } : {}) });
          })
          .join("\n") || "（没有可委派的成员）",
      ),
    ),
);

async function runMember(agentId: string, a: Request, asyncTask: boolean, assignment: string): Promise<Outcome> {
  validate(agentId, a);
  const def = readAgents().find((x) => x.id === agentId);
  const deepseek = agentId === "deepseek" || def?.builtin === "deepseek";
  const cancelled = () => preCancelled.has(delegationScope.getStore()!);
  if (cancelled()) throw new Error("已取消");
  if (a.apiRoute) {
    if (def?.type !== "openai" || def.openai?.baseUrl !== a.apiRoute.baseUrl)
      throw new Error("智谱接入已更改，请重新提交任务。");
    def.defaultEffort = a.apiRoute.effort;
    def.openai.model = a.apiRoute.model;
  }
  if (def?.type === "openai") return runApiMember(def, a, assignment, cancelled);
  // Generic command-line models without the needed native capabilities can
  // still use the same reviewed project tools as API models. Their process
  // starts in a scratch directory, without the original project or its grants.
  if (def?.type === "cli" && !isAgyAgent(def) && (a.mode === "read-only" || !def.canEdit || !def.canRun)) {
    const scratch = mkdtempSync(path.join(os.tmpdir(), "studio-text-member-"));
    try {
      return await runApiMember(def, a, assignment, cancelled, async (prompt, timeoutSec) => {
        const result = await isolatedScope.run(true, () => runOther(agentId, def, { ...a, cwd: scratch, task: prompt, timeoutSec, resumeId: undefined }, false));
        if (typeof result === "string") throw new Error(result);
        return result;
      });
    } finally { rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }); }
  }
  const isolate = deepseek || a.discussion || (asyncTask && a.mode === "workspace-write") || (a.mode === "read-only" && def?.type === "cli" && !isAgyAgent(def));
  if (isolate) {
    const stage = await stageBefore(a.cwd, assignment, cancelled);
    const cwd = path.join(stage.cwd, stage.focus);
    const scope = stage.focus ? `工作目录为 ${stage.focus}。` : "";
    const relative = stage.focus ? `任务中以 ${stage.focus}/ 开头的相对路径请去掉此前缀。` : "";
    const retry = stage.narrowed ? "副本超限后已自动缩小范围重试。" : "";
    let r: AgentResult | string;
    try {
      if (cancelled()) throw new Error("已取消");
      let body = a.task.replaceAll(a.cwd, () => stage.cwd);
      if (path.sep === "\\") body = body.replaceAll(a.cwd.replaceAll("\\", "/"), () => stage.cwd.replaceAll("\\", "/"));
      const task =
        `[隔离任务] ${scope}${relative}${retry}只操作当前副本，使用相对路径。副本可能只含任务相关文件，缺少必需资料时报告缺失路径。没有 .git 和已安装的依赖。不要访问原目录，最终集成测试由组长执行。\n` + body;
      r = await isolatedScope.run(true, () => runComputerWorker(agentId, { ...a, cwd, task }, false, (request, autoResume) =>
        deepseek
          ? delegateToDeepseek({ task: request.task, cwd, timeoutSec: request.timeoutSec, model: request.model, readOnly: request.mode === "read-only" })
          : runOther(agentId, def, request, autoResume)));
      if (typeof r === "string") throw new Error(r);
    } catch (err) {
      await discardStage(stage);
      throw err;
    }
    if (!r.ok || cancelled()) {
      await discardStage(stage);
      return { result: r };
    }
    if (a.mode === "read-only") {
      await discardStage(stage);
      return { result: { ...r, filesChanged: { added: [], modified: [], deleted: [] } }, workspace: scope + retry };
    }
    const proposal = await stageAfter(stage);
    if (proposal && cancelled()) {
      await review(proposal.id, "reject");
      throw new Error("已取消");
    }
    if (proposal) r.filesChanged = proposal.files;
    return { result: r, reviewId: proposal?.id, checks: proposal?.checks, workspace: scope + retry };
  }
  const codex = agentId === "codex" || def?.builtin === "codex";
  const claude = agentId === "claude";
  const key =
    codex || claude || (def?.type === "cli" && isAgyAgent(def))
      ? {
          cwd: a.cwd,
          mode: a.mode ?? "workspace-write",
          model: a.model || (codex ? process.env.MAO_CODEX_MODEL : claude ? claudeMember()?.model : def?.defaultModel) || "",
        }
      : undefined;
  const autoResumeId = key && a.resumeId === undefined && !a.fresh ? pickSession(agentId, key) : undefined;
  if (key) markBusy(agentId);
  try {
    const r = await runComputerWorker(agentId, { ...a, resumeId: a.resumeId ?? autoResumeId }, !!autoResumeId,
      (request, resume) => runOther(agentId, def, request, resume));
    if (key && typeof r !== "string") saveSession(agentId, key, r);
    if (typeof r === "string") throw new Error(r);
    return { result: r };
  } finally {
    if (key) markIdle(agentId);
  }
}

async function runOther(agentId: string, def: AgentDef | undefined, a: Parameters<typeof runMember>[1], autoResume: boolean): Promise<AgentResult | string> {
  if (agentId === "codex" || def?.builtin === "codex")
    return delegateToCodex({
      task: a.task,
      cwd: a.cwd,
      mode: a.mode ?? "workspace-write",
      model: a.model,
      timeoutSec: a.timeoutSec,
      resumeThreadId: a.resumeId,
      autoResume,
      images: a.images,
      allowNetwork: a.allowNetwork,
      reasoningEffort: a.reasoningEffort,
    });
  if (agentId === "claude" && claudeMember())
    return delegateToClaude({
      task: a.task,
      cwd: a.cwd,
      readOnly: a.mode === "read-only",
      timeoutSec: a.timeoutSec,
      model: a.model,
      resumeId: a.resumeId,
      autoResume,
    });
  if (!def)
    return `没有 id 为 ${agentId} 的智能体。可用：${readAgents()
      .map((x) => x.id)
      .join(", ")}`;
  if (!def.enabled) return `智能体 ${def.name} 已被用户停用`;
  const dir = checkCwd(a.cwd);
  const t = a.timeoutSec ?? DEFAULT_TIMEOUT_SEC;
  if (def.type === "cli") {
    const wait = await ensureAgentLogin(def.id, def.name, () => cliHealthy(def), Number(process.env.MAO_LOGIN_WAIT_SEC ?? 600));
    if (wait) return wait;
    return runCliAgent(def, a.task, dir, t, a.model, a.resumeId, a.mode === "read-only", autoResume);
  }
  return `不支持的智能体类型：${def.type}`;
}

server.registerTool(
  "delegate_to_agent",
  {
    title: "Delegate to agent",
    description:
      "Delegate a self-contained task to any registered agent by id (see list_agents). Codex and DeepSeek also keep their own tools. " +
      "API members use isolated project tools according to list_agents. Review their staged changes via review_changes.",
    inputSchema: {
      agentId: z.string().describe("Agent id from list_agents"),
      task: z.string().min(1).describe("Complete, self-contained instructions"),
      cwd: z.string().describe("Absolute path of the working directory"),
      mode: z
        .enum(["read-only", "workspace-write"])
        .optional()
        .describe("For all members: read-only for analysis or review, workspace-write to allow edits"),
      model: z.string().optional().describe("Optional model override (if the agent supports {model})"),
      timeoutSec: z.number().int().positive().max(3600).optional(),
      fresh: z
        .boolean()
        .optional()
        .describe(
          "Start a new member session instead of continuing this member's previous one in this conversation (use when the task is unrelated to the previous one)",
        ),
      resumeId: z
        .string()
        .optional()
        .describe(
          "Continue an INTERRUPTED delegation in its own session: Codex thread id, Claude session id, or Gemini (Antigravity) conversation id, from the [中断后继续] message",
        ),
    },
  },
  ({ agentId, ...args }) => dispatch(agentId, args),
);

server.registerTool(
  "review_changes",
  {
    title: "Review isolated changes",
    description:
      "Approve or reject an isolated proposal by review id, optionally only selected files. Conflicts remain pending. The lead coordinates the final decision with the team.",
    inputSchema: {
      id: z.string().describe('Review id, e.g. "r1"'),
      decision: z.enum(["approve", "reject"]),
      files: z.array(z.string()).optional(),
      note: z.string().optional().describe("Short reason, shown to the user"),
    },
  },
  ({ id, decision, files }) =>
    guard(async () => {
      if (isPlan) throw new Error("计划模式不能写入项目");
      const r = await review(id, decision, files);
      if (r.complete) scheduler.reviewed(id, r.approved);
      return text(r.text, !!r.conflicts.length);
    }),
);

// 副组长: the group's deputy. The 组长 talks a non-trivial task over with it before splitting the work.
const DEPUTY = process.env.MAO_DEPUTY && process.env.MAO_DEPUTY !== (process.env.MAO_LEAD ?? "claude") ? process.env.MAO_DEPUTY : "";
if (DEPUTY) {
  server.registerTool(
    "consult_deputy",
    {
      title: "Consult deputy",
      description:
        `Talk the plan over with the group's 副组长 (${DEPUTY}) before splitting a non-trivial task. It can inspect or verify work under the conversation's permissions and answers briefly. ` +
        "Give the goal, your plan and the questions you want its view on. Then decide together and say what you decided. Skip for trivial tasks. " +
        "For a review of staged changes, include the diff in the topic and ask whether to approve.",
      inputSchema: {
        topic: z.string().min(1).describe("Goal, your plan, open questions — self-contained"),
        cwd: z.string().describe("Absolute path of the project folder"),
      },
    },
    ({ topic, cwd }) => {
      const task =
        "[组长·副组长讨论] 你是这个工作组的副组长。组长想听听你的意见（分工前的方案讨论，或审查组员的改动）：请阅读需要的代码，然后用中文简短回答（300 字以内）：" +
        "方案讨论 → 你同意的部分、风险或遗漏、更好的做法、建议的分工；审查改动 → 能不能批准、要拒绝哪些文件和原因。遵循本轮对话权限，可读取资料、执行必要验证及现场检查。讨论以给出意见为目标，项目修改必须经过审查。\n\n" +
        topic;
      return dispatch(DEPUTY, { task, cwd, mode: isPlan ? "read-only" : "workspace-write", timeoutSec: 600, fresh: true, discussion: true }, true);
    },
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
    () => guard(async () => text(projectStatus() + (await takeUnread()))),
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
    ({ paths, reason }) => guard(async () => text((await claimFiles(paths, reason)) + (await takeUnread()) + noteFiles(paths))),
  );
  server.registerTool(
    "release_files",
    {
      title: "Release files",
      description: "Release claimed files when you are done with them (omit paths to release everything). Always release at the end of a run.",
      inputSchema: { paths: z.array(z.string()).optional() },
    },
    ({ paths }) => guard(async () => text((await releaseFiles(paths)) + (await takeUnread()))),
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
    ({ paths, reason, timeoutSec }) => guard(async () => text((await waitForFiles(paths, timeoutSec ?? 600, reason)) + (await takeUnread()) + noteFiles(paths))),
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
    ({ to, text: t, kind }) => guard(async () => text((await postNote(to, t, kind ?? "note")) + (await takeUnread()))),
  );
  server.registerTool("read_notes", { title: "Read notes", description: "Read unread messages from other conversations in this project.", inputSchema: {} }, () =>
    guard(async () => text(await readNotes())),
  );
}

// Desktop app: API keys saved in Settings (DEEPSEEK_API_KEY / GEMINI_API_KEY) and the app-managed tools on PATH.
useManagedPath();
quietAgyUpdater(); // MCP launchers may filter the parent environment.
if (process.env.MAO_APP_URL && process.env.MAO_APP_TOKEN) {
  try {
    const r = await fetch(`${process.env.MAO_APP_URL}/env`, {
      headers: { authorization: `Bearer ${process.env.MAO_APP_TOKEN}` },
      signal: AbortSignal.timeout(5000),
    });
    const j: any = await r.json();
    for (const [k, v] of Object.entries(j?.env ?? {})) if (/^(DEEPSEEK|GEMINI)_API_KEY$/.test(k) && typeof v === "string" && v) process.env[k] = v;
  } catch {
    /* app not reachable: keep the inherited environment */
  }
}
if (process.argv[2] === "--lead") {
  if (!GROUP || GROUP.lead !== process.env.MAO_LEAD || inGroup(process.env.MAO_LEAD ?? "")) throw new Error("工作组组长配置无效");
  const { runLead } = await import("./lead.js");
  await runLead(server, scheduler, async lead => {
    if (!automaticGlm(lead)) return;
    const live = await availability([lead], lead.id, undefined, [lead.id]);
    if (live.unavailable[lead.id]) throw new Error(live.unavailable[lead.id]);
  });
} else {
  process.stdin.on("close", () => {
    scheduler.close(true);
    setTimeout(() => process.exit(0), 3000).unref();
  });
  await server.connect(new StdioServerTransport());
}
