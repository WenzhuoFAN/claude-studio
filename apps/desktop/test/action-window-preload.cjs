// Use the existing offline API for settings and tools. Only the inbox and its
// conversations come from this test's per-process fixture.
require("./renderer-preload.cjs");
const { runs, projects, events, actions } = JSON.parse(require("node:fs").readFileSync(process.argv.find(a => a.startsWith("--fixture=")).slice(10), "utf8"));
let notify = () => {};
const close = (run, key) => {
  const index = actions.findIndex(a => a.runId === run && a.key === key);
  if (index < 0) throw new Error("Missing action");
  actions.splice(index, 1);
  notify();
};
Object.assign(window.mao, {
  listRuns: async () => runs,
  listProjects: async () => projects,
  getRun: async id => ({ meta: runs.find(r => r.id === id), events: events[id] }),
  listActions: async () => actions.filter(a => !a.expiresAt || a.expiresAt > Date.now()),
  onActionsChanged: fn => { notify = fn; return () => { notify = () => {}; }; },
  handleAction: async (run, key, command, ticket) => {
    if (command === "resume" && ticket !== "checked")
      return { changed: ["theme.css"], ticket: "checked", warning: "SHA-256 检测到外部修改，已暂停派发" };
    close(run, key);
    return {};
  },
  cancelTask: async (run, id) => close(run, "conflict:" + id),
});
window.reviewed = () => close("r1", "review:d0000000000000001");
window.expiringFailure = () => {
  actions.push({ key: "run:1", runId: "expiring", projectId: "project0", thread: "测试", kind: "failed",
    since: Date.now() - 86400000 + 650, expiresAt: Date.now() + 650, title: "普通失败", detail: "即将到期", blocked: 0, seq: 1 });
  notify(); // No further events arrive at expiry.
};
