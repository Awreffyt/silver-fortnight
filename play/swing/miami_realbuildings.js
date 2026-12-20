// miami_realbuildings.js — 近景真实 3D 建筑层
//
// 数据来源（不合成）：
//   1) 建筑模型：/city/assets/commercial/*.glb（普通 GLB，外链 Textures/colormap.png）
//      已按原相对结构复制到 ./models/buildings/；scripts_build_combined_glb.py
//      把其中 16 栋的几何与同一张 colormap.png 合成 miami_combined.glb（贴图内嵌），
//      运行时由普通 GLTFLoader 一次加载，规避外链贴图在 SwiftShader 下的并发卡死。
//   2) 落点：data/realbuilding_sites_spawn.json，由 scripts_gen_realbuilding_sites.py
//      从官方 MDC Building 记录（urban_manifest + urban_chunks）导出，含真实
//      footprint 尺寸、朝向与 heightM。
//
// [a7rb14 根治] 近中景不再靠 3 种 Kenney 横条板染色顶替：mint 公寓 + StreetKit
// 五栋真 art deco 房子混用，按真实落点铺到 240m；中远景 Kenney 恢复 9 种型号填充。
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
const SITES_URL = './data/realbuilding_sites_spawn.json?v=a7rb14';
const MODEL_ROOT = './models/buildings/';
const HERO_RADIUS = 240;      // hero 可落位半径
const HERO_VIEW_RADIUS = 240; // 实际刷新半径
const HERO_MAX = 90;          // InstancedMesh 总容量；按 2.5M 三角面预算控制
const HERO_PAINT_COLORS = [
  0x5fc9a6, // 薄荷绿
  0xef957f, // 珊瑚粉
  0xf4cf68, // 鹅黄
  0x7fb8de, // 海蓝
  0xf2a4b3, // 桃粉
  0x86d8bf, // 海沫绿
];
// 6 种真立体建筑：mint 公寓需要灰度遮罩重新上粉彩；StreetKit 自带粉彩贴图。
const HERO_TYPE_DEFS = [
  { key: 'mint',       url: './models/hero/artdeco_mint_512.glb?v=a7rb14',    node: null,               paint: true },
  { key: 'hotel',      url: './models/hero/streetkit_5_512.glb?v=a7rb14',     node: 'deco_hotel_3f',    paint: false },
  { key: 'apartments', url: './models/hero/streetkit_5_512.glb?v=a7rb14',     node: 'deco_apartments_4f', paint: false },
  { key: 'bodega',     url: './models/hero/streetkit_5_512.glb?v=a7rb14',     node: 'corner_bodega_2f', paint: false },
  { key: 'cafe',       url: './models/hero/streetkit_5_512.glb?v=a7rb14',     node: 'cafe_cuban_2f',    paint: false },
  { key: 'condo',      url: './models/hero/streetkit_5_512.glb?v=a7rb14',     node: 'modern_condo_8f',  paint: false },
];
const MODEL_NAMES = [
  'building-g', 'building-j', 'building-f', 'building-e',
  'building-h', 'building-n', 'building-m', 'building-l',
  'building-i', 'building-k', 'building-d', 'building-c', 'building-b', 'building-a',
  'building-skyscraper-a', 'building-skyscraper-c',
];
// 中远景恢复型号多样性，杜绝整条街只剩一个 building-g 色块。
const ACTIVE_TYPES = [0, 1, 2, 3, 8, 9, 10, 14, 15];
const LOW_POOL = [0, 1, 2, 3];
const MID_POOL = [8, 9, 10];
const HIGH_POOL = [14, 15];
const PAINT_COLORS = [
  0x5fc9a6, 0xef957f, 0xf4cf68, 0x7fb8de, 0xf2a4b3, 0xd98f6b, 0x86d8bf, 0xe8949f,
  0xf7bd6b, 0x8faedb, 0xc9a9dc, 0xbcd98f, 0xf0aa87, 0x9bd4d4, 0xe0bd78, 0xf0dfb8,
];
const _m4 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _s = new THREE.Vector3();
const _shadeColor = new THREE.Color();
const _white = new THREE.Color(0xffffff);
const _yAxis = new THREE.Vector3(0, 1, 0);
function poolFor(site) {
  if (site.h < 11) return 0;
  if (site.h < 24) return 1;
  return 2;
}
/** Kenney 单色材质：colormap 只当明暗遮罩，墙面统一粉彩，窗洞保留深色。 */
function normalizeGeometry(root) {
  root.updateMatrixWorld(true);
  const geos = [];
  root.traverse(o => {
    if (!o.isMesh || !o.geometry) return;
    const g = o.geometry.clone();
    g.applyMatrix4(o.matrixWorld);
    for (const key of Object.keys(g.attributes)) {
      if (!['position', 'normal', 'uv'].includes(key)) g.deleteAttribute(key);
    }
    if (!g.getAttribute('uv')) {
      const n = g.getAttribute('position').count;
      g.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array(n * 2), 2));
    }
    if (!g.getAttribute('normal')) g.computeVertexNormals();
    geos.push(g);
  });
  if (!geos.length) return null;
  let geo = geos.length === 1 ? geos[0] : mergeGeometries(geos, false);
  if (!geo) geo = geos[0];
  geo.computeBoundingBox();
  const bb = geo.boundingBox;
  const size = new THREE.Vector3();
  bb.getSize(size);
  if (size.x < 1e-4 || size.y < 1e-4 || size.z < 1e-4) return null;
  geo.translate(-(bb.min.x + bb.max.x) / 2, -bb.min.y, -(bb.min.z + bb.max.z) / 2);
  geo.scale(1 / size.x, 1 / size.y, 1 / size.z);
  geo.computeBoundingSphere();
  return geo;
}
/** hero 多材质几何：按 mesh 分 group，保留 StreetKit 的玻璃/霓虹/PBR 贴图材质。 */
function normalizeHeroGeometry(root) {
  root.updateMatrixWorld(true);
  const geos = [], mats = [];
  root.traverse(o => {
    if (!o.isMesh || !o.geometry) return;
    const g = o.geometry.clone();
    g.applyMatrix4(o.matrixWorld);
    for (const key of Object.keys(g.attributes)) {
      if (!['position', 'normal', 'uv'].includes(key)) g.deleteAttribute(key);
    }
    if (!g.getAttribute('uv')) {
      const n = g.getAttribute('position').count;
      g.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array(n * 2), 2));
    }
    if (!g.getAttribute('normal')) g.computeVertexNormals();
    const mat = Array.isArray(o.material) ? o.material[0] : o.material;
    if (!g.getAttribute('position') || !mat) return;
    geos.push(g);
    mats.push(mat);
  });
  if (!geos.length) return null;
  const geo = mergeGeometries(geos, true);
  if (!geo) return null;
  geo.computeBoundingBox();
  const bb = geo.boundingBox;
  const size = new THREE.Vector3();
  bb.getSize(size);
  if (size.x < 1e-4 || size.y < 1e-4 || size.z < 1e-4) return null;
  geo.translate(-(bb.min.x + bb.max.x) / 2, -bb.min.y, -(bb.min.z + bb.max.z) / 2);
  geo.scale(1 / size.x, 1 / size.y, 1 / size.z);
  geo.computeBoundingSphere();
  return { geometry: geo, materials: mats };
}
function tintMaterial(src, i) {
  const m = (src && !Array.isArray(src) ? src : (src && src[0]))
    ? (Array.isArray(src) ? src[0] : src).clone()
    : new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.9 });
  if (m.map) { m.map = m.map.clone(); m.map.needsUpdate = true; }
  m.color = new THREE.Color(0xffffff);
  const paint = new THREE.Color(PAINT_COLORS[i % PAINT_COLORS.length]);
  m.onBeforeCompile = (shader) => {
    shader.uniforms.uPaint = { value: paint };
    shader.fragmentShader = shader.fragmentShader
      .replace('void main() {', 'uniform vec3 uPaint;\nvoid main() {')
      .replace('#include <map_fragment>', `
        #ifdef USE_MAP
          vec4 sampledDiffuseColor = texture2D( map, vMapUv );
          float lum = dot( sampledDiffuseColor.rgb, vec3( 0.2126, 0.7152, 0.0722 ) );
          vec3 glass = sampledDiffuseColor.rgb * vec3( 0.16, 0.20, 0.27 )
                     + vec3( 0.004, 0.008, 0.014 );
          vec3 wall = uPaint * ( 0.82 + 0.22 * lum );
          float decoPhase = fract( vMapUv.x * 46.0 );
          float decoGroove = smoothstep( 0.90, 0.96, decoPhase )
                           * ( 1.0 - smoothstep( 0.97, 1.0, decoPhase ) );
          wall *= 1.0 - 0.12 * decoGroove;
          wall += vec3( 0.022, 0.020, 0.016 ) * smoothstep( 0.84, 0.96, lum );
          float wallMask = smoothstep( 0.08, 0.30, lum );
          diffuseColor.rgb *= mix( glass, wall, wallMask );
        #endif
      `);
  };
  m.customProgramCacheKey = () => 'miami-pastel-deco-v2';
  m.roughness = 0.88;
  m.metalness = 0.0;
  m.side = THREE.FrontSide;
  m.vertexColors = false;
  return m;
}
/** mint 自带蓝灰贴图：把 map 降成灰度明暗遮罩，让 instanceColor 真正染上粉彩。 */
function makeHeroMaterial(src, paint) {
  const m = src.clone();
  m.color.setHex(0xffffff);
  m.vertexColors = false;
  m.side = THREE.FrontSide;
  m.roughness = 0.88;
  m.metalness = 0.0;
  if (paint && m.map) {
    m.onBeforeCompile = (shader) => {
      shader.fragmentShader = shader.fragmentShader.replace('#include <map_fragment>', `
        #ifdef USE_MAP
          vec4 sampledDiffuseColor = texture2D( map, vMapUv );
          float lum = dot( sampledDiffuseColor.rgb, vec3( 0.2126, 0.7152, 0.0722 ) );
          float wallMask = smoothstep( 0.10, 0.42, lum );
          vec3 groove = vec3( 0.10, 0.12, 0.14 ) * ( 0.35 + 0.65 * lum );
          vec3 wall = vec3( 0.90 + 0.10 * lum );
          // 竖向 art deco 棱线跟着 UV 横轴走，避免再读成楼层横带。
          float phase = fract( vMapUv.x * 38.0 );
          float rib = smoothstep( 0.92, 0.97, phase ) * ( 1.0 - smoothstep( 0.98, 1.0, phase ) );
          wall *= 1.0 - 0.10 * rib;
          diffuseColor.rgb *= mix( groove, wall, wallMask );
        #endif
      `);
    };
    m.customProgramCacheKey = () => 'hero-mint-graymask-v1';
  }
  return m;
}
export async function mountMiamiRealBuildings(scene, opts = {}) {
  const group = new THREE.Group();
  group.name = 'miami:real_buildings';
  group.userData = { source: 'city GLB + MDC real footprints', procedural: false };
  scene.add(group);
  // 提前声明：加载失败提前 return 时要把它置真，否则后台 hero 资产回来后
  // installHeroes 还会往一个已经从 scene 摘掉的 group 里塞 InstancedMesh（泄漏 + 白做几何合并）。
  let disposed = false;
  const errors = [];
  const loader = new GLTFLoader();
  const sourceMats = [];
  const geos = [];
  // hero 资产后台并行加载，不阻塞主层；StreetKit 只取 scene0（scene1 是 LOD1/碰撞盒）。
  const heroResults = [];
  const heroPromises = HERO_TYPE_DEFS.map((def, i) =>
    loader.loadAsync(def.url).then(g => {
      heroResults[i] = { def, index: i, gltf: g };
      return g;
    }).catch(e => {
      errors.push(def.key + ':' + String(e && e.message || e).slice(0, 60));
      console.warn('[realBuildings] hero 资产失败', def.key, e);
      return null;
    })
  );
  let gltf;
  try {
    gltf = await Promise.race([
      loader.loadAsync(MODEL_ROOT + 'miami_combined.glb?v=a7rb14'),
      new Promise((_, rej) => setTimeout(() => rej(new Error('combined glb timeout')), 30000)),
    ]);
  } catch (e) {
    errors.push('combined:' + String(e && e.message || e).slice(0, 80));
    disposed = true;
    scene.remove(group);
    console.warn('[realBuildings] 合成 GLB 加载失败', errors);
    return null;
  }
  for (let i = 0; i < MODEL_NAMES.length; i++) {
    const node = gltf.scene.getObjectByName('BLD_' + MODEL_NAMES[i]);
    if (!node || !node.isMesh) { errors.push(MODEL_NAMES[i] + ':node-missing'); continue; }
    const geo = normalizeGeometry(node);
    if (!geo) { errors.push(MODEL_NAMES[i] + ':no-geometry'); continue; }
    geos[i] = geo;
    sourceMats[i] = node.material;
  }
  const available = MODEL_NAMES.map((n, i) => i).filter(i => geos[i]);
  if (!available.length) {
    errors.push('no GLB loaded');
    disposed = true;
    scene.remove(group);
    return null;
  }
  let data;
  try {
    const r = await fetch(SITES_URL);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    data = await r.json();
  } catch (e) {
    errors.push('sites:' + String(e && e.message || e).slice(0, 80));
    disposed = true;
    scene.remove(group);
    return null;
  }
  const sites = (data.sites || []).filter(s => s && Number.isFinite(s.x) && Number.isFinite(s.z));
  // [bug] 落点缺 w/d/h/r/y 时，下面 _s.set(s.w+0.8, ...) 会写进 NaN 的实例矩阵（脏几何 + 法线/包围球 NaN）。
  // 补齐默认值而不是丢弃，落点数据本来就不保证每个字段都有。
  for (const s of sites) {
    if (!(Number.isFinite(s.w) && s.w > 0)) s.w = 8;
    if (!(Number.isFinite(s.d) && s.d > 0)) s.d = 8;
    if (!(Number.isFinite(s.h) && s.h > 0)) s.h = 6;
    if (!Number.isFinite(s.r)) s.r = 0;
    if (!Number.isFinite(s.y)) s.y = 0;
    if (!Number.isFinite(s.s)) s.s = 0;
  }
  const spawn = data.spawn || [-973, -90];
  const heroSet = new Uint8Array(sites.length);
  const heroSites = [];
  for (let n = 0; n < sites.length; n++) {
    const s = sites[n];
    const dx = s.x - spawn[0], dz = s.z - spawn[1];
    if (dx * dx + dz * dz > HERO_RADIUS * HERO_RADIUS) continue;
    if (!(s.w > 0 && s.d > 0 && s.h > 2 && s.h <= 24)) continue;
    heroSites.push({ n, d2: dx * dx + dz * dz });
  }
  heroSites.sort((a, b) => a.d2 - b.d2);
  const heroPlacements = [];
  for (const hs of heroSites) {
    if (heroPlacements.length >= HERO_MAX) break;
    const s = sites[hs.n];
    const parts = Math.max(1, Math.min(4, Math.round(s.w / 14)));
    const partW = s.w / parts + 0.9;
    const cos = Math.cos(s.r), sin = Math.sin(s.r);
    for (let k = 0; k < parts && heroPlacements.length < HERO_MAX; k++) {
      const localX = (k - (parts - 1) / 2) * (s.w / parts);
      const seed = (s.s | 0) + k * 7919;
      heroPlacements.push({
        x: s.x + localX * cos,
        z: s.z - localX * sin,
        y: s.y,
        r: s.r + Math.PI / 2,   // 阳台/凸窗立面朝街
        w: partW,
        h: s.h + 1.0,
        d: s.d + 1.0,
        seed,
        // mint 立面有两面空白墙，少量穿插即可；主力用 StreetKit 的 5 栋细节房。
        type: (Math.abs(seed) % 17 === 0) ? 0 : 1 + (Math.abs(seed) % 5),
      });
    }
    heroSet[hs.n] = 1;
  }
  const buckets = [];
  const counts = new Array(MODEL_NAMES.length).fill(0);
  const typeOf = new Int8Array(sites.length);
  const fallbackPool = ACTIVE_TYPES.filter(i => geos[i]);
  const anyPool = fallbackPool.length ? fallbackPool : available;
  for (let n = 0; n < sites.length; n++) {
    if (heroSet[n]) continue;
    const s = sites[n];
    const pl = poolFor(s);
    const candidates = pl === 0 ? LOW_POOL : pl === 1 ? MID_POOL : HIGH_POOL;
    const ok = candidates.filter(i => geos[i]);
    const pickFrom = ok.length ? ok : anyPool;
    // [bug] 旧写法 pickFrom[s.s % pickFrom.length]：s.s 缺失 → NaN → pickFrom[NaN] = undefined，
    // Int8Array 静默写 0 / counts[undefined]++ 变 NaN，那栋楼永远没有实例。索引必须夹紧。
    const pick = Math.abs((s.s | 0)) % pickFrom.length;
    typeOf[n] = pickFrom[pick];
    counts[typeOf[n]]++;
  }
  for (const i of ACTIVE_TYPES) {
    if (!counts[i]) continue;
    const mesh = new THREE.InstancedMesh(geos[i], tintMaterial(sourceMats[i], i), counts[i]);
    mesh.name = 'realbld:' + MODEL_NAMES[i];
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.userData = { source: 'city GLB', model: MODEL_NAMES[i], realBuilding: true };
    group.add(mesh);
    buckets[i] = mesh;
  }
  const heroBuckets = new Array(HERO_TYPE_DEFS.length).fill(null);
  const state = {
    // [低端降级钩子] 两个半径可由 opts.radius / opts.heroRadius 覆盖，也可运行时改 state.radius
    // （update 每帧读 state，不再冻结在闭包里）。默认值与原版一致：130 / 240。
    radius: Number.isFinite(opts.radius) ? opts.radius : 130,
    heroRadius: Number.isFinite(opts.heroRadius) ? opts.heroRadius : HERO_VIEW_RADIUS,
    sites: sites.length,
    loadedTypes: available.length,
    heroTypes: 0,
    visible: 0,
    heroVisible: 0,
    errors,
  };
  const lastCam = new THREE.Vector3(1e9, 0, 1e9);
  let lastAt = -1e12;
  const cur = new Array(MODEL_NAMES.length).fill(0);
  const heroCurByType = new Array(HERO_TYPE_DEFS.length).fill(0);
  function update(cameraPos) {
    if (!cameraPos) return;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const dx = cameraPos.x - lastCam.x, dz = cameraPos.z - lastCam.z;
    if (now - lastAt < 250 && dx * dx + dz * dz < 64) return;
    lastAt = now;
    lastCam.set(cameraPos.x, 0, cameraPos.z);
    // 每帧从 state 取半径：外部把它调小（低端机降级）立刻生效，旧代码把 R2/H2 冻结在闭包里。
    const rr = Number.isFinite(state.radius) ? state.radius : 130;
    const R2 = rr * rr;
    const hr = Number.isFinite(state.heroRadius) ? state.heroRadius : HERO_VIEW_RADIUS;
    const H2 = hr * hr;
    cur.fill(0);
    heroCurByType.fill(0);
    let heroCur = 0;
    for (let k = 0; k < heroPlacements.length; k++) {
      const p = heroPlacements[k];
      const ddx = p.x - cameraPos.x, ddz = p.z - cameraPos.z;
      if (ddx * ddx + ddz * ddz > H2) continue;
      const mesh = heroBuckets[p.type];
      if (!mesh) continue;
      const idx = heroCurByType[p.type];
      if (idx >= mesh.instanceMatrix.count) continue;   // 越界不递增：否则末尾 m.count 会大于已写入的实例数
      heroCurByType[p.type] = idx + 1;
      _v.set(p.x, p.y, p.z);
      _q.setFromAxisAngle(_yAxis, p.r);
      _s.set(p.w, p.h, p.d);
      _m4.compose(_v, _q, _s);
      mesh.setMatrixAt(idx, _m4);
      const def = HERO_TYPE_DEFS[p.type];
      const shade = 0.92 + ((p.seed >>> 0) % 7) * 0.02;
      if (def.paint) {
        _shadeColor.set(HERO_PAINT_COLORS[Math.abs(p.seed) % HERO_PAINT_COLORS.length]);
      } else {
        // StreetKit 自带粉彩贴图：instanceColor 只加轻微色相/明度，不再洗白。
        _shadeColor.set(HERO_PAINT_COLORS[Math.abs(p.seed) % HERO_PAINT_COLORS.length]).lerp(_white, 0.82);
      }
      _shadeColor.multiplyScalar(shade);
      mesh.setColorAt(idx, _shadeColor);
      heroCur++;
    }
    for (let n = 0; n < sites.length; n++) {
      if (heroSet[n]) continue;
      const s = sites[n];
      const ddx = s.x - cameraPos.x, ddz = s.z - cameraPos.z;
      if (ddx * ddx + ddz * ddz > R2) continue;
      const ti = typeOf[n];
      const mesh = buckets[ti];
      if (!mesh) continue;
      const idx = cur[ti];
      if (idx >= mesh.instanceMatrix.count) continue;   // 同上：count 必须等于真正写入的实例数
      cur[ti] = idx + 1;
      _v.set(s.x, s.y, s.z);
      _q.setFromAxisAngle(_yAxis, s.r);
      _s.set(s.w + 0.8, s.h + 0.8, s.d + 0.8);
      _m4.compose(_v, _q, _s);
      mesh.setMatrixAt(idx, _m4);
      const hash = Math.sin((n + 1) * 12.9898 + ti * 78.233) * 43758.5453;
      const h = hash - Math.floor(hash);
      const shade = 0.86 + h * 0.24;
      _shadeColor.setRGB(shade, shade * (0.98 + h * 0.04), shade * (0.96 + (1 - h) * 0.05));
      mesh.setColorAt(idx, _shadeColor);
    }
    let vis = 0;
    for (let i = 0; i < MODEL_NAMES.length; i++) {
      if (!buckets[i]) continue;
      buckets[i].count = cur[i];
      buckets[i].instanceMatrix.needsUpdate = true;
      if (buckets[i].instanceColor) buckets[i].instanceColor.needsUpdate = true;
      vis += cur[i];
    }
    for (let t = 0; t < heroBuckets.length; t++) {
      const m = heroBuckets[t];
      if (!m) continue;
      m.count = heroCurByType[t];
      m.instanceMatrix.needsUpdate = true;
      if (m.instanceColor) m.instanceColor.needsUpdate = true;
    }
    state.heroVisible = heroCur;
    state.visible = vis + heroCur;
  }
  update({ x: data.spawn ? data.spawn[0] : -973, z: data.spawn ? data.spawn[1] : -90 });
  function installHeroes() {
    if (disposed) return;
    let installed = 0;
    for (let t = 0; t < HERO_TYPE_DEFS.length; t++) {
      const r = heroResults[t];
      if (!r || heroBuckets[t]) continue;
      const def = r.def;
      let node = null;
      if (def.node) node = r.gltf.scene.getObjectByName(def.node);
      else r.gltf.scene.traverse(o => { if (!node && o.isMesh && o.geometry) node = o; });
      const built = node ? normalizeHeroGeometry(node) : null;
      if (!built) { errors.push(def.key + ':no-geometry'); continue; }
      const mats = built.materials.map(m => makeHeroMaterial(m, def.paint));
      // 容量按 hero 落点总数给（≤ HERO_MAX=90，显存可忽略）：这样某个 hero 类型没装上时，
      // 可以把落点改挂到别的 hero 桶，而不会因为容量固定留下空洞。
      const capacity = heroPlacements.length;
      let own = 0;
      for (let k = 0; k < heroPlacements.length; k++) if (heroPlacements[k].type === t) own++;
      if (!own || !capacity) continue;
      const mesh = new THREE.InstancedMesh(
        built.geometry,
        mats.length === 1 ? mats[0] : mats,
        capacity
      );
      mesh.name = 'realbld:hero_' + def.key;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.frustumCulled = false;
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      mesh.userData = { source: def.key + ' GLB', realBuilding: true, hero: true };
      group.add(mesh);
      heroBuckets[t] = mesh;
      installed++;
    }
    // [bug] 某 hero 类型没装上时（GLB 取不到/几何合不出来），对应落点已经被 heroSet 从 Kenney 池
    // 排除，那些楼会整块消失。这里把它们改挂到第一个可用 hero 桶。
    let fb = -1;
    for (let t = 0; t < heroBuckets.length; t++) if (heroBuckets[t]) { fb = t; break; }
    if (fb >= 0) {
      let remapped = 0;
      for (let k = 0; k < heroPlacements.length; k++) {
        const p = heroPlacements[k];
        if (!heroBuckets[p.type]) { p.type = fb; remapped++; }
      }
      if (remapped) console.warn('[realBuildings] hero 类型缺失，', remapped, '个落点改挂', HERO_TYPE_DEFS[fb].key);
    }
    state.heroTypes = installed;
    lastAt = -1e12;
    update(lastCam);
    console.log('[realBuildings] hero 多型号就绪', installed, '种，摆位', heroPlacements.length);
  }
  Promise.all(heroPromises).then(installHeroes).catch(e => {
    // [bug] 原来只有 .then：installHeroes 抛错就是 unhandled rejection，控制台一片安静。
    errors.push('hero:' + String(e && e.message || e).slice(0, 80));
    console.warn('[realBuildings] hero 安装失败', e);
  });
  function dispose() {
    disposed = true;
    scene.remove(group);
    for (const m of buckets) {
      if (!m) continue;
      m.geometry.dispose();
      if (m.material.map) m.material.map.dispose();
      m.material.dispose();
      m.dispose();
    }
    for (const m of heroBuckets) {
      if (!m) continue;
      m.geometry.dispose();
      const mats = Array.isArray(m.material) ? m.material : [m.material];
      for (const mat of mats) {
        if (mat.map) mat.map.dispose();
        mat.dispose();
      }
      m.dispose();
    }
  }
  console.log('[realBuildings] 加载', available.length, '/', MODEL_NAMES.length,
              '种 city GLB，落点', sites.length, '，近景可见', state.visible,
              '，半径', state.radius, 'm');
  return { group, update, state: () => state, stats: state, dispose };
}
