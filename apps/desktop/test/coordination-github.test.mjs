import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { runRelease } from "../src/main/coordinationGit.ts";
import { gzipSync } from "node:zlib";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildAndPublish } from "../src/main/coordinationGithub.ts";

const hash = (data, method = "sha256") => createHash(method).update(data).digest(method === "sha512" ? "base64" : "hex");
function service(t, repo) {
  const temp = mkdtempSync(path.join(os.tmpdir(), "studio-build-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  let candidate = "b".repeat(40);
  const branch = "studio/candidates/batch-1", version = "2.6.1";
  const records = [];
  let workflow, release, tag, paused = false, live = "a".repeat(40);
  const flags = {};
  const call = async args => {
    const [command, op] = args;
    records.push(command + " " + op);
    const field = key => args[args.indexOf(key) + 1];
    if (command === "api" && op !== "--method") {
      if (release && flags.lag) {
        const phase = !release.draft ? "published" : release.assets.length ? "uploaded" : "created";
        if (flags.lag.delete(phase)) {
          if (flags.pauseAt === phase) paused = true;
          if (phase === "created") return "[]";
          return JSON.stringify([{ ...release, draft: true, assets: phase === "uploaded" ? release.assets.slice(0, 2) : release.assets }]);
        }
      }
      return JSON.stringify(release ? [release] : []);
    }
    if (command === "workflow") {
      if (repo) candidate = repo("rev-parse", branch);
      assert.equal(args[2], "coordination-build.yml");
      assert.equal(field("--ref"), branch);
      assert.ok(args.includes("candidate=" + candidate) && args.includes("version=" + version));
      workflow = { headSha: flags.wrongSha ? "f".repeat(40) : candidate, headBranch: branch, databaseId: 12, status: "completed", conclusion: flags.failed ? "failure" : "success" };
      if (flags.interrupted) throw new Error("transport");
      return "";
    }
    if (command === "run" && op === "list") return JSON.stringify(workflow ? [workflow] : []);
    if (command === "run" && op === "download") {
      assert.equal(args[2], "12");
      const windows = field("--name") === "windows", dir = field("--dir");
      const prefix = "StarweaveStudio-" + version + "-mac-universal";
      const names = windows ? ["StarweaveStudio-Setup-" + version + ".exe"] : [prefix + ".zip", prefix + ".dmg"];
      mkdirSync(dir, { recursive: true });
      const files = names.map(name => {
        const data = Buffer.from("installer-" + name);
        writeFileSync(path.join(dir, name), data);
        const sizes = [flags.wrongMap ? 1 : data.length];
        writeFileSync(path.join(dir, name + ".blockmap"), gzipSync(JSON.stringify({ version: "2", files: [{ offset: 0, checksums: ["sample"], sizes }] })));
        return { url: name, sha512: hash(data, "sha512"), size: data.length };
      });
      writeFileSync(path.join(dir, windows ? "latest.yml" : "latest-mac.yml"),
        JSON.stringify({ version, files, path: names[0], sha512: flags.wrongManifest ? "wrong" : files[0].sha512 }));
      return "";
    }
    if (command === "release" && op === "create") {
      assert.ok(args.includes("--draft"));
      assert.equal(field("--target"), candidate);
      assert.ok(readFileSync(field("--notes-file"), "utf8").includes("用户确认的发布说明"));
      release = { id: 123, tag_name: "v" + version, target_commitish: candidate, prerelease: false, draft: true, assets: [] };
      return "";
    }
    if (command === "release" && op === "upload") {
      assert.ok(!args.includes("--clobber"));
      for (const filename of args.slice(5)) {
        const data = readFileSync(filename);
        release.assets.push({ name: path.basename(filename), size: data.length, digest: "sha256:" + hash(data), state: "uploaded" });
      }
      if (flags.wrongAsset) release.assets[0].digest = "wrong";
      return "";
    }
    if (command === "api" && op === "--method") {
      assert.equal(args[2], "PATCH");
      assert.equal(repo ? repo("rev-parse", "main") : live, candidate);
      assert.equal(paused, false);
      assert.equal(release.assets.length, 8);
      release.draft = false;
      if (flags.movedMain) live = "a".repeat(40);
      tag = flags.wrongTag ? "x" : candidate;
      if (repo) repo("tag", "v" + version, candidate);
      throw new Error("transport failed after server accepted publication");
    }
    throw new Error("Unmocked request " + command + " " + op);
  };
  const state = { stage: "building" };
  const guard = () => { if (paused) throw new Error("release paused"); };
  return {
    records, flags, state, call,
    resume: () => { paused = false; },
    run: publish => buildAndPublish({
      input: { version, publish, notes: "用户确认的发布说明" }, temp, branch, candidate, state, gh: call, guard,
      check: async (settled) => {
        if (!settled) guard();
        return { live, tag: tag && flags.lag?.delete("tag") ? undefined : tag };
      },
      fastForward: async () => { guard(); live = candidate; state.integrated = true; if (flags.pause) paused = true; },
      update: patch => Object.assign(state, patch),
    }),
  };
}

test("a managed build stops before creating a draft, verifies both platforms, and resumes the exact candidate after interruptions", async t => {
  const f = service(t);
  f.flags.interrupted = true;
  await assert.rejects(f.run(false), /transport/);
  await f.run(false);
  assert.equal(f.state.stage, "ready");
  assert.equal(f.state.runId, 12);
  assert.equal(Object.keys(f.state.assets).length, 8);
  assert.equal(f.state.digest, hash("installer-" + (process.platform === "win32" ? "StarweaveStudio-Setup-2.6.1.exe" : "StarweaveStudio-2.6.1-mac-universal.zip"), "sha512"));
  assert.ok(!f.records.includes("release create"));
  f.flags.pause = true;
  await assert.rejects(f.run(true), /paused/);
  assert.ok(f.state.integrated);
  assert.ok(!f.records.includes("api --method"));
  f.flags.pause = false;
  f.resume();
  await f.run(true);
  assert.equal(f.state.stage, "published");
  await f.run(true);
  for (const key of ["workflow run", "release create", "release upload", "api --method"])
    assert.equal(f.records.filter(name => name === key).length, 1, key);
});

test("wrong candidate, failed checks, malformed manifests, changed assets or a mismatched tag cannot count as published", async t => {
  for (const flag of ["failed", "wrongSha", "wrongManifest", "wrongMap", "wrongAsset", "wrongTag", "movedMain"]) {
    const f = service(t);
    f.flags[flag] = true;
    await assert.rejects(f.run(true));
    assert.notEqual(f.state.stage, "published", flag);
    if (flag !== "wrongTag" && flag !== "movedMain") {
      assert.ok(!f.state.integrated);
      assert.ok(!f.records.includes("api --method"));
    }
  }
});

test("the desktop integrates and versions an accepted tip, then promotes only its verified commit", async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "studio-promotion-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const root = path.join(dir, "source"), bare = path.join(dir, "bare.git");
  const git = (cwd, ...args) => childProcess.execFileSync("git", args, { cwd, encoding: "utf8",
    env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" }, stdio: ["ignore", "pipe", "pipe"] }).trim();
  const repo = (...args) => git(bare, ...args);
  const source = (...args) => git(root, ...args);
  git(dir, "init", "--bare", "-b", "main", bare);
  git(dir, "init", "-b", "main", root);
  source("config", "user.name", "Test");
  source("config", "user.email", "test@example.com");
  source("remote", "add", "origin", bare);
  const pkg = { name: "claude-studio", version: "2.6.0" };
  mkdirSync(path.join(root, "apps/desktop"), { recursive: true });
  writeFileSync(path.join(root, "apps/desktop/package.json"), JSON.stringify(pkg));
  writeFileSync(path.join(root, "apps/desktop/package-lock.json"), JSON.stringify({ ...pkg, packages: { "": pkg } }));
  source("add", "apps");
  source("commit", "-m", "base");
  source("push", "origin", "main");
  const base = repo("rev-parse", "main");
  writeFileSync(path.join(root, "feature"), "accepted");
  source("add", "feature");
  source("commit", "-m", "feature");
  const accepted = source("rev-parse", "HEAD");

  // Only the URL reported to the API is simulated. Git always uses the
  // temporary bare repository with all network transports disabled.
  const remote = "https://github.com/WenzhuoFAN/claude-studio.git";
  const f = service(t, repo);
  const realExec = childProcess.execFile;
  const fake = t.mock.method(childProcess, "execFile", (command, args, options, done) => {
    if (command === "gh") return void f.call(args).then(out => done(null, out), done);
    assert.equal(command, "git");
    options.env.GIT_ALLOW_PROTOCOL = "file";
    return realExec(command, args.map(arg => arg === remote ? bare : arg), options, (error, out) => {
      done(error, args.includes("get-url") && out.trim() === bare ? remote : out);
    });
  });
  syncBuiltinESMExports();
  t.after(() => { fake.mock.restore(); syncBuiltinESMExports(); });
  const plan = { root, remote, target: "main", expectedBase: base, commits: [accepted],
    key: "batch-1", version: "2.6.1", notes: "用户确认的发布说明" };
  const run = (publish, previous) => runRelease({ ...plan, publish, previous }, () => {}, () => {});
  const candidate = await run(false);
  assert.equal(candidate.stage, "ready", candidate.detail);
  assert.equal(repo("rev-parse", "main"), base);
  const result = await run(true, candidate);
  assert.equal(result.stage, "published", result.detail);
  assert.equal(repo("rev-parse", "main"), candidate.candidate);
  assert.equal(repo("rev-parse", "v2.6.1"), candidate.candidate);
  assert.equal(JSON.parse(repo("show", "main:apps/desktop/package.json")).version, "2.6.1");
  assert.equal(JSON.parse(repo("show", "main:apps/desktop/package-lock.json")).packages[""].version, "2.6.1");
  assert.equal(source("rev-parse", "HEAD"), accepted);
  assert.equal((await run(true, result)).stage, "published");
  assert.equal(f.records.filter(name => name === "api --method").length, 1);
});

test("lagging release and tag reads never repeat a create, upload or publish", async t => {
  const f = service(t);
  f.flags.lag = new Set(["created", "uploaded", "published", "tag"]);
  await f.run(true);
  assert.equal(f.state.stage, "published");
  assert.equal(f.flags.lag.size, 0);
  for (const key of ["release create", "release upload", "api --method"])
    assert.equal(f.records.filter(name => name === key).length, 1, key);
});

test("a pause while waiting for GitHub to list the draft prevents every further write", async t => {
  const f = service(t);
  f.flags.lag = new Set(["created"]);
  f.flags.pauseAt = "created";
  await assert.rejects(f.run(true), /paused/);
  assert.equal(f.records.filter(name => name === "release create").length, 1);
  assert.ok(!f.records.includes("release upload") && !f.records.includes("api --method") && !f.state.integrated);
});
