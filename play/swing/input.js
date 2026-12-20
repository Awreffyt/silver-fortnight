// input.js — keyboard + pointer-lock mouse state (from the web-slinger reference).

/** 设置面板里六个可改键动作 → 默认键码（下游代码只认默认键码，改键在入口处翻译） */
const DEFAULT_BINDS = {
  keyForward: 'KeyW',
  keyBack: 'KeyS',
  keyLeft: 'KeyA',
  keyRight: 'KeyD',
  keyJump: 'Space',
  keySprint: 'ShiftLeft',
};

/** 控制器把左右 Shift 都当冲刺，改键时这两个码必须一起屏蔽，否则会漏一个幽灵键 */
const ALIAS_BINDS = { keySprint: ['ShiftRight'] };

/** 这些 token 在 keydown 里要 preventDefault（空格滚屏 / WASD 被浏览器当滚动键） */
const PREVENT_DEFAULT = new Set(['Space', 'KeyW', 'KeyA', 'KeyS', 'KeyD']);

export class Input {
  constructor(domElement) {
    this.keys = new Set();
    this.yaw = Math.PI;
    this.pitch = -0.12;
    this.sensitivity = 0.0023;
    this.locked = false;
    this.rmb = false;
    this.justPressed = new Set();

    // [F-15] 物理键码 → 本次按下实际登记的 token。keyup 按它回收，
    // 所以中途换了映射表也不会留下幽灵按键。
    this._downMap = Object.create(null);

    // [修复] 设置面板改键后立即失效映射缓存，不用刷新页面。
    window.addEventListener('mc:settings-changed', () => {
      this._kb = undefined;
      this._kbBlocked = undefined;
      // 映射版本切换：已按下的键是用旧版本 token 登记的，继续持有只会互相对不上，
      // 直接整批释放（用户重新按下即可；开设置面板时本就没有移动操作）。
      this.keys.clear();
      this._downMap = Object.create(null);
    });

    window.addEventListener('keydown', (e) => {
      if (e.repeat) return;            // OS auto-repeat would spam jumps/webs
      // [2026-11-20 审查修复 F-15] keyForward/Back/Left/Right/Jump/Sprint 之前没有
      // 消费端（改绑定无效）。在入口把绑定的 code 映射回默认键码，下游零改动。
      // ⚠️ 不能写 e.code = ...：KeyboardEvent.code 是只读 getter，赋值会抛 TypeError。
      const code = this._mapBind(e.code);
      if (!code) {
        /* [审计修复] 被改走的默认键「整键作废」只应作废动作，不该作废默认行为：
           Jump 改到 KeyC 之后 Space 的 token 为 null，若在这里直接 return，
           空格就会去滚页面（WASD 同理）。这里补一次 preventDefault。 */
        if (PREVENT_DEFAULT.has(e.code)) e.preventDefault();
        return;
      }
      this._downMap[e.code] = code;
      this.keys.add(code);
      this.justPressed.add(code);
      if (PREVENT_DEFAULT.has(code)) e.preventDefault();
    });

    window.addEventListener('keyup', (e) => {
      // [F-15] 只回收 keydown 那一刻登记的 token，绝不按新版本映射表反推
      const t = this._downMap[e.code];
      if (t !== undefined) { this.keys.delete(t); delete this._downMap[e.code]; return; }
      const code = this._mapBind(e.code);
      if (code) this.keys.delete(code);
    });

    window.addEventListener('blur', () => {
      this.keys.clear();
      this._downMap = Object.create(null);
    });

    domElement.addEventListener('mousemove', (e) => {
      if (!this.locked) return;
      this.yaw -= e.movementX * this.sensitivity;
      this.pitch -= e.movementY * this.sensitivity;
      this.pitch = Math.max(-1.25, Math.min(1.35, this.pitch));
    });

    domElement.addEventListener('mousedown', (e) => {
      if (e.button === 2) { this.rmb = true; this.justPressed.add('RMB'); }
      if (e.button === 0) this.justPressed.add('LMB');
    });

    domElement.addEventListener('mouseup', (e) => { if (e.button === 2) this.rmb = false; });
    domElement.addEventListener('contextmenu', (e) => e.preventDefault());

    document.addEventListener('pointerlockchange', () => {
      this.locked = document.pointerLockElement !== null;
      if (!this.locked) {
        this.keys.clear();
        this._downMap = Object.create(null);
      }
    });
  }

