import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { parseUpdateInfo } from "electron-updater/out/providers/Provider.js";
import type { ReleaseInput, ReleaseProgress } from "../shared/coordination";

const repo = "WenzhuoFAN/claude-studio";
const workflow = "coordination-build.yml";
const site = "https://github.com/" + repo;
type Assets = NonNullable<ReleaseProgress["assets"]>;
interface Context {
  input: ReleaseInput;
  temp: string;
  branch: string;
  candidate: string;
  state: ReleaseProgress;
  update: (patch: Partial<ReleaseProgress>) => void;
  guard: () => void;
  gh: (args: string[]) => Promise<string>;
  check: (settled?: boolean) => Promise<{ live: string; tag?: string }>;
  fastForward: () => Promise<void>;
}
interface Run {
  databaseId: number;
  headBranch: string;
  headSha: string;
  conclusion: string;
  status: string;
}
interface Release {
  id: number;
  tag_name: string;
  target_commitish: string;
  draft: boolean;
  prerelease: boolean;
  assets: { name: string; size: number; digest: string; state: string }[];
}

async function workflowRun({ input, candidate, branch, state, update, guard, gh, check }: Context) {
  const start = Date.now();
  while (Date.now() - start < 90 * 60_000) {
    guard();
    const runs: Run[] = JSON.parse(await gh(["run", "list", "--repo", repo, "--workflow", workflow, "--branch", branch,
      "--commit", candidate, "--event", "workflow_dispatch", "--json", "databaseId,headBranch,headSha,status,conclusion"]));
    const run = state.runId ? runs.find(r => r.databaseId === state.runId) : runs[0];
    if (run) {
      if (run.headBranch !== branch || run.headSha !== candidate || !Number.isSafeInteger(run.databaseId) ||
          (!state.runId && runs.length > 1)) throw new Error("候选工作流记录不唯一或提交不匹配。");
      if (!state.runId) update({
        runId: run.databaseId, dispatched: true, url: site + "/actions/runs/" + run.databaseId, detail: "正在运行账号、桥接、桌面和双平台检查。",
      });
      if (run.status === "completed") {
        if (run.conclusion !== "success") throw new Error("候选构建未通过，请检查工作流记录。");
        return run.databaseId;
      }
    } else if (!state.dispatched && !state.runId) {
      await check();
      // A timeout does not prove that GitHub failed to start the build.
      update({ dispatched: true, detail: "正在提交候选构建请求。" });
      guard();
      await gh(["workflow", "run", workflow, "--repo", repo, "--ref", branch, "-f", "version=" + input.version, "-f", "candidate=" + candidate]);
      continue;
    } else if (Date.now() - start > 120_000) {
      throw new Error("未确认工作流编号，请核对本批次运行记录，未重复派发。");
    }
    await delay(run ? 15_000 : 3000);
  }
  throw new Error("候选构建仍未返回结果，请稍后重新核对。");
}

function names(version: string) {
  const exe = "StarweaveStudio-Setup-" + version + ".exe";
  const mac = "StarweaveStudio-" + version + "-mac-universal";
  const zip = mac + ".zip", dmg = mac + ".dmg";
  const all = ["latest.yml", "latest-mac.yml", ...[exe, zip, dmg].flatMap(name => [name, name + ".blockmap"])];
  return { exe, zip, dmg, all };
}

async function sums(file: string) {
  const sha256 = createHash("sha256"), sha512 = createHash("sha512");
  const stat = await lstat(file);
  if (!stat.isFile() || !stat.size || (file.endsWith(".yml") && stat.size > 128 * 1024) || (file.endsWith(".blockmap") && stat.size > 8 * 1024 * 1024))
    throw new Error("安装包或清单格式不正确。");
  for await (const data of createReadStream(file)) {
    sha256.update(data);
    sha512.update(data);
  }
  return { sha256: sha256.digest("hex"), size: stat.size, sha512: sha512.digest("base64") };
}

