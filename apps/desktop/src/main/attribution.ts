// 铁律「不擅自署名」, enforced for git and not only asked for in the prompt. Agent processes the app starts get
// core.hooksPath pointing at the app's own hook folder through GIT_CONFIG_COUNT / GIT_CONFIG_KEY_n (environment
// only: no repository, global or system git config is changed). Every hook there first runs the repository's own
// hook (its core.hooksPath or .git/hooks, so husky, Git LFS etc. keep working); prepare-commit-msg and commit-msg
// then drop AI attribution lines (Co-authored-by: an AI identity, "Generated with Claude Code / Codex / …").
// A Co-authored-by line with the commit author's own e-mail is kept; other people are left to the prompt rule.
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DATA } from "./paths";

export const GIT_HOOKS_DIR = path.join(DATA, "git-hooks");

// client-side hooks git may run (server-side and p4 hooks are not needed here)
const HOOKS = [
  "applypatch-msg", "pre-applypatch", "post-applypatch", "pre-commit", "pre-merge-commit", "prepare-commit-msg", "commit-msg",
  "post-commit", "pre-rebase", "post-checkout", "post-merge", "pre-push", "post-rewrite", "reference-transaction", "pre-auto-gc",
  "push-to-checkout", "sendemail-validate", "post-index-change",
];

const LIB = `# claude-studio (Starweave Studio): chains to the repository's own hooks; see attribution.ts
mao_orig_dir() {
  common=$(git rev-parse --git-common-dir 2>/dev/null) || return 1
  p=$(git config --file "$common/config" --type=path --get core.hooksPath 2>/dev/null)
  [ -z "$p" ] && p=$(git config --global --type=path --get core.hooksPath 2>/dev/null)
  [ -z "$p" ] && p=$(git config --system --type=path --get core.hooksPath 2>/dev/null)
  [ -z "$p" ] && p="$common/hooks"
  printf '%s' "$p"
}
mao_orig_hook() {
  d=$(mao_orig_dir) || return 1
  h="$d/$1"
  [ -f "$h" ] || return 1
  # never call ourselves (someone pointed core.hooksPath at this folder)
  [ "$(cd "$(dirname "$h")" 2>/dev/null && pwd -P)" = "$(cd "$(dirname "$0")" && pwd -P)" ] && return 1
  printf '%s' "$h"
}
# run a hook like git does: executable files only (Git for Windows: any file, through sh)
mao_run() {
  h="$1"; shift
  if [ -x "$h" ]; then "$h" "$@"; return $?; fi
  case "$(uname -s)" in MINGW*|MSYS*|CYGWIN*) sh "$h" "$@"; return $? ;; esac
  return 0
}
mao_strip() {
  f="$1"
  [ -f "$f" ] || return 0
  ae=$(git var GIT_AUTHOR_IDENT 2>/dev/null | sed -n 's/.*<\\(.*\\)>.*/\\1/p' | tr 'A-Z' 'a-z')
  awk -v ae="$ae" '
    { l = tolower($0) }
    l ~ /^[ \\t]*co-authored-by:/ && l ~ /(anthropic|openai|claude|codex|chatgpt|gpt-[0-9]|gemini|antigravity|deepseek|copilot|cursor|\\[bot\\])/ && (ae == "" || index(l, "<" ae ">") == 0) { next }
    l ~ /generated (with|by)/ && l ~ /(claude|codex|chatgpt|openai|gemini|antigravity|deepseek|copilot)/ { next }
    { buf[++n] = $0 }
    END { while (n > 0 && buf[n] ~ /^[ \\t]*$/) n--; for (i = 1; i <= n; i++) print buf[i] }
  ' "$f" > "$f.mao-tmp" && cat "$f.mao-tmp" > "$f"
  rm -f "$f.mao-tmp"
}
`;

const hook = (name: string) =>
  name === "commit-msg" || name === "prepare-commit-msg"
    ? `#!/bin/sh
. "$(dirname "$0")/_mao_lib.sh"
if h=$(mao_orig_hook ${name}); then mao_run "$h" "$@" || exit $?; fi
mao_strip "$1"
exit 0
`
    : `#!/bin/sh
. "$(dirname "$0")/_mao_lib.sh"
if h=$(mao_orig_hook ${name}); then mao_run "$h" "$@"; exit $?; fi
exit 0
`;

/** Write the hook folder (every start: the app's version of the scripts wins). */
export function installGitHooks(): void {
  mkdirSync(GIT_HOOKS_DIR, { recursive: true });
  writeFileSync(path.join(GIT_HOOKS_DIR, "_mao_lib.sh"), LIB.replace(/\r/g, ""));
  for (const h of HOOKS) {
    const f = path.join(GIT_HOOKS_DIR, h);
    writeFileSync(f, hook(h));
    if (process.platform !== "win32") chmodSync(f, 0o755);
  }
}

/**
 * Environment for an agent process: core.hooksPath → the app's hooks, added after any GIT_CONFIG_* the user set.
 * Empty when the rule is off.
 */
export function attributionGitEnv(on: boolean, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  if (!on) return {};
  const n = Number(base.GIT_CONFIG_COUNT ?? 0) || 0;
  return {
    GIT_CONFIG_COUNT: String(n + 1),
    [`GIT_CONFIG_KEY_${n}`]: "core.hooksPath",
    [`GIT_CONFIG_VALUE_${n}`]: GIT_HOOKS_DIR.replace(/\\/g, "/"),
  };
}

/** Claude Code's own attribution off (`--settings`): no Co-Authored-By trailer, no "Generated with" line in PRs. */
export const CLAUDE_NO_ATTRIBUTION = { includeCoAuthoredBy: false, attribution: { commit: "", pr: "" } };
