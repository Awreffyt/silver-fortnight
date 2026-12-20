// miami_layer.js — 真实迈阿密建筑数据 → NOVA 场景（Y-up）运行时几何层
//
// 设计原则（重写版）：
//   1. 零程序生成城市：轮廓 / 高度 / 洞 / 区块键全部来自 urban_intake.py 导出的
//      miami_urban.json + urban_chunks/*.json。heightM 缺失(unverified)直接跳过，
//      绝不拿默认值冒充楼高。
//   2. 城市的"像不像"取决于立面细节覆盖率：迈阿密真实数据里 94% 是 <20m 的低层，
//      旧版把 <20m 全塞进 band 0(无窗白灰泥)，满城光板 → 看起来像空地。
//      重写版把 8~20m 的低层公寓改用带窗砖石档，让绝大多数楼都有门窗。
//   3. 照片级外观由 ambientCG/AI 摄影贴图承担；几何只负责真实轮廓 + 世界尺度 UV。
//
// 坐标：导入器已把 Z-up 转 Y-up，pts 是水平面 (X_t, Z_t) 二元组。
// ExtrudeGeometry 在 XY 平面挤出到 +Z，把 Shape 点写成 (x,-z) 后 rotateX(-π/2)
// 得到 (X_t, H, Z_t)——det=+1，绕序/法线/贴图手性保持。

import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { ChunkStream } from './nova_chunk_core.js?v=a7div2';

export const URBAN_DATA_URL = './data/miami_urban.json';
export const CHUNK_SIZE = 200;
const UV_SCALE = 0.25;   // 每 4 m 一个纹理周期（未走盒投影的兜底几何用）

// [纯色盒保险] PBR 材质注入的世界坐标窗格：不依赖 facade_atlas 是否异步加载，
// 也不增加 draw call（同一批合批材质内部多算几行像素）。照片贴图提供反照率，
// 这一层提供恒定的窗洞/楼层线/竖梃明暗，确保 7.5m 灰泥附属物也有可读立面。
const URBAN_VERT_COMMON = '\nvarying vec3 vUrbanW;\nvarying vec3 vUrbanN;';
const URBAN_VERT_BODY = '\nvUrbanW = (modelMatrix * vec4(position, 1.0)).xyz;\n' +
  'vUrbanN = normalize(mat3(modelMatrix) * normal);';
const URBAN_FRAG_COMMON = '\nvarying vec3 vUrbanW;\nvarying vec3 vUrbanN;\n' +
  'float urbanHash(vec2 p){ vec3 q=fract(vec3(p.xyx)*0.1031); ' +
  'q+=dot(q,q.yzx+33.33); return fract((q.x+q.y)*q.z); }';
const URBAN_FRAG_BODY = `
  if (abs(vUrbanN.y) < 0.70 && vUrbanW.y > 0.45) {
    float uAxis = abs(vUrbanN.x) > abs(vUrbanN.z) ? vUrbanW.z : vUrbanW.x;
    vec2 uCell = vec2(uAxis / 2.4, vUrbanW.y / 3.15);
    vec2 uF = fract(uCell);
    float uWin = step(0.14, uF.x) * step(uF.x, 0.86) *
                 step(0.18, uF.y) * step(uF.y, 0.82);
    float uVar = 0.70 + 0.30 * urbanHash(floor(uCell));
    float uFloor = 1.0 - smoothstep(0.0, 0.07, min(uF.y, 1.0 - uF.y));
    float uMullion = 1.0 - smoothstep(0.0, 0.05, min(uF.x, 1.0 - uF.x));
    float uShade = mix(1.0, mix(0.60, 0.86, uVar), uWin * 0.88);
    uShade *= (1.0 - 0.14 * uFloor) * (1.0 - 0.09 * uMullion);
    diffuseColor.rgb *= uShade;
  }
`;

// [内存修复] 占位图共享：ChunkedUrbanLayer 的 tex() 旧版对每一张贴图都
// document.createElement('canvas') 造一个 1×1 占位（13 档材质 × 4~5 张图 ≈ 60 个
// canvas + 2D context 常驻）。改为模块级共享两张：中性灰(反照率/粗糙度/AO)与
// 中性法线色。(法线图与其它图颜色不同，所以要两张。)
let _PH_IMG = null;
function placeholderImage(kind) {
  if (!_PH_IMG) _PH_IMG = {};
  if (_PH_IMG[kind] !== undefined) return _PH_IMG[kind] || null;
  try {
    const ph = document.createElement('canvas');
    ph.width = ph.height = 1;
    const pc = ph.getContext('2d');
    pc.fillStyle = kind === 'normal' ? 'rgb(128,128,255)' : 'rgb(190,186,178)';
    pc.fillRect(0, 0, 1, 1);
    _PH_IMG[kind] = ph;
  } catch (e) { _PH_IMG[kind] = false; }
  return _PH_IMG[kind] || null;
}

// ---------------------------------------------------------------------------
// 屋顶形态变体：迈阿密天际线千奇百怪，实楼有设备层/退台/顶塔/平顶之分。
// 用稳定 seed 让同高楼也有不同屋顶轮廓，打破"全城平顶方盒子"。
// 所有附加体统一转非索引（ExtrudeGeometry 非索引），保证 mergeGeometries 成功；
// 侧面由 reprojectUV 世界盒投影自动贴立面窗格，顶面采屋顶带，法线天然朝外。
// ---------------------------------------------------------------------------
function addRoofForm(geo, building) {
  const sd = seedOf(building.id, 'form');
  const v = sd % 10;
  if (v < 3) return geo;                       // 30% 保留平顶（真实存在）
  const bb = geo.boundingBox;
  if (!bb) return geo;
  const w = bb.max.x - bb.min.x, d = bb.max.z - bb.min.z;
  const H = building.heightM;
  if (w < 3 || d < 3 || H < 9) return geo;     // 过小/过矮的楼不加，避免噪点
  const cx = (bb.min.x + bb.max.x) / 2, cz = (bb.min.z + bb.max.z) / 2;
  // topY 取几何实际顶部（buildUrbanGeometry 已整体抬升 LIFT），避免设备层嵌进楼体。
  const topY = bb.max.y;
  const box = (sx, sy, sz, cy, ox, oz) => {
    const g = new THREE.BoxGeometry(sx, sy, sz).toNonIndexed();
    g.translate(cx + (ox || 0), cy, cz + (oz || 0));
    return g;
  };
  const adds = [];
  if (v < 6) {
    // 屋顶设备/楼梯间：占 40~55% 宽，高 2.2~4.2m
    const s = 0.40 + (sd % 4) * 0.05, hh = 2.2 + (sd % 5) * 0.5;
    adds.push(box(w * s, hh, d * s, topY + hh / 2, 0, 0));
  } else if (v < 8) {
    // 顶部退台塔：占 60% 宽，高 12~18% 楼高（封顶 9m）
    const hh = Math.min(H * (0.12 + (sd % 3) * 0.03), 9);
    adds.push(box(w * 0.60, hh, d * 0.60, topY + hh / 2, 0, 0));
  } else {
    // 双塔设备层：一高一低，工业感屋顶
    const hh = 2.0 + (sd % 3) * 0.5;
    adds.push(box(w * 0.26, hh, d * 0.30, topY + hh / 2, -w * 0.22, 0));
    adds.push(box(w * 0.26, hh * 0.8, d * 0.30, topY + hh * 0.4, w * 0.22, 0));
  }
  if (!adds.length) return geo;
  const all = [geo].concat(adds);
  const merged = mergeGeometries(all, false);
  all.forEach(g => { if (g !== merged) g.dispose(); });
  if (!merged) return geo;
  merged.computeBoundingBox();
  merged.computeBoundingSphere();
  return merged;
}

// ---------------------------------------------------------------------------
// [高楼立体感 · 几何分档] 只动渲染几何，不改 heightM / rings / 任何真实记录。
//   >60m  退台 + 塔冠 + 竖线脚（细长壁柱）
//   20~60m 每 2~3 层一道水平分隔带 + 屋顶女儿墙
//   <20m  檐口（屋顶设备仍由 addRoofForm 提供）
//
// 主体墙皮沿轮廓质心微内缩，给外挑线脚留出真实厚度；线脚外沿恰好回到原始
// 轮廓边界（AABB 不变），所以既有 bbox/轮廓断言与真实占地都不受影响。
// ---------------------------------------------------------------------------
const RENDER_LIFT = 0.35;
const FLOOR_UNIT = 3.35;        // 仅渲染用的层高参考，不写回数据

