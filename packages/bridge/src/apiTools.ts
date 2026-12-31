// Function definitions for API members whose provider documents tool calling.
// The reply is turned back into the same {studioTool, arguments} request, so
// permissions, history and review stay in one place.

export interface ApiTool {
  type: "function";
  function: { name: string; description: string; parameters: { type: "object"; properties: Record<string, object>; required?: string[] } };
}

const HOSTS = new Set([
  "open.bigmodel.cn",
  "api.z.ai",
  "api.moonshot.cn",
  "api.moonshot.ai",
  "api.deepseek.com",
  "dashscope.aliyuncs.com",
  "dashscope-intl.aliyuncs.com",
  "api.openai.com",
]);

/** Other endpoints keep the JSON protocol: many local servers ignore "tools" without an error. */
export function nativeTools(baseUrl?: string): boolean {
  try {
    const url = new URL(baseUrl ?? "");
    return url.protocol === "https:" && HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

const text = (description: string) => ({ type: "string", description });
const int = (description: string) => ({ type: "integer", description });
const tool = (name: string, description: string, properties: Record<string, object>, required: string[]): ApiTool => ({
  type: "function",
  function: { name, description, parameters: { type: "object", properties, required } },
});

export function memberTools(allow: { edit: boolean; run: boolean; computer: boolean; desktopStarted?: boolean; programs: string[] }): ApiTool[] {
  const file = text("副本内的相对路径，用 / 分隔");
  const tools = [
    tool("list_files", "列出一层目录", { path: text("相对目录，根目录填 ."), offset: int("分页起点") }, ["path"]),
    tool("read_file", "分页读取文本文件。填 find 时只取命中片段", {
      path: file, also: { type: "array", items: { type: "string" }, maxItems: 5, description: "同时读取的其他小文件，不能与分页或查找参数合用" },
      offset: int("分页起点"), length: int("最多读取的字符数，1 到 16000"), find: text("要定位的原文"),
    }, ["path"]),
  ];
  if (allow.edit)
    tools.push(
      tool("write_file", "新建或覆盖文件", { path: file, content: text("完整内容") }, ["path", "content"]),
      tool("edit_file", "替换文件中唯一的一处原文", { path: file, oldText: text("唯一原文"), newText: text("替换文本") }, ["path", "oldText", "newText"]),
      tool("delete_file", "删除单个文件", { path: file }, ["path"]),
    );
  if (allow.run)
    tools.push(
      tool("run_command", "在离线沙箱运行单个命令" + (allow.programs.includes("bash") ? "。管道和多步脚本用 bash，参数为 -c 和脚本" : "，不经过 shell"), {
        program: { type: "string", enum: allow.programs, description: "程序" },
        args: { type: "array", items: { type: "string" }, description: "参数" },
        cwd: text("相对目录，默认为根目录"),
      }, ["program"]),
    );
  if (allow.computer && !allow.desktopStarted) {
    tools.push(tool("computer_use", "仅桌面任务。先观察，获准后才能交互。", {
      action: { type: "string", enum: ["observe"] },
    }, ["action"]));
  } else if (allow.computer)
    tools.push(
      tool("computer_use", "观察或操作用户的真实桌面。文件操作用其他函数", {
        action: { type: "string", enum: ["observe", "click", "type", "key", "scroll", "release"], description: "先 observe，用完 release" },
        snapshotId: text("最近一次 observe 返回的编号"),
        x: { type: "number", description: "截图内的横坐标" },
        y: { type: "number", description: "截图内的纵坐标" },
        button: { type: "string", enum: ["left", "right", "double"], description: "鼠标按键" },
        text: text("要输入的文字"),
        key: text("按键名"),
        modifiers: { type: "array", items: { type: "string", enum: ["ctrl", "alt", "shift", "meta"] }, description: "修饰键" },
        delta: int("滚动量，-20 到 20"),
      }, ["action"]),
    );
  return tools;
}

/** Broken arguments stay broken: the caller's format check then asks for the call again. */
export function toolRequest(call: { name?: string; arguments?: string }): string {
  return `{"studioTool":${JSON.stringify(call.name ?? "")},"arguments":${call.arguments?.trim() || "{}"}}`;
}
