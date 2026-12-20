// backend_bridge.js — 把 GitHub 后端焊进 NOVA 主流程
// 由 main.js 在 showMenu() 里调用一次。所有网络失败都保留本机存档。
import backend from './github_backend_client.js';

const SAVE_KEY = 'megacity.saves.v1';
let installed = false;

function mergeRemote(remote) {
  if (!remote || !remote.slots) return;
  let local = {};
  try { local = JSON.parse(localStorage.getItem(SAVE_KEY) || '{}'); } catch (_) {}
  local.version = local.version || 1;
  local.slots = { ...(local.slots || {}), ...remote.slots };
  try { localStorage.setItem(SAVE_KEY, JSON.stringify(local)); } catch (_) {}
}

export async function installBackendBridge() {
  if (installed) return;
  installed = true;
  const boot = { v: navigator.userAgent.slice(0, 120), t: Date.now() };
  backend.log('info', 'nova.boot', boot);
  backend.health().then(h => backend.log('info', 'nova.health', h));
  const r = await backend.load('auto');
  if (r.ok) mergeRemote(r.data);

  // 每 60 秒同步存档并上报当前分数
  setInterval(() => {
    let raw = localStorage.getItem(SAVE_KEY);
    if (raw) {
      try { backend.save('auto', JSON.parse(raw)); } catch (_) {}
    }
    try {
      const p = window.__player && window.__player.group && window.__player.group.position;
      if (p) backend.score('auto', Math.round(Math.hypot(p.x || 0, p.z || 0)), 'free-roam');
    } catch (_) {}
  }, 60000);

  window.__novaBackend = backend;
}
