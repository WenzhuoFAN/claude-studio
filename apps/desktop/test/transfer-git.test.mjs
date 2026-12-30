import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { checkWorktrees, readGitStatus, repairWorktrees, restoreGit, scanCode, selectCode, validateGit, validateLink, writeBundle } from "../src/main/transferGit.ts";

function fixture(t, git = true) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "studio transfer-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const source = path.join(dir, "源 project"), dest = path.join(dir, "dest"), bundle = path.join(dir, "transfer.bundle");
  mkdirSync(source);
  mkdirSync(dest);
  const command = (cwd) => (...args) => execFileSync("git", ["--no-optional-locks", ...args], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]
  }).trimEnd().replace(/\r\n/g, "\n");
  const src = command(source), dst = command(dest);
  if (git) {
    src("init", "-b", "main");
    src("config", "user.name", "Test");
    src("config", "user.email", "test@example.com");
    src("config", "core.autocrlf", "false");
  }
  const write = (name, text) => {
    mkdirSync(path.dirname(path.join(source, name)), { recursive: true });
    writeFileSync(path.join(source, name), text);
  };
  const move = async () => {
    const scan = await scanCode(source);
    for (const { path: name } of await selectCode(source, scan, [])) {
      mkdirSync(path.dirname(path.join(dest, name)), { recursive: true });
      copyFileSync(path.join(source, name), path.join(dest, name));
    }
    await writeBundle(source, bundle, scan.git);
    await restoreGit(dest, bundle, validateGit(JSON.parse(JSON.stringify(scan.git))));
    return scan;
  };
  return { dir, source, dest, bundle, src, dst, command, write, move };
}

test("moves unpushed refs, all stashes, staged and unstaged versions, deletions and bytes without touching the source", async t => {
  const { source, dest, src, dst, write, move } = fixture(t);
  write(".gitignore", "ignored/\n.env\n");
  write("file", "base\n");
  write("deleted", "base\n");
  src("add", ".");
  src("commit", "-m", "base");
  src("branch", "topic/本地");
  src("tag", "-a", "-m", "tag", "v1");
  for (const label of ["first", "second"]) {
    write("file", label);
    src("stash", "push", "-m", label);
  }
  src("commit", "--allow-empty", "-m", "not pushed");
  src("remote", "add", "origin", "https://user:secret-token@example.com/fake");
  write(".git/hooks/pre-commit", "secret-hook");
  write("file", "staged\n");
  src("add", "file");
  write("file", "unstaged\r\n");
  rmSync(path.join(source, "deleted"));
  write("new", "new file");
  write("ignored/private", "do not transfer");
  write(".env", "test-api-key");
  const gitFile = name => readFileSync(path.join(source, ".git", name));
  const index = gitFile("index"), refs = src("show-ref"), before = src("status", "--porcelain");
  const scan = await move();
  assert.equal(scan.git.branch, "main");
  assert.equal(scan.git.commit, src("rev-parse", "HEAD"));
  assert.ok(scan.git.changes.some(change => change.includes("deleted")));
  assert.deepEqual(gitFile("index"), index);
  assert.equal(src("show-ref"), refs);
  assert.equal(src("status", "--porcelain"), before);
  assert.equal(dst("show-ref"), refs);
  assert.equal(dst("stash", "list", "--format=%H"), src("stash", "list", "--format=%H"));
  assert.equal(dst("show", ":file"), "staged");
  assert.equal(dst("status", "--porcelain"), before);
  assert.equal(readFileSync(path.join(dest, "file"), "utf8"), "unstaged\r\n");
  assert.equal(dst("remote"), "");
  for (const name of [".env", "ignored/private", ".git/hooks/pre-commit", "deleted"]) assert.equal(existsSync(path.join(dest, name)), false);
  assert.deepEqual(scan.optional.find(f => f.path === ".env"), { path: ".env", size: 12, secret: true });
  const selected = await selectCode(source, scan, scan.optional.filter(f => !f.secret).map(f => f.path));
  assert.ok(selected.some(f => f.path === "ignored/private"));
  assert.ok(!selected.some(f => f.path === ".env"));
  await assert.rejects(selectCode(source, scan, ["../unlisted"]), /清单/);
});