async function verifyPackages({ input, temp, gh, update, state, guard }: Context, runId: number) {
  const { version } = input;
  const { exe, zip, dmg, all } = names(version);
  const files = new Map<string, string>(), assets: Assets = {};
  let digest: string | undefined;
  update({ detail: "正在核对安装包、更新清单和差分文件。" });
  for (const platform of ["windows", "mac"]) {
    guard();
    const dir = path.join(temp, platform);
    await gh(["run", "download", String(runId), "--repo", repo, "--name", platform, "--dir", dir]);
    const manifest = platform === "windows" ? "latest.yml" : "latest-mac.yml";
    const installers = platform === "windows" ? [exe] : [zip, dmg];
    const hashes = new Map<string, string>();
    for (const name of [manifest, ...installers.flatMap(name => [name, name + ".blockmap"])]) {
      const file = path.join(dir, name);
      const { size, sha256, sha512 } = await sums(file);
      assets[name] = { size, sha256 };
      hashes.set(name, sha512);
      files.set(name, file);
      if (name === (process.platform === "win32" ? exe : zip)) digest = sha512;
    }
    let info;
    try { info = parseUpdateInfo(await readFile(files.get(manifest)!, "utf8"), manifest, new URL(site)); }
    catch { throw new Error(manifest + " 的格式不正确。"); }
    if (info?.version !== version || info.files?.length !== installers.length ||
        !installers.includes(info.path) || info.sha512 !== hashes.get(info.path)) throw new Error(manifest + " 的版本或主文件不匹配。");
    for (const name of installers) {
      const entry = info.files.find(f => f.url === name);
      if (!entry || entry.size !== assets[name].size || entry.sha512 !== hashes.get(name)) throw new Error(name + " 的大小或 SHA-512 不匹配。");
      const blockmap = JSON.parse(gunzipSync(await readFile(files.get(name + ".blockmap")!), { maxOutputLength: 32 * 1024 * 1024 }).toString());
      const block = blockmap?.files?.[0];
      if (blockmap.files?.length !== 1 || block.offset !== 0 || !Array.isArray(block.sizes) || block.checksums?.length !== block.sizes.length ||
          !block.sizes.every((n: number) => Number.isSafeInteger(n) && n > 0) ||
          block.sizes.reduce((sum: number, n: number) => sum + n, 0) !== entry.size)
        throw new Error(name + " 的差分文件与安装包不匹配。");
    }
  }
  if (state.assets && all.some(name => state.assets![name]?.sha256 !== assets[name].sha256)) throw new Error("构建产物已改变，需要重新验收。");
  update({ assets, digest, detail: "双平台构建、更新清单和文件摘要已核对。" });
  return files;
}

// gh release view does not distinguish absence from connectivity failures.
// Query the authenticated release inventory so an existing draft is visible.
async function lookup({ gh, input, candidate }: Context) {
  const tag = "v" + input.version;
  const releases: Release[] = JSON.parse(await gh(["api", "repos/" + repo + "/releases?per_page=100", "--jq",
    '[.[] | select(.tag_name == "' + tag + '") | {id,tag_name,target_commitish,prerelease,draft,assets:[.assets[] | {name,state,size,digest}]}]']));
  const release = releases[0];
  if (releases.length > 1 || (release && (release.tag_name !== tag || !Number.isSafeInteger(release.id) ||
      release.target_commitish !== candidate || release.prerelease || typeof release.draft !== "boolean")))
    throw new Error("同版本发布记录冲突，请核对标签和候选提交。");
  return release;
}

function missing(ctx: Context, release: Release) {
  const remaining = new Set(names(ctx.input.version).all);
  for (const asset of release.assets) {
    const expected = ctx.state.assets?.[asset.name];
    if (!remaining.delete(asset.name) || !expected || expected.size !== asset.size || asset.digest !== "sha256:" + expected.sha256 || asset.state !== "uploaded")
      throw new Error("GitHub 文件与已验收产物不一致，请检查发布记录。");
  }
  return [...remaining];
}

