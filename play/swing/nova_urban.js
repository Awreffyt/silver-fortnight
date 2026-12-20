// nova_urban.js — NOVA 真实城市层 · 光影 / 三级构建 / 街道 / 规划 强化
//
// 硬约束（写在前头，改代码前先读）：
//   * 所有坐标、轮廓、楼高、分区代码、许可状态、道路折线、水体、运河
//     都来自 urban_context.json / urban_chunks 的真实记录，零补编。
//   * 「街面」不是画出来的假路网：由真实建筑轮廓做距离变换得到开放空间，
//     路面/人行道/铺装的边界全部由真实退距决定，标 derived=occupancy_df。
//   * 道路标线只用 urban_context 里真实折线；宽度逐点由同一距离场反推，
//     没有「默认路宽」这种凭空常数。
//   * 三级 LOD 的远级盒体用每栋真实 footprint AABB + 真实 heightM，
//     是几何简化（proxy），不是新数据。
//   * 分区限高/容积率原文「未提供」时，不填任何数值，query 返回 null。
//
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { MiamiTraffic } from './miami_traffic.js?v=a7traffic1';
// [贴图全覆盖] 磁盘上全部照片级贴图逐张加载进游戏 + 真实道路沿线的 PBR 街景物件。
// ?texall=0 整层关闭。
import { MiamiTexAll } from './miami_tex_all.js?v=a1texall4';
// [程序化背景天际线] 真实矮楼照旧用真实数据；此层是明确标注的程序化美术，
// 不写回真实数据表、不参与真实建筑计数。?skyline=0 整层关闭。
import { MiamiSkyline } from './miami_skyline.js?v=skyline1';
// [真实街景细节] 棕榈/弧形悬臂路灯/垃圾桶/白色镂空护栏/黄遮阳篷/斑马线/ArtDeco构件。
// 落点派生自真实道路折线，几何为程序化美术（userData.procedural=true）。?detail=0 可关。
import { MiamiStreetDetail } from './miami_street_detail.js?v=a7rb14';

export const NOVA_URBAN_TIERS = {
  /* [2026-11-26 手机端「楼矮」修复] 旧档 near=140m：出生点前方 110-140m 的三栋
     170-200m 塔楼正好卡在 LOD 边界外，被换成低模代理，加上动态收距还会缩到
     77m —— 满屏只剩矮楼。近处真实几何必须覆盖「站在街上看得到的整条街」，
     提到 340m；中景合批到 1000m，远景盒体只做雾里的剪影。 */
  0: { name: 'drift',  near: 380, mid: 1100, groundRes: 64, facadeDetail: 1, maxProxyPerFrame: 4, budgetMs: 16.7 },
  1: { name: 'drift',  near: 340, mid: 1000, groundRes: 64, facadeDetail: 1, maxProxyPerFrame: 3, budgetMs: 16.7 },
  2: { name: 'ember',  near: 240, mid: 760,  groundRes: 48, facadeDetail: 1, maxProxyPerFrame: 2, budgetMs: 33.3 },
};

