// "区域延时" mode: draw a fixed-ratio rectangle, find every capture change inside it, export a time-lapse.

import { captureChanges } from "./analysis.js";
import {
  chooseLevelForHeight,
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
 * @param {(release: import("./wayback.js").Release) => void} ctx.showRelease  displays a release on the map
 * @param {() => boolean} [ctx.is3D] 当前是否为三维 SceneView
 * @param {() => ({cx:number, cy:number, scale:number, heading:number, tilt:number}|null)} [ctx.capture3DCamera]
 * @param {(camera: Object) => Promise<void>} [ctx.goTo3DCamera]
 * @param {(options: Object) => Promise<Blob[]>} [ctx.render3DFrames] 用真实三维视角逐帧渲染影像
 * @param {(on: boolean) => Promise<void>} [ctx.set3D] 切换二维/三维视图（打开三维项目时用）
 */
export function createRegionMode({
  view,
  layer,
  sdk,
  analyzer,
  getReleases,
  showRelease,
  is3D = () => false,
  capture3DCamera,
  goTo3DCamera,
  render3DFrames,
  set3D,
}) {
  const { Graphic, Extent, Polygon, Point } = sdk;
  const s = {
    ratio: "9:16",
    res: 1080,
    kind: "sequence",
    holdMs: 1500,
    fadeMs: 800,
    endHoldMs: 1000,
    transition: "crossfade",
    frame: null, // { cx, cy, width, height, rotation } in map units, orientation fixed at selection time
    frame3d: null, // { nx, ny, nw, nh, camera, ring, extent, rotation, mpp }：三维里按屏幕比例框选
    extent: null, // north-up bounding extent of `frame`, used by the tile analyzer
    pendingExcluded: null, // frames to leave unticked once a project's analysis finishes
    level: null,
    drawing: false,
    active: false,
    abort: null,
    renderAbort: null,
    frames: [], // ReleaseCaptures, oldest first
    excluded: new Set(),
    rendered: new Map(), // releaseNum -> JPEG blob for the current extent and size
    renderKey: "",
    player: null,
    busy: false,
  };
  const hasFrame = () => Boolean(is3D() ? s.frame3d : s.frame);

  function outputSize() {
    const [rw, rh] = RATIOS[s.ratio];
    return rw <= rh ? [s.res, even((s.res * rh) / rw)] : [even((s.res * rw) / rh), s.res];
  }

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

  function playOptions(onProgress) {
    const [w] = outputSize();
    let metersPerPixel, rotation;
    if (is3D() && s.frame3d) {
      metersPerPixel = s.frame3d.mpp;
      rotation = s.frame3d.rotation;
    } else {
      const frame = s.frame;
      const lat = Math.atan(Math.sinh(frame.cy / EARTH_RADIUS));
      metersPerPixel = (frame.width / w) * Math.cos(lat);
      rotation = frame.rotation;
    }
    const opts = {
      kind: s.kind,
      holdMs: s.holdMs,
      fadeMs: s.fadeMs,
      endHoldMs: s.endHoldMs,
      transition: s.transition,
      metersPerPixel,
      rotation,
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
    for (const btn of document.querySelectorAll("#region-ratio button, #region-res button")) btn.disabled = busy;
    $("region-preview").disabled = busy && !s.player;
    for (const btn of document.querySelectorAll(".mode-btn")) btn.disabled = busy && !s.player;
  }

  // Covers the map while the 3D frames are rendered one by one from the real SceneView.
  function setCover(text) {
    const cover = $("region-render-cover");
    if (!cover) return;
    cover.hidden = false;
    $("region-render-cover-text").textContent = text;
  }
  function setCoverText(text) {
    const el = $("region-render-cover-text");
    if (el) el.textContent = text;
  }
  function hideCover() {
    const cover = $("region-render-cover");
    if (cover) cover.hidden = true;
  }

  // ------------------------------------------------------------ frame geometry
  // A frame is a rectangle aligned to the *screen* axes at a fixed map rotation:
  // `width` runs along screen-right u, `height` along screen-down v (both in map units).

  const normRotation = (deg) => ((deg % 360) + 360) % 360;
  const FRAME_CORNER_SIGNS = [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
  ]; // NW, NE, SE, SW in the frame's own axes

  function frameAxes(rotation) {
    const rad = (normRotation(rotation) * Math.PI) / 180;
    return { u: { x: Math.cos(rad), y: Math.sin(rad) }, v: { x: Math.sin(rad), y: -Math.cos(rad) } };
  }

  function framePoint(frame, lx, ly) {
    const { u, v } = frameAxes(frame.rotation);
    return { x: frame.cx + u.x * lx + v.x * ly, y: frame.cy + u.y * lx + v.y * ly };
  }

  /** Corners in screen order: NW, NE, SE, SW of the frame itself. */
  function frameCorners(frame) {
    const hw = frame.width / 2;
    const hh = frame.height / 2;
    return FRAME_CORNER_SIGNS.map(([sx, sy]) => framePoint(frame, sx * hw, sy * hh));
  }

  /** North-up bounding extent, used for tile analysis and fit-to-view. */
  function frameBounds(frame) {
    const corners = frameCorners(frame);
    const xs = corners.map((p) => p.x);
    const ys = corners.map((p) => p.y);
    return new Extent({
      xmin: Math.min(...xs),
      ymin: Math.min(...ys),
      xmax: Math.max(...xs),
      ymax: Math.max(...ys),
      spatialReference: view.spatialReference,
    });
  }

  function setFrame(frame) {
    s.frame = frame ? { ...frame, rotation: normRotation(frame.rotation) } : null;
    s.extent = s.frame ? frameBounds(s.frame) : is3D() ? s.extent : null;
  }

  // ------------------------------------------------------------ 3D frame geometry
  // In 3D the frame is a screen-aligned viewfinder rectangle (fractions of the viewport). The ground
  // under it at the captured camera is projected to a polygon and stored with the frame.

  function rect3dPixels(frame3d, W = view.width, H = view.height) {
    const [rw, rh] = RATIOS[s.ratio];
    const cx = (frame3d.nx + frame3d.nw / 2) * W;
    const cy = (frame3d.ny + frame3d.nh / 2) * H;
    let h = frame3d.nh * H;
    let w = (h * rw) / rh;
    const k = Math.min(1, W / w, H / h);
    w *= k;
    h *= k;
    const x = Math.min(Math.max(cx - w / 2, 0), W - w);
    const y = Math.min(Math.max(cy - h / 2, 0), H - h);
    return { x, y, w, h };
  }

  function setFrame3d(frame) {
    if (!frame) {
      s.frame3d = null;
      if (is3D()) s.extent = null;
      return;
    }
    s.frame3d = {
      nx: frame.nx,
      ny: frame.ny,
      nw: frame.nw,
      nh: frame.nh,
      camera: frame.camera,
      ring: frame.ring,
      extent: frame.extent,
      rotation: normRotation(frame.rotation ?? 0),
      mpp: frame.mpp,
    };
    s.extent = new Extent({ ...frame.extent, spatialReference: view.spatialReference });
  }

  /** Converts a north-up-extent-independent drag rect into the frame used by rendering and analysis. */
  function buildFrame3d(px) {
    const W = view.width;
    const H = view.height;
    const corners = [
      [px.x, px.y],
      [px.x + px.w, px.y],
      [px.x + px.w, px.y + px.h],
      [px.x, px.y + px.h],
    ];
    const pts = corners.map(([x, y]) => view.toMap({ x, y }));
    if (pts.some((p) => !p)) return null;
    const camera = capture3DCamera?.();
    if (!camera) return null;
    const ring = [...pts, pts[0]].map((p) => [Math.round(p.x), Math.round(p.y)]);
    const ext = new Extent({
      xmin: Math.min(...pts.map((p) => p.x)),
      ymin: Math.min(...pts.map((p) => p.y)),
      xmax: Math.max(...pts.map((p) => p.x)),
      ymax: Math.max(...pts.map((p) => p.y)),
      spatialReference: view.spatialReference,
    });
    const cx = px.x + px.w / 2;
    const cy = px.y + px.h / 2;
    const x0 = Math.max(0, cx - 8);
    const x1 = Math.min(W, cx + 8);
    const a = view.toMap({ x: x0, y: cy });
    const b = view.toMap({ x: x1, y: cy });
    const lat = Math.atan(Math.sinh((ext.ymin + ext.ymax) / 2 / EARTH_RADIUS));
    const span = Math.max(1, x1 - x0);
    const mpp = a && b ? (Math.hypot(b.x - a.x, b.y - a.y) / span) * Math.cos(lat) : 1;
    return {
      nx: px.x / W,
      ny: px.y / H,
      nw: px.w / W,
      nh: px.h / H,
      camera,
      ring,
      extent: { xmin: ext.xmin, ymin: ext.ymin, xmax: ext.xmax, ymax: ext.ymax },
      rotation: normRotation(360 - (Number(camera.heading) || 0)),
      mpp,
    };
  }

  const frame3dBox = $("region-frame3d");
  const frame3dMask = $("region-frame3d-mask");
  const frame3dMaskPath = $("region-frame3d-mask-path");

  /** Draws (or hides) the screen-space 3D frame overlay, with a dark mask outside it. */
  function show3dRect(px) {
    const show = Boolean(px) && is3D() && s.active;
    if (frame3dBox) frame3dBox.hidden = !show;
    if (frame3dMask) frame3dMask.hidden = !show;
    if (!show) return;
    const W = view.width;
    const H = view.height;
    frame3dBox.style.left = `${px.x}px`;
    frame3dBox.style.top = `${px.y}px`;
    frame3dBox.style.width = `${px.w}px`;
    frame3dBox.style.height = `${px.h}px`;
    frame3dMask.setAttribute("viewBox", `0 0 ${W} ${H}`);
    frame3dMaskPath.setAttribute(
      "d",
      `M0 0H${W}V${H}H0Z M${px.x} ${px.y}H${px.x + px.w}V${px.y + px.h}H${px.x}Z`,
    );
  }

  function paintFrame3d() {
    if (!is3D() || !s.active || !s.frame3d) return show3dRect(null);
    show3dRect(rect3dPixels(s.frame3d));
  }

  function clampRect3d(rect, W, H) {
    let { x, y, w, h } = rect;
    const k = Math.min(1, W / w, H / h);
    w *= k;
    h *= k;
    x = Math.min(Math.max(x, 0), W - w);
    y = Math.min(Math.max(y, 0), H - h);
    return { x, y, w, h };
  }

  function dragRect3d(origin, x, y) {
    const [rw, rh] = RATIOS[s.ratio];
    const dx = x - origin.x;
    const dy = y - origin.y;
    const h = Math.max(Math.abs(dy), (Math.abs(dx) * rh) / rw);
    const w = (h * rw) / rh;
    return clampRect3d({ x: dx < 0 ? origin.x - w : origin.x, y: dy < 0 ? origin.y - h : origin.y, w, h }, view.width, view.height);
  }

  function frameHit3d(x, y) {
    if (!s.frame3d || s.drawing || s.busy || !s.active) return null;
    const r = rect3dPixels(s.frame3d);
    const corners = [
      { x: r.x, y: r.y, ax: r.x + r.w, ay: r.y + r.h, cursor: "nwse-resize" },
      { x: r.x + r.w, y: r.y, ax: r.x, ay: r.y + r.h, cursor: "nesw-resize" },
      { x: r.x + r.w, y: r.y + r.h, ax: r.x, ay: r.y, cursor: "nwse-resize" },
      { x: r.x, y: r.y + r.h, ax: r.x + r.w, ay: r.y, cursor: "nesw-resize" },
    ];
    for (const c of corners) {
      if (Math.hypot(c.x - x, c.y - y) <= HANDLE_PX) return { kind: "resize", anchor: { x: c.ax, y: c.ay }, cursor: c.cursor };
    }
    if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) return { kind: "move", cursor: "move" };
    return null;
  }

  function editedRect3d(edit, x, y) {
    const W = view.width;
    const H = view.height;
    const start = edit.startPx;
    if (edit.kind === "move") {
      return clampRect3d({ ...start, x: start.x + (x - edit.originPx.x), y: start.y + (y - edit.originPx.y) }, W, H);
    }
    const [rw, rh] = RATIOS[s.ratio];
    const anchor = edit.anchor;
    const dx = x - anchor.x;
    const dy = y - anchor.y;
    const h = Math.max(Math.abs(dy), (Math.abs(dx) * rh) / rw, MIN_DRAW_PX);
    const w = (h * rw) / rh;
    const ex = dx < 0 ? -w : w;
    const ey = dy < 0 ? -h : h;
    return clampRect3d({ x: Math.min(anchor.x, anchor.x + ex), y: Math.min(anchor.y, anchor.y + ey), w, h }, W, H);
  }

  // ------------------------------------------------------------ drawing

  /** Screen-aligned frame for a drag, keeping the output ratio; its orientation follows the map's rotation. */
  function dragFrame(origin, rotation, x, y) {
    const [rw, rh] = RATIOS[s.ratio];
    const anchor = view.toMap(origin);
    const p = view.toMap({ x, y });
    if (!anchor || !p) return null;
    const { u, v } = frameAxes(rotation);
    const dx = p.x - anchor.x;
    const dy = p.y - anchor.y;
    const lx = dx * u.x + dy * u.y;
    const ly = dx * v.x + dy * v.y;
    const h = Math.max(Math.abs(ly), (Math.abs(lx) * rh) / rw);
    const w = (h * rw) / rh;
    const ex = lx < 0 ? -w : w;
    const ey = ly < 0 ? -h : h;
    return {
      cx: anchor.x + (u.x * ex + v.x * ey) / 2,
      cy: anchor.y + (u.y * ex + v.y * ey) / 2,
      width: w,
      height: h,
      rotation: normRotation(rotation),
    };
  }

  function pointInPolygon(points, x, y) {
    let inside = false;
    for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
      const a = points[i];
      const b = points[j];
      if (a.y > y !== b.y > y && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
    }
    return inside;
  }

  function drawFrame(frame) {
    layer.removeAll();
    if (!frame) return;
    const corners = frameCorners(frame);
    const outline = corners.map((p) => [p.x, p.y]);
    // Reverse winding relative to the clockwise outer ring so ArcGIS treats it as a hole.
    const hole = corners.slice().reverse().map((p) => [p.x, p.y]);
    const W = 2.2e7;
    // Darken everything outside the frame: a world-sized ring with the frame as a hole.
    layer.add(
      new Graphic({
        geometry: new Polygon({
          rings: [
            [[-W, W], [W, W], [W, -W], [-W, -W], [-W, W]],
            [...hole, hole[0]],
          ],
          spatialReference: view.spatialReference,
        }),
        symbol: { type: "simple-fill", color: [0, 0, 0, 0.45], outline: { width: 0 } },
      }),
    );
    layer.add(
      new Graphic({
        geometry: new Polygon({
          rings: [[...outline, outline[0]]],
          spatialReference: view.spatialReference,
        }),
        symbol: {
          type: "simple-fill",
          color: [0, 0, 0, 0],
          outline: { color: [45, 212, 191, 1], width: 2, style: "dash" },
        },
      }),
    );
    for (const p of corners) {
      layer.add(
        new Graphic({
          geometry: new Point({ x: p.x, y: p.y, spatialReference: view.spatialReference }),
          symbol: { type: "simple-marker", style: "square", size: 10, color: [255, 255, 255, 1], outline: { color: [45, 212, 191, 1], width: 2 } },
        }),
      );
    }
  }

  // ------------------------------------------------------------ adjusting a drawn frame

  const toScreen = (x, y) => view.toScreen(new Point({ x, y, spatialReference: view.spatialReference }));

  /** What a drag starting at screen (x, y) would do to the frame: resize from a corner, move it, or nothing. */
  function frameHit(x, y) {
    if (!s.frame || s.drawing || s.busy || !layer.visible) return null;
    const corners = frameCorners(s.frame);
    const screenCorners = corners.map((p) => toScreen(p.x, p.y));
    for (let i = 0; i < corners.length; i++) {
      const p = screenCorners[i];
      if (Math.hypot(p.x - x, p.y - y) <= HANDLE_PX) {
        const opposite = screenCorners[(i + 2) % corners.length];
        const cursor = (p.x - opposite.x) * (p.y - opposite.y) >= 0 ? "nwse-resize" : "nesw-resize";
        return { kind: "resize", index: i, cursor };
      }
    }
    if (pointInPolygon(screenCorners, x, y)) return { kind: "move", cursor: "move" };
    return null;
  }

  /** The frame while `edit` is dragged to screen (x, y); resizing keeps the output ratio and the frame's own axes. */
  function editedFrame(edit, x, y) {
    const p = view.toMap({ x, y });
    if (!p) return null;
    const start = edit.start;
    if (edit.kind === "move") {
      return {
        ...start,
        cx: start.cx + (p.x - edit.origin.x),
        cy: start.cy + (p.y - edit.origin.y),
      };
    }
    // Freeze the corner opposite the dragged one and measure in the frame's local (screen) axes.
    const [sx, sy] = FRAME_CORNER_SIGNS[edit.index];
    const anchor = framePoint(start, -sx * (start.width / 2), -sy * (start.height / 2));
    const { u, v } = frameAxes(start.rotation);
    const dx = p.x - anchor.x;
    const dy = p.y - anchor.y;
    const lx = dx * u.x + dy * u.y;
    const ly = dx * v.x + dy * v.y;
    const [rw, rh] = RATIOS[s.ratio];
    const h = Math.max(Math.abs(ly), (Math.abs(lx) * rh) / rw, view.resolution * MIN_DRAW_PX);
    const w = (h * rw) / rh;
    const ex = lx < 0 ? -w : w;
    const ey = ly < 0 ? -h : h;
    return {
      cx: anchor.x + (u.x * ex + v.x * ey) / 2,
      cy: anchor.y + (u.y * ex + v.y * ey) / 2,
      width: w,
      height: h,
      rotation: start.rotation,
    };
  }

  let edit = null;
  // The drag's own origin can lag behind the press by the movement threshold, enough to miss a corner handle.
  let pressedAt = null;
  view.on("pointer-down", (event) => {
    // Right-click drag rotates the map; do not leave a stale press point for the next left drag.
    if (event.button === 2) return;
    pressedAt = { x: event.x, y: event.y };
  });

  view.on("drag", (event) => {
    if (event.button === 2) return;
    if (s.drawing) return;
    if (is3D()) {
      if (event.action === "start") {
        const at = pressedAt ?? event.origin;
        const hit = frameHit3d(at.x, at.y);
        if (!hit) return;
        edit = { ...hit, dim: "3d", startPx: rect3dPixels(s.frame3d), originPx: { x: at.x, y: at.y } };
      }
      if (!edit || edit.dim !== "3d") return;
      event.stopPropagation();
      if (event.action === "end") {
        const done = edit;
        edit = null;
        const px = editedRect3d(done, event.x, event.y);
        const next = buildFrame3d(px);
        if (next) useFrame3d(next);
        else paintFrame3d();
        return;
      }
      show3dRect(editedRect3d(edit, event.x, event.y));
      return;
    }
    if (event.action === "start") {
      const at = pressedAt ?? event.origin;
      const hit = frameHit(at.x, at.y);
      const origin = hit ? view.toMap(at) : null;
      if (!origin) return;
      edit = { ...hit, dim: "2d", start: s.frame, origin };
    }
    if (!edit || edit.dim !== "2d") return;
    event.stopPropagation();
    if (event.action === "end") {
      const done = edit;
      edit = null;
      const next = editedFrame(done, event.x, event.y);
      if (next) useFrame(next);
      else drawFrame(s.frame);
      return;
    }
    const next = editedFrame(edit, event.x, event.y);
    if (!next) return;
    drawFrame(next);
  });

  view.on("pointer-move", (event) => {
    if (s.drawing || edit) return;
    // 3D frame cursors are handled by the DOM pointer listeners below.
    if (is3D()) return;
    view.container.style.cursor = frameHit(event.x, event.y)?.cursor ?? "";
  });

  // 3D drawing/editing listens to pointer events on the view container in the capture phase. This keeps
  // the SceneView navigation from swallowing the gesture while a frame is being drawn or adjusted.
  const containerEl = view.container;
  let drag3d = null;
  const localPoint = (event) => {
    const r = containerEl.getBoundingClientRect();
    return { x: event.clientX - r.left, y: event.clientY - r.top };
  };
  containerEl.addEventListener(
    "pointerdown",
    (event) => {
      if (!is3D() || !s.active || s.busy || event.button === 2) return;
      if (!(event.target instanceof Node) || !containerEl.contains(event.target)) return;
      const p = localPoint(event);
      if (s.drawing) {
        drag3d = { kind: "draw", pointerId: event.pointerId, origin: p };
      } else {
        const hit = frameHit3d(p.x, p.y);
        if (!hit) return;
        drag3d = { kind: "edit", pointerId: event.pointerId, ...hit, startPx: rect3dPixels(s.frame3d), originPx: p };
      }
      event.stopPropagation();
      event.preventDefault();
      containerEl.setPointerCapture?.(event.pointerId);
    },
    true,
  );
  window.addEventListener(
    "pointermove",
    (event) => {
      if (!is3D() || !s.active) return;
      const p = localPoint(event);
      if (drag3d && drag3d.pointerId === event.pointerId) {
        event.stopPropagation();
        event.preventDefault();
        if (drag3d.kind === "draw") show3dRect(dragRect3d(drag3d.origin, p.x, p.y));
        else show3dRect(editedRect3d(drag3d, p.x, p.y));
        return;
      }
      if (drag3d || s.drawing || edit) return;
      if (!(event.target instanceof Node) || !containerEl.contains(event.target)) return;
      const hit = frameHit3d(p.x, p.y);
      containerEl.style.cursor = hit?.cursor ?? "";
    },
    true,
  );
  const endPointer3d = (event) => {
    const d = drag3d;
    if (!d || d.pointerId !== event.pointerId) return;
    drag3d = null;
    event.stopPropagation();
    event.preventDefault();
    if (containerEl.hasPointerCapture?.(event.pointerId)) containerEl.releasePointerCapture(event.pointerId);
    const p = localPoint(event);
    if (d.kind === "draw") {
      if (Math.hypot(p.x - d.origin.x, p.y - d.origin.y) < MIN_DRAW_PX) {
        paintFrame3d();
        setStatus("region-info", "框选范围太小，请重新拖动。", "error");
        return;
      }
      const built = buildFrame3d(dragRect3d(d.origin, p.x, p.y));
      if (!built) {
        paintFrame3d();
        setStatus("region-info", "框选范围包含天空或超出地面，请调低倾斜角度或缩小框选范围。", "error");
        return;
      }
      useFrame3d(built);
      return;
    }
    const next = buildFrame3d(editedRect3d(d, p.x, p.y));
    if (next) useFrame3d(next);
    else paintFrame3d();
  };
  window.addEventListener("pointerup", endPointer3d, true);
  window.addEventListener(
    "pointercancel",
    (event) => {
      if (!drag3d || drag3d.pointerId !== event.pointerId) return;
      drag3d = null;
      if (containerEl.hasPointerCapture?.(event.pointerId)) containerEl.releasePointerCapture(event.pointerId);
      paintFrame3d();
    },
    true,
  );

  window.addEventListener("resize", () => {
    if (is3D() && s.frame3d) paintFrame3d();
  });

  function setDrawing(on) {
    s.drawing = on;
    view.container.style.cursor = on ? "crosshair" : "";
    $("region-draw").classList.toggle("primary", on);
    $("region-draw").textContent = on ? "在地图上拖动鼠标绘制…（点此取消）" : hasFrame() ? "▭ 重新框选" : "▭ 在地图上框选区域";
    $("region-clear").hidden = !hasFrame();
    if (!on && is3D()) paintFrame3d();
  }

  /** Drops the frame and everything found for it. */
  function clearExtent() {
    s.abort?.abort();
    stopPreview();
    setFrame(null);
    setFrame3d(null);
    show3dRect(null);
    s.level = null;
    s.frames = [];
    s.excluded.clear();
    drawFrame(null);
    renderList();
    describeExtent();
    setStatus("region-status", "");
    setDrawing(false);
  }

  function describeExtent() {
    if (is3D()) {
      if (!s.frame3d) {
        setStatus("region-info", `在三维地图上点上方按钮后拖动框选（按所选比例），会自动分析框内真正换过瓦片的影像；预览和导出保持三维视角。`);
        return;
      }
      const { extent, rotation } = s.frame3d;
      const lat = Math.atan(Math.sinh((extent.ymin + extent.ymax) / 2 / EARTH_RADIUS));
      const km = (v) => ((v * Math.cos(lat)) / 1000).toFixed(v * Math.cos(lat) < 10000 ? 2 : 1);
      const [w, h] = outputSize();
      const angle = rotation > 0.5 && rotation < 359.5 ? ` · 视角 ${Math.round(rotation)}°` : "";
      const bottom = Math.hypot(
        s.frame3d.ring[2][0] - s.frame3d.ring[3][0],
        s.frame3d.ring[2][1] - s.frame3d.ring[3][1],
      );
      setStatus(
        "region-info",
        `范围约 ${km(extent.xmax - extent.xmin)} × ${km(extent.ymax - extent.ymin)} km${angle} · 三维视角 · 输出 ${w}×${h} · 瓦片 ${chooseLevelForHeight(Math.max(bottom, 1), w)} 级`,
      );
      return;
    }
    if (!s.frame) {
      setStatus("region-info", `平移到目标位置，点上方按钮后在地图上拖动框选；会自动分析框内真正换过瓦片的影像。`);
      return;
    }
    const { width: fw, height: fh, cy, rotation } = s.frame;
    const lat = Math.atan(Math.sinh(cy / EARTH_RADIUS));
    const km = (v) => ((v * Math.cos(lat)) / 1000).toFixed(v * Math.cos(lat) < 10000 ? 2 : 1);
    const [w, h] = outputSize();
    const angle = rotation > 0.5 && rotation < 359.5 ? ` · 视角 ${Math.round(rotation)}°` : "";
    setStatus(
      "region-info",
      `范围约 ${km(fw)} × ${km(fh)} km${angle} · 输出 ${w}×${h} · 瓦片 ${chooseLevelForHeight(fh, h)} 级`,
    );
  }

  let drawRotation = 0;
  view.on("drag", (event) => {
    if (event.button === 2) return;
    if (!s.drawing) return;
    event.stopPropagation();
    if (is3D()) {
      if (event.action === "start") return;
      const px = dragRect3d(event.origin, event.x, event.y);
      show3dRect(px);
      if (event.action !== "end") return;
      if (Math.hypot(event.x - event.origin.x, event.y - event.origin.y) < MIN_DRAW_PX) {
        paintFrame3d();
        setStatus("region-info", "框选范围太小，请重新拖动。", "error");
        return;
      }
      const built = buildFrame3d(px);
      if (!built) {
        paintFrame3d();
        setStatus("region-info", "框选范围包含天空或超出地面，请调低倾斜角度或缩小框选范围。", "error");
        return;
      }
      useFrame3d(built);
      return;
    }
    if (event.action === "start") {
      // Lock the view's rotation for this drag so the frame stays aligned to what is on screen.
      drawRotation = normRotation(view.rotation);
      return;
    }
    const frame = dragFrame(event.origin, drawRotation, event.x, event.y);
    if (!frame) return;
    drawFrame(frame);
    if (event.action !== "end") return;

    // Either screen axis may stay still: a straight vertical drag on a 9:16 frame is a valid portrait box.
    if (Math.hypot(event.x - event.origin.x, event.y - event.origin.y) < MIN_DRAW_PX) {
      drawFrame(s.frame);
      setStatus("region-info", "框选范围太小，请重新拖动。", "error");
      return;
    }
    useFrame(frame);
  });

  function useFrame(frame, { goTo = false } = {}) {
    setFrame(frame);
    setDrawing(false);
    if (is3D()) {
      drawFrame(null);
      paintFrame3d();
    } else {
      setFrame3d(null);
      show3dRect(null);
      drawFrame(s.frame);
    }
    describeExtent();
    analyze();
    if (goTo && s.extent) view.goTo(s.extent.expand(1.25)).catch(() => {});
  }

  function useFrame3d(frame, { goTo = false } = {}) {
    setFrame3d(frame);
    setDrawing(false);
    setFrame(null);
    drawFrame(null);
    paintFrame3d();
    if (goTo && frame.camera && goTo3DCamera) goTo3DCamera(frame.camera).catch(() => {});
    describeExtent();
    analyze();
  }

  /** Fits a map extent into the output ratio, as a north-up frame (rotation 0). */
  function fitToRatio(extent) {
    const [rw, rh] = RATIOS[s.ratio];
    let w = extent.xmax - extent.xmin;
    let h = extent.ymax - extent.ymin;
    if (w / h < rw / rh) w = (h * rw) / rh;
    else h = (w * rh) / rw;
    w *= FOOTPRINT_MARGIN;
    h *= FOOTPRINT_MARGIN;
    return {
      cx: (extent.xmin + extent.xmax) / 2,
      cy: (extent.ymin + extent.ymax) / 2,
      width: w,
      height: h,
      rotation: 0,
    };
  }

  // ------------------------------------------------------------ analysis

  async function analyze() {
    const mode3d = is3D();
    if (mode3d ? !s.frame3d : !s.frame) return;
    s.abort?.abort();
    const abort = (s.abort = new AbortController());
    const pending = s.pendingExcluded;
    s.pendingExcluded = null;
    stopPreview();
    s.frames = [];
    s.excluded.clear();
    renderList();

    const [w, h] = outputSize();
    let extent, zoom, generalize, clipPolygon;
    if (mode3d) {
      const f = s.frame3d;
      extent = new Extent({ ...f.extent, spatialReference: view.spatialReference });
      clipPolygon = new Polygon({ rings: [f.ring], spatialReference: view.spatialReference });
      const bottom = Math.hypot(f.ring[2][0] - f.ring[3][0], f.ring[2][1] - f.ring[3][1]);
      zoom = chooseLevelForHeight(Math.max(bottom, 1), w);
      generalize = (Math.abs(f.extent.ymax - f.extent.ymin) / h) * 2;
    } else {
      extent = s.extent;
      zoom = chooseLevelForHeight(s.frame.height, h);
      generalize = (s.frame.height / h) * 2;
    }
    setStatus("region-status", "正在扫描框内的瓦片变化…", "busy");
    try {
      const { results, level } = await analyzer.analyzeArea(
        getReleases(),
        extent,
        zoom,
        generalize,
        {
          signal: abort.signal,
          clipPolygon,
          onProgress: (phase, done, total) =>
            setStatus(
              "region-status",
              phase === "tiles"
                ? `正在扫描框内的瓦片变化（第 ${done} 次请求）`
                : `正在查询有变化的 ${total} 期元数据 ${done} / ${total}（较早的版本查询较慢）`,
              "busy",
            ),
        },
      );
      if (abort !== s.abort) return;
      s.level = level;
      s.frames = captureChanges(results);
      for (const num of pending ?? []) if (s.frames.some((f) => f.release.releaseNum === num)) s.excluded.add(num);
      renderList();
      const failed = results.filter((r) => !r.captures).length;
      setStatus(
        "region-status",
        `${getReleases().length} 期中有 ${results.length} 期换过瓦片，其中拍摄时间变化 ${s.frames.length} 次` +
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
          textContent: hasFrame() ? "暂无结果" : "还没有框选区域",
        }),
      );
      return;
    }
    s.frames.forEach(({ release, captures }, i) => {
      const main = captures[0];
      const row = document.createElement("div");
      row.className = "item" + (s.excluded.has(release.releaseNum) ? " skipped" : "");
      const cb = Object.assign(document.createElement("input"), {
        type: "checkbox",
        checked: !s.excluded.has(release.releaseNum),
        title: "是否放进视频",
      });
      cb.addEventListener("click", (e) => e.stopPropagation());
      cb.addEventListener("change", () => {
        if (cb.checked) s.excluded.delete(release.releaseNum);
        else s.excluded.add(release.releaseNum);
        row.classList.toggle("skipped", !cb.checked);
      });
      const text = document.createElement("span");
      text.className = "two-line";
      text.append(
        Object.assign(document.createElement("strong"), { textContent: `拍摄 ${main.date ?? "未知"}` }),
        Object.assign(document.createElement("small"), {
          textContent: `发布 ${release.date}` + (captures.length > 1 ? ` · 框内共 ${captures.length} 次拍摄` : ""),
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
        showRelease(release);
      });
      row.dataset.index = i;
      container.append(row);
    });
  }

  // ------------------------------------------------------------ rendering, preview, export

  function selectedFrames() {
    return s.frames.filter((f) => !s.excluded.has(f.release.releaseNum));
  }

  async function ensureRendered(frames, signal) {
    const [w, h] = outputSize();
    const mode3d = is3D();
    let key;
    if (mode3d) {
      const f = s.frame3d;
      const cam = f.camera;
      key = [
        "3d",
        f.nx,
        f.ny,
        f.nw,
        f.nh,
        cam.cx,
        cam.cy,
        cam.scale,
        cam.heading,
        cam.tilt,
        w,
        h,
        s.level,
      ]
        .map((v) => (typeof v === "number" ? Number(v).toFixed(3) : v))
        .join("|");
    } else {
      const { cx, cy, width, height, rotation } = s.frame;
      key = ["2d", cx, cy, width, height, rotation, w, h, s.level].map((v) => Number(v).toFixed(3)).join("|");
    }
    if (key !== s.renderKey) {
      s.rendered.clear();
      s.renderKey = key;
    }
    const todo = frames.filter((f) => !s.rendered.has(f.release.releaseNum));
    if (mode3d) {
      const done = frames.length - todo.length;
      if (todo.length) {
        if (!render3DFrames) throw new Error("当前环境不支持三维渲染");
        const blobs = await render3DFrames({
          frame3d: s.frame3d,
          ratio: s.ratio,
          width: w,
          height: h,
          releases: todo.map((f) => f.release),
          signal,
          onProgress: (i) => {
            const text = `正在渲染三维画面 ${done + i} / ${frames.length}（逐帧三维渲染较慢，请稍候）`;
            setStatus("region-status", text, "busy");
            setCoverText(text);
          },
        });
        todo.forEach((f, i) => s.rendered.set(f.release.releaseNum, blobs[i]));
      }
      return frames.map(({ release, captures }) => ({
        image: s.rendered.get(release.releaseNum),
        captureDate: captures[0].date ?? "未知",
        captureCount: captures.length,
        releaseDate: release.date,
      }));
    }
    let done = frames.length - todo.length;
    let next = 0;
    const worker = async () => {
      while (next < todo.length) {
        const { release } = todo[next++];
        const blob = await renderFrame(release, s.frame, s.level, w, h, signal);
        s.rendered.set(release.releaseNum, blob);
        setStatus("region-status", `正在合成画面 ${++done} / ${frames.length}`, "busy");
      }
    };
    await Promise.all(Array.from({ length: RENDER_WORKERS }, worker));
    return frames.map(({ release, captures }) => ({
      image: s.rendered.get(release.releaseNum),
      captureDate: captures[0].date ?? "未知",
      captureCount: captures.length,
      releaseDate: release.date,
    }));
  }

  function canRender() {
    if (!hasFrame() || s.level === null || !s.frames.length) {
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

  async function preview() {
    if (s.player) return stopPreview();
    if (s.busy || !canRender()) return;
    setBusy(true);
    const mode3d = is3D();
    s.renderAbort = new AbortController();
    if (mode3d) setCover("正在渲染三维画面…");
    try {
      const frames = await ensureRendered(selectedFrames(), s.renderAbort.signal);
      const [w, h] = outputSize();
      const canvas = $("region-canvas");
      canvas.width = w;
      canvas.height = h;
      showEditorBesidePreview(true);
      $("region-preview-overlay").hidden = false;
      hideCover();
      $("region-preview").textContent = "■ 停止预览";
      // Loops until closed, so edits always have a moving picture to show on; each round
      // also picks up changed durations and transitions.
      let round = 0;
      const play = () => {
        round++;
        const opts = playOptions((i, n) =>
          setStatus("region-status", `${s.kind === "compare" ? "预览前后对比" : `预览中 ${i} / ${n}`}（第 ${round} 遍，循环播放）`, "busy"),
        );
        return playVideo(canvas, frames, { ...opts, preview: true });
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
      if (err?.name === "AbortError") setStatus("region-status", "已取消渲染");
      else setStatus("region-status", `预览失败：${err.message}`, "error");
      stopPreview();
    } finally {
      s.renderAbort = null;
      hideCover();
      setBusy(false);
      if (s.player) $("region-preview").textContent = "■ 停止预览";
    }
  }

  async function exportVideo() {
    if (s.busy || !canRender()) return;
    stopPreview();
    setBusy(true);
    const mode3d = is3D();
    s.renderAbort = new AbortController();
    if (mode3d) setCover("正在渲染三维画面…");
    try {
      const frames = await ensureRendered(selectedFrames(), s.renderAbort.signal);
      hideCover();
      const [w, h] = outputSize();
      const compare = s.kind === "compare";
      const { blob, ext } = await recordVideo(
        frames,
        w,
        h,
        playOptions((i, n) =>
          setStatus("region-status", `正在录制${compare ? "前后对比" : ` ${i} / ${n}`}（请保持本页面在前台）`, "busy"),
        ),
      );
      const a = Object.assign(document.createElement("a"), {
        href: URL.createObjectURL(blob),
        download: `wayback_${compare ? "compare_" : ""}${frames[0].captureDate}_${frames.at(-1).captureDate}_${w}x${h}.${ext}`,
      });
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
      const what = compare ? "前后对比视频" : `${frames.length} 帧视频`;
      setStatus("region-status", `已导出${what}（${ext.toUpperCase()}，${(blob.size / 1048576).toFixed(1)} MB）`);
    } catch (err) {
      if (err?.name === "AbortError") setStatus("region-status", "已取消渲染");
      else setStatus("region-status", `导出失败：${err.message}`, "error");
    } finally {
      s.renderAbort = null;
      hideCover();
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
    setFrame(null);
    setFrame3d(null);
    show3dRect(null);
    s.frames = [];
    drawFrame(null);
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
  $("region-preview").addEventListener("click", preview);
  $("region-preview-close").addEventListener("click", stopPreview);
  $("region-export").addEventListener("click", exportVideo);
  $("region-render-cancel")?.addEventListener("click", () => s.renderAbort?.abort());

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

  function setSlider(id, key, value) {
    s[key] = Number(value);
    $(id).value = s[key];
    $(`${id}-label`).textContent = `${(s[key] / 1000).toFixed(1)} s`;
  }

  function saveProject() {
    if (s.busy) return;
    if (!hasFrame()) {
      setStatus("region-status", "请先框选区域再保存项目", "error");
      return;
    }
    const overlay = readOverlayFromUI();
    const suggested = $("project-select").value || overlay.main.text.trim() || `区域 ${new Date().toISOString().slice(0, 10)}`;
    const name = window.prompt("项目名称（同名会覆盖）", suggested)?.trim();
    if (!name) return;
    const project = {
      name,
      savedAt: new Date().toISOString(),
      ratio: s.ratio,
      res: s.res,
      kind: s.kind,
      holdMs: s.holdMs,
      fadeMs: s.fadeMs,
      endHoldMs: s.endHoldMs,
      transition: s.transition,
      overlay,
      excluded: [...s.excluded],
    };
    if (is3D() && s.frame3d) {
      const { nx, ny, nw, nh, camera, ring, extent } = s.frame3d;
      project.dimension = "3d";
      project.frame3d = { nx, ny, nw, nh, camera, ring, extent };
    } else {
      const { cx, cy, width, height, rotation } = s.frame;
      const { xmin, ymin, xmax, ymax } = s.extent;
      project.dimension = "2d";
      project.frame = { cx, cy, width, height, rotation };
      project.extent = { xmin, ymin, xmax, ymax };
    }
    for (const [id, key] of DECOR_CHECKS) project[key] = $(id).checked;
    localStorage.setItem(PROJECTS_KEY, JSON.stringify([project, ...loadProjects().filter((p) => p.name !== name)]));
    renderProjects(name);
    setStatus("region-status", `已保存项目「${name}」`);
  }

  function readSavedFrame3d(p) {
    const f = p.frame3d;
    if (!f) return null;
    const cam = f.camera;
    if (![f.nx, f.ny, f.nw, f.nh].every(Number.isFinite) || f.nw <= 0 || f.nh <= 0) return null;
    if (!cam || ![cam.cx, cam.cy, cam.scale].every(Number.isFinite) || cam.scale <= 0) return null;
    if (!f.extent || ![f.extent.xmin, f.extent.ymin, f.extent.xmax, f.extent.ymax].every(Number.isFinite)) return null;
    if (!Array.isArray(f.ring) || f.ring.length < 4) return null;
    return {
      ...f,
      camera: { ...cam, heading: Number(cam.heading) || 0, tilt: Number(cam.tilt) || 0 },
    };
  }

  async function openProject() {
    const p = loadProjects().find((x) => x.name === $("project-select").value);
    if (!p || s.busy) return;
    stopPreview();
    s.abort?.abort();
    s.ratio = RATIOS[p.ratio] ? p.ratio : "9:16";
    setSegment("region-ratio", s.ratio);
    s.res = p.res === 720 ? 720 : 1080;
    setSegment("region-res", String(s.res));
    s.kind = p.kind === "compare" ? "compare" : "sequence";
    setSegment("region-kind", s.kind);
    setSlider("region-hold", "holdMs", p.holdMs ?? 1500);
    setSlider("region-fade", "fadeMs", p.fadeMs ?? 800);
    setSlider("region-endhold", "endHoldMs", p.endHoldMs ?? 1000);
    s.transition = p.transition ?? "crossfade";
    $("region-transition").value = s.transition;
    for (const [id, key] of DECOR_CHECKS) $(id).checked = Boolean(p[key]);
    writeOverlayToUI(p.overlay);
    s.pendingExcluded = new Set(p.excluded ?? []);
    const frame3d = readSavedFrame3d(p);
    if (frame3d) {
      if (!is3D() && set3D) await set3D(true);
      if (!is3D()) {
        setStatus("region-status", "打开三维项目需要切换到三维模式", "error");
        return;
      }
      useFrame3d(frame3d, { goTo: true });
      return;
    }
    const readFrame = () => {
      const f = p.frame;
      if (f && [f.cx, f.cy, f.width, f.height].every(Number.isFinite) && f.width > 0 && f.height > 0) {
        return { ...f, rotation: Number(f.rotation) || 0 };
      }
      // Projects saved before rotated frames existed only stored a north-up extent.
      if (p.extent && [p.extent.xmin, p.extent.ymin, p.extent.xmax, p.extent.ymax].every(Number.isFinite)) {
        return {
          cx: (p.extent.xmin + p.extent.xmax) / 2,
          cy: (p.extent.ymin + p.extent.ymax) / 2,
          width: p.extent.xmax - p.extent.xmin,
          height: p.extent.ymax - p.extent.ymin,
          rotation: 0,
        };
      }
      return null;
    };
    const frame = readFrame();
    if (!frame) return;
    if (is3D() && set3D) await set3D(false);
    if (is3D()) {
      setStatus("region-status", "打开三维项目需要切换到三维模式", "error");
      return;
    }
    useFrame(frame, { goTo: true });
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
      s.active = true;
      layer.visible = !is3D();
      if (is3D()) {
        drawFrame(null);
        paintFrame3d();
      } else {
        show3dRect(null);
        if (s.frame) drawFrame(s.frame);
      }
    },
    deactivate() {
      s.active = false;
      setDrawing(false);
      stopPreview();
      layer.visible = false;
      show3dRect(null);
    },
    /** Clears the selection when the map switches between 2D MapView and 3D SceneView. */
    onViewChange() {
      stopPreview();
      s.abort?.abort();
      s.abort = null;
      setFrame(null);
      setFrame3d(null);
      s.level = null;
      s.frames = [];
      s.excluded.clear();
      s.rendered.clear();
      s.renderKey = "";
      setDrawing(false);
      drawFrame(null);
      show3dRect(null);
      renderList();
      describeExtent();
      setStatus("region-status", "");
      layer.visible = s.active && !is3D();
      if (is3D() && s.active) paintFrame3d();
    },
    /** Re-anchors the 3D viewfinder to the ground under it after the camera stops moving. */
    onStationary() {
      if (!is3D() || !s.frame3d || !s.active || s.drawing || s.busy || s.player || edit || drag3d) return;
      const cur = capture3DCamera?.();
      const cam = s.frame3d.camera;
      if (!cur || !cam) return;
      const dh = Math.abs(((cur.heading - cam.heading + 540) % 360) - 180);
      const moved =
        Math.hypot(cur.cx - cam.cx, cur.cy - cam.cy) > Math.max(1, cur.scale * 0.0002) ||
        Math.abs(cur.scale - cam.scale) / Math.max(cur.scale, 1) > 0.002 ||
        dh > 0.2 ||
        Math.abs(cur.tilt - cam.tilt) > 0.2;
      if (!moved) return;
      const built = buildFrame3d(rect3dPixels(s.frame3d));
      if (!built) {
        s.abort?.abort();
        setFrame3d(null);
        show3dRect(null);
        s.frames = [];
        s.level = null;
        renderList();
        setStatus("region-info", "框选范围包含天空或超出地面，请调低倾斜角度后重新框选。", "error");
        return;
      }
      useFrame3d(built);
    },
    /** Frames a capture footprint the user clicked on the map (2D only). */
    frameFootprint(extent) {
      if (is3D() || s.busy || s.drawing) return;
      useFrame(fitToRatio(extent), { goTo: true });
    },
    get drawing() {
      return s.drawing;
    },
    /** Whether screen (x, y) is on the drawn frame, where clicks should not re-frame a footprint. */
    isOnFrame(x, y) {
      return is3D() ? Boolean(frameHit3d(x, y)) : Boolean(frameHit(x, y));
    },
    get busy() {
      return s.busy && !s.player;
    },
  };
}
