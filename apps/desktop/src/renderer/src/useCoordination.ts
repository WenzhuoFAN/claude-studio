import { useCallback, useEffect, useRef, useState } from "react";
import type { Coordination, CoordinationCommand } from "../../shared/coordination";
import type { ActionItem } from "../../shared/actions";
import type { AgentDef, Project } from "../../shared/types";
import { defaultGroup } from "../../shared/groups";
import { cleanError } from "./display";

/** Managed conversations retain the designated leader, even if that agent goes offline. */
export function managedGroup(agents: AgentDef[], lead: string, coordinator?: boolean) {
  return { ...defaultGroup(agents, [], { lead }), lead, name: coordinator ? "项目统筹" : "项目模块" };
}

type Plans = Record<string, Coordination>;
export type CoordinationState = ReturnType<typeof useCoordination>;

/** A notification or the response to an edit can overtake a slower list request. */
export function useCoordination(account: string, projects: Project[]) {
  const [snapshot, setSnapshot] = useState<{ owner: string; plans?: Plans; error?: string }>();
  const request = useRef(0);
  const refresh = useCallback(async () => {
    if (!account) return;
    const seq = ++request.current;
    try {
      const plans = await window.mao.listCoordination();
      if (request.current === seq) setSnapshot({ owner: account, plans: plans ?? {} });
    } catch (e) {
      if (request.current === seq) setSnapshot({ owner: account, error: cleanError(e) });
    }
  }, [account]);
  useEffect(() => {
    if (!account) return;
    const off = window.mao.onCoordinationChanged(refresh);
    void refresh();
    return () => { off(); request.current++; };
  }, [account, projects, refresh]);

  const send = async (projectId: string, command: CoordinationCommand) => {
    const before = request.current;
    const plan = await window.mao.coordinate(projectId, command);
    // A list request started after the edit may contain newer install or release state.
    if (before !== request.current) return;
    ++request.current;
    setSnapshot(prev => prev?.owner === account && prev.plans && (prev.plans[projectId]?.revision ?? -1) <= plan.revision
      ? { owner: account, plans: { ...prev.plans, [projectId]: plan } } : prev);
  };
  const current = snapshot?.owner === account ? snapshot : undefined;
  return { plans: current?.plans, error: current?.error, refresh, send };
}

export const coordinatorItem = (item: ActionItem) => item.key === "coordination";

/** A release and its explanation are one decision, even if the same alert arrives again. */
export function withCoordination(items: ActionItem[], plans: Plans | undefined, projects: Project[]): ActionItem[] {
  const pending = new Map(items.map(item => [item.runId + ":" + item.key, item]));
  for (const project of projects) {
    const p = plans?.[project.id];
    if (!p?.runId) continue;
    const release = p.release;
    const ready = release?.stage === "ready" && !!release.runId && !p.paused && !p.releasePaused;
    const failed = release?.stage === "failed" || p.install?.state === "error";
    const detail = p.attention || (p.install?.state === "error" ? p.install.message : release?.detail);
    if (!p.attention && !ready && !failed) continue;
    if (!ready && items.some(item => item.runId === p.runId &&
      (item.title === detail || item.detail === detail || (!release && item.kind === "failed")))) continue;
    const title = ready ? "确认发布 " + p.version : p.install?.state === "error" ? "本机更新失败"
      : release?.stage === "failed" ? "发布失败" : "统筹需要你处理";
    pending.set(p.runId + ":coordination", {
      key: "coordination", projectId: p.projectId, runId: p.runId, thread: "统筹对话",
      kind: failed ? "failed" : "approval", title, detail: detail ?? "", blocked: 0,
      seq: 0, since: p.history[0]?.at ?? project.createdAt,
    });
  }
  return [...pending.values()];
}
