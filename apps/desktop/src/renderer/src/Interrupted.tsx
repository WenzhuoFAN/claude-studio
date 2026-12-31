import { useState } from "react";
import type { ActionCommand, ActionItem, ActionResult } from "../../shared/actions";
import { cleanError } from "./display";
import { who } from "./derive";
import { needText, taskLabel, whyInterrupted } from "./needs";

/** Picks up or gives up one interrupted task. It asks again when files changed since the interruption. */
export function useResume(item: ActionItem) {
  const [busy, setBusy] = useState(false);
  const [warning, setWarning] = useState<ActionResult>();
  const [error, setError] = useState("");
  const act = async (command: ActionCommand) => {
    setBusy(true);
    setError("");
    try {
      const result = await window.mao.handleAction(item.runId, item.key, command, warning?.ticket);
      setWarning(result?.warning ? result : undefined);
    } catch (e) { setError(cleanError(e)); }
    finally { setBusy(false); }
  };
  return {
    busy,
    giveUp: () => void act("abandon"),
    button: <button className="btn small primary" data-command="resume" disabled={busy} onClick={() => void act("resume")}>
      {busy ? "正在处理" : warning ? "确认继续" : "继续任务"}
    </button>,
    note: (error || warning) && <div className="cc-error" role="alert">{error || warning!.warning}
      {!error && !!warning?.changed?.length && <div>{warning.changed.join("、")}</div>}</div>,
  };
}

function Line({ item, title }: { item: ActionItem; title?: string }) {
  const { busy, giveUp, button, note } = useResume(item);
  return (
    <li>
      <div>
        {title && <b>{title}</b>}
        {item.taskId && <span title={item.title}>{taskLabel(item.title)}</span>}
      </div>
      <button className="action-minor" data-command="abandon" disabled={busy} title="不再提醒，已经写入的文件会保留" onClick={giveUp}>不用继续</button>
      {button}
      {note}
    </li>
  );
}

/** At the end of a conversation: what was cut off, why, and what to do about it. */
export function InterruptedCard({ items }: { items: ActionItem[] }) {
  const [first] = items;
  const several = items.length > 1;
  const alike = new Set(items.map(i => whyInterrupted(i.detail))).size === 1;
  return (
    <section className="resumebar" aria-label="中断的任务">
      <b>{alike ? needText(first, items.length) : items.length + " 项任务中断了"}</b>
      <p>点「继续任务」，组长会先检查已经改过的文件，再把没做完的部分做完。{several && "一次继续一项，做完后再点下一项。"}</p>
      <ul>{items.map(item => <Line key={item.key} item={item} title={several ? alike && item.who ? who(item.who).name : needText(item) : undefined} />)}</ul>
    </section>
  );
}
