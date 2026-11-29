import { createRoot } from "react-dom/client";
import type { MaoApi } from "../../shared/types";
import App from "./App";
import { setPrivacyProjects, startPrivacy } from "./privacy";
import "./styles.css";

const mao = (window as unknown as { mao: MaoApi }).mao;
// No user-name paths on screen: start the redaction before the first render (see privacy.ts).
Promise.all([mao.appInfo(), mao.listProjects()])
  .then(([info, ps]) => {
    setPrivacyProjects(ps.map((p) => p.folder));
    startPrivacy(info);
    mao.onProjectsChanged((list) => setPrivacyProjects(list.map((p) => p.folder)));
  })
  .catch(() => {})
  .finally(() => createRoot(document.getElementById("root")!).render(<App />));
