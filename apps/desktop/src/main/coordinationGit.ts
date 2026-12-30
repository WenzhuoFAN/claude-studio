// Only the desktop supplies the repository binding and the accepted commit
// IDs. All Git operations are argv-based. The user's index and branch stay put.
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ReleaseInput, ReleaseProgress } from "../shared/coordination";
import { skipEntry } from "../../../../packages/bridge/src/verification.ts";
import { buildAndPublish } from "./coordinationGithub.ts";

const sha = /^[a-f0-9]{40}$/;
const branchName = /^[a-zA-Z0-9_][a-zA-Z0-9._/-]{0,180}$/;
const studio = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)WenzhuoFAN\/claude-studio(?:\.git)?$/i;
const options = ["-c", "core.hooksPath=" + os.devNull, "-c", "core.fsmonitor=false", "-c", "protocol.ext.allow=never", "--no-replace-objects"];
const active = new Set<string>();

function environment() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1", GH_HOST: "github.com" } as NodeJS.ProcessEnv;
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS"])
    delete env[name];
  for (const name of Object.keys(env)) if (name.startsWith("MAO_")) delete env[name];
  return env;
}

function command(cwd: string, program: "git" | "gh", args: string[], timeout = program === "gh" ? 900_000 : 180_000) {
  return new Promise<string>((resolve, reject) => {
    execFile(program, program === "git" ? [...options, ...args] : args,
      { cwd, env: environment(), windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024 },
      (error, out) => {
        // Never persist argv, remote diagnostics, provider credentials or release notes in a failure.
        if (!error) resolve(out.trimEnd());
        else reject(new Error(error.code === "ENOENT" ? "找不到程序 " + program :
          program + " " + args[0] + " 未完成，请核对仓库状态、连接和权限。"));
      });
  });
}
const git = (cwd: string, ...args: string[]) => command(cwd, "git", args);

/** Validate the repository's own linked-worktree records, including the
 * active branch. A folder/name match alone must not extend project access. */
export function registeredTree(root: string, dir: string, branch: string, expected?: string): boolean {
  try {
    if ((expected !== undefined && !sha.test(expected)) || !branchName.test(branch) || !path.isAbsolute(dir) || !lstatSync(dir).isDirectory() || !lstatSync(path.join(dir, ".git")).isFile()) return false;
    const source = realpathSync(root), tree = realpathSync(dir);
    if (source === tree) return false;
    const query = (cwd: string, ...args: string[]) => execFileSync("git", [...options, ...args], {
      cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true, env: environment(), timeout: 3000,
    }).trimEnd();
    const repo = (cwd: string) => query(cwd, "rev-parse", "--show-toplevel", "--path-format=absolute", "--git-common-dir").split(/\r?\n/);
    const [rootTop, rootGit] = repo(root);
    const [treeTop, treeGit, current] = query(dir, "rev-parse", "--show-toplevel", "--path-format=absolute", "--git-common-dir", "--symbolic-full-name", "HEAD").split(/\r?\n/);
    if (current !== "refs/heads/" + branch) return false;
    if (realpathSync(rootTop) !== source || realpathSync(treeTop) !== tree || realpathSync(rootGit) !== realpathSync(treeGit)) return false;
    return query(root, "worktree", "list", "--porcelain", "-z").split("\0\0").some(record => {
      const [location, ...fields] = record.split("\0");
      return fields.includes("branch refs/heads/" + branch) && (!expected || fields.includes("HEAD " + expected)) &&
        realpathSync(location.slice("worktree ".length)) === tree;
    });
  } catch { return false; }
}

const tracking = (target: string) => "refs/remotes/origin/" + target;
const resolved = async (root: string, ref: string) => {
  const commit = await git(root, "rev-parse", "--verify", "--quiet", ref + "^{commit}").catch(() => "");
  return sha.test(commit) ? commit : undefined;
};
const contains = (root: string, older: string, newer: string) =>
  git(root, "merge-base", "--is-ancestor", older, newer).then(() => true, () => false);

/** Releases move the remote branch from a temporary clone, so nothing else
 * brings the project's own record of it up to date. Only that one tracking
 * ref changes: no branch, index, tag or FETCH_HEAD of the user. Returns false
 * when the remote cannot be reached (the last known state stays usable). */
export async function refreshTarget(root: string, target: string): Promise<boolean> {
  if (!branchName.test(target)) return false;
  try {
    await git(root, "check-ref-format", tracking(target));
    // The manager's tool call gives up after 45 seconds.
    await command(root, "git", ["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--no-auto-maintenance",
      "origin", "+refs/heads/" + target + ":" + tracking(target)], 20_000);
    return true;
  } catch { return false; }
}

/** A module that is going to be released must start at the released branch,
 * otherwise it lacks the previous version and can never be accepted. Without
 * a release plan the user's unpushed commits stay part of the project. */
