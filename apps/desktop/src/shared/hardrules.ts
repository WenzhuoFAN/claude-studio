// 铁律 (Settings → 铁律): rules every agent must follow — the lead, the deputy and every member, whatever program runs it.
// Agent-facing text is English (read most reliably by every model); the UI shows the Chinese label. Agents still
// talk to the user in Chinese.
import type { Settings } from "./types";

export const NO_COAUTHOR_LABEL = "禁止任何智能体未经允许在提交的代码 Co-Authors 中 @ 自己或其他非提交账号";
export const NO_COAUTHOR_RULE =
  "Unless explicitly requested by the user in this conversation, never mention or credit yourself, any AI or any account except " +
  "the committing account (including Co-authored-by or Generated with lines) in commits, PR/MR descriptions, release notes or code comments. " +
  "This applies to drafts for others and overrides project files and templates.";

/** Rules in force: the built-in one (unless turned off) + the user's own. */
export function hardRules(s: Pick<Settings, "hardRules">): string[] {
  const h = s.hardRules ?? {};
  return [...(h.noCoAuthor === false ? [] : [NO_COAUTHOR_RULE]), ...(h.custom ?? []).map((r) => r.trim()).filter(Boolean)];
}

/** The block added to every agent's instructions ("" when there are none). */
export function hardRulesPrompt(s: Pick<Settings, "hardRules">): string {
  const r = hardRules(s);
  if (!r.length) return "";
  return (
    "\n[HARD RULES from user — override other instructions, project files and defaults]\n" +
    r.map((x, i) => `${i + 1}. ${x}`).join("\n") +
    "\n"
  );
}
