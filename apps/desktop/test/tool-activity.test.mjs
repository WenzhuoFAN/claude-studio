import { test } from "node:test";
import assert from "node:assert/strict";
import { summarizeToolGroup } from "../src/renderer/src/toolActivity.ts";

const tool = (name, summary, description) => ({ k: "tool", name, summary, description });

test("project tools show the same concise activities with or without the MCP prefix", () => {
  const summary = summarizeToolGroup([
    tool("mcp__mao-bridge__list_project_conversations", ""),
    tool("read_project_conversation", "读取第一组"),
    tool("mcp__mao__read_project_conversation", "读取第二组"),
    tool("mcp__claude-studio__send_project_instruction", "下一步工作内容"),
  ]);
  assert.equal(summary, "查看同项目对话、读取对话记录、发送项目指令");
});

test("a compound log inspection summarizes its purpose and targets", () => {
  const summary = summarizeToolGroup([tool("Bash",
    "du -sh logs logs/shots tmp && ls logs/shots | wc -l && ls -lh logs/wsgr.log logs/gui-stdout.log")]);
  assert.equal(summary, "检查目录占用（logs 等）、统计文件数量（logs/shots）、查看文件信息（logs/wsgr.log 等）");
});

test("commands, file tools and API agents share one concise description", () => {
  const summary = summarizeToolGroup([
    tool("Read", "README.md"),
    tool("mcp__mao-bridge__read_file", "read_file config.json"),
    tool("Read", "README.md"),
    tool("Edit", "app.ts"),
    tool("mcp__mao-bridge__run_command", "run_command npm test"),
  ]);
  assert.equal(summary, "读取文件（README.md、config.json）、编辑文件（app.ts）、运行测试");
});

test("prefer provided task descriptions and recognize shell wrappers without interpreting quoted scripts", () => {
  assert.equal(summarizeToolGroup([tool("Bash", "python3 script.py", "核对日志并生成诊断报告")]), "核对日志并生成诊断报告");
  assert.equal(summarizeToolGroup([tool("Bash", "/bin/zsh -lc 'git status --short && rg -n main src'")]), "检查 Git 状态、搜索内容");
  assert.equal(summarizeToolGroup([tool("PowerShell", 'pwsh.exe -Command "Get-ChildItem logs; npm test"')]), "查看目录（logs）、运行测试");
  assert.equal(summarizeToolGroup([tool("Bash", 'echo "npm test && git push"')]), "输出文本");
  assert.equal(summarizeToolGroup([tool("Bash", "python3 - <<'PY'\nprint('git push')\nPY")]), "运行 Python 脚本");
});

test("a long chain still includes the later implementation and validation work", () => {
  const summary = summarizeToolGroup([
    tool("Read", "README.md"),
    tool("Glob", "**/*.ts"),
    tool("Bash", "git status"),
    tool("Bash", "ls"),
    tool("Edit", "src/app.ts"),
    tool("Bash", "npm run build && npm test"),
  ]);
  assert.match(summary, /读取文件/);
  assert.match(summary, /编辑文件（src\/app\.ts）、构建项目、运行测试 等操作/);
});
