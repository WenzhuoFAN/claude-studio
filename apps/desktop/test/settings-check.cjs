module.exports = (win) =>
  win.webContents.executeJavaScript(`(async () => {
  const wait = () => new Promise(resolve => setTimeout(resolve, 110));
  const check = (ok, name) => { if (!ok) throw new Error(name); };
  const one = selector => document.querySelector(selector);
  const open = async () => { one(".side-settings").click(); await wait(); };
  const close = async () => { one(".settings .back").click(); await wait(); };
  const split = () => one(".s-defaults input[type=checkbox]");
  const page = async id => {
    const button = one('.settings-nav [data-page="' + id + '"]');
    check(button, "Missing settings destination " + id);
    button.click();
    await wait();
    check(button.getAttribute("aria-current") === "page", "Wrong settings destination " + id);
    check(one(".settings-body").scrollWidth <= one(".settings-body").clientWidth + 1, "Settings overflow " + id);
  };
  const previous = window.mao.getUpdate;
  const models = window.mao.agentModels;
  let modelLoads = 0;
  window.mao.agentModels = async id => {modelLoads++; return models(id);};
  const listen = window.mao.onUpdate;
  const checkUpdate = window.mao.checkUpdate;
  let publish;
  window.mao.getUpdate = async () => ({state:"ready", current:"1.3.50", version:"1.3.51"});
  window.mao.onUpdate = callback => {publish = callback;return () => {};};
  window.mao.checkUpdate = async () => {
    publish({state:"checking",current:"1.3.50"});
    await new Promise(r => setTimeout(r, 190));
    const next = {state:"ready",current:"1.3.50",version:"1.3.52",checkedAt:Date.now()};
    publish(next);
    return next;
  };
  try {
    await open();
    check(one(".settings").contains(document.activeElement) && one(".app").inert, "Settings must own keyboard focus");
    await page("about");
    check(modelLoads === 0, "Checking updates should not query agent models");
    await page("agents");
    const gemini = one('[data-agent-card="gemini"] .agent-summary');
    gemini.click();
    await wait();
    const firstLoad = modelLoads;
    check(firstLoad === 1, "Opening an agent should only load its own models");
    await page("models");
    check(!one(".s-models"), "Agent models must not be duplicated on the scheduling page");
    check(split()?.checked && split().offsetHeight > 0, "Adaptive splitting should be on");
    split().click();
    await page("agents");
    check(gemini.getAttribute("aria-expanded") === "true", "Changing sections lost the open agent");
    one('[data-agent-card="gemini"] .agent-special input').click();
    await wait();
    check("geminiBackground" in window.savedPatch && !("smartSplit" in window.savedPatch), "Saving an agent option committed the scheduling draft");
    await page("appearance");
    const style = one('.s-look [role=radio][aria-checked=false]');
    const current = one('.s-look [role=radio][aria-checked=true]');
    current.focus();
    current.dispatchEvent(new KeyboardEvent("keydown", {key:"ArrowRight", bubbles:true, cancelable:true}));
    await wait();
    check(style.getAttribute("aria-checked")==="true" && document.activeElement===style, "Arrow keys should switch the selected appearance");
    await page("models");
    check(modelLoads === firstLoad, "Switching sections reloaded all agent models");
    check(!split().checked, "Changing appearance reverted the pending split choice");
    one(".s-defaults button.primary").click();
    await wait();
    check(!window.savedPatch.smartSplit && !("claudeModel" in window.savedPatch), "Saving scheduling also rewrote an unrelated preference");
    await page("groups");
    const oldAgents = await window.mao.listAgents();
    const oldSave = window.mao.saveGroupPreset;
    let savedGroup;
    try {
      window.agentsChanged([...oldAgents,
        {id:"custom-api",type:"openai",enabled:true,name:"自选组长",openai:{baseUrl:"http://localhost",model:"test"}},
        {id:"custom-cli",type:"cli",enabled:true,name:"本地助手",cli:{exe:"local",args:""}},
        {id:"deepseek",type:"builtin",builtin:"deepseek",enabled:true,name:"DeepSeek"},
        {id:"off",type:"cli",enabled:false,name:"已停用",cli:{exe:"local",args:""}},
      ]);
      window.mao.saveGroupPreset = async g => {savedGroup=g;};
      await wait();
      one(".s-groups .sec-head button.btn").click();
      await wait();
      const lead = one('.gp-editor select[aria-label="组长"]');
      const values = [...lead.options].map(o=>o.value);
      check(["custom-api","custom-cli","deepseek"].every(id=>values.includes(id)) && !values.includes("off"), "Incorrect custom leads");
      check(lead.value === "" && !one(".gp-editor input:checked"), "New groups must start empty");
      const name = one(".gp-editor input");
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(name,"自选组");
      name.dispatchEvent(new Event("input",{bubbles:true}));
      lead.value="custom-api";
      lead.dispatchEvent(new Event("change",{bubbles:true}));
      await wait();
      check(one(".gp-editor [role=note]").innerText.includes("接口"), "Missing API disclosure");
      one(".gp-editor .wg-actions .primary").click();
      await wait();
      check(savedGroup.lead==="custom-api" && !savedGroup.members.some(m=>m.id===savedGroup.lead), "Custom lead not saved or duplicated");

      let order;
      window.mao.orderGroupPresets = async ids => {order=ids;};
      const rows = [...document.querySelectorAll(".gp-row")];
      const button = (row, label) => row.querySelector('[aria-label^="' + label + '"]');
      check(button(rows[0],"上移").disabled && !button(rows[0],"下移").disabled && !button(rows[1],"上移").disabled, "The first work group cannot be moved");
      button(rows[1],"上移").click();
      await wait();
      check(order?.join()==="other,team", "A preset cannot come before the preferred group");
      check(!button(rows[0],"恢复") && button(rows[0],"删除"), "A user preset must be removable");
      button(rows[0],"编辑").click();
      await wait();
      const newLead = one('.gp-editor select[aria-label="组长"]');
      check(newLead.value==="claude", "The saved work group starts with the wrong lead");
      newLead.value="codex";
      newLead.dispatchEvent(new Event("change",{bubbles:true}));
      await wait();
      one(".gp-editor .wg-actions .primary").click();
      await wait();
      check(savedGroup.id==="team" && savedGroup.lead==="codex" && savedGroup.members[0].id==="claude", "The new lead of the saved work group did not change places with Claude");
    } finally {
      window.mao.saveGroupPreset = oldSave;
      delete window.mao.orderGroupPresets;
      window.agentsChanged(oldAgents);
    }
    for (const id of ["agents", "rules", "data", "about"]) await page(id);
    const row = () => one(".update-row");
    check(row().offsetHeight && row().innerText.includes("1.3.51"), "Missing pending release");
    row().querySelector(".check-update").click();
    await wait();
    check(row().querySelector(".check-update").disabled && !row().querySelector(".primary"), "Install must be disabled during refresh");
    await wait();
    check(row().innerText.includes("1.3.52") && !row().innerText.includes("1.3.51"), "Check did not render the new release");
    check(row().querySelector("time"), "Last successful check missing");
    publish({state:"ready",current:"1.3.50",version:"1.3.52",error:"offline"});
    await wait();
    check(row().innerText.includes("offline") && row().querySelector(".primary"), "Failed recheck must explain that the pending release is still installable");
    await close();
    check(!one(".app").inert && document.activeElement === one(".side-settings"), "Keyboard focus did not return to the settings button");
    await open();
    await page("models");
    check(!split().checked, "The new splitting setting did not persist");
    await close();
  } finally {
    window.mao.agentModels=models;
    window.mao.getUpdate=previous;
    window.mao.onUpdate=listen;
    window.mao.checkUpdate=checkUpdate;
  }
})()`);
