// Replace the external CLI processes only. Exercise RunManager, its JSONL protocol,
// the event store, quota handoff and actual settings resolution in a temporary profile.
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

export const calls = [];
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
  stdin.on("data", (chunk) => {
    child.input += chunk;
  });
  calls.push(child);
  return child;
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