  // [F-15 重写] 一次建表（结果缓存在 _kb / _kbBlocked，mc:settings-changed 失效）：
  //   ① 由设置推出 动作 → 当前绑定键；
  //   ② 反向得到 物理键码 → 动作 token（默认键码），下游零改动；
  //   ③ 顺手算出「被改走的默认键」黑名单——旧实现只做单值覆写 this._kb[o[k]] = def，
  //      既没屏蔽「改走后仍生效的旧键」，又会让两个动作绑同一物理键时互相覆盖。
  _resolveBinds() {
    let o = {};
    try { o = JSON.parse(localStorage.getItem('megacity.settings.v1') || '{}') || {}; } catch { o = {}; }

    const map = Object.create(null);      // 物理键码 → 下游 token
    const blocked = Object.create(null);  // 被改走的默认键码 → true（按下即作废）
    const used = new Set();               // 已被某个动作占用的物理键码
    const explicit = [];                  // 用户显式改过的动作（占坑优先级最高）
    const kept = [];                      // 仍用默认键的动作

    for (const act of Object.keys(DEFAULT_BINDS)) {
      const b = o[act];
      if (typeof b === 'string' && b && b !== DEFAULT_BINDS[act]) explicit.push([act, b]);
      else kept.push(act);
    }

    // ① 显式绑定先占坑：用户自己改的键不会被别人的默认键顶掉
    for (const [act, key] of explicit) {
      if (used.has(key)) continue;        // 两动作绑同一物理键：只认先到者，不再单值覆写
      used.add(key);
      map[key] = DEFAULT_BINDS[act];
    }

    // ② 默认键补位：默认键已被别人的显式绑定占用时，这个动作暂时无键可用
    //    （例：Jump 改到 KeyW → W 只跳不走，而不是像旧实现那样双触发）
    for (const act of kept) {
      const key = DEFAULT_BINDS[act];
      if (used.has(key)) continue;
      used.add(key);
      map[key] = DEFAULT_BINDS[act];
    }

    // ③ 黑名单：默认键码只要不在 used 里（被改走 / 被别人占用），按下时整键作废，
    //    否则「改了键但旧键照旧生效」。
    for (const act of Object.keys(DEFAULT_BINDS)) {
      const def = DEFAULT_BINDS[act];
      if (used.has(def)) continue;
      blocked[def] = true;
      const al = ALIAS_BINDS[act];
      if (al) for (const a of al) blocked[a] = true;
    }

    this._kb = map;
    this._kbBlocked = blocked;
    return map;
  }

  // [F-15] 物理键码 → 下游 token（默认键码）；返回 null 表示该键已被屏蔽（整键作废）。
  // keydown / keyup 共用这一个出口，避免两侧用不同版本的映射表。
  _mapBind(code) {
    if (this._kb === undefined || this._kbBlocked === undefined) this._resolveBinds();
    const m = this._kb[code];
    if (m) return m;
    if (this._kbBlocked[code]) return null;
    return code;                        // 未参与改键的键原样透传（ShiftRight 等）
  }

  down(code) { return this.keys.has(code); }

  pressed(code) { return this.justPressed.has(code); }

  endFrame() { this.justPressed.clear(); }

  // camera-relative movement vector from WASD, on the XZ plane
  moveVector(out) {
    let x = 0, z = 0;
    if (this.down('KeyW')) z += 1;
    if (this.down('KeyS')) z -= 1;
    if (this.down('KeyA')) x -= 1;
    if (this.down('KeyD')) x += 1;
    const len = Math.hypot(x, z);
    if (len > 0) { x /= len; z /= len; }
    const sin = Math.sin(this.yaw), cos = Math.cos(this.yaw);
    out.set(-sin * z + cos * x, 0, -cos * z - sin * x);
    return out;
  }
}
