import type { Permission } from "../../shared/types";
import { IS_MAC } from "./display";

export const PERM_INFO: Record<Permission, { name: string; icon: "shield" | "bolt" | "plan" | "warn"; tip: string }> = {
  whitelist: { icon: "shield", name: "白名单", tip: "只自动运行少数安全命令（npm、node、git status…）；别的命令会在对话里问你「允许一次 / 本项目总是允许」" },
  auto: { icon: "bolt", name: "自动", tip: "Claude Code 的自动模式：普通命令经安全检查后直接运行，明显有风险的仍会被拒绝并问你" },
  plan: { icon: "plan", name: "计划", tip: "只读取和分析、给出计划，不改任何文件（ChatGPT 只读）；确认后再切到别的模式执行" },
  full: { icon: "warn", name: "完全权限", tip: "允许直接运行命令（docker、ssh、launchctl…），ChatGPT 不再有沙箱" + (IS_MAC ? "。屏幕录制和辅助功能仍需在系统中单独授权。" : "") },
};
export const FULL_CONFIRM =
  "切换到「完全权限」？\n\n" +
  "智能体将可以用你这台电脑上的账号直接运行命令，无需逐次确认。它们可以删除或改动任何文件、使用 SSH 密钥、运行 docker / launchctl、推送代码等。ChatGPT 的委派也不再有沙箱，Gemini（Antigravity）也能运行命令。\n\n" +
  "只在你信任这个任务时使用。它只对你选择的对话生效（中途切换从下一条消息开始），随时可以点「完全权限」改回白名单。";
