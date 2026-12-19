import { useEffect, useId, useRef, useState } from "react";
import type { AgentDef, AgentTestResult, Quota, Settings, SetupInfo, SetupTool } from "../../shared/types";
import { providerFor } from "../../shared/providers";
import { modelChoice } from "../../shared/models";
import { AgentDefaults } from "./AgentDefaults";
import { AgentEditor, projectAccessLabels } from "./AgentEditor";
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

function DshCommandsSection({ on, onChange }: { on: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="agent-line agent-special">
      <span className="agent-label">
        <WorkspaceIcon name="rules" />命令权限
        <Help wide>
          <p>DeepSeek 在临时副本里工作。Windows 上由 dsh 沙箱限制命令的写入范围。应用会逐条检查它报告的命令。</p>
          <ul>
            <li>✓ 允许：构建、测试、读取文件、git status/diff/log、npm/npx/node 等工作目录里的常规命令。</li>
            <li>⛔ 拦截（立刻终止，这次委派算失败）：改注册表 / 服务 / 计划任务 / 权限 / 环境变量，关机重启，格式化磁盘，下载后直接执行，读取凭据文件，git push / 发布，递归删除工作目录以外或整个工作目录。</li>
            <li>❓ 需复查：联网下载、安装全局工具、启动外部程序、涉及工作目录以外的路径、改写 git 历史。命令记录会交给 Claude 审查。</li>
          </ul>
        </Help>
      </span>
      <label className="agent-switch">
        <input type="checkbox" role="switch" checked={on} onChange={(e) => onChange(e.target.checked)} /> 允许在 Claude 监管下执行命令
      </label>
    </div>
  );
}

