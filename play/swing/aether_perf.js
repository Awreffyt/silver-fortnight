/* AetherPerf — 真机自适应与诊断核心。纯 JS ES module，不依赖 three。 */
const TIERS = Object.freeze([
  Object.freeze({ scale: 0.50, passCap: 0 }),
  Object.freeze({ scale: 0.65, passCap: 1 }),
  Object.freeze({ scale: 0.80, passCap: 2 }),
  Object.freeze({ scale: 1.00, passCap: Infinity }),
]);
const MOBILE_RE = /android|iphone|ipad|ipod|windows phone|mobile|silk/i;
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const numOr = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v : d);

/* [perf] 切后台/暂停产生的超大帧间隔不进样本窗口（原为就地魔法数 500）。 */
const SKIP_FRAME_MS = 500;

/* [perf] 主循环帧率天花板，与 main.js animate() 的口径保持一字不差：
     手机端（IS_MOBILE）硬顶 30fps；桌面端由 globalThis.__fpsCapLimit 决定，
     0 / 未设 = 不额外限帧（跟随 vsync）。这里只读同一个全局，不新增第二个真值来源。 */
const MOBILE_FPS_CAP = 30;
/* [2026-12-13 验收挂点] window.__renderQuality() 全局唯一读数口。
   始终读实时实例，不缓存构造期状态；AETHER_PERF 被关时降级为快照/硬件默认值。
   不依赖 main.js 接线（本模块由 main.js 静态 import，执行即挂载）。 */
