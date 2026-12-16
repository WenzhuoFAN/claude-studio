# Claude 的工作室

让 **Claude Code 当组长**，把一个开发任务拆开，分派给 **OpenAI Codex**、**DeepSeek Harness (dsh)** 以及你自己添加的其他智能体去做，然后由 Claude 审查代码、跑测试、返工，最后给出“谁做了什么”的总结。

支持**桌面版**（推荐）和**命令行**。近期改动见[项目变更日志](logs/CHANGELOG.md)和[2026-12-15 项目评审](docs/PROJECT_REVIEW_2026-12-15.md)。

![工作台演示，左侧定位对话，中间编辑消息，右侧跟踪任务](docs/screenshots/main.png)

## 安装（桌面版）

1. 下载或自己构建安装包 `ClaudeStudio-Setup-<版本>.exe`（构建方法见文末「从源码构建」）。
2. 双击安装。安装包是**按用户安装**的，不需要管理员权限；默认装到 `%LOCALAPPDATA%\Programs\ClaudeStudio`，会在开始菜单和桌面创建「Claude 的工作室」快捷方式。
3. 需要这台电脑上已经有（都用各自官方的方式安装并登录）：
   - **Claude Code**（`claude` 命令，已登录）——组长；
   - **Codex 桌面版**（已用 ChatGPT 登录）——应用会自动找到里面的 `codex.exe`；
   - **DeepSeek Harness**（可选）+ 用户环境变量 `DEEPSEEK_API_KEY`。
   找不到时左上角对应的头像会变灰，鼠标悬停能看到原因；也可以用环境变量 `CLAUDE_PATH` / `CODEX_PATH` / `DSH_PATH` 指定位置。
4. 数据（项目、对话记录、看板、智能体配置、设置）保存在 `%APPDATA%\Claude 的工作室\`，卸载时不会删除。开发版和安装版共用这份数据。

### macOS

1. 从 [Releases](https://github.com/WenzhuoFAN/claude-studio/releases) 下载 `ClaudeStudio-<版本>-mac-universal.dmg`（Apple 芯片和 Intel 芯片的 Mac 都能用），打开后把应用（ClaudeStudio）拖进「应用程序」。
2. **第一次打开**：安装包没有 Apple 开发者签名，macOS 会弹出「未打开 "ClaudeStudio"：Apple 无法验证…」。点「完成」（不要点「移到废纸篓」），然后任选一种方式放行（只需要一次）：
   - 打开「系统设置 → 隐私与安全性」，滚到最下面，在「已阻止 "ClaudeStudio"…」旁边点「仍要打开」，输入开机密码，再打开应用并点「打开」；
   - 或者在「终端」运行下面这行，然后正常双击打开：
     ```
     xattr -dr com.apple.quarantine /Applications/ClaudeStudio.app
     ```
   （macOS 15 起，「右键 → 打开」已经不能绕过这个提示。应用在「应用程序」里的文件名是 ClaudeStudio。）
3. 需要的命令行工具和 Windows 一样：**Claude Code**（`claude`，已登录）、**Codex**（`npm i -g @openai/codex` 或 Codex 桌面版，已登录）、可选的 **DeepSeek Harness**（`dsh`）和 **Antigravity CLI**（Gemini，可在应用里一键安装）。应用启动时会读取你的登录 shell（`~/.zshrc` 等）里的环境变量和 PATH，所以 `DEEPSEEK_API_KEY` 写在 `~/.zshrc` 里就行。找不到时可以用 `CLAUDE_PATH` / `CODEX_PATH` / `DSH_PATH` 指定位置。
4. 数据保存在 `~/Library/Application Support/Claude 的工作室/`。
5. 和 Windows 版的区别：
   - 点窗口左上角的红色关闭按钮只是隐藏窗口，应用留在**菜单栏**（右上角的小图标）和 Dock 里，任务继续跑；点菜单栏图标或 Dock 图标打开窗口，**⌘Q** 退出。快捷键里的 Ctrl 换成 ⌘。
   - 正式版在每次更新时复用同一张自建证书，macOS 可以沿用为该签名身份保存的权限。如果系统设置显示 ClaudeStudio 已允许录屏，实际仍被拒绝，并且此前用过临时签名的旧版，请先按 **⌘Q** 完全退出，再在「系统设置 → 隐私与安全性 → 录屏与系统录音」移除旧条目，重新添加「应用程序」里的 ClaudeStudio，开启后再启动。旧条目绑定的签名身份需要重新登记一次。
   - 从 1.3.48 或更早版本更新后，第一次启动可能会询问钥匙串密码，用于迁移已保存的 API Key。1.3.49 起改用系统 `security` 工具保管加密密钥。以你的账号运行的其他程序也能通过该工具访问这项密钥。
   - **更新**。放在「应用程序」并拥有替换权限时，可自动下载并在重启或退出时安装。在安装盘、系统临时位置等无法自动替换的情况下，按提示从 [Releases](https://github.com/WenzhuoFAN/claude-studio/releases/latest) 下载最新的 dmg。详见[自动更新](#自动更新多台电脑)。

开发时也可以不安装，直接从源码启动：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\start-desktop.ps1
```

（第一次运行会自动安装依赖、下载 Electron、编译，全部装在项目目录里。）
选定项目后，工作台按窗口宽度排列项目、对话和分工面板。下文介绍当前源码的界面，截图使用演示数据。

- **左栏**
  - 按 ⌘K 或 Ctrl+K 可直接搜索项目名和对话标题，包括归档对话。按 Esc 清空搜索并恢复原来的折叠状态。搜索只使用标题，不读取对话全文。
  - 底部显示智能体状态。绿点表示在线，黄点表示工作中，灰色表示不可用。悬停查看详情。Claude 头像右下角的红点表示协作服务还没编译。
  - 「＋ 新项目」：起个名字，选一个文件夹（空文件夹也行），或者在某个上级文件夹里「新建文件夹」。
  - 项目可以折叠或展开。点项目名右边的「新对话」按钮新建对话。同一项目下的对话共用工作文件夹。
  - 悬停项目行可以打开文件夹、重命名或从列表移除。**移除项目会保留磁盘上的文件和对话记录。**
  - 对话标题下方显示时间、状态和用量。按 ⌘B 或 Ctrl+B 可以收起或展开左栏。
- **中栏**显示与组长的对话。顶部显示对话标题和项目路径，右上角可以打开目录和查看运行记录。
  - 长对话先显示最近的记录。点「加载更早的消息」向前翻，加载时保留当前阅读位置。看完可点「回到最新」。跟随最新消息时，调整窗口或展开输入框仍能看见最新回复。界面自动收起较早的内容时，磁盘上的记录仍完整保留。
  - Claude 的计划和总结按 Markdown 显示；读文件、跑命令显示成灰色小行。
  - 每次委派是一个带头像的块，运行中实时显示对方在做什么（执行哪条命令、改哪个文件）；展开能看完整的子任务和对方的回复。
  - 任务结束后，可以在输入框里继续对 Claude 说话，会接着原来的上下文。
  - 运行中可以点「■ 停止」，会结束整棵进程树（claude、bridge、codex/dsh）。
