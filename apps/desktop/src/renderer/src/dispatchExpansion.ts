import { useCallback, useEffect, useMemo, useState } from "react";

type Disclosure = "group" | "rules" | "quota" | "allQuotas" | "older" | "overview" | "feed" | `${"task" | "attempt" | "activity" | "files"}:${string}`;
type Expanded = Partial<Record<Disclosure, boolean>>;

function readExpanded(key: string | undefined): Expanded {
  if (!key) return {};
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
    if (saved && typeof saved === "object" && !Array.isArray(saved)) {
      return Object.fromEntries(Object.entries(saved).filter(([, value]) => typeof value === "boolean"));
    }
  } catch {
    // The panel still works with unavailable storage or an invalid entry.
  }
  return {};
}

/** Each mounted panel has a single scope. React remounts it when the scope changes. */
export function useDispatchExpansion(scope: string | undefined) {
  const key = scope ? "dispatchExpansion:" + scope : undefined;
  const [expanded, setState] = useState(() => readExpanded(key));

  useEffect(() => {
    if (!key || !Object.keys(expanded).length) return;
    try {
      localStorage.setItem(key, JSON.stringify(expanded));
    } catch {
      // Keep the in-memory expansion state for this panel.
    }
  }, [key, expanded]);

  const setExpanded = useCallback((section: Disclosure, open: boolean) => {
    setState(current => current[section] === open ? current : { ...current, [section]: open });
  }, []);
  return useMemo(() => ({ expanded, setExpanded }), [expanded, setExpanded]);
}

export type DispatchExpansion = ReturnType<typeof useDispatchExpansion>;
