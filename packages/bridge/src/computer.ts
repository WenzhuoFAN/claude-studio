import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { delegationScope, preCancelled, repairScope } from "./runner.js";
import { computerActionSchema, computerShape, COMPUTER_PROTOCOL, type ComputerReply } from "./computerProtocol.js";
export { COMPUTER_PROTOCOL, type ComputerReply, type ComputerAction, type ComputerCaller } from "./computerProtocol.js";

export function computerAvailable(): boolean {
  return !repairScope.getStore() && process.env.MAO_COMPUTER_USE === "1" && !!process.env.MAO_APP_URL && !!process.env.MAO_APP_TOKEN && !!process.env.MAO_COMPUTER_RUN_ID;
}

export async function computerUse(agentId: string, args: unknown): Promise<ComputerReply> {
  if (!computerAvailable()) return { ok: false, text: "当前执行环境没有连接工作室桌面工具。" };
  const parsed = computerActionSchema.safeParse(args);
  if (!parsed.success) return { ok: false, text: "Computer Use 参数格式错误，请按工具说明重新调用。" };
  const taskId = delegationScope.getStore();
  if (taskId && preCancelled.has(taskId) && parsed.data.action !== "release") return { ok: false, text: "任务已经取消。" };
  try {
    const response = await fetch(process.env.MAO_APP_URL + "/computer/action", {
      method: "POST", redirect: "error",
      headers: { authorization: "Bearer " + process.env.MAO_APP_TOKEN, "content-type": "application/json" },
      body: JSON.stringify({ runId: process.env.MAO_COMPUTER_RUN_ID, turnId: process.env.MAO_TURN_ID, agentId, taskId, operation: parsed.data }),
      signal: AbortSignal.timeout(120_000),
    });
    const result = await response.json() as ComputerReply;
    if (!response.ok || typeof result.text !== "string") return { ok: false, text: result.text || "桌面工具暂不可用。" };
    return result;
  } catch {
    return { ok: false, text: "无法连接桌面工具或等待授权超时。" };
  }
}

export function registerComputerUse(server: McpServer) {
  if (!computerAvailable()) return;
  server.registerTool("computer_use", {
    title: "Computer Use",
    description: COMPUTER_PROTOCOL,
    annotations: { readOnlyHint: process.env.MAO_PERMISSION === "plan" },
    inputSchema: computerShape,
  }, async (args) => {
    const reply = await computerUse(process.env.MAO_LEAD ?? "claude", args);
    return { content: [{ type: "text" as const, text: reply.text }, ...(reply.image ? [{ type: "image" as const, mimeType: reply.image.mimeType, data: reply.image.data }] : [])], isError: !reply.ok };
  });
}
