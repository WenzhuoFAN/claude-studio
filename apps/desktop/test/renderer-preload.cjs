// The panel must also work when browser storage is blocked.
if (location.hash === "#blocked") {
  for (const name of ["sessionStorage", "localStorage"]) {
    Object.defineProperty(window, name, { configurable: true, get() { throw new DOMException("Blocked", "SecurityError"); } });
  }
}
// Every machine checks the window frames of both systems.
const platform = { "#mac": "MacIntel", "#win": "Win32" }[location.hash];
if (platform) Object.defineProperty(navigator, "platform", { value: platform });
const runs = ["a", "b"].map((id, i) => ({
  id,
  title: i ? "补充开发文档" : "接口与回归测试",
  status: "running",
  startedAt: Date.now() - 5000,
  projectId: "project",
  // The next preset has just changed, the active process is still the original lead.
  turnLead: i ? "codex" : "claude",
  options: {
    groupId: i ? "default" : "other",
    permission: "plan",
    claudeModel: "opus",
    claudeEffort: "max",
    codexModel: "custom-x",
    codexEffort: "low",
    agentModels: { gemini: { model: "custom-g", effort: "high" } },
  },
}));
// So many conversations that the sidebar folds its projects.
if (location.search === "?test=large") runs.push(...Array.from({ length: 14 }, (_, i) => ({ ...runs[0], id: "old" + i, title: "旧对话 " + i, status: "done" })));
const events = [
  { k: "user", text: "检查接口并补回归测试" },
  { k: "delegate", who: "codex", id: "d0000000000000001", task: "检查接口的边界条件", blocking: false, queued: true },
  { k: "task_started", id: "d0000000000000001", who: "codex" },
  { k: "delegate", who: "gemini", id: "d0000000000000002", task: "根据接口补充回归测试", blocking: false, queued: true, dependsOn: ["d0000000000000001"] },
].map((e, i) => ({ ...e, seq: i + 1, t: Date.now() - 4000 + i }));
const agents = ["codex", "gemini"].map((id) => ({ id, name: id === "codex" ? "Codex" : "Gemini", builtin: id, enabled: true }));
agents[1].defaultModel = "flash";
agents[1].defaultEffort = "medium";
agents.push({ id: "fixed", type: "cli", cli: { args: "--json" }, enabled: true, name: "固定配置" });
const data = {
  listRuns: runs,
  listProjects: [{ id: "project", name: "演示项目", folder: "/demo", allowRules: ["Bash(example:*)"] }],

  listAgents: agents,
  status: { claude: "claude", codex: "codex", dsh: "dsh", deepseekHarness: false, deepseekKey: true, bridgeBuilt: true, root: "/demo" },
  claudeModelLabels: { default: "Haiku 5.3", opus: "Opus 5.6", sonnet: "Sonnet 5.5", fable: "Fable 5.2", haiku: "Haiku 5.3" },
  codexModels: [
    {slug:"gpt-test", name:"gpt-test", defaultEffort:"medium", efforts:["low","medium","high","xhigh","max","ultra"]},
    {slug:"gpt-lite", name:"gpt-lite", defaultEffort:"low", efforts:["low","high"]},
    {slug:"gpt-pro", name:"gpt-pro", defaultEffort:"high", efforts:["high","max"]},
  ],
  getSettings: {
    smartSplit: true,
    parallelTasks: 3,
    loginWaitSec: 600,
    delegateTimeoutSec: 900,
    claudeModel: "sonnet",
    claudeEffort: "high",
    codexModel: "gpt-test",
    codexEffort: "medium",
  },
  agentModels: { models: ["flash", "pro", "gemini-pro-orchestrator"], efforts: {flash: ["low","medium","high","xhigh"], pro: ["low","medium","high"], "gemini-pro-orchestrator":[] } },
  getAccount: { mode: "legacy", sync: "idle", legacyAvailable: false, profileEpoch: 0 },
  getQuota: {},
  getUpdate: { state: "idle" },
  setupInfo: { tools: [], jobs: {} },
  agentPresets: [],
  getWork: [],
  agentAvatars: {},
  getActivity: {},
  toolDefaults: {codex:{model:"gpt-lite"}},
  getGroupPresets: { defaultGroupId: "team", groupPresets: [
    { id: "team", name: "工程组", lead: "claude", deputy: "gemini", members: agents.map(a => ({ id: a.id })) },
    { id: "other", name: "Codex 组长", lead: "codex", members: [{ id: "gemini" }] }] },
  appInfo: { home: "", user: "" },
  getBoard: { conversations: {}, notes: [] },
};
const updateListeners = new Set();
window.showUpdate = (next) => updateListeners.forEach((listener) => listener(next));
const envListeners = new Set();
window.envChanged = () => envListeners.forEach((listener) => listener());
window.mao = new Proxy(
  {
    saveSettings: async (patch) => {
      window.savedPatch = patch;
      data.getSettings = { ...data.getSettings, ...patch };
      return data.getSettings;
    },
    getRun: async (id) => ({
      events: id === "a" ? events : events.map((e) => (e.who === "codex" ? { ...e, who: "claude" } : e)),
    }),
    onUpdate: (fn) => {
      updateListeners.add(fn);
      return () => updateListeners.delete(fn);
    },
    onAccountChanged: (fn) => { window.accountChanged = fn; return () => {}; },
    onQuota: (fn) => {
      window.quotaChanged = fn;
      return () => {};
    },
    onAuth: (fn) => {
      window.authChanged = fn;
      return () => {};
    },
    onAgentsChanged: (fn) => {
      window.agentsChanged = fn;
      return () => {};
    },
    onEnvChanged: (fn) => {
      envListeners.add(fn);
      return () => envListeners.delete(fn);
    },
    onActivity: (fn) => {
      window.activityChanged = fn;
      return () => {};
    },
    onEvent: (fn) => {
      window.liveEvent = fn;
      return () => {};
    },
    onBoardChanged: (fn) => {
      window.boardChanged = fn;
      return () => {};
    },
    onProjectsChanged: (fn) => {
      window.projectsChanged = fn;
      return () => {};
    },
    onRunsChanged: (fn) => {
      window.changed = fn;
      return () => {};
    },
    setRunOptions: async (id, options) => {
      window.lastOptions = options;
      data.listRuns = data.listRuns.map((r) => (r.id === id ? { ...r, options } : r));
      window.changed(data.listRuns);
    },
    onTrayNew: (fn) => {
      window.newConversation = fn;
      return () => {};
    },
    onSelectRun: (fn) => {
      window.choose = fn;
      return () => {};
    },
    cancelTask: async (_, id) => {
      window.cancelled = id;
    },
    steerRun: async (_a, _b, _c, mode) => {
      window.sent = mode;
    },
  },
  { get: (obj, key) => obj[key] ?? (key.startsWith("on") ? () => () => {} : async () => data[key]) },
);
