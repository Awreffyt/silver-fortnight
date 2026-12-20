// cityBoxes.js — AABB world built from the city's InstancedMeshes.
// Feeds controller collisions, web anchors, line-of-sight and camera occlusion.
import * as THREE from 'three';

const CELL = 100;
// 单次 queryNearby 的半径上限（格数保护）：防止某个调用方传入巨大/NaN 半径时
// 把 cx/cz 双层循环跑到几百万次卡死主线程。2048m 已远超现有最大查询半径（dist+12 / 3m）。
const MAX_QUERY_R = 2048;

export function buildCityBoxes(world) {
  const aabbs = [];
  const _m = new THREE.Matrix4();

  for (const im of world.children) {
    if (!im.isInstancedMesh) continue;
    if (!im.geometry) continue;
    if (im.count <= 0) continue;
    if (!im.geometry.boundingBox) im.geometry.computeBoundingBox();
    const bb = im.geometry.boundingBox;
    if (!bb) continue;
    const { min, max } = bb;

    // 变换后 AABB = 中心点变换 + |矩阵线性部分| * 半长（与逐 8 角点等价，但无 Vector3 拷贝/迭代器）
    const lcx = (min.x + max.x) * 0.5, lcy = (min.y + max.y) * 0.5, lcz = (min.z + max.z) * 0.5;
    const lhx = (max.x - min.x) * 0.5, lhy = (max.y - min.y) * 0.5, lhz = (max.z - min.z) * 0.5;

    for (let i = 0; i < im.count; i++) {
      im.getMatrixAt(i, _m);
      const e = _m.elements;
      const e0 = e[0], e1 = e[1], e2 = e[2];
      const e4 = e[4], e5 = e[5], e6 = e[6];
      const e8 = e[8], e9 = e[9], e10 = e[10];

      const wcx = e0 * lcx + e4 * lcy + e8 * lcz + e[12];
      const wcy = e1 * lcx + e5 * lcy + e9 * lcz + e[13];
      const wcz = e2 * lcx + e6 * lcy + e10 * lcz + e[14];

      const hx = Math.abs(e0) * lhx + Math.abs(e4) * lhy + Math.abs(e8) * lhz;
      const hy = Math.abs(e1) * lhx + Math.abs(e5) * lhy + Math.abs(e9) * lhz;
      const hz = Math.abs(e2) * lhx + Math.abs(e6) * lhy + Math.abs(e10) * lhz;

      const x0 = wcx - hx, x1 = wcx + hx;
      const y0 = wcy - hy, y1 = wcy + hy;
      const z0 = wcz - hz, z1 = wcz + hz;

      if (!(x1 >= x0 && z1 >= z0)) continue;   // 退化实例（NaN/反向）不进碰撞世界

      // yaw-only city: AABBs are tight. skip near-flat decals (<0.4m tall, big footprint)
      const fp = Math.max(x1 - x0, z1 - z0);
      aabbs.push({
        x0, y0, z0, x1, y1, z1,
        collide: fp <= 80,            // giant merged districts (slums 400m) only block anchors/LOS
        tall: y1 - y0 > 9,
      });
    }
  }

  // spatial hash
  const cells = new Map();
  const key = (cx, cz) => cx * 100000 + cz;

  aabbs.forEach((b, i) => {
    if (!(b.x1 >= b.x0 && b.z1 >= b.z0)) return;
    const cx0 = Math.floor(b.x0 / CELL), cx1 = Math.floor(b.x1 / CELL);
    const cz0 = Math.floor(b.z0 / CELL), cz1 = Math.floor(b.z1 / CELL);
    for (let cx = cx0; cx <= cx1; cx++)
      for (let cz = cz0; cz <= cz1; cz++) {
        const k = key(cx, cz);
        let arr = cells.get(k);
        if (arr === undefined) { arr = []; cells.set(k, arr); }
        arr.push(i);
      }
  });

  // 去重用「代数戳」数组代替 Set：O(1) 无哈希、无分配、无逐帧 clear
  const stamp = new Int32Array(aabbs.length);
  let gen = 0;

  /**
   * @param {number} x @param {number} z @param {number} r 半径（米）
   * @param {Array} [out] 可选复用数组（调用方可用模块级 scratch 彻底消除逐帧分配）
   */
  function queryNearby(x, z, r, out) {
    const res = out || [];
    res.length = 0;
    if (!Number.isFinite(x) || !Number.isFinite(z)) return res;
    if (!(r > 0)) return res;
    if (r > MAX_QUERY_R) r = MAX_QUERY_R;

    gen++;
    if (gen >= 0x7fffffff) { stamp.fill(0); gen = 1; }

    const cx0 = Math.floor((x - r) / CELL), cx1 = Math.floor((x + r) / CELL);
    const cz0 = Math.floor((z - r) / CELL), cz1 = Math.floor((z + r) / CELL);
    for (let cx = cx0; cx <= cx1; cx++)
      for (let cz = cz0; cz <= cz1; cz++) {
        const arr = cells.get(key(cx, cz));
        if (arr === undefined) continue;
        for (let n = 0; n < arr.length; n++) {
          const i = arr[n];
          if (stamp[i] === gen) continue;
          stamp[i] = gen;
          res.push(i);
        }
      }
    return res;
  }

  return { aabbs, queryNearby };
}

// slab method: first intersection t∈[0,1] of segment p0→p1 with box (padded), 1 = no hit
// [perf] 逐轴展开，去掉原来的 [[...],[...],[...]] 临时数组 + 数组解构迭代器（每次调用 4 次分配）。
export function segmentAABB(p0, p1, b, pad = 0) {
  let t0 = 0, t1 = 1;

  const dx = p1.x - p0.x;
  if (Math.abs(dx) < 1e-9) {
    if (p0.x < b.x0 - pad || p0.x > b.x1 + pad) return 1;
  } else {
    let a = (b.x0 - pad - p0.x) / dx, c = (b.x1 + pad - p0.x) / dx;
    if (a > c) { const s = a; a = c; c = s; }
    if (a > t0) t0 = a;
    if (c < t1) t1 = c;
    if (t0 > t1) return 1;
  }

  const dy = p1.y - p0.y;
  if (Math.abs(dy) < 1e-9) {
    if (p0.y < b.y0 - pad || p0.y > b.y1 + pad) return 1;
  } else {
    let a = (b.y0 - pad - p0.y) / dy, c = (b.y1 + pad - p0.y) / dy;
    if (a > c) { const s = a; a = c; c = s; }
    if (a > t0) t0 = a;
    if (c < t1) t1 = c;
    if (t0 > t1) return 1;
  }

  const dz = p1.z - p0.z;
  if (Math.abs(dz) < 1e-9) {
    if (p0.z < b.z0 - pad || p0.z > b.z1 + pad) return 1;
  } else {
    let a = (b.z0 - pad - p0.z) / dz, c = (b.z1 + pad - p0.z) / dz;
    if (a > c) { const s = a; a = c; c = s; }
    if (a > t0) t0 = a;
    if (c < t1) t1 = c;
    if (t0 > t1) return 1;
  }

  return t0;
}
