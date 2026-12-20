// github_backend_client.js — NOVA 完整后端接入层（GitHub 固定端点）
// 用户库 / 注册登录 / 会话 / 登录记录 / 系统日志 / 存档 / 排行榜
// 全部数据存于 GitHub Issues，端点 api.github.com 与 raw.githubusercontent.com 固定。
// 浏览器设置：localStorage.setItem('nova_github_token','PAT'); localStorage.setItem('nova_repo','owner/repo');
const API = 'https://api.github.com';
const RAW = 'https://raw.githubusercontent.com';
const LABEL = {
  user: 'nova-user', session: 'nova-session', login: 'nova-login',
  log: 'nova-log', save: 'nova-save', score: 'nova-score',
};
const SESSION_KEY = 'nova_session';
const USER_KEY = 'nova_user';
const UA = (typeof navigator !== 'undefined' && navigator.userAgent || '').slice(0, 200);

function cfg() {
  const repo = localStorage.getItem('nova_repo') || 'Awreffyt/nova-data';
  return { token: localStorage.getItem('nova_github_token') || '', repo };
}
function h() {
  const headers = { Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'X-GitHub-Api-Version': '2022-11-28' };
  if (cfg().token) headers.Authorization = 'Bearer ' + cfg().token;
  return headers;
}
async function api(path, opts = {}) {
  try {
    const r = await fetch(API + path, { ...opts, headers: h() });
    const text = await r.text();
    const data = text ? JSON.parse(text) : {};
    if (!r.ok) return { ok: false, status: r.status, error: data.message || String(r.status) };
    return { ok: true, data };
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
}
function enc(x, n = 64) { return String(x ?? '').slice(0, n); }
async function sha(s) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
}
function rid() { return (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(36).slice(2)); }
function title(type, id) { return `[${type}] ${id}`; }
function body(issue) { try { return JSON.parse(issue.body || '{}'); } catch (_) { return {}; } }

async function findIssue(type, id, openOnly = false) {
  const state = openOnly ? 'open' : 'all';
  const r = await api(`/repos/${cfg().repo}/issues?state=${state}&labels=${LABEL[type]}&per_page=100`);
  if (!r.ok) return r;
  const list = Array.isArray(r.data) ? r.data : [];
  return { ok: true, issue: list.find(x => x.title === title(type, id)) || null, list };
}
async function createIssue(type, id, obj) {
  return api(`/repos/${cfg().repo}/issues`, { method: 'POST', body: JSON.stringify({
    title: title(type, id), labels: [LABEL[type]], body: JSON.stringify(obj).slice(0, 60000),
  }) });
}
async function patchIssue(num, obj, state) {
  const payload = { body: JSON.stringify(obj).slice(0, 60000) };
  if (state) payload.state = state;
  return api(`/repos/${cfg().repo}/issues/${num}`, { method: 'PATCH', body: JSON.stringify(payload) });
}
function session() {
  try { return JSON.parse(localStorage.getItem(SESSION_KEY) || 'null'); } catch (_) { return null; }
}
function currentUser() {
  const s = session();
  return s && s.expires > Date.now() ? s.user : null;
}

