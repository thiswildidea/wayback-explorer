// Builds time-lapse videos of an area from Wayback tiles, independent of the map view's size.

import { tileUrl, fetchTile } from "./wayback.js";

const ORIGIN = 20037508.342789244;
const TILE = 256;
const MAX_LEVEL = 19;
// Beyond the imagery's deepest level the tile is missing; magnify an ancestor instead, up to this many levels.
const MAX_ANCESTORS = 5;
const ATTRIBUTION = "Esri World Imagery Wayback · Esri, Maxar, Earthstar Geographics";

function toPixel(x, y, level) {
  const scale = (TILE * 2 ** level) / (2 * ORIGIN);
  return [(x + ORIGIN) * scale, (ORIGIN - y) * scale];
}

/** Smallest zoom level at which the extent is at least `height` pixels tall, so frames are never upscaled. */
export function chooseLevel(extent, height) {
  const heightAtZero = ((extent.ymax - extent.ymin) * TILE) / (2 * ORIGIN);
  return Math.max(0, Math.min(MAX_LEVEL, Math.ceil(Math.log2(height / heightAtZero))));
}

async function loadTile(url, signal) {
  const res = await fetchTile(url, { signal });
  if (!res.ok) return null;
  return createImageBitmap(await res.blob());
}

/**
 * Draws one release's tiles over `extent`, stretched to a canvas of `width` x `height`.
 * @returns {Promise<OffscreenCanvas>}
 */
async function drawTiles(release, extent, level, width, height, signal) {
  const [px0, py0] = toPixel(extent.xmin, extent.ymax, level);
  const [px1, py1] = toPixel(extent.xmax, extent.ymin, level);
  const sx = width / (px1 - px0);
  const sy = height / (py1 - py0);

  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, width, height);
  ctx.imageSmoothingQuality = "high";

  const tiles = new Map();
  const getTile = (z, row, col) => {
    const url = tileUrl(release, z, row, col);
    if (!tiles.has(url)) {
      tiles.set(
        url,
        loadTile(url, signal).catch((err) => {
          if (signal?.aborted) throw err;
          return null;
        }),
      );
    }
    return tiles.get(url);
  };

  const draw = async (row, col) => {
    // Round both edges of every tile so neighbours meet without hairline gaps.
    const x0 = Math.round((col * TILE - px0) * sx);
    const x1 = Math.round(((col + 1) * TILE - px0) * sx);
    const y0 = Math.round((row * TILE - py0) * sy);
    const y1 = Math.round(((row + 1) * TILE - py0) * sy);
    for (let up = 0; up <= MAX_ANCESTORS && up <= level; up++) {
      const bitmap = await getTile(level - up, row >> up, col >> up);
      if (!bitmap) continue;
      const part = TILE / 2 ** up;
      const srcX = (col - ((col >> up) << up)) * part;
      const srcY = (row - ((row >> up) << up)) * part;
      ctx.drawImage(bitmap, srcX, srcY, part, part, x0, y0, x1 - x0, y1 - y0);
      return;
    }
  };

  const jobs = [];
  for (let row = Math.floor(py0 / TILE); row * TILE < py1; row++) {
    for (let col = Math.floor(px0 / TILE); col * TILE < px1; col++) jobs.push(draw(row, col));
  }
  try {
    await Promise.all(jobs);
  } finally {
    for (const promise of tiles.values()) promise.then((b) => b?.close(), () => {});
  }
  return canvas;
}

/**
 * Renders one release into a JPEG of `width` x `height`.
 * Without `frame`, `extent` is the picture. With a rotated `frame` ({cx, cy, u, v, hw, hh}, map units; u and v
 * are the screen's right and up directions), `extent` is the frame's bounding box: its tiles are drawn first,
 * then the frame's own rectangle is turned to the screen direction and cut out.
 * @returns {Promise<Blob>}
 */
export async function renderFrame(release, extent, level, width, height, signal, frame = null) {
  // Only a frame whose right is due east is north-up; a half turn (u = [-1, 0]) must still be turned.
  if (!frame || (Math.abs(frame.u[1]) < 1e-9 && frame.u[0] > 0)) {
    const canvas = await drawTiles(release, extent, level, width, height, signal);
    return canvas.convertToBlob({ type: "image/jpeg", quality: 0.92 });
  }
  // Map units per output pixel, across and down; the tile canvas keeps the same scale over the bounding box.
  const kx = (2 * frame.hw) / width;
  const ky = (2 * frame.hh) / height;
  const bw = Math.max(1, Math.round((extent.xmax - extent.xmin) / kx));
  const bh = Math.max(1, Math.round((extent.ymax - extent.ymin) / ky));
  const tiles = await drawTiles(release, extent, level, bw, bh, signal);

  const out = new OffscreenCanvas(width, height);
  const ctx = out.getContext("2d");
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, width, height);
  ctx.imageSmoothingQuality = "high";
  // Output pixel (px, py) -> tile pixel. Both are affine, so three sample points give the whole transform.
  const toTile = (px, py) => {
    const mx = frame.cx + frame.u[0] * (px * kx - frame.hw) + frame.v[0] * (frame.hh - py * ky);
    const my = frame.cy + frame.u[1] * (px * kx - frame.hw) + frame.v[1] * (frame.hh - py * ky);
    return [
      ((mx - extent.xmin) / (extent.xmax - extent.xmin)) * bw,
      ((extent.ymax - my) / (extent.ymax - extent.ymin)) * bh,
    ];
  };
  const [x0, y0] = toTile(0, 0);
  const [x1, y1] = toTile(1, 0);
  const [x2, y2] = toTile(0, 1);
  const a = x1 - x0;
  const b = y1 - y0;
  const c = x2 - x0;
  const d = y2 - y0;
  const det = a * d - b * c;
  // Tile -> output is the inverse of output -> tile: the 2x2 inverse of [[a, c], [b, d]] plus the offset.
  const i00 = d / det;
  const i01 = -c / det;
  const i10 = -b / det;
  const i11 = a / det;
  ctx.setTransform(i00, i10, i01, i11, -(i00 * x0 + i01 * y0), -(i10 * x0 + i11 * y0));
  ctx.drawImage(tiles, 0, 0);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  return out.convertToBlob({ type: "image/jpeg", quality: 0.92 });
}

/**
 * @typedef {Object} VideoFrame
 * @property {Blob} image
 * @property {string} captureDate   main capture date inside the area
 * @property {number} captureCount  number of distinct captures inside the area
 * @property {string} releaseDate
 */

function roundedRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
  ctx.fill();
}

/**
 * @typedef {Object} TitleStyle
 * @property {boolean} on
 * @property {string} text
 * @property {string} color   #rrggbb
 * @property {string} font    CSS font-family
 * @property {number} size    px at 1080 reference
 * @property {keyof TEXT_EFFECTS} [effect]
 */

/**
 * @typedef {Object} VideoOverlay
 * @property {TitleStyle} main
 * @property {TitleStyle} sub
 * @property {string} author  shown under the capture date when not blank
 * @property {{intro: CardStyle, outro: CardStyle}} cards
 * @property {DateStyle} [date]
 */

/**
 * @typedef {Object} CardStyle
 * @property {string} text    one line per row, with {placeholders}; blank uses the default template
 * @property {string} color   #rrggbb
 * @property {string} font    CSS font-family
 * @property {number} size    px of the first line at 1080 reference; later lines are smaller
 * @property {number} dim     opacity of the dark backdrop, 0..1
 * @property {string} [effect] art effect of the first line, a key of TEXT_EFFECTS
 */

/** Placeholders a card template can use. */
export const CARD_PLACEHOLDERS = ["标题", "副标题", "起止日期", "起始日期", "结束日期", "期数", "制作者"];
export const DEFAULT_INTRO_TEXT = "{标题}\n{副标题}\n{起止日期}\n共 {期数} 期影像";
export const DEFAULT_OUTRO_TEXT = "{标题}\n制作：{制作者}\n影像来源：Esri World Imagery Wayback";

