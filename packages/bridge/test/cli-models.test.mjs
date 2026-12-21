import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { codexEnvironment, modelArgs } from "../../../apps/desktop/src/shared/models.ts";

// Capture the actual child arguments outside the project, including the patch given to dsh.
const stub = `#!/bin/sh
if [ "$1" = login ]; then exit 0; fi
if [ "$3" = --dump-config ]; then
  printf '%s\\n' '- id: agent-default-model' '  config:' "    provider: $TEST_DSH_PROVIDER" '    model: fallback'
  exit 0
fi
cat >/dev/null
printf '%s\\n' "$@" > "$HOME/args"
case "$0" in
  */codex) echo '{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}'
         echo '{"type":"turn.completed"}' ;;
  */dsh) if [ "$3" = "--patch" ]; then cp "$4" "$HOME/patch"; fi
         echo '{"type":"final","text":"ok","reason":{"kind":"completed"}}' ;;
  */claude) echo '{"type":"result","subtype":"success","result":"ok"}' ;;
  *) echo 'ok' ;;
esac
`;

async function launch(t, overrides = {}, provider = "deepseek-official", extraEnv = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-models-"));
  const cwd = path.join(root, "project");
  fs.mkdirSync(cwd);
  fs.mkdirSync(path.join(root, "agy"));
  const executable = (name) => {
    const file = path.join(root, name);
    fs.writeFileSync(file, stub, { mode: 0o700 });
    return file;
  };
  const registry = path.join(root, "agents.json");
  const cli = (exe) => ({ exe, args: "--model {model} --effort {effort}", input: "stdin", output: "text" });
  const agents = [
    { id: "deepseek", builtin: "deepseek", type: "builtin" },
    { id: "gemini", builtin: "gemini", type: "cli", cli: cli(executable("agy/agy")) },
    { id: "custom", type: "cli", cli: cli(executable("custom")) },
  ];
  fs.writeFileSync(registry, JSON.stringify(agents.map((a) => ({ ...a, enabled: true, canEdit: true, defaultModel: a.id + "-configured", defaultEffort: "low" }))));
  const member = path.join(root, "claude.json");
  const settings = { claudeModel: "sonnet", claudeEffort: "medium", codexModel: "codex-configured", codexEffort: "low" };
  const flags = modelArgs("claude", undefined, settings);
  fs.writeFileSync(member, JSON.stringify({ exe: executable("claude"), model: settings.claudeModel, read: flags, edit: flags, isolated: flags }));
  const client = new Client({ name: "cli-test", version: "1" });
  t.after(async () => {
    await client.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))],
      env: {
        HOME: root,
        TMPDIR: root,
        PATH: "/usr/bin:/bin",
        CODEX_PATH: executable("codex"),
        DSH_PATH: executable("dsh"),
        TEST_DSH_PROVIDER: provider,
        MAO_TOOLS_DIR: root,
        MAO_CLAUDE_MEMBER: member,
        ...codexEnvironment(undefined, settings),
        MAO_AGENTS_PATH: registry,
        MAO_AGENT_MODELS: JSON.stringify(overrides),
        MAO_PROJECT_DIR: cwd,
        MAO_LOG_DIR: path.join(root, "logs"),
        ...extraEnv,
      },
    }),
  );
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 5000 });
    assert.ok(!result.isError, result.content[0].text);
    return result.content[0].text;
  };
  return async (agentId, options = {}) => {
    const args = { cwd, task: "check", mode: "workspace-write", ...options };
    if (options.reasoningEffort) await call("delegate_to_codex", args);
    else {
      const submitted = await call("submit_task", { ...args, agentId });
      const id = submitted.match(/delegation: (d\w+)/)[1];
      await call("wait_all", { ids: [id] });
    }
    const argv = fs.readFileSync(path.join(root, "args"), "utf8").trim().split("\n");
    const values = (flag) => argv.filter((_, i) => argv[i - 1] === flag);
    if (agentId === "deepseek") {
      assert.equal(values("--patch").length, 1);
      assert.equal(fs.existsSync(values("--patch")[0]), false, "temporary profile removed after execution");
      const patch = fs.readFileSync(path.join(root,"patch"), "utf8");
      return [patch.match(/model: (.*)/)[1], patch.match(/reasoningEffort: (.*)/)[1]];
    }
    if (agentId === "codex") return [...values("-m"), ...values("-c").flatMap((v) => v.match(/^model_reasoning_effort="(.*)"$/)?.slice(1) ?? [])];
    return [...values("--model"), ...values("--effort")];
  };
}

const posix = { skip: process.platform === "win32" };
test("Codex and Claude apply configured choices and exactly one task model override", posix, async (t) => {
  const run = await launch(t);
  assert.deepEqual(await run("codex"), ["codex-configured", "low"]);
  assert.deepEqual(await run("codex", { model: "task-model", reasoningEffort: "high" }), ["task-model", "high"]);
  assert.deepEqual(await run("claude"), ["sonnet", "medium"]);
  assert.deepEqual(await run("claude", { model: "opus" }), ["opus", "medium"]);
});

test("Codex keeps the desktop effort when the lead guesses another value for the configured model", posix, async (t) => {
  const run = await launch(t, {}, undefined, { MAO_LEAD: "claude", MAO_CODEX_EFFORT: "medium" });
  assert.deepEqual(await run("codex", { reasoningEffort: "minimal" }), ["codex-configured", "medium"]);
  assert.deepEqual(await run("codex", { model: "codex-configured", reasoningEffort: "low" }), ["codex-configured", "medium"]);
  assert.deepEqual(await run("codex", { model: "another-model", reasoningEffort: "high" }), ["another-model", "high"]);
  const unpinned = await launch(t, {}, undefined, { MAO_LEAD: "claude", MAO_CODEX_EFFORT: "" });
  assert.deepEqual(await unpinned("codex", { reasoningEffort: "low" }), ["codex-configured", "low"]);
});

test("DeepSeek, Gemini and custom CLI use configured defaults or per-conversation choices", posix, async (t) => {
  const defaults = await launch(t);
  const override = await launch(t, {
    deepseek: { model: "deepseek-chat", effort: "off" },
    gemini: { model: "gemini-chat", effort: "high" },
    custom: { effort: "medium" },
  });
  for (const id of ["deepseek", "gemini", "custom"]) assert.deepEqual(await defaults(id), [id + "-configured", "low"]);
  assert.deepEqual(await override("deepseek"), ["deepseek-chat", "off"]);
  assert.deepEqual(await override("gemini"), ["gemini-chat", "high"]);
  assert.deepEqual(await override("custom"), ["custom-configured", "medium"]);
});

test("DeepSeek preserves Max and translates legacy medium only on official Harness routes", posix, async (t) => {
  const max = await launch(t, { deepseek: { effort: "max" } });
  assert.deepEqual(await max("deepseek"), ["deepseek-configured", "max"]);
  for (const [provider, expected] of [["deepseek-official", "high"], ["deepseek-account", "high"], ["custom", "medium"]]) {
    const run = await launch(t, { deepseek: { effort: "medium" } }, provider);
    assert.deepEqual(await run("deepseek"), ["deepseek-configured", expected], provider);
  }
});

test("a fixed-budget Gemini model omits --effort even if the registry specifies Low", posix, async (t) => {
  const run = await launch(t, { gemini: { model: "gemini-pro-orchestrator", effort: null } });
  assert.deepEqual(await run("gemini"), ["gemini-pro-orchestrator"]);
});
