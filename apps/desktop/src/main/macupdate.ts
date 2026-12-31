// macOS self-update without Apple code signing (Squirrel.Mac only installs signed apps).
// 1. download the release's universal .zip (the file listed in latest-mac.yml) and check its sha512
// 2. unpack it with ditto into <userData>/update, check bundle id, version and release signing identity
// 3. on restart / quit a detached helper script waits for this process to exit, moves the old .app aside,
//    moves the new one in (rolls back on failure), clears the quarantine flag and relaunches with `open`.
// When the app cannot replace itself (run from the dmg, App Translocation, a folder it cannot write)
// the caller falls back to the manual download page.
import { app } from "electron";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, closeSync, constants, createWriteStream, existsSync, lstatSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import macSigning from "../../../../config/mac-signing.json" with { type: "json" };
import { brandedMacPath } from "../shared/brand.ts";

export const RELEASES = "https://github.com/WenzhuoFAN/claude-studio/releases";
const UPDATE_DIR = () => path.join(app.getPath("userData"), "update");
export const UPDATE_LOG = () => path.join(UPDATE_DIR(), "update.log");

/** The running .app bundle (…/Starweave Studio.app). */
export function currentBundle(): string {
  return path.resolve(app.getPath("exe"), "..", "..", "..");
}

/** Where this copy belongs: beside itself under the product name. Names the user chose and occupied places are left alone. */
export function brandedBundle(bundle = currentBundle()): string {
  const target = brandedMacPath(bundle);
  return target !== bundle && lstatSync(target, { throwIfNoEntry: false }) ? bundle : target;
}

/** Can this copy replace itself? null = yes, otherwise why not (shown to the user). */
export function cannotSelfUpdate(bundle = currentBundle()): string | null {
  if (!bundle.endsWith(".app")) return "找不到应用包";
  if (bundle.startsWith("/Volumes/")) return "应用正在从安装盘（dmg）里运行：请先把它拖进「应用程序」";
  if (bundle.includes("/AppTranslocation/")) return "macOS 把应用放在了临时位置运行（App Translocation）：请把它拖进「应用程序」后再打开";
  try {
    accessSync(path.dirname(bundle), constants.W_OK);
    accessSync(bundle, constants.W_OK);
  } catch {
    return `没有权限替换 ${bundle}（需要管理员账户）`;
  }
  return null;
}

const run = (cmd: string, args: string[]) =>
  new Promise<string>((resolve, reject) =>
    execFile(cmd, args, { timeout: 300000, maxBuffer: 4 * 1024 * 1024 }, (err, out, errOut) => (err ? reject(new Error(`${path.basename(cmd)}: ${String(errOut || err.message).trim().slice(0, 300)}`)) : resolve(String(out).trim()))),
  );
const plist = (appPath: string, key: string) => run("/usr/libexec/PlistBuddy", ["-c", `Print :${key}`, path.join(appPath, "Contents", "Info.plist")]);

export class MacUpdateIdentityError extends Error {}

async function checkReleaseIdentity(bundle: string) {
  const requirement = `designated => identifier "${macSigning.bundleId}" and certificate root = H"${macSigning.certificateSha1}"`;
  for (const arch of ["arm64", "x86_64"]) {
    const info = await run("/usr/bin/codesign", ["--display", "--arch", arch, "-r-", bundle]).catch(() => "");
    if (!info.split("\n").includes(requirement))
      throw new MacUpdateIdentityError(`macOS 更新包的签名身份与正式版不一致（${arch}），已停止安装`);
  }
}

/** The staged app may have been on disk for hours while tasks drained. */
export async function verifyMacUpdate(bundle: string, version: string) {
  const why = cannotSelfUpdate();
  if (why) throw new Error(why);
  if ((await plist(bundle, "CFBundleIdentifier")) !== macSigning.bundleId || (await plist(bundle, "CFBundleShortVersionString")) !== version)
    throw new MacUpdateIdentityError("待安装应用的标识或版本不符合授权");
  await checkReleaseIdentity(bundle);
  await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--all-architectures", bundle]);
}

export interface MacFile {
  url: string;
  sha512: string;
  size?: number;
}

/** The zip from latest-mac.yml (electron-updater's UpdateInfo.files). */
export function pickZip(files: MacFile[] | undefined): MacFile | undefined {
  return (files ?? []).find((f) => /\.zip$/i.test(f.url) && /universal/i.test(f.url)) ?? (files ?? []).find((f) => /\.zip$/i.test(f.url));
}

