// Use only local transcripts, stub processes and stub balance responses.
import { test, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";
import { calls, registrations } from "./fake-leads.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-quota-"));
const main = new URL("../src/main/", import.meta.url);
const fake = new URL("./fake-leads.mjs", import.meta.url).href;
const moduleText = (source) => "data:text/javascript," + encodeURIComponent(source);
const paths = moduleText('export {locateClaude} from "' + fake + '";export const DATA=' + JSON.stringify(root));
const locate = moduleText('export {locateAgy,locateCodex} from "' + fake + '";export const deepseekKey=()=>process.env.TEST_STUDIO_KEY');
const hook = registerHooks({
  resolve(id, context, next) {
    if (context.parentURL?.startsWith(main.href)) {
      if (id === "./paths") return { url: paths, shortCircuit: true };
      if (id === "node:child_process") return { url: fake, shortCircuit: true };
      if (id.endsWith("bridge/src/locate")) return { url: locate, shortCircuit: true };
      if (id.startsWith(".")) return { url: new URL(id.replace(/(\.ts)?$/, ".ts"), context.parentURL).href, shortCircuit: true };
    }
    return next(id, context);
  },
});
const { QuotaTracker, CODEX_FRESH_MS, shownRefreshMinutes } = await import(new URL("quota.ts", main));
const { memberState } = await import(new URL("memberstatus.ts", main));
const { forgetAgyStatus } = await import(new URL("antigravity.ts", main));
process.env.CODEX_HOME = root;
delete process.env.MAO_DEMO_MODE;
const cache = path.join(root, "quota.json");
const auth = path.join(root, "auth.json");
after(() => {
  hook.deregister();
  fs.rmSync(root, { recursive: true, force: true });
});
afterEach(() => {
  for (const f of [cache, auth]) fs.rmSync(f, { force: true });
  for (const c of calls) c.close();
  calls.length = 0;
  registrations.length = 0;
  delete process.env.TEST_STUDIO_KEY;
});

const info = (utilization) => ({ unifiedWindows: { five_hour: { utilization, resetsAt: Math.ceil(Date.now() / 1000) + 3600 } } });
const record = (n) => JSON.stringify({ type: "rate_limit_event", rate_limit_info: info(n) });
test("a refresh queued during desktop shutdown never calls methods on a destroyed window", () => {
  const destroyed = () => { throw new Error("Object has been destroyed"); };
  const closed = { isDestroyed: () => true, isVisible: destroyed, isMinimized: destroyed, isFocused: destroyed };
  for (const expired of [true, false]) {
    assert.equal(shownRefreshMinutes(null, expired, 0), Infinity);
    assert.equal(shownRefreshMinutes(closed, expired, 0), Infinity);
  }
  const open = { isDestroyed: () => false, isVisible: () => true, isMinimized: () => false, isFocused: () => true };
  assert.equal(shownRefreshMinutes(open, true, 2), 1);
  assert.equal(shownRefreshMinutes(open, true, 3), 5);
  assert.equal(shownRefreshMinutes(open, false, 0), 5);
  assert.equal(shownRefreshMinutes({ ...open, isFocused: () => false, isMinimized: () => true }, true, 0), Infinity);
});

function transcript(text) {
  const log = path.join(root, "claude.jsonl");
  fs.writeFileSync(log, text);
  fs.utimesSync(log, 1000, 1000);
  return log;
}

test("after a switch of the sign-in, a reading of the previous Claude account is dropped", async () => {
  const tracker = new QuotaTracker();
  tracker.fromClaudeEvent(info(0.7));
  void tracker.refreshClaude();
  const before = registrations.length;
  const late = tracker.reading.claude;
  tracker.loginChanged("claude");
  assert.equal(tracker.q.claude, undefined);
  assert.notEqual(tracker.reading.claude, late, "The new account is read at once");
  assert.ok(registrations.length + calls.length > before);
  for (const r of registrations.slice(0, before)) r.finish?.(null, "");
  await late;
  assert.equal(tracker.q.claude, undefined);
  assert.ok(tracker.reading.claude, "The late answer must not end the new reading");
});

test("an old Claude limit keeps its original time on disk, on screen and after restart", async () => {
  const tracker = new QuotaTracker();
  let shown;
  tracker.on("changed", (q) => {
    shown = q.claude?.at;
  });
  await tracker.seedClaudeFromLogs([transcript(record(1))]);
  assert.equal(shown, 1000000);
  const restored = new QuotaTracker();
  assert.equal(restored.q.claude.at, 1000000);
  assert.ok(memberState("claude", { installed: () => true, auth: () => ({}), quota: () => restored.q }).ok);
});

test("restore the latest complete limit before a torn line, without replacing a newer live update", async () => {
  const tracker = new QuotaTracker();
  const file = transcript(record(0.2) + "\n" + "字".repeat(90000) + "\n" + record(0.7) + '\n{"type":"rate_limit_event",');
  await tracker.seedClaudeFromLogs([file]);
  assert.equal(tracker.q.claude?.short.usedPercent, 70);
  delete tracker.q.claude;
  const pending = tracker.seedClaudeFromLogs([file]);
  tracker.fromClaudeEvent(info(0.1));
  await pending;
  assert.equal(tracker.q.claude.short.usedPercent, 10);
});

test("Codex early close or broken input settles promptly and permits a retry", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const tracker = new QuotaTracker();
  for (const event of ["close", "pipe"]) {
    let done = false;
    const pending = tracker.refreshCodex().then(() => {
      done = true;
    });
    const c = calls.at(-1);
    if (event === "close") c.close(1);
    else c.stdin.emit("error", new Error("EPIPE"));
    await Promise.resolve();
    assert.ok(done);
    await pending;
  }
  assert.equal(calls.length, 2);
});

