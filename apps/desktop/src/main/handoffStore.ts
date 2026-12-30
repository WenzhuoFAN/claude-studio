import { createHash } from "node:crypto";
import { createReadStream, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import type { HandoffState, Peer, SharedProject } from "../shared/handoff";
import type { WireJob } from "./handoffPackets";
import { writePrivateJson } from "./profileStorage";
import { decryptSecret, encryptSecret } from "./secretstore";

type Link = HandoffState["links"][number];
export interface RemoteState { devices: Peer[]; projects: SharedProject[]; jobs: WireJob[] }
type Journal = {
  id: string; session: string; localId: string; key: string; sha256: string;
  folder?: string; groupId?: string;
};
const uuid = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(s);
const session = (s: unknown) => typeof s === "string" && /^[a-f0-9]{32}$/.test(s);
const number = (n: number) => Number.isSafeInteger(n) && n >= 0;
const validLink = (link: Link) => typeof link?.localId === "string" && uuid(link.projectId) && number(link.revision);
export function checkedState(state: RemoteState, device: string): RemoteState {
  const invalid = () => new Error("账号返回的设备或交接信息无效，请刷新后重试");
  if (!state || !Array.isArray(state.devices) || !Array.isArray(state.projects) || !Array.isArray(state.jobs) ||
      state.projects.length > 500 || state.jobs.length > 20 || state.devices.some(d => !session(d?.id) ||
        (d.profileId && !uuid(d.profileId)) || (d.name && typeof d.name !== "string") ||
        (d.online && (d.handoff !== 1 || !d.profileId || !["darwin", "win32", "linux"].includes(d.platform!) ||
          !["arm64", "x64", "arm", "ia32"].includes(d.arch!))))) throw invalid();
  const me = state.devices.find(d => d.current);
  if (me?.profileId !== device || !me.online || state.devices.filter(d => d.current).length !== 1) throw invalid();
  for (const p of state.projects)
    if (!uuid(p?.id) || !uuid(p.owner) || !number(p.revision) || !number(p.modified) || typeof p.name !== "string") throw invalid();
  for (const job of state.jobs) {
    const s = job?.summary;
    if (!uuid(job?.id) || !uuid(job.projectId) || !session(job.source) || !session(job.target) || !s ||
        !uuid(job.from) || !uuid(job.to) || !(job.source === me.id && job.from === device || job.target === me.id && job.to === device) ||
        typeof job.name !== "string" || !job.name.trim() || job.name.length > 255 ||
        !["offered","sending","installing","done","failed","cancelled","expired"].includes(job.status) ||
        !/^[a-f0-9]{64}$/.test(job.sha256) || !job.bytes || job.bytes > 513 * 1024 ** 3 ||
        ![job.revision, job.cursor, job.bytes, s.attachments, s.runs, s.workBytes, s.localBytes, s.longestPath].every(number) ||
        typeof s.withCode !== "boolean" || !Array.isArray(s.tools) || s.tools.some(tool => typeof tool !== "string")) throw invalid();
  }
  return state;
}

export async function fileDigest(file: string, signal: AbortSignal) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file, { signal, highWaterMark: 1024 ** 2 })) hash.update(chunk);
  return hash.digest("hex");
}

/** This folder is outside both the synced settings generation and projects.
 * Only local IDs are linked here, so a different account cannot inherit consent. */
export class HandoffStore {
  private root: string;
  private index: string;
  constructor(directory: string) {
    this.root = path.join(directory, "handoffs");
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    if (!lstatSync(this.root).isDirectory()) throw new Error("本机交接缓存目录无效");
    this.index = path.join(this.root, "links.json");
  }
  links(): Link[] {
    if (!existsSync(this.index)) return [];
    const list = JSON.parse(readFileSync(this.index, "utf8"));
    if (!Array.isArray(list) || !list.every(validLink)) throw new Error("本机项目关联记录已损坏，未覆盖文件");
    return list;
  }
  link(link: Link) {
    if (!validLink(link)) throw new Error("项目关联无效");
    const others = this.links().filter(l => l.localId !== link.localId);
    writePrivateJson(this.index, [...others, link]);
  }
  prune(state: RemoteState) {
    const links = this.links();
    const kept = links.filter(link => state.projects.some(p => p.id === link.projectId));
    if (kept.length !== links.length) writePrivateJson(this.index, kept);
    this.clearSessions(state.jobs);
    return kept;
  }
  clearSessions(jobs: WireJob[] = []) {
    if (!lstatSync(this.root, { throwIfNoEntry: false })?.isDirectory()) return;
    for (const id of readdirSync(this.root)) {
      if (!uuid(id)) continue;
      const job = jobs.find(j => j.id === id);
      if (!job || !["offered", "sending", "installing"].includes(job.status)) this.remove(id);
    }
  }
  private dir(id: string) {
    if (!uuid(id)) throw new Error("转移编号无效");
    const folder = path.join(this.root, id);
    const st = lstatSync(folder, { throwIfNoEntry: false });
    if (st && !st.isDirectory()) throw new Error("本机交接目录不是普通目录");
    return folder;
  }
  archive(id: string) { return path.join(this.dir(id), "project.starweave"); }
  prepare(id: string) {
    mkdirSync(this.dir(id), { mode: 0o700, recursive: true });
    return this.archive(id);
  }
  remove(id: string) { rmSync(this.dir(id), { recursive: true, force: true }); }
  save(record: Journal) {
    this.prepare(record.id);
    writePrivateJson(path.join(this.dir(record.id), "session.json"), { encrypted: encryptSecret(JSON.stringify(record)) });
  }
  load(job: WireJob, me: string): Journal {
    try {
      const raw = JSON.parse(readFileSync(path.join(this.dir(job.id), "session.json"), "utf8"));
      const entry = JSON.parse(decryptSecret(raw.encrypted) ?? "null");
      if (entry?.session === me && entry.id === job.id && entry.sha256 === job.sha256 &&
          typeof entry.key === "string" && typeof entry.localId === "string") return entry;
    } catch { /* Never continue with a key belonging to another offer or account. */ }
    throw new Error("找不到本机交接密钥或交接包已改变，请取消后重新发送");
  }
}