test("restoring Git does not read the destination user's global config", async t => {
  const { dir, source, dest, bundle, src, dst } = fixture(t);
  src("commit", "--allow-empty", "-m", "portable");
  const { git } = await scanCode(source);
  await writeBundle(source, bundle, git);
  const home = process.env.HOME;
  writeFileSync(path.join(dir, ".gitconfig"), "[invalid config\n");
  process.env.HOME = dir;
  try {
    await restoreGit(dest, bundle, git);
  } finally {
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
  }
  assert.equal(dst("rev-parse", "HEAD"), git.commit);
});

test("keeps an unborn Git branch and a staged file without any local commit", async t => {
  const { write, src, dst, move } = fixture(t);
  write("first", "initial");
  src("add", "first");
  await move();
  assert.equal(dst("branch", "--show-current"), "main");
  assert.equal(dst("status", "--porcelain"), "A  first");
});

test("restores detached HEAD without attaching it to a branch", async t => {
  const { src, dst, move } = fixture(t);
  src("commit", "--allow-empty", "-m", "empty");
  src("switch", "--detach");
  src("commit", "--allow-empty", "-m", "detached");
  await move();
  assert.equal(dst("branch", "--show-current"), "");
  assert.equal(dst("rev-parse", "HEAD"), src("rev-parse", "HEAD"));
});

test("blocks uncommitted and unmerged coordination worktrees, including trees absent from the chat list", async t => {
  const { dir, source, src, command } = fixture(t);
  src("commit", "--allow-empty", "-m", "empty");
  const other = path.join(dir, "module");
  src("worktree", "add", "-b", "studio/modules/foo", other);
  await checkWorktrees(source, [source, other]);
  writeFileSync(path.join(other, "wip"), "work");
  await assert.rejects(checkWorktrees(source, []), /module.*未提交/);
  const module = command(other);
  module("add", "wip");
  module("commit", "-m", "unfinished");
  await assert.rejects(checkWorktrees(source, [other]), /module.*未合并/);
  src("merge", "--ff-only", "studio/modules/foo");
  await checkWorktrees(source, [other]);
});

test("non-Git scans list skipped dependencies, isolate secrets and never follow links", async t => {
  const { source, write } = fixture(t, false);
  write("index.html", "site");
  write("node_modules/lib/index.js", "library");
  write("node_modules/lib/.env.local", "private");
  write("key.pem", "secret");
  assert.equal(await readGitStatus(source), undefined);
  const scan = await scanCode(source);
  assert.deepEqual(scan.files.map(f => f.path), ["index.html"]);
  assert.ok(scan.excluded.some(x => x.includes("node_modules")));
  assert.ok(scan.optional.some(f => f.path === "key.pem" && f.secret));
  const selected = await selectCode(source, scan, scan.optional.filter(f => !f.secret).map(f => f.path));
  assert.ok(!selected.some(f => f.path.includes(".env")));
  if (process.platform !== "win32") {
    symlinkSync("..", path.join(source, "out"));
    const again = await scanCode(source);
    assert.deepEqual(again.files.map(f => f.path), ["index.html"]);
    assert.ok(again.warnings.some(w => /不会带走.*项目外面.*out/.test(w)));
  }
});

test("a tracked source tree with the Xcode cache name stays in the default selection", async t => {
  const { source, src, write } = fixture(t);
  write("code/.derivedData/example.swift", "source");
  src("add", ".");
  src("commit", "-m", "tracked");
  write("local/.derivedData/Logs/session.log", "generated");
  const scan = await scanCode(source);
  assert.deepEqual(scan.files.map(f => f.path), ["code/.derivedData/example.swift"]);
  assert.deepEqual(scan.optional.map(f => f.path), ["local/.derivedData/"]);
});

test("custom Xcode build locations keep source and exported products, with intermediate and module caches optional", async t => {
  const { source, write } = fixture(t, false);
  const caches = ["Build/Intermediates.noindex", "ModuleCache.noindex", "CompilationCache.noindex",
    "SDKStatCaches.noindex", "SDKExplicitPrecompiledModules", "Index.noindex"];
  for (const dir of caches) write("build/dd/" + dir + "/cache", "cache");
  write("build/main.swift", "source");
  write("build/dd/Build/Products/keep.txt", "export");
  const scan = await scanCode(source);
  assert.deepEqual(scan.optional.map(o => o.path).sort(), caches.map(dir => "build/dd/" + dir + "/").sort());
  assert.deepEqual(scan.files.map(f => f.path).sort(), ["build/dd/Build/Products/keep.txt", "build/main.swift"]);
});

const posix = { skip: process.platform === "win32" };
const mentions = (scan, reason, name) => scan.warnings.some(w => w.includes(reason) && w.includes(name));

