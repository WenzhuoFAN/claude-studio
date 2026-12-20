import type { AgentDef, AgentModelList, ApiBalance, Quota } from "./types";
import { balanceProvider } from "./providers.ts";

type Api = AgentDef["openai"];
// This is the maximum age for an automatic selection. Preflight normally
// refreshes much earlier. A recent cash reading cannot revive an old grant.
export const GLM_PACK_TTL = 15 * 60_000;
const version = (model: string) => /^glm-(\d{1,3})(?:\.(\d{1,3}))?(?:-(?:flashx?|airx?|plus|turbo))?$/i.exec(model.trim());
// A pack name alone does not establish that a model is callable. Without a
// live directory only use known general-purpose chat models.
const knownChat = new Set([
  "glm-4.5-air",
  "glm-4.5-airx",
  "glm-4.5-flash",
  "glm-4.6",
  "glm-4.7",
  "glm-4.7-flash",
  "glm-4.7-flashx",
  "glm-5",
  "glm-5-turbo",
  "glm-5.1",
  "glm-5.2",
  "glm-5.3",
  "glm-5.3-flash",
  "glm-5.3-flashx",
  "glm-5.4",
]);
export const glmPackPriority = (api: Api) =>
  !!api && api.autoGlmPacks !== false && balanceProvider(api.baseUrl) === "zhipu" && !!version(api.model || "");

// https://docs.bigmodel.cn/api-reference/模型-api/对话补全
// Only list levels that are actually distinct. E.g. 5.2 maps "low" to "high".
export function glmEfforts(baseUrl: string | undefined, model: string): string[] | undefined {
  if (balanceProvider(baseUrl) !== "zhipu") return;
  const m = version(model);
  if (!m) return;
  const major = Number(m[1]),
    minor = Number(m[2] || 0);
  if (major < 5 || (major === 5 && minor < 2)) return [];
  if (/^glm-5\.2$/i.test(m[0])) return ["none", "high", "max"];
  if (/^glm-5\.(?:3(?:-flashx?)?|4)$/i.test(m[0])) return ["low", "high", "max"];
}

/** Only advertise GLM chat IDs and known effort names. Never forward raw model metadata. */
export function glmCatalog(list: AgentModelList): AgentModelList | undefined {
  if (list.error || !list.models.length) return;
  const models = list.models.filter((m) => version(m));
  const efforts: Record<string, string[]> = {};
  for (const id of models) {
    const levels = list.efforts?.[id];
    if (levels) efforts[id] = levels.filter((level) => /^(?:none|minimal|low|medium|high|xhigh|max)$/.test(level));
  }
  return { models, efforts };
}

/** A grant selects a model, not a billing account. BigModel decides which of
 * several matching grants it actually debits. Callers handle explicit pins first. */
export function glmPackModel(api: Api, balance: ApiBalance | undefined, effort?: string, now = Date.now()): string | undefined {
  if (!api || !glmPackPriority(api) || !balance?.packs?.length || balance.packError) return;
  const age = now - (balance.packAt ?? balance.at);
  if (!Number.isFinite(age) || age < 0 || age >= GLM_PACK_TTL) return;
  const catalog = balance.packCatalog;
  const listed = catalog && new Map(catalog.models.map((m) => [m.toLowerCase(), m]));
  const candidates = balance.packs.flatMap((p) => {
    const expires = p.expiresAt ?? Infinity;
    if (p.unit !== "tokens" || !Number.isSafeInteger(p.remaining) || p.remaining <= 0 || !(expires > now)) return [];
    const id = p.scope.trim().toLowerCase();
    const match = version(id);
    if (!match) return [];
    const name = listed?.get(id);
    if (listed && !name) return [];
    const levels = glmEfforts(api.baseUrl, id);
    const advertised = name && catalog ? catalog.efforts?.[name] : undefined;
    // Without /models do not guess about new model families or special-purpose IDs.
    if (!name && !knownChat.has(id)) return [];
    if (effort && (!(advertised ?? levels)?.includes(effort) || (levels && !levels.includes(effort)))) return [];
    return [{ id, major: Number(match[1]), minor: Number(match[2] || 0), expires }];
  });
  candidates.sort((a, b) => a.major - b.major || a.minor - b.minor || a.expires - b.expires || a.id.localeCompare(b.id, "en"));
  return candidates[0]?.id;
}

/** A configured default is a fallback. A conversation or task pin is final,
 * including a pin to the same model as the configured default. */
export function glmRoutes(agents: AgentDef[], q: Quota, pins: Record<string, string>, efforts: Record<string, string>) {
  const routes: Record<string, string> = Object.create(null);
  for (const a of agents) {
    if (!a.enabled || a.type !== "openai" || !a.openai?.hasKey || pins[a.id]) continue;
    const model = glmPackModel(a.openai, q.apiBalances?.[a.id], efforts[a.id] ?? a.defaultEffort);
    if (model) routes[a.id] = model;
  }
  return routes;
}

export function glmModelLabel(model: string) {
  return model
    .toLowerCase()
    .replace(/^glm-/, "GLM-")
    .replace(/-flashx$/, "-FlashX")
    .replace(/-flash$/, "-Flash");
}

export function nextGlmChange(q: ApiBalance, now = Date.now()) {
  if (!q.packs?.length) return Infinity;
  const staleAt = (q.packAt ?? q.at) + GLM_PACK_TTL;
  return q.packs.reduce((next, p) => (p.expiresAt && p.expiresAt > now ? Math.min(next, p.expiresAt) : next), staleAt > now ? staleAt : Infinity);
}
