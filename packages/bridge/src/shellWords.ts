// Reads a command line the way the shell does, as far as the supervisor needs it: which programs run,
// with which words, and what is only text for them. bash and zsh, or PowerShell on Windows.

/** Start and end in the original line. */
export type Span = [from: number, to: number];
export interface Word {
  text: string;
  at: Span;
  /** contains the output of another command */
  computed: boolean;
}
export interface Call {
  words: Word[];
  /** files the shell writes the output to */
  out: Word[];
  /** files the shell reads the input from */
  from: Word[];
  /** here-documents and here-strings on its input */
  input: Span[];
  /** its output is the input of the next call */
  pipe: boolean;
  /** a subshell or a command substitution starts (1) or ends (-1) here */
  scope?: 1 | -1;
}
export interface Parsed {
  calls: Call[];
  comments: Span[];
  /** a quote or a bracket is never closed */
  broken: boolean;
}

const empty = (): Call => ({ words: [], out: [], from: [], input: [], pipe: false });

/** A list is one program with its arguments, already split. */
export function parseCommand(command: string | string[], win: boolean): Parsed {
  if (Array.isArray(command)) {
    let at = 0;
    const words = command.map((text) => ({ text, at: [at, (at += text.length + 1) - 1] as Span, computed: false }));
    return { calls: [{ ...empty(), words }], comments: [], broken: false };
  }
  const src = command;
  const calls: Call[] = [];
  const comments: Span[] = [];
  const waiting: { call: Call; tag: string; raw: boolean; tabs: boolean }[] = [];
  const escape = win ? "`" : "\\";
  let broken = false;
  let depth = 0;
  /** the sign that ends the list being read */
  let closing = "";
  let i = 0;

  const line = () => {
    const end = src.indexOf("\n", i);
    return end < 0 ? src.length : end;
  };
  /** The bodies of the here-documents announced on the line that just ended. */
  const bodies = () => {
    for (const { call, tag, raw, tabs } of waiting.splice(0)) {
      const from = i;
      let to = src.length;
      while (i < src.length) {
        const end = line();
        const text = src.slice(i, end).replace(/\r$/, "");
        const start = i;
        i = Math.min(end + 1, src.length);
        if ((tabs ? text.replace(/^\t+/, "") : text) === tag) {
          to = start;
          break;
        }
      }
      // Without quotes around its marker the shell runs the substitutions in it.
      if (raw || !/\$\(|`/.test(src.slice(from, to))) call.input.push([from, to]);
    }
  };
  const single = () => {
    const end = src.indexOf("'", i);
    if (end < 0) broken = true;
    const text = src.slice(i, end < 0 ? src.length : end);
    i = end < 0 ? src.length : end + 1;
    return text;
  };
  let computed = false;
  const substitution = (close: string) => {
    list(close);
    computed = true;
    return "\0";
  };
  const double = () => {
    let text = "";
    while (i < src.length) {
      const c = src[i++];
      if (c === '"') return text;
      if (c === escape && i < src.length && (win || '$`"\\\n'.includes(src[i]))) text += src[i] === "\n" ? (i++, "") : src[i++];
      else if (c === "`") text += substitution("`");
      else if (c === "$" && src[i] === "(") {
        i++;
        text += substitution(")");
      } else text += c;
    }
    broken = true;
    return text;
  };
  const word = (): Word => {
    const from = i;
    const outer = computed;
    computed = false;
    let text = "";
    while (i < src.length) {
      const c = src[i];
      if (/[\s;&|()<>]/.test(c) || (c === "`" && closing === c) || (win && /[{}]/.test(c) && src[i - 1] !== "$")) break;
      i++;
      if (c === "'") text += single();
      else if (c === '"') text += double();
      else if (c === escape && i < src.length) {
        if (src[i] === "\r") i++;
        text += src[i] === "\n" ? "" : src[i];
        i++;
      } else if (c === "`") text += substitution("`");
      else if (c === "$" && src[i] === "(") {
        i++;
        text += substitution(")");
      } else text += c;
    }
    const w = { text, at: [from, i] as Span, computed };
    computed = outer;
    return w;
  };
  const redirect = (call: Call) => {
    const op = /^(?:<<<|<<-?|<&|<|>>|>&|>\||>)/.exec(src.slice(i, i + 3))![0];
    // The number in "2>file" belongs to the operator.
    const last = call.words.at(-1);
    if (last && last.at[1] === i && /^\d$/.test(last.text)) call.words.pop();
    i += op.length;
    while (src[i] === " " || src[i] === "\t") i++;
    const target = word();
    if (target.at[0] === target.at[1]) return; // <(…) or >(…): the list reads on
    if (op === "<<" || op === "<<-") waiting.push({ call, tag: target.text, raw: /['"\\]/.test(src.slice(...target.at)), tabs: op === "<<-" });
    else if (op === "<<<") call[target.computed ? "words" : "input"].push((target.computed ? target : target.at) as never);
    else if (/^[\d-]+$/.test(target.text) && op.endsWith("&")) return;
    else (op[0] === ">" ? call.out : call.from).push(target);
  };
  /** Commands up to the closing sign. */
  const list = (close = "") => {
    const outer = closing;
    closing = close;
    if (++depth > 100) {
      broken = true;
      i = src.length;
    }
    let call = empty();
    const end = (pipe = false) => {
      if (call.words.length || call.out.length || call.from.length || call.input.length || waiting.some((w) => w.call === call)) calls.push(call);
      call.pipe = pipe;
      call = empty();
    };
    if (close) calls.push({ ...empty(), scope: 1 });
    while (i < src.length) {
      const c = src[i];
      if (c === close) {
        i++;
        end();
        calls.push({ ...empty(), scope: -1 });
        depth--;
        closing = outer;
        return;
      }
      if (c === "\n") {
        i++;
        end();
        bodies();
      } else if (/\s/.test(c)) i++;
      else if (c === "#") {
        comments.push([i, line()]);
        i = line();
      } else if (win && c === "@" && /^@(['"])\r?\n/.test(src.slice(i, i + 4))) {
        // PowerShell: @' … '@
        const from = src.indexOf("\n", i) + 1;
        const to = src.indexOf("\n" + src[i + 1] + "@", from - 1);
        if (to < 0) broken = true;
        else if (src[i + 1] === "'" || !/\$\(/.test(src.slice(from, to))) call.input.push([from, to]);
        i = to < 0 ? src.length : to + 3;
      } else if (c === "&" && src[i + 1] === ">") i++;
      else if (/[;&|]/.test(c)) {
        const pipe = c === "|" && src[i + 1] !== "|";
        i += src[i + 1] === c || (c === "|" && src[i + 1] === "&") ? 2 : 1;
        end(pipe);
      } else if (c === "(") {
        i++;
        end();
        list(")");
      } else if (c === ")" || (win && /[{}]/.test(c))) {
        i++;
        end();
      } else if (c === "<" || c === ">") redirect(call);
      else call.words.push(word());
    }
    end();
    if (close) {
      broken = true;
      calls.push({ ...empty(), scope: -1 });
    }
  };
  list();
  bodies();
  return { calls, comments, broken };
}
