import { createContext, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CLAUDE_MODELS } from "../../shared/models";

type Labels = Record<string, string>;
export const ClaudeModels = createContext<{ labels: Labels; refresh: (force?: boolean) => void }>({ labels: {}, refresh: () => {} });

/** Settings and the composer share a single lookup, including manual rechecks. */
export function useClaudeModels(source: string) {
  const [labels, setLabels] = useState<Labels>({});
  const nextCheck = useRef(0);
  const revision = useRef(0);
  const refresh = useCallback((force = false) => {
    if (!source || (!force && Date.now() < nextCheck.current)) return;
    const current = ++revision.current;
    nextCheck.current = Infinity;
    window.mao.claudeModelLabels().catch(() => ({})).then(result => {
      if (revision.current !== current) return;
      nextCheck.current = Date.now() + (Object.keys(result).length ? 300_000 : 15_000);
      setLabels(result);
    });
  }, [source]);
  useEffect(() => {
    setLabels({});
    refresh(true);
    return () => { ++revision.current; };
  }, [refresh]);
  return useMemo(() => ({ labels, refresh }), [labels, refresh]);
}

export function claudeModelName(model: string, labels: Labels) {
  if (!model) return labels.default || "由工具决定";
  if (!CLAUDE_MODELS.includes(model)) return model;
  return labels[model] || model[0].toUpperCase() + model.slice(1);
}
