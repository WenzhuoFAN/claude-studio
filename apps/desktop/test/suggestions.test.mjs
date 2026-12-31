import { test } from "node:test";
import assert from "node:assert/strict";
import { calls, finish, opts, project, settings, studio, success } from "./run-fixture.mjs";
import { latestSuggestion, splitSuggestions } from "../src/shared/suggestions.ts";

const block = "```next-steps\n- 先模拟部署并核对结果\n2. 直接上线\n直接上线\n```";
const items = ["先模拟部署并核对结果"];

test("the block is taken out of the reply, wherever the app appended text", () => {
  assert.deepEqual(splitSuggestions("已完成。\n\n" + block), { text: "已完成。", suggestions: items });
  assert.deepEqual(splitSuggestions("已完成。\n\n" + block + "\n\n已写入 2 个文件"), { text: "已完成。\n\n已写入 2 个文件", suggestions: items });
  assert.deepEqual(splitSuggestions("已完成。\r\n```next-steps\r\n继续\r\n"), { text: "已完成。", suggestions: ["继续"] }, "unclosed fence");
  assert.deepEqual(splitSuggestions("已完成。\n```next-steps\n```"), { text: "已完成。" });
  const other = "示例\n\n\n\n```bash\nnpm test\n```";
  assert.deepEqual(splitSuggestions(other), { text: other });
  assert.deepEqual(splitSuggestions(block), { text: block }, "never leave an empty reply");
});

test("only the last reply of a completed turn offers a suggestion", () => {
  const at = (...list) => latestSuggestion(list.map((e, i) => ({ seq: i + 1, t: 0, ...e })));
  const user = { k: "user", text: "做" }, reply = { k: "text", text: "好", suggestions: items };
  const exit = { k: "exit", code: 0, stopped: false };
  assert.deepEqual(at(user, reply, exit), { seq: 2, text: items[0] });
  assert.equal(at(user, reply, exit, user), undefined);
  assert.equal(at(user, reply, { ...exit, stopped: true }), undefined);
  assert.equal(at(user, reply, { ...exit, code: 1 }), undefined);
  assert.equal(at(user, reply, { k: "text", text: "没有待办" }, exit), undefined);
  const older = { ...reply, suggestions: ["先模拟部署", "直接上线"] };
  assert.equal(at(user, older, exit), undefined, "older conversations hold the options of a question");
  const offer = (text) => at(user, { k: "text", text }, exit)?.text;
  assert.equal(offer("- 如需上线，告诉我「模拟部署」或「直接上线」，我会先核对"), undefined, "a choice is the user's");
  assert.equal(offer("回复 **「继续」** 即可"), "继续");
  assert.equal(offer("检查了「设置」和「智能体」页面"), undefined);
});

for (const lead of ["claude", "codex"]) test(lead + " is told about the block and its reply is stored without it", async () => {
  const app = studio({ ...settings, groupPresets: [{ id: "g", name: "组", lead, members: [] }] });
  const m = await app.start("检查并修改项目", project, "p", { ...opts, groupId: "g" });
  const [child] = calls;
  assert.ok((lead === "claude" ? child.args.join("\n") : child.input).includes("```next-steps"));
  const answer = "已完成，要上线吗？\n\n" + block;
  if (lead === "claude") finish(child, { ...success, result: answer });
  else {
    child.line({ type: "item.completed", item: { type: "agent_message", text: answer } });
    child.line({ type: "turn.completed", usage: {} });
    child.close();
  }
  const events = app.events(m.id);
  const text = events.find((e) => e.k === "text");
  assert.equal(text.text, "已完成，要上线吗？");
  assert.deepEqual(text.suggestions, items);
  assert.ok(!events.find((e) => e.k === "result").text.includes("next-steps"));
  assert.equal(latestSuggestion(events).text, items[0]);
});
