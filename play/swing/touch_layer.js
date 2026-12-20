// touch_layer.js — 触摸输入层（执行位原型 · A · 2026-10-04）
// 路线（已批）：零侵入键码注入。等 window.__input 出现后接管：
//   摇杆→WASD 键码写入 input.keys；右半屏拖动→input.yaw/pitch（灵敏度复用 0.0023）；
//   按钮→键码派发（justPressed 生命周期与 main.js endFrame() 一致）。
// PointerLock 跳过（源码三处可选链，移动端不炸）。桌面端零激活。
// 边界（汇总员批）：不写后台暂停状态机，RAF 后台节流天然兜底。
//
// [修复/优化 · 本轮] 只动执行细节，不动任何对外契约（mountTouchLayer/autoMount/__touchLayer）：
//   R1 stuck-key：按钮 touchcancel 未监听 → 手指被系统手势/来电打断后键永久按下（冲刺常亮）。
//   R2 stuck-key：input.keys 会被 input.js 的 blur / pointerlockchange / 改键整批清空，
//                 旧实现靠 activeKeys 差集判断，被清空后永远补不回来 → 摇杆推到底人不走。
//   R3 泄漏：mountTouchLayer 无幂等保护也无解绑路径 → 重复挂载监听叠倍，页面无法回收。
//   R4 假开关：setEnabled(false) 只 display:none，window 上的 touch* 仍在驱动玩家。
//   R5 每 touchmove：Set/对象/数组反复分配 + getInput() 每次调用最多 5 次 + left/top 触发布局。
//   R6 每 touchstart：changedTouches 循环里反复读 innerWidth/innerHeight（强制布局查询）。
//   与 input.js 的 SENS(0.0023) / PITCH_MIN(-1.25) / PITCH_MAX(1.35) 数值逐字对齐，未改。
const SENS = 0.0023;                       // 与 input.js 同源灵敏度（input.sensitivity）
const PITCH_MIN = -1.25, PITCH_MAX = 1.35; // 与 input.js 同源 clamp（同 L73）
// 几何常量（原代码以 45 / 52 / 30 魔法数字散落在各处，这里集中，数值不变）
const STICK_FULL = 45;                     // 45px 死区→全量
const STICK_HALF = 52;                     // 摇杆底盘半径（CSS .tl-stick 104px / 2）
const KNOB_TRAVEL = 30;                    // 摇杆行程（CSS .tl-knob left/top 30px）
// 总开关（清单 v1.2 B5 红线「一键还原原版」）：URL 加 ?tl0 或 localStorage['tl_off']='1'，
// 即不创建任何 UI/监听，页面回归原版形态；无任何残留需手工清理。
const TL_OFF = (() => {                    // [修复 R7] 隐私模式 / 沙盒里读 localStorage 会抛，
  try {                                    // 旧实现模块顶层直接调用，异常会让整个模块白屏。
    return new URLSearchParams(location.search).has('tl0')
        || localStorage.getItem('tl_off') === '1';
  } catch (_) { return false; }
})();
function isTouchDevice() {
  return ('ontouchstart' in window) || navigator.maxTouchPoints > 0;
}
// 摇杆向量 → 八向 WASD 键码组合。z>0 前进（W），x>0 右移（D）
// [优化 R8] 原实现每次 touchmove 都新建数组（60Hz 下的垃圾）；改为预生成 16 份只读组合，
// 命中即返回共享数组。仍是「返回键码数组」的同一语义，调用方只读不写。
const VEC_KEYS = [];
for (let zi = 0; zi < 4; zi++) {
  for (let xi = 0; xi < 4; xi++) {
    const a = [];
    if (zi === 1) a.push('KeyW'); else if (zi === 2) a.push('KeyS');
    if (xi === 1) a.push('KeyD'); else if (xi === 2) a.push('KeyA');
    VEC_KEYS.push(a);
  }
}
function vecToKeys(x, z) {
  const zi = z > 0.38 ? 1 : (z < -0.38 ? 2 : 0);
  const xi = x > 0.38 ? 1 : (x < -0.38 ? 2 : 0);
  return VEC_KEYS[zi * 4 + xi];
}
let currentMount = null;                   // [修复 R3] 单例句柄，重复挂载复用同一份
export function mountTouchLayer(getInput) {
  if (!isTouchDevice()) return null;       // 桌面端零激活承诺
  if (currentMount) return currentMount;   // [修复 R3] 幂等，避免 window 监听叠倍
  // ---- UI 构建（全部动态创建，不动 index.html 骨架；壳层注入点已批）----
  const css = document.createElement('style');
  css.textContent = `
    #tl-root{position:fixed;inset:0;z-index:9999;pointer-events:none;
      touch-action:none;-webkit-user-select:none;user-select:none;
      padding-bottom:env(safe-area-inset-bottom);padding-right:env(safe-area-inset-right)}
    #tl-root *{touch-action:none;-webkit-tap-highlight-color:transparent}
    /* [a7t] 按键零文字：只放一枚内联 SVG 小标识，尺寸跟着按钮走。
       font-size:0 + 无 text 节点 → 任何残留字符都不会在键面上显示。 */
    .tl-btn{position:absolute;pointer-events:auto;width:54px;height:54px;border-radius:50%;
      background:rgba(20,26,38,.55);border:1px solid rgba(120,220,255,.5);color:#9be8ff;
      display:flex;align-items:center;justify-content:center;
      font-size:0;line-height:0;text-align:center;opacity:.85;
      -webkit-tap-highlight-color:transparent}
    .tl-btn svg{width:58%;height:58%;display:block;overflow:visible;
      fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;
      stroke-linejoin:round;pointer-events:none}
    .tl-btn svg .fill{fill:currentColor;stroke:none}
    .tl-btn.on{background:rgba(60,180,255,.55);color:#eafaff}
    .tl-stick{position:absolute;pointer-events:auto;width:104px;height:104px;border-radius:50%;
      background:rgba(20,26,38,.4);border:1px solid rgba(120,220,255,.4)}
    .tl-knob{position:absolute;left:30px;top:30px;width:44px;height:44px;border-radius:50%;
      background:rgba(120,220,255,.55);will-change:transform}
  `;
  document.head.appendChild(css);
  const root = document.createElement('div');
  root.id = 'tl-root';
  document.body.appendChild(root);
  // ---- 左摇杆（按下处现身，动态原点）----
  const stick = document.createElement('div'); stick.className = 'tl-stick'; stick.style.display = 'none';
  const knob = document.createElement('div'); knob.className = 'tl-knob'; stick.appendChild(knob);
  root.appendChild(stick);
  let enabled = true;                        // [修复 R4] 总使能开关，false 时所有 window 监听直接返回
  let stickId = null, stickOriginX = 0, stickOriginY = 0, activeKeys = new Set();
  const applyStickKeys = (dx, dy) => {
    // 横屏旋转态：屏幕坐标 → 应用坐标（应用 x 轴指向屏幕下方，y 轴指向屏幕左方）
    if (window.__mcRotated) { const t = dx; dx = dy; dy = -t; }
    const inp = getInput(); if (!inp) return;        // [优化 R5] 一次取出，别在循环里反复取
    const want = vecToKeys(dx / STICK_FULL, -dy / STICK_FULL);
    const keys = inp.keys;
    const keep = activeKeys;                          // 就地复用 Set，不再每帧 new Set
    for (const k of keep) if (want.indexOf(k) < 0) keys.delete(k);
    keep.clear();
    // [修复 R2] 这里必须「无条件 add」而不是只看 activeKeys 差集：
    // input.keys 会被 input.js 的 blur / pointerlockchange / 改键（mc:settings-changed）整批清空，
    // 旧实现认为「activeKeys 里已有 → 不用再加」，键被清空后永远补不回来，摇杆推到底人不动。
    for (let i = 0; i < want.length; i++) { keys.add(want[i]); keep.add(want[i]); }
    const len = Math.min(1, Math.sqrt(dx * dx + dy * dy) / STICK_FULL);  // [优化] 弃用 Math.hypot
    const ang = Math.atan2(dy, dx);
    // [优化 R5] transform 代替 left/top：不触发布局，可走合成层
    knob.style.transform = 'translate3d(' + (Math.cos(ang) * KNOB_TRAVEL * len).toFixed(1) + 'px,'
                         + (Math.sin(ang) * KNOB_TRAVEL * len).toFixed(1) + 'px,0)';
  };
  // ---- 右半屏视角拖动 ----
  let lookId = null, lookX = 0, lookY = 0;           // [优化 R5] 数值代替 {x,y} 对象（每 move 少一次分配）
  // 【必修1 · 16:23 批令】#tl-root 是 pointer-events:none，空白区触摸目标=canvas（root 兄弟节点），
  // 事件不冒泡经过 root——原 root 监听收不到任何事件，上线即死。改绑 window：
  // 按钮 touchstart 已 stopPropagation 不会双触发；此处再对按钮内 target 直接 return 兜底
  // （按钮 touchend 只有 preventDefault 无 stopPropagation，必须靠兜底拦住）。
  const fromBtn = (e) => { const t = e.target; return !!(t && t.closest && t.closest('.tl-btn')); };
  function releaseStick() {
    if (stickId === null && activeKeys.size === 0) return;
    stickId = null;
    stick.style.display = 'none';
    const inp = getInput();                          // [修复] input 可能已销毁，加空保护
    if (inp && inp.keys) for (const k of activeKeys) inp.keys.delete(k);
    activeKeys.clear();
    knob.style.transform = 'translate3d(0px,0px,0)';
  }
  function releaseAll() { releaseStick(); lookId = null; }
  const onTouchStart = (e) => {
    if (!enabled || fromBtn(e)) return;
    // [优化 R6] 视口尺寸每事件只读一次（原实现放在 changedTouches 循环里，多指时反复查布局）
    const leftLimit = window.innerWidth * 0.45, bottomLimit = window.innerHeight * 0.35;
    const ts = e.changedTouches;
    for (let i = 0; i < ts.length; i++) {
      const t = ts[i];
      if (stickId === null && t.clientX < leftLimit && t.clientY > bottomLimit) {
        stickId = t.identifier;
        stickOriginX = t.clientX; stickOriginY = t.clientY;
        stick.style.display = 'block';
        stick.style.left = (t.clientX - STICK_HALF) + 'px';
        stick.style.top  = (t.clientY - STICK_HALF) + 'px';
        knob.style.transform = 'translate3d(0px,0px,0)';
      } else if (lookId === null) {
        lookId = t.identifier; lookX = t.clientX; lookY = t.clientY;
      }
    }
  };
  const onTouchMove = (e) => {
    if (!enabled || fromBtn(e)) return;
    e.preventDefault();                               // 禁页面滚动/下拉刷新
    const inp = getInput(); if (!inp) return;
    const rot = !!window.__mcRotated;                 // [优化 R5] 提到循环外
    const ts = e.changedTouches;
    for (let i = 0; i < ts.length; i++) {
      const t = ts[i];
      if (t.identifier === stickId) applyStickKeys(t.clientX - stickOriginX, t.clientY - stickOriginY);
      else if (t.identifier === lookId) {
        let ddx = t.clientX - lookX, ddy = t.clientY - lookY;
        if (rot) { const t2 = ddx; ddx = ddy; ddy = -t2; }
        inp.yaw   -= ddx * SENS;
        const p = inp.pitch - ddy * SENS;
        inp.pitch = p < PITCH_MIN ? PITCH_MIN : (p > PITCH_MAX ? PITCH_MAX : p);  // 无分配 clamp
        lookX = t.clientX; lookY = t.clientY;
      }
    }
  };
  const endTouch = (e) => {
    if (fromBtn(e)) return;
    const ts = e.changedTouches;
    for (let i = 0; i < ts.length; i++) {
      const t = ts[i];
      if (t.identifier === stickId) releaseStick();
      if (t.identifier === lookId) lookId = null;
    }
  };
  // [修复 R1] 触摸被系统手势 / 来电 / 通知打断时只发 touchcancel 不发 touchend：
  // 旧实现走同一个 endTouch，但按钮自己的 touchcancel 没监听 → 键永久按下。
  const onBlur = () => releaseAll();                  // [修复 R2 兜底] 失焦/隐藏时释放所有键码
  const onVisibility = () => { if (document.hidden) releaseAll(); };
  window.addEventListener('touchstart', onTouchStart, { passive: false });
  window.addEventListener('touchmove', onTouchMove, { passive: false });
  window.addEventListener('touchend', endTouch);
  window.addEventListener('touchcancel', endTouch);
  window.addEventListener('blur', onBlur);
  document.addEventListener('visibilitychange', onVisibility);
  // ---- 动作按钮（键码派发，justPressed 走 input 同一条路）----
  // 【必修2 · 16:23 批令】KeyT 昼夜走 synth 原生通道：main.js L1194 是原生 keydown 监听
  //   （不读 input 对象），注入 keys/justPressed 到不了——改派发 KeyboardEvent('keydown')
  //   （不带 repeat，满足 !e.repeat 实锤 L1194）。
  // 【必修3 · 16:23 批令】hold:false 只塞 justPressed 不碰 keys：touchend 也不删——杜绝键残留。
  // 【2026-10-05 剥玩法 · 终检补刀】飞掠(KeyE)/回城(KeyR) 按钮已剥——消费端 controller 分支
  //   已移除，键码注入型按钮不经函数符号、符号清零 grep 罩不住，死按钮不留。
  // 【标注4 · 同步】KeyS 双语义收敛为地面后退（空中俯冲已剥），键码同源不改。
  /* [a7t] 键面零文字，全部换成象形小标识。
     全部为内联 SVG 路径，无 <text>、无字符实体、无 emoji；
     viewBox 24×24，stroke 取 currentColor，按下态自动换色。
       跳   = 跃起小人 + 起跳弧线（「蹦跳」那枚）
       冲刺 = 双右尖箭 + 速度线
       后退 = 回退弧箭
       昼夜 = 太阳半圆 + 月牙
     aria-label 只给读屏用，屏幕上零可见文字。 */
  const ICON = {
    jump:
      '<svg viewBox="0 0 24 24" aria-hidden="true">' +
        '<circle class="fill" cx="12" cy="4.6" r="2.1"/>' +
        '<path d="M12 7.2v5.1M12 8.6l-3.6-2.1M12 8.6l3.6-2.1M12 12.3l-3.1 4.3M12 12.3l3.1 4.3"/>' +
        '<path d="M4.5 20.4c2.2-1.5 4.9-2.2 7.5-2.2s5.3.7 7.5 2.2" opacity=".65"/>' +
      '</svg>',
    sprint:
      '<svg viewBox="0 0 24 24" aria-hidden="true">' +
        '<path d="M3.2 7.5h6.1M3.2 12h8.4M3.2 16.5h5.2" opacity=".55"/>' +
        '<path d="M11.4 5.4 18.6 12l-7.2 6.6M17.2 5.4 24 12l-6.8 6.6" transform="translate(-3.2 0)"/>' +
      '</svg>',
    back:
      '<svg viewBox="0 0 24 24" aria-hidden="true">' +
        '<path d="M9.2 6.4 3.6 12l5.6 5.6"/>' +
        '<path d="M3.9 12h9.4a6.2 6.2 0 1 1 0 12.4" transform="translate(0 -6.2)"/>' +
        '<path d="M14.2 12h6.2" opacity=".55"/>' +
      '</svg>',
    daynight:
      '<svg viewBox="0 0 24 24" aria-hidden="true">' +
        '<circle cx="12" cy="12" r="7.4"/>' +
        '<path d="M12 4.6a7.4 7.4 0 0 1 0 14.8 5.6 5.6 0 0 0 0-14.8Z" class="fill" opacity=".9"/>' +
        '<path d="M12 1.6v1.8M12 20.6v1.8M1.6 12h1.8M20.6 12h1.8M4.6 4.6l1.3 1.3M18.1 18.1l1.3 1.3M19.4 4.6l-1.3 1.3M5.9 18.1l-1.3 1.3" opacity=".6"/>' +
      '</svg>',
  };
  /* [a7t] 布局回到常规手游拇指区：右下角主动作键最大最顺手，
     其余按使用频次向左上排开，横屏整体收一档；每枚键自带尺寸，
     键面零文字。安全区用 calc 叠在 right/bottom 上，刘海屏零遮挡。
     [2026-11-17a6] 历史：曾把 4 键排成一列，横屏会顶到屏幕上沿 → 已废弃。 */
  const LAYOUT = {
    portrait: [
      { icon: ICON.jump,     aria: '跳跃', key: 'Space',     r: 24, b: 28,  size: 64, hold: true  },
      { icon: ICON.sprint,   aria: '冲刺', key: 'ShiftLeft', r: 100, b: 104, size: 52, hold: true  },
      { icon: ICON.back,     aria: '后退', key: 'KeyS',      r: 24, b: 112, size: 48, hold: true  },
      { icon: ICON.daynight, aria: '昼夜', key: 'KeyT',      r: 96, b: 176, size: 44, hold: false, synth: true },
    ],
    landscape: [
      { icon: ICON.jump,     aria: '跳跃', key: 'Space',     r: 16, b: 16, size: 56, hold: true  },
      { icon: ICON.sprint,   aria: '冲刺', key: 'ShiftLeft', r: 82, b: 22, size: 46, hold: true  },
      { icon: ICON.back,     aria: '后退', key: 'KeyS',      r: 16, b: 84, size: 42, hold: true  },
      { icon: ICON.daynight, aria: '昼夜', key: 'KeyT',      r: 80, b: 88, size: 40, hold: false, synth: true },
    ],
  };
  const btnEls = [];
  for (const d of LAYOUT.portrait) {
    const b = document.createElement('div');
    b.className = 'tl-btn';
    b.innerHTML = d.icon;                       // 纯 SVG，零文字节点
    b.setAttribute('role', 'button');
    b.setAttribute('aria-label', d.aria);      // 仅读屏用，键面无字
    b.dataset.key = d.key;                     // 验收/调试按真实键码定位
    b.style.right = d.r + 'px'; b.style.bottom = d.b + 'px';
    btnEls.push({ el: b, def: d });
    let down = false;                          // [修复 R1] 记录按下态，让 cancel 可幂等回收
    const press = (on) => {
      if (on === down && !d.synth) return;     // 幂等：重复 touchstart/cancel 不重复派发
      down = on;
      if (d.synth) {  // 原生 keydown 通道（昼夜循环），无需 keyup：main.js 只读 keydown 单次
        if (on) {
          window.dispatchEvent(new KeyboardEvent('keydown', { code: d.key }));
          // [修复 R9] KeyboardEvent 同时被 input.js 的 keydown 监听收到，KeyT 不在改键表里
          // 会原样透传进 input.keys 并永久滞留（没有 keyup）。补一发 keyup 立即回收；
          // main.js 侧只认 keydown + !e.repeat，不受影响。
          window.dispatchEvent(new KeyboardEvent('keyup', { code: d.key }));
        }
        return;
      }
      const inp = getInput(); if (!inp) return;
      if (d.hold) {
        if (on) { inp.keys.add(d.key); inp.justPressed.add(d.key); b.classList.add('on'); }
        else    { inp.keys.delete(d.key); b.classList.remove('on'); }
      } else if (on) {
        inp.justPressed.add(d.key); b.classList.add('on');    // 单帧键：不碰 keys，无残留
      } else {
        b.classList.remove('on');
      }
    };
    b.addEventListener('touchstart', (e) => { e.preventDefault(); e.stopPropagation(); press(true); }, { passive: false });
    b.addEventListener('touchend',   (e) => { e.preventDefault(); press(false); }, { passive: false });
    // [修复 R1] 关键：只有 touchend 而没有 touchcancel，被系统打断的触摸会让键永远按住。
    b.addEventListener('touchcancel', (e) => { press(false); }, { passive: true });
    btnEls[btnEls.length - 1].press = press;
    root.appendChild(b);
  }
  /* 横竖屏布局切换：旋转态 __mcRotated 时视口是竖的但画面是横的，两种都要判。 */
  let layoutLand = null;
  function applyBtnLayout(force) {
    const land = !!window.__mcRotated || innerWidth > innerHeight * 1.15;
    if (!force && land === layoutLand) return;  // [优化 R10] 方向没变就不重写 4 个按钮的 6 个样式
    layoutLand = land;
    const defs = land ? LAYOUT.landscape : LAYOUT.portrait;
    btnEls.forEach(({ el }, i) => {
      const nd = defs[i];
      // safe-area 叠在坐标上：刘海/手势条屏零遮挡
      el.style.right  = `calc(${nd.r}px + env(safe-area-inset-right, 0px))`;
      el.style.bottom = `calc(${nd.b}px + env(safe-area-inset-bottom, 0px))`;
      el.style.width  = nd.size + 'px';
      el.style.height = nd.size + 'px';
      el.style.fontSize = '0';                 // 双保险：键面永不出现字符
      el.setAttribute('aria-label', nd.aria);
    });
  }
  applyBtnLayout(true);
  const onResize = () => applyBtnLayout(false);
  let orientTimer = 0;
  const onOrient = () => { clearTimeout(orientTimer); orientTimer = setTimeout(() => applyBtnLayout(false), 300); };
  addEventListener('resize', onResize);
  addEventListener('orientationchange', onOrient);
  // 【顺手5 · 16:23 批令】activeKeys 在 applyStickKeys 内被整体重建（new Set），
  // 直接返回引用会失真——改 getter，每次取实时值。
  // [2026-11-20 审查修复 F-46] 之前 __touchLayer 从未赋值，触屏开关/按钮大小/
  // 透明度设置全无消费端。这里暴露控制 API 供 game-shell applySettings 调用。
  window.__touchLayer = {
    // [修复 R4] 关闭时不但隐藏 UI，还要停掉 window 监听并释放已按下的键，
    // 否则「关掉触屏」后手指在屏幕上滑动依然在操控角色。
    setEnabled(on) {
      enabled = !!on;
      if (!enabled) releaseAll();
      root.style.display = enabled ? '' : 'none';
    },
    // 兼容 game-shell 的双参调用 setScale(size, opacity)
    setScale(s, o) {
      const k = Math.max(0.5, Math.min(2, +s || 1));
      root.querySelectorAll('.tl-btn').forEach(b => { b.style.transform = `scale(${k})`; b.style.transformOrigin = 'center'; });
      root.querySelectorAll('.tl-stick').forEach(b => { b.style.transform = `scale(${k})`; b.style.transformOrigin = 'center'; });
      if (o !== undefined) this.setOpacity(o);
    },
    setOpacity(o) { root.style.opacity = Math.max(0.1, Math.min(1, +o || 0.75)); },
    // [修复 R3] 卸载：把 window/document 上的监听、DOM、样式表全部回收（原先无任何解绑路径）。
    destroy() { destroy(); },
  };
  function destroy() {
    enabled = false;
    releaseAll();
    window.removeEventListener('touchstart', onTouchStart);
    window.removeEventListener('touchmove', onTouchMove);
    window.removeEventListener('touchend', endTouch);
    window.removeEventListener('touchcancel', endTouch);
    window.removeEventListener('blur', onBlur);
    document.removeEventListener('visibilitychange', onVisibility);
    removeEventListener('resize', onResize);
    removeEventListener('orientationchange', onOrient);
    clearTimeout(orientTimer);
    for (const { el, press } of btnEls) { try { press(false); } catch (_) { /* ignore */ } if (el.parentNode) el.parentNode.removeChild(el); }
    if (root.parentNode) root.parentNode.removeChild(root);
    if (css.parentNode) css.parentNode.removeChild(css);
    if (window.__touchLayer === api) window.__touchLayer = null;
    if (currentMount === handle) currentMount = null;
  }
  const api = window.__touchLayer;
  const handle = {
    root,
    get activeKeysRef() { return activeKeys; },
    get enabled() { return enabled; },
    setEnabled: (on) => api.setEnabled(on),
    destroy,
  };
  currentMount = handle;
  return handle;
}
// 等待 __input 注入 + 进入游戏（phase==='play'）才挂载。
// 关键：菜单阶段绝不能出现摇杆/按钮 —— 它们会盖住 ENTER GAME 按钮，
// 玩家一碰就变成「拖摇杆」，导致点不进去。
export function autoMount(maxWaitMs = 120000) {
  if (TL_OFF) return;                      // 总开关：关闭时不建任何 DOM/监听
  const t0 = Date.now();
  const inGame = () => {
    const ph = window.__phase;
    if (ph) return ph === 'play';
    // 没有 phase 探针时，退回「菜单已隐藏」的判断
    const menu = document.getElementById('menu');
    return !!menu && menu.classList.contains('gone');
  };
  let mounted = false;
  const tryMount = () => {
    if (mounted || !window.__input || !inGame()) return false;
    mounted = true;
    mountTouchLayer(() => window.__input);
    return true;
  };
  const timer = setInterval(() => {
    if (tryMount()) { clearInterval(timer); return; }
    if (Date.now() - t0 > maxWaitMs) clearInterval(timer);
  }, 100);
  // 事件驱动：进入游戏那一刻立刻挂载（卡顿时轮询可能迟迟不跑）
  addEventListener('mc:phase', () => { if (tryMount()) clearInterval(timer); });
}
// 自启动（index.html 仅 src 引用即生效；总开关关闭时上面已 return）
autoMount();
