import { useEffect, useRef, useState } from "react";
import { WorkspaceIcon } from "./WorkspaceIcon";
import { useUpdateStatus } from "./useUpdateStatus";
import type { AgentDef, AgentModelList, AgentTestResult, AppInfo, CodexModel, MaoApi, Quota, Settings, UpdateStatus, WorkGroup } from "../../shared/types";
import { who } from "./derive";
import { catalogEfforts, modelChoice } from "../../shared/models";
import { PROVIDERS, PROVIDER_GROUPS, pickModel, providerFor, type ProviderPreset } from "../../shared/providers";
import { EffortPicker, agentEfforts, claudeEfforts, codexEfforts, useCodexModels } from "./EffortPicker";
import { IS_MAC } from "./App";
import { Avatar, BUILTIN_AVATARS, DeepseekBalance, cleanError } from "./display";
import { AgentPathsSection } from "./AgentPaths";
import { AgentSetupSection } from "./AgentSetup";
import { AvatarCrop } from "./AvatarCrop";
import { Help } from "./Help";

/** Settings.geminiBackground with its default (off on Windows) */
const geminiBg = (s: Settings) => s.geminiBackground ?? !/^Win/i.test(navigator.platform);
import { DEFAULT_GROUP_ID, allGroups, deputyChoices, leadChoices, memberPool, newGroupId, type GroupPresets } from "../../shared/groups";
import { NO_COAUTHOR_LABEL } from "../../shared/hardrules";
import geminiAvatar from "./assets/avatars/gemini.png";
import dafeiyuAvatar from "./assets/avatars/dafeiyu.png";

const mao = (window as unknown as { mao: MaoApi }).mao;

/** Center-crop an image (data URL) to a 256×256 PNG; the UI shows it as a circle. */
const PRESET_AVATARS: Record<string, string> = { gemini: geminiAvatar, dafeiyu: dafeiyuAvatar };

/** Bundled image URL → PNG data URL (what setAgentAvatar expects). */
export async function toPngDataUrl(url: string): Promise<string> {
  const blob = await (await fetch(url)).blob();
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error("读取头像失败"));
    r.readAsDataURL(blob);
  });
}

type Preset = Awaited<ReturnType<MaoApi["agentPresets"]>>[number];

/** 「从模板添加」: one click adds a ready-made agent (settings + avatar). Adding again updates it. */
function Presets({ agents }: { agents: AgentDef[] }) {
  const [presets, setPresets] = useState<Preset[]>([]);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    mao.agentPresets().then(setPresets).catch(() => {});
  }, []);
  const add = async (p: Preset) => {
    if (!p.def) return setMsg(p.note);
    try {
      const existing = agents.find((a) => a.id === p.def!.id || a.name === p.def!.name);
      const saved = await mao.saveAgent({ ...p.def, id: existing?.id ?? p.def.id });
      const img = PRESET_AVATARS[p.key];
      if (img) await mao.setAgentAvatar(saved.id, await toPngDataUrl(img));
      setMsg(`已${existing ? "更新" : "添加"}「${saved.name}」。${p.note}`);
    } catch (e) {
      setMsg(cleanError(e));
    }
  };
  if (!presets.length) return null;
  return (
    <div className="presets">
      <span className="muted small">从模板添加：</span>
      {presets.map((p) => (
        <button key={p.key} className="btn small" title={p.note} onClick={() => add(p)}>
          ＋ {p.label}
        </button>
      ))}
      {msg && <div className="muted small">{msg}</div>}
    </div>
  );
}

