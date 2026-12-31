<p align="center"><img src="apps/desktop/build/icon.png" width="82" alt="Starweave Studio"></p>

<h1 align="center">Starweave Studio</h1>

<p align="center"><strong>Multi-agent AI coding workspace for macOS and Windows</strong></p>

<p align="center">
  <a href="README.md">简体中文</a> · English ·
  <a href="https://github.com/WenzhuoFAN/claude-studio/releases/latest"><strong>Download</strong></a> ·
  <a href="#first-run">First run</a> ·
  <a href="https://github.com/WenzhuoFAN/claude-studio/releases">Release notes</a> ·
  <a href="https://github.com/WenzhuoFAN/claude-studio/issues">Report an issue</a>
</p>

Choose a lead agent, split work across a team, and review the results in one desktop window. Follow each task from assignment to code review, see which files are waiting for approval, and check whether the team ran the tests.

## Download and install

Open the [latest release](https://github.com/WenzhuoFAN/claude-studio/releases/latest) and select the installer under **Assets**.

| Platform | File | Installation |
| --- | --- | --- |
| Windows | `StarweaveStudio-Setup-<version>.exe` | Run the per-user installer. No administrator account is required. |
| macOS · Apple silicon and Intel | `StarweaveStudio-<version>-mac-universal.dmg` | Drag Starweave Studio into Applications. Eject the disk image and launch the installed copy. |

The desktop app includes its runtime. You can skip the ZIP, blockmaps, update manifests and source archives. The Windows installer is unsigned. The Mac app uses the project's own certificate and has no Apple Developer ID signature or notarization. Verify the download source before opening either installer.

> **Upgrading from Claude 的工作室**
>
> The app was renamed Starweave Studio in v2.1.0. Use Settings → About & Updates in your existing copy. Your accounts, projects and conversations stay in place. On macOS, an existing `ClaudeStudio.app` is renamed to `Starweave Studio.app` automatically. Keep the original data folder.

![Starweave Studio on Windows with a sample project, agent conversation and live task progress](docs/screenshots/windows.png)

*Windows workspace. All screenshots show the real desktop interface with demo projects, conversations, accounts and usage figures. The interface shown is in Chinese.*

<details>
<summary>See the macOS workspace</summary>

![The same offline draft task on macOS](docs/screenshots/main.png)

</details>

## A task from start to finish

Suppose an editor needs to save drafts offline. The lead checks how the server handles version conflicts. One member implements local storage while another writes tests for interrupted connections. Any task that depends on a pending change can wait for approval.

Expand a task to see which files were written and which still need review. A completed assignment, an approved change and a passing test run are separate outcomes.

| Goal | Where to look |
| --- | --- |
| Pick a lead, an optional deputy and team members | Settings → Workgroups (工作组) |
| Control parallel work, scheduling and task splitting | Settings → Task scheduling (任务调度) |
| Add or change requirements while a task runs | Just [send a message](docs/collaboration.md#输入和修改要求). The lead reads it during the task and decides how to adjust |
| Decide what to do next | When work pauses, one suggested instruction appears above the message field. Press Tab to use it |
| Follow dependencies, retries and file changes | Task panel → Progress (任务进度) |
| Compare available subscription quotas and API balances | Remaining quota (剩余额度), where supported by the provider |
| Follow several projects at once | In progress (正在推进) in the sidebar shows each conversation's current step and which one waits for you |
| Keep several projects moving | Control centre (控制中心) in the sidebar: progress of every project, replies, stops, and one task for several projects |
| Track delivery and usage | Control centre → [Efficiency and budgets](docs/collaboration.md#效率与预算) (效率与预算) shows first-pass rates, rework and project token budgets |
| Resume a blocked conversation or review a request | Control centre → Pending items (待我处理) or its sidebar count |
| Manage several conversations in a project | [Project coordination](docs/collaboration.md#项目统筹) (项目统筹) in the control centre |

<details>
<summary>Parallel tasks and file review</summary>

![Agents working on separate tasks](docs/screenshots/dispatch.png)

![Approved and pending files with integration verification still outstanding](docs/screenshots/review.png)

</details>

<details>
<summary>Team presets and demo usage figures</summary>

![A preset with ChatGPT leading and Claude as deputy](docs/screenshots/groups.png)

<img src="docs/screenshots/quota.png" width="398" alt="Sample quotas: a weekly and a 5-hour ring around each subscription, balances for API accounts and token packs for GLM">

</details>

## First run

**Before signing in on an existing installation**, check “导入此电脑现有设置” (import settings from this computer). When legacy settings are detected, this option is selected by default. It uploads saved settings, including API keys, to the account you sign into. Clear it first if you do not want to import them.

1. Open Settings (设置) → Account & Sync (账号与同步). Sign in by email code or Google. Under Agents (智能体), connect the CLI or API you want to use. Model services have their own authentication and billing.
2. Create a preset under Settings → Workgroups. Choose a lead, an optional deputy and any members you need. Pick a preset for each new conversation or set a default.
3. Select New Project (新项目) and enter a name to create a folder in the default workspace, or choose an existing folder. Change this device’s workspace in Settings → Data and Logs (设置 → 数据与日志). Try Plan (计划) mode for a read-only first pass.

> Find the entry point and test commands. Ask one member to trace how saving works and another to identify missing edge cases. Cite the relevant files. Do not change files or run commands.

When ready to make changes, review the permission mode and switch to an appropriate editing mode. Some commands run without a prompt under the allowlist. Stopping a task does not undo writes.

## Agents and data

- **Local tools** include Claude Code, ChatGPT (Codex) and Gemini (Antigravity). Check installation and sign-in on each device.
- **Built-in API profiles** include DeepSeek, GLM and Kimi. They only need your API key. You can also add OpenAI-compatible endpoints, local models and custom command-line programs.
- **Capabilities** depend on the selected lead, the tools installed and the permission mode. Some edits go directly to the project. Isolated edits require review before they are applied.
- **Model requests** may include project contents, conversation context and tool output. Choose services authorized to process your project.
- **Account sync** saves a separate configuration for each device. Under Settings → Account & Sync, choose a source and destination to copy agents, saved API keys, team presets and preferences once. CLI credentials and system permissions stay on each device.
- **[Transfer a project](docs/transfer.md)** in Control centre → Project folders (控制中心 → 项目文件夹). Opt in per project to share its name, current device, revision and update time. Choose a signed-in computer under 转移到设备. Both devices must be online. Studio prepares a package for the target OS and CPU. Encrypted transfer starts after the receiver confirms. The source retains its conversations, attachments and files.

## How a team handles a change

```text
Project and conversation
  └─ Workgroup → Lead ↔ Optional deputy
                   ├─ Implement a change
                   ├─ Test edge cases
                   └─ Review the changes independently
                            ↓
             Review files → Approve if needed → Verify in the project
```

## Platform reference

| Action | Windows | macOS |
| --- | --- | --- |
| Search | Ctrl+K | ⌘K |
| Toggle sidebar | Ctrl+B | ⌘B |
| Toggle task panel | Ctrl+Shift+B | ⌘⇧B |
| Reopen a hidden window | System tray | Menu bar or Dock |
| Quit | Ctrl+Q | ⌘Q |
| Default data directory | `%APPDATA%\Claude 的工作室\` | `~/Library/Application Support/Claude 的工作室/` |

On Mac, review screen recording, accessibility and input permissions in Settings → System Permissions (系统权限) for tasks that require them. On Windows, offline commands for API agents require MXC support and the local Codex CLI. These are feature-specific requirements.

## Build from source

Use a recent Node.js 22 release or newer, npm and Git. By default, development builds share the installed app's data directory. Set `MAO_USER_DATA` to a separate directory **before launching** if you need an isolated profile. See the [Windows and macOS examples](docs/development.md#启动开发版) for a temporary profile.

```sh
git clone https://github.com/WenzhuoFAN/claude-studio.git
cd claude-studio
npm ci --prefix packages/bridge
npm ci --prefix apps/desktop
npm --prefix packages/bridge run build
npm --prefix apps/desktop run dev
```

For local packaging, use `npm --prefix apps/desktop run dist` on Windows or `npm --prefix apps/desktop run dist:mac` on macOS. Local builds do not publish releases.

## Detailed guides in Chinese

| Using the app | Development and support |
| --- | --- |
| [Install, migrate and update](docs/installation.md) | [CLI and MCP Bridge](docs/cli.md) |
| [First project](docs/quick-start.md) | [Build and test](docs/development.md) |
| [Agents, models and quotas](docs/agents.md) | [Release process](docs/release.md) |
| [Teamwork and review](docs/collaboration.md) | [Account service](apps/accounts/README.md) |
| [Permissions and isolation](docs/permissions.md) | [Troubleshooting](docs/troubleshooting.md) |
| [Account sync](docs/accounts.md) | [Performance methodology](docs/PERFORMANCE_1.3.52.md) |

## Updates and support

Installed builds check for updates at startup and every four hours. Development builds do not auto-update. The repository keeps its original `claude-studio` name for compatibility with existing installations.

When [reporting issues](https://github.com/WenzhuoFAN/claude-studio/issues), include your OS, app version and reproduction steps. Remove credentials, personal paths and private project data before posting.

[MIT license](LICENSE) · [All releases](https://github.com/WenzhuoFAN/claude-studio/releases)