/** @returns {VideoOverlay} */
export function defaultOverlay() {
  const font = '"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif';
  return {
    main: { on: false, text: "", color: "#ffffff", font, size: 48, effect: "plain" },
    sub: { on: false, text: "", color: "#cccccc", font, size: 28, effect: "plain" },
    author: "",
    cards: {
      intro: { text: "", color: "#ffffff", font, size: 64, dim: 0.8, effect: "plain" },
      outro: { text: "", color: "#ffffff", font, size: 48, dim: 0.8, effect: "plain" },
    },
    margins: { ...DEFAULT_MARGINS, guide: false },
    date: { ...DEFAULT_DATE_STYLE },
  };
}

/**
 * Distance in px (at 1080 reference) from each edge to the nearest overlay content, so short-video
 * apps' buttons and captions do not cover it.
 */
export const DEFAULT_MARGINS = { top: 48, bottom: 24, left: 24, right: 24 };
// Margins on opposite sides together never take more than this share of the picture.
const MAX_MARGIN_SHARE = 0.6;

/**
 * @typedef {Object} SafeArea
 * @property {number} u   layout unit, 1 at 1080p
 * @property {number} x0
 * @property {number} x1
 * @property {number} y0
 * @property {number} y1
 * @property {number} cx
 * @property {number} cy
 */

/** @returns {SafeArea} */
function safeArea(ctx, overlay) {
  const { width, height } = ctx.canvas;
  const u = Math.min(width, height) / 1080;
  const m = { ...DEFAULT_MARGINS, ...overlay?.margins };
  const fit = (a, b, total) => {
    const k = Math.min(1, (total * MAX_MARGIN_SHARE) / Math.max(1, a + b));
    return [a * k, b * k];
  };
  const [left, right] = fit(Math.max(0, m.left) * u, Math.max(0, m.right) * u, width);
  const [top, bottom] = fit(Math.max(0, m.top) * u, Math.max(0, m.bottom) * u, height);
  const x0 = left;
  const x1 = width - right;
  const y0 = top;
  const y1 = height - bottom;
  return { u, x0, x1, y0, y1, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 };
}

/** Preview-only outline of the safe area. */
function drawSafeGuide(ctx, area) {
  const { u, x0, x1, y0, y1 } = area;
  ctx.save();
  ctx.strokeStyle = "rgba(250,204,21,0.9)";
  ctx.lineWidth = 2 * u;
  ctx.setLineDash([12 * u, 8 * u]);
  ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
  ctx.setLineDash([]);
  ctx.fillStyle = "rgba(250,204,21,0.9)";
  ctx.font = `600 ${Math.round(18 * u)}px ${DEFAULT_FONT}`;
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.fillText("安全区（仅预览显示）", x0 + 8 * u, y0 + 6 * u);
  ctx.restore();
}

/** Title text effects; the style's colour is the base colour where the effect uses one. */
export const TEXT_EFFECTS = {
  plain: "简洁阴影",
  stroke: "粗描边",
  gold: "鎏金",
  neon: "霓虹发光",
  extrude: "立体",
  rainbow: "炫彩渐变",
  banner: "标签底",
  outline: "空心描边",
  glow: "柔光",
  double: "双层描边",
  chrome: "金属银",
  fire: "火焰",
  ice: "冰晶",
  candy: "糖果",
  longShadow: "长投影",
  glitch: "故障风",
  retro: "复古",
  underline: "下划线",
  frame: "线框",
  gradientBanner: "渐变标签",
};

function darker(hex, k) {
  const n = parseInt(hex.slice(1), 16);
  const c = (shift) => Math.round(((n >> shift) & 255) * k);
  return `rgb(${c(16)},${c(8)},${c(0)})`;
}

function isLight(hex) {
  const n = parseInt(hex.slice(1), 16);
  return 0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255) > 160;
}

