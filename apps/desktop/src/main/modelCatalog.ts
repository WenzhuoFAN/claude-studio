import type { AgentModelList } from "../shared/types";
import { DEEPSEEK_MODEL, DEEPSEEK_URL } from "../../../../packages/bridge/src/deepseek.ts";

export const OFFICIAL_PROVIDERS = ["deepseek-official", "deepseek-account"];
/** What the app uses without a Harness. */
export const OFFICIAL = { provider: OFFICIAL_PROVIDERS[0], model: DEEPSEEK_MODEL };

export function dshProfileCommand(exe: string, windows = process.platform === "win32") {
  const args = ["--profile", "headless", "--dump-config"];
  if (windows && /\.(cmd|bat)$/i.test(exe)) {
    // cmd /s strips the outer quotes. Keep the inner pair around the executable.
    return { file: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", '""' + exe + '" ' + args.join(" ") + '"'], windowsVerbatimArguments: true };
  }
  return { file: exe, args, windowsVerbatimArguments: false };
}

/** Keep only routing identifiers from the headless profile, never provider credentials. */
export function dshProfile(output: string) {
  const block = output.split(/\r?\n(?=- id:)/).find(b => /^- id: agent-default-model\b/.test(b.trim()));
  const provider = block?.match(/^\s*provider:\s*['"]?([\w.-]+)['"]?\s*$/m)?.[1];
  const model = block?.match(/^\s*model:\s*['"]?([\w.:-]+)['"]?\s*$/m)?.[1];
  return provider && model ? { provider, model } : undefined;
}

export async function deepseekCatalog(profile: ReturnType<typeof dshProfile>, key?: string, query = fetchApiModels): Promise<AgentModelList> {
  const defaultModel = profile?.model;
  const models = [...new Set([...(defaultModel ? [defaultModel] : []), DEEPSEEK_MODEL, "deepseek-v4-pro"])];
  if (!profile) return { models, error: "未能读取 DeepSeek Harness 配置，请检查程序路径" };
  if (profile.provider !== "deepseek-official") return { models: [profile.model], defaultModel, notice: "自定义通道仅显示本机默认模型，也可手动填写" };
  if (!key) return { models, defaultModel, notice: "设置 DeepSeek API Key 后可查询官方模型列表" };
  const list = await query(DEEPSEEK_URL, key);
  // dsh's model override accepts identifiers, not arbitrary API display names.
  const valid = list.models.filter(id => /^[\w.:-]+$/.test(id));
  if (!valid.length) return { models, defaultModel, issue: list.issue, error: list.error || "官方接口未返回可用模型" };
  return { ...list, models: valid, defaultModel };
}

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
