import { createRoot } from "react-dom/client";
import type { MaoApi } from "../../shared/types";
import App from "./App";
import { setPrivacyProjects, startPrivacy } from "./privacy";
import "./theme.css";
import "./shell.css";
import "./chat.css";
import "./composer.css";
import "./dispatch.css";
import "./settings.css";
import "./agentSettings.css";

const mao = (window as unknown as { mao: MaoApi }).mao;
// No user-name paths on screen: start the redaction before the first render (see privacy.ts).
// 外观: 液态玻璃 (default) or 经典; mac gets its own class (traffic lights inside the window)
mao.getSettings()
  .then((s) => {
    const root = document.documentElement;
    if (s.appearance !== "classic") root.classList.add("glass");
    if (/Mac/i.test(navigator.platform || navigator.userAgent)) root.classList.add("mac");
    if (/Win/i.test(navigator.platform || navigator.userAgent)) root.classList.add("win");
  })
  .catch(() => {});
Promise.all([mao.appInfo(), mao.listProjects()])
  .then(([info, ps]) => {
    setPrivacyProjects(ps.map((p) => p.folder));
    startPrivacy(info);
    mao.onProjectsChanged((list) => setPrivacyProjects(list.map((p) => p.folder)));
  })
  .catch(() => {})
  .finally(() => createRoot(document.getElementById("root")!).render(<App />));