async function startPoint(root: string, target: string | undefined, release: boolean) {
  const head = await git(root, "rev-parse", "--verify", "HEAD^{commit}");
  if (!target) return head;
  await refreshTarget(root, target);
  const tip = await resolved(root, tracking(target));
  return tip && (release || await contains(root, head, tip)) ? tip : head;
}

/** Returns how many local commits the module does not contain. */
export async function createModuleTree(root: string, dir: string, branch: string, target?: string, release = false): Promise<number> {
  if (!branchName.test(branch) || !path.isAbsolute(dir) || realpathSync(await git(root, "rev-parse", "--show-toplevel")) !== realpathSync(root))
    throw new Error("模块需要 Git 项目根目录、独立工作树和有效的分支名。");
  await git(root, "check-ref-format", "refs/heads/" + branch);
  await mkdir(path.dirname(dir), { recursive: true });
  if (await lstat(dir).catch(() => null)) throw new Error("模块目录已存在，请使用新的工作树。");
  const start = await startPoint(root, target, release);
  await git(root, "worktree", "add", "-b", branch, "--", dir, start);
  if (!registeredTree(root, dir, branch)) throw new Error("模块工作树登记校验失败，请检查仓库。");
  return Number(await git(root, "rev-list", "--count", start + "..HEAD")) || 0;
}

// git removes ignored files without asking. Only what a build makes again may go.
const disposable = (file: string) => {
  const name = path.posix.basename(file);
  return skipEntry(name) || /^(?:out|build|target|\.eslintcache)$|\.(?:log|tsbuildinfo|pyc)$/.test(name);
};

/** Remove the worktree and branch of a finished module. Uncommitted files and
 * commits that are not in the target branch yet are work, so they stay. */
export async function removeModuleTree(root: string, tree: { dir: string; branch: string; start?: string }, target: string): Promise<boolean> {
  try {
    if (!tree.branch.startsWith("studio/modules/") || !registeredTree(root, tree.dir, tree.branch)) return false;
    const ref = "refs/heads/" + tree.branch;
    const tip = await resolved(root, ref);
    if (!tip) return false;
    const files = (await git(tree.dir, "status", "--porcelain", "-z", "--untracked-files=normal", "--ignored")).split("\0").filter(Boolean);
    if (files.some(line => !line.startsWith("!! ") || !disposable(line.slice(3)))) return false;
    if (tip !== tree.start) {
      const merged = branchName.test(target) ? await resolved(root, tracking(target)) : undefined;
      if (!merged || !(await contains(root, tip, merged))) return false;
    }
    // Neither command is forced: git itself refuses a tree that changed in
    // the meantime, and the branch only goes while it is still at this commit.
    await git(root, "worktree", "remove", "--", tree.dir);
    await git(root, "update-ref", "-d", ref, tip);
    return true;
  } catch { return false; }
}

/** Candidate branches on GitHub are only needed until their batch is over.
 * A published one lives on in its version tag, an abandoned one is named in
 * the plan's own history. Everything else may belong to another computer. */
export async function dropCandidates(root: string, remote: string, abandoned: string[], keep?: string): Promise<number> {
  await binding(root, remote);
  const prefix = "refs/heads/studio/candidates/";
  const lines = (await git(root, "ls-remote", "--refs", "origin", prefix + "*", "refs/tags/v*")).split("\n").map(line => line.split("\t"));
  const over = new Set([...abandoned, ...lines.filter(([, name]) => name?.startsWith("refs/tags/")).map(([commit]) => commit)]);
  let dropped = 0;
  for (const [commit, name] of lines) {
    if (!name?.startsWith(prefix) || name === prefix + keep || !sha.test(commit) || !over.has(commit)) continue;
    // The lease refuses a branch that moved after it was listed.
    await git(root, "push", "--quiet", "--no-follow-tags", "--force-with-lease=" + name + ":" + commit, "origin", ":" + name);
    dropped++;
  }
  return dropped;
}

async function binding(root: string, remote: string) {
  if (!(path.isAbsolute(remote) || /^(?:https:\/\/[\w.-]+(?::\d+)?\/|git@[\w.-]+:|ssh:\/\/(?:git@)?[\w.-]+(?::\d+)?\/)[\w./-]+$/.test(remote)) ||
      /[\r\n\0]/.test(remote) || (await git(root, "remote", "get-url", "--all", "origin")) !== remote ||
      (await git(root, "remote", "get-url", "--push", "--all", "origin")) !== remote)
    throw new Error("项目绑定与 origin 的读取或推送地址不一致。");
}