test("a late Codex reading cannot be attributed to a different signed-in account", async () => {
  const tracker = new QuotaTracker();
  const pending = tracker.refreshCodex();
  fs.writeFileSync(auth, "{}");
  const result = { id: 2, result: { rateLimits: { primary: { usedPercent: 100 } } } };
  calls[0].line(result);
  await pending;
  assert.equal(tracker.q.codex, undefined);
  const fresh = tracker.refreshCodex();
  calls[1].line(result);
  await fresh;
  assert.equal(tracker.q.codex.short.usedPercent, 100);
  calls[0].line({ id: 2, error: {} });
  assert.equal(tracker.q.codex.short.usedPercent, 100);

  // The server may be out of reach for a moment. Only another account makes the last numbers wrong.
  const failing = async () => {
    const pending = tracker.refreshCodex();
    calls.at(-1).line({ id: 2, error: { message: "failed to fetch" } });
    await pending;
  };
  await failing();
  assert.equal(tracker.q.codex.short.usedPercent, 100);
  fs.utimesSync(auth, 2000, 2000);
  await failing();
  assert.equal(tracker.q.codex, undefined);
});

/** What Claude Code answers to `get_usage`, among other lines. Windows as [used, precise, resets in ms]. */
const reply = (response) => [
  { type: "system", subtype: "ui_invalidate" },
  { type: "control_response", response: { subtype: "success", request_id: "initialize", response: { models: [] } } },
  { type: "control_response", response: { request_id: "get_usage", subtype: "success", ...response } },
].map(line => JSON.stringify(line)).join("\n") + "\n";
const planUsage = (five_hour, seven_day, more) => {
  const win = (w) => w && { utilization: w[0], utilization_precise: w[1], resets_at: w[2] ? new Date(Date.now() + w[2]).toISOString() : null };
  return reply({ response: { subscription_type: "pro", rate_limits_available: true, rate_limits: { five_hour: win(five_hour), seven_day: win(seven_day), seven_day_opus: null, model_scoped: [] }, behaviors: null, ...more } });
};

test("Claude's limits are read without a conversation, and a failed reading keeps the last ones", async () => {
  const tracker = new QuotaTracker();
  const read = async (stdout) => {
    const pending = tracker.refreshClaude();
    const asked = registrations.at(-1);
    assert.equal(asked.exe, "fake-claude");
    asked.finish(null, stdout, "");
    await pending;
    return tracker.q.claude;
  };
  // Nothing was ever read: say why, also for a version that does not know the question yet.
  for (const [answer, label] of [
    [reply({ subtype: "error", error: "Unsupported control request subtype: get_usage" }), "额度暂无数据"],
    ["", "额度读取失败"],
    ['{"type":"control_response","response":{"request_id":"get_usage"', "额度读取失败"],
    [planUsage(null, null, { rate_limits: null }), "额度读取失败"],
    [planUsage(null, null, { rate_limits: null, rate_limits_available: false }), "暂无额度信息"],
    [planUsage(null, null), "暂无额度信息"],
  ]) {
    const { failed, ...rest } = await read(answer);
    assert.deepEqual(rest, { shortLabel: "5 小时", at: 0 }, label);
    assert.equal(failed.label, label);
    assert.ok(failed.reason);
  }
  const good = await read(planUsage([34, 33.1, 3600_000], [61, 60.72, 5 * 864e5]));
  assert.deepEqual(usedUp(good), [33.1, 60.7]);
  assert.ok(good.short.resetsAt > Date.now() && good.plan === "pro" && !good.failed);
  const { failed, ...kept } = await read("");
  assert.deepEqual(kept, good);
  assert.ok(failed);

  // An untouched limit has no reset time. One that is used up can read just under 100 in the precise number.
  assert.deepEqual(usedUp(await read(planUsage([0, undefined], [100, 99.96, 3600_000]))), [0, 100]);
  assert.equal(memberState("claude", { installed: () => true, auth: () => ({}), quota: () => tracker.q }).ok, false);
  assert.equal(calls.length, 0, "No conversation was started");
});

test("what a conversation reports about Claude's limits saves asking for them", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const tracker = new QuotaTracker();
  const asks = () => {
    const before = registrations.length;
    tracker.refreshIfStale("claude", 2 * 60_000);
    return registrations.length > before;
  };
  tracker.fromClaudeEvent(info(0.4));
  assert.equal(asks(), false);
  t.mock.timers.tick(2 * 60_000 + 1);
  assert.equal(asks(), true);
  const pending = tracker.refreshClaude();
  assert.equal(registrations.length, 1, "The reading that goes on is shared");
  registrations[0].finish(null, planUsage([41, 41.2, 3600_000], [10, 9.8, 864e5]), "");
  await pending;
  assert.deepEqual(usedUp(tracker.q.claude), [41.2, 9.8]);
  tracker.fromClaudeEvent(info(0.45));
  assert.equal(tracker.q.claude.short.usedPercent, 45);
});

/** What `agy usage --json` prints. A limit nothing was used of yet has no reset time. */
const usage = (short, weekly, resetIn = 3600_000) => JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [
  { name: "Gemini Models", buckets: [
    { id: "gemini-weekly", window: "weekly", remaining_fraction: weekly, reset_time: new Date(Date.now() + 2 * 864e5).toISOString() },
    { id: "gemini-5h", window: "5h", ...short, reset_time: new Date(Date.now() + resetIn).toISOString() }] },
  { name: "Claude and GPT models", buckets: [{ id: "3p-weekly", window: "weekly", remaining_fraction: 1 }, { id: "3p-5h", window: "5h", remaining_fraction: 1 }] },
] } } }) + "\n";
const usedUp = (q) => [q.short?.usedPercent, q.weekly?.usedPercent];

