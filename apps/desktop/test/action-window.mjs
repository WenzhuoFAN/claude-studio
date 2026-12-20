// Offline Electron acceptance, with the production index and compiled renderer.
// STUDIO_PHASE2_CAPTURE can point at a local PNG to keep the real window capture.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import electron from "electron";
import { recoveryWorkflow } from "./action-workflow.mjs";
import { ActionIndex } from "../src/shared/actions.ts";

function demo() {
  const projects = ["星图工作台", "移动端应用", "设计系统"].map((name, i) => ({ id: "project" + i, name, folder: "/studio/" + ["atlas", "mobile", "design"][i] }));
  const runs = [], actions = [], events = {};
  const id = n => "d" + String(n).padStart(16, "0");
  function thread(n, project, title, minutes, status, add) {
    const index = new ActionIndex();
    const startedAt = Date.now() - minutes * 60000 - 9000;
    const meta = { id: "r" + n, title, projectId: projects[project].id, workdir: projects[project].folder, status, startedAt,
      lastAt: startedAt + 3000, options: { groupId: "default", permission: "whitelist" }, turnLead: "claude" };
    const log = events[meta.id] = [];
    const append = e => {
      const event = { ...e, t: startedAt + log.length * 1000, seq: log.length + 1 };
      log.push(event);
      index.accept(event);
    };
    append({ k: "user", text: title });
    const submit = (task, i = n, who = "codex") => append({ k: "delegate", id: id(i), who, task, queued: true });
    add(append, submit, meta);
    actions.push(...index.pending(meta));
    runs.push(meta);
  }
  thread(1, 0, "交付面板与批量审查", 26, "running", (add, submit) => {
    submit("确认逐文件审查面板的剩余改动");
    add({ k: "task_started", id: id(1), who: "codex" });
    const fileReviews = ["ReviewCard.tsx", "review.css", "summary.ts"].map(path => ({ path, status: "pending" }));
    add({ k: "delegate_result", id: id(1), reviewId: "review", who: "codex", ok: true, status: "completed", files: fileReviews.map(f => "~ " + f.path), answer: "请审查剩余文件。", fileReviews });
    add({ k: "task_review_progress", id: id(1), fileReviews: fileReviews.map((f, i) => i ? f : { ...f, status: "approved_written" }) });
    for (const i of [11,12]) {
      submit(i === 11 ? "验证审查列表" : "更新交互文档", i, "gemini");
      add({ k: "task_wait", id: id(i), waitReason: { kind: "approval", taskId: id(1) } });
    }
  });
  thread(2, 1, "离线同步与弱网重试", 14, "running", (add, submit) => {
    submit("重新验证离线队列的冲突处理逻辑");
    add({ k: "delegate_result", id: id(2), who: "codex", status: "completed", ok: true, files: ["~ sync.ts"], answer: "" });
    add({ k: "verification", id: id(2), command: "npm test", passed: false, status: "stale", summary: "sync.ts 在测试后发生变化" });
    submit("打包测试版本", 21, "gemini");
    add({ k: "task_wait", id: id(21), waitReason: { kind: "verification", taskId: id(2) } });
  });
  thread(3, 2, "组件文档与视觉回归", 41, "interrupted", (add, submit, meta) => {
    const task = "继续生成深色主题组件的对照样例";
    submit(task);
    add({ k: "task_interrupted", task, who: "codex", id: id(3), reason: "调度进程意外退出，任务已中断", at: meta.startedAt });
  });
  thread(4, 0, "工作区项目导航", 9, "done", (add) => {
    add({ k: "text", text: "切换项目时，是否保留上次选择的筛选条件？" });
    add({ k: "exit", stopped: false, code: 0 });
  });
  thread(5, 1, "本地数据迁移", 6, "running", (add) => {
    add({ k: "tool", id: "command", name: "Bash", cmd: "npm run migrate", summary: "迁移", description: "运行本地数据库迁移脚本" });
    add({ k: "tool_result", id: "command", isError: true, preview: "requires approval" });
  });
  thread(6, 2, "统一色彩变量", 3, "running", (add, submit) => {
    submit("更新导航组件中的主题色变量");
    add({ k: "task_wait", id: id(6), waitReason: { kind: "external_files", holder: { taskId: id(7), leader: "claude", runId: "r7", paths: ["src/theme.css"] } } });
    add({ k: "tool", id: "choice", name: "AskUserQuestion", summary: "是否保留当前的主题色变量？" });
  });
  assert.equal(actions.length, 6);
  assert.ok(!actions.some(a => a.runId === "r4"), "a completed conversation ending in a question is not actionable");
  return { projects, runs, actions, events };
}

test("Phase 2 Electron inbox filters, jumps into a review, updates badge, confirms recovery and cancels a conflict", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "studio-inbox-"));
  try {
    writeFileSync(path.join(dir, "fixture.json"), JSON.stringify(demo()));
    const result = spawnSync(electron, [fileURLToPath(new URL("action-window.cjs", import.meta.url)), dir], { encoding: "utf8", timeout: 45000 });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr + result.stdout);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Phase 2 full Electron startup recovers a killed Bridge and protects an external edit over real IPC",
  { skip: process.platform !== "darwin" }, t => recoveryWorkflow(t, demo()));

test("Phase 2 Electron redispatch click creates just one fresh isolated job which must be approved and reverified",
  { skip: process.platform !== "darwin" }, t => recoveryWorkflow(t, demo(), true));
