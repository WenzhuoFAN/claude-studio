import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const source = new URL("../src/", import.meta.url).href;
const hook = registerHooks({
  resolve: (id, ctx, next) => next(ctx.parentURL?.startsWith(source) && id.startsWith(".") && !/\.\w+$/.test(id) ? id + ".ts" : id, ctx),
});
const { groupReplies } = await import("../src/renderer/src/chatReplies.ts");
hook.deregister();

const long = "## 结论\n" + "登录页在旧浏览器里会白屏，原因是缺少一个补丁。".repeat(20);
function rows(...steps) {
  let seq = 0;
  const items = steps.map((step) => {
    const at = { seq: ++seq, t: seq };
    if (typeof step === "string") return { type: "text", ev: { k: "text", text: step, ...at } };
    if (step.user) return { type: "user", ev: { k: "user", text: step.user, ...at } };
    return { type: "tools", items: Array.from({ length: step.tools }, () => ({ ev: { k: "tool", name: "Bash", ...at }, result: { isError: false }, pending: false })) };
  });
  items.push({ type: "result", start: 0, ev: { k: "result", ok: true, text: "", answerSeq: seq, seq: seq + 1, t: seq + 1 } });
  return groupReplies(items, { foldThrough: Infinity, assignments: new Map(), ordinaryTools: () => true })
    .filter((r) => r.type !== "result" && r.type !== "user")
    .map((r) => (r.type === "process" ? "folded" : r.final ? "final:" + r.ev.text : r.ev.text === long ? "conclusion" : r.type));
}

test("a full conclusion stays open when the lead signs off with one line", () => {
  assert.deepEqual(rows({ user: "分析一下" }, "先看日志。", { tools: 6 }, long, { tools: 1 }, "清单已更新。"),
    ["folded", "conclusion", "folded", "final:清单已更新。"]);
  assert.deepEqual(rows({ user: "分析一下" }, long, { tools: 2 }, "已存成文件。", { tools: 1 }, "以上。"),
    ["conclusion", "folded", "final:以上。"]);
});

test("a plan before the real work, short progress and complete answers fold as before", () => {
  assert.deepEqual(rows({ user: "修一下" }, long, { tools: 4 }, "修好了，测试通过。"), ["folded", "final:修好了，测试通过。"]);
  assert.deepEqual(rows({ user: "修一下" }, "正在检查。", { tools: 1 }, "修好了。"), ["folded", "final:修好了。"]);
  const answer = "这次改了三处。".repeat(40);
  assert.deepEqual(rows({ user: "修一下" }, long, { tools: 1 }, answer), ["folded", "final:" + answer]);
  assert.deepEqual(rows({ user: "第一问" }, long, { user: "第二问" }, "好的。"), ["folded", "final:好的。"]);
});
