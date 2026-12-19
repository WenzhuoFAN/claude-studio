// Verify the account form, crop flow, removal and remote name updates without a native file picker.
module.exports = win => win.webContents.executeJavaScript(`(async () => {
  const api=window.mao, wait=ms=>new Promise(r=>setTimeout(r,ms??100));
  const check=(ok,message)=>{if(!ok)throw new Error(message)};
  const button=(label,root=document)=>[...root.querySelectorAll("button")].find(el=>el.innerText.trim()===label&&el.offsetWidth);
  const click=async el=>{check(el,"Missing account control");el.click();await wait()};
  const original={getAccount:api.getAccount,pickImage:api.pickImage,updateAccountIdentity:api.updateAccountIdentity};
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
  } finally {
    document.querySelector(".settings-head .back")?.click();await wait();
    Object.assign(api,original);
    window.accountChanged(originalStatus);await wait();
  }
})()`);
