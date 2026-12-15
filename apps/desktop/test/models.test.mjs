import { test } from "node:test";
import assert from "node:assert/strict";
import { modelChoice, setModelChoice, modelArgs, codexEnvironment, savedModelOptions } from "../src/shared/models.ts";

const defaults = { claudeModel: "sonnet", claudeEffort: "high", codexModel: "gpt-test", codexEffort: "medium" };
const empty = { claudeModel: "", claudeEffort: "", codexModel: "", codexEffort: "" };
const gemini = { id: "gemini", type: "cli", builtin: "gemini", defaultModel: "flash", defaultEffort: "low", cli: { args: "--model {model} --effort {effort}" } };
test("Claude and Codex follow settings each turn, including empty or missing fields", () => {
  for (const options of [undefined, empty]) {
    assert.deepEqual(modelArgs("claude", options, defaults), ["--model", "sonnet", "--effort", "high"]);
    assert.deepEqual(modelArgs("codex", options, defaults), ["-m", "gpt-test", "-c", 'model_reasoning_effort="medium"']);
    assert.deepEqual(codexEnvironment(options, defaults), { MAO_CODEX_MODEL: "gpt-test", MAO_CODEX_EFFORT: "medium" });
  }
  assert.deepEqual(modelArgs("claude", empty, {}), []);
  assert.deepEqual(modelArgs("codex", empty, {}), []);
  assert.deepEqual(modelArgs("gemini", empty, defaults, gemini), ["--model", "flash", "--effort", "low"]);
});

test("one-click default resets only this member, then follows future model and effort changes", () => {
  const opts = {
    ...empty,
    claudeModel: "opus",
    codexEffort: "low",
    agentModels: { gemini: { model: "pro", effort: "high" }, api: { model: "test@1" } },
    permission: "plan",
    paths: [{ path: "/demo" }],
    groupId: "grp",
  };
  assert.deepEqual(modelArgs("claude", opts, defaults), ["--model", "opus", "--effort", "high"]);
  assert.deepEqual(codexEnvironment(opts, defaults), { MAO_CODEX_MODEL: "gpt-test", MAO_CODEX_EFFORT: "low" });
  assert.deepEqual(modelArgs("gemini", opts, defaults, gemini), ["--model", "pro", "--effort", "high"]);
  let next = setModelChoice(opts, "gemini");
  assert.deepEqual(next, { ...opts, agentModels: { api: { model: "test@1" } } });
  next = setModelChoice(setModelChoice(next, "codex"), "claude");
  const changed = { ...defaults, claudeModel: "haiku", claudeEffort: "low", codexModel: "next", codexEffort: "high" };
  assert.deepEqual(modelArgs("claude", next, changed), ["--model", "haiku", "--effort", "low"]);
  assert.deepEqual(codexEnvironment(next, changed), { MAO_CODEX_MODEL: "next", MAO_CODEX_EFFORT: "high" });
  assert.deepEqual(modelArgs("gemini", next, changed, { ...gemini, defaultModel: "next", defaultEffort: "medium" }), ["--model", "next", "--effort", "medium"]);
  assert.equal(opts.agentModels.gemini.model, "pro");
});

test("API, DeepSeek, and CLI show only supported controls and effective defaults", () => {
  for (const [id, a] of [
    ["ds", { builtin: "deepseek", defaultModel: "chat", defaultEffort: "off" }],
    ["api", { type: "openai", openai: { model: "chat" }, defaultEffort: "high" }],
  ]) {
    const val = modelChoice(id, empty, defaults, a);
    assert.equal(val.model, "chat");
    assert.equal(val.effort, a.defaultEffort);
    assert.equal(val.custom, false);
  }
  const noEffort = modelChoice("tool", { agentModels: { tool: { effort: "high" } } }, defaults, { type: "cli", cli: { args: "-m {model}" }, defaultModel: "local" });
  assert.equal(noEffort.model, "local");
  assert.equal(noEffort.effortOk, false);
  assert.equal(noEffort.effort, "");
  assert.equal(noEffort.custom, false);
});

test("old cached defaults cannot override new settings, explicit choices still persist", () => {
  assert.deepEqual(savedModelOptions({ claudeModel: "stale", codexModel: "old", splitSmall: false }), { codexModel: "", codexEffort: "" });
  const opts = { codexModel: "chosen", codexEffort: "high", agentModels: { gemini: { model: "flash" } } };
  assert.deepEqual(savedModelOptions({ version: 2, overrides: opts }), opts);
});