if (typeof window !== 'undefined') {
  window.__renderQuality = function renderQuality() {
    const p = (typeof window.__aetherPerf !== 'undefined' && window.__aetherPerf)
      || (typeof globalThis !== 'undefined' && globalThis.__aetherPerf) || null;
    if (p && typeof p.renderQuality === 'function') return p.renderQuality();
    const cached = (typeof window !== 'undefined' && window.__renderQualityData) || null;
    if (cached) return cached;
    return { tier: -1, tierScale: null, dpr: (typeof devicePixelRatio !== 'undefined' ? devicePixelRatio : 1),
      maxDpr: null, fps: 0, bloom: false, novaTier: null, software: false,
      note: 'AetherPerf disabled (?aether=0) — raw renderer path, no post passes' };
  };
}
/** 纯函数：设备 DPR × 档位倍率，受上限夹取；无副作用、不触碰全局。 */
export function applyRenderScale(deviceDpr, renderScale, maxDpr) {
  const d0 = numOr(deviceDpr, 1);
  const dev = d0 > 0 ? d0 : 1;
  const c0 = numOr(maxDpr, dev);
  const cap = Math.max(0.5, c0 > 0 ? c0 : dev);
  const scale = clamp(numOr(renderScale, 1), 0.5, 1);
  return +clamp(Math.min(dev, cap) * scale, 0.5, cap).toFixed(4);
}
function readDevice() {
  const nav = (typeof navigator !== 'undefined' && navigator) || {};
  const ua = String(nav.userAgent || '');
  return {
    ua,
    deviceMemory: numOr(nav.deviceMemory, null),
    hardwareConcurrency: numOr(nav.hardwareConcurrency, null),
    mobile: MOBILE_RE.test(ua),
  };
}
// UA 只决定初始档；此后的升降完全由实测帧时驱动。
function initialTier(device) {
  if (device.mobile) return device.deviceMemory !== null && device.deviceMemory < 4 ? 1 : 2;
  return device.deviceMemory !== null && device.deviceMemory <= 2 ? 2 : 3;
}
export class AetherPerf {
  constructor(opts = {}) {
    const o = opts || {};
    this.renderer = o.renderer || null;
    this.composer = o.composer || null;
    const defDpr = numOr(typeof devicePixelRatio !== 'undefined' ? devicePixelRatio : 0, 2) || 2;
    this.maxDpr = Math.max(0.5, numOr(o.maxDpr, defDpr));
    this.deviceDpr = numOr(typeof devicePixelRatio !== 'undefined' ? devicePixelRatio : 0, 1) || 1;
    this.getPassCount = typeof o.getPassCount === 'function' ? o.getPassCount : null;
    this.targetFps = Math.max(1, numOr(o.targetFps, 60));
    this.sampleCount = Math.max(8, Math.floor(numOr(o.sampleCount, 60)));
    // [2026-12-13 手机兜底·死命令] 旧值 eval=1000 / cooldown=3000 / streak=2
    // 意味着掉帧后最长 4~5 秒才降一档 —— 用户早就把"卡成 PPT"的体验判死刑。
    // 新值：每 500ms 评估一次、单次超预算即降、降档冷却 1.2s；
    // 回升仍需 8 个连续富余窗口 + 3s 冷却，滞回不对称，杜绝来回抖。
    this.evalIntervalMs = Math.max(100, numOr(o.evalIntervalMs, 500));
    this.skipMs = Math.max(1, numOr(o.skipMs, SKIP_FRAME_MS));
    this.cooldownMs = Math.max(0, numOr(o.cooldownMs, 1200));
    this.downStreak = Math.max(1, Math.floor(numOr(o.downStreak, 1)));
    this.upStreak = Math.max(1, Math.floor(numOr(o.upStreak, 8)));
    this.downFactor = numOr(o.downFactor, 1.15);
    this.upFactor = numOr(o.upFactor, 0.70);
    this.onDprChange = typeof o.onDprChange === 'function' ? o.onDprChange : null;
    this.onTierChange = typeof o.onTierChange === 'function' ? o.onTierChange : null;
    this._now = typeof o.now === 'function'
      ? o.now
      : () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());
    this._device = readDevice();
    this._samples = new Float64Array(this.sampleCount);
    this._cursor = 0;
    this._count = 0;
    // [perf] 样本写入序号 + 排序缓存：p50/p95 在面板/评估/读数口里每 500ms 会被
    // 反复调用（原来每次都是 Array.from + sort，固定分配）。这里按序号复用排序结果。
    this._seq = 0;
    this._sorted = null;
    this._sortedSeq = -1;
    this._skipped = 0;
    this._t0 = this._now();
    this._lastEval = this._t0;
    this._panelAt = 0;
    this._downRun = 0;
    this._upRun = 0;
    this._cooldownUntil = 0;
    this.tierHistory = [];
    this.tier = -1;
    this.dpr = this.maxDpr;
    this._initPanel(o.panel !== false);
    this.setTier(initialTier(this._device), 'init-ua');
  }
  /** DPR 唯一入口：同步 renderer 与 composer，杜绝多处抢写。 */
  setDpr(v) {
    const dpr = clamp(numOr(v, this.maxDpr), 0.5, this.maxDpr);
    this.dpr = +dpr.toFixed(4);
    if (this.renderer && typeof this.renderer.setPixelRatio === 'function') {
      try { this.renderer.setPixelRatio(this.dpr); } catch (_) {}
    }
    // composer._pixelRatio 是构造快照，必须显式同步，否则 RT 与画布错配。
    if (this.composer && typeof this.composer.setPixelRatio === 'function') {
      try { this.composer.setPixelRatio(this.dpr); } catch (_) {}
    }
    if (this.onDprChange) { try { this.onDprChange(this.dpr); } catch (_) {} }
    return this.dpr;
  }
  /** 档位切换：同时改变 renderScale 与后处理 pass 数。 */
  setTier(index, reason) {
    const i = clamp(Math.floor(numOr(index, this.tier < 0 ? 0 : this.tier)), 0, TIERS.length - 1);
    if (i === this.tier) return false;
    const from = this.tier;
    this.tier = i;
    const t = TIERS[i];
    this.setDpr(applyRenderScale(this.deviceDpr, t.scale, this.maxDpr));
    this._applyPassCount(t.passCap);
    const now = this._now();
    this.tierHistory.push({
      t: Math.round(now - this._t0),
      from: from < 0 ? null : from,
      to: i,
      reason: reason || 'manual',
      p50Ms: this._round(this.p50()),
      dpr: this.dpr,
    });
    if (this.tierHistory.length > 200) this.tierHistory.shift();
    this._cooldownUntil = now + this.cooldownMs;
    this._downRun = 0;
    this._upRun = 0;
    // [2026-12-13 阴影分辨率兜底] 低档只降不升：把全局太阳的 shadow map 夹到
    // 512/768，避免手机在低档仍背 2048² 深度 RT 的带宽开销。高档不改，
    // 用户设置面板显式设过的值也不覆盖（只在"比预算大"时收紧）。
    this._clampShadowBudget(i);
    if (this.onTierChange) { try { this.onTierChange(i, t, reason || 'manual'); } catch (_) {} }
    this._publishRenderQuality();
    return true;
  }
  /** 低档收紧太阳阴影贴图分辨率（只降不升，纯旁路，失败静默）。 */
  _clampShadowBudget(index) {
    const light = (typeof globalThis !== 'undefined') ? globalThis.__mcSunLight : null;
    if (!light || !light.shadow || !light.castShadow) return;
    const cap = this._device.mobile ? (index <= 1 ? 512 : index === 2 ? 768 : 1024) : 2048;
    try {
      const sm = light.shadow.mapSize;
      if (sm && typeof sm.set === 'function' && (sm.x > cap || sm.y > cap)) {
        sm.set(cap, cap);
        if (light.shadow.map) { light.shadow.map.dispose(); light.shadow.map = null; }
        this.shadowMapCap = cap;
      }
    } catch (_) {}
  }
  /** 验收唯一读数口：当前档位 / DPR / renderScale / 实际 pass / NOVA 状态。 */
  _publishRenderQuality() {
    if (typeof window === 'undefined') return;
    const nova = (typeof window.__novaState === 'function') ? window.__novaState() : null;
    const perf = (typeof window.__mcPerf !== 'undefined' && window.__mcPerf) || {};
    const novaState = nova || {};
    const q = {
      tier: this.tier,
      tierScale: TIERS[this.tier].scale,
      passCap: TIERS[this.tier].passCap,
      dpr: this.dpr,
      maxDpr: this.maxDpr,
      deviceDpr: this.deviceDpr,
      deviceTier: perf.tier || null,
      fps: +this.fps().toFixed(1),
      frameP50Ms: this._round(this.p50()),
      frameP95Ms: this._round(this.p95()),
      passesActive: this._activePasses(),
      passesTotal: this._getPassCount(),
      bloom: TIERS[this.tier].passCap !== 0 && !!(novaState.bloom),
      novaTier: novaState.tier ?? null,
      novaTierName: novaState.tierName || null,
      novaFallback: !!novaState.fallback,
      software: !!novaState.software,
      renderWidth: novaState.rt ? novaState.rt.w : this._renderSize().w,
      renderHeight: novaState.rt ? novaState.rt.h : this._renderSize().h,
      shadowMapCap: this.shadowMapCap || null,
      targetFps: this.targetFps,
      effectiveTargetFps: this._effectiveTargetFps(),
      /* [perf] main.js 是安全模式接入（不交 renderer/composer，DPR 写入权归它的
         applyRenderScale 单点），所以 this.dpr 只是本模块的期望值。这里补一个
         真实画布 DPR 读数（window.__renderer.getPixelRatio()），否则验收口报的
         DPR 与实际渲染分辨率可能对不上，排查低端机画质问题会被误导。 */
      rendererDpr: (() => {
        try {
          const r = (typeof window !== 'undefined') ? (this.renderer || window.__renderer || null) : this.renderer;
          return (r && typeof r.getPixelRatio === 'function') ? +(+r.getPixelRatio()).toFixed(4) : null;
        } catch (_) { return null; }
      })(),
    };
    try { window.__renderQualityData = q; } catch (_) {}
    return q;
  }
  /** 每帧调用，传入帧间隔毫秒（不要用纯 JS 逻辑耗时）。 */
  tick(dtMs) {
    const dt = Number(dtMs);
    // 切后台/暂停产生的超大间隔不进窗口，避免污染中位数。
    if (!Number.isFinite(dt) || dt <= 0 || dt > this.skipMs) { this._skipped++; return this; }
    this._samples[this._cursor] = dt;
    this._cursor = (this._cursor + 1) % this.sampleCount;
    this._seq++;
    if (this._count < this.sampleCount) this._count++;
    const now = this._now();
    if (now - this._lastEval >= this.evalIntervalMs) {
      this._lastEval = now;
      this._evaluate();
    }
    this._updatePanel(now);
    return this;
  }
  /** 切后台恢复时调用：清空帧窗口并重置评估节奏。 */
  reset() {
    this._cursor = 0;
    this._count = 0;
    this._skipped = 0;
    this._seq++;
    this._sorted = null;
    this._sortedSeq = -1;
    this._downRun = 0;
    this._upRun = 0;
    this._lastEval = this._now();
    this._cooldownUntil = this._lastEval + this.cooldownMs;
  }
  percentile(p) {
    if (!this._count) return NaN;
    if (!this._sorted || this._sortedSeq !== this._seq || this._sorted.length !== this._count) {
      this._sorted = Array.from(this._samples.subarray(0, this._count)).sort((a, b) => a - b);
      this._sortedSeq = this._seq;
    }
    const s = this._sorted;
    return s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))];
  }
  p50() { return this.percentile(0.5); }
  p95() { return this.percentile(0.95); }
  fps() {
    if (!this._count) return 0;
    let sum = 0;
    for (let i = 0; i < this._count; i++) sum += this._samples[i];
    return sum > 0 ? 1000 * this._count / sum : 0;
  }
  /** 结构化诊断证据，可直接 JSON.stringify 导出。 */
  exportSnapshot() {
    const w = this._renderSize();
    const eff = this._effectiveTargetFps();
    const budget = 1000 / eff;
    return {
      schema: 'aether-perf/1',
      timestamp: new Date().toISOString(),
      uptimeMs: Math.round(this._now() - this._t0),
      metrics: {
        fps: +this.fps().toFixed(1),
        frameP50Ms: this._round(this.p50()),
        frameP95Ms: this._round(this.p95()),
        frameSamples: this._count,
        skippedFrames: this._skipped,
        dpr: this.dpr,
        renderWidth: w.w,
        renderHeight: w.h,
        drawCalls: this._drawCalls(),
        textures: this._textures(),
        passCountTotal: this._getPassCount(),
        passCountActive: this._activePasses(),
      },
      tier: {
        current: this.tier,
        renderScale: TIERS[this.tier].scale,
        history: this.tierHistory.slice(),
      },
      device: Object.assign({}, this._device),
      config: {
        targetFps: this.targetFps,
        effectiveTargetFps: eff,
        sampleCount: this.sampleCount,
        evalIntervalMs: this.evalIntervalMs,
        cooldownMs: this.cooldownMs,
        downStreak: this.downStreak,
        upStreak: this.upStreak,
        downMs: +(budget * this.downFactor).toFixed(2),
        upMs: +(budget * (eff < this.targetFps ? Math.max(this.upFactor, 1.05) : this.upFactor)).toFixed(2),
        maxDpr: this.maxDpr,
      },
    };
  }
  /** 用伪造帧时序列自检，返回 { pass, results }；不污染当前实例。 */
  selfTest() {
    const results = [];
    const check = (name, ok, detail) => results.push({ name, pass: !!ok, detail: String(detail) });
    function make(startTier) {
      let t = 1000;
      const ctl = { advance: ms => { t += ms; } };
      const renderer = {
        dpr: 0, setCalls: 0,
        setPixelRatio(v) { this.dpr = v; this.setCalls++; },
        getPixelRatio() { return this.dpr; },
        domElement: { width: 1280, height: 720 },
        info: { render: { calls: 0 }, memory: { textures: 0 } },
      };
      const composer = {
        dpr: 0, setCalls: 0,
        setPixelRatio(v) { this.dpr = v; this.setCalls++; },
        passes: [{ enabled: true }, { enabled: true }, { enabled: true }],
      };
      const inst = new AetherPerf({
        renderer, composer, getPassCount: () => 3, maxDpr: 2,
        panel: false, now: () => t,
      });
      inst.setTier(startTier, 'selftest-init');
      ctl.advance(5000);
      return { inst, ctl, renderer, composer };
    }
    {
      const { inst, ctl } = make(3);
      for (let i = 0; i < 200; i++) { inst.tick(45); ctl.advance(45); }
      check('high-frame-time-downshifts', inst.tier < 3, `tier=${inst.tier} p50=${inst.p50()}`);
    }
    {
      const { inst, ctl } = make(1);
      for (let i = 0; i < 700; i++) { inst.tick(10); ctl.advance(10); }
      check('low-frame-time-upshifts', inst.tier > 1, `tier=${inst.tier} p50=${inst.p50()}`);
    }
    {
      const { inst, ctl } = make(2);
      for (let i = 0; i < 400; i++) { const dt = i % 2 ? 18 : 15; inst.tick(dt); ctl.advance(dt); }
      check('hysteresis-jitter-stays', inst.tier === 2, `tier=${inst.tier} p50=${inst.p50()}`);
      inst.tick(120); ctl.advance(120);
      check('single-spike-stays', inst.tier === 2, `tier=${inst.tier} p50=${inst.p50()}`);
    }
    {
      const { inst, renderer, composer } = make(2);
      const r0 = renderer.setCalls, c0 = composer.setCalls;
      inst.setDpr(0.8);
      check('setDpr-syncs-renderer', renderer.setCalls > r0 && renderer.dpr === 0.8, `renderer.dpr=${renderer.dpr}`);
      check('setDpr-syncs-composer', composer.setCalls > c0 && composer.dpr === 0.8, `composer.dpr=${composer.dpr}`);
      inst.setTier(0, 'selftest-down');
      check('tier-change-keeps-dpr-synced', renderer.dpr === composer.dpr, `r=${renderer.dpr} c=${composer.dpr}`);
      check('tier0-disables-post-passes', composer.passes.slice(1).every(p => !p.enabled),
        JSON.stringify(composer.passes.map(p => p.enabled)));
    }
    const pass = results.every(r => r.pass);
    if (typeof console !== 'undefined' && console.log) {
      console.log(`[AetherPerf selfTest] ${pass ? 'PASS' : 'FAIL'} ${results.filter(r => r.pass).length}/${results.length}`,
        results.map(r => `${r.pass ? '[ok]' : '[NG]'} ${r.name}`).join(' | '));
    }
    return { pass, results };
  }
  /** 验收可直接调用：window.__renderQuality() —— 始终读实时状态，非构造期快照。 */
  renderQuality() { return this._publishRenderQuality(); }
  destroy() {
    if (this._panelEl && this._panelEl.parentNode) this._panelEl.parentNode.removeChild(this._panelEl);
    this._panelEl = null;
    this._panelOn = false;
  }
  _round(v) { return Number.isFinite(v) ? +v.toFixed(2) : null; }
  /**
   * 主循环「真实」帧率天花板：targetFps 是期望值，实际还受 main.js animate() 限帧。
   * 手机端硬顶 30fps，桌面端读 globalThis.__fpsCapLimit。读不到就退回 targetFps。
   * 背景：main.js 给手机 30 帧锁后，帧间隔恒 ≈33.3ms，而这里 budget=1000/60=16.7、
   * 降档线 = 19.2ms —— 每台手机每 500ms 都判「掉帧」，档位一路砸到 0（顺带把
   * 太阳 shadow map 夹到 512、tier 记录全废），且之后永远回不来。
   */
  _effectiveTargetFps() {
    let cap = 0;
    try {
      const g = (typeof globalThis !== 'undefined') ? globalThis : null;
      cap = g ? (parseInt(g.__fpsCapLimit, 10) || 0) : 0;
    } catch (_) { cap = 0; }
    if (this._device.mobile) cap = cap > 0 ? Math.min(MOBILE_FPS_CAP, cap) : MOBILE_FPS_CAP;
    if (!(cap > 0)) return this.targetFps;
    return Math.max(1, Math.min(this.targetFps, cap));
  }

  _evaluate() {
    const p50 = this.p50();
    if (!Number.isFinite(p50)) return;
    const now = this._now();
    if (now < this._cooldownUntil) return;
    const eff = this._effectiveTargetFps();
    const budget = 1000 / eff;
    const downMs = budget * this.downFactor;
    /* 回升线：限帧（主循环把帧率按住）时帧间隔天然贴着 budget，budget*upFactor
       （30 帧锁 → 23.3ms）永远达不到，等于「掉一档就再也回不去」。此时把回升线
       放宽到 budget*1.05（= 已达帧率天花板，视为有富余）；不限帧时口径不变，
       滞回判定与原来完全一致。 */
    const capped = eff < this.targetFps;
    const upMs = budget * (capped ? Math.max(this.upFactor, 1.05) : this.upFactor);
    if (p50 > downMs) { this._downRun++; this._upRun = 0; }
    else if (p50 < upMs) { this._upRun++; this._downRun = 0; }
    else { this._downRun = 0; this._upRun = 0; }
    if (this._downRun >= this.downStreak && this.tier > 0) this.setTier(this.tier - 1, 'frame-down');
    else if (this._upRun >= this.upStreak && this.tier < TIERS.length - 1) this.setTier(this.tier + 1, 'frame-up');
  }
  _applyPassCount(passCap) {
    const total = this._getPassCount();
    const want = passCap === Infinity ? total : Math.min(passCap, total);
    const passes = this.composer && Array.isArray(this.composer.passes) ? this.composer.passes : null;
    if (!passes) return want;
    for (let i = 0; i < passes.length; i++) {
      if (!passes[i] || typeof passes[i] !== 'object') continue;
      // 索引 0 通常是 RenderPass，保留它避免 composer 输出黑屏。
      passes[i].enabled = i === 0 ? true : i < want;
    }
    return want;
  }
  _getPassCount() {
    let n = 0;
    if (this.getPassCount) { try { n = numOr(this.getPassCount(), 0); } catch (_) {} }
    if (!n && this.composer && Array.isArray(this.composer.passes)) n = this.composer.passes.length;
    return Math.max(0, Math.floor(n));
  }
  _renderSize() {
    const el = this.renderer && this.renderer.domElement;
    if (el && el.width && el.height) return { w: el.width, h: el.height };
    const iw = numOr(typeof innerWidth !== 'undefined' ? innerWidth : 0, 0);
    const ih = numOr(typeof innerHeight !== 'undefined' ? innerHeight : 0, 0);
    return { w: Math.round(iw * this.dpr), h: Math.round(ih * this.dpr) };
  }
  _drawCalls() {
    try { return numOr(this.renderer?.info?.render?.calls, 0); } catch (_) { return 0; }
  }
  _textures() {
    try { return numOr(this.renderer?.info?.memory?.textures, 0); } catch (_) { return 0; }
  }
  _activePasses() {
    const p = this.composer && this.composer.passes;
    if (!Array.isArray(p)) return 0;
    let n = 0;
    for (let i = 0; i < p.length; i++) if (p[i] && p[i].enabled !== false) n++;
    return n;
  }
  _initPanel(enabled) {
    this._panelOn = false;
    this._panelEl = null;
    if (!enabled) return;
    const q = (typeof location !== 'undefined' && location.search) || '';
    if (/[?&]diag=0(?=&|$)/.test(q)) return;
    if (typeof document === 'undefined' || !document.createElement || !document.body) return;
    try {
      const el = document.createElement('div');
      el.id = 'aether-perf-diag';
      el.style.cssText = 'position:fixed;right:8px;top:8px;z-index:100000;max-width:360px;' +
        'padding:6px 9px;border-radius:6px;background:rgba(0,0,0,.74);color:#9fe6ff;' +
        'font:10px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;' +
        'pointer-events:none;white-space:pre;user-select:none';
      document.body.appendChild(el);
      this._panelEl = el;
      this._panelOn = true;
    } catch (_) { this._panelOn = false; }
  }
  _updatePanel(now) {
    if (!this._panelOn || !this._panelEl || now - this._panelAt < 500) return;
    this._panelAt = now;
    const d = this._device, w = this._renderSize();
    this._panelEl.textContent =
      `AETHER PERF  tier ${this.tier}/${TIERS.length - 1} · scale ${TIERS[this.tier].scale}×\n` +
      `FPS ${this.fps().toFixed(0)}  P50 ${this._round(this.p50())}ms  P95 ${this._round(this.p95())}ms\n` +
      `DPR ${this.dpr.toFixed(2)}  buffer ${w.w}×${w.h}  draw ${this._drawCalls()}  tex ${this._textures()}\n` +
      `passes ${this._activePasses()}/${this._getPassCount()}  samples ${this._count}  skipped ${this._skipped}\n` +
      `UA ${d.ua.slice(0, 58) || '—'}\n` +
      `deviceMemory ${d.deviceMemory === null ? '—' : d.deviceMemory}  cores ` +
      `${d.hardwareConcurrency === null ? '—' : d.hardwareConcurrency}  mobile ${d.mobile}`;
  }
}