/** Draws one centred title line with its effect; returns the height it takes. */
function drawStyledLine(ctx, text, x, y, style, u, maxWidth) {
  const px = Math.round(style.size * u);
  const effect = TEXT_EFFECTS[style.effect] ? style.effect : "plain";
  ctx.save();
  ctx.font = `${effect === "plain" ? 600 : 800} ${px}px ${style.font}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  ctx.lineJoin = "round";
  const w = Math.min(ctx.measureText(text).width, maxWidth ?? Infinity);
  const left = x - w / 2;
  const fill = (paint) => {
    ctx.fillStyle = paint;
    ctx.fillText(text, x, y, maxWidth);
  };
  const stroke = (paint, width) => {
    ctx.strokeStyle = paint;
    ctx.lineWidth = width;
    ctx.strokeText(text, x, y, maxWidth);
  };
  const shadow = (color, blur, offsetY = 0) => {
    ctx.shadowColor = color;
    ctx.shadowBlur = blur;
    ctx.shadowOffsetY = offsetY;
  };
  const vgrad = (stops) => {
    const g = ctx.createLinearGradient(0, y, 0, y + px);
    for (const [at, color] of stops) g.addColorStop(at, color);
    return g;
  };
  const textAt = (paint, dx, dy) => {
    ctx.fillStyle = paint;
    ctx.fillText(text, x + dx, y + dy, maxWidth);
  };
  let height = px * 1.25;

  switch (effect) {
    case "stroke":
      shadow("rgba(0,0,0,0.5)", 6 * u, 3 * u);
      stroke(isLight(style.color) ? "#111111" : "#ffffff", px * 0.16);
      shadow("transparent", 0);
      fill(style.color);
      break;
    case "gold": {
      const g = ctx.createLinearGradient(0, y, 0, y + px);
      g.addColorStop(0, "#fff8d6");
      g.addColorStop(0.45, "#f7c948");
      g.addColorStop(0.55, "#c98a12");
      g.addColorStop(1, "#ffe08a");
      shadow("rgba(0,0,0,0.6)", 8 * u, 4 * u);
      stroke("#4a2c00", px * 0.12);
      shadow("transparent", 0);
      fill(g);
      break;
    }
    case "neon":
      shadow(style.color, px * 0.5);
      fill(style.color);
      fill(style.color);
      shadow("transparent", 0);
      stroke("rgba(255,255,255,0.9)", Math.max(1, px * 0.025));
      break;
    case "extrude": {
      const depth = Math.max(4, Math.round(px * 0.12));
      for (let i = depth; i > 0; i--) {
        // Farther layers are darker, so the extruded side reads as shaded.
        ctx.fillStyle = darker(style.color, 0.55 - (0.3 * i) / depth);
        ctx.fillText(text, x + i * 0.8, y + i, maxWidth);
      }
      shadow("rgba(0,0,0,0.5)", 10 * u, depth);
      fill(style.color);
      break;
    }
    case "rainbow": {
      const g = ctx.createLinearGradient(left, 0, left + w, 0);
      g.addColorStop(0, "#ff5f6d");
      g.addColorStop(0.35, "#ffc371");
      g.addColorStop(0.65, "#47e5bc");
      g.addColorStop(1, "#4a8dff");
      shadow("rgba(0,0,0,0.55)", 6 * u, 3 * u);
      stroke("#ffffff", px * 0.1);
      shadow("transparent", 0);
      fill(g);
      break;
    }
    case "banner": {
      const padX = px * 0.45;
      const padY = px * 0.18;
      ctx.fillStyle = style.color;
      shadow("rgba(0,0,0,0.45)", 10 * u, 4 * u);
      roundedRect(ctx, left - padX, y, w + padX * 2, px + padY * 2, px * 0.25);
      shadow("transparent", 0);
      ctx.fillStyle = isLight(style.color) ? "#111111" : "#ffffff";
      ctx.fillText(text, x, y + padY, maxWidth);
      height = px + padY * 2 + px * 0.3;
      break;
    }
    case "outline":
      shadow("rgba(0,0,0,0.7)", 6 * u, 2 * u);
      stroke(style.color, Math.max(2, px * 0.06));
      break;
    case "glow":
      shadow("rgba(255,255,255,0.95)", px * 0.35);
      fill(style.color);
      fill(style.color);
      break;
    case "double":
      shadow("rgba(0,0,0,0.5)", 6 * u, 3 * u);
      stroke(style.color, px * 0.34);
      shadow("transparent", 0);
      stroke("#ffffff", px * 0.16);
      fill(darker(style.color, 0.35));
      break;
    case "chrome":
      shadow("rgba(0,0,0,0.6)", 8 * u, 4 * u);
      stroke("#2b3036", px * 0.1);
      shadow("transparent", 0);
      fill(vgrad([[0, "#ffffff"], [0.45, "#d8dde3"], [0.5, "#8a939c"], [0.56, "#c3c9d0"], [1, "#f4f6f8"]]));
      break;
    case "fire":
      shadow("rgba(255,90,0,0.9)", px * 0.4);
      fill(vgrad([[0, "#fff3a0"], [0.4, "#ffb300"], [0.75, "#ff5a00"], [1, "#c41e00"]]));
      shadow("transparent", 0);
      stroke("rgba(120,20,0,0.9)", Math.max(1, px * 0.03));
      break;
    case "ice":
      shadow("rgba(120,220,255,0.85)", px * 0.3);
      stroke("#0b5d8a", px * 0.1);
      shadow("transparent", 0);
      fill(vgrad([[0, "#ffffff"], [0.5, "#bff3ff"], [1, "#4fc3f7"]]));
      break;
    case "candy":
      shadow("rgba(0,0,0,0.45)", 4 * u, px * 0.08);
      stroke("#ffffff", px * 0.22);
      shadow("transparent", 0);
      fill(vgrad([[0, "#ffffff"], [0.35, style.color], [1, darker(style.color, 0.75)]]));
      break;
    case "longShadow": {
      // Many faint copies pile up into a shadow that fades away from the text.
      const length = Math.round(px * 0.45);
      for (let i = length; i > 0; i--) textAt("rgba(0,0,0,0.07)", i, i);
      fill(style.color);
      break;
    }
    case "glitch": {
      const d = Math.max(2, px * 0.05);
      textAt("rgba(255,0,90,0.85)", -d, 0);
      textAt("rgba(0,229,255,0.85)", d, 0);
      fill(style.color);
      break;
    }
    case "retro": {
      const d = Math.max(2, px * 0.07);
      textAt("#1b1b1b", d * 1.7, d * 1.7);
      textAt("#d7263d", d, d);
      fill(style.color);
      stroke("#1b1b1b", Math.max(1, px * 0.04));
      break;
    }
    case "underline":
      shadow("rgba(0,0,0,0.55)", 6 * u, 2 * u);
      fill("#ffffff");
      ctx.fillStyle = style.color;
      roundedRect(ctx, left - w * 0.03, y + px * 1.08, w * 1.06, px * 0.12, px * 0.06);
      height = px * 1.45;
      break;
    case "frame": {
      const pad = px * 0.3;
      shadow("rgba(0,0,0,0.55)", 6 * u, 2 * u);
      ctx.strokeStyle = style.color;
      ctx.lineWidth = Math.max(2, px * 0.06);
      ctx.strokeRect(left - pad, y, w + pad * 2, px + pad);
      textAt(style.color, 0, pad * 0.5);
      height = px + pad + px * 0.35;
      break;
    }
    case "gradientBanner": {
      const padX = px * 0.45;
      const padY = px * 0.18;
      const g = ctx.createLinearGradient(left - padX, 0, left + w + padX, 0);
      g.addColorStop(0, style.color);
      g.addColorStop(1, darker(style.color, 0.5));
      ctx.fillStyle = g;
      shadow("rgba(0,0,0,0.45)", 10 * u, 4 * u);
      roundedRect(ctx, left - padX, y, w + padX * 2, px + padY * 2, px * 0.25);
      shadow("transparent", 0);
      ctx.fillStyle = "#ffffff";
      ctx.fillText(text, x, y + padY, maxWidth);
      height = px + padY * 2 + px * 0.3;
      break;
    }
    default:
      shadow("rgba(0,0,0,0.55)", 4 * u, 2 * u);
      fill(style.color);
  }
  ctx.restore();
  return height;
}

function drawCustomTitles(ctx, area, overlay) {
  const { u, x0, x1, y0, cx } = area;
  let y = y0;
  for (const style of [overlay.main, overlay.sub]) {
    if (style.on && style.text.trim()) y += drawStyledLine(ctx, style.text.trim(), cx, y, style, u, x1 - x0);
  }
  ctx.textAlign = "left";
}

const DEFAULT_FONT = '"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif';

function drawAttribution(ctx, area) {
  const { u, x0, x1, y1 } = area;
  ctx.font = `${Math.round(18 * u)}px "Segoe UI", sans-serif`;
  ctx.fillStyle = "rgba(255,255,255,0.7)";
  ctx.textAlign = "right";
  ctx.textBaseline = "bottom";
  ctx.fillText(ATTRIBUTION, x1, y1, x1 - x0);
  ctx.textAlign = "left";
}

function niceDistance(maxMeters) {
  const pow = 10 ** Math.floor(Math.log10(maxMeters));
  let best = pow;
  for (const step of [1, 2, 5]) if (step * pow <= maxMeters) best = step * pow;
  return best;
}

/**
 * North arrow in the top-right corner of the safe area, turned by the camera `heading` in degrees,
 * and a scale bar whose baseline is at `y` when `metersPerPixel` is known.
 */
function drawMapDecor(ctx, area, metersPerPixel, y, heading = 0) {
  const { width } = ctx.canvas;
  const { u } = area;
  const r = 22 * u;
  ctx.save();
  ctx.translate(area.x1 - 32 * u, area.y0 + 24 * u);
  ctx.rotate((-heading * Math.PI) / 180);
  ctx.shadowColor = "rgba(0,0,0,0.6)";
  ctx.shadowBlur = 4 * u;
  ctx.fillStyle = "#ffffff";
  ctx.beginPath();
  ctx.moveTo(0, -r);
  ctx.lineTo(r * 0.55, r * 0.7);
  ctx.lineTo(0, r * 0.35);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = "rgba(255,255,255,0.45)";
  ctx.beginPath();
  ctx.moveTo(0, -r);
  ctx.lineTo(-r * 0.55, r * 0.7);
  ctx.lineTo(0, r * 0.35);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = "#ffffff";
  ctx.font = `700 ${Math.round(20 * u)}px "Segoe UI", sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "bottom";
  ctx.fillText("N", 0, -r - 4 * u);
  ctx.setTransform(1, 0, 0, 1, 0, 0);

  if (metersPerPixel > 0) {
    const meters = niceDistance(metersPerPixel * Math.min(width * 0.22, (area.x1 - area.x0) * 0.4));
    const len = meters / metersPerPixel;
    const x0 = area.x0 + 16 * u;
    ctx.fillRect(x0, y - 3 * u, len, 6 * u);
    ctx.fillRect(x0, y - 12 * u, 3 * u, 15 * u);
    ctx.fillRect(x0 + len - 3 * u, y - 12 * u, 3 * u, 15 * u);
    ctx.textAlign = "left";
    ctx.font = `600 ${Math.round(20 * u)}px "Segoe UI", sans-serif`;
    ctx.fillText(meters >= 1000 ? `${meters / 1000} km` : `${meters} m`, x0, y - 14 * u);
  }
  ctx.restore();
}

// ------------------------------------------------------------ capture date badge

export const DATE_LAYOUTS = {
  card: "深色卡片",
  glass: "毛玻璃",
  accent: "强调条",
  pill: "胶囊",
  plain: "无底大字",
  calendar: "日历牌",
  stamp: "印章",
  digital: "数码屏",
};

