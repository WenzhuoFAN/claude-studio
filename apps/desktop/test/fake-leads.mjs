// Replace the external CLI processes only. Exercise RunManager, its JSONL protocol,
// the event store, quota handoff and actual settings resolution in a temporary profile.
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

export const calls = [];
export const codexServer = { refuse: false };
export function spawn(command, args, options) {
  const stdout = new PassThrough();
  const stdin = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    command,
    args,
    env: options?.env,
    stdin,
    stdout,
    stderr: new PassThrough(),
    input: "",
    line: (event) => stdout.write(JSON.stringify(event) + "\n"),
    close: (code = 0) => {
      child.emit("close", code);
      child.removeAllListeners("close");
    },
  });
  stdin.setEncoding("utf8");
  if (args[0] === "app-server") serveCodex(child);
  else stdin.on("data", (chunk) => {
    child.input += chunk;
  });
  calls.push(child);
  return child;
}
// A ChatGPT lead at work talks to `codex app-server`. The tests keep writing the events of `codex exec --json` and read
// what the model got (`input`) and the settings in the form of its arguments.
function serveCodex(child) {
  const { line: send } = child;
  const camel = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k.replace(/_./g, (x) => x[1].toUpperCase()), v]));
  const toml = (v) => v && typeof v === "object" && !Array.isArray(v) ? `{${Object.entries(v).map(([k, x]) => k + "=" + toml(x)).join(",")}}` : JSON.stringify(v);
  let thread, partial = "";
  const note = (method, params) => send({ method, params: { threadId: thread, ...params } });
  const user = (clientId, text) => note("item/completed", { item: { type: "userMessage", clientId, content: [{ type: "text", text }] } });
  child.requests = [];
  child.steers = [];
  child.readSteer = () => user(...child.steers.shift());
  child.line = (ev) => {
    if (ev.type === "thread.started") return; // the desktop has asked for the thread itself
    if (ev.usage) {
      const usage = camel(ev.usage);
      note("thread/tokenUsage/updated", { tokenUsage: { total: { totalTokens: usage.inputTokens + usage.outputTokens, ...usage } } });
    }
    if (ev.type?.startsWith("item.")) note(ev.type.replace(".", "/"), { item: { ...camel(ev.item), type: Object.keys(camel({ [ev.item.type]: 1 }))[0] } });
    else if (ev.type === "turn.completed") note("turn/completed", { turn: { id: "turn", status: "completed" } });
    else if (ev.type === "turn.failed") note("turn/completed", { turn: { id: "turn", status: "failed", error: ev.error } });
    else if (ev.type === "error") note("error", { error: { message: ev.message }, willRetry: true });
    else send(ev);
  };
  child.stdin.on("data", (chunk) => {
    const lines = (partial + chunk).split("\n");
    partial = lines.pop();
    for (const raw of lines) {
      const { id, method, params } = JSON.parse(raw);
      child.requests.push({ method, params });
      const reply = (result) => send({ id, result });
      if (method === "initialize") codexServer.refuse ? send({ id, error: { code: -32601, message: "unknown method" } }) : reply({});
      else if (method === "thread/start" || method === "thread/resume") {
        thread = child.thread = params.threadId ?? "thread-" + calls.length;
        child.args = [...(params.threadId ? ["resume", params.threadId] : []), ...(params.model ? ["-m", params.model] : []),
          ...Object.entries(params.config).map(([k, v]) => k + "=" + toml(v))];
        reply({ thread: { id: thread } });
      } else if (method === "turn/start") {
        child.input += params.input[0].text;
        reply({ turn: { id: "turn" } });
        user(null, params.input[0].text);
      } else if (method === "turn/steer") {
        child.input += params.input[0].text;
        child.steers.push([params.clientUserMessageId, params.input[0].text]);
        reply({ turnId: "turn" });
      }
    }
  });
}
export const registrations = [];
export const claudeHelp = { supported: true };
export function execFileSync(_exe, args) {
  registrations.push({ action: args[1] });
}
export function execFile(_exe, args, _options, callback) {
  if (_exe === "fake-agy" && args[0] === "--help") return callback(null, "", "  --disable-slash-commands  Disable expansion");
  if (args[0] === "--help") return callback(null, claudeHelp.supported ? "  --system-prompt-snapshot <on|off>" : "  --resume");
  registrations.push({ exe: _exe, action: args[1], finish: callback });
  return { stdin: new PassThrough() };
}
export const locateClaude = () => "fake-claude";
export const locateCodex = () => "fake-codex";
export const locateAgy = () => "fake-agy";
export const resetLocateCache = () => { registrations.push({ action: "locate-again" }); };
export const killTree = () => {};
export const managedBrowserMcp = () => undefined;

export const deepseekKey = () => "fake-key";
export const agyInstallPath = () => "fake-agy";
