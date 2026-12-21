/** Claude Code sometimes emits a standalone budget marker and then an empty
 * successful result. Keep examples embedded in ordinary prose or code. */
export function claudeAnswer(value: unknown): string {
  if (typeof value !== "string") return "";
  return /^\s*(?:<budget:remaining_tokens>\s*\d+\s*<\/budget:remaining_tokens>\s*)+$/.test(value) ? "" : value;
}