export const DATE_FORMATS = {
  dash: "2025-02-12",
  dot: "2025.02.12",
  slash: "2025/02/12",
  cn: "2025年02月12日",
  cnMonth: "2025年2月",
};

/** Screen positions of the date badge; keys are row (t/b) + column (l/c/r). */
export const DATE_POSITIONS = {
  tl: "左上",
  tc: "上中",
  tr: "右上",
  bl: "左下",
  bc: "下中",
  br: "右下",
};

/**
 * @typedef {Object} DateStyle
 * @property {keyof DATE_LAYOUTS} layout
 * @property {keyof DATE_FORMATS} format
 * @property {keyof DATE_POSITIONS} [pos]  screen position of the badge, default bottom centre
 * @property {string} label    text above the date; blank hides it
 * @property {string} color    #rrggbb, for the layouts that colour the date
 * @property {string} font
 * @property {number} size     px of the date at 1080 reference in the card layout; other layouts scale from it
 * @property {string} effect   a key of TEXT_EFFECTS
 */

export const DEFAULT_DATE_STYLE = {
  layout: "card",
  format: "dash",
  pos: "bc",
  label: "拍摄日期",
  color: "#ffffff",
  font: DEFAULT_FONT,
  size: 64,
  effect: "plain",
};

function formatDate(iso, format) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso ?? "");
  if (!match) return iso;
  const [, y, m, d] = match;
  switch (format) {
    case "dot":
      return `${y}.${m}.${d}`;
    case "slash":
      return `${y}/${m}/${d}`;
    case "cn":
      return `${y}年${m}月${d}日`;
    case "cnMonth":
      return `${y}年${Number(m)}月`;
    default:
      return iso;
  }
}

/**
 * Draws the capture date, its label and the author line in the chosen style at the configured
 * screen position. `bottom` is the default lower anchor (just above the timeline).
 */
function drawDateBadge(ctx, area, isoDate, overlay, bottom) {
  const { u, cx } = area;
  const style = { ...DEFAULT_DATE_STYLE, ...overlay.date };
  const layout = DATE_LAYOUTS[style.layout] ? style.layout : "card";
  const pos = DATE_POSITIONS[style.pos] ? style.pos : "bc";
  const date = formatDate(isoDate, style.format);
  const label = style.label?.trim() ?? "";
  const author = overlay.author?.trim() ? `制作：${overlay.author.trim()}` : "";
  // Centre-x and bottom-y of the badge at the chosen screen position. Top rows hang the badge just
  // inside the safe area's top edge; left/right columns keep a small inset and the badge is clamped
  // so it never leaves the safe area.
  const place = (w, h) => {
    const inset = 20 * u;
    const x =
      pos.endsWith("l")
        ? Math.min(area.x0 + inset + w / 2, area.x1 - w / 2)
        : pos.endsWith("r")
          ? Math.max(area.x1 - inset - w / 2, area.x0 + w / 2)
          : cx;
    return { x, bottom: pos.startsWith("t") ? area.y0 + inset + h : bottom };
  };
  const maxWidth = area.x1 - area.x0;
  const s = style.size * u;
  const textFont = (size, weight = 400, font = DEFAULT_FONT) => `${weight} ${Math.round(size)}px ${font}`;
  const measure = (text, font) => {
    ctx.font = font;
    return Math.min(ctx.measureText(text).width, maxWidth);
  };
  const dateWeight = TEXT_EFFECTS[style.effect] && style.effect !== "plain" ? 800 : 600;
  // Date text with the chosen colour, font and effect; `size` is in canvas px.
  const styledDate = (text, top, size, x = cx) =>
    drawStyledLine(ctx, text, x, top, { font: style.font, color: style.color, size: size / u, effect: style.effect }, u, maxWidth);
  const plainText = (text, x, top, size, color, { weight = 400, font, shadow = false, align = "center" } = {}) => {
    ctx.save();
    ctx.font = textFont(size, weight, font);
    ctx.fillStyle = color;
    ctx.textAlign = align;
    ctx.textBaseline = "top";
    if (shadow) {
      ctx.shadowColor = "rgba(0,0,0,0.7)";
      ctx.shadowBlur = 6 * u;
      ctx.shadowOffsetY = 2 * u;
    }
    ctx.fillText(text, x, top, maxWidth);
    ctx.restore();
  };
  const labelSize = 28 * u;
  const authorSize = 24 * u;

  ctx.save();
  switch (layout) {
    case "pill": {
      const dateSize = s * 0.62;
      const gap = label ? 16 * u : 0;
      const labelW = label ? measure(label, textFont(labelSize * 0.85)) : 0;
      const dateW = measure(date, textFont(dateSize, dateWeight, style.font));
      const h = Math.max(dateSize * 1.5, 60 * u);
      const w = labelW + gap + dateW + 56 * u;
      const p = place(w, h);
      const top = p.bottom - h - (author ? 36 * u : 0);
      ctx.fillStyle = "rgba(10,14,19,0.75)";
      roundedRect(ctx, p.x - w / 2, top, w, h, h / 2);
      const x0 = p.x - w / 2 + 28 * u;
      if (label) plainText(label, x0, top + (h - labelSize * 0.85) / 2, labelSize * 0.85, "rgba(255,255,255,0.72)", { align: "left" });
      styledDate(date, top + (h - dateSize) / 2, dateSize, x0 + labelW + gap + dateW / 2);
      if (author) plainText(author, p.x, top + h + 8 * u, authorSize, "rgba(255,255,255,0.9)", { shadow: true });
      break;
    }
    case "plain": {
      const dateSize = s * 1.2;
      const w = Math.max(
        measure(date, textFont(dateSize, dateWeight, style.font)),
        label ? measure(label, textFont(labelSize)) : 0,
        author ? measure(author, textFont(authorSize)) : 0,
      );
      const h = (label ? labelSize * 1.3 : 0) + dateSize * 1.25 + (author ? authorSize * 1.4 : 0);
      const p = place(w, h);
      let top = p.bottom - h;
      if (label) {
        plainText(label, p.x, top, labelSize, "rgba(255,255,255,0.9)", { shadow: true });
        top += labelSize * 1.3;
      }
      styledDate(date, top, dateSize, p.x);
      if (author) plainText(author, p.x, top + dateSize * 1.25, authorSize, "rgba(255,255,255,0.9)", { shadow: true });
      break;
    }
    case "calendar": {
      const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate ?? "");
      const head = match ? `${match[1]}年` : date;
      const body = match ? `${Number(match[2])}月${Number(match[3])}日` : "";
      const bodySize = s * 0.85;
      const headH = 52 * u;
      const bodyH = bodySize * 1.4 + (label ? 34 * u : 12 * u);
      const w = Math.max(measure(body, textFont(bodySize, 800)) + 64 * u, 240 * u);
      const h = headH + bodyH;
      const p = place(w, h);
      const top = p.bottom - h - (author ? 36 * u : 0);
      ctx.shadowColor = "rgba(0,0,0,0.45)";
      ctx.shadowBlur = 12 * u;
      ctx.shadowOffsetY = 4 * u;
      ctx.fillStyle = "#ffffff";
      roundedRect(ctx, p.x - w / 2, top, w, h, 14 * u);
      ctx.shadowColor = "transparent";
      ctx.fillStyle = "#e53935";
      ctx.beginPath();
      ctx.roundRect(p.x - w / 2, top, w, headH, [14 * u, 14 * u, 0, 0]);
      ctx.fill();
      plainText(head, p.x, top + (headH - 28 * u) / 2, 28 * u, "#ffffff", { weight: 700 });
      if (body) plainText(body, p.x, top + headH + bodySize * 0.2, bodySize, "#222222", { weight: 800 });
      if (label) plainText(label, p.x, top + headH + bodySize * 1.4, 20 * u, "#888888");
      if (author) plainText(author, p.x, top + h + 8 * u, authorSize, "rgba(255,255,255,0.9)", { shadow: true });
      break;
    }
    case "stamp": {
      const dateSize = s * 0.75;
      const red = "#e0283c";
      const labelH = label ? labelSize * 1.2 : 0;
      const w = Math.max(measure(date, textFont(dateSize, 800)), label ? measure(label, textFont(labelSize)) : 0) + 56 * u;
      const h = labelH + dateSize * 1.3 + 32 * u;
      const p = place(w, h);
      const top = p.bottom - h - (author ? 40 * u : 0);
      ctx.translate(p.x, top + h / 2);
      ctx.rotate((-5 * Math.PI) / 180);
      ctx.fillStyle = "rgba(255,255,255,0.12)";
      ctx.fillRect(-w / 2, -h / 2, w, h);
      ctx.strokeStyle = red;
      ctx.lineWidth = 5 * u;
      ctx.strokeRect(-w / 2, -h / 2, w, h);
      ctx.lineWidth = 2 * u;
      ctx.strokeRect(-w / 2 + 9 * u, -h / 2 + 9 * u, w - 18 * u, h - 18 * u);
      if (label) plainText(label, 0, -h / 2 + 18 * u, labelSize, red, { weight: 700 });
      plainText(date, 0, -h / 2 + 16 * u + labelH, dateSize, red, { weight: 800 });
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      if (author) plainText(author, p.x, top + h + 12 * u, authorSize, "rgba(255,255,255,0.9)", { shadow: true });
      break;
    }
    case "digital": {
      const dateSize = s * 0.9;
      const mono = 'Consolas,"Courier New",monospace';
      const green = "#39ff14";
      const labelH = label ? labelSize * 1.2 : 0;
      const authorH = author ? authorSize * 1.5 : 0;
      const w = Math.max(measure(date, textFont(dateSize, 700, mono)), label ? measure(label, textFont(labelSize)) : 0) + 56 * u;
      const h = labelH + dateSize * 1.3 + authorH + 24 * u;
      const p = place(w, h);
      const top = p.bottom - h;
      ctx.fillStyle = "rgba(0,0,0,0.85)";
      ctx.strokeStyle = "rgba(57,255,20,0.6)";
      ctx.lineWidth = 2 * u;
      roundedRect(ctx, p.x - w / 2, top, w, h, 10 * u);
      ctx.strokeRect(p.x - w / 2 + 4 * u, top + 4 * u, w - 8 * u, h - 8 * u);
      if (label) plainText(label, p.x, top + 14 * u, labelSize * 0.85, "rgba(57,255,20,0.7)");
      ctx.save();
      ctx.shadowColor = green;
      ctx.shadowBlur = 14 * u;
      plainText(date, p.x, top + 12 * u + labelH, dateSize, green, { weight: 700, font: mono });
      ctx.restore();
      if (author) plainText(author, p.x, top + 12 * u + labelH + dateSize * 1.3, authorSize, "rgba(57,255,20,0.75)");
      break;
    }
    default: {
      // card, glass and accent share one box: label, date, then the author line.
      const accent = layout === "accent" ? 10 * u : 0;
      const labelH = label ? 46 * u : 16 * u;
      const dateW = measure(date, textFont(s, dateWeight, style.font));
      const w = Math.max(dateW, label ? measure(label, textFont(labelSize)) : 0, author ? measure(author, textFont(authorSize)) : 0) + 48 * u + accent;
      const h = labelH + s * 1.15 + (author ? 40 * u : 0) + 10 * u;
      const p = place(w, h);
      const top = p.bottom - h;
      const left = p.x - w / 2;
      if (layout === "glass") {
        ctx.shadowColor = "rgba(0,0,0,0.35)";
        ctx.shadowBlur = 16 * u;
        ctx.fillStyle = "rgba(255,255,255,0.16)";
        roundedRect(ctx, left, top, w, h, 20 * u);
        ctx.shadowColor = "transparent";
        ctx.strokeStyle = "rgba(255,255,255,0.45)";
        ctx.lineWidth = 1.5 * u;
        ctx.beginPath();
        ctx.roundRect(left, top, w, h, 20 * u);
        ctx.stroke();
      } else {
        ctx.fillStyle = layout === "accent" ? "rgba(10,14,19,0.8)" : "rgba(10,14,19,0.72)";
        roundedRect(ctx, left, top, w, h, (layout === "accent" ? 10 : 20) * u);
        if (accent) {
          ctx.fillStyle = "#2dd4bf";
          ctx.beginPath();
          ctx.roundRect(left, top, accent, h, [10 * u, 0, 0, 10 * u]);
          ctx.fill();
        }
      }
      const textCx = p.x + accent / 2;
      const labelColor = layout === "glass" ? "rgba(255,255,255,0.88)" : "rgba(255,255,255,0.72)";
      if (label) plainText(label, textCx, top + 16 * u, labelSize, labelColor);
      styledDate(date, top + labelH, s, textCx);
      if (author) plainText(author, textCx, top + labelH + s * 1.15, authorSize, labelColor);
    }
  }
  ctx.restore();
}

