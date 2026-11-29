// Display-only privacy: paths that contain the OS user name are shown without it.
//   inside a project folder  → project-relative        /Users/me/code/app/src/x.ts → src/x.ts
//   the project folder itself → home-relative           /Users/me/code/app          → ~/code/app
//   anything else under home  → ~/…                     /Users/me/Library/…          → ~/Library/…
//   any other user's home      → ~                       C:\Users\someone\…           → ~\…
//   the bare user name         → 「用户名」
// Only what is shown changes (window text, tooltips, copied diagnostics); data sent to agents and
// paths used for actions (open folder, …) keep the real value. Works for / and \ (also JSON-escaped \\).

export interface RedactContext {
  /** home directory, e.g. /Users/me or C:\Users\me */
  home: string;
  /** OS user name */
  user: string;
  /** project folders (absolute) */
  projects: string[];
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A path as a regex source with any separator (/, \, \\) between its parts. */
function pathSource(p: string): string {
  // a POSIX path must start the path in the text ("C:\Users\me" is not "/Users/me")
  const lead = /^[\\/]/.test(p) ? "(?<![\\w:\\\\/])" : "";
  return lead + p
    .split(/[\\/]+/)
    .filter((x, i) => x !== "" || i === 0)
    .map(esc)
    .join("(?:[\\\\/]{1,2})");
}
const SEP = "(?:[\\\\/]{1,2})";
/** What may follow the end of a path part (not a letter/digit of a longer name). */
const END = "(?![\\w.-])";

interface Compiled {
  key: string;
  rules: { re: RegExp; to: string | ((m: string, ...a: any[]) => string) }[];
  quick: string[];
}
let compiled: Compiled | null = null;

function compile(ctx: RedactContext): Compiled {
  const key = JSON.stringify(ctx);
  if (compiled?.key === key) return compiled;
  const rules: Compiled["rules"] = [];
  const home = ctx.home.replace(/[\\/]+$/, "");
  const win = /^[A-Za-z]:/.test(home) || home.includes("\\");
  const flags = win ? "gi" : "g";
  const tildeSep = win ? "\\" : "/";
  const homeForm = (p: string) => {
    const rest = p.replace(/[\\/]+$/, "").slice(home.length).replace(/^[\\/]+/, "");
    return rest ? `~${tildeSep}${rest}` : "~";
  };
  const underHome = (p: string) => (win ? p.toLowerCase() : p).startsWith((win ? home.toLowerCase() : home) + (win ? "\\" : "/"));
  // project folders, longest first: contents → relative, the folder itself → ~/…
  const projects = [...new Set(ctx.projects.filter(Boolean).map((p) => p.replace(/[\\/]+$/, "")))].sort((a, b) => b.length - a.length);
  for (const p of projects) {
    const src = pathSource(p);
    rules.push({ re: new RegExp(src + SEP + "(?=[^\\s\\\\/\"'`])", flags), to: "" });
    rules.push({ re: new RegExp(src + END, flags), to: underHome(p) || p === home ? homeForm(p) : p });
  }
  if (home) rules.push({ re: new RegExp(pathSource(home) + END, flags), to: "~" });
  // other homes (another account, a path from another machine)
  rules.push({ re: /(?<![A-Za-z]:)\/Users\/[^/\s"'`]+(?=\/|(?![\w.-]))/g, to: "~" });
  rules.push({ re: /\/home\/[^/\s"'`]+(?=\/|(?![\w.-]))/g, to: "~" });
  rules.push({ re: /[A-Za-z]:(?:[\\/]{1,2})Users(?:[\\/]{1,2})[^\\/\s"'`]+(?=[\\/]|(?![\w.-]))/gi, to: "~" });
  // the bare user name (error text like "user wenzhuofan"), whole word, case as typed
  if (ctx.user && ctx.user.length >= 3) rules.push({ re: new RegExp(`(?<![\\w.-])${esc(ctx.user)}(?![\\w-])`, "g"), to: "用户名" });
  const quick = [...new Set(["/Users/", "/home/", "Users\\", ...(ctx.user.length >= 3 ? [ctx.user] : []), ...(home ? [home] : [])])];
  compiled = { key, rules, quick };
  return compiled;
}

/** Text with user-name paths replaced (see top of file). */
export function redactText(text: string, ctx: RedactContext): string {
  if (!text) return text;
  const c = compile(ctx);
  const lower = text.toLowerCase();
  if (!c.quick.some((q) => lower.includes(q.toLowerCase()))) return text;
  let out = text;
  for (const r of c.rules) out = out.replace(r.re, r.to as any);
  return out;
}
