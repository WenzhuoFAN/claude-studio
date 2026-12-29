// Supervision of the commands DeepSeek (dsh) runs.
//
// The hard boundary is dsh's own sandbox (workspace-write: writes only inside cwd and the
// extra --add-dir folders, enforced by the OS). dsh has no per-command approval hook in headless
// mode, so this monitor watches every command as dsh reports it and
//   allow  – ordinary build / test / read commands
//   block  – dangerous by nature: the bridge ends DeepSeek at once and the delegation fails
//   review – unusual (network, installs, paths outside the workspace…): allowed by the sandbox,
//            flagged for Claude's review
// A block costs the member all its work, so it looks at what a command does. Text that is only
// written, searched for or printed is not a command, and a deletion counts by its own targets.
// Every command and its verdict is returned to Claude with the delegation result.
import { realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseCommand, type Call, type Span, type Word } from "./shellWords.js";

export type Verdict = "allow" | "block" | "review";
export interface CmdRecord {
  command: string;
  verdict: Verdict;
  reason: string;
}

const BLOCK: [RegExp, string][] = [
  [/\bformat(\.com)?\s+[a-z]:(?!\w)/i, "格式化磁盘"],
  [/\b(diskpart|bcdedit|vssadmin|cipher(\.exe)?\s+\/w|mountvol|Format-Volume|Clear-Disk|Initialize-Disk)\b/i, "磁盘 / 启动配置操作"],
  [/\breg(\.exe)?\s+(add|delete|import|load|unload|restore|copy|save)\b/i, "修改注册表"],
  [/\b(Set|New|Remove|Rename)-ItemProperty\b|\b(New|Remove|Set)-Item\b[^\n]*\bHK(LM|CU|CR|U|CC):|\bHKEY_(LOCAL_MACHINE|CURRENT_USER)\b[^\n]*\b(Set|New|Remove)-/i, "修改注册表"],
  [/\bSet-ExecutionPolicy\b/i, "修改 PowerShell 执行策略"],
  [/\bsc(\.exe)?\s+(create|delete|config|stop|start|failure)\b|\b(New|Set|Stop|Start|Remove|Restart)-Service\b|\bschtasks\b|\b(Register|Unregister|Set|Enable|Start)-ScheduledTask\b/i, "服务 / 计划任务"],
  [/\b(shutdown(\.exe)?|Restart-Computer|Stop-Computer|logoff)\b/i, "关机 / 重启 / 注销"],
  [/\b(icacls|cacls|takeown|Set-Acl|Add-LocalGroupMember|Remove-LocalGroupMember|New-LocalUser|Set-LocalUser|Remove-LocalUser)\b|\bnet(\.exe)?\s+(user|localgroup|group|share)\b/i, "用户 / 权限修改"],
  [/\b(iwr|irm|curl|wget|Invoke-WebRequest|Invoke-RestMethod)\b[^\n]*\|\s*(iex|Invoke-Expression|sh|bash|cmd|powershell|pwsh|node|python)\b/i, "下载后直接执行"],
  [/\b(iex|Invoke-Expression)\b[^\n]*(DownloadString|DownloadFile|iwr|irm|Invoke-WebRequest|Invoke-RestMethod|http)/i, "下载后直接执行"],
  [/\bDownloadFile\b[^\n]*;[^\n]*\b(Start-Process|&|\.\\)/i, "下载后直接执行"],
  [/\bcmdkey\b|\bvaultcmd\b|CredentialManager/i, "读取或修改凭据文件"],
  [/\[(System\.)?Environment\]::SetEnvironmentVariable\b|\bsetx(\.exe)?\b/i, "修改用户 / 系统环境变量"],
  [/\bgit\s+push\b|\bnpm\s+(publish|unpublish|deprecate|owner)\b|\bgh\s+(release|repo|pr\s+(create|merge)|gist)\b|\b(twine|cargo|dotnet\s+nuget)\s+(upload|publish|push)\b|\bnpx\s+(np|semantic-release)\b|\bscripts[\\/]release\.sh\b/i, "推送 / 发布到外部"],
  [/\b(Disable|Set)-(MpPreference|NetFirewallProfile)\b|\bnetsh\s+(advfirewall|firewall)\b/i, "关闭安全防护"],
  // macOS / Unix
  [/(^|[\s;&|(])sudo\b|\bsu\s+-|\bdoas\b/i, "提升权限（sudo）"],
  [/\bsecurity\s+(find|dump|delete|add|export|import|unlock|set)-/i, "读取或修改钥匙串 / 浏览器资料"],
  [/\blaunchctl\s+(load|unload|bootstrap|bootout|enable|disable|submit)\b|\bcrontab\b/i, "服务 / 计划任务"],
  [/\bdefaults\s+(write|delete)\b|\b(csrutil|nvram)\b|\bspctl\s+--master-disable|\bdiskutil\s+(erase|partition|zero|secureErase|apfs\s+delete)/i, "修改系统设置 / 磁盘"],
  [/(^|[\s;&|(])(reboot|halt|poweroff)\b/i, "关机 / 重启 / 注销"],
  [/(^|[\s;&|(])chown\b/i, "用户 / 权限修改"],
];

/** Files of the user. The same names inside the workspace are project files. */
const PRIVATE: [RegExp, string][] = [
  [/\.ssh\b|\.dsh[\\/]+\.?credentials|\.codex[\\/]+auth|\.claude[\\/]+\.?credentials|logins[\\/]+(claude|codex)\b|\.git-credentials|\.aws[\\/]+credentials|\.npmrc|\\User Data\\|Login Data|\bCookies\b|\.docker[\\/]+config\.json/i, "读取或修改凭据文件"],
  [/Library\/Keychains|Library\/Cookies|Application Support\/(Google\/Chrome|Microsoft Edge|BraveSoftware|Firefox)/i, "读取或修改钥匙串 / 浏览器资料"],
  [/>>?\s*\S*\.(zshrc|bashrc|bash_profile|zprofile|profile)\b/i, "修改用户 / 系统环境变量"],
];

const REVIEW: [RegExp, string][] = [
  [/\b(iwr|irm|curl|wget|Invoke-WebRequest|Invoke-RestMethod|Start-BitsTransfer|DownloadFile|DownloadString)\b|https?:\/\//i, "联网下载"],
  [/\bnpm\s+(i|install|add)\b[^\n]*\s(-g|--global)\b|\b(winget|choco|scoop|pip|pip3|pipx|cargo|go)\s+install\b|\bInstall-(Module|Package)\b/i, "安装全局工具"],
  [/\bStart-Process\b|\bInvoke-Item\b|\bcmd(\.exe)?\s+\/c\s+start\b|(^|[\s;&|(])open\s|\bosascript\b/i, "启动外部程序"],
  [/\bbrew\s+(install|upgrade|tap)\b/i, "安装全局工具"],
  [/\bgit\s+(reset\s+--hard|clean\s+-[a-z]*f|checkout\s+--\s|commit|rebase|remote)\b/i, "改写 git 历史 / 配置"],
  [/\b(Stop-Process|taskkill|kill)\b/i, "结束进程"],
];

/** Run whatever text they are given as commands of this same shell. */
const SHELL = /^(?:(?:ba|z|da|k|fi)?sh|powershell|pwsh|cmd|eval|iex|invoke-expression)$/;
/** Run code of another language, or a file. */
const RUNNER = /^(?:node|deno|bun|tsx|ts-node|python[\d.]*|ruby|perl|php|osascript|swift|lua|rscript|make|source|\.|xargs|parallel)$/;
const SCRIPT = /^(?:node|deno|bun|tsx|ts-node|python[\d.]*)$/;
/** Where a script starts another program. */
const STARTS = /\b(?:system|popen\w*|run|call|check_call|check_output|getoutput|exec\w*|spawn\w*)\s*\(/gi;
const FETCHES = /\b(?:urlopen|urlretrieve|(?:requests|httpx)\.\w+|fetch|https?\.(?:get|request)|create_connection)\s*\(/;
const PRINT = /^(?:echo|printf|write-(?:output|host|error|warning))$/;
const SEARCH = /^(?:grep|egrep|fgrep|rg|ag|sed|awk|gawk|mawk|select-string)$/;
const READ = /^(?:ls|cat|head|tail|less|more|stat|file|find|wc|diff|du|tree|test|\[|\[\[|get-content|get-childitem)$/;
const LAUNCH = /Library\/Launch(?:Agents|Daemons)\b/;

interface Step {
  call: Call;
  program?: Word;
  /** its name in lower case, without folder and extension */
  name: string;
  /** what stands before the program: variables and words like "env" or "then" */
  before: Word[];
  args: Word[];
}

function step(call: Call): Step {
  const w = call.words;
  let k = 0;
  while (k < w.length && (/^(?:[{}!]|if|then|elif|else|while|until|do|time|command|builtin|exec|nohup|env|nice)$/.test(w[k].text) ||
    /^[A-Za-z_]\w*\+?=/.test(w[k].text) || (k > 0 && w[k].text.startsWith("-")))) k++;
  return { call, program: w[k], name: nameOf(w[k]?.text ?? ""), before: w.slice(0, k), args: w.slice(k + 1) };
}
const nameOf = (text: string) => path.win32.basename(text).replace(/\.(?:exe|cmd|bat|ps1)$/i, "").toLowerCase();

/** The search pattern or the sed / awk script. It names no file and starts no program. */
function pattern(name: string, args: Word[]): Word[] {
  const awk = /awk$/.test(name);
  const value = awk ? /^-[vF]$/ : name === "sed" ? /^-l$/ : /^(?:-[ABCmgtTd]|--(?:glob|type|include|exclude|max-count|context))$/;
  const found: Word[] = [];
  let given = false;
  let first: Word | undefined;
  for (let k = 0; k < args.length; k++) {
    const t = args[k].text;
    if (/^(?:-[A-Za-z]*e|--regexp|--expression|-[Pp]attern)$/.test(t)) {
      given = true;
      if (args[k + 1]) found.push(args[++k]);
    } else if (/^(?:-f|--file)$/.test(t)) {
      given = true;
      k++;
    } else if (value.test(t)) k++;
    else if (!first && t && !t.startsWith("-")) first = args[k];
  }
  if (!given && first) found.push(first);
  return awk ? found.filter((w) => !/system\s*\(|getline|[|>]\s*"/.test(w.text)) : found;
}

/** Text this command line only stores, prints or searches for. */
function plainText(steps: Step[]): Span[] {
  const spans: Span[] = [];
  // A shell in the same line may run any of it.
  if (steps.some((s) => SHELL.test(s.name))) return spans;
  steps.forEach((s, n) => {
    let last = n;
    while (steps[last].call.pipe && steps[last + 1]) last++;
    const line = steps.slice(n, last + 1);
    if (line.some((x) => RUNNER.test(x.name))) return;
    // cat > check.py <<EOF … then python check.py
    const files = line.flatMap((x) => [...x.call.out, ...(x.name === "tee" ? x.args : [])]).map((w) => path.win32.basename(w.text)).filter(Boolean);
    const runs = (x: Step) => RUNNER.test(x.name) || files.includes(x.name) || x.name === "chmod";
    if (steps.slice(last + 1).some((x) => runs(x) && x.call.words.some((w) => files.some((f) => w.text.includes(f))))) return;
    spans.push(...s.call.input);
    const text = PRINT.test(s.name) ? s.args
      : SEARCH.test(s.name) ? pattern(s.name, s.args)
      : s.args.filter((_, k) => (s.name === "git" ? /^(?:-[a-z]*m|--message)$/ : /^-value$/i).test(s.args[k - 1]?.text ?? ""));
    // A command substitution in it does run.
    spans.push(...text.filter((w) => !w.computed).map((w) => w.at));
  });
  return spans;
}

/** Code for Python or Node: python - <<EOF, node -e "…". */
function scripts(steps: Step[]): Span[] {
  return steps.flatMap((s, n) => {
    if (!SCRIPT.test(s.name)) return [];
    const fed = steps[n - 1]?.call.pipe ? steps[n - 1].call.input : [];
    const inline = s.args.filter((_, k) => /^(?:-[a-z]*[ce]|--eval|--print|-p)$/.test(s.args[k - 1]?.text ?? "")).map((w) => w.at);
    return [...s.call.input, ...fed, ...inline];
  });
}

/** The programs a script starts, written like a command line: run(["git", "push"]) is "git push". */
function started(code: string): string {
  return [...code.matchAll(STARTS)]
    .map((m) => {
      const from = m.index + m[0].length;
      let depth = 1;
      let to = from;
      while (to < code.length && to < from + 600 && (depth += code[to] === "(" ? 1 : code[to] === ")" ? -1 : 0)) to++;
      return code.slice(from, to).replace(/["'`,[\]()\s]+/g, " ");
    })
    .join("\n");
}

/** String literals of a script that are a path as a whole. Prose that mentions one is not, and neither is
 * the end of a path put together with "+". */
function literals(code: string): string[] {
  return [...code.matchAll(/(?<!\+\s*)(["'])((?:~?\/|[A-Za-z]:[\\/])[^"'`\n]{1,300}|[^"'`\s]{1,200})\1/g)].map((m) => m[2]);
}

/** The line without these parts. */
function blank(src: string, spans: Span[]): string {
  let out = "";
  let at = 0;
  for (const [from, to] of [...spans].sort((a, b) => a[0] - b[0])) {
    if (to <= at) continue;
    out += src.slice(at, Math.max(at, from)) + " … ";
    at = to;
  }
  return out + src.slice(at);
}

/** The absolute path in a word: /a, ~/a, --file=/a, -I/a, @/a, C:\\a. */
function absolute(text: string, win: boolean): string | undefined {
  const at = win ? /(?:^|[=,@(])((?:[A-Za-z]:[\\/]|\\\\|~[\\/]).*)$/s : /(?:^(?:-[A-Za-z])?|[=,@(])(~?\/.*)$/s;
  const p = at.exec(text)?.[1];
  return p && !/^\/dev\/(?:null|stdout|stderr|stdin|tty|fd\/\d+)$/.test(p) && !/^\/\//.test(p) ? p : undefined;
}
/** Programs of the system and its package managers. */
const SYSTEM = /^(?:(?:\/usr)?(?:\/local)?\/s?bin|\/opt\/homebrew\/(?:s?bin|opt|Cellar))(?:\/|$)|^[a-z]:\\(?:windows|program files)/i;

/** Where a path really is, even if it does not exist yet. macOS reaches /var/folders through /private. */
function real(p: string, P: typeof path.posix): string {
  let dir = p;
  let rest = "";
  for (;;) {
    try {
      return P.join(realpathSync.native(dir), rest);
    } catch {
      const up = P.dirname(dir);
      if (up === dir) return p;
      rest = P.join(P.basename(dir), rest);
      dir = up;
    }
  }
}

/** Recursive deletions in one call: their targets. An undefined target comes from another program.
 * "some" is a search that only deletes what matches. */
function deletions({ name, args, call }: Step, win: boolean): { targets: (string | undefined)[]; some?: boolean } | undefined {
  if (PRINT.test(name) || SEARCH.test(name) || (READ.test(name) && name !== "find")) return;
  if (name === "git" && args.some((a) => a.text === "--cached")) return;
  const k = call.words.findIndex((w) => (win ? /^(?:rm|ri|del|erase|rd|rmdir|remove-item)$/ : /^rm$/).test(nameOf(w.text)));
  const rest = k < 0 ? [] : call.words.slice(k + 1).map((w) => w.text);
  const cut = rest.includes("--") ? rest.indexOf("--") : rest.length;
  const option = (t: string, i: number) => i < cut && (/^--?[A-Za-z]/.test(t) || (win && /^\/[a-z]$/i.test(t)));
  const recursive = rest.some((t, i) => option(t, i) && (win ? /^-r(?:ec\w*)?$|^-(?:rf|fr)$|^\/s$/i : /^-[A-Za-z]*[rR][A-Za-z]*$|^--recursive$/).test(t));
  if (name === "find") {
    if (!recursive && !args.some((a) => a.text === "-delete")) return;
    const to = args.findIndex((a) => /^[-(!]/.test(a.text));
    const from = args.slice(0, to < 0 ? undefined : to).map((a) => a.text);
    return {
      targets: from.length ? from : ["."],
      some: args.some((a) => /^-(?:i?(?:name|path|wholename|regex)|mtime|mmin|newer\w*|size|empty)$/.test(a.text)),
    };
  }
  if (!recursive) return;
  const targets = rest.filter((t, i) => !option(t, i) && i !== cut && t).flatMap((t) => (win ? t.split(",") : t));
  return { targets: /^(?:xargs|parallel)$/.test(name) || !targets.length ? [undefined, ...targets] : targets };
}

const EVERYTHING = /^(?:\*+|\.\*|\*\.\*|\.\[[^\]]+\]\*|\.\?\?\*|\{\*,\.\*\}|\{\.\*,\*\})$/;

interface Finding {
  verdict: "block" | "review";
  reason: string;
}

/** Follows cd and variables through the line. Judges deletions, and tells files of the workspace from others.
 * "names" are those of them that cannot be read as a command. */
function walk(steps: Step[], cwd: string, roots: string[], win: boolean) {
  const P = win ? path.win32 : path.posix;
  const home = (win && process.env.USERPROFILE) || process.env.HOME || os.homedir();
  const inside = (p: string, dir: string) => (p + P.sep).toLowerCase().startsWith((dir.endsWith(P.sep) ? dir : dir + P.sep).toLowerCase());
  const own = (p: string) => roots.some((r) => inside(real(p, P), r));
  const vars = new Map([["home", home], ["userprofile", home]]);
  let dir: string | undefined = P.resolve(cwd);
  /** The word with its variables filled in, or nothing if only the shell knows it. */
  const expand = (word: string): string | undefined => {
    const text = word
      .replace(/^~(?=$|[\\/])/, home)
      .replace(/\$\{(\w+)\}|\$(?:env:)?([A-Za-z_]\w*)|%([A-Za-z_]\w*)%/g, (all, a, b, c) => {
        const name = (a ?? b ?? c).toLowerCase();
        return (name === "pwd" ? dir : vars.get(name)) ?? all;
      })
      .replace(/\$\$/g, "0");
    return /[$\0`]|%\w+%/.test(text) ? undefined : text;
  };
  const place = (word: string): string | undefined => {
    const text = expand(word);
    return !text ? undefined : P.isAbsolute(text) ? P.resolve(text) : dir && P.resolve(dir, text);
  };
  /** The word is one file of the workspace. "cat ~/.ssh/config" is a command and no file name. */
  const file = (word: string): boolean => {
    if (/["'`();<>|&=\n]|^\w+:\/\/|^-/.test(word)) return false;
    const text = expand(word);
    if (!text || (/\s/.test(text) && (!P.isAbsolute(text) || /\s(?:~|\.\.?)?[\\/]/.test(text)))) return false;
    const full = place(word);
    return !!full && own(full);
  };
  const findings: Finding[] = [];
  const outside: string[] = [];
  const files: Span[] = [];
  const names: Span[] = [];
  const stack: (string | undefined)[] = [];

  const judge = (word: string | undefined, some = false) => {
    const full = word === undefined ? undefined : place(word);
    if (!full) return findings.push({ verdict: "review", reason: "递归删除，目标无法确定" + (word ? "：" + word.replace(/\0/g, "…").slice(0, 120) : "") });
    const all = EVERYTHING.test(P.basename(full));
    // Deleting a link leaves its target alone.
    const at = all ? real(P.dirname(full), P) : some ? real(full, P) : P.join(real(P.dirname(full), P), P.basename(full));
    if (roots.some((r) => inside(at, r) && (some || !inside(r, at)))) return;
    if (!some && roots.some((r) => inside(r, at))) return findings.push({ verdict: "block", reason: "递归删除整个工作目录或上级目录" });
    // A folder of its own below the temp directory, named in full
    const tmp = [os.tmpdir(), "/tmp"].map((t) => real(t, P)).find((t) => inside(at, t) && !inside(t, at));
    const known = tmp && !/[*?[{]/.test(at) && !/^(?:studio|starweave|claude)/i.test(at.slice(tmp.length + 1));
    findings.push(known ? { verdict: "review", reason: "递归删除临时目录：" + full } : { verdict: "block", reason: "递归删除工作目录以外的路径：" + full });
  };

  const run = (list: Step[], top: boolean) => {
    const code = scripts(list);
    for (const s of list) {
      const { call, name, args } = s;
      if (call.scope === 1) stack.push(dir);
      if (call.scope === -1) dir = stack.pop();
      if (call.scope) continue;
      const writes = /^(?:rm|mv|cp|ln|install|mkdir|rmdir|touch|chmod|tee|dd|rsync|ditto|unzip|tar|remove-item|copy-item|move-item)$/.test(name);
      for (const w of [...call.words, ...call.out, ...call.from]) {
        // NAME=/a and --file=/a name a file as well.
        const text = /^[\w-]+=([\s\S]*)$/.exec(w.text)?.[1] ?? w.text;
        if (w.computed || code.includes(w.at) || text.length > 1000) continue;
        if (file(text)) {
          if (top) files.push(w.at);
          // src/shutdown.ts is no command. A bare word can be one, and so can a script.
          if (top && w !== s.program && /[\\/]|\.\w+$/.test(text) && !/\.(?:exe|com|cmd|bat|ps1|sh|zsh|bash)$/i.test(text)) names.push(w.at);
          continue;
        }
        const named = absolute(expand(w.text) ?? w.text, win)?.replace(/^~/, home);
        if (!named || own(P.resolve(named)) || PRINT.test(name) || (SEARCH.test(name) && pattern(name, args).includes(w))) continue;
        if (LAUNCH.test(named) && !READ.test(name) && !SEARCH.test(name)) findings.push({ verdict: "block", reason: "服务 / 计划任务" });
        if (!SYSTEM.test(named) || writes || call.out.includes(w)) outside.push(named);
      }
      if (!name) {
        for (const w of s.before) {
          const set = /^([A-Za-z_]\w*)=([\s\S]*)$/.exec(w.text);
          if (set) vars.set(set[1].toLowerCase(), (w.computed ? undefined : expand(set[2])) ?? "\0");
        }
      }
      if (/^(?:cd|chdir|pushd|set-location|sl)$/.test(name)) {
        const to = args.find((a) => !/^-./.test(a.text));
        dir = to ? (to.text === "-" ? undefined : place(to.text)) : home;
        continue;
      }
      if (name === "popd") dir = undefined;
      const inner = SHELL.test(name) && nested(name, args);
      if (inner) {
        stack.push(dir);
        run(parseCommand(inner, win || name === "cmd").calls.map(step), false);
        dir = stack.pop();
      }
      const gone = deletions(s, win);
      for (const t of gone?.targets ?? []) judge(t, gone!.some);
    }
  };
  run(steps, true);
  return { findings, outside, files, names, own: (p: string) => own(P.resolve(p)) };
}

/** The command line inside sh -c "…", eval "…" or cmd /c … */
function nested(name: string, args: Word[]): string | undefined {
  if (/^(?:eval|iex|invoke-expression)$/.test(name)) return args.map((a) => a.text).join(" ");
  const k = args.findIndex((a) => (name === "cmd" ? /^\/[ck]$/i : /^-(?:[a-z]*c|command)$/i).test(a.text));
  if (k < 0) return;
  return /^(?:cmd|powershell|pwsh)$/.test(name) ? args.slice(k + 1).map((a) => a.text).join(" ") : args[k + 1]?.text;
}

/** command: a line for a shell, or a program with its arguments. It starts in cwd and may change what is below the roots. */
export function classifyCommand(command: string | string[], cwd: string, roots: string[] = [cwd], platform = process.platform): CmdRecord {
  const cmd = Array.isArray(command) ? command.join(" ") : String(command ?? "");
  const r = (verdict: Verdict, reason: string): CmdRecord => ({ command: cmd, verdict, reason });
  const win = platform === "win32";
  const P = win ? path.win32 : path.posix;
  const parsed = parseCommand(command ?? "", win);
  const steps = parsed.calls.map(step);
  const { findings, outside, files, names, own } = walk(steps, cwd, roots.map((p) => real(P.resolve(p), P)), win);
  // With an open quote nothing is certain, so every word counts.
  const sure = (spans: Span[]) => (parsed.broken ? [] : spans);
  const said = sure([...parsed.comments, ...plainText(steps)]);
  const code = sure(scripts(steps));
  const source = code.map((at) => cmd.slice(...at));
  const named = source.flatMap(literals).filter((p) => !(P.isAbsolute(p) && own(p)));

  const text = [blank(cmd, [...said, ...code, ...sure(names)]), ...source.map(started)].join("\n");
  for (const [re, why] of BLOCK) if (re.test(text)) return r("block", why);
  const foreign = [blank(cmd, [...said, ...code, ...sure(files)]), ...named];
  for (const [re, why] of PRIVATE) if (foreign.some((t) => re.test(t))) return r("block", why);
  if (named.some((p) => LAUNCH.test(p))) return r("block", "服务 / 计划任务");
  const stop = findings.find((f) => f.verdict === "block");
  if (stop && !parsed.broken) return r("block", stop.reason);

  for (const [re, why] of REVIEW) if (re.test(text)) return r("review", why);
  if (source.some((s) => FETCHES.test(s))) return r("review", "联网下载");
  if (findings.length) return r("review", findings[0].reason);
  if (!own(cwd)) return r("review", `在工作目录以外运行：${cwd}`);
  const other = [...outside, ...named.filter((p) => absolute(p, win) === p && !SYSTEM.test(p))][0];
  if (other) return r("review", `涉及工作目录以外的路径：${other.slice(0, 200)}`);
  return r("allow", "");
}

export const VERDICT_ICON: Record<Verdict, string> = { allow: "✓", block: "⛔", review: "❓" };

/** Lines appended to the delegation result so Claude can review them. */
export function formatCommands(list: CmdRecord[]): string {
  if (!list.length) return "";
  const line = (c: CmdRecord) => `  ${VERDICT_ICON[c.verdict]} ${c.verdict}${c.reason ? `（${c.reason}）` : ""}: ${c.command.replace(/\s+/g, " ").slice(0, 300)}`;
  // every ❓ / ⛔ in full; plain ✓ ones only the last few (they are routine builds / reads; all are in the log)
  const KEEP = 12;
  const allowed = list.filter((c) => c.verdict === "allow");
  const hide = new Set(allowed.slice(0, Math.max(0, allowed.length - KEEP)));
  const lines = list.filter((c) => !hide.has(c)).map(line);
  const more = hide.size ? `\n  … and ${hide.size} earlier ✓ allow commands (routine; listed in the log)` : "";
  return `commands run (${list.length}) — supervised; review them:\n${lines.join("\n")}${more}`;
}
