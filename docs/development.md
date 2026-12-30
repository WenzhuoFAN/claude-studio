# 开发 Starweave Studio

[返回首页](../README.md) · [命令行与 MCP](cli.md) · [发布流程](release.md)

本文面向准备修改源码、运行测试或打本地安装包的开发者。普通用户请直接[下载安装版](installation.md)。安装版内置 Bridge 和所需的 Node 运行时，无需为了启动工作室单独安装 Node.js。

## 取得源码

准备 Git、Node.js 和 npm。推荐使用 Node.js 22 LTS 的较新补丁版本（例如 22.24）或支持直接加载 TypeScript 的更新版本。持续集成使用 Node.js 22。Windows 请使用 PowerShell，macOS 可用终端的 zsh 或 Bash。

```sh
git clone https://github.com/WenzhuoFAN/claude-studio.git
cd claude-studio
npm ci --prefix packages/bridge
npm ci --prefix apps/desktop
npm --prefix packages/bridge run build
```

以下命令也从仓库根目录执行。两个子项目分别使用自己的锁文件。首次安装需要下载 Electron，依赖安装在各子项目中。修改 Bridge 后要重跑 Bridge 构建，桌面版会从 `packages/bridge/dist/index.js` 启动它。

## 启动开发版

开发版默认与安装版共用本机数据。建议先为本次开发创建空的临时目录，再启动带热更新的开发模式。以下命令只给本次启动设置 `MAO_USER_DATA`，不迁移历史项目或对话。关掉程序后，临时目录仍可能保留这次调试的数据。

### Windows

```powershell
$demo = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ([guid]::NewGuid().ToString()))
$previous = $env:MAO_USER_DATA
try {
    $env:MAO_USER_DATA = $demo.FullName
    npm --prefix apps/desktop run dev
} finally {
    $env:MAO_USER_DATA = $previous
}
```

另有 Windows 专用的 [start-desktop.ps1](../scripts/start-desktop.ps1)。该脚本会检查依赖、下载缺少的 Electron、编译并启动本地 `electron.exe`。要用它替代热更新模式，请在上面的 `try` 块中将 npm 命令替换为 `.\scripts\start-desktop.ps1`。仅在本机策略允许且确认过脚本来源时，亦可在该位置使用 `powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-desktop.ps1`。

### macOS

```sh
demo_dir="$(mktemp -d)" && MAO_USER_DATA="$demo_dir" npm --prefix apps/desktop run dev
```

macOS 的录屏、辅助功能和模拟输入授权与实际运行的应用及签名有关。开发版与正式版的权限状态可能不同，详见[权限说明](permissions.md)。

> 临时目录只隔离工作室自己的应用数据。打开的项目、系统权限和外部 CLI 的账号仍可能是真实的。截图和演示应使用虚构项目和测试数据，避免载入个人文件、真实令牌或密钥。

## 构建本地安装包

只执行与当前主机对应的命令。两条命令都会构建 Bridge 和 Electron 界面，输出到仓库根目录的 `dist/`，不会上传 Release。

| 主机 | 仓库根目录命令 | 主要输出 |
| --- | --- | --- |
| Windows | `npm --prefix apps/desktop run dist` | `StarweaveStudio-Setup-<版本>.exe`（NSIS） |
| macOS | `npm --prefix apps/desktop run dist:mac` | `StarweaveStudio-<版本>-mac-universal.dmg` 和同名 ZIP |

Windows 安装包按用户安装，允许选择目录。Bridge 随安装包放在 `resources/bridge` 中。生成的启动文件与桌面快捷方式名称有意不同，兼容性要求见[发布流程](release.md)。

macOS 打包使用 `clang`、`codesign`，需要可用的 Xcode 命令行工具。[签名脚本](../apps/desktop/build/sign-mac.cjs) 会编译支持 arm64 和 x86_64 的桌面辅助程序并检查签名。普通本地构建未指定正式身份时使用临时签名，请用单独的副本测试，避免覆盖已安装的正式版。

## 回归检查

先运行默认的 Bridge 测试、桌面类型检查和单元测试。最后一项会构建界面并启动 Electron，需要可用的桌面环境。正常的离线回归套件使用测试数据和模拟成员，不需要真实模型额度。另见会实际调用模型的 [CLI 连通性自测](cli.md)。

```sh
npm --prefix packages/bridge test
npm --prefix apps/desktop run typecheck
npm --prefix apps/desktop test
npm --prefix apps/desktop run test:renderer
```

单独核对命名、签名标识、数据目录兼容性和更新逻辑时，可在完成依赖安装和 Bridge 构建后运行以下测试。

```sh
node --test apps/desktop/test/branding.test.mjs apps/desktop/test/updater.test.mjs apps/desktop/test/mac-update.test.mjs
```

### macOS 桌面工作流