/**
 * @typedef {Object} MapDecor
 * @property {boolean} [compass]       draw the north arrow and scale bar
 * @property {number} [metersPerPixel] ground distance of one output pixel at scale 1
 * @property {number} [scale]          current magnification of the picture (Ken Burns)
 * @property {number} [heading]        camera heading in degrees (3D orbit), turns the north arrow
 */

function drawOverlay(ctx, frame, progress, frames, overlay = defaultOverlay(), decor = {}) {
  const area = safeArea(ctx, overlay);
  const { u } = area;

  drawCustomTitles(ctx, area, overlay);

  // Progress bar with one tick per frame; its panel ends 30u above the attribution line.
  const barY = area.y1 - 66 * u;
  const barTop = barY - 40 * u;
  drawDateBadge(ctx, area, frame.captureDate, overlay, barTop - 20 * u);

  const barX0 = area.x0 + 16 * u;
  const barX1 = area.x1 - 16 * u;
  ctx.fillStyle = "rgba(10,14,19,0.6)";
  roundedRect(ctx, barX0 - 16 * u, barY - 40 * u, barX1 - barX0 + 32 * u, 76 * u, 16 * u);
  ctx.fillStyle = "rgba(255,255,255,0.35)";
  ctx.fillRect(barX0, barY - 2 * u, barX1 - barX0, 4 * u);
  frames.forEach((_, i) => {
    const x = barX0 + ((barX1 - barX0) * i) / Math.max(1, frames.length - 1);
    ctx.fillRect(x - 1.5 * u, barY - 10 * u, 3 * u, 20 * u);
  });
  const markerX = barX0 + (barX1 - barX0) * progress;
  ctx.fillStyle = "#2dd4bf";
  ctx.fillRect(barX0, barY - 3 * u, markerX - barX0, 6 * u);
  ctx.beginPath();
  ctx.arc(markerX, barY, 12 * u, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "rgba(255,255,255,0.85)";
  ctx.font = `${Math.round(22 * u)}px "Segoe UI", sans-serif`;
  ctx.textBaseline = "top";
  ctx.fillText(frames[0].captureDate.slice(0, 4), barX0, barY + 16 * u);
  ctx.textAlign = "right";
  ctx.fillText(frames.at(-1).captureDate.slice(0, 4), barX1, barY + 16 * u);
  ctx.textAlign = "left";

  if (decor.compass) drawMapDecor(ctx, area, decor.metersPerPixel / (decor.scale ?? 1), barTop - 28 * u, decor.heading);
  drawAttribution(ctx, area);
}

/** @typedef {'crossfade'|'fade'|'pageFlip'|'slide'|'wipe'|'zoom'} TransitionKind */

/** UI label for each transition style (preview + export). */
export const TRANSITION_LABELS = {
  crossfade: "叠化",
  fade: "渐隐渐显",
  pageFlip: "翻页",
  slide: "滑入",
  wipe: "擦除",
  zoom: "缩放",
};

function easeInOut(t) {
  return t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
}

/**
 * Blends `from` into `to` over t in [0, 1]. Bitmaps may be null while decoding.
 * @param {CanvasRenderingContext2D} ctx
 * @param {ImageBitmap|null|undefined} from
 * @param {ImageBitmap|null|undefined} to
 * @param {number} t
 * @param {number} w
 * @param {number} h
 * @param {TransitionKind} kind
 * @param {number} [sFrom]  magnification of `from` around the centre
 * @param {number} [sTo]    magnification of `to` around the centre
 */
function drawTransition(ctx, from, to, t, w, h, kind, sFrom = 1, sTo = 1) {
  const p = easeInOut(Math.min(1, Math.max(0, t)));
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;

  const place = (img, s, dx = 0) => {
    if (img) ctx.drawImage(img, dx + (w - w * s) / 2, (h - h * s) / 2, w * s, h * s);
  };
  const drawFull = (img) => place(img, img === from ? sFrom : sTo);

  switch (kind) {
    case "fade": {
      ctx.fillStyle = "#000";
      ctx.fillRect(0, 0, w, h);
      if (from) {
        ctx.globalAlpha = p < 0.5 ? 1 - p * 2 : 0;
        drawFull(from);
      }
      if (to) {
        ctx.globalAlpha = p < 0.5 ? 0 : (p - 0.5) * 2;
        drawFull(to);
      }
      ctx.globalAlpha = 1;
      break;
    }
    case "pageFlip": {
      ctx.fillStyle = "#000";
      ctx.fillRect(0, 0, w, h);
      drawFull(to);
      if (from && p < 1) {
        ctx.save();
        ctx.translate(w, 0);
        ctx.scale(Math.max(0.001, 1 - p), 1);
        ctx.drawImage(from, -w + (w - w * sFrom) / 2, (h - h * sFrom) / 2, w * sFrom, h * sFrom);
        ctx.restore();
        const edge = w * (1 - p);
        const g = ctx.createLinearGradient(edge - 48, 0, edge + 24, 0);
        g.addColorStop(0, "rgba(0,0,0,0)");
        g.addColorStop(1, "rgba(0,0,0,0.4)");
        ctx.fillStyle = g;
        ctx.fillRect(Math.max(0, edge - 48), 0, 72, h);
      }
      break;
    }
    case "slide": {
      ctx.fillStyle = "#000";
      ctx.fillRect(0, 0, w, h);
      drawFull(from);
      if (to) {
        place(to, sTo, w * (1 - p));
      }
      break;
    }
    case "wipe": {
      drawFull(from);
      if (to) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, 0, w * p, h);
        ctx.clip();
        drawFull(to);
        ctx.restore();
      }
      break;
    }
    case "zoom": {
      ctx.fillStyle = "#000";
      ctx.fillRect(0, 0, w, h);
      if (from) {
        ctx.globalAlpha = 1 - p;
        place(from, (1 + p * 0.1) * sFrom);
      }
      if (to) {
        ctx.globalAlpha = p;
        place(to, (0.9 + p * 0.1) * sTo);
      }
      ctx.globalAlpha = 1;
      break;
    }
    case "crossfade":
    default: {
      drawFull(from);
      if (to && p > 0) {
        ctx.globalAlpha = p;
        drawFull(to);
        ctx.globalAlpha = 1;
      }
      break;
    }
  }
}

