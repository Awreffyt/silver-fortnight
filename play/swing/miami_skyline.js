// miami_skyline.js — 程序化背景天际线 / 海岸线 / Art Deco 粉彩街区
//
// ── 数据诚信（先读）─────────────────────────────────────────────────────────
// * 本文件生成的一切几何都是【程序化美术】：不写回 miami_urban.json，
//   不冒充官方实测，不参与真实建筑计数。所有 Object3D 均带
//   userData.procedural = true / userData.source = 'procedural_art'，
//   state() 与 HUD  disclosed source = 'procedural_art'。
// * 真实建筑数据只做一次只读 fetch，用途仅是两个：
//     1) 摩天楼环带确认不压到真实建筑（真实数据 x/z 上限 ±2007m）；
//     2) 粉彩低层楼避开真实 footprint 的中心与半径。
//   真实数据文件本身不被本模块修改、复制或重新导出。
//
// ── 预算 ───────────────────────────────────────────────────────────────────
// 塔楼按象限分 4 桶 × (壳+窗) = 8 draw；Deco 同 4 桶 × (壳+檐) = 8 draw；
// 塔楼 3 高度组 ×(玻璃+冠)=6 + Deco 8 + 海面/沙滩/陆地/暖罩/棕榈 5 = 19 draw（<30），三角形 <6 万。
// ?skyline=0 整层零几何、零 draw，供 A/B 与性能回滚。
import * as THREE from 'three';
const SKYLINE_ENABLED = (() => {
  try { return !(typeof location !== 'undefined' && /[?&]skyline=0(?:[&#]|$)/.test(location.search || '')); }
  catch (e) { return true; }
})();
const DISCLAIMER = '背景天际线为程序化美术，非官方实测';
const SOURCE = 'procedural_art';
const REAL_EXTENT = 2050;        // 真实建筑数据实际范围 ±2007m，留 43m 缓冲
const RING_IN = 1200, RING_OUT = 2800;
const TOWER_COUNT = 72;
const DECO_COUNT = 84;
const PALM_COUNT = 96;   // 6.4km 岸线，约 67m 一棵，密排成排
// 海岸线推到真实建筑北界(2007m)之外 713m：塔群全部落在陆地侧，海不穿城。
const COAST_Z = 2720;
/* [perf] 距离剔除半径（写法是「半径×半径」，update() 里直接比平方距离，
   省掉每帧十几次 Math.hypot/开根；阈值与原 4200/2400/3200/5200/3400/2800 一致）。 */
const TOWER_VISIBLE2 = 4200 * 4200;
const DECO_VISIBLE2 = 2400 * 2400;
const PALM_VISIBLE2 = 3200 * 3200;
const SAND_VISIBLE2 = 3200 * 3200;
const OCEAN_VISIBLE2 = 5200 * 5200;
const APRON_VISIBLE2 = 3400 * 3400;
const TINT_VISIBLE2 = 2800 * 2800;
// 固定种子：每次加载几何完全一致，便于回归比对与截图 diff。
function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}
const pick = (rnd, arr) => arr[Math.min(arr.length - 1, Math.floor(rnd() * arr.length))];
// ---- 几何积木：把若干 BoxGeometry 烘成一个 non-indexed 顶点色几何 ----
function geomBuilder() {
  const P = [], N = [], C = [], U = [];
  const add = (g, hex) => {
    // Box/Cylinder 默认带索引；必须展开成 non-indexed 才能逐顶点写颜色，
    // 否则索引被丢掉后面数错、三角形拓扑也会坏。
    const src = g.index ? g.toNonIndexed() : g;
    const col = new THREE.Color(hex);
    const p = src.getAttribute('position').array, n = src.getAttribute('normal').array;
    const uv = src.getAttribute('uv').array;
    for (let i = 0; i < p.length; i += 3) {
      P.push(p[i], p[i + 1], p[i + 2]);
      N.push(n[i], n[i + 1], n[i + 2]);
      C.push(col.r, col.g, col.b);
    }
    for (let i = 0; i < uv.length; i += 2) U.push(uv[i], uv[i + 1]);
    if (src !== g) src.dispose();
    g.dispose();
  };
  const box = (hex, sx, sy, sz, x, y, z, rx = 0, ry = 0, rz = 0) => {
    const g = new THREE.BoxGeometry(sx, sy, sz);
    if (rx) g.rotateX(rx);
    if (ry) g.rotateY(ry);
    if (rz) g.rotateZ(rz);
    g.translate(x, y, z);
    add(g, hex);
  };
  const finish = () => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(N, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(U, 2));
    g.setAttribute('color', new THREE.Float32BufferAttribute(C, 3));
    g.computeBoundingSphere();
    g.userData = { procedural: true, source: SOURCE, triangles: P.length / 9 };
    return g;
  };
  return { box, add, finish };
}
// 玻璃塔身：单个 Box，UV 0..1 直接采样照片级 facade_atlas 里裁出的幕墙小块。
// 不再堆 15 道水平亮条 —— 那正是"横条纹线框楼"的根因。
function towerGlassGeometry() {
  const g = new THREE.BoxGeometry(1, 0.86, 1);
  g.translate(0, 0.46, 0);                 // y 0.03..0.89
  g.userData = { procedural: true, source: SOURCE, triangles: 12 };
  return g;
}
// ArtDeco 冠部 / 基座 / 退台：独立几何，纯色顶点色，不参加幕墙贴图。
function towerCrownGeometry() {
  const b = geomBuilder();
  b.box(0x3c4756, 1.18, 0.06, 1.18, 0, 0.030, 0);          // 基座
  b.box(0xe8f0f2, 0.78, 0.10, 0.78, 0, 0.850, 0);          // 退台
  b.box(0xfff0d6, 0.62, 0.065, 0.62, 0, 0.9325, 0);        // ArtDeco 冠
  b.box(0xffd9a8, 0.34, 0.025, 0.34, 0, 0.9775, 0);        // 冠顶台阶
  b.box(0x9fd6e4, 0.055, 0.010, 0.055, 0, 0.9950, 0);      // 尖顶
  return b.finish();
}
// atlas 12×10 排布（6144×5120，每块 512²）。这三块是青灰/蓝绿细窗格幕墙。
const GLASS_TILES = [7, 23, 39];
// 按楼高分组，给贴图不同纵向 repeat，窗格尺度随楼高保持合理。
const GLASS_REPEATS = [1, 2, 3];   // atlas 每块自带约 20 层窗格；1/2/3 块 ≈ 3.5~4m 层高
function decoShellGeometry() {
  const b = geomBuilder();
  b.box(0xf2ede0, 1.00, 0.84, 1.00, 0, 0.420, 0);          // 粉彩主体（实例色染色）
  b.box(0xfff6e6, 1.06, 0.035, 1.06, 0, 0.560, 0);         // 流线型腰线
  b.box(0xfff8ea, 1.12, 0.055, 1.12, 0, 0.868, 0);         // 挑檐
  b.box(0xf3e3c8, 0.82, 0.065, 0.82, 0, 0.928, 0);         // 退台
  b.box(0xfff2d8, 0.56, 0.045, 0.56, 0, 0.978, 0);         // 顶冠
  for (const x of [-0.42, -0.14, 0.14, 0.42]) {
    b.box(0xfff4df, 0.035, 0.70, 0.012, x, 0.44, 0.507);   // 立面竖肋
    b.box(0xfff4df, 0.012, 0.70, 0.035, 0.507, 0.44, x);
  }
  return b.finish();
}
function decoTrimGeometry() {
  const b = geomBuilder();
  for (const y of [0.22, 0.44, 0.66, 0.80]) {
    b.box(0xbfe1ea, 0.86, 0.020, 0.009, 0, y,  0.508);
    b.box(0xbfe1ea, 0.86, 0.020, 0.009, 0, y, -0.508);
    b.box(0xbfe1ea, 0.009, 0.020, 0.86,  0.508, y, 0);
    b.box(0xbfe1ea, 0.009, 0.020, 0.86, -0.508, y, 0);
  }
  return b.finish();
}
function palmTrunkGeometry() {
  const b = geomBuilder();
  const g = new THREE.CylinderGeometry(0.20, 0.34, 4.2, 6);
  g.translate(0, 2.1, 0);
  b.add(g, 0x8a6a48);
  return b.finish();
}
function palmFrondGeometry() {
  const b = geomBuilder();
  for (let i = 0; i < 7; i++) {
    const g = new THREE.BoxGeometry(0.26, 0.055, 2.7);
    g.rotateX(-0.20);
    g.translate(0, 0, 1.35);
    g.rotateY(i * Math.PI * 2 / 7);
    g.translate(0, 4.16, 0);
    b.add(g, i % 2 ? 0x3f8d5c : 0x59a86a);
  }
  return b.finish();
}
// 海面：低频长波（波长 390~790m，振幅 <0.6m）+ 距离衰减。
// 关键：片元里没有任何 sin 乘积/高频 glint —— 那是渔网摩尔纹的根因；
// 颜色只由离岸距离渐变 + 平滑菲涅尔天空反射决定，远处自动收敛成纯色海面。
const OCEAN_VERT = /* glsl */`
uniform float uTime;
varying vec3 vWorld;
varying float vWave;
varying float vDist;
void main() {
  vec3 p = position;
  float w1 = sin(p.x * 0.016 + uTime * 0.45);
  float w2 = sin(p.y * 0.012 - uTime * 0.35);
  float w3 = sin((p.x + p.y) * 0.008 + uTime * 0.28);
  vWave = w1 * 0.45 + w2 * 0.32 + w3 * 0.23;   // 仅顶点低频起伏，线性插值天然平滑
  p.z += vWave;
  vec4 wp = modelMatrix * vec4(p, 1.0);
  vWorld = wp.xyz;
  vDist = distance(wp.xyz, cameraPosition);
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;
const OCEAN_FRAG = /* glsl */`
uniform vec3 uDeep;
uniform vec3 uShallow;
uniform vec3 uSky;
uniform vec3 uFoam;
varying vec3 vWorld;
varying float vWave;
varying float vDist;
void main() {
  // 近岸 turquoise → 外海深蓝：单调平滑渐变，无周期纹理。
  float offshore = smoothstep(${COAST_Z}.0, ${COAST_Z + 760}.0, vWorld.z);
  vec3 col = mix(uShallow, uDeep, offshore);
  // 起伏只在近景可见，中远距离淡出，杜绝走样条纹。
  float nearFade = 1.0 - smoothstep(500.0, 1900.0, vDist);
  col += vec3(0.030, 0.065, 0.062) * vWave * nearFade;
  // 掠射角天空反射：连续函数，全距离平滑，不产生网格。
  vec3 V = normalize(cameraPosition - vWorld);
  float fres = pow(1.0 - clamp(V.y, 0.0, 1.0), 3.0);
  col = mix(col, uSky, fres * 0.38);
  // 岸边一条柔和浅滩，不叠高频泡沫噪声。
  float foam = 1.0 - smoothstep(${COAST_Z}.0, ${COAST_Z + 110}.0, vWorld.z);
  col = mix(col, uFoam, foam * 0.30);
  gl_FragColor = vec4(col, 0.92);
}`;
function quadOf(x, z) { return (x >= 0 ? 1 : 0) + (z >= 0 ? 2 : 0); }
export class MiamiSkyline {
  constructor(scene, opts = {}) {
    this.scene = scene;
    this.enabled = SKYLINE_ENABLED && opts.enabled !== false;
    this.mobile = !!opts.mobile;
    this.groundHeight = typeof opts.groundHeight === 'function' ? opts.groundHeight : null;
    this.dataUrl = opts.dataUrl || './data/miami_urban.json';
    this.time = 0;
    this.towerCount = 0; this.decoCount = 0; this.palmCount = 0;
    this.towerBuckets = []; this.decoBuckets = [];
    this.drawCalls = 0; this.triangles = 0;
    this.errors = [];
    this.group = new THREE.Group();
    this.group.name = 'miami:procedural-skyline';
    this.group.userData = { procedural: true, source: SOURCE, disclaimer: DISCLAIMER };
    if (scene && typeof scene.add === 'function') scene.add(this.group);   // [bug] scene 为空时不再直接抛错
    this.ready = Promise.resolve();
    if (!this.enabled) return;
    try {
      this._buildTowers();
      this._buildCoast();
      // 真实数据只读避让：失败时退化为确定性格点，绝不伪称用了真实数据。
      this.realFootprints = null;
      this.ready = Promise.resolve()
        .then(() => fetch(this.dataUrl))
        .then(r => (r && r.ok) ? r.json() : null)
        .then(d => {
          if (d && Array.isArray(d.buildings)) this.realFootprints = this._footprints(d.buildings);
          this._buildDecoTown();
        })
        .catch(() => { this._buildDecoTown(); });
    } catch (e) {
      this.errors.push(String(e && e.message || e));
    }
  }
  _gy(x, z) {
    const h = this.groundHeight ? +this.groundHeight(x, z) : 0;
    return Number.isFinite(h) ? h : 0;
  }
  _footprints(buildings) {
    const out = [];
    for (const b of buildings) {
      let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for (const ring of b.rings || []) {
        for (const p of ring.pts || []) {
          const x = +p[0], z = +p[1];
          if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
          if (x < minX) minX = x; if (x > maxX) maxX = x;
          if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
        }
      }
      if (!Number.isFinite(minX)) continue;
      out.push({ x: (minX + maxX) / 2, z: (minZ + maxZ) / 2,
                 r: Math.max(maxX - minX, maxZ - minZ) * 0.5 + 12 });
    }
    return out;
  }
  _clearOfReal(x, z, pad = 0) {
    const list = this.realFootprints;
    if (!list) return true;
    for (const f of list) {
      const dx = x - f.x, dz = z - f.z, rr = f.r + pad;
      if (dx * dx + dz * dz < rr * rr) return false;
    }
    return true;
  }
  _instanced(geometry, material, items, name, useColor = false) {
    if (!items.length) return null;
    const mesh = new THREE.InstancedMesh(geometry, material, items.length);
    const d = new THREE.Object3D();
    /* [perf] 实例染色复用同一个 Color 草稿对象（原实现每实例 new 一个，
       156 个实例 = 156 次分配；setColorAt 会把数值拷进 instanceColor 缓冲）。 */
    const colScratch = new THREE.Color();
    items.forEach((it, i) => {
      d.position.set(it.x, it.y, it.z);
      d.rotation.set(0, it.ry || 0, 0);
      d.scale.set(it.sx, it.sy, it.sz);
      d.updateMatrix();
      mesh.setMatrixAt(i, d.matrix);
      if (useColor && it.color) mesh.setColorAt(i, colScratch.set(it.color));
    });
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.computeBoundingSphere();
    // 海面用 depthTest=false 保证不被主城那张 84km 底地面按深度精度吃掉；
    // 所有建筑/棕榈改走透明队列的 renderOrder=2，仍然盖在海面之上。
    mesh.renderOrder = 2;
    mesh.userData = { procedural: true, source: SOURCE, disclaimer: DISCLAIMER,
                      kind: name, instances: items.length,
                      triangles: geometry.userData.triangles * items.length };
    this.group.add(mesh);
    this.drawCalls++;
    this.triangles += geometry.userData.triangles * items.length;
    return mesh;
  }
  _buildTowers() {
    const rnd = rng(20261213);
    // 5 个簇：主 Brickell 海岸群 + 南滩/东西两侧/南向远景，权重和为 1。
    const clusters = [
      { w: 0.36, x:   0, z:  2380, sx: 720, sz: 320 },
      { w: 0.18, x: -1320, z: 2270, sx: 520, sz: 260 },
      { w: 0.16, x:  2260, z: 1150, sx: 300, sz: 480 },
      { w: 0.16, x: -2260, z: 1150, sx: 300, sz: 480 },
      { w: 0.14, x:     0, z: -2350, sx: 760, sz: 300 },
    ];
    // 近似白色的冷调染色：让照片幕墙偏青蓝/灰绿，又不把纹理压暗。
    const palette = [0xe9f6fa, 0xd7edf2, 0xcfe6ee, 0xe4f2f6];
    const pools = [[], [], []];   // 按高度分 3 组，每组不同纵向窗格 repeat
    const placed = [];
    let minH = Infinity, maxH = -Infinity;
    for (let i = 0; i < TOWER_COUNT; i++) {
      let x = 0, z = 0, ok = false;
      for (let attempt = 0; attempt < 24 && !ok; attempt++) {
        let t = rnd(), c = clusters[clusters.length - 1], acc = 0;
        for (const cl of clusters) { acc += cl.w; if (t <= acc) { c = cl; break; } }
        x = c.x + (rnd() * 2 - 1) * c.sx;
        z = c.z + (rnd() * 2 - 1) * c.sz;
        const r = Math.hypot(x, z);
        if (r < RING_IN || r > RING_OUT) continue;
        if (Math.abs(x) < REAL_EXTENT && Math.abs(z) < REAL_EXTENT) continue;
        if (!this._clearOfReal(x, z, 20)) continue;
        ok = placed.every(p => (p.x - x) ** 2 + (p.z - z) ** 2 > 42 * 42);
      }
      if (!ok) continue;
      placed.push({ x, z });
      const u = rnd();
      const h = u < 0.35 ? 60 + rnd() * 50
              : u < 0.80 ? 105 + rnd() * 70
              :            175 + rnd() * 55;
      minH = Math.min(minH, h); maxH = Math.max(maxH, h);
      const w = 17 + h * 0.115 + rnd() * 9;
      const dep = w * (0.78 + rnd() * 0.36);
      const band = h < 110 ? 0 : h < 170 ? 1 : 2;
      pools[band].push({
        x, y: this._gy(x, z) - 0.6, z, ry: (rnd() - 0.5) * 0.22,
        sx: w, sy: h, sz: dep, color: pick(rnd, palette),
      });
    }
    const glassGeo = towerGlassGeometry(), crownGeo = towerCrownGeometry();
    const crownMat = new THREE.MeshLambertMaterial({
      vertexColors: true, side: THREE.FrontSide, transparent: true, opacity: 1,
      emissive: 0x1d2c36, emissiveIntensity: 0.45,
    });
    // 照片级幕墙：加载完成后给每组挂不同 tile + 不同纵向 repeat。
    // 贴图未到位时仍是冷色玻璃盒，不会出现程序化横条。
    this.glassMats = GLASS_TILES.map(() => new THREE.MeshPhongMaterial({
      color: 0xbcd9e2, specular: 0x9ed8e8, shininess: 68,
      emissive: 0x0a1a22, transparent: true, opacity: 1,
    }));
    pools.forEach((items, band) => {
      if (!items.length) return;
      const a = this._instanced(glassGeo, this.glassMats[band], items,
                                'skyline_tower_glass_b' + band, true);
      const b = this._instanced(crownGeo, crownMat, items,
                                'skyline_tower_crown_b' + band);
      let cx = 0, cz = 0;
      for (const it of items) { cx += it.x; cz += it.z; }
      this.towerBuckets.push({ mesh: a, alt: b, cx: cx / items.length, cz: cz / items.length });
    });
    this.towerCount = placed.length;
    this.towerHeightRange = [Math.round(minH), Math.round(maxH)];
    this._loadGlassTextures();
  }
  _loadGlassTextures() {
    this.glassTextures = [];
    this.texturesReady = new Promise(resolve => {
      new THREE.TextureLoader().load('./textures/facade_atlas.webp', atlas => {
        try {
          const img = atlas.image;
          this.glassTextures = GLASS_TILES.map((idx, band) => {
            const cv = document.createElement('canvas');
            cv.width = cv.height = 512;
            const ctx = cv.getContext('2d');
            const col = idx % 12, row = Math.floor(idx / 12);
            ctx.drawImage(img, col * 512, row * 512, 512, 512, 0, 0, 512, 512);
            // 图集自带横向光影带，远距离会连成"横条纹楼"。逐行归一到同一
            // 平均亮度，只保留竖向窗格/竖梃，玻璃分格仍在，横带被抹平。
            const px = ctx.getImageData(0, 0, 512, 512);
            const d = px.data, means = new Float32Array(512);
            for (let yy = 0; yy < 512; yy++) {
              let s = 0;
              for (let xx = 0; xx < 512; xx++) {
                const i = (yy * 512 + xx) * 4;
                s += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
              }
              means[yy] = s / 512;
            }
            let gm = 0;
            for (let yy = 0; yy < 512; yy++) gm += means[yy];
            gm /= 512;
            for (let yy = 0; yy < 512; yy++) {
              const delta = gm - means[yy];
              for (let xx = 0; xx < 512; xx++) {
                const i = (yy * 512 + xx) * 4;
                d[i]     = Math.max(0, Math.min(255, d[i]     + delta));
                d[i + 1] = Math.max(0, Math.min(255, d[i + 1] + delta));
                d[i + 2] = Math.max(0, Math.min(255, d[i + 2] + delta));
              }
            }
            ctx.putImageData(px, 0, 0);
            const t = new THREE.CanvasTexture(cv);
            t.colorSpace = THREE.SRGBColorSpace;
            t.wrapS = t.wrapT = THREE.RepeatWrapping;
            t.repeat.set(1, GLASS_REPEATS[band]);   // 窗格随楼高重复，不拉伸
            t.anisotropy = 8;
            return t;
          });
          this.glassMats.forEach((m, i) => {
            if (this.glassTextures[i]) { m.map = this.glassTextures[i]; m.needsUpdate = true; }
          });
        } catch (e) {
          this.errors.push('幕墙贴图裁切失败: ' + String(e && e.message || e));
        }
        /* [泄漏·低端机杀手] facade_atlas 是 6144×5120，解码后 ≈126MB 位图。裁成 3 张
           512² 之后这里仍被闭包/纹理对象引用着（尺寸太大，iOS 上足以触发 WebContent
           回收）。裁完立刻释放：dispose + 丢掉位图引用。 */
        try { if (atlas && atlas.dispose) atlas.dispose(); } catch (_) {}
        try {
          if (atlas) {
            const im = atlas.source ? atlas.source.data : atlas.image;
            if (im && typeof im.close === 'function') im.close();   // ImageBitmap 立刻归还内存
            if (atlas.source) atlas.source.data = null;
            atlas.image = null;
          }
        } catch (_) {}
        resolve();
      }, undefined, () => resolve());
    });
  }
  _buildCoast() {
    const y = this._gy(0, COAST_Z + 30);
    // 海面：x ±3600，z COAST_Z..COAST_Z+2150；96×36 网格足以低频长波插值。
    const SEA_SX = 96, SEA_SZ = 36;
    const seaGeo = new THREE.PlaneGeometry(7200, 2150, SEA_SX, SEA_SZ);
    seaGeo.userData = { procedural: true, source: SOURCE, triangles: SEA_SX * SEA_SZ * 2 };
    this.oceanMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uDeep:   { value: new THREE.Color(0x0b5f8a) },    // 外海深蓝
        uShallow:{ value: new THREE.Color(0x35d6c6) },    // 浅海 turquoise
        uSky:    { value: new THREE.Color(0xbfe6f2) },    // 天空反射
        uFoam:   { value: new THREE.Color(0xe6fff7) },
      },
      vertexShader: OCEAN_VERT, fragmentShader: OCEAN_FRAG,
      // 主城有一张 84km 见方的底地面，远距离深度精度会把 y≈0 的海面吃掉；
      // depthTest=false + 建筑走 renderOrder=2 透明队列，海面稳定可见且不遮楼。
      transparent: true, depthWrite: false, depthTest: false, side: THREE.DoubleSide,
      toneMapped: false,   // 不被全屏色调映射洗成灰色，保留迈阿密青蓝
    });
    const sea = new THREE.Mesh(seaGeo, this.oceanMat);
    sea.rotation.x = -Math.PI / 2;
    // 主城有一张覆盖全图的底地面（y≈0）；海面必须抬到它上方才不会被整块盖住。
    sea.position.set(0, y + 3.0, COAST_Z + 1075);
    sea.renderOrder = 0;
    sea.userData = { procedural: true, source: SOURCE, disclaimer: DISCLAIMER,
                     kind: 'coastal_ocean', triangles: seaGeo.userData.triangles };
    this.group.add(sea);
    this.drawCalls++; this.triangles += seaGeo.userData.triangles;
    this.ocean = sea;
    // 城市地面暖色薄罩：不改真实路面/建筑数据，只把深褐底色调成迈阿密浅沙色。
    // 半透明 0.16 且低于建筑首层，真实道路与楼体轮廓仍清晰可见。
    const tintGeo = new THREE.PlaneGeometry(7200, 4020, 1, 1);
    tintGeo.userData = { procedural: true, source: SOURCE, triangles: 2 };
    const tint = new THREE.Mesh(tintGeo, new THREE.MeshBasicMaterial({
      color: 0xf2e2c0, transparent: true, opacity: 0.16, side: THREE.DoubleSide,
      depthWrite: false, toneMapped: false,
    }));
    tint.rotation.x = -Math.PI / 2;
    tint.position.set(0, y + 0.9, 0);
    tint.renderOrder = 1;
    tint.userData = { procedural: true, source: SOURCE, disclaimer: DISCLAIMER,
                      kind: 'procedural_ground_warm_tint', triangles: 2 };
    this.group.add(tint);
    this.drawCalls++; this.triangles += 2;
    this.groundTint = tint;
    // 沿岸陆地：真实建筑最北 2007m，海从 2720m 才开始；中间铺暖沙色地面，
    // 不碰任何真实 footprint，也把原来深褐的空地改成迈阿密海滩色。
    const apronGeo = new THREE.PlaneGeometry(7200, 640, 1, 1);
    apronGeo.userData = { procedural: true, source: SOURCE, triangles: 2 };
    const apron = new THREE.Mesh(apronGeo, new THREE.MeshLambertMaterial({
      color: 0xdcc99f, transparent: true, opacity: 0.92, side: THREE.DoubleSide,
      depthWrite: false,
    }));
    apron.rotation.x = -Math.PI / 2;
    apron.position.set(0, y + 2.5, (2020 + COAST_Z - 60) * 0.5);
    apron.renderOrder = 1;
    apron.userData = { procedural: true, source: SOURCE, disclaimer: DISCLAIMER,
                       kind: 'coastal_land_apron', triangles: 2 };
    this.group.add(apron);
    this.drawCalls++; this.triangles += 2;
    this.landApron = apron;
    // 沙滩过渡带：260m 宽，陆地侧到浅海侧，盖住接缝。
    const sandGeo = new THREE.PlaneGeometry(7000, 260, 1, 1);
    sandGeo.userData = { procedural: true, source: SOURCE, triangles: 2 };
    const sand = new THREE.Mesh(sandGeo, new THREE.MeshLambertMaterial({
      color: 0xead9ae, transparent: true, opacity: 0.95, side: THREE.DoubleSide,
      depthWrite: false,
    }));
    sand.rotation.x = -Math.PI / 2;
    sand.position.set(0, y + 3.1, COAST_Z);
    sand.renderOrder = 1;
    sand.userData = { procedural: true, source: SOURCE, disclaimer: DISCLAIMER,
                      kind: 'coastal_sand', triangles: 2 };
    this.group.add(sand);
    this.drawCalls++; this.triangles += 2;
    this.sand = sand;
    // 棕榈：树干 + 树冠两个 InstancedMesh，种在沙滩陆地侧（不泡在海里）。
    const rnd = rng(9091978);
    const items = [];
    for (let i = 0; i < PALM_COUNT; i++) {
      const x = -3200 + i * (6400 / (PALM_COUNT - 1)) + (rnd() - 0.5) * 26;
      const z = COAST_Z - 70 + (rnd() - 0.5) * 30;
      const s = 0.82 + rnd() * 0.46;
      items.push({ x, y: this._gy(x, z) + 2.9, z, ry: rnd() * Math.PI * 2,
                   sx: s, sy: s, sz: s });
    }
    const trunkGeo = palmTrunkGeometry(), frondGeo = palmFrondGeometry();
    const trunkMat = new THREE.MeshLambertMaterial({ vertexColors: true, transparent: true, opacity: 1 });
    const frondMat = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide,
      transparent: true, opacity: 1 });
    const a = this._instanced(trunkGeo, trunkMat, items, 'coastal_palm_trunk');
    const b = this._instanced(frondGeo, frondMat, items, 'coastal_palm_frond');
    this.palmBucket = { mesh: a, alt: b };
    this.palmCount = items.length;
  }
  _buildDecoTown() {
    if (!this.enabled || this.decoCount) return;
    const rnd = rng(77112026);
    const palette = [0xf2b8b2, 0xb8e0cf, 0xa9d2e8, 0xf6efd8, 0xe7c5c9];
    const pools = [[], [], [], []];
    const placed = [];
    const hasReal = !!this.realFootprints;
    for (let i = 0; i < DECO_COUNT; i++) {
      let x = 0, z = 0, ok = false;
      for (let attempt = 0; attempt < 60 && !ok; attempt++) {
        if (hasReal) {
          x = (rnd() * 2 - 1) * 1780;
          z = (rnd() * 2 - 1) * 1780;
        } else {
          const gx = i % 10, gz = Math.floor(i / 10);
          x = -1750 + gx * 390 + (rnd() - 0.5) * 90;
          z = -1650 + gz * 410 + (rnd() - 0.5) * 90;
        }
        if (Math.abs(x) > 1920 || Math.abs(z) > 1920) continue;
        if (!this._clearOfReal(x, z, 14)) continue;
        ok = placed.every(p => (p.x - x) ** 2 + (p.z - z) ** 2 > 52 * 52);
      }
      if (!ok) continue;
      placed.push({ x, z });
      const h = 8 + rnd() * 8;
      const w = 18 + rnd() * 16;
      pools[quadOf(x, z)].push({
        x, y: this._gy(x, z) - 0.05, z, ry: (rnd() - 0.5) * 0.16,
        sx: w, sy: h, sz: w * (0.76 + rnd() * 0.4), color: pick(rnd, palette),
      });
    }
    const shellGeo = decoShellGeometry(), trimGeo = decoTrimGeometry();
    const shellMat = new THREE.MeshLambertMaterial({
      vertexColors: true, side: THREE.FrontSide, transparent: true, opacity: 1,
      emissive: 0x241a17, emissiveIntensity: 0.28,
    });
    const trimMat = new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false,
      transparent: true, opacity: 1 });
    pools.forEach((items, q) => {
      if (!items.length) return;
      const a = this._instanced(shellGeo, shellMat, items, 'deco_town_shell_q' + q, true);
      const b = this._instanced(trimGeo, trimMat, items, 'deco_town_trim_q' + q);
      let cx = 0, cz = 0;
      for (const it of items) { cx += it.x; cz += it.z; }
      this.decoBuckets.push({ mesh: a, alt: b, cx: cx / items.length, cz: cz / items.length });
    });
    this.decoCount = placed.length;
    this.decoRealDataUsed = hasReal;
  }
  update(cameraPos, dtMs) {
    if (!this.enabled) return;
    const dt = Number.isFinite(dtMs) ? dtMs : 16.7;
    this.time += dt / 1000;
    if (this.oceanMat) this.oceanMat.uniforms.uTime.value = this.time;
    if (!cameraPos) return;
    const cx = cameraPos.x, cz = cameraPos.z;
    /* [perf] 每帧这一串可见性判定改成「平方距离直接比」：
       原来是 14 次 Math.hypot（每次都要开根），低端机上每帧白烧 1 万多次浮点。
       阈值写成常量的平方，判定结果与原来逐位等价（半径都是正数）。 */
    for (const bk of this.towerBuckets) {
      const dx = bk.cx - cx, dz = bk.cz - cz;
      const v = dx * dx + dz * dz < TOWER_VISIBLE2;
      if (bk.mesh) bk.mesh.visible = v;
      if (bk.alt) bk.alt.visible = v;
    }
    for (const bk of this.decoBuckets) {
      const dx = bk.cx - cx, dz = bk.cz - cz;
      const v = dx * dx + dz * dz < DECO_VISIBLE2;
      if (bk.mesh) bk.mesh.visible = v;
      if (bk.alt) bk.alt.visible = v;
    }
    if (this.palmBucket) {
      const dx = cx, dz = COAST_Z - cz;
      const v = dx * dx + dz * dz < PALM_VISIBLE2;
      if (this.palmBucket.mesh) this.palmBucket.mesh.visible = v;
      if (this.palmBucket.alt) this.palmBucket.alt.visible = v;
    }
    if (this.ocean) {
      const dz = COAST_Z + 1075 - cz;
      this.ocean.visible = cx * cx + dz * dz < OCEAN_VISIBLE2;
    }
    if (this.sand) {
      const dz = COAST_Z - cz;
      this.sand.visible = cx * cx + dz * dz < SAND_VISIBLE2;
    }
    if (this.landApron) {
      const dz = COAST_Z - 380 - cz;
      this.landApron.visible = cx * cx + dz * dz < APRON_VISIBLE2;
    }
    if (this.groundTint) this.groundTint.visible = cx * cx + cz * cz < TINT_VISIBLE2;
  }
  state() {
    return {
      enabled: this.enabled,
      source: SOURCE,
      disclaimer: DISCLAIMER,
      procedural: true,
      skylineTowers: this.towerCount,
      towerHeightRangeM: this.towerHeightRange || [0, 0],
      towerTexture: {
        source: 'facade_atlas.webp', tiles: GLASS_TILES,
        repeatsY: GLASS_REPEATS, loaded: this.glassTextures?.length === GLASS_TILES.length,
      },
      ringRadiusM: [RING_IN, RING_OUT],
      coastal: this.enabled ? {
        ocean: !!this.ocean, sand: !!this.sand, landApron: !!this.landApron,
        groundTint: !!this.groundTint,
        palms: this.palmCount, shoreFromZ: COAST_Z, oceanSpanM: [7200, 2150],
        cityOverlap: false,
      } : { ocean: false, sand: false, palms: 0 },
      decoTowns: this.decoCount,
      decoAvoidRealFootprints: !!this.decoRealDataUsed,
      drawCalls: this.drawCalls,
      triangles: this.triangles,
      triangleBudget: 150000,
      realDataWritten: false,
      errors: this.errors.slice(0, 4),
    };
  }
  dispose() {
    // [泄漏] 原来只 dispose 了 geometry / material：玻璃幕墙的 3 张 CanvasTexture
    // 没人释放（material.dispose 不会连带释放 map），整套 texture 在显存里躺着；
    // 同时 group 的子节点、桶数组、材质引用都还挂着，dispose 后对象也回收不掉。
    try { this.group.traverse(o => { if (o.geometry) o.geometry.dispose(); }); } catch (_) {}
    try {
      this.group.traverse(o => {
        if (o.material) {
          const mats = Array.isArray(o.material) ? o.material : [o.material];
          for (const m of mats) {
            if (!m) continue;
            for (const k of ['map', 'normalMap', 'aoMap', 'emissiveMap', 'alphaMap']) {
              const t = m[k];
              if (t && typeof t.dispose === 'function' && !t.userData?.mcShared) t.dispose();
            }
            m.dispose();
          }
        }
      });
    } catch (_) {}
    if (Array.isArray(this.glassTextures)) {
      for (const t of this.glassTextures) { try { t && t.dispose(); } catch (_) {} }
    }
    this.glassTextures = [];
    this.glassMats = [];
    this.towerBuckets.length = 0;
    this.decoBuckets.length = 0;
    this.palmBucket = null;
    this.oceanMat = null;
    this.ocean = null; this.sand = null; this.landApron = null; this.groundTint = null;
    if (this.group && typeof this.group.removeFromParent === 'function') this.group.removeFromParent();
    else if (this.scene && typeof this.scene.remove === 'function') this.scene.remove(this.group);
  }
}