test("a Gemini reading that fails keeps the last numbers, also after a restart, and says why", async () => {
  const tracker = new QuotaTracker();
  const read = async (...answer) => {
    const pending = tracker.refreshGemini();
    registrations.at(-1).finish(...answer);
    await pending;
    return tracker.q.gemini;
  };
  // Nothing was ever read: say what is wrong instead of just showing no numbers.
  const offline = [Object.assign(new Error("exit 1"), { code: 1 }), "", "Error: retrieving quota summary: context deadline exceeded\n"];
  assert.deepEqual(await read(...offline), { shortLabel: "5 小时", at: 0, failed: { label: "额度读取失败", reason: "retrieving quota summary: context deadline exceeded" } });
  assert.equal(new QuotaTracker().q.gemini, undefined);

  const good = await read(null, usage({ remaining_fraction: 0.7 }, 0.58), "");
  assert.deepEqual(usedUp(good), [30, 42]);
  assert.equal(good.failed, undefined);
  for (const [answer, label] of [
    [offline, "额度读取失败"],
    [[Object.assign(new Error("exit 1"), { code: 1 }), "", "Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n"], "未登录"],
    [[Object.assign(new Error("timeout"), { killed: true }), "", ""], "额度读取失败"],
    [[null, '{"status":"SUCCESS","command":{"data":{"groups":[]}}}', ""], "暂无额度信息"],
    [[null, "not JSON", ""], "暂无额度信息"],
  ]) {
    const { failed, ...kept } = await read(...answer);
    assert.deepEqual(kept, good, label);
    assert.equal(failed.label, label);
    assert.ok(failed.reason);
  }
  assert.deepEqual(new QuotaTracker().q.gemini, good);
  assert.deepEqual(usedUp(await read(null, usage({ remaining_fraction: 0 }, 0.5), "")), [100, 50]);
  assert.equal(tracker.q.gemini.failed, undefined);
});

test("Gemini's limits are read once more when everything is to be checked again during a reading", async () => {
  const tracker = new QuotaTracker();
  const pending = tracker.refreshGemini();
  forgetAgyStatus(); // 「重新检测」, or signed in as somebody else
  registrations[0].finish(null, usage({ remaining_fraction: 0.1 }, 0.1), "");
  while (registrations.length < 2) await new Promise(setImmediate);
  assert.equal(tracker.q.gemini, undefined, "This may be the account from before");
  registrations[1].finish(null, usage({ remaining_fraction: 0.9 }, 0.8), "");
  await pending;
  assert.deepEqual(usedUp(tracker.q.gemini), [10, 20]);
  assert.equal(registrations.length, 2);
});

test("a disabled Gemini limit is not shown as untouched", async () => {
  const tracker = new QuotaTracker();
  const pending = tracker.refreshGemini();
  registrations[0].finish(null, usage({ remaining_fraction: 1, disabled: true }, 0), "");
  await pending;
  assert.deepEqual(usedUp(tracker.q.gemini), [undefined, 100]);
});

test("Gemini is read again soon after a limit was reset, but a failing reading is not repeated at once", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const tracker = new QuotaTracker();
  const due = async (...answer) => {
    const before = registrations.length;
    tracker.refreshIfStale("gemini", 10 * 60_000);
    if (registrations.length === before) return false;
    const pending = tracker.refreshGemini(); // the same one
    registrations.at(-1).finish(...answer);
    await pending;
    return true;
  };
  assert.equal(await due(null, usage({ remaining_fraction: 0.4 }, 0.5, 5 * 60_000), ""), true, "Never read");
  assert.equal(await due(), false);
  assert.equal(tracker.expired, false);
  t.mock.timers.tick(5 * 60_000 + 1000);
  assert.equal(tracker.expired, true, "The 5-hour number is no longer shown");
  const offline = [new Error("exit 1"), "", ""];
  assert.equal(await due(...offline), true, "A limit was reset");
  assert.equal(await due(...offline), false, "Tried a moment ago");
  t.mock.timers.tick(61_000);
  assert.equal(await due(null, usage({ remaining_fraction: 1 }, 0.5), ""), true);
  assert.equal(tracker.expired, false);
  t.mock.timers.tick(9 * 60_000);
  assert.equal(await due(), false);
  t.mock.timers.tick(61_000);
  assert.equal(await due(...offline), true, "Old");
});

test("only the latest DeepSeek balance request counts and removing a key drops the balance", async (t) => {
  const tracker = new QuotaTracker();
  const pending = [];
  t.mock.method(globalThis, "fetch", (_url, opts) => new Promise((resolve) => pending.push({ resolve, opts })));
  process.env.TEST_STUDIO_KEY = "a";
  const first = tracker.refreshDeepseek();
  process.env.TEST_STUDIO_KEY = "b";
  const second = tracker.refreshDeepseek();
  const response = (ok) => ({ ok: true, json: async () => ({ is_available: ok }) });
  pending[1].resolve(response(true));
  await second;
  pending[0].resolve(response(false));
  await first;
  assert.equal(tracker.q.deepseek.available, true);
  assert.ok(pending[0].opts.signal?.aborted);
  const third = tracker.refreshDeepseek();
  delete process.env.TEST_STUDIO_KEY;
  await tracker.refreshDeepseek();
  pending[2].resolve(response(false));
  await third;
  assert.equal(tracker.q.deepseek, undefined);
  assert.equal(new QuotaTracker().q.deepseek, undefined);
});

