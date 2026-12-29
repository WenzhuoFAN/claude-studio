// Exercise out-of-order IPC with a real React input, using the isolated preload.
module.exports = (win) =>
  win.webContents.executeJavaScript(`(async () => {
  const wait = () => new Promise(resolve => setTimeout(resolve, 90));
  const check = (ok, name) => { if (!ok) throw new Error(name); };
  const input = () => document.querySelector(".composer textarea");
  const type = async text => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(input(), text);
    input().dispatchEvent(new Event("input", {bubbles: true}));
    await wait();
  };
  const send = () => document.querySelector(".composer-actions button.primary");
  const original = window.mao.getRun;
  const start = window.mao.startRun;
  try {
    let started;
    window.mao.startRun = () => new Promise(resolve => {started = resolve;});
    window.newConversation();
    await wait();
    await type("这是一条需要等待启动的消息");
    send().click();
    await wait();
    check(started, "Did not start the first conversation");
    window.choose("b");
    await wait();
    await type("暂时不要发送第二条");
    const independent = !send().disabled;
    started({id: "a"});
    await wait();
    check(input().value === "暂时不要发送第二条", "Late start stole focus from the newly selected conversation");
    check(independent, "Starting a different conversation disabled this one");
    window.newConversation();
    await wait();
    check(!input().value, "The accepted draft stayed in the new conversation");
    const [lead, deputy, ...members] = [...document.querySelectorAll(".weave-node .avatar")].map(portrait => portrait.offsetWidth);
    check(lead > deputy && members.length === 2 && members.every(size => size < deputy), "The deputy does not stand out from the team");
    check(document.querySelector(".whint").innerText.includes("Claude 带队，Gemini 任副组长，另有 2 位成员待命。"), "The deputy is not named: " + document.querySelector(".whint").innerText);

    window.mao.startRun = async () => ({id: "a"});
    window.mao.getRun = async () => {throw new Error("test history unavailable");};
    await type("这条消息已被主进程接受");
    send().click();
    await wait();
    check(document.querySelector(".composer-error")?.innerText.includes("test history unavailable"), "Failed read was hidden");
    window.newConversation();
    await wait();
    check(!input().value, "A history read failure left an accepted message ready for a duplicate send");

    let rejectOld;
    window.mao.getRun = () => new Promise((_, reject) => {rejectOld = reject;});
    window.choose("a");
    window.mao.getRun = original;
    window.choose("b");
    await wait();
    rejectOld(new Error("old run"));
    await wait();
    check(!document.querySelector(".composer-error"), "A different conversation received a stale error");
    check(input().value === "暂时不要发送第二条", "Unrelated draft changed during a read failure");
  } finally {
    window.mao.getRun = original;
    window.mao.startRun = start;
    window.choose("a");
    await wait();
  }
})()`);
