// nova_render.js — NOVA 自研光影渲染管线（WebGL2 / 移动端优先）
//
// 设计目标：把「桌面级光影」压进手机的填充率与带宽预算里，同时用动态分辨率
// 守住帧时。整条链全自研，零 EffectComposer / 零 UnrealBloomPass / 零 CPU 读回。
//
// 每帧最多 8 次 draw，其中 6 次在 1/4 分辨率或更小（数字是 tier 0 全开时的上限）：
//   1  sceneRT     全分辨率(×renderScale) + DepthTexture
//   2  lumRT       1×1   16 tap 稀疏亮度 + 帧间 EMA → 自适应曝光（ping-pong，纯 GPU）
//   3  brightRT    1/4   软阈值 knee 亮度提取
//   4  aoRT        1/4   深度重建 + 6 tap 接触遮蔽 / 边缘光 / 线性深度
//   5  blur A/B    1/4   Kawase 4-tap 交替方向（blurIter 轮 = blurIter 个 pass）
//   6  composite   全屏   单 pass 合成：曝光 + 辉光 + 接触阴影 + 深度边缘光
//                          + 大气雾 + FXAA + 暗角 + 色差 + 时域抖动
//
// 档位实际开销（[2026-12-13 手机兜底] 之后）：tier 0(halo) 全套全开，合成每像素
// 8~9 次采样；tier 1(drift) / tier 2(ember) 关掉 bloom / AO(depthFx) / 自适应曝光
// / FXAA，只剩 sceneRT + composite 两次 draw（2 次采样），且对应 RT 根本不分配。
// FrameGovernor 按实测帧时自动调 renderScale，超预算逐级降、恢复带滞回升（默认
// lockScale=true 时整条自适应被旁路，见构造函数说明）。
//
import * as THREE from 'three';
export const NOVA_BRAND = 'NOVA';
export const NOVA_FULL = 'Nightfall Over Vertical Avenues';
export const NOVA_ACRONYM = ['Nightfall', 'Over', 'Vertical', 'Avenues'];
/** 三档画质。extraSamples 是合成 pass 每像素纹理采样数（验证脚本按此断言护栏）。 */
export const NOVA_TIERS = {
  0: { name: 'halo',   renderScale: 1.00, bloomScale: 0.25, blurIter: 3,
       fxaa: true, ao: true, autoExposure: true, depthFx: true, extraSamples: 12,
       dprCap: 2.0, targetFps: 60, bloom: true },
  // [不降画质提速] 移动端快速路径：renderScale 锁 1.0（不再偷偷降到 0.6 糊屏），
  // 关掉 AO/自动曝光/深度模糊三大最贵全屏 pass，模糊 2→1 轮，采样 12→4。
  // 不降贴图、不降视距、不降分辨率——只砍无效滤镜开销，画面反而更清晰锐利。
  // [2026-12-13 手机兜底] bloom=false：drift(手机) / ember(mobileLow) 一律不跑
  // 亮度提取 + Kawase 模糊 2 个全屏 pass，合成里辉光权重恒 0。死命令优先于观感。
  // 注意：bloom=false 时 blurIter 实际不生效（模糊段整段跳过），保留只是一个占位值。
  1: { name: 'drift',  renderScale: 1.00, bloomScale: 0.20, blurIter: 1,
       fxaa: false, ao: false, autoExposure: false, depthFx: false, extraSamples: 4,
       dprCap: 1.5, targetFps: 30, chroma: 0.0, bloom: false },
  2: { name: 'ember',  renderScale: 0.75, bloomScale: 0.20, blurIter: 1,
       fxaa: false, ao: false, autoExposure: false, depthFx: false, extraSamples: 4,
       dprCap: 1.0, targetFps: 30, chroma: 0.0, bloom: false },
};
/** 动态分辨率阶梯：逐档缩 RT，绝不重建 canvas（避免布局抖动与上下文重建）。 */
export const ADR_STEPS = [1.00, 0.92, 0.84, 0.76, 0.68, 0.60];
// ---------------------------------------------------------------------------
// shaders
// ---------------------------------------------------------------------------
const VERT = `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`;
/** 1×1：16 个固定采样点估平均亮度，和上一帧做 EMA。RGBA8 存 log 域归一化值。 */
const LUM_FRAG = `
varying vec2 vUv;
uniform sampler2D uScene;
uniform sampler2D uPrev;
uniform float uEma;
uniform float uInit;
float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
void main() {
  float sum = 0.0;
  sum += luma(texture2D(uScene, vec2(0.10,0.12)).rgb);
  sum += luma(texture2D(uScene, vec2(0.34,0.08)).rgb);
  sum += luma(texture2D(uScene, vec2(0.62,0.11)).rgb);
  sum += luma(texture2D(uScene, vec2(0.88,0.14)).rgb);
  sum += luma(texture2D(uScene, vec2(0.16,0.34)).rgb);
  sum += luma(texture2D(uScene, vec2(0.42,0.29)).rgb);
  sum += luma(texture2D(uScene, vec2(0.70,0.36)).rgb);
  sum += luma(texture2D(uScene, vec2(0.92,0.31)).rgb);
  sum += luma(texture2D(uScene, vec2(0.08,0.58)).rgb);
  sum += luma(texture2D(uScene, vec2(0.31,0.63)).rgb);
  sum += luma(texture2D(uScene, vec2(0.58,0.56)).rgb);
  sum += luma(texture2D(uScene, vec2(0.84,0.66)).rgb);
  sum += luma(texture2D(uScene, vec2(0.14,0.86)).rgb);
  sum += luma(texture2D(uScene, vec2(0.39,0.91)).rgb);
  sum += luma(texture2D(uScene, vec2(0.66,0.84)).rgb);
  sum += luma(texture2D(uScene, vec2(0.90,0.92)).rgb);
  float avg = max(sum / 16.0, 0.001);
  float logCur = clamp((log2(avg) + 8.0) / 16.0, 0.0, 1.0);
  float prev = uInit > 0.5 ? logCur : texture2D(uPrev, vec2(0.5)).r;
  float sm = mix(prev, logCur, uEma);
  float lum = exp2(sm * 16.0 - 8.0);
  float expo = clamp(0.135 / (lum + 0.015), 0.55, 2.20);
  gl_FragColor = vec4(sm, expo / 4.0, 0.0, 1.0);
}`;
/** 软阈值 knee：保留霓虹高光，硬切会出闪烁边。 */
const BRIGHT_FRAG = `
varying vec2 vUv;
uniform sampler2D uScene;
uniform float uThreshold;
uniform float uKnee;
void main() {
  vec3 c = texture2D(uScene, vUv).rgb;
  float l = max(max(c.r, c.g), c.b);
  float soft = clamp(l - uThreshold + uKnee, 0.0, 2.0 * uKnee);
  soft = soft * soft / (4.0 * uKnee + 0.0001);
  float w = max(soft, l - uThreshold) / max(l, 0.0001);
  gl_FragColor = vec4(c * w, 1.0);
}`;
/** Kawase 4-tap：一次 pass 只采 4 个点，方向交替，移动端带宽友好。 */
const BLUR_FRAG = `
varying vec2 vUv;
uniform sampler2D uSrc;
uniform vec2 uTexel;
uniform float uRadius;
void main() {
  vec2 o = uTexel * uRadius;
  vec3 c = texture2D(uSrc, vUv + vec2(-o.x,-o.y)).rgb;
  c += texture2D(uSrc, vUv + vec2( o.x,-o.y)).rgb;
  c += texture2D(uSrc, vUv + vec2(-o.x, o.y)).rgb;
  c += texture2D(uSrc, vUv + vec2( o.x, o.y)).rgb;
  gl_FragColor = vec4(c * 0.25, 1.0);
}`;
/**
 * 1/4 分辨率深度重建：6 tap 半球接触遮蔽 + 深度梯度边缘光。
 * 天空(d≈1)直接跳过，避免整片天被压暗。输出 R=AO G=线性深度 B=边缘。
 */
