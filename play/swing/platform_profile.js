import { TUNING as IOS_TUNING,
         detectByUA as iosDetectByUA,
         getTuning as iosGetTuning,
         clampTuning as iosClampTuning } from './os_adapters/ios_adapter.js?v=pp1';
import { TUNING as HARMONY_TUNING } from './os_adapters/harmony_adapter.js?v=pp1';
import { TUNING as ANDROID_TUNING } from './os_adapters/android_adapter.js?v=pp1';
import { TUNING as WINDOWS_TUNING } from './os_adapters/windows_adapter.js?v=pp1';
import { TUNING as MACOS_TUNING } from './os_adapters/macos_adapter.js?v=pp1';
// platform_profile.js — 自研五平台特化适配层（iOS / HarmonyOS / Android / Windows / macOS）
// 定位：只做「平台识别 → 分档 → 给出一份平台特化 tuning 表」，不碰渲染、不碰 DPR 写入。
// 红线：
//   1) 零第三方依赖、零 DOM 硬依赖（无 document 时跳过 WebGL 探测，不影响 node 自测）。
//   2) 纯函数式：detectPlatform / getPlatformProfile / applyPlatformTuning 都不写全局状态。
//   3) applyPlatformTuning 只「收紧」不「放开」——绝不在运行时把基准档位调高，
//      避免平台层与 main.js 的 PERF 档位 / aether 动态降档互相打架。
// 数值来源（逐个读代码后对齐，不拍脑袋）：
//   · main.js PERF：full{composer,bloom,dprCap2,cull1400,msaa} / lite{dprCap1.25,cull520}
//     / min{dprCap1,cull240} / mobile{dprCap1.15,cull1100,msaa:false}
//     / mobileLow{dprCap1.0,cull620}；IS_MOBILE 判定 L296；TIER_R L2790。
//   · device_profile.js PRESETS：ios/android 1.5、wechat 1.25、desktop 1.5；tier low→DPR1.0。
//   · nova_render.js NOVA_TIERS：halo/dpr2/targetFps60、drift/dpr1.5/targetFps30、ember/dpr1.0/targetFps30。
//   · nova_chunk_policy.js TIERS：drift/mobile concurrentFetches 6、ember 2；
//     uploadBudgetMs drift 1.6 / mobile 3.0 / ember 0.8；decodeBudgetMs 2.0/6.0/0.9。
//   · fullcity_data.js resolveBudget：off / reduced(轮廓点8→4, 并发3, 延迟2500ms) / full。
//   · relief_shading.js levelForTier：桌面 0 / 手机主力 1 / 低端 2。
//   · main.js L1704 shadow ext：full 300 / lite 220 / 其它 170；mapSize full 2048 / 其它 1024。
// 版本：pp1（2026-12-16）

export const PLATFORM_PROFILE_VERSION = 'pp1';

/** 支持识别的 os 枚举（顺序即优先级：鸿蒙必须先于 Android 判） */
export const PLATFORM_IDS = Object.freeze(['ios', 'harmony', 'android', 'windows', 'macos', 'unknown']);

/** gpuTier 数值 → 名字（0 = 无信号 / 软件光栅化） */
export const GPU_TIER_NAMES = Object.freeze(['unknown', 'low', 'mid', 'high']);

/** fullcityBudget 枚举语义（与 fullcity_data.js resolveBudget 一一对应） */
export const FULLCITY_BUDGETS = Object.freeze(['off', 'reduced', 'full']);

// ---------------------------------------------------------------------------
// 一、UA / 能力解析（自研，正则表）
// ---------------------------------------------------------------------------

/** Windows NT 版本号 → 可读版本（Win11 只能靠 userAgentData.platformVersion 区分） */
const WIN_NT = Object.freeze({
  '10.0': '10', '6.3': '8.1', '6.2': '8', '6.1': '7', '6.0': 'Vista', '5.1': 'XP',
});

function majorOf(v) {
  const m = String(v == null ? '' : v).match(/(\d+)/);
  return m ? parseInt(m[1], 10) : 0;
}

/**
 * @brief 纯 UA 解析（可注入，node 可测）。
 * @param {string} ua  navigator.userAgent
 * @param {object} [opts] { maxTouchPoints, userAgentData, hasTouchDocument }
 * @return {object} { os, osVersion, osMajor, engine, browser, browserVersion, isWkWebView,
 *                    isMobile, isTablet, isWeChat, isWeChatPc, reasons }
 */
