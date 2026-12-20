import { useState } from "react";
import type { QuotaPause } from "../../shared/types";
import { quotaResumeText } from "./derive";
import { cleanError } from "./display";
import { WorkspaceIcon } from "./WorkspaceIcon";
import "./autonomy.css";

export function ResumeControls({ runId, pause }: { runId: string; pause: QuotaPause }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const act = async (command: "cancel" | "resume") => {
    if (busy) return;
    setBusy(true);
    setError("");
    try { await window.mao.quotaAction(runId, pause.id, command); }
    catch (e) { setError(cleanError(e)); }
    finally { setBusy(false); }
  };
  return <div className="resume-controls">
    {pause.state === "scheduled" && <button className="btn small primary" disabled={busy} data-command="continue-quota"
      onClick={() => void act("resume")}>立即手动继续</button>}
    <button className="btn small" disabled={busy} data-command="cancel-quota"
      onClick={() => void act("cancel")}>{pause.state === "attention" ? "关闭提醒" : "取消自动续做"}</button>
    {error && <span role="alert">{error}</span>}
  </div>;
}

export function ResumeCard({ runId, pause }: { runId: string; pause: QuotaPause }) {
  const schedule = pause.state === "scheduled" && pause.waitReason && quotaResumeText(pause.waitReason);
  return <section className="card quota-resume" aria-label="额度续做">
    <header><WorkspaceIcon name="quota" size={17} />{pause.state === "attention" ? "需要手动核对" : "单次自动续做"}</header>
    {schedule && <strong>{schedule.waiting}<br />{schedule.plan}</strong>}
    <p>{pause.detail}</p>
    {schedule && <p>到点重新核对 SHA-256 与文件锁。只执行一次，文件变化时暂停。</p>}
    <ResumeControls runId={runId} pause={pause} />
  </section>;
}
