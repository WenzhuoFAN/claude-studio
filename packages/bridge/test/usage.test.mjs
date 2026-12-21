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

test("Codex differences thread totals for inputs, outputs and cache across resumes", async () => {
  const { CodexUsage } = await import("../dist/usage.js");
  const first = new CodexUsage();
  const start = { input_tokens: 23012, cached_input_tokens: 7424, output_tokens: 5 };
  const next = { input_tokens: 46045, cached_input_tokens: 30433, output_tokens: 10 };
  assert.deepEqual(first.finish(start, "thread"), normalizeUsage(start));
  const meter = new CodexUsage("thread", first.checkpoint);
  assert.deepEqual(meter.finish(next, "thread"), { inputTokens: 23033, cachedInputTokens: 23009, outputTokens: 5, totalTokens: 23038 });
  assert.deepEqual(usageFields(meter.finish(next, "thread")), { tokens: 0, cachedTokens: 0 });
  assert.equal(meter.finish({ ...next, input_tokens: 46055, output_tokens: 15 }, "thread").totalTokens, 15);
  assert.deepEqual(meter.finish(next, "different"), normalizeUsage(next));
});

test("Codex never charges an unknown resume baseline, empty failures or a different thread", async () => {
  const { CodexUsage } = await import("../dist/usage.js");
  const meter = new CodexUsage("resumed", { id: "other", total: 77 });
  const reading = { input_tokens: 100, cached_input_tokens: 52, output_tokens: 5 };
  assert.equal(meter.finish(reading, "resumed"), undefined);
  assert.equal(meter.finish(undefined), undefined);
  assert.equal(meter.finish({ input_tokens: 0, output_tokens: 0 }).totalTokens, 0);
  assert.equal(meter.finish({ input_tokens: 115, output_tokens: 7 }).totalTokens, 17);
  assert.equal(meter.finish({ input_tokens: 120, output_tokens: 12, cached_input_tokens: 58 }).cachedInputTokens, undefined);
  assert.deepEqual(meter.finish(reading), normalizeUsage(reading)); // reset counter
  assert.equal(meter.finish({ input_tokens: 110, cached_input_tokens: 70, output_tokens: 5 }).cachedInputTokens, undefined);
  assert.deepEqual(usageFields(new CodexUsage().finish({ input_tokens: 8 })), { tokens: 8, missingUsage: 1 });
});

test("Codex reads an older thread's last cumulative usage for the first resume after upgrade", async (t) => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const os = await import("node:os");
  const { codexContext } = await import("../dist/codexContext.js");
  const { CodexUsage } = await import("../dist/usage.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-native-thread-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const day = new Date();
  const file = path.join(dir, String(day.getFullYear()), String(day.getMonth()+1).padStart(2,"0"), String(day.getDate()).padStart(2,"0"), "rollout-fixture-thread-alpha.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive:true });
  const line = { type: "event_msg", payload: { type: "token_count", info: {
    last_token_usage: { input_tokens: 25 }, model_context_window: 100000,
    total_token_usage: { input_tokens: 200, output_tokens: 50, total_tokens: 250, cached_input_tokens: 180 },
  } } };
  fs.writeFileSync(file, "x".repeat(600000) + "\n" + JSON.stringify(line) + "\n");
  const ctx = codexContext("thread-alpha", dir);
  assert.equal(ctx.tokens,25);
  assert.equal(ctx.window,100000);
  const meter = new CodexUsage("thread-alpha", ctx.checkpoint);
  assert.deepEqual(usageFields(meter.finish({ input_tokens: 260, output_tokens: 60, cached_input_tokens: 215 })), { tokens: 70, cachedTokens: 35 });
  assert.equal(codexContext("../thread-alpha", dir),undefined);
});

test("Antigravity 的总量未含单列的缓存读取，续聊只补本轮且兼容旧基线", () => {
  const first = { input_tokens: 11721, output_tokens: 46, thinking_tokens: 44, cache_read_tokens: 0, total_tokens: 11767 };
  const step = { input_tokens: 2824, output_tokens: 25, thinking_tokens: 23, cache_read_tokens: 9339, total_tokens: 2849 };
  const current = { input_tokens: 14545, output_tokens: 71, thinking_tokens: 67, cache_read_tokens: 9339, total_tokens: 14616 };
  const start = new AgyUsage();
  assert.deepEqual(usageFields(start.finish(first, "s")), { tokens: 11767, cachedTokens: 0 });
  for (const baseline of [start.checkpoint, { id: "s", total: 11767 }, undefined]) {
    const resumed = new AgyUsage("s", baseline);
    resumed.step({ step_index: 4, usage: step });
    resumed.step({ step_index: 4, usage: step });
    assert.deepEqual(resumed.finish(current, "s"), {
      inputTokens: 12163,
      outputTokens: 25,
      reasoningTokens: 23,
      totalTokens: 12188,
      cachedInputTokens: 9339,
    });
    assert.equal(resumed.checkpoint.total, 14616);
    assert.equal(resumed.checkpoint.cached, 9339);
  }
  const old = new AgyUsage("s", { id: "s", total: 14616, cached: 9339 });
  assert.deepEqual(usageFields(old.finish({ input_tokens: 14645, output_tokens: 81, cache_read_tokens: 9439, total_tokens: 14726 }, "s")), {
    tokens: 210,
    cachedTokens: 100,
  });
  const partial = new AgyUsage();
  partial.step({ step_index: 4, usage: step });
  assert.deepEqual(usageFields(partial.finish(undefined)), { tokens: 12188, cachedTokens: 9339 });
  assert.deepEqual(usageFields(new AgyUsage().finish({ input_tokens: 125, output_tokens: 3, total_tokens: 228, cache_read_tokens: 100 })), {
    tokens: 228,
    cachedTokens: 100,
  });
  assert.deepEqual(usageFields(new AgyUsage().finish({ input_tokens: 125, output_tokens: 3, total_tokens: 128, cached_input_tokens: 100 })), {
    tokens: 128,
    cachedTokens: 100,
  });
});
