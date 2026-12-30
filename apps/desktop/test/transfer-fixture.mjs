import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ProjectTransfer } from "../src/main/transfer.ts";

function write(name, data) {
  fs.mkdirSync(path.dirname(name), { recursive: true });
  fs.writeFileSync(name, typeof data === "string" || Buffer.isBuffer(data) ? data : JSON.stringify(data));
}
const git = (cwd) => (...args) =>
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();

/** The project list and the conversations, without the rest of the app. */
function make(t, target) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "studio-nested-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const file = (...args) => path.join(root, ...args);
  const list = [], metas = new Map();
  const projects = {
    get: (id) => list.find((p) => p.id === id),
    findByFolder: (folder) => list.find((p) => p.folder === folder),
    create(name, folder) { const p = { id: name, name, folder, createdAt: 1 }; list.push(p); return p; },
    commitTransfer: (p) => list.push(p),
    setFolder(id, folder) { this.get(id).folder = folder; },
    notifyTransfer() {},
  };
  const runs = {
    lockTransfer: () => () => {},
    transferMetas: (id) => [...metas.values()].filter((m) => m.projectId === id),
    meta: (id) => metas.get(id),
    registerTransfer: (added) => added.forEach((m) => metas.set(m.id, m)),
    relocate(id, workdir, transfer) { metas.set(id, { ...metas.get(id), workdir, transfer }); },
    restoreMeta: (m) => metas.set(m.id, m),
  };
  const trees = [];
  const transfer = new ProjectTransfer({ projects, runs, root, target, version: "2.8.0", workdirs: () => trees,
    groups: () => [{ id: "second", name: "本机组" }], boardPath: (id) => file("data", id, "board.json") });
  return { file, projects, runs, transfer, trees };
}

export { make, git, write };
