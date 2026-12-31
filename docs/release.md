# 发布 Starweave Studio

[返回首页](../README.md) · [本地构建与测试](development.md) · [下载和更新](installation.md)

本文供维护者发布正式版时使用。如果只需要本机测试安装包，请使用本地构建命令。发布脚本会提交版本号、推送到 `main` 并启动 GitHub Actions。发布完成后，已安装的应用会从同一个公开 Release 获取更新。

## 发布前检查

1. 核对仓库为 `WenzhuoFAN/claude-studio`，工作区干净，分支为 `main`。确认准备发布的改动已提交，并通过[本地回归检查](development.md)。
2. 准备 Git、Node.js、npm 和已登录的 GitHub CLI。使用具备推送及启动工作流权限的账号。GitHub 登录由 `gh` 管理，无需在命令或发布说明中粘贴令牌。
3. 检查 [Releases](https://github.com/WenzhuoFAN/claude-studio/releases) 和 [Actions](https://github.com/WenzhuoFAN/claude-studio/actions/workflows/release.yml)，避免重复版本或并发发布。发布说明只包含可公开的变更和用户操作提示，不包含私有日志或本机路径。

## 启动一次双平台发布

以下示例从仓库根目录运行，**选择其中一种即可**。示例中的发布说明应替换为当次真实变更。版本参数可用 `patch`、`minor`、`major`，也可传入不带 `v` 的新版本号。

### Windows PowerShell

```powershell
.\scripts\release.ps1 patch -Notes "本次更新说明"
```

### macOS 或 Linux 终端

```sh
./scripts/release.sh patch "本次更新说明"
```

[PowerShell 脚本](../scripts/release.ps1)和 [Bash 脚本](../scripts/release.sh) 都会检查工作区、分支与登录状态，使用 `git pull --ff-only origin main` 同步，然后在 `apps/desktop` 中执行 `npm version`（不创建本地 Git 标签）。版本及锁文件随 `Release v<版本>` 提交推送。脚本最后派发 [release.yml](../.github/workflows/release.yml)，本机无需同时具备两种打包环境。Linux 在这里是发布脚本的运行平台，当前正式桌面安装包面向 Windows 和 macOS。

工作流会在发布说明开头添加对应版本的 EXE 和 DMG 下载链接、升级提示和本次提交的安装文档链接。有自定义说明时，正文接在下载区之后。

脚本返回后请继续查看 Actions。构建、测试和上传常需约 15–25 分钟，排队时间另计。只有发布任务成功且 [Releases](https://github.com/WenzhuoFAN/claude-studio/releases) 中的版本与文件都正确，才算发布完成。

## 通过项目统筹发布

也可以在[控制中心](collaboration.md#项目统筹)提交一个经过验收的版本。此路径使用 [coordination-build.yml](../.github/workflows/coordination-build.yml) 验证候选分支、精确提交和版本号，只生成构建产物。桌面端会核对安装包摘要、差分文件、清单和远端状态，上传草稿，检查主干可快进后再正式公开。发布前请先单独审查并合入工作流变更。发布中断时用原批次继续核对，避免另行运行常规发布脚本。

## 从打包到上线

| 阶段 | 检查或操作 |
| --- | --- |
| `check` | 核对版本参数与桌面 `package.json` 一致，检查同版本 Release 是否已存在，运行账号服务、Bridge 和桌面应用的测试 |
| [跨系统交接](../.github/workflows/handoff.yml) | macOS 创建测试项目，Windows 导入、修改并回传，另一台 Mac 核对对话、附件、Git 和文件。测试包只在本次工作流中使用 |
| [Windows](../.github/workflows/windows.yml) | 运行桌面控制、调度和品牌等测试，生成 NSIS 安装包，核对清单版本及安装包摘要，运行启动冒烟测试和程序、窗口、任务栏图标检查 |
| [macOS](../.github/workflows/mac.yml) | 检查发布签名身份，打包 Universal 应用，核对两种架构及辅助程序签名，启动测试应用，并用独立副本验证 ZIP 自更新。挂载 DMG 后再校验其中的应用 |
| `publish` | 两个平台和跨系统交接都通过后，仅下载 Windows 与 Mac 的安装和更新文件，再次核对清单和安装文件。使用工作流对应的提交创建 `v<版本>` Release，写入发布说明并上传双平台产物 |

### 发布页核验

在 [最新正式版](https://github.com/WenzhuoFAN/claude-studio/releases/latest) 核对标题 `Starweave Studio v<版本>`、版本标签和下载链接。Windows 和 Mac 的手动安装链接都应指向本次标签下的对应文件。即使以后发布了新版，旧版说明中的下载链接也应继续指向旧版。普通用户不需要下载自动更新清单和差分文件。

| 用途 | 文件名 |
| --- | --- |
| Windows 安装 | `StarweaveStudio-Setup-<版本>.exe` |
| macOS 安装，Apple 芯片与 Intel 共用 | `StarweaveStudio-<版本>-mac-universal.dmg` |
| macOS 自动更新 | `StarweaveStudio-<版本>-mac-universal.zip` |
| 版本与摘要清单 | Windows 使用 `latest.yml`，macOS 使用 `latest-mac.yml` |
| 更新辅助文件 | 构建生成的 `*.blockmap`，包括 Windows 安装包的 `.exe.blockmap` |

建议在独立测试环境中检查旧版本能否检测到新版。手动验证更新时应使用独立的应用副本和测试数据，确认项目、设置与对话可继续使用。开发版不会自动更新。

发布后可打开 Actions → windows 或 mac → Run workflow，选择与最新正式版版本号一致的分支，在 `update_from` 填入旧版号（如 `2.5.4`，不含 v）。Mac 的 `tag` 留空。此模式在临时主机上安装旧版，等待客户端从 GitHub 自动下载，再调用应用内的重启更新操作。测试会检查原路径的新版本和重启进程，以及测试项目、设置和对话文件。整个过程无需在本机打开应用，也不上传构建产物。留空 `update_from` 仍按原流程打包。

## 失败时如何处理

- **启动工作流失败**。先核实版本提交是否已推送、工作流是否已在排队。若版本已在 `main` 上，且尚未创建同版本 Release，可在 [Actions → release](https://github.com/WenzhuoFAN/claude-studio/actions/workflows/release.yml) 选择 `main` 和 **Run workflow**，填写与桌面 `package.json` 相同的不带 `v` 的版本号及发布说明。无需再次递增版本号。
- **Mac 构建排队**。启动工作流时可选 `mac_intel` 切换到 Intel 构建机，产物仍是 Universal。不要为同一版本并发发起两次正式发布。
- **签名、摘要或安装检查失败**。先定位失败步骤，核对提交、产物及签名身份，修复后重新验证。不要跳过校验，也不要把不同提交的更新清单和安装包混用。
- **只验证单个平台**。单独启动 Windows 工作流可取得测试安装包。单独启动 Mac 工作流时让 `tag` 保持为空，此时只保存工作流产物。填写标签会向指定 Release 上传并覆盖同名文件，在目标不存在时创建草稿。
- **怀疑发布不完整**。先查看 Release 的公开状态和全部资产。已经公开的版本可能已被客户端下载，修正已发布的程序优先使用新版本号。

## 品牌与兼容性

`Starweave Studio` 自 v2.1.0 起用作产品展示名称。维护时请保留以下与旧版安装、权限和更新相关的标识。

| 范围 | 要保留的值 |
| --- | --- |
| GitHub 更新源 | `WenzhuoFAN/claude-studio` 的正式 Releases |
| 内部包名与应用 ID | `claude-studio`、`io.github.claude-studio` |
| Windows | 内部可执行文件 `ClaudeStudio.exe`，对外快捷方式名 `Starweave Studio` |
| macOS | 既有签名身份、应用与辅助程序标识、钥匙串标识。更新会把旧的 `ClaudeStudio.app` 改名为 `Starweave Studio.app`，不在原路径留链接，否则系统权限列表仍显示旧名 |
| 应用数据 | 两个平台都沿用 `Claude 的工作室` 子目录，具体路径见[安装与迁移](installation.md) |

Windows 正式安装包当前未签名，更新依据 `latest.yml` 检查摘要，配置未启用发布者签名验证。macOS 使用项目自己的证书，未通过 Apple Developer ID 签名和公证。Mac 更新器下载 ZIP 后校验 SHA-512、应用标识、版本以及两种架构的签名身份。

macOS 工作流从 GitHub Actions 的仓库密钥 `MAC_CERT_P12` 导入原发布证书和私钥，按需使用 `MAC_CERT_PASSWORD`。签名身份必须匹配 [mac-signing.json](../config/mac-signing.json)。凭据缺失、身份不符或安装包签名错误都会阻止正式发布。维护凭据时保留同一张证书和配套私钥，不要将证书包、私钥或密码写入仓库和构建日志。

有关兼容性，可查阅[品牌测试](../apps/desktop/test/branding.test.mjs)、[数据目录](../apps/desktop/src/main/paths.ts)、[打包配置](../apps/desktop/package.json)和 [Mac 更新器](../apps/desktop/src/main/macupdate.ts)。
