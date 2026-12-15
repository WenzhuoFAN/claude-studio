// Prepending older records must not move the text being read, even with live traffic.
module.exports = (win) =>
  win.webContents.executeJavaScript(`(async () => {
  const wait = () => new Promise(resolve => setTimeout(resolve, 100));
  const check = (ok, name) => { if (!ok) throw new Error(name); };
  const message = seq => ({ k:"text", text:"历史消息 " + seq, t: Date.now(), seq });
  const page = (start, count) => Array.from({length: count}, (_, i) => message(start + i));
  const original = window.mao.getRun;
  const older = () => document.querySelector(".history-older");
  const chat = () => document.querySelector(".chat");
  const replies = () => [...document.querySelectorAll(".msg.claude")];
  const top = el => el.getBoundingClientRect().top;
  try {
    let release;
    window.mao.getRun = async (id, before) => before === undefined
      ? { events: page(31, 30), olderCursor: 111 }
      : new Promise(resolve => {release = resolve;});
    window.choose("a");
    await wait();
    check(older() && chat().scrollTop > 100 && replies().length === 30, "Missing older-history control or latest position");
    const latest = () => document.querySelector(".jump-latest");
    const distance = () => chat().scrollHeight - chat().clientHeight - chat().scrollTop;
    document.querySelector(".composer-expand").click();
    await wait();
    check(distance() < 2, "Expanding a draft hid the latest answer while following");
    document.querySelector(".composer-auto").click();
    await wait();
    chat().scrollTop = 0;
    await wait();
    check(latest()?.offsetHeight, "Missing return-to-latest action when reading older messages");
    document.querySelector(".composer-expand").click();
    await wait();
    check(chat().scrollTop < 2, "Resizing forced the reader to the end");
    document.querySelector(".composer-auto").click();
    await wait();
    const anchor = replies()[0], y = top(anchor);
    older().click();
    await wait();
    check(older().disabled, "Repeated history fetch possible");
    window.liveEvent("a", message(61));
    await wait();
    release({ events: page(1, 31) });
    await wait();
    check(!older() && replies().length === 61 && replies()[60].dataset.seq === "61", "Missing live message or duplicated boundary");
    check(anchor.isConnected && Math.abs(top(anchor) - y) < 2, "Prepending lost the user's reading position");
    window.choose("a");
    await wait();
    older().click();
    await wait();
    window.mao.getRun = original;
    window.choose("b");
    await wait();
    release({ events: page(1, 30), olderCursor: 5 });
    await wait();
    check(!older() && !chat().innerText.includes("历史消息"), "Late history leaked across conversations");
    let attempts = 0;
    window.mao.getRun = async (id, before) => {
      if (before === undefined) return { events: page(15, 10), olderCursor: 10 };
      if (++attempts === 1) throw new Error("test read failure");
      return { events: page(1, 14) };
    };
    window.choose("a");
    await wait();
    older().click();
    await wait();
    check(older()?.innerText.includes("重试") && replies().length === 10, "Older history failure lost data or cannot be retried");
    older().click();
    await wait();
    check(!older() && replies().length === 24, "Retry did not recover");

    // A long-lived foreground conversation should free old DOM while following
    // new events. Never re-page if the user has moved up to read past messages.
    let reads = 0;
    const updates = Array.from({ length: 600 }, (_, i) => ({ k: "worker", seq: i + 201, t: Date.now(), id: "w", who: "codex", text: "busy" }));
    window.mao.getRun = async () => {
      reads++;
      return reads === 1 ? { events: page(1, 200) } : { events: page(751, 50), olderCursor: 999 };
    };
    window.choose("b");
    await wait();
    chat().scrollTop = 0;
    await wait();
    for (const e of updates) window.liveEvent("b", e);
    await wait();
    check(reads === 1 && replies().length === 200 && chat().scrollTop < 2, "Auto refresh interrupted history reading");
    latest().click();
    await wait();
    check(distance() < 2 && !latest()?.offsetHeight, "Return-to-latest failed to resume following");
    window.liveEvent("b", message(801));
    await wait();
    await wait();
    check(older() && replies().length === 51 && replies().at(-1).dataset.seq === "801", "Live history was not compacted or dropped new output");
  } finally {
    window.mao.getRun = original;
    window.choose("a");
    await wait();
  }
})()`);