test("a stale or failed DeepSeek balance check cannot black-list a member", () => {
  const q = { available: false, balances: [], at: Date.now() - CODEX_FRESH_MS - 1 };
  const src = { installed: () => true, hasKey: () => true, quota: () => ({ deepseek: q }) };
  assert.ok(memberState("deepseek", src).ok);
  q.at = Date.now();
  assert.ok(!memberState("deepseek", src).ok);
  q.error = "offline";
  assert.ok(memberState("deepseek", src).ok);
});

test("only an active Codex login is waitable, never sign-out, cancellation, missing tools or a known limit", async () => {
  const { delegationStatus } = await import(new URL("memberstatus.ts", main));
  let state = "logging_in";
  let installed = true;
  let quota = {};
  const status = () => delegationStatus(["codex"], { auth: () => ({ codex: { state } }), installed: () => installed, quota: () => quota });
  assert.equal(status().waitingForLogin?.codex, true);
  assert.ok(status().unavailable.codex);
  state = "simulated";
  assert.equal(status().waitingForLogin?.codex, true);
  installed = false;
  assert.ok(!status().waitingForLogin?.codex);
  installed = true;
  for (const s of ["signed_out", "cancelled", "timeout", "missing"]) {
    state = s;
    assert.ok(status().unavailable.codex);
    assert.ok(!status().waitingForLogin?.codex);
  }
  state = "logging_in";
  quota = { codex: { short: { usedPercent: 100, resetsAt: Date.now() + 100000 }, at: Date.now() } };
  assert.ok(!status().waitingForLogin?.codex);
  assert.equal(status().quotaRetryAt?.codex, quota.codex.short.resetsAt);
  state = "signed_out";
  assert.equal(status().quotaRetryAt?.codex, undefined);
});

test("corrupt quota cache entries cannot break startup or hide a valid member", () => {
  for (const data of [null, [], { claude: { at: "yesterday" }, deepseek: { at: 1, balances: [null] } }]) {
    fs.writeFileSync(cache, JSON.stringify(data));
    assert.deepEqual(new QuotaTracker().q, {});
  }
  const good = { at: Date.now(), shortLabel: "5 小时", short: { usedPercent: 15, resetsAt: Date.now() + 5000 } };
  fs.writeFileSync(cache, JSON.stringify({ gemini: good, deepseek: { at: 1 } }));
  assert.deepEqual(new QuotaTracker().q, { gemini: good });
});

function apiAgent(id, baseUrl) {
  return { id, enabled: true, type: "openai", openai: { baseUrl, hasKey: true, model: "test" } };
}

function withApiAgents(list) {
  return new QuotaTracker({
    all: () => list.map(a => ({ ...a })),
    keyForEndpoint: (id, url) => list.some(a => a.id === id && a.openai?.baseUrl === url) ? "fixture-" + id : null,
  });
}

const packList = "https://open.bigmodel.cn/api/biz/tokenAccounts/list/my?pageNum=1&pageSize=100&filterEnabled=true";

test("balances belong to the configured API agent and use its provider's available funds and currency", async t => {
  const tracker = withApiAgents([
    apiAgent("glm", "https://open.bigmodel.cn/api/paas/v4"),
    apiAgent("kimi", "https://api.moonshot.cn/v1/"),
    apiAgent("intl", "https://api.moonshot.ai/v1"),
    apiAgent("ds", "https://api.deepseek.com/v1"),
    apiAgent("router", "https://openrouter.ai/api/v1"),
  ]);
  const fixtures = {
    "https://open.bigmodel.cn/api/biz/account/query-customer-account-report": ["glm", { success: true, data: { availableBalance: "0.00", totalSpendAmount: 90 } }],
    [packList]: ["glm", { code: 200, rows: [], total: 0 }],
    "https://api.moonshot.cn/v1/users/me/balance": ["kimi", { code: 0, data: { available_balance: 49.58894, cash_balance: 3, voucher_balance: 46.58894 } }],
    "https://api.moonshot.ai/v1/users/me/balance": ["intl", { code: 0, data: { available_balance: -1.25 } }],
    "https://api.deepseek.com/user/balance": ["ds", { is_available: true, balance_infos: [{ currency: "CNY", total_balance: "6.10" }, { currency: "USD", total_balance: "0.03" }] }],
    "https://openrouter.ai/api/v1/credits": ["router", { data: { total_credits: 10.2, total_usage: 8.1 } }],
  };
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const [id, body] = fixtures[url];
    calls.push([id, options.headers.Authorization, options.redirect]);
    return Response.json(body);
  });
  await tracker.refreshApiBalances();
  assert.deepEqual(calls.sort(), ["ds", "glm", "glm", "intl", "kimi", "router"].map(id => [id, "Bearer fixture-" + id, "error"]));
  const q = tracker.q.apiBalances;
  assert.deepEqual(q.glm.packs, []);
  assert.deepEqual(q.glm.balances, [{ currency: "CNY", total: "0.00" }]);
  assert.deepEqual(q.kimi.balances, [{ currency: "CNY", total: "49.58894" }]);
  assert.deepEqual(q.intl.balances, [{ currency: "USD", total: "-1.25" }]);
  assert.deepEqual(q.ds.balances, [{ currency: "CNY", total: "6.10" }, { currency: "USD", total: "0.03" }]);
  assert.deepEqual(q.router.balances, [{ currency: "USD", total: "2.1" }]);
  assert.equal(tracker.q.deepseek, undefined);
  assert.doesNotMatch(JSON.stringify(tracker.q), /fixture-|totalSpendAmount/);
  tracker.fromClaudeEvent(info(0.3));
  assert.doesNotMatch(fs.readFileSync(cache, "utf8"), /apiBalances|49.58894/);
  calls.length = 0;
  await tracker.refreshApiBalances(["kimi"]);
  assert.deepEqual(calls.map(x => x[0]), ["kimi"]);
});