test("one odd file never blocks a project, links inside it move and everything left behind is named", posix, async t => {
  const { dir, source, write } = fixture(t, false);
  const cache = path.join(dir, "build cache");
  mkdirSync(cache);
  write("app/main.swift", "print(1)");
  write("app/.build~/debug/app.o", "object");
  symlinkSync(cache, path.join(source, "app/.build~/cache"));
  symlinkSync(cache, path.join(source, "app/shared"));
  write("Lib.framework/Versions/A/Lib", "binary");
  symlinkSync("A", path.join(source, "Lib.framework/Versions/Current"));
  symlinkSync("Versions/Current/Lib", path.join(source, "Lib.framework/Lib"));
  symlinkSync(path.join(source, "app/main.swift"), path.join(source, "entry.swift"));
  symlinkSync("missing/../../outside", path.join(source, "tricky"));
  write("Icon\r", "");
  write("为什么?.md", "note");
  write(".DS_Store", "finder");
  execFileSync("mkfifo", [path.join(source, "pipe")]);
  const scan = await scanCode(source);
  assert.deepEqual(scan.files.filter(f => !f.link).map(f => f.path).sort(), ["Lib.framework/Versions/A/Lib", "app/main.swift"]);
  assert.deepEqual(scan.files.filter(f => f.link).map(f => [f.path, f.link]).sort(), [
    ["Lib.framework/Lib", "Versions/Current/Lib"], ["Lib.framework/Versions/Current", "A"], ["entry.swift", "app/main.swift"]]);
  assert.deepEqual(scan.optional.map(f => f.path), ["app/.build~/"]);
  assert.ok(scan.excluded.includes("app/.build~/"));
  for (const name of ["app/.build~/cache", "app/shared", "tricky"]) assert.ok(mentions(scan, "项目外面", name), name);
  for (const name of ["Icon\r", "为什么?.md"]) assert.ok(mentions(scan, "改名", name), name);
  assert.ok(mentions(scan, "普通文件", "pipe"));
  assert.ok(!JSON.stringify(scan).includes("DS_Store"));
  const chosen = await selectCode(source, scan, ["app/.build~/"]);
  assert.deepEqual(chosen.slice(scan.files.length).map(f => f.path), ["app/.build~/debug/app.o"]);
});

test("a folder without read permission is named instead of ending the scan", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async t => {
  const { source, write } = fixture(t, false);
  write("a", "a");
  write("locked/b", "b");
  write("c", "c");
  chmodSync(path.join(source, "locked"), 0);
  chmodSync(path.join(source, "c"), 0);
  try {
    const scan = await scanCode(source);
    assert.deepEqual(scan.files.map(f => f.path), ["a"]);
    assert.ok(mentions(scan, "读取权限", "locked/") && mentions(scan, "读取权限", "c"));
  } finally { chmodSync(path.join(source, "locked"), 0o700); }
});