- **右栏「分工面板」**把进度、每次委派的详情和任务关系放在一份列表里。
  - **查看进度**。每项任务占一行。点「进行中」「等待」「待合并」「未通过」或「已取消」筛选，再点一次或点「全部」恢复。筛选保留原编号。看到「等待 #2」时，展开该行并点「查看前置任务 #2」，就能定位到正在等待的那次委派。
  - **查看详情**。点任务行展开模型、用量、改动文件、执行过程、验证与审查结果。过程先显示最近 60 条，可继续加载。点「原对话」定位对应消息。对正在执行或排队的委派，点「取消任务」可停止该次委派并阻止依赖它的任务启动。
  - **查看返工**。同一任务关联的返工和重试按提交顺序显示在原任务下面。点「首次提交」或某次返工，查看当次记录。任务行显示累计执行时间，文件总数按路径去重。比如一项任务返工三次，进度里仍算一项，概览里计四次委派。
  - **区分完成与审查通过**。「已完成」表示任务已经完成。「已通过」还要求组长给出明确的通过结论。若三项任务全部完成、其中只有一项获明确通过，两项会显示「已完成」，一项显示「已通过」。批准合并、运行验证和组长审查分开记录。
  - **对话概览**默认显示整个对话的耗时和总用量，展开可看成员分工、任务和委派次数、审查通过数、返工与重试次数。长对话的明细只统计已加载的消息，点面板顶部「加载更早的消息」可补全记录。
  - **项目动态**汇总同项目中正在进行的其他对话、文件占用和等待、留言及优先级判定。点对话标题可直接切换过去。没有动态时隐藏该区域。
  - 默认收起工作组和对话明细。展开顶部工作组可查看全部成员、选择预设和管理项目授权。窗口内容宽度小于 1200 像素时，右栏初始收起。点右上角的分栏按钮，或按 ⌘⇧B 或 Ctrl+Shift+B 打开。窄窗口和宽窗口各自记住显隐状态。

### 并行任务与变更审查

桌面版默认开启「按需拆分复杂任务」。例如，组长可让两个成员分别实现接口和整理现有文档，再安排第三个成员按新接口写测试。第三项等待接口变更获批，已知的验证失败也会阻止它启动。简单需求直接完成，要反复修改同一文件或共享大量上下文的工作尽量一起完成。

在「设置 → 任务调度」取消勾选「按需拆分复杂任务」，点击「保存设置」，所有对话从下一轮起采用新选择。关闭时组长会收到整体完成任务的指示，仍可按你的明确要求分工。

- **调度**。在「设置 → 任务调度」中选择「均衡」「速度优先」或「节省额度」。每轮默认最多 3 位成员并行，可设为 1–8。同一轮内一个成员一次只执行一项。组长提供多个合适候选人时，调度器按策略参考队列、额度、历史耗时、用量和审查结果选人。跨对话的文件占用仍由项目看板协调。
- 用 `submit_tasks` 一次提交 2 至 8 个独立任务。先校验整批参数、工作组权限和依赖编号，再按优先级与并发上限调度。返回编号顺序与输入顺序一致。运行中每个任务单独检查可用性、执行结果和审批状态。
- **依赖**。组长通过 `submit_task` 提交单项，用 `dependsOn` 指定前置任务，`priority` 的取值为 0–10，越大越早开始。用 `wait_any` 或 `wait_all` 等结果。等待约 45 秒或收到新引导时可能返回 `PENDING`，保留原编号继续等待。用 `list_tasks` 查状态，用 `cancel_task` 取消单项。前置任务执行失败、被取消、部分改动被拒绝或已知验证未通过时，尚未开始的依赖任务会被标记为失败。本轮再次委派同一项工作时，用 `retryOf` 填上一次委派的编号，即使换人也能保留完整记录。
- **资料**。组长可用 `set_context`、`get_context` 保存和取回接口约定等资料。共享资料只提供数据，输出格式和验收要求写在任务正文里。评审任务按成员的交付质量验收，准确发现缺陷也算通过。默认仅当前对话可用，键以 `project:` 开头才在同项目的对话间共享。子任务只接收组长通过 `contextKeys` 选中的提交时版本和直接依赖的简短摘要。不要写入密钥。用空字符串删除过期条目。
- **副本**。DeepSeek 和通过 `submit_task` 或 `submit_tasks` 执行的文件编辑任务在临时工作副本中运行，包含本地未提交的内容，跳过符号链接、`.git`、`node_modules`、`dist` 和常见缓存目录，也不额外挂载附件和外部授权路径。上限为 6 万个文件、单文件 32 MiB、总计 1 GiB、每项待审内容 64 MiB。大项目可指定更小的工作目录。工作副本用于分开改动，操作系统层面的限制取决于各工具的沙箱。自定义命令行程序仍需可信。
- **审查**。等待期间可能先收到待审改动。组长用 `read_change` 分页阅读，按审查编号用 `review_changes` 批准或拒绝，可指定文件。批准前逐文件比较原内容，冲突文件保持待审，已写入的文件不会随其他文件的拒绝而回滚。未决提案仅在本轮有效。JSON 和冲突标记预检通过后仍需在原项目构建、测试，组长可用 `record_verification` 按任务编号登记实际结果。预检或实际验证失败后，单独批准文件不会放行依赖任务。修复后重新运行验证并登记通过，才可以提交新的依赖任务。已经失败的任务需重新提交。已开始的任务和已写入的文件不会自动回滚。
- **兼容性**。需要已安装依赖、Git 信息、外部授权路径或续接原会话时，组长仍可用原有同步工具。除 DeepSeek 外，同步编辑直接写入原工作目录，同一调度器内串行执行。停止任务不会撤销已经写入的内容。

### 同一项目的多个对话

同一项目的对话共用一个文件夹，可能同时改到同一个文件。办法是一块**项目看板**（`%APPDATA%\Claude 的工作室\data\boards\<项目>\board.json`，不放进你的项目文件夹；带文件锁）：

- 每个对话的标题、目标、状态、当前进度、占用的文件、留言都记在看板上，应用会根据输出自动更新状态和进度。
- 组长用 `project_status` 查看其他对话，用 `claim_files` 和 `release_files` 占用和释放文件，用 `post_note` 和 `read_notes` 留言。遇到冲突时，`wait_for_files` 等整组文件都可用后一次性占用。超时会报错，本次请求不会占用其中一部分。
- 规则（写在 CLAUDE.md 和系统提示里）：开始先看看板 → 改文件或委派前先占用 → 撞上别的对话时**由组长判断优先级**（紧急程度、依赖、谁先开始、对方进度），选择排队、先做别的部分或留言协商，并把决定和理由写成「优先级判定」留言。
- 每次委派结束后，bridge 会检查改动的文件是否碰到别的对话占用的文件，碰到就在结果里加 🚩 CONFLICT，组长必须处理。
- 对话结束时，应用会自动释放它占用的所有文件。
- 别的对话发来的留言和判定会作为系统消息出现在对话里。

### 登录失效时自动恢复

