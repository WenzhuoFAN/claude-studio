import { useEffect, useMemo, useRef, useState } from "react";
import { ACCOUNT_NAME_MAX, LOGOUT_UNSYNCED, validAccountAvatar, type AccountConflict, type AccountDevice, type AccountIdentityPatch, type AccountStatus, type AccountUser, type SyncChoice } from "../../shared/account";
import { cleanError } from "./display";
import { APP_NAME } from "../../shared/brand";
import googleMark from "./brand/google.svg";
import { WorkspaceIcon } from "./WorkspaceIcon";
import { AvatarCrop } from "./AvatarCrop";
import { Help } from "./Help";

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

const platforms = { darwin: "macOS", win32: "Windows", linux: "Linux" };
function ago(time: number) {
  const minutes = Math.floor((Date.now() - time) / 60_000);
  if (minutes < 10) return "刚刚";
  if (minutes < 60) return minutes + " 分钟前";
  if (minutes < 24 * 60) return Math.floor(minutes / 60) + " 小时前";
  return Math.floor(minutes / (24 * 60)) + " 天前";
}

function DeviceList({ disabled, onError, onLoad }: { disabled: boolean; onError: (message: string) => void; onLoad: (supported: boolean) => void }) {
  const [devices, setDevices] = useState<AccountDevice[] | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "failed" | "busy">("loading");
  const load = () => {
    setState("loading");
    mao.accountDevices().then(list => { setDevices(list); setState("ready"); onLoad(!!list); }, () => setState("failed"));
  };
  useEffect(load, []);
  const revoke = async (id: string, question: string) => {
    if (!window.confirm(question + "\n\n该设备会立即停止同步，需要重新登录。已保存在该设备上的设置和 API Key 不会被远程清除，设备遗失时请到各平台更换 Key。")) return;
    onError("");
    setState("busy");
    try { setDevices(await mao.revokeAccountDevices(id)); }
    catch (e) { onError(cleanError(e)); }
    setState("ready");
  };
  // The server is older than this app
  if (state === "ready" && !devices) return null;
  const others = devices?.filter(d => !d.current).length ?? 0;
  return <>
    <h3 className="set-title">已登录的设备 <Help>使用中的设备会一直保持登录，连续 90 天没有使用才需要重新登录。</Help></h3>
    <div className="set-group account-devices">
      {devices?.map(d => {
        const name = d.name ?? "旧版本应用";
        return <div className="set-row" key={d.id} data-device={d.id}>
          <div className="set-label">
            <span>{name}{d.current && <em>这台设备</em>}</span>
            <small>{[d.platform && platforms[d.platform], d.version && "v" + d.version,
              d.current ? "正在使用" : d.seen ? "最近使用 " + ago(d.seen) : "更新应用后显示名称"].filter(Boolean).join(" · ")}</small>
          </div>
          {!d.current && <button className="btn small" disabled={disabled || state === "busy"} aria-label={"让「" + name + "」退出登录"}
            onClick={() => void revoke(d.id, "让「" + name + "」退出登录？")}>退出</button>}
        </div>;
      })}
      {!devices && <div className="set-row"><div className="set-label"><small>{state === "failed" ? "暂时读不到设备列表" : "正在读取…"}</small></div>
        {state === "failed" && <button className="btn small" onClick={load}>重试</button>}</div>}
    </div>
    {others > 1 && <div className="set-actions"><button className="btn" disabled={disabled || state === "busy"}
      onClick={() => void revoke("others", `让其他 ${others} 台设备都退出登录？`)}>退出其他所有设备</button></div>}
  </>;
}

function ConflictDetails({ conflict }: { conflict: AccountConflict }) {
  const rows = ([["只在本机", conflict.local], ["只在云端", conflict.cloud], ["两边不同", conflict.both]] as const).filter(([, items]) => items.length);
  return <dl className="account-conflict">{rows.map(([label, items]) => <div key={label}>
    <dt>{label}</dt><dd>{items.slice(0, 8).join("、")}{items.length > 8 && ` 等 ${items.length} 项`}</dd>
  </div>)}</dl>;
}

