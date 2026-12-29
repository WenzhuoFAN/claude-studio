// 「独立登录」 with throwaway folders: no CLI runs and no real credentials are involved.
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-homes-"));
const user = path.join(root, "Claude 的工作室");
const usual = { claude: path.join(root, "usual", "claude"), codex: path.join(root, "usual", "codex") };
const VARS = { claude: "CLAUDE_CONFIG_DIR", codex: "CODEX_HOME" };
const source = new URL("../src/main/loginHomes.ts", import.meta.url);
const hook = registerHooks({
  resolve(id, context, next) {
    if (id === "./paths" && context.parentURL?.startsWith(source.href))
      return { url: "data:text/javascript," + encodeURIComponent("export const USER_DIR=" + JSON.stringify(user)), shortCircuit: true };
    return next(id, context);
  },
});
const saved = { ...process.env };
after(() => {
  hook.deregister();
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  fs.rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  for (const [id, dir] of Object.entries(usual)) {
    fs.mkdirSync(dir, { recursive: true });
    process.env[VARS[id]] = dir;
  }
});
let copy = 0;
/** A freshly started app: the module notes the environment once. */
const start = () => import(source.href + "?" + ++copy);
const write = (dir, name, text) => fs.writeFileSync(path.join(dir, name), text);

test("each program can have its own sign-in, and gets the usual one back", async () => {
  process.env.ANTHROPIC_API_KEY = "test-value";
  const { applyLoginHomes, loginHomeEnv, ownHome } = await start();
  applyLoginHomes({});
  assert.deepEqual(loginHomeEnv(), { CLAUDE_CONFIG_DIR: usual.claude, CODEX_HOME: usual.codex });
  applyLoginHomes({ ownLogins: { claude: true } });
  assert.deepEqual(loginHomeEnv(), { CLAUDE_CONFIG_DIR: ownHome("claude"), CODEX_HOME: usual.codex });
  assert.equal(process.env.ANTHROPIC_API_KEY, undefined, "A key in the environment would win over the app's own account");
  applyLoginHomes({ ownLogins: { claude: false, codex: true } });
  assert.deepEqual(loginHomeEnv(), { CLAUDE_CONFIG_DIR: usual.claude, CODEX_HOME: ownHome("codex") });
  assert.equal(process.env.ANTHROPIC_API_KEY, "test-value");
  delete process.env.ANTHROPIC_API_KEY;
});

test("credentials stay where they are, sessions are common to both", async () => {
  write(usual.claude, ".credentials.json", "{}");
  write(usual.codex, "auth.json", "{}");
  const { applyLoginHomes, ownHome } = await start();
  applyLoginHomes({ ownLogins: { claude: true, codex: true } });
  assert.ok(!fs.existsSync(path.join(ownHome("claude"), ".credentials.json")));
  assert.ok(!fs.existsSync(path.join(ownHome("codex"), "auth.json")));
  write(path.join(usual.claude, "projects"), "old.jsonl", "old");
  assert.equal(fs.readFileSync(path.join(ownHome("claude"), "projects", "old.jsonl"), "utf8"), "old");
  write(path.join(ownHome("codex"), "sessions"), "new.jsonl", "new");
  assert.equal(fs.readFileSync(path.join(usual.codex, "sessions", "new.jsonl"), "utf8"), "new");
  write(ownHome("claude"), ".credentials.json", "own");
  applyLoginHomes({ ownLogins: { claude: true, codex: true } });
  assert.equal(fs.readFileSync(path.join(ownHome("claude"), ".credentials.json"), "utf8"), "own");
  assert.equal(fs.readFileSync(path.join(usual.claude, ".credentials.json"), "utf8"), "{}");
});

test("settings follow the usual folder, without its key or service", async () => {
  write(usual.claude, "settings.json", JSON.stringify({ model: "opus", apiKeyHelper: "x", env: { ANTHROPIC_BASE_URL: "https://example.com", ANTHROPIC_AUTH_TOKEN: "x", KEEP: "1" } }));
  write(usual.claude, "CLAUDE.md", "rules");
  write(usual.codex, "config.toml", 'model = "a"');
  const { applyLoginHomes, ownHome } = await start();
  const both = { ownLogins: { claude: true, codex: true } };
  applyLoginHomes(both);
  const settings = () => JSON.parse(fs.readFileSync(path.join(ownHome("claude"), "settings.json"), "utf8"));
  assert.deepEqual(settings(), { model: "opus", env: { KEEP: "1" } });
  assert.equal(fs.readFileSync(path.join(ownHome("claude"), "CLAUDE.md"), "utf8"), "rules");
  write(usual.claude, "settings.json", "{ half");
  write(usual.codex, "config.toml", 'model = "b"');
  fs.rmSync(path.join(usual.claude, "CLAUDE.md"));
  applyLoginHomes(both);
  assert.equal(settings().model, "opus", "An unreadable file must not replace the last good copy");
  assert.equal(fs.readFileSync(path.join(ownHome("codex"), "config.toml"), "utf8"), 'model = "b"');
  assert.ok(!fs.existsSync(path.join(ownHome("claude"), "CLAUDE.md")));
});

test("an app restarted by its updater does not take its own folder for the usual one", async () => {
  const first = await start();
  first.applyLoginHomes({ ownLogins: { codex: true } });
  assert.equal(process.env.CODEX_HOME, first.ownHome("codex"));
  // The second start inherits the variable. Switched off, Codex must look in its usual place again.
  const second = await start();
  second.applyLoginHomes({ ownLogins: { codex: false } });
  assert.equal(process.env.CODEX_HOME, undefined);
});