const AO_FRAG = `
varying vec2 vUv;
uniform sampler2D uDepth;
uniform vec2 uTexel;
uniform float uNear;
uniform float uFar;
uniform float uRadius;
float lin(vec2 uv) {
  float d = texture2D(uDepth, uv).x;
  return (uNear * uFar) / max(uFar - d * (uFar - uNear), 0.0001);
}
void main() {
  float d0 = lin(vUv);
  if (d0 >= uFar * 0.985) { gl_FragColor = vec4(1.0, 1.0, 0.0, 1.0); return; }
  float dl = lin(vUv - vec2(uTexel.x, 0.0));
  float dr = lin(vUv + vec2(uTexel.x, 0.0));
  float dd = lin(vUv - vec2(0.0, uTexel.y));
  float du = lin(vUv + vec2(0.0, uTexel.y));
  vec3 n = normalize(vec3(dl - dr, dd - du, uRadius * 0.06));
  float edge = clamp(length(vec2(dl - dr, dd - du)) / (d0 * 0.06), 0.0, 1.0);
  float occ = 0.0;
  float r = uRadius * (1.0 + d0 / uFar);
  { vec2 h = vec2(1.0000,0.0000); float ds = lin(vUv + h * uTexel * r * 4.0);
    float diff = d0 - ds;
    float facing = clamp(dot(n, vec3(h, 0.35)), 0.0, 1.0);
    occ += clamp(diff / (uRadius * 0.5), 0.0, 1.0) * facing * step(0.008, diff); }
  { vec2 h = vec2(-1.0000,0.0000); float ds = lin(vUv + h * uTexel * r * 4.0);
    float diff = d0 - ds;
    float facing = clamp(dot(n, vec3(h, 0.35)), 0.0, 1.0);
    occ += clamp(diff / (uRadius * 0.5), 0.0, 1.0) * facing * step(0.008, diff); }
  { vec2 h = vec2(0.5000,0.8660); float ds = lin(vUv + h * uTexel * r * 4.0);
    float diff = d0 - ds;
    float facing = clamp(dot(n, vec3(h, 0.35)), 0.0, 1.0);
    occ += clamp(diff / (uRadius * 0.5), 0.0, 1.0) * facing * step(0.008, diff); }
  { vec2 h = vec2(-0.5000,-0.8660); float ds = lin(vUv + h * uTexel * r * 4.0);
    float diff = d0 - ds;
    float facing = clamp(dot(n, vec3(h, 0.35)), 0.0, 1.0);
    occ += clamp(diff / (uRadius * 0.5), 0.0, 1.0) * facing * step(0.008, diff); }
  { vec2 h = vec2(0.8660,-0.5000); float ds = lin(vUv + h * uTexel * r * 4.0);
    float diff = d0 - ds;
    float facing = clamp(dot(n, vec3(h, 0.35)), 0.0, 1.0);
    occ += clamp(diff / (uRadius * 0.5), 0.0, 1.0) * facing * step(0.008, diff); }
  { vec2 h = vec2(-0.8660,0.5000); float ds = lin(vUv + h * uTexel * r * 4.0);
    float diff = d0 - ds;
    float facing = clamp(dot(n, vec3(h, 0.35)), 0.0, 1.0);
    occ += clamp(diff / (uRadius * 0.5), 0.0, 1.0) * facing * step(0.008, diff); }
  float ao = clamp(1.0 - occ / 6.0 * 0.85, 0.35, 1.0);
  gl_FragColor = vec4(ao, clamp(d0 / uFar, 0.0, 1.0), edge, 1.0);
}`;
/**
 * 单 pass 合成。所有效果合并到一次全屏 draw，移动端最贵的就是 RT 切换与
 * 带宽，少一次 blit 比多一个「看起来更高级」的 pass 值钱得多。
 */
