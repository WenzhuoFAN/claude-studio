module.exports = (win) =>
  win.webContents.executeJavaScript(`(async () => {
  const wait = () => new Promise(resolve => setTimeout(resolve, 125));
  const check = (ok, name) => { if (!ok) throw new Error(name); };
  const open = async () => { document.querySelector(".side-settings").click(); await wait(); };
  const close = async () => { document.querySelector(".settings .back").click(); await wait(); };
  const split = () => document.querySelector(".s-defaults input[type=checkbox]");
  await open();
  check(split()?.checked, "Adaptive splitting should be on");
  split().click();
  const style = document.querySelector('.s-look [role=radio][aria-checked=false]');
  style.click();
  await wait();
  check(!split().checked, "Changing appearance reverted the pending split choice");
  document.querySelector(".s-defaults button.primary").click();
  await wait();
  check(!window.savedPatch.smartSplit && !("claudeModel" in window.savedPatch), "Saving scheduling also rewrote an unrelated preference");
  await close();
  await open();
  check(!split().checked, "The new splitting setting did not persist");
  await close();
})()`);
