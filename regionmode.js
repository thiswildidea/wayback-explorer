// "区域延时" mode: draw a fixed-ratio rectangle, find every capture change inside it, export a time-lapse.

import { captureChanges } from "./analysis.js";
import {
  chooseLevel,
  renderFrame,
  playVideo,
  recordVideo,
  defaultOverlay,
  DEFAULT_INTRO_TEXT,
  DEFAULT_OUTRO_TEXT,
  DEFAULT_MARGINS,
  TEXT_EFFECTS,
  DATE_LAYOUTS,
  DATE_FORMATS,
  DATE_POSITIONS,
  DEFAULT_DATE_STYLE,
} from "./regionvideo.js";
import { ORBIT_FPS, CAMERA_MOTIONS, screenArea } from "./orbitvideo.js";

// Fonts that ship with Windows or Office; each falls back to a common font when missing.
const FONTS = [
  ["系统默认", '"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif'],
  ["微软雅黑", '"Microsoft YaHei",sans-serif'],
  ["苹方", '"PingFang SC",sans-serif'],
  ["黑体", "SimHei,sans-serif"],
  ["宋体", "SimSun,serif"],
  ["楷体", 'KaiTi,"楷体",STKaiti,serif'],
  ["隶书", 'LiSu,"隶书",STLiti,serif'],
  ["幼圆", 'YouYuan,"幼圆",sans-serif'],
  ["华文行楷", 'STXingkai,"华文行楷",KaiTi,serif'],
  ["华文琥珀", 'STHupo,"华文琥珀",SimHei,sans-serif'],
  ["华文新魏", 'STXinwei,"华文新魏",KaiTi,serif'],
  ["方正舒体", 'FZShuTi,"方正舒体",KaiTi,serif'],
  ["方正姚体", 'FZYaoti,"方正姚体",SimHei,sans-serif'],
  ["Arial", "Arial,sans-serif"],
  ["Impact", 'Impact,"Arial Black",SimHei,sans-serif'],
];
const font = (name) => FONTS.find(([label]) => label === name)[1];
// Shared by titles and title cards. Templates name fonts that may be missing; each font string falls
// back to an installed one.
const TEXT_TEMPLATES = [
  { name: "新闻大字（粗描边）", font: font("黑体"), effect: "stroke", color: "#ffffff" },
  { name: "黄字黑边（综艺）", font: font("黑体"), effect: "stroke", color: "#ffe14d" },
  { name: "鎏金标题", font: font("华文琥珀"), effect: "gold", color: "#ffd75e" },
  { name: "金属银", font: font("黑体"), effect: "chrome", color: "#ffffff" },
  { name: "霓虹青", font: font("微软雅黑"), effect: "neon", color: "#22e3ff" },
  { name: "霓虹粉", font: font("微软雅黑"), effect: "neon", color: "#ff4fd8" },
  { name: "柔光白", font: font("微软雅黑"), effect: "glow", color: "#ffffff" },
  { name: "火焰", font: font("黑体"), effect: "fire", color: "#ff8a1f" },
  { name: "冰晶", font: font("微软雅黑"), effect: "ice", color: "#bff3ff" },
  { name: "立体橙", font: font("黑体"), effect: "extrude", color: "#ff8a1f" },
  { name: "立体蓝", font: font("黑体"), effect: "extrude", color: "#4fc3f7" },
  { name: "长投影", font: font("黑体"), effect: "longShadow", color: "#ffffff" },
  { name: "炫彩渐变", font: font("幼圆"), effect: "rainbow", color: "#ffffff" },
  { name: "糖果粉", font: font("幼圆"), effect: "candy", color: "#ff6fb5" },
  { name: "双层描边（蓝）", font: font("黑体"), effect: "double", color: "#2f80ff" },
  { name: "故障风", font: font("Impact"), effect: "glitch", color: "#ffffff" },
  { name: "复古海报", font: font("黑体"), effect: "retro", color: "#fff1cf" },
  { name: "书法风（行楷，缺少时用楷体）", font: font("华文行楷"), effect: "stroke", color: "#fff3d6" },
  { name: "隶书古风", font: font("隶书"), effect: "glow", color: "#f5e6c8" },
  { name: "红色标签", font: font("微软雅黑"), effect: "banner", color: "#e53935" },
  { name: "青色标签", font: font("微软雅黑"), effect: "banner", color: "#2dd4bf" },
  { name: "渐变标签（紫）", font: font("微软雅黑"), effect: "gradientBanner", color: "#8b5cf6" },
  { name: "下划线（青）", font: font("微软雅黑"), effect: "underline", color: "#2dd4bf" },
  { name: "线框（白）", font: font("微软雅黑"), effect: "frame", color: "#ffffff" },
  { name: "空心字", font: font("Impact"), effect: "outline", color: "#ffffff" },
  { name: "简洁（恢复默认）", font: font("系统默认"), effect: "plain", color: "#ffffff" },
];
// Text blocks that take an effect, font and template: their id prefix, and the checkbox that shows them.
const STYLED_TEXT = [
  ["title-main", "title-main-on"],
  ["title-sub", "title-sub-on"],
  ["card-intro", "region-intro"],
  ["card-outro", "region-outro"],
];
// How close, in screen pixels, the pointer must be to a guide edge to drag it.
const GUIDE_GRAB_PX = 12;

const RATIOS = { "9:16": [9, 16], "16:9": [16, 9], "1:1": [1, 1] };
const MIN_DRAW_PX = 24;
// How large the 3D frame may be made, as a multiple of its automatic size (it never leaves the view).
const MIN_SCREEN_SCALE = 0.2;
const MAX_SCREEN_SCALE = 1.1;
// How close to a corner, in screen pixels, a drag resizes the frame instead of moving it.
const HANDLE_PX = 14;
const RENDER_WORKERS = 2;
const EARTH_RADIUS = 6378137;
// Margin around a footprint framed by clicking it.
const FOOTPRINT_MARGIN = 1.06;
const PROJECTS_KEY = "wayback-explorer.projects";
const MARGIN_SIDES = ["top", "bottom", "left", "right"];
// A starting point for portrait short-video apps: buttons down the right side, captions along the bottom.
const SHORT_VIDEO_MARGINS = { top: 160, bottom: 360, left: 40, right: 160 };
const DECOR_CHECKS = [
  ["region-intro", "intro"],
  ["region-outro", "outro"],
  ["region-kenburns", "kenBurns"],
  ["region-compass", "compass"],
];

const $ = (id) => document.getElementById(id);
const even = (n) => Math.round(n / 2) * 2;

/**
 * @param {Object} ctx
 * @param {import("@arcgis/core/views/MapView").default} ctx.view
 * @param {import("@arcgis/core/layers/GraphicsLayer").default} ctx.layer   shows the drawn rectangle
 * @param {Object} ctx.sdk  { Graphic, Extent, Polygon, Point }
 * @param {ReturnType<import("./analysis.js").createRegionAnalyzer>} ctx.analyzer
 * @param {() => import("./wayback.js").Release[]} ctx.getReleases  newest first
 * @param {(release: import("./wayback.js").Release, focus?: {level: number, x: number, y: number}) => void} ctx.showRelease
 *   displays a release on the map; `focus` zooms out to the frame's level around (x, y) if the map is closer in
 * @param {(opts: Object) => Promise<import("./orbitvideo.js").OrbitShot[]>} ctx.captureOrbit  3D shots; see orbitvideo.js
 * @param {() => number} ctx.terrainKey  changes whenever the 3D terrain looks different, so shots are taken again
 * @param {() => number} ctx.turn  the map's turn in degrees clockwise from north-up: the 2D rotation, or the 3D
 *   camera heading seen from above; frames stay upright on the screen for it
 */
