import type { balanceProvider } from "../shared/providers";
import type { ApiBalance } from "../shared/types";

type Provider = NonNullable<ReturnType<typeof balanceProvider>>;
const endpoints: Record<Provider, string> = {
  deepseek: "https://api.deepseek.com/user/balance",
  zhipu: "https://open.bigmodel.cn/api/biz/account/query-customer-account-report",
  moonshot: "https://api.moonshot.cn/v1/users/me/balance",
  "moonshot-intl": "https://api.moonshot.ai/v1/users/me/balance",
  openrouter: "https://openrouter.ai/api/v1/credits",
};

function amount(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value) && Number.isFinite(Number(value))) return value;
  throw new Error("Invalid balance");
}

function parseBalance(provider: Provider, body: any): Omit<ApiBalance, "at"> {
  const data = body?.data;
  switch (provider) {
    case "deepseek":
      if (typeof body?.is_available !== "boolean") break;
      return {
        available: body.is_available,
        balances: (body.balance_infos ?? []).map((b: any) => {
          if (b.currency !== "CNY" && b.currency !== "USD") throw new Error("Invalid currency");
          return { currency: b.currency, total: amount(b.total_balance) };
        }),
      };
    case "zhipu":
      if (body?.success !== true) break;
      return { balances: [{ currency: "CNY", total: amount(data?.availableBalance) }] };
    case "moonshot":
    case "moonshot-intl":
      if (body?.code !== 0) break;
      return { balances: [{ currency: provider === "moonshot" ? "CNY" : "USD", total: amount(data?.available_balance) }] };
    case "openrouter": {
      const left = Number(amount(data?.total_credits)) - Number(amount(data?.total_usage));
      return { balances: [{ currency: "USD", total: amount(Number(left.toFixed(10))) }] };
    }
  }
  throw new Error("Invalid balance response");
}

/** Only forward numeric amounts, currency codes and safe errors. Never pass through upstream text or redirects. */
export async function fetchBalance(provider: Provider, key: string, signal: AbortSignal): Promise<ApiBalance> {
  const failed = (error: string) => ({ balances: [], error, at: Date.now() });
  try {
    const res = await fetch(endpoints[provider], {
      signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      redirect: "error",
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
    });
    if (!res.ok) return failed(`HTTP ${res.status}` + (res.status === 403 ? "，当前 Key 无余额查询权限" : ""));
    try {
      return { ...parseBalance(provider, await res.json()), at: Date.now() };
    } catch {
      return failed("服务商未返回有效余额");
    }
  } catch {
    return failed("连接失败或超时");
  }
}
