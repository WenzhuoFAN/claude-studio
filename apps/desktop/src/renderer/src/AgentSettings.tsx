import { useContext, useEffect, useId, useRef, useState } from "react";
import type { AgentDef, AgentModelList, AgentTestResult, Quota, Settings, SetupInfo, SetupTool } from "../../shared/types";
import { isApiBuiltin, needsApiKey } from "../../shared/apiBuiltins";
import { providerFor } from "../../shared/providers";
import { DEEPSEEK_URL } from "../../../../../packages/bridge/src/deepseek";
import { modelChoice } from "../../shared/models";
import { ModelCatalogs, claudeModelName } from "./modelCatalogs";
import { AgentDefaults } from "./AgentDefaults";
import { ApiAgentBalance } from "./ApiAgentBalance";
import { AgentEditor } from "./AgentEditor";
import { AgentPath } from "./AgentPaths";
import { KeyBox, phase, SetupControls, SetupFooter, useAgentSetup, type Phase } from "./AgentSetup";
import { Avatar, cleanError, DeepseekBalance } from "./display";
import { Help } from "./Help";
import { WorkspaceIcon } from "./WorkspaceIcon";
import { effectiveClaudeProfile } from "../../shared/claudeProfile";
import { claudeMemberProfile } from "../../shared/groups";

type Props = {
  agents: AgentDef[];
  settings: Settings;
  saveSettings: (patch: Partial<Settings>) => Promise<void>;
  quota: Quota;
  initialAgent?: string;
};

type Connection = {
  info: SetupInfo | null;
  open: boolean;
  onToggle: () => void;
  onRecheck: () => void;
};

function Status({ value }: { value: Phase }) {
  return <span className={"agent-status " + value.cls}><i />{value.label}</span>;
}

function toolStatus(info: SetupInfo | null, tool?: SetupTool): Phase {
  if (info && tool) return phase(tool, info.jobs);
  return info ? { cls: "off", label: "未检测" } : { cls: "busy", label: "检测中" };
}

function apiStatus(list?: AgentModelList): Phase {
  if (!list) return { label: "检测中", cls: "busy" };
  switch (list.check?.state) {
    case "listed":
    case "tested": return { label: "就绪", cls: "ok" };
    case "auth": return { label: "认证失败", cls: "warn" };
    case "failed": return { label: "连接失败", cls: "warn" };
    case "offline": return { label: "检测失败", cls: "warn" };
    default: return { label: "待验证", cls: "off" };
  }
}