export function createRegionMode({ view, layer, sdk, analyzer, getReleases, showRelease, captureOrbit, terrainKey, turn }) {
  const { Graphic, Extent, Polygon, Point } = sdk;
  const s = {
    ratio: "9:16",
    res: 1080,
    kind: "sequence",
    holdMs: 1500,
    fadeMs: 800,
    endHoldMs: 1000,
    transition: "crossfade",
    extent: null, // bounding box of the frame, for queries and the level
    frame: null, // the frame itself: {cx, cy, u, v, hw, hh}, its sides along the screen (see frameAxes)
    frame2d: null, // the 2D frame, set aside while the view is 3D (where the frame is a screen rectangle)
    source: "screen", // in 3D, the frame analysis and preview follow: the screen rectangle ("screen") or the 2D frame ("map")
    screenScale: 1, // the 3D frame's size, as a multiple of its automatic size (set by dragging its corners)
    kindFromDim: false, // the kind was switched to 三维视角 by entering 3D, so it goes back to sequence on 2D
    pendingExcluded: null, // frames to leave unticked once a project's analysis finishes
    level: null,
    drawing: false,
    abort: null,
    frames: [], // ReleaseCaptures, oldest first
    excluded: new Set(),
    rendered: new Map(), // releaseNum -> JPEG blob for the current extent and size
    renderKey: "",
    player: null,
    busy: false,
  };

  function outputSize() {
    const [rw, rh] = RATIOS[s.ratio];
    return rw <= rh ? [s.res, even((s.res * rh) / rw)] : [even((s.res * rw) / rh), s.res];
  }

  /** Identifies one frame: the same release can give several frames, one per level it has its own tiles at. */
  const frameKey = (frame) => `${frame.release.releaseNum}@${frame.level}`;

  function setStatus(id, text, kind = "") {
    const el = $(id);
    el.textContent = text;
    el.className = `status ${kind}`;
  }

  function readOverlayFromUI() {
    const line = (onId, textId, colorId, fontId, sizeId, fallback) => ({
      on: $(onId).checked,
      text: $(textId).value,
      color: $(colorId).value,
      font: $(fontId).value,
      size: Math.max(10, Number($(sizeId).value) || fallback),
      effect: $(onId.replace("-on", "-effect")).value,
    });
    const base = defaultOverlay();
    return {
      main: line("title-main-on", "title-main-text", "title-main-color", "title-main-font", "title-main-size", base.main.size),
      sub: line("title-sub-on", "title-sub-text", "title-sub-color", "title-sub-font", "title-sub-size", base.sub.size),
      author: $("video-author").value,
      cards: { intro: readCard("intro", base.cards.intro), outro: readCard("outro", base.cards.outro) },
      margins: readMargins(),
      date: {
        layout: $("date-layout").value,
        format: $("date-format").value,
        pos: $("date-pos").value,
        label: $("date-label").value,
        color: $("date-color").value,
        font: $("date-font").value,
        size: Number($("date-size").value) || DEFAULT_DATE_STYLE.size,
        effect: $("date-effect").value,
      },
    };
  }

  function writeDateStyle(date) {
    const style = { ...DEFAULT_DATE_STYLE, ...date };
    $("date-layout").value = DATE_LAYOUTS[style.layout] ? style.layout : DEFAULT_DATE_STYLE.layout;
    $("date-format").value = DATE_FORMATS[style.format] ? style.format : DEFAULT_DATE_STYLE.format;
    $("date-pos").value = DATE_POSITIONS[style.pos] ? style.pos : DEFAULT_DATE_STYLE.pos;
    $("date-label").value = style.label;
    $("date-color").value = style.color;
    $("date-font").value = style.font;
    $("date-size").value = style.size;
    $("date-effect").value = TEXT_EFFECTS[style.effect] ? style.effect : "plain";
  }

  function readMargins() {
    const margins = { guide: $("margin-guide").checked };
    for (const side of MARGIN_SIDES) {
      const value = Number($(`margin-${side}`).value);
      margins[side] = Number.isFinite(value) ? Math.max(0, value) : DEFAULT_MARGINS[side];
    }
    return margins;
  }

  function writeMargins(margins) {
    for (const side of MARGIN_SIDES) $(`margin-${side}`).value = margins?.[side] ?? DEFAULT_MARGINS[side];
    refreshRangeLabels();
  }

  /** Shows each slider's value in its `<strong data-for>` label, after values were set from code. */
  function refreshRangeLabels() {
    for (const label of document.querySelectorAll("strong[data-for]")) label.textContent = $(label.dataset.for).value;
  }

  function readCard(key, base) {
    return {
      text: $(`card-${key}-text`).value,
      color: $(`card-${key}-color`).value,
      font: $(`card-${key}-font`).value,
      size: Math.max(10, Number($(`card-${key}-size`).value) || base.size),
      dim: Number($(`card-${key}-dim`).value) / 100,
      effect: $(`card-${key}-effect`).value,
      ms: Number($(`card-${key}-ms`).value),
    };
  }

  function showCardLabels(key) {
    $(`card-${key}-dim-label`).textContent = `${$(`card-${key}-dim`).value}%`;
    $(`card-${key}-ms-label`).textContent = `${(Number($(`card-${key}-ms`).value) / 1000).toFixed(1)} s`;
  }

  function writeOverlayToUI(overlay) {
    const base = defaultOverlay();
    for (const key of ["main", "sub"]) {
      const line = { ...base[key], ...overlay?.[key] };
      $(`title-${key}-on`).checked = Boolean(line.on);
      $(`title-${key}-text`).value = line.text;
      $(`title-${key}-color`).value = line.color;
      $(`title-${key}-font`).value = line.font;
      $(`title-${key}-size`).value = line.size;
      $(`title-${key}-effect`).value = TEXT_EFFECTS[line.effect] ? line.effect : "plain";
    }
    $("video-author").value = overlay?.author ?? "";
    writeMargins(overlay?.margins);
    $("margin-guide").checked = overlay?.margins?.guide ?? true;
    writeDateStyle(overlay?.date);
    for (const key of ["intro", "outro"]) {
      const card = { ms: 2500, ...base.cards[key], ...overlay?.cards?.[key] };
      $(`card-${key}-text`).value = card.text;
      $(`card-${key}-color`).value = card.color;
      $(`card-${key}-font`).value = card.font;
      $(`card-${key}-effect`).value = TEXT_EFFECTS[card.effect] ? card.effect : "plain";
      $(`card-${key}-size`).value = card.size;
      $(`card-${key}-dim`).value = Math.round(card.dim * 100);
      $(`card-${key}-ms`).value = card.ms;
      showCardLabels(key);
    }
    refreshRangeLabels();
  }

  /** Ground metres per output pixel across a 3D frame: its top and bottom edges averaged, at the frame's latitude. */
  function metersPerPixel3d() {
    const [w] = outputSize();
    const c = frameCorners(s.frame);
    const top = Math.hypot(c[1][0] - c[0][0], c[1][1] - c[0][1]);
    const bottom = Math.hypot(c[2][0] - c[3][0], c[2][1] - c[3][1]);
    const lat = Math.atan(Math.sinh(s.frame.cy / EARTH_RADIUS));
    return (((top + bottom) / 2) * Math.cos(lat)) / w;
  }

  function playOptions(onProgress) {
    const [w] = outputSize();
    const lat = Math.atan(Math.sinh(s.frame.cy / EARTH_RADIUS));
    const opts = {
      kind: s.kind,
      holdMs: s.holdMs,
      fadeMs: s.fadeMs,
      endHoldMs: s.endHoldMs,
      transition: s.transition,
      metersPerPixel: (frameWidth() * Math.cos(lat)) / w,
      // The north arrow takes a camera heading (the direction the picture faces), the opposite of the map turn.
      heading: -frameAngle(),
      introMs: Number($("card-intro-ms").value),
      outroMs: Number($("card-outro-ms").value),
      overlay: readOverlayFromUI,
      onProgress,
    };
    for (const [id, key] of DECOR_CHECKS) opts[key] = $(id).checked;
    return opts;
  }

  function setBusy(busy) {
    s.busy = busy;
    for (const id of ["region-draw", "region-clear", "region-export", "project-open", "project-save", "project-delete"]) $(id).disabled = busy;
    updateDrawButton();
    for (const btn of document.querySelectorAll("#region-ratio button, #region-res button, #region-source button")) btn.disabled = busy;
    $("region-preview").disabled = busy && !s.player;
    for (const btn of document.querySelectorAll(".mode-btn")) btn.disabled = busy && !s.player;
  }

  // ------------------------------------------------------------ drawing

  function screenRect(origin, x, y) {
    const [rw, rh] = RATIOS[s.ratio];
    const dx = x - origin.x;
    const dy = y - origin.y;
    const h = Math.max(Math.abs(dy), (Math.abs(dx) * rh) / rw);
    const w = (h * rw) / rh;
    return { x: dx < 0 ? origin.x - w : origin.x, y: dy < 0 ? origin.y - h : origin.y, w, h };
  }

  // A frame is a rectangle whose sides run along the screen, so it stays upright when the 2D map is rotated.
  // Its centre, the screen's right (u) and up (v) directions in map units, and half its width and height
  // along them define it. North-up frames (u = [1, 0]) are the common case and keep the old behaviour.
  /**
   * The screen's right and up directions on the map. They follow the shared turn of the map (2D rotation, or
   * the 3D camera heading seen from above): the screen is turned clockwise by `turn` degrees from north-up.
   * Web Mercator keeps bearings, so the directions are exact in both views.
   */
  function frameAxes() {
    const t = (turn() * Math.PI) / 180;
    return { u: [Math.cos(t), Math.sin(t)], v: [-Math.sin(t), Math.cos(t)] };
  }

  /** Corners of a frame in screen order: top-left, top-right, bottom-right, bottom-left (map points). */
  function frameCorners(f) {
    // A 3D frame is the ground under a screen rectangle, so its corners are kept as they were found.
    if (f.corners) return f.corners;
    const at = (a, b) => [f.cx + f.u[0] * a + f.v[0] * b, f.cy + f.u[1] * a + f.v[1] * b];
    return [at(-f.hw, f.hh), at(f.hw, f.hh), at(f.hw, -f.hh), at(-f.hw, -f.hh)];
  }

  /** The frame's bounding box in Web Mercator: what the queries and the level work from. */
  function frameBounds(f) {
    const xs = frameCorners(f).map((p) => p[0]);
    const ys = frameCorners(f).map((p) => p[1]);
    return new Extent({
      xmin: Math.min(...xs),
      ymin: Math.min(...ys),
      xmax: Math.max(...xs),
      ymax: Math.max(...ys),
      spatialReference: view.spatialReference,
    });
  }

  const frameWidth = () => (s.frame ? 2 * s.frame.hw : 0);

  /** Direction of north in the picture, in degrees clockwise: the map turn, 0 for north-up frames. */
  function frameAngle() {
    if (!s.frame) return 0;
    const deg = (Math.atan2(s.frame.u[1], s.frame.u[0]) * 180) / Math.PI;
    return ((deg % 360) + 360) % 360;
  }

  /** The frame's outline as a polygon, for clipping footprints to the frame itself. */
  function frameRegion() {
    // North-up frames are their own bounding box, so the analysis keeps clipping to the extent.
    if (!s.frame || (!s.frame.corners && Math.abs(s.frame.u[1]) < 1e-9)) return undefined;
    const ring = frameCorners(s.frame);
    return new Polygon({ rings: [[...ring, ring[0]]], spatialReference: view.spatialReference });
  }

  /** A frame of the same size as `extent`, along the current screen directions. */
  function frameFromExtent(extent) {
    return {
      cx: (extent.xmin + extent.xmax) / 2,
      cy: (extent.ymin + extent.ymax) / 2,
      ...frameAxes(),
      hw: (extent.xmax - extent.xmin) / 2,
      hh: (extent.ymax - extent.ymin) / 2,
    };
  }

  /**
   * The frame from map point `anchor` (a corner) towards map point `p`, grown to the output ratio along the
   * screen directions. Working in map units keeps the ratio right in a tilted 3D view, where screen pixels are
   * not to scale.
   */
  function ratioFrame(anchor, p, minHeight = 0) {
    const [rw, rh] = RATIOS[s.ratio];
    const { u, v } = frameAxes();
    const dx = p.x - anchor.x;
    const dy = p.y - anchor.y;
    const across = dx * u[0] + dy * u[1];
    const up = dx * v[0] + dy * v[1];
    const h = Math.max(Math.abs(up), (Math.abs(across) * rh) / rw, minHeight);
    const w = (h * rw) / rh;
    const sa = across < 0 ? -1 : 1;
    const sb = up < 0 ? -1 : 1;
    // The centre lies halfway between the anchor and the opposite corner.
    return {
      cx: anchor.x + (u[0] * sa * w + v[0] * sb * h) / 2,
      cy: anchor.y + (u[1] * sa * w + v[1] * sb * h) / 2,
      u,
      v,
      hw: w / 2,
      hh: h / 2,
    };
  }

  const dragFrame = (event) => ratioFrame(view.toMap(event.origin), view.toMap({ x: event.x, y: event.y }));

  /**
   * Puts the 3D frame on the page as a rectangle on the screen, so it stays square however the view is tilted.
   * Its outside is darkened by the element's own shadow.
   */
  function placeScreenFrame(f) {
    const el = $("screen-frame");
    el.hidden = !f || !layer.visible;
    if (!f) return;
    const vr = $("viewDiv").getBoundingClientRect();
    const wr = $("map-wrap").getBoundingClientRect();
    Object.assign(el.style, {
      left: `${vr.left - wr.left + f.area.x}px`,
      top: `${vr.top - wr.top + f.area.y}px`,
      width: `${f.area.width}px`,
      height: `${f.area.height}px`,
    });
  }

  /** The 2D frame's outline on the ground, in pink (no capture colour is pink), so it stands apart from the 3D frame. */
  function drawGroundOutline(f) {
    const ring = frameCorners(f);
    layer.add(
      new Graphic({
        geometry: new Polygon({ rings: [[...ring, ring[0]]], spatialReference: view.spatialReference }),
        symbol: { type: "simple-fill", color: [0, 0, 0, 0], outline: { color: [244, 114, 182, 1], width: 3, style: "dash" } },
      }),
    );
  }

  function drawExtent(f) {
    layer.removeAll();
    placeScreenFrame(f?.screen ? f : null);
    if (!f || f.screen) {
      // The 2D frame set aside stays on the ground in 3D, so the 3D frame can be compared with it.
      if (f && s.frame2d) drawGroundOutline(s.frame2d);
      return;
    }
    const corners = frameCorners(f);
    const { xmin, ymin, xmax, ymax } = frameBounds(f);
    // Darken everything outside the frame: a large ring with the frame as a hole. In 3D a world-sized
    // ring would be draped over the whole globe, so it only reaches well past the frame there.
    const in3d = view.type === "3d";
    const cx = in3d ? (xmin + xmax) / 2 : 0;
    const cy = in3d ? (ymin + ymax) / 2 : 0;
    const W = in3d ? Math.min(2.2e7, Math.max(xmax - xmin, ymax - ymin) * 20) : 2.2e7;
    layer.add(
      new Graphic({
        geometry: new Polygon({
          rings: [
            [[cx - W, cy + W], [cx + W, cy + W], [cx + W, cy - W], [cx - W, cy - W], [cx - W, cy + W]],
            // The hole runs the other way round, as the rings of a polygon must.
            [[...corners[0]], [...corners[3]], [...corners[2]], [...corners[1]], [...corners[0]]],
          ],
          spatialReference: view.spatialReference,
        }),
        symbol: { type: "simple-fill", color: [0, 0, 0, 0.45], outline: { width: 0 } },
      }),
    );
    layer.add(
      new Graphic({
        geometry: new Polygon({ rings: [[...corners, corners[0]]], spatialReference: view.spatialReference }),
        symbol: {
          type: "simple-fill",
          color: [0, 0, 0, 0],
          outline: { color: [45, 212, 191, 1], width: 2, style: "dash" },
        },
      }),
    );
    for (const [x, y] of corners) {
      layer.add(
        new Graphic({
          geometry: new Point({ x, y, spatialReference: view.spatialReference }),
          symbol: { type: "simple-marker", style: "square", size: 10, color: [255, 255, 255, 1], outline: { color: [45, 212, 191, 1], width: 2 } },
        }),
      );
    }
  }

  // ------------------------------------------------------------ adjusting a drawn frame

  const toScreen = (x, y) => view.toScreen(new Point({ x, y, spatialReference: view.spatialReference }));

  /** What a drag starting at screen (x, y) would do to the frame: resize from a corner, move it, or nothing. */
  function frameHit(x, y) {
    // In 3D nothing is dragged: the 3D frame is set by the view, and the 2D frame is only analysed there.
    if (!s.frame || s.frame.screen || view.type === "3d" || s.drawing || s.busy || !layer.visible) return null;
    const corners = frameCorners(s.frame);
    const screen = corners.map(([cx, cy]) => toScreen(cx, cy));
    // Corner handles: resizing keeps the opposite corner fixed. Corners: TL, TR, BR, BL.
    const opposite = [2, 3, 0, 1];
    const cursors = ["nwse-resize", "nesw-resize", "nwse-resize", "nesw-resize"];
    for (let i = 0; i < 4; i++) {
      if (Math.hypot(screen[i].x - x, screen[i].y - y) <= HANDLE_PX) {
        const [ax, ay] = corners[opposite[i]];
        return { kind: "resize", anchor: { x: ax, y: ay }, cursor: cursors[i] };
      }
    }
    if (insideQuad(x, y, screen)) return { kind: "move", cursor: "move" };
    return null;
  }

  /** Whether screen point (x, y) lies inside the convex quadrilateral `q` (screen points in order). */
  function insideQuad(x, y, q) {
    let side = 0;
    for (let i = 0; i < 4; i++) {
      const a = q[i];
      const b = q[(i + 1) % 4];
      const cross = (b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x);
      if (cross === 0) continue;
      if (side === 0) side = Math.sign(cross);
      else if (Math.sign(cross) !== side) return false;
    }
    return side !== 0;
  }

  /** The frame while `edit` is dragged to screen (x, y); resizing keeps the output ratio. */
  function editedFrame(edit, x, y) {
    const p = view.toMap({ x, y });
    if (edit.kind === "move") {
      const dx = p.x - edit.origin.x;
      const dy = p.y - edit.origin.y;
      return { ...edit.start, cx: edit.start.cx + dx, cy: edit.start.cy + dy };
    }
    return ratioFrame(edit.anchor, p, view.resolution * MIN_DRAW_PX);
  }

  let edit = null;
  // The drag's own origin can lag behind the press by the movement threshold, enough to miss a corner handle.
  let pressedAt = null;
  view.on("pointer-down", (event) => {
    pressedAt = { x: event.x, y: event.y };
  });

  view.on("drag", (event) => {
    if (s.drawing) return;
    if (event.action === "start") {
      const at = pressedAt ?? event.origin;
      const hit = frameHit(at.x, at.y);
      if (!hit) return;
      edit = { ...hit, start: s.frame, origin: view.toMap(at), current: s.frame };
    }
    if (!edit) return;
    event.stopPropagation();
    edit.current = editedFrame(edit, event.x, event.y);
    drawExtent(edit.current);
    if (event.action !== "end") return;
    const done = edit;
    edit = null;
    useFrame(done.current);
  });

  view.on("pointer-move", (event) => {
    if (s.drawing || edit) return;
    view.container.style.cursor = frameHit(event.x, event.y)?.cursor ?? "";
  });

  function setDrawing(on) {
    if (on && view.type === "3d") {
      setStatus("region-info", "三维下框固定在屏幕中央，平移和旋转地图即可对准区域。");
      return;
    }
    s.drawing = on;
    view.container.style.cursor = on ? "crosshair" : "";
    updateDrawButton();
  }

  /** In 3D the frame is always the screen rectangle, so drawing and clearing do not apply. */
  function updateDrawButton() {
    const draw = $("region-draw");
    const in3d = view.type === "3d";
    draw.disabled = in3d || s.busy;
    draw.classList.toggle("primary", s.drawing);
    draw.textContent = in3d
      ? "▭ 框固定在屏幕中央"
      : s.drawing
        ? "在地图上拖动鼠标绘制…（点此取消）"
        : s.extent
          ? "▭ 重新框选"
          : "▭ 在地图上框选区域";
    draw.title = in3d ? "三维下框固定在屏幕中央，平移和旋转地图即可对准区域" : "";
    $("region-clear").hidden = in3d || !s.extent;
  }

  /** Drops the frame and everything found for it. */
  function clearExtent() {
    s.abort?.abort();
    s.orbitAbort?.abort();
    clearTimeout(turnTimer);
    stopPreview();
    s.extent = null;
    s.frame = null;
    s.frame2d = null;
    s.source = "screen";
    s.level = null;
    s.frames = [];
    s.excluded.clear();
    s.orbitShots = null;
    s.orbitKey = "";
    drawExtent(null);
    renderList();
    describeExtent();
    setStatus("region-status", "");
    setDrawing(false);
  }

  function describeExtent() {
    if (!s.frame) {
      setStatus(
        "region-info",
        view.type === "3d"
          ? "三维视角里找不到地面（可能对着天空），请降低倾斜角或平移地图。"
          : `平移到目标位置，点上方按钮后在地图上拖动框选；会自动分析框内真正换过瓦片的影像。`,
      );
      return;
    }
    const { cy, hw, hh } = s.frame;
    const lat = Math.atan(Math.sinh(cy / EARTH_RADIUS));
    const km = (v) => ((v * Math.cos(lat)) / 1000).toFixed(v * Math.cos(lat) < 10000 ? 2 : 1);
    const [w, h] = outputSize();
    // The level follows the frame's own height, not the bounding box of a tilted frame.
    const sized = { ymin: cy - hh, ymax: cy + hh };
    setStatus("region-info", `范围约 ${km(2 * hw)} × ${km(2 * hh)} km · 输出 ${w}×${h} · 瓦片 ${chooseLevel(sized, h)} 级`);
  }

  view.on("drag", (event) => {
    if (!s.drawing) return;
    event.stopPropagation();
    const rect = screenRect(event.origin, event.x, event.y);
    if (event.action === "start") return;
    drawExtent(dragFrame(event));
    if (event.action !== "end") return;

    if (rect.w < MIN_DRAW_PX || rect.h < MIN_DRAW_PX) {
      drawExtent(s.frame);
      setStatus("region-info", "框选范围太小，请重新拖动。", "error");
      return;
    }
    useFrame(dragFrame(event));
  });

  function useFrame(frame, { goTo = false } = {}) {
    s.frame = frame;
    s.extent = frameBounds(frame);
    setDrawing(false);
    drawExtent(frame);
    describeExtent();
    analyze();
    if (goTo) view.goTo(s.extent.expand(1.25)).catch(() => {});
  }

  // A turn runs many steps; the scan starts once the map has settled for this long.
  const TURN_ANALYZE_DELAY_MS = 600;
  let turnTimer = null;

  /**
   * Keeps the frame upright on the screen when the map turns: same centre and size, new directions.
   * The 3D orbit turns the camera itself while it films, so the frame is left alone then.
   */
  function turnChanged() {
    if (!s.frame || s.frame.screen || edit || s.drawing || s.orbitAbort) return;
    const { u, v } = frameAxes();
    if (Math.abs(s.frame.u[0] - u[0]) < 1e-9 && Math.abs(s.frame.u[1] - u[1]) < 1e-9) return;
    s.frame = { ...s.frame, u, v };
    // With the 2D frame chosen in 3D, the set-aside frame is this same frame.
    if (s.source === "map") s.frame2d = s.frame;
    s.extent = frameBounds(s.frame);
    drawExtent(s.frame);
    describeExtent();
    clearTimeout(turnTimer);
    turnTimer = setTimeout(analyze, TURN_ANALYZE_DELAY_MS);
  }

  /**
   * The 3D frame: the ground under the screen rectangle that the video films, as the view is now. The
   * rectangle is the same whatever the camera does, so it stays square on the screen when the view tilts.
   */
  function screenFrame() {
    const [w, h] = outputSize();
    const area = screenArea(view.width, view.height, w, h, s.screenScale);
    const { x, y, width, height } = area;
    const pts = [[x, y], [x + width, y], [x + width, y + height], [x, y + height]].map(([px, py]) =>
      view.toMap({ x: px, y: py }),
    );
    // Above the horizon there is no ground under the rectangle.
    if (pts.some((p) => !p)) return null;
    const corners = pts.map((p) => [p.x, p.y]);
    const xs = corners.map((c) => c[0]);
    const ys = corners.map((c) => c[1]);
    const xmin = Math.min(...xs);
    const xmax = Math.max(...xs);
    const ymin = Math.min(...ys);
    const ymax = Math.max(...ys);
    // The flat pictures of a 3D frame are north-up, over its bounding box.
    return { cx: (xmin + xmax) / 2, cy: (ymin + ymax) / 2, u: [1, 0], v: [0, 1], hw: (xmax - xmin) / 2, hh: (ymax - ymin) / 2, corners, area, screen: true };
  }

  function sameFootprint(a, b) {
    const tol = 1e-3 * (a.hw + a.hh);
    return a.corners.every((c, i) => Math.abs(c[0] - b.corners[i][0]) < tol && Math.abs(c[1] - b.corners[i][1]) < tol);
  }

  /** Finds the 3D frame again for the current view; the scan follows once the view has settled. */
  function refresh3dFrame({ scan = true, force = false } = {}) {
    // The orbit moves the camera itself while it films; the frame is found again when it is over.
    // With the 2D frame chosen in 3D there is no 3D frame to find.
    if (s.orbitAbort || s.source === "map") return;
    // The 2D frame is set aside before the 3D frame replaces it, whichever of the two comes first.
    if (s.frame && !s.frame.screen) s.frame2d = s.frame;
    // The set-aside 2D frame turns with the view too, so its outline on the ground stays upright.
    if (s.frame2d) s.frame2d = { ...s.frame2d, ...frameAxes() };
    const frame = screenFrame();
    const prev = s.frame;
    s.frame = frame;
    s.extent = frame ? frameBounds(frame) : null;
    drawExtent(frame);
    describeExtent();
    const same = !force && prev?.corners && frame && sameFootprint(prev, frame);
    if (scan && !same && layer.visible) {
      clearTimeout(turnTimer);
      turnTimer = setTimeout(analyze, TURN_ANALYZE_DELAY_MS);
    }
  }

  /** The view moved or turned: a 2D frame turns with the map, a 3D frame is found again. */
  function viewChanged() {
    if (view.type === "3d" && s.source === "screen") refresh3dFrame();
    else turnChanged();
  }

  /**
   * Called before the view switches between 2D and 3D. The 2D graphics are taken off the shared layer first: a
   * 3D camera move stalls while the 2D frame's polygon is still on the map.
   */
  function dimensionChanging() {
    if (s.frame && !s.frame.screen) s.frame2d = s.frame;
    // Every switch of dimension starts from the frame of the new view: the 3D frame in 3D.
    s.source = "screen";
    layer.removeAll();
  }

  /**
   * Called after the view switched between 2D and 3D. The 2D frame is set aside while the view is 3D, where
   * the frame is the screen rectangle, and comes back on the way to 2D. An orbit switches views itself, and
   * leaves the frame alone.
   */
  function dimensionChanged() {
    if (s.orbitAbort) return;
    // A sequence is flat pictures, so in 3D the kind is the three-dimensional one; back on 2D it returns.
    if (view.type === "3d" && s.kind === "sequence") {
      setKind("orbit");
      s.kindFromDim = true;
    } else if (view.type !== "3d" && s.kindFromDim) {
      setKind("sequence");
      s.kindFromDim = false;
    }
    if (view.type === "3d") {
      refresh3dFrame();
    } else {
      const back = s.frame2d;
      s.frame2d = null;
      if (back && back !== s.frame) useFrame(back);
      // The 2D frame was the frame already (chosen in 3D), so it is drawn again without analysing it anew.
      else if (back) {
        drawExtent(back);
        describeExtent();
      } else if (s.frame?.screen || !s.frame) clearExtent();
    }
    updateSourceChoices();
    updateDrawButton();
  }

  /**
   * In 3D the analysis and preview follow either the 3D screen frame, or the 2D frame set aside (as flat
   * pictures, since the camera is not orbiting it). Choosing the 2D frame from 3D is what makes it the frame.
   */
  function chooseSource(source) {
    if (source === s.source || !s.frame2d || view.type !== "3d" || s.busy || s.drawing || s.orbitAbort) return;
    s.source = source;
    if (source === "map") {
      // The orbit only films the 3D frame, so the 2D frame is previewed as a sequence.
      if (s.kind === "orbit") {
        setKind("sequence");
        s.kindFromDim = true;
      }
      s.frame = s.frame2d;
      s.extent = frameBounds(s.frame);
      drawExtent(s.frame);
      describeExtent();
      analyze();
    } else {
      // Back on the 3D frame, a sequence becomes the three-dimensional kind again, as when entering 3D.
      if (s.kind === "sequence") {
        setKind("orbit");
        s.kindFromDim = true;
      }
      refresh3dFrame({ force: true });
    }
    updateSourceChoices();
  }

  /** The 3D/2D choice shows in 3D once a 2D frame is set aside; the orbit kind only applies to the 3D frame. */
  function updateSourceChoices() {
    const in3d = view.type === "3d";
    $("region-source-row").hidden = !in3d || !s.frame2d;
    setSegment("region-source", s.source);
    $("region-kind").querySelector('[data-kind="orbit"]').disabled = in3d && s.source === "map";
  }

  /** Where a 3D view should look: the centre of the 2D frame, so that the screen rectangle lands on it. */
  function preferredCentre() {
    const f = s.frame2d ?? (s.frame && !s.frame.screen ? s.frame : null);
    return f ? new Point({ x: f.cx, y: f.cy, spatialReference: view.spatialReference }) : null;
  }

  // The 3D frame's corner handles resize it about the screen centre, keeping the output ratio. The handles sit
  // outside the view, so a drag on them never reaches the map.
  let resizing = false;

  /** Sets the frame's size from a pointer at screen (clientX, clientY): its corner follows the pointer. */
  function resizeScreenFrame(clientX, clientY) {
    const vr = $("viewDiv").getBoundingClientRect();
    const [w, h] = outputSize();
    const full = screenArea(view.width, view.height, w, h); // the automatic size, at scale 1
    const dx = clientX - vr.left - view.width / 2;
    const dy = clientY - vr.top - view.height / 2;
    // Averaging the two ratios keeps a diagonal drag under the pointer as the output ratio is locked.
    const k = (Math.abs(dx) / (full.width / 2) + Math.abs(dy) / (full.height / 2)) / 2;
    s.screenScale = Math.min(MAX_SCREEN_SCALE, Math.max(MIN_SCREEN_SCALE, k));
    refresh3dFrame({ scan: false });
  }

  for (const handle of $("screen-frame").querySelectorAll(".screen-handle")) {
    handle.addEventListener("pointerdown", (event) => {
      if (view.type !== "3d" || !s.frame?.screen || s.busy || s.drawing) return;
      event.preventDefault();
      event.stopPropagation();
      handle.setPointerCapture(event.pointerId);
      resizing = true;
    });
    handle.addEventListener("pointermove", (event) => {
      if (!resizing) return;
      resizeScreenFrame(event.clientX, event.clientY);
    });
    const finish = (event) => {
      if (!resizing) return;
      resizing = false;
      if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId);
      // The footprint changed while dragging; search it now the size is settled.
      refresh3dFrame({ force: true });
    };
    handle.addEventListener("pointerup", finish);
    handle.addEventListener("pointercancel", finish);
    handle.addEventListener("dblclick", () => {
      if (view.type !== "3d" || !s.frame?.screen || s.busy) return;
      s.screenScale = 1;
      refresh3dFrame({ force: true });
    });
  }

  /** Grows `extent` to the output ratio around its centre, with a small margin. */
  function fitToRatio(extent) {
    const [rw, rh] = RATIOS[s.ratio];
    let w = extent.xmax - extent.xmin;
    let h = extent.ymax - extent.ymin;
    if (w / h < rw / rh) w = (h * rw) / rh;
    else h = (w * rh) / rw;
    w *= FOOTPRINT_MARGIN;
    h *= FOOTPRINT_MARGIN;
    const cx = (extent.xmin + extent.xmax) / 2;
    const cy = (extent.ymin + extent.ymax) / 2;
    return new Extent({
      xmin: cx - w / 2,
      ymin: cy - h / 2,
      xmax: cx + w / 2,
      ymax: cy + h / 2,
      spatialReference: view.spatialReference,
    });
  }

  // ------------------------------------------------------------ analysis

  async function analyze() {
    if (!s.extent) return;
    s.abort?.abort();
    const abort = (s.abort = new AbortController());
    const pending = s.pendingExcluded;
    s.pendingExcluded = null;
    stopPreview();
    s.frames = [];
    s.excluded.clear();
    renderList();

    const [, h] = outputSize();
    const generalize = ((s.extent.ymax - s.extent.ymin) / h) * 2;
    setStatus("region-status", "正在扫描框内各级别的瓦片变化…", "busy");
    try {
      const { results, level } = await analyzer.analyzeArea(getReleases(), s.extent, generalize, {
        signal: abort.signal,
        region: frameRegion(),
        onProgress: (phase, done, total) =>
          setStatus(
            "region-status",
            phase === "tiles"
              ? `正在扫描框内的瓦片变化（第 ${done} 次请求）`
              : `正在查询有变化的 ${total} 期元数据 ${done} / ${total}（较早的版本查询较慢）`,
            "busy",
          ),
      });
      if (abort !== s.abort) return;
      s.level = level;
      s.frames = captureChanges(results);
      // Saved projects listed releases by number; those match every frame of the release.
      for (const key of pending ?? []) {
        for (const f of s.frames) if (String(key) === frameKey(f) || String(key) === String(f.release.releaseNum)) s.excluded.add(frameKey(f));
      }
      renderList();
      const failed = results.filter((r) => !r.captures).length;
      setStatus(
        "region-status",
        `${getReleases().length} 期中有 ${results.length} 组（版本 × 级别）换过瓦片，去掉重复后共 ${s.frames.length} 期不同影像` +
          (failed ? `（${failed} 期查询失败，已跳过）` : ""),
      );
    } catch (err) {
      if (!abort.signal.aborted) setStatus("region-status", `分析失败：${err.message}`, "error");
    }
  }

  function renderList() {
    const container = $("region-list");
    container.replaceChildren();
    if (!s.frames.length) {
      container.append(
        Object.assign(document.createElement("div"), {
          className: "empty",
          textContent: s.extent ? "暂无结果" : "还没有框选区域",
        }),
      );
      return;
    }
    s.frames.forEach((frame, i) => {
      const { release, level, captures } = frame;
      const key = frameKey(frame);
      const main = captures[0];
      const row = document.createElement("div");
      row.className = "item" + (s.excluded.has(key) ? " skipped" : "");
      const cb = Object.assign(document.createElement("input"), {
        type: "checkbox",
        checked: !s.excluded.has(key),
        title: "是否放进视频",
      });
      cb.addEventListener("click", (e) => e.stopPropagation());
      cb.addEventListener("change", () => {
        if (cb.checked) s.excluded.delete(key);
        else s.excluded.add(key);
        row.classList.toggle("skipped", !cb.checked);
      });
      const text = document.createElement("span");
      text.className = "two-line";
      text.append(
        Object.assign(document.createElement("strong"), { textContent: `拍摄 ${main.date ?? "未知"}` }),
        Object.assign(document.createElement("small"), {
          textContent:
            `发布 ${release.date} · ${level} 级` + (captures.length > 1 ? ` · 框内共 ${captures.length} 次拍摄` : ""),
        }),
      );
      const meta = Object.assign(document.createElement("span"), {
        className: "meta",
        textContent: `${Math.round(main.share * 100)}%`,
        title: `${main.provider}${main.resolution ? ` · ${main.resolution} m` : ""} · 占框选范围 ${Math.round(main.share * 100)}%`,
      });
      row.append(cb, text, meta);
      row.title = captures
        .map((c) => `${c.date ?? "未知"} · ${c.provider} · ${Math.round(c.share * 100)}%`)
        .join("\n");
      row.addEventListener("click", () => {
        for (const el of container.querySelectorAll(".item")) el.classList.toggle("active", el === row);
        // Shows this frame's own level: a coarse capture is hidden under finer imagery at a closer zoom.
        showRelease(release, {
          level,
          x: (s.extent.xmin + s.extent.xmax) / 2,
          y: (s.extent.ymin + s.extent.ymax) / 2,
        });
      });
      row.dataset.index = i;
      container.append(row);
    });
  }

  // ------------------------------------------------------------ rendering, preview, export

  function selectedFrames() {
    return s.frames.filter((f) => !s.excluded.has(frameKey(f)));
  }

  async function ensureRendered(frames, signal) {
    const [w, h] = outputSize();
    const { xmin, ymin, xmax, ymax } = s.extent;
    // A rotated frame has the same bounding box as a differently turned one, so its shape is part of the key.
    const shape = s.frame ? [...s.frame.u, ...s.frame.v, s.frame.cx, s.frame.cy, s.frame.hw, s.frame.hh].map((v) => v.toFixed(6)).join(",") : "";
    const key = [xmin, ymin, xmax, ymax, w, h].map((v) => Math.round(v)).join("|") + shape;
    if (key !== s.renderKey) {
      s.rendered.clear();
      s.renderKey = key;
    }
    const todo = frames.filter((f) => !s.rendered.has(frameKey(f)));
    let done = frames.length - todo.length;
    let next = 0;
    const worker = async () => {
      while (next < todo.length) {
        const frame = todo[next++];
        // Each frame is drawn at the level its own tiles were found at, so an old capture is not magnified.
        const blob = await renderFrame(frame.release, s.extent, frame.level, w, h, signal, s.frame);
        s.rendered.set(frameKey(frame), blob);
        setStatus("region-status", `正在合成画面 ${++done} / ${frames.length}`, "busy");
      }
    };
    await Promise.all(Array.from({ length: RENDER_WORKERS }, worker));
    return frames.map((frame) => ({
      image: s.rendered.get(frameKey(frame)),
      captureDate: frame.captures[0].date ?? "未知",
      captureCount: frame.captures.length,
      releaseDate: frame.release.date,
    }));
  }

  function canRender() {
    if (!s.extent || s.level === null || !s.frames.length) {
      setStatus("region-status", "请先框选区域并等待分析完成", "error");
      return false;
    }
    if (selectedFrames().length < 2) {
      setStatus("region-status", "至少需要勾选 2 帧", "error");
      return false;
    }
    return true;
  }

  // The text and title-card settings sit beside the preview while it plays, and go back to the panel after.
  const editorCards = ["region-text-card", "region-date-card", "region-margins-card", "region-cards-card"].map((id) => {
    const el = $(id);
    const anchor = document.createComment(id);
    el.before(anchor);
    return { el, anchor };
  });

  function showEditorBesidePreview(on) {
    for (const { el, anchor } of editorCards) {
      if (on) $("preview-editor").append(el);
      else anchor.after(el);
    }
    if (on) $("region-text-card").open = true;
  }

  function stopPreview() {
    s.player?.stop();
    s.player = null;
    $("region-preview-overlay").hidden = true;
    $("region-preview").textContent = "▶ 预览";
    showEditorBesidePreview(false);
  }

  function cameraSettings() {
    return {
      motion: $("orbit-motion").value,
      tilt: Number($("orbit-tilt").value),
      sweep: Number($("orbit-sweep").value),
    };
  }

  /** The 3D shots for the selected frames, captured again only when something that shapes them changed. */
  async function ensureOrbit(picked) {
    const [w, h] = outputSize();
    const { motion, tilt, sweep } = cameraSettings();
    // The camera faces the way the map is turned, so the frame is upright on the picture (camera heading is clockwise from north).
    const heading = (((-turn()) % 360) + 360) % 360;
    const shotsPerFrame = Math.max(2, Math.round(((s.holdMs + s.fadeMs) / 1000) * ORBIT_FPS));
    const { xmin, ymin, xmax, ymax } = s.extent;
    const key = [
      motion,
      ...[xmin, ymin, xmax, ymax, w, h, tilt, heading, sweep, terrainKey() * 10].map(Math.round),
      motion === "fixed" ? 1 : shotsPerFrame,
      ...picked.map((f) => f.release.releaseNum),
    ].join("|");
    if (key !== s.orbitKey) {
      // Capturing takes minutes, so the preview button cancels it meanwhile.
      s.orbitAbort = new AbortController();
      $("region-preview").disabled = false;
      $("region-preview").textContent = "■ 取消拍摄";
      setStatus("region-status", "正在切换到三维并准备拍摄…", "busy");
      try {
        s.orbitShots = await captureOrbit({
          releases: picked.map((f) => f.release),
          width: w,
          height: h,
          screenScale: s.screenScale,
          shotsPerFrame,
          motion,
          heading,
          tilt,
          sweep,
          signal: s.orbitAbort.signal,
          onProgress: (done, total) => setStatus("region-status", `正在拍摄三维画面 ${done} / ${total}（请不要操作地图）`, "busy"),
        });
        s.orbitKey = key;
      } finally {
        s.orbitAbort = null;
        $("region-preview").textContent = "▶ 预览";
      }
    }
    return s.orbitShots;
  }

  /** Frames to play, and for the 3D orbit the extra options that carry its shots. */
  async function videoFrames() {
    const selected = selectedFrames();
    if (s.kind !== "orbit") return { frames: await ensureRendered(selected), extra: {} };
    // The camera films each release once; its level only matters for the flat pictures.
    const picked = selected.filter((f, i) => selected.findIndex((g) => g.release.releaseNum === f.release.releaseNum) === i);
    const shots = await ensureOrbit(picked);
    const frames = picked.map(({ release, captures }, i) => ({
      image: shots.find((shot) => shot.frame === i)?.blob,
      captureDate: captures[0].date ?? "未知",
      captureCount: captures.length,
      releaseDate: release.date,
    }));
    // A fixed camera has one scale (approximately, across the frame); a moving camera has none, so only the north arrow shows.
    if (cameraSettings().motion === "fixed") {
      return { frames, extra: { kind: "sequence", heading: shots[0]?.heading ?? 0, metersPerPixel: metersPerPixel3d() } };
    }
    return { frames, extra: { shots, fps: ORBIT_FPS, metersPerPixel: 0 } };
  }

  async function preview() {
    if (s.orbitAbort) return s.orbitAbort.abort();
    if (s.player) return stopPreview();
    if (s.busy || !canRender()) return;
    setBusy(true);
    try {
      const { frames, extra } = await videoFrames();
      const [w, h] = outputSize();
      const canvas = $("region-canvas");
      canvas.width = w;
      canvas.height = h;
      showEditorBesidePreview(true);
      $("region-preview-overlay").hidden = false;
      $("region-preview").textContent = "■ 停止预览";
      // Loops until closed, so edits always have a moving picture to show on; each round
      // also picks up changed durations and transitions.
      let round = 0;
      const play = () => {
        round++;
        const opts = playOptions((i, n) =>
          setStatus("region-status", `${s.kind === "compare" ? "预览前后对比" : `预览中 ${i} / ${n}`}（第 ${round} 遍，循环播放）`, "busy"),
        );
        return playVideo(canvas, frames, { ...opts, ...extra, preview: true });
      };
      s.player = play();
      setBusy(false);
      while (s.player) {
        const current = s.player;
        await current.done;
        if (s.player !== current) break;
        s.player = play();
      }
      setStatus("region-status", "预览已关闭");
    } catch (err) {
      if (err.name === "AbortError") setStatus("region-status", "已取消拍摄三维画面");
      else setStatus("region-status", `预览失败：${err.message}`, "error");
      stopPreview();
    } finally {
      setBusy(false);
      if (s.player) $("region-preview").textContent = "■ 停止预览";
    }
  }

  async function exportVideo() {
    if (s.busy || !canRender()) return;
    stopPreview();
    setBusy(true);
    try {
      const { frames, extra } = await videoFrames();
      const [w, h] = outputSize();
      const compare = s.kind === "compare";
      const orbit = s.kind === "orbit";
      const { blob, ext } = await recordVideo(frames, w, h, {
        ...playOptions((i, n) =>
          setStatus("region-status", `正在录制${compare ? "前后对比" : ` ${i} / ${n}`}（请保持本页面在前台）`, "busy"),
        ),
        ...extra,
      });
      const a = Object.assign(document.createElement("a"), {
        href: URL.createObjectURL(blob),
        download: `wayback_${compare ? "compare_" : orbit ? "3d_" : ""}${frames[0].captureDate}_${frames.at(-1).captureDate}_${w}x${h}.${ext}`,
      });
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
      const motion = CAMERA_MOTIONS[cameraSettings().motion];
      const what = compare ? "前后对比视频" : orbit ? `${frames.length} 期三维视频（${motion}）` : `${frames.length} 帧视频`;
      setStatus("region-status", `已导出${what}（${ext.toUpperCase()}，${(blob.size / 1048576).toFixed(1)} MB）`);
    } catch (err) {
      if (err.name === "AbortError") setStatus("region-status", "已取消拍摄三维画面");
      else setStatus("region-status", `导出失败：${err.message}`, "error");
    } finally {
      setBusy(false);
    }
  }

  // ------------------------------------------------------------ wiring

  const segment = (id, attr, apply) => {
    for (const btn of $(id).querySelectorAll("button")) {
      btn.addEventListener("click", () => {
        for (const b of $(id).querySelectorAll("button")) b.classList.toggle("active", b === btn);
        apply(btn.dataset[attr]);
      });
    }
  };
  segment("region-ratio", "ratio", (ratio) => {
    s.ratio = ratio;
    // A frame of another shape cannot be reused; ask for a new one.
    s.abort?.abort();
    s.extent = null;
    s.frame = null;
    s.frames = [];
    drawExtent(null);
    renderList();
    describeExtent();
    setStatus("region-status", "");
    setDrawing(true);
  });
  segment("region-res", "res", (res) => {
    s.res = Number(res);
    describeExtent();
    analyze();
  });
  const slider = (id, key) =>
    $(id).addEventListener("input", (e) => {
      s[key] = Number(e.target.value);
      $(`${id}-label`).textContent = `${(s[key] / 1000).toFixed(1)} s`;
    });
  slider("region-hold", "holdMs");
  slider("region-fade", "fadeMs");
  slider("region-endhold", "endHoldMs");
  segment("region-kind", "kind", (kind) => {
    s.kind = kind;
    s.kindFromDim = false;
    $("orbit-settings").hidden = kind !== "orbit";
  });
  const MOTION_HINTS = {
    orbit: "镜头绕框选区域匀速转动，转过「环绕角度」，转到一半时画面与地图方向一致（框保持竖直）。每期拍「停留 + 过渡」秒的画面。",
    fixed: "镜头固定在设定的倾斜角，朝向与地图方向一致，每期只拍一张，播放时和延时序列一样，可用过渡效果、首尾加停和缓慢推镜。",
    push: "镜头从远处慢慢推近到框选范围，倾斜角和朝向不变（朝向与地图方向一致）。每期拍「停留 + 过渡」秒的画面。",
    rise: "镜头从正上方俯视慢慢压低到设定的倾斜角，地形起伏逐渐显现。每期拍「停留 + 过渡」秒的画面。",
  };
  function showMotion() {
    const motion = $("orbit-motion").value;
    $("orbit-sweep-field").hidden = motion !== "orbit";
    $("orbit-motion-hint").textContent = MOTION_HINTS[motion];
  }
  $("orbit-motion").replaceChildren(...Object.entries(CAMERA_MOTIONS).map(([value, label]) => new Option(label, value)));
  $("orbit-motion").addEventListener("change", showMotion);
  showMotion();
  $("orbit-use-view").addEventListener("click", () => {
    if (view.type !== "3d") {
      setStatus("region-status", "请先点地图左上角的 3D，把视角调整好后再点这里", "error");
      return;
    }
    const { tilt } = view.camera;
    $("orbit-tilt").value = Math.min(80, Math.round(tilt / 5) * 5);
    refreshRangeLabels();
    setStatus("region-status", `已采用当前视角：倾斜 ${$("orbit-tilt").value}°（朝向跟随地图方向）`);
  });
  $("region-transition").addEventListener("change", (e) => {
    s.transition = e.target.value;
  });
  // A font is installed when text in it measures differently from both generic fallbacks.
  const probe = document.createElement("canvas").getContext("2d");
  const fontInstalled = (value) => {
    const family = value.split(",")[0];
    const sample = "雄安新区影像Abc123";
    return ["monospace", "serif"].some((generic) => {
      probe.font = `40px ${generic}`;
      const base = probe.measureText(sample).width;
      probe.font = `40px ${family}, ${generic}`;
      return Math.abs(probe.measureText(sample).width - base) > 0.5;
    });
  };
  const fontOptions = FONTS.map(([label, value]) => [label, value, fontInstalled(value)]);
  for (const select of document.querySelectorAll("#panel-region .font-select:not([id$='-template'])")) {
    select.replaceChildren(
      ...fontOptions.map(([label, value, installed]) => {
        const option = new Option(installed ? label : `${label}（本机未安装）`, value);
        option.disabled = !installed;
        return option;
      }),
    );
  }
  /** `value` when installed, else the first installed font named in its fallback list. */
  const usableFont = (value) => {
    if (fontOptions.some(([, v, installed]) => installed && v === value)) return value;
    const families = value.split(",").map((f) => f.trim());
    return fontOptions.find(([, v, installed]) => installed && families.includes(v.split(",")[0]))?.[1] ?? FONTS[0][1];
  };
  $("date-layout").replaceChildren(...Object.entries(DATE_LAYOUTS).map(([value, label]) => new Option(label, value)));
  $("date-format").replaceChildren(...Object.entries(DATE_FORMATS).map(([value, label]) => new Option(label, value)));
  $("date-pos").replaceChildren(...Object.entries(DATE_POSITIONS).map(([value, label]) => new Option(label, value)));
  $("date-effect").replaceChildren(...Object.entries(TEXT_EFFECTS).map(([value, label]) => new Option(label, value)));
  for (const [prefix, onId] of STYLED_TEXT) {
    $(`${prefix}-effect`).replaceChildren(...Object.entries(TEXT_EFFECTS).map(([value, label]) => new Option(label, value)));
    const templates = $(`${prefix}-template`);
    templates.replaceChildren(new Option("选择一个模板…", ""), ...TEXT_TEMPLATES.map((t, i) => new Option(t.name, String(i))));
    templates.addEventListener("change", () => {
      const t = TEXT_TEMPLATES[Number(templates.value)];
      templates.value = "";
      if (!t) return;
      $(`${prefix}-font`).value = usableFont(t.font);
      $(`${prefix}-effect`).value = t.effect;
      $(`${prefix}-color`).value = t.color;
      $(onId).checked = true;
    });
  }

  // ------------------------------------------------------------ dragging the safe-area guide on the preview

  const previewCanvas = $("region-canvas");
  let guideDrag = null;

  function canvasPoint(event) {
    const r = previewCanvas.getBoundingClientRect();
    const scale = previewCanvas.width / r.width;
    return { x: (event.clientX - r.left) * scale, y: (event.clientY - r.top) * scale, scale };
  }

  /** The guide edge under the pointer, as a margin side name. */
  function guideEdgeAt(p) {
    if (!s.player || !$("margin-guide").checked) return null;
    const { width, height } = previewCanvas;
    const u = Math.min(width, height) / 1080;
    const m = readMargins();
    const edges = { top: m.top * u, bottom: height - m.bottom * u, left: m.left * u, right: width - m.right * u };
    const tol = GUIDE_GRAB_PX * p.scale;
    const withinX = p.x > edges.left - tol && p.x < edges.right + tol;
    const withinY = p.y > edges.top - tol && p.y < edges.bottom + tol;
    const candidates = [
      ["top", Math.abs(p.y - edges.top), withinX],
      ["bottom", Math.abs(p.y - edges.bottom), withinX],
      ["left", Math.abs(p.x - edges.left), withinY],
      ["right", Math.abs(p.x - edges.right), withinY],
    ].filter(([, d, within]) => within && d <= tol);
    candidates.sort((a, b) => a[1] - b[1]);
    return candidates[0]?.[0] ?? null;
  }

  const EDGE_CURSORS = { top: "ns-resize", bottom: "ns-resize", left: "ew-resize", right: "ew-resize" };

  previewCanvas.addEventListener("pointerdown", (event) => {
    const side = guideEdgeAt(canvasPoint(event));
    if (!side) return;
    guideDrag = side;
    previewCanvas.setPointerCapture(event.pointerId);
    event.preventDefault();
  });
  previewCanvas.addEventListener("pointermove", (event) => {
    const p = canvasPoint(event);
    if (!guideDrag) {
      previewCanvas.style.cursor = EDGE_CURSORS[guideEdgeAt(p)] ?? "";
      return;
    }
    const { width, height } = previewCanvas;
    const u = Math.min(width, height) / 1080;
    const distance = { top: p.y, bottom: height - p.y, left: p.x, right: width - p.x }[guideDrag] / u;
    $(`margin-${guideDrag}`).value = Math.round(Math.min(900, Math.max(0, distance)) / 2) * 2;
    refreshRangeLabels();
  });
  const endGuideDrag = (event) => {
    if (!guideDrag) return;
    guideDrag = null;
    if (previewCanvas.hasPointerCapture(event.pointerId)) previewCanvas.releasePointerCapture(event.pointerId);
  };
  previewCanvas.addEventListener("pointerup", endGuideDrag);
  previewCanvas.addEventListener("pointercancel", endGuideDrag);

  // Document-level, because some of these sliders move beside the preview while it plays.
  document.addEventListener("input", (event) => {
    const label = event.target.id && document.querySelector(`strong[data-for="${event.target.id}"]`);
    if (label) label.textContent = event.target.value;
  });

  $("margin-preset-default").addEventListener("click", () => writeMargins(DEFAULT_MARGINS));
  $("margin-preset-short").addEventListener("click", () => writeMargins(SHORT_VIDEO_MARGINS));
  $("card-intro-text").placeholder = DEFAULT_INTRO_TEXT;
  $("card-outro-text").placeholder = DEFAULT_OUTRO_TEXT;
  for (const key of ["intro", "outro"]) {
    for (const field of ["dim", "ms"]) $(`card-${key}-${field}`).addEventListener("input", () => showCardLabels(key));
  }
  $("region-draw").addEventListener("click", () => setDrawing(!s.drawing));
  $("region-clear").addEventListener("click", clearExtent);
  $("region-source").addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-source]");
    if (btn) chooseSource(btn.dataset.source);
  });
  $("region-preview").addEventListener("click", preview);
  $("region-preview-close").addEventListener("click", stopPreview);
  $("region-export").addEventListener("click", exportVideo);

  // ------------------------------------------------------------ saved projects (browser storage)

  function loadProjects() {
    try {
      return JSON.parse(localStorage.getItem(PROJECTS_KEY)) ?? [];
    } catch {
      return [];
    }
  }

  function renderProjects(selected) {
    const list = loadProjects();
    $("project-select").replaceChildren(
      new Option(list.length ? "选择已保存的项目…" : "还没有保存的项目", ""),
      ...list.map((p) => new Option(`${p.name}（${p.savedAt.slice(0, 10)}）`, p.name, false, p.name === selected)),
    );
  }

  function setSegment(id, value) {
    for (const btn of $(id).querySelectorAll("button")) btn.classList.toggle("active", Object.values(btn.dataset)[0] === value);
  }

  /** Chooses the video kind from code (not by the user), as the view's dimension changes. */
  function setKind(kind) {
    s.kind = kind;
    setSegment("region-kind", kind);
    $("orbit-settings").hidden = kind !== "orbit";
  }

  function setSlider(id, key, value) {
    s[key] = Number(value);
    $(id).value = s[key];
    $(`${id}-label`).textContent = `${(s[key] / 1000).toFixed(1)} s`;
  }

  function saveProject() {
    if (s.busy) return;
    if (!s.extent) {
      setStatus("region-status", "请先框选区域再保存项目", "error");
      return;
    }
    const overlay = readOverlayFromUI();
    const suggested = $("project-select").value || overlay.main.text.trim() || `区域 ${new Date().toISOString().slice(0, 10)}`;
    const name = window.prompt("项目名称（同名会覆盖）", suggested)?.trim();
    if (!name) return;
    const { xmin, ymin, xmax, ymax } = s.extent;
    // A 3D frame is a screen rectangle; the project keeps the 2D frame that was set aside for it, plus the size.
    const { cx, cy, u, v, hw, hh } = s.frame.screen && s.frame2d ? s.frame2d : s.frame;
    const project = {
      name,
      savedAt: new Date().toISOString(),
      extent: { xmin, ymin, xmax, ymax },
      frame: { cx, cy, u, v, hw, hh },
      screenScale: s.screenScale,
      ratio: s.ratio,
      res: s.res,
      kind: s.kind,
      holdMs: s.holdMs,
      fadeMs: s.fadeMs,
      endHoldMs: s.endHoldMs,
      transition: s.transition,
      orbitMotion: $("orbit-motion").value,
      orbitTilt: Number($("orbit-tilt").value),
      orbitSweep: Number($("orbit-sweep").value),
      overlay,
      excluded: [...s.excluded],
    };
    for (const [id, key] of DECOR_CHECKS) project[key] = $(id).checked;
    localStorage.setItem(PROJECTS_KEY, JSON.stringify([project, ...loadProjects().filter((p) => p.name !== name)]));
    renderProjects(name);
    setStatus("region-status", `已保存项目「${name}」`);
  }

  function openProject() {
    const p = loadProjects().find((x) => x.name === $("project-select").value);
    if (!p || s.busy) return;
    stopPreview();
    s.abort?.abort();
    s.ratio = RATIOS[p.ratio] ? p.ratio : "9:16";
    setSegment("region-ratio", s.ratio);
    s.res = p.res === 720 ? 720 : 1080;
    setSegment("region-res", String(s.res));
    s.kind = ["compare", "orbit"].includes(p.kind) ? p.kind : "sequence";
    setSegment("region-kind", s.kind);
    $("orbit-settings").hidden = s.kind !== "orbit";
    $("orbit-motion").value = CAMERA_MOTIONS[p.orbitMotion] ? p.orbitMotion : "orbit";
    $("orbit-tilt").value = p.orbitTilt ?? 60;
    $("orbit-sweep").value = p.orbitSweep ?? 120;
    showMotion();
    refreshRangeLabels();
    setSlider("region-hold", "holdMs", p.holdMs ?? 1500);
    setSlider("region-fade", "fadeMs", p.fadeMs ?? 800);
    setSlider("region-endhold", "endHoldMs", p.endHoldMs ?? 1000);
    s.transition = p.transition ?? "crossfade";
    $("region-transition").value = s.transition;
    for (const [id, key] of DECOR_CHECKS) $(id).checked = Boolean(p[key]);
    writeOverlayToUI(p.overlay);
    s.pendingExcluded = new Set(p.excluded ?? []);
    // Older projects only saved the box; those frames are drawn along the current screen directions.
    const frame = p.frame ?? frameFromExtent(new Extent({ ...p.extent, spatialReference: view.spatialReference }));
    s.screenScale = Math.min(MAX_SCREEN_SCALE, Math.max(MIN_SCREEN_SCALE, Number(p.screenScale) || 1));
    s.source = "screen";
    useFrame(frame, { goTo: true });
    // In 3D the project's frame is set aside and the screen rectangle is found again at its saved size.
    if (view.type === "3d") refresh3dFrame({ force: true });
    updateSourceChoices();
  }

  function deleteProject() {
    const name = $("project-select").value;
    if (!name || !window.confirm(`删除项目「${name}」？`)) return;
    localStorage.setItem(PROJECTS_KEY, JSON.stringify(loadProjects().filter((p) => p.name !== name)));
    renderProjects();
  }

  $("project-save").addEventListener("click", saveProject);
  $("project-open").addEventListener("click", openProject);
  $("project-delete").addEventListener("click", deleteProject);

  renderProjects();
  renderList();
  describeExtent();

  return {
    activate() {
      layer.visible = true;
    },
    deactivate() {
      setDrawing(false);
      stopPreview();
      layer.visible = false;
    },
    /** Frames a capture footprint the user clicked on the map. */
    frameFootprint(extent) {
      if (s.busy || s.drawing) return;
      // In 3D the frame stays on the screen centre, so the click moves the view to the footprint instead.
      if (view.type === "3d") {
        view.goTo(extent.expand(1.25)).catch(() => {});
        return;
      }
      useFrame(frameFromExtent(fitToRatio(extent)), { goTo: true });
    },
    get drawing() {
      return s.drawing;
    },
    get frame() {
      return s.frame;
    },
    /** Call when the view moves: the map turns (2D rotation or 3D heading), or the 3D camera moves. */
    viewChanged,
    /** Call before the view switches between 2D and 3D. */
    dimensionChanging,
    /** Call after the view switched between 2D and 3D. */
    dimensionChanged,
    /** Where a 3D view should look (the 2D frame's centre), or null. */
    preferredCentre,
    /** Whether screen (x, y) is on the drawn frame, where clicks should not re-frame a footprint. */
    isOnFrame(x, y) {
      return Boolean(frameHit(x, y));
    },
    get busy() {
      return s.busy && !s.player;
    },
  };
}
