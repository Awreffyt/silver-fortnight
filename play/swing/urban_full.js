// urban_full.js — 其余五层真实数据接入：地面轮廓 / 道路 / 路口许可 / 高程
// 全部来自全量导出（地块 596,654 / 分区 49,429 / 水体 12,149 /
// 道路 116,464 / 运河 1,357 / 路口 368,288 / 许可 238,089 / 高程 958×1077）
// 按块加载、离场释放，每块合并为一次 draw。
//
// 逐字重写版要点：
//   - 地面必须是真实贴图而非纯色板（纯色灰板＝"几百MB不如程序生成"的观感根因）
//   - [2026-11-29 沥青修复] 全域 roadbed 改黑沥青 Asphalt025C（此前误用浅色铺石，
//     整个城市是浅灰石头地，柏油路根本不存在）；浅色铺石只留给地块/人行道。
//   - 世界尺度 UV：地块按 XZ 每 24m 一周期，roadbed 沥青按米数 repeat
//
// [2026-12-14 稳定性/性能修复] 明细见 notes/urban_full.js.md：
//   1) RoadLayer.update() 返回 number，而 UrbanFull.update() 按数组用 → 每帧 TypeError，
//      该帧之后图层全部停更；现统一返回"待加载 key 数组"（对外契约一致）。
//   2) 卸载只 remove mesh，空 Group 永留 scene → children 无界增长，每帧遍历它们。
//   3) PointLayer 的 BoxGeometry 是块间共享的，旧 _unload 却把它 dispose 掉。
//   4) fetch 失败的 promise 永久留在 files → 该 file 永远无法重试 + unhandledRejection。
//   5) update() 每帧 O(块数) 扫描 + 排序（比较器里反复 String.split + new）→ 预计算 AABB
//      + 距离缓冲 + 索引排序 + 相机位移阈值节流。
//   6) 已加载过的 file JSON 永不释放 → 长时间游玩内存无界增长；现按引用修剪。
//   7) 低端机自动降载（radius / maxChunks / 并发 / anisotropy），可用 opts.lowEnd 覆盖。
import * as THREE from 'three';

const Y_GROUND = 0.05, Y_LINE = 0.08, Y_POINT = 0.12;
// 失败块的重试退避（ms）：既是失败块的最短重试间隔，也是有失败块时的重扫间隔。
const RETRY_MS = 5000;

/** 高精度时钟（无 performance 的环境退回 Date.now） */
function nowMs() {
  return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
}

/**
 * 低端机判定（纯能力探测）：核心数 ≤ 4 / 内存 ≤ 3GB / 超高 DPR 命中任一。
 * 只用于降载（半径、并发、maxChunks、各向异性），不改变世界数据与默认高端行为。
 */
export function detectLowEnd() {
  if (typeof navigator === 'undefined') return false;
  const cores = navigator.hardwareConcurrency || 0;
  const mem = navigator.deviceMemory || 0;
  const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
  return (cores > 0 && cores <= 4) || (mem > 0 && mem <= 3) || dpr >= 3;
}

/** 文件级 fetch 缓存：同 file 只请求一次。失败时由调用方从缓存剔除以便重试。 */
function fetchFileCached(cache, base, file) {
  let p = cache.get(file);
  if (p) return p;
  p = fetch(base + file).then(r => {
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  });
  p.catch(() => { });   // 防止"无人 await"瞬间的 unhandledRejection（真实错误仍在 await 处抛）
  cache.set(file, p);
  return p;
}

/**
 * 修剪文件级数据缓存：只保留仍被 loaded / loading 块引用的 file。
 * 旧实现 files 只增不减，跑图久了整套 JSON 常驻内存（低端机必 OOM）。
 */
function pruneFiles(layer) {
  const files = layer.files;
  if (files.size <= 2) return;
  const keep = layer._keepFiles || (layer._keepFiles = new Set());
  keep.clear();
  for (const k of layer.loaded) { const c = layer.byKey.get(k); if (c) keep.add(c.file); }
  for (const k of layer.loading) { const c = layer.byKey.get(k); if (c) keep.add(c.file); }
  if (files.size <= keep.size + 2) return;
  for (const f of files.keys()) if (!keep.has(f)) files.delete(f);
}

/** chunk key "i,j" → 世界 AABB（chunkSize 网格） */
function fillBoxes(boxes, chunks, sp) {
  for (let i = 0; i < chunks.length; i++) {
    const p = String(chunks[i].key).split(',');
    const x0 = (+p[0]) * sp, z0 = (+p[1]) * sp, o = i * 4;
    boxes[o] = x0; boxes[o + 1] = x0 + sp; boxes[o + 2] = z0; boxes[o + 3] = z0 + sp;
  }
}

function segsFromRings(rings, y, out) {
  for (const r of rings || []) {
    const p = r.pts;
    if (!p || p.length < 2) continue;
    for (let i = 0; i < p.length - 1; i++) {
      out.push(p[i][0], y, p[i][1], p[i + 1][0], y, p[i + 1][1]);
    }
  }
}
function segsFromPolyline(pts, y, out) {
  if (!pts || pts.length < 2) return;
  for (let i = 0; i < pts.length - 1; i++) {
    out.push(pts[i][0], y, pts[i][1], pts[i + 1][0], y, pts[i + 1][1]);
  }
}

// 通用图层基类：按块 fetch、合并几何、按距离装载/卸载。
class Layer {
  constructor(scene, manifest, color, opts = {}) {
    this.scene = scene; this.manifest = manifest;
    this.base = opts.base || './data/';
    this.radius = opts.radius || 1500;
    this.color = color;
    this.maxChunks = opts.maxChunks || 60;
    this.groups = new Map(); this.byKey = new Map();
    this.loaded = new Set(); this.loading = new Set();
    this.files = new Map(); this.meshes = new Map();
    this.mat = new THREE.LineBasicMaterial({ color, transparent: true, opacity: opts.opacity ?? 0.16, depthWrite: false });
    this.stats = { loaded: 0, lines: 0, errors: 0 };
    const chunks = manifest.chunks || [];
    for (const c of chunks) this.byKey.set(c.key, c);
    // [2026-12-14] chunk AABB 一次性预计算：原先 _d2() 每次都对 key 做 String.split(',')
    // 并 new 数组，而 update() 的排序比较器每帧要调它 4×O(n log n) 次。
    this.chunks = chunks;
    const boxes = new Float64Array(chunks.length * 4);
    fillBoxes(boxes, chunks, manifest.chunkSize || 1000);
    this._boxes = boxes;
    // 每帧复用的临时缓冲（旧实现在 update() 里每帧 new 数组 / new Set / 多次分配）
    this._d2s = new Float64Array(chunks.length);
    this._cand = [];            // 候选 chunk 下标（排序后取前 maxChunks）
    this._keep = new Set();     // 本帧保留集合
    this._keepFiles = new Set();// pruneFiles 复用
    this._pending = [];         // 上一次的待加载 key
    this._failed = new Map();   // key -> 上次失败时间（退避 5s 后允许重试）
    this._scanX = NaN; this._scanZ = NaN; this._scanR2 = -1; this._scanAt = 0;
    this._cmp = (a, b) => this._d2s[a] - this._d2s[b];
    this.layerName = this.constructor.name || 'layer';
  }
  _group(key) {
    let g = this.groups.get(key);
    if (!g) {
      const c = this.byKey.get(key); if (!c) return null;
      g = new THREE.Group(); g.name = 'full:' + key; g.visible = true;
      this.groups.set(key, g); this.scene.add(g);
    }
    return g;
  }
  _unload(key) {
    const m = this.meshes.get(key);
    if (m) { if (m.geometry) m.geometry.dispose(); m.parent && m.parent.remove(m); this.meshes.delete(key); }
    // [2026-12-14] 旧实现只 remove mesh，空 Group 永远留在 scene 里 →
    // 玩家一路开下去 scene.children 只增不减。现在连 group 一起摘掉。
    const g = this.groups.get(key);
    if (g) { this.scene.remove(g); this.groups.delete(key); }
    this.loaded.delete(key);
  }
  _fetchFile(file) { return fetchFileCached(this.files, this.base, file); }
  async load(key) {
    if (this.loaded.has(key) || this.loading.has(key)) return;
    const c = this.byKey.get(key); if (!c) return;
    this.loading.add(key);
    let d = null;
    try {
      d = this._fetchFile(c.file);
      const j = await d;
      const pack = j[key] || {};
      const pos = [];
      this.collect(pack, pos);
      if (pos.length) {
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
        geo.computeBoundingSphere();
        const mesh = new THREE.LineSegments(geo, this.mat);
        mesh.frustumCulled = true;
        const g = this._group(key); if (!g) { geo.dispose(); return; }
        g.add(mesh); this.meshes.set(key, mesh);
        this.stats.lines += pos.length / 6;
      }
      this.loaded.add(key); this.stats.loaded++;
      this._failed.delete(key);
    } catch (e) {
      this.stats.errors++;
      this._failed.set(key, nowMs());
      // [2026-12-14] 失败的 promise 不能留在缓存里：否则这个 file 永久无法重试，
      // 而且每次 await 都直接拿到旧的 rejection。剔除后下次会重新 fetch（命中 HTTP 缓存）。
      if (d && this.files.get(c.file) === d) this.files.delete(c.file);
      if (this.stats.errors <= 5) console.warn('[urbanFull] ' + this.layerName + ' 块加载失败: ' + key, e);
    }
    finally { this.loading.delete(key); }
  }
  collect() { }
  _box(c) {
    const sp = this.manifest.chunkSize || 1000;
    const p = String(c.key).split(',');
    const x0 = (+p[0]) * sp, z0 = (+p[1]) * sp;
    return [x0, x0 + sp, z0, z0 + sp];
  }
  _d2(c, x, z) {
    const b = this._box(c);
    const dx = x < b[0] ? b[0] - x : (x > b[1] ? x - b[1] : 0);
    const dz = z < b[2] ? b[2] - z : (z > b[3] ? z - b[3] : 0);
    return dx * dx + dz * dz;
  }
  update(cam, radius = this.radius) {
    const r2 = radius * radius;
    const now = nowMs();
    // [2026-12-14] 节流：没有待加载块、且相机位移小于阈值 → 直接复用上一帧结果。
    // 旧实现每帧对全部 chunk 做一次距离计算 + 排序 + 3 处数组分配。
    if (this._pending.length === 0 && this._scanR2 === r2) {
      const dx0 = cam.x - this._scanX, dz0 = cam.z - this._scanZ;
      const thr = Math.max(48, radius * 0.08);
      if (dx0 * dx0 + dz0 * dz0 < thr * thr &&
          (this._failed.size === 0 || (now - this._scanAt) < RETRY_MS)) return this._pending;
    }
    const chunks = this.chunks, boxes = this._boxes, d2s = this._d2s, cand = this._cand;
    cand.length = 0;
    for (let i = 0, n = chunks.length; i < n; i++) {
      const o = i * 4;
      const bx0 = boxes[o], bx1 = boxes[o + 1], bz0 = boxes[o + 2], bz1 = boxes[o + 3];
      const dx = cam.x < bx0 ? bx0 - cam.x : (cam.x > bx1 ? cam.x - bx1 : 0);
      const dz = cam.z < bz0 ? bz0 - cam.z : (cam.z > bz1 ? cam.z - bz1 : 0);
      const d2 = dx * dx + dz * dz;
      if (d2 <= r2) { d2s[i] = d2; cand.push(i); }
    }
    cand.sort(this._cmp);
    const keep = this._keep; keep.clear();
    const limit = Math.min(this.maxChunks, cand.length);
    const pending = [];
    for (let i = 0; i < limit; i++) {
      const k = chunks[cand[i]].key;
      keep.add(k);
      if (this.loaded.has(k) || this.loading.has(k)) continue;
      const t = this._failed.get(k);
      if (t !== undefined && (now - t) < RETRY_MS) continue;   // 失败退避，防止每帧重试打爆网络
      pending.push(k);
    }
    for (const [k, g] of this.groups) {
      const on = keep.has(k);
      if (g.visible !== on) g.visible = on;
      if (!on) this._unload(k);
    }
    keep.clear();
    pruneFiles(this);
    if (this._failed.size > 4096) this._failed.clear();
    this._pending = pending;
    this._scanX = cam.x; this._scanZ = cam.z; this._scanR2 = r2; this._scanAt = now;
    return pending;
  }
}

