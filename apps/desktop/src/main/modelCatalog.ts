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