function AgentCard({ agent, info, open, onToggle, onRecheck, settings, saveSettings, quota, refresh }: Connection & Pick<Props, "settings" | "saveSettings" | "quota"> & { agent?: AgentDef; refresh: number }) {
  // Claude uses the reserved native adapter, with presentation stored in settings.
  const id = agent?.id ?? "claude";
  const claude = effectiveClaudeProfile(agent ? undefined : settings.claudeProfile);
  const name = agent?.name ?? claude.name;
  const toolId = !agent ? "claude" : agent.type === "openai" ? undefined : agent.builtin === "deepseek" ? "dsh" : agent.builtin;
  const tool = toolId && info?.tools.find(t => t.id === toolId);
  const custom = agent && !agent.builtin;
  const api = agent?.type === "openai";
  const missingKey = needsApiKey(agent);
  const deepseek = agent?.builtin === "deepseek";
  const harness = deepseek && settings.deepseekHarness === true;
  // The entry itself names no endpoint: it is the same for everyone.
  const direct = deepseek && !harness;
  const badge = !agent ? "Claude Code" : agent.builtin === "codex" ? "Codex" : harness ? "Harness" : direct ? "内置 API"
    : agent.builtin === "gemini" ? "Antigravity" : isApiBuiltin(agent) ? "内置 API" : api ? "API" : "命令行";
  const role = (agent ? agent.role : claude.role) || "未填写职责";
  const { model, modelOk } = modelChoice(id, undefined, settings, agent);
  const { entries, refresh: readModels } = useContext(ModelCatalogs);
  const labels = entries.claude?.labels ?? {};
  const brief = !modelOk ? "固定模型" : id !== "claude" ? model || "默认"
    : model ? claudeModelName(model, labels) : labels.default ? "默认（" + labels.default + "）" : "默认";
  const panel = useId();
  const [seen, setSeen] = useState(open);
  // Login and installation can complete without reopening settings.
  const connection = JSON.stringify([tool?.path, tool?.agy?.loggedIn, tool?.auth?.state]);
  const lastConnection = useRef(connection);
  const [editing, setEditing] = useState(false);
  const [pathOpen, setPathOpen] = useState(false);
  const apiList = api ? entries[id]?.list : undefined;
  const [test, setTest] = useState<AgentTestResult | "running">();
  const testVersion = useRef(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!open) return;
    if (!api && modelOk) {
      const changed = seen && !!tool && lastConnection.current !== connection && (id === "codex" || id === "gemini");
      readModels(id, changed, !seen && id !== "claude");
    }
    setSeen(true);
    lastConnection.current = connection;
  }, [open, connection, id, seen, tool, api, modelOk, readModels]);
  useEffect(() => {
    ++testVersion.current;
    setTest(undefined);
  }, [model, agent?.defaultEffort, agent?.openai, agent?.cli?.exe, harness, refresh]);

  // Saving a replacement key does not necessarily change the endpoint or hasKey.
  useEffect(() => {
    if (api && agent.enabled && !missingKey) readModels(id, false, true);
  }, [agent, api, id, missingKey, readModels]);

  const status: Phase = missingKey ? { label: "缺少 Key", cls: "warn" }
    : agent?.enabled === false ? { label: "已停用", cls: "off" }
    : !custom && !api && !(direct && test) ? toolStatus(info, tool)
    : test === "running" ? { label: "测试中", cls: "busy" }
    : !test ? api ? apiStatus(apiList) : { label: "已配置", cls: "off" }
    : test.ok ? { label: "就绪", cls: "ok" } : { label: "连接失败", cls: "warn" };
  const act = async (request: Promise<unknown>) => {
    setSaving(true);
    setError("");
    try { await request; }
    catch (e) { setError(cleanError(e)); }
    finally { setSaving(false); }
  };
  const testConnection = async (def: AgentDef) => {
    const version = ++testVersion.current;
    setTest("running");
    const result = await window.mao.testAgent(def).catch(e => ({ ok: false, error: cleanError(e), text: "", durationSec: 0 }));
    if (version === testVersion.current) setTest(result);
  };
  const pathId = toolId === "claude" || toolId === "codex" || (harness && toolId === "dsh") ? toolId : undefined;
  const ownProgram = !!tool?.managed && (tool.id === "claude" || tool.id === "codex");
  const autoUpdate = settings.autoUpdateTools !== false;
  const endpoint = direct ? DEEPSEEK_URL : api ? agent.openai?.baseUrl : agent?.cli?.exe;
  return (
    <article className={"agent-card" + (open ? " open" : "")} data-agent-card={id} data-enabled={agent?.enabled}>
      <button className="agent-summary" aria-expanded={open} aria-controls={panel} onClick={onToggle}>
        <Avatar who={id} size={40} />
        <span className="agent-identity">
          <span className="agent-title">
            <span className="agent-name" title={name}>{name}</span>
            <span className="agent-badge">{badge}</span>
          </span>
          <span className="agent-role" title={role}>{role}</span>
        </span>
        <span className="agent-brief" title={"默认模型 · " + brief}>{!open && brief}</span>
        <Status value={status} />
        <WorkspaceIcon name="right" size={15} />
      </button>
      <div className="agent-details" id={panel} hidden={!open}>
        {(open || seen) && (editing ? (
          <AgentEditor initial={agent ?? claudeMemberProfile(claude)}
            initialAvatar={!agent ? claude.avatar : undefined}
            onSaveProfile={!agent ? async (def, avatar) => {
              const next = { ...claude, name: def.name, color: def.color, role: def.role };
              if (avatar === null) delete next.avatar;
              else if (avatar !== undefined) next.avatar = avatar;
              await saveSettings({ claudeProfile: next });
            } : undefined}
            onClose={() => setEditing(false)} onSaved={() => { setTest(undefined); setEditing(false); }} />
        ) : (
          <>
            {tool && info && <SetupControls t={tool} jobs={info.jobs} onRecheck={onRecheck} />}
            {(custom || api || direct) && (
              <div className="agent-line">
                <span className="agent-label"><WorkspaceIcon name="terminal" />{api || direct ? "接口地址" : "程序路径"}</span>
                <div className="agent-connection">
                  <span className="sc-path" title={endpoint}>{endpoint}</span>
                  <button className="btn small" disabled={missingKey || (direct && toolStatus(info, tool).cls !== "ok") || test === "running"} title={api || direct ? "发送一条简短的模型请求，可能消耗额度" : undefined} onClick={() => testConnection(agent)}>
                    {test === "running" ? "测试中…" : "测试连接"}
                  </button>
                </div>
              </div>
            )}
            {api && !test && agent.enabled && apiList?.check && (apiList.check.lastSuccessAt || !apiList.error || apiList.issue === "unsupported") && (
              <span className="small muted">
                {apiList.check.state === "listed" && "模型列表已确认当前型号。点击「测试连接」可验证实际回复。"}
                {apiList.check.state === "unknown" && "模型列表未能确认当前型号，请点「测试连接」验证实际回复。"}
                {apiList.check.state === "failed" && "上次测试连接失败，请检查接入信息后重试。"}
                {apiList.check.lastSuccessAt && " 上次连接成功 · " + new Date(apiList.check.lastSuccessAt).toLocaleString()}
              </span>
            )}
            {test && test !== "running" && (
              <span role="status" className={test.ok ? "small ok-text" : "small bad-text"}>
                {test.ok ? "连接成功" : "连接失败"} · {test.durationSec}s {test.error || test.text}
              </span>
            )}
            <div className="agent-line">
              <span className="agent-label"><WorkspaceIcon name="permissions" />项目权限</span>
              <span>随当前对话权限</span>
            </div>
            {(/Mac|Win/i.test(navigator.platform)) && <div className="agent-line">
              <span className="agent-label"><WorkspaceIcon name="appearance" />Computer Use</span>
              <span>默认可用 · 随本轮授权</span>
            </div>}
            {api && (
              <KeyBox name={name} stored={!!agent.openai?.hasKey} keyUrl={providerFor(endpoint)?.keyUrl} onSave={async key => {
                await window.mao.saveAgent(agent, key || null);
                setTest(undefined);
                readModels(id, true);
              }} />
            )}
            {api && <ApiAgentBalance agent={agent} quota={quota} />}
            <AgentDefaults agent={agent} settings={settings} saveSettings={saveSettings}
              installing={tool && info?.jobs[tool.id === "gemini" ? "agy" : tool.id]?.running}
              update={tool ? tool.update : undefined} autoUpdate={ownProgram && autoUpdate}
              onRefresh={() => { ++testVersion.current; setTest(undefined); readModels(id, true); }} />
            {ownProgram && (
              <div className="agent-line agent-special">
                <span className="agent-label">
                  <WorkspaceIcon name="refresh" />自动更新
                  <Help wide>出了新型号，要等程序更新后才能选。打开后，应用自己安装的 Claude Code 和 Codex 有新版时，会在没有对话运行时更新，每天最多一次，每次下载约 170 MB。你在别处安装的程序不会改动。</Help>
                </span>
                <label className="agent-switch">
                  <input type="checkbox" role="switch" checked={autoUpdate}
                    onChange={e => act(saveSettings({ autoUpdateTools: e.target.checked }))} />
                  空闲时自动更新 Claude Code 和 Codex
                </label>
              </div>
            )}
            {deepseek && (
              <div className="agent-line">
                <span className="agent-label"><WorkspaceIcon name="usage" />账户</span>
                <div className="agent-connection">
                  <DeepseekBalance q={quota.deepseek} />
                  <button className="btn small" disabled={saving} onClick={() => act(window.mao.refreshBalance())}>刷新余额</button>
                </div>
              </div>
            )}
            {deepseek && (harness || tool?.path) && (
              <div className="agent-line agent-special">
                <span className="agent-label">
                  <WorkspaceIcon name="terminal" />执行方式
                  <Help wide>
                    <p>DeepSeek 默认直接使用官方接口，不需要安装其他程序。</p>
                    <p>你在 DeepSeek Harness 里配置了自己的通道或插件，或者任务要用到它的命令环境时，可以打开这一项。两种方式使用同一个 Key、模型和思考等级，下一轮对话起生效。</p>
                  </Help>
                </span>
                <label className="agent-switch">
                  <input type="checkbox" role="switch" checked={harness} disabled={saving}
                    onChange={e => act(saveSettings({ deepseekHarness: e.target.checked }))} />
                  用本机的 DeepSeek Harness 执行任务
                </label>
              </div>
            )}
            {agent?.builtin === "gemini" && (
              <div className="agent-line agent-special">
                <span className="agent-label">
                  <WorkspaceIcon name="usage" />用量统计
                  <Help wide>组长分派任务时可参考剩余额度。读取用量和登录状态需要后台运行 Antigravity CLI。关闭后仍可委派任务，也可在右侧分工面板点「刷新」手动读取。</Help>
                </span>
                <label className="agent-switch">
                  <input type="checkbox" role="switch" checked={settings.geminiBackground ?? true}
                    onChange={e => act(saveSettings({ geminiBackground: e.target.checked }))} />
                  在后台读取 Gemini 用量
                </label>
              </div>
            )}
            <div className="agent-actions">
              <button className="agent-action" disabled={saving || test === "running"} onClick={() => { setError(""); setEditing(true); }}>
                <WorkspaceIcon name="edit" />{custom || api ? "编辑资料与接入" : "编辑资料"}
              </button>
              {pathId && <button className="agent-action" aria-expanded={pathOpen} onClick={() => setPathOpen(v => !v)}>
                <WorkspaceIcon name="folder" />程序路径<WorkspaceIcon name="right" size={12} />
              </button>}
              {custom && <button className="agent-action delete" disabled={saving} onClick={() => {
                if (confirm(`删除智能体「${name}」？只删除这条配置和它保存的 Key，不影响任何项目文件。`)) act(window.mao.removeAgent(id));
              }}><WorkspaceIcon name="trash" />删除</button>}
              {agent && <label className="agent-switch agent-enable">
                {missingKey ? "保存 Key 后启用" : agent.enabled ? "已启用" : "已停用"}
                <input type="checkbox" role="switch" aria-label={"启用" + name} checked={agent.enabled} disabled={saving || missingKey}
                  onChange={e => act(window.mao.saveAgent({ ...agent, enabled: e.target.checked }))} />
              </label>}
            </div>
            {pathOpen && pathId && <AgentPath id={pathId} settings={settings} saveSettings={saveSettings} current={tool?.path} />}
            {error && <span role="alert" className="small bad-text">{error}</span>}
          </>
        ))}
      </div>
    </article>
  );
}