const COMPOSITE_FRAG = `
varying vec2 vUv;
uniform sampler2D uScene;
uniform sampler2D uBloom;
uniform sampler2D uAO;
uniform sampler2D uLum;
uniform vec2 uTexel;
uniform float uTime;
uniform float uBloomStrength;
uniform float uVignette;
uniform float uChroma;
uniform float uAutoExposure;
uniform float uPresetExposure;
uniform float uFxaa;
uniform float uDepthFx;
uniform float uFogDensity;
uniform vec3  uFogColor;
uniform vec3  uRimColor;
uniform float uRimStrength;
float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
vec3 sceneTap(vec2 uv) {
  // 色差：只在外圈偏移 R/B，中心保持锐利
  vec2 d = uv - 0.5;
  float k = dot(d, d) * uChroma;
  if (uChroma <= 0.0) return texture2D(uScene, uv).rgb;
  vec3 c;
  c.r = texture2D(uScene, uv + d * k).r;
  c.g = texture2D(uScene, uv).g;
  c.b = texture2D(uScene, uv - d * k).b;
  return c;
}
vec3 fxaa(vec2 uv) {
  vec3 c = sceneTap(uv);                       // 中心带色差（3 次采样）
  vec3 nw = texture2D(uScene, uv + vec2(-1.0,-1.0) * uTexel).rgb;
  vec3 ne = texture2D(uScene, uv + vec2( 1.0,-1.0) * uTexel).rgb;
  vec3 sw = texture2D(uScene, uv + vec2(-1.0, 1.0) * uTexel).rgb;
  vec3 se = texture2D(uScene, uv + vec2( 1.0, 1.0) * uTexel).rgb;
  float l  = luma(c), lnw = luma(nw), lne = luma(ne), lsw = luma(sw), lse = luma(se);
  float lo = min(min(l, lnw), min(lne, min(lsw, lse)));
  float hi = max(max(l, lnw), max(lne, max(lsw, lse)));
  // 相对阈值：线性 HDR 空间下固定 0.075 会漏掉暗部锯齿
  if (hi - lo < 0.06 * max(hi, 0.08)) return c;
  vec2 dir = normalize(vec2(-(lnw + lne) + (lsw + lse),
                             (lnw + lsw) - (lne + lse)) + vec2(0.0001));
  vec3 a = 0.5 * (texture2D(uScene, uv - dir * uTexel * 0.5).rgb
                + texture2D(uScene, uv + dir * uTexel * 0.5).rgb);
  return mix(c, a, 0.42);
}
// ACES filmic 近似（Narkowicz）：NOVA 接管整条色调映射，
// 材质层保持线性输出，辉光在 HDR 空间叠加后再统一压缩。
vec3 aces(vec3 x) {
  const float a = 2.51, b = 0.03, c = 2.43, d = 0.59, e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}
void main() {
  // 全程线性空间：抗锯齿 → 曝光 → 接触遮蔽 → 大气 → 辉光叠加 → ACES → sRGB
  vec3 col = uFxaa > 0.5 ? fxaa(vUv) : sceneTap(vUv);
  // 自适应曝光（GPU 侧 1×1 EMA 结果，零 CPU 读回）
  float expo = uPresetExposure;
  if (uAutoExposure > 0.5) expo *= texture2D(uLum, vec2(0.5)).g * 4.0;
  col *= expo;
  // 接触遮蔽 + 深度边缘光 + 大气散射（1/4 分辨率结果，双线性放大刚好当软光）
  // skyMask 直接从这次 AO 采样的 .g 取出，后面白平衡段落不再重复采样（省 1 次 fetch）
  float skyMask = 0.0;
  if (uDepthFx > 0.5) {
    vec3 ao = texture2D(uAO, vUv).rgb;
    float sky = step(0.985, ao.g);
    skyMask = sky;
    col *= mix(ao.r, 1.0, sky);
    float rim = clamp(ao.b, 0.0, 1.0) * (1.0 - sky) * uRimStrength;
    col += uRimColor * rim;
    float fog = 1.0 - exp(-pow(ao.g * uFogDensity, 2.0));
    col = mix(col, uFogColor, fog * 0.22 * (1.0 - sky));
  }
  // 辉光在 HDR 空间叠加，能量守恒，霓虹糊成白饼的概率大幅下降。
  // 低档 bloom 恒关（uBloomStrength==0）：动态分支直接跳过采样，省 1 次全屏 fetch。
  if (uBloomStrength > 0.0) {
    vec3 bl = texture2D(uBloom, vUv).rgb;
    col += bl * uBloomStrength;
  }
  col = aces(col);
  // [2026-12-13 迈阿密白平衡] 旧版用 skyMask=1.0 把整屏（含天空）统一
  // r*1.055/b*0.905 压蓝去冷 —— main.js 天穹给的饱和蔚蓝被这一刀削成灰白，
  // 这正是"天空偏灰"的根因。现改为：用 AO 深度线性值还原天空掩码，
  //   天空像素：完全跳过暖色校正，并按迈阿密参考照片轻微提蓝增饱和；
  //   建筑/地面像素：保留温和的提暖去冷蓝（力度减半，避免粉彩墙被烤褐）。
  // 天空掩码仅在 uDepthFx 开启时有效（halo 档）；其余档位本就无后处理。
  // 天空掩码 uDepthFx 关时为 0：此时整屏都按「建筑/地面」处理（与旧版一致）。
  float wallMask = 1.0 - skyMask;
  col.r *= 1.0 + 0.027 * wallMask;
  col.g *= 1.0 + 0.003 * wallMask;
  col.b *= 1.0 - 0.045 * wallMask;
  // 蓝天：去灰增饱和，天顶更深、地平线保留浅青（云是近白高亮，不会被染蓝）。
  col = mix(col, mix(vec3(dot(col, vec3(0.2126, 0.7152, 0.0722))), col, 1.14), skyMask);
  col = clamp(col, 0.0, 1.0);
  // 暗角
  float v = 1.0 - uVignette * pow(length(vUv - 0.5) * 1.42, 2.2);
  col *= clamp(v, 0.0, 1.0);
  // 线性 → sRGB
  col = clamp(col, 0.0, 1.0);
  col = mix(col * 12.92, 1.055 * pow(col, vec3(1.0 / 2.4)) - 0.055,
            step(vec3(0.0031308), col));
  // 时域抖动消 banding，夜景大面积渐变尤其需要
  float n = fract(sin(dot(vUv + fract(uTime * 0.37), vec2(12.9898, 78.233))) * 43758.5453);
  col += (n - 0.5) / 255.0;
  gl_FragColor = vec4(col, 1.0);
}`;
// ---------------------------------------------------------------------------
// 帧时调速器：超预算降分辨率，恢复带滞回升，冷却防震荡
// ---------------------------------------------------------------------------
export class FrameGovernor {
  constructor(tier, opts = {}) {
    this.tier = tier;
    this.budgetMs = opts.budgetMs || (NOVA_TIERS[tier].targetFps === 30 ? 33.3 : 16.7);
    this.adrIndex = 0;
    // [性能] 帧时样本用定长环形缓冲（Float64Array）+ 预分配 scratch 做插入排序：
    // 旧版每帧 push/shift + [...history].sort() 会分配 2 个数组并触发 GC，正是
    // 低端机上「每帧都要干活」的 governor 该避免的东西。（这个长度就是 state().samples 上限）
    this.history = new Float64Array(12);
    this.histLen = 0;
    this.histPos = 0;
    this._scratch = new Float64Array(12);
    this.lastChange = 0;
    this.cooldownMs = opts.cooldownMs || 600;
    this.lowStreak = 0;
    this.highStreak = 0;
    this.frameMs = this.budgetMs;
    this.changes = 0;
  }
  /** 返回 true 表示 renderScale 变了，调用方需要重建 RT。 */
  tick(ms, now = performance.now()) {
    if (!Number.isFinite(ms) || ms <= 0 || ms > 500) return false;
    this.frameMs = this.frameMs * 0.85 + ms * 0.15;
    const h = this.history;
    h[this.histPos] = ms;
    this.histPos = (this.histPos + 1) % h.length;
    if (this.histLen < h.length) this.histLen++;
    if (this.histLen < 6) return false;
    if (now - this.lastChange < this.cooldownMs) return false;
    // 插入排序（样本上限 12）：复用 scratch，零分配
    const s = this._scratch;
    for (let i = 0; i < this.histLen; i++) {
      const v = h[i];
      let j = i - 1;
      while (j >= 0 && s[j] > v) { s[j + 1] = s[j]; j--; }
      s[j + 1] = v;
    }
    const median = s[this.histLen >> 1];   // 与旧版 sorted[sorted.length >> 1] 完全等价
    // [2026-12-13 兜底] 降档更激进：超预算 1.12× 且连续 1 个窗口即降（原 1.22×/2 次），
    // 卡成 PPT 时必须在 1 秒内把 renderScale 降下来；回升仍要 4 个富余窗口，防震荡。
    if (median > this.budgetMs * 1.12) {
      this.highStreak = 0;
      if (++this.lowStreak >= 1 && this.adrIndex < ADR_STEPS.length - 1) {
        this.adrIndex++; this.lowStreak = 0; this.lastChange = now;
        this.changes++; return true;
      }
    } else if (median < this.budgetMs * 0.72) {
      this.lowStreak = 0;
      if (++this.highStreak >= 4 && this.adrIndex > 0) {
        this.adrIndex--; this.highStreak = 0; this.lastChange = now;
        this.changes++; return true;
      }
    } else { this.lowStreak = 0; this.highStreak = 0; }
    return false;
  }
  get scale() { return ADR_STEPS[this.adrIndex]; }
  state() { return { adrIndex: this.adrIndex, scale: this.scale, frameMs: +this.frameMs.toFixed(2),
                     budgetMs: this.budgetMs, changes: this.changes, samples: this.histLen }; }
}
/** 由 PERF.tier 映射到 NOVA 档位。 */
export function novaTierFor(perfTier, isMobileUA) {
  if (perfTier === 'mobileLow' || perfTier === 'min') return 2;
  if (perfTier === 'mobile') return 1;
  if (isMobileUA) return 1;
  return 0;
}

