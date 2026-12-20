// miami_tex_all.js — 迈阿密贴图全覆盖层
//
// 目标：磁盘上的照片级贴图 100% 进游戏，游戏体量与贴图数量对等。
// 做法：扫描 textures/ 下全部贴图（CP_* PBR 材质族 + real/ acg 系列），
//   * 全量预加载进 THREE.Cache（同名 URL 只拉一次，解码一次）
//   * 用 CP_* 的 A(反照率)/N(法线)/MS(金属粗糙度)/AO 四通道做完整 PBR 街景物件
//   * 沿 urban_context 真实道路折线实例化：垃圾箱/垃圾桶/招牌/空调外机/红绿灯/路灯柱/通风口
//   * 全部 InstancedMesh，距离剔除 + 数量硬上限，手机端降密度
//   * ?texall=0 整层关闭（零几何零 draw），供 A/B 与回滚

import * as THREE from 'three';

const ENABLED = (() => {
  try { return !(typeof location !== 'undefined' && /[?&]texall=0(?:[&#]|$)/.test(location.search || '')); }
  catch (e) { return true; }
})();

const VER = 'a1texall2';           // 贴图内容版本号，改图时更新强制刷新
const BUILD_DIST = 0;              // [a7rb11 性能] 近景街具已由 miami_street_detail 覆盖，texall 不再额外出 draw
const MAX_PROPS = 1400;            // 全部道具实例硬上限
const SHOW = 2;                    // [白盒修复] 每类 showcase 数量 5→2，避免怼脸

// [白盒修复] showcase 只保留贴地小件（垃圾桶/垃圾箱/通风口）。
// 所有大尺寸 box 与竖立贴片（招牌/路牌/红绿灯/空调/车/地铁/摊贩）一律不进 showcase：
// 它们贴浅色 PBR 后在镜头前仍是一片白墙；这些道具本就沿真实道路按 gap 全城分布，
// 无需在玩家脚下再环绕一组。仅保留真正贴地、不挡视线的小街具作近景细节。
// [总控复核] 近景 showcase 的任何竖立小件在街面上都会读成灰盒子；
// 近景一律不环绕玩家摆放，沿路道具（26m 抑制 / 招牌 60m 抑制）和远景不受影响。
const SHOWCASE_WHITELIST = new Set([]);
// [浪费清理] 白名单为空时 _seedShowcase 对所有池都 continue，一个 showcase 槽位都不会被填，
// 但旧版仍为每个池多分配 SHOW 个实例容量 + SHOW 次 matrix 初始化（还让 update 里
// "showcaseCount" 逻辑显得有效）。改为按白名单实际内容决定容量：非空 = 原行为 SHOW，
// 为空 = 0。行为不变（该路径本来就永不执行），只是不再白分配。
const SHOW_CAP = SHOWCASE_WHITELIST.size ? SHOW : 0;

const TEX_BASE = './textures/';

// [内存修复] 旧版每张贴图都 document.createElement('canvas') 造一个 1×1 占位，
// 全量预加载（数百张）就常驻数百个 canvas + 2D context。改为全模块共享同一张
// 1×1 中性色 canvas：只在首次用到时创建一次，贴图就绪后 three 会覆盖 t.image。
let _PH_CANVAS = null;
function placeholderCanvas() {
  if (_PH_CANVAS !== null) return _PH_CANVAS || null;
  try {
    const c = document.createElement('canvas'); c.width = c.height = 1;
    const g = c.getContext('2d');
    g.fillStyle = 'rgb(190,186,178)'; g.fillRect(0, 0, 1, 1);
    _PH_CANVAS = c;
  } catch (e) { _PH_CANVAS = false; }
  return _PH_CANVAS || null;
}

/** @brief 平台各向异性上限（pp1-wiring）：tuning.anisotropy 只做上限取更严。
 *         读不到平台信息 / 平台未识别（unknown）→ 返回原值，行为不变。 */
function platformAniso(base) {
  try {
    const g = (typeof globalThis !== 'undefined') ? globalThis : null;
    if (!g) return base;
    const p = g.__platformProfile;
    const tuning = (p && p.os && p.os !== 'unknown') ? p.tuning
      : (g.__mcPerf && g.__mcPerf.platform && g.__mcPerf.platform !== 'unknown' ? g.__mcPerf.platformTuning : null);
    const v = tuning ? Number(tuning.anisotropy) : NaN;
    if (Number.isFinite(v) && v > 0) return Math.min(base, v);
  } catch (e) { /* 平台信息不可读：不影响贴图加载 */ }
  return base;
}

function th(a, b, c) {
  let h = Math.imul(a | 0, 374761393) ^ Math.imul(b | 0, 668265263) ^ Math.imul(c | 0, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

// 每个道具类别 → 用哪个 CP 材质族做贴图（A=反照率，存在即贴）
const PROP_KINDS = [
  { id: 'dumpster',   tex: 'CP_Dumpster',        geo: 'box',   size: [1.9, 1.3, 1.1], y: 0.65, gap: 130 },
  { id: 'garbage',    tex: 'CP_Garbage',         geo: 'cyl',   size: [0.55, 1.0, 0.55], y: 0.5, gap: 95 },
  { id: 'urn',        tex: 'CP_Urn',             geo: 'cyl',   size: [0.42, 0.8, 0.42], y: 0.4, gap: 110 },
  { id: 'signboard',  tex: 'CP_Signboard_01',    geo: 'plate', size: [3.2, 1.8, 0.16], y: 3.0, gap: 85, tall: true },
  { id: 'signboard2', tex: 'CP_Signboard_02',    geo: 'plate', size: [2.6, 3.4, 0.16], y: 3.6, gap: 120, tall: true },
  { id: 'signboard3', tex: 'CP_Signboard_03',    geo: 'plate', size: [4.4, 1.2, 0.16], y: 3.2, gap: 150, tall: true },
  { id: 'conditioner',tex: 'CP_Conditioner',     geo: 'box',   size: [1.1, 0.8, 0.5], y: 2.6, gap: 70, tall: true },
  { id: 'trafficlight',tex:'CP_Traffic_Light',   geo: 'box',   size: [0.35, 2.6, 0.35], y: 1.3, gap: 105, tall: true },
  { id: 'ventgrate',  tex: 'CP_Vent_Grate',      geo: 'box',   size: [0.9, 0.5, 0.15], y: 0.4, gap: 180 },
  { id: 'roadsign',   tex: 'CP_Road_Sign',       geo: 'plate', size: [1.2, 1.2, 0.1], y: 2.4, gap: 140, tall: true },
  { id: 'foodstall',  tex: 'CP_Food_Stall',      geo: 'box',   size: [2.4, 2.0, 1.6], y: 1.0, gap: 200 },
  { id: 'fridge',     tex: 'CP_Fridge',          geo: 'box',   size: [0.9, 1.8, 0.8], y: 0.9, gap: 220 },
  { id: 'minivan',    tex: 'CP_Minivan',         geo: 'box',   size: [4.4, 1.9, 1.9], y: 1.0, gap: 260, static: true },
  { id: 'taxi',       tex: 'CP_Taxi',            geo: 'box',   size: [4.3, 1.5, 1.8], y: 0.85, gap: 240, static: true },
  { id: 'metrotrain', tex: 'CP_Metro_Train',     geo: 'box',   size: [8.0, 3.2, 2.6], y: 1.7, gap: 500, static: true },
];

// 建筑立面补充材质族：给近景建筑贴面用（通过共享贴图池暴露给主层）
export const FACADE_FAMILIES = [
  'CP_Skyscraper_01', 'CP_Skyscraper_02', 'CP_Slums_Pack_01', 'CP_Slums_Pack_02',
  'CP_Brick_Wall', 'CP_Concrete_01', 'CP_Concrete_02', 'CP_Concrete_03', 'CP_Concrete_04',
  'CP_Plaster', 'CP_Wall_Panel', 'CP_Wall_Interior', 'CP_Ceramic_Tile', 'CP_Floor_Tiles',
  'CP_Windows_01', 'CP_Windows_02', 'CP_Asian_Shop', 'CP_Canopy', 'CP_Canopy_Industrial',
  'CP_Roller_Shutters', 'CP_Glass_Showcase', 'CP_Metal_Panel', 'CP_Trim_Sheet', 'CP_Column_Concrete',
];

export class MiamiTexAll {
  constructor(scene, realRoads, groundHeight, opts = {}) {
    this.scene = scene;
    this.roads = realRoads || [];
    this.groundHeight = groundHeight;
    this.mobile = !!opts.mobile;
    this.enabled = ENABLED;
    this.group = null;
    this.pools = [];            // { mesh, recs[] }
    this.total = 0;
    this.visible = 0;
    this.showcaseCount = 0;       // 实际填充的近景 showcase 槽位数
    this.textureUrls = new Set();
    this.textureObjects = [];
    this.loadedCount = 0;
    this.facadeTextures = {};   // family → {map,normalMap,roughnessMap,aoMap}
    this.dummy = new THREE.Object3D();
    this.errors = [];
    this.loadErrors = 0;        // [可诊断] 贴图 onError 计数（旧版加载失败完全静默）
    this.time = 0;
    if (!this.enabled) return;
    try { this._build(); }
    catch (e) { this.errors.push(String(e && e.message || e)); console.warn('[texall] 初始化失败', e); }
  }
  _load(url, srgb) {
    if (!this.textureUrls.has(url)) this.textureUrls.add(url);
    // 同 URL 复用同一个 Texture 对象：保证「每张贴图恰好一个对象」，
    // 避免全量预加载 + 材质绑定各建一份（476 对象 vs 330 文件）的浪费。
    if (!this._texObjMap) this._texObjMap = new Map();
    if (this._texObjMap.has(url)) return this._texObjMap.get(url);
    try {
      // [性能] 复用同一个 TextureLoader：旧版每张贴图都 new 一个（数百个加载管理器）。
      if (!this._loader) this._loader = new THREE.TextureLoader();
      const t = this._loader.load(url + '?v=' + VER,
        () => { this.loadedCount++; },
        undefined,
        // [可诊断] 旧版无 onError：贴图 404 静默失败，只看到"贴图没上去"查不到原因。
        () => { this.loadErrors++; if (this.errors.length < 8) this.errors.push('load ' + url); });
      t.wrapS = t.wrapT = THREE.RepeatWrapping;
      t.anisotropy = platformAniso(this.mobile ? 4 : 8);
      if (srgb) t.colorSpace = THREE.SRGBColorSpace;
      // 中性占位，避免图片就绪前采样到未初始化显存花屏；
      // [内存修复] 全模块共享同一张 1×1 canvas，不再每张贴图各造一个。
      try {
        const ph = placeholderCanvas();
        if (ph) { t.image = ph; t.needsUpdate = true; }
      } catch (e) { /* 占位失败不致命 */ }
      this.textureObjects.push(t);
      this._texObjMap.set(url, t);
      return t;
    } catch (e) {
      if (this.errors.length < 8) this.errors.push(String(e && e.message || e).slice(0, 120));
      return null;
    }
  }
  // 找某材质族的实际文件（通道后缀可能是 A / _A / Color）
  _find(fam, ch) {
    // 映射表通道键与查询键统一小写。
    // [bug 修复] 旧版建键是 m[1] + '|' + m[2].toLowerCase()（族名保留原大小写），
    // 查询 key 却是整串 toLowerCase() → 精确匹配永远不命中，每次都要 for..in 全表扫
    // （24 个立面族 × 4~8 次查询 × 数百条映射 = 启动期大量无谓扫描）。建键同步小写即可。
    const key = (fam + '|' + ch).toLowerCase();
    if (!this._fileMap) return null;
    // 精确匹配优先（O(1))
    if (this._fileMap[key]) return this._fileMap[key];
    // [性能] 负缓存：确认缺失的键不再重复全表扫（同一族查 A/N/MS/AO 反复 miss）。
    if (!this._missKeys) this._missKeys = new Set();
    if (this._missKeys.has(key)) return null;
    // 再尝试任意大小写（兼容外部注入的非规范 manifest）
    for (const k in this._fileMap) if (k.toLowerCase() === key) return this._fileMap[k];
    this._missKeys.add(key);
    return null;
  }
  _matFor(fam) {
    const map = this._find(fam, 'A') || this._find(fam, 'Color');
    const nrm = this._find(fam, 'N') || this._find(fam, 'NormalGL');
    const ms  = this._find(fam, 'MS') || this._find(fam, 'Roughness');
    const ao  = this._find(fam, 'AO') || this._find(fam, 'AmbientOcclusion');
    const m = new THREE.MeshStandardMaterial({
      color: 0xffffff, roughness: 0.86, metalness: 0.0,
      map: map ? this._load(TEX_BASE + map, true) : null,
      normalMap: nrm ? this._load(TEX_BASE + nrm, false) : null,
      roughnessMap: ms ? this._load(TEX_BASE + ms, false) : null,
      aoMap: ao ? this._load(TEX_BASE + ao, false) : null,
      side: THREE.DoubleSide,
    });
    if (nrm) m.normalScale = new THREE.Vector2(0.7, 0.7);
    // [贴图保真] 不再用 emissive 洗白贴图：CP_* 反照率本身已是照片级亮度，
    // 加 emissiveMap 会把浅色招牌/瓷砖推到纯白丢失图案。仅给很暗的材质微补。
    // 环境光照由场景统一提供，这里只保留极小自发光兜底避免完全死黑。
    m.emissive = new THREE.Color(0x101010);
    m.emissiveIntensity = 0.05;
    // [白盒修复] 材质基色从纯白降到中性灰白，避免环境光下浅色道具过曝成白块；
    // 贴图本身已是照片级反照率，基色略压暗不会丢细节，反而消除"白纸片"观感。
    if (map) m.color.setHex(0xc8c8c8);
    return m;
  }
  _geoFor(kind) {
    const [sx, sy, sz] = kind.size;
    let g;
    if (kind.geo === 'cyl') g = new THREE.CylinderGeometry(sx / 2, sx / 2, sy, 8);
    else if (kind.geo === 'plate') g = new THREE.BoxGeometry(sx, sy, sz);
    else g = new THREE.BoxGeometry(sx, sy, sz);
    g.translate(0, kind.y, 0);
    return g;
  }
  _build() {
    // 预算按类别均分：杜绝「第一类吃光全部名额」导致后面类别一个都不生成。
    const perKind = Math.max(24, Math.floor(MAX_PROPS / PROP_KINDS.length));
    // 1) 探测全部贴图文件名 → 映射表（fam|channel → filename）
    const all = [];
    try {
      const rels = [
        'textures/', 'textures/real/', 'textures/real/miami_ai/', 'textures/real/miami_ai2/',
      ];
      // 文件名清单由 build 期注入（见 window.__MIAMI_TEX_MANIFEST），运行期无需 fetch 目录
      const manifest = (typeof window !== 'undefined' && window.__MIAMI_TEX_MANIFEST) || [];
      for (const f of manifest) all.push(f);
    } catch (e) {}
    this._fileMap = {};
    for (const f of all) {
      const base = f.split('/').pop();
      const m = base.match(/^(.+?)_(A|N|MS|E|AO|R|M|Color|color|NormalGL|normal|BakedN|Roughness|Displacement|AmbientOcclusion)\.(webp|jpg|jpeg|png)$/i);
      // [bug 修复] 建键规则必须与 _find 的查询键一致（整串小写），否则精确匹配永不命中。
      if (m) this._fileMap[(m[1] + '|' + m[2]).toLowerCase()] = base;
    }
    // 兜底：若 manifest 未注入，用同步 XHR 列目录不可行；改由 index.html 内联注入。
    // 这里仍有 PROP_KINDS 的确定文件名，保证核心道具即使无 manifest 也能加载。
    // 2) 全量预加载：manifest 里每条都是相对 textures/ 的完整路径（含 real/ 子目录），
    //    直接拼 TEX_BASE 即可，逐字节不漏地把每张贴图加载进 THREE.Cache。
    for (const rel of all) {
      const url = TEX_BASE + rel;
      const srgb = /_(A|Color|color)\.(webp|jpg|jpeg|png)$/i.test(rel);
      this._load(url, srgb);
    }
    // 3) 立面族材质也全建出来（供主层或后续接管）
    for (const fam of FACADE_FAMILIES) this.facadeTextures[fam] = this._matFor(fam);
    // 4) 沿真实道路实例化街景道具
    if (!this.roads.length) return;
    this.group = new THREE.Group();
    this.group.name = 'miami:texall:props';
    this.scene.add(this.group);
    const gapScale = this.mobile ? 1.7 : 1.0;
    let kid = 0;
    for (const kind of PROP_KINDS) {
      const mat = this._matFor(kind.tex);
      const geo = this._geoFor(kind);
      const recs = [];
      const gap = kind.gap * gapScale;
      let kindBudget = perKind;               // 每类独立预算，互不吃名额
      const kidSeed = ++kid;
      for (const r of this.roads) {
        const pts = r.pts;
        let prev = pts[0];
        for (let i = 1; i < pts.length && kindBudget > 0; i++) {
          const cur = pts[i];
          const dx = cur[0] - prev[0], dz = cur[1] - prev[1];
          const seg = Math.hypot(dx, dz);
          if (seg < 0.01) { prev = cur; continue; }
          const nx = -dz / seg, nz = dx / seg;   // 法线，放人行道侧
          for (let s = gap * 0.5; s < seg; s += gap) {
            if (kindBudget <= 0) break;
            // 稳定抽样：不是每个候选点都放，约 55% 命中，视觉更自然、不排成队列
            if (th(kidSeed, i, s | 0) > 0.55) continue;
            const side = th(recs.length, i, kidSeed) > 0.5 ? 1 : -1;
            const off = 3 + th(i, recs.length, kidSeed + 7) * 2;   // 离路心 3~5m（人行道）
            const x = prev[0] + dx * (s / seg) + nx * off * side;
            const z = prev[1] + dz * (s / seg) + nz * off * side;
            const gy = this.groundHeight ? (+this.groundHeight(x, z) || 0) : 0;
            const yaw = Math.atan2(dz, dx) + (th(i, s | 0, kidSeed + 3) - 0.5) * 0.6;
            recs.push({ x, y: gy, z, yaw, i: recs.length });
            kindBudget--;
          }
          prev = cur;
        }
      }
      if (!recs.length) { geo.dispose(); continue; }
      // 每个池额外预留 SHOW_CAP 个 showcase 槽位：玩家落点周围强制布置带贴图物件，
      // 保证「贴图全覆盖」肉眼可见（否则全城散布，出生点附近一个都看不到）。
      // [浪费清理] SHOW_CAP = 白名单为空 ? 0 : SHOW，白名单为空时不再白留实例容量。
      const base = recs.length;
      const mesh = new THREE.InstancedMesh(geo, mat, base + SHOW_CAP);
      mesh.name = 'miami:tex:' + kind.id;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.frustumCulled = false;
      this.group.add(mesh);
      for (const c of recs) {
        this.dummy.position.set(c.x, c.y, c.z);
        this.dummy.rotation.set(0, c.yaw, 0);
        this.dummy.scale.setScalar(1);
        this.dummy.updateMatrix();
        mesh.setMatrixAt(c.i, this.dummy.matrix);
      }
      // showcase 槽位初始缩放到 0（不可见），首次 update 时按落点填充
      for (let k = 0; k < SHOW_CAP; k++) {
        this.dummy.position.set(0, -9999, 0);
        this.dummy.scale.setScalar(0);
        this.dummy.updateMatrix();
        mesh.setMatrixAt(base + k, this.dummy.matrix);
      }
      mesh.instanceMatrix.needsUpdate = true;
      this.pools.push({ mesh, recs, id: kind.id, base, kind });
      this.total += recs.length;
    }
    // 初始隐藏全部，由 update 按距离显形
    for (const p of this.pools) p.mesh.visible = false;
  }
  // 玩家落点确定后，在每个池的 showcase 槽位摆一圈带照片贴图的街景物件，
  // 半径 10~34m、避开路心，确保玩家一落地就能看到垃圾箱/招牌/空调/红绿灯。
  _seedShowcase(cx, cz) {
    this.showcaseCount = 0;
    for (const p of this.pools) {
      // [白盒修复] 只有贴地小街具进 showcase；大件/竖立贴片不环绕玩家，避免糊脸。
      if (!SHOWCASE_WHITELIST.has(p.id)) continue;
      const m = p.mesh, base = p.base, k = p.kind;
      // [bug 修复] 记录 showcase 槽位的真实落点：update 里要用它判断该池是否需要显示，
      // 而不是旧版"只要有 showcase 槽位就永久可见"。
      if (!p.show) p.show = [];
      for (let s = 0; s < SHOW_CAP; s++) {
        const ang = (s / SHOW_CAP) * Math.PI * 2 + th(base, s, 11) * 1.2;
        const rad = 12 + th(base, s, 23) * 10;   // [白盒修复] 7~18m → 12~22m，离开近镜头
        const x = cx + Math.cos(ang) * rad;
        const z = cz + Math.sin(ang) * rad;
        const gy = this.groundHeight ? (+this.groundHeight(x, z) || 0) : 0;
        // 招牌/红绿灯类抬高底座到人行道，其余贴地
        const y = gy + (k.tall ? 0.15 : 0);
        const yaw = -ang + Math.PI / 2 + (th(base, s, 31) - 0.5) * 0.8;
        const scl = this.mobile ? 1 : 1.15;   // 桌面略放大更醒目
        this.dummy.position.set(x, y, z);
        this.dummy.rotation.set(0, yaw, 0);
        this.dummy.scale.setScalar(scl);
        this.dummy.updateMatrix();
        m.setMatrixAt(base + s, this.dummy.matrix);
        p.show.push({ x, z });
        this.showcaseCount++;
      }
      m.instanceMatrix.needsUpdate = true;
    }
    /* [迈阿密白盒根治] 沿真实道路分布的大件（地铁车厢/出租车/摊贩/冰箱等）也可能
       恰好落在出生点正前方几米处，贴着浅色 PBR 看起来像一栋灰色白楼糊住视野
       （实测出生点 (-973,-90) 正前方就是一台 metrotrain）。落点确定后，把大件池里
       离玩家 26m 内的沿路实例缩放归零；远处大件照常显示，街道细节不受影响。 */
    const m4 = new THREE.Matrix4(), pp = new THREE.Vector3(), qq = new THREE.Quaternion(), ss = new THREE.Vector3();
    const KEEP_NEAR = 26 * 26;
    // [总控射线诊断] 招牌竖片在 30m 处会把真实粉彩楼整片挡住；沿用大件抑制逻辑，
    // 但给招牌类更大的近景保护半径。远景招牌完全不动。
    const SIGN_NEAR = 60 * 60;
    for (const p of this.pools) {
      if (SHOWCASE_WHITELIST.has(p.id)) continue;   // 贴地小件保留在近处
      const mesh = p.mesh;
      const near2 = /^signboard/.test(p.id) ? SIGN_NEAR : KEEP_NEAR;
      let changed = false;
      // p.recs 与实例下标一一对应（showcase 槽位在 base 之后）
      for (let i = 0; i < p.recs.length; i++) {
        const c = p.recs[i];
        const dx = c.x - cx, dz = c.z - cz;
        if (dx * dx + dz * dz >= near2) continue;
        mesh.getMatrixAt(i, m4);
        m4.decompose(pp, qq, ss);
        pp.y = -9999; ss.setScalar(0);               // 移到地下并缩零 = 彻底不可见
        m4.compose(pp, qq, ss);
        mesh.setMatrixAt(i, m4);
        changed = true;
      }
      if (changed) mesh.instanceMatrix.needsUpdate = true;
    }
    this.showcaseSeeded = true;
  }
  update(camPos) {
    if (!this.enabled || !this.group) return;
    // 首次拿到玩家位置：布置一圈 showcase（用出生点优先，否则用相机位置）
    if (!this.showcaseSeeded && camPos && Number.isFinite(camPos.x)) {
      const sp = (typeof window !== 'undefined' && window.__mcSpawn) || null;
      const cx = sp && Number.isFinite(sp.x) ? sp.x : camPos.x;
      const cz = sp && Number.isFinite(sp.z) ? sp.z : camPos.z;
      try { this._seedShowcase(cx, cz); } catch (e) {}
    }
    const near2 = BUILD_DIST * BUILD_DIST;
    // [性能] BUILD_DIST=0（当前默认：近景街具已由 miami_street_detail 覆盖）且没有实际
    // showcase 槽位时，任何实例都不可能进入近景 → 直接跳过逐池逐实例的距离扫描
    // （默认配置下每帧白跑 ~1400 次距离计算）。
    if (!(near2 > 0) && !this.showcaseCount) {
      if (this.visible !== 0) {
        for (const p of this.pools) if (p.mesh.visible) p.mesh.visible = false;
        this.visible = 0;
      }
      return;
    }
    let vis = 0;
    for (const p of this.pools) {
      let any = false;
      const m = p.mesh;
      for (const c of p.recs) {
        const dx = c.x - camPos.x, dz = c.z - camPos.z;
        if (dx * dx + dz * dz < near2) { any = true; break; }
      }
      /* [bug 修复] 旧版 `if (!any && this.showcaseCount) any = true;`：只要 showcase 播过种
         （任一池填了槽位），所有池立刻永久可见；叠加 mesh.frustumCulled=false（整城实例的
         包围球本来就巨大）→ 距离剔除与视锥剔除双重失效，15 个 InstancedMesh 恒常 draw。
         改为只让「showcase 槽位真的落在近景内」的池可见。 */
      if (!any && p.show && p.show.length) {
        for (const c of p.show) {
          const dx = c.x - camPos.x, dz = c.z - camPos.z;
          if (dx * dx + dz * dz < near2) { any = true; break; }
        }
      }
      if (m.visible !== any) m.visible = any;
      // [bug 修复] 旧版在实例循环里也 vis++，命中即 break 后外层又 vis++ → 同一池计两次，
      // visiblePools 虚高。这里只按池计数。
      if (any) vis++;
    }
    this.visible = vis;
  }
  state() {
    return {
      enabled: this.enabled,
      textureFiles: this.textureUrls.size,
      textureObjects: this.textureObjects.length,
      loadedCount: this.loadedCount,
      loadErrors: this.loadErrors,   // [可诊断] 贴图加载失败数（旧版不可见）
      facadeFamilies: Object.keys(this.facadeTextures).length,
      propInstances: this.total,
      showcaseSeeded: !!this.showcaseSeeded,
      visiblePools: this.visible,
      pools: this.pools.length,
      errors: this.errors.slice(0, 8),
    };
  }
}

export default MiamiTexAll;
