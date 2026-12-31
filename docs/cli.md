# 命令行任务与 MCP Bridge

[返回首页](../README.md) · [源码开发](development.md) · [工作组与任务调度](collaboration.md)

本页演示如何在 Windows PowerShell 中用 [run-task.ps1](../scripts/run-task.ps1) 让 Claude Code 带队。只使用 Windows 或 macOS 桌面安装版的用户可以直接阅读[快速入门](quick-start.md)，无需安装这套脚本的依赖。

## 准备 Windows 命令行环境

| 组件 | 脚本如何找到它 |
| --- | --- |
| Node.js 与 npm | 建议使用较新的 Node.js 22 LTS 补丁版本或更新版本，确认终端能运行 `node`、`npm` |
| Claude Code | 先完成登录，脚本直接调用 PATH 上的 `claude` |
| Codex | 使用已登录的 Codex CLI。Bridge 可通过 `Get-AppxPackage OpenAI.Codex` 定位 Codex 桌面版附带的 `codex.exe`，也会查找 PATH |
| DeepSeek Harness | Bridge 会查找 `%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd` 和 PATH 中的 `dsh`。只有命令行模式需要它，桌面版默认直接调用 DeepSeek 官方接口 |
| DeepSeek 凭据 | 按所用渠道配置。使用 `DEEPSEEK_API_KEY` 时优先取当前进程的值，Windows 还会查询用户环境变量 `HKCU\Environment` |

找不到成员程序时，用 `CODEX_PATH`、`DSH_PATH` 指定各自可执行文件的完整路径。排查顺序见 [locate.ts](../packages/bridge/src/locate.ts)。不要把密钥写进项目、任务文本或示例命令。

在仓库根目录运行以下命令。脚本首次运行时若未找到编译产物，也会尝试安装依赖并编译。修改过 Bridge 源码后需要重新构建。

```powershell
npm ci --prefix packages/bridge
npm --prefix packages/bridge run build
```

可选的 [selftest](../packages/bridge/src/selftest.ts) 会直接调用真实成员，让它们在临时目录各写一个小文件，结束后清理该目录。此项可能消耗模型额度，也会生成运行日志。只验证一个成员时，在命令末尾加 `-- codex` 或 `-- deepseek`。

```powershell
npm --prefix packages/bridge run selftest
```

## 运行第一个任务

先用默认目录 `sandbox\demo` 验证流程。该目录会保留上次任务的文件。

```powershell
.\scripts\run-task.ps1 "用 TypeScript 写一个命令行待办事项工具，支持 add/list/done，并配上单元测试"
```

再指定自己的项目。脚本会创建不存在的目录，运行前请核对路径。

```powershell
.\scripts\run-task.ps1 "给 utils 模块补单元测试" -Workdir "D:\code\myproj" -MaxBudgetUsd 3
```

| 参数 | 作用 |
| --- | --- |
| `-Task` | 必填，也可直接把任务写作第一个参数 |
| `-Workdir` | 工作目录，默认位于本仓库的 `sandbox\demo` |
| `-Model` | 指定 Claude 模型，如 `opus` 或 `sonnet` |
| `-MaxBudgetUsd` | 正数时向 Claude 传入美元预算上限。委派给其他成员的费用单独计算 |
| `-DelegateTimeoutSec` | 每次委派的默认超时，默认 900 秒。脚本将 Claude 的 MCP 工具超时设为该值加 120 秒 |

如果 PowerShell 阻止执行，先阅读脚本并确认来源。仅在本机策略允许时，可在单独的 PowerShell 进程中运行受信任的脚本，不用修改系统执行策略。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\run-task.ps1 "你的任务"
```

终端首先显示工作目录和记录文件。随后可看到 Claude 的计划、读取文件和执行命令的过程。黄色 `->` 行表示委派，绿色 `<-` 行返回结果，是否成功请看 `status`。结束时脚本显示总耗时、轮数、Claude 费用和总结路径。没有收到 `result` 事件时查看原始记录。

## 工作原理

桌面版按对话选择工作组和权限。Claude、Codex、Gemini 都可以带队，也能配置 API 或其他命令行组长。不同组长可用的项目工具有差异，详见[智能体配置](agents.md)。PowerShell 脚本固定由 Claude Code 带队。

```text
任务入口
├── 桌面版 → 工作组预设 → 所选组长（可咨询副组长）
└── Windows 脚本 → Claude Code
         ↓