/* ---------- [pp1-wiring] 平台特化许可 → NOVA 档位配置的上限收紧 ----------------
   只读 main.js 已算好的平台 tuning（window.__platformProfile / __mcPerf.platformTuning），
   自己不探测、不建上下文。规则三条：
     · 只关不开：只会把 NOVA 档位里开着的 bloom/ao/fxaa 关掉，绝不反向打开；
     · 只对「认得出的平台」生效（unknown → 原样返回同一个 cfg 对象，桌面 Linux 零变化）；
     · NOVA_TIERS 本体不动（被单测逐值断言），收紧结果是运行时新对象。            */
function readPlatformTuning() {
  try {
    const g = (typeof globalThis !== 'undefined') ? globalThis : null;
    if (!g) return null;
    const p = g.__platformProfile;
    if (p && p.tuning && p.os && p.os !== 'unknown') return p.tuning;
    const perf = g.__mcPerf;
    if (perf && perf.platformTuning && perf.platform && perf.platform !== 'unknown') return perf.platformTuning;
  } catch (_) { /* 读不到 → 无平台信息 */ }
  return null;
}

/**
 * @param {object} cfg    NOVA_TIERS 里的一档（不就地修改）
 * @param {object} tuning platform_profile 的 tuning
 * @return {object} 收紧后的新 cfg；无需收紧时返回入参本身
 */
