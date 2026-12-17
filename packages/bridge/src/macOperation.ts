import path from "node:path";

// Recognize common direct desktop operations, without running the command,
// reading any files or expanding variables. This is a diagnostic, not a shell
// sandbox. Scripts still need to preflight in their own process.
function* invocations(command: string) {
  // Quoted arguments stay together. A here-document belongs to the receiving
  // executable, so writing shell examples to a file does not trigger a check.
  const tokens = /<<-?[ \t]*(['"]?)(\w+)\1|#[^\n]*|'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^\s|;&<'"\\]+|[|;&\n<]/gs;
  let words: string[] = [];
  let delimiter = "";
  let match: RegExpExecArray | null;
  while ((match = tokens.exec(command))) {
    const token = match[0];
    if (match[2]) {
      delimiter = match[2];
    } else if (/^[|;&\n]$/.test(token)) {
      let stdin = "";
      if (delimiter && token === "\n") {
        const end = new RegExp("^\\t*" + delimiter + "\\r?$", "gm");
        end.lastIndex = tokens.lastIndex;
        const stop = end.exec(command);
        stdin = command.slice(tokens.lastIndex, stop?.index);
        tokens.lastIndex = stop ? end.lastIndex : command.length;
        delimiter = "";
      }
      if (words.length) yield { words, stdin };
      words = [];
    } else if (!token.startsWith("#") && token !== "\\\n") {
      words.push(token.startsWith("'") ? token.slice(1, -1)
        : token.startsWith('"') ? token.slice(1, -1).replace(/\\(["\\])/g, "$1") : token);
    }
  }
  if (words.length) yield { words, stdin: "" };
}

function pythonCalls(source: string) {
  // Ignore strings and comments. Handle the common "import pyautogui as pag".
  const code = source.replace(/#[^\n]*|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/gs, " ");
  const alias = code.match(/\bimport\s+pyautogui\s+as\s+([A-Za-z_]\w*)/)?.[1];
  const method = code.match(/\bfrom\s+pyautogui\s+import\s+([A-Za-z_]\w*)/)?.[1];
  return code.replace(/(?<![\w.])([A-Za-z_]\w*)(?=[.(])/g, (name, _, index) => {
    if (alias === name && code[index + name.length] === ".") return "pyautogui";
    return method === name ? "pyautogui." + name : name;
  });
}

export function macOperation(command: string): "both" | "screen" | "input" | undefined {
  let screen = false, input = false;
  for (const { words, stdin } of invocations(command)) {
    let i = 0;
    while (words[i] === "env" || words[i] === "command" || /^\w+=/.test(words[i] ?? "")) i++;
    const exe = path.basename(words[i] ?? "");
    const args = words.slice(i + 1);
    if (args.some(arg => ["-h", "--help", "--version"].includes(arg))) continue;
    if (exe === "screencapture") screen = true;
    if (exe === "cliclick" && !args.some((arg, i) => arg === "-m" && args[i + 1] === "test")
      && args.some(arg => /^(?:c|dc|tc|rc|dd|du|m|kp|kd|ku|t):/.test(arg))) input = true;
    if (exe === "osascript") {
      const script = args.join(" ") + "\n" + stdin;
      if (/System Events/i.test(script) && /\b(?:click|keystroke|key code)\b/i.test(script)) input = true;
      if (/\bCGEventPost(?:ToPid)?\s*\(/.test(script)) input = true;
      if (/\b(?:CGWindowListCreateImage|CGDisplayCreateImage)\s*\(/.test(script)) screen = true;
    }
    if (!/^python(?:\d+(?:\.\d+)*)?$/.test(exe)) continue;
    const start = args.findIndex(arg => !/^-[BIOSsu]+$/.test(arg));
    const target = args[start] ?? "-";
    if (path.basename(target) === "devtool.py") {
      const sub = args[start + 1];
      if (sub === "shot" || sub === "screenshot" || sub === "click") screen = true;
      if (["click", "move", "scroll", "drag"].includes(sub)) input = true;
    }
    const code = pythonCalls(target === "-c" ? args[start + 1] ?? "" : target === "-" ? stdin : "");
    if (/\b(?:CGWindowListCreateImage|CGDisplayCreateImage|pyautogui\.screenshot|ImageGrab\.grab)\s*\(/.test(code)) screen = true;
    if (/\bCGEventPost(?:ToPid)?\s*\(/.test(code)
      || /(?<![\w.])(?:pyautogui|inputs|mouse)\.(?:click|doubleClick|rightClick|scroll|move|moveTo|dragTo|press|hotkey|write|typewrite|keyDown|keyUp|mouseDown|mouseUp)\s*\(/.test(code)) input = true;
  }
  return screen && input ? "both" : screen ? "screen" : input ? "input" : undefined;
}
