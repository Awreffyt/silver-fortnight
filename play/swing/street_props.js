// ============================================================
// street_props.js — V4 街道陈设扩量生成模块
// 为每个流式分块程序化填充街道层：路灯、护栏、行道树、消防栓、
// 公交站牌、垃圾桶、长椅。全部实例化（InstancedMesh），
// drawcalls 恒定 ~7/块，与 V3 的 76 drawcalls 预算兼容。
//
// [2026-12-14 性能/健壮性修复]（明细见 notes/street_props.js.md）
//   1) 每块都 new 7 份 geometry + 7 份 material → 改模块级共享（一次性创建）。
//   2) 实例循环里每实例 new Vector3 ×2（axis + position）→ 改成模块级复用。
//   3) rng 种子对浮点 cx/cz 直接位运算 → 先取整，保证同块每次一致。
//   4) InstancedMesh 视锥剔除依赖"按实例算"的包围球，显式 computeBoundingSphere()；
//      不支持则回退 frustumCulled=false（避免整块道具被误剔除）。
//   5) 新增可选 opts（density / maxPerChunk）用于低端机降载，缺省行为与原来完全一致。
// ============================================================
import * as THREE from 'three';

// 各类陈设的低模几何与颜色（零外部素材、零授权风险）
// [本轮] 每类从单根柱/单片板升级为多部件组合体：灯臂+灯头、靠背+椅腿、
// 树冠+树干、桶盖+桶身、站牌立柱+顶棚……近景有清晰立体轮廓。
// 注意：局部原点仍是原来的 y 中心（实例 y 不变），部件在局部坐标内上下扩展。
const PROP_KINDS = [
  { key: 'lamp',    geo: () => propShape('lamp'),    color: 0x333844, per: 14, y: 3 },
  { key: 'tree',    geo: () => propShape('tree'),    color: 0x2f6b34, per: 10, y: 2.1 },
  { key: 'bollard', geo: () => propShape('bollard'), color: 0x9aa0a6, per: 16, y: 0.45 },
  { key: 'hydrant', geo: () => propShape('hydrant'), color: 0xb3392f, per: 4,  y: 0.35 },
  { key: 'bench',   geo: () => propShape('bench'),   color: 0x6b4a2f, per: 5,  y: 0.45 },
  { key: 'bin',     geo: () => propShape('bin'),     color: 0x3c5148, per: 4,  y: 0.43 },
  { key: 'busstop', geo: () => propShape('busstop'), color: 0x2b4c6f, per: 1,  y: 1.1 },
];