function insetRings(rings) {
  const ext = rings.find(r => r.role === 'exterior') || rings[0];
  const pts = ext && ext.pts;
  if (!pts || pts.length < 3) return rings;
  let minx = Infinity, maxx = -Infinity, minz = Infinity, maxz = -Infinity;
  for (const p of pts) {
    if (!p || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
    minx = Math.min(minx, p[0]); maxx = Math.max(maxx, p[0]);
    minz = Math.min(minz, p[1]); maxz = Math.max(maxz, p[1]);
  }
  if (!(maxx > minx) || !(maxz > minz)) return rings;
  const cx = (minx + maxx) / 2, cz = (minz + maxz) / 2;
  let maxR = 1;
  for (const p of pts) if (p) maxR = Math.max(maxR, Math.hypot(p[0] - cx, p[1] - cz));
  const inset = Math.min(0.75, Math.min(maxx - minx, maxz - minz) * 0.06);
  const s = Math.max(0.25, 1 - inset / maxR);
  return rings.map(r => ({
    role: r.role,
    pts: (r.pts || []).map(p => [cx + (p[0] - cx) * s, cz + (p[1] - cz) * s]),
  }));
}

/** 沿真实轮廓边贴一条外挑线脚；外侧面回到原轮廓，不扩 AABB。 */
function wallStrip(edge, cx, cz, t, yc, h, depth, width) {
  const mx = edge.p[0] + (edge.q[0] - edge.p[0]) * t;
  const mz = edge.p[1] + (edge.q[1] - edge.p[1]) * t;
  let nx = -edge.uz, nz = edge.ux;
  if (nx * (mx - cx) + nz * (mz - cz) < 0) { nx = -nx; nz = -nz; }
  const px = mx - nx * depth / 2, pz = mz - nz * depth / 2;
  const len = Math.max(0.4, Math.min(edge.L - 0.6, width));
  let g;
  if (Math.abs(edge.ux) < 1e-4 || Math.abs(edge.uz) < 1e-4) {
    // 轴对齐边直接给世界尺寸：不依赖 rotateY（几何在无 WebGL 的环境也可断言）。
    const sx = Math.abs(edge.ux) > 0.5 ? len : depth;
    const sz = Math.abs(edge.uz) > 0.5 ? len : depth;
    g = new THREE.BoxGeometry(sx, h, sz);
  } else {
    g = new THREE.BoxGeometry(len, h, depth);
    g.rotateY(Math.atan2(-edge.uz, edge.ux));
  }
  g = g.toNonIndexed();
  g.translate(px, yc, pz);
  return g;
}

// ---------------------------------------------------------------------------
// [几何级窗格] 直接把浅色墙面上的深色窗片合批进同一 chunk mesh：
// 2.6m 开间 × 3.2m 层高，窗片落在内缩墙面上并向外的法线偏 6cm，FrontSide 可见。
// 窗片顶点用 color attribute 标暗；reprojectUV 只在其上乘逐栋色扰，PBR 与
// nova 立面 shader 都能读到同一个对比信号，不依赖 facade_atlas 是否加载。
// ---------------------------------------------------------------------------
function makeWindowGeometry(insetPts, H, baseY) {
  if (!insetPts || insetPts.length < 4 || !(H > 6)) return null;
  const clean = insetPts.filter(p => p && Number.isFinite(p[0]) && Number.isFinite(p[1]));
  if (clean.length < 4) return null;
  let cx = 0, cz = 0;
  for (const p of clean) { cx += p[0]; cz += p[1]; }
  cx /= clean.length; cz /= clean.length;
  const edges = [];
  for (let i = 0; i < clean.length; i++) {
    const p = clean[i], q = clean[(i + 1) % clean.length];
    const dx = q[0] - p[0], dz = q[1] - p[1], L = Math.hypot(dx, dz);
    if (L < 2.5) continue;
    const ux = dx / L, uz = dz / L;
    let nx = -uz, nz = ux;
    const mx = (p[0] + q[0]) / 2, mz = (p[1] + q[1]) / 2;
    if (nx * (mx - cx) + nz * (mz - cz) < 0) { nx = -nx; nz = -nz; }
    const cols = Math.max(1, Math.min(8, Math.floor((L - 0.5) / 2.6)));
    edges.push({ p, ux, uz, nx, nz, L, cols });
  }
  if (!edges.length) return null;
  const totalCols = edges.reduce((s, e) => s + e.cols, 0);
  let rows = Math.max(1, Math.min(28, Math.floor((H - 1.6) / 3.2)));
  if (rows * totalCols > 260) rows = Math.max(1, Math.floor(260 / totalCols));
  const step = Math.max(3.2, (H - 2.6) / rows);
  const pos = [], nor = [], uv = [];
  const pushTri = (a, b, c, n, u0, v0, u1, v1, u2, v2) => {
    for (const [p, uu, vv] of [[a, u0, v0], [b, u1, v1], [c, u2, v2]]) {
      pos.push(p[0], p[1], p[2]); nor.push(n[0], n[1], n[2]); uv.push(uu, vv);
    }
  };
  for (let r = 0; r < rows; r++) {
    const y0 = baseY + 1.35 + r * step;
    const y1 = Math.min(y0 + 1.70, baseY + H + 0.3);
    if (y1 - y0 < 0.5) continue;
    for (const e of edges) {
      const cell = e.L / e.cols;
      const ww = Math.min(1.80, cell * 0.70);
      for (let c = 0; c < e.cols; c++) {
        const t = cell * (c + 0.5);
        const ax = e.p[0] + e.ux * (t - ww / 2) + e.nx * 0.06;
        const az = e.p[1] + e.uz * (t - ww / 2) + e.nz * 0.06;
        const bx = e.p[0] + e.ux * (t + ww / 2) + e.nx * 0.06;
        const bz = e.p[1] + e.uz * (t + ww / 2) + e.nz * 0.06;
        const A = [ax, y0, az], B = [bx, y0, bz], C = [bx, y1, bz], D = [ax, y1, az];
        const n = [e.nx, 0, e.nz];
        const flip = (-e.uz * e.nx + e.ux * e.nz) < 0;
        const u0 = t / 2.6, u1 = (t + ww) / 2.6;
        const v0 = y0 / 3.2, v1 = y1 / 3.2;
        if (flip) {
          pushTri(A, C, B, n, u0, v1, u1, v1, u1, v0);
          pushTri(A, D, C, n, u0, v1, u0, v0, u1, v1);
        } else {
          pushTri(A, B, C, n, u0, v0, u1, v0, u1, v1);
          pushTri(A, C, D, n, u0, v0, u1, v1, u0, v1);
        }
      }
    }
  }
  if (!pos.length) return null;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  return g;
}

function addHeightDetail(geo, building) {
  const H = building.heightM;
  const sd = seedOf(building.id, 'relief');
  const src = building.rings.find(r => r.role === 'exterior') || building.rings[0];
  const pts = src && src.pts;
  const bb = geo.boundingBox;
  if (!pts || pts.length < 3 || !bb) return addRoofForm(geo, building);
  const clean = pts.filter(p => p && Number.isFinite(p[0]) && Number.isFinite(p[1]));
  if (clean.length < 3) return addRoofForm(geo, building);
  let cx = 0, cz = 0;
  for (const p of clean) { cx += p[0]; cz += p[1]; }
  cx /= clean.length; cz /= clean.length;
  const w = bb.max.x - bb.min.x, d = bb.max.z - bb.min.z;
  const topY = (building.baseY || 0) + RENDER_LIFT + H;
  const adds = [];
  const edges = [];
  for (let i = 0; i < clean.length; i++) {
    const p = clean[i], q = clean[(i + 1) % clean.length];
    const dx = q[0] - p[0], dz = q[1] - p[1], L = Math.hypot(dx, dz);
    if (L < 1.5) continue;
    edges.push({ p, q, L, ux: dx / L, uz: dz / L });
  }
  if (!edges.length) return addRoofForm(geo, building);
  const sides = edges.slice(0, 6);

  if (H > 60) {
    // 竖线脚：沿每条边按真实长度布 1~3 根，贯通塔身，形成玻璃塔的竖向分格。
    for (const e of sides) {
      const n = Math.max(1, Math.min(3, Math.floor(e.L / 14)));
      for (let k = 0; k < n; k++) {
        adds.push(wallStrip(e, cx, cz, (k + 0.5) / n,
          topY - H * 0.44, H * 0.78, 0.42, 0.55));
      }
    }
    // 退台：塔身收进 22%，再叠一级更小的塔冠；塔尖按 seed 决定是否出现。
    const h1 = Math.min(H * 0.075, 14), h2 = Math.min(H * 0.045, 8);
    const bx = (bb.min.x + bb.max.x) / 2, bz = (bb.min.z + bb.max.z) / 2;
    const box = (sx, sy, sz, cy) => {
      const g = new THREE.BoxGeometry(sx, sy, sz).toNonIndexed();
      g.translate(bx, cy, bz);
      return g;
    };
    adds.push(box(w * 0.78, h1, d * 0.78, topY + h1 / 2));
    adds.push(box(w * 0.50, h2, d * 0.50, topY + h1 + h2 / 2));
    if (sd % 2 === 0) adds.push(box(0.6, Math.min(H * 0.04, 7), 0.6,
      topY + h1 + h2 + Math.min(H * 0.02, 3.5)));
    for (const e of sides) adds.push(wallStrip(e, cx, cz, 0.5, topY - 0.45, 0.9, 0.46, e.L));
  } else if (H > 20) {
    // 楼层分隔带：真实楼高上每 2~3 层一道水平线脚（渲染节奏，不写入数据）。
    const gap = FLOOR_UNIT * (2 + (sd % 2));
    let bands = 0;
    for (let y = topY - H + FLOOR_UNIT * 3; y < topY - 1.2 && bands < 5; y += gap) {
      for (const e of sides) adds.push(wallStrip(e, cx, cz, 0.5, y, 0.32, 0.32, e.L));
      bands++;
    }
    for (const e of sides) adds.push(wallStrip(e, cx, cz, 0.5, topY - 0.45, 0.9, 0.42, e.L));
  } else {
    // 低层檐口：给挡住窗顶的混凝土压一道水平线，屋面设备交给 addRoofForm。
    for (const e of sides) adds.push(wallStrip(e, cx, cz, 0.5, topY - 0.28, 0.56, 0.34, e.L));
  }

  let out = geo;
  if (adds.length) {
    const all = [geo].concat(adds);
    const merged = mergeGeometries(all, false);
    all.forEach(g => { if (g !== merged) g.dispose(); });
    if (merged) { out = merged; out.computeBoundingBox(); }
  }
  return addRoofForm(out, building);
}

// ---------------------------------------------------------------------------
// 单栋建筑 → BufferGeometry
// ---------------------------------------------------------------------------
export function buildUrbanGeometry(building) {
  if (!building || !Array.isArray(building.rings) || !building.rings.length) return null;
  const H = building.heightM;
  if (!(H > 0)) return null;                 // heightConfidence=unverified → 零伪造
  const srcExt = building.rings.find(r => r.role === 'exterior') || building.rings[0];
  if (!srcExt.pts || srcExt.pts.length < 3) return null;
  // 墙皮内缩预留外挑线脚厚度；原始 rings 仍是唯一真实轮廓来源，只在此处派生渲染几何。
  const rings = insetRings(building.rings);
  const ext = rings.find(r => r.role === 'exterior') || rings[0];
  const shape = new THREE.Shape();
  ext.pts.forEach((p, i) => i ? shape.lineTo(p[0], -p[1]) : shape.moveTo(p[0], -p[1]));
  shape.closePath();
  for (const h of rings) {
    if (h.role !== 'interior' || !h.pts || h.pts.length < 3) continue;
    const path = new THREE.Path();
    h.pts.forEach((p, i) => i ? path.lineTo(p[0], -p[1]) : path.moveTo(p[0], -p[1]));
    path.closePath();
    shape.holes.push(path);
  }
  // [沉地面修复] 地面层 y=0.02~0.08、楼底旧值 y=0：远景楼底被地面平板从低视角
  // 切平，看起来像"陷进地面"。做法：主体抬升 LIFT=0.35（高于最高地面层 0.08），
  // 再用同轮廓向下补一段地基裙边到 -1.5m，把地面与楼底之间的缝封死。
  // 楼"坐"在地上、有勒脚，主体立面完全露出，既不被切也不悬空。
  // 数据 baseY 全 0，抬升/裙边都是纯渲染常量，不改真实 heightM。
  const LIFT = 0.35;
  const by = building.baseY || 0;
  let geo = new THREE.ExtrudeGeometry(shape, {
    depth: H, bevelEnabled: false, steps: 1, curveSegments: 1,
  });
  geo.rotateX(-Math.PI / 2);
  geo.translate(0, by + LIFT, 0);
  // 地基裙边：同轮廓（含洞）向下挤出，封住地面平板与楼底之间的缝。
  const skirt = new THREE.ExtrudeGeometry(shape, {
    depth: LIFT + 1.5, bevelEnabled: false, steps: 1, curveSegments: 1,
  });
  skirt.rotateX(-Math.PI / 2);
  skirt.translate(0, by - 1.5, 0);
  const mergedBase = mergeGeometries([geo, skirt], false);
  if (mergedBase) {
    geo.dispose(); skirt.dispose(); geo = mergedBase;
  } else {
    skirt.dispose();  // 合并失败则退回仅主体，仍可渲染，不影响加载
  }
  // UV 按世界尺度归一，供未走 reproject 的路径直接复用
  const uv = geo.getAttribute('uv');
  if (uv) for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * UV_SCALE, uv.getY(i) * UV_SCALE);
  geo.computeVertexNormals();
  geo.computeBoundingBox();
  // [多样性] 按高度分档叠加立体细节（高层退台/塔冠/竖线脚、中层楼层带、低层檐口+屋顶设备）。
  // 必须在 reprojectUV 之前合并：新几何体随后一起走世界盒投影 + 色扰。
  let shaped = addHeightDetail(geo, building);
  // [几何窗格] 窗片直接并入同一合批网格，不新增材质/draw call；只有窗片顶点标暗。
  const insetExt = rings.find(r => r.role === 'exterior') || rings[0];
  const win = makeWindowGeometry(insetExt.pts, H, by + LIFT);
  if (win) {
    const start = shaped.getAttribute('position').count;
    const merged = mergeGeometries([shaped, win], false);
    if (merged) {
      shaped.dispose(); win.dispose(); shaped = merged;
      const n = shaped.getAttribute('position').count;
      const tint = new Float32Array(n * 3); tint.fill(1.12);
      for (let i = start; i < n; i++) {
        // 窗片必须一眼可见：约 1:10 的线性亮度差，白天图里是深灰蓝矩形。
        tint[i * 3] = 0.10; tint[i * 3 + 1] = 0.13; tint[i * 3 + 2] = 0.16;
      }
      shaped.setAttribute('color', new THREE.BufferAttribute(tint, 3));
    } else win.dispose();
  }
  // [尺度上限] 任何渲染细节（塔冠/设备/窗片）都不得把楼顶推过 heightM*1.25；
  // 水平方向也不得越出真实轮廓 AABB。只夹细节顶点，主体高度仍等于真实 heightM。
  const capY = by + LIFT + H * 1.25;
  let minx = Infinity, maxx = -Infinity, minz = Infinity, maxz = -Infinity;
  for (const p of srcExt.pts) {
    if (!p || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
    minx = Math.min(minx, p[0]); maxx = Math.max(maxx, p[0]);
    minz = Math.min(minz, p[1]); maxz = Math.max(maxz, p[1]);
  }
  const wp = shaped.getAttribute('position');
  if (wp) for (let i = 0; i < wp.count; i++) {
    const x = wp.getX(i), y = wp.getY(i), z = wp.getZ(i);
    wp.setXYZ(i, Math.max(minx, Math.min(maxx, x)),
                 Math.min(capY, y),
                 Math.max(minz, Math.min(maxz, z)));
  }
  shaped.computeVertexNormals();
  shaped.computeBoundingBox();
  shaped.computeBoundingSphere();
  return shaped;
}

/* [pp1-wiring] 平台各向异性上限：tuning.anisotropy 只做上限（min）。
   读不到平台信息 / unknown 平台 → 返回原值，贴图行为不变。 */
function platformAniso(base) {
  try {
    const g = (typeof globalThis !== 'undefined') ? globalThis : null;
    if (!g) return base;
    const p = g.__platformProfile;
    const tuning = (p && p.os && p.os !== 'unknown') ? p.tuning
      : (g.__mcPerf && g.__mcPerf.platform && g.__mcPerf.platform !== 'unknown' ? g.__mcPerf.platformTuning : null);
    const v = tuning ? Number(tuning.anisotropy) : NaN;
    if (Number.isFinite(v) && v > 0) return Math.min(base, v);
  } catch (e) { /* 平台信息不可读：不影响贴图 */ }
  return base;
}

// 稳定伪随机：同一 (id,key) 每次得到同样的分档 / 色扰 / UV 偏移。
function seedOf(id, key) {
  let h = 2166136261;
  const s = String(id == null ? key : id) + '|' + String(key || '');
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0) % 4096;
}

