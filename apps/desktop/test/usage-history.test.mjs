import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { legacyGeminiCorrections, correctEvents } from "../src/main/usageHistory.ts";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-history-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const put = (f, rows) => fs.appendFileSync(path.join(dir, f), rows.map((row) => JSON.stringify(row) + "\n").join(""));
  const raw = (total, step, session = "one") => [
    { event: "init", conversation_id: session },
    { event: "step_update", step_update: { step_index: 1, usage: { total_tokens: 1 } } },
    { event: "step_update", step_update: { step_index: 1, usage: { total_tokens: step } } },
    { event: "result", result: { conversation_id: session, status: "SUCCESS", usage: { total_tokens: total } } },
  ];
  const lead = (seq, tokens) => ({ seq, k: "result", who: "gemini", tokens });
  const worker = (seq, tokens) => ({ seq, k: "delegate_result", id: "d" + seq, who: "gemini", tokens });
  return { dir, put, raw, lead, worker };
}
test("历史记录只修正编号、会话、累计差额和步骤用量能互相核对的续聊", async (t) => {
  const { dir, put, raw, lead, worker } = fixture(t);
  const events = [lead(1, 100), lead(2, 140), lead(3, 20), lead(4, 90), worker(5, 500), worker(6, 620)];
  put("events.jsonl", events);
  put("lead-gemini.jsonl", [...raw(100, 100), ...raw(140, 40), ...raw(20, 20, "two"), ...raw(90, 4, "two")]);
  for (const [i, total, step] of [
    [5, 500, 500],
    [6, 620, 120],
  ]) {
    const file = i + "_gemini.jsonl";
    put("tasks-test.jsonl", [{ k: "log", who: "gemini", file, id: "d" + i }]);
    put(
      file,
      raw(total, step, "worker").map((ev) => ({ kind: "event", ev })),
    );
  }
  const original = fs.readFileSync(path.join(dir, "events.jsonl"), "utf8");
  const corrections = await legacyGeminiCorrections(dir, 1470);
  assert.deepEqual(corrections, { 2: [140, 40], 6: [620, 120] });
  const once = correctEvents(events, corrections);
  assert.deepEqual(
    once.map((x) => x.tokens),
    [100, 40, 20, 90, 500, 120],
  );
  assert.deepEqual(correctEvents(once, corrections), once);
  assert.equal(fs.readFileSync(path.join(dir, "events.jsonl"), "utf8"), original);
  assert.deepEqual(await legacyGeminiCorrections(dir, 999), {});
});
test("错位、缺失或混杂其他会话的原始记录不作推算", async (t) => {
  const { dir, put, raw, lead } = fixture(t);
  put("events.jsonl", [lead(1, 100), lead(2, 140)]);
  put("lead-gemini.jsonl", [...raw(100, 100), ...raw(140, 40, "different")]);
  assert.deepEqual(await legacyGeminiCorrections(dir, 240), {});
  put("lead-gemini.jsonl", raw(140, 40));
  assert.deepEqual(await legacyGeminiCorrections(dir, 240), {});
});

test("续聊中间有未交付的错误帧，以同会话明确计数作基线，仍须与本轮步骤精确吻合", async (t) => {
  const { dir, put, raw, lead } = fixture(t);
  const error = raw(124, 7);
  error.at(-1).result.status = "ERROR";
  put("events.jsonl", [lead(1, 100), lead(2, 140)]);
  put("lead-gemini.jsonl", [...raw(100, 100), ...error, ...raw(140, 16)]);
  assert.deepEqual(await legacyGeminiCorrections(dir, 240), { 2: [140, 16] });
});
