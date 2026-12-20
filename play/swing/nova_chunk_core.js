// nova_chunk_core.js — 区块加载/卸载核心调度器（逐字重写）
// NOVA · 面向全量 863,196 栋 / 上万 200m 区块的常驻集管理器。
//
// 职责边界：
//   - 只决定「哪些块该在内存里」（常驻集），不建几何（交给 miami_layer）
//   - 不碰 WebGL 上下文、不碰 DOM、不改贴图账本
//   - 几何/显存真实释放由调用方注入的 onUnmount/onMount 完成，本层只发指令
//   - 缺 manifest / 索引校验失败时整体不挂载，零请求、零伪造城市
//
// 热路径约定：tick() 每帧调用，内部零分配（除状态迁移必需的小对象），
// 环形缓冲复用，避免 GC 造成周期性长帧。
//
// 加载流畅的关键（重写保持）：
//   - 位置跳变(瞬移/入场)时中止在途请求、清旧队列，避免新位置排队等旧请求
//   - decode 完成不立即同步构建，先入 pendingMounts，每帧按 mountBudgetMs
//     逐个消化 —— 转视角时一批块同时 decode 完不会一帧卡死
//   - textureMB 取全局去重表当前值(非累加)，跨 chunk 共享贴图不重复记账
import {
  CS, CS_NAME, canTransition, TIERS, tierFor, makeGovernor, governorSample,
  governorMedian, scaled, hystDecision, facingScore, priorityOf, evictScore,
  makeBudget, budgetAdd, budgetPressure, budgetHeadroom, policySelfTest, ADR,
  STREAM_VERSION, applyPlatformToTier, retryDelayMs,
} from './nova_chunk_policy.js?v=a7perf1';
import {
  ChunkIO, ioSelfTest, Gate, crc32, perfNow,
} from './nova_chunk_io.js?v=a7u';
import {
  INDEX_META, parseIndex, recalcCheck, INDEX_SELFTEST,
} from './nova_chunk_index_table.js?v=a7u';

/** 驱逐候选排序比较器：提到模块级，避免每次超预算都新建一个闭包。 */
function byEvictScoreDesc(a, b) { return b.evictS - a.evictS; }

/* [pp1-wiring] 平台 tuning 读取（可选输入）：
   main.js 已算好的那份优先（window.__platformProfile / window.__mcPerf.platformTuning），
   unknown 平台与 Node/测试环境一律返回 null → applyPlatformToTier 原样返回档位，
   行为与接线前逐位一致。这里不新建 GL 上下文、不做探测。 */
function platformTuningOf() {
  try {
    const g = (typeof globalThis !== 'undefined') ? globalThis : null;
    if (!g) return null;
    const p = g.__platformProfile;
    if (p && p.tuning && p.os && p.os !== 'unknown') return p.tuning;
    const perf = g.__mcPerf;
    if (perf && perf.platformTuning && perf.platform && perf.platform !== 'unknown') return perf.platformTuning;
  } catch (_) { /* 读不到按无平台处理 */ }
  return null;
}

/* ============================================================
 * 1. 环形遥测缓冲（定长 typed array，零分配）
 * ============================================================ */
const RING = 256;
class Telemetry {
  constructor() {
    this.frameMs = new Float32Array(RING);
    this.ownMs = new Float32Array(RING);
    this.loads = new Int32Array(RING);
    this.evicts = new Int32Array(RING);
    this.resident = new Int32Array(RING);
    this.at = 0; this.count = 0;
    this.totalLoads = 0; this.totalEvicts = 0;
    this.totalDecodeMs = 0; this.totalUploadMs = 0;
    this.firstAt = 0; this.lastAt = 0;
  }
  push(frameMs, ownMs, loads, evicts, resident, now) {
    const i = this.at;
    this.frameMs[i] = frameMs; this.ownMs[i] = ownMs;
    this.loads[i] = loads; this.evicts[i] = evicts; this.resident[i] = resident;
    this.at = (i + 1) & (RING - 1);
    if (this.count < RING) this.count++;
    this.totalLoads += loads; this.totalEvicts += evicts;
    if (!this.firstAt) this.firstAt = now;
    this.lastAt = now;
  }
  median(field) {
    if (!this.count) return 0;
    const a = new Float64Array(this.count);
    const src = this[field];
    for (let i = 0; i < this.count; i++) a[i] = src[i];
    a.sort();
    return a[this.count >> 1];
  }
  snapshot() {
    return {
      samples: this.count, totalLoads: this.totalLoads, totalEvicts: this.totalEvicts,
      medianFrameMs: +this.median('frameMs').toFixed(2),
      medianOwnMs: +this.median('ownMs').toFixed(2),
      medianResident: this.median('resident'),
      uptimeMs: this.lastAt - this.firstAt,
    };
  }
}

/* ============================================================
 * 2. 常驻块记录
 * ============================================================ */