/* 实体地面：真实地块三角化填面，地块之间的空隙＝真实街道网络。 */
class GroundLayer extends Layer {
  constructor(scene, manifest, color, opts = {}) {
    super(scene, manifest, color, opts);
    this.radius = opts.radius || 1250;
    this.maxChunks = opts.maxChunks || 18;
    this.aniso = opts.anisotropy ?? 16;
    // [2026-11-29 沥青修复] 地块此前用长青苔的浅色铺石 PavingStones070——
    // 玩家脚下的「地面」几乎全是它，柏油路只在地块缝隙里，所以看起来根本
    // 没有沥青。改用 ambientCG 实拍 Asphalt025C 沥青三通道（Color+Normal+Roughness），
    // 绿地块也呈柏油质，metro 街道/停车场本就大面积沥青，符合迈阿密实景。
    const TL = new THREE.TextureLoader();
    const texPave = TL.load('./textures/real/acg_Asphalt025C_Color.webp');
    texPave.wrapS = texPave.wrapT = THREE.RepeatWrapping;
    texPave.colorSpace = THREE.SRGBColorSpace;
    texPave.anisotropy = this.aniso;
    const texPaveN = TL.load('./textures/real/acg_Asphalt025C_NormalGL.webp');
    texPaveN.wrapS = texPaveN.wrapT = THREE.RepeatWrapping;
    texPaveN.anisotropy = this.aniso;
    const texPaveR = TL.load('./textures/real/acg_Asphalt025C_Roughness.webp');
    texPaveR.wrapS = texPaveR.wrapT = THREE.RepeatWrapping;
    this.matParcel = new THREE.MeshStandardMaterial({
      map: texPave, normalMap: texPaveN, roughnessMap: texPaveR,
      normalScale: new THREE.Vector2(0.7, 0.7), roughness: 0.9, metalness: 0, side: THREE.DoubleSide,
      // [2026-12-13 迈阿密沥青] 源图均值仅43/255，线性空间死黑；加自发光补偿到真实路面灰
      emissive: new THREE.Color(0xc4c4c4), emissiveMap: texPave, emissiveIntensity: 0.9 });
    this.matWater = new THREE.MeshStandardMaterial({ color: 0x2f6d8a, roughness: 0.18, metalness: 0.1, side: THREE.DoubleSide, transparent: false });
    this.matZone = new THREE.LineBasicMaterial({ color: 0x74b6ff, transparent: true, opacity: 0.34, depthWrite: false });
    this.planVisible = false;
    this.zMeshes = new Map();
    this.stats = { parcels: 0, water: 0, zoning: 0, loaded: 0, errors: 0 };
  }
  /* rings → 三角面（3~96 点的地块，绝大多数 4~12 点矩形/多边形）。 */
  _fill(items, y, pos, idx, maxPts = 2400) {
    let n = 0;
    // [2026-12-14] Vector2 复用池：地块总量 596,654，旧实现每条环都 new 一整套 Vector2
    // （每环 3~12 个对象 + 一个数组）。现在只保留一个按最大点数增长的池。
    const c = [];
    for (const it of items || []) {
      for (const r of it.rings || []) {
        const p = r.pts;
        if (!p || p.length < 3 || p.length > maxPts) continue;
        const cnt = p.length;
        while (c.length < cnt) c.push(new THREE.Vector2());
        for (let k = 0; k < cnt; k++) c[k].set(p[k][0], p[k][1]);
        // 闭合环（首尾重合）去掉末点；只有这种情况才需要拷贝（少数）
        let len = c[0].distanceTo(c[cnt - 1]) < 0.5 ? cnt - 1 : cnt;
        if (len < 3) continue;
        /* [三角化修复] 复用池 c 是按「历史最大点数」增长的：前一环有 12 点时 c.length=12，
           后面一个 4 点环 cnt=4、len=4 时若直接用 c，会把 c[4..11] 里**上一环的残留顶点**
           一起送进 triangulateShape → 多出跨地块的斜三角，顶点数也暴涨。
           只有池长恰好等于本环点数时才允许零拷贝。 */
        const contour = (c.length === len) ? c : c.slice(0, len);
        let tris = null;
        try { tris = THREE.ShapeUtils.triangulateShape(contour, []); } catch (e) { continue; }
        if (!tris || !tris.length) continue;
        const base = pos.length / 3;
        for (const v of contour) pos.push(v.x, y, v.y);
        for (const t of tris) idx.push(base + t[0], base + t[1], base + t[2]);
        n++;
      }
    }
    return n;
  }
  _mesh(pos, idx, mat) {
    if (!idx.length) return null;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    const nor = new Float32Array(pos.length);
    for (let i = 0; i < nor.length; i += 3) nor[i + 1] = 1;
    geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    // 世界 XZ 生成 uv，每 10m 一个贴图周期（沥青颗粒密度，与基底一致）。
    const uv = new Float32Array((pos.length / 3) * 2);
    for (let i = 0, j = 0; i < pos.length; i += 3, j += 2) {
      uv[j] = pos[i] / 10; uv[j + 1] = pos[i + 2] / 10;
    }
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setIndex(new THREE.BufferAttribute(new Uint32Array(idx), 1));
    geo.computeBoundingSphere();
    const m = new THREE.Mesh(geo, mat);
    m.frustumCulled = true;
    return m;
  }
  async load(key) {
    if (this.loaded.has(key) || this.loading.has(key)) return;
    const c = this.byKey.get(key); if (!c) return;
    this.loading.add(key);
    let d = null;
    try {
      d = this._fetchFile(c.file);
      const pack = (await d)[key] || {};
      const g = this._group(key); if (!g) { this.loaded.add(key); return; }
      const pp = [], pi = [], wp = [], wi = [];
      this.stats.parcels += this._fill(pack.parcel, Y_GROUND, pp, pi);
      // 水体整块覆盖会把底板与街道糊成青色，关闭填充；海/湾交给地平线色。
      //（wp/wi 保持为空 —— 保留调用以便后续开启水体填面时无需改结构）
      const mp = this._mesh(pp, pi, this.matParcel);
      const mw = this._mesh(wp, wi, this.matWater);
      if (mp) { mp.renderOrder = 1; g.add(mp); }
      if (mw) { mw.renderOrder = 2; g.add(mw); }
      if (mp || mw) this.meshes.set(key, mp || mw);
      const zp = [], zi = [];
      for (const z of pack.zoning || []) segsFromRings(z.rings, Y_GROUND + 0.06, zp);
      this.stats.zoning += (pack.zoning || []).length;
      if (zp.length) {
        const zg = new THREE.BufferGeometry();
        zg.setAttribute('position', new THREE.Float32BufferAttribute(zp, 3));
        zg.computeBoundingSphere();
        const zm = new THREE.LineSegments(zg, this.matZone);
        zm.visible = this.planVisible;
        g.add(zm); this.zMeshes.set(key, zm);
      }
      this.loaded.add(key); this.stats.loaded++;
      this._failed.delete(key);
    } catch (e) {
      this.stats.errors++;
      this._failed.set(key, nowMs());
      if (d && this.files.get(c.file) === d) this.files.delete(c.file);
      if (this.stats.errors <= 5) console.warn('[urbanFull] GroundLayer 块加载失败: ' + key, e);
    }
    finally { this.loading.delete(key); }
  }
  _unload(key) {
    const z = this.zMeshes.get(key);
    if (z) { z.geometry.dispose(); z.parent && z.parent.remove(z); this.zMeshes.delete(key); }
    const g = this.groups.get(key);
    if (g) {
      // 地块/水体网格用的是各自独立的 geometry（材质才是共享的），可安全 dispose。
      for (const ch of g.children.slice()) {
        if (ch.geometry && ch.geometry.dispose) ch.geometry.dispose();
        g.remove(ch);
      }
      // [2026-12-14] 同基类：group 必须一起摘掉，否则 scene.children 无界增长。
      this.scene.remove(g); this.groups.delete(key);
    }
    this.meshes.delete(key); this.loaded.delete(key);
  }
  setPlan(on) {
    this.planVisible = !!on;
    for (const z of this.zMeshes.values()) z.visible = this.planVisible;
  }
}

class LineLayer extends Layer {
  constructor(scene, manifest, color, opts = {}) {
    super(scene, manifest, color, opts);
    // 基类按通用色建的材质在这里用不到 —— 先释放再换成道路/运河专用色，避免一次性材质泄漏。
    if (this.mat && this.mat.dispose) this.mat.dispose();
    this.mat = new THREE.LineBasicMaterial({ color: 0x4a5058, transparent: true, opacity: 0.75, depthWrite: false });
    this.stats = { lines: 0, loaded: 0, errors: 0 };
  }
  collect(pack, pos) {
    for (const r of pack.road || []) segsFromPolyline(r.pts, Y_LINE, pos);
    for (const c of pack.canal || []) segsFromPolyline(c.pts, Y_LINE + 0.01, pos);
  }
}