/** @param {VideoOverlay | (() => VideoOverlay)} overlay */
function resolveOverlay(overlay) {
  return typeof overlay === "function" ? overlay() : overlay;
}

// ------------------------------------------------------------ title cards

const CARD_MS = 2500;
const CARD_FADE_MS = 600;
// Lines after the first are drawn at this share of the first line's size.
const CARD_LINE_SCALE = 0.55;

/**
 * Turns a card template into lines. A line whose placeholders all came out empty is dropped,
 * so "制作：{制作者}" disappears when no author is set.
 */
function cardLines(card, defaultText, vars) {
  const lines = [];
  for (const raw of (card.text.trim() ? card.text : defaultText).split("\n")) {
    let hasVar = false;
    let filled = false;
    const text = raw
      .replace(/\{([^{}]+)\}/g, (match, key) => {
        if (!(key in vars)) return match;
        hasVar = true;
        if (vars[key]) filled = true;
        return vars[key];
      })
      .trim();
    if (!text || (hasVar && !filled)) continue;
    const first = !lines.length;
    lines.push({
      text,
      size: first ? card.size : card.size * CARD_LINE_SCALE,
      weight: first ? 700 : 400,
      alpha: first ? 1 : 0.85,
    });
  }
  return lines;
}

function cardVars(first, last, count, overlay) {
  return {
    标题: overlay.main.text.trim() || "影像变化",
    副标题: overlay.sub.text.trim(),
    起止日期: `${first.captureDate}  →  ${last.captureDate}`,
    起始日期: first.captureDate,
    结束日期: last.captureDate,
    期数: String(count),
    制作者: overlay.author?.trim() ?? "",
  };
}

/** Darkens the picture by `card.dim` and centres the lines in the safe area; `alpha` fades the whole card. */
function drawCard(ctx, area, card, lines, alpha) {
  if (alpha <= 0) return;
  const { width, height } = ctx.canvas;
  const { u } = area;
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.fillStyle = `rgba(5,8,12,${card.dim})`;
  ctx.fillRect(0, 0, width, height);
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.shadowColor = "rgba(0,0,0,0.6)";
  ctx.shadowBlur = 6 * u;
  ctx.fillStyle = card.color;
  const lineHeight = (l) => l.size * u * 1.6;
  const maxWidth = area.x1 - area.x0 - 32 * u;
  let y = area.cy - lines.reduce((sum, l) => sum + lineHeight(l), 0) / 2;
  for (const [i, l] of lines.entries()) {
    ctx.globalAlpha = alpha * l.alpha;
    if (i === 0) {
      // The headline carries the card's art effect; drawStyledLine places text by its top edge.
      const style = { font: card.font || DEFAULT_FONT, color: card.color, size: l.size, effect: card.effect };
      const top = y + (lineHeight(l) - l.size * u) / 2;
      drawStyledLine(ctx, l.text, area.cx, top, style, u, maxWidth);
    } else {
      ctx.font = `${l.weight} ${Math.round(l.size * u)}px ${card.font || DEFAULT_FONT}`;
      ctx.fillText(l.text, area.cx, y + lineHeight(l) / 2, maxWidth);
    }
    y += lineHeight(l);
  }
  ctx.restore();
}

/**
 * Wraps a body of `bodyTotal` ms with optional intro and outro cards drawn over its first and last picture.
 * Card text and style are read on every frame, so edits show live; durations are fixed when playback starts.
 */
function withCards(ctx, bodyTotal, opts, drawBody, first, last, count, overlay) {
  const introMs = opts.intro ? opts.introMs ?? CARD_MS : 0;
  const outroMs = opts.outro ? opts.outroMs ?? CARD_MS : 0;
  const card = (key, defaultText, alpha) => {
    const current = resolveOverlay(overlay);
    const style = { ...defaultOverlay().cards[key], ...current.cards?.[key] };
    const lines = cardLines(style, defaultText, cardVars(first, last, count, current));
    drawCard(ctx, safeArea(ctx, current), style, lines, alpha);
  };
  const fadeIn = (ms) => Math.min(CARD_FADE_MS, ms / 3);
  const guide = () => {
    const current = resolveOverlay(overlay);
    if (opts.preview && current.margins?.guide) drawSafeGuide(ctx, safeArea(ctx, current));
  };
  return {
    total: introMs + bodyTotal + outroMs,
    drawAt(t) {
      if (t < introMs) {
        drawBody(0);
        card("intro", DEFAULT_INTRO_TEXT, Math.min(1, (introMs - t) / fadeIn(introMs)));
      } else {
        const tb = t - introMs;
        drawBody(Math.min(tb, bodyTotal));
        if (tb > bodyTotal) card("outro", DEFAULT_OUTRO_TEXT, Math.min(1, (tb - bodyTotal) / fadeIn(outroMs)));
      }
      guide();
    },
  };
}

