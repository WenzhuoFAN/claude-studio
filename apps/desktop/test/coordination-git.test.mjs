import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { registeredTree, createModuleTree, runRelease } from "../src/main/coordinationGit.ts";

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
