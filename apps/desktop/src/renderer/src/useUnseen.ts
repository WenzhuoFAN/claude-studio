import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { RunMeta } from "../../shared/types";

const KEY = "unseenRuns";
const read = (): string[] => {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(saved) ? saved : [];
  } catch {
    return [];
  }
};

/** Conversations that ended while the user was elsewhere and have not been opened since. onScreen: the one the window shows. */
export function useUnseen(runs: RunMeta[], onScreen: string | null) {
  const [unseen, setUnseen] = useState(read);
  const before = useRef<RunMeta[]>([]);
  useLayoutEffect(() => {
    const running = new Set(before.current.filter((r) => r.status === "running").map((r) => r.id));
    before.current = runs;
    if (!runs.length) return;
    const ended = runs.filter((r) => running.has(r.id) && (r.status === "done" || r.status === "failed")).map((r) => r.id);
    const listed = new Set(runs.filter((r) => !r.archivedAt).map((r) => r.id));
    setUnseen((ids) => {
      const next = [...new Set([...ids, ...ended])].filter((id) => listed.has(id));
      return next.length === ids.length && !ended.length ? ids : next;
    });
  }, [runs]);
  // Before painting: a conversation that ends in front of the user is never marked.
  useLayoutEffect(() => {
    if (!onScreen || !unseen.includes(onScreen)) return;
    const look = () => {
      if (document.hasFocus()) setUnseen((ids) => ids.filter((id) => id !== onScreen));
    };
    look();
    window.addEventListener("focus", look);
    return () => window.removeEventListener("focus", look);
  }, [unseen, onScreen]);
  useEffect(() => {
    try {
      localStorage.setItem(KEY, JSON.stringify(unseen));
    } catch {
      /* ignore */
    }
  }, [unseen]);
  /** The user has read it, or waved it away, without opening the conversation. */
  const markSeen = (id: string) => setUnseen((ids) => ids.filter((x) => x !== id));
  return { unseen, markSeen };
}
