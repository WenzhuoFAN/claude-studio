// Archive paths are portable keys, never instructions to a general-purpose unzipper.
import { createHash } from "node:crypto";
import { constants, createWriteStream, promises as fs } from "node:fs";
import path from "node:path";
import { Transform, Writable, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { crc32 } from "node:zlib";
import { ZipFile } from "yazl";
import { openPromise, type Entry, type ZipFile as Reader } from "yauzl";

const MAX_BYTES = 512 * 1024 ** 3;
const MAX_FILES = 250_000;
const MAX_MANIFEST = 64 * 1024 ** 2;
const MANIFEST = "manifest.json";
type FileInfo = { path: string; size: number; mode: number };
export type ArchiveSource = FileInfo & { source: string; root?: string };
type RecordInfo = FileInfo & { sha256: string };
interface IO {
  signal?: AbortSignal;
  progress?: (done: number, total: number) => void;
}

export function portable(name: string) {
  if (
    !name ||
    typeof name !== "string" ||
    name.length > 4096 ||
    Buffer.from(name).toString("utf8") !== name ||
    name
      .split("/")
      .some(
        (s) =>
          !s ||
          /[\\<>:"|?*\x00-\x1f\ufffd]|[ .]$/.test(s) ||
          /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(?:\s*\.|$)/i.test(s) ||
          /^(?:\.git|git~\d+)$/i.test(s.replace(/[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g, "")) ||
          Buffer.byteLength(s) > 255
      )
  )
    throw new Error("跨系统不支持这个路径或文件名：" + String(name).slice(0, 300));
  return name;
}

// Detect aliases in parent directories too, including Unicode normalization on macOS.
export function pathRegistry() {
  const names = new Map<string, string>();
  let directoryBytes = 0;
  return (name: string) => {
    const parts = portable(name).split("/");
    if (parts.length > 128) throw new Error("文件路径层级过深：" + name.slice(0, 300));
    let full = "";
    for (const [i, part] of parts.entries()) {
      full += (full ? "/" : "") + part;
      const key = full.normalize("NFC").toUpperCase();
      const existing = names.get(key);
      const dir = i < parts.length - 1;
      if (existing !== undefined && (!dir || existing !== full + "/")) throw new Error("文件路径重复或只有大小写不同：" + name);
      if (existing !== undefined) continue;
      directoryBytes += Buffer.byteLength(full);
      checkSize(directoryBytes, MAX_MANIFEST);
      names.set(key, full + (dir ? "/" : ""));
    }
  };
}

const digest = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const checkSize = (n: number, limit: number) => {
  if (!Number.isSafeInteger(n) || n < 0 || n > limit) throw new Error("交接包超过解压上限或大小无效");
};

/** format 2 (2.7.2): links and repositories in subfolders. Older apps ask for an update instead of losing them. */
export async function writeArchive(file: string, appVersion: string, data: unknown, sources: ArchiveSource[], io: IO & { format?: 1 | 2 } = {}) {
  const register = pathRegistry();
  register(MANIFEST);
  if (sources.length > MAX_FILES) throw new Error("文件数量超过 25 万，请改用只带对话");
  let total = 0,
    done = 0;
  for (const item of sources) {
    register(item.path);
    checkSize(item.size, MAX_BYTES - total);
    total += item.size;
  }
  const zip = new ZipFile();
  const files: RecordInfo[] = [];
  const stop = new AbortController();
  const signal = io.signal ? AbortSignal.any([io.signal, stop.signal]) : stop.signal;
  const output = zip.outputStream as Readable;
  zip.on("error", (error) => output.destroy(error));
  const finished = pipeline(output, createWriteStream(file, { flags: "wx", mode: 0o600 }), { signal }).catch((error) =>
    stop.abort(error)
  );
  try {
    for (const item of sources) {
      signal.throwIfAborted();
      const { source, size, mode } = item;
      if (item.root) {
        const rel = path.relative(await fs.realpath(item.root), await fs.realpath(source));
        if (path.isAbsolute(rel) || rel === ".." || rel.startsWith(".." + path.sep)) throw new Error("文件超出项目范围：" + item.path);
      }
      const before = await fs.lstat(source);
      if (!before.isFile() || before.size !== size) throw new Error("文件已改变，请重新导出：" + item.path);
      const input = await fs.open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const hash = createHash("sha256");
        const tap = new Transform({
          transform(chunk, _, cb) {
            hash.update(chunk);
            done += chunk.length;
            io.progress?.(done, total);
            cb(null, chunk);
          },
        });
        zip.addReadStream(tap, item.path, {
          size,
          mode: 0o100000 | mode,
          forceZip64Format: true,
          compressionLevel: /^repos?(?:\/\d+)?\.bundle$/.test(item.path) ? 0 : 3,
        });
        await pipeline(input.createReadStream({ autoClose: false }), tap, { signal });
        const after = await input.stat();
        if (after.ino !== before.ino || after.size !== size || after.mtimeMs !== before.mtimeMs)
          throw new Error("文件在打包时发生变化：" + item.path);
        files.push({ path: item.path, size, mode, sha256: hash.digest("hex") });
      } finally {
        await input.close();
      }
    }
    const manifest = Buffer.from(JSON.stringify({ version: io.format ?? 1, appVersion, createdAt: Date.now(), data, files }));
    checkSize(manifest.length, MAX_MANIFEST);
    zip.addBuffer(manifest, MANIFEST, { mode: 0o100600 });
    zip.end({ forceZip64Format: true, comment: digest(manifest) });
    await finished;
    signal.throwIfAborted();
    return digest(manifest);
  } catch (e) {
    const reason = stop.signal.reason ?? e;
    stop.abort();
    await finished;
    throw reason;
  }
}

async function stream(reader: Reader, e: Entry) {
  const header = await reader.readLocalFileHeaderPromise(e);
  if (
    !header.fileName.equals(Buffer.from(e.fileName)) ||
    header.compressionMethod !== e.compressionMethod ||
    header.generalPurposeBitFlag !== e.generalPurposeBitFlag
  )
    throw new Error("文件头与清单路径不一致");
  return reader.openReadStreamPromise(e);
}

export interface CheckedArchive {
  data: unknown;
  files: RecordInfo[];
  hash: string;
  bytes: number;
}

// First pass has no destination. Re-open for extraction with the same manifest
// digest and verify every streamed byte again before publishing anything.
export async function readArchive(
  file: string,
  io: IO & {
    expected?: string;
    destination?: (name: string) => string;
    maxBytes?: number;
  } = {}
): Promise<CheckedArchive> {
  let reader: Reader | undefined;
  try {
    reader = await openPromise(file, { autoClose: false, strictFileNames: true });
    if (!Number.isSafeInteger(reader.entryCount) || reader.entryCount > MAX_FILES + 1) throw new Error("交接包文件数量超过上限");
    const entries = new Map<string, Entry>();
    const register = pathRegistry();
    let bytes = 0,
      catalog = 0,
      done = 0;
    for await (const entry of reader.eachEntry()) {
      io.signal?.throwIfAborted();
      catalog += entry.fileNameLength + entry.extraFieldLength + entry.fileCommentLength;
      checkSize(catalog, MAX_MANIFEST);
      checkSize(entry.relativeOffsetOfLocalHeader, reader.fileSize);
      checkSize(entry.compressedSize, reader.fileSize - entry.relativeOffsetOfLocalHeader);
      register(entry.fileName);
      if (
        entry.isEncrypted() ||
        ![0, 8].includes(entry.compressionMethod) ||
        entry.externalFileAttributes >>> 28 !== 8 ||
        !entry.fileNameRaw.equals(Buffer.from(entry.fileName))
      )
        throw new Error("只接受普通文件，不支持链接或加密条目：" + entry.fileName);
      if (entry.fileName === MANIFEST) checkSize(entry.uncompressedSize, MAX_MANIFEST);
      else {
        checkSize(entry.uncompressedSize, (io.maxBytes ?? MAX_BYTES) - bytes);
        bytes += entry.uncompressedSize;
      }
      entries.set(entry.fileName, entry);
    }
    const index = entries.get(MANIFEST);
    if (!index) throw new Error("交接包不完整，缺少清单");
    entries.delete(MANIFEST);
    const chunks: Buffer[] = [];
    for await (const chunk of await stream(reader, index)) {
      io.signal?.throwIfAborted();
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks),
      hash = digest(raw);
    if (hash !== reader.comment || crc32(raw) !== index.crc32) throw new Error("交接包清单校验失败，可能已损坏");
    if (io.expected && io.expected !== hash) throw new Error("交接包已变化，请重新选择");
    const m = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
    if (m.version > 2) throw new Error("交接包版本过新，请更新工作室后重试");
    if (
      ![1, 2].includes(m.version) ||
      typeof m.appVersion !== "string" ||
      !Number.isSafeInteger(m.createdAt) ||
      !Array.isArray(m.files) ||
      m.files.length !== entries.size
    )
      throw new Error("交接包清单不完整");
    const files: RecordInfo[] = m.files;
    for (const f of files) {
      const e = entries.get(f.path);
      if (
        !e ||
        f.size !== e.uncompressedSize ||
        ![0o644, 0o755].includes(f.mode) ||
        typeof f.sha256 !== "string" ||
        !/^[\da-f]{64}$/.test(f.sha256)
      )
        throw new Error("交接包清单与文件不一致：" + f.path);
      entries.delete(f.path);
      const dst = io.destination?.(f.path);
      if (dst) await fs.mkdir(path.dirname(dst), { recursive: true });
      const h = createHash("sha256");
      let count = 0,
        crc = 0;
      const tap = new Transform({
        transform(chunk, _, cb) {
          count += chunk.length;
          if (count > f.size) return cb(new Error("解压超过清单大小：" + f.path));
          crc = crc32(chunk, crc);
          h.update(chunk);
          done += chunk.length;
          io.progress?.(done, bytes);
          cb(null, chunk);
        },
      });
      const input = await stream(reader, e);
      const sink = dst
        ? createWriteStream(dst, { flags: "wx", mode: f.mode })
        : new Writable({
            write(_c, _e, cb) {
              cb();
            },
          });
      await pipeline(input, tap, sink, { signal: io.signal });
      if (count !== f.size || crc !== e.crc32 || h.digest("hex") !== f.sha256)
        throw new Error("文件校验失败，交接包可能损坏：" + f.path);
    }
    return { data: m.data, files, hash, bytes };
  } catch (error: any) {
    io.signal?.throwIfAborted();
    if (error.code === "ENOSPC") throw new Error("磁盘空间不足，请清理后重试");
    if (/[\u4e00-\u9fff]/.test(error.message)) throw error;
    throw new Error("交接包损坏、不完整或文件无法读写：" + error.message);
  } finally {
    reader?.close();
  }
}