// [立面高度保真] 合批后单栋 userData.heightM 会丢，nova 的立面 shader 会把
// 整块楼都当成 0m 低层 → 全城灰盒子。合批前把每栋真实 heightM / 稳定种子 /
// 真实分区号写成逐顶点 attribute；nova 的 decorate 见到 aHeight 即原样保留。
function tagFacadeAttributes(geo, b) {
  const pos = geo && geo.getAttribute && geo.getAttribute('position');
  if (!pos) return geo;
  const n = pos.count;
  const H = new Float32Array(n), S = new Float32Array(n), Z = new Float32Array(n);
  const seed = seedOf(b && b.id, 'facade') / 4096;
  const zone = Number.isFinite(b && b.zoneIndex) ? b.zoneIndex : 0;
  H.fill(b && Number.isFinite(b.heightM) ? b.heightM : 0);
  S.fill(seed); Z.fill(zone);
  geo.setAttribute('aHeight', new THREE.BufferAttribute(H, 1));
  geo.setAttribute('aSeed', new THREE.BufferAttribute(S, 1));
  geo.setAttribute('aZone', new THREE.BufferAttribute(Z, 1));
  return geo;
}

// 立面分档（重写）：让低层也有窗，提升"城市感"覆盖率。
//   band 0 : <8m   灰泥（真低矮附属物：车库/围墙/设备房）
//   band 1 : 8~20m 砖石带窗低层公寓  ← 旧版这里是光板，迈阿密大多数楼
//   band 2 : 20~60m 混凝土框窗中层
//   band 3/4/5: >60m 三种玻璃幕墙塔
function bandOf(heightM, seed) {
  if (heightM > 60) return 3 + (seed % 3);
  if (heightM > 20) return 2;
  if (heightM > 8) return 1;
  return 0;
}

