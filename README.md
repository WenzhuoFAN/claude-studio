<p align="center"><img src="apps/desktop/build/icon.png" width="82" alt="Starweave Studio"></p>

<h1 align="center">Starweave Studio</h1>

<p align="center"><strong>多智能体协作编程工作台 · macOS 与 Windows</strong></p>

<p align="center">
  简体中文 · <a href="README.en.md">English</a> ·
  <a href="https://github.com/WenzhuoFAN/claude-studio/releases/latest"><strong>下载最新版</strong></a> ·
  <a href="docs/quick-start.md">快速入门</a> ·
  <a href="https://github.com/WenzhuoFAN/claude-studio/releases">更新日志</a> ·
  <a href="https://github.com/WenzhuoFAN/claude-studio/issues">反馈问题</a>
</p>

选择一位组长，把开发、测试和代码审查交给不同的智能体。你可以在同一个窗口里查看谁在处理哪个文件、哪些改动等待批准，以及哪些测试还没跑完。

## 下载与安装

| 平台 | 在 [最新 Release](https://github.com/WenzhuoFAN/claude-studio/releases/latest) 的 Assets 中选择 | 首次安装 |
| --- | --- | --- |
| [Windows](https://github.com/WenzhuoFAN/claude-studio/releases/latest) | `StarweaveStudio-Setup-<版本>.exe` | 双击安装到当前用户 |
| [macOS · Apple 芯片与 Intel](https://github.com/WenzhuoFAN/claude-studio/releases/latest) | `StarweaveStudio-<版本>-mac-universal.dmg` | 将应用拖进「应用程序」后启动 |

安装版自带运行环境。首次安装无需下载 ZIP、YML、blockmap 或源码。当前 Windows 安装包未做发布者签名，Mac 版使用项目自建证书，未经 Apple Developer ID 签名和公证。请核实下载来源，参阅[安装与升级说明](docs/installation.md)。

> **从「Claude 的工作室」升级**
>
> 自 v2.1.0 起，应用更名为 Starweave Studio。请使用原应用的「设置 → 关于与更新」检查更新。账号、项目和对话继续保留，Mac 上的 `ClaudeStudio.app` 会自动改名为 `Starweave Studio.app`。无需重命名数据目录或重复安装。

![macOS 工作台。左栏选择项目，中栏查看对话，右栏跟踪并行任务与额度](docs/screenshots/main.png)

*macOS 工作台 · 实际应用界面，项目、账号、对话和额度均为演示数据。*

<details>
<summary>查看 Windows 工作台</summary>

![Windows 上的同一演示项目，使用 Windows 路径和快捷键](docs/screenshots/windows.png)

</details>

## 一个任务，怎样分给多人做？

以「给编辑器加上离线自动保存」为例。组长先核对保存接口，再让一位成员实现本地草稿，另一位补充断网和版本冲突测试。需要等接口改动获批的任务可以先排队。

在右侧分工面板中，点开一项任务就能看到执行记录和改动文件。成员报告完成后，仍需分别确认哪些文件已经写入、谁通过了审查，以及测试是否在原项目中跑过。

| 你要做的事 | 在哪里操作 |
| --- | --- |
| 选择组长、副组长和成员 | 「设置 → 工作组」保存预设，按对话切换 |
| 安排并行任务 | 「设置 → 任务调度」设置并行上限和拆分策略 |
| 任务进行中补充或改变要求 | 直接[发消息](docs/collaboration.md#输入和修改要求)，不用先停止。组长收到后自己判断怎样调整 |
| 查看依赖、取消单项或跟进返工 | 「分工面板 → 任务进度」展开任务 |
| 决定下一步做什么 | 任务告一段落时，输入框上方会给出一条建议指令，按 Tab 填入 |
| 核对写入与测试结果 | 查看逐文件审批状态、验证结果和组长结论 |
| 查看订阅用量或 API 余额 | 展开「剩余额度」，可用数据取决于服务商 |
| 同时跟进几个项目 | 左栏「正在推进」显示每个对话做到哪一步、哪个在等你 |
| 同时推进多个项目 | 打开左栏「控制中心」，查看各项目进度，直接回复、停止或一次派给多个项目 |
| 统筹同一项目的多个对话 | 在「控制中心 → [项目统筹](docs/collaboration.md#项目统筹)」指定负责人，调整模块和验收范围 |
| 查看交付效率和用量 | 在「控制中心 → [效率与预算](docs/collaboration.md#效率与预算)」按项目比较首次通过率、返工和耗时，设置用量提醒 |
| 给项目换个文件夹 | 在「控制中心 → [项目文件夹](docs/transfer.md#更改项目文件夹)」重新指定位置，对话和设置都保留 |
| 找回需要你处理的事项 | 点控制中心的数字或「待我处理」，回到原对话处理审批或中断 |

<details>
<summary>查看并行分工和逐文件审查</summary>

![并行任务、进度与执行详情](docs/screenshots/dispatch.png)

![部分文件已批准，其他文件仍待审查，集成测试等待重新验证](docs/screenshots/review.png)

</details>

<details>
<summary>查看自定义组长与剩余额度</summary>

![工作组预设中将 ChatGPT 选为组长、Claude 选为副组长](docs/screenshots/groups.png)

<img src="docs/screenshots/quota.png" width="398" alt="演示账号的剩余额度：订阅成员的头像外有每周和 5 小时两道环，API 成员显示余额，GLM 显示资源包">

</details>

## 三步开始

**旧用户登录前请留意**「导入此电脑现有设置」。检测到旧配置时默认勾选，会随配置上传已保存的 API Key。如不希望导入，请在登录前取消勾选。详见[账号与同步](docs/accounts.md)。

1. **登录与接入**　打开「设置 → 账号与同步」，用邮箱验证码或 Google 账号登录。到「智能体」连接准备使用的 CLI 或 API。模型服务单独授权和计费。
2. **选择团队**　在「设置 → 工作组」新建预设，选择组长，按需添加副组长和成员。可以逐次选择工作组，也可将常用预设设为默认。
3. **打开项目**　点击「新项目」，输入名称即可在默认工作区创建同名文件夹，也可以选择已有文件夹。可在「设置 → 数据与日志」更改本机的默认工作区。第一次可先选择「计划」，只读了解项目，再决定是否授权编辑。

可以从这条只读任务开始。

> 请先找出这个项目的入口和测试命令。让一位成员检查保存流程，另一位找出缺少的边界测试。列出各自依据的文件和建议，暂时不要修改或执行命令。

接下来可以按[第一次使用指南](docs/quick-start.md)完成一次小改动和复验。

## 支持的智能体

| 接入方式 | 可选成员 | 配置要点 |
| --- | --- | --- |
| 本机工具 | Claude Code、ChatGPT（Codex）、Gemini（Antigravity） | 检查相应工具的安装、登录状态和程序路径 |
| 内置 API | DeepSeek、GLM、Kimi | 在对应卡片中填写自己的 Key 并选择模型 |
| 自定义 | OpenAI 兼容接口、本地模型、命令行程序 | 按需设置服务地址、参数、能力和权限 |

可选角色取决于工具能力。并非所有组长都能使用同样的浏览器、文件和命令工具。详见[接入与模型配置](docs/agents.md)。

## 任务如何执行

```text
项目与对话
  └─ 工作组预设 → 组长规划 ←→ 副组长复核（可选）
                    ├─ 成员 A · 实现功能
                    ├─ 成员 B · 补充测试
                    └─ 成员 C · 独立审查
                              ↓
             检查改动 → 按需批准写入 → 在原项目验证
```

- **权限与审查**　「计划」只读。隔离副本的变更需要相应审批，部分直接编辑会立即写入工作目录。停止任务不会撤销已写入的文件。
- **模型与数据**　任务、读到的文件内容和工具输出可能发送给你配置的模型服务。先确认项目允许这样处理，再选择服务商和授权范围。
- **跨设备同步**　同一账号下，每台设备单独保存智能体、API Key、工作组和偏好。在「设置 → 账号与同步」选择来源和目标设备，可一次性复制设置。CLI 登录和系统权限由各设备分别管理。
- **[换电脑继续项目](docs/transfer.md)**　在「控制中心 → 项目文件夹」按项目开启「在我的设备上显示」。点「转移到设备」，选择同一账号的在线电脑。工作室按目标系统和架构打包，确认后加密传输对话、附件和所选文件。接收完成后原件保留。

## 双平台速查

| 操作 | Windows | macOS |
| --- | --- | --- |
| 搜索项目或对话 | Ctrl+K | ⌘K |
| 收起左栏 | Ctrl+B | ⌘B |
| 切换分工面板 | Ctrl+Shift+B | ⌘⇧B |
| 返回后台运行的应用 | 系统托盘 | 菜单栏或 Dock |
| 完全退出 | Ctrl+Q | ⌘Q |

Mac 用户可在「设置 → 系统权限」检查录屏、辅助功能和模拟输入。Windows 上的 API 智能体如需运行离线命令，系统须支持 MXC 并安装本机 Codex CLI。更多差异见[安装与平台说明](docs/installation.md)。

## 文档导航

| 使用工作室 | 开发与维护 |
| --- | --- |
| [安装、升级与数据位置](docs/installation.md) | [命令行与 MCP Bridge](docs/cli.md) |
| [第一次使用](docs/quick-start.md) | [双平台源码构建与回归测试](docs/development.md) |
| [智能体、模型与用量](docs/agents.md) | [发布与签名流程](docs/release.md) |
| [工作组、调度与变更审查](docs/collaboration.md) | [账号服务部署](apps/accounts/README.md) |
| [权限、隔离与系统授权](docs/permissions.md) | [历史性能测试与方法](docs/PERFORMANCE_1.3.52.md) |
| [账号与同步范围](docs/accounts.md) | [常见问题与日志](docs/troubleshooting.md) |

## 更新与反馈

安装版启动时及之后每 4 小时检查更新，也可以手动检查。开发版不会自动更新。仓库地址保留 `claude-studio` 以沿用原发布和更新通道。

在 [Issues](https://github.com/WenzhuoFAN/claude-studio/issues) 反馈问题时，请注明系统、应用版本和复现步骤，移除密钥、个人路径及私有项目内容。

[MIT 许可证](LICENSE) · [全部版本](https://github.com/WenzhuoFAN/claude-studio/releases)
