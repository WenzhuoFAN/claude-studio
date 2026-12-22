import { useContext, useEffect, useState } from "react";
import type { AgentDef, AgentModelList, Settings } from "../../shared/types";
import { CLAUDE_MODELS, catalogEfforts, modelChoice } from "../../shared/models";
import { ClaudeModels, claudeModelName } from "./claudeModels";
import { balanceProvider, providerFor } from "../../shared/providers";
import { glmEfforts } from "../../shared/glm";
import { EffortPicker, agentEfforts, claudeEfforts, codexEfforts, useCodexModels } from "./EffortPicker";
import { cleanError } from "./display";
import { Help } from "./Help";
import { WorkspaceIcon } from "./WorkspaceIcon";

/** A model choice: 默认 / known models / 自定义 (free text). */
function ModelPicker(props: { value: string; options: { value: string; label?: string }[]; onChange: (v: string) => void; allowDefault?: boolean; defaultLabel?: string; disabled?: boolean; title?: string }) {
  const { value, options, onChange, allowDefault = true } = props;
  const known = options.some((o) => o.value === value) || (!value && allowDefault);
  const [custom, setCustom] = useState(!known);
  const [txt, setTxt] = useState(value);
  useEffect(() => {
    setTxt(value);
    // the model list arrives after the first render: re-decide once it (or the value) changes
    setCustom(!!value && !options.some((o) => o.value === value));
  }, [value, options.map((o) => o.value).join("|")]);
  const commit = () => {
    const t = txt.trim();
    if (t !== value) onChange(t);
  };
  return (
    <div className="mpick" title={props.title}>
      <select
        aria-label="默认模型"
        value={custom ? "__custom" : value}
        disabled={props.disabled}
        onChange={(e) => {
          const v = e.target.value;
          if (v === "__custom") setCustom(true);
          else {
            setCustom(false);
            onChange(v);
          }
        }}
      >
        {allowDefault && <option value="">默认（{props.defaultLabel || "由该智能体决定"}）</option>}
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label ?? o.value}
          </option>
        ))}
        <option value="__custom">自定义…</option>
      </select>
      {custom && !props.disabled && (
        <input
          aria-label="自定义模型名称"
          value={txt}
          placeholder="输入模型名，回车保存"
          onChange={(e) => setTxt(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
        />
      )}
    </div>
  );
}

type Props = {
  agent?: AgentDef;
  apiCatalog?: AgentModelList;
  settings: Settings;
  retry: () => void;
  saveSettings: (p: Partial<Settings>) => Promise<void>;
};

/** API cards share the readiness probe. Only start a CLI when the card opens. */
export function AgentDefaults({ agent, apiCatalog, settings, saveSettings, retry }: Props) {
  const id = agent?.id ?? "claude";
  const api = agent?.type === "openai";
  const codex = useCodexModels(id === "codex");
  const { labels } = useContext(ClaudeModels);
  const [cliList, setList] = useState<AgentModelList>();
  const list = api ? apiCatalog : cliList;
  const [message, setMessage] = useState<{ ok: boolean; text: string }>();
  useEffect(() => {
    if (api || id === "claude" || id === "codex") return;
    let current = true;
    setList(undefined);
    window.mao.agentModels(id).catch(error => ({ models: [], error: cleanError(error) })).then(result => {
      if (current) setList(result);
    });
    return () => { current = false; };
  }, [id, api, agent?.cli?.exe]);

  const { modelOk, effortOk, model, effort } = modelChoice(id, undefined, settings, agent);
  const bigModel = api && balanceProvider(agent.openai?.baseUrl) === "zhipu";
  const backup = api && !list?.models.length ? providerFor(agent.openai?.baseUrl)?.models : undefined;
  // The GLM catalog sometimes lowercases an existing saved model. Preserve the user's spelling.
  const choices = (backup ?? list?.models ?? []).map(value =>
    bigModel && value.toLowerCase() === model.toLowerCase() ? model : value);
  const options = id === "claude"
    ? CLAUDE_MODELS.map(m => ({ value: m, label: claudeModelName(m, labels) }))
    : id === "codex"
      ? codex.map(m => ({ value: m.slug, label: m.name }))
      : [...new Set([...choices, ...(api && model ? [model] : [])])].map(value => ({ value }));
  const levels = id === "claude" ? claudeEfforts(model) : id === "codex" ? codexEfforts(model, codex) : agentEfforts(agent, model, list);
  const save = (request: Promise<unknown>) => request.then(
    () => setMessage({ ok: true, text: "已保存，使用默认值的对话从下一轮生效" }),
    e => setMessage({ ok: false, text: cleanError(e) }),
  );
  function changeModel(value: string) {
    if (id === "claude") {
      save(saveSettings({ claudeModel: value, ...(effort === "xhigh" && !claudeEfforts(value).includes("xhigh") ? { claudeEffort: "" } : {}) }));
    } else if (id === "codex") {
      save(saveSettings({ codexModel: value, codexEffort: "" }));
    } else {
      const supported = catalogEfforts(id, value, null, list) ?? glmEfforts(agent?.openai?.baseUrl, value);
      save(window.mao.setAgentDefaults(id, value, effort && supported && !supported.includes(effort) ? "" : null));
    }
  }
  function changeEffort(value: string) {
    save(id === "claude" ? saveSettings({ claudeEffort: value })
      : id === "codex" ? saveSettings({ codexEffort: value })
      : window.mao.setAgentDefaults(id, null, value));
  }
  return (
    <>
      <div className="agent-line">
        <span className="agent-label"><WorkspaceIcon name="cube" />默认模型</span>
        <ModelPicker value={model} options={options} disabled={!modelOk} allowDefault={!api}
          defaultLabel={id === "claude" ? labels.default : undefined}
          title={!modelOk ? "命令行参数模板中缺少 {model}，请在编辑资料与接入中修改" : undefined}
          onChange={changeModel} />
      </div>
      <div className="agent-line">
        <span className="agent-label">
          <WorkspaceIcon name="mind" />{id === "codex" ? "推理强度" : "思考强度"}
          <Help>选「默认」时由工具决定。自定义接口未声明档位时显示通用参数，实际支持情况由接口决定。对话中点「默认」会跟随这里的模型和强度。</Help>
        </span>
        <EffortPicker id={id} agent={agent} value={effort} options={levels} disabled={!effortOk} onChange={changeEffort} />
      </div>
      {bigModel && (
        <div className="agent-line">
          <span className="agent-label">
            智谱资源包
            <Help>先选支持当前强度的旧版模型，同代优先选有效期最短的专属包。无可用专属包或查询失败时使用默认模型，可能消耗通用包或余额。在对话里指定模型可临时关闭自动选择。</Help>
          </span>
          <label className="agent-switch glm-pack-toggle">
            <input type="checkbox" checked={agent.openai?.autoGlmPacks !== false}
              onChange={e => save(window.mao.setAgentDefaults(id, null, null, e.currentTarget.checked))} />
            优先使用旧版模型专属包
          </label>
        </div>
      )}
      {list?.error && (
        <span className="small muted" title={list.error}>
          {list.error} · {backup?.length ? "已列出常用模型，也可自定义" : "可自定义模型"}{" "}
          <button className="linkbtn" onClick={retry}>重试</button>
        </span>
      )}
      {message && <span className={message.ok ? "small ok-text" : "small bad-text"} role={message.ok ? "status" : "alert"}>{message.text}</span>}
    </>
  );
}