// 一张贴图覆盖的物理米数。带窗档统一 48m（14 层×16 开间，每层3.4m/每间3m），
// 避免把 48m 的图硬塞进一半尺寸导致窗格密度翻倍的马赛克。灰泥档无窗可小些。
function periodOf(band) {
  return band === 0 ? 24 : 48;
}

// ---------------------------------------------------------------------------
// 真实贴图 UV 重投影：ExtrudeGeometry 自带 UV 是 (周长,高度)，铺立面会撕裂。
// 改为世界尺度盒投影：竖直面沿墙展开(u)、按层高累进(v)，水平面采样屋顶带。
// ---------------------------------------------------------------------------
function reprojectUV(geo, period = 48, seed = 0) {
  if (!Number.isFinite(seed)) seed = 0;
  const pos = geo.getAttribute('position');
  const nor = geo.getAttribute('normal');
  let uv = geo.getAttribute('uv');
  if (!uv || uv.count !== pos.count) {
    uv = new THREE.BufferAttribute(new Float32Array(pos.count * 2), 2);
    geo.setAttribute('uv', uv);
  }
  // 逐栋错开 u/v 起点 + 随机水平翻转，破坏"全城同一张图"的集装箱条纹感。
  const offU = (seed * 0.6180339887) % 1;
  const offV = (seed * 0.4142135624) % 1;
  const flip = (seed % 2) ? -1 : 1;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const nx = nor ? nor.getX(i) : 0, ny = nor ? nor.getY(i) : 1, nz = nor ? nor.getZ(i) : 0;
    if (Math.abs(ny) > 0.72) {
      // 屋顶/水平面：固定采样贴图顶部预留的纯灰屋顶带，避免玻璃/窗格
      // 采到楼顶、斜光下泛青蓝描边。
      uv.setXY(i, 0.5, 0.993);
      continue;
    }
    const L = Math.hypot(nx, nz) || 1;
    const u = (x * (nz / L) - z * (nx / L)) / period;
    const v = y / period;
    uv.setXY(i, u * flip + offU, v + offV);
  }
  uv.needsUpdate = true;
  // aoMap 在 Three r152+ 读 uv1。复制同一份立面 UV，否则 AO 全采 0 → 整栋死黑。
  if (!geo.getAttribute('uv1')) {
    const a = new Float32Array(uv.count * 2);
    for (let i = 0; i < uv.count; i++) { a[i * 2] = uv.getX(i); a[i * 2 + 1] = uv.getY(i); }
    geo.setAttribute('uv1', new THREE.BufferAttribute(a, 2));
  }
  // 逐栋色扰：迈阿密街区真实楼色各异（奶白/暖黄/灰蓝），同贴图相邻楼也必须分辨。
  // 明度 0.80~1.18 / 冷暖 ±10%：比旧版 ±7% 明显，但不至于艳俗。
  const n = pos.count;
  const col = new Float32Array(n * 3);
  const old = geo.getAttribute('color');   // 几何窗片的暗色标记必须保留
  const lum = 0.80 + ((seed * 0.7548776662) % 1) * 0.38;
  const warm = 1 + (((seed * 0.3183098862) % 1) - 0.5) * 0.20;
  for (let i = 0; i < n; i++) {
    const k = old && old.count === n ? i * 3 : -1;
    col[i * 3] = lum * warm * (k >= 0 ? old.array[k] : 1);
    col[i * 3 + 1] = lum * (k >= 0 ? old.array[k + 1] : 1);
    col[i * 3 + 2] = lum / warm * (k >= 0 ? old.array[k + 2] : 1);
  }
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return geo;
}

// ---------------------------------------------------------------------------
// 多边形点包含（射线法），pts 为导入器输出的 (X_t, Z_t) 二元组。
// ---------------------------------------------------------------------------
function inRing(pts, px, pz) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i][0], zi = pts[i][1], xj = pts[j][0], zj = pts[j][1];
    if (((zi > pz) !== (zj > pz)) &&
        (px < (xj - xi) * (pz - zi) / (zj - zi) + xi)) inside = !inside;
  }
  return inside;
}

function inSolid(rings, px, pz) {
  const ext = rings.find(r => r.role === 'exterior') || rings[0];
  if (!inRing(ext.pts, px, pz)) return false;
  for (const h of rings) if (h.role === 'interior' && inRing(h.pts, px, pz)) return false;
  return true;
}

// 法线探针：顶面+Y / 底面-Y / 侧面指向空域，三类都要有且方向正确。
// 沿法线偏移一点做真实轮廓点包含：Q 落实体内才算错，落空域(含洞腔)即正确。
export function probeNormals(meshes, limit = 40) {
  let up = 0, down = 0, side = 0, outward = 0, checked = 0, bad = 0;
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  const ab = new THREE.Vector3(), ac = new THREE.Vector3(), n = new THREE.Vector3();
  const mid = new THREE.Vector3();
  // [性能] 兜底分支用的临时向量提到函数级复用（旧版每个侧向三角都 new Vector3 + clone）。
  const ctr = new THREE.Vector3(), off = new THREE.Vector3();
  const EPS = 0.05;
  for (const m of meshes.slice(0, limit)) {
    const g = m.geometry, pos = g.getAttribute('position');
    if (!pos) continue;
    const rings = m.userData && m.userData.rings;
    const index = g.getIndex();
    const tri = index ? index.count / 3 : pos.count / 3;
    // [性能] 包围盒中心是 mesh 级常量：旧版在三角循环里每个侧向三角都
    // computeBoundingBox()（遍历全部顶点）+ new Vector3()，240 三角就是 240 次全量扫描。
    if (!rings) {
      if (!g.boundingBox) g.computeBoundingBox();
      if (g.boundingBox) g.boundingBox.getCenter(ctr);
    }
    for (let t = 0; t < Math.min(tri, 240); t++) {
      const i0 = index ? index.getX(t * 3) : t * 3;
      const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
      a.fromBufferAttribute(pos, i0); b.fromBufferAttribute(pos, i1); c.fromBufferAttribute(pos, i2);
      ab.subVectors(b, a); ac.subVectors(c, a); n.crossVectors(ab, ac).normalize();
      if (!Number.isFinite(n.x + n.y + n.z)) { bad++; continue; }
      checked++;
      if (n.y > 0.85) up++;
      else if (n.y < -0.85) down++;
      else {
        side++;
        mid.copy(a).add(b).add(c).multiplyScalar(1 / 3);
        if (!rings) {
          off.copy(mid).sub(ctr).setY(0);
          if (n.dot(off) > 0) outward++;
        } else {
          const qx = mid.x + n.x * EPS, qz = mid.z + n.z * EPS;
          if (!inSolid(rings, qx, qz)) outward++;
        }
      }
    }
  }
  const ratio = side ? +(outward / side).toFixed(4) : null;
  return { checked, up, down, side, outward, sideOutwardRatio: ratio,
           nonFinite: bad, ok: up > 0 && down > 0 && side > 0 && bad === 0
                      && (side === 0 || outward / side > 0.9) };
}

