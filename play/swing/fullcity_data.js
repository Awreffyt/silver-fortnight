// fullcity_data.js — Aether 全城建筑数据宿主（主线程侧，数据层；不改渲染层）
//
// 设计契约（与渲染解耦）：
//   数据层：loadAll() 后台静默把 525 个 chunk 文件 / 863,196 栋唯一建筑全量驻留内存。
//   渲染层：仍走既有 nova_chunk_policy LOD 流送；本类一栋楼都不画，只提供 query。
//   首屏：老路径先显示 500 栋，本类在 Worker + requestIdleCallback 里填满，不抢占首帧。
//
// 内存布局（SoA，定长 stride，无对象数组）：
//   positions Float32Array(cap*2)        cx,cz        —— 建筑 bbox 中心（米）
//   heights   Float32Array(cap)          heightM
//   outline   Float32Array(cap*pts*2)    x,z 交替      —— 等距简化轮廓，定长 stride
//   counts    Uint8Array(cap)            实际轮廓点数（<= pts）
//   hashes    Uint32Array(cap)           sourceId 的 FNV-1a 指纹（不存字符串）
//   gridHeads Int32Array(cells) + gridNext Int32Array(cap)  —— 200m 空间哈希，query O(邻域)
//
// 典型用法（技术总监接线）：
//   import { FullCityData } from './fullcity_data.js';
//   const fc = new FullCityData(manifest);        // window.__fullCity 自动暴露
//   fc.loadAll().then(s => console.log(s.totalLoaded, s.chunksLoaded, s.memoryMB));
//   const idx = fc.query(12250, 18500, 500);      // Brickell 500m 内建筑索引
//   const b   = fc.getBuilding(idx[0]);           // { cx, cz, heightM, outline }
'use strict';
// [pp1-wiring] 平台特化层（五端参数）：只读它的 tuning.fullcityBudget，用于与本地
// 环境判定「取更严」。platform_profile.js 无外部依赖、无副作用（探测失败返回兜底）。
import { getPlatformProfile } from './platform_profile.js';
const now = () => (typeof performance !== 'undefined' && performance.now)
  ? () => performance.now()
  : () => Date.now();
const clock = now();
const MB = 1024 * 1024;
/** @brief 取整数配置， clamp 到 [lo,hi]。 */
function intOpt(v, def, lo, hi) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.floor(n))) : def;
}
/** @brief 环境探测：只用浏览器公开的粗粒度信号（未知按中端处理，绝不猜错就崩）。 */
function deviceInfo() {
  const nav = (typeof navigator !== 'undefined') ? navigator : null;
  const dm = (nav && nav.deviceMemory) ? Number(nav.deviceMemory) : 0;                 // GB，Chrome/Android 才有
  const cores = (nav && nav.hardwareConcurrency) ? Number(nav.hardwareConcurrency) : 0;
  const saveData = !!(nav && nav.connection && nav.connection.saveData);
  const touch = (typeof window !== 'undefined') && (('ontouchstart' in window) || !!(nav && nav.maxTouchPoints > 0));
  return { dm, cores, saveData, touch };
}
/* ---------- [pp1-wiring] 平台特化预算（可选输入） -------------------------------
   fullcityBudget（off / reduced / full）来自 platform_profile 的平台 tuning。
   取用顺序：main.js 已算好的 window.__platformProfile / __mcPerf.platformTuning
   （避免二次探测 WebGL）→ 都没有时才轻量探一次（probeWebGL:false，不建 GL 上下文）。
   平台未识别（unknown）或探测失败一律返回 null → resolveBudget 完全走原有环境判定，
   Node/单测/隐私 UA 的行为逐位不变。 */
let _platFallback;
function platformBudgetInfo() {
  try {
    const g = (typeof globalThis !== 'undefined') ? globalThis : null;
    if (!g) return null;
    const p = g.__platformProfile;
    if (p && p.tuning) return { os: p.os, tuning: p.tuning };
    const perf = g.__mcPerf;
    if (perf && perf.platformTuning) return { os: perf.platform, tuning: perf.platformTuning };
    if (_platFallback !== undefined) return _platFallback;
    const prof = getPlatformProfile(g, { probeWebGL: false });
    _platFallback = (prof && prof.tuning) ? { os: prof.os, tuning: prof.tuning } : null;
    return _platFallback;
  } catch (_) { return null; }
}
const FC_RANK = { off: 0, reduced: 1, full: 2 };
/**
 * @brief 平台 fullcityBudget 与环境判定「取更严」（off < reduced < full）。
 *        只收紧、不抬高；显式开关（?fullcity=0/1、opts.enabled）的早退分支不经这里，
 *        所以既有强制开关语义完全保留。
 * @param {object} host 环境判定结果 {mode, outlinePoints, concurrency, delayMs, reason}
 * @return {object} 可能被收紧后的结果（reason 追加 '+platform(<os>)' 便于排查）
 */