class PointLayer {
  constructor(scene, manifest, opts = {}) {
    this.scene = scene; this.manifest = manifest; this.base = opts.base || './data/';
    this.radius = opts.radius || 2000;
    this.groups = new Map(); this.files = new Map(); this.byKey = new Map();
    this.loaded = new Set(); this.loading = new Set(); this.meshes = new Map();
    this.maxChunks = opts.maxChunks || 24;
    this.matJ = new THREE.MeshBasicMaterial({ color: 0x9aa4ae });
    this.matP = new THREE.MeshBasicMaterial({ color: 0xd8b25a });
    this.geo = new THREE.BoxGeometry(2.2, 0.6, 2.2);   // 块间共享：_unload 绝不能 dispose 它
    this.stats = { junction: 0, permit: 0, loaded: 0, errors: 0 };
    const chunks = manifest.chunks || [];
    for (const c of chunks) this.byKey.set(c.key, c);
    this.chunks = chunks;
    const boxes = new Float64Array(chunks.length * 4);
    fillBoxes(boxes, chunks, manifest.chunkSize || 1000);
    this._boxes = boxes;
    this._d2s = new Float64Array(chunks.length);
    this._cand = []; this._keep = new Set(); this._keepFiles = new Set();
    this._pending = []; this._failed = new Map();
    this._scanX = NaN; this._scanZ = NaN; this._scanR2 = -1; this._scanAt = 0;
    this._cmp = (a, b) => this._d2s[a] - this._d2s[b];
    this._m4 = new THREE.Matrix4();   // 复用：原实现在 load() 的 mk() 里每块 new 一个
  }
  _group(key) {
    let g = this.groups.get(key);
    if (!g) { const c = this.byKey.get(key); if (!c) return null;
      g = new THREE.Group(); g.name = 'pts:' + key; this.groups.set(key, g); this.scene.add(g); }
    return g;
  }
  _unload(key) {
    const arr = this.meshes.get(key) || [];
    for (const m of arr) {
      if (m.parent) m.parent.remove(m);
      // [2026-12-14] 旧实现 `m.geometry.dispose()` 把块间共享的 this.geo 释放掉了，
      // 之后每个新块都在用一份已 dispose 的几何（VBO 反复重建）。
      // InstancedMesh.dispose() 只释放实例矩阵缓冲，正是这里该做的。
      if (typeof m.dispose === 'function') m.dispose();
    }
    const g = this.groups.get(key);
    if (g) { this.scene.remove(g); this.groups.delete(key); }
    this.meshes.delete(key); this.loaded.delete(key);
  }
  async load(key) {
    if (this.loaded.has(key) || this.loading.has(key)) return;
    const c = this.byKey.get(key); if (!c) return;
    this.loading.add(key);
    let d = null;
    try {
      d = fetchFileCached(this.files, this.base, c.file);
      const pack = (await d)[key] || {};
      const g = this._group(key); if (!g) return;
      const out = [];
      const m4 = this._m4;
      const mk = (arr, mat) => {
        if (!arr || !arr.length) return;
        const im = new THREE.InstancedMesh(this.geo, mat, arr.length);
        for (let i = 0; i < arr.length; i++) { const p = arr[i]; m4.makeTranslation(p.x, Y_POINT, p.z); im.setMatrixAt(i, m4); }
        im.instanceMatrix.needsUpdate = true;
        im.frustumCulled = true;
        im.userData = { key, count: arr.length };
        g.add(im); out.push(im);
      };
      mk(pack.junction, this.matJ); mk(pack.permit, this.matP);
      this.stats.junction += (pack.junction || []).length;
      this.stats.permit += (pack.permit || []).length;
      if (out.length) this.meshes.set(key, out);
      this.loaded.add(key); this.stats.loaded++;
      this._failed.delete(key);
    } catch (e) {
      this.stats.errors++;
      this._failed.set(key, nowMs());
      if (d && this.files.get(c.file) === d) this.files.delete(c.file);
      if (this.stats.errors <= 5) console.warn('[urbanFull] PointLayer 块加载失败: ' + key, e);
    }
    finally { this.loading.delete(key); }
  }
  _box(c) {
    const sp = this.manifest.chunkSize || 1000;
    const p = String(c.key).split(',');
    const x0 = (+p[0]) * sp, z0 = (+p[1]) * sp;
    return [x0, x0 + sp, z0, z0 + sp];
  }
  _d2(c, x, z) {
    const b = this._box(c);
    const dx = x < b[0] ? b[0] - x : (x > b[1] ? x - b[1] : 0);
    const dz = z < b[2] ? b[2] - z : (z > b[3] ? z - b[3] : 0);
    return dx * dx + dz * dz;
  }
  update(cam, radius = this.radius) {
    const r2 = radius * radius;
    const now = nowMs();
    if (this._pending.length === 0 && this._scanR2 === r2) {
      const dx0 = cam.x - this._scanX, dz0 = cam.z - this._scanZ;
      const thr = Math.max(48, radius * 0.08);
      if (dx0 * dx0 + dz0 * dz0 < thr * thr &&
          (this._failed.size === 0 || (now - this._scanAt) < RETRY_MS)) return this._pending;
    }
    const chunks = this.chunks, boxes = this._boxes, d2s = this._d2s, cand = this._cand;
    cand.length = 0;
    for (let i = 0, n = chunks.length; i < n; i++) {
      const o = i * 4;
      const bx0 = boxes[o], bx1 = boxes[o + 1], bz0 = boxes[o + 2], bz1 = boxes[o + 3];
      const dx = cam.x < bx0 ? bx0 - cam.x : (cam.x > bx1 ? cam.x - bx1 : 0);
      const dz = cam.z < bz0 ? bz0 - cam.z : (cam.z > bz1 ? cam.z - bz1 : 0);
      const d2 = dx * dx + dz * dz;
      if (d2 <= r2) { d2s[i] = d2; cand.push(i); }
    }
    // [2026-12-14] 旧实现没有排序就直接 slice(0, maxChunks) → 装的是 manifest 顺序的
    // 前 N 块，而不是离相机最近的 N 块（与"只装最近 maxChunks 块"的注释不符）。
    cand.sort(this._cmp);
    const keep = this._keep; keep.clear();
    const limit = Math.min(this.maxChunks, cand.length);
    const pending = [];
    for (let i = 0; i < limit; i++) {
      const k = chunks[cand[i]].key;
      keep.add(k);
      if (this.loaded.has(k) || this.loading.has(k)) continue;
      const t = this._failed.get(k);
      if (t !== undefined && (now - t) < RETRY_MS) continue;
      pending.push(k);
    }
    for (const [k, g] of this.groups) {
      const on = keep.has(k);
      if (g.visible !== on) g.visible = on;
      if (!on) this._unload(k);
    }
    keep.clear();
    pruneFiles(this);
    if (this._failed.size > 4096) this._failed.clear();
    this._pending = pending;
    this._scanX = cam.x; this._scanZ = cam.z; this._scanR2 = r2; this._scanAt = now;
    return pending;
  }
}

/* ---------------------------------------------------------------- 沥青路面层
   全量 116,464 条真实道路中心线 → 条带网格，半宽 5.5m 双向车道，合批一个 draw。 */
