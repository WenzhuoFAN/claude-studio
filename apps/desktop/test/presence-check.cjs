// Exercise the actual sidebar with changing availability and a newly added agent.
module.exports = win => win.webContents.executeJavaScript(`(async () => {
  const wait = () => new Promise(resolve => setTimeout(resolve, 160));
  const check = (ok, text) => { if (!ok) throw new Error(text); };
  const api = window.mao;
  const original = api.status;
  const agents = await api.listAgents();
  const extra = { id:"new-agent", name:"新智能体", color:"#bd85ff", enabled:true, type:"openai", openai:{baseUrl:"https://example.test/v1",model:"test",hasKey:true} };
  let env = { claude:"claude", codex:"codex", dsh:"dsh", deepseekKey:true, bridgeBuilt:true, root:"/demo", agents:{gemini:"",fixed:"没有设置程序"} };
  const avatar = id => document.querySelector('.sidebar-team .pres[data-agent="' + id + '"]');
  const ring = node => getComputedStyle(node, "::before");
  const active = id => {
    const node = avatar(id);
    check(node, "Missing presence avatar: " + id);
    const style = ring(node);
    check(style.backgroundImage.includes("conic-gradient") && style.maskImage !== "none", "Missing flowing ring: " + id);
    check(getComputedStyle(node).boxShadow !== "none", "Missing online glow: " + id);
    check(getComputedStyle(node.querySelector(".avatar")).borderTopWidth === "0px", "Old provider-colored border: " + id);
    return style.backgroundImage;
  };
  const offline = id => {
    const node = avatar(id);
    check(node && ring(node).content === "none" && ring(node).animationName === "none", "Offline agent still has a ring: " + id);
    check(getComputedStyle(node).boxShadow === "none", "Offline agent still glows: " + id);
  };
  try {
    api.status = async () => env;
    const roster = [...agents, {id:"deepseek",name:"DeepSeek",enabled:true,builtin:"deepseek",type:"builtin"}];
    window.agentsChanged(roster);
    await wait();
    const green = active("claude");
    check(["codex","gemini","deepseek"].every(id => active(id) === green), "Built-in agents have different ring colors");
    window.choose("b"); await wait();
    const panel = document.querySelector(".panel");
    const group = panel?.querySelector(".wg-toggle");
    const wasOpen = group?.getAttribute("aria-expanded") === "true";
    if (group && !wasOpen) { group.click(); await wait(); }
    const panelAvatars = [...(panel?.querySelectorAll(".wg-members .pres, .quota-row .pres") ?? [])];
    check(panelAvatars.length > 0 && panelAvatars.every(node => node.classList.contains(avatar(node.dataset.agent)?.classList.contains("off") ? "off" : "on") || node.classList.contains("busy")), "Dispatch status does not match sidebar");
    check(panelAvatars.filter(node=>!node.classList.contains("off")).every(node=>ring(node).backgroundImage===green), "Dispatch avatar ring differs from sidebar");
    if (group && !wasOpen) { group.click(); await wait(); }

    offline("fixed");
    check(!document.querySelector(".sidebar-team .presence-dot, .sidebar-team .bridge-dot"), "Status dots are still visible");
    check(document.querySelector(".team-label").innerText.includes("4 位在线"), "Online count changed");

    env = {...env, agents:{...env.agents, [extra.id]:""}};
    window.agentsChanged([...roster, extra]);
    await wait();
    check(active(extra.id) === green, "New agent doesn't share the same green ring");
    check(avatar(extra.id).querySelector(".avatar.letter"), "Missing custom fallback avatar");

    if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
      const before = ring(avatar(extra.id)).transform;
      await wait();
      check(ring(avatar(extra.id)).transform !== before, "Online light doesn't move");

      const list = document.querySelector(".presence");
      list.style.width = "238px"; // Exactly fits six 30px avatars, five 10px gaps and two 4px paddings.
      const animations = list.getAnimations({subtree:true}).filter(animation => animation.animationName === "presence-flow");
      check(animations.length === 5, "Expected five animated rings");
      animations.forEach(animation => animation.pause());
      for (const phase of [0, 400, 800, 1200]) {
        animations.forEach(animation => { animation.currentTime = phase; });
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const avatars = [...list.querySelectorAll(".pres")];
        check(list.scrollHeight === list.clientHeight && list.scrollWidth === list.clientWidth,
          "The rotating rings created a scrollbar at " + phase + "ms");
        check(avatars.length === 6 && avatars.every(node => node.offsetTop === avatars[0].offsetTop),
          "An avatar wrapped even though the row fit");
      }
      list.style.removeProperty("width");
      animations.forEach(animation => animation.play());
    }

    window.activityChanged({codex:1});
    await wait();
    check(active("codex") === green && avatar("codex").title.includes("工作中"), "Working agent lost its green ring or tooltip");
    check(document.querySelector(".team-label").innerText.includes("1 位工作中"), "Working count changed");

    env = {...env, codex:null, agents:{...env.agents,[extra.id]:"连接失败"}};
    window.envChanged();
    await wait();
    offline("codex");
    offline(extra.id);
    env = {...env, codex:"codex", agents:{...env.agents,[extra.id]:""}};
    window.envChanged();
    await wait();
    check(active(extra.id) === green && active("codex") === green, "Reconnected agent did not regain green ring");
  } finally {
    api.status = original;
    window.activityChanged({});
    window.agentsChanged(agents);
    await wait();
  }
})()`);