- 启动时用 `codex login status` / `claude auth status` 检查登录（只看是否已登录，不读取任何 token）。
- 每次委派给 Codex 前，bridge 也会检查；执行中如果报出认证类错误（401、token 过期等），会再检查一次。
- 发现没登录时：
  1. Codex 头像变灰，提示「需要登录」。
  2. 应用自动运行 `codex login`，它会在浏览器里打开登录页；同一时间只会有一个登录进程。
  3. 中栏顶部出现提示条，有「重新打开登录页」和「取消」两个按钮。
  4. 登录过程中明确派给 Codex 的任务可以等待本次登录。自动选择候选成员时会跳过正在登录的成员。已取消、主动退出、未安装或确认额度用尽时不会进入等待。
  5. 登录完成后（每 3 秒检查一次），头像重新亮起，排队的委派自动继续。
- 等待超过 10 分钟或被取消时，委派会带着说明返回，由 Claude 决定改派给 DeepSeek、自己做，还是稍后重试，并告诉你。
- Claude Code 的登录同理：检测到未登录会运行 `claude auth login`。如果对话因为认证失败中断，重新登录后在对话里点「继续」即可。
- 测试时可以设置环境变量 `MAO_SIM_CODEX_LOGGED_OUT=<文件路径>`：这个文件存在期间，应用当作 Codex 未登录处理，也不会打开浏览器。

### 额度与余额（数据来源）

界面只显示 DeepSeek 余额和每个对话的用量。Claude / Codex / Gemini 的 5 小时和每周额度照常读取，但不再显示：组长看到的成员列表里每人标「本周剩余额度：多 / 中 / 少」（剩 60% 以上 / 30–60% / 30% 以下），需要分工时可在能胜任的成员中优先选择剩余额度较多的成员。

| 数据 | 来源 | 说明 |
|---|---|---|
| Claude 周额度 / 5 小时额度 | `claude -p --output-format stream-json` 输出里的 `rate_limit_event`（`seven_day` / `five_hour` 的 utilization 和重置时间） | 只在有对话运行时更新；启动时用最近一次记录。 |
| Codex 周额度 / 5 小时额度 | `codex app-server` 的 `account/rateLimits/read`（secondary = 周，primary = 5 小时） | 启动时、每次 Codex 委派结束后、每 10 分钟刷新。 |
| DeepSeek 余额 | 官方接口 `GET https://api.deepseek.com/user/balance`（用 DEEPSEEK_API_KEY，不写日志） | 启动时和每次 DeepSeek 委派结束后刷新。 |
| 每个对话的用量 | Claude：每轮 `result` 的 usage；Codex / DeepSeek：bridge 返回的 tokens（DeepSeek 运行中也会实时累计） | Claude 和 Codex 是订阅制，所以不显示金额。 |

最近一次读到的值缓存在 `%APPDATA%\Claude 的工作室\data\quota.json`。

### 编辑长文

输入框会随内容自动增高。拖动上沿中间的横条可调整高度，点右上角「展开输入框」可用尽可用空间。手动调整后，点「自动高度」或双击横条恢复。键盘聚焦横条后也可用 ↑ / ↓ 微调、Home / End 缩小或展开、Enter 恢复。各对话在当前窗口分别保留草稿与手动高度，发送成功后回到自动高度。

### 按对话选择模型和强度

1. 打开「设置 → 智能体」，点开要调整的智能体。选好默认模型后，点击下方的强度名称。高亮项是当前选择，悬停可查看实际传入的参数。用键盘时，按 Tab 聚焦档位，再用方向键切换。
2. 点输入框下面的智能体图标，点弹层右上角的「默认」，这位智能体的模型和强度会一起跟随设置。两个下拉框分别显示继承的值。设置中也留空时，由对应命令行工具或接口决定。
3. 也可只改一项，另一项继续跟随设置。只换模型时，如果新型号明确不支持原来的默认强度，本轮由新型号决定强度。图标旁的圆点表示该对话有单独选择。运行中更改会在下一轮使用，不影响当前任务。命令行模板里无法传递的选项会显示「不支持」。

![各智能体默认模型与思考强度](docs/screenshots/model-efforts.png)

看同一行就能判断当前档位离最高档还有几级。不同工具的同名档位没有统一的计算量标准。上图中，ChatGPT 的 `High` 之后还有 `Extra high`、`Max` 和 `Ultra`，DeepSeek 的 `High` 之后只有 `Max`。实际可选项随型号和工具版本而变。