/**
 * Download + verify + unpack. Returns the path of the unpacked new .app.
 * `zipFile` (tests): use a local zip instead of downloading (no checksum then).
 */
export async function prepareMacUpdate(version: string, file: MacFile | undefined, onPercent: (p: number) => void, signal?: AbortSignal, zipFile?: string): Promise<string> {
  const root = UPDATE_DIR();
  await mkdir(root, { recursive: true });
  // A previously verified application can still be installed if this download
  // fails. Never clear it, the update log or an active installer script on entry.
  const prior = (await readdir(root)).filter((name) => /^stage-[a-zA-Z0-9]{6}$/.test(name) || name === "new" || name === "update.zip");
  const dir = await mkdtemp(path.join(root, "stage-"));
  const discard = (folder: string) => rm(folder, { recursive: true, force: true }).catch(() => {});
  try {
    const ready = await unpack(dir, version, file, onPercent, signal, zipFile);
    for (const name of prior) await discard(path.join(root, name));
    return ready;
  } catch (e) {
    await discard(dir);
    throw e;
  }
}

async function unpack(dir: string, version: string, file: MacFile | undefined, onPercent: (p: number) => void, signal?: AbortSignal, zipFile?: string) {
  let zip = zipFile;
  if (!zip) {
    if (!file) throw new Error("发布里没有 mac 的 zip 文件");
    const url = /^https:\/\//.test(file.url) ? file.url : `${RELEASES}/download/v${version}/${encodeURIComponent(file.url)}`;
    zip = path.join(dir, "update.zip");
    const res = await fetch(url, { signal });
    if (!res.ok || !res.body) throw new Error(`下载失败：HTTP ${res.status}`);
    const total = Number(res.headers.get("content-length") ?? file.size ?? 0);
    const hash = createHash("sha512");
    let got = 0;
    let last = -1;
    const body = Readable.fromWeb(res.body as any);
    body.on("data", (c: Buffer) => {
      hash.update(c);
      got += c.length;
      const p = total ? Math.floor((got / total) * 100) : -1;
      if (p !== last && p >= 0) onPercent((last = p));
    });
    await pipeline(body, createWriteStream(zip), signal ? { signal } : {});
    if (hash.digest("base64") !== file.sha512) throw new Error("校验失败（sha512 和 latest-mac.yml 不一致），已丢弃下载的文件");
  }
  const out = path.join(dir, "new");
  await mkdir(out);
  await run("/usr/bin/ditto", ["-x", "-k", zip, out]);
  const name = (await readdir(out)).find((n) => n.endsWith(".app"));
  if (!name) throw new Error("更新包里没有 .app");
  const newApp = path.join(out, name);
  const id = await plist(newApp, "CFBundleIdentifier");
  const mine = await plist(currentBundle(), "CFBundleIdentifier").catch(() => id);
  if (id !== mine) throw new Error(`更新包的应用标识不对（${id}）`);
  const v = await plist(newApp, "CFBundleShortVersionString");
  if (!zipFile && v !== version) throw new Error(`更新包的版本是 ${v}，应该是 ${version}`);
  if (!zipFile) {
    await checkReleaseIdentity(newApp);
    await rm(zip, { force: true });
  }
  return newApp;
}