const ROAD_V = `
varying vec2 vUv;
varying vec3 vWorld;
attribute vec2 aUv;
void main(){
  vec4 wp = modelMatrix * vec4(position,1.0);
  vWorld = wp.xyz; vUv = aUv;
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;
const ROAD_F = `
precision highp float;
uniform vec3 uSunColor, uSkyColor, uFogColor, uCam;
uniform float uFogDensity, uExposure;
varying vec2 vUv;
varying vec3 vWorld;
float h21(vec2 p){ vec3 q=fract(vec3(p.xyx)*0.1031); q+=dot(q,q.yzx+33.33); return fract((q.x+q.y)*q.z); }
void main(){
  float u = vUv.x, v = vUv.y;
  vec3 c = vec3(0.060,0.064,0.070) + (h21(floor(vec2(u*180.0, v*2.0))) - 0.5) * 0.018;
  float edge = smoothstep(0.05,0.032,u) + smoothstep(0.95,0.968,u);
  float dash = step(0.5, fract(v/14.0));
  float center = smoothstep(0.020,0.010,abs(u-0.5)) * dash;
  vec3 lc = vec3(0.70,0.69,0.64);
  c = mix(c, lc, clamp(edge,0.0,1.0)*0.85);
  c = mix(c, lc, center*0.8);
  vec3 col = c * (uSkyColor*0.62 + uSunColor*0.34);
  float d = length(uCam - vWorld);
  col = mix(col, uFogColor, clamp(1.0 - exp(-pow(uFogDensity*d,2.0)),0.0,1.0));
  gl_FragColor = vec4(col*uExposure, 1.0);
}`;

class RoadLayer {
  constructor(scene, manifest, opts = {}) {
    this.scene = scene; this.base = opts.base || './data/';
    this.radius = opts.radius || 1400; this.maxChunks = opts.maxChunks || 40;
    this.groups = new Map(); this.byKey = new Map(); this.files = new Map();
    this.loaded = new Set(); this.loading = new Set(); this.meshes = new Map();
    this.stats = { chunks: 0, roads: 0, loaded: 0, errors: 0 };
    this.mat = new THREE.ShaderMaterial({
      vertexShader: ROAD_V, fragmentShader: ROAD_F,
      uniforms: {
        uSunColor: { value: new THREE.Color(0xfff2dd) },
        uSkyColor: { value: new THREE.Color(0xbcd6f5) },
        uFogColor: { value: new THREE.Color(0xa9bccd) },
        uCam: { value: new THREE.Vector3() },
        uFogDensity: { value: 0.0008 },
        uExposure: { value: 1.0 },
      },
    });
    const chunks = manifest.chunks || [];
    for (const c of chunks) this.byKey.set(c.key, c);
    this.stats.chunks = this.byKey.size;
    this.chunks = chunks;
    // [2026-12-14] 预取每块中心：旧实现直接读 c.cx/c.cz，manifest 若不含 cx/cz
    // 则距离变 NaN → 该块永远进不了 want（整条道路层静默失效）且无任何日志。
    // 这里缺失时用 chunk key × chunkSize 的 AABB 中心兜底。
    const sp = manifest.chunkSize || 1000;
    const cxs = new Float64Array(chunks.length), czs = new Float64Array(chunks.length);
    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i];
      let cx = c.cx, cz = c.cz;
      if (typeof cx !== 'number' || typeof cz !== 'number' || !isFinite(cx) || !isFinite(cz)) {
        const p = String(c.key).split(',');
        cx = (+p[0]) * sp + sp / 2; cz = (+p[1]) * sp + sp / 2;
      }
      cxs[i] = cx; czs[i] = cz;
    }
    this._cxs = cxs; this._czs = czs;
    this._d2s = new Float64Array(chunks.length);
    this._cand = []; this._keep = new Set(); this._keepFiles = new Set();
    this._pending = []; this.failed = new Map();   // failed: key -> 上次失败时间（退避 5s）
    this._scanX = NaN; this._scanZ = NaN; this._scanR2 = -1; this._scanAt = 0;
    this._cmp = (a, b) => this._d2s[a] - this._d2s[b];
  }
  update(cam) {
    const radius = this.radius;
    const r2 = radius * radius;
    const now = nowMs();
    if (this._pending.length === 0) {
      const dx0 = cam.x - this._scanX, dz0 = cam.z - this._scanZ;
      const thr = Math.max(48, radius * 0.08);
      if (this._scanR2 === r2 && dx0 * dx0 + dz0 * dz0 < thr * thr &&
          (this.failed.size === 0 || (now - this._scanAt) < RETRY_MS)) return this._pending;
    }
    const cand = this._cand, d2s = this._d2s, cxs = this._cxs, czs = this._czs;
    cand.length = 0;
    for (let i = 0, n = this.chunks.length; i < n; i++) {
      const dx = cxs[i] - cam.x, dz = czs[i] - cam.z, d2 = dx * dx + dz * dz;
      if (d2 > r2) continue;
      d2s[i] = d2; cand.push(i);
    }
    cand.sort(this._cmp);
    const keep = this._keep; keep.clear();
    // 只装最近 maxChunks 块，避免网络风暴（半径 1.4km 有 150+ 块）。
    const limit = Math.min(this.maxChunks, cand.length);
    const pending = [];
    for (let i = 0; i < limit; i++) {
      const k = this.chunks[cand[i]].key;
      keep.add(k);
      if (this.loaded.has(k) || this.loading.has(k)) continue;
      const t = this.failed.get(k);
      if (t !== undefined && (now - t) < RETRY_MS) continue;
      pending.push(k);
    }
    for (const [k, g] of this.groups) {
      const on = keep.has(k);
      if (g.visible !== on) g.visible = on;
      if (!on) { if (this.meshes.has(k)) this._unload(k); else this.loaded.delete(k); }
    }
    keep.clear();
    pruneFiles(this);
    if (this.failed.size > 4096) this.failed.clear();
    this._pending = pending;
    this._scanX = cam.x; this._scanZ = cam.z; this._scanR2 = r2; this._scanAt = now;
    // 兼容旧行为：自己触发加载（外部再调 load 会被守卫拦住，不会重复建几何）
    for (let i = 0; i < pending.length; i++) this.load(pending[i]);
    // [2026-12-14] 旧实现 return 一个 number（未加载块计数），而 UrbanFull.update() 按
    // 数组使用（pending.length / pending.slice / pending.map）→ 每帧 TypeError，
    // 该帧起道路层之后的图层全部停止更新。现在统一返回"待加载 key 数组"。
    return pending;
  }
  async load(key) {
    // [2026-12-14] 补上重入守卫：旧实现没有它，与 update() 内部触发叠加时
    // 同一块会被建两次 geometry + 两次 mesh（第一次的直接泄漏成孤儿几何）。
    if (this.loaded.has(key) || this.loading.has(key)) return;
    const c = this.byKey.get(key); if (!c) return;
    this.loading.add(key);
    let d = null;
    try {
      d = fetchFileCached(this.files, this.base, c.file);
      const pack = (await d)[key] || {};
      const roads = pack.road || [];
      if (!roads.length) { this.loaded.add(key); return; }
      const pos = [], uv = [], idx = [];
      let vb = 0, n = 0;
      for (const r of roads) {
        const pts = r.pts; if (!pts || pts.length < 2) continue;
        let acc = 0;
        const base = vb;
        for (let i = 0; i < pts.length; i++) {
          const p = pts[i];
          const pr = pts[Math.max(0, i - 1)], nx2 = pts[Math.min(pts.length - 1, i + 1)];
          let tx = nx2[0] - pr[0], tz = nx2[1] - pr[1];
          const tl = Math.hypot(tx, tz) || 1; tx /= tl; tz /= tl;
          const nx = -tz, nz = tx, hw = 5.5;
          if (i) acc += Math.hypot(p[0] - pts[i - 1][0], p[1] - pts[i - 1][1]) || 2;
          pos.push(p[0] - nx * hw, Y_LINE + 0.05, p[1] - nz * hw,
                   p[0] + nx * hw, Y_LINE + 0.05, p[1] + nz * hw);
          uv.push(0, acc, 1, acc);
          if (i) { const a = base + (i - 1) * 2, b = base + i * 2; idx.push(a, a + 1, b, a + 1, b + 1, b); }
        }
        vb += pts.length * 2; n++;
      }
      if (!idx.length) { this.loaded.add(key); return; }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      g.setAttribute('aUv', new THREE.Float32BufferAttribute(uv, 2));
      g.setIndex(idx);
      // ROAD_F 是手写着色（自发光式着色，不吃灯光/法线）→ 原来的 computeVertexNormals()
      // 白算一条 normal 属性并常驻显存，直接移除。
      g.computeBoundingSphere();
      const m = new THREE.Mesh(g, this.mat);
      m.name = 'road:' + key;
      // [2026-12-14] 整块合批几何已有有效包围球 → 打开视锥剔除；
      // 只有包围球非有限时才回退不剔除，避免误剔除/NaN 剔除。
      const bs = g.boundingSphere;
      m.frustumCulled = !!(bs && isFinite(bs.radius) &&
        isFinite(bs.center.x) && isFinite(bs.center.y) && isFinite(bs.center.z) && bs.radius > 0);
      m.userData = { derived: 'real_centerline', halfWidthM: 5.5, roads: n };
      let grp = this.groups.get(key);
      if (!grp) { grp = new THREE.Group(); grp.name = 'roads:' + key; this.groups.set(key, grp); this.scene.add(grp); }
      grp.add(m); this.meshes.set(key, m);
      this.loaded.add(key); this.stats.roads += n; this.stats.loaded = this.loaded.size;
      this.failed.delete(key);
    } catch (e) {
      this.stats.errors++;
      // 旧实现把失败块永久拉黑（failed 只增）→ 网络一次抖动就永缺一块。
      // 现在只记录时间戳，退避 5s 后允许重试。
      this.failed.set(key, nowMs());
      if (d && this.files.get(c.file) === d) this.files.delete(c.file);
      if (this.stats.errors <= 5) console.warn('[urbanFull] RoadLayer 块加载失败: ' + key, e);
    }
    finally { this.loading.delete(key); }
  }
  _unload(key) {
    const m = this.meshes.get(key);
    if (m) { m.geometry.dispose(); m.parent && m.parent.remove(m); this.meshes.delete(key); }
    const grp = this.groups.get(key);
    if (grp) { this.scene.remove(grp); this.groups.delete(key); }
    this.loaded.delete(key);
  }
  _pruneFiles() { pruneFiles(this); }
  setCam(cam) {
    if (!this.mat || !this.mat.uniforms) return;
    this.mat.uniforms.uCam.value.set(cam.x, cam.y, cam.z);
  }
}

/* ------------------------------------------------------------------
 * 街道近景陈设层（StreetPropLayer）
 * 落点 100% 派生自真实 urban_lines 道路折线（路口/转角也由折线计算；
 * urban_points 分块存在 key 与坐标不对齐，故不用于落点）；
 * 几何为程序化低多边形（零贴图 / 零外部资源），每件都有立体轮廓。
 * 与 GroundLayer / RoadLayer / PointLayer 完全解耦：不进 this.layers，
 * 因此不影响既有三层诊断与每帧并发调度；自己按相机半径装载最近块，
 * 全层固定 9 个 InstancedMesh（7 类街具 + 1 车辆细节 + 1 合并标线；desktop 9 draw calls）。
 * ------------------------------------------------------------------ */
const STREET_PROP_KINDS = ['lamp', 'bench', 'palm', 'signal', 'sign', 'bin', 'car'];
const STREET_PROP_CAPS = { lamp: 180, bench: 90, palm: 240, signal: 80, sign: 80, bin: 120, car: 90 };
const STREET_PROP_CAPS_MOBILE = { lamp: 90, bench: 45, palm: 120, signal: 40, sign: 40, bin: 60, car: 45 };
// 每个 1km 块内每类的候选上限：避免路网密集区一次生成成千上万条记录
const STREET_PROP_QUOTA = { lamp: 90, bench: 50, palm: 60, signal: 12, sign: 12, bin: 45, car: 70 };
// 车漆高对比四色：白 / 红 / 蓝 / 黄，逐实例通过 instanceColor 指定。
const CAR_PAINT = [
  new THREE.Color(0xf4f3ec), new THREE.Color(0xd84636),
  new THREE.Color(0x2f6fb5), new THREE.Color(0xf0c23c),
];
const STREET_PROP_Y = Y_LINE + 0.06;
// 道路标线：单个 InstancedMesh，全部落点来自真实 urban_lines 折线
const ROAD_MARK_Y = Y_LINE + 0.08;          // 0.16：高于道路条带 0.13，避免贴地闪烁
const ROAD_MARK_YELLOW = 0xf2c743;
const ROAD_MARK_WHITE = 0xf2f0e6;
const ROAD_MARK_CAP = 1400;                 // 桌面单帧标线上限（移动端 700）
const ROAD_MARK_CAP_MOBILE = 700;
const ROAD_MARK_PER_CHUNK = 520;            // 单块候选上限（移动端 260）
const ROAD_MARK_PER_CHUNK_MOBILE = 260;

/** 顶点色三角网格小工具：手写三角，浏览器/Node 得到完全一致的几何。 */
function propBuilder() {
  const P = [], N = [], C = [], colors = new Map();
  const col = (hex) => {
    let c = colors.get(hex);
    if (!c) { c = new THREE.Color(hex); colors.set(hex, c); }
    return c;
  };
  const tri = (a, b, c, hex) => {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1; nx /= len; ny /= len; nz /= len;
    const k = col(hex);
    P.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    for (let i = 0; i < 3; i++) { N.push(nx, ny, nz); C.push(k.r, k.g, k.b); }
  };
  const quad = (a, b, c, d, hex) => { tri(a, b, c, hex); tri(a, c, d, hex); };
  const box = (cx, cy, cz, sx, sy, sz, hex) => {
    const x0 = cx - sx / 2, x1 = cx + sx / 2;
    const y0 = cy - sy / 2, y1 = cy + sy / 2;
    const z0 = cz - sz / 2, z1 = cz + sz / 2;
    quad([x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1], hex);
    quad([x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [x0, y0, z0], hex);
    quad([x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], hex);
    quad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], hex);
    quad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], hex);
    quad([x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], hex);
  };
  /** 棱柱：底面 y0、顶面 y0+h，底半径 r0 / 顶半径 r1 */
  const prism = (cx, y0, cz, r0, r1, h, sides, sideHex, topHex) => {
    const ring = (r, y) => {
      const out = [];
      for (let i = 0; i < sides; i++) {
        const a = i * Math.PI * 2 / sides;
        out.push([cx + Math.cos(a) * r, y, cz + Math.sin(a) * r]);
      }
      return out;
    };
    const lo = ring(r0, y0), hi = ring(r1, y0 + h);
    for (let i = 0; i < sides; i++) {
      const j = (i + 1) % sides;
      quad(lo[i], hi[i], hi[j], lo[j], sideHex);
      tri([cx, y0 + h, cz], hi[j], hi[i], topHex === undefined ? sideHex : topHex);
    }
  };
  const finish = () => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(N, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(C, 3));
    g.computeBoundingSphere();
    g.userData = { procedural: true, source: 'urban_lines+urban_points', triangles: P.length / 9 };
    return g;
  };
  return { tri, quad, box, prism, finish };
}

/** 七类街具的合并几何：局部原点贴地，+Z 为沿路前进方向。 */
function makeStreetPropGeometries() {
  const G = {};
  { // 弧形悬臂路灯：底座 + 6 边灯杆 + 三段弯臂 + 暖白灯头
    const b = propBuilder(), pole = 0x545b63, glow = 0xffe3a6, cap = 0x333941;
    b.prism(0, 0, 0, 0.30, 0.24, 0.28, 6, 0x3a4048, cap);
    b.prism(0, 0.24, 0, 0.14, 0.09, 6.8, 6, pole, cap);
    for (let i = 0; i < 4; i++) b.box(0, 6.92 + i * 0.13 - i * i * 0.04, 0.45 + i * 0.52, 0.11, 0.11, 0.58, pole);
    b.box(0, 7.38, 2.02, 0.62, 0.10, 0.72, glow);
    b.box(0, 7.46, 2.02, 0.70, 0.07, 0.80, cap);
    G.lamp = b.finish();
  }
  { // 长椅：木座面 + 靠背 + 四腿 + 扶手，侧看仍是明显轮廓
    const b = propBuilder(), wood = 0x8b6238, wood2 = 0x6d4a2b, iron = 0x394047;
    b.box(0, 0.54, 0, 1.62, 0.10, 0.62, wood);
    b.box(0, 0.62, -0.06, 1.62, 0.04, 0.48, wood2);
    b.box(0, 0.98, -0.31, 1.62, 0.72, 0.10, wood);
    b.box(0, 1.30, -0.31, 1.62, 0.10, 0.14, wood2);
    for (const x of [-0.66, 0.66]) {
      b.box(x, 0.27, -0.22, 0.12, 0.54, 0.12, iron);
      b.box(x, 0.27, 0.22, 0.12, 0.54, 0.12, iron);
      b.box(x, 0.82, 0.00, 0.10, 0.08, 0.62, iron);
      b.box(x, 1.03, -0.28, 0.10, 0.54, 0.10, iron);
    }
    G.bench = b.finish();
  }
  { // 棕榈：微弯棱柱树干 + 8 片下垂羽叶（双面材质，近景不成一根线）
    const b = propBuilder(), H = 10.2, SEG = 6, SIDES = 6;
    const ring = (t) => {
      const y = t * H, r = 0.25 - 0.12 * t + 0.07 * Math.exp(-t * 14);
      const x = 0.72 * t * t;
      return { x, y, r };
    };
    for (let i = 0; i < SEG; i++) {
      const a = ring(i / SEG), c = ring((i + 1) / SEG);
      b.prism(a.x, a.y, 0, a.r, c.r, c.y - a.y, SIDES, i % 2 ? 0x8d6a43 : 0xa68155, 0x77583a);
    }
    const top = ring(1);
    for (let f = 0; f < 8; f++) {
      const ang = f * Math.PI / 4, ca = Math.cos(ang), sa = Math.sin(ang);
      const len = 3.4 + (f % 3) * 0.32, c = f % 2 ? 0x4f9147 : 0x347238;
      const pt = (t, w) => [
        top.x + ca * (0.2 + len * t) - sa * w,
        top.y + 0.55 * t - 2.0 * t * t - Math.abs(w) * 0.55,
        sa * (0.2 + len * t) + ca * w,
      ];
      for (let s = 0; s < 4; s++) {
        const t0 = s / 4, t1 = (s + 1) / 4, w = 0.58 * (1 - t1);
        b.quad(pt(t0, -0.07), pt(t0, 0.07), pt(t1, 0.07), pt(t1, -0.07), c);
        b.tri(pt(t1, 0.03), pt(Math.max(0, t1 - 0.22), 0.03), pt(t1 - 0.10, w), c);
        b.tri(pt(t1, -0.03), pt(t1 - 0.10, -w), pt(Math.max(0, t1 - 0.22), -0.03), c);
      }
    }
    G.palm = b.finish();
  }
  { // 信号灯：柱 + 横臂 + 三色灯箱 + 行人灯
    const b = propBuilder(), pole = 0x414950, dark = 0x202429;
    b.prism(0, 0, 0, 0.20, 0.16, 0.20, 6, 0x333941, pole);
    b.prism(0, 0.18, 0, 0.11, 0.09, 4.9, 6, pole, dark);
    b.box(0, 5.02, 0.78, 0.13, 0.13, 1.55, pole);
    b.box(0, 4.60, 1.48, 0.52, 1.38, 0.44, dark);
    b.box(0, 5.02, 1.71, 0.25, 0.25, 0.06, 0xe5523e);
    b.box(0, 4.60, 1.71, 0.25, 0.25, 0.06, 0xe8bf42);
    b.box(0, 4.18, 1.71, 0.25, 0.25, 0.06, 0x4bbc6a);
    b.box(0, 3.30, 0.10, 0.30, 0.62, 0.28, dark);
    b.box(0, 3.46, 0.25, 0.16, 0.16, 0.04, 0xef7a5d);
    G.signal = b.finish();
  }
  { // 路牌：细柱 + 蓝底白箭头，双面可见
    const b = propBuilder(), pole = 0x697279, blue = 0x275b86, white = 0xf2f2e8;
    b.prism(0, 0, 0, 0.14, 0.11, 0.16, 6, 0x4a525a, pole);
    b.prism(0, 0.14, 0, 0.075, 0.065, 3.05, 6, pole, pole);
    b.box(0, 3.42, 0, 2.55, 0.84, 0.11, blue);
    b.box(-0.35, 3.42, 0.062, 1.20, 0.11, 0.03, white);
    b.tri([0.35, 3.42, 0.062], [1.02, 3.66, 0.062], [1.02, 3.18, 0.062], white);
    b.box(-0.35, 3.42, -0.062, 1.20, 0.11, 0.03, white);
    b.tri([0.35, 3.42, -0.062], [1.02, 3.18, -0.062], [1.02, 3.66, -0.062], white);
    G.sign = b.finish();
  }
  { // 垃圾桶：8 边桶身 + 盖沿 + 竖纹
    const b = propBuilder(), green = 0x317252, dark = 0x24523e;
    b.prism(0, 0.04, 0, 0.31, 0.28, 0.86, 8, green, dark);
    b.prism(0, 0, 0, 0.33, 0.33, 0.06, 8, dark, green);
    b.prism(0, 0.90, 0, 0.35, 0.33, 0.09, 8, 0x408264, dark);
    for (let i = 0; i < 8; i++) {
      const a = i * Math.PI / 4;
      b.box(Math.cos(a) * 0.305, 0.48, Math.sin(a) * 0.305, 0.035, 0.72, 0.035, dark);
    }
    G.bin = b.finish();
  }
  { // 车身：白底，逐实例车漆色由 instanceColor 染成白/红/蓝/黄。4.4×1.9×1.45m。
    const b = propBuilder(), paintBase = 0xffffff;
    b.box(0, 0.66, 0, 1.90, 0.62, 4.40, paintBase);
    b.box(0, 1.08, -0.28, 1.66, 0.56, 2.10, paintBase);
    b.box(0, 1.38, -0.28, 1.72, 0.08, 2.16, paintBase);   // 车顶，顶面 1.42m
    G.carbody = b.finish();
  }
  { // 车窗/车轮/车灯固定高对比色，单独合批，不随车漆染色。
    const b = propBuilder();
    const glass = 0x243644, tire = 0x181b1f, bright = 0xffe9a8,
          tail = 0xff4a3a, trim = 0xc9ced2;
    b.box(0, 1.12, 0.86, 1.52, 0.34, 0.06, glass);        // 前风挡
    b.box(0, 1.12, -1.42, 1.52, 0.34, 0.06, glass);       // 后风挡
    for (const x of [-0.84, 0.84]) {
      b.box(x, 1.10, -0.28, 0.04, 0.34, 1.90, glass);     // 侧窗
      b.box(x * 1.08, 1.02, 0.70, 0.14, 0.10, 0.20, trim); // 后视镜
    }
    for (const x of [-0.96, 0.96]) for (const z of [-1.38, 1.38]) {
      b.box(x, 0.32, z, 0.22, 0.64, 0.70, tire);
      b.box(x, 0.32, z, 0.23, 0.26, 0.26, trim);          // 轮毂亮色
    }
    b.box(-0.62, 0.68, 2.22, 0.38, 0.20, 0.06, bright);   // 前大灯（夜间亮色小面）
    b.box(0.62, 0.68, 2.22, 0.38, 0.20, 0.06, bright);
    b.box(-0.62, 0.68, -2.22, 0.38, 0.16, 0.06, tail);    // 尾灯
    b.box(0.62, 0.68, -2.22, 0.38, 0.16, 0.06, tail);
    b.box(0, 0.60, 2.23, 0.70, 0.14, 0.05, trim);         // 前格栅
    b.box(0, 1.43, -0.28, 0.24, 0.04, 1.80, trim);        // 车顶亮条，总高 1.45m
    G.cardetail = b.finish();
  }
  return G;
}

/** 道路弧长取点：与 urban_lines 的 [x,z] 米坐标一致 */
function propPathLength(pts) {
  let s = 0;
  for (let i = 1; i < pts.length; i++) s += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  return s;
}
function propPathAt(pts, s, total) {
  let acc = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    const seg = Math.hypot(b[0] - a[0], b[1] - a[1]) || 0.0001;
    if (acc + seg >= s || i === pts.length - 1) {
      const t = Math.min(1, Math.max(0, (s - acc) / seg));
      return { x: a[0] + (b[0] - a[0]) * t, z: a[1] + (b[1] - a[1]) * t,
               tx: (b[0] - a[0]) / seg, tz: (b[1] - a[1]) / seg };
    }
    acc += seg;
  }
  return { x: pts[0][0], z: pts[0][1], tx: 1, tz: 0 };
}
/** 折线上离相机最近点的弧长：让道路采样以相机为中心，而不是从道路起点往后数 */
function nearestOnPath(pts, cam) {
  let acc = 0, bestS = 0, bestD2 = Infinity;
  if (!cam || !Number.isFinite(cam.x) || !Number.isFinite(cam.z)) {
    return { s: propPathLength(pts) * 0.5, d2: 0 };
  }
  for (let i = 1; i < pts.length; i++) {
    const ax = pts[i - 1][0], az = pts[i - 1][1], bx = pts[i][0], bz = pts[i][1];
    const dx = bx - ax, dz = bz - az, len = Math.hypot(dx, dz) || 0.0001;
    const t = Math.max(0, Math.min(1, ((cam.x - ax) * dx + (cam.z - az) * dz) / (len * len)));
    const px = ax + dx * t, pz = az + dz * t;
    const d2 = (px - cam.x) * (px - cam.x) + (pz - cam.z) * (pz - cam.z);
    if (d2 < bestD2) { bestD2 = d2; bestS = acc + len * t; }
    acc += len;
  }
  return { s: bestS, d2: bestD2 };
}
/** 从真实道路折线生成一块内的街具候选：相机周边优先，每类受 quota 限制 */
function sampleStreetProps(roads, quota, cam) {
  const out = [], used = Object.create(null);
  const quotaTotal = STREET_PROP_KINDS.reduce((a, k) => a + (quota[k] || 0), 0);
  let usedTotal = 0;
  const add = (kind, x, z, ry, s, extra) => {
    if (!Number.isFinite(x) || !Number.isFinite(z)) return;
    const n = used[kind] || 0;
    if (n >= (quota[kind] || 0)) return;
    used[kind] = n + 1; usedTotal++;
    const rec = { kind, x, z, ry, s: s || 1 };
    if (extra) rec.paint = extra.paint;
    out.push(rec);
  };
  // 道路按“离相机最近点”的距离排序：近处道路先拿配额，远处道路不会把额度占光。
  const items = [];
  for (const r of roads || []) {
    const pts = r && r.pts;
    if (!pts || pts.length < 2) continue;
    const total = propPathLength(pts);
    if (total < 8) continue;
    const near = nearestOnPath(pts, cam);
    if (near.d2 > 1000 * 1000) continue;
    items.push({ r, pts, total, near });
  }
  items.sort((a, b) => a.near.d2 - b.near.d2);
  for (const it of items) {
    if (usedTotal >= quotaTotal) break;
    const { r, pts, total, near } = it, no = r.no | 0;
    // 以最近点为中点向两侧各铺 500m；相机移动到块内别处也有道具。
    const from = Math.max(0, near.s - 500), to = Math.min(total, near.s + 500);
    for (let s = from; s <= to; s += 20) {
      const p = propPathAt(pts, s, total), side = ((s | 0) + no) & 1 ? 1 : -1;
      add('lamp', p.x - p.tz * 6.4 * side, p.z + p.tx * 6.4 * side,
          Math.atan2(p.tx, p.tz) + (side > 0 ? 0 : Math.PI), 1);
    }
    // 棕榈：12m→36m、只在单侧交替落点（约原来 1/3 的配额与更疏的街景），
    // 避免近景“棕榈森林”遮住建筑立面。
    let palmIdx = 0;
    for (let s = from + 6; s <= to; s += 36) {
      const p = propPathAt(pts, s, total);
      const side = (palmIdx++ + no) & 1 ? 1 : -1;
      const nx = -p.tz, nz = p.tx;
      add('palm', p.x + nx * 8.2 * side, p.z + nz * 8.2 * side, (s * 0.13 + no) % 6.283,
          0.90 + ((s | 0) % 5) * 0.03);
    }
    for (let s = from + 12; s <= to; s += 45) {
      const p = propPathAt(pts, s, total), side = (no + (s | 0)) & 1 ? 1 : -1;
      add('bench', p.x - p.tz * 7.4 * side, p.z + p.tx * 7.4 * side,
          Math.atan2(p.tx, p.tz) + (side > 0 ? Math.PI : 0), 1);
    }
    for (let s = from + 25; s <= to; s += 65) {
      const p = propPathAt(pts, s, total), side = (no + (s | 0)) & 1 ? 1 : -1;
      add('bin', p.x - p.tz * 7.0 * side, p.z + p.tx * 7.0 * side, (s + no) % 6.283, 1);
    }
    // 车辆：45m 间距、双向车道；预留 30 个额度给下方的“相机前方补投”。
    const carReserve = 30;
    for (let s = from + 18; s <= to; s += 45) {
      if ((used.car || 0) >= quota.car - carReserve) break;
      const p = propPathAt(pts, s, total), lane = ((s | 0) + no) & 1 ? 2.4 : -2.4;
      const dir = ((s | 0) + no) & 2 ? 1 : -1;
      const paint = CAR_PAINT[((no + (s | 0)) & 3)];
      add('car', p.x - p.tz * lane, p.z + p.tx * lane,
          Math.atan2(p.tx, p.tz) + (dir > 0 ? 0 : Math.PI), 0.96 + ((no % 5) * 0.02), { paint });
    }
  }
  // 相机前方（-Z）150m 补投：用预留额度确保近景有车，而不是只有远处小色块。
  if (cam && Number.isFinite(cam.x) && Number.isFinite(cam.z) && (used.car || 0) < quota.car) {
    const front = [];
    for (const it of items) {
      const from = Math.max(0, it.near.s - 320), to = Math.min(it.total, it.near.s + 320);
      for (let s = from + 9; s <= to; s += 45) {
        const p = propPathAt(it.pts, s, it.total);
        const dx = p.x - cam.x, dz = p.z - cam.z, d2 = dx * dx + dz * dz;
        if (dz < 0 && d2 <= 150 * 150) front.push({ p, d2, s, no: it.r.no | 0 });
      }
    }
    front.sort((a, b) => a.d2 - b.d2);
    for (const c of front) {
      if ((used.car || 0) >= quota.car) break;
      const nx = -c.p.tz, nz = c.p.tx;
      const lane = ((c.s | 0) + c.no) & 1 ? 2.4 : -2.4;
      const x = c.p.x - nx * lane, z = c.p.z - nz * lane;
      let dup = false;
      for (const r of out) {
        if (r.kind !== 'car') continue;
        const ddx = r.x - x, ddz = r.z - z;
        if (ddx * ddx + ddz * ddz < 18 * 18) { dup = true; break; }
      }
      if (dup) continue;
      const dir = ((c.s | 0) + c.no) & 2 ? 1 : -1;
      add('car', x, z, Math.atan2(c.p.tx, c.p.tz) + (dir > 0 ? 0 : Math.PI),
          0.96 + ((c.no % 5) * 0.02), { paint: CAR_PAINT[(c.no + (c.s | 0)) & 3] });
    }
  }
  // 路口/转角全部从真实道路折线派生：urban_points 的分块文件存在
  // key 与坐标不对齐的情况，按 key 关联会把信号灯投到几公里外。
  const crossings = [];
  for (const it of items) {
    const pts = it.pts;
    if (pts.length < 3) continue;
    for (let i = 1; i < pts.length - 1; i++) {
      const ax = pts[i][0] - pts[i - 1][0], az = pts[i][1] - pts[i - 1][1];
      const bx = pts[i + 1][0] - pts[i][0], bz = pts[i + 1][1] - pts[i][1];
      const la = Math.hypot(ax, az), lb = Math.hypot(bx, bz);
      if (la < 2 || lb < 2) continue;
      if ((ax * bx + az * bz) / (la * lb) > 0.93) continue;
      const tx = bx / lb, tz = bz / lb;
      crossings.push({ x: pts[i][0], z: pts[i][1], nx: -tz, nz: tx, ry: Math.atan2(tx, tz) });
    }
  }
  if (cam && Number.isFinite(cam.x) && Number.isFinite(cam.z)) {
    crossings.sort((a, b) => {
      const dx = a.x - cam.x, dz = a.z - cam.z, ex = b.x - cam.x, ez = b.z - cam.z;
      return (dx * dx + dz * dz) - (ex * ex + ez * ez);
    });
  }
  for (const c of crossings) {
    add('signal', c.x + c.nx * 5.2, c.z + c.nz * 5.2, c.ry, 1);
    add('sign', c.x - c.nx * 5.6, c.z - c.nz * 5.6, c.ry + Math.PI / 2, 1);
    if ((used.signal || 0) >= quota.signal && (used.sign || 0) >= quota.sign) break;
  }
  // 兜底：笔直道路也要有路牌与信号灯，取每条路中点补足。
  if ((used.signal || 0) < quota.signal || (used.sign || 0) < quota.sign) {
    for (const it of items) {
      const p = propPathAt(it.pts, it.total * 0.5, it.total), nx = -p.tz, nz = p.tx;
      const ry = Math.atan2(p.tx, p.tz);
      add('signal', p.x + nx * 5.2, p.z + nz * 5.2, ry, 1);
      add('sign', p.x - nx * 5.6, p.z - nz * 5.6, ry + Math.PI / 2, 1);
      if ((used.signal || 0) >= quota.signal && (used.sign || 0) >= quota.sign) break;
    }
  }
  return out;
}

/** 单位贴地条带：X=宽度、Z=长度，实例旋转 ry 后沿真实道路走向铺开。 */
function roadMarkGeometry() {
  const g = new THREE.PlaneGeometry(1, 1);
  g.rotateX(-Math.PI / 2);
  g.userData = { procedural: true, source: 'urban_lines', triangles: 2 };
  return g;
}
/**
 * 从真实道路折线生成标线：黄色中心虚线（3.4m 实 / 5.6m 空）+ 两侧白色边线。
 * 只取相机附近道路，单块受 cap 限制；全部写进一个 InstancedMesh。
 */
function sampleRoadMarkings(roads, cam, cap) {
  const out = [];
  const yellow = new THREE.Color(ROAD_MARK_YELLOW), white = new THREE.Color(ROAD_MARK_WHITE);
  const add = (x, z, ry, w, l, color) => {
    if (out.length >= cap) return;
    out.push({ x, z, ry, w, l, color });
  };
  const items = [];
  for (const r of roads || []) {
    const pts = r && r.pts;
    if (!pts || pts.length < 2) continue;
    const total = propPathLength(pts);
    if (total < 8) continue;
    const near = nearestOnPath(pts, cam);
    if (near.d2 > 1000 * 1000) continue;
    items.push({ pts, total, near });
  }
  items.sort((a, b) => a.near.d2 - b.near.d2);
  for (const it of items) {
    if (out.length >= cap) break;
    const { pts, total, near } = it;
    const from = Math.max(0, near.s - 320), to = Math.min(total, near.s + 320);
    for (let s = from + 2; s <= to; s += 9) {
      const p = propPathAt(pts, s, total);
      add(p.x, p.z, Math.atan2(p.tx, p.tz), 0.16, 3.4, yellow);
    }
    for (let s = from; s <= to; s += 9) {
      const p = propPathAt(pts, s, total), nx = -p.tz, nz = p.tx;
      const ry = Math.atan2(p.tx, p.tz);
      add(p.x + nx * 5.0, p.z + nz * 5.0, ry, 0.10, 9.2, white);
      add(p.x - nx * 5.0, p.z - nz * 5.0, ry, 0.10, 9.2, white);
    }
  }
  return out;
}

class StreetPropLayer {
  constructor(scene, lineManifest, pointManifest, opts = {}) {
    this.scene = scene;
    this.base = opts.base || './data/';
    this.radius = opts.radius || 320;
    this.maxChunks = opts.maxChunks || 6;
    this.lowEnd = !!opts.lowEnd;
    this.caps = this.lowEnd ? STREET_PROP_CAPS_MOBILE : STREET_PROP_CAPS;
    this.group = new THREE.Group();
    this.group.name = 'urban:street_props';
    this.group.userData = { derived: 'real_roads', procedural: true };
    scene.add(this.group);
    this.geo = makeStreetPropGeometries();
    this.mat = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide });
    this.meshes = Object.create(null);
    for (const kind of STREET_PROP_KINDS) {
      // 车辆车身单独用白底几何，instanceColor 才能染出白/红/蓝/黄车漆。
      const geo = kind === 'car' ? this.geo.carbody : this.geo[kind];
      const mesh = new THREE.InstancedMesh(geo, this.mat, this.caps[kind]);
      mesh.name = 'streetprop:' + kind;
      mesh.count = 0;
      mesh.visible = false;
      mesh.frustumCulled = false;   // 按相机半径裁剪，不让默认包围球误剔
      mesh.userData = { kind, capacity: this.caps[kind], procedural: true,
                        triangles: geo.userData.triangles };
      this.group.add(mesh);
      this.meshes[kind] = mesh;
    }
    // 车窗/轮毂/车灯固定高对比色，与车身共用同一批实例矩阵（整层只多 1 draw call）。
    this.carDetailMesh = new THREE.InstancedMesh(this.geo.cardetail, this.mat, this.caps.car);
    this.carDetailMesh.name = 'streetprop:car_details';
    this.carDetailMesh.count = 0;
    this.carDetailMesh.visible = false;
    this.carDetailMesh.frustumCulled = false;
    this.carDetailMesh.userData = { kind: 'car_details', capacity: this.caps.car,
      procedural: true, triangles: this.geo.cardetail.userData.triangles };
    this.group.add(this.carDetailMesh);
    // 道路标线单独一个 InstancedMesh（整层只多 1 draw call），逐实例黄/白着色。
    this.markCap = this.lowEnd ? ROAD_MARK_CAP_MOBILE : ROAD_MARK_CAP;
    this.markCapPerChunk = this.lowEnd ? ROAD_MARK_PER_CHUNK_MOBILE : ROAD_MARK_PER_CHUNK;
    this.markGeo = roadMarkGeometry();
    this.markMat = new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide,
      transparent: true, opacity: 0.96, depthWrite: false,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
    this.markMesh = new THREE.InstancedMesh(this.markGeo, this.markMat, this.markCap);
    this.markMesh.name = 'streetprop:road_markings';
    this.markMesh.count = 0;
    this.markMesh.visible = false;
    this.markMesh.frustumCulled = false;
    this.markMesh.userData = { kind: 'road_marking', capacity: this.markCap,
      procedural: true, source: 'urban_lines', triangles: 2 };
    this.group.add(this.markMesh);
    const lines = (lineManifest && lineManifest.chunks) || [];
    // pointManifest 保留在签名里兼容调用方；其分块坐标与 key 不对齐，故不用于落点。
    this.byKey = new Map();
    for (const c of lines) this.byKey.set(c.key, c);
    this.chunks = lines;
    const sp = (lineManifest && lineManifest.chunkSize) || 1000;
    // [可见性根因] 旧版用块中心判半径：相机在 1km 块边角时距中心 >radius，
    // 整块不加载 → 街道具全不可见。改为与 PointLayer 一致的 AABB 距离判定。
    const boxes = new Float64Array(lines.length * 4);
    fillBoxes(boxes, lines, sp);
    this._boxes = boxes;
    this.files = new Map();
    this.loaded = new Set(); this.loading = new Set(); this.failed = new Map();
    this.records = new Map();
    this.markRecords = new Map();
    this.stats = { loaded: 0, props: 0, markings: 0, errors: 0 };
    this._keep = new Set(); this._cand = []; this._d2s = new Float64Array(lines.length);
    this._scanX = NaN; this._scanZ = NaN; this._scanR2 = -1; this._scanAt = 0;
    this._flushX = NaN; this._flushZ = NaN; this._dirtyFlush = false;
    this._lastCam = null;
    this._m4 = new THREE.Matrix4();
    this._q = new THREE.Quaternion();
    this._pos = new THREE.Vector3();
    this._scl = new THREE.Vector3();
    this._up = new THREE.Vector3(0, 1, 0);
  }
  async load(key, cam) {
    if (this.loaded.has(key) || this.loading.has(key)) return;
    const c = this.byKey.get(key);
    if (!c) return;
    this.loading.add(key);
    let d = null;
    try {
      d = fetchFileCached(this.files, this.base, c.file);
      const pack = (await d)[key] || {};
      const recs = sampleStreetProps(pack.road || [], STREET_PROP_QUOTA, cam);
      const marks = sampleRoadMarkings(pack.road || [], cam, this.markCapPerChunk);
      this.records.set(key, recs);
      this.markRecords.set(key, marks);
      this.loaded.add(key);
      this.stats.loaded = this.loaded.size;
      this.stats.props += recs.length;
      this.stats.markings += marks.length;
      this.failed.delete(key);
      this._dirtyFlush = true;
      // 加载完成立刻上传实例矩阵：QC 传送后只等 550ms，不能等到下一轮 update 才出画。
      if (this._lastCam) this._flush(this._lastCam, this.radius * this.radius);
    } catch (e) {
      this.stats.errors++;
      this.failed.set(key, nowMs());
      if (d && this.files.get(c.file) === d) this.files.delete(c.file);
      if (this.stats.errors <= 3) console.warn('[urbanFull] StreetPropLayer 块加载失败: ' + key, e);
    } finally { this.loading.delete(key); }
  }
  _unload(key) {
    this.records.delete(key);
    this.markRecords.delete(key);
    this.loaded.delete(key);
    this.stats.loaded = this.loaded.size;
  }
  update(cam) {
    if (!cam || !Number.isFinite(cam.x) || !Number.isFinite(cam.z)) return;
    this._lastCam = { x: cam.x, z: cam.z };
    const r2 = this.radius * this.radius, now = nowMs();
    const dx = cam.x - this._scanX, dz = cam.z - this._scanZ;
    if (this._scanR2 !== r2 || dx * dx + dz * dz > 36 * 36 ||
        (this.failed.size && now - this._scanAt > RETRY_MS)) {
      const boxes = this._boxes, d2s = this._d2s, cand = this._cand;
      cand.length = 0;
      for (let i = 0; i < this.chunks.length; i++) {
        const o = i * 4;
        const bx0 = boxes[o], bx1 = boxes[o + 1], bz0 = boxes[o + 2], bz1 = boxes[o + 3];
        const ddx = cam.x < bx0 ? bx0 - cam.x : (cam.x > bx1 ? cam.x - bx1 : 0);
        const ddz = cam.z < bz0 ? bz0 - cam.z : (cam.z > bz1 ? cam.z - bz1 : 0);
        const d2 = ddx * ddx + ddz * ddz;
        if (d2 <= r2) { d2s[i] = d2; cand.push(i); }
      }
      cand.sort((a, b) => d2s[a] - d2s[b]);
      const keep = this._keep; keep.clear();
      const limit = Math.min(this.maxChunks, cand.length), pending = [];
      for (let i = 0; i < limit; i++) {
        const k = String(this.chunks[cand[i]].key);
        keep.add(k);
        if (this.loaded.has(k) || this.loading.has(k)) continue;
        const f = this.failed.get(k);
        if (f !== undefined && now - f < RETRY_MS) continue;
        pending.push(k);
      }
      for (const k of [...this.loaded]) if (!keep.has(k)) this._unload(k);
      keep.clear();
      if (this.files.size > 24) pruneFiles(this);
      this._scanX = cam.x; this._scanZ = cam.z; this._scanR2 = r2; this._scanAt = now;
      for (let i = 0; i < pending.length; i++) this.load(pending[i], cam);
    }
    const fx = cam.x - this._flushX, fz = cam.z - this._flushZ;
    if (this._dirtyFlush || !Number.isFinite(this._flushX) || fx * fx + fz * fz > 36) {
      this._flush(cam, r2);
      this._flushX = cam.x; this._flushZ = cam.z;
      this._dirtyFlush = false;
    }
  }
  _flush(cam, r2) {
    const lists = Object.create(null);
    for (const kind of STREET_PROP_KINDS) lists[kind] = [];
    for (const recs of this.records.values()) {
      for (let i = 0; i < recs.length; i++) {
        const rec = recs[i];
        const dx = rec.x - cam.x, dz = rec.z - cam.z, d2 = dx * dx + dz * dz;
        if (d2 <= r2) lists[rec.kind].push({ rec, d2 });
      }
    }
    const m4 = this._m4, q = this._q, pos = this._pos, scl = this._scl, up = this._up;
    for (const kind of STREET_PROP_KINDS) {
      const list = lists[kind];
      list.sort((a, b) => a.d2 - b.d2);
      const mesh = this.meshes[kind], n = Math.min(this.caps[kind], list.length);
      for (let i = 0; i < n; i++) {
        const rec = list[i].rec;
        q.setFromAxisAngle(up, rec.ry || 0);
        pos.set(rec.x, STREET_PROP_Y, rec.z);
        const s = rec.s || 1;
        scl.set(s, s, s);
        m4.compose(pos, q, scl);
        mesh.setMatrixAt(i, m4);
        if (kind === 'car') {
          mesh.setColorAt(i, rec.paint || CAR_PAINT[0]);
          this.carDetailMesh.setMatrixAt(i, m4);   // 细节与车身完全同姿态
        }
      }
      mesh.count = n;
      mesh.visible = n > 0;
      mesh.instanceMatrix.needsUpdate = true;
      if (kind === 'car' && mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      mesh.userData.visible = n;
    }
    const cn = this.meshes.car.count;
    this.carDetailMesh.count = cn;
    this.carDetailMesh.visible = cn > 0;
    this.carDetailMesh.instanceMatrix.needsUpdate = true;
    this.carDetailMesh.userData.visible = cn;
    // 道路标线：全体候选按距离排序，最近的优先占满容量（相机前方先出画）。
    const markList = [];
    for (const recs of this.markRecords.values()) {
      for (let i = 0; i < recs.length; i++) {
        const rec = recs[i];
        const dx = rec.x - cam.x, dz = rec.z - cam.z, d2 = dx * dx + dz * dz;
        if (d2 <= r2) markList.push({ rec, d2 });
      }
    }
    markList.sort((a, b) => a.d2 - b.d2);
    const mn = Math.min(this.markCap, markList.length);
    for (let i = 0; i < mn; i++) {
      const rec = markList[i].rec;
      q.setFromAxisAngle(up, rec.ry || 0);
      pos.set(rec.x, ROAD_MARK_Y, rec.z);
      scl.set(rec.w, 1, rec.l);
      m4.compose(pos, q, scl);
      this.markMesh.setMatrixAt(i, m4);
      this.markMesh.setColorAt(i, rec.color);
    }
    this.markMesh.count = mn;
    this.markMesh.visible = mn > 0;
    this.markMesh.instanceMatrix.needsUpdate = true;
    if (this.markMesh.instanceColor) this.markMesh.instanceColor.needsUpdate = true;
    this.markMesh.userData.visible = mn;
  }
  dispose() {
    if (this.group.parent) this.group.parent.remove(this.group);
    for (const g of Object.values(this.geo)) g.dispose();
    if (this.mat && this.mat.dispose) this.mat.dispose();
    if (this.markGeo && this.markGeo.dispose) this.markGeo.dispose();
    if (this.markMat && this.markMat.dispose) this.markMat.dispose();
    if (this.carDetailMesh && this.carDetailMesh.dispose) this.carDetailMesh.dispose();
    if (this.markMesh && this.markMesh.dispose) this.markMesh.dispose();
    this.records.clear(); this.markRecords.clear(); this.loaded.clear();
  }
}

export class UrbanFull {
  constructor(scene, camera, opts = {}) {
    this.scene = scene; this.camera = camera; this.base = opts.base || './data/';
    this._opts = opts;   // init() 无参数，街具层开关从这里读
    this.radius = opts.radius || 1500;
    this.layers = []; this.elevation = null; this.ready = false;
    this.stats = { parcels: 0, zoning: 0, water: 0, roads: 0, canals: 0 };
    // [2026-12-14] 低端机降载：默认按设备能力自动探测，可用 opts.lowEnd 显式覆盖。
    this.lowEnd = opts.lowEnd !== undefined ? !!opts.lowEnd : detectLowEnd();
    // 每帧每层最多并发多少个块请求（低端机压到 6，避免几十路并发 fetch 打满主线程/网络）
    this.concurrency = opts.concurrency || (this.lowEnd ? 6 : 14);
    // 贴图各向异性：16× 在低端 GPU 上采样成本高
    this.anisotropy = opts.anisotropy ?? (this.lowEnd ? 4 : 16);
    this._busy = false; this._busyAt = 0;
    this._diag = []; this.diag = this._diag;
    this._cam = { x: 0, z: 0 };   // 复用，避免每帧分配
    this.lastCam = [0, 0];
  }
  async init() {
    const g = async (f) => {
      try {
        const r = await fetch(this.base + f);
        if (!r.ok) { console.warn('[urbanFull] 资源缺失 ' + f + ' → HTTP ' + r.status); return null; }
        return await r.json();
      } catch (e) { console.warn('[urbanFull] 资源读取失败 ' + f, e); return null; }
    };
    const [gm, lm, pm] = await Promise.all([
      g('urban_ground_manifest.json'), g('urban_lines_manifest.json'), g('urban_points_manifest.json')]);
    const rs = this.lowEnd ? 0.7 : 1;   // 低端机装载半径缩到 70%
    if (gm) this.layers.push(new GroundLayer(this.scene, gm, 0x8a8779, {
      base: this.base, radius: Math.min(this.radius, 1400) * rs,
      maxChunks: this.lowEnd ? 12 : 18, anisotropy: this.anisotropy }));
    if (lm) {
      this.roadLayer = new RoadLayer(this.scene, lm, {
        base: this.base, radius: Math.min(this.radius, 1400) * rs,
        maxChunks: this.lowEnd ? 24 : 40 });
      this.layers.push(this.roadLayer);
    }
    if (pm) this.layers.push(new PointLayer(this.scene, pm, {
      base: this.base, radius: this.radius * 1.4 * rs, maxChunks: this.lowEnd ? 10 : 15 }));
    // 近景街具独立成层：不进 layers/diag，避免改变既有三层调度契约。
    // 桌面上 7 个 InstancedMesh（≈880 容量），低端机容量折半、半径缩到 190m。
    if (lm && this._opts.streetProps !== false) {
      this.streetProps = new StreetPropLayer(this.scene, lm, pm, {
        base: this.base, lowEnd: this.lowEnd,
        radius: this.lowEnd ? 190 : 320, maxChunks: this.lowEnd ? 3 : 6 });
    }
    // 全域基底路面：真实地块多边形只覆盖建筑占地，地块之间街道为空。
    try {
      // 全域包围盒（来自全量建筑清单实测）：cx -56.7~19.7km，cz -4.7~78.1km
      const x0 = -56700, x1 = 19700, z0 = -4700, z1 = 78100, pad = 4000;
      const geo = new THREE.PlaneGeometry((x1 - x0) + pad * 2, (z1 - z0) + pad * 2, 96, 96);
      geo.rotateX(-Math.PI / 2);
      // [2026-11-29 沥青修复] 全域街道基底必须是黑沥青柏油路。此前误用浅色铺石
      // PavingStones070（均值~140 的浅灰石头），整个迈阿密地面是石头色、柏油路消失。
      // 改用 ambientCG 实拍 Asphalt025C 三通道（Color+NormalGL+Roughness，2048²），
      // 10m 一周期让沥青颗粒近景可见。并保留 cm 级顶点起伏提供掠射光真实高低。
      const TL2 = new THREE.TextureLoader();
      const REP = ((x1 - x0) + pad * 2) / 10;
      const texAsphalt = TL2.load('./textures/real/acg_Asphalt025C_Color.webp');
      texAsphalt.wrapS = texAsphalt.wrapT = THREE.RepeatWrapping;
      texAsphalt.colorSpace = THREE.SRGBColorSpace;
      texAsphalt.repeat.set(REP, ((z1 - z0) + pad * 2) / 10);
      texAsphalt.anisotropy = this.anisotropy;
      const texAN = TL2.load('./textures/real/acg_Asphalt025C_NormalGL.webp');
      texAN.wrapS = texAN.wrapT = THREE.RepeatWrapping;
      texAN.repeat.copy(texAsphalt.repeat);
      texAN.anisotropy = this.anisotropy;
      const texAR = TL2.load('./textures/real/acg_Asphalt025C_Roughness.webp');
      texAR.wrapS = texAR.wrapT = THREE.RepeatWrapping;
      texAR.repeat.copy(texAsphalt.repeat);
      texAR.anisotropy = this.anisotropy;
      // 顶点微起伏：毫米级正弦叠加，仅提供掠射光下的真实光影，不改可站立高度。
      const gp = geo.getAttribute('position');
      if (gp) {
        for (let i = 0; i < gp.count; i++) {
          const x = gp.getX(i), z = gp.getZ(i);
          gp.setY(i, Math.sin(x * 0.013) * Math.cos(z * 0.011) * 0.045
                    + Math.sin(x * 0.041 + z * 0.037) * 0.018);
        }
        gp.needsUpdate = true;
        geo.computeVertexNormals();
      }
      const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({
        map: texAsphalt, normalMap: texAN, roughnessMap: texAR,
        normalScale: new THREE.Vector2(0.8, 0.8),
        roughness: 0.92, metalness: 0, side: THREE.DoubleSide,
        // [2026-12-13 迈阿密沥青] 这块全域roadbed是玩家脚下最大黑面：源图线性空间死黑。
        // 加自发光补偿到白天真实柏油深灰(~110/255)，保留颗粒与法线立体感。
        emissive: new THREE.Color(0xcfcfcf), emissiveMap: texAsphalt, emissiveIntensity: 1.15,
      }));
      mesh.position.set((x0 + x1) / 2, 0.02, (z0 + z1) / 2);
      mesh.name = 'urban:roadbed';
      mesh.renderOrder = -1;
      // 72km×83km 的整块平面：包围球必然与任何视锥相交，剔除计算纯属浪费 → 保留 false。
      mesh.frustumCulled = false;
      this.scene.add(mesh);
      this.roadbed = mesh;
    } catch (e) { console.warn('[urbanFull] 基底路面构建失败（不阻断主流程）', e); }
    // 高程 958×1077（约 103 万个数）：一次性常驻。低端机如需进一步省内存，
    // 由调用方在 opts 里控制（此处保持原有行为，不静默跳过数据）。
    this.elevation = await g('elevation.json');
    this.ready = true;
    return this.state();
  }
  async update(camPos) {
    if (!this.ready) return;
    // 街具层是同步、轻量、自治的：必须在重入节流之前刷新，否则传送后 4s 内的
    // update 会被 _busy 直接 return，近景道具仍停在旧相机位置（QC 只等 550ms）。
    if (this.streetProps) this.streetProps.update(camPos);
    // [2026-12-14] 防重入：上一轮加载链（网络 await）未收尾时不再开新的一轮，
    // 否则每帧都会堆一串 promise 并重复跑三层的全量扫描。超过 4s 强制放行防卡死。
    const now = nowMs();
    if (this._busy && (now - this._busyAt) < 4000) return;
    this._busy = true; this._busyAt = now;
    try {
      const cam = this._cam; cam.x = camPos.x; cam.z = camPos.z;
      this.lastCam[0] = Math.round(cam.x); this.lastCam[1] = Math.round(cam.z);
      const diag = this._diag; diag.length = 0;
      if (this.roadLayer) this.roadLayer.setCam(camPos);
      for (let i = 0; i < this.layers.length; i++) {
        const L = this.layers[i];
        const pending = L.update(cam) || [];
        diag.push({ want: pending.length + L.loaded.size, pend: pending.length, loaded: L.loaded.size });
        if (pending.length) {
          const q = pending.slice(0, this.concurrency);
          await Promise.all(q.map(k => L.load(k)));
        }
      }
      this.diag = diag;
    } finally { this._busy = false; }
  }
  /** 卸载近景街具层（切换关卡时用）；原三层资源仍由各自图层管理。 */
  disposeStreetProps() {
    if (this.streetProps) { this.streetProps.dispose(); this.streetProps = null; }
  }
  setPlanVisible(on) {
    for (const L of this.layers) if (L.setPlan) L.setPlan(on);
    this.planVisible = !!on;
    return this.planVisible;
  }
  state() {
    const s = this.stats;
    return {
      brand: 'NOVA.urban.full', ready: this.ready,
      lowEnd: this.lowEnd,
      layers: this.layers.map(L => ({
        chunks: L.byKey.size, loaded: L.loaded.size,
        lines: L.stats ? Math.round(L.stats.lines || 0) : undefined,
        junction: L.stats && L.stats.junction, permit: L.stats && L.stats.permit,
        errors: L.stats && L.stats.errors,
      })),
      elevationRows: this.elevation ? this.elevation.rows : 0,
      elevationCols: this.elevation ? this.elevation.cols : 0,
    };
  }
}

export async function mountUrbanFull(scene, camera, opts = {}) {
  const u = new UrbanFull(scene, camera, opts);
  const st = await u.init();
  console.log('[urbanFull]', st);
  if (typeof window !== 'undefined') window.__setPlanLines = (on) => u.setPlanVisible(on);
  return u;
}
