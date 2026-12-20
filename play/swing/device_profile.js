// device_profile.js — 深度设备适配层（执行位原型 · A · 2026-10-04）
// 职责：设备能力探测→高/中/低分档→环境预置（iOS/安卓/微信）→运行时帧率监控动态降档
// 红线：零侵入镜像。独立 rAF 测帧（不动 main.js L1298 主循环）；桌面端不激活任何降档。
// [DPR 单点写入] 独立 rAF 已改为纯观测：DPR 统一由 main.js 的 applyRenderScale 写入，
//      本模块运行时不再 setPixelRatio，避免三方抢 DPR 与主循环互搏。
// 依据：汇总员规格升级令 16:05（①②③④）+ 验收锚点"静态分档+动态降档双保险"。
// 注意：镜像无 fastcap（勘误 16:07），MSAA 创建时定死不可关，低档由 DPR 兜底。
// [pp1] 引入自研五平台特化层（iOS / HarmonyOS / Android / Windows / macOS）做交叉校验，
//       只采信它「低档」的结论（保守：只降不升），不改变原五因子的既有口径。
import { getPlatformProfile } from './platform_profile.js?v=pp1';   // ?v= 与 main.js 同串 → 同一模块实例，只探测一次

// 平台特化层结果懒缓存：整个生命周期只探测一次（探测要开一个临时 WebGL context）。
let _ppCache;
function platformProfile() {
  if (_ppCache !== undefined) return _ppCache;
  try { _ppCache = getPlatformProfile(typeof globalThis !== 'undefined' ? globalThis : {}); }
  catch (e) { console.warn('[dp] platform_profile 探测失败（忽略）', e); _ppCache = null; }
  return _ppCache;
}
const PRESETS = {
  // [2026-11-16a5] iOS 由 1.25 提到 1.5：实机录屏显示画面整体发糊——手机屏幕是 3×
  // 像素，而画布被压到 1.25×，等于把渲染结果拉伸 2.4 倍显示。提到 1.5 与桌面同口径，
  // 真掉帧时仍有下面的动态降档兜底。
  ios:    { dprCap: 1.5,  bloom: true,  note: 'WKWebView 内存 300-500MB 上限，DPR 保守压低防白屏' },
  wechat: { dprCap: 1.25, bloom: true,  note: '安卓X5内核/苹果WKWebView，按iOS口径从严' },
  android:{ dprCap: 1.5,  bloom: true,  note: '高配安卓可维持源站 1.5' },
  desktop:{ dprCap: 1.5,  bloom: true,  note: '桌面零变化（源站原值）' },
};

/** 测帧窗口长度（帧数，≈2s@60fps）与判定阈值 */
const SAMPLE_WIN = 120;
const SAMPLE_MIN = 90;
const EVAL_INTERVAL_MS = 2000;
const SLOW_FRAME_MS = 1000 / 45;
/** 动态降档各级建议的渲染缩放系数（交给宿主 main.js 的 DPR 单点去执行） */
const DOWNGRADE_SCALE = [1, 0.75, 0.6];

function detectEnv() {
  const ua = navigator.userAgent;
  if (/MicroMessenger/i.test(ua)) return 'wechat';
  if (/iPhone|iPad|iPod/i.test(ua) || (/Macintosh/.test(ua) && 'ontouchend' in document)) return 'ios';
  if (/Android/i.test(ua)) return 'android';
  return 'desktop';
}

// GPU renderer 因子（汇总员 16:23 批令补齐，凑足五因子）：仅桌面/安卓探测；
// iOS/微信 WebGL 出于隐私不暴露真实型号（仅返回笼统 "Apple GPU"），记 0 且跳过探测。
function detectGpu(env) {
  if (env === 'ios' || env === 'wechat') return { score: 0, gpu: 'skipped(iOS/微信拿不到)' };
  try {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl') || c.getContext('experimental-webgl');
    if (!gl) return { score: 0, gpu: 'no-webgl' };
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    const gpu = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL))
                    : String(gl.getParameter(gl.RENDERER));
    gl.getExtension('WEBGL_lose_context')?.loseContext();  // 即刻释放，不占浏览器 context 名额
    let score = 0;
    const adreno = gpu.match(/Adreno[^0-9]*(\d{3})/i);
    /* [bug 修复] 旧正则 /Mali-G(\d{3})/i 只收 3 位型号，而 Mali 大量主流型号是 2 位
       （Mali-G68 / G76 / G77 / G57）→ match 返回 null → 分数恒为 0，与本函数注释里
       自己举的例（"Galaxy A54 (Mali-G68) 1.5+2+1+1"）都对不上。改成 2~3 位：
       G68 → '6' 系 → 1 分（中端）、G710 → '7' 系 → 2 分（旗舰），与注释口径一致。 */
    const mali   = gpu.match(/Mali-G(\d{2,3})/i);
    if (/Apple\s+M\d/i.test(gpu))               score = 2;  // Apple Silicon（桌面 Safari）
    else if (adreno && adreno[1][0] === '7')    score = 2;  // Adreno 7xx 旗舰（骁龙8系）
    else if (adreno && adreno[1][0] === '6')    score = 1;  // Adreno 6xx 高端
    else if (mali && mali[1][0] === '7')        score = 2;  // Mali G-7xx（Valhall/Immortalis 旗舰）
    else if (mali && mali[1][0] === '6')        score = 1;  // Mali G-6xx 中端
    return { score, gpu };
  } catch { return { score: 0, gpu: 'error' }; }
}