// 顶点色多部件几何：把 three 基础几何的 position/normal 直接拷进一个
// non-indexed BufferGeometry，并写入逐顶点颜色；一次 draw call 画出完整轮廓。
function propShape(kind) {
  const P = [], N = [], C = [];
  const rgb = (hex) => new THREE.Color(hex);
  const put = (geo, hex, ox = 0, oy = 0, oz = 0, ry = 0) => {
    const src = geo.index ? geo.toNonIndexed() : geo;
    const p = src.getAttribute('position'), n = src.getAttribute('normal');
    if (!p) { geo.dispose(); return; }
    const c = rgb(hex), cos = Math.cos(ry), sin = Math.sin(ry);
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
      P.push(ox + x * cos + z * sin, oy + y, oz - x * sin + z * cos);
      const nx = n ? n.getX(i) : 0, ny = n ? n.getY(i) : 0, nz = n ? n.getZ(i) : 0;
      N.push(nx * cos + nz * sin, ny, -nx * sin + nz * cos);
      C.push(c.r, c.g, c.b);
    }
    if (src !== geo) src.dispose();
    geo.dispose();
  };
  const cyl = (rt, rb, h, seg) => new THREE.CylinderGeometry(rt, rb, h, seg);
  const box = (w, h, d) => new THREE.BoxGeometry(w, h, d);
  if (kind === 'lamp') {
    put(cyl(0.22, 0.26, 0.28, 6), 0x3a4048, 0, -2.86, 0);
    put(cyl(0.08, 0.13, 7.2, 6), 0x3b414c, 0, 0, 0);
    put(box(0.10, 0.10, 1.35), 0x44505a, 0, 3.76, 0.66);
    put(box(0.10, 0.10, 1.05), 0x44505a, 0, 3.92, 1.75);
    put(box(0.52, 0.10, 0.58), 0xffe4a8, 0, 3.85, 2.24);
    put(box(0.60, 0.06, 0.66), 0x2d333b, 0, 3.93, 2.24);
  } else if (kind === 'tree') {
    put(cyl(0.14, 0.23, 2.3, 6), 0x6d5233, 0, -0.95, 0);
    put(new THREE.ConeGeometry(1.55, 4.0, 7), 0x397a3d, 0, 1.45, 0);
    put(new THREE.ConeGeometry(1.14, 3.0, 7), 0x2f6b34, 0, 2.35, 0);
  } else if (kind === 'bollard') {
    put(cyl(0.10, 0.12, 0.9, 6), 0x9aa0a6);
    put(cyl(0.115, 0.115, 0.12, 6), 0xf3e9bf, 0, 0.16, 0);
    put(cyl(0.14, 0.16, 0.10, 6), 0x6f767c, 0, -0.42, 0);
  } else if (kind === 'hydrant') {
    put(cyl(0.16, 0.20, 0.7, 8), 0xb3392f);
    put(cyl(0.21, 0.21, 0.09, 8), 0xd45243, 0, 0.36, 0);
    put(cyl(0.20, 0.22, 0.10, 8), 0x8d2c22, 0, -0.33, 0);
    put(box(0.16, 0.16, 0.30), 0xc9c2ad, 0.20, 0.04, 0);
  } else if (kind === 'bench') {
    put(box(1.62, 0.10, 0.60), 0x8b6238, 0, 0.06, 0);
    put(box(1.62, 0.62, 0.10), 0x74502c, 0, 0.44, -0.28);
    for (const x of [-0.66, 0.66]) {
      put(box(0.12, 0.50, 0.12), 0x394047, x, -0.20, -0.21);
      put(box(0.12, 0.50, 0.12), 0x394047, x, -0.20, 0.21);
      put(box(0.10, 0.08, 0.62), 0x4b555d, x, 0.40, 0);
    }
  } else if (kind === 'bin') {
    put(cyl(0.28, 0.24, 0.80, 8), 0x3c5148, 0, -0.02, 0);
    put(cyl(0.31, 0.30, 0.09, 8), 0x2c3e37, 0, 0.42, 0);
    put(cyl(0.26, 0.26, 0.06, 8), 0x5b7065, 0, 0.48, 0);
  } else {
    put(box(3.20, 2.10, 0.12), 0x2b4c6f, 0, 0, 0);
    put(box(3.45, 0.16, 0.36), 0xe7e3d5, 0, 1.14, 0);
    for (const x of [-1.52, 1.52]) put(box(0.12, 2.25, 0.12), 0x70787d, x, 0, 0);
    put(box(2.60, 0.18, 0.06), 0xe7e3d5, 0, 0.60, 0.09);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(N, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(C, 3));
  geo.computeBoundingSphere();
  return geo;
}

// ---------------------------------------------------------------
// [2026-12-14] 共享几何/材质：旧实现对每个块、每个 kind 都 new 一次
// geometry + MeshLambertMaterial。玩家跑过 N 块 = N×7 份 GPU 资源
// （上传时间 + 显存双重爆炸，低端机最先炸的就是这里）。
// 几何与材质与块无关，必须模块级共享、只创建一次。
// ---------------------------------------------------------------
const SHARED = new Map();   // kind.key -> { geo, mat }
function sharedOf(kind) {
  let s = SHARED.get(kind.key);
  if (!s) {
    const geo = kind.geo();
    const mat = new THREE.MeshLambertMaterial({ color: 0xffffff, vertexColors: true });
    geo.userData = { shared: true, kind: kind.key };
    s = { geo, mat };
    SHARED.set(kind.key, s);
  }
  return s;
}
/** 释放共享几何/材质（切换关卡、整体卸载时调用；不要对单块的 group 调 dispose） */
export function disposeSharedStreetProps() {
  for (const s of SHARED.values()) { s.geo.dispose(); s.mat.dispose(); }
  SHARED.clear();
}

