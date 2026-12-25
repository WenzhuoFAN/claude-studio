// What differs between the settings on this device and those in the cloud, for the sync conflict notice.
// Names and labels only: the values of API keys and rules never leave this file.
import { isDeepStrictEqual } from "node:util";
import type { AccountConflict } from "../shared/account";
import type { AccountProfile } from "./accountProfile";

const SETTING_LABELS: Record<string, string> = {
  claudeProfile: "Claude 的名称与头像", claudeModel: "Claude 模型", claudeEffort: "Claude 强度",
  codexModel: "Codex 模型", codexEffort: "Codex 强度", smartSplit: "按需拆分", dshCommands: "DeepSeek 运行命令",
  minimizeToTray: "关闭时留在后台", keepAwake: "任务运行时保持唤醒", geminiBackground: "后台读取 Gemini 额度",
  browserHeadless: "浏览器窗口", browserMode: "浏览器", parallelTasks: "同时运行的任务数",
  delegateTimeoutSec: "委派超时", loginWaitSec: "等待登录的时间", strategy: "调度策略", appearance: "外观",
  defaultGroupId: "默认使用的工作组", defaultMemberOrder: "成员顺序", defaultGroup: "内置工作组", hardRules: "协作规则",
};

/** Lists what each side has alone and what both have but differently. */
export function profileDiff(local: AccountProfile, cloud: AccountProfile): AccountConflict {
  const out: AccountConflict = { local: [], cloud: [], both: [] };
  function compare<T>(mine: T[], theirs: T[], id: (v: T) => string, name: (v: T) => string, same: (a: T, b: T) => boolean) {
    const rest = new Map(theirs.map(v => [id(v), v]));
    for (const v of mine) {
      const other = rest.get(id(v));
      rest.delete(id(v));
      if (!other) out.local.push(name(v));
      else if (!same(v, other)) out.both.push(name(v));
    }
    out.cloud.push(...[...rest.values()].map(name));
  }
  compare(local.agents, cloud.agents, a => a.id, a => `智能体「${a.name}」`, (a, b) =>
    isDeepStrictEqual(a, b) && local.avatars[a.id] === cloud.avatars[b.id] &&
    isDeepStrictEqual(local.keys[a.id], cloud.keys[b.id]) && local.builtinKeys[a.id] === cloud.builtinKeys[b.id]);
  compare(local.settings.groupPresets ?? [], cloud.settings.groupPresets ?? [], g => g.id, g => `工作组「${g.name}」`, isDeepStrictEqual);
  for (const key of new Set([...Object.keys(local.settings), ...Object.keys(cloud.settings)])) {
    if (key === "groupPresets") continue;
    const k = key as keyof typeof local.settings;
    if (!isDeepStrictEqual(local.settings[k], cloud.settings[k])) out.both.push(SETTING_LABELS[key] ?? "其他设置");
  }
  out.both = [...new Set(out.both)];
  // An order of agents or a key without its agent
  if (!out.local.length && !out.cloud.length && !out.both.length) out.both.push("智能体的顺序");
  return out;
}
