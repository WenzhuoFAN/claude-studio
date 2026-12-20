import type { AgentModelList } from "../shared/types";

// "agy models" lists separate IDs for each effort and can list High before Low.
const AGY_LEVELS = ["none", "low", "medium", "high", "xhigh", "max"];
export function agyCatalog(ids: string[]): AgentModelList {
  const variants = new Map<string, Set<string>>();
  for (const id of ids) {
    const split = id.lastIndexOf("-");
    const level = split > 0 ? id.slice(split + 1) : "";
    const base = AGY_LEVELS.includes(level) ? id.slice(0, split) : id;
    if (!variants.has(base)) variants.set(base, new Set());
    if (base !== id) variants.get(base)!.add(level);
  }
  const models = [...variants.keys()];
  return { models, efforts: Object.fromEntries(models.map((m) => [m, AGY_LEVELS.filter((v) => variants.get(m)!.has(v))])) };
}

/** Providers may advertise strings or { effort, description } objects. Keep their order. */
export function listedEfforts(input: unknown): string[] | undefined {
  if (!Array.isArray(input)) return;
  const values = input.map((l) => typeof l === "string" ? l : l?.effort).filter((v): v is string => typeof v === "string" && /^[a-z]{1,10}$/.test(v));
  return values.length || !input.length ? [...new Set(values)] : undefined;
}

export function apiCatalog(entries: any[]): AgentModelList {
  const models = new Set<string>();
  const efforts = new Map<string, string[]>();
  for (const entry of entries) {
    const name = typeof entry === "string" ? entry : entry?.id ?? entry?.name;
    if (typeof name !== "string" || !name) continue;
    models.add(name);
    const levels = listedEfforts(entry?.effort?.supported_levels ?? entry?.supported_reasoning_levels);
    if (levels) efforts.set(name, levels);
    if (models.size === 200) break;
  }
  return { models: [...models], efforts: Object.fromEntries(efforts) };
}

/** GET {baseUrl}/models on an OpenAI-compatible endpoint. Some providers have no such route: the caller still lets the user type a name. */
export async function fetchApiModels(baseUrl: string, key?: string | null, signal?: AbortSignal): Promise<AgentModelList> {
  const base = String(baseUrl ?? "").trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(base)) return { models: [], error: "接口地址要以 http:// 或 https:// 开头" };
  try {
    const res = await fetch(`${base}/models`, { headers: key ? { authorization: `Bearer ${key}` } : {}, signal: signal ?? AbortSignal.timeout(10000), redirect: "error" });
    if (res.status === 401 || res.status === 403) return { models: [], issue: "auth", error: `HTTP ${res.status}：API Key 无效或没有权限` };
    if (res.status === 404 || res.status === 405) return { models: [], issue: "unsupported", error: "这个接口没有提供模型列表（/models），请手动填写模型名" };
    if (!res.ok) return { models: [], issue: "offline", error: `HTTP ${res.status}` };
    const j: any = await res.json().catch(() => null);
    const list = Array.isArray(j?.data) ? j.data : Array.isArray(j?.models) ? j.models : Array.isArray(j) ? j : null;
    if (!list) return { models: [], issue: "unsupported", error: "返回的不是模型列表，请手动填写模型名" };
    const catalog = apiCatalog(list);
    catalog.models.sort((x, y) => x.localeCompare(y));
    return catalog;
  } catch (e: any) {
    return { models: [], issue: "offline", error: String(e?.message ?? e).slice(0, 200) };
  }
}
