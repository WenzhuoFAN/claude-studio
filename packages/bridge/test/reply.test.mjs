import { test } from "node:test";
import assert from "node:assert/strict";
import { workerReplyMode, runWorkerReply } from "../dist/workerReply.js";
import { claudeAnswer } from "../dist/claudeOutput.js";
import { replyMode, requestsTools, toolActivity, TOOLS_SIGNAL } from "../dist/reply.js";

const base = { task: "只回复 OK", cwd: process.cwd(), timeoutSec: 50, mode: "read-only" };
const result = (patch = {}) => ({
  result: {
    status: "completed",
    ok: true,
    filesChanged: { added: [], modified: [], deleted: [] },
    errors: [],
    finalAnswer: TOOLS_SIGNAL,
    usage: { totalTokens: 25, cachedInputTokens: 18 },
    ...patch,
  },
});

test("短答只用于独立问题，保留上下文、依赖、测试、桌面和写入任务的完整能力", () => {
  for (const task of [
    "只回复 OK",
    "请只读计算 2+2，直接给出结果，不修改任何文件。",
    "请计算 2+2，只回复结果。只读，不要修改任何文件。",
    "计算 2+2，仅回复一个数字。",
    "只读任务：计算 2+2，只回复结果和一句简要说明。不要修改任何文件。",
    "只读计算 2+2，不需要编辑任何文件或运行需要写入的命令。请直接给出计算结果，并简要说明未涉及文件改动。",
    "只回答问题，不要修改任何文件：请计算 2+2 等于多少，并直接给出答案。",
    "只读计算 2+2 并给出结果，不要修改任何文件。",
    "只读计算 2+2，不要访问或修改任何文件。仅回复一行，格式为：结果：<数值>",
    "请计算 9 ÷ 3 并返回答案。",
    "计算 2+2 等于多少？只读模式，只需回复计算结果。",
    "用一句话解释闭包。只读。",
    "Calculate 29 * 5. Return only the number.",
  ])
    assert.equal(workerReplyMode({ ...base, task }, true), "auto", task);
  for (const patch of [
    { mode: "workspace-write" },
    { kind: "edit" },
    { kind: "test" },
    { kind: "desktop" },
    { writePaths: ["out"] },
    { retryOf: "failed" },
    { dependsOn: ["before"] },
    { requireVerified: true },
    { images: ["file"] },
    { contextKeys: ["key"] },
    { resumeId: "thread-name" },
    { task: "只回复 OK。把结果保存到 README。" },
    { task: "计算 2+2，请把最后结果输出到文件。" },
    { task: "计算 2+2，直接给出目录。" },
    { task: "计算 2+2，给出结果并检查文件改动。" },
    { task: "计算 2+2，请简要说明文件改动。" },
    { task: "计算 2+2，不需要编辑文件或运行需要写入的命令，请执行测试。" },
    { task: "只回答问题，不要修改任何文件：请计算 2+2 等于多少，并测试。" },
    { task: "只读计算 2+2，不要访问或修改任何文件。仅回复一行，格式为：结果：<README 内容>" },
    { task: "请计算 9 ÷ 3 并返回答案及测试结果。" },
    { task: "只读，给出测试结果。" },
    { task: "让 Kimi 审核这次提交" },
    { task: "把任务交给 GLM，解释闭包" },
    { task: "分析当前工程里的闭包" },
  ])
    assert.equal(workerReplyMode({ ...base, ...patch }, true), undefined, JSON.stringify(patch));
  assert.equal(replyMode("你好，让 Codex 算 2+2", true), undefined);
  assert.equal(replyMode("谢谢，继续进行上一步", true), undefined);
  assert.equal(replyMode("再举个例子", false), undefined);
  assert.equal(replyMode("再举个例子", true), "auto");
});

test("文件读取限定在明确的单一相对路径，跟进问题只在同一精简会话中使用", () => {
  for (const task of ["read src/test.ts", "请读取 evidence.txt 的内容，只回复其中的代号。", "查看 信息.csv"]) {
    assert.equal(workerReplyMode({ ...base, task }, true), "files");
    assert.equal(workerReplyMode({ ...base, task }, false), undefined);
  }
  for (const task of [
    "read /data/x.txt",
    "read C:\\temp\\file.txt",
    "读取 ../files/test.txt",
    "读取 .env",
    "read *.txt",
    "read a.txt and write b.txt",
  ])
    assert.equal(workerReplyMode({ ...base, task }, true), undefined);
  for (const task of ["刚才读到的代号是什么？只回复代号。", "再举个例子"]) {
    assert.equal(workerReplyMode({ ...base, task }, true, false), undefined);
    assert.equal(workerReplyMode({ ...base, task }, true, true), "auto");
  }
});