function BrowserSettings({ info, open, onToggle, onRecheck }: Connection) {
  const tool = info?.tools.find(t => t.id === "browser");
  const panel = useId();
  return (
    <div className={"browser-settings agent-card" + (open ? " open" : "")}>
      <button className="agent-summary" aria-expanded={open} aria-controls={panel} onClick={onToggle}>
        <span className="browser-icon"><WorkspaceIcon name="globe" size={21} /></span>
        <span className="agent-identity">
          <span className="agent-name">浏览器</span>
          <span className="agent-role">让智能体打开、点击和阅读网页</span>
        </span>
        <span className="agent-brief">{tool?.chrome && (tool.chrome.mode === "own" ? "我的 Chrome" : "独立浏览器")}</span>
        <Status value={toolStatus(info, tool)} />
        <WorkspaceIcon name="right" size={15} />
      </button>
      <div className="agent-details" hidden={!open} id={panel}>
        {tool && info ? <SetupControls t={tool} jobs={info.jobs} onRecheck={onRecheck} /> : <span className="small muted">暂未获取浏览器信息</span>}
      </div>
    </div>
  );
}

export function AgentSettings({ agents, initialAgent, ...props }: Props) {
  const { info, busy, error, recheck } = useAgentSetup();
  const { refresh: readModels } = useContext(ModelCatalogs);
  const [refresh, setRefresh] = useState(0);
  const recheckAll = () => {
    setRefresh(v => v + 1);
    void recheck();
    readModels("claude", true);
    for (const a of agents) if (a.enabled && !needsApiKey(a)) readModels(a.id, true);
    const ids = agents.filter(a => a.type === "openai" && a.enabled && a.openai?.hasKey).map(a => a.id);
    if (ids.length) void window.mao.refreshQuota(ids).catch(() => {});
  };
  const [active, setActive] = useState<string | null>(initialAgent ?? "codex");
  const [adding, setAdding] = useState(false);
  const [browserOpen, setBrowserOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const reveal = useRef(initialAgent);
  useEffect(() => {
    if (!reveal.current) return;
    const card = Array.from(root.current!.querySelectorAll<HTMLElement>("[data-agent-card]")).find(el => el.dataset.agentCard === reveal.current);
    if (card) {
      card.scrollIntoView({ block: "nearest" });
      reveal.current = undefined;
    }
  }, [active, agents]);
  return (
    <div className="agent-settings" ref={root}>
      <header className="page-head agent-heading">
        <h2>智能体<span>{agents.length + 1}</span></h2>
        <button className="agent-action" disabled={busy} onClick={recheckAll}><WorkspaceIcon name="refresh" size={15} />{busy ? "检测中…" : "重新检测"}</button>
        <button className={"btn agent-add" + (adding ? "" : " primary")} aria-expanded={adding} onClick={() => setAdding(v => !v)}>
          <WorkspaceIcon name={adding ? "close" : "plus"} />{adding ? "取消添加" : "添加智能体"}
        </button>
      </header>
      {error && <p role="alert" className="page-note bad-text">{error}</p>}
      {adding && <AgentEditor initial={null} onClose={() => setAdding(false)} onSaved={id => {
        reveal.current = id;
        setActive(id);
        setAdding(false);
      }} />}
      <div className="agent-list">
        {[undefined, ...agents].map(agent => {
          const id = agent?.id ?? "claude";
          return <AgentCard key={id} {...props} agent={agent} info={info} onRecheck={recheck} refresh={refresh}
            open={!adding && active === id} onToggle={() => { setAdding(false); setActive(!adding && active === id ? null : id); }} />;
        })}
      </div>
      <h3 className="set-title">通用工具</h3>
      <div className="agent-list">
        <BrowserSettings info={info} onRecheck={recheck} open={browserOpen} onToggle={() => setBrowserOpen(v => !v)} />
      </div>
      <SetupFooter info={info} />
    </div>
  );
}
