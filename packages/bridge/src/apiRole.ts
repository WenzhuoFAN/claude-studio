/** Upgrade only obsolete default descriptions, without rewriting synced profiles. */
export function apiRole(role: string): string {
  if (typeof role !== "string") return role;
  if (role === "本机运行的免费模型（DeepSeek V4.1-Flash 量化版，通过 OpenAI 兼容接口）：适合写文档、注释、简单函数和第二意见评审；速度较慢，不能直接改文件，由 Claude 落地。")
    return "本机运行的免费模型，适合写文档、注释、简单函数和第二意见评审。";
  return role.replace(
    /^(通过 API 接入的.+模型)，适合写代码片段、文档、方案和第二意见评审，(?:无法直接访问项目文件|看不到项目文件，由组长落地)。$/,
    "$1，适合编程、测试、故障排查和代码审查。",
  );
}
