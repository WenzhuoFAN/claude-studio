import { useEffect, useId, useRef, useState } from "react";
import type { AgentDef, AgentTestResult, MaoApi } from "../../shared/types";
import { PROVIDERS, PROVIDER_GROUPS, pickModel, providerFor, sameEndpoint, type ProviderPreset } from "../../shared/providers";
import { API_BUILTINS } from "../../shared/apiBuiltins";
import { Help } from "./Help";
import { who } from "./derive";
import { cleanError } from "./display";
import { defaultAgentLogo, providerLogo } from "./AgentLogo";
import { AvatarCrop } from "./AvatarCrop";
import dafeiyuAvatar from "./assets/avatars/dafeiyu.png";

const mao = window.mao;

/** Bundled image URL → PNG data URL (what setAgentAvatar expects). */
async function toPngDataUrl(url: string): Promise<string> {
  const blob = await (await fetch(url)).blob();
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error("读取头像失败"));
    r.readAsDataURL(blob);
  });
}

type Preset = Awaited<ReturnType<MaoApi["agentPresets"]>>[number];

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
  openai: { baseUrl: "", model: "", projectAccess: "run" },
});

// ------------------------------------------------------------------ add / edit agent
export function AgentEditor({ initial, initialAvatar, onSaveProfile, onClose, onSaved }: {
  initial: AgentDef | null;
  initialAvatar?: string;
  onSaveProfile?: (def: AgentDef, avatar?: string | null) => Promise<void>;
  onClose: () => void;
  onSaved: (id: string) => void;
}) {
  const modelId = useId();
  const editor = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const trigger = document.activeElement;
    editor.current?.focus({ preventScroll: true });
    return () => {
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, []);
  const [d, setD] = useState<AgentDef>(() => {
    const base = blankAgent();
    if (!initial) return base;
    return { ...base, ...initial, cli: { ...base.cli!, ...(initial.cli ?? {}) }, openai: { ...base.openai!, ...(initial.openai ?? {}) } };
  });
  const [avatar, setAvatar] = useState<string | null>(null);
  const [clearAvatar, setClearAvatar] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [clearKey, setClearKey] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [test, setTest] = useState<AgentTestResult | "running" | null>(null);
  // Invalidate an in-flight connection test if its inputs change.
  const testVersion = useRef(0);
  useEffect(() => {
    ++testVersion.current;
    setTest(null);
  }, [d.type, d.openai, d.cli, d.defaultModel, d.defaultEffort, apiKey, clearKey]);
  const [saving, setSaving] = useState(false);
  const [templates, setTemplates] = useState<Preset[]>([]);
  useEffect(() => {
    if (!initial) mao.agentPresets().then(setTemplates).catch(() => {});
  }, [initial]);
  const builtin = !!initial?.builtin || !!onSaveProfile;
  // Built-in API agents keep their transport but can edit its endpoint and credentials.
  const profileOnly = builtin && initial?.type !== "openai";
  const set = (p: Partial<AgentDef>) => setD((x) => ({ ...x, ...p }));
  const setCli = (p: Partial<NonNullable<AgentDef["cli"]>>) => setD((x) => ({ ...x, cli: { ...x.cli!, ...p } }));
  const setApi = (p: Partial<NonNullable<AgentDef["openai"]>>) => setD((x) => ({ ...x, openai: { ...x.openai!, ...p } }));
  const keyArg = () => (clearKey ? null : apiKey.trim() || undefined);
  const endpointChanged = initial?.openai?.hasKey && !sameEndpoint(initial.openai.baseUrl, d.openai?.baseUrl);
  const removeOnCli = d.type === "cli" && !!initial?.openai?.hasKey;
  const needsKeyDecision = d.type === "openai" && endpointChanged && keyArg() === undefined;
  const hasKey = !!apiKey.trim() || (initial?.openai?.hasKey && !endpointChanged && !clearKey);
  const blockProbe = needsKeyDecision || (builtin && d.type === "openai" && !hasKey);
  const autoRole = useRef("");
  const autoName = useRef("");
  const templateAvatar = useRef<string | null>(null);

  // 服务商目录：选一个就填好地址、名称、颜色和推荐模型，只需再粘贴 API Key
  const [prov, setProv] = useState<ProviderPreset | undefined>(() => providerFor(initial?.openai?.baseUrl));
  const extraAccount = !initial && prov && API_BUILTINS.find(b => b.providers.includes(prov.key));
  const choosePreset = (p: ProviderPreset | undefined) => {
    const previous = autoRole.current;
    const previousName = autoName.current;
    if (templateAvatar.current && avatar === templateAvatar.current) setAvatar(null);
    templateAvatar.current = null;
    autoName.current = p?.label ?? "";
    const nextRole = p ? `通过 API 接入的${p.label}模型，适合编程、测试、故障排查和代码审查。` : "";
    autoRole.current = nextRole;
    if (p?.baseUrl !== d.openai?.baseUrl) setApiKey("");
    setD((x) => {
      const name = !x.name.trim() || x.name === previousName ? (p?.label ?? "") : x.name;
      const role = x.role.trim() && x.role !== previous ? x.role : nextRole;
      return { ...x, brand: p?.key, logo: undefined, type: "openai", name, role, color: p?.color ?? x.color, openai: { ...x.openai!, baseUrl: p?.baseUrl ?? "", model: p?.model ?? "" } };
    });
    setProv(p);
    setFound(null);
  };
  const applyTemplate = async (p: Preset) => {
    if (!p.def) return setErr(p.note);
    const image = p.key === "dafeiyu" ? await toPngDataUrl(dafeiyuAvatar) : null;
    templateAvatar.current = image;
    autoName.current = p.def.name;
    autoRole.current = p.def.role;
    setD({ ...blankAgent(), ...p.def });
    setProv(providerFor(p.def.openai?.baseUrl));
    setApiKey("");
    setOrig(null);
    setAvatar(image);
  };

  // 自动检测模型：地址 / Key 停止输入 0.8 秒后 GET {baseUrl}/models；失败时仍可手动填写
  const [found, setFound] = useState<{ models: string[]; error?: string } | "loading" | null>(null);
  const probeSeq = useRef(0);
  const probe = async () => {
    const base = d.openai?.baseUrl.trim() ?? "";
    if (d.type !== "openai" || blockProbe || !/^https?:\/\/\S+/i.test(base)) return setFound(null);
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
    // Invalidate the previous response immediately, including during the debounce
    // interval or when a new service has no key yet.
    ++probeSeq.current;
    setFound(null);
    if (d.type !== "openai" || blockProbe) return;
    // 选了需要 Key 的服务商但还没填 Key：先不检测，免得一上来就报 401
    if (prov && !prov.noKey && !hasKey) return;
    const seq = probeSeq.current;
    const t = setTimeout(() => { if (seq === probeSeq.current) probe(); }, 800);
    return () => { clearTimeout(t); ++probeSeq.current; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [d.type, d.openai?.baseUrl, apiKey, clearKey]);
  const detected = found && found !== "loading" ? found.models : [];
  // 接口没有 /models 时退回服务商目录里的备选
  const foundModels = detected.length ? detected : found && found !== "loading" ? (prov?.models ?? []) : [];
  const preview = clearAvatar ? undefined : avatar ?? (onSaveProfile ? initialAvatar : initial ? who(initial.id).avatar : undefined);

  // the picked image (full size) goes into the crop step; re-cropping starts from it again when there is one
  const [orig, setOrig] = useState<string | null>(null);
  const [cropSrc, setCropSrc] = useState<string | null>(null);
  const pickAvatar = async () => {
    try {
      const src = await mao.pickImage();
      if (!src) return;
      setOrig(src);
      setCropSrc(src);
    } catch (e) { setErr(cleanError(e)); }
  };
  const chooseLogo = async () => {
    try {
      const src = await mao.pickImage("logo");
      if (!src) return;
      const image = new Image();
      image.src = src;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 96;
      const ctx = canvas.getContext("2d")!;
      const scale = 96 / Math.max(image.naturalWidth, image.naturalHeight);
      const w = image.naturalWidth * scale, h = image.naturalHeight * scale;
      ctx.drawImage(image, (96 - w) / 2, (96 - h) / 2, w, h);
      set({ logo: canvas.toDataURL("image/png") });
    } catch (e) { setErr(cleanError(e)); }
  };
  const currentLogo = defaultAgentLogo(d.id) ?? (d.logo || providerLogo(d.openai?.baseUrl, d.brand));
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
    const version = ++testVersion.current;
    setTest("running");
    try {
      const result = await mao.testAgent(d, d.type === "openai" ? keyArg() : undefined);
      if (version === testVersion.current) setTest(result);
    } catch (e) {
      if (version === testVersion.current) setTest({ ok: false, text: "", error: cleanError(e), durationSec: 0 });
    }
  };
  const save = async () => {
    setErr(null);
    if (removeOnCli && !confirm("改用命令行程序将删除此智能体已保存的 API Key。确认保存？")) return;
    setSaving(true);
    try {
      if (onSaveProfile) {
        await onSaveProfile(d, clearAvatar ? null : avatar ?? undefined);
        onSaved(d.id);
      } else {
        const saved = await mao.saveAgent(d, removeOnCli ? null : d.type === "openai" ? keyArg() : undefined);
        if (avatar) await mao.setAgentAvatar(saved.id, avatar);
        onSaved(saved.id);
      }
    } catch (e) {
      setErr(cleanError(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div ref={editor} tabIndex={-1} className="agent-editor" onKeyDown={e => {
      if (e.key === "Escape" && !e.nativeEvent.isComposing && !cropSrc) { e.stopPropagation(); onClose(); }
    }}>
      <div className="ae-content" role="group" aria-label="智能体资料">
        <div className="sec-head">
          <h3>{initial ? (profileOnly ? "编辑资料" : "编辑资料与接入") : "添加智能体"}</h3>
          {!builtin && (
            <div className="seg" role="group" aria-label="接入方式">
              <button aria-pressed={d.type === "openai"} className={d.type === "openai" ? "on" : ""} onClick={() => set({ type: "openai" })}>
                OpenAI 兼容接口
              </button>
              <button aria-pressed={d.type === "cli"} className={d.type === "cli" ? "on" : ""} onClick={() => set({ type: "cli" })}>
                命令行程序
              </button>
            </div>
          )}
          {templates.map(p => (
            <button className="agent-action" key={p.key} title={p.note} onClick={() => applyTemplate(p).catch(e => setErr(cleanError(e)))}>
              {p.key === "dafeiyu" ? "使用本地大肥鱼模板" : p.label}
            </button>
          ))}
        </div>
        {!initial && d.type === "openai" && (
          <div className="provider-picker" role="group" aria-label="选择服务商">
            {PROVIDER_GROUPS.map(g => (
              <div key={g.group} className="provider-row">
                <span className="provider-group">{g.label}</span>
                <div>
                  {PROVIDERS.filter(p => p.group === g.group).map(p => (
                    <button key={p.key} aria-pressed={prov?.key === p.key} className={"provider-chip" + (prov?.key === p.key ? " on" : "")}
                      title={p.note ?? p.baseUrl} onClick={() => choosePreset(p)}>
                      <img className="provider-mark" src={providerLogo(p.baseUrl, p.key)} alt="" />{p.label}
                    </button>
                  ))}
                  {g.group === "local" && (
                    <button className={"provider-chip" + (!prov && d.openai!.baseUrl ? " on" : "")} onClick={() => choosePreset(undefined)}>
                      自定义…
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
        <div className="ae-grid">
          <div className="ae-avatar">
            <button className="ae-circle" style={{ borderColor: d.color }} onClick={recrop} title={preview ? "点击重新裁剪" : "选择头像"}>
              {preview ? <img src={preview} alt="" /> : currentLogo ? <img className="default-provider-avatar" src={currentLogo} alt="" /> : <span style={{ background: d.color }}>{(d.name || "?").slice(0, 1).toUpperCase()}</span>}
            </button>
            <button className="agent-action" onClick={pickAvatar}>选择头像</button>
            {onSaveProfile && preview && <button className="agent-action" onClick={() => { setAvatar(null); setClearAvatar(true); setOrig(null); }}>恢复默认头像</button>}
          </div>
          <div className="ae-main">
            <div className="ae-name">
              <label className="field">
                <span>名称</span>
                <input value={d.name} onChange={e => set({ name: e.target.value })} placeholder="输入智能体名称" />
              </label>
              <label className="field inline">
                <span>颜色</span>
                <input type="color" value={d.color} onChange={e => set({ color: e.target.value })} />
              </label>
            </div>
            {!profileOnly && <label className="field">
              <span>工具栏服务商 Logo</span>
              <div className="brand-choice">
                {currentLogo && <img className="provider-mark" src={currentLogo} alt="" />}
                <select aria-label="工具栏服务商 Logo" value={d.logo ? "upload" : d.brand ?? ""} onChange={e => {
                  if (e.target.value === "upload") void chooseLogo();
                  else set({ brand: e.target.value || undefined, logo: undefined });
                }}>
                  <option value="">根据接口自动选择</option>
                  {PROVIDERS.map(p => <option key={p.key} value={p.key}>{p.label}</option>)}
                  <option value="upload">自定义 Logo</option>
                </select>
                <button type="button" className="agent-action" onClick={chooseLogo}>上传 Logo</button>
              </div>
            </label>}
            <label className="field">
              <span>角色说明</span>
              <textarea rows={2} value={d.role} onChange={e => set({ role: e.target.value })} placeholder="擅长哪些任务？组长会根据这段说明分工。" />
            </label>
          </div>
        </div>

        {!profileOnly && (
          <>
            {d.type === "openai" ? (
              <div className="ae-fields api-fields">
                <div className="provider-tip muted small">
                  {builtin ? "首次保存 API Key 后自动启用，清除 Key 后停用。" :
                    extraAccount ? `${extraAccount.name} 已有内置卡片。这里会添加一个独立的额外账号，可单独停用或删除。` :
                    prov ? (prov.note || (prov.noKey ? "本机服务通常不需要 API Key。" : "已填好接口地址和推荐模型，粘贴 API Key 后会自动检测可用模型。")) : "选择服务商可自动填写接口地址和推荐模型，也可以手动填写。"}
                  {prov?.keyUrl && <button className="linkbtn" onClick={() => mao.openExternal(prov.keyUrl!)}>获取 API Key ↗</button>}
                </div>
                <label className="field">
                  <span>接口地址 <Help>填写 Base URL，保留版本号，省略末尾的 /chat/completions。例如 https://open.bigmodel.cn/api/paas/v4。</Help></span>
                  <input aria-label="接口地址" spellCheck={false} value={d.openai!.baseUrl}
                    onChange={e => {
                      setApi({ baseUrl: e.target.value });
                      setApiKey("");
                      setProv(providerFor(e.target.value));
                    }}
                    placeholder="http://127.0.0.1:18141/v1" />
                </label>
                <label className="field">
                  <span>API Key <Help>使用系统加密保存。{!builtin && "留空可接入无需密钥的本地服务。"}</Help></span>
                  <input type="password" aria-label="API Key" autoComplete="off" spellCheck={false} value={apiKey}
                    onChange={e => { setApiKey(e.target.value); setClearKey(false); }}
                    placeholder={initial?.openai?.hasKey && !endpointChanged && !clearKey ? "已保存，留空则不变" : builtin ? "粘贴 API Key" : prov?.noKey ? "本地服务不需要" : prov ? `粘贴 ${prov.label} 的 API Key` : "无需密钥时可留空"} />
                </label>
                {initial?.openai?.hasKey && (
                  <label className="check">
                    <input type="checkbox" checked={clearKey} onChange={e => { setClearKey(e.target.checked); setApiKey(""); }} /> 删除已保存的 Key
                  </label>
                )}
                {needsKeyDecision && <span role="alert" className="small">接口地址已变更。请填写新 Key，或勾选删除原 Key{builtin ? "并停用此智能体。" : "后无密钥接入。"}</span>}
                <div className="field">
                  <label htmlFor={modelId}>默认模型</label>
                  <div className="row">
                    <input id={modelId} value={d.openai!.model} onChange={e => setApi({ model: e.target.value })}
                      placeholder="选择或输入模型名" list={modelId + "-list"} spellCheck={false} />
                    {foundModels.length > 0 && (
                      <select aria-label="可选模型" value={foundModels.includes(d.openai!.model) ? d.openai!.model : ""}
                        onChange={e => e.target.value && setApi({ model: e.target.value })}>
                        <option value="">选择模型（{foundModels.length}）</option>
                        {foundModels.map(m => <option key={m} value={m}>{m}</option>)}
                      </select>
                    )}
                    <button className="btn small" onClick={probe} disabled={found === "loading" || !d.openai!.baseUrl.trim() || blockProbe}>
                      {found === "loading" ? "检测中…" : "检测模型"}
                    </button>
                  </div>
                  <datalist id={modelId + "-list"}>
                    {foundModels.map(m => <option key={m} value={m} />)}
                  </datalist>
                </div>
                {found && found !== "loading" && (
                  <span className="muted small" role="status">
                    {found.models.length
                      ? `检测到 ${found.models.length} 个可用模型`
                      : `没检测到模型列表${found.error ? "：" + found.error : ""}。${foundModels.length ? "下拉里是常用模型，" : ""}可以直接填写模型名。`}
                  </span>
                )}
                <div className="field"><span>项目权限</span><span>随当前对话权限</span></div>
                <div className="muted small">
                  在隔离副本中工作，读取的内容和命令输出会发往所选接口。组员的改动由组长审查，组长自己的改动由你批准。计划模式始终只读。
                  {/Win/i.test(navigator.platform) ? " Windows 离线命令需要支持 MXC 的系统及本机 Codex CLI。" : ""}
                </div>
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
                    <input type="checkbox" checked={d.canEdit} onChange={(e) => set({ canEdit: e.target.checked })} /> 程序原生支持文件编辑
                  </label>
                  <label className="check">
                    <input type="checkbox" checked={d.canRun} onChange={(e) => set({ canRun: e.target.checked })} /> 程序原生支持命令执行
                  </label>
                </div>
                <div className="small muted">未提供原生项目工具时，工作室提供隔离的项目工具。权限随当前对话。</div>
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
          {!initial && <label className="agent-switch">
            <input type="checkbox" role="switch" checked={d.enabled} onChange={e => set({ enabled: e.target.checked })} /> 保存后启用
          </label>}
          {!profileOnly && (
            <button className="btn" onClick={runTest} disabled={test === "running" || blockProbe || saving} style={{ marginRight: "auto" }}>
              测试连接
            </button>
          )}
          <button className="btn" onClick={onClose}>
            取消
          </button>
          <button className="btn primary" onClick={save} disabled={saving || !d.name.trim() || needsKeyDecision}>
            {saving ? "保存中…" : "保存"}
          </button>
        </div>
      </div>
      {cropSrc && (
        <AvatarCrop
          src={cropSrc}
          color={d.color}
          outputSize={onSaveProfile ? 256 : undefined}
          onCancel={() => setCropSrc(null)}
          onDone={(png) => {
            setAvatar(png);
            setClearAvatar(false);
            setCropSrc(null);
          }}
        />
      )}
    </div>
  );
}