test("GLM distinguishes an unavailable resource query from an empty list, without losing the cash balance", async t => {
  const tracker = withApiAgents([apiAgent("glm", "https://open.bigmodel.cn/api/paas/v4")]);
  t.mock.method(globalThis, "fetch", async url => url === packList
    ? Response.json({ message: "private" }, { status: 403 })
    : Response.json({ success: true, data: { availableBalance: "0.00" } }));
  await tracker.refreshApiBalances();
  const q = tracker.q.apiBalances.glm;
  assert.equal(q.balances[0].total, "0.00");
  assert.equal(q.packs, undefined);
  assert.match(q.packError, /403/);
  assert.doesNotMatch(JSON.stringify(q), /private|fixture/);
});

const activePack = { status: "EFFECTIVE", displayStatus: "ACTIVE", consumeType: "TOKENS", suitableModel: "glm-5.3-flash",
  tokenBalance: 5000000, expirationTime: "2099-01-19T04:30:16", customerId: "private", purchaseOrderNo: "private" };
const general = { ...activePack, suitableModel: "适用于通用大模型、超拟人大模型、向量模型使用", suitableScene: "适用于所有按tokens计费的基础模型推理" };

test("GLM keeps active model packs, general tokens and per-call allowances separate even with no cash", async t => {
  const tracker = withApiAgents([apiAgent("glm", "https://open.bigmodel.cn/api/paas/v4")]);
  const rows = [
    activePack,
    { ...activePack, tokenBalance: 14996304, expirationTime: "2099-01-12T00:03:36" },
    { ...activePack, suitableModel: "GLM-5.3-flashx", tokenBalance: "3000000" },
    { ...general, tokenBalance: 2000000, availableBalance: 1912831 },
    { ...general, consumeType: "TIMES", suitableScene: "适用于所有按次计费的基础模型推理", tokenBalance: 20 },
    { ...activePack, consumeType: "TIMES", suitableModel: "search-std,search-pro", tokenBalance: 100 },
    { ...activePack, displayStatus: "EXPIRED" }, { ...activePack, status: "DISABLED" },
    { ...general, expirationTime: "2020-01-12T00:03:36" }, { ...general, effectiveTime: "2098-01-01T00:00:00" },
    { ...general, availableBalance: 0 },
  ];
  t.mock.method(globalThis, "fetch", async url => Response.json(url === packList
    ? { code: 200, rows, total: rows.length } : { success: true, data: { availableBalance: 0 } }));
  await tracker.refreshApiBalances();
  const q = tracker.q.apiBalances.glm;
  assert.deepEqual(q.packs.map(p => [p.scope, p.remaining, p.unit]), [
    ["glm-5.3-flash", 5000000, "tokens"], ["glm-5.3-flash", 14996304, "tokens"], ["glm-5.3-flashx", 3000000, "tokens"],
    ["通用", 1912831, "tokens"], ["基础模型", 20, "次"], ["搜索", 100, "次"],
  ]);
  assert.equal(q.packs[0].expiresAt, Date.parse("2099-01-19T04:30:16+08:00"));
  assert.equal(q.packError, undefined);
  assert.equal(q.balances[0].total, "0");
  assert.doesNotMatch(JSON.stringify(q), /private|fixture|customerId|purchaseOrder/);
  tracker.fromClaudeEvent(info(0.3));
  assert.doesNotMatch(fs.readFileSync(cache, "utf8"), /apiBalances|1912831/);
});

test("GLM reads all pages independently of the financial report and never counts a repeated page twice", async t => {
  const tracker = withApiAgents([apiAgent("glm", "https://open.bigmodel.cn/api/paas/v4")]);
  let repeat = false;
  t.mock.method(globalThis, "fetch", async url => {
    if (!url.includes("/tokenAccounts/")) return new Response(null, { status: 403 });
    const id = repeat || url === packList ? 1 : 2;
    return Response.json({ code: 200, rows: [{ ...activePack, id, tokenBalance: id }], total: 2 });
  });
  await tracker.refreshApiBalances();
  assert.match(tracker.q.apiBalances.glm.error, /403/);
  assert.deepEqual(tracker.q.apiBalances.glm.packs.map(p => p.remaining), [1, 2]);
  repeat = true;
  await tracker.refreshApiBalances();
  assert.ok(tracker.q.apiBalances.glm.packError);
  assert.equal(tracker.q.apiBalances.glm.packs, undefined);
});

test("GLM malformed resource responses never show a partial or zero allowance", async t => {
  const tracker = withApiAgents([apiAgent("glm", "https://open.bigmodel.cn/api/paas/v4")]);
  let body;
  t.mock.method(globalThis, "fetch", async url => Response.json(url === packList
    ? body : { success: true, data: { availableBalance: 1 } }));
  for (body of [
    { code: 403, rows: [], total: 0, message: "private" },
    { code: 200, rows: [], total: 6 },
    { code: 200, rows: [activePack, { ...general, availableBalance: "private" }], total: 2 },
    { code: 200, rows: [{ ...activePack, expirationTime: "private" }], total: 1 },
  ]) {
    await tracker.refreshApiBalances();
    const q = tracker.q.apiBalances.glm;
    assert.ok(q.packError);
    assert.equal(q.packs, undefined);
    assert.equal(q.balances[0].total, "1");
    assert.doesNotMatch(JSON.stringify(q), /private/);
  }
});

