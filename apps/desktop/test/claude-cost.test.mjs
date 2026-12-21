import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { calls, studio, opts, project, finish } from "./run-fixture.mjs";

const init = (session_id) => calls.at(-1).line({ type: "system", subtype: "init", session_id });
const result = (total_cost_usd, usage, modelUsage) => ({
  type: "result", subtype: "success", is_error: false, result: "完成", total_cost_usd, usage, modelUsage,
});
const turn = { input_tokens: 2, cache_creation_input_tokens: 8, cache_read_input_tokens: 40, output_tokens: 5 };
const zero = { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 };
const model = { inputTokens: 2, cacheCreationInputTokens: 8, cacheReadInputTokens: 40, outputTokens: 5 };
const costs = (app, id) => app.events(id).filter(e => e.k === "result").map(e => e.costUsd);

test("Claude 续聊只增加两次累计费用的差额，token 仍取本轮 usage", async () => {
  const first = studio();
  const { id } = await first.start("第一轮", project, "p", opts);
  init("same");
  finish(calls[0], result(1.25, turn, { a: model }));
  const app = studio();
  await app.send(id, "继续");
  init("same");
  finish(calls[1], result(1.75, turn, { a: model, b: model }));
  assert.deepEqual(costs(app, id), [1.25, 0.5]);
  assert.equal(app.meta(id).costUsd, 1.75);
  assert.equal(app.meta(id).tokens.claude, 110);
  assert.equal(app.meta(id).cachedTokens.claude, 80);
  const readings = app.events(id).filter(e => e.k === "result");
  assert.deepEqual(readings.map(e => e.cacheCreationTokens), [8, 8]);
  assert.deepEqual(readings.map(e => e.outputTokens), [5, 5]);
});

test("同进程内再次返回累计费用，零用量错误不重复累计", async () => {
  const app = studio();
  const { id } = await app.start("执行", project, "p", opts);
  init("continuous");
  calls[0].line(result(1, turn, { a: model }));
  finish(calls[0], { ...result(1, zero, { a: model }), is_error: true, subtype: "error_during_execution" });
  assert.deepEqual(costs(app, id), [1, 0]);
  assert.equal(app.meta(id).costUsd, 1);
});

test("换会话、计数器重置和逐次费用格式不沿用上一笔基线", async () => {
  const app = studio();
  const { id } = await app.start("执行", project, "p", opts);
  init("old");
  finish(calls[0], result(1, turn));
  await app.send(id, "新会话");
  init("new");
  finish(calls[1], result(2, turn));
  await app.send(id, "重置计数器");
  finish(calls[2], result(0.5, turn));
  await app.send(id, "旧版按次返回");
  finish(calls[3], result(1.5, turn, { a: model }));
  await app.send(id, "按次费用相同");
  finish(calls[4], result(1.5, turn, { a: model }));
  assert.deepEqual(costs(app, id), [1, 2, 0.5, 1.5, 1.5]);
  assert.equal(app.meta(id).costUsd, 6.5);
});

test("缺失或无效的费用不计入已知合计，也不覆盖上次有效基线", async () => {
  const app = studio();
  const { id } = await app.start("执行", project, "p", opts);
  init("gap");
  calls[0].line(result(0.5, turn));
  calls[0].line(result(undefined, turn));
  calls[0].line(result(-1, turn));
  calls[0].line(result("2", turn));
  calls[0].line({ ...result(0), is_error: true, subtype: "error_during_execution" });
  finish(calls[0], result(1.25, turn));
  assert.deepEqual(costs(app, id), [0.5, undefined, undefined, undefined, 0, 0.75]);
  assert.equal(app.meta(id).costUsd, 1.25);
});

test("升级后续聊从旧会话原始结果恢复基线，保留旧记录及其合计", async () => {
  const first = studio();
  const { id } = await first.start("旧对话", project, "p", opts);
  init("old");
  finish(calls[0], { ...result(1, turn, { a: model }), session_id: "old" });
  const dir = first.runDir(id);
  const file = path.join(dir, "meta.json");
  const old = first.meta(id);
  fs.writeFileSync(file, JSON.stringify({ ...old, claudeCost: undefined, costUsd: 4 }));
  const app = studio();
  await app.send(id, "继续");
  init("old");
  finish(calls[1], { ...result(1.25, turn, { a: model, b: model }), session_id: "old" });
  assert.deepEqual(costs(app, id), [1, 0.25]);
  assert.equal(app.meta(id).costUsd, 4.25);
});

for (const [name, empty, upgrade] of [
  ["成功回读的零费用和零用量不重置会话基线", result(0, zero), false],
  ["升级时跳过空成功结果，用初始化记录核实前一笔费用", result(0, zero), true],
  ["升级时跳过空错误结果，用初始化记录核实前一笔费用", { ...result(0), is_error: true, subtype: "error_during_execution" }, true],
]) test(name, async () => {
  const first = studio();
  const { id } = await first.start("旧对话", project, "p", opts);
  init("old");
  calls[0].line(result(1, turn, { a: model }));
  finish(calls[0], { ...empty, session_id: "old" });
  if (upgrade) fs.writeFileSync(path.join(first.runDir(id), "meta.json"), JSON.stringify({ ...first.meta(id), claudeCost: undefined }));
  const app = studio();
  await app.send(id, "继续");
  init("old");
  finish(calls[1], result(1.25, turn, { a: model, b: model }));
  assert.deepEqual(costs(app, id), [1, 0, 0.25]);
  assert.equal(app.meta(id).costUsd, 1.25);
});

for (const [name, tail] of [
  ["末行截断", '{"type":"result","session_id":"missing","total_cost_usd":1.75'],
  ["会话不符", JSON.stringify({ ...result(1.25, turn), session_id: "unrelated" }) + "\n"],
]) test(name + "时不沿用更早的基线，从下一笔开始计算", async () => {
  const first = studio();
  const { id } = await first.start("旧对话", project, "p", opts);
  init("missing");
  finish(calls[0], result(1, turn));
  const dir = first.runDir(id);
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ ...first.meta(id), claudeCost: undefined }));
  fs.appendFileSync(path.join(dir, "claude.jsonl"), tail);
  const app = studio();
  await app.send(id, "继续");
  init("missing");
  finish(calls[1], result(2, turn, { a: model, b: model }));
  await app.send(id, "再继续");
  finish(calls[2], result(2.25, turn, { a: model, b: model, c: model }));
  assert.deepEqual(costs(app, id), [1, undefined, 0.25]);
  assert.equal(app.meta(id).costUsd, 1.25);
});
