// Runs in the isolated Electron fixture, with the real production UI.
// Sample synchronous input processing plus the following layout, not GPU paint or inference.
async function measure() {
  await new Promise((r) => setTimeout(r, 300));
  const result = [];
  for (const size of [50, 500, 1500]) {
    const next = () => new Promise((r) => requestAnimationFrame(r));
    let es = [];
    const push = (e) => es.push({ ...e, t: Date.now() - 30000, seq: es.length + 1 });
    for (let i = 1; i <= size; i++) {
      push({ k: "user", text: "检查一些工作 " + i });
      if (i % 5 === 0) {
        const id = "d" + i;
        push({ k: "delegate", who: "codex", id, task: "工作单元", queued: true });
        push({ k: "task_started", who: "codex", id });
        push({ k: "delegate_result", id, who: "codex", ok: true, tokens: 5, files: [] });
      }
      push({ k: "text", text: "**检查结果** 参考文件以及对应的测试。\n- 提示 1\n- 提示 2" });
      push({ k: "result", text: "", ok: true, answerSeq: es.length });
      push({ k: "exit", code: 0 });
    }
    window.mao.getRun = async () => ({ events: es });
    window.choose("a");
    await new Promise((r) => setTimeout(r, 180));
    await next();
    await next();
    const times = [],
      field = document.querySelector(".composer textarea");
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    for (let j = 0; j < 26; j++) {
      await next();
      const t = performance.now();
      set.call(field, "长文内容".repeat(500) + " " + j);
      field.dispatchEvent(new Event("input", { bubbles: true }));
      await Promise.resolve();
      field.getBoundingClientRect();
      times.push(performance.now() - t);
    }
    const a = times.slice(5).sort((a, b) => a - b);
    const visible = document.querySelectorAll(".msg.user").length;
    // The task pane initially shows only its most recent rows. Compare its
    // total with the delegations retained in the completed turns instead.
    const tasks = Number(document.querySelector(".task-meter")?.getAttribute("aria-valuemax"));
    const replies = document.querySelectorAll(".chat .final-reply").length;
    const delegated = document.querySelectorAll(".turn-process:not([open]) .delegate").length;
    if (visible !== size || replies !== size || tasks !== size / 5 || delegated !== tasks || !field.value.includes("长文内容"))
      throw new Error("Incomplete history or draft fixture " + JSON.stringify({ size, visible, replies, tasks, delegated }));
    result.push({ messages: size, tasks, medianMs: Number(a[10].toFixed(2)), p95Ms: Number(a[19].toFixed(2)) });
  }
  return result;
}

// Measure the production renderer separately from file I/O and transport.
// Observe the last message and force layout, without timer or frame padding.
async function openHistory() {
  const all = Array.from({ length: 4000 }, (_, i) => ({
    k: i % 2 ? "text" : "user",
    seq: i + 1,
    t: Date.now() + i,
    text: "检查记录 **" + (i + 1) + "**",
  }));
  const timings = [];
  for (const n of [4000, 240]) {
    const samples = [];
    for (let i = 0; i < 6; i++) {
      window.newConversation();
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const page = { events: all.slice(-n), olderCursor: n < all.length ? 42 : undefined };
      window.mao.getRun = async () => page;
      const t = performance.now();
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          observer.disconnect();
          reject(new Error("History load timeout"));
        }, 10000);
        const observer = new MutationObserver(() => {
          const msg = document.querySelector('.msg.claude[data-seq="4000"]');
          if (!msg) return;
          observer.disconnect();
          clearTimeout(timer);
          msg.getBoundingClientRect();
          resolve();
        });
        observer.observe(document.body, { childList: true, subtree: true });
        window.choose("a");
      });
      samples.push(performance.now() - t);
      if (document.querySelectorAll(".msg").length !== n) throw new Error("Incomplete history benchmark");
    }
    timings.push({
      events: n,
      medianMs: Number(
        samples
          .slice(1)
          .sort((a, b) => a - b)[2]
          .toFixed(2),
      ),
    });
  }
  return timings;
}

module.exports = async (win) => {
  const stats = await win.webContents.executeJavaScript("(" + measure.toString() + ")()");
  console.log("Typing latency (ms)", JSON.stringify(stats));
  console.log("History layout (ms)", JSON.stringify(await win.webContents.executeJavaScript("(" + openHistory.toString() + ")()")));
};
