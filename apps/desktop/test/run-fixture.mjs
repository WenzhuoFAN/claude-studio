import { after, afterEach } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { transformWithOxc } from "vite";
import { calls, registrations } from "./fake-leads.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-run-"));
const main = new URL("../src/main/", import.meta.url);
const runs = new URL("runs.ts", main);
const fake = new URL("./fake-leads.mjs", import.meta.url).href;
const moduleText = (source) => "data:text/javascript," + encodeURIComponent(source);
const paths = moduleText(`
  import path from "node:path";
  export {locateClaude} from "${fake}";
  export const USER_DIR=${JSON.stringify(root)}, DATA=path.join(USER_DIR,"data"), RUNS=path.join(USER_DIR,"runs");
  export const ROOT=${JSON.stringify(fileURLToPath(new URL("../../../", import.meta.url)))};
  export const CLAUDE_MD=path.join(ROOT,"CLAUDE.md"), ALLOWED_TOOLS=path.join(ROOT,"config/claude-allowed-tools.json");
  export const BRIDGE=path.join(ROOT,"packages/bridge/dist/index.js"),boardPath=id=>path.join(DATA,id,"board.json");
`);
// The class uses a TS parameter property. Use the project's transformer for this module.
const compiled = await transformWithOxc(fs.readFileSync(runs, "utf8"), "runs.ts", { target: "es2022" });
const hook = registerHooks({
  resolve(id, context, next) {
    const parent = context.parentURL;
    if (id === "node:child_process" && parent?.endsWith("/bridge/src/cliOptions.ts")) return { url: fake, shortCircuit: true };
    if (parent?.startsWith(main.href)) {
      if (id === "./paths") return { url: paths, shortCircuit: true };
      if (id === "./secretstore") return { url: moduleText("export const decryptSecret=()=>null, encryptSecret=()=>null"), shortCircuit: true };
      if (id === "./quota") return { url: moduleText("export const CODEX_FRESH_MS=600000"), shortCircuit: true };
      if (id === "node:child_process" || id.endsWith("bridge/src/locate")) return { url: fake, shortCircuit: true };
      if (id.startsWith(".") && !id.endsWith(".ts")) return { url: new URL(id + ".ts", parent).href, shortCircuit: true };
    }
    return next(id, context);
  },
  load(url, context, next) {
    if (url === runs.href) return { format: "module", source: compiled.code, shortCircuit: true };
    return next(url, context);
  },
});
const { RunManager } = await import(runs.href);
const { DEFAULT_SETTINGS } = await import(new URL("settings.ts", main).href);
const { resolveGroup, allGroups } = await import(new URL("../shared/groups.ts", main).href);
const { stageBlob } = await import(new URL("attachments.ts", main).href);
after(async () => {
  // Let the last queued board writes settle before removing the temporary profile.
  await new Promise((resolve) => setImmediate(resolve));
  hook.deregister();
  fs.rmSync(root, { recursive: true, force: true });
});
afterEach(() => {
  // Also stop log timers when an assertion fails mid-turn.
  for (const c of calls) if (c.listenerCount("close")) c.close(1);
  calls.length = 0;
  registrations.length = 0;
});

const opts = { codexModel: "", codexEffort: "" };
const agents = [{ id: "codex", builtin: "codex", enabled: true, name: "Codex" }];
const settings = { ...DEFAULT_SETTINGS, groupPresets: [{ id: "second", name: "备用", lead: "codex", members: [] }] };
function studio(config = settings, roster = agents, memberState = () => ({ ok: true, note: "" }), browserMode) {
  return new RunManager({
    agents: () => roster,
    settings: () => config,
    agentsFile: path.join(root, "agents.json"),
    appUrl: "",
    appToken: "",
    group: (m) => resolveGroup(config, m.options.groupId, roster),
    groups: () => allGroups(config, roster),
    memberState,
    browserMode,
  });
}
const project = path.join(root, "project");
const success = { type: "result", subtype: "success", is_error: false, result: "完成" };
const fail = { type: "result", is_error: true, subtype: "error_during_execution", result: "命令失败" };
function finish(c, result = success) {
  c.line(result);
  c.close();
}

export { main, success, calls, registrations, stageBlob, studio, settings, opts, project, agents, fail, finish };
