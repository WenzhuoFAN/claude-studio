// A path override belongs to one CLI. An empty value returns to auto-detection.
import { useEffect, useState } from "react";
import type { AgentPathId, AgentPathTest, Settings } from "../../shared/types";
import { cleanError } from "./display";
import { Help } from "./Help";

export function AgentPath({ id, settings, saveSettings, current }: {
  id: AgentPathId;
  settings: Settings;
  saveSettings: (patch: Partial<Settings>) => Promise<void>;
  current?: string | null;
}) {
  const saved = settings.agentPaths?.[id] ?? "";
  const [draft, setDraft] = useState(saved);
  const [auto, setAuto] = useState<string | null>();
  const [test, setTest] = useState<AgentPathTest | "running">();
  const [error, setError] = useState("");
  const detect = async () => {
    setAuto(undefined);
    setAuto(await window.mao.detectAgentPath(id).catch(() => null));
  };
  useEffect(() => { detect(); }, [id, current]);
  const save = async (value: string) => {
    setDraft(value.trim());
    setTest(undefined);
    setError("");
    if (value.trim() === saved) return;
    try {
      await saveSettings({ agentPaths: { ...settings.agentPaths, [id]: value.trim() } });
    } catch (e) {
      setError(cleanError(e));
    }
  };
  const runTest = async () => {
    setTest("running");
    const result = await window.mao.testAgentPath(id, draft).catch(e => ({ ok: false, text: "", error: cleanError(e) }));
    setTest(result);
  };
  return (
    <div className="field ap-row">
      <span>
        程序路径
        <Help>自动查找已安装的程序。也可以指定另一个可执行文件，留空恢复自动查找，按回车或离开输入框时保存。</Help>
      </span>
      <div className="row">
        <input aria-label="程序路径" value={draft} spellCheck={false}
          onChange={e => { setDraft(e.target.value); setTest(undefined); }}
          onBlur={e => save(e.target.value)}
          onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }}
          placeholder={auto === undefined ? "检测中…" : auto ? "自动：" + auto : "没有找到程序，请手动指定路径"} />
        <button className="btn small" onClick={async () => {
          const path = await window.mao.pickExecutable();
          if (path) save(path);
        }}>浏览…</button>
        <button className="btn small" title="清空自定义路径并重新查找" onClick={async () => { await save(""); detect(); }}>自动检测</button>
        <button className="btn small" disabled={test === "running"} onClick={runTest}>测试</button>
      </div>
      {current && <span className="small muted">当前使用 {current}</span>}
      {error && <span className="small bad-text" role="alert">{error}</span>}
      {test ? (
        <span role="status" className={"small " + (test === "running" ? "muted" : test.ok ? "ok-text" : "bad-text")}>
          {test === "running" ? "测试中…" : test.ok ? "✓ 能运行：" + test.text : "✗ " + (test.error ?? "失败") + (test.text ? "：" + test.text : "")}
          {test !== "running" && test.path && !draft && <span className="muted">（{test.path}）</span>}
        </span>
      ) : !draft && auto === null && <span className="small bad-text">未找到程序，请先安装或点「浏览…」指定程序文件。</span>}
    </div>
  );
}