export function applyPlatformToCfg(cfg, tuning) {
  if (!cfg || !tuning) return cfg;
  const out = Object.assign({}, cfg);
  let changed = false;
  if (tuning.prefersBloom === false && out.bloom !== false) { out.bloom = false; changed = true; }
  if (tuning.prefersAO === false && out.ao !== false) { out.ao = false; changed = true; }
  if (tuning.fxaaAllowed === false && out.fxaa !== false) { out.fxaa = false; changed = true; }
  return changed ? out : cfg;
}
// ---------------------------------------------------------------------------
// NovaRenderer
// ---------------------------------------------------------------------------
export class NovaRenderer {
  constructor(renderer, opts = {}) {
    this.renderer = renderer;
    this.tier = opts.tier ?? 1;
    this.cfg = NOVA_TIERS[this.tier];
    /* [pp1-wiring] 平台许可（prefersBloom / prefersAO / fxaaAllowed）作为上限叠加：
       只把 NOVA 档位里本来开着的项关掉，绝不反向开；unknown 平台/无 profile → 原样。 */
    const _pt = opts.platformTuning || readPlatformTuning();
    this._platTuning = _pt || null;
    if (_pt) this.cfg = applyPlatformToCfg(this.cfg, _pt);
    this.enabled = opts.enabled !== false;
    // [2026-11-29 糊屏根治] 全档位锁死渲染分辨率：任何 tier 都不许把 sceneRT
    // 降到 0.6× 再拉伸（这是手机+端游「糊成一坨」的共同真凶）。此前 tier0
    // 桌面保留自适应，掉帧就偷降到 0.6 → M1/5090 上画面发虚。性能不足时
    // 由 CPU 侧流送/视距兜底，绝不动分辨率。extraSamples 已按档精简过。
    this.lockScale = opts.lockScale !== undefined ? opts.lockScale : true;
    this._optBudgetMs = opts.budgetMs || 0;   // 记住外部指定预算，setTier 时不能把它冲掉
    this.governor = new FrameGovernor(this.tier, opts);
    this._builtKey = null;   // setSize 的「已建 RT 规格」指纹：没变就不重建
    this.size = new THREE.Vector2(1, 1);
    this._phys = new THREE.Vector2(1, 1);
    this._lastPhys = new THREE.Vector2(0, 0);
    this.dpr = 1;
    this.disposed = 0;
    this.passes = 0;
    this.frame = 0;
    this._lumInit = 1;
    this._lumFlip = 0;
    this._fallback = false;
    this._err = null;
    // [性能/健壮] 低档不分配的 RT 对应的 sampler 统一绑这张 1×1 黑纹理，
    // 避免采样 null / 未初始化纹理（HalfFloat 未渲染内容是未定义位，可能是 NaN，
    // NaN*0 仍是 NaN → 整屏发黑），同时消掉驱动的未绑定纹理告警。
    this._dummyTex = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
    this._dummyTex.needsUpdate = true;
    // [2026-12-13] 低档 bloom 恒关：drift/ember 不跑亮度提取+模糊，权重归零。
    this.bloomStrength = this.cfg.bloom === false ? 0
      : (opts.bloomStrength ?? (this.tier === 0 ? 0.62 : 0.52));
    this.fogColor = new THREE.Color(opts.fogColor || 0x0a1830);
    this.rimColor = new THREE.Color(opts.rimColor || 0x2ad4ff);
    // 全屏三角形：比 quad 少一次对角插值，覆盖整屏无接缝
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 2, 0, 0, 2], 2));
    this._quadGeo = g;
    this._quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this._quadScene = new THREE.Scene();
    this._quadMesh = new THREE.Mesh(g, null);
    this._quadMesh.frustumCulled = false;
    this._quadScene.add(this._quadMesh);
    const mk = (frag, uniforms) => new THREE.ShaderMaterial({
      vertexShader: VERT, fragmentShader: frag, uniforms,
      depthTest: false, depthWrite: false, blending: THREE.NoBlending,
    });
    this.mLum = mk(LUM_FRAG, {
      uScene: { value: null }, uPrev: { value: null },
      uEma: { value: 0.12 }, uInit: { value: 1 },
    });
    this.mBright = mk(BRIGHT_FRAG, {
      uScene: { value: null }, uThreshold: { value: 0.72 }, uKnee: { value: 0.28 },
    });
    this.mBlur = mk(BLUR_FRAG, {
      uSrc: { value: null }, uTexel: { value: new THREE.Vector2() }, uRadius: { value: 1.0 },
    });
    this.mAO = mk(AO_FRAG, {
      uDepth: { value: null }, uTexel: { value: new THREE.Vector2() },
      uNear: { value: 0.1 }, uFar: { value: 900 }, uRadius: { value: 2.4 },
    });
    this.mComposite = mk(COMPOSITE_FRAG, {
      uScene: { value: null }, uBloom: { value: null }, uAO: { value: null },
      uLum: { value: null }, uTexel: { value: new THREE.Vector2() },
      uTime: { value: 0 }, uBloomStrength: { value: this.bloomStrength },
      uVignette: { value: 0.12 }, uChroma: { value: this.cfg.chroma !== undefined ? this.cfg.chroma : (this.tier === 0 ? 0.006 : 0.0) },
      uAutoExposure: { value: this.cfg.autoExposure ? 1 : 0 },
      uPresetExposure: { value: 1.12 },
      uFxaa: { value: this.cfg.fxaa ? 1 : 0 },
      uDepthFx: { value: this.cfg.depthFx ? 1 : 0 },
      uFogDensity: { value: 1.35 },
      uFogColor: { value: new THREE.Vector3(this.fogColor.r, this.fogColor.g, this.fogColor.b) },
      uRimColor: { value: new THREE.Vector3(this.rimColor.r, this.rimColor.g, this.rimColor.b) },
      uRimStrength: { value: this.tier === 0 ? 0.16 : 0.11 },
    });
    // [2026-12-13 SwiftShader/软件光栅兜底] 软件渲染器跑 HalfFloat 多 pass 是 0 帧
    // 真凶。识别到 llvmpipe/SwiftShader/Software 时强制 RGBA8 + 关 bloom/AO/深度FX，
    // 只保留 sceneRT + 合成两次全屏 draw，保证不崩、每帧有输出（画质让位稳定性）。
    try {
      const gl = renderer.getContext && renderer.getContext();
      const dbg = gl && gl.getExtension && gl.getExtension('WEBGL_debug_renderer_info');
      const gpu = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)
                      : (gl && gl.getParameter && gl.getParameter(gl.RENDERER)) || '';
      this.software = /swiftshader|llvmpipe|softpipe|software|mesa offscreen/i.test(String(gpu));
    } catch (_) { this.software = false; }
    if (this.software) {
      this.cfg = Object.assign({}, this.cfg, { bloom: false, ao: false, depthFx: false,
        autoExposure: false, fxaa: false, blurIter: 0, extraSamples: 2 });
      this.bloomStrength = 0;
      // 同步已在上面建好的合成材质 uniform，防止标志与 cfg 不一致
      const cu = this.mComposite.uniforms;
      cu.uAutoExposure.value = 0; cu.uFxaa.value = 0; cu.uDepthFx.value = 0;
      cu.uChroma.value = 0; cu.uBloomStrength.value = 0;
    }
    // half-float 可用时保留更宽的高光余量；缺失（或软件光栅）回退 RGBA8
    const ext = renderer.extensions;
    this.hdr = !this.software && !!(ext && (ext.has('EXT_color_buffer_half_float') || ext.has('EXT_color_buffer_float')));
    /* [pp1-wiring] 平台 halfFloatAllowed 作为额外条件（取更严）：平台明确「不许 HalfFloat」
       （iOS/鸿蒙 low 的 'never' 这类）→ 直接回退 RGBA8。平台未识别 / 允许 → 与旧逻辑一致。 */
    if (this._platTuning && this._platTuning.halfFloatAllowed === false) this.hdr = false;
    this.rtType = this.hdr ? THREE.HalfFloatType : THREE.UnsignedByteType;
    this.setSize(opts.width || 1280, opts.height || 720, opts.dpr || 1);
  }
  _rt(w, h, withDepth = false) {
    // 注意：这里刻意不传 samples（three 默认 0 = 无 MSAA）—— 低档绝不能开 MSAA。
    // 档位里的 extraSamples 是「合成 pass 每像素纹理采样数」的元数据，不是 MSAA 采样数。
    const rt = new THREE.WebGLRenderTarget(Math.max(2, w | 0), Math.max(2, h | 0), {
      minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat, type: this.rtType,
      depthBuffer: withDepth, stencilBuffer: false,
      generateMipmaps: false,
    });
    if (withDepth) {
      const dt = new THREE.DepthTexture(Math.max(2, w | 0), Math.max(2, h | 0));
      dt.type = THREE.UnsignedIntType;
      dt.format = THREE.DepthFormat;
      dt.minFilter = THREE.NearestFilter;
      dt.magFilter = THREE.NearestFilter;
      rt.depthTexture = dt;
    }
    return rt;
  }
  setSize(cssW, cssH, dpr) {
    this.dpr = dpr || 1;
    const phys = this.renderer.getDrawingBufferSize(this._phys);
    this._lastPhys.set(phys.x, phys.y);
    // getDrawingBufferSize 已含 dpr；若调用方给了更准的值则取物理尺寸
    const adr = this.lockScale ? 1 : this.governor.scale;
    const W = Math.max(2, Math.round((phys.x || cssW * this.dpr) * this.cfg.renderScale * adr));
    const H = Math.max(2, Math.round((phys.y || cssH * this.dpr) * this.cfg.renderScale * adr));
    this.size.set(W, H);
    // [低端省钱] 按档位按需分配：bloom 关（drift/ember/软件光栅）就不建
    // brightRT + blurA + blurB，深度效果关就不建 aoRT，自动曝光关就不建
    // lumA/lumB —— 低档直接省掉 5 张 RT 的创建开销与常驻显存。
    const needBloom = this.cfg.bloom !== false;
    const needAO = !!this.cfg.depthFx;
    const needLum = !!this.cfg.autoExposure;
    const q = Math.max(2, Math.round(W * this.cfg.bloomScale));
    const r = Math.max(2, Math.round(H * this.cfg.bloomScale));
    // [低端省钱] 尺寸与 RT 规格都没变就什么都不做：旧版每次 setSize 无条件
    // dispose+重建 7 张 RT（含全分辨率 sceneRT 与其 DepthTexture），重复调用
    // 会造成显存抖动与卡帧。指纹一致直接返回。
    const key = W + 'x' + H + '|' + q + 'x' + r + '|' +
                (needBloom ? 'b' : '') + (needAO ? 'a' : '') + (needLum ? 'l' : '');
    if (this._builtKey === key) return;
    this._releaseTargets();      // 注意：它会清 _builtKey，所以 key 必须在它之后再写回
    this._builtKey = key;
    this.sceneRT = this._rt(W, H, true);
    if (needBloom) {
      this.brightRT = this._rt(q, r);
      this.blurA = this._rt(q, r);
      this.blurB = this._rt(q, r);
    }
    if (needAO) this.aoRT = this._rt(q, r);
    if (needLum) { this.lumA = this._rt(1, 1); this.lumB = this._rt(1, 1); }
    this.mBlur.uniforms.uTexel.value.set(1 / q, 1 / r);
    this.mAO.uniforms.uTexel.value.set(1 / q, 1 / r);
    this.mComposite.uniforms.uTexel.value.set(1 / W, 1 / H);
    this._lumInit = 1;
    this.sceneRT.texture.name = 'nova.scene';
  }
  /** 释放全部管线 RT（含 sceneRT 的 DepthTexture）。setSize 重建与回退路径共用。 */
  _releaseTargets() {
    for (const k of ['sceneRT', 'brightRT', 'blurA', 'blurB', 'aoRT', 'lumA', 'lumB']) {
      const rt = this[k];
      if (!rt) continue;
      if (rt.depthTexture) rt.depthTexture.dispose();
      rt.dispose(); this.disposed++;
      this[k] = null;
    }
    this._builtKey = null;
  }
  _blit(mat, target) {
    this._quadMesh.material = mat;
    this.renderer.setRenderTarget(target);
    // [低端省钱] 不再显式 clear：全屏三角形 + depthTest/noBlending 会把目标整片
    // 覆盖，清屏纯属多花一次全屏写带宽（render 里已把 autoClear 关掉）。
    this.renderer.render(this._quadScene, this._quadCam);
    this.passes++;
  }
  /** 设置层钩子：泛光强度 / 开关 / 雾色 / 档位。低档恒关，用户也开不回来。 */
  setBloom(strength, on = true) {
    this.bloomStrength = (on && this.cfg.bloom !== false) ? strength : 0;
    this.mComposite.uniforms.uBloomStrength.value = this.bloomStrength;
  }
  setFogColor(hex) {
    this.fogColor.set(hex);
    this.mComposite.uniforms.uFogColor.value.set(this.fogColor.r, this.fogColor.g, this.fogColor.b);
  }
  setTier(t) {
    if (!NOVA_TIERS[t] || t === this.tier) return;
    this.tier = t; this.cfg = NOVA_TIERS[t];
    // [pp1-wiring] 切档后同样叠加平台许可上限（否则 setTier 会把上面的收紧冲掉）
    if (this._platTuning) this.cfg = applyPlatformToCfg(this.cfg, this._platTuning);
    this.lockScale = true;   // [2026-11-29] 全档恒锁分辨率，杜绝掉帧偷降糊屏
    // 软件光栅：切档后仍强制精简配置（bloom/AO/深度全关、RGBA8）
    if (this.software) {
      this.cfg = Object.assign({}, this.cfg, { bloom: false, ao: false, depthFx: false,
        autoExposure: false, fxaa: false, blurIter: 0, extraSamples: 2 });
    }
    if (this.cfg.bloom === false) {
      this.bloomStrength = 0;
      this.mComposite.uniforms.uBloomStrength.value = 0;
    } else if (this.bloomStrength <= 0) {
      // [修复] 旧版从 bloom 关闭档（drift/ember）切回 halo 时 bloomStrength 被
      // 归零后再也没恢复 → 辉光在这条路径上永久失效。切回有 bloom 的档位时按
      // 该档默认值恢复（之后用户再调 setBloom 仍以用户值为准）。
      this.bloomStrength = t === 0 ? 0.62 : 0.52;
      this.mComposite.uniforms.uBloomStrength.value = this.bloomStrength;
    }
    // [修复] 调速器与新档对齐：预算按新档 targetFps 重算（外部显式 budgetMs 优先），
    // 样本与连击计数清零，避免拿旧档的帧时样本立刻触发一次假降档。
    const gv = this.governor;
    if (gv) {
      gv.tier = t;
      gv.budgetMs = this._optBudgetMs || (this.cfg.targetFps === 30 ? 33.3 : 16.7);
      gv.adrIndex = 0; gv.histLen = 0; gv.histPos = 0;
      gv.lowStreak = 0; gv.highStreak = 0;
    }
    this.mComposite.uniforms.uAutoExposure.value = this.cfg.autoExposure ? 1 : 0;
    this.mComposite.uniforms.uFxaa.value = this.cfg.fxaa ? 1 : 0;
    this.mComposite.uniforms.uDepthFx.value = this.cfg.depthFx ? 1 : 0;
    this.mComposite.uniforms.uChroma.value = this.cfg.chroma !== undefined ? this.cfg.chroma : (t === 0 ? 0.006 : 0.0);
    this._lumInit = 1;
    this.setSize(this.size.x, this.size.y, this.dpr);
  }
  /**
   * 渲染一帧。frameMs 供调速器使用；异常一律回退到裸渲染，流畅永远优先。
   */
  render(scene, camera, frameMs = 16.7, dt = 0.016) {
    const r = this.renderer;
    if (!this.enabled || this._fallback || !this.sceneRT) {
      r.setRenderTarget(null); r.render(scene, camera); return;
    }
    const prevAutoClear = r.autoClear;
    try {
      // [不降画质提速] 锁定时不采纳 governor 的降分辨率信号（它就是糊屏+反复
      // 重建 RT 卡顿的源头）；physChanged 仅真实旋转/缩放屏才触发，加 1px 容差
      // 防止浮点抖动导致每帧重建。
      const adrChanged = this.lockScale ? false : this.governor.tick(frameMs);
      r.getDrawingBufferSize(this._phys);
      const physChanged = Math.abs(this._phys.x - this._lastPhys.x) > 1 ||
                          Math.abs(this._phys.y - this._lastPhys.y) > 1;
      if (adrChanged || physChanged) this.setSize(this.size.x, this.size.y, this.dpr);
      this.frame++;
      this.passes = 0;
      // [低端省钱] 关掉 autoClear：只有 sceneRT 需要真清屏（颜色+深度），后面所有
      // 全屏 pass（bright/ao/blur/composite）都被全屏三角形整片覆盖，three 的自动
      // 清屏是纯浪费——旧版每帧要多写 5~8 次全屏/四分之一屏带宽。
      r.autoClear = false;
      // 1) 场景 → sceneRT（带深度）
      r.setRenderTarget(this.sceneRT);
      r.clear(true, true, false);
      r.render(scene, camera);
      this.passes++;
      const sTex = this.sceneRT.texture;
      const cu = this.mComposite.uniforms;
      // 2) 1×1 自适应曝光（ping-pong，零读回）
      if (this.cfg.autoExposure && this.lumA && this.lumB) {
        const src = this._lumFlip ? this.lumA : this.lumB;
        const dst = this._lumFlip ? this.lumB : this.lumA;
        this.mLum.uniforms.uScene.value = sTex;
        this.mLum.uniforms.uPrev.value = src.texture;
        this.mLum.uniforms.uInit.value = this._lumInit;
        this._blit(this.mLum, dst);
        cu.uLum.value = dst.texture;
        this._lumFlip ^= 1;
        this._lumInit = 0;
      } else {
        cu.uLum.value = this._dummyTex;   // 未分配的 RT 不绑 null（uAutoExposure=0，采样被跳过）
      }
      // 3) 亮度提取（1/4）—— 低档 bloom 关：整段跳过，省 2~4 次全屏 draw
      // （setBloom(0) 把权重归零时同样跳过，因为合成里的辉光分支也一起停了）
      const useBloom = this.cfg.bloom !== false && this.bloomStrength > 0 && !!this.brightRT;
      if (useBloom) {
        this.mBright.uniforms.uScene.value = sTex;
        this._blit(this.mBright, this.brightRT);
      }
      // 4) 接触遮蔽 / 边缘光（1/4，读深度）
      if (this.cfg.depthFx && this.aoRT) {
        this.mAO.uniforms.uDepth.value = this.sceneRT.depthTexture;
        this.mAO.uniforms.uNear.value = camera.near;
        this.mAO.uniforms.uFar.value = camera.far;
        this._blit(this.mAO, this.aoRT);
        cu.uAO.value = this.aoRT.texture;
      } else {
        cu.uAO.value = this._dummyTex;    // uDepthFx=0，合成里不会采样它
      }
      // 5) Kawase 模糊，交替方向（bloom 关时整段跳过）
      let src = useBloom ? this.brightRT : null;
      if (useBloom) {
        let dst = this.blurA;
        for (let i = 0; i < this.cfg.blurIter; i++) {
          this.mBlur.uniforms.uSrc.value = src.texture;
          this.mBlur.uniforms.uRadius.value = 1.0 + i * 1.6;
          this._blit(this.mBlur, dst);
          const t = src; src = dst; dst = t === this.brightRT ? this.blurB : this.brightRT;
        }
      }
      cu.uBloom.value = src ? src.texture : this._dummyTex;
      // 6) 单 pass 合成到屏幕
      cu.uScene.value = sTex;
      cu.uTime.value += dt;
      // applyPreset 改的是 renderer.toneMappingExposure，NOVA 接管色调映射后
      // 必须同步过来，否则白天/黄昏/夜晚三套预设的曝光差全部消失。
      cu.uPresetExposure.value = r.toneMappingExposure || 1.0;
      this._quadMesh.material = this.mComposite;
      r.setRenderTarget(null);
      r.render(this._quadScene, this._quadCam);
      this.passes++;
      r.autoClear = prevAutoClear;
    } catch (e) {
      this._fallback = true;
      this._err = String(e && e.message || e).slice(0, 200);
      r.autoClear = prevAutoClear;
      r.setRenderTarget(null);
      // [修复] 回退后管线再也不跑，旧版把 7 张 RT（含全分辨率 HDR sceneRT +
      // DepthTexture）一直挂在显存里。这里立刻释放，只留裸渲染。
      try { this._releaseTargets(); } catch (_) {}
      try { r.render(scene, camera); } catch (_) {}
    }
  }
  state() {
    return {
      brand: NOVA_BRAND, full: NOVA_FULL, acronym: NOVA_ACRONYM.join(' · '),
      tier: this.tier, tierName: this.cfg.name, enabled: this.enabled,
      fallback: this._fallback, error: this._err,
      rt: { w: this.size.x, h: this.size.y, bloomScale: this.cfg.bloomScale,
            hdr: this.hdr, type: this.rtType === THREE.HalfFloatType ? 'halfFloat' : 'rgba8' },
      passes: this.passes, frames: this.frame, disposed: this.disposed,
      extraSamples: this.cfg.extraSamples, fxaa: this.cfg.fxaa,
      autoExposure: this.cfg.autoExposure, depthFx: this.cfg.depthFx,
      bloom: this.cfg.bloom !== false && this.bloomStrength > 0,
      bloomStrength: this.bloomStrength, software: !!this.software,
      dpr: this.dpr, renderScale: this.cfg.renderScale,
      governor: this.governor.state(),
    };
  }
  dispose() {
    this._releaseTargets();
    for (const m of [this.mLum, this.mBright, this.mBlur, this.mAO, this.mComposite]) m.dispose();
    if (this._dummyTex) { this._dummyTex.dispose(); this._dummyTex = null; }
    this._quadGeo.dispose();
  }
}
