// What a provider's error means, and whether asking again can help.
// Zhipu and Kimi answer HTTP 429 alike for a rate limit, an overloaded service, an empty account and
// a plan without the model. Only the first two pass by themselves.
//   https://docs.bigmodel.cn/cn/faq/api-code
//   https://platform.kimi.com/docs/api/errors
//   https://api-docs.deepseek.com/quick_start/error_codes

/** busy passes by itself. The others need money, time until a reset, or another model. */
export type FailureKind = "busy" | "balance" | "quota" | "plan" | "model";
export interface ApiFailure {
  error: string;
  kind?: FailureKind;
  /** seconds the provider asked for */
  after?: number;
}

export const FAILURE_TEXT = {
  balance: "余额不足，或没有这个模型可用的资源包。",
  quota: "额度用尽。",
  plan: "套餐已到期或不含这个模型，请更换模型或续订。",
  model: "模型不存在、已下线或账号无权使用，请在设置里更换模型。",
};

const BALANCE = /欠费|余额不足|insufficient[ _-]?(?:balance|quota|credits)|exceeded_current_quota|exceeded your current quota/i;
const QUOTA = /使用上限|usage limit reached|limit exhausted|\bTPD\b/i;
const BUSY = /overload|rate[ _-]?limit|too many requests|try again|temporar|unavailable|稍后|访问量过大|速率限制|繁忙/i;

/** status is undefined for an error inside a stream that had started with HTTP 200. */
export function apiError(status: number | undefined, body: any, statusText = "", retryAfter?: string | null): ApiFailure {
  const e = body?.error;
  const message = String(e?.message ?? (typeof e === "string" ? e : "")).trim() || statusText;
  const code = e?.code ?? e?.type;
  const all = [message, e?.code, e?.type].join(" ");
  const zhipu = Number(e?.code);
  const seconds = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) : Math.ceil((Date.parse(retryAfter ?? "") - Date.now()) / 1000);
  const after = Number.isSafeInteger(seconds) && seconds >= 0 ? seconds : undefined;
  let kind: FailureKind | undefined;
  if ((zhipu >= 1308 && zhipu <= 1321 && ![1309, 1311, 1313, 1314, 1315].includes(zhipu)) || (status === 429 && QUOTA.test(all))) kind = "quota";
  else if (status === 402 || zhipu === 1113 || BALANCE.test(all)) kind = "balance";
  else if ([1309, 1311, 1314, 1315].includes(zhipu)) kind = "plan";
  // A 404 without the provider's own error is a wrong address, not a missing model.
  else if ((status === 404 && e) || [1211, 1212, 1220, 1221, 1222].includes(zhipu)) kind = "model";
  else if (zhipu === 1313) kind = undefined;
  else if (status === undefined ? [1200, 1230, 1234, 1302, 1305].includes(zhipu) || BUSY.test(all) : [408, 429, 500, 502, 503, 504, 529].includes(status)) kind = "busy";
  const where = status === undefined ? "接口中途报错" : `HTTP ${status}` + (status === 429 && after !== undefined ? " Retry-After: " + after : "");
  const label = kind && kind !== "busy" ? FAILURE_TEXT[kind] : "";
  return { error: `${where}: ${label}${message.slice(0, 300)}${code ? ` [${String(code).slice(0, 60)}]` : ""}`, kind, after };
}

/** Waits between attempts, in ms. Together they outlast a per-minute limit. */
export const RETRY_DELAYS = [2_000, 5_000, 12_000, 25_000, 30_000];
/** An answer that broke off has already cost tokens. */
export const MAX_REPEATS = 2;
/** A longer Retry-After is reported instead, so that the lead can choose someone else. */
const LONGEST_WAIT = 60_000;

/** How long to wait after n retries, or nothing when asking again cannot help in time. */
export function retryDelay(n: number, after: number | undefined, remainingMs: number): number | undefined {
  if (n >= RETRY_DELAYS.length) return;
  // Members that were refused together should not come back together.
  const wait = Math.max(RETRY_DELAYS[n] * (0.8 + Math.random() * 0.4), (after ?? 0) * 1000);
  if (wait <= LONGEST_WAIT && wait + 1_000 < remainingMs) return wait;
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done);
  });
}