export function parseUA(ua, opts = {}) {
  const s = String(ua || '');
  const mtp = Number(opts.maxTouchPoints) || 0;
  const uad = opts.userAgentData || null;
  const uadPV = uad && uad.platformVersion ? String(uad.platformVersion) : '';
  const out = {
    ua: s, os: 'unknown', osVersion: '', osMajor: 0, engine: 'unknown',
    browser: 'unknown', browserVersion: '', isWkWebView: false,
    isMobile: false, isTablet: false, isWeChat: false, isWeChatPc: false, reasons: [],
  };
  const push = (r) => { out.reasons.push(r); };

  // ---- 微信（PC 端微信的 UA 也含 MicroMessenger，必须与手机微信分开） ----
  out.isWeChat = /MicroMessenger/i.test(s);
  out.isWeChatPc = /WindowsWechat|MacWechat/i.test(s);

  // ---- 1) HarmonyOS：UA 往往同时含 Linux/Android，必须最先判 ----
  const arkWeb = s.match(/ArkWeb\/([\d.]+)/i);
  const huaweiBrowser = s.match(/HuaweiBrowser\/([\d.]+)/i);
  const hmVer = s.match(/OpenHarmony[ \/]?([\d.]+)/i) || s.match(/HarmonyOS[ \/]?([\d.]+)/i)
             || s.match(/HarmonyOS[;)]/i) || s.match(/HarmonyOS build[ \/]?([\d.]+)/i);
  if (hmVer || arkWeb || huaweiBrowser || /OpenHarmony|HarmonyOS/i.test(s)) {
    out.os = 'harmony';
    out.osVersion = (hmVer && hmVer[1]) ? hmVer[1] : (arkWeb ? '' : '');
    out.osMajor = majorOf(out.osVersion);
    // ArkWeb = 鸿蒙自研 Web 内核（Chromium 血统但独立发行）；老机型 HuaweiBrowser 走 Blink。
    if (arkWeb) { out.engine = 'arkweb'; push('ua:ArkWeb'); }
    else if (/Chrome\//.test(s)) { out.engine = 'blink'; push('ua:HuaweiBrowser-on-blink'); }
    else { out.engine = 'webkit'; push('ua:harmony-webkit'); }
    // 与 Android 的差异：鸿蒙 UA 的 Android 版本号不可信（NEXT 已无 Android 字样），
    // 且内核由 ArkWeb 决定，因此单独成平台而不是并进 android 档。
    if (/Android/.test(s)) push('ua:harmony-with-android-token(de-prioritized)');
  }
  // ---- 2) iOS / iPadOS ----
  else if (/iPhone|iPad|iPod/i.test(s)) {
    out.os = 'ios';
    push('ua:iDevice');
    const m = s.match(/(?:iPhone OS|CPU OS)\s+(\d+)[_.](\d+)/);
    if (m) { out.osVersion = `${m[1]}.${m[2]}`; push('ua:ios-os-ver'); }
    else if ((/Version\/(\d+)/.test(s))) { out.osVersion = s.match(/Version\/(\d+(?:\.\d+)?)/)[1]; push('ua:ios-version-token'); }
    out.osMajor = majorOf(out.osVersion);
  }
  // ---- 3) iPadOS 伪装 macOS：Macintosh + 多点触控 ----
  else if (/Macintosh/.test(s) && mtp > 1) {
    out.os = 'ios';
    push('ua:ipados-masquerade(macintosh+touch)');
    const m = s.match(/Version\/(\d+(?:\.\d+)?)/);
    if (m) { out.osVersion = m[1]; push('ua:ipados-version-token'); }
    else if (uadPV) { out.osVersion = uadPV; push('uad:platformVersion'); }
    out.osMajor = majorOf(out.osVersion);
  }
  // ---- 4) Android ----
  else if (/Android/i.test(s)) {
    out.os = 'android';
    const m = s.match(/Android[ \/]?(\d+(?:\.\d+)?)/i);
    out.osVersion = m ? m[1] : '';
    out.osMajor = majorOf(out.osVersion);
    push('ua:Android');
  }
  // ---- 5) Windows ----
  else if (/Windows NT|Win64|Win32|Windows/i.test(s)) {
    out.os = 'windows';
    const m = s.match(/Windows NT (\d+\.\d+)/);
    let ver = m ? (WIN_NT[m[1]] || m[1]) : '10';
    // NT 10.0 = Win10 或 Win11：只有 UA-CLIENT-HINTS 能区分（platformVersion >= 13 → Win11）
    if (ver === '10' && uadPV && majorOf(uadPV) >= 13) { ver = '11'; push('uad:win11'); }
    out.osVersion = ver; out.osMajor = majorOf(ver);
    push('ua:Windows');
  }
  // ---- 6) macOS ----
  else if (/Macintosh|Mac OS X/i.test(s)) {
    out.os = 'macos';
    // Safari 把系统版本冻结在 10_15_7，只能用 UA-CH 拿真实版本
    const m = s.match(/Mac OS X (\d+)[_.](\d+)(?:[_.](\d+))?/);
    if (uadPV) { out.osVersion = uadPV.replace(/_/g, '.'); push('uad:macos-version'); }
    else if (m) {
      out.osVersion = `${m[1]}.${m[2]}${m[3] ? '.' + m[3] : ''}`;
      if (m[1] === '10' && m[2] === '15') push('ua:macos-version-frozen(10.15.7)');
    }
    out.osMajor = majorOf(out.osVersion);
    push('ua:macOS');
  } else {
    push('ua:unknown');
  }

  // ---- 引擎 / 浏览器（os 已定的情况下做精化） ----
  const edge = s.match(/Edg(?:e|A|iOS)?\/([\d.]+)/);
  const opera = s.match(/OPR\/([\d.]+)/);
  const crios = s.match(/CriOS\/([\d.]+)/);
  const fxios = s.match(/FxiOS\/([\d.]+)/);
  const firefox = s.match(/Firefox\/([\d.]+)/);
  const chrome = s.match(/Chrome\/([\d.]+)/);
  const safari = s.match(/Version\/([\d.]+).*Safari\//) || s.match(/Safari\/([\d.]+)/);
  const isWebView = /;\s*wv\)/i.test(s) || (/Android/.test(s) && /Version\/[\d.]+ Chrome\//.test(s));

  if (out.isWeChat) { out.browser = 'wechat'; out.browserVersion = (s.match(/MicroMessenger\/([\d.]+)/) || [])[1] || ''; }
  else if (huaweiBrowser) { out.browser = 'huawei-browser'; out.browserVersion = huaweiBrowser[1]; }
  else if (arkWeb && out.os === 'harmony') { out.browser = 'arkweb'; out.browserVersion = arkWeb[1]; }
  else if (edge) { out.browser = 'edge'; out.browserVersion = edge[1]; }
  else if (opera) { out.browser = 'opera'; out.browserVersion = opera[1]; }
  else if (crios) { out.browser = 'chrome-ios'; out.browserVersion = crios[1]; }
  else if (fxios) { out.browser = 'firefox-ios'; out.browserVersion = fxios[1]; }
  else if (firefox) { out.browser = 'firefox'; out.browserVersion = firefox[1]; }
  else if (isWebView) { out.browser = 'webview'; out.browserVersion = chrome ? chrome[1] : ''; }
  else if (chrome) { out.browser = 'chrome'; out.browserVersion = chrome[1]; }
  else if (safari) { out.browser = 'safari'; out.browserVersion = safari[1]; }

  if (out.os === 'ios') {
    out.engine = 'webkit';                       // iOS 上所有浏览器都是 WebKit
    if (out.browser === 'unknown') { out.browser = 'wkwv'; push('browser:wkwebview(no-Safari-token)'); }
    // 非 Safari 的 iOS 浏览器 = 宿主 WKWebView（微信/Chrome-iOS/Firefox-iOS 皆是）
    out.isWkWebView = out.browser !== 'safari';
  } else if (out.engine === 'unknown') {
    if (firefox && /Gecko\//.test(s)) out.engine = 'gecko';
    else if (chrome) out.engine = 'blink';
    else if (/AppleWebKit/.test(s)) out.engine = 'webkit';
  }

  // ---- 形态 ----
  const mobileToken = /Mobile|MicroMessenger/i.test(s);
  if (out.os === 'ios') {
    out.isMobile = true;
    out.isTablet = /iPad/.test(s) || (/Macintosh/.test(s) && mtp > 1);
  } else if (out.os === 'harmony' || out.os === 'android') {
    out.isMobile = true;
    out.isTablet = !mobileToken;
  } else {
    // 桌面：PC 微信不算移动端（main.js 的 isMobileUA 里 MicroMessenger 会误伤，这里更准）
    out.isMobile = !out.isWeChatPc && mobileToken && out.os === 'unknown';
    out.isTablet = false;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 二、GPU / 硬件能力探测
// ---------------------------------------------------------------------------

/**
 * @brief 自研 GPU 型号 → 厂商 + 档位（0 无信号 / 1 低 / 2 中 / 3 高）。
 * @param {string} renderer  UNMASKED_RENDERER_WEBGL 或 RENDERER
 * @param {string} [vendor]  UNMASKED_VENDOR_WEBGL
 * @return {{gpuVendor:string, gpuTier:number, gpuTierName:string, gpuModel:string}}
 */
export function classifyGpu(renderer, vendor) {
  const r = String(renderer || '');
  const v = String(vendor || '');
  const all = `${r} ${v}`;
  const mk = (gpuVendor, gpuTier, gpuModel) => ({
    gpuVendor, gpuTier, gpuTierName: GPU_TIER_NAMES[gpuTier], gpuModel: gpuModel || r || v || 'unknown',
  });
  if (!r && !v) return mk('unknown', 0, 'unknown');

  // 软件光栅化（SwiftShader / llvmpipe / Microsoft Basic Render）：任何平台都按最低档
  if (/SwiftShader|llvmpipe|Soft(ware)? ?(rasterizer|renderer)|Microsoft Basic Render|Mesa OffScreen|Apple Software Renderer/i.test(all)) {
    return mk('software', 0, 'software-rasterizer');
  }

  // ---- Apple ----
  const appleM = r.match(/Apple\s+M(\d+)/i);
  if (appleM) return mk('apple', 3, `Apple M${appleM[1]}`);           // Apple Silicon（M1..M4 统一高档）
  if (/Apple\s+(GPU|A\d\d)/i.test(all)) return mk('apple', 2, 'Apple-GPU'); // iOS 只暴露笼统 "Apple GPU"

  // ---- Qualcomm Adreno（"Adreno (TM) 750" / "Adreno 610" 两种写法） ----
  const adreno = r.match(/Adreno[^0-9]{0,8}(\d{3})/i);
  if (adreno) {
    const n = parseInt(adreno[1], 10);
    const tier = n >= 800 ? 3 : n >= 700 ? 3 : n >= 600 ? 2 : 1;
    return mk('adreno', tier, `Adreno ${n}`);
  }

  // ---- ARM Mali / Immortalis ----
  if (/Immortalis/i.test(all)) return mk('mali', 3, 'Immortalis');
  const mali = r.match(/Mali-(G|T)(\d{2,3})/i);
  if (mali) {
    const raw = mali[2];
    // "Mali-G68" 是两位缩写（= G680），"Mali-G715" 是三位。两位必须 ×10 才能对齐档位。
    const n = raw.length <= 2 ? parseInt(raw, 10) * 10 : parseInt(raw, 10);
    const tier = (mali[1].toUpperCase() === 'G' && n >= 700) ? 3 : n >= 600 ? 2 : 1;
    return mk('mali', tier, `Mali-${mali[1].toUpperCase()}${raw}`);
  }

  // ---- PowerVR ----
  if (/PowerVR/i.test(all)) return mk('powervr', 1, 'PowerVR');

  // ---- NVIDIA ----
  if (/NVIDIA|GeForce|Quadro|RTX|GTX/i.test(all)) {
    if (/RTX/i.test(all)) return mk('nvidia', 3, r);
    if (/GTX\s*(16|10)\d\d/i.test(all)) return mk('nvidia', 2, r);
    return mk('nvidia', 1, r);
  }

  // ---- AMD ----
  if (/AMD|Radeon|ATI/i.test(all)) {
    if (/Radeon\s*(RX\s*)?(6\d\d\d|7\d\d\d|9\d\d\d)|Radeon\s*Pro|Radeon\s*VII/i.test(all)) return mk('amd', 3, r);
    if (/Radeon\s*(RX\s*)?(5\d\d\d|4\d\d\d)|Vega/i.test(all)) return mk('amd', 2, r);
    return mk('amd', 1, r);                                          // APU 内建的 "AMD Radeon(TM) Graphics"
  }

  // ---- Intel ----
  if (/Intel/i.test(all)) {
    if (/Arc/i.test(all)) return mk('intel', 3, r);
    if (/Iris\s*Xe|Iris\s*Plus|Iris\s*Pro|Iris\(R\)/i.test(all)) return mk('intel', 2, r);
    return mk('intel', 1, r);                                        // UHD / HD Graphics
  }

  return mk('unknown', 0, r || v);                                   // 隐私模式拿不到型号
}

/** 探测 WebGL 能力（无 document 时返回空壳，绝不抛错） */
function probeGpuCaps(env) {
  const out = { webgl: false, renderer: '', vendor: '', maxTextureSize: 0, maxAnisotropy: 0, halfFloatColorBuffer: null };
  try {
    const doc = env && env.document;
    if (!doc || typeof doc.createElement !== 'function') return out;
    const canvas = doc.createElement('canvas');
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
    if (!gl) return out;
    out.webgl = true;
    try {
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      out.renderer = String((dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)) || '');
      out.vendor = String((dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR)) || '');
    } catch (_) { /* 隐私模式：拿不到就留空 */ }
    try { out.maxTextureSize = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || 0; } catch (_) {}
    try {
      const aniso = gl.getExtension('EXT_texture_filter_anisotropic')
        || gl.getExtension('WEBKIT_EXT_texture_filter_anisotropic')
        || gl.getExtension('MOZ_EXT_texture_filter_anisotropic');
      out.maxAnisotropy = aniso ? (Number(gl.getParameter(aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT)) || 0) : 0;
    } catch (_) {}
    try {
      // HalfFloat 渲染目标能否落地（NOVA 的 4 个全屏 RT / composer RT 都吃这个）
      const hf = gl.getExtension('EXT_color_buffer_half_float') || gl.getExtension('EXT_color_buffer_float');
      out.halfFloatColorBuffer = !!hf;
      if (gl.getExtension('WEBGL_lose_context')) gl.getExtension('WEBGL_lose_context').loseContext();
    } catch (_) { out.halfFloatColorBuffer = false; }
  } catch (_) { /* 探测失败：当作无 WebGL */ }
  return out;
}

// ---------------------------------------------------------------------------
// 三、设备分档（五因子评分，阈值按平台分组）
// ---------------------------------------------------------------------------

/**
 * @brief 五因子打分（与 device_profile.detectTier 同源，但屏幕因子改用物理像素）。
 *   内存(0-3) + 核数(0-2) + 物理像素(0-1) + GPU 档位(0-2)
 *   缺省口径与 device_profile 一致：内存拿不到按 4GB 计（+1.5），核数按 4 计（+1）。
 */
export function scoreDevice(det) {
  const mem = det.deviceMemory > 0 ? det.deviceMemory : 4;
  let s = 0;
  if (mem >= 8) s += 3; else if (mem >= 6) s += 2.2; else if (mem >= 4) s += 1.5;
  const cores = det.hardwareConcurrency > 0 ? det.hardwareConcurrency : 4;
  if (cores >= 8) s += 2; else if (cores >= 6) s += 1.5; else if (cores >= 4) s += 1;
  if (det.screen && det.screen.physPixels > 2200 * 1080) s += 1;     // 与 device_profile 的 2200×1080 阈值同源
  if (det.gpuTier >= 3) s += 2; else if (det.gpuTier === 2) s += 1;
  return Math.round(s * 10) / 10;
}

/** 平台专属阈值：iOS 没有 deviceMemory / GPU 因子，阈值必须单独定，否则永远低档 */
const CLASS_THRESHOLDS = Object.freeze({
  // iOS 特殊：Safari 不暴露 deviceMemory、GPU 只给笼统 "Apple GPU"，五因子天然偏低，
  // 阈值必须单独定，否则全部机型都会掉低档。mid 门槛压到 3.0 → iPhone XR(4.0)/15 Pro(4.0)
  // 稳定落 mid；只有 2 核老机（SE/6s 2.5）才落 low（低档才会压 DPR 到 1.0 + cull 620）。
  ios:     { high: 4.8, mid: 3.0 },
  harmony: { high: 6.5, mid: 3.5 },   // 鸿蒙偏保守：高档门槛抬高半档
  android: { high: 6.0, mid: 3.5 },
  windows: { high: 6.0, mid: 3.5 },
  macos:   { high: 6.0, mid: 3.5 },
  unknown: { high: 6.0, mid: 3.5 },
});

function classifyDevice(det, score) {
  const os = det.os;
  // 软件光栅化 / 无 GPU 信号：一律最低档
  if (det.gpuVendor === 'software') return 'low';
  if (os === 'macos') {
    // Apple Silicon 统一高配（M 系基础款也是 8 核 + 统一内存 8G 起）；Intel Mac 中高；Intel 集显老机低。
    if (det.gpuVendor === 'apple') return score >= 3 ? 'high' : 'mid';
    // Intel Mac：16G/8 核以上（score≥6）才给 mid，其它（集显薄本）落 low → 关 bloom/MSAA
    return score >= 6 ? 'mid' : 'low';
  }
  if (os === 'ios') {
    const t = CLASS_THRESHOLDS.ios;
    return score >= t.high ? 'high' : score >= t.mid ? 'mid' : 'low';
  }
  if (os === 'unknown') return 'mid';                                // 未知兜底：中档保守
  const t = CLASS_THRESHOLDS[os] || CLASS_THRESHOLDS.unknown;
  return score >= t.high ? 'high' : score >= t.mid ? 'mid' : 'low';
}

// ---------------------------------------------------------------------------
// 四、detectPlatform(env)
// ---------------------------------------------------------------------------

/**
 * @brief 平台探测（输入可注入，默认 globalThis）。
 * @param {object} [env] 浏览器环境下传 globalThis；测试时传
 *        { navigator:{userAgent,maxTouchPoints,deviceMemory,hardwareConcurrency,userAgentData,gpu}, screen:{width,height}, devicePixelRatio, document? }
 * @param {object} [opts] { probeWebGL:boolean=true }
 * @return {object} 探测结果（见下）
 */
export function detectPlatform(env = globalThis, opts = {}) {
  const e = env || {};
  // 兼容「直接传一个 navigator 样对象」
  const nav = e.navigator || (typeof e.userAgent === 'string' ? e : {});
  const ua = String(nav.userAgent || '');
  const mtp = Number(nav.maxTouchPoints) || 0;
  const uadRaw = nav.userAgentData || null;
  const uad = uadRaw ? {
    present: true,
    mobile: !!uadRaw.mobile,
    platform: uadRaw.platform || '',
    platformVersion: uadRaw.platformVersion || '',
    brands: Array.isArray(uadRaw.brands) ? uadRaw.brands.map(b => `${b.brand || ''} ${b.version || ''}`.trim()) : [],
  } : { present: false, mobile: false, platform: '', platformVersion: '', brands: [] };

  const uaInfo = parseUA(ua, { maxTouchPoints: mtp, userAgentData: uad.present ? uad : null });

  const dpr = Number(e.devicePixelRatio) || 1;
  const scr = e.screen || {};
  const sw = Number(scr.width) || 0;
  const sh = Number(scr.height) || 0;

  const caps = (opts.probeWebGL === false) ? { webgl: false, renderer: '', vendor: '', maxTextureSize: 0, maxAnisotropy: 0, halfFloatColorBuffer: null }
                                           : probeGpuCaps(e);
  const gpu = classifyGpu(caps.renderer, caps.vendor);
  // iOS / Apple Silicon 一律 Apple GPU（WKWebView 隐私模式下可能拿不到 renderer 字符串）。
  const isAppleGPU = gpu.gpuVendor === 'apple' || uaInfo.os === 'ios'
    || (uaInfo.os === 'macos' && /Apple/i.test(caps.renderer));
  // 苹果平台拿不到具体型号（只有笼统 "Apple GPU"）甚至探测不到（node/隐私模式）时，
  // 统一按 mid(2) 记 GPU 档 —— 与 device_profile 的「iOS 不参与 GPU 加分」同向：
  // 既不因探测失败把苹果机误判低端，也不给它满档 3。
  if (isAppleGPU && gpu.gpuTier === 0) { gpu.gpuTier = 2; gpu.gpuTierName = GPU_TIER_NAMES[2]; }

  const det = {
    ua,
    os: uaInfo.os,
    osVersion: uaInfo.osVersion || '',
    osMajor: uaInfo.osMajor || 0,
    engine: uaInfo.engine,
    browser: uaInfo.browser,
    browserVersion: uaInfo.browserVersion || '',
    isMobile: !!uaInfo.isMobile,
    isMobileUA: !!uaInfo.isMobile,             // 与 main.js PERF.isMobileUA 同名别名
    isTablet: !!uaInfo.isTablet,
    isWkWebView: !!uaInfo.isWkWebView,
    isWeChat: !!uaInfo.isWeChat,
    isWeChatPc: !!uaInfo.isWeChatPc,
    isAppleGPU: !!isAppleGPU,
    gpuVendor: isAppleGPU ? 'apple' : gpu.gpuVendor,
    gpuRenderer: caps.renderer || '',
    gpuVendorString: caps.vendor || '',
    gpuModel: gpu.gpuModel,
    gpuTier: gpu.gpuTier,
    gpuTierName: gpu.gpuTierName,
    deviceMemory: Number(nav.deviceMemory) || 0,
    hardwareConcurrency: Number(nav.hardwareConcurrency) || 0,
    devicePixelRatio: dpr,
    maxTouchPoints: mtp,
    screen: {
      width: sw, height: sh,
      physWidth: Math.round(sw * dpr), physHeight: Math.round(sh * dpr),
      physPixels: Math.round(sw * dpr * sh * dpr),
    },
    userAgentData: uad,
    webgpu: !!(nav.gpu && typeof nav.gpu.requestAdapter === 'function'),
    caps: {
      webgl: !!caps.webgl,
      maxTextureSize: caps.maxTextureSize || 0,
      maxAnisotropy: caps.maxAnisotropy || 0,
      halfFloatColorBuffer: caps.halfFloatColorBuffer,
    },
    reasons: uaInfo.reasons.slice(),
  };
  // [pp1-debug] 手动强制平台档位（仅在 Mac 上调试其它平台调优时用）：
  //   URL ?plat=android|harmony|ios|windows|macos|unknown，或 opts.forceOs。
  //   只改 tuning 选用的平台表，不改变 caps/GPU/内存等真实探测结果。
  try {
    const ls = (env && env.location && env.location.search) || '';
    const m = /[?&]plat=([a-z]+)/i.exec(String(ls));
    const forced = String((opts && opts.forceOs) || (m && m[1]) || '').toLowerCase();
    if (forced && PLATFORM_IDS.includes(forced)) { det.os = forced; det.osForced = true; }
  } catch (_) { /* 调试口失败不影响正常探测 */ }
  det.score = scoreDevice(det);
  det.deviceClass = classifyDevice(det, det.score);
  return det;
}

// ---------------------------------------------------------------------------
// 五、平台特化 tuning 表（每平台 × 低/中/高）
// ---------------------------------------------------------------------------
// 字段口径：
//   dprCap                 渲染像素比上限（对齐 main.js PERF.dprCap / applyRenderScale 单点）
//   maxTextureSize         单张贴图边长上限提示（对齐 main.js TEX_SAFE_MAX）
//   anisotropy             各向异性上限（对齐 main.js ANISO_CAP，默认 16）
//   shadowMapSize/shadowExt 太阳阴影贴图边长 / 正交范围（对齐 main.js L1704-1706）
//   prefersBloom/AO        该平台档位是否「值得」开辉光 / 接触遮蔽（NOVA_TIERS bloom/ao）
//   msaaSamples            canvas antialias + composer RT 采样数（main.js L215 / L4496）
//   chunkConcurrency       区块拉取并发（nova_chunk_policy concurrentFetches / urban_full）
//   chunkUploadQuota       每帧 GPU 上传时间预算 ms（nova_chunk_policy uploadBudgetMs）
//   decodeBudgetMs         每帧 JSON 解码预算 ms（nova_chunk_policy decodeBudgetMs）
//   streamRadius           流送/剔除半径 m（main.js PERF.cull + TIER_R）
//   targetFps              目标帧率（mobile 30 锁 / desktop 60；nova_render NOVA_TIERS.targetFps）
//   halfFloatPolicy        'always' | 'probe' | 'never' → 解析成 halfFloatAllowed
//   workerBudget           常驻 Worker 上限（fullcity worker + 解码 worker 池）
//   fullcityBudget         off / reduced / full（fullcity_data.resolveBudget 三态）
//   fullcityOutlinePoints  reduced 档轮廓点 8→4；full 8；off 0
//   fullcityDelayMs        reduced 档延后启动 2500ms
//   composerAllowed        是否值得挂后处理 composer（main.js L4771 用 PERF.composer）
//   fxaaAllowed            NOVA FXAA 级复用（NOVA_TIERS[0].fxaa）
//   logDepthAllowed        对数深度缓冲（main.js L222，Apple GPU 上关掉保 early-Z）
//   reliefLevel            立体贴图层级 0 桌面 / 1 手机主力 / 2 低端（relief_shading.levelForTier）
//   vramCapMB              显存硬上限提示 MB（main.js VRAM_BUDGET_MB 的 min(probe||96, 512) 来源）
//   memoryBudgetMB         WebContent 进程总内存预算 MB（仅 iOS 给出；0 = 未知/not capped）
//   textureTier            贴图边长档（字符串，与 maxTextureSize 一致）
//   fogDistanceCap / fogDensityFloor  雾距上限 m / FogExp2 密度下限（0 = 平台不施加）
//   thermalPolicy / thermalFpsCap / thermalFpsFloor / thermalDegradeAfterMs / thermalRecoverAfterMs
//                         持续低帧后的降频/恢复策略（仅 iOS 给出）
const TUNING_DEFAULTS = Object.freeze({
  dprCap: 1.25, maxTextureSize: 1024, anisotropy: 8,
  shadowMapSize: 1024, shadowExt: 220,
  prefersBloom: false, prefersAO: false, msaaSamples: 0,
  chunkConcurrency: 4, chunkUploadQuota: 1.6, decodeBudgetMs: 2.0,
  streamRadius: 1100, targetFps: 30,
  halfFloatPolicy: 'probe', halfFloatAllowed: false,
  workerBudget: 2, fullcityBudget: 'reduced', fullcityOutlinePoints: 4, fullcityDelayMs: 2500,
  composerAllowed: false, fxaaAllowed: false, logDepthAllowed: false,
  reliefLevel: 1, vramCapMB: 0,
  memoryBudgetMB: 0, textureTier: '', fogDistanceCap: 0, fogDensityFloor: 0,
  thermalPolicy: 'none', thermalFpsCap: 0, thermalFpsFloor: 0,
  thermalDegradeAfterMs: 0, thermalRecoverAfterMs: 0,
});

/**
 * 平台特化表（低/中/高三档）。
 * 桌面（windows/macos）三档默认值对齐 main.js 的 full 档：dprCap 2 / cull 1400 /
 * shadow 2048+300m / msaa 4 / composer+bloom 开，保证「桌面零变化」这一既有红线。
 */
const UNKNOWN_TUNING = Object.freeze({
  low: {
    dprCap: 1,
    maxTextureSize: 512,
    anisotropy: 4,
    shadowMapSize: 512,
    shadowExt: 170,
    prefersBloom: false,
    prefersAO: false,
    msaaSamples: 0,
    chunkConcurrency: 2,
    chunkUploadQuota: 1,
    decodeBudgetMs: 1,
    streamRadius: 620,
    targetFps: 30,
    halfFloatPolicy: "probe",
    workerBudget: 1,
    fullcityBudget: "off",
    fullcityOutlinePoints: 0,
    fullcityDelayMs: 0,
    composerAllowed: true,
    fxaaAllowed: true,
    logDepthAllowed: true,
    reliefLevel: 1,
    vramCapMB: 0
  },
  mid: {
    dprCap: 1.25,
    maxTextureSize: 1024,
    anisotropy: 8,
    shadowMapSize: 1024,
    shadowExt: 220,
    prefersBloom: true,
    prefersAO: false,
    msaaSamples: 2,
    chunkConcurrency: 4,
    chunkUploadQuota: 1.6,
    decodeBudgetMs: 2,
    streamRadius: 1100,
    targetFps: 60,
    halfFloatPolicy: "probe",
    workerBudget: 2,
    fullcityBudget: "reduced",
    fullcityOutlinePoints: 4,
    fullcityDelayMs: 2500,
    composerAllowed: true,
    fxaaAllowed: true,
    logDepthAllowed: true,
    reliefLevel: 0,
    vramCapMB: 0
  },
  high: {
    dprCap: 1.5,
    maxTextureSize: 1024,
    anisotropy: 8,
    shadowMapSize: 1024,
    shadowExt: 220,
    prefersBloom: true,
    prefersAO: false,
    msaaSamples: 2,
    chunkConcurrency: 6,
    chunkUploadQuota: 2,
    decodeBudgetMs: 2.4,
    streamRadius: 1100,
    targetFps: 60,
    halfFloatPolicy: "probe",
    workerBudget: 2,
    fullcityBudget: "reduced",
    fullcityOutlinePoints: 4,
    fullcityDelayMs: 2500,
    composerAllowed: true,
    fxaaAllowed: true,
    logDepthAllowed: true,
    reliefLevel: 0,
    vramCapMB: 0
  }
});
export const PLATFORM_TUNING = Object.freeze({
  ios: IOS_TUNING,
  harmony: HARMONY_TUNING,
  android: ANDROID_TUNING,
  windows: WINDOWS_TUNING,
  macos: MACOS_TUNING,
  unknown: UNKNOWN_TUNING,
});

const PLATFORM_NOTES = Object.freeze({
  ios: 'WKWebView 内存 300-500MB 上限：DPR≤1.15、无 MSAA、无 composer/bloom、HalfFloat 必须探测、低档不建全量 worker（fullcity off/reduced）',
  harmony: 'ArkWeb 内核碎片化：整体保守（无 MSAA/AO/HalfFloat 默认关），高档门槛抬高半档，按 deviceMemory 分档',
  android: '按 GPU 品牌（Adreno/Mali/PowerVR）+ deviceMemory 分档；旗舰档才给 bloom/composer 许可，DPR 上限 1.5（实测按 1.15 收）',
  windows: '满配：DPR 上限 2、2048 纹理/阴影、bloom+AO、MSAA 4、半数以上 8+ 核 → 并发 8~10',
  macos: 'Apple Silicon 高配（Retina DPR≤2 + 2048 + bloom/AO）；Intel Mac 中高；Intel 集显低档关 bloom/MSAA',
  unknown: 'UA 无法识别：不关后处理，只收紧 DPR/纹理，固定 mid 档',
});

// ---------------------------------------------------------------------------
// 六、getPlatformProfile(env)
// ---------------------------------------------------------------------------

function resolveHalfFloat(policy, capsHF) {
  if (policy === 'always') return true;
  if (policy === 'never') return false;
  return capsHF === true;                 // 'probe'：拿不到能力信号 → 保守 false
}

/**
 * @brief 组装平台特化配置。
 * @param {object} [env] 见 detectPlatform
 * @param {object} [opts] { probeWebGL, detect }（可传已算好的 detect 结果避免重复探测）
 * @return {object} { os, osVersion, engine, browser, isMobile, isAppleGPU, gpuVendor, gpuTier,
 *                    deviceClass, tuning:{...}, detect:{...}, notes, version }
 */
export function getPlatformProfile(env = globalThis, opts = {}) {
  const det = opts.detect || detectPlatform(env, opts);
  const table = PLATFORM_TUNING[det.os] || PLATFORM_TUNING.unknown;
  const deviceClass = table[det.deviceClass] ? det.deviceClass : 'mid';
  const cell = table[deviceClass] || table.mid;
  const tuning = { ...TUNING_DEFAULTS, ...cell };

  // 硬件能力封顶：探测到的 GPU 上限比表里低时按硬件走（不虚标）
  if (det.caps && det.caps.maxTextureSize > 0) tuning.maxTextureSize = Math.min(tuning.maxTextureSize, det.caps.maxTextureSize);
  if (det.caps && det.caps.maxAnisotropy > 0) tuning.anisotropy = Math.min(tuning.anisotropy, det.caps.maxAnisotropy);
  tuning.halfFloatAllowed = resolveHalfFloat(tuning.halfFloatPolicy, det.caps ? det.caps.halfFloatColorBuffer : null);

  return {
    version: PLATFORM_PROFILE_VERSION,
    os: det.os,
    osVersion: det.osVersion,
    osMajor: det.osMajor,
    engine: det.engine,
    browser: det.browser,
    browserVersion: det.browserVersion,
    isMobile: det.isMobile,
    isMobileUA: det.isMobile,
    isTablet: det.isTablet,
    isWkWebView: det.isWkWebView,
    isAppleGPU: det.isAppleGPU,
    gpuVendor: det.gpuVendor,
    gpuRenderer: det.gpuRenderer,
    gpuTier: det.gpuTier,
    gpuTierName: det.gpuTierName,
    deviceClass,
    deviceScore: det.score,
    deviceMemory: det.deviceMemory,
    hardwareConcurrency: det.hardwareConcurrency,
    devicePixelRatio: det.devicePixelRatio,
    maxTouchPoints: det.maxTouchPoints,
    screen: det.screen,
    userAgentData: det.userAgentData,
    webgpu: det.webgpu,
    caps: det.caps,
    tuning,
    notes: PLATFORM_NOTES[det.os] || PLATFORM_NOTES.unknown,
    detect: det,
  };
}

/**
 * @brief 一行摘要（给 console 日志 / 调试面板用）。
 */
export function formatProfileSummary(p) {
  if (!p) return '[platform] null';
  const t = p.tuning || {};
  return `[platform] os=${p.os}${p.osVersion ? '/' + p.osVersion : ''} engine=${p.engine} browser=${p.browser}`
    + ` gpu=${p.gpuVendor}(${p.gpuTierName}) class=${p.deviceClass} score=${p.deviceScore}`
    + ` dprCap=${t.dprCap} tex=${t.maxTextureSize} aniso=${t.anisotropy} shadow=${t.shadowMapSize}/${t.shadowExt}`
    + ` msaa=${t.msaaSamples} cull=${t.streamRadius} fps=${t.targetFps}`
    + ` bloom=${t.prefersBloom} ao=${t.prefersAO} halfFloat=${t.halfFloatAllowed}`
    + ` fullcity=${t.fullcityBudget} worker=${t.workerBudget}`;
}

// ---------------------------------------------------------------------------
// 七、applyPlatformTuning（纯函数，只收紧不放开）
// ---------------------------------------------------------------------------

/**
 * cull（剔除/流送半径）的收紧幅度上限：最多收到基准值的 70%。
 * 依据 main.js 的历史结论（L164 注释）：cull 从 1100 收到 700 会把 1208m 的真实城市圈
 * 砍掉 4 成 → 视野外全是空地。平台层绝不能把「mobile 1100」直接压到「mobileLow 620」。
 */
export const CULL_FLOOR_RATIO = 0.7;

/**
 * @brief 把平台特化 tuning 叠加到基准 PERF 对象上。
 *   · 纯函数：不改 targetPerf，返回新对象（浅拷贝 + 调整）。
 *   · 只收紧：dprCap / cull 取 min；bloom / composer / msaa 取「基准为真且平台允许」。
 *     因此桌面 full 档（dprCap 2 / cull 1400）在 windows high 下完全不变，
 *     也不会把 mobile 档的 1.15 抬回 1.5。
 *   · 额外写入平台只读字段（platform / platformClass / platformTuning）与差异记录
 *     platformDiff，便于 window.__mcPerf 调试；不动任何既有字段语义。
 * @param {object} targetPerf 基准档位（main.js 的 PERF 候选对象）
 * @param {object} profile    getPlatformProfile() 的结果
 * @param {object} [opts]     { allowRaise:boolean=false }
 * @return {object} 新的 perf 对象
 */
export function applyPlatformTuning(targetPerf, profile, opts = {}) {
  const base = Object.assign({}, targetPerf || {});
  if (!profile || !profile.tuning) return base;
  const t = profile.tuning;
  const allowRaise = opts.allowRaise === true;
  const diff = {};
  const set = (k, v) => {
    if (base[k] === v) return;
    diff[k] = [base[k], v];
    base[k] = v;
  };

  // --- 数值型：dprCap / cull ---
  if (Number.isFinite(t.dprCap)) {
    const cur = Number.isFinite(base.dprCap) ? base.dprCap : t.dprCap;
    set('dprCap', allowRaise ? t.dprCap : Math.min(cur, t.dprCap));
  }
  if (Number.isFinite(t.streamRadius) && Number.isFinite(base.cull)) {
    let next = allowRaise ? t.streamRadius : Math.min(base.cull, t.streamRadius);
    if (!allowRaise) {
      // 收紧幅度封顶：不低于基准的 70%（防「城市空」回归，见 CULL_FLOOR_RATIO 注释）
      const floor = Math.round(base.cull * (Number.isFinite(opts.cullFloorRatio) ? opts.cullFloorRatio : CULL_FLOOR_RATIO));
      next = Math.max(next, Math.min(base.cull, floor));
    }
    set('cull', next);
  }

  // --- 布尔型：只从「开」收紧到「关」，绝不反向打开 ---
  if (typeof t.prefersBloom === 'boolean' && base.bloom === true && t.prefersBloom === false) set('bloom', false);
  if (typeof t.composerAllowed === 'boolean' && base.composer === true && t.composerAllowed === false) set('composer', false);
  if (t.msaaSamples === 0 && base.msaa === true) set('msaa', false);

  // --- [t33] iOS 适配器三处调用：UA 复核 → 取档 → 实测能力夹取 ---
  // detectByUA 用来挡住「?plat=ios 调试强制」/桌面触屏被误当 iOS 的情况；
  // getTuning + clampTuning 得到的值只允许比 profile.tuning 更严（取 min / 关掉），
  // 非 iOS、UA 不匹配的强制档位完全跳过这一段（既不新增字段也不改数值）。
  let effTuning = t;
  if (profile.os === 'ios') {
    const det = profile.detect || {};
    const ua = det.ua || profile.userAgent || '';
    const mtp = Number.isFinite(det.maxTouchPoints) ? det.maxTouchPoints
      : (Number.isFinite(profile.maxTouchPoints) ? profile.maxTouchPoints : 0);
    if (iosDetectByUA(ua, { maxTouchPoints: mtp })) {
      const caps = det.caps || profile.caps || null;
      const ios = iosClampTuning(iosGetTuning(profile.deviceClass), caps);
      effTuning = Object.assign({}, t);
      const tighten = (k, v) => {
        if (!Number.isFinite(v)) return;
        const cur = effTuning[k];
        const next = Number.isFinite(cur) ? Math.min(cur, v) : v;
        if (cur !== next) { diff['platformTuning.' + k] = [cur, next]; effTuning[k] = next; }
      };
      const relaxLate = (k, v) => {   // 数值越大越严的字段（雾密度下限 / 恢复等待）
        if (!Number.isFinite(v)) return;
        const cur = effTuning[k];
        const next = Number.isFinite(cur) ? Math.max(cur, v) : v;
        if (cur !== next) { diff['platformTuning.' + k] = [cur, next]; effTuning[k] = next; }
      };
      for (const k of ['dprCap', 'maxTextureSize', 'anisotropy', 'vramCapMB', 'memoryBudgetMB',
                       'fogDistanceCap', 'targetFps', 'thermalFpsCap', 'thermalFpsFloor',
                       'thermalDegradeAfterMs']) tighten(k, ios[k]);
      relaxLate('fogDensityFloor', ios.fogDensityFloor);
      relaxLate('thermalRecoverAfterMs', ios.thermalRecoverAfterMs);
      if (ios.composerAllowed === false) effTuning.composerAllowed = false;
      if (ios.prefersBloom === false) effTuning.prefersBloom = false;
      if (ios.msaaSamples === 0) effTuning.msaaSamples = 0;
      if (ios.logDepthAllowed === false) effTuning.logDepthAllowed = false;
      if (ios.halfFloatAllowed === false) effTuning.halfFloatAllowed = false;
      // 硬件 caps 把 iOS 的 DPR 夹得更低时，PERF 本身也要跟着收紧（绝不放开）
      if (Number.isFinite(effTuning.dprCap)
          && (!Number.isFinite(base.dprCap) || effTuning.dprCap < base.dprCap)) {
        set('dprCap', effTuning.dprCap);
      }
    }
  }

  // --- 新增只读平台字段（不覆盖既有字段） ---
  base.platform = profile.os;
  base.platformClass = profile.deviceClass;
  base.platformTuning = effTuning;
  base.platformDiff = diff;
  return base;
}

// ---------------------------------------------------------------------------
// 八、selfTest()
// ---------------------------------------------------------------------------

const SAMPLE_UA = Object.freeze({
  ios_iphone_safari: {
    navigator: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1', maxTouchPoints: 5, hardwareConcurrency: 6 },
    screen: { width: 393, height: 852 }, devicePixelRatio: 3,
    expect: { os: 'ios', engine: 'webkit', browser: 'safari', isMobile: true, isWkWebView: false, osVersion: '17.5' },
  },
  ios_wkwv: {
    navigator: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148', maxTouchPoints: 5, hardwareConcurrency: 6 },
    screen: { width: 414, height: 896 }, devicePixelRatio: 2,
    expect: { os: 'ios', engine: 'webkit', browser: 'wkwv', isMobile: true, isWkWebView: true },
  },
  ipados_masquerade: {
    navigator: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15', maxTouchPoints: 5, hardwareConcurrency: 8 },
    screen: { width: 1024, height: 1366 }, devicePixelRatio: 2,
    expect: { os: 'ios', engine: 'webkit', browser: 'safari', isMobile: true, isTablet: true },
  },
  macos_safari: {
    navigator: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15', maxTouchPoints: 0, hardwareConcurrency: 10, deviceMemory: 8 },
    screen: { width: 1440, height: 900 }, devicePixelRatio: 2,
    document: null,
    expect: { os: 'macos', engine: 'webkit', browser: 'safari', isMobile: false },
  },
  harmony_next_arkweb: {
    navigator: { userAgent: 'Mozilla/5.0 (Phone; OpenHarmony 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.0.0 Safari/537.36 ArkWeb/4.1.6.1 Mobile', maxTouchPoints: 10, hardwareConcurrency: 8 },
    screen: { width: 384, height: 832 }, devicePixelRatio: 3,
    expect: { os: 'harmony', engine: 'arkweb', browser: 'arkweb', isMobile: true },
  },
  harmony_huawei_browser: {
    navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 12; NOH-AN00; HMSCore 6.11.0.302) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/99.0.4844.88 HuaweiBrowser/14.0.5.302 Mobile Safari/537.36', maxTouchPoints: 10, hardwareConcurrency: 8, deviceMemory: 8 },
    screen: { width: 360, height: 800 }, devicePixelRatio: 3,
    expect: { os: 'harmony', engine: 'blink', browser: 'huawei-browser', isMobile: true },
  },
  android_chrome: {
    navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 14; SM-S928B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36', maxTouchPoints: 10, hardwareConcurrency: 8, deviceMemory: 8 },
    screen: { width: 412, height: 915 }, devicePixelRatio: 3,
    expect: { os: 'android', engine: 'blink', browser: 'chrome', isMobile: true, osVersion: '14' },
  },
  android_webview: {
    navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 10; Redmi 9A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/101.0.4951.61 Mobile Safari/537.36', maxTouchPoints: 5, hardwareConcurrency: 4, deviceMemory: 2 },
    screen: { width: 360, height: 800 }, devicePixelRatio: 2,
    expect: { os: 'android', engine: 'blink', browser: 'webview', isMobile: true },
  },
  android_firefox: {
    navigator: { userAgent: 'Mozilla/5.0 (Android 14; Mobile; rv:128.0) Gecko/128.0 Firefox/128.0', maxTouchPoints: 5, hardwareConcurrency: 8, deviceMemory: 4 },
    screen: { width: 412, height: 915 }, devicePixelRatio: 2.6,
    expect: { os: 'android', engine: 'gecko', browser: 'firefox', isMobile: true },
  },
  windows_edge_win11: {
    navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0', maxTouchPoints: 0, hardwareConcurrency: 16, deviceMemory: 8, userAgentData: { mobile: false, platform: 'Windows', platformVersion: '15.0.0', brands: [{ brand: 'Microsoft Edge', version: '126' }] } },
    screen: { width: 2560, height: 1440 }, devicePixelRatio: 1,
    expect: { os: 'windows', osVersion: '11', engine: 'blink', browser: 'edge', isMobile: false },
  },
  windows_chrome_win10: {
    navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36', maxTouchPoints: 0, hardwareConcurrency: 8, deviceMemory: 8 },
    screen: { width: 1920, height: 1080 }, devicePixelRatio: 1.25,
    expect: { os: 'windows', osVersion: '10', engine: 'blink', browser: 'chrome', isMobile: false },
  },
  windows_wechat_pc: {
    navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/81.0.4044.138 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) WindowsWechat(0x63090a13)', maxTouchPoints: 0, hardwareConcurrency: 8, deviceMemory: 8 },
    screen: { width: 1920, height: 1080 }, devicePixelRatio: 1,
    expect: { os: 'windows', browser: 'wechat', isMobile: false, isWeChatPc: true },
  },
  windows7_chrome: {
    navigator: { userAgent: 'Mozilla/5.0 (Windows NT 6.1; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/109.0.0.0 Safari/537.36', maxTouchPoints: 0, hardwareConcurrency: 4, deviceMemory: 4 },
    screen: { width: 1366, height: 768 }, devicePixelRatio: 1,
    expect: { os: 'windows', osVersion: '7', engine: 'blink', browser: 'chrome', isMobile: false },
  },
  ios_wechat: {
    navigator: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.44(0x18002c2f) NetType/WIFI Language/zh_CN', maxTouchPoints: 5, hardwareConcurrency: 6 },
    screen: { width: 390, height: 844 }, devicePixelRatio: 3,
    expect: { os: 'ios', engine: 'webkit', browser: 'wechat', isMobile: true, isWkWebView: true },
  },
  android_wechat: {
    navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 13; 2211133C Build/TKQ1.220905.001; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/116.0.0.0 Mobile Safari/537.36 MicroMessenger/8.0.44.2502(0x28002C35) WeChat/arm64', maxTouchPoints: 10, hardwareConcurrency: 8, deviceMemory: 8 },
    screen: { width: 393, height: 873 }, devicePixelRatio: 3,
    expect: { os: 'android', engine: 'blink', browser: 'wechat', isMobile: true, isWkWebView: false },
  },
  macos_chrome: {
    navigator: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36', maxTouchPoints: 0, hardwareConcurrency: 12, deviceMemory: 8, userAgentData: { mobile: false, platform: 'macOS', platformVersion: '14.5.0', brands: [] } },
    screen: { width: 1512, height: 982 }, devicePixelRatio: 2,
    expect: { os: 'macos', osVersion: '14.5.0', engine: 'blink', browser: 'chrome', isMobile: false },
  },
  unknown_curl: {
    navigator: { userAgent: 'curl/8.4.0' }, screen: { width: 0, height: 0 }, devicePixelRatio: 1,
    expect: { os: 'unknown', isMobile: false },
  },
});

