import type { AgentDef, AgentModelList, ApiBalance, GlmPack, Quota } from "./types";
import { balanceProvider, providerFor } from "./providers.ts";

type Api = AgentDef["openai"];
// This is the maximum age for an automatic selection. Preflight normally
// refreshes much earlier. A recent cash reading cannot revive an old grant.
export const GLM_PACK_TTL = 15 * 60_000;
/** A model the provider refused is skipped this long. The list of packs can lag behind. */
export const GLM_SPENT_TTL = 10 * 60_000;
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
  const provider = providerFor(baseUrl)?.key;
  if (provider !== "zhipu" && provider !== "zai") return;
  const m = version(model);
  if (!m) return;
  const major = Number(m[1]),
    minor = Number(m[2] || 0);
  if (major < 5 || (major === 5 && minor < 2)) return [];
  if (/^glm-5\.2$/i.test(m[0])) return ["none", "high", "max"];
  if (/^glm-5\.(?:3(?:-flashx?)?|4)$/i.test(m[0])) return ["low", "high", "max"];
}

const STRENGTH = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
/** A pack decides the model, so the level follows: the wanted one, else the next stronger, else the strongest.
 * Empty where the model has no such setting. Unknown models keep the wanted level. */
export function glmEffort(baseUrl: string | undefined, model: string, wanted: string | undefined, catalog?: AgentModelList): string {
  if (!wanted) return "";
  const id = model.trim().toLowerCase();
  const known = glmEfforts(baseUrl, id);
  const listed = Object.entries(catalog?.efforts ?? {}).find(([name]) => name.toLowerCase() === id)?.[1];
  const both = known && listed ? known.filter((l) => listed.includes(l)) : [];
  const levels = both.length ? both : (known ?? listed);
  if (!levels || levels.includes(wanted)) return wanted;
  if (wanted === "minimal" && levels.includes("none")) return "none";
  const at = STRENGTH.indexOf(wanted);
  if (at < 0) return "";
  return levels.find((l) => STRENGTH.indexOf(l) >= at) ?? levels.at(-1) ?? "";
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

const left = (packs: GlmPack[], id: string) => packs.reduce((sum, p) => (p.unit === "tokens" && p.scope.trim().toLowerCase() === id ? sum + p.remaining : sum), 0);

/** Remember that the provider refused this model. A new pack for it counts again at once. */
export function glmSpent(balance: ApiBalance, model: string, now = Date.now()): ApiBalance["spent"] {
  const id = model.trim().toLowerCase();
  return { ...balance.spent, [id]: { at: now, left: left(balance.packs ?? [], id) } };
}

/** The oldest model with tokens left in a pack of its own, whatever the configured model and level are.
 * A grant selects a model, not a billing account. BigModel decides which of several matching grants it
 * actually debits. Callers handle explicit pins first. */
export function glmPackModel(api: Api, balance: ApiBalance | undefined, now = Date.now(), skip: string[] = []): string | undefined {
  if (!api || !glmPackPriority(api) || !balance?.packs?.length || balance.packError) return;
  const { packs } = balance;
  const age = now - (balance.packAt ?? balance.at);
  if (!Number.isFinite(age) || age < 0 || age >= GLM_PACK_TTL) return;
  const listed = balance.packCatalog && new Set(balance.packCatalog.models.map((m) => m.toLowerCase()));
  const candidates = packs.flatMap((p) => {
    const expires = p.expiresAt ?? Infinity;
    if (p.unit !== "tokens" || !Number.isSafeInteger(p.remaining) || p.remaining <= 0 || !(expires > now)) return [];
    const id = p.scope.trim().toLowerCase();
    const match = version(id);
    // Without /models do not guess about new model families or special-purpose IDs.
    if (!match || !(listed ?? knownChat).has(id) || skip.includes(id)) return [];
    const spent = balance.spent?.[id];
    if (spent && now - spent.at < GLM_SPENT_TTL && left(packs, id) <= spent.left) return [];
    return [{ id, major: Number(match[1]), minor: Number(match[2] || 0), expires }];
  });
  candidates.sort((a, b) => a.major - b.major || a.minor - b.minor || a.expires - b.expires || a.id.localeCompare(b.id, "en"));
  return candidates[0]?.id;
}

/** A configured default is a fallback. A conversation or task pin is final,
 * including a pin to the same model as the configured default. */
export function glmRoutes(agents: AgentDef[], q: Quota, pins: Record<string, string>, efforts: Record<string, string>) {
  const routes: Record<string, { model: string; effort: string }> = Object.create(null);
  for (const a of agents) {
    if (!a.enabled || a.type !== "openai" || !a.openai?.hasKey || pins[a.id]) continue;
    const balance = q.apiBalances?.[a.id];
    const model = glmPackModel(a.openai, balance);
    if (model) routes[a.id] = { model, effort: glmEffort(a.openai.baseUrl, model, efforts[a.id] ?? a.defaultEffort, balance?.packCatalog) };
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
  const times = [
    (q.packAt ?? q.at) + GLM_PACK_TTL,
    ...q.packs.map((p) => p.expiresAt ?? 0),
    ...Object.values(q.spent ?? {}).map((s) => s.at + GLM_SPENT_TTL),
  ];
  return Math.min(Infinity, ...times.filter((t) => t > now));
}
