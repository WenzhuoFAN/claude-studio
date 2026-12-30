import { constants, promises as fs } from "node:fs";
import path from "node:path";
import type { Handoff, HandoffState, ReceivePlan } from "../shared/handoff";
import { projectFolderError } from "../shared/workspace.ts";
import { checkSpace, protectProfile, type TransferContext } from "./transfer.ts";

const exists = (file: string) => fs.lstat(file).catch((e: NodeJS.ErrnoException) => {
  if (e.code !== "ENOENT") throw e;
});
const free = async (dir: string) => { const info = await fs.statfs(dir); return info.bsize * info.bavail; };
const norm = (name: string) => name.normalize("NFC").toLowerCase();

export async function receivePlan(ctx: TransferContext, job: Handoff, links: HandoffState["links"], picked?: string): Promise<ReceivePlan> {
  const { projects, root } = ctx;
  const { withCode, workBytes, localBytes, longestPath } = job.summary;
  const conflicts = projects.list().flatMap(p => {
    const rev = links.find(l => l.localId === p.id && l.projectId === job.projectId)?.revision;
    return rev || norm(p.name) === norm(job.name) ? [{ name: p.name, folder: p.folder, revision: rev }] : [];
  });
  const plan: ReceivePlan = { folder: picked ?? "", groups: ctx.groups(), conflicts };
  try {
    if (job.summary.runs && !plan.groups.length) throw new Error("请先启用一位组长并创建本机工作组");
    if (!picked) {
      if (!withCode) throw new Error("只带对话和附件时，请选择已备好项目文件的本机文件夹");
      const workspace = projects.prepareWorkspace();
      const invalid = projectFolderError(job.name);
      const name = invalid ? "收到的项目" : job.name.trim();
      let folder = path.join(workspace, name);
      let i = 1;
      while (await exists(folder) || projects.findByFolder(folder) || (i === 1 && conflicts.length)) {
        if (++i > 1000) throw new Error("工作区已有太多同名文件夹，请另选空文件夹");
        const suffix = " (" + i + ")";
        folder = path.join(workspace, (projectFolderError(name + suffix) ? "收到的项目" : name) + suffix);
      }
      if (i > 1) plan.warning = "本机已有同名文件或项目，将另存一份。原件不会覆盖，也不会自动合并。";
      else if (invalid) plan.warning = "原名称不能用作文件夹名，将使用「收到的项目」。";
      plan.folder = folder;
    }
    if (!path.isAbsolute(plan.folder)) throw new Error("请选择本机文件夹");
    const folder = plan.folder = path.resolve(plan.folder);
    const parent = path.dirname(folder);
    const dest = await exists(folder);
    if (folder === parent || (dest && !dest.isDirectory())) throw new Error("不能选择磁盘根目录、文件或符号链接");
    if (!withCode && !dest) throw new Error("请选择已备好项目文件的本机文件夹");
    if (projects.findByFolder(folder)) throw new Error("该文件夹已属于另一个项目，请另存一份");
    await protectProfile(root, folder, "请改选其他文件夹");
    const resolved = dest ? await fs.realpath(folder) : path.join(await fs.realpath(parent), path.basename(folder));
    for (const p of projects.list()) {
      const other = await fs.realpath(p.folder).catch(() => p.folder);
      if (norm(resolved) === norm(other)) throw new Error("这个文件夹已属于项目「" + p.name + "」，请另存一份");
    }
    if (withCode && dest && (await fs.readdir(folder)).some(n => n !== ".DS_Store"))
      throw new Error("接收项目文件需要新文件夹或空文件夹，已有文件不会覆盖");
    if (withCode) {
      const win = process.platform === "win32";
      const width = (name: string) => win ? name.length : Buffer.byteLength(name);
      if (Math.max(width(folder), width(parent) + 27) + 1 + longestPath >= (win ? 260 : 1024))
        throw new Error("目标路径过长，请选择更短的文件夹名称或靠近磁盘根目录的位置");
    }
    const work = withCode ? parent : folder;
    await fs.access(work, constants.W_OK | constants.X_OK);
    plan.freeLocal = await free(root);
    plan.freeWork = await free(work);
    plan.sharedDisk = (await fs.stat(root)).dev === (await fs.stat(work)).dev;
    const disks: [string, number][] = [[root, job.bytes + localBytes]];
    if (withCode) disks.push([work, workBytes]);
    await checkSpace(disks);
  } catch (error) { plan.error = (error as Error).message; }
  return plan;
}
