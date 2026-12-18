// Drive the real panel through the same events as the preload, with no accounts or network.
async function checkQuotas() {
  const wait = () => new Promise(resolve => setTimeout(resolve, 110));
  const el = selector => document.querySelector(selector);
  const check = (ok, msg) => { if (!ok) throw new Error(msg); };
  const agents = await window.mao.listAgents();
  const runs = await window.mao.listRuns();
  const original = window.mao.refreshQuota;
  const api = (id, name, baseUrl) => ({ id, name, type: "openai", enabled: true, openai: { baseUrl, model: "test", hasKey: true } });
  const list = [
    ...agents.slice(0, 2),
    { id: "deepseek", name: "DeepSeek", type: "builtin", builtin: "deepseek", enabled: true },
    api("kimi", "Kimi", "https://api.moonshot.cn/v1"),
    api("glm", "智谱 GLM", "https://open.bigmodel.cn/api/paas/v4"),
    api("proxy", "自定义服务".repeat(8), "https://unknown.test/v1"),
    api("local", "本地模型", "http://127.0.0.1:11434/v1"),
    { ...agents[1], id: "off", enabled: false },
  ];
  const at = Date.now(), resetsAt = at + 7200000;
  const q = {
    claude: { shortLabel: "5 小时", at, short: { usedPercent: 14.2, resetsAt }, weekly: { usedPercent: 91, resetsAt } },
    codex: { shortLabel: "168 小时", at, short: { usedPercent: 31, resetsAt, windowMins: 10080 } },
    gemini: { shortLabel: "5 小时", at, short: { usedPercent: 100, resetsAt }, weekly: { usedPercent: 0, resetsAt } },
    deepseek: { at, available: true, balances: [{ total: "21.50", currency: "CNY" }, { total: "0.47", currency: "USD" }] },
    apiBalances: { kimi: { at, balances: [{ total: "9.12345", currency: "CNY" }] }, glm: { at, balances: [{ total: "0.00", currency: "CNY" }] } },
  };
  const row = id => el('.quota-row[data-member="' + id + '"]');
  const has = (id, text) => check(row(id)?.innerText.includes(text), id + " missing " + text + ": " + row(id)?.innerText);
  const choose = async id => { window.choose(id); await wait(); };
  try {
    window.agentsChanged(list);
    window.quotaChanged(q);
    await choose("b");
    if (el(".app.right-closed")) { el(".side-toggle.right").click(); await wait(); }
    has("claude", "85.8%");
    has("claude", "9%");
    check(row("claude").querySelector(".quota").title.includes("重置"), "Reset time missing");
    has("codex", "周");
    has("codex", "69%");
    has("gemini", "0%");
    has("gemini", "100%");
    has("deepseek", "21.50 CNY");
    has("deepseek", "0.47 USD");
    const name = row("deepseek").querySelector(".quota-name");
    check(name.clientWidth >= name.scrollWidth, "Narrow panel truncated the built-in name");
    has("kimi", "9.12345 CNY");
    has("glm", "0.00 CNY");
    check(row("glm").querySelector(".hot") && !row("deepseek").querySelector(".hot"), "No warning on an empty API account");
    if (navigator.platform.startsWith("Mac"))
      check(row("deepseek").clientHeight === row("kimi").clientHeight, "Two short currency balances should fit on one row");
    for (const [selector, detail, expected] of [
      [".task-toggle", ".task-detail", "85.8%"],
      [".overview-toggle", ".overview-body", "69%"],
    ]) {
      const toggle = el(selector);
      const wasOpen = toggle.getAttribute("aria-expanded") === "true";
      if (!wasOpen) { toggle.click(); await wait(); }
      check(el(detail)?.innerText.includes(expected), detail + " missing remaining quota");
      if (!wasOpen) { toggle.click(); await wait(); }
    }
    check(!row("off") && !row("proxy"), "Large group or disabled agent expanded by default");
    el(".quota-more").click();
    await wait();
    has("proxy", "暂不支持");
    has("local", "本地");
    for (const node of document.querySelectorAll(".quota-row, .quota-row .quota, .panel-body"))
      check(node.scrollWidth <= node.clientWidth + 1, "Quota panel overflow " + node.className);
    let refreshed;
    window.mao.refreshQuota = async ids => {
      refreshed = ids;
      window.quotaChanged({
        ...q,
        claude: { ...q.claude, short: { usedPercent: 100, resetsAt: at - 500 } },
        gemini: undefined,
        apiBalances: { kimi: { error: "HTTP 403", at, balances: [] } },
      });
    };
    el(".quota-refresh").click();
    await wait();
    check(refreshed.includes("glm") && !refreshed.includes("off"), "Refresh did not respect enabled group");
    has("kimi", "失败");
    has("gemini", "暂无");
    has("claude", "9%");
    check(!row("claude").innerText.includes("0%"), "Expired short limit appears exhausted");
    window.quotaChanged({ ...q, codex: { ...q.codex, short: { usedPercent: 10, resetsAt: Date.now() + 350 } } });
    await wait();
    has("codex", "90%");
    await new Promise(resolve => setTimeout(resolve, 400));
    has("codex", "暂无");
    el(".quota-toggle").click();
    await wait();
    check(!row("claude"), "Quota section did not collapse");
    await choose("a");
    check(row("claude") && row("codex") && row("gemini") && !row("kimi"), "Active lead or selected group is wrong");
    await choose("b");
    check(!row("claude"), "Collapsed quota state lost");
    el(".quota-toggle").click();
    await wait();
  } finally {
    window.mao.refreshQuota = original;
    window.quotaChanged({});
    window.agentsChanged(agents);
    window.changed(runs);
    await choose("a");
  }
}
module.exports = async win => {
  const original = win.getContentSize();
  try {
    win.setContentSize(1100, 640);
    await win.webContents.executeJavaScript("(" + checkQuotas.toString() + ")()");
  } finally {
    win.setContentSize(...original);
  }
};
