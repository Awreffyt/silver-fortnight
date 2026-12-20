// miami_street_detail.js — 迈阿密真实街景细节层（棕榈 / 弧形悬臂路灯 / 街头小品 / Art Deco 街面构件）
//
// 数据诚信：本文件所有几何均为【程序化美术】，但落点 100% 派生自 urban_context.json
// 的真实道路折线（realRoads，由 nova_urban 传入，单位=米，local 坐标）。
// 不写回任何数据文件，不冒充官方实测。每个 Object3D 均带 userData.procedural=true。
//
// 参考照片（已逐项比对）：
//  1) Art Deco 薄荷绿/奶白流线型圆角楼、水平装饰带、黄色条纹遮阳篷、绿色楞纹垃圾桶、
//     白色圆形镂空护栏、斑马线；细长微弯树干 + 10 余片放射下垂羽叶的高棕榈。
//  2) 粉彩街区（薄荷蓝/珊瑚粉/奶油黄）、黄色路缘、店面遮阳篷、行道树棕榈。
//
// 预算（桌面）：13 draw / 单帧按实例上限受控；?detail=0 整层零几何零 draw。
// 手机端减半密度与半径。全部实例化，距离分桶裁剪，主线程只上传矩阵。
import * as THREE from 'three';
const SOURCE = 'procedural_art';
const DETAIL_ENABLED = (() => {
  try { return !(typeof location !== 'undefined' && /[?&]detail=0(?:[&#]|$)/.test(location.search || '')); }
  catch (e) { return true; }
})();
const TAU = Math.PI * 2;
const CELL = 64;            // 空间分桶边长(m)
const PALM_GAP = 36;        // [第三轮] 11.5→36m 且单侧交替：棕榈密度约降到原来 1/3，不再糊成“棕榈森林”遮住立面
const LAMP_GAP = 34;        // 弧形悬臂路灯间距(m)
const PIN_HASH = 24;        // 路口 / 冲突检测采样哈希(m)
const PALM_OFF = 8.0;       // 棕榈离中心线(m) — 靠路缘一侧，远离人行道后的建筑立面
const LAMP_OFF = 6.7;       // 路灯靠路缘(m)
const CURB_OFF = 6.0;       // 路缘石(m)
const WHITE = new THREE.Color(0xffffff);
const TRUNK_BEND = 1.05;      // 10.6m 树干顶偏移 → 微弯但不再像细竹竿
// 单帧可见硬上限（同时是 InstancedMesh 容量）
// [2026-12-14 棕榈重做] 单株三角 288→~370（更粗的树干+更密的羽叶），
// 容量 530→400 保持整层三角预算与原版相当（约 148k），避免掉帧。
const CAP_DESKTOP = { palm: 140, lamp: 240, bin: 320, rail: 220, awning: 200, curb: 900, cross: 200, deco: 120,
  bench: 140, signal: 90, sign: 140, car: 120 };
const CAP_MOBILE = { palm: 80, lamp: 130, bin: 160, rail: 110, awning: 100, curb: 450, cross: 100, deco: 60,
  bench: 70, signal: 45, sign: 70, car: 60 };
const RADIUS_DESKTOP = 285;
const RADIUS_MOBILE = 175;
function th(a, b, c) {
  let h = Math.imul(a | 0, 374761393) ^ Math.imul(b | 0, 668265263) ^ Math.imul(c | 0, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}
const heading = p => Math.atan2(p.tx, p.tz);
function pathLength(pts) {
  let s = 0;
  for (let i = 1; i < pts.length; i++) s += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  return s;
}
function pathAt(pts, s, total) {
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
// ---- 顶点色几何积木：全部 non-indexed，逐三角写色，零贴图 ----
function meshData() {
  const P = [], N = [], C = [];
  const col = v => (v instanceof THREE.Color) ? v : new THREE.Color(v);
  const tri = (a, b, c, ca, cb, cc) => {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz) || 1; nx /= l; ny /= l; nz /= l;
    const A = col(ca), B = col(cb === undefined ? ca : cb), D = col(cc === undefined ? ca : cc);
    P.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    for (let k = 0; k < 3; k++) N.push(nx, ny, nz);
    C.push(A.r, A.g, A.b, B.r, B.g, B.b, D.r, D.g, D.b);
  };
  const quad = (a, b, c, d, ca, cb, cc, cd) => { tri(a, b, c, ca, cb, cc); tri(a, c, d, ca, cc, cd); };
  const add = (g, hex) => {
    const src = g.index ? g.toNonIndexed() : g;
    const p = src.getAttribute('position').array, n = src.getAttribute('normal').array;
    const k = col(hex);
    for (let i = 0; i < p.length; i += 3) {
      P.push(p[i], p[i + 1], p[i + 2]); N.push(n[i], n[i + 1], n[i + 2]); C.push(k.r, k.g, k.b);
    }
    if (src !== g) src.dispose();
    g.dispose();
  };
  const box = (cx, cy, cz, sx, sy, sz, hex, ry = 0) => {
    const g = new THREE.BoxGeometry(sx, sy, sz);
    if (ry) g.rotateY(ry);
    g.translate(cx, cy, cz);
    add(g, hex);
  };
  const finish = () => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(N, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(C, 3));
    g.computeBoundingSphere();
    g.userData = { procedural: true, source: SOURCE, triangles: P.length / 9 };
    return g;
  };
  return { tri, quad, add, box, finish };
}
// 棕榈树干：8~14m，根颈膨大 + 向上收细的微弯干，8 圈交替环纹顶点色。
// [2026-12-14 重做] 旧版 0.215→0.115m 像细竹竿；新版基部 0.44m、中段 0.25m，
// 近景明显粗壮，环间 0.12rad 错位带来纤维体积感。
function palmTrunkGeometry() {
  const b = meshData();
  const H = 10.6, SEG = 8, RAD = 8, BEND = TRUNK_BEND;
  const ring = j => {
    const t = j / SEG;
    const r = 0.15 + 0.19 * (1 - t) + 0.10 * Math.exp(-t * 18);
    const y = t * H, x = BEND * t * t + 0.08 * Math.sin(t * Math.PI);
    const out = [];
    for (let k = 0; k <= RAD; k++) {
      const a = k * TAU / RAD + (j & 1 ? 0.12 : 0);
      out.push([x + Math.cos(a) * r, y, Math.sin(a) * r]);
    }
    return out;
  };
  let prev = ring(0);
  for (let j = 1; j <= SEG; j++) {
    const cur = ring(j);
    // 三色环纹 + 每 3 圈一道深色叶痕：近景有体积，远景不糊成一根线
    const c = j % 3 === 0 ? 0x6f5334 : (j % 2 ? 0xb08d5d : 0x8f6e45);
    for (let k = 0; k < RAD; k++) b.quad(prev[k], prev[k + 1], cur[k + 1], cur[k], c);
    prev = cur;
  }
  return b.finish();   // 128 tri
}
// 树冠：11 片羽叶（含 3 片近直立新叶撑起冠顶体积）。每片 4 段叶轴 + 每段左右
// 各 2 枚后掠小叶，中段最宽、叶尖下垂；侧视仍是羽毛状而非一根线。
// [2026-12-14 重做] 8→11 片，叶宽 0.62→0.72，四档绿色渐变，新叶上扬。
function palmFrondGeometry() {
  const b = meshData();
  const N = 11, SEG = 4, CY = 10.45;
  const c0 = new THREE.Color(0x275a32), c1 = new THREE.Color(0x3f8247);
  const c2 = new THREE.Color(0x6baa5c), c3 = new THREE.Color(0x9ac97b);
  for (let f = 0; f < N; f++) {
    const spear = f % 5 === 0;                    // 3 片新叶向上，冠顶不空
    const ang = f * TAU / N + (f % 2 ? 0.11 : -0.09);
    const ca = Math.cos(ang), sa = Math.sin(ang);
    const len = (spear ? 3.1 : 5.0) * (0.86 + 0.16 * Math.sin(f * 2.3 + 1));
    const lift = spear ? 2.05 : 0.95;
    const sag = spear ? 0.55 : 2.55;
    const pt = (t, lat) => {
      const x = TRUNK_BEND + lat * ca + len * t * sa;
      const z = -lat * sa + len * t * ca;
      const droop = (spear ? 0.32 : 0.98) * Math.pow(Math.min(1, Math.abs(lat) / 0.62), 1.05);
      return [x, CY + lift * t - sag * t * t - droop, z];
    };
    for (let seg = 0; seg < SEG; seg++) {
      const t0 = seg / SEG, t1 = (seg + 1) / SEG;
      const col = t1 < 0.35 ? c0 : (t1 < 0.68 ? c1 : (t1 < 0.9 ? c2 : c3));
      b.quad(pt(t0, -0.09), pt(t0, 0.09), pt(t1, 0.09), pt(t1, -0.09), col);
      const w = (spear ? 0.42 : 0.72) * Math.pow(1 - t1, 0.48);
      for (const sg of [-1, 1]) {
        b.tri(pt(t1, 0.04 * sg), pt(Math.max(0, t1 - 0.18), 0.04 * sg), pt(t1 - 0.10, sg * w), col);
        if (seg < SEG - 1) b.tri(pt(t1 - 0.20, 0.04 * sg), pt(Math.max(0, t1 - 0.36), 0.04 * sg), pt(t1 - 0.28, sg * w * 0.88), col);
      }
    }
  }
  return b.finish();   // ~242 tri
}
// 迈阿密常见弧形悬臂路灯：9m 杆 + 向路面弯出的三段挑臂 + 暖白灯头。
function streetLampGeometry() {
  const b = meshData();
  const pole = 0x555c63, cap = 0x3b4148, glow = 0xffe6ac;
  const g = new THREE.CylinderGeometry(0.075, 0.135, 8.6, 6).toNonIndexed();
  g.translate(0, 4.3, 0); b.add(g, pole);
  for (let i = 0; i < 4; i++) b.box(0, 8.58 + i * 0.15 - i * i * 0.045, 0.42 + i * 0.86, 0.10, 0.10, 0.92, pole);
  b.box(0, 8.86, 3.62, 0.56, 0.14, 0.68, glow);
  b.box(0, 8.97, 3.62, 0.62, 0.05, 0.74, cap);
  return b.finish();   // ~84 tri
}
// 绿色楞纹垃圾桶（照片 1 街角实物）：10 片交替半径的桶身 + 深绿盖。
function trashBinGeometry() {
  const b = meshData();
  const g1 = new THREE.Color(0x317252), g2 = new THREE.Color(0x285e44), lid = 0x27523e;
  for (let k = 0; k < 10; k++) {
    const a = k * TAU / 10, c = (k + 1) * TAU / 10;
    const r0 = (k % 2) ? 0.30 : 0.345, r1 = (k % 2) ? 0.345 : 0.30;
    b.quad([Math.cos(a) * r0, 0.05, Math.sin(a) * r0],
           [Math.cos(c) * r1, 0.05, Math.sin(c) * r1],
           [Math.cos(c) * 0.325, 1.06, Math.sin(c) * 0.325],
           [Math.cos(a) * 0.325, 1.06, Math.sin(a) * 0.325], (k % 2) ? g2 : g1);
  }
  const cap = new THREE.CylinderGeometry(0.35, 0.33, 0.10, 10).toNonIndexed();
  cap.translate(0, 1.10, 0); b.add(cap, lid);
  return b.finish();   // ~40 tri
}
// 白色装饰护栏：上下横梁 + 立柱 + 两枚真实几何圆环镂空（非贴纸）。
function railingGeometry() {
  const b = meshData();
  const white = 0xf6f2e6, shade = 0xded8c9;
  b.box(0, 0.96, 0, 3.5, 0.12, 0.16, white);
  b.box(0, 0.10, 0, 3.5, 0.12, 0.20, shade);
  for (const x of [-1.68, -0.88, 0.88, 1.68]) b.box(x, 0.52, 0, 0.11, 0.88, 0.14, white);
  for (const x of [-1.28, 1.28]) {
    const g = new THREE.TorusGeometry(0.27, 0.05, 3, 8).toNonIndexed();
    g.translate(x, 0.55, 0); b.add(g, white);
  }
  return b.finish();   // ~120 tri
}
// 黄色条纹遮阳篷：6 幅交替黄/奶油斜面 + 前缘垂帘，朝向街道(+Z)。
function awningGeometry() {
  const b = meshData();
  const yel = new THREE.Color(0xf2c43d), cream = new THREE.Color(0xfff0c4);
  const W = 5.6, D = 2.6;
  for (let i = 0; i < 6; i++) {
    const x0 = -W / 2 + i * W / 6, x1 = x0 + W / 6, c = (i % 2) ? cream : yel;
    b.quad([x0, 2.92, -D / 2], [x1, 2.92, -D / 2], [x1, 2.36, D / 2], [x0, 2.36, D / 2], c);
    b.quad([x0, 2.36, D / 2], [x1, 2.36, D / 2], [x1, 2.04, D / 2 + 0.03], [x0, 2.04, D / 2 + 0.03], c);
  }
  return b.finish();   // 24 tri
}
// 路缘石：混凝土侧 + 照片 2 的黄色涂顶。实例沿道路切线缩放长度。
function curbGeometry() {
  const b = meshData();
  b.box(0, 0.10, 0, 0.28, 0.20, 1, 0xd8d3c6);
  b.box(0, 0.205, 0, 0.22, 0.02, 1, 0xe6be45);
  return b.finish();   // 24 tri
}
// 斑马线贴花：6 道白条（沿路方向 2.6m，跨路方向排布），实例抬升 14cm 避开沥青。
function crosswalkGeometry() {
  const b = meshData();
  const c = 0xf6f4ee;
  for (let i = 0; i < 6; i++) {
    const x = -2.5 + i * 1.0;
    b.quad([x, 0, -1.3], [x + 0.52, 0, -1.3], [x + 0.52, 0, 1.3], [x, 0, 1.3], c);
  }
  return b.finish();   // 12 tri
}
// Art Deco 街面构件：粉彩墙板 + 水平速度线 + 圆角檐口 + 竖向流线肋 + 金色细边。
// 全部为几何体（有厚度、有法线），不是贴纸；实例染色做薄荷/奶白/珊瑚粉变化。
// ---- 近景新增：长椅 / 信号灯 / 路牌 / 车辆（程序化低多边形，全部顶点色） ----
// 木条长椅：座板 + 靠背 + 四条铸铁腿 + 扶手，侧视有明显轮廓。
function benchGeometry() {
  const b = meshData();
  const wood = new THREE.Color(0x8b6238), dark = 0x6d4a2b, iron = 0x394047;
  b.box(0, 0.52, 0, 1.62, 0.10, 0.62, wood);
  b.box(0, 0.61, -0.05, 1.62, 0.04, 0.46, dark);
  b.box(0, 0.98, -0.32, 1.62, 0.70, 0.10, wood);
  b.box(0, 1.32, -0.32, 1.62, 0.10, 0.14, dark);
  for (const x of [-0.66, 0.66]) {
    b.box(x, 0.26, -0.22, 0.12, 0.52, 0.12, iron);
    b.box(x, 0.26, 0.22, 0.12, 0.52, 0.12, iron);
    b.box(x, 0.80, 0.00, 0.10, 0.08, 0.62, iron);
    b.box(x, 1.02, -0.30, 0.10, 0.54, 0.10, iron);
  }
  return b.finish();   // ~92 tri
}
// 路口信号灯：细杆 + 挑臂 + 三色灯箱 + 行人灯（+Z 朝路口）。
function trafficSignalGeometry() {
  const b = meshData();
  const pole = 0x454d54, dark = 0x202429;
  const g = new THREE.CylinderGeometry(0.075, 0.12, 5.1, 6).toNonIndexed();
  g.translate(0, 2.55, 0); b.add(g, pole);
  b.box(0, 0.10, 0, 0.42, 0.20, 0.42, 0x333941);
  b.box(0, 5.02, 0.82, 0.13, 0.13, 1.60, pole);
  b.box(0, 4.62, 1.56, 0.52, 1.38, 0.44, dark);
  b.box(0, 5.04, 1.79, 0.25, 0.25, 0.06, 0xe5523e);
  b.box(0, 4.62, 1.79, 0.25, 0.25, 0.06, 0xe8bf42);
  b.box(0, 4.20, 1.79, 0.25, 0.25, 0.06, 0x4bbc6a);
  b.box(0, 3.24, 0.10, 0.30, 0.64, 0.28, dark);
  b.box(0, 3.40, 0.25, 0.16, 0.16, 0.04, 0xef7a5d);
  return b.finish();   // ~88 tri
}
// 路牌：蓝底白箭头（正反面都有几何，不是贴纸）。
function streetSignGeometry() {
  const b = meshData();
  const pole = 0x697279, blue = 0x275b86, white = 0xf2f2e8;
  const g = new THREE.CylinderGeometry(0.065, 0.09, 3.1, 6).toNonIndexed();
  g.translate(0, 1.55, 0); b.add(g, pole);
  b.box(0, 3.35, 0, 2.55, 0.84, 0.11, blue);
  b.box(-0.35, 3.35, 0.062, 1.20, 0.11, 0.03, white);
  b.tri([0.35, 3.35, 0.062], [1.02, 3.59, 0.062], [1.02, 3.11, 0.062], white);
  b.box(-0.35, 3.35, -0.062, 1.20, 0.11, 0.03, white);
  b.tri([0.35, 3.35, -0.062], [1.02, 3.11, -0.062], [1.02, 3.59, -0.062], white);
  return b.finish();   // ~52 tri
}
// 车辆：4.4×1.9×1.45m，车身/车顶双色 + 深色车窗 + 亮色轮毂与大灯（+Z 行驶方向）。
function carGeometry() {
  const b = meshData();
  const body = 0xd84636, roof = 0xf4f3ec, trim = 0xc9ced2,
        tire = 0x181b1f, glass = 0x243644, bright = 0xffe9a8, tail = 0xff4a3a;
  b.box(0, 0.66, 0, 1.90, 0.62, 4.40, body);
  b.box(0, 1.08, -0.28, 1.66, 0.56, 2.10, body);
  b.box(0, 1.38, -0.28, 1.72, 0.08, 2.16, roof);         // 白车顶，双色辨识
  b.box(0, 1.43, -0.28, 0.24, 0.04, 1.80, trim);          // 车顶亮条，总高 1.45m
  b.box(0, 1.12, 0.86, 1.52, 0.34, 0.06, glass);          // 前风挡
  b.box(0, 1.12, -1.42, 1.52, 0.34, 0.06, glass);         // 后风挡
  for (const x of [-0.84, 0.84]) {
    b.box(x, 1.10, -0.28, 0.04, 0.34, 1.90, glass);       // 侧窗
    b.box(x * 1.08, 1.02, 0.70, 0.14, 0.10, 0.20, trim);  // 后视镜
  }
  for (const x of [-0.96, 0.96]) for (const z of [-1.38, 1.38]) {
    b.box(x, 0.32, z, 0.22, 0.64, 0.70, tire);
    b.box(x, 0.32, z, 0.23, 0.26, 0.26, trim);            // 轮毂亮色
  }
  b.box(-0.62, 0.68, 2.22, 0.38, 0.20, 0.06, bright);
  b.box(0.62, 0.68, 2.22, 0.38, 0.20, 0.06, bright);
  b.box(-0.62, 0.68, -2.22, 0.38, 0.16, 0.06, tail);
  b.box(0.62, 0.68, -2.22, 0.38, 0.16, 0.06, tail);
  b.box(0, 0.60, 2.23, 0.70, 0.14, 0.05, trim);
  return b.finish();   // ~150 tri
}
function decoFacadeGeometry() {
  const b = meshData();
  const wall = 0xffffff, trim = 0xfbf4e4, gold = 0xe9c66b;
  b.box(0, 1.85, 0, 4.4, 3.7, 0.26, wall);          // 实例色染粉彩
  b.box(0, 0.80, 0.16, 4.55, 0.11, 0.06, trim);     // 水平装饰带
  b.box(0, 2.55, 0.16, 4.55, 0.11, 0.06, trim);
  b.box(0, 3.78, 0, 4.75, 0.18, 0.38, trim);        // 圆角檐口（厚挑檐）
  for (const x of [-1.55, 0, 1.55]) b.box(x, 1.85, 0.16, 0.07, 2.9, 0.06, trim);  // 流线竖肋
  b.box(0, 3.33, 0.17, 4.55, 0.04, 0.05, gold);
  return b.finish();   // 96 tri
}
// 分桶实例池：一次矩阵写入同步到多个 mesh（棕榈树干+树冠共用一个池，数量天然同步）。
class InstPool {
  constructor(key, meshes, capacity, tintKeys, buckets) {
    this.key = key; this.meshes = meshes; this.capacity = capacity;
    this.tintKeys = tintKeys || []; this.buckets = buckets; this.visible = 0;
  }
  add(x, z, rec) {
    const k = Math.floor(x / CELL) + ',' + Math.floor(z / CELL);
    let cell = this.buckets.get(k);
    if (!cell) this.buckets.set(k, cell = {});
    (cell[this.key] || (cell[this.key] = [])).push(rec);
  }
  flush(cx, cz, radius, dummy) {
    const r2 = radius * radius, R = Math.ceil(radius / CELL);
    const bx = Math.floor(cx / CELL), bz = Math.floor(cz / CELL);
    const nMesh = this.meshes.length;
    let n = 0;
    for (let ix = -R; ix <= R && n < this.capacity; ix++) {
      for (let iz = -R; iz <= R && n < this.capacity; iz++) {
        const cell = this.buckets.get((bx + ix) + ',' + (bz + iz));
        const list = cell && cell[this.key];
        if (!list) continue;
        for (let i = 0; i < list.length && n < this.capacity; i++) {
          const rec = list[i];
          const dx = rec.x - cx, dz = rec.z - cz;
          if (dx * dx + dz * dz > r2) continue;
          dummy.position.set(rec.x, (rec.y || 0) + (rec.dy || 0), rec.z);
          dummy.rotation.set(0, rec.ry || 0, 0);
          const s = rec.s || 1;
          dummy.scale.set(s, rec.sy || 1, rec.sz || s);
          dummy.updateMatrix();
          for (let m = 0; m < nMesh; m++) {
            const mesh = this.meshes[m];
            mesh.setMatrixAt(n, dummy.matrix);
            const tk = this.tintKeys[m];
            if (tk) mesh.setColorAt(n, rec[tk] || WHITE);
          }
          n++;
        }
      }
    }
    for (let m = 0; m < nMesh; m++) {
      const mesh = this.meshes[m];
      mesh.count = n;
      mesh.visible = n > 0;
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    }
    this.visible = n;
    return n;
  }
}
export class MiamiStreetDetail {
  /**
   * @param scene      THREE.Scene
   * @param realRoads  [{no, pts:[[x,z],...]}, ...] — 来自 urban_context 的真实道路折线（米）
   * @param opts       {mobile, groundHeight, enabled, cameraPos}
   *                   兼容旧签名：第 3 参直接传 groundHeight(x,z) 函数亦可。
   */
  constructor(scene, realRoads, opts = {}, groundHeight4) {
    let gh = groundHeight4;
    if (typeof opts === 'function') { gh = opts; opts = {}; }
    const o = opts || {};
    if (typeof o.groundHeight === 'function') gh = o.groundHeight;
    this.scene = scene;
    this.roads = Array.isArray(realRoads) ? realRoads : [];
    this.groundHeight = typeof gh === 'function' ? gh : null;
    this.mobile = !!o.mobile;
    this.enabled = DETAIL_ENABLED && o.enabled !== false;
    this.radius = this.mobile ? RADIUS_MOBILE : RADIUS_DESKTOP;
    this.cap = this.mobile ? CAP_MOBILE : CAP_DESKTOP;
    this.group = new THREE.Group();
    this.group.name = 'miami:street_detail';
    this.group.userData = { procedural: true, source: SOURCE,
      disclaimer: '街景细节为程序化美术，落点派生自 urban_context 真实道路' };
    scene.add(this.group);
    this.buckets = new Map();
    this.pools = [];
    this.dummy = new THREE.Object3D();
    this._lastFlush = -1e12;
    this._lastCam = { x: 1e9, z: 1e9 };
    this._flushed = false;
    this.counts = { palms: 0, streetlights: 0, bins: 0, railings: 0, awnings: 0, curbs: 0, crosswalks: 0, deco: 0,
      benches: 0, signals: 0, signs: 0, cars: 0 };
    if (!this.enabled || !this.roads.length) return;
    try { this._build(); }
    catch (e) {
      this.errors = [String(e && e.message || e)];
      console.warn('[streetDetail] 初始化失败，细节层降级为空', this.errors[0]);
      this.enabled = false;
      this.clear();
    }
    if (o.cameraPos) this.update(o.cameraPos);
  }
  _gy(x, z) {
    if (!this.groundHeight) return 0;
    const h = +this.groundHeight(x, z);
    return Number.isFinite(h) ? h : 0;
  }
  _mesh(key, geo, mat, cap, tintKeys) {
    const mesh = new THREE.InstancedMesh(geo, mat, cap);
    mesh.name = 'detail:' + key;
    mesh.count = 0;
    mesh.frustumCulled = false;                 // 分桶裁剪由本层负责，避免整体包围盒误剔
    mesh.userData = { procedural: true, source: SOURCE, kind: key, capacity: cap,
                      triangles: (geo.userData && geo.userData.triangles) || 0 };
    this.group.add(mesh);
    return mesh;
  }
  _build() {
    const opaque = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.FrontSide });
    const double = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide });
    const flat = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide,
      transparent: true, opacity: 0.94, depthWrite: false,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
    this.materials = [opaque, double, flat];
    const C = this.cap;
    const trunk = this._mesh('palm_trunk', palmTrunkGeometry(), opaque, C.palm, []);
    const frond = this._mesh('palm_frond', palmFrondGeometry(), double, C.palm, ['tint']);
    this.pools.push(new InstPool('palm', [trunk, frond], C.palm, [null, 'tint'], this.buckets));
    const mk = (k, geo, mat, cap, tint) => {
      const m = this._mesh(k, geo, mat, cap, tint ? ['tint'] : []);
      this.pools.push(new InstPool(k, [m], cap, tint ? ['tint'] : [], this.buckets));
    };
    mk('lamp', streetLampGeometry(), opaque, C.lamp, false);
    mk('bin', trashBinGeometry(), opaque, C.bin, false);
    mk('rail', railingGeometry(), opaque, C.rail, false);
    mk('awning', awningGeometry(), double, C.awning, false);
    mk('curb', curbGeometry(), opaque, C.curb, false);
    mk('cross', crosswalkGeometry(), flat, C.cross, false);
    mk('deco', decoFacadeGeometry(), opaque, C.deco, true);
    // 近景交通细节：长椅 / 信号灯 / 路牌 / 车辆，沿用同一分桶池与 update(cameraPos)。
    mk('bench', benchGeometry(), opaque, C.bench, false);
    mk('signal', trafficSignalGeometry(), opaque, C.signal, false);
    mk('sign', streetSignGeometry(), opaque, C.sign, false);
    mk('car', carGeometry(), opaque, C.car, false);
    // 第一遍：全城道路采样点哈希（路口识别 + 棕榈避让），只为几何施工期存在。
    const roadHash = new Map();
    const H = PIN_HASH;
    for (const r of this.roads) {
      const pts = r.pts;
      if (!pts || pts.length < 2) continue;
      const total = pathLength(pts);
      if (total < 8) continue;
      for (let s = 0; s <= total; s += 12) {
        const p = pathAt(pts, s, total);
        const k = Math.floor(p.x / H) + ',' + Math.floor(p.z / H);
        let arr = roadHash.get(k);
        if (!arr) roadHash.set(k, arr = []);
        arr.push({ x: p.x, z: p.z, no: r.no });
      }
    }
    const nearOtherRoad = (x, z, no, radius) => {
      const bx = Math.floor(x / H), bz = Math.floor(z / H), R = Math.ceil(radius / H);
      const r2 = radius * radius;
      for (let ix = -R; ix <= R; ix++) for (let iz = -R; iz <= R; iz++) {
        const arr = roadHash.get((bx + ix) + ',' + (bz + iz));
        if (!arr) continue;
        for (let i = 0; i < arr.length; i++) {
          const q = arr[i];
          if (q.no === no) continue;
          const dx = q.x - x, dz = q.z - z;
          if (dx * dx + dz * dz < r2) return true;
        }
      }
      return false;
    };
    const palm = this.pools[0];
    const P = {};
    for (const pool of this.pools) if (pool.key !== 'palm') P[pool.key] = pool;
    const rnd = rng(20261213);
    const seen = new Set();
    const decoColors = [0xa9ded2, 0xbfe0ea, 0xf0c3ba, 0xf2e6c4, 0xf7f2e6];
    const getPool = k => P[k];
    const put = (k, x, z, rec) => { const p = getPool(k); if (p) p.add(x, z, rec); };
    let idx = 0;
    // 第二遍：沿每条真实道路按弧长布点。
    for (const r of this.roads) {
      const pts = r.pts;
      if (!pts || pts.length < 2) continue;
      const total = pathLength(pts);
      if (total < 12) continue;
      // 弧形悬臂路灯：单侧、30~40m 间隔（照片里不密排）
      const lampStep = LAMP_GAP * (this.mobile ? 1.4 : 1);
      for (let s = 17; s < total - 8; s += lampStep) {
        const p = pathAt(pts, s, total);
        const side = th(Math.floor(s), r.no | 0, 7) > 0.5 ? 1 : -1;
        const nx = -p.tz, nz = p.tx;
        const x = p.x + nx * LAMP_OFF * side, z = p.z + nz * LAMP_OFF * side;
        put('lamp', x, z, { x, z, y: this._gy(x, z), ry: heading(p) + (side > 0 ? 0 : Math.PI), s: 1 });
        this.counts.streetlights++;
      }
      // 行道棕榈 + 依附其落点的街头小品：36m 间距、单侧交替，密度约原来 1/3
      let palmSide = (r.no | 0) & 1;
      for (let s = PALM_GAP * 0.5; s < total - 2; s += PALM_GAP) {
        const side = (palmSide++ & 1) ? 1 : -1;
        if (rnd() < 0.05) continue;
        const p = pathAt(pts, s, total);
        const nx = -p.tz, nz = p.tx;
        const off = PALM_OFF + (rnd() - 0.5) * 0.9;
        const x = p.x + nx * off * side, z = p.z + nz * off * side;
        const dk = Math.floor(x / 4) + ',' + Math.floor(z / 4);
        if (seen.has(dk)) continue;
        seen.add(dk);
        if (nearOtherRoad(x, z, r.no, 5.2)) continue;   // 不种在路口中间
        const gy = this._gy(x, z);
        const h = 8.2 + rnd() * 5.8;                    // 8~14m
        idx++;
        palm.add(x, z, {
          x, z, y: gy, ry: rnd() * TAU,
          s: 0.86 + rnd() * 0.30,
          sy: h / 10.6,
          // instanceColor 与顶点色相乘：只能给接近白的轻微色偏，不能再乘深绿
          tint: new THREE.Color().setHSL(0.22 + rnd() * 0.08, 0.10 + rnd() * 0.10, 0.88 + rnd() * 0.10),
        });
        this.counts.palms++;
        if (idx % 7 === 0) {
          const bx = x + nx * 1.7 * side, bz = z + nz * 1.7 * side;
          put('bin', bx, bz, { x: bx, z: bz, y: this._gy(bx, bz), ry: rnd() * TAU, s: 0.95 + rnd() * 0.15 });
          this.counts.bins++;
        }
        if (idx % 5 === 0) {
          const rx = x - nx * 2.0 * side, rz = z - nz * 2.0 * side;
          put('rail', rx, rz, { x: rx, z: rz, y: this._gy(rx, rz), ry: heading(p), s: 1 });
          this.counts.railings++;
        }
        if (idx % 4 === 0) {
          const ax = x + nx * 2.2 * side, az = z + nz * 2.2 * side;
          put('awning', ax, az, { x: ax, z: az, y: this._gy(ax, az), ry: heading(p) + (side > 0 ? Math.PI : 0), s: 0.9 + rnd() * 0.25 });
          this.counts.awnings++;
        }
        if (idx % 6 === 0) {
          const hx = x + nx * 1.9 * side, hz = z + nz * 1.9 * side;
          put('bench', hx, hz, { x: hx, z: hz, y: this._gy(hx, hz), ry: heading(p) + Math.PI / 2, s: 1 });
          this.counts.benches++;
        }
        if (idx % 13 === 0) {
          const dx = x + nx * 4.0 * side, dz = z + nz * 4.0 * side;
          put('deco', dx, dz, { x: dx, z: dz, y: this._gy(dx, dz), ry: heading(p) + (side > 0 ? Math.PI : 0),
                                s: 0.9 + rnd() * 0.2,
                                tint: new THREE.Color(decoColors[Math.floor(rnd() * decoColors.length)]) });
          this.counts.deco++;
        }
      }
      // 行驶中的车辆：双向车道各按弧长间隔投放，朝向跟随真实道路切线。
      for (let s = 38; s < total - 12; s += (this.mobile ? 70 : 45)) {
        const p = pathAt(pts, s, total);
        const nx = -p.tz, nz = p.tx;
        const lane = th(Math.floor(s), r.no | 0, 31) > 0.5 ? 2.3 : -2.3;
        const dir = th(Math.floor(s), r.no | 0, 47) > 0.5 ? 1 : -1;
        const x = p.x + nx * lane, z = p.z + nz * lane;
        put('car', x, z, { x, z, y: this._gy(x, z),
          ry: heading(p) + (dir > 0 ? 0 : Math.PI),
          s: 0.92 + th(Math.floor(s), r.no | 0, 53) * 0.12 });
        this.counts.cars++;
      }
      // 路缘石：两侧沿切线缩放铺条（照片 2 的黄色涂顶）
      for (let s = 6; s < total - 6; s += 14) {
        for (const side of [1, -1]) {
          const p = pathAt(pts, s, total);
          const nx = -p.tz, nz = p.tx;
          const x = p.x + nx * CURB_OFF * side, z = p.z + nz * CURB_OFF * side;
          put('curb', x, z, { x, z, y: this._gy(x, z), ry: heading(p), s: 1, sz: 14.2 });
          this.counts.curbs++;
        }
      }
    }
    // 斑马线：不同道路折线交点（同一哈希，跨 no 判定），去重后生成。
    const placed = new Set();
    const PSTEP = 74, DUP = 18;
    for (const r of this.roads) {
      const pts = r.pts;
      if (!pts || pts.length < 2) continue;
      const total = pathLength(pts);
      if (total < 40) continue;
      for (let s = PSTEP * 0.5; s < total - 10; s += PSTEP) {
        const p = pathAt(pts, s, total);
        const bx = Math.floor(p.x / H), bz = Math.floor(p.z / H), R = 1;
        let hit = null, best = 15 * 15;
        for (let ix = -R; ix <= R; ix++) for (let iz = -R; iz <= R; iz++) {
          const arr = roadHash.get((bx + ix) + ',' + (bz + iz));
          if (!arr) continue;
          for (let i = 0; i < arr.length; i++) {
            const q = arr[i];
            if (q.no === r.no) continue;
            const dx = q.x - p.x, dz = q.z - p.z, d = dx * dx + dz * dz;
            if (d < best) { best = d; hit = q; }
          }
        }
        if (!hit) continue;
        const x = (p.x + hit.x) * 0.5, z = (p.z + hit.z) * 0.5;
        const dk = Math.floor(x / DUP) + ',' + Math.floor(z / DUP);
        let dup = false;
        for (let ix = -1; ix <= 1 && !dup; ix++) for (let iz = -1; iz <= 1 && !dup; iz++)
          if (placed.has((Math.floor(x / DUP) + ix) + ',' + (Math.floor(z / DUP) + iz))) dup = true;
        if (dup) continue;
        placed.add(dk);
        put('cross', x, z, { x, z, y: this._gy(x, z) + 0.145, ry: heading(p), s: 1 });
        this.counts.crosswalks++;
        // 同一真实路口再放交通信号灯与街道指示牌（落点仍来自道路折线交点）。
        const sx = x - 6.2, sz = z - 6.2;
        put('signal', sx, sz, { x: sx, z: sz, y: this._gy(sx, sz), ry: heading(p), s: 1 });
        this.counts.signals++;
        const gx = x + 6.4, gz = z + 6.4;
        put('sign', gx, gz, { x: gx, z: gz, y: this._gy(gx, gz), ry: heading(p) + Math.PI / 2, s: 1 });
        this.counts.signs++;
      }
    }
    roadHash.clear();
    const tri = this.pools.reduce((a, p) => {
      for (const m of p.meshes) a += (m.geometry.userData && m.geometry.userData.triangles) || 0;
      return a;
    }, 0);
    console.log('[streetDetail] 棕榈 ' + this.counts.palms + ' / 路灯 ' + this.counts.streetlights +
      ' / 长椅 ' + this.counts.benches + ' / 信号灯 ' + this.counts.signals +
      ' / 路牌 ' + this.counts.signs + ' / 车辆 ' + this.counts.cars +
      ' / 道具 ' + (this.counts.bins + this.counts.railings + this.counts.awnings + this.counts.curbs) +
      ' / 斑马线 ' + this.counts.crosswalks + ' · 真实道路 ' + this.roads.length +
      ' · 几何三角 ' + tri.toFixed(0));
  }
  /** 相机位置更新（THREE.Vector3 或 {x,z}）。内部按相机位移/时间节流，画布无需每帧重排。 */
  update(cameraPos, dtMs) {
    if (!this.enabled) return;
    const p = cameraPos && typeof cameraPos.x === 'number' ? cameraPos : { x: 0, z: 0 };
    const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    const dx = p.x - this._lastCam.x, dz = p.z - this._lastCam.z;
    if (this._flushed && now - this._lastFlush < 110 && dx * dx + dz * dz < 9) return;
    this._lastFlush = now;
    this._lastCam.x = p.x; this._lastCam.z = p.z;
    this._flushed = true;
    for (const pool of this.pools) pool.flush(p.x, p.z, this.radius, this.dummy);
  }
  state() {
    const vis = {};
    for (const pool of this.pools) vis[pool.key] = pool.visible;
    const strokeTri = this.pools.reduce((a, p) => {
      for (const m of p.meshes) a += ((m.geometry.userData && m.geometry.userData.triangles) || 0) * m.count;
      return a;
    }, 0);
    return {
      enabled: this.enabled, source: SOURCE, procedural: true,
      palms: this.counts.palms, streetlights: this.counts.streetlights,
      props: this.counts.bins + this.counts.railings + this.counts.awnings + this.counts.curbs +
        this.counts.deco + this.counts.benches + this.counts.signals + this.counts.signs + this.counts.cars,
      bins: this.counts.bins, railings: this.counts.railings, awnings: this.counts.awning,
      curbs: this.counts.curbs, crosswalks: this.counts.crosswalks, deco: this.counts.deco,
      benches: this.counts.benches, signals: this.counts.signals,
      signs: this.counts.signs, cars: this.counts.cars,
      visible: vis, visiblePalms: vis.palm || 0,
      drawCalls: this.pools.reduce((a, p) => a + p.meshes.length, 0),
      frameTriangles: strokeTri, radius: this.radius, mobile: this.mobile,
      errors: this.errors || [],
    };
  }
  clear() {
    for (const pool of this.pools) for (const m of pool.meshes) { m.visible = false; m.count = 0; }
  }
  dispose() {
    for (const pool of this.pools) for (const m of pool.meshes) { if (m.geometry) m.geometry.dispose(); }
    for (const m of this.materials || []) m.dispose();
    if (this.group.parent) this.group.parent.remove(this.group);
    this.pools.length = 0;
    this.buckets.clear();
  }
}