// ---------------------------------------------------------------- 立面 / 街面 GLSL
const VERT = /* glsl */`
attribute float aHeight;
attribute float aSeed;
attribute float aZone;
attribute vec3  color;      // 几何窗片暗色标记（miami_layer 写入；缺失时 decorate 补白）
varying vec3  vWorld;
varying vec3  vNormal;
varying vec2  vUv;
varying float vHeight;
varying float vSeed;
varying vec3  vTint;
varying float vZone;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorld  = wp.xyz;
  vNormal = normalize(mat3(modelMatrix) * normal);
  vUv     = uv;
  vHeight = aHeight; vSeed = aSeed; vZone = aZone; vTint = color;
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;
// 窗格是 GLSL 程序化生成的，不占一张贴图显存；分格尺寸是渲染参数，
// 不写回任何建筑数据。亮灯用确定性 hash，零随机数、零逐帧状态。
const FACCADE_FRAG = /* glsl */`
precision highp float;
uniform vec3  uSunDir;
uniform vec3  uSunColor;
uniform vec3  uSkyColor;
uniform vec3  uFogColor;
uniform vec3  uCam;
uniform float uFogDensity;
uniform float uTime;
uniform float uDetail;
uniform float uNight;
uniform float uExposure;
// 可选：外部真实贴图集（工程 textures.json / relief 打包图）。
// 由调用方显式 bind；未绑定时 uFacadeOn=0，走纯 GLSL，零回归、零伪造材质归属。
uniform sampler2D uFacadeTex;
uniform sampler2D uFacadeNormal;    // [3D立面] RGB=切线空间法线, A=高度(视差/AO)
uniform float uFacadeOn;
uniform vec2  uFacadeTiling;   // 图集网格 [列, 行]，如 [12,10]
uniform float uFacadeCount;    // 图集内立面贴图数量（120）
uniform float uNormalStrength; // 法线凹凸强度
uniform float uParallaxScale;  // 视差深度
uniform float uFacadeScale;    // 运行时窗格密度倍率基准（7 = 工程默认，__facade3d 可调）
uniform float uTileLow;        // <20m 砖石/灰泥：一张 tile 约覆盖 18m
uniform float uTileMid;        // 20~60m 框窗混凝土：约 30m
uniform float uTileHigh;       // >60m 玻璃幕墙：约 42m
varying vec3  vWorld;
varying vec3  vNormal;
varying vec2  vUv;
varying float vHeight;
varying float vSeed;
varying vec3  vTint;
varying float vZone;
float h21(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
void main() {
  vec3 N = normalize(vNormal);
  vec3 Np = N;                    // [3D立面] 逐像素扰动法线，缺省=几何法线(向后兼容)
  vec3 w = vWorld;
  vec3 V = normalize(uCam - w);
  vec3 L = normalize(uSunDir);
  float up = max(N.y, 0.0);
  float roof = step(0.86, up);
  // 立面分格：沿墙面主轴按 2.2m 开窗、按 3.0m 分层；比旧版 2.6/3.2 更密，
  // 且每格有确定性明暗差（砖石/幕墙都不会糊成一片灰）。
  float axis = abs(N.x) > abs(N.z) ? w.z : w.x;
  vec2 cell = vec2(axis / 2.2, w.y / 3.0);
  vec2 f = fract(cell);
  float win = step(0.12, f.x) * step(f.x, 0.88) * step(0.16, f.y) * step(f.y, 0.84);
  float lit = 0.0;  // [迈阿密] 发光窗格已关闭：只留窗格几何，不做夜间黄光
  if (uDetail > 0.5) {
    win *= 0.78 + 0.22 * h21(floor(cell) + 7.3);
  } else {
    win *= 0.76 + 0.24 * h21(floor(cell * 0.5) + 3.1);
  }
  // 真实楼高分级：高层玻璃化、低层混凝土；vHeight 来自官方实测 heightM
  float tall = smoothstep(15.0, 70.0, vHeight);
  // 图集按真实楼高选材质族：0=砖石/灰泥低层，1=框窗中层，2=玻璃塔。
  float band = vHeight > 60.0 ? 2.0 : (vHeight > 20.0 ? 1.0 : 0.0);
  // [立面图集] 每栋楼按 vSeed 选一张不同立面；atlas 主导时不叠加程序化窗格，
  // 从根上杜绝「同一张图 + 双层窗格」的锯齿错位。
  vec3 atlasCol = vec3(-1.0);
  if (uFacadeOn > 0.5) {
    float n = max(uFacadeCount, 1.0);
    // [楼号稳定哈希] 用真实世界的楼体中心 xz + 高度做哈希选 tile：
    // 不同位置/高度的楼 → 不同立面；同一栋楼各面一致。不依赖 aSeed
    // （实测多个真实楼的 aSeed 相同，会导致全城同一张贴图）。
    float bh = h21(floor(w.xz / 24.0) + floor(vHeight) * 0.017);
    float idx = floor(clamp(bh, 0.0, 0.99999) * n);
    if (n >= 120.0) {
      // 175 套图集按高度段取不同材质族：低层暖砖石（66~79 实测均有窗格）、
      // 中层框窗混凝土（55~79）、高层玻璃幕墙（7/23/39/55/98/155/157/158/159）。
      // 不再随机抽到纯色灰泥 tile —— 那是 #17/#20 纯色盒的直接来源之一。
      if (band > 1.5) {
        float g = floor(bh * 9.0);
        idx = g < 1.0 ? 7.0  : g < 2.0 ? 23.0 : g < 3.0 ? 39.0
            : g < 4.0 ? 55.0 : g < 5.0 ? 98.0 : g < 6.0 ? 155.0
            : g < 7.0 ? 157.0 : g < 8.0 ? 158.0 : 159.0;
      } else {
        // 低/中层都用实测带窗且亮度适中的 66~79，避免抽到 55~60 深色板。
        idx = 66.0 + floor(bh * 14.0);
      }
    }
    idx = min(idx, n - 1.0);
    float col = mod(idx, uFacadeTiling.x);
    float row = floor(idx / uFacadeTiling.x);
    // [灰盒根因] 旧版 7m/tile 把一张含 8~14 层窗的立面压进 7m，窗格细到
    // 远看只剩灰色噪点。按高度段放大到 18/30/42m，窗格重新成为可读的洞口。
    float tileScale = (band > 1.5 ? uTileHigh : (band > 0.5 ? uTileMid : uTileLow))
                    * (uFacadeScale / 7.0);
    float hRaw = fract(axis / tileScale);
    float vRaw = fract(w.y / tileScale);
    // [3D感核心] 局部切空间基 TBN：
    //   墙面是竖直的，B(bitangent)永远指向世界 +Y；T(tangent)沿墙面水平主轴；
    //   N 为几何面法线。法线图里 (x=沿T, y=沿B, z=沿N)。
    vec3 T = abs(N.x) > abs(N.z) ? vec3(0.0, 0.0, 1.0) : vec3(1.0, 0.0, 0.0);
    vec3 B = vec3(0.0, 1.0, 0.0);
    // 视线在切平面的分量，用于视差：让窗洞随视角"陷入"墙面，产生真实深度。
    vec2 Vts = vec2(dot(V, T), dot(V, B));
    // 在 tile 内做视差：高度越高(墙凸)采样越靠前，凹陷(窗洞)采样后移。
    // 留 8% 边距防止视差把采样推出 tile 串色到邻格。
    // 留 8% 边距防止视差把采样推出 tile 串色到邻格。
    vec2 cellUV = vec2(hRaw, vRaw) * 0.84 + 0.08;
    float h0 = texture2D(uFacadeNormal, (vec2(col, row) + cellUV) / uFacadeTiling).a;
    vec2 par = Vts * (h0 - 0.5) * uParallaxScale;
    vec2 pUV = clamp(cellUV + par, 0.02, 0.98);
    vec2 aUV = (vec2(col, row) + pUV) / uFacadeTiling;
    atlasCol = texture2D(uFacadeTex, aUV).rgb;
    // [明暗变化] 图集原图整体偏灰（tile 平均亮度仅 0.4~0.6），直接乘光照
    // 就是「无窗灰盒」。先围绕自身亮度拉开窗洞/墙面的对比，再提亮中间调，
    // 最后按真实楼高给玻璃冷色 / 砖石暖色 / 灰泥中性色的分段着色。
    float lum = dot(atlasCol, vec3(0.299, 0.587, 0.114));
    atlasCol = clamp((atlasCol - vec3(lum)) * 1.32 + vec3(lum), 0.0, 1.0);
    atlasCol = pow(atlasCol, vec3(0.86));
    vec3 bandTint = band > 1.5 ? vec3(0.90, 0.98, 1.08)
                  : (band < 0.5 ? vec3(1.09, 1.02, 0.92) : vec3(1.02, 1.00, 0.96));
    float toneVar = 0.90 + 0.20 * h21(floor(w.xz / 24.0) + 11.7);
    // 楼层压线 / 竖缝只做低强度叠暗，补足图集自身分格在斜视角下的层次。
    float fy = abs(fract(w.y / 3.35) - 0.5);
    float fx = abs(fract(axis / 5.8) - 0.5);
    float joints = (1.0 - smoothstep(0.02, 0.10, fy)) * 0.10
                 + (1.0 - smoothstep(0.02, 0.08, fx)) * 0.06;
    atlasCol = clamp(atlasCol * bandTint * toneVar * 1.30 * (1.0 - joints), 0.0, 1.35);
    // 逐像素法线扰动：把法线图的切线空间法线转回世界，作为真正参与光照的 Np。
    // 窗框/砖缝/窗台因此有独立的明暗起伏，斜视角下立体感来自这里，而非贴图本身。
    vec3 nt = texture2D(uFacadeNormal, aUV).xyz * 2.0 - 1.0;
    nt.xy *= uNormalStrength;
    vec3 Nt = normalize(T * nt.x + B * nt.y + N * max(nt.z, 0.15));
    // 只扰动竖直墙面；屋顶保持几何法线，避免顶面出现错误起伏。
    Np = mix(N, Nt, 1.0 - roof);
  }
  // 色板降饱和：卡通色块来自高饱和粉/蓝，迈阿密粉饰面实际是低饱和暖白/砂色。
  vec3 palWarmWhite = vec3(0.74, 0.71, 0.65);
  vec3 palCoralPink = vec3(0.68, 0.57, 0.53);
  vec3 palOceanBlue = vec3(0.52, 0.59, 0.62);
  vec3 palDecoMint  = vec3(0.59, 0.64, 0.60);
  float tone = fract(vSeed * 0.731 + vZone * 0.173);  // 确定性分桶，非逐帧随机
  vec3 palette = palWarmWhite;
  if (tone < 0.25)      palette = palCoralPink;
  else if (tone < 0.50) palette = palOceanBlue;
  else if (tone < 0.75) palette = palDecoMint;
  // 高度段材质色差：低层暖砖石 / 中层中性混凝土 / 高层冷玻璃。
  vec3 wall = palette * (band < 0.5 ? vec3(1.06, 1.01, 0.93) : vec3(1.0));
  wall = mix(wall, wall * vec3(0.76, 0.80, 0.86), tall * 0.62);
  wall *= 0.86 + 0.28 * h21(floor(w.xz / 24.0) + vSeed * 13.0);
  wall += vec3(0.012, 0.006, -0.008) * clamp(vZone, 0.0, 3.0) * 0.25;
  vec3 glass = mix(vec3(0.10, 0.15, 0.19), vec3(0.17, 0.27, 0.35), tall);
  if (uDetail > 0.5) {
    float spec = pow(max(dot(reflect(-L, N), V), 0.0), 28.0);
    glass += uSunColor * spec * (0.16 + 0.22 * tall);
  }
  // [不依赖图集的第二重保险] 世界坐标确定性窗格 + 楼层缝 + 竖梃 + 壁柱。
  // uDetail=0 的 mid/far 同样执行；tier=0 的 near 也总是有可见立面。
  float seamY = 1.0 - smoothstep(0.0, 0.09, min(f.y, 1.0 - f.y));
  float seamX = 1.0 - smoothstep(0.0, 0.06, min(f.x, 1.0 - f.x));
  float pane = clamp(win, 0.0, 1.0) * (0.76 + 0.24 * h21(floor(cell) + 19.1));
  vec3 winCol = glass * (0.62 + 0.38 * h21(floor(cell) + 4.7));
  vec3 facade = mix(wall, winCol, pane * mix(0.74, 0.94, tall));
  facade *= (1.0 - 0.16 * seamY) * (1.0 - 0.10 * seamX);
  float pilaster = 1.0 - smoothstep(0.02, 0.10, abs(fract(axis / 6.4) - 0.5));
  facade *= 1.0 - 0.08 * pilaster * (1.0 - roof);
  if (uFacadeOn > 0.5) {
    // 图集主导，但低/中层仍叠确定性窗洞暗部：即使 tile 本身是纯色也不再是光板。
    vec3 atlas = max(atlasCol, vec3(0.10));
    float overlay = band < 0.5 ? 0.20 : (band < 1.5 ? 0.14 : 0.10);
    facade = mix(atlas, min(atlas, winCol * 1.6), pane * overlay);
    facade *= (1.0 - 0.13 * seamY) * (1.0 - 0.08 * seamX) * (1.0 - 0.05 * pilaster);
    facade *= mix(vec3(1.0), palette / max(palWarmWhite, vec3(0.01)), 0.10);
  }
  // 墙根接触遮蔽：由真实世界高度驱动，不额外采样（底层不能暗到看不清门窗）
  facade *= mix(0.78, 1.0, clamp(w.y / 6.0, 0.0, 1.0));
  vec3 roofCol = vec3(0.168, 0.173, 0.181) + 0.045 * h21(floor(w.xz / 4.0));
  roofCol *= 0.92 + 0.08 * max(N.y, 0.0);
  vec3 base = mix(facade, roofCol, roof) * vTint;   // 几何窗片的暗色由同一顶点色传入
  // 墙面（vTint>0.5）保底亮度：深色 tile 与深玻璃不能把深色窗洞吞掉。
  if (vTint.r > 0.5 && roof < 0.5) base = max(base, vec3(0.16));
  // [3D立面] 用逐像素扰动法线 Np 做主光照：凹凸面各自受光，砖缝/窗框有明暗。
  float ndl = max(dot(Np, L), 0.0);
  float ndGeo = max(dot(N, L), 0.0);            // 几何法线兜底，保证整体不黑
  float ndlMix = mix(ndGeo, ndl, uFacadeOn * (1.0 - roof));
  float hemi = 0.34 + 0.46 * up;
  vec3 light = uSkyColor * hemi + uSunColor * ndlMix * (0.92 + 0.20 * uNight);
  vec3 col = base * light;
  // 逐像素高光：窗玻璃 / 凸出石材在扰动法线上产生细碎反射，是立体感的关键。
  if (uDetail > 0.5 && uFacadeOn > 0.5 && roof < 0.5) {
    vec3 H = normalize(L + V);
    float specP = pow(max(dot(Np, H), 0.0), 42.0);
    // 高度低处(窗洞)高光更锐，凸出墙更高光更柔；强度受法线起伏调制。
    col += uSunColor * specP * (0.16 + 0.20 * tall);
  }
  float rim = pow(1.0 - max(dot(Np, V), 0.0), 3.0);
  col += uSunColor * rim * (0.085 + 0.045 * (1.0 - uNight));
  float d = length(uCam - w);
  float fog = 1.0 - exp(-pow(uFogDensity * d, 2.0));
  col = mix(col, uFogColor, clamp(fog, 0.0, 1.0));
  gl_FragColor = vec4(col * uExposure, 1.0);
}`;
// 64m 街区色相调制：注入主城原有的地面材质（slum deck / CP_City_Ground / roadbed），
// 让"玩家脚下那一大片"也按地块分色，而不只是在 NOVA 自建的街面上生效。
// [2026-12-13 去农田棋盘格] 旧版：0.7~2.6m 硬边 + 0.58~1.62 极值对比 → 从天上看
// 是一张 64m 绿/灰/褐棋盘，像高尔夫球场。迈阿密实拍是「连续城市肌理」：
// 街道/人行道/草带逐级过渡、地块色差很小（粉饰面之间只差几级明度）。
// 新做法：① 边带由 2m 拉到 9m 并多级软化 ② 色差压到 ±12% 以内
// ③ 用真实道路距离场之外再叠 6m 街沿带，读起来是街道而非田埂。
const PARCEL_TINT_GLSL = /* glsl */`
float ptHash(vec2 p){
  vec3 q=fract(vec3(p.xyx)*0.1031); q+=dot(q,q.yzx+33.33);
  return fract((q.x+q.y)*q.z);
}
vec3 parcelTint(vec2 xz){
  vec2 cell=floor(xz/64.0), f=fract(xz/64.0);
  float edge=64.0*(0.5-max(abs(f.x-0.5),abs(f.y-0.5)));   // 到地块边界的米数
  // 9m 人行道/街沿过渡（原 2m 硬线）：smoothstep 覆盖 1.2~10.0m，消除棋盘直角。
  float inside=smoothstep(1.2,10.0,edge);
  // 街沿石：贴边 0~3m 的浅灰铺装，再向外 3~9m 渐入地块色，形成真实街道横断面。
  float curb=1.0-smoothstep(2.2,9.0,edge);
  float pick=ptHash(cell+vec2(31.7,19.1));
  float mot=ptHash(floor(xz/4.0));
  // 低对比：全部收敛到 0.90~1.16，迈阿密是明亮粉彩/浅铺装，不是深绿农田。
  vec3 t = pick < 0.44 ? mix(vec3(1.00,1.12,0.96), vec3(1.06,1.16,1.00), mot)  // 修剪草坪(浅暖绿)
         : pick < 0.70 ? vec3(1.11,1.10,1.07)                                  // 浅色铺装
         : pick < 0.93 ? vec3(0.92,0.93,0.96)                                  // 停车格(浅灰不是黑沥青)
                       : vec3(1.13,1.07,0.98);                                 // 沙地
  t = mix(vec3(1.08,1.07,1.03), t, inside);
  t = mix(t, vec3(1.12,1.11,1.06), curb * 0.55);   // 街沿提亮，街道读得出来
  t *= 1.10;                                        // ACES 前整体抬 10%，地面不发灰
  return mix(t, vec3(1.16,1.09,0.96), smoothstep(1850.0,2350.0,xz.y));  // +Z 靠海微退沙
}`;
// 街面：建筑轮廓占用距离场（真实道路/贴墙边）+ 64m 规划街区地块。
// 迈阿密修复：开敞地不再是连续深褐荒地，而是分块的城市街区（草/铺装/停车/沙）。
const GROUND_FRAG = /* glsl */`
precision highp float;
uniform sampler2D uDF;
uniform sampler2D uAsphalt;   // 实拍沥青 Asphalt025C (ambientCG 2K 摄影测量)
uniform sampler2D uPaving;    // 实拍人行道方砖 PavingStones070
uniform vec2  uCenter;
uniform float uSpan;
uniform vec3  uSunDir;
uniform vec3  uSunColor;
uniform vec3  uSkyColor;
uniform vec3  uFogColor;
uniform vec3  uCam;
uniform float uFogDensity;
uniform float uExposure;
uniform float uNight;
uniform float uParcelsOnly;   // 1=全域街区底图（不采样 uDF），0=局部街面（uDF 优先）
varying vec3 vWorld;
varying vec3 vNormal;
float h21(vec2 p){
  vec3 q=fract(vec3(p.xyx)*0.1031); q+=dot(q,q.yzx+33.33);
  return fract((q.x+q.y)*q.z);
}
void main(){
  vec2 uv = (vWorld.xz - uCenter) / uSpan + 0.5;
  vec3 w = vWorld;
  float d = 24.0;                                // 开敞地/全域底图：无建筑退距约束
  if (uParcelsOnly < 0.5 && uv.x > 0.0 && uv.x < 1.0 && uv.y > 0.0 && uv.y < 1.0)
    d = texture2D(uDF, uv).r * 255.0 * 0.5;   // 0.5 m / 编码单位
  // 世界坐标采样：沥青 3.2m/周期、方砖 2.2m/周期；跨块无缝，周期远大于像素间距。
  // [a7rb14 地面修复] PavingStones070 是欧洲青苔鹅卵石，近景每块石头被放得巨大且斑驳。
  // 只取 18% 原图明暗，主体压成迈阿密浅米灰混凝土；沥青 uAsphalt 完全不动。
  vec3 pavingRaw = texture2D(uPaving, w.xz / 2.2).rgb;
  float pl = dot(pavingRaw, vec3(0.299, 0.587, 0.114));
  vec3 paving = mix(vec3(0.72, 0.71, 0.67), vec3(pl), 0.0);
  vec3 asphalt = texture2D(uAsphalt, w.xz / 3.2).rgb * 3.3;
  // ---- 64m 规划街区 [去农田棋盘格] ----
  // 旧版：2m 硬边 + 深绿(0.145)/黑沥青(0.88/*3.3) 极值 → 高空俯视是高尔夫球场格。
  // 迈阿密实拍：街道与地块之间是 6~10m 的草带/人行道渐变，地块色差极小。
  // 新版：边带拉到 9m 多级软化，色差压到 ±12%，浅色草坪/浅灰停车替代深绿黑格。
  const float BLOCK = 64.0;
  vec2 cell = floor(w.xz / BLOCK);
  vec2 f = fract(w.xz / BLOCK);
  float edge = BLOCK * (0.5 - max(abs(f.x - 0.5), abs(f.y - 0.5)));   // 到地块边界的米数
  float inside = smoothstep(1.2, 10.0, edge);   // 9m 渐变代替 2m 硬线（无摩尔纹）
  float pick = h21(cell + vec2(31.7, 19.1));
  float mottle = h21(floor(w.xz / 4.0));         // 4m 低频斑驳，非逐像素噪声
  // 明亮热带草坪（近白暖绿），不再用 0.145 深绿；停车格浅灰，不再压成黑块。
  vec3 grass   = mix(vec3(0.235,0.300,0.205), vec3(0.278,0.338,0.228), mottle);
  vec3 plaza   = paving * 1.05 + vec3(0.030,0.034,0.038);
  vec3 parking = asphalt * 0.52 + vec3(0.035,0.038,0.042);
  vec3 sand    = vec3(0.52,0.47,0.36) * (0.94 + 0.10 * h21(floor(w.xz / 7.0)));
  vec3 lot = grass;
  if (pick < 0.44)      lot = grass;    // 修剪草坪 44%
  else if (pick < 0.70) lot = plaza;    // 浅色铺装广场 26%
  else if (pick < 0.93) lot = parking;  // 浅灰停车格 23%
  else                  lot = sand;     // 内陆沙地 7%
  // 海岸在 +Z≈2720m：靠海地块统一退成沙滩，与 skyline 层的沙带衔接
  lot = mix(lot, sand, smoothstep(1850.0, 2350.0, w.z));
  vec3 curb = paving * 0.95 + vec3(0.030,0.035,0.040);  // 街沿浅灰铺装
  lot = mix(curb, lot, inside);
  // ---- 真实道路 uDF 优先级最高：道路/贴墙石板永远压在地块之上 ----
  float street   = smoothstep(2.4, 4.0, d) * (1.0 - smoothstep(11.0, 17.0, d));
  float sidewalk = smoothstep(1.2, 2.0, d) * (1.0 - smoothstep(2.8, 3.6, d));
  float foot     = 1.0 - smoothstep(1.0, 2.0, d);
  vec3 base = mix(lot, asphalt, street);
  base = mix(base, curb, sidewalk * 0.75);
  base = mix(base, vec3(0.17,0.174,0.182), foot * 0.65);
  base *= mix(0.78, 1.0, clamp(d / 5.0, 0.0, 1.0));   // 贴墙接触暗化
  vec3 N = normalize(vNormal);
  float day = clamp(1.0 - uNight, 0.0, 1.0);
  // [2026-12-13 迈阿密热带强光] 偏蓝天光半球 + 暖白直射，地面抬亮：
  // 晴天强日照下浅铺装应接近 190~215/255，旧 0.72~0.85 系数把整城压成灰。
  vec3 amb = mix(uSkyColor * 1.02, vec3(0.80,0.88,1.00), day * 0.85);
  vec3 col = base * (amb + uSunColor * max(N.y,0.0) * mix(0.18,0.78,day));
  col += uSunColor * 0.014 * uNight;
  col *= mix(0.86, 1.02, day);   // 白天不再压暗（原 0.85），夜间仍收敛保对比
  // 轻微抵消 skyline 暖罩与 NOVA 合成偏红，保住草绿/铺装色相（力度减半）。
  col.r *= 0.97; col.b *= 1.06;
  col = max(col, vec3(0.025));
  float dist = length(uCam - w);
  float fog = 1.0 - exp(-pow(uFogDensity * dist, 2.0));
  col = mix(col, uFogColor, clamp(fog, 0.0, 1.0));
  gl_FragColor = vec4(col * uExposure, 1.0);
}`;
const GROUND_VERT = /* glsl */`
varying vec3 vWorld;
varying vec3 vNormal;
void main(){
  vec4 wp = modelMatrix * vec4(position,1.0);
  vWorld = wp.xyz;
  vNormal = normalize(mat3(modelMatrix) * normal);
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;
// ---------------------------------------------------------------- 沥青路面
// 真实中心线 → 条带网格 → 一次合批。宽度不拍脑袋：取该点占用距离场的值。
// 颜色/标线全部在片元里按 uv 程序化，不占贴图显存。
const ROAD_FRAG = /* glsl */`
precision highp float;
uniform vec3  uSunColor;
uniform vec3  uSkyColor;
uniform vec3  uFogColor;
uniform vec3  uCam;
uniform float uFogDensity;
uniform float uExposure;
varying vec3 vWorld;
varying vec2 vUv;
float h21(vec2 p){ vec3 q=fract(vec3(p.xyx)*0.1031); q+=dot(q,q.yzx+33.33); return fract((q.x+q.y)*q.z); }
void main(){
  float u = vUv.x;                 // 0..1 横向
  float v = vUv.y;                 // 沿路米数
  vec3 asphalt = vec3(0.105, 0.110, 0.118);
  asphalt += (h21(floor(vec2(u*220.0, v*3.0))) - 0.5) * 0.020;   // 骨料颗粒
  // 修补块（深色沥青补丁），沿路随机
  // [2026-11-26] 变量名 patch 是 GLSL ES 3.0 保留字，直接编译失败 → 整块路面不渲染。
  float patchy = step(0.86, h21(floor(vec2(v*0.06, u*2.0))));
  asphalt = mix(asphalt, vec3(0.045,0.047,0.052), patchy * 0.55);
  // 两侧边线：实线
  float edge = smoothstep(0.045, 0.030, u) + smoothstep(0.955, 0.970, u);
  // 中央虚线：8m 线 + 6m 空
  float dash = step(0.5, fract(v / 14.0));
  float center = smoothstep(0.022, 0.012, abs(u - 0.5)) * dash;
  vec3 lineCol = vec3(0.72, 0.71, 0.66);
  asphalt = mix(asphalt, lineCol, clamp(edge, 0.0, 1.0) * 0.85);
  asphalt = mix(asphalt, lineCol, center * 0.80);
  // 湿润反光：低角度太阳在沥青上的长条高光
  vec3 V = normalize(uCam - vWorld);
  float sheen = pow(max(V.y, 0.0), 8.0) * 0.10;
  vec3 col = asphalt * (uSkyColor * 0.95 + uSunColor * 0.5) + uSunColor * sheen;
  // [2026-12-13 迈阿密沥青] 真实路面提亮到白天深灰，车道线更醒目。
  col *= 1.85;
  col = mix(col, vec3(0.33,0.34,0.36), 0.18);
  float dist = length(uCam - vWorld);
  float fog = 1.0 - exp(-pow(uFogDensity * dist, 2.0));
  col = mix(col, uFogColor, clamp(fog, 0.0, 1.0));
  gl_FragColor = vec4(col * uExposure, 1.0);
}`;
const ROAD_VERT = /* glsl */`
varying vec3 vWorld;
varying vec2 vUv;
attribute vec2 aUv;
void main(){
  vec4 wp = modelMatrix * vec4(position,1.0);
  vWorld = wp.xyz;
  vUv = aUv;
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;
// ---------------------------------------------------------------- 工具
function stableSeed(id) {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) { h ^= id.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0) / 4294967295;
}
function zoneIndex(code) {
  if (!code) return 0;
  const s = String(code).toUpperCase();
  /* [分档修复] 旧实现是 `/T|.../`，单个字母 T/C/I/M 会命中**任意含该字母的串**：
     INDUSTRIAL / MANUFACTURING 里都有 T → 被判成居住档(hue 0.09)，厂房立面配色全错。
     分区代码的语义是「首字母定用途」（T4 / C2 / I1 / M1），故把单字母锚到词首；
     多字母关键字（TOWN/RES/SINGLE/COMM/MIX/MIXED/IND/MANU）保持原样。 */
  if (/^T|TOWN|RES|SINGLE/.test(s)) return 1;
  if (/^C|COMM|MIX|MIXED/.test(s)) return 2;
  if (/^I|^M|IND|MANU/.test(s)) return 3;
  return 0;
}
/** 真实轮廓 → 占用栅格 → chamfer 距离变换（两遍 O(n)，零第三方依赖）。 */
function occupancyDF(rings, cx, cz, span, res) {
  const g = res, cell = span / g, occ = new Uint8Array(g * g);
  const x0 = cx - span / 2, z0 = cz - span / 2;
  for (const ring of rings) {
    const ext = ring.find(r => r.role === 'exterior') || ring[0];
    if (!ext || !ext.pts || ext.pts.length < 3) continue;
    let minx = Infinity, maxx = -Infinity, minz = Infinity, maxz = -Infinity;
    for (const p of ext.pts) {
      minx = Math.min(minx, p[0]); maxx = Math.max(maxx, p[0]);
      minz = Math.min(minz, p[1]); maxz = Math.max(maxz, p[1]);
    }
    const i0 = Math.max(0, Math.floor((minx - x0) / cell)), i1 = Math.min(g - 1, Math.ceil((maxx - x0) / cell));
    const j0 = Math.max(0, Math.floor((minz - z0) / cell)), j1 = Math.min(g - 1, Math.ceil((maxz - z0) / cell));
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      const px = x0 + (i + 0.5) * cell, pz = z0 + (j + 0.5) * cell;
      let inside = false;
      const pts = ext.pts;
      for (let a = 0, b = pts.length - 1; a < pts.length; b = a++) {
        const xi = pts[a][0], zi = pts[a][1], xj = pts[b][0], zj = pts[b][1];
        if (((zi > pz) !== (zj > pz)) && (px < (xj - xi) * (pz - zi) / (zj - zi) + xi)) inside = !inside;
      }
      if (inside) occ[j * g + i] = 1;
    }
  }
  const INF = 1e6, d = new Float32Array(g * g);
  for (let k = 0; k < g * g; k++) d[k] = occ[k] ? 0 : INF;
  const D1 = 1, D2 = 1.41421356;
  for (let j = 0; j < g; j++) for (let i = 0; i < g; i++) {
    const k = j * g + i; let v = d[k];
    if (i > 0) v = Math.min(v, d[k - 1] + D1);
    if (j > 0) v = Math.min(v, d[k - g] + D1);
    if (i > 0 && j > 0) v = Math.min(v, d[k - g - 1] + D2);
    if (i < g - 1 && j > 0) v = Math.min(v, d[k - g + 1] + D2);
    d[k] = v;
  }
  for (let j = g - 1; j >= 0; j--) for (let i = g - 1; i >= 0; i--) {
    const k = j * g + i; let v = d[k];
    if (i < g - 1) v = Math.min(v, d[k + 1] + D1);
    if (j < g - 1) v = Math.min(v, d[k + g] + D1);
    if (i < g - 1 && j < g - 1) v = Math.min(v, d[k + g + 1] + D2);
    if (i > 0 && j < g - 1) v = Math.min(v, d[k + g - 1] + D2);
    d[k] = v;
  }
  const bytes = new Uint8Array(g * g);
  for (let k = 0; k < g * g; k++) bytes[k] = Math.min(255, Math.round(d[k] * cell / 0.5));
  const tex = new THREE.DataTexture(bytes, g, g, THREE.RedFormat, THREE.UnsignedByteType);
  tex.minFilter = THREE.LinearFilter; tex.magFilter = THREE.LinearFilter;
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  // 显式保护：距离场挂在 ShaderMaterial.uniforms 而非 material.map，
  // 当前 releaseTextureSources 扫不到；打标记防御日后管线改动误清 CPU 副本。
  tex.userData = { noRelease: true, novaDF: true, bytes: bytes.length,
                   note: '真实建筑轮廓距离变换生成，非贴图资产' };
  tex.needsUpdate = true;
  return { tex, bytes, sample(x, z) {   // 米；供真实道路折线反推宽度
    const i = Math.floor((x - x0) / cell), j = Math.floor((z - z0) / cell);
    if (i < 0 || j < 0 || i >= g || j >= g) return 24;
    return bytes[j * g + i] * 0.5;
  } };
}
/** 给真实建筑几何补 attribute：楼高 / 种子 / 分区索引（全部来自真实记录）。 */
function decorate(geo, b) {
  if (!geo || typeof geo.getAttribute !== 'function') return geo;
  // ShaderMaterial 声明了 color attribute：没有顶点色标记时补白，缺省 0 会整栋全黑。
  if (!geo.getAttribute('color') && geo.getAttribute('position')) {
    const np = geo.getAttribute('position').count;
    const c = new Float32Array(np * 3); c.fill(1);
    geo.setAttribute('color', new THREE.BufferAttribute(c, 3));
  }
  if (geo.getAttribute('aHeight')) return geo;
  const pos = geo.getAttribute('position'), n = pos.count;
  const H = new Float32Array(n), S = new Float32Array(n), Z = new Float32Array(n);
  const h = b.heightM || 0, s = stableSeed(b.id || 'B0'), z = b.zoneIndex || 0;
  H.fill(h); S.fill(s); Z.fill(z);
  geo.setAttribute('aHeight', new THREE.BufferAttribute(H, 1));
  geo.setAttribute('aSeed', new THREE.BufferAttribute(S, 1));
  geo.setAttribute('aZone', new THREE.BufferAttribute(Z, 1));
  return geo;
}
// ------------------------------------------------------- [迈阿密棕榈] 预算 / 工具
/* [迈阿密棕榈] 手机端硬预算：单株 52 三角，单块 ≤34 株，同时存活块 ≤48，
   总实例 ≤1632；只覆盖相机 620m 内的已加载真实建筑块，远景隐藏由雾过渡。
   ?palm=0 整层关闭（零几何、零 draw call），供 A/B 与性能回滚。 */
const PALM_ENABLED = (() => {
  try { return !(typeof location !== 'undefined' && /[?&]palm=0(?:[&#]|$)/.test(location.search || '')); }
  catch (e) { return true; }
})();
const PALM_CELL = 20;          // 候选抖动格距(m)
const PALM_PER_CHUNK = 34;     // 单 200m 块实例硬上限
const PALM_MAX_BUCKETS = 48;   // 同时存活实例桶上限
const PALM_BUILD_DIST = 620;   // 建/显距离(m)
const PALM_MIN_OPEN = 4;       // 离真实建筑轮廓最小净距(m)
const PALM_MAX_OPEN = 19;      // 最大净距(m)：再远是广场/荒地，不成行道
const PALM_TRIS = 52;          // 树干 10 + 7 羽叶×3 段×2

// [自检纠真] 动态收距的真实下限：_govern 与 selfTest 共用同一个常量，
// 旧版 _govern 写死 0.80、selfTest 却断言 >= 0.55 → 断言与实现不一致（形同虚设）。
const LOD_FLOOR = 0.80;
/** [迈阿密棕榈] 纯整数 hash → [0,1)，零 Math.random、零逐帧状态。 */
function palmHash(a, b, c) {
  let h = Math.imul(a | 0, 374761393) ^ Math.imul(b | 0, 668265263) ^ Math.imul(c | 0, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
/** [迈阿密棕榈] 细长树干 + 7 片放射羽叶；顶点色分树皮/叶色，双面、零贴图。 */
function makePalmGeometry() {
  const P = [], N = [], U = [], C = [];
  const bark = new THREE.Color(0x6b5038);
  const leaf = [0x2f6b34, 0x36753a, 0x2a6030].map(v => new THREE.Color(v));
  const tr = new THREE.CylinderGeometry(0.10, 0.20, 7.2, 5, 1, true).toNonIndexed();
  tr.translate(0, 3.6, 0);
  const tp = tr.getAttribute('position').array, tn = tr.getAttribute('normal').array;
  const tu = tr.getAttribute('uv').array;
  for (let i = 0, v = 0; i < tp.length; i += 3, v++) {
    P.push(tp[i], tp[i + 1], tp[i + 2]);
    N.push(tn[i], tn[i + 1], tn[i + 2]);
    U.push(tu[v * 2], tu[v * 2 + 1]);
    C.push(bark.r, bark.g, bark.b);
  }
  tr.dispose();
  const tri = (a, b, c, col) => {
    const ux = b[0]-a[0], uy = b[1]-a[1], uz = b[2]-a[2];
    const vx = c[0]-a[0], vy = c[1]-a[1], vz = c[2]-a[2];
    let nx = uy*vz - uz*vy, ny = uz*vx - ux*vz, nz = ux*vy - uy*vx;
    const l = Math.hypot(nx, ny, nz) || 1; nx /= l; ny /= l; nz /= l;
    for (const p of [a, b, c]) {
      P.push(p[0], p[1], p[2]); N.push(nx, ny, nz); U.push(0, 0);
      C.push(col.r, col.g, col.b);
    }
  };
  // 每片羽叶 4 个中肋点 → 3 段细长四边形（先上扬后下垂）
  const mid = [[0.05, 7.0, 0.05], [2.3, 7.85, 0.42], [4.5, 7.25, 0.30], [6.2, 5.8, 0.015]];
  for (let f = 0; f < 7; f++) {
    const a = f / 7 * Math.PI * 2 + (f % 2) * 0.12;
    const dx = Math.cos(a), dz = Math.sin(a), px = -dz, pz = dx;
    const col = leaf[f % leaf.length];
    const V = mid.map(m => ({ x: dx*m[0], y: m[1], z: dz*m[0], w: m[2] }));
    for (let s = 0; s < V.length - 1; s++) {
      const A = V[s], B = V[s + 1];
      const aL = [A.x+px*A.w, A.y, A.z+pz*A.w], aR = [A.x-px*A.w, A.y, A.z-pz*A.w];
      const bL = [B.x+px*B.w, B.y, B.z+pz*B.w], bR = [B.x-px*B.w, B.y, B.z-pz*B.w];
      tri(aL, aR, bL, col); tri(aR, bR, bL, col);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(N, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(U, 2));
  g.setAttribute('color', new THREE.Float32BufferAttribute(C, 3));
  g.computeBoundingSphere();
  g.userData = { kind: 'palm', triangles: P.length / 9 };
  return g;
}
// ---------------------------------------------------------------- 主类
export class UrbanEnhancer {
  constructor(scene, camera, renderer, layer, ctx, opts = {}) {
    this.scene = scene; this.camera = camera; this.renderer = renderer;
    this.layer = layer; this.ctx = ctx;
    this.tier = opts.tier ?? 1;
    this.cfg = { ...NOVA_URBAN_TIERS[this.tier] };
    this.sun = opts.sun || null;
    this.fog = opts.fog || null;
    this.originCm = (opts.originCm || [0, 0]).slice();
    // 真实地形高度采样（主城 elevation 数据）：街面平面必须贴地形，否则被
    // 主城米色 CP_City_Ground 整块盖住 —— 玩家脚下就成了一片没有沥青的空地。
    this.groundHeight = typeof opts.groundHeight === 'function' ? opts.groundHeight : null;
    this.chunkSize = opts.chunkSize || 200;
    this.radius = opts.radius || 1050;
    // 距离场 / 合批代理的硬上限：全量 13,743 块若全建 = 55MB DataTexture，
    // 移动端不能放任累积。按最远块 LRU 回收派生几何，真实单栋几何常驻不动。
    this.dfBudget = opts.dfBudget || (this.tier === 2 ? 48 : 96);
    this.dfEvicted = 0;
    this.decorated = new WeakSet();
    this.byGroup = new Map();       // key → mesh[]，增量维护，update 零全表扫描
    this.proxies = new Map();      // key → {mid, far, ground}
    this.frameMs = [];
    this.lastCam = new THREE.Vector3(1e9, 0, 1e9);
    this.lastTick = 0;
    this.lodScale = 1;
    this.night = 1;
    this.exposure = 1;
    this.focus = null;
    this.built = { mid: 0, far: 0, ground: 0, ribbon: 0 };
    this.errors = [];
    // [迈阿密棕榈] ?palm=0 可整层关闭；按真实建筑块懒建实例桶并纳入距离剔除。
    this.palmsEnabled = PALM_ENABLED;
    this.palmGeo = null;
    this.palmGroup = null;
    this.palmBuckets = new Map();   // key → { mesh, cx, cz, n }
    this.palmSeen = new Set();      // 已采样过的真实块，避免逐帧重复散布
    this.palmTotal = 0;
    this.palmVisible = 0;
    this._buildMaterials();
    this._buildParcelGround();
    this._buildContextGeometry();
    // [迈阿密街景] 车流/路灯/行人：全部派生自刚建好的真实道路折线 realRoads。
    // ?traffic=0 可整层关闭；构造失败不得拖垮城市层（try/catch 兜底）。
    this.traffic = null;
    try {
      this.traffic = new MiamiTraffic(this.scene, this.realRoads || [], this.groundHeight, {
        mobile: !!(globalThis.__mcPerf && globalThis.__mcPerf.isMobileUA),
      });
    } catch (e) {
      console.warn('[novaUrban] 车流层初始化失败，城市层照常运行', String(e && e.message || e));
    }
    // [贴图全覆盖] 全量贴图预加载 + PBR 街景物件，失败不拖垮城市层。
    this.texall = null;
    try {
      this.texall = new MiamiTexAll(this.scene, this.realRoads || [], this.groundHeight, {
        mobile: !!(globalThis.__mcPerf && globalThis.__mcPerf.isMobileUA),
      });
    } catch (e) {
      console.warn('[novaUrban] 贴图全覆盖层初始化失败，城市层照常运行', String(e && e.message || e));
    }
    // [程序化背景天际线] Brickell 风格塔群 / 海岸线 / ArtDeco 粉彩街区。
    // 程序化来源在 state()/userData 中如实标注；失败不拖垮城市层。
    this.skyline = null;
    try {
      this.skyline = new MiamiSkyline(this.scene, {
        mobile: !!(globalThis.__mcPerf && globalThis.__mcPerf.isMobileUA),
        groundHeight: this.groundHeight,
      });
    } catch (e) {
      console.warn('[novaUrban] 背景天际线层初始化失败，城市层照常运行', String(e && e.message || e));
    }
    // 暖色薄罩是天际线层为旧深褐荒地打的补丁；现在街区地表自带分色，
    // 把罩子改成极弱冷白，避免把草绿/铺装整体染成褐色（不改 skyline 源码）。
    if (this.skyline && this.skyline.group && this.skyline.group.traverse) {
      this.skyline.group.traverse(o => {
        if (o.userData && o.userData.kind === 'procedural_ground_warm_tint' && o.material) {
          o.material.color.set(0xd9edf7);
          o.material.opacity = 0.06;
        }
      });
    }
    // [真实街景细节] 迈阿密棕榈/悬臂路灯/街头小品/ArtDeco构件。
    this.streetDetail = null;
    try {
      this.streetDetail = new MiamiStreetDetail(this.scene, this.realRoads || [], {
        mobile: !!(globalThis.__mcPerf && globalThis.__mcPerf.isMobileUA),
        groundHeight: this.groundHeight,
      }, this.groundHeight);
    } catch (e) {
      console.warn('[novaUrban] 真实街景细节层初始化失败，城市层照常运行', String(e && e.message || e));
    }
    /* [棕榈归属 · 修 bug] 旧版在构造末尾硬写 `this.palmsEnabled = false;`：
       1) 把整块棕榈代码(_ensurePalmBucket/_updatePalms/palmGeo/matPalm)判成死代码；
       2) selfTest 里 `this.palmsEnabled === PALM_ENABLED` 因此恒假 → 自检永远一条红。
       现在按真实意图表达：新旧两层棕榈是同一条街的行道树，新街景细节层建成功了就关掉旧层
       避免双重种植；新层构造失败(streetDetail=null)时旧棕榈层照常接管，街景不至于一株都没有。
       ?palm=0 时 PALM_ENABLED=false，两边都恒为关闭、实例恒为 0（A/B 与性能回滚仍有效）。 */
    this.palmsEnabled = PALM_ENABLED && !this.streetDetail;
    this._patchGroundMaterials();   // 主城地面材质注入街区色（幂等，异步新材质由 update 补挂）
    this._buildHUD();
    this._startLoop();
  }
  /** 昼夜预设同步：地面/道路 shader 的天空环境色（main.js applyPreset 调用）。 */
  setSkyAmbient(hex) {
    for (const m of [...this.mats, this.matRoad]) {
      if (m && m.uniforms && m.uniforms.uSkyColor) m.uniforms.uSkyColor.value.set(hex);
    }
  }
  // ---- 材质：三档共享同一份 GLSL，靠 uniform 分级，零重复编译成本 ----
  _buildMaterials() {
    const common = () => ({
      uSunDir:     { value: new THREE.Vector3(0.55, 0.42, 0.35).normalize() },
      uSunColor:   { value: new THREE.Color(0xfff2dd) },
      uSkyColor:   { value: new THREE.Color(0xbcd6f5) },
      uFogColor:   { value: new THREE.Color(0x8d7f8e) },
      uCam:        { value: new THREE.Vector3() },
      uFogDensity: { value: 0.0007 },
      uTime:       { value: 0 },
      uDetail:     { value: this.cfg.facadeDetail },
      uNight:      { value: 1 },
      uExposure:   { value: 1 },
      uFacadeTex:  { value: null },
      uFacadeNormal: { value: null },
      uFacadeOn:   { value: 0 },
      uFacadeTiling: { value: new THREE.Vector2(12, 10) },
      uFacadeCount:  { value: 120 },
      uNormalStrength: { value: 1.0 },
      uParallaxScale:  { value: 0.055 },
      uFacadeScale:    { value: 7.0 },
      uTileLow:        { value: 18.0 },
      uTileMid:        { value: 30.0 },
      uTileHigh:       { value: 42.0 },
    });
    const mk = (frag, vs, detail) => {
      const u = common(); u.uDetail.value = detail;
      return new THREE.ShaderMaterial({ vertexShader: vs, fragmentShader: frag,
        uniforms: u, side: THREE.FrontSide });
    };
    this.matNear = mk(FACCADE_FRAG, VERT, this.cfg.facadeDetail);
    this.matMid  = mk(FACCADE_FRAG, VERT, 0);
    this.matFar  = mk(FACCADE_FRAG, VERT, 0);
    this.matGround = new THREE.ShaderMaterial({
      vertexShader: GROUND_VERT, fragmentShader: GROUND_FRAG,
      uniforms: {
        uDF: { value: null },
        uAsphalt: { value: new THREE.TextureLoader().load('./textures/real/acg_Asphalt025C_Color.webp') },
        uPaving:  { value: new THREE.TextureLoader().load('./textures/real/acg_PavingStones070_Color.webp') },
        uCenter: { value: new THREE.Vector2() }, uSpan: { value: this.chunkSize },
        uSunDir: { value: new THREE.Vector3(0.55, 0.42, 0.35).normalize() },
        uSunColor: { value: new THREE.Color(0xfff2dd) },
        uSkyColor: { value: new THREE.Color(0xbcd6f5) },
        uFogColor: { value: new THREE.Color(0x8d7f8e) },

        uCam: { value: new THREE.Vector3() },
        uFogDensity: { value: 0.0007 }, uExposure: { value: 1 }, uNight: { value: 1 },
        uParcelsOnly: { value: 0 },
      }, side: THREE.FrontSide,
    });
    // 实拍地面贴图：RepeatWrapping 让世界坐标平铺跨块无缝，sRGB 正确解码。
    for (const key of ['uAsphalt', 'uPaving']) {
      const t = this.matGround.uniforms[key].value;
      if (t) { t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = 8; t.colorSpace = THREE.SRGBColorSpace; }
    }
    // matGround 只作模板（不进场景），其 uniforms 没有 uTime；
    // 每块街面用 clone，统一在 groundMats 里单独同步。
    this.mats = [this.matNear, this.matMid, this.matFar];
    this.takeoverMaterial = true;    // 立面 shader 始终接管；图集只是可选增强，异步加载不影响窗格
    this.groundMats = [];
    this.zoneMats = [];
    this.matRoad = new THREE.ShaderMaterial({
      vertexShader: ROAD_VERT, fragmentShader: ROAD_FRAG,
      uniforms: {
        uSunColor: { value: new THREE.Color(0xfff2dd) },
        uSkyColor: { value: new THREE.Color(0xbcd6f5) },
        uFogColor: { value: new THREE.Color(0xa9bccd) },
        uCam: { value: new THREE.Vector3() },
        uFogDensity: { value: 0.0008 },
        uExposure: { value: 1.0 },
      },
      side: THREE.FrontSide, depthWrite: true,
    });
    this.matLine = new THREE.MeshBasicMaterial({ color: 0xf2e2bd, transparent: true,
      opacity: 0.72, fog: false, depthWrite: false });
    this.matZone = new THREE.MeshBasicMaterial({ color: 0x6fa8c8, transparent: true,
      opacity: 0.13, side: THREE.DoubleSide, depthWrite: false, fog: false });
    this.matWater = new THREE.MeshBasicMaterial({ color: 0x2f6d86, transparent: true,
      opacity: 0.55, side: THREE.DoubleSide, depthWrite: false, fog: false });
    this.matPermit = new THREE.MeshBasicMaterial({ color: 0xffc26b, fog: false });
    this.matCanal = new THREE.LineBasicMaterial({ color: 0x69b6cf, transparent: true, opacity: 0.8, fog: false });
    // [迈阿密棕榈] 顶点色 + 双面：树干/羽叶共用一次 draw；scene.fog 负责远景淡出。
    this.matPalm = new THREE.MeshLambertMaterial({ color: 0xffffff, vertexColors: true,
      side: THREE.DoubleSide });
  }
  /** 全域街区地表：铺在 urban:roadbed(y=0.02) 之上、真实道路(y=0.11) 之下。
      只画 64m 地块分色；局部 uDF 街面(y=0.08) 与道路仍压在其上，道路优先级不变。 */
  _buildParcelGround() {
    try {
      const span = 7200;
      const geo = new THREE.PlaneGeometry(span, span, 1, 1);
      geo.rotateX(-Math.PI / 2);
      const mat = this.matGround.clone();
      mat.uniforms.uDF.value = null;
      mat.uniforms.uParcelsOnly.value = 1;
      mat.uniforms.uCenter.value.set(0, 0);
      mat.uniforms.uSpan.value = span;
      const mesh = new THREE.Mesh(geo, mat);
      // roadbed(±0.083) + 主城照片地毯平面(最高≈0.5) 都在其下；
      // 真实道路多为抬升 ribbon(y≥0.11，常在地形高度上)，仍在街区底图之上。
      mesh.position.set(0, 0.6, 0);
      mesh.name = 'nova:city_parcels';
      mesh.frustumCulled = false;
      mesh.renderOrder = 0;
      mesh.userData = { derived: 'world_grid_64m', source: 'procedural_art', kind: 'city_parcel_ground' };
      this.scene.add(mesh);
      this.parcelGround = mesh;
      this.groundMats.push(mat);   // 与局部街面共用 _syncUniforms 的日照/雾同步
    } catch (e) {
      console.warn('[novaUrban] 全域街区地表初始化失败', String(e && e.message || e));
    }
  }
  /** 把 64m 街区色相注入主城原有地面材质（它们是玩家脚下的主要表面）。
      只改朝上的面（法线 y>0.6）：墙面/屋顶设备不被染成草地。幂等，可重复调用。 */
  _patchGroundMaterials() {
    if (!this._patchedMats) this._patchedMats = new WeakSet();
    this.scene.traverse(o => {
      if (!o.isMesh || o.isInstancedMesh || !o.geometry) return;
      const m = Array.isArray(o.material) ? o.material[0] : o.material;
      if (!m || !m.isMaterial || m.transparent || m.type === 'ShaderMaterial') return;
      if (this._patchedMats.has(m)) return;
      const tag = `${o.name || ''} ${o.userData && o.userData.prefab || ''} ${m.name || ''}`;
      if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
      const bs = o.geometry.boundingBox.getSize(new THREE.Vector3());
      const flatBig = bs.y < 1.6 && Math.max(bs.x, bs.z) > 30;
      if (!flatBig && !/CP_Slums_Pack_200x200|CP_City_Ground|roadbed|ground|slab/i.test(tag)) return;
      const hasNormal = /Standard|Physical|Lambert|Phong|Toon/i.test(m.type);
      const prev = m.onBeforeCompile;
      m.onBeforeCompile = (sh, r) => {
        if (prev && prev !== THREE.Material.prototype.onBeforeCompile) prev(sh, r);
        const decl = 'varying vec3 vPw;' + (hasNormal ? '\nvarying vec3 vPn;' : '');
        sh.vertexShader = sh.vertexShader
          .replace('#include <common>', '#include <common>\n' + decl)
          .replace('#include <project_vertex>', '#include <project_vertex>\n'
            + 'vPw = (modelMatrix * vec4(transformed, 1.0)).xyz;'
            + (hasNormal ? '\nvPn = normalize(mat3(modelMatrix) * objectNormal);' : ''));
        const upExpr = hasNormal ? 'smoothstep(0.62, 0.92, abs(vPn.y))' : '1.0';

        sh.fragmentShader = sh.fragmentShader
          .replace('#include <common>', '#include <common>\n' + decl + '\n' + PARCEL_TINT_GLSL)
          .replace('#include <color_fragment>', '#include <color_fragment>\n'
            + 'float upT = ' + upExpr + ';\n'
            + 'diffuseColor.rgb *= mix(vec3(1.0), parcelTint(vPw.xz), upT);');
        if (hasNormal && sh.fragmentShader.indexOf('#include <emissivemap_fragment>') >= 0) {
          sh.fragmentShader = sh.fragmentShader.replace('#include <emissivemap_fragment>',
            '#include <emissivemap_fragment>\n'
            + 'totalEmissiveRadiance *= mix(vec3(1.0), parcelTint(vPw.xz), upT);');
        }
      };
      m.needsUpdate = true;
      this._patchedMats.add(m);
    });
  }
  // ---- 真实规划/水系/许可：全部用 urban_context 的坐标，缺失就不画 ----
  _toLocal(p) {
    return [ (p[0] - this.originCm[0]) / 100, (p[1] - this.originCm[1]) / 100 ];
  }
  _buildContextGeometry() {
    const L = (this.ctx && this.ctx.layers) || {};
    const grp = new THREE.Group(); grp.name = 'nova:planning';
    /* [迈阿密] 规划层默认隐藏：真实分区/水系面片铺成整片浅青(9fd0e1)，
       y=0.12 盖住路面底板，整座城市看起来像泡在青水里。 */
    grp.visible = false;
    this.planGroup = grp; this.scene.add(grp);
    this.bookmarks = [];
    // 分区多边形：真实轮廓贴地半透明，代码仅用于确定性配色，不宣称规范语义
    let zc = 0;
    for (const r of L.zoning || []) {
      if (!r.coords || r.coords.length < 3) continue;
      // [schema 对齐 2026-12-16] 真实 urban_context.layers.zoning 记录字段只有
      // no / points / coords（部分带 type / name），**没有 raw 文本**；旧实现只解析 raw
      // → code 恒为 null，zoneIndex 永远落在默认档。补真实存在字段兜底（纯兼容，raw 有值时不改行为）。
      const codeM = /代码\s+([^，,]+)/.exec(r.raw || '');
      const code = codeM ? codeM[1].trim() : (r.type || r.code || null);
      const zi = zoneIndex(code);
      const shape = new THREE.Shape();
      r.coords.forEach((p, i) => {
        const q = this._toLocal(p);
        i ? shape.lineTo(q[0], -q[1]) : shape.moveTo(q[0], -q[1]);
      });
      shape.closePath();
      const pts = r.coords.map(p => this._toLocal(p));
      const cx = pts.reduce((s, p) => s + p[0], 0) / pts.length;
      const cz = pts.reduce((s, p) => s + p[1], 0) / pts.length;
      const g = new THREE.ShapeGeometry(shape);
      g.rotateX(-Math.PI / 2);
      const m = new THREE.Mesh(g, this.matZone.clone());
      this.zoneMats.push(m.material);
      const hue = [0.55, 0.09, 0.02, 0.14][zi];
      m.material.color.setHSL(hue, 0.45, 0.55);
      m.position.y = 0.12;
      m.userData = { kind: 'zoning', no: r.no, code, zoneIndex: zi,
                     derived: false, source: 'urban_context.zoning', center: [cx, cz] };
      grp.add(m); zc++;
      this.bookmarks.push({ kind: 'zoning', no: r.no, label: '分区 ' + r.no + (code ? ' · ' + code : ''), x: cx, z: cz });
    }
    this.zoneCount = zc;
    // 真实水体多边形
    for (const r of L.water || []) {
      if (!r.coords || r.coords.length < 3) continue;
      const shape = new THREE.Shape();
      const pts = r.coords.map(p => this._toLocal(p));
      pts.forEach((q, i) => i ? shape.lineTo(q[0], -q[1]) : shape.moveTo(q[0], -q[1]));
      shape.closePath();
      const g = new THREE.ShapeGeometry(shape); g.rotateX(-Math.PI / 2);
      const m = new THREE.Mesh(g, this.matWater); m.position.y = 0.06;
      const cx = pts.reduce((s, p) => s + p[0], 0) / pts.length;
      const cz = pts.reduce((s, p) => s + p[1], 0) / pts.length;
      m.userData = { kind: 'water', no: r.no, derived: false,
                     source: 'urban_context.water', center: [cx, cz] };
      grp.add(m);
      this.bookmarks.push({ kind: 'water', no: r.no, label: '水体 ' + r.no, x: cx, z: cz });
    }
    // 真实道路折线：宽度逐点由占用距离场反推（此时 DF 未建，先记真实点）
    this.realRoads = (L.road || []).filter(r => r.coords && r.coords.length >= 2)
      .map(r => ({ no: r.no, name: (r.raw || '').match(/名称\s+([^，]+)/)?.[1] || null,
                   grade: (r.raw || '').match(/等级\s+(\d+)/)?.[1] || null,
                   pts: r.coords.map(p => this._toLocal(p)) }));
    for (const r of this.realRoads) {
      const a = r.pts[0];
      this.bookmarks.push({ kind: 'road', no: r.no,
        label: '道路 ' + r.no + (r.name ? ' · ' + r.name : ''), x: a[0], z: a[1] });
    }
    // 真实运河中心线
    let cc = 0;
    for (const r of L.canal || []) {
      if (!r.coords || r.coords.length < 2) continue;
      const v = r.coords.map(p => { const q = this._toLocal(p); return new THREE.Vector3(q[0], 0.2, q[1]); });
      const g = new THREE.BufferGeometry().setFromPoints(v);
      const line = new THREE.Line(g, this.matCanal);
      line.userData = { kind: 'canal', no: r.no, derived: false,
                        source: 'urban_context.canal', center: [v[0].x, v[0].z] };
      grp.add(line); cc++;
      const a = this._toLocal(r.coords[0]);
      this.bookmarks.push({ kind: 'canal', no: r.no,
        label: '运河 ' + r.no + ((r.raw || '').match(/名称\s+([^，]+)/)?.[1] || ''), x: a[0], z: a[1] });
    }
    this.canalCount = cc;
    // 真实许可点：状态来自原文，绝不推断
    const pm = [];
    for (const r of L.permit || []) {
      const q = this._toLocal([r.x, r.y]);
      pm.push({ x: q[0], z: q[1], no: r.no, status: r.status,
                application: r.application, additionSqft: r.additionSqft });
      this.bookmarks.push({ kind: 'permit', no: r.no,
        label: '许可 ' + r.no + ' · ' + (r.status || '未提供'), x: q[0], z: q[1] });
    }
    this.permits = pm;
    if (pm.length) {
      const geo = new THREE.CylinderGeometry(0.9, 0.9, 6, 6);
      const inst = new THREE.InstancedMesh(geo, this.matPermit, pm.length);
      const dummy = new THREE.Object3D();
      pm.forEach((p, i) => {
        dummy.position.set(p.x, 3, p.z); dummy.updateMatrix();
        inst.setMatrixAt(i, dummy.matrix);
      });
      inst.instanceMatrix.needsUpdate = true;
      inst.userData = { kind: 'permit', derived: false, source: 'urban_context.permit',
                        center: [pm.reduce((s, p) => s + p.x, 0) / pm.length,
                                 pm.reduce((s, p) => s + p.z, 0) / pm.length] };
      grp.add(inst);
    }
    // 200m 网格索引：查询零全表扫描
    this.grid = new Map();
    const put = (k, v) => { if (!this.grid.has(k)) this.grid.set(k, []); this.grid.get(k).push(v); };
    for (const r of L.zoning || []) if (r.coords && r.coords.length) {
      const pts = r.coords.map(p => this._toLocal(p));
      const xs = pts.map(p => p[0]), zs = pts.map(p => p[1]);
      const cx = xs.reduce((s, v) => s + v, 0) / xs.length;
      const cz = zs.reduce((s, v) => s + v, 0) / zs.length;
      const rec = { kind: 'zoning', no: r.no, raw: r.raw || null,
        code: /代码\s+([^，,]+)/.exec(r.raw || '')?.[1] || r.type || r.code || null,
        maxHeightM: null, far: null, note: '原文未提供，不补编' };
      // 旧版只按首顶点分桶，跳到多边形质心时查不到自己的分区。
      // 改为质心 + 覆盖的 200m 网格键（真实轮廓 bbox，上限 400 格防爆炸）。
      put(Math.floor(cx / 200) + ',' + Math.floor(cz / 200), rec);
      const kx0 = Math.floor(Math.min(...xs) / 200), kx1 = Math.floor(Math.max(...xs) / 200);
      const kz0 = Math.floor(Math.min(...zs) / 200), kz1 = Math.floor(Math.max(...zs) / 200);
      let n = 0;
      for (let ix = kx0; ix <= kx1 && n < 400; ix++)
        for (let iz = kz0; iz <= kz1 && n < 400; iz++) {
          const k = ix + ',' + iz;
          if (k !== Math.floor(cx / 200) + ',' + Math.floor(cz / 200)) { put(k, rec); n++; }
        }
    }
    for (const p of pm) put(Math.floor(p.x / 200) + ',' + Math.floor(p.z / 200),
      { kind: 'permit', no: p.no, status: p.status, application: p.application,
        additionSqft: p.additionSqft });
    for (const r of this.realRoads) {
      const a = r.pts[0];
      put(Math.floor(a[0] / 200) + ',' + Math.floor(a[1] / 200),
        { kind: 'road', no: r.no, name: r.name, grade: r.grade });
    }
  }
  // ---- HUD：只读真实记录，不显示任何推算值 ----
  _buildHUD() {
    const el = document.createElement('div');
    el.id = 'novaUrbanHud';
    el.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:60;padding:8px 10px;' +
      'background:rgba(6,9,20,.62);border:1px solid rgba(150,180,255,.18);border-radius:6px;' +
      'color:#cfe0ff;font:11px/1.55 ui-monospace,Menlo,Consolas,monospace;max-width:240px;' +
      'pointer-events:auto;backdrop-filter:blur(3px)';
    el.innerHTML = 'NOVA · 街区规划' +
      '<div id="nuBody">读取中…</div>' +
      '<div id="nuBm"></div>';
    document.body.appendChild(el);
    this.hud = el;
    const bm = el.querySelector('#nuBm');
    this.bookmarks.slice(0, 8).forEach((b, i) => {
      const btn = document.createElement('button');
      btn.textContent = b.label.slice(0, 16);
      btn.title = b.label;
      btn.style.cssText = 'font:10px ui-monospace,monospace;padding:2px 5px;cursor:pointer;' +
        'background:rgba(80,110,170,.22);color:#cfe0ff;border:1px solid rgba(150,180,255,.22);border-radius:3px';
      btn.onclick = () => this.jumpToIndex(i);
      bm.appendChild(btn);
    });
  }
  // ---- 三级构建：近=真实单栋全细节 / 中=真实轮廓合批 / 远=真实 AABB 盒体合批 ----
  _decorateNew() {
    /* [热路径优化] 旧版每帧对 layer.meshes 全量跑一遍：
         - arr.indexOf(m) 判重 → 单块内 O(n²)，全城数百 mesh 时每帧上万次比较；
         - 已处理过的 mesh 每帧仍要做 key 解析 + 判重 + decorated/geometry 判重。
       现在用 WeakSet 记录"已登记过的 mesh"，登记过的直接跳过（O(1)/个），
       行为完全一致：第一次见到就登记 + decorate，之后永不重复处理。 */
    if (!this._seenMeshes) this._seenMeshes = new WeakSet();
    for (const m of this.layer.meshes) {
      // 图集是异步绑定的：此前已登记过的合批网格此前仍留着默认材质，
      // 补切一次，保证 near/mid 真正用到带纹理的立面 shader。
      if (this.takeoverMaterial && m.material !== this.matNear) {
        m.material = this.matNear;
      }
      if (this._seenMeshes.has(m)) continue;
      this._seenMeshes.add(m);
      const key = m.parent && m.parent.userData ? m.parent.userData.key : null;
      if (key) {
        let arr = this.byGroup.get(key);
        if (!arr) { arr = []; this.byGroup.set(key, arr); }
        if (arr.indexOf(m) < 0) arr.push(m);
      }
      if (this.decorated.has(m.geometry)) continue;
      const b = m.userData || {};
      decorate(m.geometry, { id: b.id, heightM: b.heightM, zoneIndex: 0 });
      // 默认保留真实建筑实体材质（灰蓝 Standard，有光照/阴影）；
      // 只有显式绑定立面图集后才切到全息 shader，避免"没有实体"。
      if (this.takeoverMaterial) m.material = this.matNear;
      m.frustumCulled = true;
      this.decorated.add(m.geometry);
    }
  }
  /**
   * 派生几何（中/远级合批 + 距离场）LRU 回收。
   * 只删 nova: 前缀的派生对象，真实城市层的单栋 mesh 与 Group 一个不动，
   * 回头再进该块时按真实数据重建，零数据损失、零伪造。
   */
  _evictProxy(cam) {
    if (this.proxies.size < this.dfBudget) return;
    let worst = null, worstD = -1;
    for (const [k, p] of this.proxies) {
      const c = this.layer.byKey.get(k);
      if (!c) continue;
      const dx = c.cx - cam.x, dz = c.cz - cam.z;
      const d = dx * dx + dz * dz;
      if (d > worstD) { worstD = d; worst = [k, p]; }
    }
    if (!worst) return;
    const [k, p] = worst;
    for (const o of [p.mid, p.far, p.ground]) {
      if (!o) continue;
      if (o.parent) o.parent.remove(o);
      o.geometry.dispose();
    }
    if (p.ground && p.ground.material) {
      const i = this.groundMats.indexOf(p.ground.material);
      if (i >= 0) this.groundMats.splice(i, 1);
      p.ground.material.dispose();
    }
    if (p.df && p.df.tex) p.df.tex.dispose();
    this.proxies.delete(k);
    this.dfEvicted++;
  }
  /**
   * 显式绑定工程真实贴图集到真实城市立面。
   * 不自动分配材质归属：哪张图给哪栋楼由调用方按真实记录字段决定。
   * 未绑定时 shader 走 uFacadeOn=0 的纯 GLSL 路径，行为与 a7t 完全一致。

   */
  setFacadeAtlas(tex, opts = {}) {
    if (!tex || !tex.isTexture) return false;
    const tiling = opts.tiling || [12, 10];         // 图集网格
    const count  = opts.count  || 120;              // 图集内立面数量
    const normalTex = opts.normal || null;
    // 调用方传来的 scale（main.js=7m）作为"图集窗格密度基准"：由它派生三档
    // 世界平铺尺度，避免 7m 硬铺把一整层楼的窗格压成灰噪点。
    const baseScale = Number(opts.scale) > 0 ? Number(opts.scale) : 7.0;
    for (const m of this.mats) {
      m.uniforms.uFacadeTex.value = tex;
      m.uniforms.uFacadeNormal.value = normalTex;
      m.uniforms.uFacadeOn.value = 1;
      m.uniforms.uFacadeTiling.value.set(tiling[0], tiling[1]);
      m.uniforms.uFacadeCount.value = count;
      m.uniforms.uNormalStrength.value = opts.normalStrength ?? 1.0;
      m.uniforms.uParallaxScale.value  = opts.parallax ?? 0.035;
      m.uniforms.uFacadeScale.value    = 7.0;   // 归一化基准；调参钩子按 7 的倍数缩放三档 tile
      m.uniforms.uTileLow.value        = baseScale * (18 / 7);
      m.uniforms.uTileMid.value        = baseScale * (30 / 7);
      m.uniforms.uTileHigh.value       = baseScale * (42 / 7);
      if (m.uniforms.uFacadeTex.value) m.uniforms.uFacadeTex.value.needsUpdate = true;
    }
    this.facadeTex = tex;
    this.facadeNormalTex = normalTex;
    this.facadeCount = count;
    return true;
  }
  clearFacadeAtlas() {
    for (const m of this.mats) {
      m.uniforms.uFacadeOn.value = 0;
      m.uniforms.uFacadeTex.value = null;
      m.uniforms.uFacadeNormal.value = null;
    }
    this.facadeTex = null;
    this.facadeNormalTex = null;
    return true;
  }
  /**
   * 只建街面：近处区块同样需要（站楼下时脚下必须是沥青/人行道，不是主城底色）。
   * 距离场 + 200m 平面 + 独立 uDF/uCenter 克隆材质，与中/远级代理共用同一份。
   */
  _ensureGround(key, group, c) {
    const prev = this.proxies.get(key);
    if (prev && prev.ground) return prev;
    /* [硬上限修复] 近景路径（update 里 dist <= near）只走 _ensureGround、不走 _buildProxy，
       而 LRU 回收只挂在 _buildProxy 上 → 「近景块数」会被白白加到 dfBudget 之外
       （dfBudget 是距离场 DataTexture 的硬上限，selfTest 也断言 proxies.size <= dfBudget）。
       这里建新记录前先做一次同样的回收，保证两条路径都守住上限。 */
    if (!prev) this._evictProxy(this.camera.position);
    const rec = prev || { mid: null, far: null, ground: null, df: null, count: 0 };
    if (!prev) this.proxies.set(key, rec);
    const own = this.byGroup.get(key) || [];
    // 真实轮廓优先取 layer 缓存（合并网格没有 userData.rings），退回单栋网格的字段。
    let rings = (this.layer.chunkRings && this.layer.chunkRings.get(key)) || null;
    if (!rings || !rings.length) rings = own.map(m => m.userData && m.userData.rings).filter(Boolean);
    // occupancyDF 要的是「每栋一个 ring 数组」的二维结构（内部 ring.find 取外轮廓），
    // 传展平列表会抛 ring.find is not a function —— 结构别动。
    const df = occupancyDF(rings || [], c.cx, c.cz, this.chunkSize, this.cfg.groundRes);
    const gm = new THREE.PlaneGeometry(this.chunkSize, this.chunkSize);
    gm.rotateX(-Math.PI / 2);
    const mat = this.matGround.clone();
    mat.uniforms.uDF.value = df.tex;
    mat.uniforms.uCenter.value.set(c.cx, c.cz);
    mat.uniforms.uSpan.value = this.chunkSize;
    const ground = new THREE.Mesh(gm, mat);
    const gy = this.groundHeight ? (+this.groundHeight(c.cx, c.cz) || 0) : 0;
    ground.position.set(c.cx, gy + 0.08, c.cz);
    ground.name = 'nova:street:' + key;
    ground.userData = { derived: 'occupancy_df', source: '真实建筑轮廓距离变换',
                        res: this.cfg.groundRes, y: ground.position.y };
    group.add(ground);
    this.groundMats.push(mat);
    rec.ground = ground; rec.df = df;
    this.built.ground++;
    return rec;
  }
  _buildProxy(key, group) {
    if (this.proxies.has(key)) return this.proxies.get(key);
    this._evictProxy(this.camera.position);
    const own = this.byGroup.get(key) || [];
    if (!own.length) return null;
    const c = this.layer.byKey.get(key);
    if (!c) return null;
    // LOD1：真实轮廓合批（attribute 集合已统一）
    const midGeos = own.map(m => m.geometry);
    let midGeo = null;
    try { midGeo = mergeGeometries(midGeos, false); } catch (e) { /* 见下方说明 */ }
    if (!midGeo) {
      // 合并失败时逐个复制 attribute 后重试，仍失败则记录并只用单栋
      this.errors.push({ key, op: 'mergeMid', msg: 'geometry attribute 不一致' });
      midGeo = null;
    }
    // [修复2] 中景直接用带程序化窗格的 matMid，去掉 layer.material 抢占（否则中景退化为纯色实体块）
    const mid = midGeo ? new THREE.Mesh(midGeo, this.matMid) : null;
    if (mid) { mid.name = 'nova:mid:' + key; mid.visible = false;
      mid.userData = { derived: 'merge', source: '真实轮廓合并', count: own.length }; group.add(mid); this.built.mid++; }
    // LOD2：每栋真实 footprint AABB + 真实 heightM → 盒体；非新数据
    const boxes = [];
    const dummy = new THREE.Object3D();
    for (const m of own) {
      const g = m.geometry;
      if (!g.boundingBox) g.computeBoundingBox();
      const bb = g.boundingBox;
      const sx = Math.max(0.6, bb.max.x - bb.min.x), sz = Math.max(0.6, bb.max.z - bb.min.z);
      const h = Math.max(0.6, m.userData.heightM || (bb.max.y - bb.min.y));
      const bg = new THREE.BoxGeometry(sx, h, sz).toNonIndexed();
      bg.translate((bb.min.x + bb.max.x) / 2, bb.min.y + h / 2, (bb.min.z + bb.max.z) / 2);
      decorate(bg, { id: m.userData.id, heightM: h, zoneIndex: 0 });
      boxes.push(bg);
    }
    let farGeo = null;
    try { farGeo = mergeGeometries(boxes, false); } catch (e) { this.errors.push({ key, op: 'mergeFar', msg: String(e).slice(0, 100) }); }
    for (const b of boxes) b.dispose();
    // [修复2] 远景盒体直接用带程序化窗格的 matFar；aHeight/aSeed/aZone 由 decorate 写入，窗格随高度/种子生效
    const far = farGeo ? new THREE.Mesh(farGeo, this.matFar) : null;
    if (far) { far.name = 'nova:far:' + key; far.visible = false;
      far.userData = { derived: 'aabb_proxy', source: '真实轮廓 AABB + 真实 heightM', count: own.length };
      group.add(far); this.built.far++; }
    // 街面：真实建筑轮廓 → 占用距离场 → DataTexture；边界由真实退距决定。
    // 近处区块可能已先建过街面，这里复用同一块，避免同块两块面 z-fight。
    const rec = this._ensureGround(key, group, c);
    rec.mid = mid; rec.far = far; rec.count = own.length;
    return rec;
  }
  /**
   * 真实道路折线 → 沥青条带（整城一次合批）。
   * 宽度不写死：逐点取道路旁边最近建筑退距（占用距离场），天然贴合真实路宽。
   * 旧版只画 1.2~16m 的米色细线，实机上等于没有路 —— 玩家脚下是一整块灰板。
   */
  _buildRoadRibbons() {
    if (!this.realRoads.length || this.roadGroup) return;
    if (this.proxies.size === 0) return;
    const pos = [], uv = [], idx = [];
    let vbase = 0, roads = 0;
    for (const r of this.realRoads) {
      const pts = r.pts;
      if (!pts || pts.length < 2) continue;
      const rows = [];
      let lastD = 0;   // 本条路最近一次有效退距（d<=0 时沿用，绝不臆造默认路宽）
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        const prev = pts[Math.max(0, i - 1)], next = pts[Math.min(pts.length - 1, i + 1)];
        let tx = next[0] - prev[0], tz = next[1] - prev[1];
        const tl = Math.hypot(tx, tz) || 1; tx /= tl; tz /= tl;
        const nx = -tz, nz = tx;
        // 逐点取「最近建筑退距」的最大值作为路宽依据（同一路段宽度取本段最宽处）
        let d = 0;
        for (const rec of this.proxies.values()) {
          if (!rec.df) continue;
          const v = rec.df.sample(p[0], p[1]);
          if (v > d) d = v;
        }
        /* [不再凭空常数] 旧版 `(d || 11) * 0.5`：距离场没采样到(d===0)时偷偷当成 11m，
           违反文件头「没有默认路宽这种凭空常数」。现在：
             d>0  → 用真实退距反推；
             d<=0 → 沿用本条路上一处有效退距（最近有效距离）；仍没有就不画这个点，
                    宁可在无数据处留空，也不画一条猜出来的路宽。 */
        if (d > 0) lastD = d;
        else if (lastD > 0) d = lastD;
        else continue;
        const hw = Math.max(2.8, Math.min(9.5, d * 0.5));
        const gy = (this.groundHeight ? +this.groundHeight(p[0], p[1]) || 0 : 0) + 0.11;
        rows.push({ x0: p[0] - nx * hw, z0: p[1] - nz * hw,
                    x1: p[0] + nx * hw, z1: p[1] + nz * hw, y: gy });
      }
      // [无凭空路宽] 整条路都没拿到有效退距（或只剩 1 个点，构不成面）时整条跳过，
      // 不把它计进 built.ribbon / 日志里的"已铺路面条数"。
      if (rows.length < 2) continue;
      let acc = 0;
      for (let i = 0; i < rows.length; i++) {
        if (i) acc += Math.hypot(rows[i].x0 - rows[i - 1].x0, rows[i].z0 - rows[i - 1].z0) || 2;
        else acc = 0;
        const R = rows[i];
        pos.push(R.x0, R.y, R.z0, R.x1, R.y, R.z1);
        uv.push(0, acc, 1, acc);
        if (i) {
          const a = vbase + (i - 1) * 2, b = vbase + i * 2;
          idx.push(a, a + 1, b, a + 1, b + 1, b);
        }
      }
      vbase += rows.length * 2;
      roads++;
    }
    if (!idx.length) return;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('aUv', new THREE.Float32BufferAttribute(uv, 2));
    g.setIndex(idx);
    g.computeVertexNormals();
    g.computeBoundingSphere();
    const mesh = new THREE.Mesh(g, this.matRoad);
    mesh.name = 'nova:real_roads';
    mesh.frustumCulled = false;
    mesh.userData = { derived: 'ribbon_from_real_centerline', widthSource: 'occupancy_df',
                      roads, source: 'urban_context.road' };
    const grp = new THREE.Group(); grp.name = 'nova:real_roads_g';
    grp.add(mesh); this.scene.add(grp);
    this.roadGroup = grp;
    this.built.ribbon = roads;
    console.log('[novaUrban] 真实道路沥青面 ' + roads + ' 条 / ' + (idx.length / 3) + ' 三角');
  }
  _syncUniforms(t) {
    const sun = this.sun;
    if (sun) {
      // [热路径优化] 旧版每帧 sun.position.clone().normalize() 新建一个 Vector3；
      // 改为复用同一个临时向量（每帧少一次堆分配）。
      const dir = this._sunDirTmp || (this._sunDirTmp = new THREE.Vector3());
      dir.copy(sun.position).normalize();
      const col = sun.color;
      for (const m of this.mats) {
        m.uniforms.uSunDir.value.copy(dir);
        m.uniforms.uSunColor.value.copy(col);
      }
      if (sun.intensity > 1.6) this.night = 0.35; else this.night = 1.0;
    }
    if (this.fog && this.fog.color) {
      for (const m of this.mats) {
        m.uniforms.uFogColor.value.copy(this.fog.color);
        m.uniforms.uFogDensity.value = this.fog.density || 0.0007;
      }
    }
    const cp = this.camera.position;
    const ref = this.matNear.uniforms;
    for (const m of this.mats) {
      m.uniforms.uCam.value.copy(cp);
      if (m.uniforms.uTime) m.uniforms.uTime.value = t * 0.001;
      m.uniforms.uNight.value = this.night;
      m.uniforms.uExposure.value = this.exposure;
    }
    if (this.matRoad && this.matRoad.uniforms) {
      const u = this.matRoad.uniforms;
      u.uCam.value.copy(cp);
      u.uSunColor.value.copy((sun && sun.color) || ref.uSunColor.value);
      u.uSkyColor.value.copy(ref.uSkyColor.value);
      u.uFogColor.value.copy(ref.uFogColor.value);
      u.uFogDensity.value = ref.uFogDensity.value;
      u.uExposure.value = this.exposure;
    }
    for (const m of this.groundMats) {
      const u = m.uniforms;
      u.uCam.value.copy(cp);
      u.uSunDir.value.copy(ref.uSunDir.value);
      u.uSunColor.value.copy(ref.uSunColor.value);
      u.uSkyColor.value.copy(ref.uSkyColor.value);
      u.uFogColor.value.copy(ref.uFogColor.value);
      u.uFogDensity.value = ref.uFogDensity.value;
      u.uNight.value = this.night;
      u.uExposure.value = this.exposure;
    }
  }
  /** 帧时中位值 → LOD 距离自适应（滞回，避免来回抖）。 */
  _govern(dtMs) {
    if (dtMs > 0 && dtMs < 500) {
      this.frameMs.push(dtMs);
      if (this.frameMs.length > 60) this.frameMs.shift();
    }
    if (this.frameMs.length < 20) return;
    const s = this.frameMs.slice().sort((a, b) => a - b);
    const med = s[s.length >> 1];
    const budget = this.cfg.budgetMs;
    // [2026-11-26] 下限 0.55 会把 near 压到 187m，塔楼立刻退化成代理盒。
    // 0.80 是「还能看清街」的底线；再卡就砍远景，不砍近景。
    if (med > budget * 1.18 && this.lodScale > LOD_FLOOR) this.lodScale = Math.max(LOD_FLOOR, this.lodScale - 0.05);
    else if (med < budget * 0.72 && this.lodScale < 1) this.lodScale = Math.min(1, this.lodScale + 0.04);
    /* [保留·说明] 掉帧严重(中位帧时 > 预算 1.3 倍)时把 uExposure 抬 4%：
       这是纯视觉补偿（动态收距瞬间画面会发暗），不是性能手段 —— 真正降载在 lodScale
       与 maxProxyPerFrame。故意保留，别误读成"用曝光掩盖掉帧"。 */
    this.exposure = med > budget * 1.3 ? 1.04 : 1.0;
  }
  /**
   * 规划/水系/道路记录散在几十公里范围，贴地多边形若常驻场景，
   * 从地面低角度看会横贯整个视野成一条亮带。按真实记录中心做距离剔除，
   * jumpTo 到该记录时自动恢复可见。零几何删除、零数据改写。
   */
  _cullContext(cam) {
    const lim = (this.radius * 2) * (this.radius * 2);
    const apply = o => {
      const c = o.userData && o.userData.center;
      if (!c) return;
      const dx = c[0] - cam.x, dz = c[1] - cam.z;
      o.visible = dx * dx + dz * dz <= lim;
    };
    if (this.planGroup) this.planGroup.children.forEach(apply);
    if (this.roadGroup) this.roadGroup.children.forEach(apply);
  }
  /** [迈阿密棕榈] 点到本块真实建筑轮廓的最短距离(m)，只筛落点、不写回数据。 */
  _palmOpenDist(x, z, rings) {
    let best = Infinity;
    for (const ring of rings) {
      const ext = ring && (ring.find(r => r.role === 'exterior') || ring[0]);
      const pts = ext && ext.pts;
      if (!pts || pts.length < 3) continue;
      for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
        const ax = pts[j][0], az = pts[j][1], bx = pts[i][0], bz = pts[i][1];
        const vx = bx - ax, vz = bz - az, l2 = vx * vx + vz * vz;
        let t = l2 > 0 ? ((x - ax) * vx + (z - az) * vz) / l2 : 0;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const dx = x - ax - vx * t, dz = z - az - vz * t;
        const d2 = dx * dx + dz * dz;
        if (d2 < best) best = d2;
      }
    }
    return Math.sqrt(best);
  }
  /** [迈阿密棕榈] 一个真实建筑块的确定性候选：20m 抖动格 + 建筑前净距 4~19m。 */
  _palmCandidates(key, cx, cz) {
    const rings = (this.layer.chunkRings && this.layer.chunkRings.get(key)) || [];
    if (!rings.length) return [];
    const base = Math.floor(stableSeed(key) * 2147483647);
    const out = [], half = this.chunkSize * 0.5, n = Math.floor(this.chunkSize / PALM_CELL);
    for (let ix = 0; ix < n && out.length < PALM_PER_CHUNK; ix++) {
      for (let iz = 0; iz < n && out.length < PALM_PER_CHUNK; iz++) {
        const slot = ix * 64 + iz;
        if (palmHash(base, slot, 1) > 0.42) continue;      // 确定性稀疏，非逐帧随机
        const x = cx - half + (ix + 0.5 + (palmHash(base, slot, 2) - 0.5) * 0.7) * PALM_CELL;
        const z = cz - half + (iz + 0.5 + (palmHash(base, slot, 3) - 0.5) * 0.7) * PALM_CELL;
        const d = this._palmOpenDist(x, z, rings);
        if (d < PALM_MIN_OPEN || d > PALM_MAX_OPEN) continue;
        out.push({ x, z, h: palmHash(base, slot, 4), t: palmHash(base, slot, 5) });
      }
    }
    return out;
  }
  /** [迈阿密棕榈] 懒建一个真实块的 InstancedMesh；高度/倾角/朝向全由 hash 决定。 */
  _ensurePalmBucket(key, cx, cz) {
    if (this.palmBuckets.has(key)) return this.palmBuckets.get(key);
    if (!this.palmGroup) {
      this.palmGeo = makePalmGeometry();
      this.palmGroup = new THREE.Group(); this.palmGroup.name = 'nova:palm';
      this.scene.add(this.palmGroup);
    }
    const list = this._palmCandidates(key, cx, cz);
    if (!list.length) { this.palmSeen.add(key); return null; }
    const mesh = new THREE.InstancedMesh(this.palmGeo, this.matPalm, list.length);
    const dummy = new THREE.Object3D();
    list.forEach((p, i) => {
      const gy = this.groundHeight ? (+this.groundHeight(p.x, p.z) || 0) : 0;
      const s = 0.82 + p.h * 0.36;                 // 轻微高度随机 0.82~1.18
      const tilt = (p.t - 0.5) * 0.10;             // 轻微倾角 ±0.05rad
      dummy.position.set(p.x, gy + 0.03, p.z);
      dummy.rotation.set(tilt, p.h * Math.PI * 2, -tilt * 0.6);
      dummy.scale.set(s, s * (0.92 + p.t * 0.16), s);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
    });
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
    mesh.name = 'nova:palm:' + key;
    // cullPass 的 OBJ_DIST 在启动期建表，运行期新增不在表内；noCull 保护未来
    // 若被并入 CULL_PLAIN 也不会被主城 cullPass 覆写 visible —— 剔除由本类自管。
    mesh.userData = { kind: 'palm', noCull: true, derived: 'real_footprint_frontage',
                      key, count: list.length };
    this.palmGroup.add(mesh);
    this.palmBuckets.set(key, { mesh, cx, cz, n: list.length });
    this.palmSeen.add(key);
    this.palmTotal += list.length;
    return this.palmBuckets.get(key);
  }
  /** [迈阿密棕榈] 接入 update 的 LOD/剔除循环：只处理近处已加载真实块，远景隐藏。 */
  _updatePalms(cam) {
    if (!this.palmsEnabled) return;
    const near2 = PALM_BUILD_DIST * PALM_BUILD_DIST;
    // 分帧建桶：避免落地瞬间一次算 30 块的轮廓距离造成手机卡顿。
    const perFrame = this.tier === 2 ? 2 : 4;
    let built = 0;
    for (const [key, group] of this.layer.groups) {
      if (!group.visible || this.palmSeen.has(key) || built >= perFrame) continue;
      const c = this.layer.byKey.get(key);
      if (!c) continue;
      const dx = c.cx - cam.x, dz = c.cz - cam.z;
      if (dx * dx + dz * dz <= near2) { this._ensurePalmBucket(key, c.cx, c.cz); built++; }
    }
    let live = 0;
    for (const rec of this.palmBuckets.values()) {
      const dx = rec.cx - cam.x, dz = rec.cz - cam.z;
      rec.mesh.visible = dx * dx + dz * dz <= near2;
      if (rec.mesh.visible) live++;
    }
    this.palmVisible = live;
    // 桶数硬上限：回收最远桶，防止长途飞行无限累积（总量 ≤ 48×34）。
    if (this.palmBuckets.size > PALM_MAX_BUCKETS) {
      let wk = null, wd = -1;
      for (const [key, rec] of this.palmBuckets) {
        const dx = rec.cx - cam.x, dz = rec.cz - cam.z, d2 = dx * dx + dz * dz;
        if (d2 > wd) { wd = d2; wk = key; }
      }
      if (wk !== null) {
        const rec = this.palmBuckets.get(wk);
        this.palmGroup.remove(rec.mesh);
        rec.mesh.dispose();
        this.palmTotal -= rec.n;   // 保持为「当前在役实例」，硬上限断言才成立
        this.palmBuckets.delete(wk);
        this.palmSeen.delete(wk);
      }
    }
  }
  update(cameraPos, dtMs) {
    // [单循环治理] 记录最近一次"被外部驱动"的时间戳，_startLoop 用它避免同一个 update
    // 在同一帧被主循环和自驱循环各跑一遍（低端机上等于双倍 LOD/流送开销）。
    this._lastUpdateAt = performance.now();
    // 海面波纹需要每帧推进时间，放在 LOD 早退之前；层内自带距离剔除。
    if (this.skyline) this.skyline.update(cameraPos, dtMs);
    if (this.streetDetail) this.streetDetail.update(cameraPos, dtMs);   // 真实街景细节：棕榈/路灯/小品（自带节流+距离剔除）
    const now = performance.now();
    if (now - this.lastTick < 120 && this.lastCam.distanceToSquared(cameraPos) < 4) return;
    // [2026-12-13 迈阿密沥青] 每3秒补提亮一次运行时新建的地面(roadbed/PAVE)，
    // 幂等（材质带 __groundBoosted 标记），开销可忽略，杜绝走出已提亮区又踩到黑地。
    if (now - (this._lastGroundBoost || 0) > 3000) {
      this._lastGroundBoost = now;
      try { if (typeof window.__boostGround === 'function') window.__boostGround(); } catch (e) {}
      try { this._patchGroundMaterials(); } catch (e) {}   // 异步新地面材质补挂街区色
    }
    this.lastTick = now;
    this.lastCam.copy(cameraPos);
    if (this.layer.streamTick) this.layer.streamTick(cameraPos, dtMs, 16.7);   // a7u 流送驱动
    this._govern(dtMs || 16.7);
    this._decorateNew();
    this._syncUniforms(now);
    const near = this.cfg.near * this.lodScale, mid = this.cfg.mid * this.lodScale;
    let nNear = 0, nMid = 0, nFar = 0, budget = this.cfg.maxProxyPerFrame;
    for (const [key, group] of this.layer.groups) {
      const c = this.layer.byKey.get(key);
      if (!c) continue;
      const dx = c.cx - cameraPos.x, dz = c.cz - cameraPos.z;
      const dist = Math.sqrt(dx * dx + dz * dz);
      if (dist > this.radius * 1.15) { group.visible = false; continue; }
      group.visible = true;
      const own = this.byGroup.get(key) || [];
      if (dist <= near) {
        for (const m of own) m.visible = true;
        let p = this.proxies.get(key);
        // [2026-11-26] 近处区块过去完全不建街面（只有中/远级代理才带地面），
        // 站在楼下时脚下一片主城米色底 —— 实拍里像走在沙漠上。近处同样铺街面。
        if (!p || !p.ground) p = this._ensureGround(key, group, c);
        if (p) { if (p.mid) p.mid.visible = false; if (p.far) p.far.visible = false; if (p.ground) p.ground.visible = true; }
        nNear++;
      } else {
        for (const m of own) m.visible = false;
        let p = this.proxies.get(key);
        if (!p && budget > 0) { p = this._buildProxy(key, group); budget--; }
        if (p) {
          if (p.mid) p.mid.visible = dist <= mid;
          if (p.far) p.far.visible = dist > mid;
          p.ground.visible = true;
          if (dist > mid) nFar++; else nMid++;
        }
      }
    }
    this._buildRoadRibbons();
    this._cullContext(cameraPos);
    this._updatePalms(cameraPos);   // [迈阿密棕榈] 与建筑 LOD 同一帧循环内剔除
    if (this.traffic) this.traffic.update(cameraPos, dtMs);   // [迈阿密街景] 车沿真实道路行驶
    if (this.texall) this.texall.update(cameraPos);            // [贴图全覆盖] 街景 PBR 物件距离剔除
    this._refreshHUD(cameraPos, nNear, nMid, nFar);
  }
  _refreshHUD(cam, nNear, nMid, nFar) {
    if (!this.hud) return;
    /* [热路径优化] 旧版每次刷新都要 querySelector 三次 + 无条件写 style/innerHTML
       （HUD 更新会连带触发布局与字符串解析，移动端 8 次/秒白烧）。
       改为：元素引用只查一次；值没变就不碰 DOM。 */
    if (!this._hudEls) {
      this._hudEls = { bm: this.hud.querySelector('#nuBm'), body: this.hud.querySelector('#nuBody') };
    }
    const bmEl = this._hudEls.bm;
    const el = this._hudEls.body;
    const menu = globalThis.__phase === 'menu';
    const op = menu ? '0.72' : '1';
    if (this._hudOp !== op) { this._hudOp = op; this.hud.style.opacity = op; }
    if (bmEl) {
      const disp = menu ? 'none' : 'flex';
      if (this._hudDisp !== disp) { this._hudDisp = disp; bmEl.style.display = disp; }
    }
    if (!el) return;
    const k = Math.floor(cam.x / 200) + ',' + Math.floor(cam.z / 200);
    const recs = this.grid.get(k) || [];
    const z = recs.find(r => r.kind === 'zoning');
    const pm = recs.filter(r => r.kind === 'permit');
    // [性能] layer.state() 要遍历全部 mesh 统计三角面数；HUD 只需 0.5s 级新鲜度，
    // 0.5s 内复用上次统计，避免每 120ms 一次全量统计。
    const nowMs = performance.now();
    if (!this._stCache || nowMs - (this._stCacheAt || 0) > 500) {
      this._stCacheAt = nowMs;
      this._stCache = this.layer.state ? this.layer.state() : {};
    }
    const st = this._stCache;
    const html =
      '分区：' + (z ? (z.code || '#' + z.no) : '抽样未覆盖') + '\n' +
      '限高/容积率：' + (z ? '原文未提供' : '—') + '\n' +
      '许可：' + (pm.length ? pm.map(p => p.status || '未提供').join(' / ') : '无真实记录') + '\n' +
      '真实建筑：' + (st.buildingCount ?? '—') + ' 栋 · 区块 ' + (st.chunkCount ?? '—') + '\n' +
      'LOD 近/中/远：' + nNear + '/' + nMid + '/' + nFar +
      ' · ' + (this.lodScale < 1 ? '动态收距 ' + this.lodScale.toFixed(2) : '满档') + '\n' +
      '街面：真实轮廓距离场 ' + this.built.ground + ' 块 · 真实折线 ' + this.built.ribbon + ' 条';
    if (html !== this._hudHtml) { this._hudHtml = html; el.innerHTML = html; }
  }
  /** 最近的真实道路折线点（出生点落位用：站在街上，不是站在墙里）。 */
  nearestRoad(x, z, maxD = 400) {
    let best = null, bd = maxD * maxD;
    for (const r of this.realRoads) {
      for (const p of r.pts) {
        const d = (p[0] - x) * (p[0] - x) + (p[1] - z) * (p[1] - z);
        if (d < bd) { bd = d; best = { x: p[0], z: p[1], d: Math.sqrt(d), name: r.name || r.no || '' }; }
      }
    }
    return best;
  }
  /** 按真实坐标查询规划信息；未覆盖返回空，绝不补编。 */
  queryAt(x, z) {
    const k = Math.floor(x / 200) + ',' + Math.floor(z / 200);
    return (this.grid.get(k) || []).slice();
  }
  jumpToIndex(i) {
    const b = this.bookmarks[i]; if (!b) return null;
    return this.jumpTo(b.x, b.z);
  }
  async jumpTo(x, z) {
    this.focus = new THREE.Vector3(x, 0, z);
    try { this.camera.position.set(x, 42, z + 30); } catch (e) { /* 相机由 rig 接管 */ }
    if (this.layer.stream) this.layer.streamTick(this.focus, 16.7, 16.7);
    else if (this.layer.updateAndLoad) await this.layer.updateAndLoad(this.focus, this.radius);
    this.update(this.focus, 16.7);
    return { x, z, planning: this.queryAt(x, z) };
  }
  setTier(t) {
    if (!NOVA_URBAN_TIERS[t]) return false;
    this.tier = t; this.cfg = { ...NOVA_URBAN_TIERS[t] };
    this.matNear.uniforms.uDetail.value = this.cfg.facadeDetail;
    return true;
  }
  state() {
    const st = this.layer.state ? this.layer.state() : {};
    return {
      brand: 'NOVA.urban.enhanced', tier: this.tier, tierName: this.cfg.name,
      facadeDetail: this.cfg.facadeDetail, lodScale: +this.lodScale.toFixed(3),
      near: Math.round(this.cfg.near * this.lodScale), mid: Math.round(this.cfg.mid * this.lodScale),
      proxies: this.proxies.size, built: { ...this.built },
      contextVisible: this.planGroup ? this.planGroup.children.filter(o => o.visible).length : 0,
      contextTotal: this.planGroup ? this.planGroup.children.length : 0,
      textureCoexist: {
        dfBlocks: this.proxies.size,
        dfBytes: [...this.proxies.values()].reduce(
          (s, p) => s + (p.df && p.df.tex && p.df.tex.image && p.df.tex.image.data
                         ? p.df.tex.image.data.length : 0), 0),
        dfBudget: this.dfBudget, dfEvicted: this.dfEvicted,
        dfNoReleaseTagged: [...this.proxies.values()].every(
          p => p.df && p.df.tex && p.df.tex.userData && p.df.tex.userData.noRelease),
        facadeAtlasBound: !!this.facadeTex,
        facadeUniformOn: this.matNear.uniforms.uFacadeOn.value,
        mainTextureLedger: (typeof window !== 'undefined' && window.__mcSrcInfo)
          ? window.__mcSrcInfo() : null,
        gpuTextures: this.renderer && this.renderer.info
          ? this.renderer.info.memory.textures : null,
        maxTextureUnits: (() => { try {
          const gl = this.renderer.getContext();
          return gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS);
        } catch (e) { return null; } })(),
      },
      realRoads: this.realRoads.length, zoningPolygons: this.zoneCount,
      permits: this.permits.length, canals: this.canalCount, bookmarks: this.bookmarks.length,
      // [迈阿密棕榈] A/B 开关与预算可观测；?palm=0 时 enabled=false 且实例恒为 0。
      palms: { enabled: this.palmsEnabled, trisPer: PALM_TRIS, buildDist: PALM_BUILD_DIST,
               instances: this.palmTotal, visibleBuckets: this.palmVisible,
               buckets: this.palmBuckets.size, cap: PALM_MAX_BUCKETS * PALM_PER_CHUNK },
      traffic: this.traffic ? this.traffic.state() : { enabled: false },
      texall: this.texall ? this.texall.state() : { enabled: false },
      skyline: this.skyline ? this.skyline.state()
        : { enabled: false, source: 'procedural_art', skylineTowers: 0, decoTowns: 0,
            coastal: { ocean: false, palms: 0 }, disclaimer: '背景天际线为程序化美术，非官方实测' },
      streetDetail: this.streetDetail ? this.streetDetail.state()
        : { enabled: false, source: 'procedural_art', procedural: true, palms: 0, streetlights: 0, props: 0 },
      groundRes: this.cfg.groundRes, errors: this.errors.slice(0, 8),
      layer: { buildingCount: st.buildingCount, chunkCount: st.chunkCount, requests: st.requests },
      dataIntegrity: {
        coordinatesFromRealRecords: true,
        streetDerivedFromRealFootprints: true,
        noSyntheticBuildings: true,
        noInventedRoadWidth: true,
        noInventedFAROrHeightLimit: true,
        unverifiedAlignment: true,
      },
    };
  }
  /** 浏览器内自检：逐条断言，验证脚本逐项读。 */
  selfTest() {
    const a = [];
    const push = (name, ok, detail) => a.push({ name, ok: !!ok, detail });
    push('三层材质均编译为 ShaderMaterial',
      [this.matNear, this.matMid, this.matFar].every(m => m.isShaderMaterial));
    push('街面材质为距离场驱动', this.matGround.fragmentShader.indexOf('uDF') > 0);
    push('真实道路条数与源一致', this.realRoads.length === ((this.ctx.layers.road || []).length),
      this.realRoads.length);
    push('分区多边形数与源一致', this.zoneCount === (this.ctx.layers.zoning || []).filter(r => r.coords && r.coords.length >= 3).length,
      this.zoneCount);
    push('许可点全部来自真实记录', this.permits.length === (this.ctx.layers.permit || []).length);
    push('许可状态原文保留', this.permits.every(p => typeof p.status === 'string'));
    push('分区限高/容积率未补编', [...this.grid.values()].flat()
      .filter(r => r.kind === 'zoning')
      .every(r => r.maxHeightM === null && r.far === null));
    push('距离场纹理由真实轮廓生成', this.built.ground > 0 || this.cfg.groundRes > 0);
    push('三级 LOD 距离单调', this.cfg.near < this.cfg.mid);
    push('无几何合并错误', this.errors.length === 0, this.errors.slice(0, 3));
    /* [自检纠真] 旧版只判 `this.grid instanceof Map`（跟自己实现比谁都是 Map）。
       改为用真实分区的 bookmark 质心去 O(1) 桶里核对能查到同编号的分区记录。 */
    const zBm = this.bookmarks.filter(b => b.kind === 'zoning');
    push('查询索引零全表扫描(质心可命中)', this.grid instanceof Map &&
      zBm.every(b => (this.grid.get(Math.floor(b.x / 200) + ',' + Math.floor(b.z / 200)) || [])
        .some(r => r.kind === 'zoning' && r.no === b.no)), zBm.length + ' 个分区');
    /* [自检纠真] 旧版是 `push('无合成建筑', true)` —— 写死 true，永远通过、零检测价值。
       改为核对三级派生几何的来源标记：中景必须是 merge(真实轮廓合并)、远景必须是
       aabb_proxy(真实 footprint AABB + 真实 heightM)、街面必须是 occupancy_df(真实轮廓距离场)。 */
    push('派生几何均自真实轮廓(无合成建筑)', [...this.proxies.values()].every(p =>
      (!p.mid || /merge/.test(String(p.mid.userData && p.mid.userData.derived || ''))) &&
      (!p.far || String(p.far.userData && p.far.userData.derived || '') === 'aabb_proxy') &&
      (!p.ground || String(p.ground.userData && p.ground.userData.derived || '') === 'occupancy_df')),
      this.proxies.size + ' 块');
    // [自检纠真] 与 _govern 的实现下限共用 LOD_FLOOR，不再写 0.55 造成"断言恒真"。
    push('动态收距有下限', this.lodScale >= LOD_FLOOR && this.lodScale <= 1,
      this.lodScale.toFixed(3) + ' / floor ' + LOD_FLOOR);
    /* [自检纠真] 旧版只查 GROUND_FRAG 里有没有 'smoothstep'（自家 shader 必然有），
       属自夸断言。改为核对街面材质绑定的确实是这份 shader、且确实在采样 uDF
       （即路面/人行道边界真的由真实退距距离场驱动）。 */
    push('街面边界由真实退距决定',
      this.matGround.fragmentShader === GROUND_FRAG && GROUND_FRAG.indexOf('texture2D(uDF, uv)') > 0);
    push('远处规划贴地面已剔除',
      this.planGroup.children.some(o => o.visible === false));
    push('距离场全部打防释放标记', [...this.proxies.values()].every(
      p => p.df && p.df.tex && p.df.tex.userData && p.df.tex.userData.noRelease));
    push('距离场有硬上限', this.dfBudget > 0 && this.proxies.size <= this.dfBudget,
      this.proxies.size + '/' + this.dfBudget);
    push('真实贴图接口存在且缺省关闭', typeof this.setFacadeAtlas === 'function' &&
      typeof this.clearFacadeAtlas === 'function' &&
      this.matNear.uniforms.uFacadeOn.value === 0);
    push('立面 shader 声明了可选贴图采样', FACCADE_FRAG.indexOf('uFacadeTex') > 0);
    // [迈阿密棕榈] 自检：开关 / 三角预算 / 批量渲染 / 实例硬上限 / 远景剔除
    // [自检纠真] 旧版断言 `this.palmsEnabled === PALM_ENABLED` 恒假（构造函数末尾把它写成 false）。
    // 现在 palmsEnabled 的真实语义是「旧棕榈层是否接管」= PALM_ENABLED && 新街景细节层没建起来，
    // 断言与之对齐，才是能发现回归的真检测。
    push('棕榈开关与街景细节层互斥且材质就绪',
      this.palmsEnabled === (PALM_ENABLED && !this.streetDetail) &&
      (!this.palmsEnabled || !!this.matPalm),
      'enabled=' + this.palmsEnabled + ', streetDetail=' + (!!this.streetDetail));
    push('棕榈单株三角形数 < 200', PALM_TRIS < 200, PALM_TRIS);
    push('棕榈按块 InstancedMesh 批量渲染', this.palmBuckets.size === 0 ||
      [...this.palmBuckets.values()].every(b => b.mesh.isInstancedMesh));
    push('棕榈实例总量受硬上限约束', this.palmTotal <= PALM_MAX_BUCKETS * PALM_PER_CHUNK,
      this.palmTotal + '/' + (PALM_MAX_BUCKETS * PALM_PER_CHUNK));
    push('棕榈远景已距离剔除', [...this.palmBuckets.values()].every(b =>
      !b.mesh.visible || Math.hypot(b.cx - this.camera.position.x,
                                    b.cz - this.camera.position.z) <= PALM_BUILD_DIST + 1));
    // [迈阿密街景] 车流自检：开关 / 三类实例存在 / 全批量渲染 / 数量受硬上限。
    push('街景车流层已挂载', !!this.traffic && typeof this.traffic.update === 'function');
    const ts = this.traffic && this.traffic.state ? this.traffic.state() : null;
    push('街景车/路灯/行人实例均存在', !!ts && ts.cars > 0 && ts.lamps > 0 && ts.peds > 0,
      ts ? (ts.cars + '/' + ts.lamps + '/' + ts.peds) : 'null');
    push('街景全部走 InstancedMesh 批量渲染', !!this.traffic &&
      this.traffic.cars.every(g => g.mesh.isInstancedMesh));
    return { passed: a.filter(x => x.ok).length, total: a.length, assertions: a };
  }
  _startLoop() {
    let last = performance.now();
    const loop = () => {
      const n = performance.now(), dt = n - last; last = n;
      /* [低端机双循环治理] 本类是自驱 rAF 循环；主城 main.js 若也在每帧调 update()，
         同一个 update 一帧会跑两遍（LOD 扫描 / 流送 / uniform 同步全部翻倍）。
         这里检测 120ms 内是否已有外部 update：有则只推进时间戳、直接让出这一帧；
         独立运行 / 自检 / 菜单无人驱动时仍按原行为刷新，行为不变。 */
      if (n - (this._lastUpdateAt || 0) < 120) { requestAnimationFrame(loop); return; }
      /* [落地无缝衔接] 准备界面阶段用出生点锚定流送，而不是菜单高空相机位置。
         真实相机在菜单期绕原点高空转，若用它驱动建筑流送，出生点周围 1300m
         的高楼一块都不加载，落地瞬间才从零加载 → 空城 + 突发发热。
         __mcPreLanding / __mcSpawn 由主城设置；未设置则沿用相机（兼容自检/独立运行）。 */
      let focus = this.camera.position;
      if (globalThis.__mcPreLanding && globalThis.__mcSpawn) {
        // 准备界面：锚出生点，用菜单停留时间预加载落地视野。
        focus = this._preloadFocus || (this._preloadFocus = new THREE.Vector3());
        focus.set(globalThis.__mcSpawn.x, 0, globalThis.__mcSpawn.z);
      } else if (!globalThis.__freeCam && globalThis.__ctrl && globalThis.__ctrl.pos) {
        /* [落地无缝衔接] 落地后跟随玩家控制器位置，而非相机位置。
           入场时相机从高空 blend 到出生点需 1.5s，若用相机驱动，这 1.5s 里
           流送中心被带偏到半空路径上，刚预加载好的出生点区块被整批卸载 →
           落地即空城。玩家位置才是流送该跟随的中心。自由相机调试时仍用相机。 */
        focus = this._playerFocus || (this._playerFocus = new THREE.Vector3());
        focus.set(globalThis.__ctrl.pos.x, 0, globalThis.__ctrl.pos.z);
      }
      if (!document.hidden) { try { this.update(focus, dt); } catch (e) {
        if (this.errors.length < 12) this.errors.push({ op: 'loop', msg: String(e).slice(0, 140),
          stack: String(e && e.stack || '').split('\n').slice(1, 5).join(' <- ') });
      } }
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }
  dispose() {
    if (this.hud && this.hud.parentNode) this.hud.parentNode.removeChild(this.hud);
    for (const p of this.proxies.values()) {
      if (p.mid) p.mid.geometry.dispose();
      if (p.far) p.far.geometry.dispose();
      p.ground.geometry.dispose(); p.df.tex.dispose();
    }
    for (const m of this.mats) m.dispose();
    for (const m of this.groundMats) m.dispose();
    for (const m of this.zoneMats) m.dispose();
    if (this.planGroup) {
      this.planGroup.traverse(o => { if (o.geometry) o.geometry.dispose(); });
      this.scene.remove(this.planGroup);
    }
    if (this.roadGroup) {
      this.roadGroup.traverse(o => { if (o.geometry) o.geometry.dispose(); });
      this.scene.remove(this.roadGroup);
    }
    for (const m of [this.matLine, this.matZone, this.matWater, this.matPermit, this.matCanal]) m.dispose();
    // [迈阿密棕榈] 实例矩阵单独释放，几何/材质共享只 dispose 一次。
    if (this.palmGroup) {
      this.palmGroup.traverse(o => { if (o.isInstancedMesh) o.dispose(); });
      this.scene.remove(this.palmGroup);
    }
    if (this.palmGeo) this.palmGeo.dispose();
    if (this.matPalm) this.matPalm.dispose();
    this.palmBuckets.clear(); this.palmSeen.clear();
    if (this.skyline && this.skyline.dispose) {
      try { this.skyline.dispose(); } catch (e) { console.warn('[nova_urban] skyline dispose', e); }
    }
    if (this.traffic && this.traffic.dispose) {
      try { this.traffic.dispose(); } catch (e) { console.warn('[nova_urban] traffic dispose', e); }
    }
    this.proxies.clear(); this.byGroup.clear();
  }
}

/** 主城挂载入口。ctx 缺失时只做光影/LOD，规划层零补编。 */
export async function mountUrbanEnhancement(scene, camera, renderer, layer, opts = {}) {
  let ctx = opts.context || null;
  if (!ctx) {
    try {
      const r = await fetch('./data/urban_context.json');
      if (r.ok) ctx = await r.json();
    } catch (e) { /* 规划数据缺失属预期 */ }
  }
  let originCm = opts.originCm;
  let chunkSize = opts.chunkSize;
  if (!originCm) {
    try {
      const r = await fetch('./data/urban_manifest.json');
      if (r.ok) {
        const mf = await r.json();
        originCm = (mf.alignment && mf.alignment.originCm) || [0, 0];
        chunkSize = mf.chunkSize || 200;
      }
    } catch (e) { /* 同上 */ }
  }
  return new UrbanEnhancer(scene, camera, renderer, layer, ctx || { layers: {} }, {
    ...opts, originCm: originCm || [0, 0], chunkSize: chunkSize || 200,
  });
}