// 复用常量：旧实现在每个实例上都 new THREE.Vector3(0,1,0) 和 new THREE.Vector3(x,y,z)
const _UP = new THREE.Vector3(0, 1, 0);
const _POS = new THREE.Vector3();
const _QUAT = new THREE.Quaternion();
const _SCALE = new THREE.Vector3(1, 1, 1);
const _MAT = new THREE.Matrix4();

/** 确定性伪随机（同 chunk 每次生成一致，避免闪变） */
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/**
 * 为一个 500m 分块生成街道陈设组。
 * @param {{id:string, cx:number, cz:number, half?:number, size?:number}} chunk
 * @param {{density?:number, maxPerChunk?:number}} [opts] 低端机降载（缺省 = 原行为）
 * @returns {THREE.Group}
 */
export function populateStreetProps(chunk, opts = {}) {
  const group = new THREE.Group();
  group.name = `props_${chunk.id}`;
  // [2026-12-14] 种子取整：cx/cz 若为浮点，乘加后直接位运算结果不可预期
  // （相邻块的种子可能撞车 → 同城道具分布成片重复）。取整后仍保证同块恒定。
  const seed = (Math.round(chunk.cx) * 31 + Math.round(chunk.cz) * 17 + 7) ^ 0;
  const rand = rng(seed);
  // chunkSize/2：优先用 chunk 自带尺寸；缺省沿用 500m 分块（原硬编码 250）
  const half = chunk.half || (chunk.size ? chunk.size / 2 : 250);
  const density = opts.density === undefined ? 1 : opts.density;   // 低端机可传 0.5
  for (const kind of PROP_KINDS) {
    let n = Math.round(kind.per * density);
    if (opts.maxPerChunk !== undefined) n = Math.min(n, opts.maxPerChunk);
    if (n <= 0) continue;
    const sh = sharedOf(kind);
    const mesh = new THREE.InstancedMesh(sh.geo, sh.mat, n);
    mesh.name = `${kind.key}_${chunk.id}`;
    // 实例矩阵一次写死后不再变 → 静态用法，避免驱动层按动态用法重分配
    if (mesh.instanceMatrix.setUsage) mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
    for (let i = 0; i < n; i++) {
      // 沿块内路缘带分布（边缘 12m 带内），避免落在路中
      const edge = rand() < 0.5;
      const x = edge ? (rand() < 0.5 ? -half + 6 + rand() * 12 : half - 18 + rand() * 12) : (rand() * 2 - 1) * half;
      const z = edge ? (rand() * 2 - 1) * half : (rand() < 0.5 ? -half + 6 + rand() * 12 : half - 18 + rand() * 12);
      _QUAT.setFromAxisAngle(_UP, rand() * Math.PI * 2);   // 轴复用，不再每实例 new Vector3
      _POS.set(chunk.cx + x, kind.y, chunk.cz + z);        // 位置复用
      _MAT.compose(_POS, _QUAT, _SCALE);
      mesh.setMatrixAt(i, _MAT);
    }
    mesh.instanceMatrix.needsUpdate = true;
    // 实例矩阵是世界空间坐标：必须按实例算包围球，否则（旧版 three 用局部几何包围球）
    // 整块道具会被视锥误剔除。算不出来就保守关掉剔除，宁可多画也不让道具消失。
    if (typeof mesh.computeBoundingSphere === 'function') {
      try { mesh.computeBoundingSphere(); mesh.frustumCulled = true; }
      catch (e) { mesh.frustumCulled = false; console.warn('[streetProps] 包围球计算失败，回退不剔除', e); }
    } else {
      mesh.frustumCulled = false;
    }
    group.add(mesh);
  }
  return group;
}

/** 街道陈设总量估算（供 diff 报批单引用） */
export function propsBudget(gridSize = 4, perChunk = PROP_KINDS.reduce((a, k) => a + k.per, 0)) {
  return { chunks: gridSize * gridSize, instancesPerChunk: perChunk, total: gridSize * gridSize * perChunk };
}