本机 Bridge
├── 派工与依赖 → 可用成员
├── 变更提案 → 审查与写回
└── 验证记录 → 继续下游任务或返工
```

[Bridge](../packages/bridge/src/index.ts) 是本机的 MCP 服务。仓库根目录的 [.mcp.json](../.mcp.json) 注册了 `mao-bridge`。脚本为本次启动生成包含绝对路径的 MCP 配置，以 stdio 连接服务，并通过 `claude -p` 接收流式结果。目标项目位于仓库外时，脚本会显式附加 [CLAUDE.md](../CLAUDE.md) 的分工规则。

在经典示例中，Claude 负责拆分任务、逐项读改动、跑测试并判断是否返工。Codex 处理范围明确的实现和重构，DeepSeek 可承担样板代码、测试、文档及第二意见评审。

### 委派与验证

每次委派都要给出独立完整的 `task`，把 `cwd` 设为覆盖所需文件的最小现有目录，使用绝对路径。

| 接口 | 行为 |
| --- | --- |
| `delegate_to_codex` | 通过 `codex exec --json` 执行。必填 `mode` 为 `read-only` 或 `workspace-write`。后者默认允许联网，可用 `allowNetwork: false` 关闭 |
| `delegate_to_deepseek` | 通过 `dsh --profile headless --json` 执行。可指定 `mode`、`model` 和 `timeoutSec`。编辑发生在临时副本中，需审查后写回 |
| `list_agents`、`delegate_to_agent` | 查询和委派给当前环境中已注册的其他成员。桌面版还会检查工作组和可用状态 |
| `submit_task`、`submit_tasks` | 提交单项或一批任务，使用依赖和写入路径协调执行。用 `wait_any`、`wait_all` 收取结果 |
| `read_change`、`review_changes` | 查看隔离副本中提议的改动，按审查编号批准或拒绝。待处理的提案只在本轮有效 |
| `record_verification` | 登记已经执行的验证结果。批准写入后仍需在原项目实际构建、测试 |

两种委派都可传入 `timeoutSec`，单次工具参数上限为 3600 秒，DeepSeek 至少得到默认时限。Codex 的 `model` 和 `reasoningEffort` 优先使用显式参数，其次读取 `MAO_CODEX_MODEL`、`MAO_CODEX_EFFORT`，最后由 Codex 自身配置决定。还可传入 `images` 或用 `resumeThreadId` 继续已中断的线程。

Bridge 通过标准输入发送任务，超时后会尝试结束成员及子进程。报告包含回答、文件增删改、状态、耗时、错误、日志路径及成员上报的用量。长回答可能截断，详见原始日志。

## 日志位置

命令行脚本将记录写入本仓库的 `logs/`。运行日志已由 [.gitignore](../.gitignore) 排除。

| 文件 | 内容 |
| --- | --- |
| `<时间>_claude.jsonl` | Claude 的原始 stream-json 事件 |
| `<时间>_claude-summary.md` | 任务、工作目录、总结、耗时及 Claude 费用 |
| `<时间>-<随机标识>_codex.jsonl`、`<时间>-<随机标识>_deepseek.jsonl` | 每次委派的参数、事件、标准错误、改动和用量 |
| `mcp.runtime.json` | 脚本重新生成的本机配置，含绝对路径 |

桌面版将记录放在 [应用数据目录](installation.md) 下的 `runs/<对话编号>/`，可从「运行记录」打开。这里的 `meta.json` 保存任务和状态，`events.jsonl` 用于回放对话，`claude.jsonl` 或 `lead-*.jsonl` 记录组长过程，成员另有各自的日志。

## 权限与隐私

- 脚本以 `dontAsk` 权限模式启动 Claude，启用 [工具白名单](../config/claude-allowed-tools.json)。清单包括 Bridge、文件读写和部分构建、测试、查询命令。运行前确认目标项目及其中的构建脚本可信。
- Codex 的同步写入任务可能直接修改工作目录。DeepSeek 在副本中工作，[命令监管](../packages/bridge/src/cmdpolicy.ts) 发现拦截项会终止执行，无法保证在命令启动前拦截。桌面版还支持额外路径授权和不同[权限模式](permissions.md)。
- Bridge 会对已知的部分密钥值做日志脱敏。日志仍可能包含问题原文、文件内容、命令输出及绝对路径，共享前请逐项检查。
