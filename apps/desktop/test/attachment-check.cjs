module.exports = (win) =>
  win.webContents.executeJavaScript(`(async () => {
  const wait = () => new Promise(resolve => setTimeout(resolve, 100));
  const check = (ok, name) => { if (!ok) throw new Error(name); };
  const api = window.mao;
  const original = { stageBlob: api.stageBlob, pathForFile: api.pathForFile };
  const send = () => document.querySelector(".composer-actions button.primary");
  const paste = file => {
    const data = new DataTransfer();
    data.items.add(file);
    document.querySelector(".composer textarea").dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }));
  };
  try {
    window.choose("a");
    await wait();
    const calls = [];
    let release;
    api.pathForFile = () => "";
    api.stageBlob = async (name, mime, bytes, part) => {
      calls.push([bytes.length, part?.offset, part?.upload]);
      if (calls.length === 1) await new Promise(r => { release = r; });
      if (part.offset + bytes.length < part.total) return { files: [], errors: [], upload: "next" };
      return { files: [{name, path: "/sample/staged.txt", mime, size: part.total, image: false}], errors: [] };
    };
    paste(new File([new Uint8Array(1048579)], "staged.txt", { type:"text/plain" }));
    await wait();
    check(send().disabled && document.querySelector(".attachment-progress"), "Send enabled before clipboard upload finished");
    window.choose("b");
    await wait();
    check(!document.querySelector(".attachment-progress"), "Other draft inherited the upload");
    release();
    await wait();
    check(!document.querySelector(".atts.editing"), "Attachment leaked into another conversation");
    window.choose("a");
    await wait();
    check(JSON.stringify(calls) === JSON.stringify([[524288,0,undefined],[524288,524288,"next"],[3,1048576,"next"]]), "Clipboard was not split correctly");
    check(!send().disabled && document.querySelector(".att-name")?.innerText === "staged.txt", "Draft missing or stuck");
    document.querySelector(".att-x").click();
    await wait();
    paste(new File([new Uint8Array(20 * 1024 * 1024 + 1)], "too-large.png", {type:"image/png"}));
    await wait();
    check(calls.length === 3 && document.querySelector(".composer-error")?.innerText.includes("20 MB"), "Oversized image reached IPC");
    api.stageBlob = async () => { throw new Error("disk full"); };
    paste(new File(["x"], "broken.txt", {type:"text/plain"}));
    await wait();
    check(!document.querySelector(".attachment-progress") && document.querySelector(".composer-error")?.innerText.includes("disk full"), "Failed upload left the draft busy");
    window.choose("b");
    await wait();
    check(!document.querySelector(".composer-error"), "Stale attachment error");
  } finally {
    Object.assign(api, original);
    window.choose("a");
    await wait();
  }
})()`);