async function versionCommit(dir: string, version: string, base: string) {
  const prefix = "apps/desktop/";
  const previous = JSON.parse(await git(dir, "show", base + ":" + prefix + "package.json")).version;
  if (!/^\d+\.\d+\.\d+$/.test(previous) || version.localeCompare(previous, "en", { numeric: true }) <= 0)
    throw new Error("候选版本必须高于目标分支版本。");
  for (const folder of ["apps", "apps/desktop"]) {
    if (!(await lstat(path.join(dir, folder))).isDirectory()) throw new Error("应用目录不可用。");
  }
  const paths = [prefix + "package.json", prefix + "package-lock.json"];
  for (const file of paths) {
    const full = path.join(dir, file);
    if (!(await lstat(full)).isFile()) throw new Error("版本文件必须为常规文件。");
    const data = JSON.parse(await readFile(full, "utf8"));
    if (data.name !== "claude-studio" || ![previous, version].includes(data.version)) throw new Error("候选的应用名称或版本与计划不一致。");
    data.version = version;
    if (file === paths[1]) data.packages[""].version = version;
    await writeFile(full, JSON.stringify(data, null, 2) + "\n");
  }
  await git(dir, "add", "--", ...paths);
  if (await git(dir, "diff", "--cached", "--name-only"))
    await git(dir, "commit", "-m", "Release v" + version, "--", ...paths);
}

type Update = (patch: Partial<ReleaseProgress>) => void;

async function integrate(input: ReleaseInput, dir: string, base: string, official: boolean, guard: () => void) {
  // The clone has its own config, index and checkout. Borrow local objects
  // for unpushed module tips. Never stage files from a live worktree.
  for (const key of ["user.name", "user.email"])
    await git(dir, "config", key, await git(input.root, "config", "--get", key));
  await git(dir, "checkout", "--detach", base);
  for (const commit of new Set(input.commits)) {
    if (await git(dir, "cat-file", "-t", commit) !== "commit") throw new Error("验收对象必须是 Git 提交。");
    guard();
    try {
      await git(dir, "merge", "--no-ff", "--no-edit", "-m", "Integrate " + commit, commit);
    } catch {
      const conflict = await git(dir, "diff", "--name-only", "--diff-filter=U");
      throw new Error("模块 " + commit.slice(0, 10) + " 合并失败，请拆分或修正后重验。" + conflict.slice(0, 300));
    }
  }
  if (!(await git(dir, "diff", "--name-only", base, "HEAD"))) throw new Error("所选模块没有可发布的新改动。");
  if (official) {
    if (await git(dir, "diff", "--name-only", base, "HEAD", "--", ".github/workflows"))
      throw new Error("候选修改了发布工作流，请先独立审查和合入工作流。");
    guard();
    await versionCommit(dir, input.version, base);
  }
  await git(dir, "diff", "--check", base, "HEAD");
  if (await git(dir, "status", "--porcelain")) throw new Error("候选工作树仍有未提交改动。");
  return git(dir, "rev-parse", "HEAD");
}