test("unrecognized addresses, local models, missing keys, disabled agents and demo mode never request balances", async t => {
  const list = [
    apiAgent("proxy", "https://api.moonshot.cn.other.test/v1"),
    apiAgent("path", "https://api.moonshot.cn/v1/proxy"),
    apiAgent("case", "https://api.moonshot.cn/V1"),
    apiAgent("local", "http://127.0.0.1:11434/v1"),
    apiAgent("http", "http://api.deepseek.com"),
    { ...apiAgent("off", "https://api.deepseek.com"), enabled: false },
    apiAgent("no-key", "https://api.deepseek.com"),
  ];
  list.at(-1).openai.hasKey = false;
  const tracker = withApiAgents(list);
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({}));
  await tracker.refreshApiBalances();
  process.env.MAO_DEMO_MODE = "1";
  try {
    list.push(apiAgent("hidden", "https://api.deepseek.com"));
    await tracker.refreshApiBalances();
  } finally {
    delete process.env.MAO_DEMO_MODE;
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("changing an API account clears the old reading immediately and ignores late responses after a removal", async t => {
  const list = [apiAgent("agent", "https://api.moonshot.cn/v1")];
  const tracker = withApiAgents(list);
  const pending = [];
  t.mock.method(globalThis, "fetch", (_url, opts) => new Promise(resolve => pending.push({ resolve, opts })));
  const first = tracker.refreshApiBalances();
  pending[0].resolve(Response.json({ code: 0, data: { available_balance: 123 } }));
  await first;
  assert.equal(tracker.q.apiBalances.agent.balances[0].total, "123");
  await tracker.refreshApiBalances("changed");
  assert.equal(pending.length, 1);
  list[0] = apiAgent("agent", "https://api.moonshot.cn/v1");
  const second = tracker.refreshApiBalances("changed");
  assert.equal(tracker.q.apiBalances?.agent, undefined);
  list.pop();
  await tracker.refreshApiBalances("changed");
  assert.equal(pending[1].opts.signal.aborted, true);
  pending[1].resolve(Response.json({ code: 0, data: { available_balance: 100 } }));
  await second;
  assert.equal(tracker.q.apiBalances?.agent, undefined);
});

test("failed balance responses cannot leak payloads, report zero or keep an old amount looking current", async t => {
  const tracker = withApiAgents([apiAgent("agent", "https://api.moonshot.cn/v1")]);
  const replies = [
    Response.json({ code: 0, data: { available_balance: 40 } }),
    Response.json({ code: 0, data: { available_balance: null } }),
    Response.json({ code: 12, data: { available_balance: 0 } }),
    Response.json({ message: "private" }, { status: 403 }),
    new Response("private"),
  ];
  t.mock.method(globalThis, "fetch", async () => {
    if (!replies.length) throw new Error("private");
    return replies.shift();
  });
  await tracker.refreshApiBalances();
  for (let i = 0; i < 5; ++i) {
    await tracker.refreshApiBalances();
    const q = tracker.q.apiBalances.agent;
    assert.ok(q.error);
    assert.deepEqual(q.balances, []);
    assert.doesNotMatch(JSON.stringify(q), /private|fixture-/);
  }
});

test("losing access to a stored API key cannot leave the previous balance on screen", async t => {
  const agent = apiAgent("kimi", "https://api.moonshot.cn/v1");
  let key = "test-key";
  const tracker = new QuotaTracker({ all: () => [agent], keyForEndpoint: () => key });
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ code: 0, data: { available_balance: 42 } }));
  await tracker.refreshApiBalances();
  assert.equal(tracker.q.apiBalances.kimi.balances[0].total, "42");
  key = null;
  await tracker.refreshApiBalances();
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(tracker.q.apiBalances.kimi?.balances[0], undefined);
});

test("a demo session cannot display cached or live personal quota or balance data", async () => {
  fs.writeFileSync(cache, JSON.stringify({
    claude: { at: 1, short: { usedPercent: 24, resetsAt: 123456 } },
    deepseek: { at: 1, balances: [{ currency: "CNY", total: "123" }] },
  }));
  process.env.MAO_DEMO_MODE = "1";
  try {
    const tracker = new QuotaTracker();
    assert.deepEqual(tracker.q, {});
    tracker.fromClaudeEvent(info(0.5));
    await tracker.seedClaudeFromLogs([transcript(record(0.75))]);
    const pending = tracker.refreshCodex();
    assert.deepEqual(tracker.q, {});
    assert.equal(calls.length, 0);
    await pending;
  } finally {
    delete process.env.MAO_DEMO_MODE;
  }
});

const nextTick = () => new Promise((resolve) => setImmediate(resolve));
const glmUrl = "https://open.bigmodel.cn/api/paas/v4";
const glmRows = (rows = [activePack]) => Response.json({ code: 200, rows, total: rows.length });
const funds = (n = 0) => Response.json({ success: true, data: { availableBalance: n } });