function AgentCard({ agent, info, open, onToggle, onRecheck, settings, saveSettings, quota }: Connection & Pick<Props, "settings" | "saveSettings" | "quota"> & { agent?: AgentDef }) {
  // Claude uses the reserved native adapter, with presentation stored in settings.
  const id = agent?.id ?? "claude";
  const claude = effectiveClaudeProfile(agent ? undefined : settings.claudeProfile);
  const name = agent?.name ?? claude.name;
  const toolId = !agent ? "claude" : agent.builtin === "deepseek" ? "dsh" : agent.builtin;
  const tool = toolId && info?.tools.find(t => t.id === toolId);
  const custom = agent && !agent.builtin;
  const api = agent?.type === "openai";
  const badge = !agent ? "默认组长" : agent.builtin === "codex" ? "Codex" : agent.builtin === "deepseek" ? "dsh"
    : agent.builtin === "gemini" ? "Antigravity" : api ? "API" : "命令行";
  const role = (agent ? agent.role : claude.role) || "未填写职责";
  const { model, modelOk } = modelChoice(id, undefined, settings, agent);
  const brief = !modelOk ? "固定模型" : !model ? "默认" : id === "claude" && /^[a-z]+$/.test(model) ? model[0].toUpperCase() + model.slice(1) : model;
  const panel = useId();
  const [seen, setSeen] = useState(open);
  // Login and installation can complete without reopening settings.
  const connection = JSON.stringify([tool?.path, tool?.agy?.loggedIn, tool?.auth?.state]);
  const lastConnection = useRef(connection);
  const [editing, setEditing] = useState(false);
  const [pathOpen, setPathOpen] = useState(false);
  const [catalogVersion, setCatalogVersion] = useState(0);
  const [test, setTest] = useState<AgentTestResult | "running">();
  const testVersion = useRef(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!open) return;
    if (seen && tool && lastConnection.current !== connection && (id === "codex" || id === "gemini")) {
      setCatalogVersion(v => v + 1);
    }
    setSeen(true);
    lastConnection.current = connection;
  }, [open, connection, id, seen, tool]);
  useEffect(() => {
    ++testVersion.current;
    setTest(undefined);
  }, [model, agent?.defaultEffort, agent?.openai?.baseUrl, agent?.cli?.exe, catalogVersion]);

  const status: Phase = agent?.enabled === false ? { label: "已停用", cls: "off" }
    : !custom ? toolStatus(info, tool)
    : test === "running" ? { label: "测试中", cls: "busy" }
    : !test ? { label: "已配置", cls: "off" }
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
  const pathId = toolId === "claude" || toolId === "codex" || toolId === "dsh" ? toolId : undefined;
  const endpoint = api ? agent.openai?.baseUrl : agent?.cli?.exe;
  return (
    <article className={"agent-card" + (open ? " open" : "")} data-agent-card={id} data-enabled={agent?.enabled}>
      <button className="agent-summary" aria-expanded={open} aria-controls={panel} onClick={onToggle}>
        <Avatar who={id} size={42} />
        <span className="agent-identity">
          <span className="agent-title">
            <span className="agent-name" title={name}>{name}</span>
            <span className={"agent-badge" + (!agent ? " lead" : "")}>{badge}</span>
          </span>
          <span className="agent-role" title={role}>{role}</span>
        </span>
        <span className="agent-brief" title={"默认模型 · " + brief}>{!open && brief}</span>
        <Status value={status} />
        <WorkspaceIcon name="right" size={17} />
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
            {custom && (
              <div className="agent-line">
                <span className="agent-label"><WorkspaceIcon name="terminal" />{api ? "接口地址" : "程序路径"}</span>
                <div className="agent-connection">
                  <span className="sc-path" title={endpoint}>{endpoint}</span>
                  <button className="btn small" disabled={test === "running"} onClick={() => testConnection(agent)}>
                    {test === "running" ? "测试中…" : "测试连接"}
                  </button>
                </div>
              </div>
            )}
            {test && test !== "running" && (
              <span role="status" className={test.ok ? "small ok-text" : "small bad-text"}>
                {test.ok ? "连接成功" : "连接失败"} · {test.durationSec}s {test.error || test.text}
              </span>
            )}
            {custom && api && (
              <div className="agent-line">
                <span className="agent-label">项目权限</span>
                <span className="small">{projectAccessLabels[agent.openai?.projectAccess ?? "run"]}</span>
              </div>
            )}
            {custom && api && (
              <KeyBox name={name} stored={!!agent.openai?.hasKey} keyUrl={providerFor(endpoint)?.keyUrl} onSave={async key => {
                await window.mao.saveAgent(agent, key || null);
                setTest(undefined);
                setCatalogVersion(v => v + 1);
              }} />
            )}
            <AgentDefaults key={catalogVersion} agent={agent} settings={settings} saveSettings={saveSettings}
              retry={() => setCatalogVersion(v => v + 1)} />
            {agent?.builtin === "deepseek" && (
              <>
                <div className="agent-line">
                  <span className="agent-label"><WorkspaceIcon name="usage" />账户</span>
                  <div className="agent-connection">
                    <DeepseekBalance q={quota.deepseek} />
                    <button className="btn small" disabled={saving} onClick={() => act(window.mao.refreshBalance())}>刷新余额</button>
                  </div>
                </div>
                <DshCommandsSection on={settings.dshCommands !== false} onChange={v => act(saveSettings({ dshCommands: v }))} />
              </>
            )}
            {agent?.builtin === "gemini" && (
              <div className="agent-line agent-special">
                <span className="agent-label">
                  <WorkspaceIcon name="usage" />用量统计
                  <Help wide>组长分派任务时可参考剩余额度。读取用量和登录状态需要后台运行 Antigravity CLI，Windows 上默认关闭。关闭后仍可委派任务。</Help>
                </span>
                <label className="agent-switch">
                  <input type="checkbox" role="switch" checked={settings.geminiBackground ?? !/^Win/i.test(navigator.platform)}
                    onChange={e => act(saveSettings({ geminiBackground: e.target.checked }))} />
                  在后台读取 Gemini 用量
                </label>
              </div>
            )}
            <div className="agent-actions">
              <button className="agent-action" disabled={saving || test === "running"} onClick={() => { setError(""); setEditing(true); }}>
                <WorkspaceIcon name="edit" />{custom ? "编辑资料与接入" : "编辑资料"}
              </button>
              {pathId && <button className="agent-action" aria-expanded={pathOpen} onClick={() => setPathOpen(v => !v)}>
                <WorkspaceIcon name="folder" />程序路径<WorkspaceIcon name="right" size={12} />
              </button>}
              {custom && <button className="agent-action delete" disabled={saving} onClick={() => {
                if (confirm(`删除智能体「${name}」？只删除这条配置和它保存的 Key，不影响任何项目文件。`)) act(window.mao.removeAgent(id));
              }}><WorkspaceIcon name="trash" />删除</button>}
              {agent && <label className="agent-switch agent-enable">
                {agent.enabled ? "已启用" : "已停用"}
                <input type="checkbox" role="switch" aria-label={"启用" + name} checked={agent.enabled} disabled={saving}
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
        <span className="browser-icon"><WorkspaceIcon name="globe" size={23} /></span>
        <span className="agent-name">浏览器</span>
        <span className="agent-brief">{tool?.chrome && (tool.chrome.mode === "own" ? "我的 Chrome" : "独立浏览器")}</span>
        <Status value={toolStatus(info, tool)} />
        <WorkspaceIcon name="right" size={17} />
      </button>
      <div className="agent-details" hidden={!open} id={panel}>
        {tool && info ? <SetupControls t={tool} jobs={info.jobs} onRecheck={onRecheck} /> : <span className="small muted">暂未获取浏览器信息</span>}
      </div>
    </div>
  );
}

export function AgentSettings({ agents, initialAgent, ...props }: Props) {
  const { info, busy, error, recheck } = useAgentSetup();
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
      <div className="agent-heading">
        <h2>智能体 <span>{agents.length + 1}</span></h2>
        <button className="agent-action" disabled={busy} onClick={recheck}><WorkspaceIcon name="refresh" />{busy ? "检测中…" : "重新检测"}</button>
        <button className="btn primary agent-add" aria-expanded={adding} onClick={() => setAdding(v => !v)}>
          <WorkspaceIcon name={adding ? "close" : "plus"} />{adding ? "取消添加" : "添加智能体"}
        </button>
      </div>
      {error && <span role="alert" className="small bad-text">{error}</span>}
      {adding && <AgentEditor initial={null} onClose={() => setAdding(false)} onSaved={id => {
        reveal.current = id;
        setActive(id);
        setAdding(false);
      }} />}
      {[undefined, ...agents].map(agent => {
        const id = agent?.id ?? "claude";
        return <AgentCard key={id} {...props} agent={agent} info={info} onRecheck={recheck}
          open={!adding && active === id} onToggle={() => { setAdding(false); setActive(!adding && active === id ? null : id); }} />;
      })}
      <h3>通用工具</h3>
      <BrowserSettings info={info} onRecheck={recheck} open={browserOpen} onToggle={() => setBrowserOpen(v => !v)} />
      <SetupFooter info={info} />
    </div>
  );
}
