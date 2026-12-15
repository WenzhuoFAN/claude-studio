// Empty fields mean "follow settings". Keep overrides separate from the resolved values
// so opening a conversation or changing its permissions never freezes today's defaults.
import type { AgentDef, RunOptions, Settings } from "./types";

type Choice = { model?: string; effort?: string };
type Defaults = Partial<Pick<Settings, "claudeModel" | "claudeEffort" | "codexModel" | "codexEffort">>;
export const DEFAULT_OPTS: RunOptions = { codexModel: "", codexEffort: "" };

export function savedModelOptions(saved?: { version?: number; overrides?: RunOptions }): RunOptions {
  // v1 stored snapshots of all defaults mixed with manual changes. Only v2 records explicit overrides.
  if (saved?.version !== 2 || !saved.overrides) return DEFAULT_OPTS;
  const { claudeModel, claudeEffort, codexModel, codexEffort, agentModels } = saved.overrides;
  return {
    codexModel: codexModel || "",
    codexEffort: codexEffort || "",
    ...(claudeModel ? { claudeModel } : {}),
    ...(claudeEffort ? { claudeEffort } : {}),
    ...(agentModels ? { agentModels } : {}),
  };
}

/** Both global settings and per-conversation choices are passed through to the same CLI adapters. */
export function validateModelOptions(opts: Defaults) {
  if (opts.claudeModel && !/^[\w.\-:\[\]]+$/.test(opts.claudeModel)) throw new Error(`Claude 模型名称无效：${opts.claudeModel}`);
  if (opts.claudeEffort && !/^[a-z]+$/.test(opts.claudeEffort)) throw new Error(`Claude 思考等级无效：${opts.claudeEffort}`);
  if (opts.codexModel && !/^[\w.\-:]+$/.test(opts.codexModel)) throw new Error(`Codex 模型名称无效：${opts.codexModel}`);
  if (opts.codexEffort && !/^[a-z]+$/.test(opts.codexEffort)) throw new Error(`Codex 推理强度无效：${opts.codexEffort}`);
}

function override(id: string, opts?: Partial<RunOptions>): Choice {
  if (id === "claude") return { model: opts?.claudeModel, effort: opts?.claudeEffort };
  if (id === "codex") return { model: opts?.codexModel, effort: opts?.codexEffort };
  return opts?.agentModels?.[id] ?? {};
}

export function setModelChoice(opts: RunOptions, id: string, patch?: Choice): RunOptions {
  const { model = "", effort = "" } = patch ? { ...override(id, opts), ...patch } : {};
  if (id === "claude") return { ...opts, claudeModel: model, claudeEffort: effort };
  if (id === "codex") return { ...opts, codexModel: model, codexEffort: effort };
  const agentModels = { ...opts.agentModels };
  if (model || effort) agentModels[id] = { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
  else delete agentModels[id];
  return { ...opts, agentModels: Object.keys(agentModels).length ? agentModels : undefined };
}

export function modelChoice(id: string, opts: Partial<RunOptions> | undefined, settings: Defaults, agent?: AgentDef) {
  const builtIn = id === "claude" || id === "codex";
  const template = !builtIn && agent?.type === "cli" && agent.builtin !== "gemini" ? (agent.cli?.args ?? "") : undefined;
  const modelOk = template === undefined || template.includes("{model}");
  const effortOk = template === undefined || template.includes("{effort}");
  const def = builtIn ? override(id, settings) : { model: agent?.type === "openai" ? agent.openai?.model : agent?.defaultModel, effort: agent?.defaultEffort };
  const chosen = override(id, opts);
  const customModel = modelOk ? chosen.model || "" : "";
  const customEffort = effortOk ? chosen.effort || "" : "";
  const defaultModel = modelOk ? def.model || "" : "";
  const defaultEffort = effortOk ? def.effort || "" : "";
  return {
    modelOk,
    effortOk,
    customModel,
    customEffort,
    custom: !!(customModel || customEffort),
    defaultModel,
    defaultEffort,
    model: customModel || defaultModel,
    effort: customEffort || defaultEffort,
  };
}

export function modelArgs(id: string, opts: RunOptions | undefined, settings: Defaults, agent?: AgentDef) {
  const { model, effort } = modelChoice(id, opts, settings, agent);
  if (id === "codex") return [...(model ? ["-m", model] : []), ...(effort ? ["-c", "model_reasoning_effort=" + JSON.stringify(effort)] : [])];
  return [...(model ? ["--model", model] : []), ...(effort ? ["--effort", effort] : [])];
}

export function codexEnvironment(opts: RunOptions | undefined, settings: Defaults): Record<string, string> {
  const { model, effort } = modelChoice("codex", opts, settings);
  return { MAO_CODEX_MODEL: model, MAO_CODEX_EFFORT: effort };
}