const GPU_SAMPLES = Object.freeze([
  ['Apple M2', 'Apple', { gpuVendor: 'apple', gpuTier: 3 }],
  ['Apple GPU', 'Apple Inc.', { gpuVendor: 'apple', gpuTier: 2 }],
  ['Adreno (TM) 750', 'Qualcomm', { gpuVendor: 'adreno', gpuTier: 3 }],
  ['Adreno (TM) 610', 'Qualcomm', { gpuVendor: 'adreno', gpuTier: 2 }],
  ['Adreno (TM) 505', 'Qualcomm', { gpuVendor: 'adreno', gpuTier: 1 }],
  ['Mali-G715', 'ARM', { gpuVendor: 'mali', gpuTier: 3 }],
  ['Mali-G68', 'ARM', { gpuVendor: 'mali', gpuTier: 2 }],
  ['Mali-G52', 'ARM', { gpuVendor: 'mali', gpuTier: 1 }],
  ['PowerVR Rogue GE8320', 'Imagination Technologies', { gpuVendor: 'powervr', gpuTier: 1 }],
  ['ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11)', 'Google Inc.', { gpuVendor: 'intel', gpuTier: 1 }],
  ['ANGLE (Intel, Intel(R) Iris(R) Xe Graphics)', 'Google Inc.', { gpuVendor: 'intel', gpuTier: 2 }],
  ['ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11)', 'Google Inc.', { gpuVendor: 'nvidia', gpuTier: 3 }],
  ['ANGLE (NVIDIA, NVIDIA GeForce GTX 1650 Direct3D11)', 'Google Inc.', { gpuVendor: 'nvidia', gpuTier: 2 }],
  ['ANGLE (AMD, AMD Radeon RX 6700 XT Direct3D11)', 'Google Inc.', { gpuVendor: 'amd', gpuTier: 3 }],
  ['ANGLE (AMD, AMD Radeon(TM) Graphics)', 'Google Inc.', { gpuVendor: 'amd', gpuTier: 1 }],
  ['Google SwiftShader', 'Google Inc.', { gpuVendor: 'software', gpuTier: 0 }],
  ['', '', { gpuVendor: 'unknown', gpuTier: 0 }],
]);

