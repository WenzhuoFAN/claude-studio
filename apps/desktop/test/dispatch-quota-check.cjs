// Drive the real panel through the same events as the preload, with no accounts or network.
async function checkQuotas() {
  const wait = () => new Promise(resolve => setTimeout(resolve, 110));
  const el = selector => document.querySelector(selector);
  const check = (ok, msg) => { if (!ok) throw new Error(msg); };
  const agents = await window.mao.listAgents();
  const runs = await window.mao.listRuns();
  const original = window.mao.refreshQuota;
  const api = (id, name, baseUrl) => ({ id, name, type: "openai", enabled: true, openai: { baseUrl, model: id === "glm" ? "GLM-5.4" : "test", hasKey: true } });
  const list = [
    ...agents.slice(0, 2),
    { id: "deepseek", name: "DeepSeek", type: "builtin", builtin: "deepseek", enabled: true },
    api("kimi", "Kimi", "https://api.moonshot.cn/v1"),
    { ...api("glm", "智谱 GLM", "https://open.bigmodel.cn/api/paas/v4"), defaultEffort: "low" },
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
  const checkRing = (id, period, value, color) => {
    const meter = row(id)?.querySelector('[role="meter"][aria-label="' + period + '剩余额度"]');
    check(meter?.getAttribute("aria-valuenow") === String(value) && meter.innerText === String(value), id + " missing ring for " + period);
    check(meter.getAttribute("aria-valuetext") === value + "%", id + " missing accessible percentage");
    const expected = getComputedStyle(document.documentElement).getPropertyValue(color).trim();
    const style = getComputedStyle(meter);
    check(style.getPropertyValue("--quota-left").trim() === value + "%", id + " wrong arc length");
    check(style.getPropertyValue("--quota-color").trim() === expected, id + " wrong quota color");
    check(getComputedStyle(meter, "::before").backgroundImage.includes("conic-gradient"), id + " missing visible arc");
    const box = meter.getBoundingClientRect();
    const center = meter.querySelector("b").getBoundingClientRect();
    check(box.width === box.height && Math.abs(box.x + box.width / 2 - center.x - center.width / 2) < 1
      && Math.abs(box.y + box.height / 2 - center.y - center.height / 2) < 1, id + " percentage not centered in a circle");
    check(box.width <= 32, id + " quota ring is too large for the compact panel");
    check(center.width <= box.width - 5, id + " percentage overlaps the ring");
  };
  const choose = async id => { window.choose(id); await wait(); };
  try {
    window.agentsChanged(list);
    window.quotaChanged(q);
    await choose("b");
    if (el(".app.right-closed")) { el(".side-toggle.right").click(); await wait(); }
    check(row("claude").querySelector(".quota").title.includes("重置"), "Reset time missing");
    checkRing("claude", "5 小时", 85.8, "--ok");
    checkRing("claude", "每周", 9, "--deepseek");
    checkRing("codex", "每周", 69, "--ok");
    checkRing("gemini", "5 小时", 0, "--deepseek");
    checkRing("gemini", "每周", 100, "--ok");
    has("deepseek", "21.50 CNY");
    has("deepseek", "0.47 USD");
    const name = row("deepseek").querySelector(".quota-name");
    check(name.clientWidth >= name.scrollWidth, "Narrow panel truncated the built-in name");
    has("kimi", "9.12345 CNY");
    has("glm", "0.00 CNY");
    check(["deepseek", "kimi", "glm"].every(id => !row(id).querySelector('[role="meter"]')), "API balances should still be displayed as money");
    check(row("glm").querySelector(".hot") && !row("deepseek").querySelector(".hot"), "No warning on an empty API account");
    if (navigator.platform.startsWith("Mac"))
      check(row("deepseek").clientHeight === row("kimi").clientHeight, "Two short currency balances should fit on one row");
    const withGlm = async reading => {
      window.quotaChanged({ ...q, apiBalances: { ...q.apiBalances, glm: { ...q.apiBalances.glm, ...reading } } });
      await wait();
    };
    const packs = [
      { scope: "glm-5.3-flash", remaining: 5000000, unit: "tokens", expiresAt: Date.parse("2099-01-19T04:30:16+08:00") },
      { scope: "glm-5.3-flash", remaining: 14996304, unit: "tokens", expiresAt: Date.parse("2099-01-12T00:03:36+08:00") },
      { scope: "glm-5.3-flashx", remaining: 3000000, unit: "tokens" },
      { scope: "通用", remaining: 1912831, unit: "tokens" },
      { scope: "搜索", remaining: 100, unit: "次" },
      { scope: "基础模型", remaining: 20, unit: "次" },
      { scope: "通用", remaining: 90000, unit: "tokens", expiresAt: at - 500 },
    ];
    await withGlm({ packs });
    has("glm", "1,912,831");
    has("glm", "0.00 CNY");
    has("glm", "6 个资源包");
    check(!row("glm").querySelector(".hot"), "Zero cash with packs is not exhausted");
    has("glm","自动 · GLM-5.3-Flash");
    has("glm","19,996,304");
    check(!row("glm").innerText.includes("3,000,000"),"FlashX was counted towards Flash");
    check(el('.optchips [data-agent="glm"]').title.includes("GLM-5.3-Flash"),"Composer does not show effective model");
    const glmChip = () => el('.optchips [data-agent="glm"]');
    glmChip().click();
    await wait();
    const [models, effort] = document.querySelectorAll(".optpop.agent select");
    check(models.selectedOptions[0].text.includes("GLM-5.3-Flash") && effort.selectedOptions[0].text.includes("low"), "Automatic preview lost effort");
    const pick = async (select, value) => {
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
      await wait();
    };
    await pick(models, "GLM-5.4");
    check(glmChip().title.includes("GLM-5.4") && !row("glm").innerText.includes("19,996,304"), "Explicit pin to default was ignored");
    check(models.options[0].text.includes("GLM-5.3-Flash"), "While pinned the auto option must still preview the correct route");
    await pick(effort, "max");
    await pick(models, "");
    has("glm", "自动 · GLM-5.3-Flash");
    check(glmChip().title.includes("max") && window.lastOptions.agentModels.glm.effort === "max", "Re-enabling auto erased effort");
    check(!window.lastOptions.agentModels.glm.model, "Manual model was kept pinned");
    el(".optpop .model-default").click();
    await wait();
    glmChip().click();
    await wait();
    window.agentsChanged(list.map(a => a.id === "glm" ? { ...a, openai: { ...a.openai, autoGlmPacks: false } } : a));
    await wait();
    check(!row("glm").innerText.includes("19,996,304"), "A Flash pack was counted toward pinned GLM-5.4");
    window.agentsChanged(list.map(a => a.id === "glm" ? { ...a, openai: { ...a.openai, model: "GLM-5.3-Flash" } } : a));
    await wait();
    has("glm", "本模型专属");
    has("glm", "19,996,304");
    has("glm", "1,912,831");
    check(!row("glm").innerText.includes("3,000,000"), "FlashX and Flash allowances were mixed");
    window.agentsChanged(list);
    await wait();
    row("glm").querySelector("button[aria-expanded=false]").click();
    await wait();
    for (const value of ["GLM-5.3-FlashX", "19,996,304", "5,000,000", "14,996,304", "3,000,000", "2099-01-12", "100 次", "20 次"]) has("glm", value);
    check(row("glm").scrollWidth <= row("glm").clientWidth + 1, "GLM resource details overflow");
    await withGlm({ packs, error: "HTTP 403", balances: [] });
    has("glm", "1,912,831");
    has("glm", "余额读取失败");
    await withGlm({ packError: "HTTP 403" });
    has("glm", "资源包读取失败");
    has("glm", "0.00 CNY");
    check(!row("glm").querySelector(".hot"), "A failed resource query was shown as exhausted");
    await withGlm({ packs: [{ ...packs[3], expiresAt: Date.now() + 350 }] });
    has("glm", "1 个资源包");
    await new Promise(resolve => setTimeout(resolve, 400));
    has("glm", "无可用资源包");
    check(!row("glm").innerText.includes("1,912,831"), "An expired resource allowance remained visible");
    await withGlm({ packs: [] });
    has("glm", "无可用资源包");
    check(row("glm").querySelector(".hot"), "No warning on a confirmed empty account");
    await withGlm({});
    for (const [selector, detail, expected] of [
      [".task-toggle", ".task-detail", "85.8"],
      [".overview-toggle", ".overview-body", "69"],
    ]) {
      const toggle = el(selector);
      const wasOpen = toggle.getAttribute("aria-expanded") === "true";
      if (!wasOpen) { toggle.click(); await wait(); }
      const meter = el(detail)?.querySelector('[role="meter"][aria-valuenow="' + expected + '"]');
      check(meter?.innerText === expected, detail + " missing remaining quota circle");
      if (!wasOpen) { toggle.click(); await wait(); }
    }
    check(!row("off") && !row("proxy"), "Large group or disabled agent expanded by default");
    el(".quota-more").click();
    await wait();
    has("proxy", "暂不支持");
    has("local", "本地");
    for (const node of document.querySelectorAll(".quota-row, .quota-row .quota, .panel-body"))
      check(node.scrollWidth <= node.clientWidth + 1, "Quota panel overflow " + node.className);
    const busy = id => row(id).getAttribute("aria-busy") === "true";
    const label = () => el(".quota-refresh").innerText.trim();
    window.quotaChanged({...q, refreshing:["gemini","glm"]});
    await wait();
    check(!busy("glm") && !busy("gemini") && label() === "刷新", "A background reading must not draw attention: " + label());
    let finish;
    window.mao.refreshQuota = () => new Promise(resolve => { finish = resolve; });
    el(".quota-refresh").click();
    await wait();
    check(busy("glm") && busy("gemini") && label() === "刷新中 2", "Pending sources not visible after a click: " + label());
    check(!busy("kimi"),"A fast provider was incorrectly marked busy");
    window.quotaChanged({...q,refreshing:["gemini"]});
    await wait();
    check(!busy("glm")&&!el(".quota-refresh").disabled,"Slow Gemini still blocks other sources");
    finish();
    await wait();
    check(!busy("gemini") && label() === "刷新", "Progress stayed on screen: " + label());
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
    checkRing("claude", "每周", 9, "--deepseek");
    check(!row("claude").querySelector('[role="meter"][aria-label="5 小时剩余额度"]'), "Expired short limit appears exhausted");
    const failed = { label: "额度读取失败", reason: "网络超时" };
    window.quotaChanged({ ...q, gemini: { ...q.gemini, failed } });
    await wait();
    checkRing("gemini", "每周", 100, "--ok");
    check(row("gemini").querySelector(".quota").title.includes("最近一次读取失败：网络超时"), "A failed reading is not mentioned next to the last numbers");
    window.quotaChanged({ ...q, gemini: { shortLabel: "5 小时", at: 0, failed } });
    await wait();
    has("gemini", "额度读取失败");
    check(row("gemini").querySelector(".quota").title.startsWith("网络超时"), "No reason for the missing numbers");
    window.quotaChanged({ ...q, codex: { ...q.codex, short: { ...q.codex.short, usedPercent: 40, resetsAt } },
      gemini: { ...q.gemini, short: { usedPercent: 70, resetsAt }, weekly: { usedPercent: 70.1, resetsAt } } });
    await wait();
    checkRing("codex", "每周", 60, "--ok");
    checkRing("gemini", "5 小时", 30, "--warn");
    checkRing("gemini", "每周", 29.9, "--deepseek");
    window.quotaChanged({ ...q, codex: { ...q.codex, short: { ...q.codex.short, usedPercent: 10, resetsAt: Date.now() + 350 } } });
    await wait();
    checkRing("codex", "每周", 90, "--ok");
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