function detectTier(env) {
  // 评分制（五因子）：内存(0-3) + 核数(0-2) + 屏幕规模(0-1) + GPU renderer(0-2) → 高/中/低
  // 阈值随新分布微调：high≥6 / mid≥3.5（原三因子 high≥5 / mid≥3）。
  // 依据（典型机打样，deviceMemory 缺省按 4 计 = 1.5 分）：
  //   S24 Ultra (Adreno750)  1.5+2+1+2 = 6.5 → high（旧分布 4.5 误判 mid，GPU 因子修正）
  //   Galaxy A54 (Mali-G68)  1.5+2+1+1 = 5.5 → mid  ✓
  //   Redmi 9A  (Adreno505)  1.5+1+0+0 = 2.5 → low  ✓
  //   iPhone15 Pro（GPU 记0） 1.5+1+1+0 = 3.5 → mid（iOS 三档 dprCap 均 1.25，mid/high 无实差）
  let s = 0;
  const mem = navigator.deviceMemory || 4;          // iOS 不提供，按中档 4 起
  if (mem >= 8) s += 3; else if (mem >= 4) s += 1.5;
  const cores = navigator.hardwareConcurrency || 4;
  if (cores >= 8) s += 2; else if (cores >= 4) s += 1;
  const px = screen.width * screen.height * (window.devicePixelRatio > 1.5 ? 2 : 1);
  if (px > 2200 * 1080) s += 1;
  const g = detectGpu(env);
  detectTier.lastGpu = g.gpu;
  detectTier.lastGpuScore = g.score;
  /* [bug 修复·GPU 因子没入账] 上面四行算出了 g.score（0~2）却**从来没有加到总分 s 里** ——
     本函数注释写的「五因子：内存(0-3) + 核数(0-2) + 屏幕(0-1) + GPU(0-2)」以及它自己举的
     三个例子（S24 Ultra 1.5+2+1+2=6.5→high、Galaxy A54 1.5+2+1+1=5.5→mid、
     iPhone15 Pro 1.5+1+1+0=3.5→mid）全都包含 GPU 那一项，实际代码里 s 只有前四项。
     后果：Adreno 7xx / Apple M / Mali-G7xx 这类旗舰被算成 mid（例如 S24 Ultra 4.5 → mid），
     preset.dprCap 被压到 1.25（high 是 1.5）、bloom 判定口径一起偏保守。补上这一项。 */
  s += g.score;
  // [pp1] 平台特化层交叉校验（只降不升）：iOS 拿不到 deviceMemory、GPU 因子记 0，五因子对
  // 老 iPhone / 小屏机偏乐观；鸿蒙（ArkWeb）机型也常拿不到 deviceMemory（被当 4GB 中档）。
  // 这里只做一件事：platform_profile 判为 low 时把 tier 压到 low；其余一律按原五因子。
  const pp = platformProfile();
  if (pp && pp.deviceClass === 'low') {
    detectTier.lastPlatform = pp.os + '/' + pp.deviceClass;
    return 'low';
  }
  detectTier.lastPlatform = pp ? (pp.os + '/' + pp.deviceClass) : 'unknown';
  return s >= 6 ? 'high' : s >= 3.5 ? 'mid' : 'low';
}

