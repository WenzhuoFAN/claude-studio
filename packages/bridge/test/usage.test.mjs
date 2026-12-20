import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeUsage, addUsage, AgyUsage, usageFields } from "../dist/usage.js";

test("normalize before adding partial formats, reject invalid readings, keep unknowns distinct from zero", () => {
  const u = {};
  addUsage(u, normalizeUsage({ total_tokens: 90 }));
  addUsage(u, normalizeUsage({ prompt_tokens: 30, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 15 } }));
  addUsage(u, undefined);
  assert.deepEqual(usageFields(u), { tokens: 130, cachedTokens: 15, missingUsage: 1 });
  assert.equal(normalizeUsage({ input_tokens: -1, total_tokens: NaN }), undefined);
  assert.equal(normalizeUsage({ total_tokens: 5, cached_input_tokens: 10 }).cachedInputTokens, undefined);
  assert.equal(normalizeUsage({ total_tokens: 0 }).totalTokens, 0);
  assert.equal(normalizeUsage({ prompt_tokens: 20, completion_tokens: 5, prompt_cache_hit_tokens: 10 }).cachedInputTokens, 10);
  assert.deepEqual(usageFields({}), { missingUsage: 1 });
  assert.deepEqual(usageFields({ totalTokens: 0 }), { tokens: 0 });
});

test("Gemini accounts once for step updates, uses a known baseline and never counts a whole resumed session twice", () => {
  const timer = new AgyUsage("first", { id: "first", total: 100 });
  timer.step({ step_index: 2, usage: { total_tokens: 5 } });
  timer.step({ step_index: 2, usage: { total_tokens: 10 } });
  timer.step({ step_index: 3, usage: { total_tokens: 20 } });
  assert.equal(timer.finish({ total_tokens: 130 }, "first").totalTokens, 30);
  assert.deepEqual(timer.checkpoint, { id: "first", total: 130 });
  assert.equal(new AgyUsage("first", timer.checkpoint).finish({ total_tokens: 182 }, "first").totalTokens, 52);
  assert.equal(new AgyUsage("first", timer.checkpoint).finish({ total_tokens: 22 }, "first").totalTokens, 22);
  assert.equal(new AgyUsage("first", timer.checkpoint).finish({ total_tokens: 180 }, "new").totalTokens, 180);
  assert.equal(new AgyUsage("first").finish({ total_tokens: 260 }, "first"), undefined);
  const streamed = new AgyUsage("first");
  streamed.step({ step_index: 2, usage: { total_tokens: 10 } });
  assert.equal(streamed.finish({ total_tokens: 260 }, "first").totalTokens, 10);
  assert.equal(streamed.finish(undefined, "first").totalTokens, 10);
  assert.equal(streamed.checkpoint, undefined);
});

test("incomplete breakdowns mark a lower bound, aggregating totals preserves cache from calls without input details", () => {
  const sum = {};
  addUsage(sum, normalizeUsage({ total_tokens: 80, prompt_cache_hit_tokens: 65 }));
  addUsage(sum, normalizeUsage({ prompt_tokens: 10, completion_tokens: 1 }));
  assert.deepEqual(usageFields(sum), { tokens: 91, cachedTokens: 65 });
  const merged = {};
  addUsage(merged, sum);
  addUsage(merged, normalizeUsage({ prompt_tokens: 12 }));
  addUsage(merged, normalizeUsage({ completion_tokens: 7 }));
  assert.deepEqual(usageFields(merged), { tokens: 110, cachedTokens: 65, missingUsage: 2 });
  assert.deepEqual(usageFields({ inputTokens: 23 }), { tokens: 23, missingUsage: 1 });
  assert.deepEqual(usageFields({ totalTokens: 50, inputTokens: 23 }), { tokens: 50 });
  assert.equal(normalizeUsage({ prompt_tokens: 3, total_tokens: 10, prompt_cache_hit_tokens: 5 }).cachedInputTokens, undefined);
});

test("Claude 只上报输出的异常响应保留已知量和缺失标识，显式零输入仍有效", async () => {
  const { claudeUsage } = await import("../dist/usage.js");
  assert.deepEqual(usageFields(claudeUsage({ output_tokens: 5 })), { tokens: 5, missingUsage: 1 });
  assert.deepEqual(usageFields(claudeUsage({ input_tokens: 0, output_tokens: 5 })), { tokens: 5 });
});
