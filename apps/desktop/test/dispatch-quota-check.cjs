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
  const row = id => el('.group-quota [data-member="' + id + '"]');
  const has = (id, text) => check(row(id)?.innerText.includes(text), id + " missing " + text + ": " + row(id)?.innerText);
  // The number, and the arc around the portrait that belongs to it.
  const checkRing = (id, period, value, color, text = Math.floor(value) + "%") => {
    const figures = [...row(id).querySelectorAll(".quota-figure")];
    const meter = row(id).querySelector('[role="meter"][aria-label="' + period + '剩余额度"]');
    check(meter?.getAttribute("aria-valuenow") === String(value) && meter.querySelector("b").innerText === text, id + " wrong number for " + period + ": " + meter?.innerText);
    check(meter.getAttribute("aria-valuetext") === value + "%", id + " missing accessible percentage");
    const arcs = [...row(id).querySelectorAll(".quota-arc")];
    check(arcs.length === figures.length, id + " has a ring without a number");
    const arc = arcs[figures.indexOf(meter)];
    const style = getComputedStyle(arc);
    const expected = getComputedStyle(document.documentElement).getPropertyValue(color).trim();
    check(style.getPropertyValue("--left").trim() === String(value), id + " wrong arc length: " + style.getPropertyValue("--left"));
    check(style.getPropertyValue("--tone").trim() === expected, id + " wrong quota color");
    check(getComputedStyle(arc, "::before").backgroundImage.includes("conic-gradient") === value > 0, id + " wrong arc for " + value);
    const center = box => [box.x + box.width / 2, box.y + box.height / 2];
    const inner = arcs.at(-1).getBoundingClientRect(), face = row(id).querySelector(".avatar").getBoundingClientRect();
    const [x, y] = center(face);
    for (const box of arcs.map(node => node.getBoundingClientRect()))
      check(box.width === box.height && Math.abs(center(box)[0] - x) < 1 && Math.abs(center(box)[1] - y) < 1, id + " portrait not centered in its rings");
    check(face.width <= inner.width - 2 * parseFloat(style.getPropertyValue("--w")), id + " portrait covers its ring");
  };
  const packList = () => el(".group-quota .glm-pack-list");
  const choose = async id => { window.choose(id); await wait(); };
  try {
    window.agentsChanged(list);
    window.quotaChanged(q);
    await choose("b");
    if (el(".app.right-closed")) { el(".side-toggle.right").click(); await wait(); }
    check(row("claude").title.includes("重置"), "Reset time missing");
    check(![...document.querySelectorAll(".quota-arc")].some(arc => arc.getAnimations().length), "The rings move without being asked");
    checkRing("claude", "5 小时", 85.8, "--ok");
    checkRing("claude", "每周", 9, "--deepseek");
    checkRing("codex", "每周", 69, "--ok");
    checkRing("gemini", "5 小时", 0, "--deepseek");
    checkRing("gemini", "每周", 100, "--ok");
    const clock = new Date(resetsAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
    has("claude", clock + " 重置");
    has("gemini", clock + " 恢复");
    check(!row("codex").innerText.includes("重置"), "A reset time without need");
    check(row("gemini").querySelector(".pres.off") && row("gemini").title.startsWith("Gemini：额度已用完\n每周剩余 100%") && !row("claude").querySelector(".pres.off"),
      "The portrait does not show that the quota is used up: " + row("gemini").title);
    has("deepseek", "¥21.50");
    has("deepseek", "$0.47");
    const name = row("deepseek").querySelector(".quota-name");
    check(name.clientWidth >= name.scrollWidth, "Narrow panel truncated the built-in name");
    has("kimi", "¥9.12");
    check(row("kimi").querySelector(".quota-text").title.includes("9.12345 CNY"), "The exact balance is missing");
    has("glm", "¥0.00");
    check(["deepseek", "kimi", "glm"].every(id => !row(id).querySelector('[role="meter"], .quota-arc')), "API balances should still be displayed as money");
    check(row("glm").querySelector(".hot") && !row("deepseek").querySelector(".hot"), "No warning on an empty API account");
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
    // Amounts are cut off, never rounded up. The tooltip has all digits.
    const packTip = () => row("glm").querySelector(".quota-text").title;
    has("glm", "1.91M");
    has("glm", "19.99M");
    has("glm", "6 个资源包");
    check(["1,912,831 tokens", "19,996,304 tokens", "0.00 CNY"].every(text => packTip().includes(text)), "Exact amounts are missing: " + packTip());
    check(!row("glm").querySelector(".hot") && !row("glm").innerText.includes("¥"), "Zero cash with packs is not exhausted");
    const model = () => row("glm").querySelector(".quota-model");
    has("glm", "GLM-5.3-Flash");
    check(model().title.startsWith("专属包从旧到新依次使用") && model().title.endsWith("思考强度 low") && model().textContent.startsWith("自动"), "Automatic choice is not explained: " + model().title);
    // An older pack goes first, although that model does not know the level "low".
    await withGlm({ packs: [...packs, { scope: "glm-5.2", remaining: 700000, unit: "tokens" }] });
    check(model().textContent === "自动 · GLM-5.2" && model().title.endsWith("思考强度 high"), "The oldest pack is not used first: " + model().title);
    await withGlm({ packs: [...packs, { scope: "glm-5.2", remaining: 700000, unit: "tokens" }], spent: { "glm-5.2": { at: Date.now(), left: 700000 } } });
    check(model().textContent === "自动 · GLM-5.3-Flash", "A refused pack is still shown as the choice");
    await withGlm({ packs });
    check(!row("glm").innerText.includes("3.00M"),"FlashX was counted towards Flash");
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
    check(glmChip().title.includes("GLM-5.4") && !row("glm").innerText.includes("19.99M") && model().textContent === "GLM-5.4", "Explicit pin to default was ignored");
    check(models.options[0].text.includes("GLM-5.3-Flash"), "While pinned the auto option must still preview the correct route");
    await pick(effort, "max");
    await pick(models, "");
    check(model().textContent === "自动 · GLM-5.3-Flash", "Automatic choice did not come back");
    check(glmChip().title.includes("max") && window.lastOptions.agentModels.glm.effort === "max", "Re-enabling auto erased effort");
    check(!window.lastOptions.agentModels.glm.model, "Manual model was kept pinned");
    el(".optpop .model-default").click();
    await wait();
    glmChip().click();
    await wait();
    window.agentsChanged(list.map(a => a.id === "glm" ? { ...a, openai: { ...a.openai, autoGlmPacks: false } } : a));
    await wait();
    check(!row("glm").innerText.includes("19.99M"), "A Flash pack was counted toward pinned GLM-5.4");
    window.agentsChanged(list.map(a => a.id === "glm" ? { ...a, openai: { ...a.openai, model: "GLM-5.3-Flash" } } : a));
    await wait();
    has("glm", "专属");
    has("glm", "19.99M");
    has("glm", "1.91M");
    check(!row("glm").innerText.includes("3.00M"), "FlashX and Flash allowances were mixed");
    window.agentsChanged(list);
    await wait();
    row("glm").querySelector("button[aria-expanded=false]").click();
    await wait();
    for (const value of ["GLM-5.3-FlashX", "19,996,304", "5,000,000", "14,996,304", "3,000,000", "2099-01-12", "100 次", "20 次"])
      check(packList().innerText.includes(value), "Resource details miss " + value + ": " + packList().innerText);
    check(packList().scrollWidth <= packList().clientWidth + 1, "GLM resource details overflow");
    await withGlm({ packs, error: "HTTP 403", balances: [] });
    has("glm", "1.91M");
    has("glm", "余额读取失败");
    await withGlm({ packError: "HTTP 403" });
    has("glm", "资源包读取失败");
    has("glm", "¥0.00");
    check(!row("glm").querySelector(".hot"), "A failed resource query was shown as exhausted");
    await withGlm({ packs: [{ ...packs[3], expiresAt: Date.now() + 350 }] });
    has("glm", "1 个资源包");
    await new Promise(resolve => setTimeout(resolve, 400));
    has("glm", "无可用资源包");
    check(!row("glm").innerText.includes("1.91M") && !packList(), "An expired resource allowance remained visible");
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
      check(meter?.innerText === String(Math.floor(expected)) && meter.getBoundingClientRect().width <= 32, detail + " missing remaining quota circle");
      if (!wasOpen) { toggle.click(); await wait(); }
    }
    check(!row("off") && !row("proxy"), "Large group or disabled agent expanded by default");
    el(".quota-more").click();
    await wait();
    has("proxy", "暂不支持");
    has("local", "本地");
    for (const node of document.querySelectorAll(".quota-plans, .quota-plan, .quota-about, .quota-figures, .quota-account, .quota-text, .quota-line, .panel-body"))
      check(node.scrollWidth <= node.clientWidth + 1, "Quota panel overflow " + node.className + ": " + node.innerText);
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
    check(el(".panel-body").scrollWidth <= el(".panel-body").clientWidth, "The progress ring gives the panel a scrollbar");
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
    check(!row("claude").querySelector('[role="meter"][aria-label="5 小时剩余额度"]') && !row("claude").querySelector(".hot, .pres.off"), "Expired short limit appears exhausted");
    has("claude", "–");
    checkRing("claude", "每周", 9, "--deepseek");
    const failed = { label: "额度读取失败", reason: "网络超时" };
    window.quotaChanged({ ...q, gemini: { ...q.gemini, failed } });
    await wait();
    checkRing("gemini", "每周", 100, "--ok");
    check(row("gemini").title.includes("最近一次读取失败：网络超时"), "A failed reading is not mentioned next to the last numbers");
    window.quotaChanged({ ...q, gemini: { shortLabel: "5 小时", at: 0, failed } });
    await wait();
    has("gemini", "额度读取失败");
    check(row("gemini").title.startsWith("网络超时"), "No reason for the missing numbers");
    check(row("gemini").querySelectorAll(".quota-arc.empty").length === 2 && !row("gemini").querySelector('[role="meter"]'), "Missing numbers look like a used-up quota");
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
    window.quotaChanged(q);
    window.authChanged({ codex: { state: "signed_out", reason: "登录已过期", at } });
    await wait();
    has("codex", "未登录");
    check(row("codex").querySelector(".pres.off") && row("codex").title.endsWith("需要登录（登录已过期）") && !row("codex").querySelector('[role="meter"]'),
      "The tile does not say why there is no quota: " + row("codex").title);
    window.authChanged(await window.mao.getAuth());
    await wait();
    checkRing("codex", "每周", 69, "--ok");
    el(".quota-toggle").click();
    await wait();
    check(!row("claude"), "Quota section did not collapse");
    await choose("a");
    check(row("claude") && row("codex") && row("gemini") && !row("kimi"), "Active lead or selected group is wrong");
    await choose("b");
    check(!row("claude"), "Collapsed quota state lost");
    el(".quota-toggle").click();
    await wait();
    const filling = el(".quota-arc").getAnimations().length;
    check(!!filling === !matchMedia("(prefers-reduced-motion: reduce)").matches, "Opening the card should fill the rings once: " + filling);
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
