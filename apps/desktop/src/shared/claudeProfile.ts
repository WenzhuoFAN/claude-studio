import { validAccountAvatar } from "./account.ts";

/** Presentation of the reserved Claude member; its identity and adapter are fixed. */
export interface ClaudeProfile {
  name: string;
  color: string;
  role: string;
  avatar?: string;
}

export const DEFAULT_CLAUDE_PROFILE: ClaudeProfile = {
  name: "Claude",
  color: "#d97757",
  role: "架构设计、复杂实现、疑难排查、代码审查",
};

export function normalizeClaudeProfile(value: unknown): ClaudeProfile | null {
  if (value == null) return null;
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("Claude 资料格式不正确");
  const v = value as Record<string, unknown>;
  const name = typeof v.name === "string" ? v.name.trim() : "";
  if (!name || name.length > 200 || /[\u0000-\u001f\u007f]/.test(name)) throw new Error("智能体名称须为 1 至 200 个字符");
  if (typeof v.color !== "string" || !/^#[0-9a-f]{6}$/i.test(v.color)) throw new Error("智能体颜色格式不正确");
  if (typeof v.role !== "string" || v.role.length > 10_000) throw new Error("角色说明过长或格式不正确");
  if (v.avatar != null && !validAccountAvatar(v.avatar)) throw new Error("头像格式不对或文件过大");
  return { name, color: v.color, role: v.role, ...(typeof v.avatar === "string" ? { avatar: v.avatar } : {}) };
}

export function effectiveClaudeProfile(value?: ClaudeProfile | null): ClaudeProfile {
  try {
    return normalizeClaudeProfile(value) ?? DEFAULT_CLAUDE_PROFILE;
  } catch {
    return DEFAULT_CLAUDE_PROFILE;
  }
}