export class DeviceProfile {
  constructor() {
    this.env = detectEnv();
    this.tier = detectTier(this.env);              // 五因子（含 GPU renderer，16:23 批令）
    this.gpu = detectTier.lastGpu;                 // GPU 字符串留档（自检/报表用）
    // [pp1] 平台特化层留档（os / 低中高档），只读、供自检与报表对照，不参与本模块任何写入
    const pp = platformProfile();
    this.platformOs = pp ? pp.os : null;
    this.platformClass = pp ? pp.deviceClass : null;
    this.preset = { ...PRESETS[this.env] };
    /* [pp1-wiring] PRESETS 参考平台 tuning（只收紧、不抬高；平台未识别则完全不动）：
       · dprCap     取 min(PRESETS 值, tuning.dprCap)  —— iOS 1.5 → 1.15 这类收紧
       · bloom      只从 true 收紧到 false（tuning.prefersBloom === false）
       注意本模块的 preset 只作为建议值留档（DPR 写入权仍在 main.js applyRenderScale）。 */
    if (pp && pp.tuning && pp.os && pp.os !== 'unknown') {
      const t = pp.tuning;
      if (Number.isFinite(t.dprCap) && t.dprCap > 0) this.preset.dprCap = Math.min(this.preset.dprCap, t.dprCap);
      if (t.prefersBloom === false && this.preset.bloom === true) this.preset.bloom = false;
    }
    // 低档机全平台压 DPR；高档不压
    if (this.tier === 'low')  this.preset.dprCap = Math.min(this.preset.dprCap, 1.0), this.preset.bloom = false;
    if (this.tier === 'mid')  this.preset.dprCap = Math.min(this.preset.dprCap, 1.25);
    this.appliedLevel = 0;         // 已降级级数 0..2
    // [性能] 帧时间窗改成环形缓冲（Float32Array）：原来 push + shift() 每帧搬动最多 120 个元素，
    // 稳态下是 O(n) 每帧；环形缓冲 O(1)，且不再产生数组扩容/回收。
    this._samples = new Float32Array(SAMPLE_WIN);
    this._sampleCount = 0;         // 有效样本数（最多 SAMPLE_WIN）
    this._sampleIdx = 0;           // 下一个写入位置
    this._sampleSum = 0;           // 窗口内样本和（O(1) 求均值，替代每次 reduce）
    this._onDowngrade = null;      // 宿主回调：(level, suggestedScale) => void
  }

  // 应用静态分档（启动时一次）：只记录口径，默认不写 renderer。
  // [DPR 单点写入] 文件头已声明 DPR 写入权归 main.js 的 applyRenderScale 单点；
  // 旧实现这里仍调 renderer.setPixelRatio(dpr)，与主循环互搏（掉帧时两边反复覆盖）。
  // 现在只记录建议值；确实需要本模块落笔时由调用方显式传 { writeDpr: true }。
  apply(renderer, opts = {}) {
    const dpr = Math.min(window.devicePixelRatio || 1, this.preset.dprCap);
    this.currentDpr = dpr;
    if (opts.writeDpr === true && renderer && typeof renderer.setPixelRatio === 'function') {
      renderer.setPixelRatio(dpr);
    }
    return this;                   // bloom 开关由宿主在拿到 bloomPass 后调 this.applyBloom(pass)
  }

  applyBloom(bloomPass) { this._bloomPass = bloomPass; bloomPass.enabled = this.preset.bloom; }

