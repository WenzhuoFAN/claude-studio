// Attachments the user pastes / drops / picks in the composer.
// They are copied into the app data folder (never the project folder):
//   attachments\_staging\<rand>\<name>   while the message is being written
//   attachments\<runId>\<name>           once it is sent (one folder per conversation)
import { constants, promises as fs } from "node:fs";
import { IMAGE_MIME, MAX_COUNT, MAX_IMAGE, attachmentLimit, BLOB_CHUNK } from "../shared/attachmentLimits";
export { MAX_IMAGE, MAX_FILE } from "../shared/attachmentLimits";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { Attachment, BlobPart, StageResult } from "../shared/types";
import { USER_DIR } from "./paths";

export const ATTACH_DIR = path.join(USER_DIR, "attachments");
const STAGING = path.join(ATTACH_DIR, "_staging");

const OTHER_MIME: Record<string, string> = {
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
};

const mb = (n: number) => `${Math.round(n / 1024 / 1024)} MB`;
const mimeOf = (name: string) => IMAGE_MIME[path.extname(name).toLowerCase()] ?? OTHER_MIME[path.extname(name).toLowerCase()] ?? "application/octet-stream";
const isImage = (name: string) => !!IMAGE_MIME[path.extname(name).toLowerCase()];

export const runAttachDir = (runId: string) => path.join(ATTACH_DIR, runId);

/** Keep the original name but drop characters Windows does not allow. */
function safeName(name: string): string {
  const base = path
    .basename(name)
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/[. ]+$/, "")
    .trim();
  return base || "附件";
}