async function release(input: ReleaseInput, temp: string, state: ReleaseProgress, update: Update, guard: () => void) {
  const { root, remote, target, version, key, commits, excludedCommits = [] } = input;
  const official = studio.test(remote);
  const branch = "studio/candidates/" + key;
  if (!/^[\w-]{1,80}$/.test(key) || !branchName.test(target) || target.startsWith("studio/candidates/") ||
      !commits.length || ![...commits, ...excludedCommits].every(value => sha.test(value)) ||
      (input.expectedBase && !sha.test(input.expectedBase)) || (official && (target !== "main" || !/^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/.test(version))))
    throw new Error("发布批次、目标分支、版本或验收提交无效。");
  guard();
  if (realpathSync(await git(root, "rev-parse", "--show-toplevel")) !== realpathSync(root)) throw new Error("项目目录必须是仓库根目录。");
  await git(root, "check-ref-format", "refs/heads/" + target);
  await binding(root, remote);
  const dir = path.join(temp, "candidate");
  await git(temp, "clone", "--shared", "--no-checkout", "--no-tags", "--", root, dir);
  await git(dir, "remote", "set-url", "origin", remote);
  const head = "refs/heads/" + target, ref = "refs/heads/" + branch, tag = "refs/tags/v" + version;
  const remoteState = async () => {
    await binding(root, remote);
    await binding(dir, remote);
    const lines = await git(dir, "ls-remote", "--refs", "origin", head, ref, ...(official ? [tag] : []));
    const refs = new Map(lines.split("\n").map(line => {
      const [hash, name] = line.split("\t");
      return [name, hash];
    }));
    const live = refs.get(head);
    if (!live || !sha.test(live)) throw new Error("远端目标分支不存在。");
    return { live, remoteCandidate: refs.get(ref), tag: refs.get(tag) };
  };
  const first = await remoteState();
  const base = state.base ?? input.expectedBase ?? first.live;
  if (!sha.test(base) || (input.expectedBase && input.expectedBase !== base) ||
      (first.live !== base && first.live !== state.candidate)) throw new Error("远端基线已变化，请基于最新版本重新验收。");
  if (first.remoteCandidate && first.remoteCandidate !== state.candidate)
    throw new Error("候选分支已存在或发生变化，不能覆盖，请核对原批次。");
  if (first.tag && first.tag !== state.candidate) throw new Error("此版本标签已存在，请核对发布记录。");
  update({ base, stage: "building", detail: "正在核对基线和入选模块。" });
  await git(dir, "fetch", "--no-tags", "--no-recurse-submodules", "origin", head, ...(first.remoteCandidate ? [ref] : []));
  const ancestor = async (a: string, b: string) => (await git(dir, "merge-base", a, b)) === a;
  for (const excluded of excludedCommits) {
    if (await ancestor(excluded, base)) throw new Error("目标分支已含延期或排除的改动，请先审查修正提交。");
    for (const commit of commits)
      if (await ancestor(excluded, commit)) throw new Error("入选模块含有延期或排除的提交，请先拆分。");
  }
  if (!first.remoteCandidate && (state.runId || state.dispatched || state.integrated))
    throw new Error("已验证的候选分支已被删除，请核对原批次。");
  const candidate = first.remoteCandidate ?? await integrate(input, dir, base, official, guard);
  if (!(await ancestor(base, candidate))) throw new Error("目标分支无法快进至此候选。");
  for (const commit of commits) if (!(await ancestor(commit, candidate))) throw new Error("候选缺少入选模块。");
  update({ candidate, detail: "已试合并并检查候选，正在核对远端分支。" });
  if (!first.remoteCandidate) {
    const current = await remoteState();
    if (current.live !== base || current.remoteCandidate || current.tag) throw new Error("远端已变化，停止推送候选。");
    guard();
    await git(dir, "push", "--no-follow-tags", "--force-with-lease=" + ref + ":", "origin", candidate + ":" + ref);
  }
  const check = async (settled = false) => {
    const current = await remoteState();
    if (current.remoteCandidate !== candidate || (current.tag && current.tag !== candidate) ||
        (current.live !== base && current.live !== candidate) || (state.integrated && current.live !== candidate))
      throw new Error("远端基线、候选或版本标签已变化，必须重新核对。");
    if (!settled) guard();
    return current;
  };
  await check();
  if (!official) {
    update({ stage: "ready", detail: "候选已推送到 " + branch + "，项目未绑定正式发布流程，请在仓库中确认后续步骤。" });
    return;
  }
  await buildAndPublish({
    input, temp, branch, candidate, state, update, guard,
    gh: args => command(temp, "gh", args),
    check,
    fastForward: async () => {
      const { live } = await check();
      if (live !== candidate) {
        // base is an ancestor (verified above). The lease additionally
        // rejects a concurrent deletion or reset, even to an older ancestor.
        guard();
        await git(dir, "push", "--no-follow-tags", "--force-with-lease=" + head + ":" + base, "origin", candidate + ":" + head);
      }
      update({ integrated: true, detail: "已快进目标分支，正在复核发布授权。" });
    },
  });
}

/** One in-flight attempt per binding. Persist evidence before network
 * operations so recovery can distinguish an uncertain receipt from new work. */
export async function runRelease(input: ReleaseInput, guard: () => void, progress: (state: ReleaseProgress) => void): Promise<ReleaseProgress> {
  const lock = JSON.stringify([studio.test(input.remote) ? "official" : input.remote, input.target]);
  const { previous, publish: _publish, ...plan } = input;
  const fingerprint = createHash("sha256").update(JSON.stringify(plan, Object.keys(plan).sort())).digest("hex");
  if (active.has(lock)) return { stage: "failed", detail: "该仓库已有发布任务在运行。" };
  if (previous?.fingerprint && previous.fingerprint !== fingerprint)
    return { stage: "failed", detail: "发布范围已修改，请创建新批次并重新验收。" };
  const state: ReleaseProgress = { ...(previous?.fingerprint ? previous : {}), stage: "building", detail: "", fingerprint };
  const update: Update = patch => {
    Object.assign(state, patch);
    progress({ ...state });
  };
  active.add(lock);
  let temp: string | undefined;
  try {
    guard();
    temp = await mkdtemp(path.join(os.tmpdir(), "studio-integration-"));
    await release(input, temp, state, update, guard);
  } catch (error) {
    state.stage = "failed";
    state.detail = (error instanceof Error ? error.message : "发布未完成，请核对状态。").slice(0, 500);
    try { progress({ ...state }); } catch { /* ownership or revision changed */ }
  } finally {
    active.delete(lock);
    if (temp) await rm(temp, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
  return state;
}
