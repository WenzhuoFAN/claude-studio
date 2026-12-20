import { useEffect, useId, useState } from "react";
import { isAgyAgent } from "../../shared/groups";
import { catalogEfforts } from "../../shared/models";
import { glmEfforts } from "../../shared/glm";
import type { AgentDef, AgentModelList, CodexModel } from "../../shared/types";
import { who } from "./derive";

const COMMON = ["low", "medium", "high"];
const EXTENDED = [...COMMON, "xhigh"];
const CLAUDE = [...EXTENDED, "max"];
const DEEPSEEK = ["off", "low", "high", "max"];

export function claudeEfforts(model: string) {
  // Pinned 4.6 models accept Max but do not have an XHigh tier.
  return /^(?:claude-)?(?:opus|sonnet)-4[.-]6(?:$|-|\[)/i.test(model) ? [...COMMON, "max"] : CLAUDE;
}

export function useCodexModels(enabled = true) {
  const [models, setModels] = useState<CodexModel[]>([]);
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    Promise.all([window.mao.codexModels(), window.mao.toolDefaults().catch(() => undefined)]).then(
      ([list, defaults]) => {
        const configured = defaults?.codex?.model;
        if (current) setModels(list.map((m) => m.slug === configured ? { ...m, configured: true } : m));
      },
      () => { if (current) setModels([]); },
    );
    return () => { current = false; };
  }, [enabled]);
  return models;
}

export function codexEfforts(model: string, models: CodexModel[]) {
  const levels = catalogEfforts("codex", model, models);
  if (levels) return levels;
  // With no selected or configured model, only offer levels shared across the catalog.
  if (!model && models.length) {
    const shared = (models[0].efforts ?? EXTENDED).filter((v) => models.every((m) => (m.efforts ?? EXTENDED).includes(v)));
    if (shared.length) return shared;
  }
  return EXTENDED;
}

export function agentEfforts(agent: AgentDef | undefined, model: string, catalog?: AgentModelList) {
  if (agent?.builtin === "deepseek") return DEEPSEEK;
  const levels = catalogEfforts(agent?.id ?? "", model, null, catalog) ?? glmEfforts(agent?.openai?.baseUrl, model);
  if (levels) return levels;
  return agent && isAgyAgent(agent) ? EXTENDED : COMMON;
}

/** Use the tool's own picker name. An arbitrary CLI or API gets its literal parameter, including unknown values. */
export function effortName(id: string, value: string, agent?: AgentDef) {
  if (!value) return "由工具决定";
  if (id === "codex" && value === "xhigh") return "Extra high";
  if (agent?.builtin === "deepseek" && value === "medium") return "medium（官方 High）";
  if (id !== "claude" && id !== "codex" && agent?.builtin !== "deepseek" && !(agent && isAgyAgent(agent))) return value;
  if (value === "xhigh") return "XHigh";
  if (["off", "none", "minimal", "low", "medium", "high", "max", "ultra", "persistent"].includes(value))
    return value[0].toUpperCase() + value.slice(1);
  return value;
}

type Props = {
  id: string;
  agent?: AgentDef;
  value: string;
  options: string[];
  /** Only the conversation picker inherits the setting, which can itself be empty. */
  inherited?: string;
  onChange: (v: string) => void;
  disabled?: boolean;
};

function parameterName(id: string, agent?: AgentDef) {
  if (id === "codex") return "model_reasoning_effort";
  if (agent?.builtin === "deepseek") return "reasoningEffort";
  if (agent?.type === "openai") return "reasoning_effort";
  if (agent?.type === "cli" && !isAgyAgent(agent)) return "{effort}";
  return "--effort";
}

export function EffortPicker({ id, agent, value, options, inherited, onChange, disabled }: Props) {
  const group = useId();
  const label = (v: string) => effortName(id, v, agent);
  const name = id === "codex" ? "ChatGPT" : id === "claude" ? who(id).name : agent?.name ?? id;
  const aria = name + (id === "codex" ? " 推理强度" : " 思考强度");
  const fixed = !options.length;
  const outside = !!value && !options.includes(value);
  const parameter = parameterName(id, agent);
  const hint = (v: string) => {
    if (disabled) return "参数模板中没有 {effort}";
    if (fixed) return "该模型的思考强度固定" + (value ? "，已保存的 " + value + " 不会传入" : "");
    if (!v) return "由工具决定";
    if (agent?.builtin === "deepseek" && v === "medium") return "旧值 medium 在 DeepSeek 官方通道按 High 执行，自定义通道保留原值";
    const info = v === "off" && agent?.builtin === "deepseek" ? "关闭思考" : label(v);
    return info + " · " + parameter + " " + v + (outside && v === value ? "（当前列表未列出已保存的值）" : "");
  };
  // Native radios keep the whole scale visible and support arrow keys. A saved level
  // missing from today's catalog stays visible until the user chooses a replacement.
  const values = ["", ...options, ...(outside ? [value] : [])];
  if (inherited === undefined && !disabled && !fixed) {
    return (
      <div className="epick effort-options" role="radiogroup" aria-label={aria}>
        {values.map((v) => (
          <label key={v} title={hint(v)}>
            <input type="radio" name={group} value={v} checked={v === value} disabled={outside && v === value} onChange={() => onChange(v)} />
            <span>{v ? label(v) : "默认"}</span>
          </label>
        ))}
      </div>
    );
  }
  return (
    <select className="epick" aria-label={aria} value={disabled || fixed ? "" : value} disabled={disabled || fixed} title={hint(value || inherited || "")} onChange={(e) => onChange(e.target.value)}>
      <option value="">{disabled ? "不支持" : fixed ? "固定" : "默认（" + label(inherited ?? "") + "）"}</option>
      {!disabled && !fixed && values.slice(1).map((v) => <option key={v} value={v} disabled={outside && v === value} title={hint(v)}>{label(v)}</option>)}
    </select>
  );
}