test("GLM pack and cash reads publish independently and coalesce concurrent checks", async (t) => {
  const tracker = withApiAgents([apiAgent("glm", glmUrl)]);
  const slow = Promise.withResolvers();
  const checks = t.mock.method(globalThis, "fetch", async (url) => (url === packList ? glmRows() : slow.promise));
  const first = tracker.refreshApiBalances();
  const second = tracker.refreshApiBalances(["glm"]);
  await nextTick();
  try {
    assert.equal(tracker.q.apiBalances?.glm?.packs?.[0]?.remaining, 5_000_000);
    assert.equal(checks.mock.callCount(), 2);
    assert.deepEqual(tracker.q.refreshing, ["glm"]);
  } finally {
    slow.resolve(funds(8));
    await Promise.all([first, second]);
  }
  assert.equal(tracker.q.apiBalances.glm.balances[0].total, "8");
  assert.ok(!tracker.q.refreshing?.length);
  const pending = Promise.withResolvers();
  checks.mock.mockImplementation(async (url) => (url === packList ? pending.promise : funds(5)));
  const third = tracker.refreshApiBalances();
  await nextTick();
  try {
    assert.equal(tracker.q.apiBalances.glm.balances[0].total, "5");
    assert.equal(tracker.q.apiBalances.glm.packs[0].remaining, 5_000_000);
  } finally {
    pending.resolve(glmRows([]));
    await third;
  }
  assert.deepEqual(tracker.q.apiBalances.glm.packs, []);
});
test("a GLM model the provider refused is remembered across the next reading, but not on disk", async (t) => {
  const tracker = withApiAgents([apiAgent("glm", glmUrl)]);
  const checks = t.mock.method(globalThis, "fetch", async (url) => (url === packList ? glmRows() : funds(0)));
  await tracker.refreshApiBalances();
  const read = checks.mock.callCount();
  tracker.packRefused("glm", "GLM-5.3-Flash");
  assert.equal(tracker.q.apiBalances.glm.spent["glm-5.3-flash"].left, 5_000_000);
  await nextTick();
  await tracker.refreshApiBalances(["glm"]);
  assert.ok(checks.mock.callCount() > read, "the packs are read again at once");
  assert.equal(tracker.q.apiBalances.glm.spent["glm-5.3-flash"].left, 5_000_000);
  tracker.fromClaudeEvent(info(0.2));
  assert.doesNotMatch(fs.readFileSync(cache, "utf8"), /spent|glm/);
  tracker.packRefused("unknown", "glm-5.2");
  assert.equal(tracker.q.apiBalances.unknown, undefined);
});
test("Stale checks skip fresh providers, but a GLM task can use a new pack before the slower cash request", async (t) => {
  const a = apiAgent("glm", glmUrl);
  a.openai.model = "GLM-5.4";
  a.defaultEffort = "low";
  const tracker = withApiAgents([a, apiAgent("kimi", "https://api.moonshot.cn/v1")]);
  const cash = Promise.withResolvers();
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push(url);
    assert.equal(options.redirect, "error");
    if (url === glmUrl + "/models") return Response.json({ data: [{ id: "GLM-5.3-Flash" }, { id: "glm-5.4" }, { id: "private" }] });
    if (url === packList) return glmRows();
    if (url.includes("moonshot")) return Response.json({ code: 0, data: { available_balance: 1 } });
    return cash.promise;
  });
  const first = tracker.refreshApiBalances();
  try {
    await nextTick();
    const prepared = await Promise.race([tracker.prepareApi("glm").then(() => "ready"), nextTick().then(() => "waiting")]);
    assert.equal(prepared, "ready");
    assert.equal(tracker.q.apiBalances.glm.packs[0].scope, "glm-5.3-flash");
    assert.doesNotMatch(JSON.stringify(tracker.q), /private|fixture/);
  } finally {
    cash.resolve(funds());
    await first;
  }
  assert.equal(calls.length, 4);
  await tracker.refreshApiBalances("stale");
  assert.equal(calls.length, 4);
  tracker.q.apiBalances.glm.packAt = 0;
  await tracker.prepareApi("glm");
  assert.equal(calls.filter((x) => x === packList).length, 2);
  assert.equal(calls.filter((x) => x === glmUrl + "/models").length, 1);
  assert.equal(calls.filter((x) => x.includes("moonshot")).length, 1);
  tracker.fromClaudeEvent(info(0.2));
  assert.doesNotMatch(fs.readFileSync(cache, "utf8"), /refreshing|packCatalog|packAt|glm/);
});
test("same-key DeepSeek and Codex join a pending refresh instead of aborting or returning early", async (t) => {
  const tracker = new QuotaTracker();
  const gate = Promise.withResolvers();
  process.env.TEST_STUDIO_KEY = "same";
  const check = t.mock.method(globalThis, "fetch", async () => {
    await gate.promise;
    return Response.json({ is_available: true });
  });
  const a = tracker.refreshDeepseek(),
    b = tracker.refreshDeepseek();
  const x = tracker.refreshCodex();
  let finished = false;
  const y = tracker.refreshCodex().then(() => {
    finished = true;
  });
  await nextTick();
  try {
    assert.equal(check.mock.callCount(), 1);
    assert.equal(calls.length, 1);
    assert.equal(finished, false);
    assert.deepEqual([...tracker.q.refreshing].sort(), ["codex", "deepseek"]);
  } finally {
    gate.resolve();
    calls[0].close();
    await Promise.all([a, b, x, y]);
  }
  assert.ok(!tracker.q.refreshing?.length);
});

test("post-use refresh during an older read schedules just one follow-up before another GLM task starts", async (t) => {
  const a = apiAgent("glm", glmUrl);
  a.openai.model = "GLM-5.4";
  const tracker = withApiAgents([a]);
  const slow = Promise.withResolvers(),
    afterUse = Promise.withResolvers(),
    cash = Promise.withResolvers();
  let reads = 0,
    fundsRead = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url.endsWith("/models")) return Response.json({ data: [{ id: "glm-5.3-flash" }] });
    if (url === packList) {
      if (++reads === 1) return glmRows();
      return reads === 2 ? slow.promise : afterUse.promise;
    }
    if (++fundsRead === 1) return funds();
    await cash.promise;
    return funds();
  });
  await tracker.refreshApiBalances();
  const earlier = tracker.refreshApiBalances(["glm"]);
  try {
    const checks = [tracker.afterApiUse("glm"), tracker.afterApiUse("glm")];
    let ready = false;
    const next = tracker.prepareApi("glm").then(() => {
      ready = true;
    });
    await nextTick();
    assert.equal(ready, false);
    slow.resolve(glmRows());
    await nextTick();
    assert.equal(ready, false);
    assert.equal(reads, 3);
    afterUse.resolve(glmRows([]));
    await next;
    assert.deepEqual(tracker.q.apiBalances.glm.packs, []);
    cash.resolve();
    await Promise.all(checks);
    assert.equal(reads, 3);
    assert.equal(fundsRead, 3);
  } finally {
    slow.resolve(glmRows());
    cash.resolve();
    afterUse.resolve(glmRows([]));
    await earlier;
  }
});