function platformClampBudget(host, explicitPts, wantPts) {
  const info = platformBudgetInfo();
  if (!info || !info.os || info.os === 'unknown') return host;
  const t = info.tuning || {};
  const want = t.fullcityBudget;
  if (!(typeof want === 'string') || !(want in FC_RANK)) return host;
  if (FC_RANK[want] >= FC_RANK[host.mode]) return host;          // 平台不比宿主更严 → 原样
  const tag = host.reason + '+platform(' + info.os + ')';
  if (want === 'off') {
    return { mode: 'off', outlinePoints: host.outlinePoints, concurrency: host.concurrency,
             delayMs: 0, reason: tag };
  }
  // want === 'reduced'
  const pts = intOpt(t.fullcityOutlinePoints, 4, 2, 16);
  const delay = Number.isFinite(Number(t.fullcityDelayMs)) ? Math.max(0, Number(t.fullcityDelayMs)) : 2500;
  return {
    mode: 'reduced',
    outlinePoints: explicitPts ? wantPts : Math.min(wantPts, pts),
    concurrency: Math.min(host.concurrency, 3),
    delayMs: delay,
    reason: tag,
  };
}
/**
 * @brief 全量驻留预算（低端机保护）。类与所有公开方法签名一律不变，
 *        低端机只是「默认不驻留」，或「降精度 + 延后启动」。
 *        off      = 不建 Worker、不分配 ~71MB，loadAll() 立刻以 skipped 交卷；
 *        reduced  = 轮廓点数 8→4（占 71MB 里 55MB 的那个数组直接砍半）、并发 6→3、延后启动；
 *        full     = 原样全量。
 * @param {object} opts 构造参数（读 enabled / outlinePoints）
 * @return {{mode:string, outlinePoints:number, concurrency:number, delayMs:number, reason:string}}
 */
