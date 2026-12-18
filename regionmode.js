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
 */
export function createRegionMode({ view, layer, sdk, analyzer, getReleases, showRelease }) {
  const { Graphic, Extent, Polygon, Point } = sdk;
  const s = {
    ratio: "9:16",
    res: 1080,
    kind: "sequence",
    holdMs: 1500,
    fadeMs: 800,
    endHoldMs: 1000,
    transition: "crossfade",
    extent: null,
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
    const { xmin, ymin, xmax, ymax } = s.extent;
    const lat = Math.atan(Math.sinh((ymin + ymax) / 2 / EARTH_RADIUS));
    const opts = {
      kind: s.kind,
      holdMs: s.holdMs,
      fadeMs: s.fadeMs,
      endHoldMs: s.endHoldMs,
      transition: s.transition,
      metersPerPixel: ((xmax - xmin) * Math.cos(lat)) / w,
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

  // ------------------------------------------------------------ drawing

  /** Frame for a drag, keeping the output ratio. Built in map space so it stays north-up when the view is rotated. */
  function dragExtent(origin, x, y) {
    const [rw, rh] = RATIOS[s.ratio];
    const a = view.toMap(origin);
    const p = view.toMap({ x, y });
    const dx = p.x - a.x;
    const dy = p.y - a.y;
    const h = Math.max(Math.abs(dy), (Math.abs(dx) * rh) / rw);
    const w = (h * rw) / rh;
    const x1 = dx < 0 ? a.x - w : a.x + w;
    const y1 = dy < 0 ? a.y - h : a.y + h;
    return new Extent({
      xmin: Math.min(a.x, x1),
      ymin: Math.min(a.y, y1),
      xmax: Math.max(a.x, x1),
      ymax: Math.max(a.y, y1),
      spatialReference: view.spatialReference,
    });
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

  function drawExtent(extent) {
    layer.removeAll();
    if (!extent) return;
    const { xmin, ymin, xmax, ymax } = extent;
    const W = 2.2e7;
    // Darken everything outside the frame: a world-sized ring with the frame as a hole.
    layer.add(
      new Graphic({
        geometry: new Polygon({
          rings: [
            [[-W, W], [W, W], [W, -W], [-W, -W], [-W, W]],
            [[xmin, ymax], [xmin, ymin], [xmax, ymin], [xmax, ymax], [xmin, ymax]],
          ],
          spatialReference: view.spatialReference,
        }),
        symbol: { type: "simple-fill", color: [0, 0, 0, 0.45], outline: { width: 0 } },
      }),
    );
    layer.add(
      new Graphic({
        geometry: Polygon.fromExtent(extent),
        symbol: {
          type: "simple-fill",
          color: [0, 0, 0, 0],
          outline: { color: [45, 212, 191, 1], width: 2, style: "dash" },
        },
      }),
    );
    for (const [x, y] of [[xmin, ymax], [xmax, ymax], [xmin, ymin], [xmax, ymin]]) {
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
    if (!s.extent || s.drawing || s.busy || !layer.visible) return null;
    const { xmin, ymin, xmax, ymax } = s.extent;
    const corners = [
      [xmin, ymax, xmax, ymin, "nwse-resize"],
      [xmax, ymax, xmin, ymin, "nesw-resize"],
      [xmin, ymin, xmax, ymax, "nesw-resize"],
      [xmax, ymin, xmin, ymax, "nwse-resize"],
    ];
    for (const [cx, cy, ax, ay, cursor] of corners) {
      const p = toScreen(cx, cy);
      if (Math.hypot(p.x - x, p.y - y) <= HANDLE_PX) return { kind: "resize", anchor: { x: ax, y: ay }, cursor };
    }
    const outline = [
      [xmin, ymax],
      [xmax, ymax],
      [xmax, ymin],
      [xmin, ymin],
    ].map(([px, py]) => toScreen(px, py));
    if (pointInPolygon(outline, x, y)) return { kind: "move", cursor: "move" };
    return null;
  }

  /** The frame while `edit` is dragged to screen (x, y); resizing keeps the output ratio. */
  function editedExtent(edit, x, y) {
    const p = view.toMap({ x, y });
    const start = edit.start;
    if (edit.kind === "move") {
      const dx = p.x - edit.origin.x;
      const dy = p.y - edit.origin.y;
      return new Extent({
        xmin: start.xmin + dx,
        ymin: start.ymin + dy,
        xmax: start.xmax + dx,
        ymax: start.ymax + dy,
        spatialReference: view.spatialReference,
      });
    }
    const [rw, rh] = RATIOS[s.ratio];
    const { anchor } = edit;
    const h = Math.max(Math.abs(p.y - anchor.y), (Math.abs(p.x - anchor.x) * rh) / rw, view.resolution * MIN_DRAW_PX);
    const w = (h * rw) / rh;
    const x1 = p.x < anchor.x ? anchor.x - w : anchor.x + w;
    const y1 = p.y < anchor.y ? anchor.y - h : anchor.y + h;
    return new Extent({
      xmin: Math.min(anchor.x, x1),
      ymin: Math.min(anchor.y, y1),
      xmax: Math.max(anchor.x, x1),
      ymax: Math.max(anchor.y, y1),
      spatialReference: view.spatialReference,
    });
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
    if (event.action === "start") {
      const at = pressedAt ?? event.origin;
      const hit = frameHit(at.x, at.y);
      if (!hit) return;
      edit = { ...hit, start: s.extent.clone(), origin: view.toMap(at), current: s.extent };
    }
    if (!edit) return;
    event.stopPropagation();
    edit.current = editedExtent(edit, event.x, event.y);
    drawExtent(edit.current);
    if (event.action !== "end") return;
    const done = edit;
    edit = null;
    useExtent(done.current);
  });

  view.on("pointer-move", (event) => {
    if (s.drawing || edit) return;
    view.container.style.cursor = frameHit(event.x, event.y)?.cursor ?? "";
  });

  function setDrawing(on) {
    s.drawing = on;
    view.container.style.cursor = on ? "crosshair" : "";
    $("region-draw").classList.toggle("primary", on);
    $("region-draw").textContent = on ? "在地图上拖动鼠标绘制…（点此取消）" : s.extent ? "▭ 重新框选" : "▭ 在地图上框选区域";
    $("region-clear").hidden = !s.extent;
  }

  /** Drops the frame and everything found for it. */
  function clearExtent() {
    s.abort?.abort();
    stopPreview();
    s.extent = null;
    s.level = null;
    s.frames = [];
    s.excluded.clear();
    drawExtent(null);
    renderList();
    describeExtent();
    setStatus("region-status", "");
    setDrawing(false);
  }

  function describeExtent() {
    if (!s.extent) {
      setStatus("region-info", `平移到目标位置，点上方按钮后在地图上拖动框选；会自动分析框内真正换过瓦片的影像。`);
      return;
    }
    const { xmin, ymin, xmax, ymax } = s.extent;
    const lat = Math.atan(Math.sinh((ymin + ymax) / 2 / EARTH_RADIUS));
    const km = (v) => ((v * Math.cos(lat)) / 1000).toFixed(v * Math.cos(lat) < 10000 ? 2 : 1);
    const [w, h] = outputSize();
    setStatus("region-info", `范围约 ${km(xmax - xmin)} × ${km(ymax - ymin)} km · 输出 ${w}×${h} · 瓦片 ${chooseLevel(s.extent, h)} 级`);
  }

  view.on("drag", (event) => {
    if (event.button === 2) return;
    if (!s.drawing) return;
    event.stopPropagation();
    if (event.action === "start") return;
    const extent = dragExtent(event.origin, event.x, event.y);
    drawExtent(extent);
    if (event.action !== "end") return;

    if (Math.abs(event.x - event.origin.x) < MIN_DRAW_PX || Math.abs(event.y - event.origin.y) < MIN_DRAW_PX) {
      drawExtent(s.extent);
      setStatus("region-info", "框选范围太小，请重新拖动。", "error");
      return;
    }
    useExtent(extent);
  });

  function useExtent(extent, { goTo = false } = {}) {
    s.extent = extent;
    setDrawing(false);
    drawExtent(extent);
    describeExtent();
    analyze();
    if (goTo) view.goTo(extent.expand(1.25)).catch(() => {});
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
    setStatus("region-status", "正在扫描框内的瓦片变化…", "busy");
    try {
      const { results, level } = await analyzer.analyzeArea(getReleases(), s.extent, chooseLevel(s.extent, h), generalize, {
        signal: abort.signal,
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
          textContent: s.extent ? "暂无结果" : "还没有框选区域",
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
    const { xmin, ymin, xmax, ymax } = s.extent;
    const key = [xmin, ymin, xmax, ymax, w, h, s.level].map((v) => Math.round(v)).join("|");
    if (key !== s.renderKey) {
      s.rendered.clear();
      s.renderKey = key;
    }
    const todo = frames.filter((f) => !s.rendered.has(f.release.releaseNum));
    let done = frames.length - todo.length;
    let next = 0;
    const worker = async () => {
      while (next < todo.length) {
        const { release } = todo[next++];
        const blob = await renderFrame(release, s.extent, s.level, w, h, signal);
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

  async function preview() {
    if (s.player) return stopPreview();
    if (s.busy || !canRender()) return;
    setBusy(true);
    try {
      const frames = await ensureRendered(selectedFrames());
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
      setStatus("region-status", `预览失败：${err.message}`, "error");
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
      const frames = await ensureRendered(selectedFrames());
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
      setStatus("region-status", `导出失败：${err.message}`, "error");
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
    if (!s.extent) {
      setStatus("region-status", "请先框选区域再保存项目", "error");
      return;
    }
    const overlay = readOverlayFromUI();
    const suggested = $("project-select").value || overlay.main.text.trim() || `区域 ${new Date().toISOString().slice(0, 10)}`;
    const name = window.prompt("项目名称（同名会覆盖）", suggested)?.trim();
    if (!name) return;
    const { xmin, ymin, xmax, ymax } = s.extent;
    const project = {
      name,
      savedAt: new Date().toISOString(),
      extent: { xmin, ymin, xmax, ymax },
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
    useExtent(new Extent({ ...p.extent, spatialReference: view.spatialReference }), { goTo: true });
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
      useExtent(fitToRatio(extent), { goTo: true });
    },
    get drawing() {
      return s.drawing;
    },
    /** Whether screen (x, y) is on the drawn frame, where clicks should not re-frame a footprint. */
    isOnFrame(x, y) {
      return Boolean(frameHit(x, y));
    },
    get busy() {
      return s.busy && !s.player;
    },
  };
}
