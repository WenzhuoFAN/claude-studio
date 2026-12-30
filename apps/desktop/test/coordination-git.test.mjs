import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { registeredTree, createModuleTree, dropCandidates, refreshTarget, removeModuleTree, runRelease } from "../src/main/coordinationGit.ts";

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const noop = () => {};
function fixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "studio coordination-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const root = path.join(dir, "project"), remote = path.join(dir, "remote.git");
  git(dir, "init", "--bare", "-b", "main", remote);
  git(dir, "init", "-b", "main", root);
  git(root, "config", "user.name", "Test");
  git(root, "config", "user.email", "test@example.com");
  git(root, "remote", "add", "origin", remote);
  const commit = (cwd, file, contents) => {
    writeFileSync(path.join(cwd, file), contents + "\n");
    git(cwd, "add", "--", file);
    git(cwd, "commit", "-m", contents);
    return git(cwd, "rev-parse", "HEAD");
  };
  const base = commit(root, "initial", "base");
  git(root, "push", "origin", "main");
  const module = async name => {
    const cwd = path.join(dir, name);
    await createModuleTree(root, cwd, "studio/" + name);
    return cwd;
  };
  const input = { root, remote, expectedBase: base, version: "1.2.4", key: "batch-9", target: "main", notes: "test", publish: false };
  return { dir, root, remote, commit, base, module, input };
}

test("registered worktrees belong to this exact repository, path and checked-out branch", async t => {
  const { dir, root, module } = fixture(t);
  const worker = await module("a");
  assert.ok(registeredTree(root, worker, "studio/a"));
  assert.ok(registeredTree(root, worker, "studio/a", git(worker, "rev-parse", "HEAD")));
  assert.ok(!registeredTree(root, worker, "studio/a", "0".repeat(40)));
  assert.ok(!registeredTree(root, root, "main"));
  assert.ok(!registeredTree(root, worker, "studio/b"));
  assert.ok(!registeredTree(fixture(t).root, worker, "studio/a"));
  git(worker, "switch", "--detach");
  assert.ok(!registeredTree(root, worker, "studio/a"));
  const occupied = path.join(dir, "existing");
  mkdirSync(occupied);
  writeFileSync(path.join(occupied, "keep"), "preserve");
  await assert.rejects(() => createModuleTree(root, occupied, "new"));
  assert.ok(existsSync(path.join(occupied, "keep")));
  await assert.rejects(() => createModuleTree(root, path.join(dir, "other"), "--force"));
});

test("candidate integrates selected module heads only, keeps user edits, resumes without another push", async t => {
  const { root, remote, module, commit, base, input } = fixture(t);
  const first = await module("first"), second = await module("second"), later = await module("later");
  const commits = [commit(first, "one", "one"), commit(second, "two", "two")];
  const excludedCommits = [commit(later, "later", "deferred")];
  writeFileSync(path.join(root, "initial"), "personal edits");
  git(root, "add", "initial");
  writeFileSync(path.join(first, "private"), "uncommitted");
  const args = { ...input, commits, excludedCommits };
  const state = await runRelease(args, noop, noop);
  assert.equal(state.stage, "ready", state.detail);
  assert.equal(git(root, "show", ":initial"), "personal edits");
  assert.equal(git(remote, "rev-parse", "main"), base);
  assert.equal(git(remote, "rev-parse", "studio/candidates/batch-9"), state.candidate);
  assert.equal(git(remote, "ls-tree", "-r", "--name-only", state.candidate), "initial\none\ntwo");
  for (const sha of commits) git(remote, "merge-base", "--is-ancestor", sha, state.candidate);
  const rerun = await runRelease({ ...args, previous: state, publish: true }, noop, noop);
  assert.equal(rerun.stage, "ready", rerun.detail);
  assert.equal(rerun.candidate, state.candidate);
  assert.equal(git(remote, "rev-parse", "main"), base);
  assert.equal((await runRelease({ ...args, previous: state, commits: [commits[1]] }, noop, noop)).stage, "failed");
  commit(root, "initial", "new baseline");
  git(root, "push", "origin", "main");
  assert.equal((await runRelease({ ...args, previous: state }, noop, noop)).stage, "failed");
});

test("release refuses excluded ancestry, integration conflicts, push URL changes and a late pause", async t => {
  const { root, remote, module, commit, input } = fixture(t);
  const first = await module("first"), second = await module("second");
  const excluded = commit(first, "initial", "exclude");
  const included = commit(first, "additional", "include");
  const other = commit(second, "initial", "conflict");
  const run = (patch, guard = noop, report = noop) => runRelease({ ...input, commits: [included], ...patch }, guard, report);
  assert.equal((await run({ excludedCommits: [excluded] })).stage, "failed");
  assert.equal((await run({ commits: [included, other] })).stage, "failed");
  assert.equal((await run({ commits: ["--all"] })).stage, "failed");
  let paused = false;
  const stopped = await run({}, () => { if (paused) throw new Error("暂停"); }, state => { if (state.candidate) paused = true; });
  assert.equal(stopped.stage, "failed");
  assert.ok(paused);
  git(root, "remote", "set-url", "--push", "origin", fixture(t).remote);
  assert.equal((await run({})).stage, "failed");
  assert.equal(git(remote, "branch", "--list", "studio/*"), "");
});