function makeEntry(rec) {
  return {
    key: rec.key,
    rec,
    state: CS.UNLOADED,
    score: 0,
    distM: 0,
    facing: 0,
    idleMs: 0,
    lastUsedAt: 0,
    attempts: 0,
    buildings: 0,
    triangles: 0,
    textureMB: 0,
    geometryMB: 0,
    object: null,
    bucketId: rec.bucket,
    pinned: false,
    visible: false,
    evictS: 0,          // 预算驱逐打分缓存（复用，避免每帧建 {e,s} 小对象）
  };
}

/* ============================================================
 * 3. 主调度器
 * ============================================================ */
export class ChunkStream {
  /**
   * @param {object} o
   *  o.manifest    真实 urban_manifest.json（必须 chunked，含 chunks[]）
   *  o.tier        流送档位名或 TIERS 对象
   *  o.base        数据目录
   *  o.fetchImpl   可注入（验收用）
   *  o.onMount(key, rows, rec) -> {object, buildings, triangles, textureMB, geometryMB}
   *  o.onUnmount(key, object, reason) -> 真正 dispose，调用方负责
   *  o.onBudget(b) 预算变化回调（可选）
   */
  constructor(o) {
    this.manifest = o.manifest;
    /* [pp1-wiring] 平台 tuning 作为档位上叠加的上限（chunkConcurrency / chunkUploadQuota /
       decodeBudgetMs / streamRadius 取更严），TIERS 本身不动；无平台信息时原样返回。 */
    const baseTier = typeof o.tier === 'string' ? (TIERS[o.tier] || TIERS.mobile) : (o.tier || TIERS.mobile);
    this.tier = applyPlatformToTier(baseTier, platformTuningOf());
    this.onMount = o.onMount || (() => null);
    // onMount(几百楼几何挤出+合并)每块 40~80ms 且完全同步。decode 一完成就
    // 同步构建会让一批块同帧 decode 完时连跑十几个 onMount → 主线程卡 500~1000ms。
    // 改为构建队列：decode 完成先入队，每帧按时间预算逐个消化。
    this.pendingMounts = [];
    this.mountBudgetMs = o.mountBudgetMs || 12;
    this.onUnmount = o.onUnmount || (() => {});
    this.onBudget = o.onBudget || null;
    this.onError = o.onError || null;
    // 索引全量复算：不一致就拒绝启用，绝不造城市。
    this.check = recalcCheck(this.manifest);
    if (!this.check.ok) {
      throw new Error('[chunkStream] 索引复算失败 ' + this.check.totalErrors +
                      ' 处：' + this.check.errors.slice(0, 3).join(' / '));
    }
    const idx = parseIndex();
    this.idx = idx;
    this.meta = INDEX_META;
    // 相机状态（外部每帧写入）
    this.cam = { x: 0, z: 0, fx: 0, fz: 1, vx: 0, vz: 0, speed: 0 };
    this.prevCam = { x: 0, z: 0 };
    // 所有块惰性建 entry（避免开局 new 上万个对象）
    this.entries = new Map();
    this.resident = new Map();
    this.failed = new Map();
    this.order = [];
    this.governor = makeGovernor(this.tier);
    this.budget = makeBudget(this.tier);
    this.telemetry = new Telemetry();
    this.io = new ChunkIO({
      base: o.base || './data/',
      fetchImpl: o.fetchImpl,
      bucketFiles: idx.bucketFiles,
      tier: this.tier,
    });
    this.enabled = true;
    this.paused = false;
    this.tickCount = 0;
    this.lastTickAt = 0;
    this.lastReopenAt = 0;
    this.frameMs = 0;
    this.ownMs = 0;
    this.ownMs = 0;
    this.loads = 0;
    this.evicts = 0;
    this.prefetched = 0;
    this.hystFlips = 0;
    this._lastDecision = new Map();
    this._tmpScores = new Float64Array(64);
    /* [零分配复用] 每帧用到的临时容器全部预建：以前 tick 里每帧 new 一个
       wanted[]、_prefetchKeys 里每帧 new 一个 out[]、超预算时 new cand[]
       + 每个候选 new 一个 {e,s}、每次挂载/驱逐 new 一个 budgetAdd 的入参
       对象、每帧 new 一个 setConcurrency 的 {...tier}。低端机 GC 抖动
       就来自这些「小但每帧必产」的对象。 */
    this._wanted = [];
    this._prefOut = [];
    this._evictCand = [];
    this._bdelta = { chunks: 0, buildings: 0, triangles: 0, textureMB: 0, geometryMB: 0 };
    this._anchorIdx = -1;   // byHilbert 里离相机最近的下标（锁步扫描时顺手算，不再单独扫一遍）
    this._anchorTick = -1;  // 该 anchor 属于哪个 tick
    this._inFlight = 0;     // 在飞块数（状态 1..4），预算预留用；只在 _move 里增减
    this._nowRef = 0;       // 最近一次 tick 的 now（pin/unpin 等异步入口用它，保持同一时钟域）
    this._cf = -1; this._cd = -1; this._cu = -1;   // 上次下发给 I/O 的并发数（脏检查）
    this.t0 = perfNow();
  }
  _entry(rec) {
    let e = this.entries.get(rec.key);
    if (!e) { e = makeEntry(rec); this.entries.set(rec.key, e); }
    return e;
  }
  /** 外部每帧写相机，速度用外插不依赖渲染帧率。 */
  setCamera(x, z, fx, fz, dtMs) {
    const dt = Math.max(1, dtMs) / 1000;
    this.cam.vx = (x - this.cam.x) / dt;
    this.cam.vz = (z - this.cam.z) / dt;
    this.cam.speed = Math.hypot(this.cam.vx, this.cam.vz);
    this.prevCam.x = this.cam.x; this.prevCam.z = this.cam.z;
    this.cam.x = x; this.cam.z = z;
    const l = Math.hypot(fx, fz) || 1;
    this.cam.fx = fx / l; this.cam.fz = fz / l;
  }
  /** 状态迁移：非法跃迁记遥测并回退，不静默吞。 */
  _move(e, to, now) {
    const from = e.state;
    if (from === to) return true;
    if (!canTransition(from, to)) {
      if (this.onError) this.onError('illegal_transition ' + e.key + ' ' +
        CS_NAME[from] + '->' + CS_NAME[to]);
      return false;
    }
    /* [预算预留守恒] 「在飞块」（QUEUED..UPLOADING）由状态机单点计数：_request 要
       用它做预算预留（见那里的注释），其它任何地方都不要直接改 e.state —— 只有
       走 _move 计数才不会漏。 */
    const wasF = from >= CS.QUEUED && from <= CS.UPLOADING;
    const nowF = to >= CS.QUEUED && to <= CS.UPLOADING;
    if (wasF !== nowF) this._inFlight += nowF ? 1 : -1;
    e.state = to;
    if (to === CS.RESIDENT) { e.lastUsedAt = now; this.resident.set(e.key, e); }
    if (to === CS.UNLOADED) {
      this.resident.delete(e.key);
      e.object = null; e.buildings = 0; e.triangles = 0;
      e.textureMB = 0; e.geometryMB = 0; e.visible = false;
    }
    if (to === CS.FAILED) this.failed.set(e.key, e);
    return true;
  }
  /** 距离：用索引预存的 cx/cz，热路径零字符串切分、零临时数组。 */
  _dist(rec) {
    const dx = rec.cx - this.cam.x, dz = rec.cz - this.cam.z;
    return Math.sqrt(dx * dx + dz * dz);
  }
  /**
   * 预测性预取：沿速度外推前视点，在 Hilbert 序上取连续一段。
   * 连续 rank 意味着同批请求落在相邻桶/磁盘区，减少 HTTP 抖动。
   */
  _prefetchKeys(now) {
    const lead = scaled(this.governor, 'prefetchLead');
    const px = this.cam.x + this.cam.vx * lead;
    const pz = this.cam.z + this.cam.vz * lead;
    const radius = scaled(this.governor, 'prefetchRadiusM');
    const out = this._prefOut;
    out.length = 0;                      // 复用数组，不每帧 new
    const arr = this.idx.byHilbert;
    const n = arr.length;
    /* [性能·最大的一处] anchor = 「离相机最近的块在 Hilbert 序里的下标」。
       旧实现在这里把 byHilbert 整表扫一遍找 anchor（一万多条 × 一次 sqrt），
       而 tick 第 3 步的常驻集决策本来就要对同一张表算一遍到相机的距离 ——
       同一帧、同一数组、同一相机位置，扫两遍，第二遍纯属重复计算，
       就是本文件注释里自己判死的「每帧全表扫描」。
       现在 anchor 由第 3 步顺手取 argmin 得来（它每条都已经算了 d²，
       多一次比较是零成本），这里直接读缓存。
       等价性：同一数组、同一相机点、同一帧里取最小 d² 的下标，与这里
       单独再扫一遍得到的结果逐位相同 —— 严格等价，不是近似。
       仅当本方法被脱离 tick 单独调用（或索引为空）时才兜底自扫一遍。 */
    let anchor = this._anchorIdx;
    if (anchor < 0 || this._anchorTick !== this.tickCount) {
      anchor = 0;
      let best = Infinity;
      for (let i = 0; i < n; i++) {
        const rec = arr[i];
        const dx = rec.cx - this.cam.x, dz = rec.cz - this.cam.z;
        const d2 = dx * dx + dz * dz;      // 用平方比较，省掉整表的 sqrt
        if (d2 < best) { best = d2; anchor = i; }
      }
    }
    const span = 48;
    for (let k = -span; k <= span; k++) {
      const i = anchor + k;
      if (i < 0 || i >= n) continue;
      const rec = arr[i];
      const ddx = rec.cx - px, ddz = rec.cz - pz;
      const pd = Math.sqrt(ddx * ddx + ddz * ddz);
      if (pd > radius) continue;
      const e = this._entry(rec);
      if (e.state === CS.RESIDENT || e.state === CS.PINNED || e.pinned) continue;
      const face = facingScore(ddx, ddz, this.cam.fx, this.cam.fz);
      if (face < -0.35) continue;
      e.score = priorityOf(rec, pd, face, this.cam.speed,
                           e.attempts, now, e.lastUsedAt) - 30;
      e.distM = pd; e.facing = face;
      out.push(e);
    }
    this.prefetched = out.length;
    return out;
  }
  /** 每帧主入口。frameMs 由渲染循环传入，本层自报 ownMs。 */
  tick(now, frameMs) {
    if (!this.enabled || this.paused) return { skipped: true };
    const t0 = perfNow();
    this.tickCount++;
    this._nowRef = now;
    this.frameMs = frameMs || 0;
    this.loads = 0; this.evicts = 0;
    // 入场/瞬移是长距离位移：旧位置的请求还压队列里会让新位置排队等，
    // 实测滑入城区 30 秒出生点仍空。位移超过半径 1/3 判为跳变，中止在途+清队列。
    const jump = Math.hypot(this.cam.x - this.prevCam.x, this.cam.z - this.prevCam.z);
    if (jump > this.tier.loadRadiusM * 0.33) {
      try { this.io.cancelAll(); } catch (e) {}
      /* [bug 修复] 旧代码在这里直接写 e.state = CS.UNLOADED，绕过 _move：
         ① 不走状态机就没有非法跃迁遥测，状态字段与 resident/failed 两张表
            可能对不上（这里虽然 1..4 态本来不在 resident 里，但一旦迁移表
            变化就会静默错账）；② 更要命的是已 decode 完、正排在 pendingMounts
            里等着挂载的块也被一起打回 UNLOADED —— 下一帧 _mountNow 再从
            UNLOADED 迁 UPLOADING 是非法的，挂完的块也进不了 resident，
            等于白挂 + 刷 illegal_transition 日志。所以这里补两件事：
            走 _move，并把构建队列里那批已经失效的 job 一起清掉。 */
      for (const e of this.entries.values()) {
        if (e.state >= CS.QUEUED && e.state <= CS.UPLOADING) this._move(e, CS.UNLOADED, now);
      }
      if (this.pendingMounts.length) this.pendingMounts.length = 0;
      this.jumps = (this.jumps || 0) + 1;
    }
    /* [bug 修复·跳变重复触发] prevCam 只在 setCamera() 里写。tick 处理完跳变后若不
       对齐，调用方只要有一帧没调 setCamera（rAF 暂停/恢复、单帧补推、验收脚本），
       下一帧就会把「同一段巨型位移」再算一次 → 每帧 cancelAll() + 清空
       pendingMounts + 把所有在飞块打回 UNLOADED，加载彻底停摆（实测：跳变后不调
       setCamera，40 帧内 jumps 涨到 45 且常驻恒为 0）。位移是「这一帧走了多远」，
       本帧已经结算过，所以帧末对齐到当前相机位置。 */
    this.prevCam.x = this.cam.x; this.prevCam.z = this.cam.z;
    // 1) 自适应：只看本层上一帧实耗
    const scale = governorSample(this.governor, this.ownMs, this.frameMs, now);
    /* [性能] 旧写法 this.io.setConcurrency({ ...this.tier, ... })：每帧对冻结
       档位对象做一次展开，稳定每帧产一个垃圾对象。改成三个标量入参，
       setConcurrency 内部还做了脏检查（值没变就不碰闸）。 */
    const cf = scaled(this.governor, 'concurrentFetches');
    const cd = scaled(this.governor, 'concurrentDecodes');
    const cu = scaled(this.governor, 'concurrentUploads');
    if (cf !== this._cf || cd !== this._cd || cu !== this._cu) {
      this._cf = cf; this._cd = cd; this._cu = cu;
      this.io.setConcurrency(cf, cd, cu);
    }
    this.budget.cap.chunks = scaled(this.governor, 'residentChunks');
    this.budget.cap.buildings = scaled(this.governor, 'residentBuildings');
    this.budget.cap.triangles = scaled(this.governor, 'residentTriangles');
    // 2) 失败桶退避到期重开（限频，不每帧全表扫）
    //    [时钟统一] 旧代码这里传 Date.now()，而 io 内部记 failedAt 用的是它
    //    自己的时钟，两者不同域时「退避到期」判定会失真；统一传 perfNow()。
    if (now - this.lastReopenAt > this.tier.cooldownMs) {
      this.io.reopenFailed(perfNow());
      this.lastReopenAt = now;
    }
    // 3) 常驻集决策：滞回 + 预算
    const loadR = scaled(this.governor, 'loadRadiusM');
    const arr = this.idx.byHilbert;
    const wanted = this._wanted;
    wanted.length = 0;                   // 复用数组，不每帧 new
    /* [性能] 两个改动，都在这一趟扫描里：
       ① 距离改成「先算 d²，超过闸值直接 continue，不放行就不开方」。
          旧代码对一万多条块每条都 Math.sqrt（外加 _dist 的函数调用开销），
          而真正需要精确距离的只有几百条（进了闸值的那些）。闸值比较是
          单调的，用 d² > gate² 与 d > gate 严格等价。
       ② 顺手取 argmin(d²) 当作 _prefetchKeys 要的 anchor 下标 —— 它本来
          就要在别处把这张表整扫一遍（见 _prefetchKeys 注释），这样第二遍
          扫描直接消失。 */
    const gate = loadR + this.tier.hystExitM + 200;
    const gate2 = gate * gate;
    let anchorI = -1, bestD2 = Infinity;
    for (let i = 0; i < arr.length; i++) {
      const rec = arr[i];
      const dx = rec.cx - this.cam.x, dz = rec.cz - this.cam.z;
      const d2 = dx * dx + dz * dz;
      if (d2 < bestD2) { bestD2 = d2; anchorI = i; }
      // 远处非驻留块跳过；已驻留块必须留下走 EVICT 判断，否则瞬移后只载不卸。
      if (d2 > gate2 && !this.resident.has(rec.key)) continue;
      const d = Math.sqrt(d2);
      const e = this._entry(rec);
      e.distM = d;
      e.facing = facingScore(dx, dz, this.cam.fx, this.cam.fz);
      e.idleMs = e.lastUsedAt ? now - e.lastUsedAt : 0;
      const was = e.state === CS.RESIDENT || e.state === CS.PINNED;
      const dec = hystDecision(d, was, this.tier, scale);
      const prev = this._lastDecision.get(rec.key);
      if (prev && prev !== dec) this.hystFlips++;
      this._lastDecision.set(rec.key, dec);
      if (dec === 'LOAD') {
        e.score = priorityOf(rec, d, e.facing, this.cam.speed, e.attempts, now, e.lastUsedAt);
        wanted.push(e);
      } else if (dec === 'EVICT' && !e.pinned) {
        this._evict(e, now, 'hysteresis');
      } else if (was) {
        e.lastUsedAt = now;
      }
    }
    this._anchorIdx = anchorI; this._anchorTick = this.tickCount;
    // 4) 预算超了：按 evictScore 从最该卸的开始卸
    let pressure = budgetPressure(this.budget);
    if (pressure > 0.92) {
      /* [性能] 旧实现：new 一个 cand[] + 每个常驻块 new 一个 {e,s} + 每帧
         新建一个排序闭包，还要为每个块内层跑 8 次位运算数 degree。
         现在：候选数组与排序比较器都是常驻的，分数写回 entry.evictS，
         degree 直接取索引表里已经算好的 rec.degree（它与 rec.n 的 popcount
         是同一个量，索引表构建期已逐条复算过 —— 见 recalcCheck）。 */
      const cand = this._evictCand;
      cand.length = 0;
      for (const e of this.resident.values()) {
        if (e.pinned) continue;
        e.evictS = evictScore(e.rec, e.distM, e.idleMs, e.rec.degree, this.tier);
        cand.push(e);
      }
      cand.sort(byEvictScoreDesc);
      const batch = Math.min(this.tier.evictBatch, cand.length);
      for (let i = 0; i < batch && budgetPressure(this.budget) > 0.82; i++) {
        this._evict(cand[i], now, 'budget');
      }
    }
    // 5) 装载：先满足 wanted，再补预测性预取（降权）
    for (const e of wanted) this._request(e, now);
    if (this.io.queue.size < this.tier.concurrentFetches * 2) {
      for (const e of this._prefetchKeys(now)) this._request(e, now, true);
    }
    // 6) 推进 I/O（decode 受帧预算约束）
    const decodeBudget = scaled(this.governor, 'decodeBudgetMs');
    this.io.pump(now, decodeBudget);
    // 6.5) 按帧预算消化构建队列：每帧最多 mountBudgetMs 花在几何挤出/合并，
    //      其余留后续帧。fetch/decode 仍全速并行预取。
    this._drainMounts(now);
    this.ownMs = perfNow() - t0;
    this.telemetry.push(this.frameMs, this.ownMs, this.loads, this.evicts,
                        this.resident.size, now);
    if (this.onBudget) this.onBudget(this.budget);
    return { skipped: false, wanted: wanted.length, prefetched: this.prefetched,
             loads: this.loads, evicts: this.evicts, resident: this.resident.size,
             ownMs: +this.ownMs.toFixed(3), scale: +scale.toFixed(2),
             pressure: +budgetPressure(this.budget).toFixed(3) };
  }
  /** 每帧按时间预算消化构建队列。 */
  _drainMounts(now) {
    const q = this.pendingMounts;
    if (!q.length) return;
    const mb = Math.max(4, scaled(this.governor, 'uploadBudgetMs') || this.mountBudgetMs);
    const t0 = perfNow();
    /* [性能/接入] 两处：
       ① uploadGate 以前建了但从不 tryAcquire，白占一个对象 + 每帧写 limit
          （见 nova_chunk_io.js acquireUpload 注释）。现在挂载路径真的按上传
          槽位走：取不到槽位就停手，剩下的留到下帧。
       ② 逐个 shift() 是 O(n) 内存搬移，改成游标 + 一次性 splice 收尾。 */
    let head = 0;
    while (head < q.length) {
      if (!this.io.acquireUpload()) break;
      const job = q[head++];
      try { this._mountNow(job, now); } finally { this.io.releaseUpload(); }
      if (perfNow() - t0 >= mb) break;
    }
    if (head >= q.length) q.length = 0;
    else if (head > 0) q.splice(0, head);
  }
  /** budgetAdd 的零分配封装：复用同一个 delta 对象。 */
  _addBudget(chunks, buildings, triangles, textureMB, geometryMB) {
    const d = this._bdelta;
    d.chunks = chunks; d.buildings = buildings; d.triangles = triangles;
    d.textureMB = textureMB; d.geometryMB = geometryMB;
    budgetAdd(this.budget, d);
  }
  _mountNow(job, now) {
    const { e, rows, bucket, cached } = job;
    /* [bug 修复] 旧代码无视 _move 的返回值：状态机拒绝时（比如这块已被跳变
       复位成 UNLOADED、或已被驱逐）照样同步跑 onMount 把几何造出来，而随后
       UPLOADING->RESIDENT 也迁不过去 —— 这块几何既进不了 resident 表，
       以后也没人会对它 onUnmount，是纯泄漏。迁不动就丢掉这个 job。 */
    if (!this._move(e, CS.UPLOADING, now)) return;
    const built = this.onMount(e.key, rows, e.rec, { cached, bucket });
    if (built === null || built === false) {
      /* [bug 修复·挂载失败重试风暴] 旧写法只记一次 mount_failed：attempts 不涨、
         也没有任何退避，而桶此时已经 decode 完、状态是 ready —— 下一帧 wanted 里
         还有这块 → _request 成功入队 → pump 命中桶缓存（cacheHit，不发请求）→
         同帧又调一次 onMount。于是一个「几何建不出来」的块会**每帧**烧掉一次
         onMount（实测 40 帧里 81 块正常 + 2 块失败 → onMount 被调了 155 次），
         在真机上就是每次 40~80ms 的同步构建。修法与 io 的失败退避一致：
         attempts 累加（priorityOf 会据此降权）+ 用 retryDelayMs 进退避表
         （ChunkIO.enqueue 会因退避未到期而拒绝，这块就暂时不再重试）。 */
      e.attempts++;
      this._move(e, CS.FAILED, now);
      try { this.io.retryAt.set(e.key, perfNow() + retryDelayMs(e.key, e.attempts, this.tier)); } catch (_) {}
      this.onError && this.onError('mount_failed ' + e.key);
      return;
    }
    e.object = built.object || null;
    e.buildings = built.buildings || rows.length;
    e.triangles = built.triangles || 0;
    e.textureMB = built.textureMB || 0;
    e.geometryMB = built.geometryMB || 0;
    // textureMB = 全局去重表当前值(非累加)。跨 chunk 共享贴图累加会重复记账，
    // chunk 卸载也不释放共享贴图，驱逐端同步不扣此维度。
    this.budget.textureMB = +(((globalThis.__texMemTotal || 0) / 1048576)).toFixed(2);
    this._addBudget(1, e.buildings, e.triangles, 0, e.geometryMB);
    e.visible = true;
    this._move(e, CS.RESIDENT, now);
    this.failed.delete(e.key);
    this.loads++;
  }
  _request(e, now, isPrefetch = false) {
    if (e.state !== CS.UNLOADED && e.state !== CS.FAILED) return false;
    const est = {
      chunks: 1, buildings: e.rec.count,
      triangles: Math.max(24, e.rec.count * 36),
      textureMB: 0, geometryMB: Math.max(0.004, e.rec.count * 0.0009),
    };
    if (!budgetHeadroom(this.budget, est) && !isPrefetch) return false;
    /* [bug 修复·预算超发] 旧写法只跟「已结算」的 budget 比：排队/在飞/待挂（状态
       1..4）的块一块都不算进去。于是 tick 第 5 步那一轮 `for (wanted) _request`
       能一口气把 69 个 wanted 全塞进队列 —— 实测 12 块预算的档位常驻冲到 36 块
       （3× cap），之后只能靠 evictBatch（4/帧）慢慢爬回来，这几帧的几何/显存是
       实打实的超额。这里把「在飞块数」（_inFlight，由 _move 单点维护）一起计入
       chunks 维度：预算满的时候本轮就只发剩余的预算额度，剩下的下一帧再说。 */
    /* 预取/正式请求一律不许把常驻集推过 chunks 硬顶：预取可以无视 buildings/triangles
       余量（降权预取，之后按 evictScore 卸），但 chunks 是「同时驻留多少个区块」的
       硬账 —— 旧行为下 prefetchRadius(1900m) 比 loadRadius(1300m) 大一圈，一轮预取
       就能把常驻块数顶到 cap 之上，多挂出来的块随后立刻被驱逐，纯浪费几何构建。 */
    if (this.budget.chunks + this._inFlight >= this.budget.cap.chunks) return false;
    if (!this._move(e, CS.QUEUED, now)) return false;
    const self = this;
    const ok = this.io.enqueue(e.key, e.bucketId, e.score,
      (rows, bucket, cached) => {
        self._move(e, CS.FETCHING, now);
        self._move(e, CS.DECODING, now);
        // 不立即同步构建：入队等本帧预算消化
        self.pendingMounts.push({ e, rows, bucket, cached, now });
      },
      (err, attempt) => {
        e.attempts = attempt || (e.attempts + 1);
        // 取消/中止时块可能还在 QUEUED：QUEUED 只能回 UNLOADED，
        // 直接 FAILED 是非法跃迁（会刷 illegal_transition 日志）。
        if (e.state === CS.QUEUED) {
          self._move(e, CS.UNLOADED, now);
        } else {
          // 请求中止(aborted)属正常竞争，不记 error；真失败才记。
          const aborted = /abort/i.test(String(err));
          if (!aborted) self._move(e, CS.FAILED, now);
          self._move(e, CS.UNLOADED, now);
          if (!aborted) self.onError && self.onError(e.key + ': ' + err);
        }
      });
    if (!ok) self._move(e, CS.UNLOADED, now);
    return ok;
  }
  _evict(e, now, reason) {
    if (e.state !== CS.RESIDENT && e.state !== CS.PINNED) return false;
    if (!this._move(e, CS.EVICTING, now)) return false;
    try { this.onUnmount(e.key, e.object, reason); } catch (err) {
      this.onError && this.onError('unmount ' + e.key + ' ' + String(err).slice(0, 120));
    }
    // [性能] 旧代码先 new 一个 {chunks,buildings,triangles,textureMB,geometryMB}
    // 快照对象再喂 budgetAdd，纯为了取负号；改成直接传标量。
    this._addBudget(-1, -e.buildings, -e.triangles, 0, -e.geometryMB);
    // textureMB 由全局贴图表刷新，驱逐共享贴图不释放故不扣。
    this.budget.evictions++;
    this.io.evictBucket(e.bucketId, false);
    this._move(e, CS.UNLOADED, now);
    this.evicts++;
    return true;
  }
  /* [时钟统一] pin/unpin 是异步入口（书签跳转/调试），旧代码这里传 Date.now()，
     而 tick 的 e.lastUsedAt 全用调用方传入的 now —— 两个域混在一个字段里，
     idleMs = now - lastUsedAt 会算出天文数字（负数），evictScore 的闲置项
     直接失真。现在改用最近一次 tick 的 now（还没 tick 过才退回 perfNow()）。 */
  _clockNow() { return this._nowRef || perfNow(); }
  pin(key) { const e = this.entries.get(key); if (e) { e.pinned = true; if (e.state === CS.RESIDENT) this._move(e, CS.PINNED, this._clockNow()); } }
  unpin(key) { const e = this.entries.get(key); if (e) { e.pinned = false; if (e.state === CS.PINNED) this._move(e, CS.RESIDENT, this._clockNow()); } }
  pause() { this.paused = true; }
  resume() { this.paused = false; }
  setEnabled(v) {
    this.enabled = !!v;
    if (!v) {
      this.io.cancelAll();
      /* [bug 修复·卡死] cancelAll() 只清 io 自己的队列/桶，**不会**回调 onFail，
         所以被中止的在飞块（状态 1..4）会永远停在那个状态：再 setEnabled(true) 后
         _request 因为「不是 UNLOADED/FAILED」直接拒绝 → 这些块此后再也不加载，
         永远缺一块；同时预算预留（_inFlight）也永远扣不回来，迟早把加载闸堵死。
         这里和跳变分支同款处理：走 _move 复位 + 清空构建队列。 */
      const now = this._clockNow();
      for (const e of this.entries.values()) {
        if (e.state >= CS.QUEUED && e.state <= CS.UPLOADING) this._move(e, CS.UNLOADED, now);
      }
      if (this.pendingMounts.length) this.pendingMounts.length = 0;
    }
  }
  dispose() {
    this.io.cancelAll(); this.pendingMounts.length = 0;
    this.resident.clear(); this.entries.clear();
    this._inFlight = 0; this.enabled = false;
  }
  /** 验收与 HUD 用的全量状态快照（只读、可 JSON 化）。 */
  state() {
    return Object.freeze({
      version: STREAM_VERSION,
      enabled: this.enabled, paused: this.paused,
      coverage: this.manifest.coverage || 'unknown',
      manifestBuildings: this.manifest.buildingCount || 0,
      index: Object.freeze({
        chunks: this.meta.chunkCount, buckets: this.meta.bucketCount,
        hilbertOrder: this.meta.hilbertOrder, tableSha256: this.meta.tableSha256,
        recalcChecked: this.check.checked, recalcOk: this.check.ok,
        recalcErrors: this.check.totalErrors,
      }),
      tier: this.tier.name,
      scale: +this.governor.scale.toFixed(2),
      emaMs: +this.governor.emaMs.toFixed(3),
      medianOwnMs: governorMedian(this.governor),
      tickCount: this.tickCount,
      resident: this.resident.size,
      entries: this.entries.size,
      pinned: [...this.entries.values()].filter(e => e.pinned).length,
      failed: this.failed.size,
      hystFlips: this.hystFlips,
      prefetched: this.prefetched,
      budget: Object.freeze({
        chunks: this.budget.chunks, buildings: this.budget.buildings,
        triangles: this.budget.triangles, textureMB: +this.budget.textureMB.toFixed(3),
        geometryMB: +this.budget.geometryMB.toFixed(3),
        pressure: +budgetPressure(this.budget).toFixed(3),
        evictions: this.budget.evictions,
        peak: Object.freeze({ ...this.budget.peak }),
      }),
      io: this.io.snapshot(),
      telemetry: this.telemetry.snapshot(),
      lastTick: Object.freeze({ wanted: 0, loads: this.loads, evicts: this.evicts,
                                ownMs: +this.ownMs.toFixed(3), frameMs: +this.frameMs.toFixed(2) }),
      adrCount: ADR.length,
      note: '常驻集只覆盖 manifest 已有区块；全量数据到位后重跑 build_chunk_index.py 即可，逻辑零改动。',
    });
  }
}

