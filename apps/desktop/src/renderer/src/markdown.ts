// Markdown of a reply → HTML (App.tsx sanitizes it before showing it).
// A link to a local file keeps the path as the model wrote it in data-file: in an href it would be
// percent-encoded, and the sanitizer drops file: and C:\ addresses. The main process finds and opens it.
import { Marked } from "marked";

const attr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/** The path a link points to. null: a web address, a place in the page, or a link for another program. */
export function localPath(href: string): string | null {
  const h = href.trim();
  if (!h || h.startsWith("#")) return null;
  if (/^(?:file:|[a-z]:[\\/])/i.test(h)) return h;
  // "app.ts:12" is a file and a line. "https:", "vscode:" and "javascript:" are not.
  return /^[a-z][a-z\d+.-]*:/i.test(h) && !/^[^:]+\.\w+:\d[\d:-]*$/.test(h) ? null : h;
}

// [text](path) with a path that Markdown itself misreads: an address ends at the first space, and the \ before
// the . or _ of a Windows path counts as an escape. Models write both.
const LINK = /^\[((?:\\.|[^\\[\]\n])+)\]\((?:<([^<>\n]+)>|((?:[^()<>\n]|\([^()\n]*\))+))\)/;
const WINDOWS = /^[a-z]:\\/i;
const SPACED = /^(?:file:|~?\/|\.{1,2}\/).*\s|^(?!.*:\/\/).*\s.*\.[a-z\d]{1,8}(?:[:#][\w:-]+)?$/i;
const TITLE = /\s(?:"[^"]*"|'[^']*'|\([^()]*\))$/;

// **结论：**正文. Markdown ends bold text after a punctuation mark only where a space or another mark follows, and
// Chinese puts none there, so the asterisks stayed on screen. Next to such text a pair of them is always bold.
const BOLD = /^\*\*(?![\s*])(?:(?!\*\*)[^])*?[^\s*]\*\*(?!\*)/;
const CJK = /[\u3000-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/;

const marked = new Marked({
  gfm: true,
  breaks: true,
  tokenizer: {
    emStrong(src, masked, before = "") {
      // In the masked copy, code, links and escaped characters cannot be mistaken for an end.
      const raw = src.slice(0, BOLD.exec(masked.slice(masked.length - src.length))?.[0].length ?? 0);
      if (!raw || !CJK.test(before + raw[2] + raw.at(-3) + src.charAt(raw.length))) return false;
      const text = raw.slice(2, -2);
      return { type: "strong", raw, text, tokens: this.lexer.inlineTokens(text) };
    },
    link(src) {
      const m = LINK.exec(src);
      const href = (m?.[2] ?? m?.[3])?.trim();
      if (!m || !href || TITLE.test(href) || !(WINDOWS.test(href) || SPACED.test(href))) return false;
      this.lexer.state.inLink = true;
      const tokens = this.lexer.inlineTokens(m[1]);
      this.lexer.state.inLink = false;
      return { type: "link", raw: m[0], href, title: null, text: m[1], tokens };
    },
  },
  renderer: {
    link({ href, tokens }) {
      const file = localPath(href);
      // The tooltip shows the real path, whatever the text says.
      return file === null ? false : `<a href="#" data-file="${attr(file)}" title="打开 ${attr(file)}">${this.parser.parseInline(tokens)}</a>`;
    },
  },
});

export const renderMarkdown = (text: string) => marked.parse(text, { async: false });