const HELPER = `#!/bin/bash
# Starweave Studio: replace the app after it quits. Args: pid old-app new-app relaunch(1/0) final-app
# An empty new-app only gives the installed app its final name.
PID="$1"; OLD="$2"; NEW="$3"; RELAUNCH="$4"; FINAL="\${5:-$OLD}"
rename_app() {
  [ "$FINAL" != "$OLD" ] || return 0
  if [ -e "$FINAL" ] || [ -L "$FINAL" ] || ! mv "$OLD" "$FINAL"; then echo "kept the name $OLD"; FINAL="$OLD"; return 0; fi
  echo "$(date '+%F %T') renamed: $OLD -> $FINAL"
  # Leave no link at the old path: System Settings would keep showing the old name, the Dock a second icon.
  /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$FINAL" 2>/dev/null
  repin_dock
}
# The Dock drops an item whose file is gone. Point ours, if there is one, to the new path.
repin_dock() {
  local list i=0 item url changed=
  list="$(mktemp -t studio-dock)" && /usr/bin/defaults export com.apple.dock "$list" 2>/dev/null || return 0
  edit() { /usr/libexec/PlistBuddy -c "$1" "$list" 2>/dev/null; }
  while item=":persistent-apps:$i:tile-data" && edit "Print $item" >/dev/null; do
    url="$(edit "Print $item:file-data:_CFURLString")"
    case "$url" in
      "$OLD" | "$OLD/") url="$FINAL" ;;
      "file://\${OLD// /%20}/") url="file://\${FINAL// /%20}/" ;;
      *) url= ;;
    esac
    if [ -n "$url" ] && edit "Set $item:file-data:_CFURLString $url"; then
      edit "Delete $item:file-data:_CFURLAliasData"; edit "Delete $item:book"
      edit "Set $item:file-label $(basename "$FINAL" .app)"
      changed=1
    fi
    i=$((i + 1))
  done
  if [ -n "$changed" ] && /usr/bin/defaults import com.apple.dock "$list"; then /usr/bin/killall Dock; sleep 1; echo "Dock item updated"; fi
  rm -f "$list"
}
echo "$(date '+%F %T') waiting for pid $PID"
for i in $(seq 1 240); do kill -0 "$PID" 2>/dev/null || break; sleep 0.5; done
if kill -0 "$PID" 2>/dev/null; then echo "the app did not quit: update skipped"; exit 1; fi
if [ -z "$NEW" ]; then
  # Reopened already, or a background process is still using the files: the next quit tries again.
  for i in $(seq 1 10); do pgrep -f "$OLD/Contents/" >/dev/null || break; sleep 0.5; done
  if pgrep -f "$OLD/Contents/" >/dev/null; then echo "still in use: rename skipped"; exit 0; fi
  rename_app
  exit 0
fi
if [ ! -d "$NEW/Contents/MacOS" ]; then echo "new app missing: $NEW"; exit 1; fi
/usr/bin/xattr -dr com.apple.quarantine "$NEW" 2>/dev/null
BAK="$(dirname "$OLD")/.$(basename "$OLD" .app).old-$$.app"
if ! mv "$OLD" "$BAK"; then echo "cannot move the old app aside"; [ "$RELAUNCH" = 1 ] && /usr/bin/open "$OLD"; exit 1; fi
if ! mv "$NEW" "$OLD"; then
  echo "cannot move the new app in: rolling back"
  rm -rf "$OLD" 2>/dev/null; mv "$BAK" "$OLD"
  [ "$RELAUNCH" = 1 ] && /usr/bin/open "$OLD"; exit 1
fi
rm -rf "$BAK"
/usr/bin/xattr -dr com.apple.quarantine "$OLD" 2>/dev/null
echo "$(date '+%F %T') updated: $OLD"
rename_app
[ "$RELAUNCH" = 1 ] && /usr/bin/open "$FINAL"
exit 0
`;

/** Start the helper (detached); the caller quits the app right after. */
export function spawnMacInstaller(newApp: string, relaunch: boolean, bundle = currentBundle()): void {
  if (!existsSync(newApp)) throw new Error("下载的新版本不见了，请重新检查更新");
  startHelper(bundle, newApp, relaunch);
}

/** On quit without an update: an app still called ClaudeStudio.app gets the product name. */
export function renameMacBundle(bundle = currentBundle()): boolean {
  if (cannotSelfUpdate(bundle) || brandedBundle(bundle) === bundle) return false;
  startHelper(bundle, "", false);
  return true;
}

function startHelper(bundle: string, newApp: string, relaunch: boolean) {
  const dir = UPDATE_DIR();
  mkdirSync(dir, { recursive: true });
  const script = path.join(dir, "install.sh");
  writeFileSync(script, HELPER, { mode: 0o755 });
  const log = openSync(UPDATE_LOG(), "a");
  try {
    const p = spawn("/bin/bash", [script, String(process.pid), bundle, newApp, relaunch ? "1" : "0", brandedBundle(bundle)], { detached: true, stdio: ["ignore", log, log] });
    p.once("error", (e) => console.error("[update] 无法启动安装脚本", e.message));
    if (!p.pid) throw new Error("无法启动安装脚本");
    p.unref();
  } finally {
    closeSync(log);
  }
}
