// 线稿地球仪：Canvas 2D 手绘风场景，可拖动旋转、带惯性，颜色跟随站点主题。
// 静态部分（星空、银河、太阳、月亮、球面阴影）预渲染到离屏画布，每帧只重画经纬网、大陆轮廓、星环和闪烁的星星。
// 性能策略：TypedArray 扁平几何 + 零每帧数组分配 + 星环单次投影共享前后半圈 + 分桶批绘星空 + 单次上传阴影贴图。
import { LAND } from './land';

type Mat = Float64Array; // 3×3，行主序
type RGB = [number, number, number];
type LineGroup = { coords: Float32Array; starts: Uint32Array; counts: Uint16Array };

const TAU = Math.PI * 2;
const D = Math.PI / 180;

function setRotX(out: Mat, t: number) {
  const c = Math.cos(t), s = Math.sin(t);
  out[0] = 1; out[1] = 0; out[2] = 0;
  out[3] = 0; out[4] = c; out[5] = -s;
  out[6] = 0; out[7] = s; out[8] = c;
}
function setRotY(out: Mat, t: number) {
  const c = Math.cos(t), s = Math.sin(t);
  out[0] = c; out[1] = 0; out[2] = s;
  out[3] = 0; out[4] = 1; out[5] = 0;
  out[6] = -s; out[7] = 0; out[8] = c;
}
function setRotZ(out: Mat, t: number) {
  const c = Math.cos(t), s = Math.sin(t);
  out[0] = c; out[1] = -s; out[2] = 0;
  out[3] = s; out[4] = c; out[5] = 0;
  out[6] = 0; out[7] = 0; out[8] = 1;
}
function mulInto(out: Mat, a: Mat, b: Mat) {
  const a0 = a[0], a1 = a[1], a2 = a[2];
  const a3 = a[3], a4 = a[4], a5 = a[5];
  const a6 = a[6], a7 = a[7], a8 = a[8];
  const b0 = b[0], b1 = b[1], b2 = b[2];
  const b3 = b[3], b4 = b[4], b5 = b[5];
  const b6 = b[6], b7 = b[7], b8 = b[8];
  out[0] = a0 * b0 + a1 * b3 + a2 * b6;
  out[1] = a0 * b1 + a1 * b4 + a2 * b7;
  out[2] = a0 * b2 + a1 * b5 + a2 * b8;
  out[3] = a3 * b0 + a4 * b3 + a5 * b6;
  out[4] = a3 * b1 + a4 * b4 + a5 * b7;
  out[5] = a3 * b2 + a4 * b5 + a5 * b8;
  out[6] = a6 * b0 + a7 * b3 + a8 * b6;
  out[7] = a6 * b1 + a7 * b4 + a8 * b7;
  out[8] = a6 * b2 + a7 * b5 + a8 * b8;
}
// 连乘后数值会慢慢漂移，偶尔把行向量原地重新正交化
function orthonormalize(m: Mat) {
  let r00 = m[0], r01 = m[1], r02 = m[2];
  const n0 = Math.hypot(r00, r01, r02) || 1;
  r00 /= n0; r01 /= n0; r02 /= n0;
  let r10 = m[3], r11 = m[4], r12 = m[5];
  const d = r00 * r10 + r01 * r11 + r02 * r12;
  r10 -= d * r00; r11 -= d * r01; r12 -= d * r02;
  const n1 = Math.hypot(r10, r11, r12) || 1;
  r10 /= n1; r11 /= n1; r12 /= n1;
  m[0] = r00; m[1] = r01; m[2] = r02;
  m[3] = r10; m[4] = r11; m[5] = r12;
  m[6] = r01 * r12 - r02 * r11;
  m[7] = r02 * r10 - r00 * r12;
  m[8] = r00 * r11 - r01 * r10;
}

function rng(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);
const smooth = (e0: number, e1: number, x: number) => {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
};

// 在当前裁剪区域里画排线。dir: '\\' 左上→右下，'/' 右上→左下，'|' 竖线
function hatch(g: CanvasRenderingContext2D, x0: number, y0: number, x1: number, y1: number, gap: number, dir: '\\' | '/' | '|') {
  g.beginPath();
  if (dir === '|') {
    for (let x = x0; x <= x1; x += gap) { g.moveTo(x, y0); g.lineTo(x, y1); }
  } else if (dir === '\\') {
    const step = gap * Math.SQRT2;
    for (let k = x0 - y1; k <= x1 - y0; k += step) { g.moveTo(k + y0, y0); g.lineTo(k + y1, y1); }
  } else {
    const step = gap * Math.SQRT2;
    for (let k = x0 + y0; k <= x1 + y1; k += step) { g.moveTo(k - y0, y0); g.lineTo(k - y1, y1); }
  }
  g.stroke();
}