test("副组长纯问答保持原始讨论指令，要求查证时恢复原权限且只合计一次", async () => {
  const a = {
    ...base,
    task: "[讨论] 风险，验证，中文，300 字以内\n解释闭包",
    mode: "workspace-write",
    discussion: true,
    discussionTopic: "解释闭包",
  };
  const mode = workerReplyMode(a, false);
  const calls = [];
  const { outcome, compact } = await runWorkerReply(
    "custom",
    a,
    mode,
    () => false,
    async (arg, profile, prior) => {
      calls.push({ arg, profile, prior });
      return profile ? result() : result({ finalAnswer: "经检查", usage: { totalTokens: 50, cachedInputTokens: 12 } });
    },
  );
  assert.equal(calls.length, 2);
  assert.ok(calls[0].arg.task.includes(a.task));
  assert.equal(calls[0].arg.mode, "read-only");
  assert.equal(calls[1].arg.task, a.task);
  assert.equal(calls[1].arg.mode, "workspace-write");
  assert.equal(calls[1].prior.finalAnswer, TOOLS_SIGNAL);
  assert.ok(calls[1].arg.timeoutSec <= a.timeoutSec);
  assert.equal(compact, false);
  assert.equal(outcome.result.finalAnswer, "经检查");
  assert.deepEqual(outcome.result.usage, { totalTokens: 75, cachedInputTokens: 30 });
});

test("短答取消、失败、已操作或显式禁用工具后不重放，保留真实用量", async () => {
  for (const reason of ["explicit", "used", "cancelled", "failed", "files", "commands"]) {
    let called = 0,
      cancelled = false;
    const { outcome } = await runWorkerReply(
      "custom",
      base,
      reason === "explicit" ? "explicit" : "auto",
      () => cancelled,
      async () => {
        called++;
        cancelled = reason === "cancelled";
        return result(
          reason === "used"
            ? { usedTools: true }
            : reason === "failed"
              ? { ok: false, status: "failed" }
              : reason === "files"
                ? { filesChanged: { added: ["x"], modified: [], deleted: [] } }
                : reason === "commands"
                  ? { commands: [{}] }
                  : {},
        );
      },
    );
    assert.equal(called, 1, reason);
    assert.equal(outcome.result.ok, false);
    assert.equal(outcome.result.finalAnswer, "");
    assert.equal(outcome.result.usage.totalTokens, 25);
    if (reason === "cancelled") assert.equal(outcome.result.status, "cancelled");
  }
});

test("只在 Claude 实际回答与指定的字面值完全一致时去掉整段包装", () => {
  for (const [task, actual, expected] of [
    ["只回复 OK", "<final_answer>OK</final_answer>", "OK"],
    ["只回复「兰舟71」", "<metadata>兰舟71</metadata>", "兰舟71"],
    ["只回复 OK", "<metadata>YES</metadata>", "<metadata>YES</metadata>"],
    ["举例说明 XML", "<metadata>OK</metadata>", "<metadata>OK</metadata>"],
  ]) {
    assert.equal(claudeAnswer(actual, task), expected);
  }
});

test("第二次请求结束后不再重试，缺少回执时不记为免费", async () => {
  const signal = JSON.stringify({ studioTool: "read_file", arguments: { path: "report.txt" } });
  for (const text of [TOOLS_SIGNAL, signal]) {
    let count = 0;
    const { outcome } = await runWorkerReply(
      "custom",
      base,
      "auto",
      () => false,
      async () => {
        count++;
        return count === 1 ? result() : result({ finalAnswer: text, usage: undefined });
      },
    );
    assert.equal(count, 2);
    assert.equal(outcome.result.ok, false);
    assert.deepEqual(outcome.result.usage, { totalTokens: 25, cachedInputTokens: 18, missingCalls: 1 });
  }
  assert.equal(requestsTools("例子 " + signal), false);
  assert.equal(requestsTools(signal), true);
  for (const e of [
    { type: "tool_call" },
    { type: "action" },
    { item: { type: "dynamic_tool_call" } },
    { step_update: { step_type: "tool" } },
    { type: "assistant", message: { content: [{ type: "tool_use" }] } },
  ])
    assert.equal(toolActivity(e), true);
});
