import { test } from "node:test";
import assert from "node:assert/strict";
import { claudeModelLabels, newerClaude, readClaudeModelLabels } from "../src/main/claudeModels.ts";

const response = (request_id, data) => JSON.stringify({
  type: "control_response", response: { subtype: "success", request_id, response: data },
});

test("Claude labels use the resolved IDs and distinguish the configured model from the recommendation", () => {
  const catalog = response("initialize", {
    models: [
      { value: "default", displayName: "Default (recommended)", resolvedModel: "claude-opus-5-6" },
      { value: "opus", displayName: "Opus", resolvedModel: "claude-opus-5-6", description: "Opus 5.5 · older text" },
      { value: "sonnet", resolvedModel: "claude-sonnet-5-5-20261201" },
      { value: "fable", resolvedModel: "claude-fable-5-2" },
      { value: "haiku", resolvedModel: "claude-haiku-5-3" },
    ],
    account: { email: "private@example.test" },
  });
  assert.equal(claudeModelLabels(catalog).default, "Opus 5.6");
  const settings = response("get_settings", { applied: { model: "claude-sonnet-5-5" }, effective: { env: { PRIVATE: "hidden" } } });
  assert.deepEqual(claudeModelLabels(settings + "\n" + catalog), {
    default: "Sonnet 5.5", opus: "Opus 5.6", sonnet: "Sonnet 5.5", fable: "Fable 5.2", haiku: "Haiku 5.3",
  });
});

test("older Claude catalogs can supply versioned names without exposing descriptions or guessing versions", () => {
  const catalog = response("initialize", { models: [
    { value: "default", description: "Use the default model (currently Opus 5.6) · more text" },
    { value: "opus", displayName: "Opus", description: "Opus 5.6 · Best for complex tasks" },
    { value: "sonnet", displayName: "Claude Sonnet 4.6" },
    { value: "haiku", displayName: "Haiku", description: "Fast · $1.50 per Mtok" },
    { value: "fable", resolvedModel: "not-a-version" }, null,
  ] });
  assert.deepEqual(claudeModelLabels("unrelated\n" + catalog), { default: "Opus 5.6", opus: "Opus 5.6", sonnet: "Sonnet 4.6" });
  assert.equal(claudeModelLabels(catalog + "\n" + response("get_settings", { applied: { model: "custom-unlisted" } })).default, undefined);
  assert.deepEqual(claudeModelLabels(response("initialize", { models: {} }) + "\n{"), {});
});

test("a comparison in another model's description is not its version", () => {
  assert.deepEqual(claudeModelLabels(response("initialize", { models: [
    { value: "haiku", displayName: "Haiku", description: "Faster than Sonnet 5.5" },
  ] })), {});
});

test("a missing Claude executable leaves the alias picker usable", async () => {
  assert.deepEqual(await readClaudeModelLabels("starweave-missing-claude-executable"), {});
});

test("an installed Claude Code is only called outdated when a newer version is published", async () => {
  const published = async () => "2.1.358";
  assert.equal(await newerClaude("2.1.353", published), "2.1.358");
  assert.equal(await newerClaude("2.1.99", published), "2.1.358");
  for (const installed of ["2.1.358", "2.1.1000", "2.2.0"]) assert.equal(await newerClaude(installed, published), undefined);
  // An unreadable version or a failed lookup must not suggest an update.
  assert.equal(await newerClaude("2.1.353", async () => { throw new Error("offline"); }), undefined);
  assert.equal(await newerClaude("2.1.353", async () => "undefined"), undefined);
  for (const installed of [undefined, "", "custom build"]) {
    assert.equal(await newerClaude(installed, () => assert.fail("Nothing to compare")), undefined);
  }
});