test("repositories in subfolders and submodules bring their own history, a build folder that Git does not ignore is optional", async t => {
  const { dir, source, src, command, write } = fixture(t);
  const library = path.join(dir, "library");
  mkdirSync(library);
  const make = (folder, file) => {
    const git = command(folder);
    git("init", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    writeFileSync(path.join(folder, file), "one");
    git("add", ".");
    git("commit", "-m", "base");
    return git;
  };
  make(library, "lib.c");
  write("readme", "root");
  src("add", ".");
  src("-c", "protocol.file.allow=always", "submodule", "add", library, "vendor/lib");
  src("commit", "-m", "with a submodule");
  write("app/.gitignore", "dist/\n");
  const app = make(path.join(source, "app"), "app.js");
  write("app/dist/bundle.js", "built");
  write("app/new.js", "not committed");
  write(".build-ios/x.o", "object");
  const scan = await scanCode(source);
  assert.deepEqual(scan.repos.map(r => r.path).sort(), ["app", "vendor/lib"]);
  assert.equal(scan.repos.find(r => r.path === "app").git.commit, app("rev-parse", "HEAD"));
  assert.equal(scan.git.commit, src("rev-parse", "HEAD"));
  assert.deepEqual(scan.files.map(f => f.path).sort(), [".gitmodules", "app/.gitignore", "app/app.js", "app/new.js", "readme", "vendor/lib/lib.c"]);
  assert.deepEqual(scan.optional.map(f => f.path).sort(), [".build-ios/", "app/dist/"]);
  assert.deepEqual(scan.warnings, []);
});

test("without a usable history the files still move and the reason is shown", async t => {
  const { dir, source, src, command, write } = fixture(t);
  write("a", "1");
  src("add", ".");
  src("commit", "-m", "one");
  src("commit", "--allow-empty", "-m", "two");
  const shallow = path.join(dir, "shallow");
  execFileSync("git", ["clone", "-q", "--depth", "1", pathToFileURL(source).href, shallow]);
  const top = await scanCode(shallow);
  assert.equal(top.git, undefined);
  assert.deepEqual(top.files.map(f => f.path), ["a"]);
  assert.ok(top.warnings.some(w => /这个项目.*历史带不走.*浅克隆/.test(w)));
  renameSync(shallow, path.join(source, "copy"));
  const nested = await scanCode(source);
  assert.ok(nested.git && !nested.repos.length);
  assert.ok(nested.warnings.some(w => /「copy」.*浅克隆/.test(w)));
  write("part/b", "2");
  const part = await scanCode(path.join(source, "part"));
  assert.deepEqual(part.files.map(f => f.path), ["b"]);
  assert.ok(part.warnings.some(w => /上级目录的仓库/.test(w)));
});

test("a package cannot smuggle in a link that leaves the project", () => {
  assert.deepEqual(validateLink({ path: "a/b", target: "../c" }), { path: "a/b", target: "../c" });
  for (const target of ["", "..", "../..", "../../x", "/etc", "x/../../y", "./x", "c/", "..\\..\\x", "../.git/hooks", 7, undefined])
    assert.throws(() => validateLink({ path: "a/b", target }), undefined, String(target));
  assert.throws(() => validateLink({ path: "../a", target: "b" }));
  assert.throws(() => validateLink({ path: ".git/hooks", target: "b" }));
});

test("coordination worktrees follow a repository to its new folder", async t => {
  const { dir, source, src, command } = fixture(t);
  src("commit", "--allow-empty", "-m", "empty");
  const tree = path.join(dir, "module"), moved = path.join(dir, "moved");
  src("worktree", "add", "-b", "studio/modules/foo", tree);
  renameSync(source, moved);
  assert.throws(() => command(tree)("status"));
  await repairWorktrees(moved, [tree]);
  assert.equal(command(tree)("branch", "--show-current"), "studio/modules/foo");
  mkdirSync(source);
  await assert.rejects(repairWorktrees(source, [tree]), /同一个 Git 仓库/);
  src("init", "-b", "main");
  await assert.rejects(repairWorktrees(source, [tree]), /同一个 Git 仓库/);
  await repairWorktrees(source, []);
});

test("rejects malformed refs and import over an existing Git directory", async t => {
  const { source, dest, bundle, src } = fixture(t);
  src("commit", "--allow-empty", "-m", "empty");
  const { git } = await scanCode(source);
  for (const branch of ["../../other", "a\\b", "branch\nupdate refs/heads/target", "a.lock", "bad:ref", "aux.txt"]) {
    assert.throws(() => validateGit({ ...git, branch }), /Git/);
  }
  await writeBundle(source, bundle, git);
  mkdirSync(path.join(dest, ".git"));
  writeFileSync(path.join(dest, ".git", "keep"), "existing");
  await assert.rejects(restoreGit(dest, bundle, git), /已存在/);
  assert.equal(readFileSync(path.join(dest, ".git", "keep"), "utf8"), "existing");
});

test("the selected ignored directory uses the reviewed list and excludes nested secrets and new files", async t => {
  const { source, write } = fixture(t);
  write(".gitignore", "cache/\n");
  write("cache/a.txt", "ok");
  write("cache/.env.local", "secret");
  const scan = await scanCode(source);
  const choices = scan.optional.map(f => [f.path, f.secret]).sort();
  assert.deepEqual(choices, [["cache/", false], ["cache/.env.local", true]]);
  write("cache/new", "created after review");
  const files = await selectCode(source, scan, ["cache/"]);
  assert.deepEqual(files.map(f => f.path).sort(), [".gitignore", "cache/a.txt"]);
});

test("CLI account files, sessions and raw logs are not part of a project export", async t => {
  const { source, write } = fixture(t, false);
  write(".codex/auth.json", "secret");
  write(".codex/sessions/a.jsonl", "raw");
  write(".claude/projects/foo/log.jsonl", "raw");
  write(".gemini/oauth_creds.json", "token");
  write(".claude/commands/review.md", "project command");
  const scan = await scanCode(source);
  assert.deepEqual(scan.files.map(f => f.path), [".claude/commands/review.md"]);
  assert.equal(scan.optional.length, 0);
});

test("missing registered modules and ignored work in a live tree must be checked", async t => {
  const { dir, source, src, write } = fixture(t);
  write(".gitignore", "node_modules/\nlocal/\n");
  src("add", ".");
  src("commit", "-m", "base");
  const tree = path.join(dir, "module");
  src("worktree", "add", "-b", "studio/modules/ignored", tree);
  mkdirSync(path.join(tree, "node_modules"));
  writeFileSync(path.join(tree, "node_modules", "lib"), "dependency");
  await checkWorktrees(source, [tree]);
  mkdirSync(path.join(tree, "local"));
  writeFileSync(path.join(tree, "local", "note"), "private");
  await assert.rejects(checkWorktrees(source, [tree]), /module.*local/);
  src("worktree", "remove", tree);
  await assert.rejects(checkWorktrees(source, [tree]), /module/);
  await checkWorktrees(source, []);
});

test("cancellation and malformed Git data leave an empty destination unchanged", async t => {
  const { source, dest, bundle, src } = fixture(t);
  src("commit", "--allow-empty", "-m", "empty");
  const { git } = await scanCode(source);
  writeFileSync(bundle, "invalid");
  await assert.rejects(restoreGit(dest, bundle, git), /Git/);
  assert.equal(existsSync(path.join(dest, ".git")), false);
  const stop = new AbortController();
  stop.abort(new Error("cancel"));
  await assert.rejects(restoreGit(dest, bundle, git, stop.signal), /cancel/);
  assert.equal(existsSync(path.join(dest, ".git")), false);
});

test("a moved repo can move back with a new branch, edits, staged deletion and original stash", async t => {
  const { dir, write, src, dst, dest, move, command } = fixture(t);
  write("base", "first");
  src("add", "base");
  src("commit", "-m", "base");
  write("base", "uncommitted");
  src("stash", "push", "-m", "save");
  await move();
  dst("switch", "-c", "return");
  dst("rm", "base");
  writeFileSync(path.join(dest, "added"), "second");
  const next = path.join(dir, "back"), bundle = path.join(dir, "back.bundle");
  const scan = await scanCode(dest);
  mkdirSync(next);
  for (const file of scan.files) copyFileSync(path.join(dest, file.path), path.join(next, file.path));
  await writeBundle(dest, bundle, scan.git);
  await restoreGit(next, bundle, scan.git);
  const published = path.join(dir, "published");
  renameSync(next, published);
  const back = command(published);
  assert.equal(back("branch", "--show-current"), "return");
  assert.equal(back("stash", "list", "--format=%H"), src("stash", "list", "--format=%H"));
  assert.equal(back("status", "--porcelain"), "D  base\n?? added");
  assert.equal(readFileSync(path.join(published, "added"), "utf8"), "second");
  assert.equal(src("status", "--porcelain"), "");
});

test("an export never executes configured Git clean filters", async t => {
  const { source, src, write } = fixture(t);
  write("test.txt", "plain");
  write(".gitattributes", "*.txt filter=unsafe\n");
  src("add", ".");
  src("commit", "-m", "base");
  src("config", "filter.unsafe.clean", "echo ran > ran-unwanted-filter; cat");
  write("test.txt", "dirty");
  await scanCode(source);
  assert.equal(existsSync(path.join(source, "ran-unwanted-filter")), false);
});

test("rejects an out-of-scope bundle reference and retains previously extracted files", async t => {
  const { source, dest, bundle, src } = fixture(t);
  src("commit", "--allow-empty", "-m", "empty");
  src("update-ref", "refs/private/unsafe", "HEAD");
  src("bundle", "create", bundle, "--all");
  const { git } = await scanCode(source);
  writeFileSync(path.join(dest, "safe"), "preserve");
  await assert.rejects(restoreGit(dest, bundle, git), /Git/);
  assert.equal(existsSync(path.join(dest, ".git")), false);
  assert.equal(readFileSync(path.join(dest, "safe"), "utf8"), "preserve");
});

test("source references that cannot be represented on Windows fail before a bundle is published", { skip: process.platform === "win32" }, async t => {
  const { source, src, bundle } = fixture(t);
  src("commit", "--allow-empty", "-m", "empty");
  src("branch", "feature/AUX.txt");
  const { git } = await scanCode(source);
  await assert.rejects(writeBundle(source, bundle, git), /AUX.txt/);
  assert.equal(existsSync(bundle), false);
});