function inside(p: string, dir: string) {
  const rel = path.relative(dir, p);
  return !!rel && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

function tooBig(name: string, size: number): string | null {
  const lim = attachmentLimit(name);
  return size > lim ? `「${name}」有 ${mb(size)}，超过了${isImage(name) ? "图片" : "文件"}上限 ${mb(lim)}` : null;
}

async function stagingSlot(): Promise<string> {
  await fs.mkdir(STAGING, { recursive: true });
  return fs.mkdtemp(path.join(STAGING, "draft-"));
}

function describe(p: string, size: number): Attachment {
  const name = path.basename(p);
  return { name, path: p, size, mime: mimeOf(name), image: isImage(name) };
}

const removeSlot = (dir: string) => fs.rm(dir, { recursive: true, force: true }).catch(() => {});
const COPY = constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL;

export async function stageFiles(paths: string[]): Promise<StageResult> {
  const out: StageResult = { files: [], errors: [] };
  // One copy at a time keeps memory and background I/O bounded on slower disks.
  for (const src of paths.slice(0, MAX_COUNT)) {
    const name = safeName(src);
    let slot: string | undefined;
    try {
      const st = path.isAbsolute(src) && (await fs.stat(src));
      if (!st || !st.isFile()) {
        out.errors.push(st && st.isDirectory() ? `「${name}」是文件夹，只能附加文件` : `「${name}」不是普通文件`);
        continue;
      }
      const big = tooBig(name, st.size);
      if (big) {
        out.errors.push(big);
        continue;
      }
      slot = await stagingSlot();
      const dst = path.join(slot, name);
      await fs.copyFile(src, dst, COPY);
      const size = (await fs.stat(dst)).size;
      if (size !== st.size) throw new Error("复制期间文件大小发生变化，请重新添加");
      out.files.push(describe(dst, size));
    } catch (e: any) {
      if (slot) await removeSlot(slot);
      out.errors.push(e.code === "ENOENT" ? `找不到「${name}」` : `「${name}」无法读取：${e.message}`);
    }
  }
  if (paths.length > MAX_COUNT) out.errors.push(`一次最多附加 ${MAX_COUNT} 个文件`);
  return out;
}

type Upload = { file: string; size: number; total: number; timer: NodeJS.Timeout };
const uploads = new Map<string, Upload>();
/** Includes the gaps between IPC calls, until completion, rejection or expiry. */
export const hasPendingUploads = () => uploads.size > 0;
const rejected = (message: string): StageResult => ({ files: [], errors: [message] });

/** Pasted files arrive in order, one IPC round trip per chunk. The renderer
 * gets only an opaque continuation ID until the entire file is present. */
export async function stageBlob(name: string, mime: string, data: Uint8Array, part?: BlobPart): Promise<StageResult> {
  let n = safeName(name || "");
  if (!path.extname(n)) {
    const ext = Object.entries(IMAGE_MIME).find(([, m]) => m === mime)?.[0] ?? "";
    n = (n === "附件" ? "粘贴的图片" : n) + ext;
  }
  const total = part?.total ?? data.byteLength;
  const big = tooBig(n, total);
  if (big) return rejected(big);
  const prev = part?.upload ? uploads.get(part.upload) : undefined;
  if (prev && part?.upload) {
    uploads.delete(part.upload);
    clearTimeout(prev.timer);
  }
  const offset = prev?.size ?? 0;
  if (
    !Number.isSafeInteger(total) ||
    total < 0 ||
    (part &&
      (part.offset !== offset ||
        !!part.upload !== !!prev ||
        data.byteLength > BLOB_CHUNK ||
        (prev && (prev.total !== total || path.basename(prev.file) !== n)) ||
        (!data.byteLength && total > 0) ||
        offset + data.byteLength > total))
  ) {
    if (prev) await removeSlot(path.dirname(prev.file));
    return rejected("附件分块无效或已过期，请重新添加");
  }
  const file = prev?.file ?? path.join(await stagingSlot(), n);
  try {
    await fs.writeFile(file, data, { flag: prev ? "a" : "wx" });
    const size = offset + data.byteLength;
    if (size === total) return { files: [describe(file, size)], errors: [] };
    const upload = randomBytes(16).toString("hex");
    const timer = setTimeout(() => {
      uploads.delete(upload);
      void removeSlot(path.dirname(file));
    }, 60_000).unref();
    uploads.set(upload, { file, size, total, timer });
    return { files: [], errors: [], upload };
  } catch (error) {
    await removeSlot(path.dirname(file));
    throw error;
  }
}

async function checked(p: string): Promise<Attachment> {
  const abs = path.resolve(String(p ?? ""));
  const st = inside(abs, ATTACH_DIR) && (await fs.lstat(abs).catch(() => null));
  if (!st || !st.isFile() || !inside(await fs.realpath(abs), await fs.realpath(ATTACH_DIR)))
    throw new Error(`附件「${path.basename(abs)}」不可用，请移除或重新添加`);
  const error = tooBig(path.basename(abs), st.size);
  if (error) throw new Error(error);
  return describe(abs, st.size);
}

/** Claim each name atomically. Two overlapping batches cannot replace one another's files. */
async function copyUnique(file: Attachment, dir: string, staged: boolean): Promise<string> {
  const { name, ext } = path.parse(file.name);
  for (let i = 1; ; i++) {
    const dst = path.join(dir, i === 1 ? file.name : `${name} (${i})${ext}`);
    try {
      // A private staging file is already a standalone copy, on the same
      // volume as its destination. Link it until the whole batch commits.
      if (staged) {
        try {
          await fs.link(file.path, dst);
          return dst;
        } catch (error: any) {
          if (!["EXDEV", "ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EPERM", "EACCES", "EMLINK", "EINVAL"].includes(error.code)) throw error;
          staged = false;
        }
      }
      await fs.copyFile(file.path, dst, COPY);
      return dst;
    } catch (error: any) {
      if (error.code !== "EEXIST") throw error;
    }
  }
}

// Only one submission may consume a private draft slot. Files already sent
// in another conversation can be reused independently by multiple recipients.
const consuming = new Set<string>();

/** Validate the whole message before consuming any draft. Reusing a conversation
 * attachment must never move it or remove its original directory. */
export async function adopt(runId: string, list: Attachment[] | undefined, beforeCommit?: () => void): Promise<Attachment[]> {
  if (!list?.length) return [];
  if (list.length > MAX_COUNT) throw new Error(`一次最多附加 ${MAX_COUNT} 个文件，请移除多余的附件再发送`);
  const slots = new Set(list.map((a) => path.dirname(path.resolve(String(a?.path ?? "")))).filter((d) => path.dirname(d) === STAGING));
  for (const slot of slots) if (consuming.has(slot)) throw new Error("这个附件正在发送中，请勿重复提交");
  for (const slot of slots) consuming.add(slot);
  try {
    return await adoptBatch(runId, list, beforeCommit);
  } finally {
    for (const slot of slots) consuming.delete(slot);
  }
}

async function adoptBatch(runId: string, list: Attachment[], beforeCommit?: () => void): Promise<Attachment[]> {
  const inputs = await Promise.all(list.map((a) => checked(a?.path)));
  const dir = runAttachDir(runId);
  if (path.dirname(dir) !== ATTACH_DIR || dir === STAGING) throw new Error("无效的对话目录");
  await fs.mkdir(dir, { recursive: true });
  if (!inside(await fs.realpath(dir), await fs.realpath(ATTACH_DIR))) throw new Error("无效的附件目录");
  const linked = new Set<string>();
  const created: string[] = [];
  const out: Attachment[] = [];
  try {
    for (const a of inputs) {
      if (inside(a.path, dir)) out.push(a);
      else {
        const staged = path.dirname(path.dirname(a.path)) === STAGING && !linked.has(a.path) && (await fs.lstat(a.path)).nlink === 1;
        const dst = await copyUnique(a, dir, staged);
        linked.add(a.path);
        created.push(dst);
        if ((await fs.stat(dst)).size !== a.size) throw new Error("复制期间附件发生变化，请重新添加");
        out.push(describe(dst, a.size));
      }
    }
    beforeCommit?.();
  } catch (error) {
    await Promise.allSettled(created.map((p) => fs.rm(p, { force: true })));
    throw error;
  }
  for (const a of inputs) {
    const slot = path.dirname(a.path);
    if (path.dirname(slot) === STAGING)
      await fs
        .unlink(a.path)
        .then(() => fs.rmdir(slot))
        .catch(() => {});
  }
  return out;
}

/** Only local, supported images can be served by the lightbox or thumbnail IPC. */
export async function imagePath(p: string): Promise<string | null> {
  try {
    const a = await checked(p);
    return a.image && a.size <= MAX_IMAGE ? a.path : null;
  } catch {
    return null;
  }
}

type MakeThumb = (file: string, size: { width: number; height: number }) => Promise<{ isEmpty(): boolean; toPNG(): Buffer }>;
export async function preview(p: string, make: MakeThumb): Promise<string | null> {
  const file = await imagePath(p);
  if (!file) return null;
  try {
    const thumb = await make(file, { width: 192, height: 192 });
    return thumb.isEmpty() ? null : "data:image/png;base64," + thumb.toPNG().toString("base64");
  } catch {
    return null;
  }
}

/** Best effort. A slow or unavailable data disk must not block app startup. */
export async function cleanStaging() {
  for (const d of await fs.readdir(STAGING).catch(() => [])) {
    const p = path.join(STAGING, d);
    const st = await fs.lstat(p).catch(() => null);
    if (st?.isDirectory() && Date.now() - st.mtimeMs > 24 * 3600 * 1000) await removeSlot(p);
  }
}
