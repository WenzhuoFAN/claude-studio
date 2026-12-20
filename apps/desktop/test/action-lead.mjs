// Offline Claude CLI for the recovery workflow. It may collect the new job,
// never submit another one. The actual runtime and its isolated copies are real.
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { createRequire } from "node:module";
const require = createRequire(new URL("../../../packages/bridge/package.json", import.meta.url));
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");
const line = event => console.log(JSON.stringify(event));

if (process.argv[2] === "auth") line({ loggedIn: true });
else if (process.argv[2] === "--version") console.log("2.1.0");
else if (process.argv.includes("--mcp-config")) {
  const client = new Client({ name: "offline-recovery", version: "1" });
  try {
    const input = JSON.parse(await new Promise(resolve => createInterface({ input: process.stdin }).once("line", resolve)));
    line({ ...input, isReplay: true });
    const mcp = JSON.parse(readFileSync(process.argv[process.argv.indexOf("--mcp-config") + 1], "utf8")).mcpServers["mao-bridge"];
    assert.ok(mcp.env.MAO_RECOVERY_ID);
    await client.connect(new StdioClientTransport(mcp));
    const call = async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      assert.ok(!result.isError, result.content[0].text);
      return result.content[0].text;
    };
    const jobs = JSON.parse(await call("list_tasks", {}));
    assert.equal(jobs.length, 1);
    assert.notEqual(jobs[0].id, mcp.env.MAO_RECOVERY_ID);
    assert.equal(jobs[0].agentId, "codex");
    const id = jobs[0].id;
    await call("wait_all", { ids: [id] });
    const [proposal] = JSON.parse(await call("list_tasks", {}));
    assert.ok(proposal.reviewId, JSON.stringify(proposal));
    assert.equal(existsSync("fixture.json"), false);
    await call("review_changes", { id: proposal.reviewId, decision: "approve" });
    const token = await call("begin_verification", { ids: [id] });
    assert.equal(JSON.parse(readFileSync("fixture.json", "utf8")).result, "回归测试");
    await call("record_verification", { ids: [id], command: "JSON.parse", token, passed: true, summary: "字段正确" });
    line({ type: "result", subtype: "success", is_error: false, result: "已完成中断恢复与写入验证" });
  } catch (e) {
    line({ type: "result", subtype: "error_during_execution", is_error: true, result: e.message });
    process.exitCode = 1;
  } finally { await client.close(); }
} else process.exitCode = 1;
