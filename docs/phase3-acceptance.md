# Phase 3 自主管理验收

适用于 Starweave Studio v2.6.2。操作入口见[工作组、调度与变更审查](collaboration.md)。升级时沿用现有控制中心、项目负责人和发布模式。

## 验收场景

| 场景 | 预期行为 | 自动化覆盖 |
| --- | --- | --- |
| 首次使用和升级 | 新对话显式选组，常用组可设为默认。旧版自定义默认组只迁移一次。删组后保留对话和草稿，重新选择后继续。 | `groups`、`user-groups`、`phase3-workflow` |
| 额度耗尽 | 普通对话按预设顺序交接。已指定的负责人保持不变。有可信恢复时间才安排一次续做。重启后仍检查登录环境、项目、文件摘要和占用，取消后不执行。 | `quota-resume`、`phase3-workflow` |
| 验证失败 | 已批准并写回的任务在有效验证快照失败后可返工。修复仍需审查和复验。拒绝、过期快照和缺失授权均不能放宽权限。同错连续两次或到达上限后挂起。处理挂起项不影响其他待审批请求。 | `auto-rework`、`rework-handoff`、`autonomy-actions` |
| 停滞和待办 | 对输出、工具、推理和编译分别判断静默期，再探测后提示。恢复后清除。按项目和根因合并近期提醒，保留受阻计数和跳转。 | `stall`、`autonomy-actions` |
| 效率与预算 | 在控制中心按类型、项目、时间筛选。返工归入首派任务，未知结果不进入首次通过率。项目预算只提醒，上报不全时显示已知下限。 | `efficiency`、`efficiency-report`、`phase3-workflow` |
| 项目统筹 | 识别独立工作树，续做期间避免重复派工。接管、延期、变更负责人时旧授权失效。模块重新开始或挂起后需要重新验收。排队续做期间延后本机更新。 | `coordination`、`coordination-runtime`、`quota-resume` |

## 复现方式

在安装了项目依赖的仓库根目录执行以下检查。桌面流程测试在 macOS 上使用临时用户目录、模拟 CLI 和测试数据，不需要向模型服务发送请求。

```sh
npm --prefix apps/accounts test
npm --prefix packages/bridge test
npm --prefix apps/desktop run typecheck
npm --prefix apps/desktop test
npm --prefix apps/desktop run test:phase3
npm --prefix apps/desktop run test:workflow
npm --prefix apps/desktop run test:actions
npm --prefix apps/desktop run test:accounts
npm --prefix apps/desktop run test:renderer
```

这些检查覆盖桌面进程重启和单次续做。真实服务商的额度恢复时间、实际发布和安装包升级需要另行核验。
