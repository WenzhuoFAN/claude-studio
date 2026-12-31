// Test double for Electron / electron-updater. The tests run entirely offline.
import { EventEmitter } from "node:events";
export const app = new EventEmitter();
export const autoUpdater = new EventEmitter();
export const RELEASES = "https://github.com/WenzhuoFAN/claude-studio/releases";
export const shell = {
  openExternal(url) {
    state.link = url;
  },
};
export const state = {};
export const markQuitting = () => (state.quitting = true);
export const resetQuitting = () => (state.quitting = false);
export const isQuitting = () => state.quitting;
export const cannotSelfUpdate = () => state.manual;
export const pickZip = (files) => files.find((f) => f.url.endsWith(".zip"));
export const spawnMacInstaller = (path) => {
  if (state.failInstall) throw new Error("installer failed");
  state.installs.push(path);
};
export const renameMacBundle = () => ((state.renames = (state.renames ?? 0) + 1), true);
export async function verifyMacUpdate(path, version) {
  if (path !== version || state.wrongSignature) throw new Error("签名无效");
}
export class MacUpdateIdentityError extends Error {}
export function reset() {
  app.removeAllListeners();
  autoUpdater.removeAllListeners();
  Object.assign(state, {
    latest: "1.3.51",
    checks: 0,
    downloads: [],
    installs: [],
    renames: 0,
    failCheck: false,
    failDownload: false,
    wrongSignature: false,
    failInstall: false,
    quitting: false,
    digest: Buffer.alloc(64, 1).toString("base64"),
    file: null,
    manual: null,
    gate: null,
    pending: null,
    link: null,
  });
  app.isPackaged = true;
  app.getVersion = () => "1.3.50";
  app.quit = () => app.emit("will-quit");
}
async function download(version, progress) {
  state.downloads.push(version);
  progress(43);
  if (state.gate) await state.gate;
  if (state.failDownload) throw new Error("network interrupted");
  progress(100);
  return version;
}
export async function prepareMacUpdate(version, file, progress) {
  if (file.url !== version + ".zip") throw new Error("wrong archive");
  if (state.wrongSignature) throw new MacUpdateIdentityError("签名身份不一致");
  return download(version, progress);
}
autoUpdater.checkForUpdates = async () => {
  state.checks++;
  autoUpdater.emit("checking-for-update");
  if (state.failCheck) {
    const err = new Error("offline");
    autoUpdater.emit("error", err);
    throw err;
  }
  const version = state.latest;
  const updateInfo = { version, files: [".zip", ".exe"].map((ext) => ({ url: version + ext, sha512: state.digest })) };
  const isUpdateAvailable = version.localeCompare(app.getVersion(), "en", { numeric: true }) > 0;
  autoUpdater.emit(isUpdateAvailable ? "update-available" : "update-not-available", updateInfo);
  const downloadPromise = autoUpdater.autoDownload && isUpdateAvailable ? autoUpdater.downloadUpdate() : null;
  return { updateInfo, isUpdateAvailable, downloadPromise };
};
autoUpdater.downloadUpdate = async () => {
  // A new NSIS download can invalidate the previous cache before it finishes.
  state.pending = null;
  try {
    state.pending = await download(state.latest, (percent) => autoUpdater.emit("download-progress", { percent }));
    autoUpdater.emit("update-downloaded", { version: state.pending });
    return [state.file ?? state.pending];
  } catch (error) {
    autoUpdater.emit("error", error);
    throw error;
  }
};
autoUpdater.quitAndInstall = () => {
  if (state.failInstall) autoUpdater.emit("error", new Error("installer failed"));
  else state.installs.push(state.pending);
};
