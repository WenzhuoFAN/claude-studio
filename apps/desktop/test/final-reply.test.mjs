import { test } from "node:test";
import assert from "node:assert/strict";
import { calls, finish, opts, project, settings, studio, success } from "./run-fixture.mjs";
import { latestSuggestions } from "../src/shared/suggestions.ts";
import { ActionIndex } from "../src/shared/actions.ts";

const assistant = (...texts) => ({ type: "assistant", message: { content: texts.map(text => ({ type: "text", text })) } });
const message = (text, phase) => ({ type: "item.completed", item: { type: "agent_message", text, phase } });
const done = { type: "turn.completed", usage: { input_tokens: 20, output_tokens: 8 } };

test("Claude preserves a distinct final frame after a progress message, including its next steps", async () => {
  const app = studio();
  const { id } = await app.start("检查项目", project, "p", opts);
  calls[0].line(assistant("正在核对结果。"));
  finish(calls[0], { ...success, result: "检查发现两个未使用的文件。要删除吗？\n\n```next-steps\n先保留\n```" });
  const events = app.events(id);
  const texts = events.filter(e => e.k === "text");
  assert.deepEqual(texts.map(e => e.text), ["正在核对结果。", "检查发现两个未使用的文件。要删除吗？"]);
  assert.equal(events.find(e => e.k === "result").answerSeq, texts[1].seq);
  assert.deepEqual(latestSuggestions(events), { seq: texts[1].seq, items: ["先保留"] });
  assert.equal(calls.length, 1);
});

test("Claude keeps a multi-block reply together and does not repeat a matching result or a verdict", async () => {
  const app = studio();
  const { id } = await app.start("检查项目", project, "p", opts);
  const text = "共修复两处。\n\n审查结论：[d123] 通过\n已验证。";
  calls[0].line(assistant("共修复两处。", "审查结论：[d123] 通过\n已验证。"));
  finish(calls[0], { ...success, result: text + "\n" });
  const events = app.events(id);
  assert.deepEqual(events.filter(e => e.k === "text").map(e => e.text), [text]);
  assert.equal(events.filter(e => e.k === "verdict").length, 1);
  assert.equal(events.find(e => e.k === "result").answerSeq, events.find(e => e.k === "text").seq);
});

test("a last-block echo cannot replace the conclusion or drop the lead's suggested replies", async () => {
  const app = studio();
  const { id } = await app.start("检查文件", project, "p", opts);
  calls[0].line(assistant("检查发现两处冲突。", "需要查看详情吗？\n\n```next-steps\n查看详情\n```"));
  finish(calls[0], { ...success, result: "需要查看详情吗？" });
  const events = app.events(id);
  assert.deepEqual(events.filter(e => e.k === "text").map(e => e.text), ["检查发现两处冲突。\n\n需要查看详情吗？"]);
  assert.deepEqual(latestSuggestions(events)?.items, ["查看详情"]);
});

test("each Claude result refers to its own answer even without an echoed result string", async () => {
  const app = studio();
  const { id } = await app.start("检查第一项", project, "p", opts);
  calls[0].line(assistant("甲"));
  calls[0].line({ ...success, result: "" });
  finish(calls[0], { ...success, result: "乙" });
  const events = app.events(id);
  assert.deepEqual(events.filter(e => e.k === "result").map(r => events.find(e => e.seq === r.answerSeq)?.text), ["甲", "乙"]);
});

test("Codex commentary alone is not an answer, including when only a file was delivered", async () => {
  for (const delivery of [false, true]) {
    const app = studio();
    const { id } = await app.start("修复项目", project, "p", { ...opts, groupId: "second" });
    const child = calls.at(-1);
    if (delivery) child.line({ type: "item.completed", item: { type: "file_change", id: "edit", status: "completed", changes: [{ path: "a.ts" }] } });
    child.line(message("我再检查一下。", "commentary"));
    finish(child, done);
    const events = app.events(id);
    const result = events.find(e => e.k === "result");
    assert.equal(result.ok, delivery);
    assert.equal(app.meta(id).status, delivery ? "done" : "failed");
    assert.equal(result.answerSeq, null);
    assert.equal(events.find(e => e.k === "text").text, "我再检查一下。");
  }
});

test("native and API leads link the actual reply without repeating it in history", async () => {
  for (const lead of ["codex", "deepseek"]) {
    const app = studio({ ...settings, groupPresets: [{ id: "g", name: "组", lead, members: [] }] },
      [{ id: lead, name: lead, builtin: lead, enabled: true, type: "builtin" }]);
    const { id } = await app.start("检查项目", project, "p", { ...opts, groupId: "g" });
    const child = calls.at(-1);
    if (lead === "codex") {
      child.line(message("检查中", "commentary"));
      child.line(message("没有发现异常。", "final_answer"));
      finish(child, done);
    } else finish(child, { type: "answer", text: "没有发现异常。" });
    const events = app.events(id);
    const result = events.find(e => e.k === "result");
    assert.equal(events.find(e => e.seq === result.answerSeq)?.text, "没有发现异常。");
    assert.equal(events.filter(e => e.text === "没有发现异常。").length, 1);
  }
});

test("a delivery without a reply cannot revive questions or suggestions from progress", async () => {
  const app = studio();
  const { id } = await app.start("修复项目", project, "p", { ...opts, groupId:"second" });
  calls[0].line({ type: "item.completed", item: { type: "file_change", id: "x", status: "completed", changes: [{ path: "a.ts" }] } });
  calls[0].line(message("先做检查吗？\n\n```next-steps\n继续检查\n```", "commentary"));
  finish(calls[0], done);
  const events = app.events(id);
  const index = new ActionIndex();
  for (const event of events) index.accept(event);
  assert.equal(latestSuggestions(events), undefined);
  assert.equal(index.list(app.meta(id)).some(a => a.kind === "question"), false);
});
