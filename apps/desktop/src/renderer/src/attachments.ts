import { attachmentLimit, BLOB_CHUNK, MAX_COUNT } from "../../shared/attachmentLimits";
import type { MaoApi, StageResult } from "../../shared/types";

// Keep large clipboard blobs out of both IPC queues. Each round trip confirms
// the previous bytes are on disk, including for lossless pasted screenshots.
async function paste(api: MaoApi, file: File): Promise<StageResult> {
  const limit = attachmentLimit(file.name, file.type);
  if (file.size > limit) return { files: [], errors: ["「" + (file.name || "粘贴的内容") + "」超过了 " + limit / 1024 / 1024 + " MB 上限"] };
  let upload: string | undefined;
  for (let offset = 0; ; offset += BLOB_CHUNK) {
    const bytes = new Uint8Array(await file.slice(offset, offset + BLOB_CHUNK).arrayBuffer());
    const result = await api.stageBlob(file.name, file.type, bytes, { offset, total: file.size, upload });
    if (result.errors.length || !result.upload) return result;
    upload = result.upload;
  }
}

export async function stageInput(api: MaoApi, files: File[]): Promise<StageResult> {
  const out: StageResult = { files: [], errors: [] };
  const paths: string[] = [];
  const collect = async (next: Promise<StageResult>) => {
    try {
      const r = await next;
      out.files.push(...r.files);
      out.errors.push(...r.errors);
    } catch (error) {
      out.errors.push(error instanceof Error ? error.message : String(error));
    }
  };
  for (const file of files.slice(0, MAX_COUNT)) {
    const path = api.pathForFile(file);
    if (path) paths.push(path);
    else await collect(paste(api, file));
  }
  if (paths.length) await collect(api.stageFiles(paths));
  if (files.length > MAX_COUNT) out.errors.push("一次最多附加 " + MAX_COUNT + " 个文件");
  return out;
}

// Avoid a burst of native thumbnail requests when an old page has many images.
const recent = new Map<string, Promise<string | null>>();
const waiting: Array<() => void> = [];
let available = 2;
async function thumbnail(api: MaoApi, path: string) {
  if (available) available--;
  else await new Promise<void>((resolve) => waiting.push(resolve));
  try {
    return await api.attachmentPreview(path);
  } catch {
    return null;
  } finally {
    const next = waiting.shift();
    if (next) next();
    else available++;
  }
}
export function previewOf(api: MaoApi, path: string) {
  const request = recent.get(path) ?? thumbnail(api, path);
  recent.delete(path);
  recent.set(path, request);
  if (recent.size > 48) recent.delete(recent.keys().next().value!);
  return request;
}