- [Claude Code](https://code.claude.com/docs/en/model-config#adjust-effort-level) 的 `XHigh` 和 [Codex](https://github.com/openai/codex/blob/main/codex-rs/tui/src/chatwidget/model_popups.rs) 的 `Extra high` 都传入 `xhigh`。Codex 读取本机的模型列表。选择默认模型时优先按命令行配置中的型号显示。
- [Gemini（Antigravity CLI）](https://antigravity.google/docs/cli/commands/effort/) 按型号列出可选档位。Orchestrator 等强度不可调的模型显示「固定」。
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/llm/llm-deepseek/README.zh.md) 的 `Off` 表示关闭思考，「默认」表示交给工具决定。旧设置里的 `medium` 在官方通道按 [DeepSeek 的兼容规则](https://api-docs.deepseek.com/guides/thinking_mode/) 以 `High` 执行，自定义通道保留原值。

已有对话保留保存过的非空选择，包括旧版本曾经复制进去的默认值。点一次「默认」即可恢复跟随。新建对话时会记住你在新版新对话输入框中做的选择，旧版混合缓存不再沿用。

### 附件（图片和文件）

- 在输入框里 **Ctrl+V** 粘贴截图或在资源管理器里复制的文件，或者把文件**拖进**输入框，或点左下角 **＋ → 添加文件**。发送前显示为缩略图 / 文件卡片，可以点 × 移除；发出去的消息里也会显示，图片可以点开放大。
- 单张图片最多 20 MiB，其他文件最多 50 MiB，每条消息最多 20 个附件。Claude 可直接接收 PNG、JPEG、GIF 和 WebP 图片，其他文件按路径读取。模型服务还可能限制总请求大小。
- 文件在后台准备，剪贴板内容分块传输。准备期间可继续编辑或切换对话，当前草稿会等附件准备好再允许发送。附件失败会提示原因。点击图片才读取原图，日志回显省略图片编码。
- 附件复制到 `%APPDATA%\Claude 的工作室\attachments\<对话编号>\`（保留原文件名），**不会放进项目文件夹**；这个文件夹通过 `--add-dir` 交给 Claude，续聊时以前的附件也能读。
- 同步委派时可用 `delegate_to_codex` 的 `images` 参数让 Codex 看图片。隔离任务不挂载附件目录，组长需把必要的信息写进任务。

### 添加文件路径（原地交给智能体，不复制）

- 点输入框左下角 **＋** → **添加文件夹路径 / 添加文件路径**（弹出选择框），或 **输入或粘贴路径**（回车添加）。路径**不会被复制**，各位智能体直接在原位置读取，适合项目文件夹以外的资料、大文件夹、另一个仓库。
- 每个路径显示为输入框上方的一个标签「📁 路径 [只读] ×」：点「只读 / 可修改」切换（默认**只读**，改成可修改前会确认），点 × 移除。路径随对话保存，续聊时一直有效。对话进行中更改路径，从下一条消息开始生效。
- 各位智能体怎么拿到权限：
  - **Claude**：用权限规则放行读取（`Read(路径/**)`）；只读路径同时加上 Edit / Write 的禁止规则，改动会被 Claude Code 直接拒绝。Claude 每一轮都会被告知这些路径和读写模式。
  - **Codex**：本来就能读工作区以外的文件；可修改的路径通过 `--add-dir` 加成可写目录，只读路径在它的沙箱里写不进去（只读路径在 %TEMP% 里时，会关掉沙箱对临时目录的默认写权限）。
  - **隔离任务（含 DeepSeek）**不会附加这些路径。需要的资料由组长提取后写进任务。
  - **自定义的命令行智能体**：可以在参数模板里用 `{dirs}`（附加路径所在的文件夹，逗号分隔）传入。
  - **API 智能体**（如本地大肥鱼）：不能直接读文件，由 Claude 把需要的内容写进任务。
- 安全：太宽的路径（磁盘根目录、C:\Windows、Program Files、ProgramData、用户主目录、AppData）添加前会提醒；存放凭据的文件夹（.ssh、.gnupg、.aws、.azure、.kube、.docker、.claude、.codex、.dsh、.gemini、浏览器配置、Windows 凭据等，以及本应用的数据文件夹）会直接拒绝。

### 任务中发消息引导

运行中在输入框旁选择送达方式，按 **Enter** 发送，Shift+Enter 换行。切换对话时草稿和待发送附件各自保留，关闭应用后清空。

- **补充要求**仅在 Claude 带队时可用。Claude 做完当前步骤后收到消息，正在等待的委派可转入后台。来不及送达的消息自动排到下一轮。
- **下一轮执行**会等到这一轮结束再发送，适合追加独立需求。
- **立即改向**会停止当前一轮，用新要求继续。原项目中已写入的改动会保留。
- **■** 停止本轮全部任务。只想停一个成员的某项工作时，在右栏「任务」中点该项的「取消」。

### DeepSeek 执行命令（受 Claude 监管）

DeepSeek 现在可以跑构建 / 测试等命令（设置 → 智能体 → DeepSeek → 命令权限，默认开启）：

- **工作目录**使用临时隔离副本，Windows 上由 dsh 沙箱限制命令的写入范围。副本不包含已安装的依赖，最终构建和测试由组长在原项目执行。
- **逐条监管**：bridge 检查 DeepSeek 报出的每条命令，卡片上实时显示 ✓ 允许 / ❓ 需复查 / ⛔ 拦截。拦截类（改注册表、服务、计划任务、权限、环境变量，关机，格式化，下载后执行，读凭据文件，git push / 发布，递归删除工作目录以外或整个工作目录）会**立刻终止** DeepSeek，这次委派算失败。需复查类（联网下载、安装全局工具、启动外部程序、工作目录以外的路径、改写 git 历史）照常受沙箱限制，记录交给 Claude 审查。
- **Claude 审查**：完整命令清单随委派结果交给 Claude；它审查时必须看这份清单，可疑的会单独提醒你，被拦截的命令不会换个方式再跑。
- dsh headless 没有逐条命令的审批接口，所以「拦截」是发现后立刻结束进程，而不是事前暂停；真正挡住越界写入的是沙箱。
- 如果 Windows 沙箱无法在副本里启动，请检查系统临时目录的可用性。无需修改原项目的文件夹权限。

环境有问题时（例如 bridge 没编译、找不到 Codex、缺少 DeepSeek key），中栏顶部会出现黄色提示，bridge 没编译可以直接点「编译 bridge」。

每次运行的完整记录在 `%APPDATA%\Claude 的工作室\runs\<编号>\`（界面上点「运行记录」可直接打开）：

| 文件 | 内容 |
|---|---|
| `meta.json` | 任务、所属项目、工作目录、选项、状态、各成员 tokens |
| `events.jsonl` | 界面显示用的事件（历史任务就是从这里回放的） |
| `claude.jsonl` | Claude 的原始 stream-json 记录 |
| `*_codex.jsonl` / `*_deepseek.jsonl` | 每次委派一个文件：对方的全部事件和结果 |

### 关闭窗口：缩到托盘

- 点窗口右上角的 **×** 不会退出，而是缩到屏幕右下角的托盘（通知区域），正在运行的任务继续跑。第一次会弹一条通知提醒。
- **单击托盘图标**：打开 / 隐藏窗口。有任务在运行时，托盘图标右下角有一个绿点，鼠标悬停显示「N 个任务进行中」。
- **右键托盘图标**：显示主窗口、新对话、（有新版本已下载时）重启并更新、退出。也可以在窗口里按 **Ctrl+Q** 退出。有任务在运行时退出会先确认（停止的对话之后可以接着继续）。
- 窗口隐藏或不在前台时，任务完成、失败、某个智能体需要登录，都会弹出 Windows 通知；点通知直接打开对应的对话。
- 应用已经在托盘里时，再双击桌面快捷方式会打开已有的窗口，不会再开一个。
- 不想要这个行为：设置 → 外观与窗口 → 取消「关闭窗口时最小化到托盘」，× 就会直接退出。

### 头像

角色图片在 `apps/desktop/src/renderer/src/assets/avatars/`（`full/` 里是全身原图）：Claude = 橙发戴橙色花饰的女孩，Codex = 白发龙娘，DeepSeek = 蓝发鲸鱼女仆，Gemini = 蓝紫发带星星的猫娘，本地大肥鱼 = Q 版鲸鱼女仆（`dafeiyu.png`）。替换同名文件后重新编译即可。Gemini 使用内置头像。「使用本地大肥鱼模板」会自动带上对应的头像。展开卡片，点击「编辑资料」或「编辑资料与接入」即可更换和裁剪头像。

## 工作原理

```
你 ──任务──> 桌面版 / scripts/run-task.ps1
               │  claude -p（组长：规划 / 审查 / 测试 / 总结）
               │      │ MCP（stdio）
               ▼      ▼
         packages/bridge  ── delegate_to_codex ──>  codex exec --json -s <模式> -C <目录> -
                          └─ delegate_to_deepseek ─> dsh --profile headless --json --permission-mode workspace-write --approval-policy never -
```

- **bridge** 是一个本地 MCP 服务器，给 Claude 提供两个工具：
  - `delegate_to_codex { task, cwd, mode: "read-only" | "workspace-write", allowNetwork?, model?, reasoningEffort?, timeoutSec? }`（`allowNetwork: true` 让 Codex 沙箱能联网装依赖；model / reasoningEffort 不传时用环境变量 `MAO_CODEX_MODEL` / `MAO_CODEX_EFFORT`，再不行就用 Codex 自己的设置）
  - `delegate_to_deepseek { task, cwd, timeoutSec? }`（只能改 cwd 里的文件）
  - 返回：最终回答、改动了哪些文件（新增/修改/删除）、耗时、token 用量、错误信息、日志路径。
  - 任务通过 stdin 传入；超时会连同子进程一起杀掉（默认 900 秒）。
- **分工规则**写在 [CLAUDE.md](CLAUDE.md)：
  - Claude：规划、拆分、委派、**必须审查每个结果（读改动、跑测试）**、修正或打回、写总结；
  - Codex：边界清晰的实现和重构；
  - DeepSeek：更便宜的活——样板代码、测试、文档、第二意见评审。

## 前提

| 工具 | 说明 |
|---|---|
| Node.js 22+ | 已有 |
| Claude Code (`claude`) | 已登录，在 PATH 上 |
| Codex 桌面版 | 已用 ChatGPT 登录；bridge 会自动通过 `Get-AppxPackage OpenAI.Codex` 找到里面的 `codex.exe`，**不需要**加到 PATH |
| DeepSeek Harness | 已安装；自动找 `%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd` |
| `DEEPSEEK_API_KEY` | 用户环境变量。若当前终端没有，bridge 会在调用时从注册表 `HKCU\Environment` 读取（不会写进日志） |

如果自动查找失败，可以设置环境变量 `CODEX_PATH` / `DSH_PATH` 指向可执行文件。

## 安装（只需一次）

```powershell
cd <仓库目录>\packages\bridge
npm install
npm run build
npm run selftest   # 可选：分别让 Codex 和 DeepSeek 建一个小文件，确认两边都通
```

## 命令行用法

```powershell
cd <仓库目录>
.\scripts\run-task.ps1 "用 TypeScript 写一个命令行待办事项工具，支持 add/list/done，并配上单元测试"
```

不指定 `-Workdir` 时，默认在 `sandbox\demo` 里干活。对自己的项目：

```powershell
.\scripts\run-task.ps1 "给 utils 模块补单元测试" -Workdir D:\code\myproj
```

可选参数：

| 参数 | 作用 |
|---|---|
| `-Workdir <路径>` | 工作目录（不存在会创建） |
| `-Model <名字>` | 指定 Claude 模型，如 `opus` / `sonnet` |
| `-MaxBudgetUsd <数字>` | Claude 这一侧的花费上限（美元） |
| `-DelegateTimeoutSec <秒>` | 每次委派的默认超时，默认 900 |

如果 PowerShell 提示禁止运行脚本，用：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\run-task.ps1 "你的任务"
```

运行时终端会实时显示：Claude 的计划和说明、每次委派（黄色 `-> Codex / DeepSeek`）、委派结果（绿色 `<- agent: ... status ... duration ...`）、Claude 自己的读文件/跑命令。

## 命令行日志

都在 `logs\`（已加入 .gitignore；桌面版的记录在 `logs\runs\`，见上文）：

| 文件 | 内容 |
|---|---|
| `<时间>_codex.jsonl` / `<时间>_deepseek.jsonl` | 每次委派一个文件：调用参数、对方的全部事件、stderr、最终结果（改动文件、耗时、token） |
| `<时间>_claude.jsonl` | Claude 组长的完整 stream-json 记录 |
| `<时间>_claude-summary.md` | 最终总结（含 Claude 侧耗时和费用） |
| `mcp.runtime.json` | 脚本自动生成的 MCP 配置 |

## 安全边界

- Claude 以 `dontAsk` 模式运行：只允许 bridge 工具、读写文件，以及 `npm / npx / node / git status / git diff` 等构建测试命令；其他命令一律被拒绝。白名单在 `config\claude-allowed-tools.json`，桌面版和命令行共用。
- 桌面版窗口开启了上下文隔离和沙箱，页面不能直接访问 Node；外部链接一律用系统浏览器打开。
- Codex 用 `-s read-only` 或 `-s workspace-write` 沙箱，只能写 cwd。
- DeepSeek 用 `workspace-write` 权限预设，工作区是临时副本；它跑的每条命令都经过 bridge 的监管策略（`packages/bridge/src/cmdpolicy.ts`），危险命令会让它当场被终止。
- 不做全局安装，不改 PATH，不读密钥文件；API key 只在启动 dsh 时放进它的环境变量，日志里会被替换成 `***`。

## 目录结构

```
claude-studio/
├─ logs/CHANGELOG.md      项目变更日志
├─ CLAUDE.md              分工规则（给组长 Claude 看）
├─ .mcp.json              在本目录直接运行 claude 时注册 bridge
├─ packages/bridge/       MCP bridge（TypeScript）
│  └─ src/  index.ts（MCP 服务器）agents.ts（Codex/dsh 调用与解析）registry.ts（自定义智能体）
│           tasks.ts（调度与依赖）coordination.ts（共享资料与统计）review.ts（隔离编辑与审查）
│           runner.ts（进程/超时/日志）collab.ts + board.ts（同项目协作）auth.ts（登录恢复）
│           locate.ts（定位可执行文件和 key）snapshot.ts（统计改动文件）selftest.ts
├─ apps/desktop/          桌面版「Claude 的工作室」（Electron + React，electron-vite）
│  ├─ src/  main/（运行 claude、解析流、跟踪各智能体进度、存记录、智能体注册表、设置）
│  │        preload/（给页面的安全接口）renderer/（界面、设置页）shared/（类型）
│  └─ build/icon.ico      应用图标
├─ config/claude-allowed-tools.json   Claude 可用工具白名单
├─ scripts/
│  ├─ start-desktop.ps1   启动桌面版
│  └─ run-task.ps1        命令行运行
├─ docs/screenshots/      界面截图
└─ dist/                  安装包输出（npm run dist，不进 git）

运行时数据不在仓库里，在 %APPDATA%\Claude 的工作室\（项目、看板、智能体、设置、对话记录）。
```

## 已知限制

- **DeepSeek 的沙箱不允许带 IPC 的子进程**（`fork`）：`node --test` 默认会报 `spawn EPERM`，要用 `node --test --experimental-test-isolation=none`（已写进给它的提示）；jest / vitest 这类开 worker 的测试框架在它那里可能跑不了，这时由 Claude 来跑测试。
- Codex 工作区编辑任务默认允许联网，组长可以传 `allowNetwork: false` 关闭。
- **任务中引导要等 Claude 做完当前这一步**：Claude 正在长时间思考或执行一条命令时，引导消息要等这一步结束才送到（委派除外：委派会转到后台，引导马上送到）。急的话用「立即改向」。
- Claude Code 等待一次委派的上限由 `MCP_TOOL_TIMEOUT` 控制，脚本已设为“委派超时 + 2 分钟”。
- 普通改动报告会跳过依赖和常见输出目录，根据文件元数据复用未变化文件的摘要。隔离编辑单独计算完整基线，首次处理大项目会更慢。
- dsh 会自动读取上级目录的 CLAUDE.md；bridge 在每个任务前加了“你是执行者、不要再委派”的说明，CLAUDE.md 顶部也写了这句。

## 设置与添加智能体

点左下角的「设置」，从左边的七个分类进入相应页面。按 Esc 返回工作台。

![设置页](docs/screenshots/settings.png)

- **智能体**中每个智能体只有一张卡片。收起时显示名称、角色、默认模型和当前状态。点开卡片即可安装、登录、管理 Key、选择模型和强度。更改默认模型或强度会立即保存，使用「默认」的对话从下一轮生效。
  - Claude Code 是固定组长。ChatGPT、DeepSeek 和 Gemini 为内置成员，可以编辑资料或停用。自定义智能体还可以测试连接、编辑接入方式或删除。删除前会要求确认。
  - Claude Code、ChatGPT 和 DeepSeek 的「程序路径」可以自动检测、浏览和测试。DeepSeek 卡片可以刷新余额和设置命令权限。Gemini 卡片可以设置是否在后台读取用量，Windows 默认关闭。
  - 浏览器在列表下方的「通用工具」中。应用的工具文件夹和诊断信息入口也在这里。
  - 模型可选「默认（由该智能体决定）」、列表里的型号或「自定义…」手动输入。DeepSeek 可选 `deepseek-flash` 和 `deepseek-v4-pro`。Gemini 读取 Antigravity CLI 的型号列表。OpenAI 兼容接口需要指定模型。
  - 思考强度按[各智能体的档位](#按对话选择模型和强度)显示。OpenAI 兼容接口优先采用 `/models` 声明的档位，按原值发送 `reasoning_effort`。接口未声明时显示通用参数，实际支持情况取决于接口。自定义命令行智能体需要在参数模板里写 `{effort}` 才能调整强度。
  - 命令行智能体的模型通过参数模板里的 `{model}` 传入；留空时连同前面的 `-m` 一起省略。旧版本里写死在参数里的模型（例如 Gemini 的 `-m gemini-3-flash-preview`）会自动变成这里的默认模型。
  - 点击[输入框下方的智能体图标](#按对话选择模型和强度)可单独选择模型、强度或恢复「默认」。
- **工作组**管理组长、副组长、成员和预设顺序。对话右侧的「管理预设」可以直接打开这一页。
- **任务调度**可以调整协作策略、并行上限、任务拆分、单次委派超时和等待登录时间。按「保存设置」应用修改。切换分类时会保留尚未保存的调度选项，离开设置前请保存。
- **外观与窗口**可以预览液态玻璃和经典两种外观，设置任务运行时保持唤醒、关闭窗口时隐藏到菜单栏或托盘。
- **协作规则**可以配置所有智能体都要遵守的固定规则。
- **数据与日志**：各个目录的位置，点「打开」直接在资源管理器里打开。
- **关于与更新**显示当前版本、待安装版本及上次检查时间。下载好一个版本后仍然可以再次检查。

### 添加一个智能体（不用改代码）

![添加智能体](docs/screenshots/add-agent.png)

在「设置 → 智能体」点击右上角「添加智能体」。

1. 使用 **OpenAI 兼容接口**时，从国内、海外或本机服务商中选一个。应用会填写接口地址和推荐模型。粘贴 Key 后会自动检测可用模型，也可以点「检测模型」。无需密钥的本机服务可留空。选「自定义」时填入 Base URL，省略末尾的 `/chat/completions`。接口未提供模型列表时可以手动输入模型名。
   - Key 由系统加密保存。切换服务商时会清空刚输入的 Key。修改已有智能体的接口地址时，请填写新的 Key，或明确勾选删除原 Key。
   - API 智能体只能返回文字和代码，不能直接查看或修改项目文件、运行命令。结果由组长应用和验证。
2. 使用 **命令行程序**时，填写可执行文件路径和参数模板，可用 `{task}`、`{cwd}`、`{model}`、`{effort}`。选择标准输入或参数传入任务、纯文本或 JSONL 输出。JSONL 需要填写回答字段，例如 `item.text`。按需要设置文件和命令权限、健康检查命令和登录命令。
3. 调整名称、头像和颜色，在「角色说明」中写明擅长的任务和限制。组长会参考这段说明分工。
4. 点「测试连接」发送一条简短请求。保存后自动展开新卡片，可继续调整模型和强度。启用后，组长可以在新对话中向它委派任务。

示例：本机的「本地大肥鱼」（llama.cpp 提供的 OpenAI 兼容接口）
- 接入方式：OpenAI 兼容接口
- Base URL：`http://127.0.0.1:18141/v1`
- 模型名：`deepseek-v4.1-flash`
- API Key：留空

### 工作组

在「设置 → 工作组」统一管理所有项目共用的工作组。展开分工面板顶部的工作组，可为当前对话**选择预设**，或点「管理预设」进入设置。

- 职位只有三种：**组长**（规划、分工、审查）、**副组长**（可选；组长接到不简单的任务时，分工前先用 `consult_deputy` 和它简短讨论一次，再由组长拍板，展开任务后显示「组长与副组长讨论」）、**组员**（其他所有人，组长按各自擅长和在线状态分工）。
- **默认**：Claude 组长，Gemini 副组长，其他成员都是组员。
- **DeepSeek 的改动要审查**。它在临时副本中编辑文件。只有组长或副组长能审查，组长可以用 `consult_deputy` 请副组长一起看 diff。只有获批的文件才写入项目。拒绝提案时直接丢弃副本里的改动。详见[并行任务与变更审查](#并行任务与变更审查)。
- **＋ 新建预设**：起个名字，选组长（Claude、Codex 或 Gemini / Antigravity）和副组长（Claude、ChatGPT 或 Gemini，可不设），勾选组员（组长不是 Claude 时，Claude 也可以当组员）。预设可以编辑、删除、上下排序（先后就是组长额度用完时的切换顺序）；内置的「默认」只能调整成员的显示顺序。旧版本里按项目保存的工作组会在升级时自动搬进预设（完全相同的合并成一个）。
- 新对话默认用你上次选的预设（也可以在设置里「设为默认」）；已经开始的对话也可以中途切换（从下一轮开始生效）。新组长会收到之前的工作记录，先检查再继续。
- Codex / Gemini 当组长时拿到和 Claude 一样的工具（委派给组员、项目看板、文件占用、留言），遵守同样的权限模式；委派只能交给本组成员（在工具层面强制）。对话里组长的发言会标出名字和头像。

### 组长额度用完时自动换工作组

任务做到一半，组长报告额度用完（5 小时 / 每周额度、余额不足等）时，这个对话自动换到「设置 → 工作组」列表里的下一个工作组，由它的组长接着做：

- 新组长会收到你这次的原始要求（含附件）、前任的工作记录和这一轮改动过的文件，先检查现状再继续。对话里会有一行说明换到了哪个工作组，右侧「工作组」同步更新；想换回来在那里选。
- 组长同样没额度、未登录或没安装的工作组会跳过；同一个任务里每个工作组只试一次，不会来回切换。都不可用时停下来，并告诉你最早什么时候恢复。
- 只有额度问题会触发。登录失效、崩溃等其他错误照常停下并显示原因；你手动停止也不会触发。
- 组员额度用完或失败时，结果交回组长，由组长决定改派给谁。

### 对话标题

应用根据第一条消息生成短标题。单行且不超过 16 个字符时直接用原文。其余情况只在当前工作组内选择标题模型，优先使用可用的 DeepSeek flash，其次是组内的 Claude Haiku。需要模型时只发送消息开头约 1500 字。两者都不在组内时直接在本地截取，只有 Codex 或 Gemini 的工作组也不会额外调用 Claude。你自己改过的名字不会被覆盖；右键对话可以「重新生成标题」。更新后，仍是默认标题的旧对话会在启动后逐个补上（每次启动最多 40 个）。

### 归档对话

左侧每个项目里的对话按最近活动从新到旧排列；对话里每条消息下面显示时间，鼠标停上去看完整日期。

鼠标移到左侧的对话上点归档图标（或右键 →「归档」），它就收进项目底部的「已归档（N）」，记录全部保留。展开后可以照常查看，点「取消归档」放回列表；直接在已归档的对话里发消息也会自动放回。正在运行的对话要先停止才能归档。

### 任务中断后继续

- 运行中可以点「■」停止，或「立即改向」按新消息继续；对话上下文都会保留（Claude 的会话用 `--resume` 接上）。
- 应用被关闭、崩溃或电脑重启时还在跑的对话会标成「⏸ 已中断」（左侧列表里高亮，带「继续」按钮；对话底部有「继续上次的任务」）。点了以后 Claude 会收到一条断点信息：进行到的步骤、被打断的委派、这一轮开始后改动过的文件，先检查现状再从断点继续。
- 中断的隔离编辑需在新副本中重新委派。直接在原目录工作的 Codex 委派可接着原线程继续（`codex exec resume`），Gemini（Antigravity）接着原来的会话；原会话没了就自动重新开始。
- 有任务在跑时阻止电脑自动睡眠（设置 → 外观与窗口 →「运行任务时不让电脑自动睡眠」，默认开；合上笔记本盖子仍会睡眠）。

### 权限：白名单 / 自动 / 计划 / 完全权限

输入框下面的「权限」按钮（新对话用项目的默认权限，在新对话里选的会成为这个项目的默认；已经开始的对话单独设置，中途切换从下一条消息开始生效）：

- **白名单**（默认）：只自动运行少数安全命令（npm、npx、node、git status / diff 等）。别的命令被拒绝时，对话里那条命令下面会出现「允许一次 / 本项目总是允许 / 拒绝」：选允许后对话自动继续（正在运行时会打断当前这一步、带着新权限重新开始）。「本项目总是允许」的规则（例如 `Bash(docker:*)`）保存在项目里。展开分工面板顶部的工作组，打开「本项目总是允许的命令」，点 × 取消相应授权。
- **自动**：Claude Code 的 auto 模式，普通命令经安全检查后直接运行，明显有风险的仍会被拒绝并询问。
- **计划**只允许读取和分析。委派工具会强制只读，并拒绝 DeepSeek 和无法确认只读能力的自定义命令行成员。
- **⚠ 完全权限**：和 Claude 桌面版的最高权限一样（Claude Code 的 `bypassPermissions`）：任何命令都直接执行，Codex 的同步编辑任务不再有沙箱（`danger-full-access`），Gemini（Antigravity）也能运行命令。用的是你自己的账号，可以删改任何文件、使用 SSH 密钥，所以选择时会先确认；开启时输入区的权限按钮会显示「⚠ 完全权限」。隔离编辑保留受限配置。DeepSeek 在可用模式下仍受命令监管。附加为「只读」的路径在任何模式下都禁止 Claude 修改。

### 浏览器

Claude 当组长时可以操作网页（默认开启，「计划」权限下不可用；ChatGPT / Gemini 当组长时没有浏览器工具）：打开、点击、输入、填表、读页面内容、截图（[Playwright MCP](https://github.com/microsoft/playwright-mcp)，固定版本 `@playwright/mcp@0.0.86`）。

「浏览器」卡片上有两种方式：

- **我的 Chrome（推荐）**：用 Claude Code 的 Claude in Chrome（`claude --chrome`），组长 Claude 直接在你已经打开的 Chrome 里操作——先查看你现有的标签页，用你准备好的窗口和登录状态，不另开新窗口。需要在 Chrome 里装好 Claude 扩展并登录同一个 Claude 账号；卡片上的「检测连接」会告诉你连上了几个 Chrome。电脑上已经设置过 Claude in Chrome 时默认选这个。
- **独立浏览器**：应用自己的 Chromium，步骤如下。

1. 设置 → 智能体 → 通用工具 → 浏览器 → 独立浏览器 →「一键安装」：用应用自己的 Node.js 安装 Playwright MCP，并把 Playwright 的 Chromium 下载到应用的工具文件夹（`tools/ms-playwright`），不需要管理员权限。
2. 用的是应用自己的独立浏览器配置（数据文件夹里的 `browser-profile`），不碰你自己的 Chrome；需要登录的网站在它打开的窗口里自己登录一次，以后的对话会保留登录状态。默认显示浏览器窗口，可以在卡片上改成「后台运行」。
3. 浏览器操作会显示在对话的工具行里（🌐 打开网页 / 点击 / 输入…），可展开工具记录查看详情。Claude 被要求：不替你输入密码，付款、下单、发布、删除、发消息之前先问你。

### 用本软件开发本软件（自我迭代）

把这个仓库的本地副本（例如 `~/Documents/Claude/claude-studio`）作为项目打开，就可以让组长和组员修改「Claude 的工作室」自己。应用会认出这是它自己的源码：智能体可以改代码、构建、测试、用临时数据目录启动开发版验证，但**不能**在对话里运行 `scripts/release.sh`、`git push`、`git tag`、`gh release`（工具层面拒绝），也不会重启或更新正在运行的应用。改好后由你自己发布。

### 规则

设置 →「协作规则」：所有智能体（组长、副组长、组员，不管是 Claude、ChatGPT、Gemini、DeepSeek 还是自己添加的）都必须遵守，优先于其他说明。发给智能体的是英文（各家模型读得最稳），它们对你说话仍然用中文。

- **内置一条（默认开）**：禁止任何智能体未经允许在提交的代码 Co-Authors 中 @ 自己或其他非提交账号。除了写进提示词，还在技术上拦住：
  - Claude 组长启动时用 `--settings` 关掉 Claude Code 自带的 Co-Authored-By 和 PR 里的 “Generated with” 署名；
  - 应用启动的智能体进程（组长和组员）里的 git 会通过环境变量 `GIT_CONFIG_COUNT` 把 `core.hooksPath` 指向应用自己的钩子文件夹（`<应用数据>/data/git-hooks`）。每个钩子先运行仓库自己的钩子（仓库的 `core.hooksPath`，例如 husky，或 `.git/hooks`），`prepare-commit-msg` 和 `commit-msg` 再删掉 AI 署名行（指向 Claude / Anthropic、ChatGPT / OpenAI / Codex、Gemini / Antigravity、DeepSeek、Copilot 等的 Co-authored-by，以及 “Generated with …”）。`--no-verify` 也拦得住（`prepare-commit-msg` 不受它影响）。提交者本人邮箱的 Co-authored-by 会保留，其他真人署名由提示词里的规则管。
  - 不改任何仓库、全局或系统的 git 配置；你自己在终端里提交不受影响。确实需要 AI 署名时，在对话里明确说，并临时关掉这一条。
- **自己加的规则**：可以添加、编辑、删除，原样发给每个智能体（中文英文都行）。

### Gemini（内置，Antigravity）

Gemini 和 ChatGPT、DeepSeek 一样是**内置智能体**：不能删除，接入方式固定，只能改名称、头像、颜色、说明和启用状态。它只走 Google 订阅（Google AI Pro / Ultra）上的 **Antigravity CLI**（`agy`），不再支持 API Key（Gemini CLI）方式；旧版本里存的 Gemini API Key 会在升级后自动删除（不读取、不显示），之前自己添加的 Gemini 会并入内置的那个，头像、名字、颜色、启用状态和工作组里的职位都保留。

- **安装**：设置 → 智能体 → **Gemini** 卡片上点「一键安装」：应用按官方安装脚本的方式从 Google 的发布服务器下载、做 SHA-512 校验，装进应用自己的工具文件夹（`<应用数据>/tools/agy/`），不改 PATH，不需要管理员权限，之后它会自己更新。应用优先用自己的这份；没有时再用 Google 安装脚本装的 `~/.local/bin/agy`（Windows：`%LOCALAPPDATA%\agy\bin\agy.exe`）或 PATH 里的 `agy`。已经有自己装的 agy 时，卡片上有「装到应用里」。
- **登录**：点「登录」会打开一个终端窗口，回车选 Google OAuth → 浏览器里登录 → 把网页给的授权码粘贴回终端。登录状态用 `agy models` 判断，应用不读任何令牌文件。
- 委派时运行 `agy --output-format stream-json --input-format stream-json --mode auto --model {model} --effort {effort} -p=`，任务以一条 stream-json 消息从 stdin 传入；能改文件、运行命令（计划模式和组长·副组长讨论时用 `--mode plan`，只读）。
- Gemini 卡片的「默认模型」列出 `agy models` 返回的、这个账号能用的模型；留空用 agy 自己的默认。
- **额度**：用 `agy usage --json` 读取（Gemini 模型共用的 5 小时额度和每周额度），供组长分派任务时参考。启动时、每 10 分钟、每次 Gemini 委派结束后和登录后都会重新读取。只信 15 分钟内的读数：用尽时 Gemini 暂时不接活，到重置时间后恢复。

## 自动更新（多台电脑）

Windows 和 macOS 安装版会在启动时和之后每 4 小时检查 [GitHub Releases](https://github.com/WenzhuoFAN/claude-studio/releases/latest)。开发版不自动更新。

- 在窗口上方的提示或「设置 → 关于与更新」点「检查更新」。即使已有待安装版本，仍会查询更新源。若有更新的版本，会直接下载最新的完整版本，不必逐个安装。版本相同或更新源暂时返回旧版本时，会保留已经下载好的较新安装包。
- 检查期间不能重启安装。若检查更新源失败，原本已就绪的版本仍可安装。若下载新包失败，Mac 会保留上个已验证的应用，Windows 会提示重试，避免安装可能已经失效的旧缓存。
- 确认当前任务可以停止后，点「立即重启」安装。点「稍后」后可从菜单栏或托盘重启更新，也可以正常退出让新版自动安装。仅把窗口隐藏到菜单栏或托盘不会退出。
- **旧版只显示中间版本时**，可以从[最新正式版](https://github.com/WenzhuoFAN/claude-studio/releases/latest)下载完整安装包。完全退出工作室，等已经开始的更新结束。Windows 运行新的 Setup.exe，Mac 打开新的 dmg 并拖到「应用程序」替换原有应用。无需先卸载或清空数据。v1.3.50 至 v1.3.52 在中间版本已下载时不会再次请求更新源，新的检查逻辑从 v1.3.53 起生效。
- 更新只替换应用程序。每台电脑独立保留项目、对话和设置。Windows 数据目录为 `%APPDATA%\Claude 的工作室`，Mac 为 `~/Library/Application Support/Claude 的工作室`。
- Windows 使用安装包和 `latest.yml` 校验文件摘要，当前配置没有启用发布者签名验证。Mac 用 `latest-mac.yml` 校验 ZIP 的 SHA-512，解压后核对应用标识、版本及 Intel 和 Apple 芯片版本的签名身份。身份不符时停止自动安装。
- 1.1.0 之前的版本需从 Releases 手动安装一次。
- 发布新版本（维护者）：Windows 上 `.\scripts\release.ps1 patch`，Mac / Linux 上 `scripts/release.sh patch`（也可以是 `minor` / `1.2.0`，第二个参数是发布说明）。脚本只改版本号、提交并推送到 main，然后启动 GitHub Actions 的 `release` 工作流（`.github/workflows/release.yml`）：Windows 机器打 NSIS 安装包（`windows.yml`，检查 `latest.yml` 的版本和 sha512，做启动冒烟测试），macOS 机器打 universal `.dmg` / `.zip`（`mac.yml`，冒烟测试 + 自更新测试），两边都通过后才建 Release `v<版本>`，一起上传安装包、`latest.yml`、`latest-mac.yml`、`.blockmap`、`.dmg`、`.zip`（约 15–25 分钟）。所以在哪台电脑上发布都一样。GitHub 登录由 `gh` 自己处理，脚本不读取也不保存 token。
- macOS 发布工作流从 `MAC_CERT_P12` 导入已有证书和私钥，按 `config/mac-signing.json` 校验身份，再检查 DMG 与自动更新 ZIP 中应用的两种架构。凭据缺失、证书更换或产物签错时，工作流会停止发布。维护 `MAC_CERT_P12` 时请保留原证书及私钥。

## 从源码构建

需要 Node.js 22+ 和 Git（只在项目目录里安装依赖，不做全局安装）：

```powershell
git clone <本仓库地址> claude-studio
cd claude-studio
cd packages\bridge; npm install; npm run build; cd ..\..
cd apps\desktop; npm install
npm run dist        # 生成 dist\ClaudeStudio-Setup-<版本>.exe
```

- `npm run dev`（在 `apps\desktop` 里）：开发模式，带热更新。
- 安装包按用户安装，不需要管理员权限。bridge 会被打包进安装目录的 `resources\bridge`，用应用自带的运行时启动，安装版不需要另外装 Node.js。

### 本地回归检查

安装两个子项目的依赖后，在仓库根目录使用支持直接加载 TypeScript 的 Node.js 版本（本次验证使用 Node.js 22.24 和 26.13）。测试在临时目录中使用模拟组员，不需要模型账号或 API 额度。最后一项需要可用的桌面环境。

```sh
npm --prefix packages/bridge test
npm --prefix apps/desktop run typecheck
npm --prefix apps/desktop test
npm --prefix apps/desktop run test:renderer
```

在 macOS 上，另可运行完整桌面工作流测试。它启动真实的 Electron 应用和 MCP 服务，在临时项目中模拟 Claude 和 Codex，核对模型参数、留言、隔离修改、审批、依赖、用量和退出顺序。另用 2 万条消息和真实 PNG 验证分页、粘贴和原图加载。运行期间会短暂显示测试窗口。

```sh
npm --prefix apps/desktop run test:workflow
```

需要比较性能时，运行以下命令。它会构建生产界面，测量任务归组与用量统计、续聊启动、长文输入、10 万条事件的历史读取、首屏布局、大文件归档和图片发送峰值内存。请在同一台机器上比较多轮结果。测量方法与四个真实模型的协作对照见[性能和多智能体验证](docs/PERFORMANCE_1.3.52.md)。该命令只运行离线测试。

```sh
npm --prefix apps/desktop run bench
```
