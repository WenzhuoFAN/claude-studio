import type { AgentDef } from "../../shared/types";
import { providerFor, validProviderLogo } from "../../shared/providers";
import { isAgyAgent } from "../../shared/groups";
import { WorkspaceIcon } from "./WorkspaceIcon";

import arkMark from "./brand/ark.svg";
import claudeMark from "./brand/claude.svg";
import deepseekMark from "./brand/deepseek.svg";
import geminiMark from "./brand/gemini.svg";
import groqMark from "./brand/groq.svg";
import hunyuanMark from "./brand/hunyuan.svg";
import kimiMark from "./brand/kimi.svg";
import lmstudioMark from "./brand/lmstudio.svg";
import minimaxMark from "./brand/minimax.svg";
import mistralMark from "./brand/mistral.svg";
import ollamaMark from "./brand/ollama.svg";
import openaiMark from "./brand/openai.svg";
import openrouterMark from "./brand/openrouter.svg";
import qianfanMark from "./brand/qianfan.svg";
import qwenMark from "./brand/qwen.svg";
import siliconflowMark from "./brand/siliconflow.svg";
import stepfunMark from "./brand/stepfun.svg";
import togetherMark from "./brand/together.svg";
import xaiMark from "./brand/xai.svg";
import zaiMark from "./brand/zai.svg";
import zhipuMark from "./brand/zhipu.svg";

const assets: Record<string, string> = {
  ark: arkMark,
  claude: claudeMark,
  deepseek: deepseekMark,
  gemini: geminiMark,
  groq: groqMark,
  hunyuan: hunyuanMark,
  kimi: kimiMark,
  lmstudio: lmstudioMark,
  minimax: minimaxMark,
  mistral: mistralMark,
  ollama: ollamaMark,
  openai: openaiMark,
  openrouter: openrouterMark,
  qianfan: qianfanMark,
  qwen: qwenMark,
  siliconflow: siliconflowMark,
  stepfun: stepfunMark,
  together: togetherMark,
  xai: xaiMark,
  zai: zaiMark,
  zhipu: zhipuMark,
};
const aliases: Record<string, string> = {
  codex: "openai", moonshot: "kimi", "moonshot-intl": "kimi",
  "qwen-intl": "qwen", "minimax-intl": "minimax",
};
export function providerLogo(base?: string, brand?: string) {
  const key = brand || providerFor(base)?.key || (base?.replace(/\/+$/, "") === "https://api.deepseek.com/v1" ? "deepseek" : "");
  return Object.hasOwn(assets, aliases[key] ?? key) ? assets[aliases[key] ?? key] : undefined;
}

/** Native adapters have fixed provider marks. API agents keep their selected logo. */
export function defaultAgentLogo(id: string) {
  return ["claude", "codex", "deepseek", "gemini"].includes(id) ? providerLogo(undefined, id) : undefined;
}

export function AgentLogo({ id, a }: { id: string; a?: AgentDef }) {
  const brand = id === "claude" || id === "codex" ? id : a?.builtin === "deepseek" ? "deepseek" : a && isAgyAgent(a) ? "gemini" : a?.brand;
  const logo = (!a?.builtin || a.type === "openai") && validProviderLogo(a?.logo) ? a.logo : defaultAgentLogo(id) ?? providerLogo(a?.openai?.baseUrl, brand);
  return logo ? <img className="chip-logo" src={logo} alt="" /> : <WorkspaceIcon name="settings" size={18} />;
}
