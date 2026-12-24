import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import path from "node:path";
import { z } from "zod";
import { macOperation } from "./macOperation.js";
import type { Scheduler } from "./tasks.js";
import { claimEdit, collabEnabled, takeUnread } from "./collab.js";

const operation = z.enum(["screen", "input", "both"]);
type Operation = z.infer<typeof operation>;
const text = (value: string, isError = false) => ({ content: [{ type: "text" as const, text: value }], isError });

async function preflight(op: Operation) {
  const unknown = { ok: false, report: "未确认 Mac 系统权限。暂停相应操作，在工作室「设置 → 系统权限」重新检查。" };
  try {
    const response = await fetch(process.env.MAO_APP_URL + "/mac-permissions", {
      headers: { authorization: "Bearer " + process.env.MAO_APP_TOKEN },
      signal: AbortSignal.timeout(4000),
      redirect: "error",
    });
    if (!response.ok) return unknown;
    const data = await response.json() as Record<string, unknown>;
    if (data?.ok !== true) return unknown;
    const checks: [string, unknown][] = [];
    if (op !== "input") checks.push(["屏幕录制", data.screen]);
    if (op !== "screen") checks.push(["辅助功能", data.accessibility], ["模拟输入（子进程）", data.postEvent]);
    const ok = checks.every(([, status]) => status === "granted");
    const report = checks.map(([label, state]) => label + " " +
      (state === "granted" ? "已授权" : state === "denied" ? "未授权" : state === "restricted" ? "受限" : state === "not-determined" ? "尚未决定" : "未知")).join("，");
    return { ok, report: report + "。" + (ok
      ? "仅为工作室预检。实际执行脚本仍须自行核验，不能据此声称操作成功。"
      : "暂停未获授权或状态未知的操作。请用户在工作室「设置 → 系统权限」检查相应项目，返回后重新检测。可继续不依赖这些权限的工作。") };
  } catch {
    return unknown;
  }
}

/** One bridge per turn. A discussion is not a submitted assignment. */
export function registerDesktopGuard(server: McpServer, scheduler: Scheduler) {
  const mac = process.env.MAO_MAC_PERMISSIONS === "1" && !!process.env.MAO_APP_URL && !!process.env.MAO_APP_TOKEN;
  const plan = process.env.MAO_PERMISSION === "plan";
  const split = process.env.MAO_SMART_SPLIT === "1" && !plan;
  const board = collabEnabled() && !plan;
  let reminded = false;
  let firstFile: string | undefined;
  const remind = () => {
    if (!split || reminded || scheduler.participation === "delegated") return "";
    reminded = true;
    const consult = process.env.MAO_DEPUTY && scheduler.participation === "solo" ? "先用 consult_deputy 讨论可拆部分，" : "";
    return "\n[工作室调度] 本轮尚未派发实际任务。若任务复杂、有可独立完成的工作且用户未限制分工，" + consult +
      "现在用 submit_task 或 submit_tasks 安排逻辑、测试、现场操作或审查。桌面操作同一时间由一位智能体执行。不要把可做的工作推迟到授权或主流程完成后。";
  };

  // The project board often sees the scope before any editor does. Only keep
  // the first path, shared between separate claims and the Claude edit hook.
  const noteFiles = (paths: string[]) => {
    if (!split || reminded || scheduler.participation === "delegated") return "";
    for (const value of paths) {
      if (!value) continue;
      const file = path.resolve(process.env.MAO_PROJECT_DIR || ".", value);
      firstFile ??= file;
      if (file !== firstFile || value.includes("*")) return remind();
    }
    return "";
  };

  if (mac) {
    server.registerTool(
      "check_mac_permissions",
      {
        title: "检查 Mac 系统权限",
        description: "Check live macOS desktop permissions before screen capture or synthetic mouse/keyboard input. Read-only. No prompts, screenshots or input. Recheck after permission changes.",
        inputSchema: { operation: operation.default("both") },
        annotations: { readOnlyHint: true },
      },
      async ({ operation: op }) => {
        const result = await preflight(op);
        return text(result.report + remind(), !result.ok);
      },
    );
  }

  if (process.env.MAO_LEAD === "claude" && (mac || split || board)) {
    server.registerTool(
      "studio_guard",
      {
        description: "Internal Claude Code lifecycle hook. Do not invoke directly.",
        inputSchema: { event: z.enum(["PreToolUse", "PostToolUse"]), value: z.string(), edit: z.literal("1").optional() },
      },
      async ({ event, value, edit }) => {
        const output = (fields: Record<string, string>) =>
          text(JSON.stringify({ hookSpecificOutput: { hookEventName: event, ...fields } }));
        if (event === "PostToolUse") {
          const additionalContext = noteFiles([value]);
          if (additionalContext) return output({ additionalContext });
        }
        if (event === "PreToolUse" && edit) {
          if (!board) return text("{}");
          // The board is advisory: an unreadable one must not stop the work.
          const held = await claimEdit(value).catch(() => "");
          if (held) return output({ permissionDecision: "deny", permissionDecisionReason: "[同项目协作] " + held });
          // The lead may make no other board call this turn, so notes for it arrive here too.
          const additionalContext = (await takeUnread().catch(() => "")).trim();
          return additionalContext ? output({ additionalContext }) : text("{}");
        }
        if (event === "PreToolUse" && mac) {
          const op = macOperation(value);
          if (op) {
            const result = await preflight(op);
            if (!result.ok) return output({ permissionDecision: "deny", permissionDecisionReason: "[Mac 系统权限] " + result.report + remind() });
            const additionalContext = remind();
            if (additionalContext) return output({ additionalContext });
          }
        }
        // Leave the existing tool permission rules in charge. Never auto-allow.
        return text("{}");
      },
    );
  }
  return noteFiles;
}
