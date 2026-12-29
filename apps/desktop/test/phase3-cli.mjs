// Strictly local Claude/Codex simulators for the Electron integration test.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { createRequire } from "node:module";
const program = path.basename(process.argv[1]);
const line = event => console.log(JSON.stringify(event));
const read = () => JSON.parse(fs.readFileSync("cart.json", "utf8"));
if (process.argv.includes("--version")) console.log("2.1.0");
else if (program === "claude" && process.argv[2] === "auth") line({ loggedIn: true });
else if (program === "codex" && process.argv[2] === "exec") {
  const prompt = fs.readFileSync(0, "utf8");
  const edit = process.argv.includes("workspace-write");
  if (edit) {
    const fixing = prompt.includes("自动返工 1/2");
    if (fixing) {
      assert.match(prompt, /cart\.test\.ts/);
      assert.equal(read().total, 120);
    }
    const total = fixing ? (prompt.includes("舍入") ? 101 : 100) : 120;
    fs.writeFileSync("cart.json", JSON.stringify({ total }));
  } else assert.equal(read().total, 100, "unverified code reached downstream");
  line({ type: "thread.started", thread_id: "local-test-thread" });
  line({ type: "item.completed", item: { type: "agent_message", text: edit ? "已更新购物车总额，等待合并与验证。" : "折扣金额与结算页一致。" } });
  line({ type: "turn.completed", usage: { input_tokens: 850, output_tokens: 280 } });
} else if (program === "claude" && process.argv.includes("--mcp-config")) {
  const require = createRequire(new URL("../../../packages/bridge/package.json", import.meta.url));
  const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");
  const client = new Client({ name: "local-phase-three", version: "1" });
  const cwd = process.cwd();
  const request = JSON.parse(await new Promise(resolve => createInterface({ input: process.stdin }).once("line", resolve)));
  line({ ...request, isReplay: true });
  if (path.basename(cwd) === "restart") {
    const resume = JSON.stringify(request).includes("[额度恢复续做]");
    fs.appendFileSync(path.join(process.env.HOME, "quota-attempts"), resume ? "resume\n" : "start\n");
    line({ type: "result", subtype: "error_during_execution", is_error: true,
      result: "Usage limit reached, retry after " + (resume ? 1 : 6) });
  } else if (path.basename(cwd) === "design") {
    line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "已核对主题变量。下一步是检查暗色模式对比度，并补齐组件快照。" }] } });
    line({ type: "result", subtype: "error_during_execution", is_error: true, result: "Usage limit reached, retry after 2700" });
  } else try {
    const held = path.basename(cwd) === "orders";
    const mcp = JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf("--mcp-config") + 1], "utf8")).mcpServers["mao-bridge"];
    await client.connect(new StdioClientTransport(mcp));
    const call = async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      const text = result.content.map(x => x.text).join("\n");
      assert.ok(!result.isError, text);
      return text;
    };
    const list = async () => JSON.parse(await call("list_tasks", {}));
    const submit = async (task, fields) => (await call("submit_task", { cwd, agentId: "codex", task, ...fields })).match(/delegation: (d\w+)/)[1];
    const first = await submit(held ? "修复订单金额的舍入误差" : "修复购物车折扣计算",
      { mode: "workspace-write", writePaths: ["cart.json"], category: "code" });
    const next = await submit("复核结算页金额", { mode: "read-only", category: "review", dependsOn: [first], requireVerified: true });
    const verify = async (id, before) => {
      await call("wait_all", { ids: [id] });
      const jobs = await list();
      assert.equal(jobs.find(j => j.id === next).state, "queued");
      const { reviewId } = jobs.find(j => j.id === id);
      assert.ok(reviewId, "missing isolated review");
      assert.equal(fs.existsSync("cart.json") ? read().total : null, before);
      await call("review_changes", { id: reviewId, decision: "approve" });
      const token = await call("begin_verification", { ids: [id] });
      const passed = read().total === 100;
      return call("record_verification", { ids: [id], token, command: "cart.test.ts", passed, summary: passed ?
        "折扣后金额与结算页一致" : "FAIL cart.test.ts > 折扣后金额应为 100\nAssertionError: 结算金额不匹配\n  at total (cart.ts:18:7)" });
    };
    const answer = await verify(first, null);
    const repair = (await list()).find(j => j.rework?.attempt === 1);
    assert.ok(repair && answer.includes(repair.id), answer);
    const response = await verify(repair.id, 120);
    if (held) {
      assert.match(response, /人工/);
      assert.equal((await list()).length, 3);
      assert.equal((await list()).find(j => j.id === next).state, "queued");
    } else await call("wait_all", { ids: [next] });
    line({ type: "result", subtype: "success", is_error: false, result: held ?
      "同一用例连续两次未通过，已暂停自动返工。请核对订单金额的舍入规则。" :
      "购物车折扣已修复。两次交付均已逐文件审查，最新版本测试通过，结算页金额已复核。" });
  } catch (e) {
    line({ type: "result", subtype: "error_during_execution", is_error: true, result: String(e.stack) });
    process.exitCode = 1;
  } finally { await client.close(); }
}