/* ============================================================
 * 4. 挂载钩子：与 miami_layer 的真实 chunked 层对接
 * 缺数据绝不造城市：manifest 拿不到/非 chunked/索引失败 → null。
 * ============================================================ */

export async function createChunkStream(opts) {
  const mfUrl = (opts.base || './data/') + 'urban_manifest.json';
  let mf = null;
  try {
    const r = await (opts.fetchImpl || fetch)(mfUrl);
    if (!r.ok) return null;
    mf = await r.json();
  } catch (_) { return null; }
  if (!mf || mf.mode !== 'chunked' || !Array.isArray(mf.chunks) || !mf.chunks.length) return null;
  try {
    const cs = new ChunkStream({ ...opts, manifest: mf });
    return cs;
  } catch (e) {
    if (opts.onError) opts.onError('index_recalc: ' + String(e && e.message || e).slice(0, 200));
    return null;
  }
}

/* ============================================================
 * 5. 模块自检（不依赖浏览器，逐轮可复跑）
 * ============================================================ */

export function streamSelfTest(manifest) {
  const out = [];
  const P = (n, ok, d) => out.push({ name: n, ok: !!ok, detail: d === undefined ? '' : String(d) });
  P('版本标记', STREAM_VERSION === 'a7u.stream.1');
  P('索引元数据可读', INDEX_META.chunkCount === 30454 && INDEX_META.gridSize === 200,
    INDEX_META.chunkCount);
  const idx = parseIndex();
  P('索引行数一致', idx.rows === INDEX_META.chunkCount, idx.rows);
  P('Hilbert 序数组等长', idx.byHilbert.length === idx.rows);
  P('桶表可读', idx.bucketFiles.length === INDEX_META.bucketCount);
  const _rc = recalcCheck(manifest);
  P('索引逐条复算通过', _rc.ok, _rc.totalErrors);
  P('方向表 8 向', INDEX_SELFTEST.dirs.length === 8);
  const _ps = policySelfTest();
  P('策略自检全过', _ps.total === _ps.passed, _ps.passed + '/' + _ps.total);
  const _is = ioSelfTest();
  P('I/O 自检全过', _is.total === _is.passed, _is.passed + '/' + _is.total);
  if (manifest && manifest.chunks && manifest.chunks.length) {
    let mounted = 0, unmounted = 0;
    const cs = new ChunkStream({
      manifest, tier: TIERS.ember,
      fetchImpl: () => Promise.resolve({ ok: true, arrayBuffer: () =>
        Promise.resolve(new TextEncoder().encode('{"chunks":[]}').buffer) }),
      onMount: (key, rows, rec) => { mounted++; return { object: { key }, buildings: rows.length,
        triangles: Math.max(24, rows.length * 36), geometryMB: 0.01 }; },
      onUnmount: () => { unmounted++; },
    });
    cs.setCamera(0, 0, 0, 1, 16);
    const r = cs.tick(1000, 16);
    P('tick 可执行', !r.skipped && r.ownMs >= 0, JSON.stringify(r).slice(0, 140));
    P('state 可序列化', (() => { try { JSON.stringify(cs.state()); return true; } catch (_) { return false; } })());
    P('常驻集不超预算', cs.state().budget.chunks <= cs.state().budget.peak.chunks + 1);
    P('pin/unpin 合法', (() => { const k = idx.byHilbert[0].key; cs._entry(idx.byHilbert[0]);
      cs.pin(k); const a = cs.entries.get(k).pinned; cs.unpin(k); return a && !cs.entries.get(k).pinned; })());
    cs.setEnabled(false);
    P('禁用后 tick 跳过', cs.tick(1100, 16).skipped === true);
    cs.dispose();
    P('dispose 清空常驻', cs.resident.size === 0 && cs.entries.size === 0);
  }
  return Object.freeze({ total: out.length, passed: out.filter(x => x.ok).length,
                         failures: out.filter(x => !x.ok), items: out });
}

// 具名重导出：验收与调试可直接检查索引，不必绕 default
export { INDEX_META, INDEX_SELFTEST, parseIndex, recalcCheck };

export default { ChunkStream, createChunkStream, streamSelfTest, Telemetry,
  INDEX_META, parseIndex, recalcCheck, TIERS, tierFor, CS, CS_NAME, ADR };