```sh
npm --prefix apps/desktop run test:workflow
npm --prefix apps/desktop run test:actions
npm --prefix apps/desktop run test:transfer
```

工作流测试在临时项目中启动真实 Electron 和 MCP 服务，用模拟 CLI 和本地接口核对模型参数、留言、隔离编辑、审批、任务依赖、用量和退出顺序。长对话场景使用 2 万条消息和真实 PNG 检查分页、粘贴及原图加载。第二项检查待处理事项与恢复流程。运行时可能短暂显示测试窗口。

交接测试依次启动两份独立的 Electron 应用，使用临时 Git 项目、模拟 CLI 和文件选择框，检查旧电脑离线后能否打开图片并继续对话。另可在至少有 10 GB 剩余空间的临时盘上执行 `MAO_LARGE_TRANSFER=1 node --max-old-space-size=256 --test apps/desktop/test/transfer-archive.test.mjs`，实测单文件及整包超过 4 GiB 的读写和校验。

### 账号服务

开发账号服务或验证登录和项目交接时需要额外安装此子项目的依赖。`test:handoff` 在 Windows 和 macOS 上分别启动两个独立的 Electron 进程，使用本机测试服务器和临时账号，核对确认、接收、拒绝、回传和丢失回执。`test:accounts` 适用于 macOS。详见[账号服务文档](../apps/accounts/README.md)。

发布前还会运行 [handoff](../.github/workflows/handoff.yml) 工作流。macOS 生成测试项目，Windows 校验并导入、修改后传回，另一台 macOS 再核对归档对话、附件原始字节与显示名称、Git 历史、暂存区和未提交改动。这里用临时工作流文件交换测试包，不连接真实账号。两个安装包工作流单独验证在线交接。

```sh
npm ci --prefix apps/accounts
npm --prefix apps/accounts test
npm --prefix apps/desktop run test:handoff
npm --prefix apps/desktop run test:accounts
```

### 性能基准

```sh
npm --prefix apps/desktop run bench
```

在同一台机器上多次测量任务归组、用量统计、历史分页、长文输入、首屏布局、大文件归档和图片发送时的峰值内存。脚本构建生产界面并运行离线基准。方法与旧版本的真实模型对照见[性能和多智能体验证](PERFORMANCE_1.3.52.md)。

## 查找实现

| 目录 | 入口和职责 |
| --- | --- |
| [apps/desktop/src](../apps/desktop/src) | Electron + React，使用 electron-vite。主进程 `main/` 管理对话、模型、日志与更新，`preload/` 暴露受控接口，`renderer/` 渲染界面，`shared/` 保存共享类型和品牌常量 |
| [apps/desktop/build](../apps/desktop/build) | Windows 和 macOS 图标、Mac 签名及校验脚本 |
| [packages/bridge/src](../packages/bridge/src) | `index.ts` 注册 MCP 工具，`agents.ts`、`registry.ts`、`lead.ts` 接入成员和组长，`tasks.ts`、`coordination.ts`、`review.ts` 管理依赖、共享资料和隔离审查 |
| [Bridge 运行层](../packages/bridge/src/runner.ts) | `runner.ts` 管理进程、超时与日志，`collab.ts` 和 `board.ts` 协调同项目对话，`auth.ts` 与 `locate.ts` 处理登录恢复和程序定位，`snapshot.ts` 统计改动，`selftest.ts` 运行连通性自测 |
| [apps/accounts](../apps/accounts) | 独立的登录、配置同步、项目索引与加密分块中转服务 |
| [config](../config) | Claude 工具白名单、桌面辅助程序源码和 Mac 签名身份配置 |
| [scripts](../scripts) | Windows 本地启动、CLI 任务入口和双平台发布脚本 |
| [docs/screenshots](screenshots) | 使用演示数据的产品截图 |
| [logs/CHANGELOG.md](../logs/CHANGELOG.md) | 历史变更记录。当前版本见 [Releases](https://github.com/WenzhuoFAN/claude-studio/releases) |

桌面主窗口启用上下文隔离和沙箱。渲染页通过预加载接口访问主进程，外部网页链接交给系统浏览器，本地文件链接由 [fileLinks.ts](../apps/desktop/src/main/fileLinks.ts) 查找和打开。默认的配置、项目看板和日志存放在[应用数据目录](installation.md)中，实际路径由 [paths.ts](../apps/desktop/src/main/paths.ts) 决定。

## 用工作室开发自身

将本仓库的本地副本作为项目打开，便可让工作组检查源码、编译和运行测试。调试时使用独立数据目录，避免在当前对话中退出、重启或更新承载它的应用。工作室识别出自身源码后，会提示组长遵循这些限制，并在 Claude 工具层限制 `scripts/release.sh`、`git push`、`git tag` 和 `gh release` 等操作。需要发布时，请在独立终端中按[维护者指南](release.md)检查版本和构建结果。
