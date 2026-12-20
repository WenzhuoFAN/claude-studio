import { useState } from "react";
import { balanceProvider } from "../../shared/providers";
import type { AgentDef, Quota } from "../../shared/types";
import { AgentQuota } from "./display";
import { WorkspaceIcon } from "./WorkspaceIcon";

export function ApiAgentBalance({ agent, quota }: { agent: AgentDef; quota: Quota }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!agent.enabled || !agent.openai?.hasKey || !balanceProvider(agent.openai.baseUrl)) return null;

  const refreshing = busy || !!quota.refreshing?.includes(agent.id);
  const refresh = async () => {
    setBusy(true);
    setFailed(false);
    try {
      await window.mao.refreshQuota([agent.id]);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="agent-line" aria-busy={refreshing}>
      <span className="agent-label"><WorkspaceIcon name="usage" />账户</span>
      <div className="agent-connection">
        <div>
          <AgentQuota id={agent.id} quota={quota} auth={null} />
          {failed && <div role="alert" className="small bad-text">刷新失败，请稍后重试</div>}
        </div>
        <button className="btn small" disabled={refreshing} onClick={refresh}>{refreshing ? "刷新中…" : "刷新余额"}</button>
      </div>
    </div>
  );
}
