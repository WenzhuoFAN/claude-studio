/** Some CLI builds surface internal control blocks as ordinary answer text.
 * Only strip complete, known prefixes. Leave examples in prose/code intact. */
export function claudeAnswer(value: unknown, request?: string): string {
  if (typeof value !== "string") return "";
  const control =
    /^\s*(?:<(budget:remaining_tokens|reasoning_effort)>\s*\d+\s*<\/\1>|<(dualthought|depth_reasoning)>[\s\S]*?<\/\2>|<During this interaction, the user's messages[^<>\r\n]{0,512}>)\s*/;
  let text = value;
  while (control.test(text)) text = text.replace(control, "");
  // These tags can also be legitimate XML. Unwrap only a literal the
  // user explicitly requested and the assistant actually returned.
  if (request) {
    const wrapped = /^\s*<(final_answer|metadata)>([\p{L}\d ]{1,24})<\/\1>\s*$/u.exec(text);
    const literal = /^(?:请)?(?:只|仅)(?:回复|回答|输出) *[:：]? *[「“"]?([\p{L}\d ]{1,24})[」”"]?[。.]?$/u.exec(request.trim());
    if (wrapped && literal && wrapped[2] === literal[1]) return wrapped[2];
  }
  return text;
}
