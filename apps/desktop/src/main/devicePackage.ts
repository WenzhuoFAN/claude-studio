import path from "node:path";
import type { Machine } from "../shared/handoff";
import type { CodeFile, CodeScan } from "./transferGit";
import { pathRegistry } from "./transferArchive.ts";

const tools: [RegExp, string][] = [
  [/(^|\/)package\.json$/i, "node"],
  [/(^|\/)(pyproject\.toml|requirements[^/]*\.txt|Pipfile|setup\.py)$/i, "python"],
  [/\.(xcodeproj|xcworkspace)\//i, "xcode"],
  [/(^|\/)Cargo\.(toml|lock)$/i, "rust"],
  [/\.(csproj|fsproj|sln)$/i, "dotnet"],
  [/(^|\/)(pom\.xml|build\.gradle(?:\.kts)?)$/i, "java"],
  [/(^|\/)go\.mod$/i, "go"],
];
const native = /\.(?:node|dylib|so(?:\.\d+)*|dll|pyd|exe|o|a|lib|pdb|pyc)$/i;
const specific = /(?:^|\/)(darwin|macos|win32|windows|linux)[-_](arm64|x64|aarch64|x86_64|ia32|arm)(?:[-_.\/]|$)/i;
function foreignBuild(file: CodeFile, target: Machine) {
  // A prebuilds directory may already contain the correct binary. A .obj in
  // an art folder is often a 3D model and must not be treated as compiler output.
  const match = specific.exec(file.path.toLowerCase());
  const binary = native.test(file.path) || /(?:^|\/)(?:build|obj|out)\/.*\.obj$/i.test(file.path);
  if (!match) return binary;
  if (!binary && /\.[^/]+$/.test(file.path)) return false;
  const platform = match[1] === "macos" ? "darwin" : match[1] === "windows" ? "win32" : match[1];
  const arch = match[2] === "x86_64" ? "x64" : match[2] === "aarch64" ? "arm64" : match[2];
  return platform !== target.platform || arch !== target.arch;
}
const length = (name: string, platform: Machine["platform"]) => platform === "win32" ? name.length : Buffer.byteLength(name);
export const toolList = (files: { path: string }[]) => tools.filter(([pattern]) => files.some(f => pattern.test(f.path))).map(([, tool]) => tool);

// The sender knows only the shortest possible destination. Check the actual
// directory again on the receiving machine, including the temporary sibling
// used by ProjectTransfer.import before it publishes the project.
export function fitsProjectPath(platform: Machine["platform"], longest: number, folder?: string) {
  const windows = platform === "win32";
  const paths = windows ? path.win32 : path.posix;
  const dest = folder ?? (windows ? "C:\\p" : "/p");
  const staged = paths.join(paths.dirname(dest), ".starweave-XXXXXX", "project");
  return Math.max(length(dest, platform), length(staged, platform)) + 1 + longest < (windows ? 260 : 1024);
}

export function checkTargetPaths(files: CodeFile[], platform: Machine["platform"]) {
  let longest = 0, name = "";
  for (const f of files) {
    const width = length(f.path, platform);
    if (width > longest) { longest = width; name = f.path; }
  }
  if (!fitsProjectPath(platform, longest))
    throw new Error("目标系统无法还原，路径过长。请缩短路径、取消勾选相关可选文件，或只带对话和附件：" + name);
}

/** Move potentially useful native artifacts into the explicit choices. Never
 * remove source directories just because they are called build, bin or target. */
export function forTarget(scan: CodeScan, source: Machine, target: Machine): CodeScan {
  if ((scan.git || scan.repos.length) && !target.git)
    throw new Error("接收设备上找不到 Git。请先安装 Git 并刷新设备，或只带对话和附件。");
  const warnings = [...scan.warnings], excluded = [...scan.excluded];
  const windows = target.platform === "win32";
  const cross = source.platform !== target.platform || source.arch !== target.arch;
  const register = pathRegistry(), files: CodeFile[] = [], candidates = new Map<string, CodeFile[]>();
  const optional: CodeScan["optional"] = [];
  let links = 0, executables = 0, rebuild = 0;
  function fit(file: CodeFile) {
    if (windows && file.link) { links++; excluded.push(file.path); return; }
    if (windows && file.mode === 0o755) { executables++; return { ...file, mode: 0o644 }; }
    return file;
  }
  for (const option of scan.optional) {
    const items = (scan.candidates.get(option.path) ?? []).flatMap(f => fit(f) ?? []);
    if (items.length) {
      candidates.set(option.path, items);
      optional.push(option);
    }
  }
  for (const file of scan.files) {
    const f = fit(file);
    if (!f) continue;
    if (cross && !f.link && foreignBuild(f, target)) {
      rebuild++;
      optional.push({ path: f.path, size: f.size, secret: false });
      candidates.set(f.path, [f]);
      continue;
    }
    register(f.path);
    files.push(f);
  }
  if (cross) {
    const os = { darwin: "macOS", win32: "Windows", linux: "Linux" };
    warnings.push(`从 ${os[source.platform]} · ${source.arch} 转到 ${os[target.platform]} · ${target.arch}。请按锁文件在接收端重装依赖。` +
      (rebuild ? `有 ${rebuild} 个平台相关文件默认不带，可在上方勾选。` : ""));
  }
  if (links) warnings.push(`Windows 不恢复符号链接，本次跳过 ${links} 项。请在接收后核对引用。`);
  if (executables) warnings.push("Windows 不使用 Unix 执行权限，文件内容和换行符会保留。");
  if (target.platform !== "darwin" && toolList(files).includes("xcode"))
    warnings.push("Xcode 项目可以继续编辑，构建和签名仍需 Mac。");
  checkTargetPaths(files, target.platform);
  if (windows && files.some(f => f.path.length >= 180))
    warnings.push("项目中有较长的路径，接收时请选靠近盘符的短目录。");
  if (rebuild && (scan.git || scan.repos.length)) warnings.push("Git 历史与暂存区会保留。未带走的已跟踪文件会显示为删除。");
  return { ...scan, files, candidates, optional, warnings, excluded };
}

/** Use exactly the same accounting at preview, preflight and before extraction. */
export function estimateRestore(files: { path: string; size: number }[], platform: Machine["platform"]) {
  let workBytes = 0, localBytes = 0, attachments = 0, longestPath = 0, git = false;
  const code: { path: string }[] = [];
  for (const f of files) {
    if (f.path.startsWith("code/")) {
      const name = f.path.slice(5);
      longestPath = Math.max(longestPath, length(name, platform));
      workBytes += f.size + 4096;
      code.push({ path: name });
    } else if (f.path === "repo.bundle" || f.path.startsWith("repos/")) {
      git = true;
      workBytes += f.size * 3;
    } else {
      localBytes += f.size * (f.path.startsWith("runs/") ? 3 : 1) + 4096;
      if (f.path.startsWith("attachments/")) attachments++;
    }
  }
  return { workBytes, localBytes, attachments, longestPath, git, tools: toolList(code) };
}
