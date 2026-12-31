import type { AgentDef, ApiBuiltin } from "../../../../packages/bridge/src/registry";
import { PROVIDERS } from "./providers.ts";

/** DeepSeek is stored as its own kind of member (see bridge/src/deepseek.ts). */
export const DEEPSEEK_ROLE = "更便宜：样板代码、单元测试、文档、第二意见代码评审；能在沙箱里跑构建/测试命令（受 Claude 监管）";

/** First provider is the default for a new card. Existing accounts keep their endpoint and model. */
export const API_BUILTINS: { id: ApiBuiltin; name: string; providers: string[]; role: string }[] = [
  { id: "glm", name: "GLM", providers: ["zhipu", "zai"], role: "适合软件工程、长程编程任务、故障排查和代码审查。" },
  { id: "kimi", name: "Kimi（月之暗面）", providers: ["moonshot", "moonshot-intl"], role: "适合通读长文档、分析项目代码、编写测试和审查方案。" },
];

export function isApiBuiltinId(id: unknown): id is ApiBuiltin {
  return API_BUILTINS.some(b => b.id === id);
}

export function isApiBuiltin(a?: AgentDef): a is AgentDef & { type: "openai"; builtin: ApiBuiltin } {
  return a?.type === "openai" && isApiBuiltinId(a.builtin);
}

export function needsApiKey(a?: AgentDef): boolean {
  return isApiBuiltin(a) && !a.openai?.hasKey;
}

const origins = new Map(PROVIDERS.map(p => [new URL(p.baseUrl).origin, p.key]));

/** Recognize alternate official API paths and explicitly branded gateways. A model or name alone
 * is not enough, and a known third-party host wins over a conflicting logo selection. */
export function legacyApiBuiltin(a: AgentDef): ApiBuiltin | undefined {
  if (a.type !== "openai" || !a.openai?.baseUrl) return;
  let origin;
  try { origin = new URL(a.openai.baseUrl).origin; } catch { return; }
  // A local service may use a provider's logo without needing any credentials.
  const provider = origins.get(origin) ?? (a.openai.hasKey ? a.brand : undefined);
  return provider ? API_BUILTINS.find(b => b.providers.includes(provider))?.id : undefined;
}
