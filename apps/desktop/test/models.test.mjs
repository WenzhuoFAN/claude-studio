import { test } from "node:test";
import assert from "node:assert/strict";
import { catalogEfforts, modelChoice, setModelChoice, modelArgs, codexEnvironment, memberEnvironment, savedModelOptions } from "../src/shared/models.ts";
import { agyCatalog, apiCatalog, dshProfile, dshProfileCommand, deepseekCatalog, OFFICIAL } from "../src/main/modelCatalog.ts";

test("the Windows Harness launcher keeps the complete installation path and the profile arguments", () => {
  const path = String.raw`C:\Users\Test User\Programs\DeepSeek Harness\bin\dsh.cmd`;
  const cmd = dshProfileCommand(path, true);
  assert.match(cmd.file, /cmd\.exe$/i);
  assert.deepEqual(cmd.args, ["/d", "/s", "/c", '""' + path + '" --profile headless --dump-config"']);
  assert.equal(cmd.windowsVerbatimArguments, true);
  const exe = "/Applications/DeepSeek Harness.app/bin/dsh";
  assert.deepEqual(dshProfileCommand(exe, false), { file: exe, args: ["--profile", "headless", "--dump-config"], windowsVerbatimArguments: false });
});

test("DeepSeek reads the headless default and queries only the official route with its own key", async () => {
  const profile = dshProfile("- id: another\n    model: wrong\n- id: agent-default-model\r\n  config:\r\n    provider: deepseek-official\r\n    model: 'deepseek-next'\r\n    secret: private");
  assert.deepEqual(profile, { provider: "deepseek-official", model: "deepseek-next" });
  const fetchList = async (base, key) => {
    assert.equal(base, "https://api.deepseek.com");
    assert.equal(key, "test");
    return { models:["deepseek-future","invalid name"] };
  };
  const refreshed = await deepseekCatalog(profile, "test", fetchList);
  assert.deepEqual(refreshed.models, ["deepseek-future"]);
  assert.equal(refreshed.defaultModel, "deepseek-next");
  const unexpected = () => assert.fail("Unexpected network request");
  assert.ok((await deepseekCatalog(profile, undefined, unexpected)).models.includes("deepseek-next"));
  assert.deepEqual((await deepseekCatalog({provider:"local",model:"custom"}, "test", unexpected)).models, ["custom"]);
  assert.ok((await deepseekCatalog(undefined, "test", unexpected)).error);
  // Without a Harness on the computer.
  assert.deepEqual(await deepseekCatalog(OFFICIAL, "test", fetchList), { models: ["deepseek-future"], defaultModel: "deepseek-flash" });
  const failed = await deepseekCatalog(profile, "test", async () => ({models:[], error:"offline"}));
  assert.equal(failed.error, "offline");
  assert.ok(failed.models.includes("deepseek-flash"));
});

test("Antigravity's model variants stay grouped, ordered and distinct from fixed models", () => {
  const list = agyCatalog([
    "gemini-4-neon-high", "gemini-4-neon-xhigh", "gemini-4-carbon-high", "gemini-4-neon-low",
    "gemini-4-neon-medium", "gemini-4-carbon-high", "gemini-pro-orchestrator", "future-max", "future-none",
  ]);
  assert.deepEqual(list.models, ["gemini-4-neon", "gemini-4-carbon", "gemini-pro-orchestrator", "future"]);
  assert.deepEqual(list.efforts["gemini-4-neon"], ["low", "medium", "high", "xhigh"]);
  assert.deepEqual(list.efforts["gemini-4-carbon"], ["high"]);
  assert.deepEqual(list.efforts["gemini-pro-orchestrator"], []);
  assert.deepEqual(list.efforts.future, ["none","max"]);
});