function resolveBudget(opts) {
  const env = deviceInfo();
  const explicitPts = (opts.outlinePoints !== undefined && Number.isFinite(Number(opts.outlinePoints)));
  const wantPts = intOpt(opts.outlinePoints, 8, 2, 16);
  let force = 0;                       // 0 未指定 / 1 强制开 / -1 强制关
  try {
    const q = (typeof location !== 'undefined' && location.search) ? location.search : '';
    if (/[?&]fullcity=0(?:[&#]|$)/.test(q)) force = -1;
    else if (/[?&]fullcity=1(?:[&#]|$)/.test(q)) force = 1;
  } catch (_) { /* location 不可用：按默认策略 */ }
  if (opts.enabled === false) force = -1;
  else if (opts.enabled === true) force = 1;

  // 低端：内存 ≤2GB / 核心 ≤2 / 省流量模式 → 直接放弃全量驻留（首屏流送的 500 栋照常显示）
  const low = (env.dm > 0 && env.dm <= 2) || (env.cores > 0 && env.cores <= 2) || env.saveData;
  // 受限：内存 ≤4GB，或触屏但拿不到 deviceMemory（iOS Safari 正是最容易被系统 OOM 杀的那个）
  const mid = !low && ((env.dm > 0 && env.dm <= 4) || (env.touch && env.dm === 0));

  if (force < 0) return { mode: 'off', outlinePoints: wantPts, concurrency: 6, delayMs: 0, reason: 'explicit-off' };
  if (force > 0) return { mode: 'full', outlinePoints: wantPts, concurrency: 6, delayMs: 0, reason: 'explicit-on' };
  /* [pp1-wiring] 下面三段是「环境判定」，最后统一过一遍平台 fullcityBudget 取更严。
     显式开关在上面已经早退，不会被平台值覆盖（?fullcity=0/1 语义不变）。 */
  if (low) {
    return platformClampBudget({ mode: 'off', outlinePoints: wantPts, concurrency: 6, delayMs: 0,
             reason: 'low-end(' + (env.dm || '?') + 'GB/' + (env.cores || '?') + 'c' + (env.saveData ? '/saveData' : '') + ')' },
             explicitPts, wantPts);
  }
  if (mid) {
    return platformClampBudget({ mode: 'reduced',
             outlinePoints: explicitPts ? wantPts : Math.min(wantPts, 4),
             concurrency: 3, delayMs: 2500,
             reason: 'constrained(' + (env.dm || '?') + 'GB' + (env.touch ? '/touch' : '') + ')' },
             explicitPts, wantPts);
  }
  return platformClampBudget({ mode: 'full', outlinePoints: wantPts, concurrency: 6, delayMs: 0, reason: 'default' },
           explicitPts, wantPts);
}
/**
 * @brief 全城建筑数据宿主。所有公开方法均可在主线程调用。
 * @thread_safe 内部状态仅主线程可写；Worker 只通过消息投递紧凑段。
 */
class FullCityData {
  /**
   * @param {object|string} manifest urban_manifest.json 对象，或其 URL（会自动 fetch）
   * @param {object} options {baseUrl,dataBaseUrl,workerUrl,outlinePoints,concurrency,maxFiles,autoGlobal,onProgress}
   */
  constructor(manifest, options = {}) {
    const opts = options || {};
    const pageBase = opts.baseUrl ||
      ((typeof document !== 'undefined' && document.baseURI) ? document.baseURI :
       (typeof location !== 'undefined' ? location.href : './'));
    this.m_pageBase = pageBase;
    // [修复] base 非法（非浏览器环境 / 非绝对 baseURI）时 new URL 会抛异常，把整个构造函数炸掉。
    // 这里统一走 joinUrl，解析失败就退回相对路径字符串，保证构造函数本身永不抛。
    const joinUrl = (rel, base) => { try { return new URL(rel, base).href; } catch (_) { return rel; } };
    this.m_dataBase = opts.dataBaseUrl || joinUrl('./data/', pageBase);
    this.m_workerUrl = opts.workerUrl || joinUrl('./worker/fullcity_worker.js', pageBase);
    this.m_budget = resolveBudget(opts);           // [低端机保护] 见 resolveBudget
    this.m_skipped = this.m_budget.mode === 'off';
    this.m_maxPts = this.m_budget.outlinePoints;
    this.m_concurrency = intOpt(opts.concurrency, this.m_budget.concurrency, 1, 16);
    this.m_maxFiles = intOpt(opts.maxFiles, 0, 0, 100000); // 0 = 全部 525 个文件
    this.m_onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
    this.m_manifest = (typeof manifest === 'string') ? null : manifest;
    this.m_manifestUrl = (typeof manifest === 'string') ? manifest : joinUrl('urban_manifest.json', this.m_dataBase);
    this.m_capacity = 0;
    this.m_count = 0;
    this.m_positions = null;
    this.m_heights = null;
    this.m_outline = null;
    this.m_counts = null;
    this.m_hashes = null;
    this.m_cell = 200;
    this.m_gridW = 0; this.m_gridH = 0;
    this.m_gridMinX = 0; this.m_gridMinZ = 0;
    this.m_gridHeads = null; this.m_gridNext = null;
    this.m_worker = null;
    this.m_queue = [];
    this.m_queueHead = 0;
    this.m_scheduled = false;
    this.m_done = false;
    this.m_aborted = false;
    this.m_errors = [];
    this.m_workerMs = 0;
    this.m_mergeMs = 0;
    this.m_startMs = 0;
    this.m_elapsedMs = 0;
    this.m_filesTotal = 0;
    this.m_filesLoaded = 0;
    this.m_loadPromise = null;
    this.m_resolve = null;
    this.m_reject = null;
    this.m_selfTest = null;
    if (opts.autoGlobal !== false && typeof window !== 'undefined') window.__fullCity = this;
  }
  /** @brief 预分配紧凑数组与空间网格；capacity 来自 manifest 声明，实测唯一数恰好相等。 */
  _alloc() {
    const m = this.m_manifest;
    const declared = (m && (m.buildingCount || m.totalRecords)) || 863196;
    // 余量防御，正常不会触发扩容；上限 1,200,000 防止 manifest 写坏（如 1e9）时
    // 一次性 Float32Array 分配直接把页面 OOM 掉（真实数据 863,196 栋，留足余量）。
    this.m_capacity = Math.min(1200000, Math.max(1024, Math.floor(declared) + 8192));
    const cap = this.m_capacity, pts = this.m_maxPts;
    this.m_positions = new Float32Array(cap * 2);
    this.m_heights   = new Float32Array(cap);
    this.m_outline   = new Float32Array(cap * pts * 2);
    this.m_counts    = new Uint8Array(cap);
    this.m_hashes    = new Uint32Array(cap);
    this.m_gridNext  = new Int32Array(cap);
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    if (m && Array.isArray(m.chunks)) {
      for (let i = 0; i < m.chunks.length; i++) {
        const c = m.chunks[i];
        if (!Number.isFinite(c.cx) || !Number.isFinite(c.cz)) continue;
        if (c.cx < minX) minX = c.cx; if (c.cx > maxX) maxX = c.cx;
        if (c.cz < minZ) minZ = c.cz; if (c.cz > maxZ) maxZ = c.cz;
      }
    }
    if (!Number.isFinite(minX)) { minX = -60000; maxX = 20000; minZ = -5000; maxZ = 79000; }
    this.m_gridMinX = minX - this.m_cell;
    this.m_gridMinZ = minZ - this.m_cell;
    this.m_gridW = Math.max(1, Math.ceil((maxX - minX) / this.m_cell) + 3);
    this.m_gridH = Math.max(1, Math.ceil((maxZ - minZ) / this.m_cell) + 3);
    this.m_gridHeads = new Int32Array(this.m_gridW * this.m_gridH).fill(-1);
  }
  /** @brief 容量不足时翻倍扩容（仅防御路径，正常数据不会走到）。 */
  _grow(need) {
    let cap = this.m_capacity;
    while (cap < need) cap *= 2;
    const pts = this.m_maxPts;
    const grow = (src, stride) => { const a = new src.constructor(cap * stride); a.set(src); return a; };
    this.m_positions = grow(this.m_positions, 2);
    this.m_heights = grow(this.m_heights, 1);
    this.m_outline = grow(this.m_outline, pts * 2);
    this.m_counts = grow(this.m_counts, 1);
    this.m_hashes = grow(this.m_hashes, 1);
    this.m_gridNext = grow(this.m_gridNext, 1);
    this.m_capacity = cap;
  }
  /** @brief 把建筑索引挂到 200m 网格链表头；坐标超界则 clamp，不影响 query 正确性。 */
  _gridInsert(idx) {
    const cx = this.m_positions[idx * 2], cz = this.m_positions[idx * 2 + 1];
    let gx = Math.floor((cx - this.m_gridMinX) / this.m_cell);
    let gz = Math.floor((cz - this.m_gridMinZ) / this.m_cell);
    gx = gx < 0 ? 0 : (gx >= this.m_gridW ? this.m_gridW - 1 : gx);
    gz = gz < 0 ? 0 : (gz >= this.m_gridH ? this.m_gridH - 1 : gz);
    const ci = gz * this.m_gridW + gx;
    this.m_gridNext[idx] = this.m_gridHeads[ci];
    this.m_gridHeads[ci] = idx;
  }
  /** @brief 主线程合并一个 Worker 段；只做 TypedArray.set，不做 JSON.parse。 */
  _append(seg) {
    const n = seg.count | 0;
    if (n <= 0) return;
    const base = this.m_count;
    if (base + n > this.m_capacity) this._grow(base + n);
    const pts = this.m_maxPts;
    this.m_positions.set(seg.positions, base * 2);
    this.m_heights.set(seg.heights, base);
    this.m_outline.set(seg.outline, base * pts * 2);
    this.m_counts.set(seg.counts, base);
    this.m_hashes.set(seg.hashes, base);
    for (let k = 0; k < n; k++) this._gridInsert(base + k);
    this.m_count = base + n;
    // 文件计数在 _onWorkerMessage 收到 fileData 时完成；此处不再递增，
    // 否则 count=0 的文件（建筑全与别处重复）会被漏计。
  }
  /**
   * @brief 用 requestIdleCallback 把合并摊到空闲帧；无 rIC 时退化为 setTimeout(0)。
   *        每轮只吃掉 deadline 允许的预算，余量留下一轮，绝不霸占渲染帧。
   */
  _scheduleDrain() {
    if (this.m_aborted || this.m_scheduled) return;   // [修复] 已销毁就别再排空闲回调
    this.m_scheduled = true;
    const idle = (typeof requestIdleCallback === 'function')
      ? (cb) => requestIdleCallback(cb, { timeout: 120 })
      : (cb) => setTimeout(() => cb({ timeRemaining: () => 8 }), 0);
    idle((deadline) => {
      this.m_scheduled = false;
      if (this.m_aborted) { this.m_queue.length = 0; this.m_queueHead = 0; return; }
      const t0 = clock();
      // [优化] 用 head 游标代替 Array.shift()：shift 是 O(n) 搬移，队列长起来（几百段）时
      // 每段都要搬一遍；并且每消费一段就把槽位置 null，别让已合并的 TypedArray 挂在数组里。
      while (this.m_queueHead < this.m_queue.length) {
        const seg = this.m_queue[this.m_queueHead];
        this.m_queue[this.m_queueHead] = null;
        this.m_queueHead++;
        try {
          this._append(seg);
        } catch (err) {
          // [修复] 以前 _append 抛异常（扩容失败 / 段格式异常）会掀翻整个 rIC 回调，
          // 队列从此不再推进、loadAll() 永不 settle。这里降级为记一条 error 继续下一段。
          this.m_errors.push('merge: ' + ((err && err.message) || err));
        }
        if (this.m_queueHead >= this.m_queue.length) {
          this.m_queue.length = 0; this.m_queueHead = 0;
          break;
        }
        if (deadline && typeof deadline.timeRemaining === 'function' && deadline.timeRemaining() < 2) break;
      }
      this.m_mergeMs += clock() - t0;
      if (this.m_onProgress) {
        try { this.m_onProgress(this.stats()); } catch (_) { /* 回调异常不得打断加载 */ }
      }
      if (this.m_queueHead < this.m_queue.length) { this._scheduleDrain(); return; }
      this._finishIfIdle();
    });
  }
  /** @brief done 且队列排空时结算 loadAll() 的 Promise（幂等，多处可调用）。 */
  _finishIfIdle() {
    if (!this.m_resolve || !this.m_done) return;
    if (this.m_queueHead < this.m_queue.length) return;
    this.m_elapsedMs = clock() - this.m_startMs;
    const done = this.m_resolve;
    this.m_resolve = null;
    done(this.stats());
  }
  /** @brief 后台启动全量加载；重复调用返回同一个 Promise。 */
  loadAll() {
    if (this.m_loadPromise) return this.m_loadPromise;
    this.m_startMs = clock();
    if (this.m_skipped) {
      // [低端机保护] 不建 Worker、不分配 ~71MB：直接把「跳过」的结果交出去。
      // 调用方拿到的仍是同一份 stats（新增 skipped/budget 字段），首屏流送路径完全不受影响。
      this.m_done = true;
      this.m_elapsedMs = 0;
      this.m_loadPromise = Promise.resolve(this.stats());
      return this.m_loadPromise;
    }
    this.m_loadPromise = new Promise((resolve, reject) => {
      this.m_resolve = resolve;
      this.m_reject = reject;
      const begin = (manifest) => {
        this.m_manifest = manifest;
        this._alloc();
        // manifest.chunks 有 30,454 条但只指向 525 个文件；按文件去重，避免重复下载 58 倍。
        const seenFile = new Set();
        const files = [];
        if (manifest && Array.isArray(manifest.chunks)) {
          for (let i = 0; i < manifest.chunks.length; i++) {
            const f = manifest.chunks[i] && manifest.chunks[i].file;
            if (f && !seenFile.has(f)) { seenFile.add(f); files.push(f); }
          }
        }
        if (files.length === 0) { files.push('urban_chunks/b-2_6.json'); }
        this.m_filesTotal = this.m_maxFiles > 0 ? Math.min(this.m_maxFiles, files.length) : files.length;
        try {
          this.m_worker = new Worker(this.m_workerUrl, { type: 'module' });
        } catch (err) {
          reject(new Error('Worker 创建失败：' + err));
          return;
        }
        this.m_worker.onmessage = (e) => this._onWorkerMessage(e);
        this.m_worker.onerror = (e) => {
          this.m_errors.push('worker.onerror: ' + ((e && e.message) || 'unknown'));
          // [修复] 旧实现只记一条 error 就完事：Worker 脚本 404 / 浏览器不支持 module worker 时，
          // loadAll() 的 Promise 永远不 resolve，await 它的调用方永久挂起。这里直接收尾交卷。
          this.m_done = true;
          try { this.m_worker.terminate(); } catch (_) { /* ignore */ }
          this.m_worker = null;
          this._finishIfIdle();
        };
        this.m_worker.postMessage({
          cmd: 'init', files, baseUrl: this.m_dataBase,
          maxPts: this.m_maxPts, concurrency: this.m_concurrency, maxFiles: this.m_maxFiles,
        });
      };
      const launch = () => {
        if (this.m_aborted) {                     // 延后期间已被 destroy
          this.m_done = true;
          this._finishIfIdle();
          return;
        }
        if (this.m_manifest) {
          begin(this.m_manifest);
        } else {
          fetch(this.m_manifestUrl, { cache: 'force-cache' })
            .then(r => { if (!r.ok) throw new Error('manifest HTTP ' + r.status); return r.json(); })
            .then(begin)
            .catch((err) => reject(err));
        }
      };
      // [低端机保护·延后] 受限设备先把首帧/首批流送让过去（2500ms），别在最卡的时候
      // 又开 6 条并发去拉 525 个 JSON。全量设备 delayMs=0，行为与原版完全一致。
      if (this.m_budget.delayMs > 0) setTimeout(launch, this.m_budget.delayMs);
      else launch();
    });
    return this.m_loadPromise;
  }
  /** @brief Worker 消息路由；fileData 入队，loadDone 只置标志，合并始终在 idle 里。 */
  _onWorkerMessage(e) {
    if (this.m_aborted) return;                    // [修复] destroy 之后迟到的消息一律忽略
    const m = e.data || {};
    if (m.cmd === 'fileData') {
      // 一个 fileData = 一个 chunk 文件已完成 fetch+解析+去重（即使 count=0 也算加载过）。
      this.m_filesLoaded++;
      this.m_queue.push(m);
      this._scheduleDrain();
    } else if (m.cmd === 'fileError') {
      this.m_errors.push(m.file + ': ' + m.error);
    } else if (m.cmd === 'fatal') {
      this.m_errors.push('fatal: ' + m.error);
      this.m_done = true;
      this._scheduleDrain();
      this._finishIfIdle();
    } else if (m.cmd === 'loadDone') {
      this.m_done = true;
      this.m_workerMs = m.ms || 0;
      this.m_elapsedMs = clock() - this.m_startMs;
      this._finishIfIdle();
    } else if (m.cmd === 'selfTestResult') {
      this.m_selfTest = m;
    }
  }
  /**
   * @brief 查询半径内的建筑索引（按建筑中心判定），走 200m 空间网格。
   * @param {number} x 世界 X（米） @param {number} z 世界 Z（米）
   * @param {number} radius 半径（米） @param {number} limit 可选上限，0=不限
   * @return {number[]} 索引数组，可传给 getBuilding()
   */
  query(x, z, radius, limit) {
    const r = Math.max(0, Number(radius) || 0);
    const r2 = r * r;
    const out = [];
    const cap = limit > 0 ? (limit | 0) : 0;
    if (!this.m_gridHeads || this.m_count === 0) return out;
    const cell = this.m_cell, W = this.m_gridW, H = this.m_gridH;
    let gx0 = Math.floor((x - r - this.m_gridMinX) / cell);
    let gx1 = Math.floor((x + r - this.m_gridMinX) / cell);
    let gz0 = Math.floor((z - r - this.m_gridMinZ) / cell);
    let gz1 = Math.floor((z + r - this.m_gridMinZ) / cell);
    gx0 = Math.max(0, gx0); gx1 = Math.min(W - 1, gx1);
    gz0 = Math.max(0, gz0); gz1 = Math.min(H - 1, gz1);
    const px = this.m_positions;
    for (let gz = gz0; gz <= gz1; gz++) {
      const row = gz * W;
      for (let gx = gx0; gx <= gx1; gx++) {
        let idx = this.m_gridHeads[row + gx];
        while (idx !== -1) {
          const dx = px[idx * 2] - x, dz = px[idx * 2 + 1] - z;
          if (dx * dx + dz * dz <= r2) {
            out.push(idx);
            if (cap && out.length >= cap) return out;
          }
          idx = this.m_gridNext[idx];
        }
      }
    }
    return out;
  }
  /**
   * @brief 取单栋建筑紧凑记录。
   * @return {{cx:number,cz:number,heightM:number,outline:number[],pointCount:number,hash:number}|null}
   */
  getBuilding(idx) {
    idx = idx | 0;
    if (idx < 0 || idx >= this.m_count) return null;
    const pts = this.m_maxPts, n = this.m_counts[idx];
    const outline = new Array(n * 2);
    const base = idx * pts * 2;
    for (let k = 0; k < n * 2; k++) outline[k] = this.m_outline[base + k];
    return {
      cx: this.m_positions[idx * 2],
      cz: this.m_positions[idx * 2 + 1],
      heightM: this.m_heights[idx],
      outline,
      pointCount: n,
      hash: this.m_hashes[idx],
    };
  }
  /** @brief 运行指标；memoryMB 为紧凑数组实际占用（含预分配与网格），非整个 JS 堆。 */
  stats() {
    let bytes = 0;
    if (this.m_positions) {
      bytes = this.m_positions.byteLength + this.m_heights.byteLength + this.m_outline.byteLength +
              this.m_counts.byteLength + this.m_hashes.byteLength +
              this.m_gridHeads.byteLength + this.m_gridNext.byteLength;
    }
    let heapMB = null;
    if (typeof performance !== 'undefined' && performance.memory && performance.memory.usedJSHeapSize) {
      heapMB = Math.round(performance.memory.usedJSHeapSize / MB * 10) / 10;
    }
    return {
      totalLoaded: this.m_count,
      chunksLoaded: this.m_filesLoaded,
      chunksTotal: this.m_filesTotal,
      memoryMB: Math.round(bytes / MB * 100) / 100,
      heapMB,
      progress: this.m_filesTotal ? this.m_filesLoaded / this.m_filesTotal : 0,
      done: this.m_done,
      elapsedMs: Math.round(this.m_elapsedMs || (this.m_startMs ? clock() - this.m_startMs : 0)),
      workerMs: Math.round(this.m_workerMs),
      mergeMs: Math.round(this.m_mergeMs),
      errors: this.m_errors.length,
      outlinePoints: this.m_maxPts,
      capacity: this.m_capacity,
      grid: this.m_gridW + 'x' + this.m_gridH,
      selfTest: this.m_selfTest ? this.m_selfTest.pass : null,
      // [低端机保护] 可观测字段：调用方/调试挂点（main.js 的 __fullCityState）据此判断为何没数据。
      enabled: !this.m_skipped,
      skipped: this.m_skipped,
      budget: this.m_budget ? this.m_budget.mode : 'full',
      budgetReason: this.m_budget ? this.m_budget.reason : '',
      aborted: this.m_aborted,
    };
  }
  /** @brief 触发 Worker 自检（去重 / stride / 中心 / 指纹），结果写入 stats().selfTest。 */
  runWorkerSelfTest() {
    if (this.m_worker) this.m_worker.postMessage({ cmd: 'selfTest' });
    return this.m_selfTest;
  }
  /** @brief 停止加载并释放 Worker；已驻留数据保留。 */
  destroy() {
    this.m_aborted = true;
    if (this.m_worker) {
      try { this.m_worker.postMessage({ cmd: 'abort' }); } catch (_) { /* ignore */ }
      this.m_worker.onmessage = null;              // [修复] 断掉回调，别让迟到的消息再进队列
      this.m_worker.onerror = null;
      this.m_worker.terminate();
      this.m_worker = null;
    }
    this.m_queue.length = 0;
    this.m_queueHead = 0;
    this.m_done = true;
    this._finishIfIdle();                          // [修复] 旧实现 destroy 后 loadAll() 的 Promise
                                                  // 永不 settle，await 它的调用方永久挂起。
  }
}
// ESM 具名导出（团队接线用 import { FullCityData }）；同时挂 window 供 classic 环境读取。
export { FullCityData };
if (typeof window !== 'undefined') window.FullCityData = FullCityData;