  // iOS WebGL 白屏自愈
  // [2026-11-17a2] 删掉旧实现的 `location.reload()`：main.js 已经在
  // webglcontextrestored 里做了「重新挂缩略图 + 按距离逐张恢复原图」的原地重建。
  // 在那里再 reload 一遍，等于把整个页面重新加载一次（TCP/解析/建场全部重来），
  // 内存峰值又冲上去 → 再丢 context → 再 reload……在 iPhone 上就是
  // Safari「重复出现问题」的直接成因。这里只拦截默认行为，重建交给 main.js。
  bindContextGuard(canvas) {
    canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); }, false);
    canvas.addEventListener('webglcontextrestored', () => {
      console.warn('[dp] context restored — 交由 main.js 原地重建');
    }, false);
  }

  // 独立 rAF 测帧（与主循环同拍，不注入 main.js）
  // [DPR 单点写入] 只做观测：DPR 由 main.js 的 applyRenderScale 统一控制，此处若再写
  // setPixelRatio 会与主循环互搏（掉帧时两边反复覆盖）。renderer 仅保留签名兼容调用方。
  // onDowngrade(level, scale)：宿主可注册回调，降档建议由它落到 DPR 单点。
  startMonitor(renderer, onDowngrade) {
    this._onDowngrade = typeof onDowngrade === 'function' ? onDowngrade : null;
    const loop = () => {
      const now = performance.now();
      if (this._last) {
        const dtMs = now - this._last;
        // 环形写入：满窗时先扣掉被覆盖的旧样本
        if (this._sampleCount === SAMPLE_WIN) this._sampleSum -= this._samples[this._sampleIdx];
        else this._sampleCount++;
        this._samples[this._sampleIdx] = dtMs;
        this._sampleSum += dtMs;
        this._sampleIdx = (this._sampleIdx + 1) % SAMPLE_WIN;
        this._maybeDowngrade();
      }
      this._last = now;
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  _maybeDowngrade() {
    if (this.appliedLevel >= 2 || this._sampleCount < SAMPLE_MIN) return;   // 最多记2级、样本够再判
    // [2026-11-20 审查修复 F-36] 之前 _streak 每帧递增，「两个窗口」实际是两帧 → 连续两帧就降档。
    // 改为每 2 秒评估一次窗口，两个相隔 ≥2s 的窗口都卡才降。
    const now = performance.now();
    if (now - (this._lastWin || 0) < EVAL_INTERVAL_MS) return;
    this._lastWin = now;
    const avg = this._sampleSum / this._sampleCount;
    if (avg < SLOW_FRAME_MS) return;                                   // >45fps 无需动作
    // 连续两个窗口都卡才降，防偶发抖动
    this._streak = (this._streak || 0) + 1;
    if (this._streak < 2) { this._resetSamples(); return; }
    this._streak = 0;
    // [DPR 单点写入] 不自己 setPixelRatio 也不关 bloom：动态降档统一交给 main.js 自适应。
    // [让 appliedLevel 真起作用] 每降一级把 (level, 建议缩放) 交给宿主回调，
    // 由 main.js 的 DPR 单点执行；没注册回调时只留日志，绝不自己写 renderer。
    if (this.appliedLevel < 2) {
      this.appliedLevel++;
      const scale = DOWNGRADE_SCALE[this.appliedLevel] || 0.6;
      if (this._onDowngrade) {
        try { this._onDowngrade(this.appliedLevel, scale); }
        catch (e) { console.warn('[dp] onDowngrade 回调抛错', e); }
      }
      console.warn(`[dp] 观测到持续低帧(${avg.toFixed(1)}ms/帧) → 建议渲染缩放 ${scale}×（降档 L${this.appliedLevel}）`);
    }
    this._resetSamples();
  }

  _resetSamples() {
    this._sampleCount = 0;
    this._sampleIdx = 0;
    this._sampleSum = 0;
  }
}

// 自检入口（仅 node 环境生效；浏览器无 process，先 typeof 防炸）
if (typeof process !== 'undefined' && import.meta.url === `file://${process.argv[1]}`) {
  const dp = new DeviceProfile();
  console.log(JSON.stringify({ env: dp.env, tier: dp.tier, gpu: dp.gpu, preset: dp.preset }, null, 2));
}

// 总开关（红线「一键还原原版」）：URL 加 ?dp0 或 localStorage['dp_off']='1' → 本文件零动作。
// [DPR 单点写入] 改为实时函数：index.html 默认写入 dp_off=1，autoWire 保持关闭；运行中若
// 用户在设置里关掉「设备自动降档」，也能即时停掉独立监控，不残留任何渲染写入。
function isDpOff() {
  return new URLSearchParams(location.search).has('dp0')
      || localStorage.getItem('dp_off') === '1';
}

// 自动挂接（暴露点口径已预批：__renderer / __bloomPass，同 __input 款，__ 前缀不进业务逻辑）
// 出现即按序执行：静态分档 → bloom 开关 → contextlost 自愈 → 帧率监控动态降档
export function autoWire(maxWaitMs = 60000) {
  if (isDpOff()) return;                              // [DPR 单点写入] 默认关闭（dp_off=1）
  const t0 = Date.now();
  const timer = setInterval(() => {
    if (isDpOff()) { clearInterval(timer); return; }  // 运行中关闭即时生效，不留残余监控
    const r = window.__renderer;
    if (r) {
      clearInterval(timer);
      const dp = new DeviceProfile();
      if (dp.env !== 'desktop') {
        dp.apply(r);                                  // 桌面跳过：DPR/Bloom 保持源站原值原态
        dp.bindContextGuard(r.domElement);
        if (window.__bloomPass) dp.applyBloom(window.__bloomPass);
        // 桌面不启降档监控=零行为差异。降档建议回传给宿主的 DPR 单点（若它暴露了该函数）。
        dp.startMonitor(r, (level, scale) => {
          const host = window.__mcApplyRenderScale;
          if (typeof host === 'function') host(scale, level);
        });
      }
    } else if (Date.now() - t0 > maxWaitMs) clearInterval(timer);
  }, 250);
}

// 自启动（index.html 仅 src 引用即生效；总开关关闭时上面已 return）
autoWire();