test("a connection with an unreadable key does not leave its error behind after deletion", async (t) => {
  const list = [apiAgent("lost", glmUrl)];
  const tracker = new QuotaTracker({ all: () => list, keyForEndpoint: () => null });
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    throw Error("no request expected");
  });
  await tracker.refreshApiBalances();
  assert.match(tracker.q.apiBalances.lost.error, /Key/);
  list.length = 0;
  await tracker.refreshApiBalances("changed");
  assert.equal(tracker.q.apiBalances?.lost, undefined);
  assert.equal(fetch.mock.callCount(), 0);
});

test("preflight still waits for an in-flight model list after packs have arrived", async (t) => {
  const a = apiAgent("glm", glmUrl);
  a.openai.model = "GLM-5.4";
  const tracker = withApiAgents([a]);
  const directory = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", async (url) => (url.endsWith("/models") ? directory.promise : url === packList ? glmRows() : funds()));
  const started = tracker.refreshApiBalances();
  await nextTick();
  try {
    assert.equal(tracker.q.apiBalances.glm.packs.length, 1);
    const ready = tracker.prepareApi("glm");
    assert.equal(await Promise.race([ready.then(() => true), nextTick().then(() => false)]), false);
    directory.resolve(Response.json({ data: [{ id: "GLM-5.4" }] }));
    await ready;
    assert.deepEqual(tracker.q.apiBalances.glm.packCatalog.models, ["GLM-5.4"]);
  } finally {
    directory.resolve(Response.json({ data: [] }));
    await started;
  }
});

test("GLM revisits delayed usage once after the last completion without polling other accounts or models", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const a = apiAgent("mine", glmUrl);
  a.openai.model = "glm-5.4";
  const tracker = withApiAgents([a, apiAgent("other", glmUrl), apiAgent("kimi", "https://api.moonshot.cn/v1")]);
  let money = 0, packs = 0, models = 0, posted = false;
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    assert.equal(new Headers(opts.headers).get("authorization"), "Bearer fixture-mine");
    if (url.endsWith("/models")) {
      models++;
      return Response.json({data:[{id:"glm-5.3-flash"}]});
    }
    if (url === packList) {
      packs++;
      return glmRows([{ ...activePack, tokenBalance: posted ? 4999777 : 5000000 }]);
    }
    money++;
    return funds(posted ? 8 : 9);
  });
  await tracker.afterApiUse("mine");
  assert.equal(tracker.q.apiBalances.mine.packs[0].remaining, 5000000);
  t.mock.timers.tick(5000);
  await tracker.afterApiUse("mine");
  t.mock.timers.tick(14999);
  await nextTick();
  assert.deepEqual([money, packs, models], [2, 2, 1]);
  assert.ok(!tracker.q.refreshing);
  posted = true;
  t.mock.timers.tick(1);
  await nextTick();
  assert.equal(tracker.q.apiBalances.mine.packs[0].remaining, 4999777);
  assert.equal(tracker.q.apiBalances.mine.balances[0].total, "8");
  assert.ok(!tracker.q.refreshing);
  t.mock.timers.tick(120000);
  await nextTick();
  assert.deepEqual([money, packs, models], [3, 3, 1]);
});

test("only the GLM account that finished the task can receive its delayed check", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const checks = t.mock.method(globalThis, "fetch", async url => url === packList ? glmRows() : funds());
  for (const mode of ["signout", "removed", "disabled", "replaced", "demo", "non-glm"]) {
    const agents = [apiAgent("job", mode === "non-glm" ? "https://api.moonshot.cn/v1" : glmUrl)];
    const tracker = withApiAgents(agents);
    await tracker.afterApiUse("job");
    if (mode === "signout") tracker.resetForProfile();
    if (mode === "removed") agents.length = 0;
    if (mode === "disabled") agents[0].enabled = false;
    if (mode === "replaced") agents[0] = apiAgent("job", glmUrl);
    if (mode === "demo") process.env.MAO_DEMO_MODE = "1";
    try {
      await tracker.refreshApiBalances("changed");
      const n = checks.mock.callCount();
      t.mock.timers.tick(60000);
      await nextTick();
      assert.equal(checks.mock.callCount(), n, mode);
    } finally {
      delete process.env.MAO_DEMO_MODE;
    }
  }
});

test("GLM delayed settlement supersedes an in-flight pre-settlement read, even with automatic selection off", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const a = apiAgent("glm", glmUrl);
  a.openai.autoGlmPacks = false;
  const tracker = withApiAgents([a]);
  const gate = Promise.withResolvers();
  let packs = 0;
  t.mock.method(globalThis, "fetch", async url => {
    if (url !== packList) return funds();
    if (++packs === 2) return gate.promise;
    return glmRows(packs === 1 ? [activePack] : []);
  });
  await tracker.afterApiUse("glm");
  t.mock.timers.tick(14000);
  const early = tracker.refreshApiBalances(["glm"]);
  t.mock.timers.tick(1000);
  await nextTick();
  assert.equal(packs, 2);
  gate.resolve(glmRows());
  await early;
  assert.equal(packs, 3);
  assert.deepEqual(tracker.q.apiBalances.glm.packs, []);
  assert.ok(!tracker.q.refreshing);
});
