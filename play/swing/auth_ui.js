// auth_ui.js — NOVA 登录界面，直接进入游戏菜单
import backend from './github_backend_client.js';

let shown = false;
function panel() {
  const el = document.createElement('div');
  el.id = 'nova-auth';
  el.style.cssText = 'position:fixed;inset:0;z-index:9999;display:flex;align-items:center;justify-content:center;background:rgba(7,9,16,.94);color:#dff;font:14px ui-monospace,monospace';
  el.innerHTML = `<div style="width:340px;padding:24px;border:1px solid #2af;border-radius:12px;background:#0b1018">
    <div style="font-size:18px;margin-bottom:16px;color:#5ff">NOVA · 账号</div>
    <input id="na-user" placeholder="用户名" style="width:100%;padding:10px;margin-bottom:10px;background:#111a26;color:#dff;border:1px solid #245;border-radius:6px">
    <input id="na-pass" type="password" placeholder="密码" style="width:100%;padding:10px;margin-bottom:14px;background:#111a26;color:#dff;border:1px solid #245;border-radius:6px">
    <div style="display:flex;gap:8px"><button id="na-login" style="flex:1;padding:10px;background:#1a6;color:#041;border:0;border-radius:6px;cursor:pointer">登录</button>
    <button id="na-reg" style="flex:1;padding:10px;background:#245;color:#dff;border:0;border-radius:6px;cursor:pointer">注册</button></div>
    <div id="na-msg" style="margin-top:12px;min-height:18px;color:#fa6"></div></div>`;
  document.body.appendChild(el);
  const $ = id => el.querySelector(id);
  const msg = t => { $('#na-msg').textContent = t; };
  const args = () => [$('#na-user').value, $('#na-pass').value];
  $('#na-login').onclick = async () => {
    msg('登录中…');
    const r = await backend.login(...args());
    msg(r.ok ? '欢迎 ' + r.user.username : (r.error || '登录失败'));
    if (r.ok) setTimeout(() => el.remove(), 500);
  };
  $('#na-reg').onclick = async () => {
    msg('注册中…');
    const r = await backend.register(...args());
    msg(r.ok ? '注册成功，请登录' : (r.error || '注册失败'));
  };
}

export async function ensureAuth() {
  if (shown) return;
  shown = true;
  const hasToken = !!(localStorage.getItem('nova_github_token') || '').trim();
  if (!hasToken) {
    window.__novaGuest = true;   // 游客：本地存档 + 公开排行榜只读
    return;
  }
  const s = await backend.restoreSession();
  if (!s.ok) panel();
  else backend.systemLog('info', 'auth', 'session.restore', { user: s.user });
}