// 预构建扁平经纬网和大陆轮廓（模块级只建一次）
function packGroup(polylines: number[][]): LineGroup {
  let totalVerts = 0;
  for (let i = 0; i < polylines.length; i++) totalVerts += polylines[i].length / 3;
  const coords = new Float32Array(totalVerts * 3);
  const starts = new Uint32Array(polylines.length);
  const counts = new Uint16Array(polylines.length);
  let off = 0;
  for (let i = 0; i < polylines.length; i++) {
    const p = polylines[i];
    starts[i] = off;
    counts[i] = p.length / 3;
    coords.set(p, off * 3);
    off += counts[i];
  }
  return { coords, starts, counts };
}

function pushSph(arr: number[], latDeg: number, lonDeg: number) {
  const lat = latDeg * D, lon = lonDeg * D;
  const cl = Math.cos(lat);
  arr.push(cl * Math.sin(lon), Math.sin(lat), cl * Math.cos(lon));
}

function buildLineGroups(): { grid: LineGroup; accent: LineGroup; land: LineGroup } {
  const grid: number[][] = [];
  const accent: number[][] = [];
  const land: number[][] = [];

  for (let lon = 0; lon < 360; lon += 20) {
    const pts: number[] = [];
    for (let lat = -90; lat <= 90; lat += 3) pushSph(pts, lat, lon);
    (lon === 0 ? accent : grid).push(pts);
  }
  for (let lat = -60; lat <= 60; lat += 20) {
    const pts: number[] = [];
    for (let lon = 0; lon <= 360; lon += 3) pushSph(pts, lat, lon);
    grid.push(pts);
  }
  // 数据在 ±180° 经线处被切开，切口不是真实海岸线，遇到就断开
  for (const ring of LAND) {
    let pts: number[] = [];
    for (let i = 0; i < ring.length; i += 2) {
      const lon = ring[i] / 2, lat = ring[i + 1] / 2;
      if (pts.length && Math.abs(lon) >= 179.5 && Math.abs(ring[i - 2] / 2) >= 179.5) {
        if (pts.length > 3) land.push(pts);
        pts = [];
      }
      pushSph(pts, lat, lon);
    }
    if (pts.length > 3) land.push(pts);
  }
  return { grid: packGroup(grid), accent: packGroup(accent), land: packGroup(land) };
}

const GROUPS = buildLineGroups();

// 星环单位圆查找表：每帧 0 次三角函数调用
const RING_N = 160;
const RING_LEN = RING_N + 1;
const RING_COS = new Float32Array(RING_LEN);
const RING_SIN = new Float32Array(RING_LEN);
for (let i = 0; i <= RING_N; i++) {
  const a = (i / RING_N) * TAU;
  RING_COS[i] = Math.cos(a);
  RING_SIN[i] = Math.sin(a);
}

const norm = (v: number[]) => {
  const n = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / n, v[1] / n, v[2] / n];
};

