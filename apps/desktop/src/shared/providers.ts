// 「添加智能体」里的服务商目录：选一个就填好接口地址、名称、颜色和推荐模型，用户只需粘贴 API Key。
// 模型列表优先用接口自己的 GET /models 实时检测；models 只是检测失败时的备选。
// 地址核对于 2026-12（各家官方文档）。

export type ProviderGroup = "cn" | "global" | "local";

export interface ProviderPreset {
  key: string;
  label: string;
  group: ProviderGroup;
  baseUrl: string;
  color: string;
  /** 推荐的默认模型（检测到列表后，模型名为空时优先选它） */
  model?: string;
  /** 检测不到模型列表时给出的备选 */
  models?: string[];
  /** 申请 API Key 的页面 */
  keyUrl?: string;
  /** 本地服务不需要 Key */
  noKey?: boolean;
  note?: string;
}

export const PROVIDERS: ProviderPreset[] = [
  // ---------------------------------------------------------------- 国内
  { key: "deepseek", label: "DeepSeek", group: "cn", baseUrl: "https://api.deepseek.com", color: "#4D6BFE", model: "deepseek-v4-pro", models: ["deepseek-v4-pro", "deepseek-flash"], keyUrl: "https://platform.deepseek.com/api_keys" },
  { key: "zhipu", label: "智谱 GLM", group: "cn", baseUrl: "https://open.bigmodel.cn/api/paas/v4", color: "#3859FF", model: "glm-5.4", models: ["glm-5.4", "glm-5.3-flash", "glm-5.3-flashx", "glm-5.2"], keyUrl: "https://open.bigmodel.cn/usercenter/apikeys" },
  { key: "moonshot", label: "Kimi（月之暗面）", group: "cn", baseUrl: "https://api.moonshot.cn/v1", color: "#1F1F1F", model: "kimi-k3.1-pro", models: ["kimi-k3.1-pro", "kimi-k3.1-pro-highspeed", "kimi-k3", "kimi-k3.2-flash"], keyUrl: "https://platform.moonshot.cn/console/api-keys" },
  { key: "qwen", label: "通义千问（阿里云百炼）", group: "cn", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", color: "#615CED", model: "qwen-plus", models: ["qwen4-max", "qwen-plus", "qwen-flash"], keyUrl: "https://bailian.console.aliyun.com/", note: "北京地域的 Key；国际站 Key 请选「Qwen 国际站」" },
  { key: "ark", label: "豆包（火山方舟）", group: "cn", baseUrl: "https://ark.cn-beijing.volces.com/api/v3", color: "#3370FF", models: ["doubao-seed-1-8-251228", "doubao-seed-code-preview-251028", "deepseek-v3-2-251201", "kimi-k2-5-260127", "glm-4-7-251222"], keyUrl: "https://console.volcengine.com/ark", note: "先在方舟控制台开通模型；模型名填模型 ID 或接入点 ID（ep-…）" },
  { key: "minimax", label: "MiniMax", group: "cn", baseUrl: "https://api.minimax.cn/v1", color: "#F23F5D", model: "MiniMax-M4", models: ["MiniMax-M4", "MiniMax-M4-Highspeed", "MiniMax-M3.1-Flash", "MiniMax-M3"], keyUrl: "https://platform.minimax.cn/" },
  { key: "siliconflow", label: "硅基流动 SiliconFlow", group: "cn", baseUrl: "https://api.siliconflow.cn/v1", color: "#7C3AED", keyUrl: "https://cloud.siliconflow.cn/account/ak", note: "聚合平台：模型名带厂商前缀，如 deepseek-ai/…" },
  { key: "hunyuan", label: "腾讯混元", group: "cn", baseUrl: "https://api.hunyuan.cloud.tencent.com/v1", color: "#0052D9", keyUrl: "https://console.cloud.tencent.com/hunyuan/api-key" },
  { key: "qianfan", label: "百度千帆（文心）", group: "cn", baseUrl: "https://qianfan.baidubce.com/v2", color: "#2932E1", keyUrl: "https://console.bce.baidu.com/qianfan/" },
  { key: "stepfun", label: "阶跃星辰", group: "cn", baseUrl: "https://api.stepfun.com/v1", color: "#00C2A8", keyUrl: "https://platform.stepfun.com/" },
  // ---------------------------------------------------------------- 海外
  { key: "openai", label: "OpenAI", group: "global", baseUrl: "https://api.openai.com/v1", color: "#10A37F", keyUrl: "https://platform.openai.com/api-keys" },
  { key: "gemini", label: "Google Gemini（API Key）", group: "global", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", color: "#4285F4", model: "gemini-3.8-flash", keyUrl: "https://aistudio.google.com/apikey", note: "AI Studio 的 API Key；Google 订阅请用内置的 Gemini" },
  { key: "openrouter", label: "OpenRouter", group: "global", baseUrl: "https://openrouter.ai/api/v1", color: "#6467F2", keyUrl: "https://openrouter.ai/keys", note: "聚合平台：模型名形如 厂商/模型" },
  { key: "xai", label: "xAI Grok", group: "global", baseUrl: "https://api.x.ai/v1", color: "#111111", keyUrl: "https://console.x.ai/" },
  { key: "groq", label: "Groq", group: "global", baseUrl: "https://api.groq.com/openai/v1", color: "#F55036", keyUrl: "https://console.groq.com/keys" },
  { key: "mistral", label: "Mistral", group: "global", baseUrl: "https://api.mistral.ai/v1", color: "#FA520F", keyUrl: "https://console.mistral.ai/api-keys" },
  { key: "together", label: "Together AI", group: "global", baseUrl: "https://api.together.xyz/v1", color: "#0F6FFF", keyUrl: "https://api.together.ai/settings/api-keys" },
  { key: "zai", label: "Z.ai（智谱国际站）", group: "global", baseUrl: "https://api.z.ai/api/paas/v4", color: "#3859FF", model: "glm-5.4", models: ["glm-5.4", "glm-5.2", "glm-5.3-flash"], keyUrl: "https://z.ai/manage-apikey/apikey-list" },
  { key: "moonshot-intl", label: "Kimi 国际站", group: "global", baseUrl: "https://api.moonshot.ai/v1", color: "#1F1F1F", model: "kimi-k3.1-pro", models: ["kimi-k3.1-pro", "kimi-k3.1-pro-highspeed", "kimi-k3", "kimi-k3.2-flash"], keyUrl: "https://platform.moonshot.ai/console/api-keys" },
  { key: "qwen-intl", label: "Qwen 国际站", group: "global", baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", color: "#615CED", model: "qwen-plus", models: ["qwen4-max", "qwen-plus", "qwen-flash"], keyUrl: "https://modelstudio.console.alibabacloud.com/" },
  { key: "minimax-intl", label: "MiniMax 国际站", group: "global", baseUrl: "https://api.minimax.io/v1", color: "#F23F5D", model: "MiniMax-M4", models: ["MiniMax-M4", "MiniMax-M4-Highspeed", "MiniMax-M3.1-Flash", "MiniMax-M3"], keyUrl: "https://platform.minimax.io/" },
  // ---------------------------------------------------------------- 本地
  { key: "ollama", label: "Ollama（本机）", group: "local", baseUrl: "http://127.0.0.1:11434/v1", color: "#555555", noKey: true, note: "先在本机运行 Ollama 并拉取模型" },
  { key: "lmstudio", label: "LM Studio（本机）", group: "local", baseUrl: "http://127.0.0.1:1234/v1", color: "#6C5CE7", noKey: true, note: "在 LM Studio 里打开本地服务器" },
];

export const PROVIDER_GROUPS: { group: ProviderGroup; label: string }[] = [
  { group: "cn", label: "国内" },
  { group: "global", label: "海外 / 国际站" },
  { group: "local", label: "本机" },
];

const norm = (u: string) => u.trim().replace(/\/+$/, "").toLowerCase();

/** 已有智能体的接口地址属于哪个服务商（编辑时用来显示「获取 Key」链接）。 */
export function providerFor(baseUrl: string | undefined): ProviderPreset | undefined {
  if (!baseUrl) return undefined;
  const b = norm(baseUrl);
  return PROVIDERS.find((p) => norm(p.baseUrl) === b);
}

/** 检测到列表后，模型名为空时选哪个：推荐模型 > 备选里第一个出现的；都没有就留空让用户选。 */
export function pickModel(p: ProviderPreset | undefined, found: string[]): string {
  for (const m of [p?.model, ...(p?.models ?? [])]) if (m && found.includes(m)) return m;
  return "";
}

/** Kimi's K2 models, from https://platform.kimi.com/docs/models. Saved choices are kept: another model costs
 * a different price, so the user decides. */
export function retiredModel(baseUrl: string | undefined, model: string): string | undefined {
  const p = providerFor(baseUrl);
  if (p?.key !== "moonshot" && p?.key !== "moonshot-intl") return;
  const m = model.trim().toLowerCase();
  const next = "请改选 " + p.model + " 等新模型，价格以官网为准";
  if (/^kimi-k2\.(?:6|7-code)(?:-|$)/.test(m)) return `Kimi 官方预计 2026 年 12 月底下线 ${model.trim()}，${next}`;
  if (/^kimi-k2(?:\.5)?(?:-|$)/.test(m)) return `Kimi 官方已下线 ${model.trim()}，${next}`;
}

/** Credentials are scoped to a specific API address. URL paths can be case sensitive. */
export function sameEndpoint(saved?: string, draft?: string): boolean {
  const clean = (s?: string) => s?.trim().replace(/\/+$/, "");
  return !!clean(saved) && clean(saved) === clean(draft);
}

/** Only exact API base URLs qualify for automatic balance requests. */
export function balanceProvider(baseUrl?: string) {
  if (sameEndpoint(baseUrl, "https://api.deepseek.com/v1")) return "deepseek";
  const p = providerFor(baseUrl);
  if (!p || !sameEndpoint(baseUrl, p.baseUrl)) return;
  switch (p.key) {
    case "deepseek":
    case "zhipu":
    case "moonshot":
    case "moonshot-intl":
    case "openrouter":
      return p.key;
  }
}

/** Custom toolbar logos are small PNG images created by the editor, never remote image URLs or SVG markup. */
export function validProviderLogo(value: unknown): value is string {
  return typeof value === "string" && value.length <= 180_000 && /^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/=]+$/.test(value);
}
