import { useEffect, useState } from "react";
import type { UpdateStatus } from "../../shared/types";

// Register before asking for the initial state. A slow snapshot must not overwrite
// a more recent event (e.g. finishing a download while opening Settings).
export function useUpdateStatus() {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  useEffect(() => {
    let initial = true;
    const unsubscribe = window.mao.onUpdate((next) => {
      initial = false;
      setStatus(next);
    });
    window.mao
      .getUpdate()
      .then((next) => {
        if (initial) setStatus(next);
      })
      .catch(() => {
        if (initial) setStatus({ state: "error", current: "", error: "未能读取更新状态，请重新检查。" });
      });
    return () => {
      initial = false;
      unsubscribe();
    };
  }, []);
  return status;
}