export function mountGlobe(wrap: HTMLElement) {
  const canvas = wrap.querySelector('canvas')!;
  const handle = wrap.querySelector<HTMLElement>('.globe-handle')!;
  const ctx = canvas.getContext('2d')!;
  const root = document.documentElement;
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');

  let W = 0, H = 0, dpr = 1, cx = 0, cy = 0, R = 0;
  let sun = { x: 0, y: 0, r: 0 }, moon = { x: 0, y: 0, r: 0 };
  let L = [-0.6, 0.5, 0.4];
  let bg: RGB = [0, 0, 0], fg: RGB = [255, 255, 255], accent: RGB = [255, 200, 0];
  const css = (c: RGB, a = 1) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;

  // 缓存不随帧变化的 CSS 颜色串，避免每帧拼字符串
  let colBg = '#000', colFg = '#fff', colGrid = '', colAccent = '', colLand = '', colRingF = '', colRingB = '';

  let back: HTMLCanvasElement | null = null;
  let shade: HTMLCanvasElement | null = null;
  let sparkles: { x: number; y: number; s: number; w: number; p: number }[] = [];

  // 初始姿态：北极朝观众倾 20°、向左偏 26°
  const M: Mat = new Float64Array(9);
  const tmp1: Mat = new Float64Array(9);
  const tmp2: Mat = new Float64Array(9);
  setRotZ(tmp1, 0.45);
  setRotX(tmp2, 0.35);
  mulInto(M, tmp1, tmp2);

  // 星环每帧预投影缓冲（前后半圈共享，零 GC 分配）
  const ringX0 = new Float32Array(RING_LEN);
  const ringY0 = new Float32Array(RING_LEN);
  const ringX1 = new Float32Array(RING_LEN);
  const ringY1 = new Float32Array(RING_LEN);
  const ringZ = new Float32Array(RING_LEN);
  const ringOn = new Uint8Array(RING_LEN);
  const runStart = new Int32Array(8);
  const runEnd = new Int32Array(8);
  const segBuf = new Int32Array(RING_LEN + 8);

  let vx = 0, vy = 0;
  let lastTouch = -1e9;
  let spinK = 1;
  let meteor: { x: number; y: number; vx: number; vy: number; life: number } | null = null;
  let nextMeteor = 6000;
  let frames = 0;
  let built = false;

  // ---------- 颜色 ----------
  const probe = document.createElement('canvas').getContext('2d')!;
  function toRGB(c: string, fallback: RGB): RGB {
    probe.fillStyle = '#000';
    probe.fillStyle = c || '#000';
    const s = String(probe.fillStyle);
    if (s.startsWith('#')) return [parseInt(s.slice(1, 3), 16), parseInt(s.slice(3, 5), 16), parseInt(s.slice(5, 7), 16)];
    const m = s.match(/[\d.]+/g);
    return m ? ([Number(m[0]), Number(m[1]), Number(m[2])] as RGB) : fallback;
  }
  function readColors() {
    const cs = getComputedStyle(root);
    bg = toRGB(cs.getPropertyValue('--bg').trim(), bg);
    fg = toRGB(cs.getPropertyValue('--fg').trim(), fg);
    accent = toRGB(cs.getPropertyValue('--accent').trim(), accent);
    colBg = css(bg);
    colFg = css(fg);
    colGrid = css(fg, 0.38);
    colAccent = css(accent, 0.8);
    colLand = css(fg, 0.95);
    colRingF = css(fg, 0.95);
    colRingB = css(fg, 0.7);
  }

  function layer(w = W, h = H) {
    const c = document.createElement('canvas');
    c.width = Math.ceil(w * dpr); c.height = Math.ceil(h * dpr);
    const g = c.getContext('2d', { willReadFrequently: true })!;
    g.scale(dpr, dpr);
    g.lineCap = 'round'; g.lineJoin = 'round';
    return [c, g] as const;
  }

  // ---------- 布局 ----------
  function layout() {
    W = wrap.clientWidth; H = wrap.clientHeight;
    dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    R = Math.min(H * 0.3, W * 0.21);
    cx = W / 2; cy = H * 0.5;
    const sr = Math.max(14, R * 0.26), mr = Math.max(12, R * 0.22);
    sun = { x: Math.max(sr * 2.3, Math.min(cx - 2.25 * R, W * 0.16)), y: Math.max(sr * 2.3, H * 0.2), r: sr };
    moon = { x: Math.min(W - mr * 2, Math.max(cx + 2.3 * R, W * 0.84)), y: Math.min(H - mr * 2.2, H * 0.78), r: mr };
    if (W < 560) { sun.y = sr * 2; moon.y = H - mr * 1.8; }
    L = norm([sun.x - cx, -(sun.y - cy), Math.hypot(sun.x - cx, sun.y - cy) * 0.75]);
    const hs = R * 2.3;
    Object.assign(handle.style, { left: `${cx - hs / 2}px`, top: `${cy - hs / 2}px`, width: `${hs}px`, height: `${hs}px` });
  }

  // ---------- 静态图层 ----------
  // 球体明暗：先在圆内裁切画排线，仅扫描圆内像素，两层在内存中直接合成后一次 putImageData 上传
  function shadeSprite(r: number, light: number[], gapA: number, gapB: number) {
    const size = 2 * r + 4, o = r + 2;
    const oDpr = o * dpr, k = r * dpr, invK = 1 / k;
    const l0 = light[0], l1 = light[1], l2 = light[2];
    const edgeLimit = 1 - invK;
    const edgeD2 = edgeLimit > 0 ? edgeLimit * edgeLimit : 0;

    const rasterLayer = (dir: '\\' | '/', gap: number, alpha: number, lo: number, hi: number) => {
      const [c, g] = layer(size, size);
      g.save();
      g.beginPath(); g.arc(o, o, r + 1, 0, TAU); g.clip();
      g.strokeStyle = css(fg, alpha); g.lineWidth = 0.75;
      hatch(g, 0, 0, size, size, gap, dir);
      g.restore();
      const img = g.getImageData(0, 0, c.width, c.height);
      const d = img.data, w = c.width, h = c.height;
      const invSpan = 1 / (hi - lo);
      const yMin = Math.max(0, Math.floor(oDpr - k));
      const yMax = Math.min(h - 1, Math.ceil(oDpr + k));

      for (let py = yMin; py <= yMax; py++) {
        const Y = (py + 0.5 - oDpr) * invK;
        const Y2 = Y * Y;
        if (Y2 >= 1) continue;
        const xSpan = Math.sqrt(1 - Y2) * k;
        const xMin = Math.max(0, Math.floor(oDpr - xSpan));
        const xMax = Math.min(w - 1, Math.ceil(oDpr + xSpan));
        const rowOff = py * w;
        const yTerm = -Y * l1;

        for (let px = xMin; px <= xMax; px++) {
          const i = ((rowOff + px) << 2) + 3;
          const a0 = d[i];
          if (!a0) continue;
          const X = (px + 0.5 - oDpr) * invK;
          const d2 = X * X + Y2;
          if (d2 >= 1) { d[i] = 0; continue; }
          const l = X * l0 + yTerm + Math.sqrt(1 - d2) * l2;
          let t = (l - lo) * invSpan;
          if (t <= 0) { d[i] = 0; continue; }
          if (t < 1) t = t * t * (3 - 2 * t); else t = 1;
          // 98% 球内像素远离边缘，跳过第二次 Math.sqrt
          const edge = d2 > edgeD2 ? clamp01((1 - Math.sqrt(d2)) * k) : 1;
          d[i] = (a0 * t * edge) | 0;
        }
      }
      return [c, g, img] as const;
    };

    const [cA, gA, imgA] = rasterLayer('\\', gapA, 0.7, 0.16, -0.06);
    const [, , imgB] = rasterLayer('/', gapB, 0.5, -0.3, -0.55);
    const dA = imgA.data, dB = imgB.data;
    const fr = fg[0], fgG = fg[1], fb = fg[2];
    for (let i = 3; i < dA.length; i += 4) {
      const aB = dB[i];
      if (!aB) continue;
      const aA = dA[i];
      dA[i - 3] = fr;
      dA[i - 2] = fgG;
      dA[i - 1] = fb;
      dA[i] = aA ? Math.round(aA + aB * (1 - aA / 255)) : aB;
    }
    gA.putImageData(imgA, 0, 0);
    return cA;
  }

  function buildBack() {
    const [c, g] = layer();
    const r = rng(7);

    // 银河：按透明度分 8 桶批量绘制，将数千次 CSS 颜色解析与 fillRect 合并为 8 次
    const ang = -0.38, ux = Math.cos(ang), uy = Math.sin(ang), span = Math.hypot(W, H);
    const gauss = () => (r() + r() + r() + r() - 2) * 0.5;
    const nm = Math.round((W * H) / 260);
    const B = 8;
    const mwBuckets: number[][] = Array.from({ length: B }, () => []);
    for (let i = 0; i < nm; i++) {
      const t = (r() - 0.5) * span, off = gauss() * H * 0.16 + Math.sin(t * 0.008) * H * 0.04;
      const x = W * 0.5 + ux * t - uy * off, y = H * 0.55 + uy * t + ux * off;
      if (x < 0 || x > W || y < 0 || y > H) continue;
      const alpha = (0.08 + r() * 0.25) * (1 - Math.min(1, Math.abs(off) / (H * 0.32)));
      const bi = Math.min(B - 1, Math.max(0, Math.floor((alpha / 0.33) * B)));
      mwBuckets[bi].push(x, y);
    }
    g.fillStyle = colFg;
    for (let bi = 0; bi < B; bi++) {
      const pts = mwBuckets[bi];
      if (!pts.length) continue;
      g.globalAlpha = ((bi + 0.5) / B) * 0.33;
      g.beginPath();
      for (let j = 0; j < pts.length; j += 2) g.rect(pts[j], pts[j + 1], 0.8, 0.8);
      g.fill();
    }

    // 普通星点：同样按透明度分桶合并路径
    const n = Math.round((W * H) / 1500);
    const stBuckets: number[][] = Array.from({ length: B }, () => []);
    for (let i = 0; i < n; i++) {
      const x = r() * W, y = r() * H, b = r() ** 3, s = 0.35 + b * 1.25;
      const alpha = Math.min(1, 0.2 + b * 0.7 + r() * 0.1);
      const bi = Math.min(B - 1, Math.max(0, Math.floor(((alpha - 0.2) / 0.8) * B)));
      stBuckets[bi].push(x, y, s);
    }
    for (let bi = 0; bi < B; bi++) {
      const pts = stBuckets[bi];
      if (!pts.length) continue;
      g.globalAlpha = 0.2 + ((bi + 0.5) / B) * 0.8;
      g.beginPath();
      for (let j = 0; j < pts.length; j += 3) {
        const x = pts[j], y = pts[j + 1], s = pts[j + 2];
        g.moveTo(x + s, y);
        g.arc(x, y, s, 0, TAU);
      }
      g.fill();
    }
    g.globalAlpha = 1;

    // 几个星座样的连线，很淡
    for (let k = 0; k < 3; k++) {
      let x = r() * W, y = r() * H * 0.9;
      g.strokeStyle = css(fg, 0.16); g.lineWidth = 0.6; g.setLineDash([2, 3]);
      g.beginPath(); g.moveTo(x, y);
      const pts = [[x, y]];
      for (let j = 0; j < 4; j++) { x += (r() - 0.3) * 60; y += (r() - 0.5) * 50; g.lineTo(x, y); pts.push([x, y]); }
      g.stroke(); g.setLineDash([]);
      g.fillStyle = css(fg, 0.85);
      g.beginPath();
      for (const [px, py] of pts) { g.moveTo(px + 1.3, py); g.arc(px, py, 1.3, 0, TAU); }
      g.fill();
    }
    sparkles = [];
    for (let i = 0; i < 10; i++) sparkles.push({ x: r() * W, y: r() * H, s: 3 + r() * 4, w: 0.0008 + r() * 0.0016, p: r() * 7 });

    // 太阳：几圈淡淡的光晕、长短交替的光芒、排线填充的日面
    const { x: sx, y: sy, r: sr } = sun;
    g.strokeStyle = css(fg, 0.12); g.lineWidth = 0.8;
    for (const k of [2.05, 2.5]) { g.beginPath(); g.arc(sx, sy, sr * k, 0, TAU); g.stroke(); }
    g.strokeStyle = css(fg, 0.8); g.lineWidth = 1;
    g.beginPath();
    for (let i = 0; i < 24; i++) {
      const a = (i / 24) * TAU, l = i % 2 ? 1.45 : 1.8;
      g.moveTo(sx + Math.cos(a) * sr * 1.22, sy + Math.sin(a) * sr * 1.22);
      g.lineTo(sx + Math.cos(a) * sr * l, sy + Math.sin(a) * sr * l);
    }
    g.stroke();
    g.fillStyle = colBg; g.beginPath(); g.arc(sx, sy, sr, 0, TAU); g.fill();
    g.save(); g.clip();
    g.strokeStyle = css(fg, 0.35); g.lineWidth = 0.7;
    hatch(g, sx - sr, sy - sr, sx + sr, sy + sr, 2.6, '|');
    g.restore();
    g.strokeStyle = css(fg, 0.95); g.lineWidth = 1.4;
    g.beginPath(); g.arc(sx, sy, sr, 0, TAU); g.stroke();
    g.lineWidth = 0.9; g.beginPath(); g.arc(sx, sy, sr * 0.62, 0, TAU); g.stroke();

    // 月亮：被同一个太阳照亮，所以亮面朝向太阳；加几个环形山
    const { x: mx, y: my, r: mr } = moon;
    const ml = norm([sun.x - mx, -(sun.y - my), Math.hypot(sun.x - mx, sun.y - my) * -1.1]);
    g.fillStyle = colBg; g.beginPath(); g.arc(mx, my, mr, 0, TAU); g.fill();
    g.strokeStyle = css(fg, 0.55); g.lineWidth = 0.8;
    for (const [dx, dy, cr] of [[-0.35, -0.3, 0.2], [0.2, 0.35, 0.14], [-0.05, 0.05, 0.1], [0.4, -0.25, 0.09]]) {
      g.beginPath(); g.ellipse(mx + dx * mr, my + dy * mr, cr * mr, cr * mr * 0.85, 0.3, 0, TAU); g.stroke();
    }
    g.drawImage(shadeSprite(mr, ml, 2.2, 2.6), mx - mr - 2, my - mr - 2, 2 * mr + 4, 2 * mr + 4);
    g.strokeStyle = css(fg, 0.95); g.lineWidth = 1.2;
    g.beginPath(); g.arc(mx, my, mr, 0, TAU); g.stroke();
    back = c;
  }

  function rebuild() {
    if (!W || !H) return;
    readColors(); buildBack(); shade = shadeSprite(R, L, 3.0, 3.6);
  }

  // ---------- 每帧（零堆分配热路径） ----------
  function drawGroup(group: LineGroup, width: number, stroke: string) {
    const { coords, starts, counts } = group;
    const m0 = M[0], m1 = M[1], m2 = M[2];
    const m3 = M[3], m4 = M[4], m5 = M[5];
    const m6 = M[6], m7 = M[7], m8 = M[8];

    ctx.beginPath();
    for (let li = 0; li < starts.length; li++) {
      const start = starts[li], len = counts[li];
      let o = start * 3;
      let vx0 = coords[o], vy0 = coords[o + 1], vz0 = coords[o + 2];
      let prevX = cx + (m0 * vx0 + m1 * vy0 + m2 * vz0) * R;
      let prevY = cy - (m3 * vx0 + m4 * vy0 + m5 * vz0) * R;
      let prevZ = m6 * vx0 + m7 * vy0 + m8 * vz0;
      let pen = prevZ >= 0;
      if (pen) ctx.moveTo(prevX, prevY);

      for (let i = 1; i < len; i++) {
        o += 3;
        vx0 = coords[o]; vy0 = coords[o + 1]; vz0 = coords[o + 2];
        const curX = cx + (m0 * vx0 + m1 * vy0 + m2 * vz0) * R;
        const curY = cy - (m3 * vx0 + m4 * vy0 + m5 * vz0) * R;
        const curZ = m6 * vx0 + m7 * vy0 + m8 * vz0;

        if ((prevZ >= 0) !== (curZ >= 0)) {
          const t = prevZ / (prevZ - curZ);
          let ex = prevX + (curX - prevX) * t - cx;
          let ey = prevY + (curY - prevY) * t - cy;
          const n = Math.hypot(ex, ey) / R || 1;
          ex = cx + ex / n;
          ey = cy + ey / n;
          if (pen) {
            ctx.lineTo(ex, ey);
            pen = false;
          } else {
            ctx.moveTo(ex, ey);
            ctx.lineTo(curX, curY);
            pen = true;
          }
        } else if (pen) {
          ctx.lineTo(curX, curY);
        }
        prevX = curX; prevY = curY; prevZ = curZ;
      }
    }
    ctx.lineWidth = width;
    ctx.strokeStyle = stroke;
    ctx.stroke();
  }

  function drawGrid() {
    drawGroup(GROUPS.grid, 0.7, colGrid);
    drawGroup(GROUPS.accent, 1.1, colAccent);
    drawGroup(GROUPS.land, 1.25, colLand);
  }

  // 星环每帧只投影 1 次，前后半圈复用同一份 TypedArray
  function projectRing() {
    const m0 = M[0], m2 = M[2], m3 = M[3], m5 = M[5], m6 = M[6], m8 = M[8];
    const R0 = R * 1.4, R1 = R * 1.47;
    for (let i = 0; i <= RING_N; i++) {
      const c = RING_COS[i], s = RING_SIN[i];
      const rx = m0 * c + m2 * s;
      const ry = m3 * c + m5 * s;
      ringX0[i] = cx + rx * R0;
      ringY0[i] = cy - ry * R0;
      ringX1[i] = cx + rx * R1;
      ringY1[i] = cy - ry * R1;
      ringZ[i] = m6 * c + m8 * s;
    }
  }

  function drawRingSeg(len: number, front: boolean) {
    if (len < 2) return;
    ctx.beginPath();
    let idx = segBuf[0];
    ctx.moveTo(ringX1[idx], ringY1[idx]);
    for (let i = 1; i < len; i++) { idx = segBuf[i]; ctx.lineTo(ringX1[idx], ringY1[idx]); }
    for (let i = len - 1; i >= 0; i--) { idx = segBuf[i]; ctx.lineTo(ringX0[idx], ringY0[idx]); }
    ctx.closePath();
    ctx.fillStyle = colBg;
    ctx.fill();

    ctx.strokeStyle = front ? colRingF : colRingB;
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    idx = segBuf[0];
    ctx.moveTo(ringX0[idx], ringY0[idx]);
    for (let i = 1; i < len; i++) { idx = segBuf[i]; ctx.lineTo(ringX0[idx], ringY0[idx]); }
    idx = segBuf[0];
    ctx.moveTo(ringX1[idx], ringY1[idx]);
    for (let i = 1; i < len; i++) { idx = segBuf[i]; ctx.lineTo(ringX1[idx], ringY1[idx]); }
    ctx.stroke();
  }

  // 星环在赤道面上，双线环带；front=true 画前半圈，否则画后半圈
  function drawRing(front: boolean) {
    for (let i = 0; i <= RING_N; i++) ringOn[i] = (ringZ[i] >= 0) === front ? 1 : 0;

    let runCount = 0;
    let inRun = false;
    for (let i = 0; i <= RING_N; i++) {
      const next = i === RING_N ? 0 : i + 1;
      const prev = i === 0 ? RING_N : i - 1;
      const keep = ringOn[i] | ringOn[next] | ringOn[prev];
      if (keep) {
        if (!inRun) { runStart[runCount] = i; inRun = true; }
        runEnd[runCount] = i;
      } else if (inRun) {
        runCount++;
        inRun = false;
      }
    }
    if (inRun) runCount++;

    // 首尾相接时把最后一段拼到第一段前面
    const wrapMerge = runCount > 1 && ringOn[0] === 1 && ringOn[RING_N] === 1;
    const limit = wrapMerge ? runCount - 1 : runCount;
    for (let r = 0; r < limit; r++) {
      let len = 0;
      if (r === 0 && wrapMerge) {
        for (let i = runStart[runCount - 1]; i <= runEnd[runCount - 1]; i++) segBuf[len++] = i;
      }
      for (let i = runStart[r]; i <= runEnd[r]; i++) segBuf[len++] = i;
      drawRingSeg(len, front);
    }
  }

  function draw(t: number) {
    if (!back || !shade) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.drawImage(back, 0, 0, W, H);

    const still = reduce.matches;
    ctx.strokeStyle = colFg;
    ctx.fillStyle = colFg;
    ctx.lineWidth = 0.9;
    for (let i = 0; i < sparkles.length; i++) {
      const s = sparkles[i];
      const a = still ? 0.8 : 0.45 + 0.55 * (0.5 + 0.5 * Math.sin(t * s.w + s.p));
      const k = s.s * (still ? 1 : 0.8 + 0.2 * a);
      ctx.globalAlpha = a;
      ctx.beginPath();
      ctx.moveTo(s.x - k, s.y); ctx.lineTo(s.x + k, s.y);
      ctx.moveTo(s.x, s.y - k); ctx.lineTo(s.x, s.y + k);
      ctx.stroke();
      ctx.beginPath(); ctx.arc(s.x, s.y, 1.1, 0, TAU); ctx.fill();
    }
    ctx.globalAlpha = 1;

    if (meteor) {
      const a = Math.sin(Math.PI * clamp01(meteor.life));
      const g = ctx.createLinearGradient(meteor.x, meteor.y, meteor.x - meteor.vx * 140, meteor.y - meteor.vy * 140);
      g.addColorStop(0, css(fg, 0.9 * a)); g.addColorStop(1, css(fg, 0));
      ctx.strokeStyle = g; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(meteor.x, meteor.y); ctx.lineTo(meteor.x - meteor.vx * 140, meteor.y - meteor.vy * 140); ctx.stroke();
    }

    projectRing();
    drawRing(false);
    ctx.fillStyle = colBg;
    ctx.beginPath(); ctx.arc(cx, cy, R, 0, TAU); ctx.fill();
    ctx.drawImage(shade, cx - R - 2, cy - R - 2, 2 * R + 4, 2 * R + 4);
    drawGrid();
    ctx.strokeStyle = colFg; ctx.lineWidth = 1.6;
    ctx.beginPath(); ctx.arc(cx, cy, R, 0, TAU); ctx.stroke();
    drawRing(true);
  }

  function step(dt: number, now: number) {
    if (!drag) {
      if (vx || vy) {
        setRotY(tmp1, vy * dt);
        setRotX(tmp2, vx * dt);
        mulInto(tmp1, tmp1, tmp2);
        mulInto(M, tmp1, M);
        const f = Math.exp(-dt / 1200);
        vx *= f; vy *= f;
        if (Math.abs(vx) + Math.abs(vy) < 1e-6) vx = vy = 0;
      }
      if (!reduce.matches) {
        spinK = smooth(1500, 4000, now - lastTouch);
        if (spinK > 0) {
          setRotY(tmp1, 0.00016 * spinK * dt);
          mulInto(M, M, tmp1);
        }
      }
    }
    if (++frames % 120 === 0) orthonormalize(M);

    if (!reduce.matches) {
      if (meteor) {
        meteor.x += meteor.vx * dt; meteor.y += meteor.vy * dt; meteor.life -= dt / 1100;
        if (meteor.life <= 0) meteor = null;
      } else if ((nextMeteor -= dt) <= 0) {
        const r = Math.random(), dir = r < 0.5 ? 1 : -1;
        meteor = { x: W * (0.15 + 0.7 * Math.random()), y: H * (0.05 + 0.4 * Math.random()), vx: 0.32 * dir, vy: 0.12, life: 1 };
        nextMeteor = 9000 + Math.random() * 14000;
      }
    }
  }

  // ---------- 动画循环：只在可见时跑 ----------
  let raf = 0, last = 0, visible = false;
  const moving = () => !!drag || Math.abs(vx) + Math.abs(vy) > 0;
  const shouldRun = () => visible && !document.hidden && (!reduce.matches || moving());
  function frame(t: number) {
    raf = 0;
    const dt = Math.min(50, Math.max(0, t - last)); last = t;
    step(dt, t); draw(t);
    if (shouldRun()) raf = requestAnimationFrame(frame);
  }
  function kick() {
    if (!built) return;
    if (!raf && visible && !document.hidden) { last = performance.now(); raf = requestAnimationFrame(frame); }
  }
  function ensureBuilt() {
    if (built) return;
    if (!W || !H) layout();
    if (!W || !H) return;
    built = true;
    rebuild();
    draw(performance.now());
    wrap.classList.add('ready');
    kick();
  }

  // ---------- 交互 ----------
  let drag: { id: number; x: number; y: number; t: number } | null = null;
  const rotateWorld = (ax: number, ay: number) => {
    setRotY(tmp1, ay);
    setRotX(tmp2, ax);
    mulInto(tmp1, tmp1, tmp2);
    mulInto(M, tmp1, M);
  };

  wrap.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    ensureBuilt();
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, t: e.timeStamp };
    vx = vy = 0; lastTouch = performance.now();
    try { wrap.setPointerCapture(e.pointerId); } catch {}
    wrap.classList.add('dragging');
    kick();
  });
  wrap.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y, dt = Math.max(8, e.timeStamp - drag.t);
    rotateWorld(dy / R, dx / R);
    vx = 0.6 * (dy / R / dt) + 0.4 * vx; vy = 0.6 * (dx / R / dt) + 0.4 * vy;
    drag = { id: drag.id, x: e.clientX, y: e.clientY, t: e.timeStamp };
    lastTouch = performance.now();
  });
  const end = (e: PointerEvent) => {
    if (!drag || e.pointerId !== drag.id) return;
    if (e.timeStamp - drag.t > 90) vx = vy = 0;
    const cap = 0.012; vx = Math.max(-cap, Math.min(cap, vx)); vy = Math.max(-cap, Math.min(cap, vy));
    drag = null; lastTouch = performance.now();
    wrap.classList.remove('dragging');
    kick();
  };
  wrap.addEventListener('pointerup', end);
  wrap.addEventListener('pointercancel', end);
  handle.addEventListener('keydown', (e) => {
    const k = { ArrowLeft: [0, -1], ArrowRight: [0, 1], ArrowUp: [-1, 0], ArrowDown: [1, 0] }[e.key];
    if (!k) return;
    e.preventDefault();
    ensureBuilt();
    vx += k[0] * 0.0025; vy += k[1] * 0.0025; lastTouch = performance.now();
    kick();
  });

  // ---------- 尺寸、主题、可见性 ----------
  new ResizeObserver(() => {
    const w = wrap.clientWidth, h = wrap.clientHeight;
    if (!w || !h || (w === W && h === H)) return;
    layout();
    if (built) { rebuild(); draw(performance.now()); kick(); }
  }).observe(wrap);
  new MutationObserver(() => {
    if (!built) return;
    rebuild(); draw(performance.now());
  }).observe(root, { attributes: true, attributeFilter: ['data-theme'] });
  new IntersectionObserver(([en]) => {
    visible = en.isIntersecting;
    if (visible) ensureBuilt();
    kick();
  }).observe(wrap);
  // 提前 400px 预热离屏贴图，首屏不阻塞主线程，滚到附近时已就绪
  const warmup = new IntersectionObserver(
    ([en]) => {
      if (!en.isIntersecting) return;
      ensureBuilt();
      warmup.disconnect();
    },
    { rootMargin: '400px 0px' },
  );
  warmup.observe(wrap);
  document.addEventListener('visibilitychange', kick);
  reduce.addEventListener?.('change', kick);

  layout();
  const ric = (globalThis as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback;
  if (ric) {
    ric(ensureBuilt, { timeout: 1500 });
  } else {
    setTimeout(ensureBuilt, 400);
  }
}