test("API model lists expose provider effort keys without guessing for missing metadata", () => {
  const list = apiCatalog([
    {id:"fast", effort:{supported_levels:["high","high","max"]}},
    {id:"next", supported_reasoning_levels:[{effort:"minimal"}, "turbo", "bad effort"]},
    {name:"plain"}, "plain", {id:"fixed", effort:{supported_levels:[]}},
    {id:"broken", supported_reasoning_levels:[{}]},
  ]);
  assert.deepEqual(list.models, ["fast","next","plain","fixed","broken"]);
  assert.deepEqual(list.efforts, {fast:["high","max"],next:["minimal","turbo"],fixed:[]});
});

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

test("a restored Orchestrator override respects its fixed effort before the picker is opened", () => {
  const model = "gemini-pro-orchestrator-neon";
  const options = { ...empty, agentModels: { gemini: { model } } };
  assert.deepEqual(modelArgs("gemini", options, defaults, gemini, catalogEfforts), ["--model", model]);
  assert.deepEqual(JSON.parse(memberEnvironment(options, [gemini], catalogEfforts).MAO_AGENT_MODELS), { gemini: { model, effort: null } });
  assert.deepEqual(catalogEfforts("gemini", "gemini-pro-orchestrator"), []);
  assert.deepEqual(catalogEfforts("gemini", model, null, { models: [model], efforts: { [model]: ["low"] } }), ["low"]);
  assert.equal(catalogEfforts("custom", model), undefined);
  assert.equal(catalogEfforts("gemini", "gemini-4-neon"), undefined);
  assert.equal(catalogEfforts("codex", "missing", [{ slug: "missing" }]), undefined);
});

test("a fixed model ignores stale stored efforts even when it is itself the default", () => {
  const model = "gemini-pro-orchestrator";
  const fixed = { ...gemini, defaultModel: model };
  const saved = { ...empty, agentModels: { gemini: { effort: "high" } } };
  for (const opts of [empty, saved]) {
    assert.deepEqual(modelArgs("gemini", opts, defaults, fixed, catalogEfforts), ["--model", model]);
    assert.deepEqual(JSON.parse(memberEnvironment(opts, [fixed], catalogEfforts).MAO_AGENT_MODELS), { gemini: { effort: null } });
  }
  assert.equal(fixed.defaultEffort, "low");
  assert.equal(saved.agentModels.gemini.effort, "high");
  assert.deepEqual(modelArgs("gemini", saved, defaults, gemini, catalogEfforts), ["--model", "flash", "--effort", "high"]);
});

test("a model-only override inherits a compatible level, never an unsupported one", () => {
  const options = { ...empty, codexModel: "lite", agentModels: { gemini: { model: "fixed" } } };
  const support = (_id, model) => ({ fixed: [], lite: ["low", "high"] })[model];
  const higher = { ...defaults, codexEffort: "ultra" };
  assert.deepEqual(modelArgs("gemini", options, higher, gemini, support), ["--model", "fixed"]);
  assert.deepEqual(JSON.parse(memberEnvironment(options, [gemini], support).MAO_AGENT_MODELS), { gemini: { model: "fixed", effort: null } });
  assert.deepEqual(JSON.parse(memberEnvironment(options, [gemini]).MAO_AGENT_MODELS), { gemini: { model: "fixed" } });
  assert.deepEqual(options.agentModels, { gemini: { model: "fixed" } });
  assert.deepEqual(modelArgs("codex", options, higher, undefined, support), ["-m", "lite"]);
  assert.equal(codexEnvironment(options, higher, support).MAO_CODEX_EFFORT, "");
  assert.equal(codexEnvironment(options, { ...higher, codexEffort: "high" }, support).MAO_CODEX_EFFORT, "high");
  assert.equal(codexEnvironment(options, higher).MAO_CODEX_EFFORT, "ultra");
  assert.equal(modelChoice("gemini", setModelChoice(options, "gemini"), higher, gemini, support).effort, "low");
  assert.equal(gemini.defaultEffort, "low");
});