// The studio publishes from a temporary clone, so the user's own repository does not hear of it.
function releasedElsewhere({ dir, remote, commit }) {
  const other = path.join(dir, "publisher");
  git(dir, "clone", "-q", remote, other);
  git(other, "config", "user.name", "Test");
  git(other, "config", "user.email", "test@example.com");
  const tip = commit(other, "released", "previous batch");
  git(other, "push", "-q", "origin", "main");
  return tip;
}

test("the next batch starts at the released branch without touching the user's checkout", async t => {
  const f = fixture(t);
  const { dir, root, base } = f;
  const tip = releasedElsewhere(f);
  writeFileSync(path.join(root, "initial"), "personal edits");
  git(root, "tag", "mine");
  assert.equal(git(root, "rev-parse", "origin/main"), base);
  const cwd = path.join(dir, "next");
  assert.equal(await createModuleTree(root, cwd, "studio/modules/next", "main", true), 0);
  assert.equal(git(cwd, "rev-parse", "HEAD"), tip);
  assert.ok(existsSync(path.join(cwd, "released")));
  assert.equal(git(root, "rev-parse", "origin/main"), tip);
  assert.equal(git(root, "rev-parse", "HEAD"), base);
  assert.equal(git(root, "status", "--porcelain"), "M initial");
  assert.ok(!existsSync(path.join(root, ".git", "FETCH_HEAD")));
});

test("unpushed commits stay in a module without a release plan and are counted when one leaves them out", async t => {
  const { dir, root, base, commit } = fixture(t);
  const local = commit(root, "draft", "not pushed");
  const a = path.join(dir, "a"), b = path.join(dir, "b");
  assert.equal(await createModuleTree(root, a, "studio/modules/a", "main"), 0);
  assert.equal(git(a, "rev-parse", "HEAD"), local);
  assert.equal(await createModuleTree(root, b, "studio/modules/b", "main", true), 1);
  assert.equal(git(b, "rev-parse", "HEAD"), base);
});

test("an unreachable remote or a repository without one falls back to what is known locally", async t => {
  const { dir, root, base } = fixture(t);
  git(root, "remote", "set-url", "origin", path.join(dir, "gone.git"));
  assert.equal(await refreshTarget(root, "main"), false);
  assert.equal(await refreshTarget(root, "--upload-pack=x"), false);
  const cwd = path.join(dir, "offline");
  await createModuleTree(root, cwd, "studio/modules/offline", "main", true);
  assert.equal(git(cwd, "rev-parse", "HEAD"), base);
  git(root, "remote", "remove", "origin");
  await createModuleTree(root, path.join(dir, "local"), "studio/modules/local", "main", true);
});

test("only a clean and released module tree is removed, with its branch", async t => {
  const { dir, root, commit, base } = fixture(t);
  const make = async name => {
    const tree = { dir: path.join(dir, name), branch: "studio/modules/" + name, start: base };
    await createModuleTree(root, tree.dir, tree.branch, "main", true);
    return tree;
  };
  const untouched = await make("untouched"), dirty = await make("dirty"), open = await make("open"), done = await make("done");
  writeFileSync(path.join(dirty.dir, "note"), "not committed");
  commit(open.dir, "open", "not released");
  const tip = commit(done.dir, "done", "released");
  git(root, "push", "-q", "origin", tip + ":main");
  await refreshTarget(root, "main");
  const exclude = path.join(root, ".git", "info", "exclude");
  writeFileSync(exclude, "node_modules\n.env\n");
  mkdirSync(path.join(untouched.dir, "node_modules"));
  for (const file of ["node_modules/x", ".env"]) writeFileSync(path.join(untouched.dir, file), "x");
  assert.equal(await removeModuleTree(root, untouched, "main"), false, "ignored, but nobody can make it again");
  rmSync(path.join(untouched.dir, ".env"));
  assert.equal(await removeModuleTree(root, untouched, "main"), true);
  assert.equal(await removeModuleTree(root, done, "main"), true);
  assert.equal(await removeModuleTree(root, dirty, "main"), false);
  assert.equal(await removeModuleTree(root, open, "main"), false);
  // A branch the studio did not make is never deleted.
  const own = { dir: path.join(dir, "own"), branch: "feature", start: base };
  git(root, "worktree", "add", "-q", "-b", own.branch, own.dir, base);
  assert.equal(await removeModuleTree(root, own, "main"), false);
  assert.deepEqual([untouched, done, dirty, open, own].map(x => existsSync(x.dir)), [false, false, true, true, true]);
  assert.equal(git(root, "branch", "--list", "--format=%(refname:short)", "studio/modules/*"), "studio/modules/dirty\nstudio/modules/open");
});

test("candidate branches go once published or abandoned, an unknown or current one stays", async t => {
  const { root, remote, commit, base } = fixture(t);
  const push = (key, sha) => git(root, "push", "-q", "origin", sha + ":refs/heads/studio/candidates/" + key);
  const published = commit(root, "a", "a"), abandoned = commit(root, "b", "b"), foreign = commit(root, "c", "c");
  push("published", published);
  push("abandoned", abandoned);
  push("foreign", foreign);
  push("current", abandoned);
  git(root, "push", "-q", "origin", published + ":refs/tags/v1.2.3");
  assert.equal(await dropCandidates(root, remote, [abandoned], "current"), 2);
  assert.equal(git(remote, "branch", "--list", "--format=%(refname:short)"), "main\nstudio/candidates/current\nstudio/candidates/foreign");
  assert.equal(git(remote, "rev-parse", "main"), base);
  assert.equal(await dropCandidates(root, remote, [], "current"), 0);
  await assert.rejects(dropCandidates(root, "https://github.com/team/other.git", [foreign]), /origin/);
});
