// Account metadata and a small, memory-only relay. The server has neither
// device's private key. The sender keeps the archive until a durable receipt.
const CHUNK = 2 * 1024 ** 2, OVERHEAD = 12 + 16;
const DAY = 86_400_000;
const active = ["offered", "sending", "installing"];
const actions = new Set(["state", "share", "forget", "offer", "accept", "cancel", "fail", "next", "pull", "install", "finish"]);
const uuid = v => typeof v === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(v);
const publicKey = v => typeof v === "string" && /^[a-zA-Z0-9_-]{43}$/.test(v);
const integer = (v, max = 2 ** 42) => Number.isSafeInteger(v) && v >= 0 && v <= max;
const fields = (body, names) => body && typeof body === "object" && !Array.isArray(body) &&
  Object.keys(body).every(k => names.split(" ").includes(k));
const validSummary = s => fields(s, "withCode runs attachments workBytes localBytes git longestPath links omitted tools") &&
  typeof s.withCode === "boolean" && typeof s.git === "boolean" &&
  ["runs", "attachments", "links", "omitted"].every(k => integer(s[k], 1_000_000)) &&
  integer(s.workBytes) && integer(s.localBytes) && integer(s.longestPath, 16384) &&
  Array.isArray(s.tools) && s.tools.length <= 8 && s.tools.every(v => ["node", "python", "xcode", "rust", "dotnet", "java", "go"].includes(v));

