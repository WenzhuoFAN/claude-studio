// The whole source has to be present and delimited. Bare paths, commands,
// trailing requests and unbalanced or nested quotes stay on the normal path.
export function inlineTransform(text: string) {
  if (text.length > 2048) return false;
  const input = text.trim();
  if (/[\r\n]/.test(input) || /工具|项目|仓库|文件|配置|窗口|会话|委派|分工|运行|执行|联网|保存|写入|调用|打开|发送|https?:\/\//i.test(input)) return false;
  const match = /^(?:请)?(?:帮我)?(?:用一?句话)?(?:[把将](?:下面|以下)?这?(?:段文字|段话|句话|句子|段文本)翻译?成(?:中|英|日|韩|法|德|西班牙)(?:文|语)|(?:润色|改写|概括|总结|简化)(?:下面|以下)?这?(?:段文字|段话|句话|句子|段文本))\s*[:：]?\s*(「[^「」“”"]+」|“[^「」“”"]+”|"[^「」“”"]+")[。.]?$/u.exec(input);
  return !!match;
}

// Leaders often repeat the read-only constraint or the required output
// format. Ignore only entire, known clauses when classifying the task.
// Always send the original assignment, including all of its restrictions.
const readConstraint =
  /^(?:请)?(?:也)?(?:不要|不得|无需|禁止|不用|不需要|不)(?:(?:读取或修改|访问或修改|读写|访问|修改、创建或删除|修改|编辑)(?:任何)?文件(?:或运行(?:修改命令|需要写入的命令)|、运行命令或联网)?|做任何文件改动|运行有副作用的命令|联网)$/;
const noTools = /^(?:(?:请)?(?:也)?(?:不要|不得|无需|禁止|不用|不需要|不)(?:调用|使用|用)?(?:任何)?工具|(?:please )?(?:no tools|(?:do not|don't) use (?:any )?tools))$/i;
const equationFormat = /^(?:仅|只)?按[「“"][\d .+*/×÷−-]{3,40} *= *(?:结果|答案)[」”"]的?格式(?:返回|回复|输出)(?:答案|结果)?$/;
const answerFormat =
  /^(?:请)?(?:并)?(?:直接|(?:仅|只)(?:需|要)?)?(?:返回|回复|输出|回答|报告|给出)(?:一个|最终的?|计算)?(?:数字结果|数字|答案|结果数字|结果)(?:(?:和|及|并附)(?:一句)?简要说明)?$/;
const noEditsNote = /^(?:并)?(?:请)?(?:简要|简短)?说明(?:未涉及|没有|未做)(?:任何)?文件(?:改动|修改)$/;
const oneLineFormat = /[,。;] *(?:仅|只)(?:回复|输出|返回)一行(?:, *格式为 *: *(?:结果|答案) *: *<(?:数值|数字|结果|答案)>)?[。.]?$/;
const englishFormat = /^(?:(?:reply|respond) with|return|output) (?:just |only )?(?:the )?(?:number|answer|result)$/i;
function isConstraint(line: string) {
  return (
    line === "只读" ||
    line === "只读任务" ||
    line === "只读模式" ||
    line === "只回答问题" ||
    readConstraint.test(line) ||
    noEditsNote.test(line) ||
    answerFormat.test(line) ||
    englishFormat.test(line) ||
    equationFormat.test(line)
  );
}

export function workerRequest(text: string) {
  if (!text || text.length > 240 || /[\r\n]/.test(text)) return;
  const parts = text
    .normalize("NFKC")
    .trim()
    .replace(/^(?:请)?只读(?:任务)? *:? */, "")
    .replace(oneLineFormat, "")
    .split(/[,。;?!:]|\.(?=\s|$)|(?=并(?:直接)?(?:返回|回复|输出|回答|报告|给出))/)
    .map((s) => s.trim());
  const clauses = parts.filter(s => s && !noTools.test(s) && !isConstraint(s));
  if (clauses.length !== 1) return;
  const question = clauses[0].replace(/^(请)?(?:心算|算(?= *\d))/, "$1计算").replace(/ *的值$/, "");
  // A no-tools clause still governs recovery, even between format constraints.
  return { question, toolFree: parts.some(s => noTools.test(s)) };
}

export function workerQuestion(text: string): string | undefined {
  return workerRequest(text)?.question;
}
