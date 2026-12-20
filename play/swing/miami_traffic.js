// miami_traffic.js — 迈阿密街道动态层：车流 / 路灯 / 行人
//
// 硬约束：
//   * 车辆、路灯、行人的位置全部派生自 urban_context 的真实道路折线（realRoads），
//     不凭空画路网；路面宽度沿用 nova_urban 距离场反推的同一套。
//   * 全部 InstancedMesh：车身/路灯/行人各一次 draw，不随数量线性增长。
//   * 距离剔除 + 数量硬上限，手机端降密度，保证可跑。
//   * ?traffic=0 整层关闭（零几何、零 draw），供 A/B 与性能回滚。
import * as THREE from 'three';
const TRAFFIC_ENABLED = (() => {
  try { return !(typeof location !== 'undefined' && /[?&]traffic=0(?:[&#]|$)/.test(location.search || '')); }
  catch (e) { return true; }
})();
// 车辆沿道路的间距(m)：越小越密。两车道各一条。
const CAR_GAP = 26;
const LAMP_GAP = 34;      // 路灯间距
const PED_GAP = 22;       // 行人间距
const MAX_CARS = 900;     // 在役车辆硬上限
const MAX_LAMPS = 700;
const MAX_PEDS = 900;
const BUILD_DIST = 520;   // 只在相机这个半径内显形
const CAR_SPEED = 7.5;    // m/s ≈ 27km/h 城市巡航
function th(a, b, c) {
  let h = Math.imul(a | 0, 374761393) ^ Math.imul(b | 0, 668265263) ^ Math.imul(c | 0, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
// ---- 低模几何：顶点色，零贴图 ----
function carGeometry(kind) {
  const P = [], N = [], C = [];
  // 迈阿密常见车色：白/银/黑/红/蓝 + 出租车黄
  const bodyColors = [0xe8e9ec, 0xb9bec6, 0x2b2f36, 0xb23b3b, 0x2f5f9e, 0xf2c017];
  const body = new THREE.Color(bodyColors[kind % bodyColors.length]);
  const glass = new THREE.Color(0x1a2933);
  const lampOn = new THREE.Color(0xfff2cf);
  const lampOff = new THREE.Color(0x8b1d1d);
  const tire = new THREE.Color(0x141517);
  const isTaxi = kind % bodyColors.length === 5;
  const L = isTaxi ? 4.5 : 4.2 + (kind % 3) * 0.35;   // 车长
  const W = 1.85, H = 0.72;
  const box = (cx, cy, cz, sx, sy, sz, col) => {
    const g = new THREE.BoxGeometry(sx, sy, sz).toNonIndexed();
    g.translate(cx, cy, cz);
    const p = g.getAttribute('position').array, n = g.getAttribute('normal').array;
    for (let i = 0; i < p.length; i += 3) {
      P.push(p[i], p[i + 1], p[i + 2]); N.push(n[i], n[i + 1], n[i + 2]);
      C.push(col.r, col.g, col.b);
    }
    g.dispose();
  };
  // 车身主壳 + 车顶舱
  box(0, H * 0.5 + 0.28, 0, W, H, L, body);
  box(0, H + 0.42, -0.15, W * 0.86, 0.52, L * 0.52, body);
  // 前后风挡（深色玻璃）
  box(0, H + 0.44, L * 0.16, W * 0.82, 0.40, 0.06, glass);
  box(0, H + 0.44, -L * 0.46, W * 0.82, 0.40, 0.06, glass);
  // 车窗侧带
  box(W * 0.435, H + 0.46, -0.15, 0.03, 0.30, L * 0.48, glass);
  box(-W * 0.435, H + 0.46, -0.15, 0.03, 0.30, L * 0.48, glass);
  // 前后灯
  box(W * 0.30, H * 0.62, L * 0.5 + 0.01, 0.42, 0.18, 0.06, lampOn);
  box(-W * 0.30, H * 0.62, L * 0.5 + 0.01, 0.42, 0.18, 0.06, lampOn);
  box(W * 0.32, H * 0.62, -L * 0.5 - 0.01, 0.36, 0.16, 0.06, lampOff);
  box(-W * 0.32, H * 0.62, -L * 0.5 - 0.01, 0.36, 0.16, 0.06, lampOff);
  // 四轮
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    const wheel = new THREE.CylinderGeometry(0.34, 0.34, 0.20, 8).toNonIndexed();
    wheel.rotateZ(Math.PI / 2);
    wheel.translate(sx * (W * 0.5 - 0.02), 0.34, sz * (L * 0.32));
    const p = wheel.getAttribute('position').array, n = wheel.getAttribute('normal').array;
    for (let i = 0; i < p.length; i += 3) {
      P.push(p[i], p[i + 1], p[i + 2]); N.push(n[i], n[i + 1], n[i + 2]);
      C.push(tire.r, tire.g, tire.b);
    }
    wheel.dispose();
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(N, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(C, 3));
  g.computeBoundingSphere();
  return g;
}
function lampGeometry() {
  const P = [], N = [], C = [];
  const pole = new THREE.Color(0x4a5058);
  const light = new THREE.Color(0xffe9b8);
  const box = (cx, cy, cz, sx, sy, sz, col) => {
    const g = new THREE.BoxGeometry(sx, sy, sz).toNonIndexed();
    g.translate(cx, cy, cz);
    const p = g.getAttribute('position').array, n = g.getAttribute('normal').array;
    for (let i = 0; i < p.length; i += 3) {
      P.push(p[i], p[i + 1], p[i + 2]); N.push(n[i], n[i + 1], n[i + 2]);
      C.push(col.r, col.g, col.b);
    }
    g.dispose();
  };
  box(0, 4.2, 0, 0.16, 8.4, 0.16, pole);      // 灯杆
  box(0.7, 8.35, 0, 1.5, 0.13, 0.13, pole);    // 弯臂
  box(1.4, 8.2, 0, 0.6, 0.14, 0.30, light);    // 灯头（暖白自发光色）
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(N, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(C, 3));
  g.computeBoundingSphere();
  return g;
}
function pedGeometry() {
  const P = [], N = [], C = [];
  const shirts = [0xe8e2d5, 0x3a6ea5, 0xb5473f, 0x2f8a6a, 0xd8a24a, 0x5a4f8a].map(v => new THREE.Color(v));
  const skin = new THREE.Color(0xc98e6a);
  const pants = new THREE.Color(0x2b3038);
  const box = (cx, cy, cz, sx, sy, sz, col) => {
    const g = new THREE.BoxGeometry(sx, sy, sz).toNonIndexed();
    g.translate(cx, cy, cz);
    const p = g.getAttribute('position').array, n = g.getAttribute('normal').array;
    for (let i = 0; i < p.length; i += 3) {
      P.push(p[i], p[i + 1], p[i + 2]); N.push(n[i], n[i + 1], n[i + 2]);
      C.push(col.r, col.g, col.b);
    }
    g.dispose();
  };
  box(0, 1.35, 0, 0.44, 0.62, 0.26, shirts[0]);  // 躯干（实例矩阵不改色，统一灰白衬衫）
  box(0, 1.85, 0, 0.24, 0.24, 0.24, skin);        // 头
  box(-0.13, 0.45, 0, 0.16, 0.9, 0.18, pants);    // 左腿
  box(0.13, 0.45, 0, 0.16, 0.9, 0.18, pants);     // 右腿
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(N, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(C, 3));
  g.computeBoundingSphere();
  return g;
}
// 沿折线按弧长取点 + 切线方向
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
/* [perf·每帧分配] update() 原来对每辆车都调 pathAt() —— 每帧最多 new 900 个
   {x,z,tx,tz} 对象（54k/s），低端机 GC 抖动明显。这里给一个「写进调用方缓冲」
   的同算法版本：数值与 pathAt 完全一致，只是零分配。
   另外段长用 sqrt(dx²+dz²) 代替 Math.hypot（同样的数，少一截参数检查开销）。 */
function pathAtInto(pts, s, total, out) {
  let acc = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    const ddx = b[0] - a[0], ddz = b[1] - a[1];
    const seg = Math.sqrt(ddx * ddx + ddz * ddz) || 0.0001;
    if (acc + seg >= s || i === pts.length - 1) {
      const t = Math.min(1, Math.max(0, (s - acc) / seg));
      out.x = a[0] + ddx * t; out.z = a[1] + ddz * t;
      out.tx = ddx / seg; out.tz = ddz / seg;
      return out;
    }
    acc += seg;
  }
  out.x = pts[0][0]; out.z = pts[0][1]; out.tx = 1; out.tz = 0;
  return out;
}
function pathLength(pts) {
  let s = 0;
  for (let i = 1; i < pts.length; i++) {
    const dx = pts[i][0] - pts[i - 1][0], dz = pts[i][1] - pts[i - 1][1];
    s += Math.sqrt(dx * dx + dz * dz);
  }
  return s;
}
export class MiamiTraffic {
  constructor(scene, realRoads, groundHeight, opts = {}) {
    this.scene = scene;
    this.enabled = TRAFFIC_ENABLED && opts.enabled !== false;
    this.mobile = !!opts.mobile;
    this.groundHeight = groundHeight;
    this.group = new THREE.Group();
    this.group.name = 'miami:traffic';
    if (scene && typeof scene.add === 'function') scene.add(this.group);   // [bug] scene 为空不再直接抛错
    this.cars = [];       // { mesh, kind, lanes:[{pts,total,offset,phase,dir,halfW}] }
    this.lamps = [];      // { mesh, items:[{x,z,ry}] }
    this.peds = [];
    this.carBuckets = []; // { cx,cz,r,mesh } 供剔除
    this.time = 0;
    this.dummy = new THREE.Object3D();
    if (!this.enabled) { this.totalCars = 0; this.totalLamps = 0; this.totalPeds = 0; return; }
    const matV = () => new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.FrontSide });
    this.matCar = [0, 1, 2].map(k => matV());   // 3 组车几何复用（每组含 2 色）
    this.matLamp = matV();
    this.matPed = matV();
    this.carGeos = [carGeometry(0), carGeometry(1), carGeometry(2), carGeometry(3), carGeometry(4), carGeometry(5)];
    this.lampGeo = lampGeometry();
    this.pedGeo = pedGeometry();
    this._build(realRoads);
  }
  _gy(x, z) { const h = this.groundHeight ? +this.groundHeight(x, z) || 0 : 0; return h; }
  _build(roads) {
    const density = this.mobile ? 1.7 : 1.0;   // 手机端间距放大 → 数量减少
    const gapCar = CAR_GAP * density, gapLamp = LAMP_GAP * density, gapPed = PED_GAP * density;
    // 每 6 种车色建 6 个 InstancedMesh；先收集实例数据
    const carPools = Array.from({ length: 6 }, () => []);
    const lampItems = [];
    const pedItems = [];
    let carCount = 0;
    let seed = 12345;
    const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) | 0; return (seed >>> 0) / 4294967296; };
    for (const r of roads) {
      const pts = r.pts;
      if (!pts || pts.length < 2) continue;
      const total = pathLength(pts);
      if (total < 12) continue;
      const laneW = 3.2;
      // 两车道：dir=+1 / -1，横向偏移 ±laneW/2
      for (const dir of [1, -1]) {
        for (let s = 2; s < total - 2; s += gapCar) {
          if (carCount >= MAX_CARS) break;
          const kind = Math.floor(rnd() * 6);
          carPools[kind].push({ pts, total, s: dir > 0 ? s : total - s, dir, halfW: laneW / 2 });
          carCount++;
        }
      }
      // 路灯：沿道路一侧
      for (let s = 4; s < total - 4; s += gapLamp) {
        if (lampItems.length >= MAX_LAMPS) break;
        const p = pathAt(pts, s, total);
        const nx = -p.tz, nz = p.tx;
        const side = (th(Math.floor(s), r.no || 0, 7) > 0.5) ? 1 : -1;
        const lx = p.x + nx * laneW * 2.2 * side, lz = p.z + nz * laneW * 2.2 * side;
        lampItems.push({ x: lx, z: lz, ry: Math.atan2(p.tx, p.tz) + (side > 0 ? 0 : Math.PI) });
      }
      // 行人：人行道（更外侧），只近路稀疏布点
      for (let s = 6; s < total - 6; s += gapPed) {
        if (pedItems.length >= MAX_PEDS) break;
        if (th(Math.floor(s), r.no || 0, 19) > 0.55) continue;
        const p = pathAt(pts, s, total);
        const nx = -p.tz, nz = p.tx;
        const side = (th(Math.floor(s), r.no || 0, 23) > 0.5) ? 1 : -1;
        const px = p.x + nx * laneW * 2.9 * side, pz = p.z + nz * laneW * 2.9 * side;
        pedItems.push({ x: px, z: pz, ry: rnd() * Math.PI * 2 });
      }
    }
    // 建车 InstancedMesh（6 色各一批）
    const dummy = this.dummy;
    for (let k = 0; k < 6; k++) {
      const pool = carPools[k];
      if (!pool.length) continue;
      const mesh = new THREE.InstancedMesh(this.carGeos[k], this.matCar[k % this.matCar.length], pool.length);
      mesh.frustumCulled = false;
      mesh.userData = { kind: 'traffic_car', noCull: true };
      const recs = [];
      pool.forEach((c, i) => {
        const p = pathAt(c.pts, c.s, c.total);
        const nx = -p.tz, nz = p.tx;
        const x = p.x + nx * c.halfW * c.dir, z = p.z + nz * c.halfW * c.dir;
        dummy.position.set(x, this._gy(x, z) + 0.02, z);
        dummy.rotation.set(0, Math.atan2(p.tx * c.dir, p.tz * c.dir), 0);
        dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();
        mesh.setMatrixAt(i, dummy.matrix);
        recs.push({ ...c, i });
      });
      mesh.instanceMatrix.needsUpdate = true;
      this.group.add(mesh);
      this.cars.push({ mesh, recs });
    }
    // 路灯
    if (lampItems.length) {
      const mesh = new THREE.InstancedMesh(this.lampGeo, this.matLamp, lampItems.length);
      mesh.frustumCulled = false;
      mesh.userData = { kind: 'traffic_lamp', noCull: true };
      lampItems.forEach((it, i) => {
        dummy.position.set(it.x, this._gy(it.x, it.z), it.z);
        dummy.rotation.set(0, it.ry, 0);
        dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();
        mesh.setMatrixAt(i, dummy.matrix);
      });
      mesh.instanceMatrix.needsUpdate = true;
      this.group.add(mesh);
      this.lamps.push({ mesh, items: lampItems });
    }
    // 行人
    if (pedItems.length) {
      const mesh = new THREE.InstancedMesh(this.pedGeo, this.matPed, pedItems.length);
      mesh.frustumCulled = false;
      mesh.userData = { kind: 'traffic_ped', noCull: true };
      pedItems.forEach((it, i) => {
        dummy.position.set(it.x, this._gy(it.x, it.z) + 0.02, it.z);
        dummy.rotation.set(0, it.ry, 0);
        dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();
        mesh.setMatrixAt(i, dummy.matrix);
      });
      mesh.instanceMatrix.needsUpdate = true;
      this.group.add(mesh);
      this.peds.push({ mesh, items: pedItems });
    }
    this.totalCars = carPools.reduce((a, p) => a + p.length, 0);
    this.totalLamps = lampItems.length;
    this.totalPeds = pedItems.length;
    console.log('[miamiTraffic] 车 ' + this.totalCars + ' / 路灯 ' + this.totalLamps + ' / 行人 ' + this.totalPeds +
                ' · 真实道路 ' + roads.length + ' 条');
  }
  update(cam, dtMs) {
    if (!this.enabled) return;
    // [bug] 原来「没有车」时直接 return，路灯/行人的显隐与 time 就永远不更新；
    // 现在只把车的遍历圈起来，其余照旧。
    const dtSec = (Number.isFinite(dtMs) && dtMs > 0 ? dtMs : 16.7) / 1000;
    this.time += dtSec;
    if (this.cars.length && cam) {
      const near2 = BUILD_DIST * BUILD_DIST;
      const d = this.dummy;
      const camX = cam.x, camZ = cam.z;
      const step = CAR_SPEED * dtSec;
      const p = this._pathScratch || (this._pathScratch = { x: 0, z: 0, tx: 1, tz: 0 });
      for (const rec of this.cars) {
        const mesh = rec.mesh;
        let anyNear = false;
        for (const c of rec.recs) {
          c.s += step * c.dir;
          if (c.s < 0) c.s += c.total;
          if (c.s > c.total) c.s -= c.total;
          pathAtInto(c.pts, c.s, c.total, p);      // [perf] 零分配
          const nx = -p.tz, nz = p.tx;
          const x = p.x + nx * c.halfW * c.dir, z = p.z + nz * c.halfW * c.dir;
          const dx = x - camX, dz = z - camZ;
          if (dx * dx + dz * dz <= near2) anyNear = true;
          d.position.set(x, this._gy(x, z) + 0.02, z);
          d.rotation.set(0, Math.atan2(p.tx * c.dir, p.tz * c.dir), 0);
          // [perf] scale 始终是 (1,1,1)（build 期设过，之后没人改），每帧少两次写
          d.updateMatrix();
          mesh.setMatrixAt(c.i, d.matrix);
        }
        /* [perf] 整批不可见时不必让 GPU 重传 instanceMatrix（three 只在渲染时用，
           但 needsUpdate 每一帧都被置位，导致可见帧必然整块重传）。 */
        mesh.instanceMatrix.needsUpdate = anyNear;
        mesh.visible = anyNear;
      }
    }
    // 路灯/行人静态，只按相机距离整批显隐（批次跨全城，简化为常显但受 fog）
    for (const l of this.lamps) l.mesh.visible = true;
    for (const p of this.peds) p.mesh.visible = true;
  }
  /* [泄漏] 原来整个类没有 dispose()：nova_urban 换层/重建时 6 套车几何 + 灯/人几何
     与 5 个材质只能等 GC 回收 JS 对象，GPU 侧缓冲不会被释放。补齐（幂等）。 */
  dispose() {
    try {
      for (const g of (this.carGeos || [])) g && g.dispose && g.dispose();
      this.lampGeo && this.lampGeo.dispose && this.lampGeo.dispose();
      this.pedGeo && this.pedGeo.dispose && this.pedGeo.dispose();
      for (const m of (this.matCar || [])) m && m.dispose && m.dispose();
      this.matLamp && this.matLamp.dispose && this.matLamp.dispose();
      this.matPed && this.matPed.dispose && this.matPed.dispose();
      for (const c of this.cars) c.mesh && c.mesh.dispose && c.mesh.dispose();
      for (const l of this.lamps) l.mesh && l.mesh.dispose && l.mesh.dispose();
      for (const p of this.peds) p.mesh && p.mesh.dispose && p.mesh.dispose();
    } catch (_) {}
    this.cars.length = 0; this.lamps.length = 0; this.peds.length = 0;
    this.carBuckets && (this.carBuckets.length = 0);
    this.carGeos = null; this.lampGeo = null; this.pedGeo = null;
    if (this.group && typeof this.group.removeFromParent === 'function') this.group.removeFromParent();
    else if (this.scene && typeof this.scene.remove === 'function') this.scene.remove(this.group);
    this.enabled = false;
  }
  state() {
    return { enabled: this.enabled, cars: this.totalCars || 0,
             lamps: this.totalLamps || 0, peds: this.totalPeds || 0, buildDist: BUILD_DIST };
  }
}
