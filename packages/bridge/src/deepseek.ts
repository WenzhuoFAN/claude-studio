// DeepSeek works through its official API, so nobody has to install another program.
// The stored entry stays the built-in member it always was: work groups, conversations and
// synced settings keep pointing at "deepseek". Only the running copy gets an endpoint.
// The user's own DeepSeek Harness (dsh) remains an engine that can be chosen per device.
import type { AgentDef } from "./registry.js";

export const DEEPSEEK_URL = "https://api.deepseek.com";
export const DEEPSEEK_MODEL = "deepseek-flash";

export function deepseekApi(def: AgentDef): AgentDef {
  if (def.builtin !== "deepseek") return def;
  return {
    ...def,
    type: "openai",
    canEdit: true,
    canRun: true,
    openai: { baseUrl: DEEPSEEK_URL, model: def.defaultModel?.trim() || DEEPSEEK_MODEL, projectAccess: "run" },
  };
}
