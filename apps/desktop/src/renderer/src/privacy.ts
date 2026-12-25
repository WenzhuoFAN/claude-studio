// Keeps the user name out of everything the window shows: every text node and tooltip (title) is passed
// through redactText (shared/redact.ts) as React renders it. Only the screen changes — the app's state,
// what is sent to agents and the paths used by buttons (打开目录 …) keep the real values. Editable fields
// (input / textarea / contenteditable) are left alone so typed paths stay exactly as typed. So is text marked
// data-exact: an address the user has to recognise, which often starts with the user name.
import { redactText, type RedactContext } from "../../shared/redact";

const ctx: RedactContext = { home: "", user: "", projects: [] };
let observer: MutationObserver | null = null;

/** Redact a string for display (for places that build text outside the DOM, e.g. the clipboard). */
export const shown = (s: string) => redactText(s, ctx);

const editable = (n: Node | null): boolean => {
  for (let e = n instanceof Element ? n : n?.parentElement; e; e = e.parentElement) {
    if (e.hasAttribute("data-exact") || e.tagName === "TEXTAREA" || e.tagName === "INPUT" || (e as HTMLElement).isContentEditable) return true;
  }
  return false;
};

function fixText(t: Text) {
  const v = t.nodeValue;
  if (!v || editable(t)) return;
  const r = redactText(v, ctx);
  if (r !== v) t.nodeValue = r;
}
function fixTitle(e: Element) {
  const v = e.getAttribute("title");
  if (!v) return;
  const r = redactText(v, ctx);
  if (r !== v) e.setAttribute("title", r);
}
function fixTree(root: Node) {
  if (root.nodeType === Node.TEXT_NODE) return fixText(root as Text);
  if (!(root instanceof Element)) return;
  fixTitle(root);
  root.querySelectorAll("[title]").forEach(fixTitle);
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = w.nextNode(); n; n = w.nextNode()) fixText(n as Text);
}

/** Start redacting; call setProjects whenever the project list changes. */
export function startPrivacy(info: { home: string; user: string }) {
  ctx.home = info.home;
  ctx.user = info.user;
  if (observer) return fixTree(document.body);
  observer = new MutationObserver((muts) => {
    for (const m of muts) {
      if (m.type === "characterData") fixText(m.target as Text);
      else if (m.type === "attributes") fixTitle(m.target as Element);
      else m.addedNodes.forEach(fixTree);
    }
  });
  observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["title"] });
  fixTree(document.body);
}

export function setPrivacyProjects(folders: string[]) {
  const next = folders.filter(Boolean);
  if (JSON.stringify(next) === JSON.stringify(ctx.projects)) return;
  ctx.projects = next;
  if (observer) fixTree(document.body);
}
