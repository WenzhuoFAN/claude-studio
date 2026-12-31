import { useEffect, useRef, useState } from "react";
import type { MacAccess, MacPermissions, MacPrivacyPane, MaoApi } from "../../shared/types";
import { APP_NAME } from "../../shared/brand";
import { WorkspaceIcon } from "./WorkspaceIcon";

const mao = (window as unknown as { mao: MaoApi }).mao;
const labels: Record<MacAccess, string> = {
  granted: "已授权", denied: "未授权", "not-determined": "尚未决定", restricted: "受限", unknown: "未知",
};
const rows = [
  ["screen", "屏幕录制", "获取其他应用的窗口画面"],
  ["accessibility", "辅助功能", "允许工作室操作其他应用的界面"],
  ["postEvent", "模拟输入", "检查工作室启动的子进程能否发送鼠标和键盘事件"],
] as const;

export function MacPermissionsPage({ bundle }: { bundle?: string }) {
  const [status, setStatus] = useState<MacPermissions | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);
  const current = useRef(0);
  const check = async () => {
    const request = ++current.current;
    setBusy(true);
    setError("");
    setStatus(null);
    try {
      const next = await mao.macPermissions();
      if (current.current === request) setStatus(next);
    } catch {
      if (current.current === request) setError("未能读取系统权限，请重新检查。");
    } finally {
      if (current.current === request) setBusy(false);
    }
  };
  useEffect(() => {
    void check();
    window.addEventListener("focus", check);
    return () => {
      current.current++;
      window.removeEventListener("focus", check);
    };
  }, []);
  const open = async (pane: MacPrivacyPane) => {
    try {
      await mao.openMacPrivacy(pane);
    } catch {
      setError("请手动打开「系统设置 → 隐私与安全性」，选择" + (pane === "screen" ? "「屏幕与系统音频录制」" : "「辅助功能」") + "。");
    }
  };
  // System Settings lists an app under its file name.
  const name = bundle?.split("/").pop()?.replace(/\.app$/, "") || APP_NAME;
  return (
    <section className="s-permissions">
      <header className="page-head">
        <h2>系统权限</h2>
        <button className="agent-action recheck" onClick={check} disabled={busy}>
          <WorkspaceIcon name="refresh" size={15} />{busy ? "检查中…" : "重新检查"}
        </button>
      </header>
      <p className="page-note">按任务需要开启。对话的「完全权限」不会改变系统授权。检查时不会截屏或移动鼠标。</p>
      <div className="set-group" aria-live="polite" aria-busy={busy}>
        {rows.map(([key, name, hint]) => {
          const value = status?.[key] ?? "unknown";
          return (
            <div key={key} className="set-row permission-row" data-access={key}>
              <span className="set-label"><b>{name}</b><small>{hint}</small></span>
              <span className="access-state" data-state={busy ? "checking" : value}>{busy ? "检查中…" : labels[value] ?? "未知"}</span>
              {key === "postEvent" ? <span className="set-spacer" /> : (
                <button className="btn small" data-pane={key} aria-label={"打开" + name + "设置"} onClick={() => open(key)}>打开设置</button>
              )}
            </div>
          );
        })}
      </div>
      {error && <div className="set-hint bad-text" role="alert">{error}</div>}
      <div className="permission-help">
        <b>如何授权</b>
        <p>在「隐私与安全性」里为「{name}」打开对应开关，工作室启动的智能体共用这一项。模拟输入由「辅助功能」管理。返回这里会自动检查，若系统提示重启，请先保存工作。</p>
        {bundle && <code>{bundle}</code>}
        <p className="muted">子进程的结果仅供参考。脚本在终端或其他应用中运行时，需在实际运行环境里复查。</p>
      </div>
    </section>
  );
}