/** 工作组预设: shared by every project; the right panel of a conversation only picks one. */
function GroupPresetsSection({ agents, presets }: { agents: AgentDef[]; presets: GroupPresets | null }) {
  const groups = allGroups(presets, agents);
  const [edit, setEdit] = useState<WorkGroup | null>(null);
  const [err, setErr] = useState("");
  const nameOf = (id: string) => (id === "claude" ? "Claude" : (agents.find((a) => a.id === id)?.name ?? id));
  const run = (f: () => Promise<unknown>) => {
    setErr("");
    f().catch((e) => setErr(cleanError(e)));
  };
  const custom = presets?.groupPresets ?? [];
  const move = (id: string, d: number) => {
    const ids = custom.map((g) => g.id);
    const i = ids.indexOf(id);
    const j = i + d;
    if (i < 0 || j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    run(() => mao.orderGroupPresets(ids));
  };
  const fresh = (): WorkGroup => ({
    id: "",
    name: "",
    lead: "codex",
    deputy: agents.some((a) => a.enabled && a.id === "gemini") ? "gemini" : undefined,
    members: memberPool(agents, "codex").map((a) => ({ id: a.id, role: "组员" })),
  });
  return (
    <section className="s-full s-groups">
      <div className="sec-head">
        <h3>
          工作组预设
          <Help>
            预设在所有项目里通用。对话右侧的「工作组」只用来选择预设，新对话默认用你上次选的那个。
            <br />
            组长负责规划、委派、审查；副组长在组长分工前和它讨论；其他成员是组员，按各自擅长和在线状态分工。
            <br />
            任务做到一半组长的额度用完时，会自动换到列表里的下一个工作组接着做（组长也没额度的会跳过）。用 ↑↓ 调整先后。
          </Help>
        </h3>
        <button className="btn primary small" onClick={() => setEdit(fresh())}>
          ＋ 新建预设
        </button>
      </div>
      {edit && <GroupPresetEditor agents={agents} group={edit} builtin={edit.id === DEFAULT_GROUP_ID} onClose={() => setEdit(null)} />}
      <div className="gp-list">
        {groups.map((g, n) => {
          const isDefault = g.id === DEFAULT_GROUP_ID;
          const k = custom.findIndex((x) => x.id === g.id);
          return (
            <div key={g.id} className={"gp-row" + (newGroupId(presets) === g.id ? " cur" : "")}>
              <div className="gp-main">
                <div className="gp-top">
                  <b title={g.name}>{g.name}</b>
                  <span className="tag" title="组长额度用完时，按这个顺序换到下一个工作组">第 {n + 1} 顺位</span>
                  {isDefault && <span className="tag">内置</span>}
                  {newGroupId(presets) === g.id && <span className="tag ok">新对话使用</span>}
                </div>
                <div className="gp-members">
                  <span className="wg-m lead">
                    <Avatar who={g.lead} size={20} /><span className="wg-name" title={nameOf(g.lead)}>{nameOf(g.lead)}</span><span className="tag role r-lead">组长</span>
                  </span>
                  {g.members.map((m) => (
                    <span key={m.id} className="wg-m">
                      <Avatar who={m.id} size={20} /><span className="wg-name" title={nameOf(m.id)}>{nameOf(m.id)}</span>{m.id === g.deputy ? <span className="tag deputy role r-deputy">副组长</span> : null}
                    </span>
                  ))}
                </div>
              </div>
              <div className="gp-actions">
                {newGroupId(presets) !== g.id && (
                  <button className="btn small" onClick={() => run(() => mao.setDefaultGroup(g.id))} title="新对话默认用这个工作组">
                    设为默认
                  </button>
                )}
                {!isDefault && (
                  <>
                    <button className="btn small icon" disabled={k <= 0} onClick={() => move(g.id, -1)} title="上移" aria-label="上移">
                      ↑
                    </button>
                    <button className="btn small icon" disabled={k < 0 || k >= custom.length - 1} onClick={() => move(g.id, 1)} title="下移" aria-label="下移">
                      ↓
                    </button>
                  </>
                )}
                <button className="btn small" onClick={() => setEdit(isDefault ? g : (custom.find((x) => x.id === g.id) ?? g))}>
                  编辑
                </button>
                {!isDefault && (
                  <button className="btn small danger" onClick={() => confirm(`删除工作组预设「${g.name}」？用它的对话会回到默认工作组。`) && run(() => mao.saveGroupPreset(null, g.id))}>
                    删除
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
      {err && <div className="small bad-text">{err}</div>}
    </section>
  );
}

function GroupPresetEditor({ agents, group, builtin, onClose }: { agents: AgentDef[]; group: WorkGroup; builtin: boolean; onClose: () => void }) {
  const [g, setG] = useState<WorkGroup>(group);
  const [err, setErr] = useState("");
  const leads = leadChoices(agents);
  const pool = memberPool(agents, g.lead);
  const isIn = (id: string) => g.members.some((m) => m.id === id);
  const toggle = (id: string, on: boolean) =>
    setG({ ...g, deputy: !on && g.deputy === id ? undefined : g.deputy, members: on ? [...g.members.filter((m) => m.id !== id), { id, role: "组员" }] : g.members.filter((m) => m.id !== id) });
  const move = (i: number, d: number) => {
    const list = [...g.members];
    const j = i + d;
    if (j < 0 || j >= list.length) return;
    [list[i], list[j]] = [list[j], list[i]];
    setG({ ...g, members: list });
  };
  const deps = deputyChoices(agents, g.lead);
  const nameOf = (id: string) => (id === "claude" ? "Claude" : (agents.find((a) => a.id === id)?.name ?? id));
  const save = async () => {
    setErr("");
    try {
      if (builtin) await mao.setDefaultMemberOrder(g.members.map((m) => m.id));
      else await mao.saveGroupPreset({ ...g, members: g.members.filter((m) => m.id !== g.lead) });
      onClose();
    } catch (e) {
      setErr(cleanError(e));
    }
  };
  return (
    <div className="card wgcard editing gp-editor">
      <div className="wg-head">
        <b>{builtin ? "默认工作组：成员顺序" : group.id ? "编辑预设" : "新建预设"}</b>
      </div>
      {!builtin && (
        <>
          <label className="field">
            <span>名字</span>
            <input value={g.name} onChange={(e) => setG({ ...g, name: e.target.value })} placeholder="例如：Gemini 带队" autoFocus />
          </label>
          <label className="field">
            <span>组长</span>
            <select value={g.lead} onChange={(e) => setG({ ...g, lead: e.target.value, deputy: g.deputy === e.target.value ? undefined : g.deputy, members: g.members.filter((m) => m.id !== e.target.value) })}>
              {leads.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>副组长</span>
            <select
              value={g.deputy ?? ""}
              onChange={(e) => {
                const d = e.target.value || undefined;
                setG({ ...g, deputy: d, members: d && !isIn(d) ? [...g.members, { id: d, role: "组员" }] : g.members });
              }}
            >
              <option value="">不设副组长</option>
              {deps.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name}
                </option>
              ))}
            </select>
          </label>
          <div className="field">
            <span>成员</span>
            <div className="gp-pool">
              {pool.map((a) => (
                <label key={a.id} className="check">
                  <input type="checkbox" checked={isIn(a.id)} disabled={a.id === g.deputy} onChange={(e) => toggle(a.id, e.target.checked)} /> {a.name}
                </label>
              ))}
              {!pool.length && <span className="muted small">没有其他启用的智能体</span>}
            </div>
          </div>
        </>
      )}
      <div className="field">
        <span>
          成员顺序
          <Help>成员在右侧面板和输入框下方的显示顺序。</Help>
        </span>
        <div className="gp-order">
          {g.members.map((m, i) => (
            <div key={m.id} className="gp-ord-row">
              <Avatar who={m.id} size={20} /><span className="wg-name" title={nameOf(m.id)}>{nameOf(m.id)}</span>{m.id === g.deputy && <span className="tag deputy role r-deputy">副组长</span>}
              <span className="grow" />
              <button className="btn small icon" disabled={i === 0} onClick={() => move(i, -1)} aria-label="上移">
                ↑
              </button>
              <button className="btn small icon" disabled={i === g.members.length - 1} onClick={() => move(i, 1)} aria-label="下移">
                ↓
              </button>
            </div>
          ))}
        </div>
      </div>
      <div className="row wg-actions">
        <button className="btn small primary" onClick={save}>
          保存
        </button>
        <button className="btn small" onClick={onClose}>
          取消
        </button>
      </div>
      {err && <div className="small bad-text">{err}</div>}
    </div>
  );
}

/** 规则: rules every agent must follow (lead, deputy, members), whatever program runs it. */
function HardRulesSection({ s, onSave }: { s: Settings; onSave: (h: NonNullable<Settings["hardRules"]>) => void }) {
  const h = s.hardRules ?? {};
  const custom = h.custom ?? [];
  const [draft, setDraft] = useState("");
  const [edit, setEdit] = useState<{ i: number; v: string } | null>(null);
  const save = (p: Partial<NonNullable<Settings["hardRules"]>>) => onSave({ ...h, ...p });
  return (
    <section className="s-half s-rules">
      <h3>
        规则
        <Help wide>
          <p>所有智能体（组长、副组长、组员，不管用哪个程序）都必须遵守，优先于其他任何说明。发给智能体的是英文版，对你说话仍然用中文。</p>
          <p>「禁止署名」除了写进提示词，还会在技术上拦住：Claude Code 自带的 Co-Authored-By / “Generated with” 署名关闭；智能体运行的 git 提交会经过应用的提交钩子，去掉 AI 署名行。你仓库自己的钩子照常运行，不改任何仓库或全局 git 配置。确实需要署名时，在对话里明确说，并临时关掉这一条。</p>
        </Help>
      </h3>
      <label className="check">
        <input type="checkbox" checked={h.noCoAuthor !== false} onChange={(e) => save({ noCoAuthor: e.target.checked })} /> {NO_COAUTHOR_LABEL}
      </label>
      <div className="rules-list">
        {custom.map((r, i) =>
          edit?.i === i ? (
            <div key={i} className="row rule-row">
              <textarea value={edit.v} onChange={(e) => setEdit({ i, v: e.target.value })} rows={2} autoFocus />
              <button className="btn small primary" disabled={!edit.v.trim()} onClick={() => (save({ custom: custom.map((x, k) => (k === i ? edit.v.trim() : x)) }), setEdit(null))}>
                保存
              </button>
              <button className="btn small" onClick={() => setEdit(null)}>
                取消
              </button>
            </div>
          ) : (
            <div key={i} className="row rule-row">
              <span className="rule-text">{i + 1}. {r}</span>
              <button className="btn small" onClick={() => setEdit({ i, v: r })}>
                编辑
              </button>
              <button className="btn small" onClick={() => confirm("删除这条规则？") && save({ custom: custom.filter((_, k) => k !== i) })}>
                删除
              </button>
            </div>
          ),
        )}
        <div className="row rule-row">
          <textarea value={draft} onChange={(e) => setDraft(e.target.value)} rows={2} placeholder="自己加一条规则（中文英文都行），例如：不要修改 migrations 目录里的文件" />
          <button className="btn small primary" disabled={!draft.trim()} onClick={() => (save({ custom: [...custom, draft.trim()] }), setDraft(""))}>
            添加
          </button>
        </div>
      </div>
    </section>
  );
}

function DshCommandsSection({ on, onChange }: { on: boolean; onChange: (v: boolean) => void }) {
  return (
    <section className="s-half s-dsh">
      <h3>
        DeepSeek 执行命令
        <Help wide>
          <p>DeepSeek 在临时副本里工作。Windows 上由 dsh 沙箱限制命令的写入范围。应用会逐条检查它报告的命令。</p>
          <ul>
            <li>✓ 允许：构建、测试、读取文件、git status/diff/log、npm/npx/node 等工作目录里的常规命令。</li>
            <li>⛔ 拦截（立刻终止，这次委派算失败）：改注册表 / 服务 / 计划任务 / 权限 / 环境变量，关机重启，格式化磁盘，下载后直接执行，读取凭据文件，git push / 发布，递归删除工作目录以外或整个工作目录。</li>
            <li>❓ 需复查：联网下载、安装全局工具、启动外部程序、涉及工作目录以外的路径、改写 git 历史。命令记录会交给 Claude 审查。</li>
          </ul>
        </Help>
      </h3>
      <label className="check">
        <input type="checkbox" checked={on} onChange={(e) => onChange(e.target.checked)} /> 允许 DeepSeek 执行命令（受 Claude 监管）
      </label>
    </section>
  );
}

function UpdateRow({ status: s }: { status: UpdateStatus | null }) {
  const [ipcError, setIpcError] = useState("");
  if (!s) return null;
  const check = async () => {
    setIpcError("");
    try {
      await mao.checkUpdate();
    } catch (error) {
      setIpcError(cleanError(error));
    }
  };
  const checking = s.state === "checking";
  const downloading = s.state === "downloading";
  const text: Record<UpdateStatus["state"], string> = {
    idle: "可以检查是否有新版本",
    checking: "正在检查最新版本…",
    latest: "已是最新版本",
    available: "v" + s.version + " 需手动安装",
    downloading: "正在下载 v" + s.version + (s.percent != null && s.percent >= 0 ? " · " + s.percent + "%" : ""),
    ready: "v" + s.version + " 已下载，重启即可安装",
    error: "更新未完成",
  };
  const error = ipcError || s.error || s.reason;
  const checked = s.checkedAt && new Date(s.checkedAt);
  return (
    <div className="update-row">
      <div className="update-state" role="status">
        <b>{text[s.state]}</b>
        {downloading && <progress aria-label="更新下载进度" max={100} value={s.percent != null && s.percent >= 0 ? s.percent : undefined} />}
        {error && (
          <span className="bad-text">
            {s.state === "ready" ? "未能获取最新版本，仍保留已下载的安装包。" : ""}
            {error}
          </span>
        )}
        {s.state === "available" && <span>请下载 dmg，退出工作室后把应用拖到「应用程序」替换旧版。</span>}
        {!!checked && <time dateTime={checked.toISOString()}>上次检查 {checked.toLocaleString("zh-CN", { hour12: false })}</time>}
      </div>
      <div className="update-actions">
        <button className="btn check-update" disabled={checking || downloading} onClick={check}>
          {checking ? "正在检查…" : "检查更新"}
        </button>
        {(s.state === "available" || s.state === "ready") && (
          <button className="btn primary" onClick={() => mao.installUpdate(s.state, s.version)}>
            {s.state === "ready" ? "立即重启并更新" : "前往下载"}
          </button>
        )}
      </div>
    </div>
  );
}

const blankAgent = (): AgentDef => ({
  id: "",
  name: "",
  type: "openai",
  color: "#c08cff",
  role: "",
  canEdit: false,
  canRun: false,
  enabled: true,
  cli: { exe: "", args: "", input: "stdin", output: "text", answerField: "", healthCmd: "", loginCmd: "" },
  openai: { baseUrl: "", model: "" },
});

// ------------------------------------------------------------------ add / edit agent
export function AgentEditor({ initial, onClose }: { initial: AgentDef | null; onClose: () => void }) {
  const [d, setD] = useState<AgentDef>(() => {
    const base = blankAgent();
    if (!initial) return base;
    return { ...base, ...initial, cli: { ...base.cli!, ...(initial.cli ?? {}) }, openai: { ...base.openai!, ...(initial.openai ?? {}) } };
  });
  const [avatar, setAvatar] = useState<string | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [clearKey, setClearKey] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [test, setTest] = useState<AgentTestResult | "running" | null>(null);
  const [saving, setSaving] = useState(false);
  const builtin = !!initial?.builtin;
  const set = (p: Partial<AgentDef>) => setD((x) => ({ ...x, ...p }));
  const setCli = (p: Partial<NonNullable<AgentDef["cli"]>>) => setD((x) => ({ ...x, cli: { ...x.cli!, ...p } }));
  const setApi = (p: Partial<NonNullable<AgentDef["openai"]>>) => setD((x) => ({ ...x, openai: { ...x.openai!, ...p } }));
  const keyArg = () => (clearKey ? null : apiKey ? apiKey : undefined);

  // 服务商目录：选一个就填好地址、名称、颜色和推荐模型，只需再粘贴 API Key
  const [prov, setProv] = useState<ProviderPreset | undefined>(() => providerFor(initial?.openai?.baseUrl));
  const choosePreset = (p: ProviderPreset | undefined) => {
    setD((x) => {
      const prevLabel = prov?.label;
      const name = !x.name.trim() || x.name === prevLabel ? (p?.label ?? "") : x.name;
      const role = x.role.trim() ? x.role : p ? `通过 API 接入的${p.label}模型：适合写代码片段、文档、方案和第二意见评审；看不到项目文件，由 Claude 落地。` : "";
      return { ...x, type: "openai", name, role, color: p?.color ?? x.color, openai: { ...x.openai!, baseUrl: p?.baseUrl ?? "", model: p?.model ?? "" } };
    });
    setProv(p);
    setFound(null);
  };

  // 自动检测模型：地址 / Key 停止输入 0.8 秒后 GET {baseUrl}/models；失败时仍可手动填写
  const [found, setFound] = useState<{ models: string[]; error?: string } | "loading" | null>(null);
  const probeSeq = useRef(0);
  const probe = async () => {
    const base = d.openai?.baseUrl.trim() ?? "";
    if (d.type !== "openai" || builtin || !/^https?:\/\/\S+/i.test(base)) return setFound(null);
    const seq = ++probeSeq.current;
    setFound("loading");
    try {
      const r = await mao.probeModels(base, keyArg(), initial?.id || undefined);
      if (seq !== probeSeq.current) return;
      setFound(r);
      const pick = pickModel(providerFor(base), r.models);
      if (pick) setD((x) => (x.openai?.model.trim() ? x : { ...x, openai: { ...x.openai!, model: pick } }));
    } catch (e) {
      if (seq === probeSeq.current) setFound({ models: [], error: cleanError(e) });
    }
  };
  useEffect(() => {
    // 选了需要 Key 的服务商但还没填 Key：先不检测，免得一上来就报 401
    if (prov && !prov.noKey && !apiKey.trim() && !(initial?.openai?.hasKey && !clearKey)) return setFound(null);
    const t = setTimeout(probe, 800);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [d.type, d.openai?.baseUrl, apiKey, clearKey]);
  const detected = found && found !== "loading" ? found.models : [];
  // 接口没有 /models 时退回服务商目录里的备选
  const foundModels = detected.length ? detected : found && found !== "loading" ? (prov?.models ?? []) : [];
  const preview = avatar ?? (initial ? who(initial.id).avatar : undefined);

  // the picked image (full size) goes into the crop step; re-cropping starts from it again when there is one
  const [orig, setOrig] = useState<string | null>(null);
  const [cropSrc, setCropSrc] = useState<string | null>(null);
  const pickAvatar = async () => {
    const src = await mao.pickImage();
    if (!src) return;
    setOrig(src);
    setCropSrc(src);
  };
  const recrop = async () => {
    if (orig) return setCropSrc(orig);
    if (!preview) return pickAvatar();
    try {
      setCropSrc(await toPngDataUrl(preview));
    } catch (e) {
      setErr(cleanError(e));
    }
  };
  const runTest = async () => {
    setTest("running");
    try {
      setTest(await mao.testAgent(d, keyArg() ?? undefined));
    } catch (e) {
      setTest({ ok: false, text: "", error: cleanError(e), durationSec: 0 });
    }
  };
  const save = async () => {
    setErr(null);
    setSaving(true);
    try {
      const saved = await mao.saveAgent(d, builtin ? undefined : keyArg());
      if (avatar) await mao.setAgentAvatar(saved.id, avatar);
      onClose();
    } catch (e) {
      setErr(cleanError(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-bg" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal wide" role="dialog" aria-label="智能体">
        <h3>{initial ? `编辑智能体「${initial.name}」` : "添加智能体"}</h3>
        <div className="ae-grid">
          <div className="ae-avatar">
            <div className="ae-circle clickable" style={{ borderColor: d.color }} onClick={recrop} title={preview ? "点击重新裁剪" : "选择头像"}>
              {preview ? <img src={preview} alt="" /> : <span style={{ background: d.color }}>{(d.name || "?").slice(0, 1).toUpperCase()}</span>}
            </div>
            <button className="btn small" onClick={pickAvatar}>
              选择头像…
            </button>
            <label className="field inline">
              <span>颜色</span>
              <input type="color" value={d.color} onChange={(e) => set({ color: e.target.value })} />
            </label>
          </div>
          <div className="ae-main">
            <label className="field">
              <span>名称</span>
              <input value={d.name} onChange={(e) => set({ name: e.target.value })} placeholder="例如：本地大肥鱼" />
            </label>
            <label className="field">
              <span>擅长 / 角色说明（组长会根据这段话决定派什么活给它）</span>
              <textarea rows={3} value={d.role} onChange={(e) => set({ role: e.target.value })} placeholder="例如：免费的本地模型，适合写文档、注释、简单函数和第二意见评审；速度较慢" />
            </label>
            <label className="check">
              <input type="checkbox" checked={d.enabled} onChange={(e) => set({ enabled: e.target.checked })} /> 启用（停用后组长不会派活给它）
            </label>
          </div>
        </div>

        {builtin ? (
          <div className="muted small">内置智能体：接入方式固定，只能改名称、头像、颜色、说明和启用。</div>
        ) : (
          <>
            <div className="seg">
              <span>接入方式</span>
              <button className={d.type === "openai" ? "on" : ""} onClick={() => set({ type: "openai" })}>
                OpenAI 兼容接口
              </button>
              <button className={d.type === "cli" ? "on" : ""} onClick={() => set({ type: "cli" })}>
                命令行程序
              </button>
            </div>
            {d.type === "openai" ? (
              <div className="ae-fields">
                {!initial && (
                  <div className="provider-picker">
                    <div className="muted small">选择服务商（自动填好接口地址和推荐模型，你只需要粘贴 API Key）：</div>
                    {PROVIDER_GROUPS.map((g) => (
                      <div key={g.group} className="provider-row">
                        <span className="provider-group">{g.label}</span>
                        {PROVIDERS.filter((p) => p.group === g.group).map((p) => (
                          <button key={p.key} className={"provider-chip" + (prov?.key === p.key ? " on" : "")} title={p.note ?? p.baseUrl} onClick={() => choosePreset(p)}>
                            <i style={{ background: p.color }} />
                            {p.label}
                          </button>
                        ))}
                        {g.group === "local" && (
                          <button className={"provider-chip" + (!prov && d.openai!.baseUrl === "" ? "" : !prov ? " on" : "")} onClick={() => choosePreset(undefined)}>
                            自定义…
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
                {prov && (
                  <div className="provider-tip muted small">
                    {prov.label}
                    {prov.note ? `：${prov.note}` : ""}
                    {prov.keyUrl && (
                      <>
                        {" · "}
                        <a href="#" onClick={(e) => (e.preventDefault(), mao.openExternal(prov.keyUrl!))}>
                          获取 API Key ↗
                        </a>
                      </>
                    )}
                  </div>
                )}
                <label className="field">
                  <span>接口地址 Base URL（填到版本号为止，不含 /chat/completions；如 …/v1、智谱 …/api/paas/v4）</span>
                  <input
                    value={d.openai!.baseUrl}
                    onChange={(e) => {
                      setApi({ baseUrl: e.target.value });
                      setProv(providerFor(e.target.value));
                    }}
                    placeholder="http://127.0.0.1:18141/v1"
                  />
                </label>
                <label className="field">
                  <span>模型名（填好地址和 Key 后自动检测，也可以直接输入）</span>
                  <div className="row">
                    <input
                      value={d.openai!.model}
                      onChange={(e) => setApi({ model: e.target.value })}
                      placeholder={foundModels.length ? "点击或输入以从检测到的模型中选择" : "deepseek-v4.1-flash"}
                      list="ae-found-models"
                      style={{ flex: 1 }}
                    />
                    {foundModels.length > 0 && (
                      <select value={foundModels.includes(d.openai!.model) ? d.openai!.model : ""} onChange={(e) => e.target.value && setApi({ model: e.target.value })}>
                        <option value="">选择模型（{foundModels.length}）</option>
                        {foundModels.map((m) => (
                          <option key={m} value={m}>
                            {m}
                          </option>
                        ))}
                      </select>
                    )}
                    <button className="btn small" onClick={probe} disabled={found === "loading" || !d.openai!.baseUrl.trim()}>
                      {found === "loading" ? "检测中…" : "检测模型"}
                    </button>
                  </div>
                  <datalist id="ae-found-models">
                    {foundModels.map((m) => (
                      <option key={m} value={m} />
                    ))}
                  </datalist>
                  {found && found !== "loading" && (
                    <span className="muted small">
                      {found.models.length
                        ? `检测到 ${found.models.length} 个可用模型`
                        : `没检测到模型列表${found.error ? "：" + found.error : ""}。${foundModels.length ? "下拉里是常用模型，" : ""}可以直接填写模型名。`}
                    </span>
                  )}
                </label>
                <label className="field">
                  <span>API Key（可留空；用系统加密保存，不会明文存盘或写日志）</span>
                  <input type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder={initial?.openai?.hasKey ? "已保存（留空则不变）" : prov?.noKey ? "本地服务不需要" : prov ? `粘贴 ${prov.label} 的 API Key` : "本地模型一般不需要"} />
                </label>
                {initial?.openai?.hasKey && (
                  <label className="check">
                    <input type="checkbox" checked={clearKey} onChange={(e) => setClearKey(e.target.checked)} /> 删除已保存的 Key
                  </label>
                )}
                <div className="muted small">API 类智能体只能返回文字/代码：它看不到项目文件，也不能改文件或运行命令，由 Claude 把结果落地并验证。</div>
              </div>
            ) : (
              <div className="ae-fields">
                <label className="field">
                  <span>可执行文件</span>
                  <div className="row">
                    <input value={d.cli!.exe} onChange={(e) => setCli({ exe: e.target.value })} placeholder="C:\path\to\agent.exe" style={{ flex: 1 }} />
                    <button
                      className="btn small"
                      onClick={async () => {
                        const p = await mao.pickExecutable();
                        if (p) setCli({ exe: p });
                      }}
                    >
                      浏览…
                    </button>
                  </div>
                </label>
                <label className="field">
                  <span>参数模板（可用 {"{task}"} {"{cwd}"} {"{model}"} {"{effort}"}；含空格的参数用双引号）</span>
                  <input value={d.cli!.args} onChange={(e) => setCli({ args: e.target.value })} placeholder='例如：run --json -m {model} --dir "{cwd}" -' />
                </label>
                <label className="field">
                  <span>默认模型（填进 {"{model}"}；留空时连同前面的 -m 一起省略，用它自己的默认）</span>
                  <input value={d.defaultModel ?? ""} onChange={(e) => set({ defaultModel: e.target.value })} placeholder="例如：gemini-3-flash-preview" />
                </label>
                <div className="row wrap">
                  <label className="field inline">
                    <span>任务传入</span>
                    <select value={d.cli!.input} onChange={(e) => setCli({ input: e.target.value as "stdin" | "arg" | "stream-json" })}>
                      <option value="stdin">标准输入（推荐）</option>
                      <option value="arg">命令行参数</option>
                      <option value="stream-json">标准输入（stream-json 消息，Antigravity）</option>
                    </select>
                  </label>
                  <label className="field inline">
                    <span>输出格式</span>
                    <select value={d.cli!.output} onChange={(e) => setCli({ output: e.target.value as "text" | "jsonl" })}>
                      <option value="text">纯文本（全部输出就是回答）</option>
                      <option value="jsonl">JSONL 事件流</option>
                    </select>
                  </label>
                  {d.cli!.output === "jsonl" && (
                    <label className="field inline">
                      <span>回答字段</span>
                      <input value={d.cli!.answerField ?? ""} onChange={(e) => setCli({ answerField: e.target.value })} placeholder="例如 item.text" />
                    </label>
                  )}
                </div>
                <div className="row wrap">
                  <label className="check">
                    <input type="checkbox" checked={d.canEdit} onChange={(e) => set({ canEdit: e.target.checked })} /> 能改文件
                  </label>
                  <label className="check">
                    <input type="checkbox" checked={d.canRun} onChange={(e) => set({ canRun: e.target.checked })} /> 能运行命令
                  </label>
                </div>
                <label className="field">
                  <span>健康 / 登录检查命令（可选，退出码 0 = 正常）</span>
                  <input value={d.cli!.healthCmd ?? ""} onChange={(e) => setCli({ healthCmd: e.target.value })} placeholder="例如：C:\path\agent.exe auth status" />
                </label>
                <label className="field">
                  <span>登录命令（可选，检查不通过时自动运行，和 ChatGPT（Codex）的自动登录一样）</span>
                  <input value={d.cli!.loginCmd ?? ""} onChange={(e) => setCli({ loginCmd: e.target.value })} placeholder="例如：C:\path\agent.exe login" />
                </label>
              </div>
            )}
          </>
        )}

        {test && (
          <div className={"test-result " + (test === "running" ? "" : test.ok ? "ok" : "bad")}>
            {test === "running" ? (
              "测试中…（发送一句很短的话，等它回复）"
            ) : (
              <>
                <b>{test.ok ? "✓ 连接正常" : "✗ 测试失败"}</b> · {test.durationSec}s
                {test.error && <div>{test.error}</div>}
                {test.text && <pre>{test.text.slice(0, 600)}</pre>}
              </>
            )}
          </div>
        )}
        {err && <div className="modal-err">⚠ {err}</div>}
        <div className="modal-actions">
          {!builtin && (
            <button className="btn" onClick={runTest} disabled={test === "running"} style={{ marginRight: "auto" }}>
              测试连接
            </button>
          )}
          <button className="btn" onClick={onClose}>
            取消
          </button>
          <button className="btn primary" onClick={save} disabled={saving || !d.name.trim()}>
            {saving ? "保存中…" : "保存"}
          </button>
        </div>
      </div>
      {cropSrc && (
        <AvatarCrop
          src={cropSrc}
          color={d.color}
          onCancel={() => setCropSrc(null)}
          onDone={(png) => {
            setAvatar(png);
            setCropSrc(null);
          }}
        />
      )}
    </div>
  );
}


// ------------------------------------------------------------------ 各智能体默认模型
const CLAUDE_MODEL_LIST = ["opus", "sonnet", "fable", "haiku"];

/** A model choice: 默认 / known models / 自定义 (free text). */
function ModelPicker(props: { value: string; options: { value: string; label?: string }[]; onChange: (v: string) => void; allowDefault?: boolean; disabled?: boolean; title?: string }) {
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
        {allowDefault && <option value="">默认（由该智能体决定）</option>}
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label ?? o.value}
          </option>
        ))}
        <option value="__custom">自定义…</option>
      </select>
      {custom && !props.disabled && (
        <input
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

function AgentModelsSection(props: { s: Settings; saveSettings: (p: Partial<Settings>) => Promise<void>; agents: AgentDef[]; codexModels: CodexModel[] }) {
  const { s, agents, codexModels } = props;
  const [lists, setLists] = useState<Record<string, AgentModelList>>({});
  const [msg, setMsg] = useState<{ id: string; ok: boolean; text: string } | null>(null);
  const others = agents.filter((a) => a.builtin !== "codex");
  useEffect(() => {
    let current = true;
    for (const a of others) {
      mao.agentModels(a.id).catch(error => ({ models: [], error: cleanError(error) })).then(result => {
        if (current) setLists((old) => ({ ...old, [a.id]: result }));
      });
    }
    return () => { current = false; };
  }, [others.map((a) => a.id + (a.openai?.baseUrl ?? "")).join("|")]);

  const done = (id: string, p: Promise<unknown>) =>
    p.then(
      () => setMsg({ id, ok: true, text: "已保存，使用默认值的对话从下一轮生效" }),
      (e) => setMsg({ id, ok: false, text: cleanError(e) }),
    );
  const error = (id: string) => msg?.id === id && !msg.ok ? <span className="small bad-text" role="alert">{msg.text}</span> : null;

  return (
    <section className="s-half s-models">
      <div className="sec-head">
        <h3>
          各智能体默认模型
          <Help>强度沿用各工具的名称，悬停可查看参数。选「默认」时由工具决定。对话中点智能体的「默认」，模型和强度就会跟随这里的设置。自定义接口未提供档位时显示通用参数，实际支持情况由接口决定。</Help>
        </h3>
        <span className="small ok-text" role="status">{msg?.ok && msg.text}</span>
      </div>
      <div className="amodels">
        <div className="amodel-head" aria-hidden="true"><span>智能体</span><span>模型</span><span>思考强度</span></div>
        <div className="amodel">
          <Avatar who="claude" size={30} />
          <b>Claude</b>
          <ModelPicker
            value={s.claudeModel}
            options={CLAUDE_MODEL_LIST.map((m) => ({ value: m, label: m[0].toUpperCase() + m.slice(1) }))}
            onChange={(v) => done("claude", props.saveSettings({ claudeModel: v, ...(s.claudeEffort === "xhigh" && !claudeEfforts(v).includes("xhigh") ? { claudeEffort: "" } : {}) }))}
          />
          <EffortPicker id="claude" value={s.claudeEffort} options={claudeEfforts(s.claudeModel)} onChange={(v) => done("claude", props.saveSettings({ claudeEffort: v }))} />
          {error("claude")}
        </div>
        <div className="amodel">
          <Avatar who="codex" size={30} />
          <b>ChatGPT</b>
          <ModelPicker
            value={s.codexModel}
            options={codexModels.map((m) => ({ value: m.slug, label: m.name }))}
            onChange={(v) => done("codex", props.saveSettings({ codexModel: v, codexEffort: "" }))}
          />
          <EffortPicker id="codex" value={s.codexEffort} options={codexEfforts(s.codexModel, codexModels)} onChange={(v) => done("codex", props.saveSettings({ codexEffort: v }))} />
          {error("codex")}
        </div>
        {others.map((a) => {
          const l = lists[a.id];
          const isApi = a.type === "openai";
          const { modelOk, effortOk, model, effort } = modelChoice(a.id, undefined, s, a);
          const opts = [...new Set([...(l?.models ?? []), ...(isApi && model ? [model] : [])])].map((m) => ({ value: m }));
          return (
            <div key={a.id} className={"amodel" + (a.enabled ? "" : " off")}>
              <Avatar who={a.id} size={30} />
              <b title={a.name}>{a.name}</b>
              <ModelPicker
                value={model}
                options={opts}
                allowDefault={!isApi}
                disabled={!modelOk}
                title={modelOk ? undefined : "这个智能体的参数模板里没有 {model}，无法切换模型（在「编辑」里把模型名换成 {model}）"}
                onChange={(v) => {
                  const levels = catalogEfforts(a.id, v, null, l);
                  done(a.id, mao.setAgentDefaults(a.id, v, effort && levels && !levels.includes(effort) ? "" : null));
                }}
              />
              <EffortPicker
                id={a.id}
                agent={a}
                value={effort}
                options={agentEfforts(a, model, l)}
                disabled={!effortOk}
                onChange={(v) => done(a.id, mao.setAgentDefaults(a.id, null, v))}
              />
              {error(a.id) ??
                (l?.error ? (
                  <span className="muted small" title={l.error}>
                    读取模型列表失败，可自定义
                  </span>
                ) : null)}
            </div>
          );
        })}
      </div>
    </section>
  );
}

// ------------------------------------------------------------------ settings page
const settingsPages = [
  ["agents", "智能体"],
  ["groups", "工作组"],
  ["models", "模型与调度"],
  ["appearance", "外观与窗口"],
  ["rules", "权限与规则"],
  ["data", "数据与日志"],
  ["about", "关于与更新"],
] as const;
type SettingsPageId = (typeof settingsPages)[number][0];

export function SettingsPage({
  agents,
  quota,
  presets,
  focus,
  onClose,
}: {
  agents: AgentDef[];
  quota: Quota;
  presets: GroupPresets | null;
  focus?: "groups";
  onClose: () => void;
}) {
  const [page, setPage] = useState<SettingsPageId>(focus ?? "agents");
  const [visited, setVisited] = useState<SettingsPageId[]>([page]);
  const body = useRef<HTMLDivElement>(null);
  const open = (next: SettingsPageId) => {
    setPage(next);
    setVisited((previous) => (previous.includes(next) ? previous : [...previous, next]));
    body.current?.scrollTo(0, 0);
  };
  const needsModels = visited.includes("models");

  // Esc closes the settings page (unless a dialog inside it is open)
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !e.isComposing && !document.querySelector(".modal-bg")) onClose();
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  const [stored, setS] = useState<Settings | null>(null);
  const [pending, setPending] = useState<Partial<Settings>>({});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const s = stored && { ...stored, ...pending };
  const [saved, setSaved] = useState(false);
  const [info, setInfo] = useState<AppInfo | null>(null);
  const models = useCodexModels(needsModels);
  const [editing, setEditing] = useState<AgentDef | null | "new">(null);
  const [tests, setTests] = useState<Record<string, AgentTestResult | "running">>({});
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    mao.getSettings().then(setS);
    mao.appInfo().then(setInfo);
  }, []);

  // Scheduling edits are a draft. Auto-saved switches and model changes must
  // neither commit that draft early nor discard it with an older settings copy.
  const upd = (p: Partial<Settings>) => {
    setPending((old) => ({ ...old, ...p }));
    setSaved(false);
  };
  const saveNow = async (patch: Partial<Settings>) => {
    const next = await mao.saveSettings(patch);
    const keys = Object.keys(patch) as (keyof Settings)[];
    const savedFields = Object.fromEntries(keys.map((key) => [key, next[key]]));
    setS((old) => (old ? { ...old, ...savedFields } : next));
  };
  const saveSwitch = (patch: Partial<Settings>) => {
    setSaveError("");
    saveNow(patch).catch((e) => setSaveError(cleanError(e)));
  };
  const saveAll = async () => {
    if (!s || saving) return;
    setSaving(true);
    setSaveError("");
    try {
      await saveNow(pending);
      setPending((current) => (current === pending ? {} : current));
      setSaved(true);
    } catch (e) {
      setSaveError(cleanError(e));
    } finally {
      setSaving(false);
    }
  };

  const update = useUpdateStatus();
  const hasUpdate = update?.state === "ready" || update?.state === "available";
  const dirty = Object.keys(pending).length > 0;
  return (
    <div className="settings" role="dialog" aria-modal="true" aria-label="设置">
      <div className="settings-head">
        <button className="btn back" autoFocus onClick={onClose} title="返回（Esc）">
          <WorkspaceIcon name="back" /> 返回
        </button>
        <h2>设置</h2>
        {saveError && (
          <span role="alert" className="bad-text small">
            保存失败，{saveError}
          </span>
        )}
        {dirty && page !== "models" && (
          <button className="btn small save-pending" disabled={saving} onClick={saveAll}>
            保存调度设置
          </button>
        )}
      </div>
      <div className="settings-shell">
        <nav className="settings-nav" aria-label="设置分类">
          {settingsPages.map(([id, name]) => (
            <button key={id} data-page={id} aria-current={page === id ? "page" : undefined} onClick={() => open(id)}>
              <WorkspaceIcon name={id} size={18} />
              {name}
              {id === "about" && hasUpdate && <i className="nav-update" aria-label="有新版本" />}
              {id === "models" && dirty && <i className="nav-dirty" aria-label="有未保存的设置" />}
            </button>
          ))}
        </nav>
        <div className="settings-body" ref={body}>
          {/* Load a section once, then keep its drafts and installation progress alive. */}
          {visited.includes("agents") && (
            <div className="settings-page" hidden={page !== "agents"}>
              <section className="s-full">
                <div className="sec-head">
                  <h3>
                    智能体
                    <Help>组长之外的成员都在这里。新增的成员会自动出现在组长的团队名单里（按「擅长」说明分派），不需要改任何代码。</Help>
                  </h3>
                  <button className="btn primary small" onClick={() => setEditing("new")}>
                    ＋ 添加智能体
                  </button>
                </div>
                <AgentSetupSection />
                <Presets agents={agents} />

                <div className="agent-list">
                  {agents.map((a) => {
                    const t = tests[a.id];
                    return (
                      <div key={a.id} className={"agent-row" + (a.enabled ? "" : " off")} style={{ ["--ac" as any]: a.color }}>
                        <Avatar who={a.id} size={42} />
                        <div className="ar-main">
                          <div className="ar-top">
                            <b title={a.name}>{a.name}</b>
                            <span className="tag">{a.builtin ? "内置" : a.type === "openai" ? "OpenAI 兼容接口" : "命令行"}</span>
                            {!a.enabled && <span className="tag">已停用</span>}
                            {a.type === "openai" && <span className="tag">{a.openai?.model}</span>}
                          </div>
                          <div className="muted small ar-role">{a.role || "（没有填写擅长）"}</div>
                          {t && (
                            <div className={"small " + (t === "running" ? "muted" : t.ok ? "ok-text" : "bad-text")}>
                              {t === "running" ? "测试中…" : t.ok ? `✓ 连接正常（${t.durationSec}s）：${t.text.slice(0, 60)}` : `✗ ${t.error ?? "失败"}`}
                            </div>
                          )}
                        </div>
                        <div className="ar-actions">
                          {!a.builtin && (
                            <button
                              className="btn small"
                              onClick={async () => {
                                setTests((x) => ({ ...x, [a.id]: "running" }));
                                const r = await mao.testAgent(a).catch((e) => ({ ok: false, text: "", error: cleanError(e), durationSec: 0 }));
                                setTests((x) => ({ ...x, [a.id]: r }));
                              }}
                            >
                              测试
                            </button>
                          )}
                          <button className="btn small" onClick={() => setEditing(a)}>
                            编辑
                          </button>
                          {!a.builtin && (
                            <button
                              className="btn small danger"
                              onClick={async () => {
                                if (!confirm(`删除智能体「${a.name}」？（只删除这条配置和它保存的 Key，不影响任何项目文件）`)) return;
                                try {
                                  await mao.removeAgent(a.id);
                                } catch (e) {
                                  setErr(cleanError(e));
                                }
                              }}
                            >
                              删除
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
                {err && <div className="modal-err">⚠ {err}</div>}
                {s && (
                  <details className="adv-paths" id="agent-paths-details">
                    <summary>高级：手动指定程序路径</summary>
                    <AgentPathsSection s={s} saveSettings={saveNow} />
                  </details>
                )}
              </section>
            </div>
          )}
          {visited.includes("groups") && (
            <div className="settings-page" hidden={page !== "groups"}>
              <GroupPresetsSection agents={agents} presets={presets} />
            </div>
          )}
          {visited.includes("models") && (
            <div className="settings-page" hidden={page !== "models"}>
              {s && <AgentModelsSection s={s} saveSettings={saveNow} agents={agents} codexModels={models} />}

              <section className="s-half s-defaults">
                <h3>默认设置</h3>
                {s && (
                  <div className="form-grid">
                    <label className="field">
                      <span>协作策略（组长提供多位候选时）</span>
                      <select value={s.strategy ?? "balanced"} onChange={(e) => upd({ strategy: e.target.value as Settings["strategy"] })}>
                        <option value="balanced">均衡</option>
                        <option value="speed">速度优先</option>
                        <option value="economy">节省额度</option>
                      </select>
                    </label>
                    <label className="field">
                      <span>每轮并行成员上限（1–8）</span>
                      <input type="number" min={1} max={8} value={s.parallelTasks ?? 3} onChange={(e) => upd({ parallelTasks: Number(e.target.value) })} />
                    </label>
                    <label className="field">
                      <span>单次委派超时（秒）</span>
                      <input
                        type="number"
                        min={60}
                        max={3600}
                        value={s.delegateTimeoutSec}
                        onChange={(e) => upd({ delegateTimeoutSec: Number(e.target.value) })}
                      />
                    </label>
                    <label className="field">
                      <span>等待登录的时间（秒，默认 600 = 10 分钟）</span>
                      <input type="number" min={30} max={3600} value={s.loginWaitSec} onChange={(e) => upd({ loginWaitSec: Number(e.target.value) })} />
                    </label>
                    <label className="check">
                      <input type="checkbox" checked={s.smartSplit !== false} onChange={(e) => upd({ smartSplit: e.target.checked })} /> 按需拆分复杂任务
                      <Help>组长会优先拆分可独立验证、可并行的工作。小任务直接完成，相互依赖的修改尽量一起处理。保存后对所有对话的下一轮生效。</Help>
                    </label>
                  </div>
                )}
                <div className="row">
                  <button className="btn primary small" onClick={saveAll} disabled={saving || !s}>
                    保存设置
                  </button>
                  {saved && !Object.keys(pending).length && <span className="ok-text small">已保存，下一轮生效</span>}
                </div>
              </section>

              <section className="s-half s-quota">
                <h3>余额与用量</h3>
                <div className="quota-table">
                  <div>
                    <Avatar who="deepseek" size={22} /> DeepSeek <DeepseekBalance q={quota.deepseek} />
                    <button className="btn small" onClick={() => mao.refreshBalance()}>
                      刷新
                    </button>
                  </div>
                  {s && agents.some((x) => x.builtin === "gemini") && (
                    <label className="pop-check small" title="启动时、每隔一段时间、每次委派 Gemini 之后，用 Antigravity CLI 读取 Gemini 的用量和登录状态">
                      <input type="checkbox" checked={geminiBg(s)} onChange={(e) => saveSwitch({ geminiBackground: e.target.checked })} />
                      后台读取 Gemini 用量（组长分派任务时参考）
                      <Help wide>
                        Claude、ChatGPT、Gemini 的 5 小时 / 每周用量不再显示，只给组长分派任务时参考：优先派给剩余额度多的成员。Gemini 的用量要在后台运行
                        Antigravity CLI 才能读到，Windows 上默认关闭；关闭时组长不知道 Gemini 还剩多少，按其它信息分配。委派给 Gemini 干活不受影响。
                      </Help>
                    </label>
                  )}
                </div>
              </section>
            </div>
          )}
          {visited.includes("appearance") && (
            <div className="settings-page" hidden={page !== "appearance"}>
              {s && (
                <section className="s-half s-look">
                  <h3>
                    外观
                    <Help>
                      液态玻璃：圆润的半透明界面，Mac 上透出系统的毛玻璃材质，Windows 11 上用
                      Mica。经典：不透明的深色界面。切换后重新打开应用生效；系统开了「减少透明度」时自动变成不透明。
                    </Help>
                  </h3>
                  <div
                    className="appearance-options"
                    role="radiogroup"
                    aria-label="外观"
                    onKeyDown={(event) => {
                      if (!["ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown"].includes(event.key)) return;
                      event.preventDefault();
                      const other = event.currentTarget.querySelector<HTMLButtonElement>('[aria-checked="false"]');
                      other?.focus();
                      other?.click();
                    }}
                  >
                    {(
                      [
                        ["glass", "液态玻璃"],
                        ["classic", "经典"],
                      ] as const
                    ).map(([v, label]) => (
                      <button
                        key={v}
                        role="radio"
                        tabIndex={(s.appearance ?? "glass") === v ? 0 : -1}
                        aria-checked={(s.appearance ?? "glass") === v}
                        className={(s.appearance ?? "glass") === v ? "on" : ""}
                        onClick={() => saveSwitch({ appearance: v })}
                      >
                        <span className={"appearance-preview " + v} aria-hidden="true">
                          <i />
                          <i />
                          <i />
                        </span>
                        <span>{label}</span>
                      </button>
                    ))}
                  </div>
                  <span className="small muted">重新打开应用后，所选外观生效。</span>
                  <h3>
                    窗口
                    <Help wide>
                      <p>不睡眠：有任务在跑时阻止系统自动睡眠（屏幕仍会按设置关闭），任务全部结束后恢复；合上笔记本盖子仍会睡眠。</p>
                      <p>
                        {IS_MAC
                          ? "隐藏到菜单栏：点红色关闭按钮只是隐藏窗口，任务继续跑，完成或需要你处理时弹出通知；按 ⌘Q 退出。"
                          : "最小化到托盘：点 × 只是隐藏到托盘，任务继续跑，完成或需要你处理时弹出通知；右键托盘图标 →「退出」或 Ctrl+Q 真正退出。"}
                      </p>
                    </Help>
                  </h3>
                  <label className="check">
                    <input type="checkbox" checked={s.keepAwake !== false} onChange={(e) => saveSwitch({ keepAwake: e.target.checked })} />{" "}
                    运行任务时不让电脑自动睡眠
                  </label>
                  <label className="check">
                    <input type="checkbox" checked={s.minimizeToTray !== false} onChange={(e) => saveSwitch({ minimizeToTray: e.target.checked })} />{" "}
                    {IS_MAC ? "关闭窗口时隐藏到菜单栏（任务继续运行）" : "关闭窗口时最小化到托盘"}
                  </label>
                </section>
              )}
            </div>
          )}
          {visited.includes("rules") && (
            <div className="settings-page" hidden={page !== "rules"}>
              {s && <HardRulesSection s={s} onSave={(h) => saveSwitch({ hardRules: h })} />}
              {s && <DshCommandsSection on={s.dshCommands !== false} onChange={(v) => saveSwitch({ dshCommands: v })} />}
            </div>
          )}
          {visited.includes("data") && (
            <div className="settings-page" hidden={page !== "data"}>
              <section className="s-half s-data">
                <h3>数据与日志</h3>
                {info && (
                  <div className="paths">
                    {[
                      ["用户数据（项目、看板、智能体、设置）", info.dataDir],
                      ["对话记录（每次运行的完整日志）", info.runsDir],
                      [info.packaged ? "程序文件" : "源码目录（开发版）", info.resDir],
                    ].map(([label, p]) => (
                      <div key={label} className="path-row">
                        <span className="muted small">{label}</span>
                        <code title={p}>{p}</code>
                        <button className="btn small" onClick={() => mao.openPath(p)}>
                          打开
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>
          )}
          {visited.includes("about") && (
            <div className="settings-page" hidden={page !== "about"}>
              <section className="s-about">
                <div className="about-brand">
                  <img src={BUILTIN_AVATARS.claude} alt="" width={54} height={54} />
                  <div>
                    <h3>Claude 的工作室</h3>
                    {info && (
                      <span className="muted">
                        当前版本 v{info.version} · {info.packaged ? "安装版" : "开发版"} · Electron {info.electron}
                      </span>
                    )}
                  </div>
                </div>
                <UpdateRow status={update} />
                <p className="muted small">
                  安装版在启动时和之后每 4 小时检查更新。即使已有待安装的版本，也可以再次检查，直接下载最新版本。更新会保留项目、对话和设置。
                </p>
              </section>
            </div>
          )}
        </div>
      </div>
      {editing && <AgentEditor initial={editing === "new" ? null : editing} onClose={() => setEditing(null)} />}
    </div>
  );
}
