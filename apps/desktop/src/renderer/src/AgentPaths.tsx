// Settings → 智能体 → 程序路径: where each built-in CLI is. Empty = found automatically. Saved right away.
import { Help } from "./Help";
import { useEffect, useState } from "react";
import type { AgentPathId, AgentPathTest, MaoApi, Settings } from "../../shared/types";
import { IS_MAC } from "./App";

const mao = (window as unknown as { mao: MaoApi }).mao;
const cleanError = (e: any) => String(e?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");

const ROWS: { id: AgentPathId; name: string; ph: string }[] = [
  { id: "claude", name: "Claude Code", ph: IS_MAC ? "例如 ~/.local/bin/claude" : "例如 C:\\Users\\你\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" },
  { id: "codex", name: "ChatGPT（Codex 命令行）", ph: IS_MAC ? "例如 /opt/homebrew/bin/codex" : "例如 C:\\path\\to\\codex.exe" },
  { id: "dsh", name: "DeepSeek（dsh）", ph: IS_MAC ? "例如 /usr/local/bin/dsh" : "例如 C:\\path\\to\\dsh.cmd" },
];

export function AgentPathsSection(props: { s: Settings; saveSettings: (p: Partial<Settings>) => Promise<void> }) {
  const saved = props.s.agentPaths ?? {};
  const [draft, setDraft] = useState<Partial<Record<AgentPathId, string>>>(() => ({ ...saved }));
  // undefined = detecting, null = not found
  const [auto, setAuto] = useState<Partial<Record<AgentPathId, string | null>>>({});
  const [test, setTest] = useState<Partial<Record<AgentPathId, AgentPathTest | "running">>>({});

  const detect = async (id: AgentPathId) => {
    setAuto((x) => ({ ...x, [id]: undefined }));
    const p = await mao.detectAgentPath(id).catch(() => null);
    setAuto((x) => ({ ...x, [id]: p }));
  };
  useEffect(() => {
    for (const r of ROWS) detect(r.id);
  }, []);

  const save = async (id: AgentPathId, v: string) => {
    setDraft((x) => ({ ...x, [id]: v }));
    setTest((x) => ({ ...x, [id]: undefined }));
    if ((saved[id] ?? "") !== v.trim()) await props.saveSettings({ agentPaths: { ...saved, [id]: v.trim() } });
  };
  const runTest = async (id: AgentPathId, v: string) => {
    setTest((x) => ({ ...x, [id]: "running" }));
    const res: AgentPathTest = await mao.testAgentPath(id, v).catch((e) => ({ ok: false, text: "", error: cleanError(e) }));
    setTest((x) => ({ ...x, [id]: res }));
  };

  return (
    <div className="agent-paths" id="agent-paths">
      <h4>
        程序路径
        <Help>应用会自动查找这些命令行程序{IS_MAC ? "（PATH、登录 shell、Homebrew、npm、nvm 和 .app 里的常见位置）" : ""}。找不到、或想用另一个版本时，在这里指定程序文件；留空就是自动查找。</Help>
      </h4>
      {ROWS.map((r) => {
        const v = draft[r.id] ?? "";
        const a = auto[r.id];
        const t = test[r.id];
        return (
          <div key={r.id} className="field ap-row">
            <span>{r.name}</span>
            <div className="row">
              <input
                value={v}
                onChange={(e) => setDraft((x) => ({ ...x, [r.id]: e.target.value }))}
                onBlur={(e) => save(r.id, e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") save(r.id, (e.target as HTMLInputElement).value);
                }}
                placeholder={a === undefined ? "检测中…" : a ? "自动：" + a : "自动查找没有找到。" + r.ph}
                spellCheck={false}
                style={{ flex: 1, minWidth: 0 }}
              />
              <button
                className="btn small"
                onClick={async () => {
                  const p = await mao.pickExecutable();
                  if (p) save(r.id, p);
                }}
              >
                浏览…
              </button>
              <button
                className="btn small"
                title="清空这里的路径，改回自动查找，并重新查找一次"
                onClick={async () => {
                  await save(r.id, "");
                  detect(r.id);
                }}
              >
                自动检测
              </button>
              <button className="btn small" disabled={t === "running"} onClick={() => runTest(r.id, v)}>
                测试
              </button>
            </div>
            {t ? (
              <div className={"small " + (t === "running" ? "muted" : t.ok ? "ok-text" : "bad-text")}>
                {t === "running" ? "测试中…" : t.ok ? "✓ 能运行：" + t.text : "✗ " + (t.error ?? "失败") + (t.text ? "：" + t.text : "")}
                {t !== "running" && t.path && !v ? <span className="muted">（{t.path}）</span> : null}
              </div>
            ) : !v && a === null ? (
              <div className="small bad-text">未安装或没有找到：请先安装，或点「浏览…」指定程序文件。</div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
