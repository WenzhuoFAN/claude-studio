// Verify the account form, crop flow, removal and remote name updates without a native file picker.
module.exports = win => win.webContents.executeJavaScript(`(async () => {
  const api=window.mao, wait=ms=>new Promise(r=>setTimeout(r,ms??100));
  const check=(ok,message)=>{if(!ok)throw new Error(message)};
  const button=(label,root=document)=>[...root.querySelectorAll("button")].find(el=>el.innerText.trim()===label&&el.offsetWidth);
  const click=async el=>{check(el,"Missing account control");el.click();await wait()};
  const original={getAccount:api.getAccount,pickImage:api.pickImage,updateAccountIdentity:api.updateAccountIdentity,
    accountDevices:api.accountDevices,revokeAccountDevices:api.revokeAccountDevices,logoutAccount:api.logoutAccount,deleteAccount:api.deleteAccount,
    requestAccountEmail:api.requestAccountEmail,loginAccountEmail:api.loginAccountEmail,copyAccountSettings:api.copyAccountSettings};
  const confirm=window.confirm;
  const type=async(el,value)=>{check(el,"Missing account field");Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(el,value);el.dispatchEvent(new Event("input",{bubbles:true}));await wait()};
  const originalStatus=await api.getAccount();
  let status={...originalStatus,mode:"account",sync:"synced",user:{id:"00000000-1111-2222-3333-444444444444",email:"fixture@example.test",name:"原昵称"}};
  const calls=[];
  const source=document.createElement("canvas");
  source.width=100;source.height=80;
  const context=source.getContext("2d");
  context.fillStyle="#ef985a";context.fillRect(0,0,100,80);
  context.fillStyle="#3859ff";context.fillRect(10,10,40,40);
  api.getAccount=async()=>status;
  api.pickImage=async()=>source.toDataURL("image/png");
  api.updateAccountIdentity=async patch=>{
    calls.push(patch);
    const user={...status.user,...patch};
    if(user.avatar===null)delete user.avatar;
    status={...status,user};
    window.accountChanged(status);return status;
  };
  let devices=[
    {id:"1".repeat(32),current:true,name:"书房的 Mac",platform:"darwin",version:"2.5.0",created:1,seen:Date.now()},
    {id:"2".repeat(32),current:false,name:"旧笔记本",platform:"win32",version:"2.4.1",created:1,seen:Date.now()-3*86400000},
    {id:"3".repeat(32),current:false,created:null,seen:null}];
  api.accountDevices=async()=>null;
  api.revokeAccountDevices=async id=>{calls.push(id);return devices=devices.filter(d=>d.current||(id!=="others"&&d.id!==id))};
  try{
    window.accountChanged(status);await wait();
    await click(document.querySelector(".side-account"));
    const page=document.querySelector(".account-page");
    await click(button("编辑资料",page));
    const input=page.querySelector('input[aria-label="用户名"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(input,"新昵称");
    input.dispatchEvent(new Event("input",{bubbles:true}));await wait();
    await click(button("更换头像",page));
    for(let i=0;i<10&&!page.querySelector(".crop-bg img");i++) await wait();
    const crop=page.querySelector(".crop-bg");
    check(crop && crop.getBoundingClientRect().height>=innerHeight,"Account avatar crop does not cover the window");
    for(let i=0;i<10&&button("确定",crop)?.disabled;i++) await wait();
    check(!button("确定",crop)?.disabled,"Account avatar image did not decode");
    await click(button("确定",crop));
    await click(button("保存资料",page));
    check(calls.length===1&&calls[0].name==="新昵称"&&calls[0].avatar.startsWith("data:image/png;base64,"),"Edited username and cropped avatar were not saved together");
    const image=new Image();image.src=calls[0].avatar;await image.decode();
    check(image.naturalWidth===256&&image.naturalHeight===256,"Account avatar used the wrong crop size");
    check(document.querySelector(".side-account img.account-avatar")?.getAttribute("src")===calls[0].avatar,"Sidebar did not display the saved avatar");
    await click(button("编辑资料",page));
    status={...status,user:{...status.user,name:"另一台设备的昵称"}};
    window.accountChanged(status);await wait();
    await click(button("移除头像",page));
    await click(button("保存资料",page));
    check(calls.length===2&&calls[1].avatar===null&&!Object.hasOwn(calls[1],"name"),"Avatar-only edit overwrote a username from another device");
    check(!document.querySelector(".side-account img.account-avatar")&&document.querySelector(".side-account").innerText.includes("另一台设备的昵称"),"Updated account name or avatar reset is missing");
    // An older server has neither the list nor account deletion
    check(!page.querySelector(".account-devices")&&!button("删除账号",page)&&button("退出登录",page),"Controls the server does not know are shown");
    api.accountDevices=async()=>devices;
    status={...status,sync:"expired"};window.accountChanged(status);await wait();
    status={...status,sync:"synced"};window.accountChanged(status);await wait();
    // Devices
    const rows=()=>[...page.querySelectorAll("[data-device]")];
    check(rows().length===3&&rows()[1].innerText.includes("Windows · v2.4.1 · 最近使用 3 天前")&&rows()[0].innerText.includes("这台设备")&&!rows()[0].querySelector("button"),"Device list is wrong: "+rows().map(r=>r.innerText).join("|"));
    const pull="同步设置到本机",push="将本机设置同步到目标设备";
    check(button(pull,rows()[1])?.disabled&&button(push,rows()[1])?.disabled,"An unlinked session can overwrite settings");
    window.confirm=()=>false;
    await click(button("退出",rows()[1]));
    check(rows().length===3,"A device was signed out without confirmation");
    window.confirm=()=>true;
    await click(button("退出",rows()[1]));
    check(rows().length===2&&calls.at(-1)==="2".repeat(32),"The chosen device was not signed out");
    // A conflict says what differs
    status={...status,sync:"conflict",error:"两边都有修改",conflict:{local:["工作组「甲」"],cloud:[],both:["外观"]}};
    window.accountChanged(status);await wait();
    check(/只在本机\\s*工作组「甲」\\s*两边不同\\s*外观/.test(page.querySelector(".account-conflict").innerText),"Conflict details missing");
    // Leaving with unsynced settings is offered only after the refusal
    api.logoutAccount=async discard=>{calls.push("logout:"+!!discard);if(!discard)throw new Error("Error invoking remote method 'logoutAccount': Error: 本机设置尚未同步，请先完成同步再退出");return status};
    check(!button("放弃修改并退出",page),"Discarding is offered too early");
    await click(button("退出登录",page));
    await click(button("放弃修改并退出",page));
    check(calls.at(-1)==="logout:true","Unsynced settings could not be discarded");
    // Deleting needs the address
    api.deleteAccount=async email=>{calls.push("delete:"+email);return status};
    await click(button("删除账号",page));
    const address=page.querySelector('input[aria-label="输入账号邮箱确认删除"]');
    await type(address,"other@example.test");
    check(button("永久删除账号",page).disabled,"Deleting accepts another address");
    await type(address,"fixture@example.test");
    await click(button("永久删除账号",page));
    check(calls.at(-1)==="delete:fixture@example.test","Account was not deleted");
    // Expired: a wrong code keeps the challenge, eight digits sign in by themselves
    status={...status,sync:"expired",conflict:undefined,error:undefined};
    window.accountChanged(status);await wait();
    check(page.querySelector('input[type="email"]').value==="fixture@example.test","The address is not filled in");
    api.requestAccountEmail=async()=>"challenge";
    api.loginAccountEmail=async(challenge,code)=>{calls.push(code);window.accountChanged({...status,error:"x"});if(code==="11111111")throw new Error("验证码不正确，还可以再试 4 次");return status={...status,sync:"synced"}};
    await click(button("发送验证码",page));
    const code=()=>page.querySelector('input[aria-label="邮箱验证码"]');
    check([...page.querySelectorAll("button")].some(b=>b.disabled&&/秒后可重新发送/.test(b.innerText)),"Resending has no countdown");
    await type(code(),"1111 1111");
    check(calls.at(-1)==="11111111"&&code()&&code().value===""&&document.activeElement===code(),"A wrong code lost the challenge");
    await type(code(),"2222-2222");
    check(calls.at(-1)==="22222222"&&page.querySelector(".account-person"),"Eight digits did not sign in");
    const profiles=["当前工作站".repeat(8),"Mac","Mac"].map((name,i)=>({
      id:String(i+1).repeat(8)+"-1111-2222-3333-444444444444", name, revision:i+1, updatedAt:Date.now()-i*60000,
    }));
    status={...status,deviceId:profiles[0].id,devices:profiles};
    window.accountChanged(status);await wait();
    const from=page.querySelector('select[aria-label="来源设备"]'),to=page.querySelector('select[aria-label="目标设备"]');
    const choose=async(field,id)=>{field.value=id;field.dispatchEvent(new Event("change",{bubbles:true}));await wait()};
    check(!from.value && to.value===status.deviceId && button("同步设置",page).disabled,"Multiple sources require an explicit choice");
    check(to.selectedOptions[0].text.startsWith("本机"),"A long device name can hide which device is local");
    check(from.options[2].text!==from.options[3].text,"Devices with the same name must be distinguishable");
    await choose(from,profiles[1].id);
    await choose(to,profiles[2].id);
    await click(button("同步设置",page));
    const warning=page.querySelector('[role="alert"]').innerText;
    check(warning.includes("222222")&&warning.includes("333333")&&!warning.includes("111111"),"Confirmation misidentifies a remote-to-remote copy");
    check(document.activeElement===button("取消",page),"Opening a destructive confirmation should focus its safe action");
    status={...status,devices:profiles.map((d,i)=>i===1?{...d,revision:d.revision+1}:d)};
    window.accountChanged(status);await wait();
    check(button("确认覆盖",page)?.disabled,"Changing the source after preview must invalidate confirmation");
    await click(button("取消",page));
    // The same account has two computers with identical system and profile names.
    devices=[{...devices[0],profileId:profiles[0].id},...[2,1].map(i=>({
      id:String(i+3).repeat(32),current:false,name:"同名电脑",profileId:profiles[i].id,platform:"darwin",version:"2.5.3",seen:Date.now(),
    }))];
    status={...status,lastSynced:Date.now()};window.accountChanged(status);await wait(200);
    const copies=[];
    api.copyAccountSettings=async copy=>{copies.push(copy);return status};
    check(rows().length===3&&!button(pull,rows()[0])&&!button(push,rows()[0]),"Current device cannot copy to itself");
    check(rows()[1].innerText.includes("333333")&&rows()[2].innerText.includes("222222"),"Device rows use the wrong profiles");
    await click(button(pull,rows()[1]));
    const warningForRow=()=>rows()[1].querySelector('[role="alert"]')?.innerText??"";
    check(warningForRow().includes("333333")&&warningForRow().includes("API Key")&&!warningForRow().includes("222222"),"Row pull confirmation is missing or ambiguous");
    check(document.activeElement===button("取消",rows()[1])&&!copies.length,"Row copy started without deliberate confirmation");
    await click(button("取消",rows()[1]));
    check(!copies.length,"Cancelled device row copy wrote settings");
    await click(button(push,rows()[2]));
    await click(button("确认覆盖",rows()[2]));
    check(copies.length===1&&copies[0].peerSessionId===devices[2].id&&copies[0].sourceId===profiles[0].id&&copies[0].targetId===profiles[1].id&&copies[0].targetRevision===3,"Row push selected the wrong device, direction or revision");
    await click(button(pull,rows()[1]));
    await click(button("确认覆盖",rows()[1]));
    check(copies.length===2&&copies[1].peerSessionId===devices[1].id&&copies[1].sourceId===profiles[2].id&&copies[1].targetId===profiles[0].id,"Row pull selected the wrong device or direction");
    await click(button(push,rows()[1]));
    status={...status,devices:status.devices.map(d=>d.id===profiles[2].id?{...d,revision:d.revision+1}:d)};
    window.accountChanged(status);await wait();
    check(button("确认覆盖",rows()[1])?.disabled,"Row confirmation allows a stale target");
    await click(button("取消",rows()[1]));
    const refreshRows=async list=>{
      devices=list;
      status={...status,lastSynced:Date.now()};window.accountChanged(status);await wait();
    };
    const all=devices;
    await click(button(pull,rows()[1]));
    await refreshRows([all[0],all[2]]);
    const signedIn=page.querySelector(".account-devices");
    check(button("确认覆盖",signedIn)?.disabled&&button("取消",signedIn),"A vanished device moved the pending row action out of the device list");
    await click(button("取消",signedIn));
    check(!button(push,rows()[1]).disabled&&copies.length===2,"A vanished device blocked or redirected subsequent copies");
    await refreshRows(all);
    await click(button(push,rows()[1]));
    await refreshRows([{...all[0],profileId:profiles[1].id},...all.slice(1)]);
    check(button("确认覆盖",rows()[1])?.disabled,"Changed local session still allows confirmation");
    await click(button("取消",rows()[1]));
    check(button(pull,rows()[1]).disabled&&button(push,rows()[1]).disabled,"Mismatched local sign-in allows copies");
    await refreshRows(all);
    api.copyAccountSettings=async()=>{throw new Error("登录设备已变化，请刷新设备列表后重新确认")};
    await click(button(push,rows()[1]));
    await click(button("确认覆盖",rows()[1]));
    check(warningForRow().includes("登录设备已变化")&&!button(push,rows()[1]).disabled,"Server refusal not reported on the device row");
    status={...status,sync:"conflict"};window.accountChanged(status);await wait();
    check(button(pull,rows()[1]).disabled&&button(push,rows()[2]).disabled,"Unresolved edits allow device row copies");
    check(page.scrollWidth<=page.clientWidth,"Long names force horizontal scrolling");
  } finally {
    window.confirm=confirm;
    document.querySelector(".settings-head .back")?.click();await wait();
    Object.assign(api,original);
    window.accountChanged(originalStatus);await wait();
  }
})()`);
