// Real Electron main/preload/renderer, local test account server and independent data directories.
import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { createDecipheriv, createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import electron from "electron";
import { createAccountServer } from "../../accounts/server.mjs";

const run = promisify(execFile);
const code = "31415926", email = "studio-test@example.test";
const avatar = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aLMsAAAAASUVORK5CYII=";
const claudeProfile = { name:"Claude·工作",color:"#8967dd",role:"自定义审查职责",avatar };
const fixtureAgent = { id: "glm-test", name: "GLM", type: "openai", color: "#3859FF", role: "test", enabled: true, canEdit: true, canRun: true,
  openai: { baseUrl: "https://open.bigmodel.cn/api/paas/v4", model: "glm-test", projectAccess: "run" }, brand: "zhipu" };

test("legacy import, independent device settings, confirmed pull, offline push, logout and durable device identity", { skip: process.platform !== "darwin" }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-account-flow-"));
  const deviceA = path.join(root, "device-a"), deviceB = path.join(root, "device-b");
  const home = path.join(root, "home");
  fs.mkdirSync(path.join(deviceA, "data"), { recursive: true });
  fs.mkdirSync(deviceB);
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(deviceA, "data/settings.json"), JSON.stringify({ claudeModel: "sonnet", appearance: "glass", parallelTasks: 2 }));
  fs.writeFileSync(path.join(deviceA, "data/agents.json"), JSON.stringify([fixtureAgent]));
  let mailed = 0;
  const server = createAccountServer({ origin: "http://127.0.0.1", database: path.join(root, "accounts.sqlite"), encryptionKey: randomBytes(32).toString("hex") }, {
    allowHttp: true, verificationCode: () => code, sendCode: async (recipient, otp) => { assert.equal(recipient, email); assert.equal(otp, code); mailed++; },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const deviceKeys = new Map([deviceA, deviceB].map(dir => [dir, randomBytes(32).toString("hex")]));
  t.after(async () => {
    server.close();
    await once(server, "close");
    fs.rmSync(root, { recursive: true, force: true });
  });
  const desktop = fileURLToPath(new URL("../", import.meta.url));
  async function visit(profile, label, script) {
    const file = path.join(root, label + ".js");
    const reportName = label + ".json";
    const wrapped = `(async()=>{
      const mao=window.mao, check=(ok,msg)=>{if(!ok)throw new Error(msg)}, wait=ms=>new Promise(r=>setTimeout(r,ms));
      const login=async migrate=>{const challenge=await mao.requestAccountEmail(${JSON.stringify(email)}); return mao.loginAccountEmail(challenge,${JSON.stringify(code)},migrate)};
      let report={ok:false};
      try{
        ${script}
        report={ok:true};
      } catch(e){report={ok:false,error:String(e.message||e)}}
      await mao.stageBlob(${JSON.stringify(reportName)},"application/json",new TextEncoder().encode(JSON.stringify(report)));
      console.log("__QUIT__");
    })()`;
    fs.writeFileSync(file, wrapped);
    const result = await run(electron, [desktop, "--disable-background-networking", "--no-first-run"], {
      cwd: desktop, timeout: 60_000, killSignal: "SIGKILL",
      env: { HOME: os.homedir(), TMPDIR: os.tmpdir(), SHELL: "/bin/sh", USER: process.env.USER, LOGNAME: process.env.USER, LANG: "en_US.UTF-8",
        PATH: "/usr/bin:/bin:/usr/sbin:/sbin", CODEX_HOME: path.join(home, ".codex"),
        MAO_USER_DATA: profile, MAO_ACCOUNT_TEST_ORIGIN: origin, MAO_ACCOUNT_TEST_KEY: deviceKeys.get(profile), MAO_SHELL_ENV_DONE: "1",
        MAO_DEMO_MODE: "1", MAO_NO_AUTO_LOGIN: "1", MAO_UI_SCRIPT: file },
    });
    const staging = path.join(profile, "attachments", "_staging");
    const files = fs.readdirSync(staging, { recursive: true }).map(f => path.join(staging, f));
    const output = files.find(f => f.endsWith(reportName));
    assert.ok(output, "Missing account workflow report for " + label);
    const report = JSON.parse(fs.readFileSync(output, "utf8"));
    assert.ok(report.ok, label + ": " + report.error);
    return result;
  }
  await visit(deviceA, "import", `
    check((await mao.getAccount()).mode==="legacy","Legacy profile is missing");
    await mao.saveAgent(${JSON.stringify(fixtureAgent)},"glm-test-key");
    await mao.setAgentAvatar("glm-test",${JSON.stringify(avatar)});
    await mao.setApiKey("deepseek","test-deepseek-key");
    await mao.saveGroupPreset({id:"fixture-group",name:"Fixture",lead:"codex",members:[{id:"glm-test",role:"组员"}]});
    const status=await login(true);
    check(status.mode==="account" && !status.legacyAvailable && status.sync==="synced","Legacy migration did not complete: "+JSON.stringify(status));
    check(status.deviceId && status.devices?.length===1 && status.devices[0].id===status.deviceId,"First sign-in did not register this device");
    await mao.renameAccountDevice("工作室 Mac");
    check((await mao.listAgents()).find(a=>a.id==="glm-test")?.openai?.hasKey,"API credential disappeared");
    check((await mao.agentAvatars())["glm-test"]===${JSON.stringify(avatar)},"Custom avatar disappeared");
    check((await mao.getSettings()).parallelTasks===2,"Legacy settings disappeared");
    const identity=await mao.updateAccountIdentity({name:"测试用户",avatar:${JSON.stringify(avatar)}});
    check(identity.user.name==="测试用户"&&identity.user.avatar===${JSON.stringify(avatar)},"Account information did not save");
    await mao.syncAccount();
    await wait(220);
    check(document.querySelector(".side-account img.account-avatar")?.getAttribute("src")===${JSON.stringify(avatar)},"Account avatar missing from the sidebar");
    for(const id of ["claude","codex","deepseek","gemini"])
      check(document.querySelector('.presence [data-agent="'+id+'"] img.provider-avatar'),"Predefined agent does not use its default provider logo: "+id);
    check(document.querySelector('.presence [data-agent="glm-test"] img')?.getAttribute("src")===${JSON.stringify(avatar)},"A custom agent avatar was replaced by a logo");
    await mao.setAgentAvatar("codex",${JSON.stringify(avatar)});
    await mao.saveSettings({claudeProfile:${JSON.stringify(claudeProfile)}});
    check((await mao.syncAccount()).sync==="synced","Claude profile did not upload");
    await wait(180);
    check(document.querySelector('.presence [data-agent="claude"] img')?.getAttribute("src")===${JSON.stringify(avatar)},"Claude avatar missing from presence after saving");
  `);
  for (const name of ["agents.json", "settings.json", "secrets.json", "apikeys.json", "avatars"])
    assert.equal(fs.existsSync(path.join(deviceA, "data", name)), false, "Legacy file still exists: " + name);
  const sessionFile = path.join(deviceA, "data/account-session.json");
  const saved = JSON.parse(fs.readFileSync(sessionFile, "utf8"));
  assert.ok(saved.encryptedToken && !("token" in saved));
  // Emulate a 2.0.2 installation at the current cloud revision with a further
  // unsynced local appearance edit. The new presentation must also survive.
  const encrypted = Buffer.from(saved.encryptedToken.slice("k1:".length), "base64");
  const decipher = createDecipheriv("aes-256-gcm", Buffer.from(deviceKeys.get(deviceA), "hex"), encrypted.subarray(0, 12));
  decipher.setAuthTag(encrypted.subarray(12, 28));
  const token = Buffer.concat([decipher.update(encrypted.subarray(28)), decipher.final()]).toString("utf8");
  const headers = { Authorization:"Bearer "+token, "Content-Type":"application/json" };
  const readCloud = async () => (await fetch(origin+"/v1/devices/open",{method:"POST",headers,body:JSON.stringify({deviceId:saved.deviceId})})).json();
  const remote = await readCloud();
  assert.deepEqual(remote.profile.settings.claudeProfile,claudeProfile);
  assert.equal(remote.revision,saved.revision);
  const legacy = remote.profile;
  delete legacy.settings.claudeProfile;
  const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === "object"
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key,canonical(value[key])])) : value;
  const oldSession = { ...saved,hash:createHash("sha256").update(JSON.stringify(canonical(legacy))).digest("hex") };
  delete oldSession.profileFormat;
  fs.writeFileSync(sessionFile,JSON.stringify(oldSession));
  const localSettingsFile = path.join(deviceA,"data/account-profiles",saved.user.id,saved.generation,"settings.json");
  const localSettings = JSON.parse(fs.readFileSync(localSettingsFile,"utf8"));
  delete localSettings.claudeProfile;
  localSettings.appearance = "classic";
  fs.writeFileSync(localSettingsFile,JSON.stringify(localSettings));
  await visit(deviceA,"upgrade-legacy-cache",`
    const status=await mao.syncAccount();
    check(status.sync==="synced","Legacy cache failed to merge: "+JSON.stringify(status));
    const now=await mao.getSettings();
    check(now.claudeProfile?.name==="Claude·工作"&&now.claudeProfile.avatar===${JSON.stringify(avatar)}&&now.appearance==="classic","Legacy upgrade lost local or cloud settings");
  `);
  const upgraded = await readCloud();
  assert.deepEqual(upgraded.profile.settings.claudeProfile,claudeProfile);
  assert.equal(upgraded.profile.settings.appearance,"classic");
  await visit(deviceB, "restore", `
    check((await mao.getAccount()).mode==="guest","Fresh install is not signed out");
    check((await mao.listAgents()).length===0,"Guest has private or builtin agents");
    await wait(200);
    check(document.querySelector(".account-landing"),"Guest login entry is missing");
    document.querySelector(".account-settings-link").click();
    await wait(100);
    check(!document.querySelector("[data-agent-card]"),"Guest settings show agents");
    document.querySelector(".settings-head .back").click();
    const status=await login(false);
    check(status.mode==="account" && status.user.id===${JSON.stringify(saved.user.id)},"Different account restored");
    check(status.user.name==="测试用户"&&status.user.avatar===${JSON.stringify(avatar)},"Personal information did not sync to device B");
    check(status.deviceId!==${JSON.stringify(saved.deviceId)} && status.devices?.length===2,"Two devices were not registered separately");
    check(!(await mao.listAgents()).some(a=>a.id==="glm-test"),"Device A's private settings silently reached B");
    check(!JSON.stringify(status).includes("glm-test-key"),"Device metadata leaked an API credential");
    await mao.saveSettings({trayHintShown:true});
    await wait(180);
    document.querySelector(".side-account").click();
    await wait(160);
    const page=document.querySelector(".account-page");
    const button=label=>[...page.querySelectorAll("button")].find(el=>el.textContent.trim()===label);
    const click=async label=>{const b=button(label);check(b&&!b.disabled,"Missing control: "+label);b.click();await wait(110)};
    await click("重命名");
    const deviceName=page.querySelector('input[aria-label="本机名称"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(deviceName,"家用电脑");
    deviceName.dispatchEvent(new Event("input",{bubbles:true}));
    await wait(80);
    await click("保存名称");
    check((await mao.getAccount()).devices.find(d=>d.id===status.deviceId).name==="家用电脑","Device name was not saved");
    const from=page.querySelector('select[aria-label="来源设备"]'),to=page.querySelector('select[aria-label="目标设备"]');
    check(from&&to&&from.value===${JSON.stringify(saved.deviceId)}&&to.value===status.deviceId,"Wrong initial sync direction");
    await click("交换方向");
    check(from.value===status.deviceId && to.value===${JSON.stringify(saved.deviceId)},"Switching sync direction failed");
    await click("交换方向");
    await click("同步设置");
    check(page.textContent.includes("API Key") && page.textContent.includes("覆盖"),"Missing overwrite warning");
    await click("取消");
    check(!(await mao.listAgents()).some(a=>a.id==="glm-test"),"Cancelled sync changed device B");
    const sessions=await mao.accountDevices();
    const remote=sessions.find(d=>!d.current);
    check(remote?.profileId===from.value && sessions.find(d=>d.current)?.profileId===status.deviceId,"Sign-ins did not resolve to the right settings");
    const row=page.querySelector('[data-device="'+remote.id+'"]');
    await click("同步设置到本机");
    check(row.querySelector('[role="alert"]')?.innerText.includes("工作室 Mac")&&row.innerText.includes("家用电脑"),"Pull is not confirmed on the chosen row");
    await click("确认覆盖");
    for(let i=0;i<30&&!(await mao.listAgents()).some(a=>a.id==="glm-test");i++) await wait(100);
    check((await mao.getSettings()).trayHintShown,"Device-local settings were overwritten");
    check((await mao.listAgents()).find(a=>a.id==="glm-test")?.openai?.hasKey,"Synced API credential missing");
    check((await mao.agentAvatars())["glm-test"]===${JSON.stringify(avatar)},"Synced avatar missing");
    check((await mao.agentAvatars()).codex===${JSON.stringify(avatar)},"Uploaded built-in avatar did not take precedence over its default logo");
    check((await mao.getGroupPresets()).groupPresets.some(g=>g.id==="fixture-group"),"Synced workgroup missing");
    check((await mao.getSettings()).parallelTasks===2,"Synced settings missing");
    const profile=(await mao.getSettings()).claudeProfile;
    check(profile?.name==="Claude·工作"&&profile.color==="#8967dd"&&profile.role==="自定义审查职责"&&profile.avatar===${JSON.stringify(avatar)},"Claude profile did not restore on device B");
    await wait(180);
    check(document.querySelector('.presence [data-agent="claude"] img')?.getAttribute("src")===${JSON.stringify(avatar)},"Claude's synced avatar did not render on device B");
    check(document.querySelector(".account-person img.account-avatar")?.getAttribute("src")===${JSON.stringify(avatar)},"Personal avatar is missing in account settings");
    document.querySelector(".account-person button").click();
    await wait(80);
    const nameField=document.querySelector(".account-identity-form input");
    check(nameField,"Username editor missing");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(nameField,"第二台设备昵称");
    nameField.dispatchEvent(new Event("input",{bubbles:true}));
    await wait(60);
    document.querySelector(".account-identity-form button[type=submit]").click();
    for(let i=0;i<30&&(await mao.getAccount()).user.name!=="第二台设备昵称";i++) await wait(100);
    check((await mao.getAccount()).user.name==="第二台设备昵称"&&(await mao.getAccount()).user.avatar===${JSON.stringify(avatar)},"Editing username changed or lost the avatar");
    await mao.saveSettings({parallelTasks:6,claudeProfile:{name:"Claude·跨设备",color:"#d97757",role:"自定义审查职责"}});
    check((await mao.syncAccount()).sync==="synced","Device B failed to upload");
    const devices=await mao.accountDevices();
    check(devices.length===2&&devices[0].current&&devices[0].name&&devices[1].name&&!devices[1].current,"Signed-in devices missing: "+JSON.stringify(devices));
  `);
  const sessionB = JSON.parse(fs.readFileSync(path.join(deviceB, "data/account-session.json"), "utf8"));
  const idB = sessionB.deviceId;
  await visit(deviceA, "reopen", `
    check((await mao.getAccount()).mode==="account","Session was not remembered");
    const s=await mao.syncAccount();
    check(s.sync==="synced","Device A did not sync: "+JSON.stringify(s));
    check((await mao.getSettings()).parallelTasks===2,"Device B changed device A without a manual sync");
    check((await mao.getSettings()).claudeProfile?.name==="Claude·工作"&&(await mao.getSettings()).claudeProfile.avatar,"Device A lost its own Claude profile");
    check(s.user.name==="第二台设备昵称"&&s.user.avatar===${JSON.stringify(avatar)},"Device A did not receive updated user information");
    check((await mao.listAgents()).some(a=>a.id==="glm-test" && a.openai?.hasKey),"Agent or key was lost");
    check((await mao.agentAvatars())["glm-test"]===${JSON.stringify(avatar)},"Avatar lost after sync");
    const a=s.devices.find(d=>d.id===s.deviceId),b=s.devices.find(d=>d.id===${JSON.stringify(idB)});
    check(a.name==="工作室 Mac"&&b.name==="家用电脑","Names did not survive restart");
    const copy={sourceId:a.id,targetId:b.id,sourceRevision:a.revision,targetRevision:b.revision};
    document.querySelector(".side-account").click();
    const peer=(await mao.accountDevices()).find(d=>d.profileId===b.id);
    const button=label=>[...document.querySelectorAll('[data-device="'+peer.id+'"] button')].find(el=>el.textContent.trim()===label);
    for(let i=0;i<30&&!button("将本机设置同步到目标设备");i++) await wait(100);
    const push=button("将本机设置同步到目标设备");
    check(push&&!push.disabled,"Cannot push settings to a signed-in offline device");
    push.click();await wait(100);
    button("确认覆盖").click();
    for(let i=0;i<30&&(await mao.getAccount()).devices.find(d=>d.id===b.id).revision===b.revision;i++) await wait(100);
    const sent=await mao.getAccount();
    check(sent.devices.find(d=>d.id===b.id).revision===b.revision+1,"Offline device B was not updated");
    let stale=false;
    try{await mao.copyAccountSettings(copy)}catch{stale=true}
    check(stale,"Stale confirmation copied twice");
  `);
  // Check before launching Electron. Startup sync can finish before the renderer is ready.
  const offlineFile = path.join(deviceB, "data/account-profiles", sessionB.user.id, sessionB.generation, "settings.json");
  assert.equal(JSON.parse(fs.readFileSync(offlineFile, "utf8")).parallelTasks, 6);
  await visit(deviceB,"receive",`
    const s=await mao.syncAccount();
    check(s.sync==="synced"&&(await mao.getSettings()).parallelTasks===2,"Offline target did not receive A's settings");
    check((await mao.getSettings()).trayHintShown,"Offline target lost device-only settings");
    await mao.saveSettings({parallelTasks:7});
    const out=await mao.logoutAccount();
    check(out.mode==="guest" && !out.devices?.length && (await mao.listAgents()).length===0,"Logout exposed previous account data");
  `);
  assert.equal(fs.existsSync(path.join(deviceB, "data/account-session.json")), false);
  // Simulate a new mail rate window for the next two sign-ins to this fixture.
  const fixtureDb = new DatabaseSync(path.join(root, "accounts.sqlite"));
  fixtureDb.exec("DELETE FROM rates");
  fixtureDb.close();
  await visit(deviceB,"re-login",`
    const s=await login(false);
    check(s.deviceId===${JSON.stringify(idB)}&&s.devices.length===2,"Re-login created a duplicate device");
    check((await mao.getSettings()).parallelTasks===7&&(await mao.getSettings()).trayHintShown,"Re-login did not restore B's own settings");
  `);
  // Both A and B can have newer work when a user chooses an offline target.
  // Reopen B with a local edit that was never included in the cloud snapshot.
  for (const choice of ["local", "cloud"]) {
    const active = JSON.parse(fs.readFileSync(path.join(deviceB, "data/account-session.json"), "utf8"));
    const file = path.join(deviceB, "data/account-profiles", active.user.id, active.generation, "settings.json");
    const local = JSON.parse(fs.readFileSync(file, "utf8"));
    const pending = choice === "local" ? 8 : 5;
    fs.writeFileSync(file, JSON.stringify({ ...local, parallelTasks: pending }));
    const { devices } = await readCloud();
    const a = devices.find(d => d.id === saved.deviceId), b = devices.find(d => d.id === idB);
    const result = await fetch(origin + "/v1/devices/copy", { headers, method: "POST", body: JSON.stringify({
      sourceId: a.id, sourceRevision: a.revision, targetId: b.id, targetRevision: b.revision,
    }) });
    assert.equal(result.status, 200);
    await visit(deviceB, "resolve-" + choice, `
      const status=await mao.syncAccount();
      check(status.sync==="conflict"&&(await mao.getSettings()).parallelTasks===${pending},"An incoming copy silently replaced offline edits");
      let blocked=false;
      try{await mao.logoutAccount()}catch{blocked=true}
      check(blocked,"Signing out discarded an unresolved edit");
      const resolved=await mao.syncAccount("${choice}");
      check(resolved.sync==="synced"&&(await mao.getSettings()).parallelTasks===${choice === "local" ? pending : 2},"Wrong conflict resolution");
      check((await mao.getSettings()).trayHintShown,"Conflict resolution discarded device-only preferences");
    `);
    assert.equal((await readCloud()).profile.settings.parallelTasks, 2);
  }
  // Both devices edited their settings: the conflict names the difference, and leaving needs a deliberate choice.
  const cloudNow = await readCloud();
  const elsewhere = { ...cloudNow.profile, settings:{ ...cloudNow.profile.settings, parallelTasks:4, groupPresets:[] } };
  assert.equal((await fetch(origin+"/v1/devices/profile",{method:"PUT",headers,body:JSON.stringify({deviceId:saved.deviceId,baseRevision:cloudNow.revision,profile:elsewhere})})).status,200);
  const current = JSON.parse(fs.readFileSync(sessionFile, "utf8"));
  const editedFile = path.join(deviceA, "data/account-profiles", current.user.id, current.generation, "settings.json");
  fs.writeFileSync(editedFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(editedFile, "utf8")), parallelTasks: 3 }));
  await visit(deviceA, "conflict", `
    let s; for(let i=0;i<20&&(s=await mao.syncAccount()).sync!=="conflict";i++) await wait(100);
    check(s.sync==="conflict"&&s.conflict?.local.join()==="工作组「Fixture」"&&s.conflict.both.join()==="同时运行的任务数"&&!s.conflict.cloud.length,"Conflict is not explained: "+JSON.stringify(s));
    const refused=await mao.logoutAccount().then(()=>"",e=>e.message);
    check(refused.includes("尚未同步"),"Unsynced settings were dropped without asking: "+refused);
    check((await mao.logoutAccount(true)).mode==="guest","Could not leave with unsynced settings");
    check((await login(false)).sync==="synced"&&(await mao.getSettings()).parallelTasks===4,"Cloud settings missing after leaving");
    check((await mao.revokeAccountDevices("others")).length===1,"Other devices still signed in");
    const wrong=await mao.deleteAccount("other@example.test").then(()=>"",e=>e.message);
    check(wrong.includes("不一致")&&(await mao.getAccount()).mode==="account","Account deleted without the right address");
    const gone=await mao.deleteAccount(${JSON.stringify(email)});
    check(gone.mode==="guest"&&(await mao.listAgents()).length===0,"Deleted account is still open");
  `);
  assert.equal((await fetch(origin+"/v1/profile",{headers})).status,401);
  assert.equal(fs.existsSync(path.join(deviceA,"data/account-profiles",saved.user.id)),false);
  assert.equal(mailed, 4);
  const db = fs.readFileSync(path.join(root, "accounts.sqlite-wal"));
  assert.equal(db.includes(Buffer.from("glm-test-key")), false);
  assert.equal(db.includes(Buffer.from("test-deepseek-key")), false);
});
