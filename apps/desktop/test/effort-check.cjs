// Exercise both entry points with a provider catalog, including a legacy default.
module.exports = win => win.webContents.executeJavaScript(`(async () => {
  const wait = () => new Promise(resolve => setTimeout(resolve, 100));
  const check = (ok, message) => { if (!ok) throw new Error(message); };
  const one = selector => document.querySelector(selector);
  const change = async (el, value) => {
    if (el.matches('[role="radiogroup"]')) {
      const input = [...el.querySelectorAll("input")].find(i=>i.value===value);
      check(input && !input.disabled,"Missing effort " + value);
      input.click();
      await wait();
      return;
    }
    el.value = value;
    check(el.value === value, "Missing option " + value);
    el.dispatchEvent(new Event("change", { bubbles: true }));
    await wait();
  };
  const agents = await window.mao.listAgents();
  const original = await window.mao.getSettings();
  const models = window.mao.agentModels;
  const claudeLabels = window.mao.claudeModelLabels;
  const save = window.mao.setAgentDefaults;
  let roster = [
    ...agents,
    {id:"deepseek", name:"DeepSeek", type:"builtin", builtin:"deepseek", enabled:true, defaultEffort:"medium"},
    {id:"api", name:"API", type:"openai", enabled:true, openai:{model:"chat"}, defaultEffort:"future"},
  ];
  const saved = [];
  window.mao.agentModels = async id => id === "api" ? {models:["chat"], efforts:{chat:["minimal","max"]}} : models(id);
  window.mao.setAgentDefaults = async (id,model,effort) => {
    saved.push([id,model,effort]);
    roster = roster.map(a => a.id === id ? {...a,defaultModel:model ?? a.defaultModel,defaultEffort:effort ?? a.defaultEffort} : a);
    window.agentsChanged(roster);
  };
  const row = name => [...document.querySelectorAll("[data-agent-card]")].find(el => el.querySelector(".agent-name").innerText === name);
  const open = async name => {
    const b = row(name).querySelector(".agent-summary");
    if (b.getAttribute("aria-expanded") !== "true") { b.click(); await wait(); }
  };
  const picker = name => row(name).querySelector(".epick");
  const labels = name => [...picker(name).querySelectorAll("input, option")].filter(o=>o.value && !o.disabled)
    .map(o=>o.labels?.[0]?.innerText ?? o.text).join("/");
  const selected = name => picker(name).querySelector("input:checked, option:checked");
  try {
    window.agentsChanged(roster);
    await wait();
    one(".side-settings").click(); await wait();
    check(row("Claude").querySelector(".agent-brief").textContent.includes("Sonnet 5.5"),"Missing version on Claude settings card");
    await open("Claude");
    const claude = row("Claude").querySelector(".mpick select");
    check(claude.selectedOptions[0].text==="Sonnet 5.5" && claude.options[0].text.includes("Haiku 5.3"),"Studio and CLI defaults must be distinct");
    check(claude.querySelector('option[value="fable"]').text==="Fable 5.2","Missing Fable version");
    await change(claude,"opus");
    check(window.savedPatch.claudeModel==="opus" && claude.selectedOptions[0].text==="Opus 5.6","Stored a versioned label instead of an alias");
    window.mao.claudeModelLabels = async () => ({opus:"Opus 5.7",sonnet:"Sonnet 5.5"});
    one(".agent-heading .agent-action").click(); await wait();
    check(claude.selectedOptions[0].text==="Opus 5.7" && claude.querySelector('option[value="haiku"]').text==="Haiku","Recheck did not refresh versions or fell back to a guessed version");
    check(picker("Claude").matches('[role="radiogroup"]') && labels("Claude")==="Low/Medium/High/XHigh/Max","Claude Code effort names");
    await open("Codex");
    check(picker("Codex").querySelector('input[value=xhigh]')?.labels[0].offsetWidth > 0, "Official levels must be visible before opening a menu");
    check(labels("Codex")==="Low/Medium/High/Extra high/Max/Ultra","Codex effort names and model catalog");
    await open("Gemini");
    check(labels("Gemini")==="Low/Medium/High/XHigh","Antigravity variant names");
    await open("DeepSeek");
    check(labels("DeepSeek")==="Off/Low/High/Max","DeepSeek should offer Off and Max, never Medium");
    check(selected("DeepSeek").value==="medium" && row("DeepSeek").innerText.includes("High") && row("DeepSeek").innerText.includes("medium"),"Legacy DeepSeek effort must be explained");
    await open("API");
    check(labels("API")==="minimal/max" && selected("API").value==="future" && row("API").innerText.includes("future"),"Unknown saved API level replaced or reinterpreted");
    await open("固定配置");
    check(picker("固定配置").disabled && !saved.length,"Opening settings should neither enable fixed tools nor write defaults");
    await open("DeepSeek");
    await change(picker("DeepSeek"),"off");
    check(saved.at(-1).join("/") === "deepseek//off","DeepSeek token was translated");
    await open("Codex");
    await change(row("Codex").querySelector(".mpick select"),"");
    check(labels("Codex")==="Low/High","Using the CLI model should respect its advertised levels");
    await change(row("Codex").querySelector(".mpick select"),original.codexModel);
    const before = picker("Codex").getBoundingClientRect();
    await change(picker("Codex"),"xhigh");
    check(selected("Codex").value==="xhigh" && selected("Codex").labels[0].title.includes("xhigh"),"Codex selection lost its native identifier");
    check(picker("Codex").getBoundingClientRect().left===before.left,"Saving moved the effort controls");
    check(window.savedPatch.codexEffort==="xhigh" && !window.savedPatch.codexModel,"Wrong Codex config key or value");
    await open("Gemini");
    await change(picker("Gemini"),"xhigh");
    await change(row("Gemini").querySelector(".mpick select"),"pro");
    check(labels("Gemini")==="Low/Medium/High" && selected("Gemini").value==="","Incompatible XHigh survived switching Gemini model");
    await change(row("Gemini").querySelector(".mpick select"),"gemini-pro-orchestrator");
    check(picker("Gemini").disabled && !labels("Gemini"),"Orchestrator has a fixed reasoning budget");
    one(".settings-head .back").click(); await wait();
    window.choose("b"); await wait();
    one('.optchips [data-agent="claude"]').click(); await wait();
    const conversationModel = one(".optpop.agent select");
    check(conversationModel.selectedOptions[0].text.includes("Opus 5.7"),"Conversation missed refreshed settings default");
    await change(conversationModel,"sonnet");
    check(window.lastOptions.claudeModel==="sonnet" && conversationModel.selectedOptions[0].text==="Sonnet 5.5","Conversation override lost its alias or version");
    one(".model-default").click(); await wait();
    one('.optchips [data-agent="codex"]').click(); await wait();
    const fields = one(".optpop.agent").querySelectorAll("select");
    check(fields[1].selectedOptions[0].text.includes("Extra high") && fields[1].title.includes("xhigh"),"Default in the composer did not follow settings");
    await change(fields[1],"ultra");
    check(window.lastOptions.codexEffort==="ultra","Composer wrote a display label");
    one(".model-default").click(); await wait();
    one('.optchips [data-agent="codex"]').click();
  } finally {
    one(".settings-head .back")?.click();
    window.mao.agentModels = models;
    window.mao.claudeModelLabels = claudeLabels;
    window.mao.setAgentDefaults = save;
    await window.mao.saveSettings({claudeModel:original.claudeModel,codexModel:original.codexModel,codexEffort:original.codexEffort});
    window.agentsChanged(agents);
    window.choose("a");
    await wait();
  }
})()`);