/**
 * @brief 自测：样例 UA 识别 / 表结构合法性 / 平台红线 / applyPlatformTuning 收紧语义。
 * @return {{ok:boolean,total:number,passed:number,failed:number,failures:string[],results:{name:string,ok:boolean,detail:string}[]}}
 */
export function selfTest() {
  const results = [];
  const check = (name, ok, detail) => { results.push({ name, ok: !!ok, detail: String(detail == null ? '' : detail) }); };

  // 1) 样例 UA 识别
  for (const [name, env] of Object.entries(SAMPLE_UA)) {
    const det = detectPlatform(env, { probeWebGL: false });
    for (const [k, v] of Object.entries(env.expect)) {
      check(`${name}.${k}`, det[k] === v, `got=${JSON.stringify(det[k])} want=${JSON.stringify(v)}`);
    }
  }

  // 2) 各平台都能产出合法 tuning
  const LEGAL = {
    dprCap: (v) => Number.isFinite(v) && v > 0 && v <= 3,
    maxTextureSize: (v) => [256, 512, 1024, 2048, 4096].includes(v),
    anisotropy: (v) => [1, 2, 4, 8, 16].includes(v),
    shadowMapSize: (v) => [256, 512, 1024, 2048, 4096].includes(v),
    shadowExt: (v) => Number.isFinite(v) && v >= 100 && v <= 400,
    msaaSamples: (v) => [0, 2, 4].includes(v),
    chunkConcurrency: (v) => Number.isFinite(v) && v >= 1 && v <= 16,
    chunkUploadQuota: (v) => Number.isFinite(v) && v > 0 && v <= 4,
    decodeBudgetMs: (v) => Number.isFinite(v) && v > 0 && v <= 8,
    streamRadius: (v) => Number.isFinite(v) && v >= 300 && v <= 2200,
    targetFps: (v) => [30, 60, 90, 120].includes(v),
    workerBudget: (v) => Number.isInteger(v) && v >= 0 && v <= 8,
    fullcityOutlinePoints: (v) => [0, 4, 8].includes(v),
    reliefLevel: (v) => [0, 1, 2].includes(v),
    prefersBloom: (v) => typeof v === 'boolean',
    prefersAO: (v) => typeof v === 'boolean',
    // 表里存的是策略（halfFloatPolicy）；halfFloatAllowed 是 getPlatformProfile 解析后的结果
    halfFloatPolicy: (v) => ['always', 'probe', 'never'].includes(v),
    composerAllowed: (v) => typeof v === 'boolean',
  };
  for (const os of PLATFORM_IDS) {
    for (const cls of ['low', 'mid', 'high']) {
      const cell = PLATFORM_TUNING[os] && PLATFORM_TUNING[os][cls];
      check(`table.${os}.${cls}.exists`, !!cell, cell ? 'ok' : 'missing');
      if (!cell) continue;
      for (const [k, fn] of Object.entries(LEGAL)) {
        check(`table.${os}.${cls}.${k}`, fn(cell[k]), `value=${JSON.stringify(cell[k])}`);
      }
      check(`table.${os}.${cls}.fullcityBudget`,
        FULLCITY_BUDGETS.includes(cell.fullcityBudget), `value=${cell.fullcityBudget}`);
    }
    // 档位单调：high 的 DPR 上限不得低于 low；并发/上传预算不得递减
    const low = PLATFORM_TUNING[os].low, high = PLATFORM_TUNING[os].high;
    check(`table.${os}.monotonic`, high.dprCap >= low.dprCap
      && high.chunkConcurrency >= low.chunkConcurrency
      && high.chunkUploadQuota >= low.chunkUploadQuota
      && high.streamRadius >= low.streamRadius,
      `low=${low.dprCap}/${low.chunkConcurrency}/${low.streamRadius} high=${high.dprCap}/${high.chunkConcurrency}/${high.streamRadius}`);
  }

  // 3) 平台红线
  for (const cls of ['low', 'mid', 'high']) {
    const t = PLATFORM_TUNING.ios[cls];
    check(`ios.${cls}.dprCap<=1.15`, t.dprCap <= 1.15, `dprCap=${t.dprCap}`);
    check(`ios.${cls}.no-msaa`, t.msaaSamples === 0, `msaa=${t.msaaSamples}`);
    check(`ios.${cls}.no-composer`, t.composerAllowed === false, `composer=${t.composerAllowed}`);
    check(`ios.${cls}.no-logdepth`, t.logDepthAllowed === false, `logDepth=${t.logDepthAllowed}`);
    check(`ios.${cls}.halfFloat-probed`, t.halfFloatPolicy === 'probe' || t.halfFloatPolicy === 'never', t.halfFloatPolicy);
    const h = PLATFORM_TUNING.harmony[cls];
    check(`harmony.${cls}.no-msaa`, h.msaaSamples === 0, `msaa=${h.msaaSamples}`);
    check(`harmony.${cls}.dprCap<=1.25`, h.dprCap <= 1.25, `dprCap=${h.dprCap}`);
    check(`harmony.${cls}.no-composer`, h.composerAllowed === false, `composer=${h.composerAllowed}`);
    const a = PLATFORM_TUNING.android[cls];
    check(`android.${cls}.dprCap<=1.5`, a.dprCap <= 1.5, `dprCap=${a.dprCap}`);
    const w = PLATFORM_TUNING.windows[cls];
    check(`windows.${cls}.no-mobile-fps`, w.targetFps === 60, `fps=${w.targetFps}`);
    const m = PLATFORM_TUNING.macos[cls];
    check(`macos.${cls}.dprCap<=2`, m.dprCap <= 2, `dprCap=${m.dprCap}`);
    check(`macos.${cls}.halfFloat-always`, m.halfFloatPolicy === 'always', m.halfFloatPolicy);
  }
  check('ios.low.worker<=1', PLATFORM_TUNING.ios.low.workerBudget <= 1, PLATFORM_TUNING.ios.low.workerBudget);
  check('ios.low.fullcity-not-full', PLATFORM_TUNING.ios.low.fullcityBudget !== 'full', PLATFORM_TUNING.ios.low.fullcityBudget);
  check('ios.mid.fullcity-reduced', PLATFORM_TUNING.ios.mid.fullcityBudget === 'reduced', PLATFORM_TUNING.ios.mid.fullcityBudget);
  // [t33] iOS 真实 tunables：内存预算落在 WKWebView 300-500MB 内、DPR/纹理/雾/帧率/热策略齐全
  for (const cls of ['low', 'mid', 'high']) {
    const c = PLATFORM_TUNING.ios[cls];
    check(`ios.${cls}.memory-budget-in-wkwebview-limit`, c.memoryBudgetMB >= 300 && c.memoryBudgetMB <= 500, c.memoryBudgetMB);
    check(`ios.${cls}.vram-within-memory`, c.vramCapMB > 0 && c.vramCapMB < c.memoryBudgetMB, `${c.vramCapMB}/${c.memoryBudgetMB}`);
    check(`ios.${cls}.texture-tier-matches-size`, c.textureTier === String(c.maxTextureSize), `${c.textureTier}/${c.maxTextureSize}`);
    check(`ios.${cls}.fog-tunable`, c.fogDistanceCap >= 620 && c.fogDensityFloor > 0 && c.fogDensityFloor <= 0.001,
      `${c.fogDistanceCap}/${c.fogDensityFloor}`);
    check(`ios.${cls}.thermal-tunable`, c.targetFps === 30 && c.thermalFpsCap === 30 && c.thermalFpsFloor === 24
      && c.thermalDegradeAfterMs > 0 && c.thermalRecoverAfterMs > c.thermalDegradeAfterMs,
      `${c.thermalPolicy}/${c.thermalDegradeAfterMs}/${c.thermalRecoverAfterMs}`);
  }
  {
    const p = getPlatformProfile(SAMPLE_UA.ios_wkwv, { probeWebGL: false });
    const out = applyPlatformTuning({ tier: 'mobile', dprCap: 1.15, cull: 1100, msaa: true, bloom: true }, p);
    const expectedCell = PLATFORM_TUNING.ios[p.deviceClass];
    check('ios.apply.tunables-exposed', out.platformTuning.memoryBudgetMB === expectedCell.memoryBudgetMB
      && out.platformTuning.fogDistanceCap === expectedCell.fogDistanceCap
      && out.platformTuning.thermalPolicy === 'lock30-step24', JSON.stringify(out.platformTuning));
  }
  check('harmony.low.fullcity-off', PLATFORM_TUNING.harmony.low.fullcityBudget === 'off', PLATFORM_TUNING.harmony.low.fullcityBudget);
  check('windows.high.full-config', PLATFORM_TUNING.windows.high.dprCap === 2
    && PLATFORM_TUNING.windows.high.maxTextureSize >= 2048
    && PLATFORM_TUNING.windows.high.shadowMapSize >= 2048
    && PLATFORM_TUNING.windows.high.prefersBloom === true
    && PLATFORM_TUNING.windows.high.prefersAO === true,
    JSON.stringify({ dpr: PLATFORM_TUNING.windows.high.dprCap, tex: PLATFORM_TUNING.windows.high.maxTextureSize }));
  check('macos.high.apple-silicon-config', PLATFORM_TUNING.macos.high.prefersBloom === true
    && PLATFORM_TUNING.macos.high.prefersAO === true
    && PLATFORM_TUNING.macos.high.shadowMapSize === 2048,
    JSON.stringify(PLATFORM_TUNING.macos.high));

  // 4) GPU 分类
  for (const [renderer, vendor, exp] of GPU_SAMPLES) {
    const g = classifyGpu(renderer, vendor);
    check(`gpu.${renderer || '(empty)'}`, g.gpuVendor === exp.gpuVendor && g.gpuTier === exp.gpuTier,
      `got=${g.gpuVendor}/${g.gpuTier} want=${exp.gpuVendor}/${exp.gpuTier}`);
  }

  // 5) 端到端 profile：iOS iPhone XR 应落 mobile 档（dprCap 1.15 或更低），且不允许开 MSAA
  {
    const p = getPlatformProfile(SAMPLE_UA.ios_wkwv, { probeWebGL: false });
    check('profile.ios.no-msaa', p.tuning.msaaSamples === 0, p.tuning.msaaSamples);
    check('profile.ios.dprCap<=1.15', p.tuning.dprCap <= 1.15, p.tuning.dprCap);
    check('profile.ios.halfFloat-conservative', p.tuning.halfFloatAllowed === false, `cap=${p.caps.halfFloatColorBuffer}`);
    check('profile.ios.isAppleGPU', p.isAppleGPU === true, p.gpuVendor);
    check('profile.ios.class', ['low', 'mid', 'high'].includes(p.deviceClass), p.deviceClass);
  }
  {
    const p = getPlatformProfile(SAMPLE_UA.harmony_next_arkweb, { probeWebGL: false });
    check('profile.harmony.no-msaa', p.tuning.msaaSamples === 0, p.tuning.msaaSamples);
    check('profile.harmony.dprCap<=1.25', p.tuning.dprCap <= 1.25, p.tuning.dprCap);
    check('profile.harmony.no-composer', p.tuning.composerAllowed === false, p.tuning.composerAllowed);
  }
  {
    const p = getPlatformProfile(SAMPLE_UA.unknown_curl, { probeWebGL: false });
    check('profile.unknown.mid', p.deviceClass === 'mid', p.deviceClass);
    check('profile.unknown.composer-kept', p.tuning.composerAllowed === true, p.tuning.composerAllowed);
  }

  // 6) applyPlatformTuning：只收紧、纯函数、不产生 NaN
  {
    const base = { tier: 'full', isMobileUA: false, composer: true, bloom: true, dprCap: 2, cull: 1400, shadows: false, msaa: true };
    const frozen = JSON.stringify(base);
    const pWin = getPlatformProfile(SAMPLE_UA.windows_chrome_win10, { probeWebGL: false });
    const win = applyPlatformTuning(base, pWin);
    check('apply.pure', JSON.stringify(base) === frozen, 'base mutated');
    check('apply.windows.full-kept', win.dprCap === 2 && win.cull === 1400 && win.bloom === true && win.composer === true,
      JSON.stringify({ dprCap: win.dprCap, cull: win.cull, bloom: win.bloom, composer: win.composer }));
    check('apply.platform-field', win.platform === 'windows' && win.platformClass === pWin.deviceClass, win.platform);

    const baseMobile = { tier: 'mobile', isMobileUA: true, composer: false, bloom: false, dprCap: 1.15, cull: 1100, shadows: false, msaa: false };
    const pIos = getPlatformProfile(SAMPLE_UA.ios_wkwv, { probeWebGL: false });
    const ios = applyPlatformTuning(baseMobile, pIos);
    check('apply.ios.tighten-only', ios.dprCap <= 1.15 && ios.cull <= 1100, JSON.stringify({ dprCap: ios.dprCap, cull: ios.cull }));
    check('apply.ios.no-raise', ios.bloom === false && ios.composer === false && ios.msaa === false, JSON.stringify(ios));

    const baseMin = { tier: 'mobileLow', isMobileUA: true, composer: false, bloom: false, dprCap: 1.0, cull: 620, shadows: false, msaa: false };
    const pAndroidLow = getPlatformProfile(SAMPLE_UA.android_webview, { probeWebGL: false });
    const al = applyPlatformTuning(baseMin, pAndroidLow);
    check('apply.android-low.keeps-baseline', al.dprCap === 1.0 && al.cull === 620, JSON.stringify({ dprCap: al.dprCap, cull: al.cull }));
    // 收紧幅度封顶：android 低档 profile 的 streamRadius=620 不能把 mobile 的 1100 直接砍到 620
    const alMobile = applyPlatformTuning(baseMobile, pAndroidLow);
    check('apply.cull-floor-70pct', alMobile.cull === Math.round(1100 * CULL_FLOOR_RATIO),
      `cull=${alMobile.cull} floor=${Math.round(1100 * CULL_FLOOR_RATIO)}`);

    const safe = applyPlatformTuning(base, null);
    check('apply.null-profile-safe', safe.dprCap === 2 && safe.cull === 1400, JSON.stringify(safe));
    const diff = applyPlatformTuning({ composer: true, bloom: true, dprCap: 2, cull: 1400, msaa: true },
      getPlatformProfile(SAMPLE_UA.macos_safari, { probeWebGL: false }));
    check('apply.diff-recorded', diff.platformDiff && typeof diff.platformDiff === 'object', JSON.stringify(diff.platformDiff || {}));
  }

  // 7) 摘要工具
  {
    const s = formatProfileSummary(getPlatformProfile(SAMPLE_UA.windows_edge_win11, { probeWebGL: false }));
    check('summary.windows', /os=windows\/11/.test(s) && /engine=blink/.test(s), s);
  }

  const passed = results.filter(r => r.ok).length;
  const failures = results.filter(r => !r.ok).map(r => `${r.name}: ${r.detail}`);
  return { ok: failures.length === 0, total: results.length, passed, failed: failures.length, failures, results };
}

// 自启动（仅 node 直接执行本文件时）：node platform_profile.js
if (typeof process !== 'undefined' && process.argv && process.argv[1]
    && import.meta.url === `file://${process.argv[1]}`) {
  const r = selfTest();
  console.log(`[platform_profile] selfTest ${r.ok ? 'PASS' : 'FAIL'} ${r.passed}/${r.total}${r.failed ? ' failures=' + r.failed : ''}`);
  if (!r.ok) for (const f of r.failures) console.error('  ✗ ' + f);
  process.exitCode = r.ok ? 0 : 1;
}

export default { detectPlatform, getPlatformProfile, applyPlatformTuning, selfTest, PLATFORM_TUNING };