export function createHandoffs({ db, seal, unseal, authenticate, devices, profileDevices, deviceId, touch, respond, jsonBody, HttpError }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS shared_projects (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, id TEXT NOT NULL,
      owner TEXT NOT NULL, revision INTEGER NOT NULL, updated INTEGER NOT NULL, cipher TEXT NOT NULL,
      PRIMARY KEY (user_id,id)
    );
    CREATE TABLE IF NOT EXISTS handoffs (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, project_id TEXT NOT NULL, revision INTEGER NOT NULL,
      source TEXT NOT NULL, target TEXT NOT NULL, from_id TEXT NOT NULL, to_id TEXT NOT NULL,
      created INTEGER NOT NULL, updated INTEGER NOT NULL, status TEXT NOT NULL, cursor INTEGER NOT NULL DEFAULT 0,
      sent INTEGER NOT NULL DEFAULT 0, cipher TEXT NOT NULL,
      FOREIGN KEY (user_id, project_id) REFERENCES shared_projects(user_id,id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS handoffs_by_user ON handoffs(user_id,updated);
    CREATE UNIQUE INDEX IF NOT EXISTS handoffs_active ON handoffs(user_id,project_id)
      WHERE status IN ('offered','sending','installing');
  `);
  const bad = (msg = "项目转移请求无效") => { throw new HttpError(400, msg); };
  const conflict = (msg = "交接状态已变化，请刷新后重试") => { throw new HttpError(409, msg); };
  const busy = () => { throw new HttpError(503, "传输通道繁忙，正在重试"); };
  const presence = new Map(), limits = new Map(), packets = new Map();
  let uploads = 0;
  function throttle(hash, data) {
    const now = Date.now();
    const limit = limits.get(hash);
    if (!limit || limit.end <= now) limits.set(hash, { end: now + 60_000, data: 0, control: 0 });
    const rate = limits.get(hash);
    if (data ? ++rate.data > 12000 : ++rate.control > 180)
      throw new HttpError(429, "操作过于频繁，请稍后重试");
  }
  function drop(id) {
    for (const [key, item] of packets) if (item.id === id) packets.delete(key);
  }
  function sweep() {
    const now = Date.now();
    for (const [id, p] of presence) if (now - p.seen > 45_000) presence.delete(id);
    for (const [id, r] of limits) if (r.end <= now) limits.delete(id);
    db.prepare("UPDATE handoffs SET status='expired',updated=? WHERE updated<? AND status IN ('offered','sending','installing')").run(now, now - DAY);
    for (const [key, p] of packets) if (now - p.created > 120_000 || !db.prepare(
      "SELECT id FROM handoffs WHERE id=? AND status='sending'").get(p.id)) packets.delete(key);
    db.prepare("DELETE FROM handoffs WHERE updated < ?").run(now - 7 * DAY);
  }
  const timer = setInterval(sweep, 60_000);
  timer.unref();
  function setStatus(id, status) {
    db.prepare("UPDATE handoffs SET status=?,updated=? WHERE id=?").run(status, Date.now(), id);
    if (status !== "sending") drop(id);
  }
  const getProject = (uid, id) => db.prepare("SELECT * FROM shared_projects WHERE user_id=? AND id=?").get(uid, id);
  const project = row => ({ id: row.id, owner: row.owner, revision: row.revision, updatedAt: row.updated,
    ...unseal(row.user_id, "project:" + row.id, row.cipher) });
  const detail = row => unseal(row.user_id, "handoff:" + row.id, row.cipher);
  const view = row => ({
    id: row.id, projectId: row.project_id, revision: row.revision, status: row.status,
    source: row.source, target: row.target, from: row.from_id, to: row.to_id,
    createdAt: row.created, updatedAt: row.updated, cursor: row.cursor, ...detail(row),
  });
  function peers(user, hash, names) {
    return devices(user, hash).map(d => {
      const p = presence.get(d.id);
      const online = !!(p && Date.now() - p.seen < 45_000 && p.profileId === d.profileId &&
        d.handoff === 1 && d.arch && d.platform && names.has(d.profileId));
      return { ...d, host: d.name, name: names.get(d.profileId) ?? d.name, online, git: online && p.git, seen: online ? p.seen : d.seen };
    });
  }
  function expire(userId, list) {
    const bound = (id, profile) => list.some(d => d.id === id && d.profileId === profile);
    for (const job of db.prepare("SELECT * FROM handoffs WHERE user_id=? AND status IN ('offered','sending','installing')").all(userId))
      if (Date.now() - job.updated > DAY || !bound(job.source, job.from_id) || !bound(job.target, job.to_id))
        setStatus(job.id, "expired");
  }
  function open(user, hash, req, action, body) {
    touch(user, hash, req);
    const uid = user.id, me = deviceId(hash), now = Date.now();
    const names = new Map(profileDevices(user.id).map(d => [d.id, d.name]));
    const list = peers(user, hash, names);
    const own = list.find(d => d.current);
    if (!own?.profileId || !own.arch || own.handoff !== 1) conflict("请先同步这台设备的账号设置");
    const profile = own.profileId;
    expire(uid, list);
    if (action === "state") {
      if (!fields(body, "git") || typeof body.git !== "boolean") bad();
      presence.set(me, { profileId: profile, git: body.git, seen: now });
      Object.assign(own, { seen: now, online: true, git: body.git });
      const projects = db.prepare("SELECT * FROM shared_projects WHERE user_id=? ORDER BY updated DESC").all(uid)
        .map(row => ({ ...project(row), ownerName: names.get(row.owner) }));
      const jobs = db.prepare(`SELECT * FROM handoffs WHERE user_id=? AND ((source=? AND from_id=?) OR (target=? AND to_id=?))
        AND updated>=? ORDER BY updated DESC LIMIT 20`).all(uid, me, profile, me, profile, now - 7 * DAY).map(view);
      return { projects, devices: list, jobs };
    }
    if (["share", "offer", "forget"].includes(action)) {
      const { projectId, revision } = body;
      if (!uuid(projectId) || !integer(revision)) bad();
      const row = getProject(uid, projectId);
      const inFlight = db.prepare("SELECT * FROM handoffs WHERE user_id=? AND status IN ('offered','sending','installing')").all(uid);
      if ((row?.revision ?? 0) !== revision) conflict("项目版本已变化，请刷新后重试");
      if (action !== "offer" && inFlight.some(j => j.project_id === projectId)) conflict("请先完成或取消这个项目的转移");
      if (action === "forget") {
        if (!fields(body, "projectId revision") || !row) bad();
        db.prepare("DELETE FROM shared_projects WHERE user_id=? AND id=?").run(uid, projectId);
        return { ok: true };
      }
      if (row && row.owner !== profile) conflict("请在当前工作设备上操作");
      if (action === "share") {
        const { name, modified } = body;
        if (!fields(body, "projectId revision name modified") || typeof name !== "string" || !name.trim() ||
            name.length > 255 || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(name) || !integer(modified))
          bad("请使用 1 至 255 个字符的项目名称");
        if (!row && db.prepare("SELECT COUNT(*) AS n FROM shared_projects WHERE user_id=?").get(uid).n >= 500)
          conflict("账号项目列表已满，请先移除不用的项目");
        db.prepare(`INSERT INTO shared_projects VALUES(?,?,?,?,?,?) ON CONFLICT(user_id,id)
          DO UPDATE SET updated=excluded.updated,cipher=excluded.cipher`)
          .run(uid, projectId, profile, revision || 1, now, seal(uid, "project:" + projectId, { name, modified }));
        return { project: project(getProject(uid, projectId)) };
      }
      const { id, target, platform, arch, bytes, sha256, sourceKey, summary } = body;
      if (!fields(body, "id projectId revision target platform arch bytes sha256 sourceKey summary") || !uuid(id) ||
          typeof target !== "string" || !/^[a-f0-9]{32}$/.test(target) || !integer(bytes, 513 * 1024 ** 3) || !bytes ||
          typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256) || !publicKey(sourceKey) || !validSummary(summary)) bad();
      const peer = list.find(d => d.id === target);
      const repeat = inFlight.find(j => j.id === id && j.source === me && j.target === target && j.project_id === projectId);
      if (repeat && detail(repeat).sha256 === sha256 && detail(repeat).sourceKey === sourceKey) return { job: view(repeat) };
      if (!row || !peer?.online || peer.profileId === profile || peer.platform !== platform || peer.arch !== arch ||
          (summary.git && !peer.git)) conflict("接收设备离线或系统环境已改变，请重新检查");
      if (inFlight.some(j => [j.from_id, j.to_id].some(d => d === profile || d === peer.profileId)))
        conflict("设备正在交接另一个项目，请稍后再试");
      if (db.prepare("SELECT id FROM handoffs WHERE id=?").get(id)) conflict();
      if (db.prepare("SELECT count(*) AS n FROM handoffs WHERE user_id=? AND created>?").get(uid, now - DAY).n >= 100)
        conflict("今天的项目转移次数已达上限");
      const cipher = seal(uid, "handoff:" + id, {
        name: project(row).name, sourceName: own.name, targetName: peer.name, platform, arch, bytes, sha256, sourceKey, summary,
      });
      db.prepare(`INSERT INTO handoffs(id,user_id,project_id,revision,source,target,from_id,to_id,created,updated,status,cipher)
        VALUES(?,?,?,?,?,?,?,?,?,?,'offered',?)`).run(id, uid, projectId, revision, me, peer.id, profile, peer.profileId, now, now, cipher);
      return { job: view(db.prepare("SELECT * FROM handoffs WHERE id=?").get(id)) };
    }
    const { id } = body;
    if (!uuid(id) || !fields(body, action === "accept" ? "id targetKey" : action === "pull" || action === "push" ? "id index" : "id")) bad();
    const row = db.prepare("SELECT * FROM handoffs WHERE user_id=? AND id=? AND (source=? OR target=?)").get(uid, id, me, me);
    if (!row || (row.source === me ? row.from_id : row.to_id) !== profile) conflict();
    const sender = row.source === me, data = detail(row), count = Math.ceil(data.bytes / CHUNK);
    if (action === "cancel" || action === "fail") {
      const end = action === "cancel" ? "cancelled" : "failed";
      if (row.status === end) return { ok: true };
      if (!active.includes(row.status) || (row.status === "installing" && (sender || action === "cancel"))) conflict();
      setStatus(id, end);
      return { ok: true };
    }
    if (action === "accept") {
      if (sender) conflict();
      if (!publicKey(body.targetKey)) bad();
      if (row.status === "sending" && data.targetKey === body.targetKey) return { ok: true };
      if (row.status !== "offered" || own.platform !== data.platform || own.arch !== data.arch ||
          (data.summary.git && !own.git)) conflict("设备环境发生变化，请重新发送");
      db.prepare("UPDATE handoffs SET status='sending',updated=?,cipher=? WHERE id=?")
        .run(now, seal(uid, "handoff:" + id, { ...data, targetKey: body.targetKey }), id);
      return { ok: true };
    }
    if (action === "install") {
      if (sender || !["sending", "installing"].includes(row.status) || row.sent !== count || row.cursor < count - 1) conflict();
      db.prepare("UPDATE handoffs SET status='installing',cursor=?,updated=? WHERE id=?").run(count, now, id);
      drop(id);
      return { ok: true };
    }
    if (action === "finish") {
      if (sender) conflict();
      if (row.status === "done") return { ok: true };
      if (row.status !== "installing") conflict();
      db.exec("BEGIN IMMEDIATE");
      try {
        const update = db.prepare(`UPDATE shared_projects SET owner=?,revision=revision+1,updated=?
          WHERE user_id=? AND id=? AND owner=? AND revision=?`).run(profile, now, uid, row.project_id, row.from_id, row.revision);
        if (update.changes !== 1) conflict();
        setStatus(id, "done");
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
      return { ok: true };
    }
    if (row.status !== "sending" || sender !== (action !== "pull")) conflict();
    const next = () => {
      for (let n = row.cursor; n < Math.min(count, row.cursor + 3); n++)
        if (!packets.has(id + ":" + n)) return { next: n, cursor: row.cursor };
      return { next: null, cursor: row.cursor };
    };
    if (action === "next") return next();
    const { index } = body;
    if (!integer(index, count - 1)) bad();
    const key = id + ":" + index;
    if (action === "push") {
      if (index > row.sent || index >= row.cursor + 3) conflict();
      const expected = Math.min(CHUNK, data.bytes - index * CHUNK) + OVERHEAD;
      return { expected, save(packet) {
        if (index >= row.cursor && !packets.has(key)) {
          if (packets.size >= 48) busy();
          packets.set(key, { id, packet, created: Date.now() });
          // Replacing evicted bytes is not receiver activity. Never renew
          // an abandoned transfer just because the sender is still online.
          if (index >= row.sent) db.prepare("UPDATE handoffs SET sent=?,updated=? WHERE id=?").run(index + 1, now, id);
        }
        return next();
      } };
    }
    // The next read acknowledges the previous write only after a disk sync.
    if (index < row.cursor || index > row.cursor + 1 || index > row.sent) conflict();
    if (index === row.cursor + 1) {
      db.prepare("UPDATE handoffs SET cursor=?,updated=? WHERE id=?").run(index, now, id);
      packets.delete(id + ":" + row.cursor);
    }
    return { packet: packets.get(key)?.packet };
  }

  async function handle(req, res, action) {
    const upload = action === "push" && req.method === "PUT";
    if (!upload && !(req.method === "POST" && actions.has(action))) throw new HttpError(404, "接口不存在");
    const { hash } = authenticate(req);
    throttle(hash, upload || action === "pull" || action === "next");
    const invoke = body => open(authenticate(req).user, hash, req, action, body);
    if (upload) {
      const n = req.headers["x-studio-index"];
      if (!/^(0|[1-9]\d{0,6})$/.test(n) || req.headers["content-type"] !== "application/octet-stream") bad();
      const body = { id: req.headers["x-studio-transfer"], index: Number(n) };
      const { expected } = invoke(body);
      if (Number(req.headers["content-length"]) !== expected) bad();
      if (uploads >= 8) busy();
      uploads++;
      try {
        const packet = Buffer.alloc(expected);
        let offset = 0;
        for await (const piece of req) {
          if (offset + piece.length > expected) bad();
          offset += piece.copy(packet, offset);
        }
        if (offset !== expected) bad();
        // Recheck both logins and consent after the asynchronous request body.
        return respond(res, 200, invoke(body).save(packet));
      } finally { uploads--; }
    }
    const result = invoke(await jsonBody(req, 4096));
    if (action !== "pull") return respond(res, 200, result);
    if (!result.packet) { res.writeHead(204); return res.end(); }
    res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": result.packet.length });
    res.end(result.packet);
  }
  return { handle, close: () => { clearInterval(timer); packets.clear(); } };
}
