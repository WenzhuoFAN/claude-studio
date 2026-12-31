// Renderer + real provider catalog. Simulate IPC so this never uses an account,
// an installed command, or a network connection.
module.exports = win => win.webContents.executeJavaScript(`(async () => {
  const one = (s, root=document) => root.querySelector(s);
  const all = (s, root=document) => [...root.querySelectorAll(s)];
  const check = (ok, text) => { if (!ok) throw new Error(text); };
  const wait = (ms=80) => new Promise(resolve => setTimeout(resolve,ms));
  const click = async el => { check(el,"Missing button"); el.click(); await wait(); };
  const input = async (el,value) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(el, value);
    el.dispatchEvent(new Event("input",{bubbles:true})); await wait();
  };
  const card = id => one('[data-agent-card="' + id + '"]');
  const toggle = id => click(one(".agent-summary",card(id)));
  const button = (label,root=document) => all("button",root).find(b => b.innerText.trim() === label && b.offsetWidth);
  const api = window.mao, initial = await api.listAgents(), original = {};
  let roster = [
    {...initial[0],name:"小助手",role:"实现和重构",color:"#19c37d",type:"builtin"},
    {id:"deepseek",name:"DeepSeek",type:"builtin",builtin:"deepseek",enabled:true,role:"测试与文档",color:"#779dff"},
    {...initial[1],role:"通读项目",color:"#aa91ff",type:"cli"},
    {id:"glm",name:"GLM",role:"开发",type:"openai",enabled:true,openai:{baseUrl:"https://example.test/v1",model:"glm-5.4",hasKey:true}}
  ];
  const setup = {node:"v22",toolsDir:"/demo/tools",jobs:{},tools:[
    {id:"claude",path:"/demo/claude",managed:true,auth:{state:"ok"},version:"2.1"},
    {id:"codex",path:"/demo/codex",managed:true,auth:{state:"ok"},version:"0.172.0"},
    {id:"dsh",path:"/demo/dsh",key:{stored:true},version:"0.3"},
    {id:"gemini",path:"/demo/agy",managed:true,agy:{loggedIn:true},version:"1.5"},
    {id:"browser",path:null,chrome:{mode:"own",host:true,extension:true}}
  ]};
  const saved = [], probes = [], tested = [], catalogs = [], balances = [], installs = [], ownLogins = [];
  original.claudeModelLabels = api.claudeModelLabels;
  let kimiStatus = "listed";
  const saveSettings = api.saveSettings;
  const initialSettings = await api.getSettings();
  let finishProbe;
  let push;
  const mocks = {
    installTool: async id => {
      installs.push(id);
      const tool=setup.tools.find(t=>t.id===(id==="agy"?"gemini":id));
      tool.version=id==="claude"?"2.1.356":"9.0";
      if(id==="claude") Object.assign(tool,{path:"/demo/tools/claude",managed:true,update:undefined});
      return true;
    },
    agentModels: async (id, fresh) => {
      if (!["glm","kimi-old","missing"].includes(id)) return original.agentModels(id);
      catalogs.push([id, fresh]);
      return {models: ["glm-5.4","kimi-k3.1-pro"], check: {state: id === "kimi-old" ? kimiStatus : "listed"}};
    },
    refreshQuota: async ids => { balances.push(ids); },
    setAgentDefaults:async(id,model,effort,autoGlmPacks)=>{
      const a=roster.find(a=>a.id===id);
      const next={...a,openai:{...a.openai,autoGlmPacks}};
      roster=roster.map(item=>item.id===id?next:item);
      window.agentsChanged(roster);
      return next;
    },
    setupInfo:async()=>setup, onSetup:fn=>{push=fn;return ()=>{};},
    saveSettings:async patch=>{
      const next=await saveSettings(patch);
      if(Object.hasOwn(patch,"claudeProfile")) window.agentsChanged(roster);
      return next;
    },
    saveAgent:async (a,k)=>{
      const next={...a,id:a.id||"created"};
      if (next.type==="openai" && k!==undefined) next.openai={...a.openai,hasKey:!!k};
      saved.push([next,k]);
      roster=[...roster.filter(r=>r.id!==next.id),next];
      window.agentsChanged(roster);
      return next;
    },
    probeModels:async (base,key,id)=>{
      probes.push([base,key,id]);
      if (key==="slow-fixture") return new Promise(resolve=>{finishProbe=resolve;});
      return base.includes("bigmodel") ? {models:["glm-5.4","glm-live"]} : {models:[],error:"HTTP 404"};
    },
    testAgent:async (a,key)=>{ tested.push([a.id,key]); return {ok:true,text:a.name+" OK",durationSec:0.5}; },
    agentPresets:async()=>[{key:"dafeiyu",label:"本地大肥鱼",def:{id:"",name:"本地大肥鱼",type:"openai",role:"本地模型",color:"#4FB6D8",enabled:true,openai:{baseUrl:"http://127.0.0.1:18141/v1",model:"local"}}}],
    pickImage:async()=>"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aLMsAAAAASUVORK5CYII=",
    detectAgentPath:async id=>"/demo/"+id,
    setOwnLogin:async (id,on)=>{ ownLogins.push([id,on]); push({...setup,tools:setup.tools.map(t=>t.id===id?{...t,ownLogin:on}:t)}); },
    testAgentPath:async id=>({ok:true,text:id+" works"})
  };
  for (const [k,v] of Object.entries(mocks)) { original[k]=api[k]; api[k]=v; }
  try {
    window.agentsChanged(roster); await wait();
    await click(one(".side-settings"));
    check(all("[data-agent-card]").length===5 && !one(".setup-grid"),"Each agent needs exactly one card");
    check(one(".browser-settings") && !card("browser"),"Browser must be a separate tool");
    check(!one('.agent-summary[aria-expanded="true"]'),"Settings must open with every agent folded");
    await toggle("codex");
    check(card("codex").innerText.includes("小助手") && card("codex").innerText.includes("0.172.0") && button("重新登录",card("codex")),"Renamed Codex lost its login or version");
    check(one(".mpick",card("codex")).offsetWidth && button("编辑资料",card("codex")),"Setup, model and profile not together");
    const own=()=>all(".agent-switch",card("codex")).find(l=>/登录|不影响/.test(l.innerText));
    check(own().innerText.includes("共用登录") && !one("input",own()).checked,"Codex should share the computer's sign-in by default");
    await click(one("input",own()));
    check(JSON.stringify(ownLogins)==='[["codex",true]]' && one("input",own()).checked && own().innerText.includes("只用于本应用"),"The app's own sign-in was not switched on");
    push(setup); await wait();
    await click(button("程序路径",card("codex")));
    check(one(".ap-row input",card("codex")).placeholder.includes("/demo/codex"),"Wrong executable target");
    await click(button("测试",card("codex")));
    check(card("codex").innerText.includes("codex works"),"Path test not scoped to Codex");
    await toggle("deepseek");
    check(one(".agent-details",card("codex")).hidden && one(".sc-key",card("deepseek")),"DeepSeek lost its key or the previous card stayed open");
    const ds=()=>card("deepseek").innerText, harness=()=>one('.agent-special input',card("deepseek"));
    check(ds().includes("内置 API") && ds().includes("https://api.deepseek.com") && !ds().includes("运行程序") && !button("程序路径",card("deepseek")),"DeepSeek still depends on its Harness");
    await click(button("测试连接",card("deepseek")));
    check(tested.at(-1)[0]==="deepseek" && ds().includes("连接成功"),"The built-in DeepSeek connection was not tested");
    tested.pop();
    setup.tools[2].inUse=true;
    await click(harness());
    push({...setup}); await wait();
    check((await api.getSettings()).deepseekHarness===true && harness().checked && ds().includes("运行程序") && button("程序路径",card("deepseek")) && !button("测试连接",card("deepseek")),"The user's own Harness cannot be chosen");
    delete setup.tools[2].inUse;
    await click(harness());
    push({...setup}); await wait();
    check((await api.getSettings()).deepseekHarness===false && ds().includes("内置 API"),"DeepSeek did not return to its API");
    push({...setup,tools:setup.tools.map(t=>t.id==="dsh"?{...t,path:null,key:{stored:false}}:t)}); await wait();
    check(!harness() && ds().includes("缺少 Key") && !/安装|Harness/.test(ds()) && button("测试连接",card("deepseek")).disabled,"A computer without the Harness is asked to install it");
    push({...setup}); await wait();
    check(card("deepseek").innerText.includes("随当前对话权限") && button("刷新余额",card("deepseek")),"DeepSeek shared permissions or balance missing");
    await click(one(".agent-enable input",card("deepseek")));
    check(saved.at(-1)[0].enabled===false && !saved.at(-1)[1] && card("deepseek").innerText.includes("已停用"),"Enable switch changed the wrong field");
    push({...setup,jobs:{agy:{running:true,step:"正在下载",percent:46,log:[]}}}); await wait();
    check(card("gemini").innerText.includes("安装中"),"Collapsed Gemini lost install progress");
    await toggle("gemini");
    check(card("gemini").innerText.includes("正在下载") && button("取消",card("gemini")),"Missing install controls");
    // A restarted app has not run agy yet, so its pushes say nothing about the login.
    for (const [now, expected] of [
      [{}, "就绪"],
      [{agy:{loggingIn:false}}, "就绪"],
      [{agy:{loggingIn:true}}, "登录中"],
      [{}, "就绪"],
      [{agy:{loggedIn:false,loggingIn:false}}, "未登录"],
      [{agy:{loggingIn:false}}, "未检测"],
      [{}, "就绪"],
      [{path:"/other/agy",agy:{loggingIn:false}}, "未检测"],
    ]) {
      push({...setup,tools:setup.tools.map(t=>t.id==="gemini"?{...t,...now}:t)}); await wait();
      const label = one(".agent-status",card("gemini")).innerText;
      check(label===expected,"Gemini status after "+JSON.stringify(now)+": "+label+", expected "+expected);
    }
    push(setup); await wait();
    check(one(".agent-status",card("glm")).innerText==="就绪" && !tested.length,"A saved custom API should use automatic model discovery without generating text");
    const baseRoster = roster;
    roster = [...roster,
      {id:"kimi-old",builtin:"kimi",type:"openai",name:"Kimi",enabled:true,role:"开发",openai:{baseUrl:"https://api.moonshot.cn/v1",model:"kimi-k3.1-pro",hasKey:true}},
      {id:"missing",builtin:"glm",type:"openai",name:"GLM",enabled:false,role:"开发",openai:{baseUrl:"https://open.bigmodel.cn/api/paas/v4",model:"GLM-5.4",hasKey:false}}];
    window.agentsChanged(roster); await wait();
    const kimi=card("kimi-old");
    check(one(".agent-status",kimi).innerText==="就绪" && one(".agent-badge",kimi).innerText.includes("内置"),"Built-in Kimi needs automatic readiness under the original id");
    check(one(".agent-status",card("missing")).innerText.includes("Key")&&!catalogs.some(([id])=>id==="missing"),"Unconfigured built-ins should request a key without probing");
    await toggle("missing");
    check(button("刷新模型",card("missing"))?.disabled,"Do not fetch models for an unconfigured API");
    check(button("设置 Key",card("missing")) && one(".agent-enable input",card("missing")).disabled,"Missing key should not permit dispatch");
    check(all(".mpick option",card("missing")).filter(o=>o.value.toLowerCase()==="glm-5.4").length===1,"Legacy GLM casing duplicated the model");
    await click(button("编辑资料与接入",card("missing")));
    const unconfigured = one(".agent-editor",card("missing"));
    check(button("测试连接",unconfigured).disabled && button("检测模型",unconfigured).disabled, "Missing key must not send a built-in probe");
    await click(button("取消",unconfigured));
    roster=roster.map(a=>a.id!=="missing"?a:{...a,enabled:true,openai:{...a.openai,hasKey:true}});
    window.agentsChanged(roster);
    window.quotaChanged({apiBalances:{
      missing:{balances:[{currency:"CNY",total:"16.52"}],at:Date.now(),packs:[{unit:"tokens",scope:"通用",remaining:32500}]},
      "kimi-old":{balances:[{currency:"CNY",total:"23.41"}],at:Date.now()}
    }});
    await wait();
    check(card("missing").innerText.includes("16.52") && card("missing").innerText.includes("32,500") && button("刷新余额",card("missing")),"Missing GLM packages or balance");
    await toggle("kimi-old");
    check(kimi.innerText.includes("23.41")&&!kimi.innerText.includes("16.52"),"Kimi should use its own balance");
    check(!button("删除",kimi) && button("刷新余额",kimi) && button("更换 Key",kimi) && button("测试连接",kimi),"Built-in API connection or balance controls missing");
    await click(button("刷新余额",kimi));
    check(balances.at(-1)?.join()==="kimi-old","Balance refresh leaked to another agent");
    const count=catalogs.length;
    await click(button("刷新模型",kimi));
    check(catalogs.length===count+1 && catalogs.at(-1).join()==="kimi-old,true" && !tested.length,"Kimi refresh should only query its own model list");
    kimiStatus = "auth";
    await click(button("重新检测",one(".agent-heading")));
    check(catalogs.some(([id,f])=>id==="kimi-old"&&f) && one(".agent-status",kimi).classList.contains("warn") && !tested.length,"Recheck must refresh the catalog without paying for a generation");
    await click(button("测试连接",kimi));
    check(one(".agent-status",kimi).innerText==="就绪" && kimi.innerText.includes("Kimi OK"),"Kimi manual verification did not recover");
    await click(button("编辑资料与接入",kimi));
    check(!button("命令行程序",kimi) && one(".api-fields",kimi),"Built-in API must keep its transport and allow changing the endpoint");
    await click(button("取消",one(".agent-editor",kimi)));
    roster=baseRoster; window.agentsChanged(roster); await wait();
    await toggle("glm");
    check(button("测试连接",card("glm")) && button("删除",card("glm")) && !button("删除",card("codex")),"Custom agent actions missing");
    check(!one(".glm-pack-toggle",card("glm")),"GLM automation exposed for third-party URL");
    roster=roster.map(a=>a.id!=="glm"?a:{...a,openai:{...a.openai,baseUrl:"https://open.bigmodel.cn/api/paas/v4"}});
    window.agentsChanged(roster); await wait();
    const prefer=()=>one(".glm-pack-toggle input",card("glm"));
    check(prefer()?.checked,"Missing GLM auto-select default");
    check(card("glm").innerText.includes("max")&&!card("glm").innerText.includes("medium"),"Incorrect reasoning controls");
    await click(prefer());
    check(!prefer().checked && roster.find(a=>a.id==="glm").openai.autoGlmPacks===false,"Could not opt out of GLM auto selection");
    await click(prefer());
    await click(button("测试连接",card("glm")));
    check(card("glm").innerText.includes("GLM OK"),"Custom test result missing");
    check(one(".sc-key",card("glm"))?.innerText.includes("已加密保存"),"Custom API credentials status missing");
    await click(button("更换 Key",card("glm")));
    await input(one(".sc-key input",card("glm")),"replacement-only");
    await click(button("保存",one(".sc-key",card("glm"))));
    check(saved.at(-1)[0].id==="glm" && saved.at(-1)[1]==="replacement-only" && !one(".sc-key input",card("glm")),"Key replacement must use the open agent");
    await click(button("编辑资料与接入",card("glm")));
    const existing=one(".agent-editor",card("glm"));
    check(existing && !one("input[type=password]",existing).value,"Saved key exposed to the editor");
    await input(one('[aria-label="接口地址"]',existing),"https://new.example.test/v1");
    check(button("保存",existing).disabled && button("测试连接",existing).disabled && button("检测模型",existing).disabled,
      "Saved key must not follow an edited URL");
    await click(one(".api-fields .check input",existing));
    await click(button("测试连接",existing));
    check(tested.at(-1)[0]==="glm" && tested.at(-1)[1]===null,"Explicit removal must not use stored credentials");
    await click(button("取消",existing));
    await click(one(".agent-add"));
    check(all(".provider-row").length===3 && all(".provider-chip").length>=24,"Lost provider presets");
    check(all(".provider-chip").filter(chip=>!chip.innerText.includes("自定义")).every(chip=>one("img.provider-mark",chip)),"A preset is missing its provider logo");
    await click(button("智谱 GLM"));
    const edit = one(".agent-editor");
    check(edit.innerText.includes("额外账号"),"Adding a new GLM account must be distinguished from configuring the built-in member");
    check(edit.innerText.includes("随当前对话权限") && !one('select[aria-label="项目权限"]',edit), "API permissions must follow the conversation");
    const model = one("input[list]",edit);
    check(model.value==="glm-5.4" && !probes.length,"Preset model or key gating broken");
    const key = one("input[type=password]",edit);
    await input(key,"offline-test-only");
    await wait(900);
    check(probes.length===1 && probes[0][0]==="https://open.bigmodel.cn/api/paas/v4" && edit.innerText.includes("检测到 2 个可用模型"),"Automatic provider model discovery broken");
    await input(key,"slow-fixture");
    await click(button("检测模型",edit));
    await click(button("DeepSeek",edit));
    finishProbe({models:["stale-model"]}); await wait();
    check(!one('option[value="stale-model"]',edit),"Previous provider response overwrote the new provider");
    check(key.value==="" && model.value==="deepseek-v4-pro","Provider switch retained another provider's key or model");
    await input(key,"second-fixture");
    await click(button("检测模型",edit));
    check(edit.innerText.includes("HTTP 404") && one('option[value="deepseek-flash"]',edit),"Manual fallback list missing");
    await input(model,"manual-model");
    await click(button("保存",edit));
    check(saved.at(-1)[0].openai.projectAccess === "run", "Legacy API project access metadata changed unexpectedly");
    check(saved.at(-1)[0].openai.model==="manual-model" && saved.at(-1)[1]==="second-fixture","Manual model or key lost on save");
    check(one(".agent-summary",card("created")).getAttribute("aria-expanded")==="true","New agent not selected");
    check(!document.body.innerText.includes("second-fixture"),"A key appeared on the card");
    await click(one(".agent-add"));
    await click(button("使用本地大肥鱼模板"));
    const local=one(".agent-editor");
    check(one("input[list]",local).value==="local" && one(".ae-avatar img",local),"Local preset missing its model or avatar");
    await click(button("命令行程序",local));
    check(one(".ae-fields input",local) && local.innerText.includes("参数模板") && !one(".provider-picker",local),"CLI setup not available");
    one(".ae-fields input",local).dispatchEvent(new KeyboardEvent("keydown",{bubbles:true,key:"Escape"})); await wait();
    check(!one(".agent-editor") && one(".settings"),"Escape should only close the editor");
    await toggle("gemini");
    await click(button("更新 Antigravity CLI",card("gemini")));
    check(installs.join()==="agy" && one(".sc-version",card("gemini")).innerText.includes("9.0"),"Update the correct Gemini tool");
    await toggle("codex");
    await click(button("更新 Codex CLI",card("codex")));
    check(installs.join()==="agy,codex" && one(".sc-version",card("codex")).innerText.includes("9.0"),"Update only the selected managed program");
    await click(button("编辑资料",card("codex")));
    const profile=one(".agent-editor",card("codex"));
    check(!one(".api-fields",profile) && !one(".seg",profile),"Cannot replace a built-in connection");
    check(one(".ae-circle .default-provider-avatar",profile),"Built-in profile did not default to its provider logo");
    await click(one(".ae-circle",profile));
    check(one(".crop-bg",profile)?.getBoundingClientRect().height>=innerHeight,"Avatar crop must cover the viewport");
    window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape"})); await wait();
    check(!one(".crop-bg") && one(".agent-editor",card("codex")),"Escape from crop should return to profile");
    await input(one(".ae-name input",profile),"新名字");
    await click(button("保存",profile));
    check(card("codex").innerText.includes("新名字") && button("重新登录",card("codex")),"Renaming broke setup mapping");
    await toggle("claude");
    check(!one(".agent-enable",card("claude")) && button("编辑资料",card("claude")),"Claude must have an editable profile");
    check(button("更新 Claude Code",card("claude")),"Missing update for the managed Claude Code installation");
    await click(button("刷新模型",card("claude")));
    check(setup.tools[0].version==="2.1" && installs.join()==="agy,codex","Checking models must not install software");
    await click(button("更新 Claude Code",card("claude")));
    check(installs.join()==="agy,codex,claude" && one(".sc-version",card("claude")).textContent.includes("2.1.356"),"Installed Claude Code version did not refresh");
    push({...setup,tools:setup.tools.map(t=>t.id==="claude"?{...t,managed:false}:t)}); await wait();
    check(!button("更新 Claude Code",card("claude")) && button("刷新模型",card("claude")),"Custom CLI can refresh but must not be updated by Studio");
    const hint = () => card("claude").innerText.includes("有新版 v2.1.356");
    check(!hint() && !button("装最新版到应用里",card("claude")),"A current Claude Code needs no update hint");
    // An older program on this computer: say why new models are missing and offer the app's own copy.
    Object.assign(setup.tools[0],{path:"/usr/bin/claude",managed:false,version:"2.1.353",update:"2.1.356"});
    await click(button("重新检测",one(".agent-heading")));
    check(hint() && button("装最新版到应用里",card("claude")) && !button("更新 Claude Code",card("claude")),"Outdated Claude Code: missing hint or install button");
    push({...setup,tools:setup.tools.map(({version,update,...t})=>t)}); await wait();
    check(hint() && one(".sc-version",card("claude")).textContent.includes("2.1.353"),"A push without versions dropped the update hint");
    await click(button("刷新模型",card("claude")));
    check(hint() && installs.join()==="agy,codex,claude","Refreshing the models must keep the hint and install nothing");
    await click(button("装最新版到应用里",card("claude")));
    check(installs.at(-1)==="claude" && !hint() && button("更新 Claude Code",card("claude")),"The app's own copy did not replace the old one");
    // From then on the app keeps it up to date. Its new version and models show up without a click.
    const auto = id => all(".agent-special .agent-switch",card(id)).find(l=>l.innerText.includes("自动更新"))?.querySelector("input");
    const families = () => all(".mpick option",card("claude")).map(o => o.value);
    check(auto("claude").checked && !families().includes("saga"),"The app's own Claude Code must be kept up to date by default");
    Object.assign(setup.tools[0],{version:"2.1.356",update:"2.2.0"});
    window.envChanged(); await wait();
    check(card("claude").innerText.includes("会在空闲时自动更新"),"The hint must say that the update comes by itself");
    await click(auto("claude"));
    check((await api.getSettings()).autoUpdateTools===false && !auto("claude").checked && !card("claude").innerText.includes("会在空闲时自动更新"),"Automatic updates cannot be turned off");
    await click(auto("claude"));
    api.claudeModelLabels = async () => ({default:"Saga 6",opus:"Opus 5.6",saga:"Saga 6"});
    Object.assign(setup.tools[0],{version:"2.2.0",update:undefined});
    window.envChanged(); await wait();
    check(one(".sc-version",card("claude")).textContent.includes("2.2.0") && all(".mpick option",card("claude")).some(o => o.value==="saga" && o.innerText==="Saga 6"),"An update in the background did not refresh the version and the models");
    check(["opus","sonnet","fable","haiku"].every(m => families().includes(m)),"A new family replaced the usual ones");
    push({...setup,tools:setup.tools.map(t=>t.id==="claude"?{...t,managed:false}:t)}); await wait();
    check(!auto("claude"),"A program installed elsewhere is not updated by the app");
    push(setup); await wait();
    await click(button("编辑资料",card("claude")));
    const claude=one(".agent-editor",card("claude"));
    check(!one(".api-fields",claude) && !one(".seg",claude) && one(".ae-circle .default-provider-avatar",claude),"Claude profile lost its native connection or default logo");
    const registrySaves=saved.length;
    await input(one(".ae-name input",claude),"Claude·审查");
    await input(one('input[type="color"]',claude),"#ab12cd");
    const role=one("textarea",claude);
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(role,"复杂项目审查");
    role.dispatchEvent(new Event("input",{bubbles:true})); await wait();
    await click(button("选择头像",claude));
    const crop=one(".crop-bg",claude);
    const confirmCrop=button("确定",crop);
    for(let i=0;i<20&&confirmCrop.disabled;i++) await wait();
    check(!confirmCrop.disabled,"Claude avatar crop did not load");
    await click(confirmCrop);
    const cropped=one(".ae-circle img",claude)?.getAttribute("src");
    check(cropped?.startsWith("data:image/png;base64,"),"Claude avatar crop was not applied");
    await click(button("保存",claude));
    const savedClaude=(await api.getSettings()).claudeProfile;
    check(saved.length===registrySaves && savedClaude.name==="Claude·审查" && savedClaude.role==="复杂项目审查" && savedClaude.color==="#ab12cd" && savedClaude.avatar===cropped,"Claude profile saved incorrectly or modified the agent registry");
    check(card("claude").innerText.includes("Claude·审查") && one(".agent-summary img",card("claude"))?.getAttribute("src")===cropped && button("重新登录",card("claude")),"Claude's card did not refresh after saving its profile");
    await click(button("编辑资料",card("claude")));
    const reopened=one(".agent-editor",card("claude"));
    check(one(".ae-circle img",reopened)?.getAttribute("src")===cropped,"Claude avatar missing when reopening editor");
    await click(button("恢复默认头像",reopened));
    check(one(".ae-circle .default-provider-avatar",reopened),"Claude default avatar not restored in preview");
    await click(button("保存",reopened));
    check(!(await api.getSettings()).claudeProfile.avatar && one(".agent-summary img.provider-avatar",card("claude")),"Reset Claude avatar did not persist");
  } finally {
    one(".settings-head .back")?.click();
    await saveSettings({claudeProfile:initialSettings.claudeProfile,autoUpdateTools:undefined});
    Object.assign(api,original); window.agentsChanged(initial); window.quotaChanged(await api.getQuota()); window.envChanged(); await wait();
  }
})()`);
