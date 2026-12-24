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

const marked = new Marked({
  gfm: true,
  breaks: true,
  tokenizer: {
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