// ---------------------------------------------------------------------------
// 挂载真实城市层（整份单文件数据路径）。data 为空/全挂起时返回空壳，零伪造。
// ---------------------------------------------------------------------------
export function mountUrbanLayer(scene, data, opts = {}) {
  const buildings = (data && data.buildings) || [];
  const chunks = (data && data.chunks) || [];
  const groups = new Map();
  const meshes = [];
  const skipped = { noHeight: 0, noRings: 0, buildFail: 0, firstBuildError: null };
  const radius = opts.radius || 1050;
  const mat = opts.material || new THREE.MeshStandardMaterial({
    color: 0xd8c9ad, roughness: 0.86, metalness: 0.04, side: THREE.FrontSide,
  });
  for (const ck of chunks) {
    const g = new THREE.Group();
    g.name = 'urban:' + ck.key;
    g.userData = { key: ck.key, cx: ck.cx, cz: ck.cz, count: ck.count };
    g.visible = true;
    groups.set(ck.key, g);
    scene.add(g);
  }
  const ensureGroup = key => {
    let g = groups.get(key);
    if (!g) {
      const [ix, iz] = key.split(',').map(Number);
      g = new THREE.Group(); g.name = 'urban:' + key;
      g.userData = { key, cx: (ix + 0.5) * CHUNK_SIZE, cz: (iz + 0.5) * CHUNK_SIZE, count: 0 };
      groups.set(key, g); scene.add(g);
    }
    return g;
  };
  for (const b of buildings) {
    if (!b.rings || !b.rings.length) { skipped.noRings++; continue; }
    if (!(b.heightM > 0)) { skipped.noHeight++; continue; }
    let geo;
    try { geo = buildUrbanGeometry(b); }
    catch (e) {
      // [不吞异常] 记录首个失败原因，便于定位构建异常（计数照旧）。
      skipped.buildFail++;
      if (!skipped.firstBuildError) skipped.firstBuildError = String(e && e.message || e).slice(0, 120);
      continue;
    }
    if (!geo) { skipped.buildFail++; continue; }
    const primary = (b.chunkKeys && b.chunkKeys[0]) || '0,0';
    const mesh = new THREE.Mesh(geo, opts.materialFactory ? opts.materialFactory(b) : mat);
    mesh.name = 'urban:' + b.id;
    mesh.castShadow = false; mesh.receiveShadow = false;
    mesh.userData = { id: b.id, chunkKeys: b.chunkKeys, heightSource: b.heightSource,
                      heightM: b.heightM, crossBlock: !!b.crossBlock, rings: b.rings };
    ensureGroup(primary).add(mesh);
    meshes.push(mesh);
  }
  const api = {
    brand: 'NOVA.urban', groups, meshes, skipped,
    chunkCount: groups.size, buildingCount: meshes.length,
    update(cameraPos, r = radius) {
      let visible = 0;
      const r2 = r * r;
      for (const g of groups.values()) {
        const dx = g.userData.cx - cameraPos.x, dz = g.userData.cz - cameraPos.z;
        const on = dx * dx + dz * dz <= r2;
        g.visible = on;
        if (on) visible++;
      }
      return visible;
    },
    setRadius(r) { api.radius = r; return api.update(new THREE.Vector3(0, 0, 0), r); },
    radius,
    normalsProbe() { return probeNormals(meshes); },
    state() {
      return {
        brand: 'NOVA.urban', chunkCount: groups.size, buildingCount: meshes.length,
        skipped, radius: api.radius,
        visibleChunks: [...groups.values()].filter(g => g.visible).length,
        triangles: meshes.reduce((s, m) => s + (m.geometry.getIndex()
          ? m.geometry.getIndex().count / 3 : m.geometry.getAttribute('position').count / 3), 0),
        uvScaled: UV_SCALE,
      };
    },
    dispose() {
      for (const m of meshes) m.geometry.dispose();
      for (const g of groups.values()) scene.remove(g);
      // [bug 修复] 旧版条件只挡了 materialFactory，没挡「外部注入的 opts.material」：
      // 调用方把自己的材质传进来，dispose 时会被这里一起销毁（之后再用就是空对象）。
      // 只释放本函数自己 new 出来的那个。
      if (!opts.materialFactory && !opts.material && mat.dispose) mat.dispose();
      meshes.length = 0; groups.clear();
    },
  };
  return api;
}

