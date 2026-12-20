// miami_box_cull.js — 出生点近景白盒剔除（与 miami_realbuildings.js 配套）
//
// 主城 GLB 里有一批 400×87×400m 的合并街区（材质 CP_Slums_Pack_01），
// 它们在街面近景就是用户抱怨的「白色方块」。真实 GLB 建筑层就绪后，
// 把这些巨型白盒实例缩零，露出其下真实道路/街景 + 新加载的立体建筑。
// 玩家走远自动恢复；只在近景生效，不改原始几何、不影响远景 LOD。
//
// [a7rb11] 近景 urban/skyline 隐藏会暴露 city_parcels 黑底，绝不恢复；
// 近景灰盒由 signboard/showcase 抑制处理，性能改由其它层做距离剔除。
import * as THREE from 'three';

const PACK_MAT = 'CP_Slums_Pack_01';
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);
const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _size = new THREE.Vector3();

/**
 * @param {THREE.Scene} scene
 * @param {object} opts { hideRadius, restoreRadius, center, enabled }
 * @returns {{update(cameraPos):void, state():object, dispose():void}}
 */
export function mountWhiteBoxCull(scene, opts = {}) {
  const hideR2 = (opts.hideRadius || 520) ** 2;
  const restoreR2 = (opts.restoreRadius || 900) ** 2;
  const enabled = opts.enabled || (() => true);
  const tiles = [];
  const state = { tiles: 0, hidden: 0, urbanHidden: 0, enabled: false };
  // 收集 CP_Slums_Pack_01 的 400m 合并街区实例。挂载时刻表里还没有这类 mesh
  // （城市 GLB 是异步进来的）时由 update 里的 ensureTiles 兜底重扫，否则整个剔除层静默失效。
  let tileScanAt = -1e12;
  let tileRescans = 0;
  function collectTiles() {
    tiles.length = 0;
    scene.traverse(o => {
      if (!o.isInstancedMesh || !o.geometry) return;
      const m = Array.isArray(o.material) ? o.material[0] : o.material;
      if (!m || typeof m.name !== 'string' || m.name.indexOf(PACK_MAT) < 0) return;
      if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
      if (!o.geometry.boundingBox) return;
      o.geometry.boundingBox.getSize(_size);
      if (Math.max(_size.x, _size.z) < 200) return;   // 只处理 400m 合并街区，别误伤小道具
      for (let i = 0; i < o.count; i++) {
        o.getMatrixAt(i, _m);
        _m.decompose(_p, _q, _s);
        tiles.push({ mesh: o, i, pos: _p.clone(), original: _m.clone(), hidden: false });
      }
    });
    state.tiles = tiles.length;
  }
  collectTiles();
  // miami_layer 的 urban:<chunk> 是 MDC 足迹挤出的原始壳（近景就是白盒）。
  // 只隐藏 chunk 内的建筑 mesh，不碰组本身（流送器仍按距离切换组 visible）。
  // name -> 我们亲手隐藏的 mesh 数组（只恢复自己改过的，避免把流送器/LOD 自己的隐藏状态一起点亮）
  const hiddenUrban = new Map();
  let lastScan = -1e12;
  function updateUrban(cameraPos, on, now) {
    if (now - lastScan < 400) return;      // 流送中的 chunk 很多，400ms 扫一次足够
    lastScan = now;
    let nHidden = 0;
    for (const g of scene.children) {
      if (!g.name || g.name.indexOf('urban:') !== 0 || g.name === 'urban:roadbed') continue;
      const c = g.userData;
      if (!c || !Number.isFinite(c.cx) || !Number.isFinite(c.cz)) continue;
      const dx = c.cx - cameraPos.x, dz = c.cz - cameraPos.z;
      const d2 = dx * dx + dz * dz;
      const was = hiddenUrban.has(g.name);
      const hide = on && (was ? d2 < restoreR2 : d2 < hideR2);
      if (hide !== was) {
        if (hide) {
          // 只记「原本 visible」的 mesh，恢复时逐个点回去 —— 旧代码无条件 m.visible = true
          // 会把流送器/LOD 自己隐藏掉的子 mesh 一起点亮（穿帮 + 多余 draw call）。
          const hid = [];
          for (const m of g.children) if (m.isMesh && m.visible) { m.visible = false; hid.push(m); }
          hiddenUrban.set(g.name, hid);
        } else {
          const hid = hiddenUrban.get(g.name);
          hiddenUrban.delete(g.name);
          if (hid) { for (let k = 0; k < hid.length; k++) hid[k].visible = true; hid.length = 0; }
        }
      }
      if (hide) nHidden++;
    }
    state.urbanHidden = nHidden;
  }
  // 逐帧守卫：相机几乎没动 + 开关状态未变 → 迟滞区间内结论不可能翻转，省掉整趟 O(n) 扫描。
  let lastX = NaN, lastZ = NaN, lastOn = false;
  function update(cameraPos) {
    if (!cameraPos) return;
    const on = !!enabled();
    state.enabled = on;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    updateUrban(cameraPos, on, now);

    // 城市 GLB 异步进来时挂载瞬间扫不到白盒：兜底重扫（最多 10 次，找到或超时即止）。
    if (!tiles.length && tileRescans < 10 && now - tileScanAt > 1000) {
      tileScanAt = now; tileRescans++;
      collectTiles();
    }

    if (on === lastOn && lastX === lastX) {
      const mx = cameraPos.x - lastX, mz = cameraPos.z - lastZ;
      if (mx * mx + mz * mz < 0.25) return;   // state.hidden 保持上一次的准确值
    }
    if (!on && state.hidden === 0) { lastX = cameraPos.x; lastZ = cameraPos.z; lastOn = on; return; }
    lastX = cameraPos.x; lastZ = cameraPos.z; lastOn = on;

    let hidden = 0;
    for (let k = 0; k < tiles.length; k++) {
      const t = tiles[k];
      const dx = t.pos.x - cameraPos.x, dz = t.pos.z - cameraPos.z;
      const d2 = dx * dx + dz * dz;
      // 迟滞：进入 520m 隐藏，离开 900m 才恢复，避免边界抖动导致整块闪烁。
      const want = on && (t.hidden ? d2 < restoreR2 : d2 < hideR2);
      if (want !== t.hidden) {
        t.mesh.setMatrixAt(t.i, want ? ZERO : t.original);
        t.mesh.instanceMatrix.needsUpdate = true;
        t.hidden = want;
      }
      if (t.hidden) hidden++;
    }
    state.hidden = hidden;
  }
  if (opts.center) update(opts.center);
  function dispose() {
    for (const t of tiles) if (t.hidden) {
      t.mesh.setMatrixAt(t.i, t.original);
      t.mesh.instanceMatrix.needsUpdate = true;
      t.hidden = false;
    }
    for (const hid of hiddenUrban.values()) {
      for (let k = 0; k < hid.length; k++) hid[k].visible = true;
    }
    hiddenUrban.clear();
    tiles.length = 0;
    state.tiles = 0; state.hidden = 0; state.urbanHidden = 0;
  }
  console.log('[boxCull] 巨型白盒街区', tiles.length, '块，近景剔除就绪');
  return { update, state, dispose };
}