const backend = {
  ready: !!cfg().token,
  currentUser,
  async health() { return api('/rate_limit'); },
  reload() { this.ready = !!cfg().token; },

  async register(username, password) {
    username = enc(username, 32).trim();
    if (!username || !password) return { ok: false, error: 'username/password required' };
    const f = await findIssue('user', username);
    if (!f.ok) return f;
    if (f.issue) return { ok: false, error: 'user exists' };
    const salt = rid();
    const passHash = await sha(salt + '|' + password);
    const rec = { username, salt, passHash, createdAt: Date.now(), lastLoginAt: 0, status: 'active' };
    const c = await createIssue('user', username, rec);
    if (!c.ok) return c;
    await this.systemLog('info', 'auth', 'user.register', { username });
    return { ok: true, user: { username, createdAt: rec.createdAt } };
  },

  async login(username, password) {
    username = enc(username, 32).trim();
    const f = await findIssue('user', username);
    if (!f.ok) return f;
    const issue = f.issue;
    const rec = issue ? body(issue) : null;
    const passHash = rec ? await sha(rec.salt + '|' + password) : '';
    const ok = !!rec && rec.status === 'active' && passHash === rec.passHash;
    const loginRec = { username, ts: Date.now(), ok, ua: UA, rid: rid() };
    await createIssue('login', username + ' ' + loginRec.ts, loginRec);
    await this.systemLog(ok ? 'info' : 'warn', 'auth', ok ? 'user.login.ok' : 'user.login.fail', { username });
    if (!ok) return { ok: false, error: 'invalid credentials' };
    const token = rid();
    const s = { user: username, token, expires: Date.now() + 7 * 86400000, ts: Date.now() };
    const r = await createIssue('session', token, s);
    if (!r.ok) return r;
    localStorage.setItem(SESSION_KEY, JSON.stringify(s));
    localStorage.setItem(USER_KEY, username);
    rec.lastLoginAt = Date.now();
    await patchIssue(issue.number, rec);
    return { ok: true, user: { username }, token };
  },

  async logout() {
    const s = session();
    if (s) {
      const f = await findIssue('session', s.token, true);
      if (f.ok && f.issue) await patchIssue(f.issue.number, { ...body(f.issue), closedAt: Date.now() }, 'closed');
      await createIssue('login', s.user + ' logout ' + Date.now(), { username: s.user, ts: Date.now(), ok: true, action: 'logout', ua: UA });
    }
    localStorage.removeItem(SESSION_KEY);
    await this.systemLog('info', 'auth', 'user.logout', { user: s ? s.user : null });
    return { ok: true };
  },

  async restoreSession() {
    const s = session();
    if (!s || s.expires <= Date.now()) return { ok: false, user: null };
    const f = await findIssue('session', s.token, true);
    if (!f.ok || !f.issue) return { ok: false, user: null };
    return { ok: true, user: s.user, expires: s.expires };
  },

  async users() {
    const r = await api(`/repos/${cfg().repo}/issues?state=all&labels=${LABEL.user}&per_page=100`);
    if (!r.ok) return r;
    return { ok: true, users: (Array.isArray(r.data) ? r.data : []).map(x => {
      const b = body(x); return { username: b.username, createdAt: b.createdAt, lastLoginAt: b.lastLoginAt, status: b.status };
    }) };
  },

  async loginRecords(limit = 100) {
    const r = await api(`/repos/${cfg().repo}/issues?state=all&labels=${LABEL.login}&per_page=${Math.min(100, limit)}&sort=created&direction=desc`);
    if (!r.ok) return r;
    return { ok: true, rows: (Array.isArray(r.data) ? r.data : []).map(body) };
  },

  async systemLog(level, module, message, meta = {}) {
    if (!cfg().token) return { ok: false, guest: true };
    const rec = { rid: rid(), level: enc(level, 16), module: enc(module, 32), message: enc(message, 500),
      meta, user: currentUser(), ua: UA, ts: Date.now() };
    return createIssue('log', rec.level + ' ' + rec.module + ' ' + rec.ts, rec);
  },
  log(level, module, message, meta = {}) { return this.systemLog(level, module, message, meta); },

  async logs(limit = 100) {
    const r = await api(`/repos/${cfg().repo}/issues?state=all&labels=${LABEL.log}&per_page=${Math.min(100, limit)}&sort=created&direction=desc`);
    if (!r.ok) return r;
    return { ok: true, rows: (Array.isArray(r.data) ? r.data : []).map(body) };
  },

  async save(playerId, data) {
    localStorage.setItem('nova_save_' + playerId, JSON.stringify(data));
    if (!cfg().token) return { ok: false, guest: true, local: true };
    const id = currentUser() + ':' + playerId;
    const f = await findIssue('save', id);
    if (!f.ok) return f;
    const payload = { ...data, _user: currentUser(), _ts: Date.now() };
    return f.issue ? patchIssue(f.issue.number, payload) : createIssue('save', id, payload);
  },
  async load(playerId) {
    const id = currentUser() + ':' + playerId;
    const f = await findIssue('save', id);
    if (!f.ok) return f;
    if (f.issue) return { ok: true, data: body(f.issue) };
    const local = localStorage.getItem('nova_save_' + playerId);
    return { ok: false, offline: true, data: local ? JSON.parse(local) : null };
  },
  async score(playerId, score, level = '') {
    if (!cfg().token) return { ok: false, guest: true, error: 'sign in to submit score' };
    return createIssue('score', (currentUser() || 'guest') + ' ' + Date.now(), {
      playerId, user: currentUser(), score: Number(score) || 0, level: enc(level, 32), ts: Date.now(),
    });
  },
  async leaderboard(limit = 20) {
    const issues = await api(`/repos/${cfg().repo}/issues?state=all&labels=${LABEL.score}&per_page=100&sort=created&direction=desc`);
    if (!issues.ok) return issues;
    const list = Array.isArray(issues.data) ? issues.data : [];
    const best = new Map();
    for (const it of list) {
      let b = {}; try { b = JSON.parse(it.body || '{}'); } catch (_) {}
      const id = String(b.playerId || b.user || '');
      if (!id) continue;
      const s = Number(b.score) || 0;
      if (!best.has(id) || s > best.get(id).score) best.set(id, { playerId: id, user: b.user || null, score: s, level: b.level || '', ts: b.ts || 0 });
    }
    return { ok: true, rows: [...best.values()].sort((a,b)=>b.score-a.score).slice(0, limit) };
  },
  async authDashboard() {
    const [users, logins, logs] = await Promise.all([this.users(), this.loginRecords(100), this.logs(100)]);
    return { ok: true, updatedAt: Date.now(), users: users.users || [], loginRecords: logins.rows || [], systemLogs: logs.rows || [] };
  },
};
export default backend;