// ---------------------------------------------------------------------------
// 分块运行时：按相机位置懒加载 200m 区块，进入半径才 fetch，离场释放显存。
// ---------------------------------------------------------------------------
export class ChunkedUrbanLayer {
  constructor(scene, manifest, opts = {}) {
    this.scene = scene;
    this.manifest = manifest;
    this.base = opts.base || './data/';
    this.radius = opts.radius || 1050;
    this.groups = new Map();
    this.byKey = new Map();
    this.loaded = new Set();
    this.loading = new Set();
    this.seen = new Set();
    this.requests = 0;
    this.errors = [];
    this.bucketCache = new Map();   // file → Promise<json>，同桶多块只请求一次
    this.meshByKey = new Map();
    this.built = 0;
    this.concurrency = opts.concurrency || 8;
    this.skipped = { duplicate: 0, noHeight: 0, buildFail: 0, unloaded: 0, firstBuildError: null };
    // [不释放外部材质] opts.material 由调用方拥有：dispose 时必须跳过它（旧版会连带销毁）。
    this.externalMaterial = opts.material || null;
    // [性能] get meshes 的结果缓存（旧版每帧重建数组 + traverse 每个 chunk），
    // 只在挂载/卸载/销毁时失效。
    this._meshesCache = null;
    // 六档照片级材质。map 是照片级迈阿密立面 Color；normal/roughness/位移
    // 沿用 ambientCG CC0 摄影测量数据，保证窗洞凹凸的真实立体感。
    const TL = new THREE.TextureLoader();
    // [贴图慢修复] 全局开启纹理缓存：13 种材质共用了大量同名贴图
    // (Facade001/005/006/018A/020A 的 Normal/Roughness/AO)，不开 Cache 会让
    // 每种材质各自发一遍 HTTP + 解码一遍 1024²图；开启后同名 URL 只请求/解码一次。
    if (THREE.Cache) THREE.Cache.enabled = true;
    // 全局贴图显存记账：uuid→字节，跨 chunk 去重（chunk 级会把共享贴图
    // 重复计几十次，实测 11.6GB 假账）。
    if (!globalThis.__texMemMap) { globalThis.__texMemMap = new Map(); globalThis.__texMemTotal = 0; }
    // 本次新增 BakedN（018A/020A/Plaster006）+ 通道图降采样，破缓存版本号更新。
    const TEX_VER = '20261129asphalt';
    const tex = (f, srgb) => {
      /* [性能/显存] 同一个 URL 只建一个 Texture 对象并复用：
         THREE.Cache 只缓存"图片文件数据"，TextureLoader.load 每次调用仍会 new 一个
         Texture → 13 档材质共用同一批 acg_* 图时，同一张图会被上传成十几个 GL 纹理。
         这里按 URL(+色彩空间) 记住第一次的结果，后续材质共享同一个 Texture（画质不变）。 */
      if (!this._texMemo) this._texMemo = new Map();
      const memoKey = f + (srgb ? '|srgb' : '');
      if (this._texMemo.has(memoKey)) return this._texMemo.get(memoKey);
      // 贴图内容变了但同名时,服务端 max-age 会让手机一直拿旧图；
      // 改图只改这个版本号常量即可强制刷新。
      const t = TL.load('./textures/real/' + f + '?v=' + TEX_VER, loaded => {
        try {
          const img = loaded && loaded.image;
          const w = img && (img.width || img.videoWidth), h = img && (img.height || img.videoHeight);
          if (w && h && !globalThis.__texMemMap.has(loaded.uuid)) {
            const bytes = w * h * 4;
            globalThis.__texMemMap.set(loaded.uuid, bytes);
            globalThis.__texMemTotal += bytes;
          }
        } catch (e) { /* 记账失败不影响渲染 */ }
      });
      // [七彩斑纹根治] THREE.TextureLoader.load 返回的 Texture 在图片就绪前没有
      // image，材质却立刻绑定它。建筑区块边走边加载，空纹理被 GPU 采样的窗口期
      // 很长 —— 真机上读到未初始化显存就是诡异的七彩斑纹/彩噪。先塞一张 1×1
      // 中性占位图：加载完成 three 会自动把 image 覆盖成真实图，不影响最终画质；
      // 加载期间显示的是中性色而不是花屏。法线贴图用中性法线色(128,128,255)。
      // [内存修复] 占位图改为模块级共享（原来每张贴图各造一个 canvas）。
      try {
        const ph = placeholderImage(/Normal|BakedN/i.test(f) ? 'normal' : 'albedo');
        if (ph) { t.image = ph; t.needsUpdate = true; }
      } catch (e) { /* 占位失败不致命，退回原行为 */ }
      t.wrapS = t.wrapT = THREE.RepeatWrapping;
      // [贴图慢修复] anisotropy 8→4：各向异性过滤是采样开销大头，
      // 手机端 4 已足够清晰（透视地面/立面），桌面端保持 8。
      t.anisotropy = platformAniso(MOBILE_RT ? 4 : 8);
      if (srgb) t.colorSpace = THREE.SRGBColorSpace;
      this._texMemo.set(memoKey, t);
      return t;
    };
    // 移动端用 CPU 预烘焙法线（窗洞凹凸加载前算好，GPU 每像素只采样 1 次），
    // 桌面端保留原生法线 + GPU POM 视差。
    const MOBILE_RT = !!(globalThis.__mcPerf && globalThis.__mcPerf.isMobileUA);
    // [贴图慢修复] 本次为 018A/020A/Plaster006 也生成了 BakedN(250~293KB)，
    // 手机端全部走烘焙法线，不再拉 6~8MB 的 2048² NormalGL（省 ~20MB 首屏流量）。
    const BAKED = ['Facade001', 'Facade005', 'Facade006', 'Facade018A', 'Facade020A', 'PaintedPlaster006'];
    // POM 视差只在桌面端对有 Displacement 图的 3 种开启（018A/020A/Plaster006 无该图）。
    const POM = ['Facade001', 'Facade005', 'Facade006'];
    // [多样性] colorName 可与 PBR 通道名不同：新迈阿密外观只换 Color 贴图，
    // 法线/粗糙度/AO 复用同结构建筑的真实摄影测量通道，窗洞凹凸立体感不变。
    const mkMat = (name, rough = 0.84, metal = 0.0, colorName = name) => {
      const m = new THREE.MeshStandardMaterial({
        map: tex('acg_' + colorName + '_Color.jpg', true),
        normalMap: tex('acg_' + name + (MOBILE_RT && BAKED.includes(name) ? '_BakedN' : '_NormalGL') + '.jpg', false),
        normalScale: MOBILE_RT ? new THREE.Vector2(0.85, 0.85) : new THREE.Vector2(0.45, 0.45),
        roughnessMap: tex('acg_' + name + '_Roughness.jpg', false),
        aoMap: (['Facade001', 'Facade005', 'Facade006'].includes(name)
          ? (() => { const t = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1); t.needsUpdate = true; return t; })()
          : tex('acg_' + name + '_AmbientOcclusion.jpg', false)),
        aoMapIntensity: 0.45,
        color: 0xffffff, roughness: rough, metalness: metal,
        vertexColors: true, side: THREE.FrontSide,
      });
      const hasDisp = !MOBILE_RT && POM.includes(name);
      const disp = hasDisp ? tex('acg_' + name + '_Displacement.jpg', false) : null;
      m.userData.pom = hasDisp;
      m.userData.dispTex = hasDisp ? disp : null;
      m.onBeforeCompile = sh => {
        sh.uniforms.uDispMap = { value: hasDisp ? disp : null };
        sh.uniforms.uPomScale = { value: hasDisp ? 0.030 : 0.0 };
        // 世界坐标 varying：低层灰泥/砖墙也要有恒定窗格，不靠异步图集。
        sh.vertexShader = sh.vertexShader
          .replace('#include <common>', '#include <common>' + URBAN_VERT_COMMON)
          .replace('#include <begin_vertex>', '#include <begin_vertex>' + URBAN_VERT_BODY);
        sh.fragmentShader = sh.fragmentShader
          .replace('#include <common>',
            '#include <common>\n uniform sampler2D uDispMap;\n uniform float uPomScale;\n float pomDepth(vec2 uv){ return texture2D(uDispMap, uv).r; }')
          .replace('#include <map_fragment>', `
            #ifdef USE_MAP
            vec2 pomUv = vMapUv;
            if (uPomScale > 0.0) {
              vec3 dpdx = dFdx(-vViewPosition);
              vec3 dpdy = dFdy(-vViewPosition);

              vec2 dtdx = dFdx(vMapUv);
              vec2 dtdy = dFdy(vMapUv);
              vec3 T = normalize(dpdx * dtdy.y - dpdy * dtdx.y);
              vec3 B = normalize(-dpdx * dtdx.x + dpdy * dtdx.y);
              vec3 N = normalize(vNormal);
              T = normalize(T - N * dot(N, T));
              B = normalize(cross(N, T));
              vec3 V = normalize(vViewPosition);
              vec2 vTangent = vec2(dot(V, T), dot(V, B));
              float layers = mix(28.0, 12.0, clamp(abs(V.z), 0.0, 1.0));
              float layerH = 1.0 / layers;
              float curDepth = 1.0;
              vec2 stepUv = vTangent * (uPomScale / layers) / max(abs(V.z), 0.35);
              vec2 pomCur = vMapUv;
              for (int i = 0; i < 32; i++) {
                float h = 1.0 - pomDepth(pomCur);
                if (h >= curDepth) break;
                pomCur -= stepUv;
                curDepth -= layerH;
              }
              float hAfter = 1.0 - pomDepth(pomCur);
              float hBefore = curDepth + layerH;
              float w = (hBefore - hAfter) / max(hBefore - curDepth, 1e-4);
              pomUv = pomCur - stepUv * (1.0 - clamp(w, 0.0, 1.0));
            }
            vec4 sampledDiffuseColor = texture2D(map, pomUv);
            #ifdef DECODE_VIDEO_TEXTURE
              sampledDiffuseColor = sRGBTransferEOTF(sampledDiffuseColor);
            #endif
            diffuseColor *= sampledDiffuseColor;
            // [多样性] 旧的 pow(0.96) 提亮暗部、压缩逐栋色扰对比，导致全城偏白；
            // 改为 1.0 保留真实反照率差异，让奶白/暖黄/灰蓝楼色分明。
            diffuseColor.rgb = clamp(pow(diffuseColor.rgb, vec3(1.0)) * vec3(1.0,1.0,0.99), 0.0, 1.0);
            #endif
            `)
          .replace('#include <color_pars_fragment>',
            '#include <color_pars_fragment>' + URBAN_FRAG_COMMON)
          .replace('#include <normal_fragment_begin>',
            '#include <normal_fragment_begin>' + URBAN_FRAG_BODY);
        m.userData.pomShader = sh;
      };
      return m;
    };
    // 六档：0 低矮灰泥 / 1 带窗砖石低层 / 2 混凝土中层 / 3-5 三种玻璃塔
    this.matStucco = opts.material || mkMat('PaintedPlaster006', 0.96);
    this.matMixed = this.matStucco === opts.material ? this.matStucco : mkMat('Facade018A', 0.86);
    this.matConcrete = this.matStucco === opts.material ? this.matStucco : mkMat('Facade020A', 0.82);
    // [2026-11-27 黑楼修复] 玻璃塔旧版 metalness 0.08~0.12：无 envMap 或软渲染下
    // 金属没有漫反射、只反射环境，环境贴图未就绪时就整栋纯黑剪影。归零金属度后
    // 玻璃材质靠贴图本身的高光/反射烘焙表现质感，任何设备都不再黑楼。
    this.matGlass = this.matStucco === opts.material ? this.matStucco : mkMat('Facade001', 0.30, 0.0);
    this.matGlassB = this.matStucco === opts.material ? this.matStucco : mkMat('Facade005', 0.34, 0.0);
    this.matGlassC = this.matStucco === opts.material ? this.matStucco : mkMat('Facade006', 0.38, 0.0);
    // [多样性] 4 张新增迈阿密外观：薄荷绿Deco/奶白Deco/蓝绿玻璃/高层阳台。
    // 只换 Color，法线/粗糙度/AO 复用结构相近的原材质（窗洞立体感保留）。
    const mkVariant = (pbrName, colorName, rough, metal = 0.0) =>
      this.matStucco === opts.material ? this.matStucco : mkMat(pbrName, rough, metal, colorName);
    this.matDecoMint  = mkVariant('Facade018A', 'MiamiDecoMint', 0.86);
    this.matDecoCream = mkVariant('PaintedPlaster006', 'MiamiDecoCream', 0.94);
    this.matGlassGreen= mkVariant('Facade001', 'MiamiGlassGreen', 0.30);
    this.matHighBal   = mkVariant('Facade020A', 'MiamiHighBalcony', 0.82);
    // [多样性] 3 种染色变体：保真实窗格阳台结构，只换楼色（迈阿密常见的薄荷绿/珊瑚粉/灰蓝）。
    this.matTintMint  = mkVariant('Facade020A', 'MiamiTintMint', 0.82);
    this.matTintCoral = mkVariant('Facade020A', 'MiamiTintCoral', 0.82);
    this.matTintBlue  = mkVariant('Facade020A', 'MiamiTintBlue', 0.82);
    // 照片贴图已含真实反照率，只做极轻微暖偏，不再整体放大（避免白塔过曝）。
    this.allMats = [this.matStucco, this.matMixed, this.matConcrete, this.matGlass,
                    this.matGlassB, this.matGlassC, this.matDecoMint, this.matDecoCream,
                    this.matGlassGreen, this.matHighBal,
                    this.matTintMint, this.matTintCoral, this.matTintBlue];
    for (const m of this.allMats) {
      if (m && m.color && m !== opts.material) m.color.setRGB(1.04, 1.0, 0.95);
    }
    // 每档的候选材质：同档内按 seed 稳定选一个，相邻楼大概率不同外观。
    // band0 灰泥 / band1 低层 / band2 中层 / band3-5 玻璃塔
    // [多样性 v2] ArtDeco 特写贴图(Mint/Cream)是透视特写、非可平铺立面——
    // 贴到整栋宽楼会变成一整块浮雕巨墙，不像楼。故只留给 band0 极小附属物；
    // 低层/中层只用真正可平铺、带规则窗格的立面（红砖框窗/阳台/混凝土/玻璃）。
    this.bandVariants = [
      [this.matStucco],                                       // 0: <8m 灰泥附属物（特写图贴小楼也怪，纯灰泥即可）
      [this.matMixed, this.matHighBal, this.matTintMint, this.matTintCoral, this.matTintBlue], // 1: 8-20m 低层(红砖/阳台/薄荷绿/珊瑚粉/灰蓝)
      [this.matConcrete, this.matHighBal, this.matTintMint, this.matTintCoral, this.matTintBlue], // 2: 20-60m 中层
      [this.matGlass, this.matGlassGreen, this.matGlassB],    // 3: >60m 玻璃塔A
      [this.matGlassB, this.matGlassGreen, this.matGlassC],   // 4: 玻璃塔B
      [this.matGlassC, this.matGlass, this.matGlassGreen],    // 5: 玻璃塔C
    ];
    this.material = this.matStucco;
    for (const c of manifest.chunks || []) this.byKey.set(c.key, c);
  }
  get meshes() {
    // [性能 热路径] nova_urban 的 _decorateNew 每帧调用本 getter：旧版每次都新建数组并
    // traverse 每个 chunk holder（数百个 mesh）→ 每帧几百次分配 + 全量遍历。
    // 改为缓存，只在 load/_buildChunkMesh/_unload/dispose 时失效。
    // 注意：返回的是内部共享数组，调用方不要就地修改。
    if (this._meshesCache) return this._meshesCache;
    const out = [];
    for (const o of this.meshByKey.values()) {
      if (o.isMesh) out.push(o);
      else o.traverse(c => { if (c.isMesh) out.push(c); });
    }
    this._meshesCache = out;
    return out;
  }
  _ensureGroup(key) {
    let g = this.groups.get(key);
    if (!g) {
      const c = this.byKey.get(key);
      if (!c) return null;
      g = new THREE.Group();
      g.name = 'urban:' + key;
      g.userData = { key, cx: c.cx, cz: c.cz, count: c.count, file: c.file };
      g.visible = true;
      this.groups.set(key, g);
      this.scene.add(g);
    }
    return g;
  }
  // 旧单文件加载路径（无 chunked 清单时的兜底）
  async load(key) {
    if (this.loaded.has(key) || this.loading.has(key)) return;
    const c = this.byKey.get(key);
    if (!c) return;
    this.loading.add(key);
    try {
      if (!this.bucketCache.has(c.file)) {
        this.bucketCache.set(c.file,
          fetch(this.base + c.file)
            .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); }));
        this.requests++;
      }
      const d = await this.bucketCache.get(c.file);
      const arr = d.byChunk ? (d.byChunk[key] || []) : (d.buildings || []);
      const geos = [];
      for (const b of arr) {
        if (!(b.heightM > 0)) { this.skipped.noHeight++; continue; }
        if (this.seen.has(b.id)) { this.skipped.duplicate++; continue; }
        let geo = null;
        try { geo = buildUrbanGeometry(b); } catch (e) {
          // [不吞异常] 单栋构建异常留第一条原因（计数照旧累加）。
          if (!this.skipped.firstBuildError) this.skipped.firstBuildError = String(e && e.message || e).slice(0, 120);
          geo = null;
        }
        if (!geo) { this.skipped.buildFail++; continue; }
        this.seen.add(b.id);
        geos.push(tagFacadeAttributes(geo, b));
      }
      if (geos.length) {
        let merged = geos[0];
        if (geos.length > 1) {
          const m = mergeGeometries(geos, false);
          if (m) { geos.forEach(g => g.dispose()); merged = m; }
          else { this.skipped.buildFail += geos.length; geos.forEach(g => g.dispose()); return; }
        }
        merged.computeBoundingSphere();
        const mesh = new THREE.Mesh(merged, this.material);
        mesh.name = 'urban:' + key;
        mesh.castShadow = false; mesh.receiveShadow = false;
        mesh.userData = { key, buildings: geos.length, chunkKeys: [key] };
        const g = this._ensureGroup(key);
        if (!g) { merged.dispose(); return; }
        g.add(mesh);
        this.meshByKey.set(key, mesh);
        this._meshesCache = null;
        this.built += geos.length;
      }
      this.loaded.add(key);
    } catch (e) {
      this.bucketCache.delete(c.file);
      this.errors.push({ key, error: String(e && e.message || e).slice(0, 160) });
    } finally {
      this.loading.delete(key);
    }
  }
  _unload(key) {
    if (this.chunkRings) this.chunkRings.delete(key);
    if (this.lcr && this.lcr.unmount) {
      // [不吞异常] 外部卸载钩子失败要留痕，否则显存/资源泄漏查不到。
      try { this.lcr.unmount(key); } catch (e) {
        this.errors.push({ key, op: 'lcr.unmount', msg: String(e && e.message || e).slice(0, 160) });
      }
    }
    const m = this.meshByKey.get(key);
    if (!m) { this.loaded.delete(key); return; }
    m.traverse(ch => { if (ch.isMesh && ch.geometry) ch.geometry.dispose(); });
    if (m.parent) m.parent.remove(m);
    this.meshByKey.delete(key);
    this._meshesCache = null;
    this.loaded.delete(key);
    this.skipped.unloaded++;
  }
  // ChunkStream 挂载路径：rows 来自桶解码，按 6 档构建合并网格（6 个 draw call）。
  _buildChunkMesh(key, rows) {
    if (!Array.isArray(rows) || !rows.length) return null;
    const c = this.byKey.get(key);
    if (!c) return null;
    // [多样性] 桶按"实际用到的材质"动态建立，不再固定 6 档。
    // 每栋楼 bandOf 定结构档，(seed>>3) 在同档候选里选一种外观，
    // 合并后 draw call = 本块用到的材质数，通常 6~10 个，手机端可控。
    const matIndex = new Map();   // material.uuid → bucket 序号
    const buckets = [];
    const mats = [];
    let builtN = 0;
    for (const b of rows) {
      if (!(b.heightM > 0)) { this.skipped.noHeight++; continue; }
      const bg = buildUrbanGeometry(b);
      if (!bg) { this.skipped.buildFail++; continue; }
      const sd = seedOf(b.id, key);
      const band = bandOf(b.heightM, sd);
      reprojectUV(bg, periodOf(band), sd);
      const variants = this.bandVariants[band];
      const mat = variants[(sd >>> 3) % variants.length];
      tagFacadeAttributes(bg, b);   // 合批后仍按每栋真实 heightM 选玻璃/砖石/灰泥档
      let bi = matIndex.get(mat.uuid);
      if (bi === undefined) { bi = mats.length; matIndex.set(mat.uuid, bi); mats.push(mat); buckets.push([]); }
      buckets[bi].push(bg);
      builtN++;
    }
    if (!builtN) return null;
    const g = this._ensureGroup(key);
    if (!g) { buckets.forEach(a => a.forEach(x => x.dispose())); return null; }
    // 保留本块真实轮廓供街面着色器建距离场，避免整片街区变灰板。
    this.chunkRings = this.chunkRings || new Map();
    this.chunkRings.set(key, rows.map(b => b && b.rings).filter(Boolean));
    const holder = new THREE.Group();
    holder.name = 'urban:' + key;
    let tris = 0, verts = 0;
    for (let i = 0; i < mats.length; i++) {
      const arr = buckets[i];
      if (!arr.length) continue;
      let merged = arr.length > 1 ? mergeGeometries(arr, false) : arr[0];
      if (arr.length > 1) arr.forEach(x => x.dispose());
      if (!merged) { this.skipped.buildFail += arr.length; continue; }
      if (!merged.getAttribute('position') || !merged.getAttribute('position').count) {
        this.skipped.buildFail += arr.length; merged.dispose(); continue;
      }
      merged.computeBoundingSphere();
      const m = new THREE.Mesh(merged, mats[i]);
      m.frustumCulled = true;
      m.userData = { band: i };
      tris += merged.getIndex() ? merged.getIndex().count / 3 : merged.getAttribute('position').count / 3;
      verts += merged.getAttribute('position').count;
      holder.add(m);
    }
    if (!holder.children.length) return null;
    holder.userData = { key, triangles: tris, verts, buildings: builtN };
    g.add(holder);
    this.meshByKey.set(key, holder);
    this._meshesCache = null;
    this.loaded.add(key);
    this.built += builtN;
    if (this.lcr && this.lcr.mount) {
      // [不吞异常] 外部挂载钩子失败要留痕（否则"街面/立面不生效"无从定位）。
      try { this.lcr.mount(key, holder, c); } catch (e) {
        this.errors.push({ key, op: 'lcr.mount', msg: String(e && e.message || e).slice(0, 160) });
      }
    }
    return holder;
  }
  enableStream(o = {}) {
    if (this.stream) return this.stream;
    const self = this;
    this.stream = new ChunkStream({
      manifest: this.manifest,
      tier: o.tier || 'mobile',
      base: this.base,
      onMount(key, rows) {
        const mesh = self._buildChunkMesh(key, rows);
        if (!mesh) return { object: null, buildings: 0, triangles: 0, geometryMB: 0 };
        const ud = mesh.userData || {};
        const textureMB = +((globalThis.__texMemTotal || 0) / 1048576).toFixed(2);
        return {
          object: mesh, buildings: ud.buildings || rows.length,
          triangles: ud.triangles || 0, textureMB,
          geometryMB: +(((ud.verts || 0) * 4 * 11) / 1048576).toFixed(4),
        };
      },
      onUnmount(key) { self._unload(key); },
      onError(msg) { self.errors.push({ stream: String(msg).slice(0, 160) }); },
    });
    return this.stream;
  }
  streamTick(cameraPos, dtMs, frameMs, dirX = 1, dirZ = 0) {
    if (!this.stream) return null;
    /* [预取方向对齐] 旧版硬编码 (0,1)=+z，与 main.js 出生/主视方向 (1,0)=+x 差 90°，
       预取永远落在玩家侧前方 → 前方区块晚到（空城/突然弹出）。朝向改由调用方经
       setCamera 参数下发，默认取 +x 与 main.js 的 _aimSpawn 对齐。 */
    this.stream.setCamera(cameraPos.x, cameraPos.z, dirX, dirZ, dtMs || 16.7);
    return this.stream.tick(performance.now(), frameMs || 16.7);
  }
  update(cameraPos, radius = this.radius) {
    this.radius = radius;
    const r2 = radius * radius;
    const want = [];
    let visible = 0;
    for (const c of this.manifest.chunks || []) {
      const dx = c.cx - cameraPos.x, dz = c.cz - cameraPos.z;
      if (dx * dx + dz * dz <= r2) {
        this._ensureGroup(c.key);
        visible++;
        want.push(c.key);
      }
    }
    const wantSet = new Set(want);
    for (const [key, g] of this.groups) {
      const keep = wantSet.has(key);
      g.visible = keep;
      if (!keep && this.loaded.has(key)) this._unload(key);
    }
    return { visible, want, pending: want.filter(k => !this.loaded.has(k)) };
  }
  async updateAndLoad(cameraPos, radius = Math.round(this.radius * 1.35)) {
    const s = this.update(cameraPos, radius);
    const q = s.pending.slice();
    while (q.length) {
      const batch = q.splice(0, this.concurrency);
      await Promise.all(batch.map(k => this.load(k)));
    }
    return s;
  }
  normalsProbe() { return probeNormals(this.meshes); }
  state() {
    const meshes = this.meshes;
    return {
      brand: 'NOVA.urban', mode: 'chunked.merged',
      chunkCount: this.groups.size, loadedChunks: this.loaded.size,
      loadingChunks: this.loading.size,
      visibleChunks: [...this.groups.values()].filter(g => g.visible).length,
      buildingCount: this.built, declaredBuildings: this.manifest.buildingCount,
      meshes: meshes.length, requests: this.requests, radius: this.radius,
      skipped: this.skipped, errors: this.errors,
      triangles: meshes.reduce((s, m) => s + (m.geometry.getIndex()
        ? m.geometry.getIndex().count / 3 : m.geometry.getAttribute('position').count / 3), 0),
    };
  }
  dispose() {
    for (const m of this.meshByKey.values())
      m.traverse(c => { if (c.isMesh && c.geometry) c.geometry.dispose(); });
    for (const g of this.groups.values()) this.scene.remove(g);
    // [bug 修复] 外部注入的材质（opts.material：所有档位都指向它同一个对象）不能由这里销毁。
    const ext = this.externalMaterial;
    for (const m of new Set(this.allMats || [this.matStucco, this.matMixed, this.matConcrete, this.matGlass, this.matGlassB, this.matGlassC]))
      if (m && m !== ext && m.dispose) m.dispose();
    this.meshByKey.clear(); this.groups.clear(); this.loaded.clear(); this.seen.clear();
    this._meshesCache = null;
  }
}