const RESEND_AFTER = 60;
const savedEmail = () => { try { return localStorage.getItem("accountEmail") ?? ""; } catch { return ""; } };

export function AccountPage({ status, onStatus }: { status: AccountStatus; onStatus: (s: AccountStatus) => void }) {
  const [email, setEmail] = useState(() => status.user?.email ?? savedEmail());
  const [code, setCode] = useState("");
  const [challenge, setChallenge] = useState("");
  const [busy, setBusy] = useState<"email" | "verify" | "google" | "sync" | "logout" | "identity" | "delete" | null>(null);
  const [error, setError] = useState("");
  const [resendAt, setResendAt] = useState(0);
  const [now, setNow] = useState(Date.now());
  const [stuck, setStuck] = useState(false);
  /** A server that lists devices also deletes accounts */
  const [canDelete, setCanDelete] = useState(false);
  const [deleting, setDeleting] = useState<string | null>(null);
  const codeInput = useRef<HTMLInputElement>(null);
  const [migrate, setMigrate] = useState(status.legacyAvailable);
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState("");
  const originalName = useRef("");
  const [avatar, setAvatar] = useState<string | null | undefined>(undefined);
  const [cropSrc, setCropSrc] = useState<string | null>(null);
  useEffect(() => { setMigrate(status.legacyAvailable); }, [status.legacyAvailable]);
  useEffect(() => { setError(""); setChallenge(""); setCode(""); setEditing(false); setAvatar(undefined); setCropSrc(null); setStuck(false); setDeleting(null); if (status.user) setEmail(status.user.email); }, [status.user?.id, status.mode, status.sync === "expired"]);

  useEffect(() => {
    if (resendAt <= Date.now()) return;
    const timer = setInterval(() => { setNow(Date.now()); if (Date.now() >= resendAt) clearInterval(timer); }, 500);
    return () => clearInterval(timer);
  }, [resendAt]);
  // Ready for typing after sending, and again after a wrong code
  useEffect(() => { if (challenge && !busy && !code) codeInput.current?.focus(); }, [challenge, busy, code]);

  const act = async (kind: NonNullable<typeof busy>, work: () => Promise<void>) => {
    if (busy) return;
    setBusy(kind);
    setError("");
    try { await work(); }
    catch (e) { setError(cleanError(e)); }
    finally { setBusy(null); }
  };
  const send = () => act("email", async () => { 
    setChallenge(await mao.requestAccountEmail(email.trim()));
    setCode("");
    setNow(Date.now());
    setResendAt(Date.now() + RESEND_AFTER * 1000);
    try { localStorage.setItem("accountEmail", email.trim()); } catch { /* storage blocked */ }
  });
  const sync = (choice?: SyncChoice) => act("sync", async () => onStatus(await mao.syncAccount(choice)));
  const login = (kind: "verify" | "google", typed = code) => act(kind, async () => {
    try { onStatus(await (kind === "google" ? mao.loginAccountGoogle(migrate) : mao.loginAccountEmail(challenge, typed, migrate))); }
    catch (e) { setCode(""); throw e; }
  });
  const typeCode = (text: string) => {
    const digits = text.replace(/\D/g, "").slice(0, 8);
    setCode(digits);
    if (digits.length === 8 && !busy) void login("verify", digits);
  };
  const logout = (discard = false) => act("logout", async () => {
    try { onStatus(await mao.logoutAccount(discard)); }
    catch (e) { if (cleanError(e) === LOGOUT_UNSYNCED) setStuck(true); throw e; }
  });
  const discardAndLeave = () => {
    if (window.confirm("放弃这台设备上还没有同步的设置并退出？云端的设置、本机的项目和对话不受影响。")) void logout(true);
  };
  const wait = Math.ceil((resendAt - now) / 1000);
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
              <div><h3>{status.user?.name}</h3><p data-exact>{status.user?.email}</p></div>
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
              {status.conflict && <ConflictDetails conflict={status.conflict} />}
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
          <DeviceList disabled={!!busy} onError={setError} onLoad={setCanDelete} />
          <h3 className="set-title">账号</h3>
          <div className="set-group">
            <div className="set-row">
              <div className="set-label">退出登录<small>先完成同步，再清除这台设备上的账号设置。项目和对话会保留。</small></div>
              {stuck && <button className="btn small danger" disabled={!!busy} onClick={discardAndLeave}>放弃修改并退出</button>}
              <button className="btn small" disabled={!!busy} onClick={() => void logout()}>{busy === "logout" ? "正在退出…" : "退出登录"}</button>
            </div>
            {canDelete && <div className="set-row">
              <div className="set-label">删除账号<small>永久删除账号和云端的全部设置，所有设备随即退出登录。</small></div>
              {deleting === null && <button className="btn small danger" disabled={!!busy} onClick={() => { setError(""); setDeleting(""); }}>删除账号</button>}
            </div>}
            {deleting !== null && <form className="account-form account-identity-form" onSubmit={e => {
              e.preventDefault();
              void act("delete", async () => onStatus(await mao.deleteAccount(deleting.trim())));
            }}>
              <div className="account-warning">智能体、工作组、保存的 API Key 和头像会从云端和这台设备上删除，无法恢复。本机的项目和对话会保留。</div>
              <label className="field">
                <span data-exact>输入 {status.user?.email} 确认</span>
                <input type="email" aria-label="输入账号邮箱确认删除" autoFocus autoComplete="off" value={deleting} disabled={!!busy} onChange={e => setDeleting(e.target.value)} />
              </label>
              <div className="account-actions">
                <button className="btn danger" type="submit" disabled={!!busy || deleting.trim().toLowerCase() !== status.user?.email}>{busy === "delete" ? "正在删除…" : "永久删除账号"}</button>
                <button className="btn" type="button" disabled={!!busy} onClick={() => { setDeleting(null); setError(""); }}>取消</button>
              </div>
            </form>}
          </div>
        </>
      ) : (
        <div className="account-signin">
          <h2>{status.sync === "expired" ? "重新登录" : "登录"} {APP_NAME}</h2>
          <p data-exact>{status.sync === "expired"
            ? <>登录已失效。重新登录 {user?.email} 后继续同步，这台设备上的设置还在。</>
            : "注册或登录后，在不同设备使用同一套智能体和设置。"}</p>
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
              <input ref={codeInput} aria-label="邮箱验证码" inputMode="numeric" autoComplete="one-time-code" required pattern="[0-9]{8}"
                placeholder="输入 8 位验证码" value={code} disabled={!!busy} onChange={e => typeCode(e.target.value)} />
              <small data-exact>已发送到 {email.trim()}，10 分钟内有效。没收到时请看看垃圾邮件。</small>
            </label>}
            <button type="submit" className="btn primary" disabled={!!busy || !email.trim() || (!!challenge && code.length !== 8)}>
              {busy === "email" ? "正在发送…" : busy === "verify" ? "正在登录…" : challenge ? "验证并登录" : "发送验证码"}
            </button>
            {challenge && <button type="button" className="linkbtn" disabled={!!busy || wait > 0} onClick={send}>{wait > 0 ? `${wait} 秒后可重新发送` : "重新发送"}</button>}
          </form>
          <div className="account-divider"><span>或</span></div>
          <button className="btn google-sign-in" disabled={!!busy} onClick={() => login("google")}>
            <img aria-hidden="true" src={googleMark} width={19} height={19} alt="" />
            {waitingForBrowser ? "等待浏览器验证…" : "使用 Google 账号登录"}
          </button>
          {waitingForBrowser && <button className="linkbtn" onClick={() => { void mao.cancelAccountLogin(); }}>取消登录</button>}
          {status.sync === "expired" && <button className="linkbtn" disabled={!!busy} onClick={discardAndLeave}>改用其他账号</button>}
          <p className="account-terms">首次登录会自动注册账号。<button className="linkbtn" onClick={() => mao.openExternal("https://studio.usesynthos.com/privacy")}>隐私政策</button></p>
        </div>
      )}
      {error && <div role="alert" className="account-warning">{error}</div>}
      {cropSrc && signedIn && editing && <AvatarCrop src={cropSrc} color="#d97757" outputSize={256} onCancel={() => setCropSrc(null)}
        onDone={png => { setAvatar(png); setCropSrc(null); }} />}
    </section>
  );
}
