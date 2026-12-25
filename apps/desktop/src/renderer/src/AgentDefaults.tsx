import { useContext, useEffect, useState, type ReactNode } from "react";
import type { AgentDef, Settings } from "../../shared/types";
import { catalogEfforts, modelChoice } from "../../shared/models";
import { ModelCatalogs, claudeFamilies, claudeModelName, supportsCatalog, toolDefault } from "./modelCatalogs";
import { needsApiKey } from "../../shared/apiBuiltins";
import { balanceProvider, providerFor, retiredModel } from "../../shared/providers";
import { glmEfforts } from "../../shared/glm";
import { EffortPicker, agentEfforts, claudeEfforts, codexEfforts } from "./EffortPicker";
import { cleanError } from "./display";
import { Help } from "./Help";
import { WorkspaceIcon } from "./WorkspaceIcon";

/** A model choice: 默认 / known models / 自定义 (free text). */
function ModelPicker(props: { value: string; options: { value: string; label?: string }[]; onChange: (v: string) => void; allowDefault?: boolean; defaultLabel?: string; disabled?: boolean; title?: string; children?: ReactNode }) {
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
      {props.children}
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
  settings: Settings;
  onRefresh: () => void;
  installing?: boolean;
  /** newer Claude Code, which may bring models this list does not have yet */
  update?: string;
  /** the app installs it by itself later */
  autoUpdate?: boolean;
  saveSettings: (p: Partial<Settings>) => Promise<void>;
};

/** The default picker and composer use the same catalog without changing saved model IDs. */
export function AgentDefaults({ agent, settings, saveSettings, onRefresh, installing, update, autoUpdate }: Props) {
  const id = agent?.id ?? "claude";
  const api = agent?.type === "openai";
  const { entries } = useContext(ModelCatalogs);
  const { labels = {}, codex = [], list, loading, feedback, failed } = entries[id] ?? {};
  const [message, setMessage] = useState<{ ok: boolean; text: string }>();
  const unavailable = needsApiKey(agent) ? "请先设置 API Key" : agent?.enabled === false ? "请先启用智能体" : "";
  const { modelOk, effortOk, model, effort } = modelChoice(id, undefined, settings, agent);
  const bigModel = api && balanceProvider(agent.openai?.baseUrl) === "zhipu";
  const backup = api && !list?.models.length ? providerFor(agent.openai?.baseUrl)?.models : undefined;
  // The GLM catalog sometimes lowercases an existing saved model. Preserve the user's spelling.
  const choices = (backup ?? list?.models ?? []).map(value =>
    bigModel && value.toLowerCase() === model.toLowerCase() ? model : value);
  const options = id === "claude"
    ? claudeFamilies(labels).map(m => ({ value: m, label: claudeModelName(m, labels) }))
    : id === "codex"
      ? codex.map(m => ({ value: m.slug, label: m.name }))
      : [...new Set([...choices, ...(api && model ? [model] : [])])].map(value => ({ value }));
  const retired = api ? retiredModel(agent.openai?.baseUrl, model) : undefined;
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
          defaultLabel={toolDefault(entries[id])}
          title={!modelOk ? "命令行参数模板中缺少 {model}，请在编辑资料与接入中修改" : undefined}
          onChange={changeModel}>
          {supportsCatalog(agent) && modelOk && (
            <button className="agent-action" type="button" disabled={loading || installing || !!unavailable} aria-busy={loading}
              title={unavailable || "重新读取可用模型，不安装程序或发送对话"} onClick={onRefresh}>
              <WorkspaceIcon name="refresh" size={15} />{loading ? "刷新中…" : "刷新模型"}
            </button>
          )}
        </ModelPicker>
      </div>
      {feedback && !installing && !unavailable && (
        <div className="agent-line model-feedback">
          <span role="status" className={failed ? "small bad-text" : "small muted"}>
            {feedback}{failed && list?.error && feedback !== list.error ? " · " + list.error : ""}
            {failed && backup?.length && " · 已列出常用模型，也可自定义"}
          </span>
        </div>
      )}
      {retired && (
        <div className="agent-line model-feedback">
          <span className="small bad-text">{retired}</span>
        </div>
      )}
      {update && !installing && (
        <div className="agent-line model-feedback">
          <span className="small">Claude Code 有新版 v{update}，{autoUpdate ? "会在空闲时自动更新，也可点上方按钮马上更新。" : "点上方按钮"}更新后，这里才会出现新型号</span>
        </div>
      )}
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
            <WorkspaceIcon name="usage" />智谱资源包
            <Help>按模型从旧到新使用还有余量的专属包，同代先用快到期的。思考强度按该模型支持的档位就近调整。专属包都用完或查询失败时，才用上面的默认模型和强度，可能消耗通用包或余额。在对话里指定模型可临时关闭自动选择。</Help>
          </span>
          <label className="agent-switch glm-pack-toggle">
            <input type="checkbox" role="switch" checked={agent.openai?.autoGlmPacks !== false}
              onChange={e => save(window.mao.setAgentDefaults(id, null, null, e.currentTarget.checked))} />
            优先使用旧版模型专属包
          </label>
        </div>
      )}
      {modelOk && !supportsCatalog(agent) && <span className="small muted">该命令行工具未提供模型列表，请通过「自定义」填写型号。</span>}
      {message && <span className={message.ok ? "small ok-text" : "small bad-text"} role={message.ok ? "status" : "alert"}>{message.text}</span>}
    </>
  );
}
