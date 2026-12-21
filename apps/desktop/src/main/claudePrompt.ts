import { execFile } from "node:child_process";
import { statSync } from "node:fs";

let probe: { key: string; result: Promise<boolean> } | undefined;

/** Older Claude Code builds reject --system-prompt-snapshot. Inspect help
 * asynchronously without a model call, once per executable revision. */
export function supportsClaudeSnapshot(exe: string): Promise<boolean> {
  let key: string | undefined;
  try {
    const file = statSync(exe);
    key = JSON.stringify([exe, file.mtimeMs, file.size]);
  } catch { /* A command on PATH can still be probed. */ }
  if (key && probe?.key === key) return probe.result;
  const result = new Promise<boolean>((resolve) => {
    execFile(exe, ["--help"], { encoding: "utf8", windowsHide: true, timeout: 4000 }, (error, out) => {
      resolve(!error && /(?:^|\s)--system-prompt-snapshot\b/.test(out));
    });
  }).catch(() => false);
  if (key) probe = { key, result };
  return result;
}

// Opt in only on an unambiguous, separate directive at the start or end.
// Length, task difficulty and "don't delegate" alone must never hide tools.
export function explicitlyToolFree(text: string): boolean {
  const line = text.trim();
  if (!line || /[\r\n\x60“”‘’「」"]|除非|必要时|需要时|如果|否则|改为|但|除了|\b(?:unless|except|if|but|instead)\b/i.test(line)) return false;
  const clauses = line.split(/[，,。.!！;；]+/).map(s => s.trim()).filter(Boolean)
    .filter(c => !/^(?:请)?(?:不要|不|无需)(?:分工|委派)$/.test(c));
  if (clauses.length < 2) return false;
  const directive = (c: string) =>
    /^(?:请)?(?:不用|(?:不|不需要|无需|禁止|不要)(?:使用|用|调用)?)(?:任何)?工具$/.test(c) ||
    /^(?:please )?(?:no tools|(?:do not|don't) use (?:any )?tools)$/i.test(c);
  if (directive(clauses[0])) clauses.shift();
  else if (directive(clauses[clauses.length - 1])) clauses.pop();
  else return false;
  return !clauses.some(c => /工具|分工|委派|组员|派给|派发|交给|委托|浏览器|\b(?:tools?|delegate|assign|dispatch)\b/i.test(c));
}
