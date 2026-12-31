// The model and thinking level of an agent in one conversation: what is chosen, what follows the settings, and the two
// fields to change it. Shared by the composer and the form for a coordinating conversation.
import { useContext } from "react";
import type { AgentDef, Quota, RunOptions, Settings } from "../../shared/types";
import { catalogEfforts, modelChoice, setModelChoice } from "../../shared/models";
import { glmEffort, glmEfforts, glmModelLabel, glmPackModel, glmPackPriority, nextGlmChange } from "../../shared/glm";
import { providerFor } from "../../shared/providers";
import { ModelCatalogs, claudeFamilies, claudeModelName, toolDefault } from "./modelCatalogs";
import { EffortPicker, agentEfforts, claudeEfforts, codexEfforts, effortName } from "./EffortPicker";
import { useQuotaExpiry } from "./display";
import { who } from "./derive";

export function useModelPicker({ quota, opts, setOpts, agents, settings }: {
  quota: Quota;
  opts: RunOptions;
  /** Left out where the choice is only shown. */
  setOpts?: (o: RunOptions) => void;
  agents: AgentDef[];
  settings: Partial<Settings>;
}) {
  const { entries, refresh } = useContext(ModelCatalogs);
  const labels = entries.claude?.labels ?? {};
  const models = entries.codex?.codex ?? [];
  const change = (o: RunOptions) => setOpts?.(o);
  useQuotaExpiry(Math.min(...Object.values(quota.apiBalances ?? {}).map(q => nextGlmChange(q))));
  const other = (id: string) => agents.find((a) => a.id === id);
  const listedLevels = (id: string, model: string) =>
    catalogEfforts(id, model, models, entries[id]?.list) ?? glmEfforts(other(id)?.openai?.baseUrl, model);
  const choice = (id: string) => {
    const agent = other(id);
    const v = modelChoice(id, opts, settings, agent, listedLevels);
    const packs = quota.apiBalances?.[id];
    const route = !v.customModel ? glmPackModel(agent?.openai, packs) : undefined;
    // The pack decides the model, and the chosen level is fitted to it.
    return { ...v, route, level: route ? glmEffort(agent?.openai?.baseUrl, route, v.effort, packs?.packCatalog) : v.effort };
  };
  const agentName = (id: string) => (id === "claude" ? who(id).name : id === "codex" ? "ChatGPT" : (other(id)?.name ?? id));
  const modelName = (id: string, value: string) => {
    if (id === "claude") return claudeModelName(value, labels);
    if (!value) return toolDefault(entries[id]) || "由工具决定";
    if (id === "codex") return models.find((m) => m.slug === value)?.name ?? value;
    return value;
  };
  const describe = (id: string) => {
    const v = choice(id);
    const level = !v.level && listedLevels(id, v.route ?? v.model)?.length === 0 ? "固定" : effortName(id, v.level, other(id));
    const parts = [v.route ? "自动 · " + glmModelLabel(v.route) : v.modelOk ? modelName(id, v.model) : "", v.effortOk ? level : ""];
    return parts.filter(Boolean).join(" · ") || "由工具决定";
  };
  const agentShort = (id: string) => {
    const v = choice(id);
    if (v.custom) return describe(id);
    const key = v.model || "default";
    const version = id === "claude" && Object.hasOwn(labels, key) && labels[key];
    return version ? agentName(id) + " · " + version : agentName(id);
  };
  const fields = (id: string, className: string, effortLabel = id === "codex" ? "推理" : "思考") => {
    const a = other(id);
    const v = choice(id);
    const source = id === "claude" ? claudeFamilies(labels) : id === "codex" ? models.map((m) => m.slug) : entries[id]?.list?.models ?? (entries[id]?.loading ? undefined : []);
    const auto = glmPackPriority(a?.openai);
    const optionsFor = (model: string) => {
      const nextLevels = id === "claude" ? claudeEfforts(model || v.defaultModel) : listedLevels(id, model || v.defaultModel);
      const reset = id === "codex" || (v.customEffort && nextLevels && !nextLevels.includes(v.customEffort));
      return setModelChoice(opts, id, { model, ...(reset ? { effort: "" } : {}) });
    };
    // While pinned, preview what selecting "自动" would actually do.
    const preview = auto && v.customModel ? glmPackModel(a?.openai, quota.apiBalances?.[id]) : v.route;
    const fallback = auto && !source?.length ? providerFor(a?.openai?.baseUrl)?.models : undefined;
    const values = [...(fallback ?? source ?? []), preview, v.defaultModel, v.customModel].filter((m): m is string => !!m);
    const list = [...new Map(values.map(m => [auto ? m.toLowerCase() : m, m])).values()];
    const levels = (model: string) =>
      id === "claude" ? claudeEfforts(model) : id === "codex" ? codexEfforts(model, models) : agentEfforts(a, model, entries[id]?.list);
    return (
      <>
        <label className={className}>
          模型
          <select
            value={v.customModel}
            disabled={!v.modelOk}
            title={v.route ? "按资源包自动选择 " + glmModelLabel(v.route) : v.modelOk ? modelName(id, v.model) : "参数模板中没有 {model}"}
            onChange={(e) => change(optionsFor(e.target.value))}
          >
            <option value="">{auto ? "自动（" + (preview ? glmModelLabel(preview) : v.defaultModel) + "）" : v.modelOk ? "默认（" + modelName(id, v.defaultModel) + "）" : "不支持"}</option>
            {v.modelOk && !source && (
              <option disabled value="loading">
                正在读取可选模型…
              </option>
            )}
            {list.map((m) => (
              <option key={m} value={m}>
                {modelName(id, m)}
              </option>
            ))}
          </select>
        </label>
        <label className={className}>
          {effortLabel}
          <EffortPicker
            id={id}
            agent={a}
            value={v.customEffort}
            inherited={v.defaultEffort}
            disabled={!v.effortOk}
            options={levels(v.model)}
            onChange={(effort) => change(setModelChoice(opts, id, { effort }))}
          />
        </label>
      </>
    );
  };
  return { other, choice, agentName, describe, agentShort, fields, refresh };
}
