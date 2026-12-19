import { useEffect, useState } from "react";
import type { AccountStatus, SyncChoice } from "../../shared/account";
import { cleanError } from "./display";
import googleMark from "./brand/google.svg";
import { WorkspaceIcon } from "./WorkspaceIcon";

const mao = window.mao;

const syncLabels: Record<AccountStatus["sync"], string> = {
  idle: "未同步", syncing: "同步中…", synced: "已同步", offline: "等待连接",
  conflict: "需要处理同步冲突", expired: "登录已失效", waiting: "等待同步",
};

export function AccountPage({ status, onStatus }: { status: AccountStatus; onStatus: (s: AccountStatus) => void }) {
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [challenge, setChallenge] = useState("");
  const [busy, setBusy] = useState<"email" | "verify" | "google" | "sync" | "logout" | null>(null);
  const [error, setError] = useState("");
  const [migrate, setMigrate] = useState(status.legacyAvailable);
  useEffect(() => { setMigrate(status.legacyAvailable); }, [status.legacyAvailable]);
  useEffect(() => { setError(""); setChallenge(""); setCode(""); }, [status.user?.id, status.mode]);

  const act = async (kind: NonNullable<typeof busy>, work: () => Promise<void>) => {
    if (busy) return;
    setBusy(kind);
    setError("");
    try { await work(); }
    catch (e) { setError(cleanError(e)); }
    finally { setBusy(null); }
  };
  const send = () => act("email", async () => { setChallenge(await mao.requestAccountEmail(email.trim())); setCode(""); });
  const sync = (choice?: SyncChoice) => act("sync", async () => onStatus(await mao.syncAccount(choice)));
  const login = async (kind: "verify" | "google") => {
    await act(kind, async () => onStatus(await (kind === "google"
      ? mao.loginAccountGoogle(migrate)
      : mao.loginAccountEmail(challenge, code.trim(), migrate))));
  };
  const signedIn = status.mode === "account" && status.sync !== "expired";
  const waitingForBrowser = busy === "google";
  return (
    <section className="account-page" aria-label="工作室账号">
      {signedIn ? (
        <>
          <div className="account-person">
            <span className="account-initial">{(status.user?.name || status.user?.email || "?").slice(0, 1).toUpperCase()}</span>
            <div><h3>{status.user?.name}</h3><p>{status.user?.email}</p></div>
            <span className={"account-status " + status.sync}><i />{syncLabels[status.sync]}</span>
          </div>
          <div className="account-sync-card">
            <h3>跨设备同步</h3>
            <p>在另一台设备登录相同账号，即可恢复智能体、模型、工作组、保存的 API Key、头像和应用设置。</p>
            {status.lastSynced && <p className="small muted">上次同步 {new Date(status.lastSynced).toLocaleString("zh-CN")}</p>}
            {status.error && <div role="status" className="account-warning">{status.error}</div>}
            <div className="account-actions">
              <button className="btn primary" disabled={!!busy} onClick={() => sync()}><WorkspaceIcon name="refresh" />{busy === "sync" ? "同步中…" : "立即同步"}</button>
              {status.sync === "conflict" && <>
                <button className="btn small" disabled={!!busy} onClick={() => {
                  if (window.confirm("使用这台设备的设置覆盖当前云端设置？")) void sync("local");
                }}>使用本机设置</button>
                <button className="btn small" disabled={!!busy} onClick={() => {
                  if (window.confirm("将未同步的本机设置替换成云端版本？")) void sync("cloud");
                }}>使用云端设置</button>
              </>}
            </div>
          </div>
          <button className="btn" disabled={!!busy} onClick={() => act("logout", async () => onStatus(await mao.logoutAccount()))}>退出登录</button>
        </>
      ) : (
        <>
          <h3>{status.sync === "expired" ? "重新登录工作室" : "登录 Claude 的工作室"}</h3>
          <p>注册或登录后，在不同设备使用同一套智能体和设置。</p>
          {status.legacyAvailable && (
            <label className="account-migrate">
              <input type="checkbox" checked={migrate} disabled={!!busy} onChange={e => setMigrate(e.target.checked)} />
              <span><b>导入此电脑现有设置</b><small>将本机已保存的智能体、API Key、头像和偏好导入你的账号。收到服务器确认后清理旧配置。</small></span>
            </label>
          )}
          <form className="account-form" onSubmit={e => { e.preventDefault(); void (challenge ? login("verify") : send()); }}>
            <label className="field">
              <span>邮箱</span>
              <input type="email" required autoComplete="email" placeholder="name@example.com" value={email}
                disabled={!!busy} onChange={e => { setEmail(e.target.value); setChallenge(""); }} />
            </label>
            {challenge && <label className="field">
              <span>邮箱验证码</span>
              <input aria-label="邮箱验证码" inputMode="numeric" autoComplete="one-time-code" required maxLength={8} pattern="[0-9]{8}"
                placeholder="输入 8 位验证码" value={code} disabled={!!busy} onChange={e => setCode(e.target.value.replace(/\D/g, "").slice(0, 8))} />
            </label>}
            <button type="submit" className="btn primary" disabled={!!busy || !email.trim() || (!!challenge && code.length !== 8)}>
              {busy === "email" ? "正在发送…" : busy === "verify" ? "正在登录…" : challenge ? "验证并登录" : "发送验证码"}
            </button>
            {challenge && <button type="button" className="linkbtn" disabled={!!busy} onClick={send}>重新发送</button>}
          </form>
          <div className="account-divider"><span>或</span></div>
          <button className="btn google-sign-in" disabled={!!busy} onClick={() => login("google")}>
            <img aria-hidden="true" src={googleMark} width={19} height={19} alt="" />
            {waitingForBrowser ? "等待浏览器验证…" : "使用 Google 账号登录"}
          </button>
          {waitingForBrowser && <button className="linkbtn" onClick={() => { void mao.cancelAccountLogin(); }}>取消登录</button>}
          <p className="small muted">首次登录会自动注册账号。<button className="linkbtn" onClick={() => mao.openExternal("https://studio.usesynthos.com/privacy")}>隐私政策</button></p>
        </>
      )}
      {error && <div role="alert" className="account-warning">{error}</div>}
    </section>
  );
}
