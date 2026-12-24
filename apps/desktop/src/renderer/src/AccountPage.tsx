import { useEffect, useMemo, useRef, useState } from "react";
import { ACCOUNT_NAME_MAX, validAccountAvatar, type AccountIdentityPatch, type AccountStatus, type AccountUser, type SyncChoice } from "../../shared/account";
import { cleanError } from "./display";
import { APP_NAME } from "../../shared/brand";
import googleMark from "./brand/google.svg";
import { WorkspaceIcon } from "./WorkspaceIcon";
import { AvatarCrop } from "./AvatarCrop";

const mao = window.mao;

const syncLabels: Record<AccountStatus["sync"], string> = {
  idle: "未同步", syncing: "同步中…", synced: "已同步", offline: "等待连接",
  conflict: "需要处理同步冲突", expired: "登录已失效", waiting: "等待同步",
};

export function AccountAvatar({ user, size = 46 }: { user: AccountUser; size?: number }) {
  const style = { width: size, height: size };
  const image = useMemo(() => validAccountAvatar(user.avatar) ? user.avatar : undefined, [user.avatar]);
  return image
    ? <img className="account-avatar" src={image} style={style} alt="" draggable={false} />
    : <span className="account-avatar account-initial" style={{ ...style, fontSize: Math.round(size * 0.5) }}>{(user.name || user.email || "?").slice(0, 1).toUpperCase()}</span>;
}

export function AccountPage({ status, onStatus }: { status: AccountStatus; onStatus: (s: AccountStatus) => void }) {
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [challenge, setChallenge] = useState("");
  const [busy, setBusy] = useState<"email" | "verify" | "google" | "sync" | "logout" | "identity" | null>(null);
  const [error, setError] = useState("");
  const [migrate, setMigrate] = useState(status.legacyAvailable);
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState("");
  const originalName = useRef("");
  const [avatar, setAvatar] = useState<string | null | undefined>(undefined);
  const [cropSrc, setCropSrc] = useState<string | null>(null);
  useEffect(() => { setMigrate(status.legacyAvailable); }, [status.legacyAvailable]);
  useEffect(() => { setError(""); setChallenge(""); setCode(""); setEditing(false); setAvatar(undefined); setCropSrc(null); }, [status.user?.id, status.mode, status.sync === "expired"]);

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
  const user = status.user;
  const edit = () => {
    setError("");
    originalName.current = user?.name ?? "";
    setName(originalName.current);
    setAvatar(undefined);
    setEditing(true);
  };
  const save = () => act("identity", async () => {
    const patch: AccountIdentityPatch = {};
    if (name.trim() !== originalName.current.trim()) patch.name = name.trim();
    if (avatar !== undefined && avatar !== (user?.avatar ?? null)) patch.avatar = avatar;
    if (Object.keys(patch).length) onStatus(await mao.updateAccountIdentity(patch));
    setEditing(false);
    setAvatar(undefined);
  });
  const pick = () => act("identity", async () => {
    const src = await mao.pickImage();
    if (src) setCropSrc(src);
  });
  const preview = user && { ...user, name: editing ? name : user.name, avatar: editing && avatar !== undefined ? avatar ?? undefined : user.avatar };
  return (
    <section className="account-page" aria-label="工作室账号">
      {signedIn ? (
        <>
          <header className="page-head"><h2>账号与同步</h2></header>
          <div className="set-group">
            <div className="set-row account-person">
              {preview && <AccountAvatar user={preview} />}
              <div><h3>{status.user?.name}</h3><p>{status.user?.email}</p></div>
              <span className={"account-status " + status.sync}><i />{syncLabels[status.sync]}</span>
              {!editing && <button className="btn small" disabled={!!busy} onClick={edit}>编辑资料</button>}
            </div>
            {editing && <form className="account-form account-identity-form" onSubmit={e => { e.preventDefault(); void save(); }}>
              <label className="field">
                <span>用户名</span>
                <input aria-label="用户名" value={name} maxLength={ACCOUNT_NAME_MAX} required disabled={!!busy} onChange={e => setName(e.target.value)} />
              </label>
              <div className="account-actions">
                <button className="btn small" type="button" disabled={!!busy} onClick={() => void pick()}>更换头像</button>
                {preview?.avatar && <button className="btn small" type="button" disabled={!!busy} onClick={() => setAvatar(null)}>移除头像</button>}
              </div>
              <div className="account-actions">
                <button className="btn primary" type="submit" disabled={!!busy || !name.trim()}>保存资料</button>
                <button className="btn" type="button" disabled={!!busy} onClick={() => { setEditing(false); setAvatar(undefined); setError(""); }}>取消</button>
              </div>
            </form>}
          </div>
          <h3 className="set-title">跨设备同步</h3>
          <div className="set-group">
            <div className="set-row">
              <div className="set-label">
                在另一台设备登录相同账号，即可恢复全部设置
                <small>包括智能体、模型、工作组、保存的 API Key、头像和应用设置{status.lastSynced ? "。上次同步 " + new Date(status.lastSynced).toLocaleString("zh-CN", { hour12: false }) : ""}</small>
              </div>
              <button className="btn" disabled={!!busy} onClick={() => sync()}><WorkspaceIcon name="refresh" size={15} />{busy === "sync" ? "同步中…" : "立即同步"}</button>
            </div>
            {(status.error || status.sync === "conflict") && <div className="account-sync-note">
              {status.error && <div role="status" className="account-warning">{status.error}</div>}
              {status.sync === "conflict" && <div className="account-actions">
                <button className="btn small" disabled={!!busy} onClick={() => {
                  if (window.confirm("使用这台设备的设置覆盖当前云端设置？")) void sync("local");
                }}>使用本机设置</button>
                <button className="btn small" disabled={!!busy} onClick={() => {
                  if (window.confirm("将未同步的本机设置替换成云端版本？")) void sync("cloud");
                }}>使用云端设置</button>
              </div>}
            </div>}
          </div>
          <div className="set-actions">
            <button className="btn" disabled={!!busy} onClick={() => act("logout", async () => onStatus(await mao.logoutAccount()))}>退出登录</button>
          </div>
        </>
      ) : (
        <div className="account-signin">
          <h2>{status.sync === "expired" ? "重新登录" : "登录"} {APP_NAME}</h2>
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
          <p className="account-terms">首次登录会自动注册账号。<button className="linkbtn" onClick={() => mao.openExternal("https://studio.usesynthos.com/privacy")}>隐私政策</button></p>
        </div>
      )}
      {error && <div role="alert" className="account-warning">{error}</div>}
      {cropSrc && signedIn && editing && <AvatarCrop src={cropSrc} color="#d97757" outputSize={256} onCancel={() => setCropSrc(null)}
        onDone={png => { setAvatar(png); setCropSrc(null); }} />}
    </section>
  );
}
