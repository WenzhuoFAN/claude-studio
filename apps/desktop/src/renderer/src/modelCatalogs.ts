import { createContext, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AgentDef, AgentModelList, AuthInfo, CodexModel, EnvStatus } from "../../shared/types";
import { needsApiKey } from "../../shared/apiBuiltins";
import { isAgyAgent } from "../../shared/groups";
import { CLAUDE_MODELS } from "../../shared/models";
import { cleanError } from "./display";

type Labels = Record<string, string>;
type Catalog = { list?: AgentModelList; labels?: Labels; codex?: CodexModel[] };
type Entry = Catalog & { loading?: boolean; feedback?: string; failed?: boolean };
type Entries = Record<string, Entry>;
type Refresh = (id: string, fresh?: boolean, recheck?: boolean) => void;
export const ModelCatalogs = createContext<{ entries: Entries; refresh: Refresh }>({ entries: {}, refresh: () => {} });

export function supportsCatalog(agent?: AgentDef) {
  return !agent || agent.type === "openai" || agent.builtin === "codex" || agent.builtin === "deepseek" || isAgyAgent(agent);
}

export function toolDefault(entry?: Entry) {
  return entry?.labels?.default ?? entry?.codex?.find(m => m.configured)?.name ?? entry?.list?.defaultModel;
}

async function readCatalog(id: string, fresh: boolean): Promise<Catalog> {
  const mao = window.mao;
  if (id === "claude") return { labels: await mao.claudeModelLabels(fresh) };
  if (id === "codex") {
    const [list, defaults] = await Promise.all([mao.codexModels(fresh), mao.toolDefaults().catch(() => undefined)]);
    return { codex: list.map(m => m.slug === defaults?.codex?.model ? { ...m, configured: true } : m) };
  }
  return { list: await mao.agentModels(id, fresh) };
}

function hasModels(catalog: Catalog) {
  return !!(catalog.list?.models.length || catalog.codex?.length || Object.keys(catalog.labels ?? {}).length);
}

function result(previous: Entry, data: Catalog, fresh: boolean): Entry {
  if (data.list?.error || !hasModels(data)) {
    // A replacement key can have different permissions even at the same endpoint.
    const keep = data.list?.issue !== "auth" && hasModels(previous);
    const list = keep && previous.list ? { ...data.list, models: previous.list.models, efforts: previous.list.efforts, defaultModel: previous.list.defaultModel } : data.list;
    const feedback = keep ? "刷新失败，仍显示上次读取的版本" : data.list?.error || "未能读取模型，请检查安装和登录状态";
    return { ...(keep ? previous : data), list, loading: false, failed: true, feedback };
  }
  const versions = (c: Catalog) => JSON.stringify([c.labels, c.codex, c.list?.models, c.list?.efforts, c.list?.defaultModel]);
  const changed = versions(previous) !== versions(data);
  return { ...data, feedback: data.list?.notice ?? (fresh ? (changed ? "模型已刷新" : "已刷新，模型未变化") : undefined) };
}

/** One lookup per agent for settings and all conversations. Discard late replies after a source change. */
export function useModelCatalogs(scope: string, agents: AgentDef[], env: EnvStatus | null, auth: AuthInfo | null) {
  const [entries, setEntries] = useState<Entries>({});
  const checks = useRef(new Map<string, { source: string; until: number }>());
  const sources = useMemo(() => {
    const map = new Map<string, string>();
    if (!scope || !env) return map;
    map.set("claude", JSON.stringify([scope, env.claude, auth?.claude?.state]));
    map.set("codex", JSON.stringify([scope, env.codex, auth?.codex?.state]));
    for (const a of agents) {
      if (a.id === "codex" || !a.enabled || needsApiKey(a) || !supportsCatalog(a)) continue;
      map.set(a.id, JSON.stringify([scope, a.openai?.baseUrl, a.openai?.hasKey, a.cli?.exe,
        a.builtin === "deepseek" && [env.deepseekHarness && env.dsh, env.deepseekKey]]));
    }
    return map;
  }, [scope, agents, env?.claude, env?.codex, env?.dsh, env?.deepseekHarness, env?.deepseekKey, auth?.claude?.state, auth?.codex?.state]);

  useLayoutEffect(() => {
    const removed = new Set<string>();
    for (const [id, current] of checks.current) {
      if (sources.get(id) === current.source) continue;
      checks.current.delete(id);
      removed.add(id);
    }
    if (removed.size) setEntries(old => Object.fromEntries(Object.entries(old).filter(([id]) => !removed.has(id))));
  }, [sources]);

  const refresh = useCallback<Refresh>((id, fresh = false, recheck = false) => {
    const source = sources.get(id);
    if (!source) return;
    const old = checks.current.get(id);
    if (!fresh && !recheck && old && Date.now() < old.until) return;
    const current = { source, until: Infinity };
    checks.current.set(id, current);
    setEntries(all => ({ ...all, [id]: { ...all[id], loading: true, feedback: undefined } }));
    readCatalog(id, fresh).catch((error): Catalog => ({
      list: { models: [], check: { state: "offline" }, error: cleanError(error) },
    })).then(data => {
      if (checks.current.get(id) !== current) return;
      current.until = Date.now() + (data.list?.error || !hasModels(data) ? 15_000 : id === "claude" || id === "codex" ? 300_000 : 60_000);
      setEntries(all => ({ ...all, [id]: result(all[id] ?? {}, data, fresh) }));
    });
  }, [sources]);
  useEffect(() => {
    refresh("claude");
    refresh("codex");
    // A program was installed or updated: it may offer other models.
    return window.mao.onEnvChanged(() => {
      refresh("claude", false, true);
      refresh("codex", false, true);
    });
  }, [refresh]);
  return useMemo(() => ({ entries, refresh }), [entries, refresh]);
}

export function claudeModelName(model: string, labels: Labels) {
  if (!model) return labels.default || "由工具决定";
  if (Object.hasOwn(labels, model)) return labels[model];
  return CLAUDE_MODELS.includes(model) ? model[0].toUpperCase() + model.slice(1) : model;
}

/** The usual model families, and any new one this Claude Code offers. */
export const claudeFamilies = (labels: Labels) => [...new Set([...CLAUDE_MODELS, ...Object.keys(labels)])].filter((m) => m !== "default");