// 主城启动钩子：优先 chunked 清单，回退单文件；两者缺失时静默跳过。
export async function tryMountUrban(scene, opts = {}) {
  const base = opts.base || './data/';
  const mfUrl = opts.manifestUrl || (base + 'urban_manifest.json');
  try {
    const r = await fetch(mfUrl);
    if (r.ok) {
      const mf = await r.json();
      if (mf && mf.mode === 'chunked' && Array.isArray(mf.chunks) && mf.chunks.length) {
        const layer = new ChunkedUrbanLayer(scene, mf, { ...opts, base });
        try {
          layer.enableStream({ tier: opts.streamTier || 'mobile' });
          layer.streamTick(opts.startPos || new THREE.Vector3(0, 0, 0), 16.7, 16.7);
        } catch (e) {
          // 记录真实异常，便于定位（曾经静默吞掉导致 stream=null 却查不到原因）
          layer.errors.push({ streamInit: String(e && e.message || e).slice(0, 240),
                              stack: String(e && e.stack || '').slice(0, 600) });
          layer.stream = null;
          await layer.updateAndLoad(opts.startPos || new THREE.Vector3(0, 0, 0),
                                    opts.radius || 1050);
        }
        return layer;
      }
    }
  } catch (e) { /* 清单缺失属预期，继续回退 */ }
  try {
    const r = await fetch(opts.url || URBAN_DATA_URL);
    if (!r.ok) return null;
    const d = await r.json();
    if (!d || !Array.isArray(d.buildings) || !d.buildings.length) return null;
    return mountUrbanLayer(scene, d, opts);
  } catch (e) {
    // [不吞异常] 单文件兜底路径失败同样留一条日志（否则"城市没加载"毫无线索）。
    if (typeof console !== 'undefined') console.warn('[miami_layer] 单文件兜底加载失败', String(e && e.message || e));
    return null;
  }
}