// ------------------------------------------------------------ players

const RECORD_FPS = 30;

/**
 * Calls `onTick` every 1/RECORD_FPS s from a worker. A hidden tab stops animation frames, but a worker's timer
 * keeps going, so a recording keeps moving while the page is in the background.
 * @returns {() => void} stops the timer
 */
function paceFrames(onTick) {
  const source = `setInterval(() => postMessage(0), ${1000 / RECORD_FPS});`;
  const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
  const worker = new Worker(url);
  worker.onmessage = onTick;
  return () => {
    worker.terminate();
    URL.revokeObjectURL(url);
  };
}

/**
 * Runs `drawAt(t)` for `total` ms once `prepare` has resolved: every animation frame for the preview. A recording
 * (`opts.recording`) instead steps the clock by frames, paced by a worker, and hands each picture to the recorder.
 */
function startPlayer(prepare, total, drawAt, cleanup, opts = {}) {
  let stopped = false;
  let rafId = 0;
  let stopPacer = () => {};
  let finish = () => {};
  const done = (async () => {
    try {
      await prepare();
      if (stopped) return;
      if (opts.recording) {
        await new Promise((resolve) => {
          finish = resolve;
          let t = 0;
          stopPacer = paceFrames(() => {
            if (stopped) return resolve();
            const at = Math.min(t, total);
            drawAt(at);
            opts.recording.onFrame();
            if (at >= total) return resolve();
            t += 1000 / RECORD_FPS;
          });
        });
        return;
      }
      const start = performance.now();
      await new Promise((resolve) => {
        finish = resolve;
        const tick = () => {
          if (stopped) return resolve();
          const t = Math.min(performance.now() - start, total);
          drawAt(t);
          if (t >= total) return resolve();
          rafId = requestAnimationFrame(tick);
        };
        tick();
      });
    } finally {
      stopPacer();
      cleanup();
    }
  })();
  return {
    done,
    stop() {
      stopped = true;
      cancelAnimationFrame(rafId);
      finish();
    },
  };
}

const KEN_BURNS = 0.06;

/**
 * @typedef {Object} PlayOptions
 * @property {'sequence'|'compare'|'orbit'} [kind]  time-lapse of every frame, a before/after swipe of the first
 *   and last, or a 3D orbit played from captured `shots`
 * @property {import("./orbitvideo.js").OrbitShot[]} [shots]  orbit only
 * @property {number} [fps]           orbit only: shots per second
 * @property {number} holdMs
 * @property {number} fadeMs
 * @property {number} [endHoldMs]    extra hold on the first and last frame
 * @property {TransitionKind} [transition]
 * @property {boolean} [intro]
 * @property {boolean} [outro]
 * @property {number} [introMs]
 * @property {number} [outroMs]
 * @property {boolean} [kenBurns]    slow zoom while each frame is on screen
 * @property {boolean} [compass]     north arrow and scale bar
 * @property {boolean} [preview]     on-screen preview, where the safe-area guide may be drawn
 * @property {number} [metersPerPixel]  0 hides the scale bar
 * @property {number} [heading]      camera heading in degrees for the north arrow, when every frame shares one
 * @property {VideoOverlay | (() => VideoOverlay)} [overlay]  a function is read on every frame, so edits show live
 * @property {(i: number, n: number) => void} [onProgress]
 */

/**
 * Plays the frames on a canvas.
 * @param {HTMLCanvasElement} canvas
 * @param {VideoFrame[]} frames
 * @param {PlayOptions} opts
 * @returns {{done: Promise<void>, stop: () => void}}
 */
export function playVideo(canvas, frames, opts) {
  if (opts.kind === "orbit") return playOrbit(canvas, frames, opts);
  return opts.kind === "compare" ? playCompare(canvas, frames, opts) : playSequence(canvas, frames, opts);
}

function playSequence(canvas, frames, opts) {
  const { holdMs, fadeMs, endHoldMs = 0, transition = "crossfade", onProgress, overlay = defaultOverlay() } = opts;
  const ctx = canvas.getContext("2d");
  const n = frames.length;
  const holds = frames.map((_, i) => holdMs + (i === 0 || i === n - 1 ? endHoldMs : 0));
  const starts = [0];
  for (let i = 1; i < n; i++) starts.push(starts[i - 1] + holds[i - 1] + fadeMs);
  const bodyTotal = starts[n - 1] + holds[n - 1];

  const bitmaps = new Map();
  const ready = new Map();
  const bitmap = (i) => {
    if (i < 0 || i >= n) return null;
    if (!bitmaps.has(i)) bitmaps.set(i, createImageBitmap(frames[i].image));
    return bitmaps.get(i);
  };
  const release = (below) => {
    for (const [i, promise] of bitmaps) {
      if (i < below) {
        promise.then((b) => b.close());
        bitmaps.delete(i);
        ready.delete(i);
      }
    }
  };
  // Each frame zooms in from the start of its incoming transition to the end of its outgoing one.
  const scaleOf = (i, tb) => {
    if (!opts.kenBurns) return 1;
    const from = i > 0 ? starts[i] - fadeMs : 0;
    const to = i < n - 1 ? starts[i] + holds[i] + fadeMs : bodyTotal;
    return 1 + KEN_BURNS * Math.min(1, Math.max(0, (tb - from) / (to - from)));
  };

  let lastIndex = -1;
  const drawBody = (tb) => {
    let i = 0;
    while (i < n - 1 && starts[i + 1] <= tb) i++;
    const into = tb - starts[i];
    const fade = i < n - 1 && fadeMs > 0 && into > holds[i] ? (into - holds[i]) / fadeMs : 0;
    if (i !== lastIndex) {
      lastIndex = i;
      onProgress?.(i + 1, n);
      release(i);
      for (const k of [i + 1, i + 2]) bitmap(k)?.then((b) => ready.set(k, b));
    }
    const { width, height } = canvas;
    const current = ready.get(i);
    const next = ready.get(i + 1);
    const sCur = scaleOf(i, tb);
    const sNext = scaleOf(i + 1, tb);
    if (fade > 0) drawTransition(ctx, current, next, fade, width, height, transition, sCur, sNext);
    else drawTransition(ctx, current, null, 0, width, height, "crossfade", sCur);
    const showNext = fade > 0.5 && next;
    drawOverlay(ctx, showNext ? frames[i + 1] : frames[i], (i + fade) / Math.max(1, n - 1), frames, resolveOverlay(overlay), {
      compass: opts.compass,
      metersPerPixel: opts.metersPerPixel,
      scale: showNext ? sNext : sCur,
      heading: opts.heading,
    });
  };

  const { total, drawAt } = withCards(ctx, bodyTotal, opts, drawBody, frames[0], frames[n - 1], n, overlay);
  return startPlayer(
    async () => {
      // Decode the first two frames before the clock starts.
      ready.set(0, await bitmap(0));
      ready.set(1, await bitmap(1));
    },
    total,
    drawAt,
    () => release(Infinity),
    opts,
  );
}

// Divider position (share of the width showing the older picture) over time: [ms, from, to].
const COMPARE_STEPS = [
  [800, 1, 1],
  [2500, 1, 0],
  [800, 0, 0],
  [1500, 0, 0.5],
  [2000, 0.5, 0.5],
];

function drawPill(ctx, text, x, y, u, align) {
  ctx.font = `600 ${Math.round(28 * u)}px ${DEFAULT_FONT}`;
  const w = ctx.measureText(text).width + 32 * u;
  const h = 52 * u;
  const left = align === "left" ? x : x - w;
  ctx.fillStyle = "rgba(10,14,19,0.72)";
  roundedRect(ctx, left, y - h / 2, w, h, h / 2);
  ctx.fillStyle = "#ffffff";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, left + w / 2, y);
  ctx.textAlign = "left";
}

