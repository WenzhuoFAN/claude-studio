// A separate directive at the start or end is an explicit opt-out. Keep
// it distinct from an automatic decision that the model can override.
export function toolFreeQuestion(text: string): string | undefined {
  const line = text.trim();
  if (!line || /[\r\n\x60“”‘’「」"]|除非|必要时|需要时|如果|否则|改为|但|除了|\b(?:unless|except|if|but|instead)\b/i.test(line)) return;
  const clauses = line.split(/[，,。.!！;；]+/).map(s => s.trim()).filter(Boolean)
    .filter(c => !/^(?:请)?(?:不要|不|无需)(?:分工|委派)$/.test(c));
  if (clauses.length < 2) return;
  const directive = (c: string) =>
    /^(?:请)?(?:不用|(?:不|不需要|无需|禁止|不要)(?:使用|用|调用)?)(?:任何)?工具$/.test(c) ||
    /^(?:please )?(?:no tools|(?:do not|don't) use (?:any )?tools)$/i.test(c);
  if (directive(clauses[0])) clauses.shift();
  else if (directive(clauses[clauses.length - 1])) clauses.pop();
  else return;
  if (clauses.some(c => /工具|分工|委派|组员|派给|派发|交给|委托|浏览器|\b(?:tools?|delegate|assign|dispatch)\b/i.test(c))) return;
  return clauses.join(", ");
}

export function explicitlyToolFree(text: string): boolean {
  return toolFreeQuestion(text) !== undefined;
}

export type ReplyMode = "explicit" | "auto" | undefined;

// Match a whole request. A greeting can introduce a command and even a
// single word like "continue" may be approval for real project work.
const smallTalk = [
  /^(?:你好|您好|哈[喽啰]|嗨|嘿|早|早上好|上午好|中午好|下午好|晚上好|晚安|再见|拜拜|谢谢你?|多谢|辛苦了)(?:呀|啊|啦|哦|哈|哇)?$/,
  /^(?:(?:你)?还?在吗|在不在|你好吗|最近(?:过得)?怎么样|你是谁|你叫什么(?:名字)?|介绍一下你自己)$/,
  /^(?:(?:我想)?(?:跟我|和我|跟你|和你|随便)?聊聊天?吧?|陪我聊(?:聊|天)(?:吧|吗)?)$/,
  /^(?:hi|hello(?: there)?|hey|good (?:morning|afternoon|evening|night)|how are you|who are you|thanks|thank you|bye)$/i,
];
const chatFollowup = [
  /^(?:刚才|刚刚)(?:读到|读取|得到|返回)的(代号|编号|数值|结果)是什么\??(?: *(?:请)?(?:只|仅)(?:回复|返回|输出)\1)?$/,
  /^(?:只|仅)(?:回复|返回|输出)刚才(?:读到|算出|得到|返回)的(?:代号|编号|数字|数值|结果)$/,
  /^(?:再)?(?:举(?:一|两)?个例子|举例说明|举个例|换个(?:说法|例子)|展开讲讲|为什么)(?:吗|呢|吧)?$/,
  /^(?:再)?(?:说得?)?(?:简单|详细|通俗|简短)一?点(?:吗|呢|吧)?$/,
  /^(?:换成(?:中文|英文)|用(?:中文|英文)再说一遍|why|(?:one more|another) example|say that again|simpler)$/i,
];

function literalReply(line: string) {
  const reply = line
    .replace(/^(?:测试一下, *)?(?:(?:只|仅)(?:需|要)?)?(?:回答|回复|回|输出|说)(?:一个)? *:? */, "")
    .replace(/^(?:please )?(?:just |only )?(?:reply|respond|say)(?: with)? +/i, "");
  return reply !== line && /^(?:ok|yes|no|hi|hello|pong|收到|好的|你好|明白|是|否|\d{1,8}|[「“"][\p{L}\d ]{1,24}[」”"])(?:就好|即可)?$/iu.test(reply);
}

// Deliberately bounded, basic arithmetic only. Never evaluate the input.
function simpleMath(line: string) {
  line = line.replace(/[,。.?] *(?:(?:请)?(?:只|仅)(?:回复|输出|返回)(?:一个)?(?:结果|数字|答案)|(?:reply with|return|output) only (?:the )?(?:number|answer|result))$/i, "");
  // A bare date may refer to a schedule or an earlier conversation.
  if (/^(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[-/]\d{1,2}[-/]\d{4})$/.test(line)) return false;
  const expr = line
    .replace(/^(?:算一下|计算|直接告诉我|告诉我|what is |what's |calculate ) */i, "")
    .replace(/ *(?:等于|是|=)? *(?:几|多少|什么)?(?:呢)?$/, "")
    .replace(/ /g, "");
  const operands = expr.split(/乘以?|除以?|[加减+*/×÷−-]/);
  return operands.length >= 2 && operands.length <= 4 &&
    operands.every(n => /^(?:\d{1,6}(?:\.\d{1,4})?|[一二三四五六七八九十百零两]{1,4})$/.test(n));
}

// Questions about state, tools, other agents, or a change to be made need
// the real roster and permissions. Also exclude references to earlier work.
const needsContext = [
  // A second clause can ask for anything, including a specific colleague
  // or a project-specific command we have never seen. Keep single terms
  // such as 并发, 并行 and 后端 eligible for ordinary definitions.
  /接着|接下来|再|并(?!行|发(?:$|性|控制|编程|和|与|是|有|的))|后(?!端|台|缀|序)|\b(?:and|or|also|plus|then)\b/i,
  /我|你|这|那|本地|本机|上面|之前|刚才|刚刚|上次|上一步|下一步|现在|当前|最新|最近|实时|今天|今日|昨天|明天/,
  /时间|天气|价格|股价|新闻|版本|额度|余额|状态|进度|工具|权限|项目|工程|仓库|分支|工作区|代码|日志|报错|错误|失败|异常/,
  /问题|文件|文档|附件|目录|路径|电脑|浏览器|设置|配置|命令|脚本|任务|计划|结果|输出|工作组|组长|组员|成员|团队/,
  /窗口|对话|会话|\b(?:windows?|chats?|conversations?|threads?)\b/i,
  /委派|委托|分工|派给|交给|调用|审查|审批|授权|查|搜索|联网|测试|运行|执行|打开|修改|创建|修复|提交|推送|部署|发布/,
  /安装|删除|发送|发给|读取|写入|保存|打包|启动|占用|继续|顺便|不用/,
  /\b(?:codex|claude|gemini|deepseek|this|that|these|it|my|our|your|here|above|last|current|latest|now|today|recent|time|weather|price|news)\b/i,
  /\b(?:balance|quota|status|release|version|tools?|team|agents?|project|repo(?:sitory)?|branch|code|logs?|errors?|files?|folder|config|settings|readme|plan|change)\b/i,
  /\b(?:delegate|assign|review|search (?:for|online|the)|check|test|run|fix|commit|push|deploy|build|install|open|write|send|delete|happening|continue|resume|proceed)\b/i,
];

function standaloneQuestion(line: string) {
  const q = line
    .replace(/^(?:用(?:[一二两三123]句话|简单的?语言|通俗易懂的?语言|通俗的话|大白话)|(?:简单|简要|通俗)地?) */, "")
    .replace(/^(?:你知道|告诉我|说一下) */, "")
    .replace(/, *请?(?:(?:再|并)?举一?个例子|用[一二两三123]句话(?:回答|解释))$/, "");
  const subject = q.replaceAll("二分查找", "二分法");
  if (!/^[\p{L}\p{N} +\-]{2,80}$/u.test(q) || needsContext.some(re => re.test(subject))) return false;
  if (/^解释(?:一下|下)?(?:原因|细节|含义)?$/.test(q)) return false;
  return /^(?:什么是|什么叫|解释|介绍一下|如何理解|怎么理解|what (?:is|are) |why (?:is|are|do|does) |explain |define ).+$/i.test(q) ||
    /^为什么.+(?:会|是|能).+$/.test(q) && !/不|没/.test(q) ||
    /^.+(?:是什么|是什么意思|怎么理解|有什么区别|有何区别|有什么不同|的区别|的含义)$/.test(q);
}

/** A positive match only makes a message eligible. The caller also checks
 * permissions, attachments, handoffs, CLI support and conversation history. */
export function replyMode(text: string, inChat: boolean): ReplyMode {
  if (explicitlyToolFree(text)) return "explicit";
  if (text.length > 160 || /[\r\n]/.test(text)) return;
  const line = text.normalize("NFKC").trim().replace(/[。.!?~]+$/u, "").trim().replace(/\s+/g, " ")
    .replace(/^(?:你好|您好|哈[喽啰]|嗨|hi|hello|hey)[,!]+ */i, "")
    .replace(/^(?:请问|请你?|麻烦你?|可以|能否|能) *,? *(?:帮我|给我)? *|^(?:帮我|给我) */, "");
  if (!line) return;
  if (smallTalk.some(re => re.test(line.replace(/ *(?:👋|😊|🙂)$/, "")))) return "auto";
  if (inChat && chatFollowup.some(re => re.test(line))) return "auto";
  if (literalReply(line) || simpleMath(line)) return "auto";
  if (/^(?:讲一?个(?:笑话|睡前故事|故事)|说个笑话|tell me a joke)(?:吗|吧)?$/i.test(line)) return "auto";
  if (/^[把将][「“"][\p{L}\d '!,。]{1,60}[」”"]翻译?成(?:中文|英文)$/u.test(line)) return "auto";
  if (/^[把将]下面这句话翻译成(?:中文|英文) *: *[\p{L}\d ']{1,60}$/u.test(line)) return "auto";
  if (standaloneQuestion(line)) return "auto";
  if (needsContext.some(re => re.test(line))) return;
  if (/^翻译成(?:中文|英文) *: *[\p{L}\d ']{1,60}$/u.test(line)) return "auto";
  if (/^写一?首(?:(?:关于|有关)[\p{L}]{1,8}的)?(?:小诗|诗|五言绝句|七言绝句)$/u.test(line)) return "auto";
}

/** An entire, literal request for one relative text file. Never infer a file
 * from a substring, a previous message or a path supplied in a tool result.
 * Actual access is always checked by the native client or ApiWorkspace. */
export function fileRequest(text: string): string | undefined {
  if (text.length > 240 || /[\r\n]/.test(text)) return;
  // Only remove redundant read-only/no-write wrappers. Never remove a
  // prohibition on accessing files, using tools or sharing information.
  const line = text.trim()
    .replace(/^(?:(?:请)?只读(?:任务|模式)? *[:：]? *|read-only *: *)/i, "")
    .replace(/[，,。;；] *(?:请)?(?:不要|禁止|不得)(?:修改|编辑)(?:任何)?文件[。.]?$/u, "")
    .replace(/[.,;] +do not (?:modify|edit) (?:any )?files\.?$/i, "");
  const cn = /^(?:请)?(?:帮我)?(读取|读一下|查看|概括(?:一下)?|总结(?:一下)?|根据)( *)([^ \t，,]+?)(?: *的?内容)?(?:( *计算(?:总价|总额|合计|总数|平均值))| *并(?:用一句话)?总结)?(?:[,，] *(?:请)?(?:仅|只)(?:返回|回复|输出)(?:其中的|里面的)?(?:代号|编号|数字|数值|内容|原文|结果))?[。.!]?$/u.exec(line);
  if (cn?.[1] === "根据" && !cn[4]) return;
  const token = cn?.[3] ?? /^(?:please +)?(?:read|summarize) +([^ \t,]+?)(?: +and +summarize(?: +it)?)?(?: +in +one +sentence)?[.!]?$/i.exec(line)?.[1];
  if (!token) return;
  // Without a delimiter, additional Chinese verbs might look like part of
  // a filename. Only accept ASCII paths or an explicitly quoted name then.
  const quoted = /^(?:`([^`]+)`|"([^"]+)"|“([^”]+)”|「([^」]+)」)$/.exec(token);
  if (!quoted && ((cn && !cn[2] && /[^\x20-\x7e]/.test(token)) || /[.][a-z]+(?:并|再|且|然后|后)/i.test(token))) return;
  const file = (quoted ? token.slice(1, -1) : token).replace(/^\.\//, "");
  if (!/^(?:[\p{L}\d_-]+[\\/])*[\p{L}\d_-]+(?:\.[\p{L}\d_-]+)*\.(?:txt|md|csv|json|yaml|yml|ts|js|py|log)$/iu.test(file)) return;
  if (/secret|credential|auth|token|password|passwd|key|cookie|id_(?:rsa|ed25519|ecdsa|dsa)|私钥|密钥|密码|令牌|凭据|口令|(?:^|[\\/])env\./i.test(file)) return;
  return file;
}

export type LeadMode = ReplyMode | "files";
export function leadMode(text: string, inChat: boolean): LeadMode {
  return fileRequest(text) ? "files" : replyMode(text, inChat);
}

export const TOOLS_SIGNAL = "[[STUDIO_TOOLS]]";

/** Scope applies to this message only. Never silently execute a tool request
 * returned on the short path. Only the normal, permissioned path can do so. */
export function replyInstruction(mode: NonNullable<ReplyMode>): string {
  return mode === "explicit"
    ? "本轮按用户要求仅用文字回答，不调用工具。"
    : `直接答。需查证、工具、分工或不确定时只回 ${TOOLS_SIGNAL}。`;
}

// A tool call in the model's own notation (DeepSeek, GLM and Qwen, Kimi) isn't a
// Studio call. Never execute the embedded parameters or let a protocol mismatch
// masquerade as delivery.
export function nativeToolEnvelope(text: string): boolean {
  return /^(?:<([｜|]{2})DSML\1 +(?:calls|tool_calls)>|<tool_call>|<\|tool_calls?_(?:section_)?begin\|>)|(?:<\/tool_call>|<\|tool_calls_section_end\|>)$/i.test(text.trim());
}

export function requestsTools(text: string): boolean {
  const s = text.trim();
  if (s === TOOLS_SIGNAL || nativeToolEnvelope(s)) return true;
  // An adapter may remember the native JSON protocol from a previous turn.
  if (!s.includes('"studioTool"')) return false;
  try {
    const value = JSON.parse(s.replace(/^`{3}(?:json)?\s*([\s\S]*?)\s*`{3}$/i, "$1"));
    return typeof value?.studioTool === "string" && !!value.arguments && typeof value.arguments === "object";
  } catch {
    return false;
  }
}

/** Even actions the UI doesn't display (web search, reading a tool schema)
 * rule out replaying a request. Use the same test for leaders and workers. */
export function toolActivity(ev: any): boolean {
  return (
    ev?.type === "action" ||
    ev?.type === "action_result" ||
    ev?.type === "tool_call" ||
    ev?.type === "tool_result" ||
    ev?.step_update?.step_type === "tool" ||
    (Array.isArray(ev?.result?.denied_actions) && ev.result.denied_actions.length > 0) ||
    (!!ev?.item && !["agent_message", "reasoning"].includes(ev.item.type)) ||
    (ev?.type === "assistant" && Array.isArray(ev.message?.content) && ev.message.content.some((b: any) => b?.type === "tool_use"))
  );
}

/** Only this CLI invocation. Leave rules, memories, configuration and the
 * selected model/effort intact. A normal resume supplies the work tools. */
export function codexReplyArgs(files = false): string[] {
  return [
    "features.apps=false",
    "features.plugins=false",
    'web_search="disabled"',
    ...(files ? [] : ["features.shell_tool=false", "features.view_image=false"]),
  ].flatMap((setting) => ["-c", setting]);
}
