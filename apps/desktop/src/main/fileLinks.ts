// Opens the local files that replies link to. The path comes from a model, so a click only ever shows
// something: a program or script is selected in its folder instead of started, and a network path is
// refused before it is touched (on Windows, just looking at one signs in to that server).
import { existsSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** Opening these runs or installs something, or (.lnk, .webloc) goes to something that may. */
const RUNS = new Set(
  ("action ahk app appinstaller application appref-ms appx appxbundle au3 bat chm cmd com command cpl desktop diagcab exe fileloc hlp hta " +
    "inetloc inf jar jnlp jse lnk mobileconfig mpkg msc msi msix msixbundle msp mst pif pkg pl prefpane ps1 py pyw pyz rb reg scf scpt " +
    "scptd scr settingcontent-ms sh terminal tool url vbe vbs webloc workflow ws wsc wsf wsh xll").split(" "),
);

export function runsCode(file: string, win = process.platform === "win32"): boolean {
  const ext = path.extname(file).slice(1).toLowerCase();
  if (RUNS.has(ext) || (win && ext === "js")) return true; // .js: an editor on a Mac, Windows Script Host on Windows
  // macOS starts an executable without an extension in Terminal (the 13 of python3.13 is not one)
  const st = statSync(file);
  return !win && !/[a-z]/.test(ext) && st.isFile() && (st.mode & 0o111) !== 0;
}

const decode = (s: string) =>
  s.replace(/(?:%[\da-f]{2})+/gi, (x) => {
    try {
      return decodeURIComponent(x);
    } catch {
      return x;
    }
  });

/** The absolute paths a link may mean, most literal first: as written, decoded, then without its line (:12, #L12). */
export function linkPaths(target: string, base: string, win = process.platform === "win32", home = os.homedir()): string[] {
  const P = win ? path.win32 : path.posix;
  const local = target.trim().replace(/^file:\/\/(?:localhost)?(?=\/)/i, "").replace(/^\/(?=[a-z]:[\\/])/i, "");
  if (/^file:/i.test(local)) return []; // on another computer
  const bare = local.replace(/(?:#[^#\\/]*|:\d[\d:-]*)$/, "");
  let out = [local, decode(local), bare, decode(bare)]
    .filter(Boolean)
    // a name typed on a Mac may be stored with its accents or dakuten as separate characters
    .flatMap((x) => [x, x.normalize("NFC"), x.normalize("NFD")])
    .flatMap((x) => {
      if (/^~[\\/]/.test(x)) return [P.join(home, x.slice(2))];
      // "/docs/a.md" can also be meant from the project folder
      return /^[\\/]/.test(x) ? [P.resolve(base, x), P.join(base, x)] : [P.resolve(base, x)];
    });
  if (win) {
    const root = P.parse(base).root.toLowerCase();
    out = out
      .map((p) => p.replace(/[. ]+$/, "")) // Windows ignores these: "a.bat." is a.bat
      // no server other than the project's own, no alternate data streams
      .filter((p) => (!p.startsWith("\\\\") || P.parse(p).root.toLowerCase() === root) && !p.slice(2).includes(":"));
  }
  return [...new Set(out)];
}

/** Open it. Returns what the user should know, "" when it simply opened. */
export async function openFileLink(target: string, base: string, shell: Pick<Electron.Shell, "openPath" | "showItemInFolder">): Promise<string> {
  const found = linkPaths(target, base).find((p) => existsSync(p));
  if (!found) return `找不到文件：${target}`;
  let file = found;
  try {
    file = realpathSync.native(found); // a link must not hide what it leads to
  } catch {
    // some virtual drives on Windows cannot tell
  }
  let why = "这是程序或脚本，没有直接运行";
  if (!runsCode(file)) {
    const error = await shell.openPath(file);
    if (!error) return "";
    why = `系统没能打开它（${error}）`;
  }
  shell.showItemInFolder(file);
  return `${why}。已在文件夹中选中`;
}
