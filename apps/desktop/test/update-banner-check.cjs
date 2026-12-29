// Drive the running window through a pending update without opening settings.
module.exports = (win) =>
  win.webContents.executeJavaScript(`(async () => {
  const frame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  const check = (value, reason) => { if (!value) throw new Error(reason); };
  const banner = () => document.querySelector(".banner.update");
  const previous = window.mao.checkUpdate, install = window.mao.installUpdate;
  const pending = {state:"ready", current:"1.3.50", version:"1.3.51"};
  let installed;
  window.mao.checkUpdate = async () => window.showUpdate({...pending, state:"checking"});
  window.mao.installUpdate = async (...args) => { installed = args; };
  try {
    window.showUpdate({...pending, protected:true});
    await frame();
    check(!banner()?.querySelector(".primary") && banner()?.innerText.includes("授权后空闲安装"), "A managed update offered immediate restart");
    window.showUpdate(pending);
    await frame();
    const checkAgain = banner()?.querySelector(".check-update");
    check(checkAgain, "Missing recheck on the update banner");
    checkAgain.click();
    await frame();
    check(banner()?.innerText.includes("正在检查") && !banner().querySelector(".primary"), "Stale installer during refresh");
    window.showUpdate({...pending, version:"1.3.52", state:"downloading", percent:63});
    await frame();
    check(banner()?.innerText.includes("63%") && !banner().querySelector(".primary"), "Wrong download progress");
    window.showUpdate({...pending, version:"1.3.52"});
    await frame();
    banner().querySelector(".primary").click();
    check(installed?.join() === "ready,1.3.52", "Did not bind the action to the release on screen");
    banner().querySelector(".btn:last-child").click();
    await frame();
    check(!banner(), "Dismiss did not work");
    window.showUpdate({...pending,version:"1.3.53"});
    await frame();
    check(banner()?.innerText.includes("1.3.53"), "Dismissing an earlier version also dismissed the new release");
  } finally {
    window.showUpdate({state:"idle",current:"1.3.50"});
    window.mao.checkUpdate=previous;
    window.mao.installUpdate=install;
  }
})()`);
