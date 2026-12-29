import { useState } from "react";
import type { RunMeta } from "../../shared/types";
import { cleanError } from "./display";

const api = window.mao;

export function Field({ value, onChange, onSend, label, placeholder, focus }: {
  value: string; onChange: (text: string) => void; onSend: () => void; label: string; placeholder: string; focus?: boolean;
}) {
  return (
    <textarea rows={1} autoFocus={focus} aria-label={label} placeholder={placeholder} value={value}
      onChange={e => onChange(e.target.value)}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); onSend(); }
        // Esc leaves the field first. Pressed again, it leaves the page.
        if (e.key === "Escape") { e.preventDefault(); e.currentTarget.blur(); }
      }} />
  );
}

/** Answers a conversation from here: a new message, or a word to a lead that is at work. */
export function Reply({ run, steer, placeholder, suggestions = [], done }: { run: RunMeta; steer: boolean; placeholder: string; suggestions?: string[]; done: () => void }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const send = async () => {
    if (busy || !text.trim()) return;
    setBusy(true);
    setError("");
    try {
      if (run.status === "running") await api.steerRun(run.id, text.trim(), undefined, steer ? "steer" : "queue");
      else await api.sendMessage(run.id, text.trim());
      done();
    } catch (e) {
      setError(cleanError(e));
      setBusy(false);
    }
  };
  return (
    <div className="cc-reply">
      {suggestions.length > 0 && <div className="cc-suggestions">
        {suggestions.map(s => <button key={s} onClick={() => setText(s)}>{s}</button>)}
      </div>}
      <div className="cc-field">
        <Field focus value={text} onChange={setText} onSend={() => void send()} label={"回复「" + run.title + "」"} placeholder={placeholder} />
        <button className="btn small primary" disabled={busy || !text.trim()} onClick={() => void send()}>发送</button>
      </div>
      {error && <div className="cc-error" role="alert">{error}</div>}
    </div>
  );
}
