// backend_client.js — NOVA 游戏后端接入层
// 用法：import backend from './backend_client.js?v=v1';
// 配置：window.__NOVA_BACKEND__ = 'https://你的.workers.dev'; window.__NOVA_SHARECODE__ = '...';
const BASE = (typeof window !== 'undefined' && window.__NOVA_BACKEND__) || '';
const CODE = (typeof window !== 'undefined' && window.__NOVA_SHARECODE__) || '';

function headers() {
  const h = { 'Content-Type': 'application/json' };
  if (CODE) h['X-Share-Code'] = CODE;
  return h;
}
async function req(path, opts = {}) {
  if (!BASE) return { ok: false, offline: true };
  try {
    const r = await fetch(BASE + path, { ...opts, headers: headers() });
    return await r.json();
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}
const post = (p, b) => req(p, { method: 'POST', body: JSON.stringify(b) });
const KEY = 'nova_save_';

const backend = {
  enabled: !!BASE,
  async health() { return req('/api/health'); },
  async config() { return req('/api/config'); },
  async save(playerId, data) {
    localStorage.setItem(KEY + playerId, JSON.stringify(data)); // 本地兜底
    return post('/api/save', { playerId, data });
  },
  async load(playerId) {
    const local = localStorage.getItem(KEY + playerId);
    const remote = await req('/api/save/' + encodeURIComponent(playerId));
    if (remote.ok) return remote;
    return { ok: false, offline: true, data: local ? JSON.parse(local) : null };
  },
  async score(playerId, score, level) { return post('/api/score', { playerId, score, level }); },
  async leaderboard(limit = 20) { return req('/api/leaderboard?limit=' + limit); },
  async log(level, message, meta) { return post('/api/log', { level, message, meta }); },
};

export default backend;
