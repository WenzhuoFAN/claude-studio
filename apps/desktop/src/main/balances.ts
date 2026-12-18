import type { balanceProvider } from "../shared/providers";
import type { ApiBalance, GlmPack } from "../shared/types";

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

function query(url: string, key: string, signal: AbortSignal) {
  return fetch(url, { signal, redirect: "error", headers: { Authorization: `Bearer ${key}`, Accept: "application/json" } });
}

async function fetchFunds(provider: Provider, key: string, signal: AbortSignal): Promise<ApiBalance> {
  const failed = (error: string) => ({ balances: [], error, at: Date.now() });
  try {
    const res = await query(endpoints[provider], key, signal);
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

// BigModel's finance API returns Beijing wall times without a timezone.
function packTime(value: unknown) {
  if (value == null || value === "") return;
  if (typeof value !== "string") throw new Error("Invalid pack date");
  const time = Date.parse(/[zZ]$|[+-]\d\d:?\d\d$/.test(value) ? value : value.replace(" ", "T") + "+08:00");
  if (!Number.isFinite(time)) throw new Error("Invalid pack date");
  return time;
}

function parsePack(row: any, now: number): GlmPack | undefined {
  if (!row || typeof row !== "object") throw new Error("Invalid pack");
  if (row.status != null && row.status !== "EFFECTIVE") return;
  if (row.displayStatus != null && row.displayStatus !== "ACTIVE") return;
  const expiresAt = packTime(row.expirationTime ?? row.packageExpirationTime);
  if ((expiresAt ?? Infinity) <= now || (packTime(row.effectiveTime) ?? 0) > now) return;
  const remaining = Number(amount(row.availableBalance ?? row.tokenBalance));
  if (!Number.isSafeInteger(remaining) || remaining < 0) throw new Error("Invalid pack balance");
  if (!remaining) return;
  const unit = row.consumeType === "TOKENS" ? "tokens" : row.consumeType === "TIMES" ? "次" : undefined;
  if (!unit) throw new Error("Invalid pack unit");

  // A model-specific grant cannot be spent on every GLM model. Keep grants
  // distinct even when they share a model, as each has its own expiration.
  const model = typeof row.suitableModel === "string" ? row.suitableModel.trim().toLowerCase() : "";
  let scope = "其他专属";
  if (/^glm-\d[\w.-]{0,40}$/.test(model)) scope = model;
  else if (unit === "次" && model.split(",").every((m: string) => /^search-[\w-]+$/.test(m.trim()))) scope = "搜索";
  else if (unit === "tokens" && /所有按\s*tokens?\s*计费的基础模型/i.test(row.suitableScene)) scope = "通用";
  else if (unit === "次" && /所有按次计费的基础模型/.test(row.suitableScene)) scope = "基础模型";
  return { scope, remaining, unit, expiresAt };
}

async function fetchPacks(key: string, signal: AbortSignal): Promise<Pick<ApiBalance, "packs" | "packError">> {
  const packs: GlmPack[] = [];
  const ids = new Set<string>();
  const now = Date.now();
  let seen = 0;
  const invalid = { packError: "服务商未返回完整的资源包列表" };
  try {
    for (let page = 1; page <= 10; page++) {
      const url = `https://open.bigmodel.cn/api/biz/tokenAccounts/list/my?pageNum=${page}&pageSize=100&filterEnabled=true`;
      const res = await query(url, key, signal);
      if (!res.ok) return { packError: "HTTP " + res.status };
      const body = await res.json();
      if (body?.code !== 200 || !Array.isArray(body.rows) || body.rows.length > 100) return invalid;
      const total = Number(amount(body.total));
      if (!Number.isSafeInteger(total) || total < seen + body.rows.length) return invalid;
      for (const row of body.rows) {
        if (row?.id != null) {
          const id = String(row.id);
          if (ids.has(id)) return invalid;
          ids.add(id);
        }
        const pack = parsePack(row, now);
        if (pack) packs.push(pack);
      }
      seen += body.rows.length;
      if (seen === total) return { packs };
      if (!body.rows.length) return invalid;
    }
    return invalid;
  } catch {
    return signal.aborted ? { packError: "资源包查询超时或取消" } : { packError: "资源包查询失败" };
  }
}

/** Only forward safe amounts, scope labels and errors. Never pass through upstream payloads or redirects. */
export async function fetchBalance(provider: Provider, key: string, signal: AbortSignal): Promise<ApiBalance> {
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
  const funds = fetchFunds(provider, key, timeout);
  if (provider !== "zhipu") return funds;
  const [balance, resources] = await Promise.all([funds, fetchPacks(key, timeout)]);
  return { ...balance, ...resources };
}
