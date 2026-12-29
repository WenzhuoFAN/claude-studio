import type { RunEvent } from "../../shared/types";

export const TOOL_LABEL: Record<string, string> = {
  submit_tasks: "批量委派",
  submit_task: "委派",
  wait_all: "等待全部",
  wait_any: "等待任一",
  browser_navigate: "🌐 打开网页",
  tabs_context_mcp: "🌐 查看标签页",
  tabs_create_mcp: "🌐 新标签页",
  navigate: "🌐 打开网页",
  read_page: "🌐 读取页面",
  get_page_text: "🌐 读取文字",
  find: "🌐 查找元素",
  computer: "🌐 操作页面",
  computer_use: "操作桌面",
  tool_call_format: "工具调用格式检查",
  form_input: "🌐 填表",
  javascript_tool: "🌐 运行脚本",
  browser_batch: "🌐 连续操作",
  list_connected_browsers: "🌐 查看已连接的浏览器",
  browser_navigate_back: "🌐 后退",
  browser_snapshot: "🌐 读取页面",
  browser_click: "🌐 点击",
  browser_type: "🌐 输入",
  browser_fill_form: "🌐 填表",
  browser_select_option: "🌐 选择",
  browser_press_key: "🌐 按键",
  browser_hover: "🌐 悬停",
  browser_take_screenshot: "🌐 截图",
  browser_wait_for: "🌐 等待",
  browser_tabs: "🌐 标签页",
  browser_close: "🌐 关闭浏览器",
  browser_evaluate: "🌐 运行脚本",
  browser_file_upload: "🌐 上传文件",
  browser_handle_dialog: "🌐 处理弹窗",
  wait_delegation: "继续等待后台委派",
  cancel_delegation: "取消委派",
  project_status: "查看项目看板",
  coordinate_project: "项目统筹",
  list_project_conversations: "查看同项目对话",
  read_project_conversation: "读取对话记录",
  send_project_instruction: "发送项目指令",
  claim_files: "占用文件",
  release_files: "释放文件",
  wait_for_files: "排队等待",
  post_note: "留言",
  read_notes: "读留言",
};

export const shortToolName = (name: string) => name.replace(/^mcp__.+?__/, "");

type Tool = Extract<RunEvent, { k: "tool" }>;
type Activity = { label: string; target?: string };

const TOOL_ACTION: Record<string, string> = {
  read: "读取文件", read_file: "读取文件", view_file: "读取文件", read_many_files: "读取文件",
  write: "写入文件", write_file: "写入文件",
  edit: "编辑文件", multiedit: "编辑文件", edit_file: "编辑文件", apply_patch: "编辑文件", replace_file_content: "编辑文件", multi_replace_file_content: "编辑文件",
  glob: "查找文件", find_files: "查找文件", find_by_name: "查找文件",
  grep: "搜索内容", grep_search: "搜索内容", search_files: "搜索内容",
  list_directory: "查看目录", list_dir: "查看目录",
  update_steps: "更新任务计划", todowrite: "更新任务计划", manage_task: "管理任务",
  begin_verification: "记录验证前的文件摘要", record_verification: "记录验证结果", consult_deputy: "与副组长讨论",
  search_web: "搜索网页", websearch: "搜索网页", webfetch: "读取网页",
};