/** Before/after swipe between the first and the last frame. */
function playCompare(canvas, frames, opts) {
  const { overlay = defaultOverlay() } = opts;
  const ctx = canvas.getContext("2d");
  const before = frames[0];
  const after = frames.at(-1);
  const bodyTotal = COMPARE_STEPS.reduce((sum, [ms]) => sum + ms, 0);
  let bmpBefore = null;
  let bmpAfter = null;

  const positionAt = (tb) => {
    let t = tb;
    for (const [ms, from, to] of COMPARE_STEPS) {
      if (t <= ms) return from + (to - from) * easeInOut(t / ms);
      t -= ms;
    }
    return COMPARE_STEPS.at(-1)[2];
  };

  const drawBody = (tb) => {
    const { width, height } = canvas;
    const u = Math.min(width, height) / 1080;
    const x = width * positionAt(tb);
    ctx.globalAlpha = 1;
    ctx.drawImage(bmpAfter, 0, 0, width, height);
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, x, height);
    ctx.clip();
    ctx.drawImage(bmpBefore, 0, 0, width, height);
    ctx.restore();

    if (x > 0 && x < width) {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(x - 2 * u, 0, 4 * u, height);
      ctx.beginPath();
      ctx.arc(x, height / 2, 22 * u, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#0a0e13";
      ctx.font = `700 ${Math.round(22 * u)}px "Segoe UI", sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("⇆", x, height / 2);
      ctx.textAlign = "left";
    }

    // Each date label only shows on its own side of the divider.
    const current = resolveOverlay(overlay);
    const area = safeArea(ctx, current);
    const pillY = area.y1 - 116 * u;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, x, height);
    ctx.clip();
    drawPill(ctx, `拍摄 ${before.captureDate}`, area.x0 + 16 * u, pillY, u, "left");
    ctx.restore();
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, 0, width - x, height);
    ctx.clip();
    drawPill(ctx, `拍摄 ${after.captureDate}`, area.x1 - 16 * u, pillY, u, "right");
    ctx.restore();

    drawCustomTitles(ctx, area, current);
    if (current.author?.trim()) {
      ctx.font = `${Math.round(24 * u)}px ${DEFAULT_FONT}`;
      ctx.fillStyle = "rgba(255,255,255,0.8)";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(`制作：${current.author.trim()}`, area.cx, pillY + 60 * u, area.x1 - area.x0);
      ctx.textAlign = "left";
    }
    if (opts.compass) drawMapDecor(ctx, area, opts.metersPerPixel, pillY - 60 * u);
    drawAttribution(ctx, area);
  };

  const { total, drawAt } = withCards(ctx, bodyTotal, opts, drawBody, before, after, 2, overlay);
  return startPlayer(
    async () => {
      [bmpBefore, bmpAfter] = await Promise.all([createImageBitmap(before.image), createImageBitmap(after.image)]);
      opts.onProgress?.(1, 1);
    },
    total,
    drawAt,
    () => {
      bmpBefore?.close();
      bmpAfter?.close();
    },
    opts,
  );
}

// Decoded orbit shots kept ahead of the one on screen.
const ORBIT_LOOKAHEAD = 6;

/**
 * Plays captured 3D orbit shots in order. Where one release hands over to the next, the first
 * `fadeMs` of the new release fade in over the last shot of the previous one.
 */
function playOrbit(canvas, frames, opts) {
  const { shots, fps, fadeMs = 0, overlay = defaultOverlay() } = opts;
  const ctx = canvas.getContext("2d");
  const n = shots.length;
  const shotMs = 1000 / fps;
  const fadeShots = Math.round((fadeMs / 1000) * fps);
  const firstShot = [];
  shots.forEach((shot, i) => {
    if (firstShot[shot.frame] === undefined) firstShot[shot.frame] = i;
  });

  const decoded = new Map(); // index -> {promise, bitmap}
  const decode = (i) => {
    if (i < 0 || i >= n) return null;
    if (!decoded.has(i)) {
      const entry = { bitmap: null };
      entry.promise = createImageBitmap(shots[i].blob).then((b) => (entry.bitmap = b));
      decoded.set(i, entry);
    }
    return decoded.get(i);
  };
  const release = (keep) => {
    for (const [i, entry] of decoded) {
      if (keep.has(i)) continue;
      entry.promise.then((b) => b.close());
      decoded.delete(i);
    }
  };

  let lastIndex = -1;
  let lastDrawn = null;
  const drawBody = (tb) => {
    const i = Math.min(n - 1, Math.floor(tb / shotMs));
    const shot = shots[i];
    const boundary = firstShot[shot.frame];
    const fading = shot.frame > 0 && i - boundary < fadeShots;
    if (i !== lastIndex) {
      lastIndex = i;
      opts.onProgress?.(shot.frame + 1, frames.length);
      const keep = new Set([i, boundary - 1]);
      for (let k = 1; k <= ORBIT_LOOKAHEAD; k++) keep.add(i + k);
      if (lastDrawn !== null) keep.add(lastDrawn);
      release(keep);
      for (const k of keep) decode(k);
    }
    const { width, height } = canvas;
    // Until a shot is decoded, keep showing the last one so the overlay never piles up on an old frame.
    const current = decoded.get(i)?.bitmap ? i : lastDrawn;
    if (current === null) return;
    lastDrawn = current;
    ctx.globalAlpha = 1;
    if (fading && decoded.get(boundary - 1)?.bitmap) {
      ctx.drawImage(decoded.get(boundary - 1).bitmap, 0, 0, width, height);
      ctx.globalAlpha = (i - boundary + 1) / (fadeShots + 1);
    }
    ctx.drawImage(decoded.get(current).bitmap, 0, 0, width, height);
    ctx.globalAlpha = 1;
    drawOverlay(ctx, frames[shot.frame], n > 1 ? i / (n - 1) : 0, frames, resolveOverlay(overlay), {
      compass: opts.compass,
      heading: shot.heading,
    });
  };

  const { total, drawAt } = withCards(ctx, n * shotMs, opts, drawBody, frames[0], frames.at(-1), frames.length, overlay);
  return startPlayer(
    async () => {
      await Promise.all([0, 1, 2].map((i) => decode(i)?.promise));
    },
    total,
    drawAt,
    () => release(new Set()),
    opts,
  );
}

/**
 * Records the video in real time.
 * @param {PlayOptions} opts
 * @returns {Promise<{blob: Blob, ext: string}>}
 */
export async function recordVideo(frames, width, height, opts) {
  if (typeof MediaRecorder === "undefined") throw new Error("当前浏览器不支持录制视频");
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const mimeType = ["video/mp4;codecs=avc1", "video/webm;codecs=vp9", "video/webm"].find((t) =>
    MediaRecorder.isTypeSupported(t),
  );
  // No automatic capture: each picture is handed to the recorder when it is drawn, so a hidden tab cannot drop frames.
  const stream = canvas.captureStream(0);
  const track = stream.getVideoTracks()[0];
  if (typeof track.requestFrame !== "function") throw new Error("当前浏览器不支持逐帧录制");
  const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 12_000_000 });
  const chunks = [];
  recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  const stopped = new Promise((resolve) => (recorder.onstop = resolve));

  const player = playVideo(canvas, frames, { ...opts, recording: { onFrame: () => track.requestFrame() } });
  recorder.start();
  await player.done;
  // Hold the final picture briefly so players do not cut the last frame short.
  await new Promise((resolve) => setTimeout(resolve, 300));
  recorder.stop();
  await stopped;
  return {
    blob: new Blob(chunks, { type: mimeType.split(";")[0] }),
    ext: mimeType.startsWith("video/mp4") ? "mp4" : "webm",
  };
}