// Release inventory and git refs may briefly trail successful writes. Poll
// only reads, never repeat a write or tolerate a different identity or digest.
const visibilityDelays = [0, 400, 1000, 2000, 4000, 8000];
async function draftAfterWrite(ctx: Context, expectedId?: number) {
  for (const ms of visibilityDelays) {
    if (ms) await delay(ms);
    ctx.guard();
    const release = await lookup(ctx);
    if (!release) continue;
    if (!release.draft || (expectedId !== undefined && expectedId !== release.id))
      throw new Error("发布草稿内容或状态已改变。");
    if (expectedId === undefined || !missing(ctx, release).length) return release;
  }
  throw new Error("尚未确认发布草稿或完整文件清单，请核对远端记录后重试。");
}

async function confirmed(ctx: Context, id: number, first?: Release) {
  for (const ms of visibilityDelays) {
    if (ms) await delay(ms);
    const release = !ms && first ? first : await lookup(ctx);
    if (!release) continue;
    if (release.id !== id) throw new Error("公开版本与已核验的草稿编号不一致。");
    if (release.draft || missing(ctx, release).length) continue;
    const current = await ctx.check(true);
    if (current.live !== ctx.candidate || (current.tag && current.tag !== ctx.candidate)) break;
    if (!current.tag) continue;
    ctx.update({ stage: "published", integrated: true, url: site + "/releases/tag/v" + ctx.input.version, detail: "正式版本、提交、两平台安装包和摘要均已核实。" });
    return;
  }
  throw new Error("公开状态、标签指向或文件清单尚未核实，请先查询远端记录。");
}

export async function buildAndPublish(ctx: Context) {
  const { input, state, temp, candidate, update, guard, check, fastForward, gh } = ctx;
  const tag = "v" + input.version;
  let release = await lookup(ctx);
  if (release && !release.draft) return confirmed(ctx, release.id, release);
  const runId = await workflowRun(ctx);
  // A completed draft keeps all verified assets even after the Actions
  // artifact retention window. Continue it without a rebuild or re-upload.
  const complete = release && state.assets && !missing(ctx, release).length;
  const files = complete ? undefined : await verifyPackages(ctx, runId);
  await check();
  if (!input.publish) {
    update({ stage: "ready", detail: "候选已通过双平台验证，等待确认合入和发布。" });
    return;
  }
  update({ stage: "publishing", detail: "正在准备并核对发布草稿，尚未公开。" });
  const base = site + "/releases/download/" + tag + "/";
  if (!release) {
    const { exe, dmg } = names(input.version);
    const notes = path.join(temp, "notes.md");
    await writeFile(notes, [
      "## 下载 Starweave Studio " + tag, "", "**[Windows · EXE](" + base + exe + ")** · **[macOS · Universal DMG](" + base + dmg + ")**",
      "", "[安装与升级说明](" + site + "/blob/" + candidate + "/docs/installation.md)", "", input.notes,
    ].join("\n"));
    guard();
    await gh(["release", "create", tag, "--repo", repo, "--draft", "--target", candidate, "--title", "Starweave Studio " + tag, "--notes-file", notes]);
    release = await draftAfterWrite(ctx);
  }
  const pending = missing(ctx, release);
  if (pending.length) {
    if (!files) throw new Error("尚未获得验收产物。");
    guard();
    await gh(["release", "upload", tag, "--repo", repo, ...pending.map(name => files.get(name)!)]);
  }
  await draftAfterWrite(ctx, release.id);
  await fastForward();
  const final = await draftAfterWrite(ctx, release.id);
  if ((await check()).live !== candidate)
    throw new Error("公开前核对失败，请检查目标分支与已上传文件。");
  update({ detail: "正在公开已核验的草稿，发出请求后无法自动撤回。" });
  guard();
  // Publish this draft by its numeric id. A timeout can mean the request
  // succeeded. Always inspect the real release, never issue a second PATCH.
  await gh(["api", "--method", "PATCH", "repos/" + repo + "/releases/" + final.id, "-F", "draft=false", "-f", "target_commitish=" + candidate]).catch(() => {});
  await confirmed(ctx, final.id);
}