const SHELL_TOOLS = new Set(["bash", "powershell", "run_command", "shell", "exec_command"]);
const SUBJECT_ACTIONS = new Set([
  "读取文件", "写入文件", "编辑文件", "查找文件", "查看目录", "搜索内容", "搜索网页",
  "委派", "批量委派", "与副组长讨论", "占用文件", "排队等待",
]);
const COMMAND_ACTION: Record<string, string> = {
  rg: "搜索内容", grep: "搜索内容", ag: "搜索内容", find: "查找文件", fd: "查找文件",
  ls: "查看目录", dir: "查看目录", tree: "查看目录结构", pwd: "查看当前目录", cd: "切换工作目录",
  cat: "读取文件", head: "读取文件", tail: "读取文件", less: "读取文件", sed: "读取文件",
  "get-content": "读取文件", "get-childitem": "查看目录", "select-string": "搜索内容",
  du: "检查目录占用", df: "检查磁盘空间", stat: "查看文件信息", wc: "统计文本数量",
  cp: "复制文件", mv: "移动文件", rm: "删除文件", mkdir: "创建目录", touch: "创建或更新文件",
  curl: "请求网络接口", wget: "下载文件",
  ps: "检查进程", pgrep: "查找进程", lsof: "检查文件与端口", kill: "停止进程",
  echo: "输出文本", printf: "输出文本", sleep: "等待",
  python: "运行 Python 脚本", python3: "运行 Python 脚本", node: "运行 Node.js 脚本",
  tsc: "类型检查", eslint: "检查代码", pytest: "运行测试", vitest: "运行测试", jest: "运行测试",
  make: "执行构建任务", cmake: "执行构建任务", xcodebuild: "执行 Xcode 构建任务",
};
const GIT_ACTION: Record<string, string> = {
  status: "检查 Git 状态", diff: "查看代码差异", log: "查看提交记录", show: "查看提交内容",
  "rev-parse": "检查 Git 仓库", "ls-files": "查看版本控制文件", branch: "查看或管理分支",
  add: "暂存改动", commit: "提交改动", push: "推送改动", fetch: "拉取远端记录", pull: "同步远端改动",
  checkout: "切换 Git 版本", switch: "切换 Git 分支",
};
const BUILD_ACTION: Record<string, string> = {
  test: "运行测试", lint: "检查代码", typecheck: "类型检查", check: "运行检查",
  build: "构建项目", install: "安装依赖", ci: "安装依赖", package: "打包项目",
};
const lookup = (labels: Record<string, string>, key: string) => Object.hasOwn(labels, key) ? labels[key] : undefined;
const compact = (text: string, limit: number) => {
  const value = text.replace(/\s+/g, " ").trim();
  return value.length > limit ? value.slice(0, limit) + "…" : value;
};
const unquote = (word: string) => word.replace(/^(['"])([\s\S]*)\1$/, "$2");
const programName = (word: string) => unquote(word).split(/[\\/]/).at(-1)!.replace(/\.exe$/i, "").toLowerCase();
function shortTarget(text: string) {
  if (!text || /^[{\[]/.test(text)) return undefined;
  const parts = text.split(/[\\/]/);
  return compact(text.length > 40 && parts.length > 2 ? "…/" + parts.slice(-2).join("/") : text, 44);
}

/** Inspect simple command chains for display only. Quoted text and embedded scripts are not treated as commands. */
function commandParts(raw: string): { words: string[]; next?: string }[] {
  let command = raw.trim();
  const wrapper = command.match(/^("[^"]+"|'[^']+'|\S+)\s+(?:-[a-z]*c|-Command|\/c)\s+([\s\S]+)$/i);
  if (wrapper && /^(?:bash|sh|zsh|fish|powershell|pwsh|cmd)$/.test(programName(wrapper[1]))) command = unquote(wrapper[2]);
  const tokens = command.slice(0, 4096).match(/(?:'[^']*'|"(?:\\.|[^"\\])*"|\\[^\n]|[^\s"'\\|&;])+|&&|\|\||[;|&\n]/g) ?? [];
  const parts: { words: string[]; next?: string }[] = [];
  let words: string[] = [];
  for (const token of tokens) {
    if (token.startsWith("<<") || token.startsWith("#")) break;
    if (/^(?:&&|\|\||[;|&\n])$/.test(token)) {
      if (words.length) parts.push({ words, next: token });
      words = [];
    } else words.push(unquote(token));
  }
  if (words.length) parts.push({ words });
  return parts;
}

function commandActivity(program: string, args: string[]): Activity {
  const subcommand = args.find(arg => Object.hasOwn(BUILD_ACTION, arg.split(":")[0]));
  if (program === "git") return { label: lookup(GIT_ACTION, args.find(arg => Object.hasOwn(GIT_ACTION, arg)) ?? "") ?? "操作 Git 仓库" };
  if (/^(?:npm|pnpm|yarn|bun|cargo|go|swift|dotnet|mvn|gradle)$/.test(program) && subcommand)
    return { label: BUILD_ACTION[subcommand.split(":")[0]] };
  if ((program === "node" && args.includes("--test")) || (/^python3?$/.test(program) && args[0] === "-m" && args[1] === "pytest"))
    return { label: "运行测试" };
  if (/^(?:npx|pnpx)$/.test(program) && args[0] && Object.hasOwn(COMMAND_ACTION, args[0]))
    return { label: COMMAND_ACTION[args[0]] };
  const label = program === "ls" && args.some(arg => /^-[a-z]*l/i.test(arg)) ? "查看文件信息"
    : program === "sed" && args.some(arg => /^-i/.test(arg)) ? "编辑文件"
    : lookup(COMMAND_ACTION, program) ?? (/^[\w.+-]{1,32}$/.test(program) ? "运行 " + program : "运行命令");
  if (!["读取文件", "编辑文件", "查看目录", "查看目录结构", "检查目录占用", "查看文件信息", "查找文件"].includes(label)) return { label };
  const paths = args.filter(arg => arg && !arg.startsWith("-") && !/[<>=]/.test(arg));
  const target = shortTarget((program === "sed" ? paths.at(-1) : paths[0]) ?? "");
  return { label, target: target && paths.length > 1 && program !== "sed" ? target + " 等" : target };
}

function commandActivities(cmd: string): Activity[] {
  const parts = commandParts(cmd);
  const activities: Activity[] = [];
  let previous = "";
  for (let i = 0; i < parts.length; i++) {
    const words = [...parts[i].words];
    while (words.length > 1 && (/^\w+=/.test(words[0]) || ["env", "command", "sudo", "time"].includes(words[0]))) words.shift();
    const program = programName(words[0] ?? "");
    if (program === "wc" && words.slice(1).some(arg => arg === "--lines" || /^-[a-z]*l/.test(arg)) &&
        parts[i - 1]?.next === "|" && ["ls", "find", "fd"].includes(previous)) {
      const listed = activities.pop();
      activities.push({ label: "统计文件数量", target: listed?.target });
    } else activities.push(commandActivity(program, words.slice(1)));
    previous = program;
  }
  return activities.length ? activities : [{ label: "运行命令" }];
}

function toolActivities(ev: Tool): Activity[] {
  // Use the model's own concise explanation when the provider supplies one.
  const description = typeof ev.description === "string" ? compact(ev.description, 100) : "";
  if (description && !/^[{\[]/.test(description)) return [{ label: description }];
  const name = shortToolName(ev.name);
  const key = name.toLowerCase();
  // The API coordinator includes the tool name in its argument summary.
  const subject = (ev.summary ?? "").trim();
  const detail = subject.startsWith(name + " ") ? subject.slice(name.length + 1) : subject;
  if (SHELL_TOOLS.has(key)) return commandActivities(ev.cmd || detail);
  const label = lookup(TOOL_ACTION, key) ?? lookup(TOOL_LABEL, name)?.replace(/^🌐 /, "") ?? name;
  return [{ label: label || "调用工具", target: SUBJECT_ACTIONS.has(label) ? shortTarget(detail) : undefined }];
}

/** Combine repeated operations so a folded group describes the work rather than listing commands. */
export function summarizeToolGroup(tools: readonly Tool[]): string {
  const groups = new Map<string, Set<string>>();
  for (const tool of tools) {
    for (const { label, target } of toolActivities(tool)) {
      const targets = groups.get(label) ?? new Set<string>();
      if (target) targets.add(target);
      groups.set(label, targets);
    }
  }
  const entries = [...groups];
  // Preserve the earliest (or active) operation and the most recent kinds of
  // work when a long chain contains too many different actions for one line.
  const visible = entries.length > 4 ? [entries[0], ...entries.slice(-3)] : entries;
  const descriptions = visible.map(([label, targets]) => {
    const names = [...targets].slice(0, 2).join("、");
    return names ? `${label}（${names}${targets.size > 2 ? " 等" : ""}）` : label;
  });
  return descriptions.join("、") + (groups.size > descriptions.length ? " 等操作" : "");
}
