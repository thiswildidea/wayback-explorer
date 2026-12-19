// "影像下载" mode: draw a rectangle of any shape, pick a release and a zoom level, download a stitched GeoTIFF.

import { captureChanges } from "./analysis.js";
import { chooseLevel } from "./regionvideo.js";
import { pixelGrid, downloadGeoTiff } from "./tiledownload.js";

const MIN_DRAW_PX = 16;
const HANDLE_PX = 14;
const EARTH_RADIUS = 6378137;
const MIN_LEVEL = 1;
const MAX_LEVEL = 21;
// The default level is the deepest whose image stays under this many pixels.
const DEFAULT_MAX_PIXELS = 40e6;
// A bigger image does not fit comfortably in browser memory.
const MAX_PIXELS = 100e6;
// Height in pixels the release analysis is sized for; it only needs to tell releases apart.
const ANALYSIS_PIXELS = 1500;

const $ = (id) => document.getElementById(id);

/**
 * @param {Object} ctx
 * @param {import("@arcgis/core/views/MapView").default} ctx.view
 * @param {import("@arcgis/core/layers/GraphicsLayer").default} ctx.layer   shows the drawn rectangle
 * @param {Object} ctx.sdk  { Graphic, Extent, Polygon, Point }
 * @param {ReturnType<import("./analysis.js").createRegionAnalyzer>} ctx.analyzer
 * @param {() => import("./wayback.js").Release[]} ctx.getReleases  newest first
 * @param {(release: import("./wayback.js").Release) => void} ctx.showRelease
 */
export function createDownloadMode({ view, layer, sdk, analyzer, getReleases, showRelease }) {
  const { Graphic, Extent, Polygon, Point } = sdk;
  const s = {
    extent: null,
    drawing: false,
    analysisAbort: null,
    downloadAbort: null,
    changes: [], // ReleaseCaptures with a capture change, newest first
    deepest: null, // deepest level with tiles found by the analysis
  };

  function setStatus(id, text, kind = "") {
    const el = $(id);
    el.textContent = text;
    el.className = `status ${kind}`;
  }

  const point = (x, y) => new Point({ x, y, spatialReference: view.spatialReference });

  function pointInPolygon(points, x, y) {
    let inside = false;
    for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
      const a = points[i];
      const b = points[j];
      if (a.y > y !== b.y > y && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
    }
    return inside;
  }

  // ------------------------------------------------------------ drawing and adjusting the frame

  function drawExtent(extent) {
    layer.removeAll();
    if (!extent) return;
    const { xmin, ymin, xmax, ymax } = extent;
    const W = 2.2e7;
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
        symbol: { type: "simple-fill", color: [0, 0, 0, 0], outline: { color: [250, 204, 21, 1], width: 2, style: "dash" } },
      }),
    );
    for (const [x, y] of [[xmin, ymax], [xmax, ymax], [xmin, ymin], [xmax, ymin]]) {
      layer.add(
        new Graphic({
          geometry: point(x, y),
          symbol: { type: "simple-marker", style: "square", size: 10, color: [255, 255, 255, 1], outline: { color: [250, 204, 21, 1], width: 2 } },
        }),
      );
    }
  }

  function setDrawing(on) {
    s.drawing = on;
    view.container.style.cursor = on ? "crosshair" : "";
    $("dl-draw").classList.toggle("primary", on);
    $("dl-draw").textContent = on ? "在地图上拖动鼠标绘制…（点此取消）" : s.extent ? "▭ 重新框选" : "▭ 在地图上框选范围";
    $("dl-clear").hidden = !s.extent;
  }

  /** Drops the frame and the releases found for it. */
  function clearExtent() {
    s.analysisAbort?.abort();
    s.extent = null;
    s.changes = [];
    s.deepest = null;
    drawExtent(null);
    renderReleaseOptions();
    showRelease(selectedRelease());
    describeExtent();
    updateEstimate();
    setStatus("dl-analysis", "");
    setStatus("dl-status", "");
    setDrawing(false);
  }

  const extentOf = (a, b) =>
    new Extent({
      xmin: Math.min(a.x, b.x),
      ymin: Math.min(a.y, b.y),
      xmax: Math.max(a.x, b.x),
      ymax: Math.max(a.y, b.y),
      spatialReference: view.spatialReference,
    });

  /** What a drag starting at screen (x, y) would do: resize from a corner, move the frame, or nothing. */
  function frameHit(x, y) {
    if (!s.extent || s.drawing || s.downloadAbort || !layer.visible) return null;
    const { xmin, ymin, xmax, ymax } = s.extent;
    const corners = [
      [xmin, ymax, xmax, ymin, "nwse-resize"],
      [xmax, ymax, xmin, ymin, "nesw-resize"],
      [xmin, ymin, xmax, ymax, "nesw-resize"],
      [xmax, ymin, xmin, ymax, "nwse-resize"],
    ];
    for (const [cx, cy, ax, ay, cursor] of corners) {
      const p = view.toScreen(point(cx, cy));
      if (Math.hypot(p.x - x, p.y - y) <= HANDLE_PX) return { kind: "resize", anchor: { x: ax, y: ay }, cursor };
    }
    const outline = [
      [xmin, ymax],
      [xmax, ymax],
      [xmax, ymin],
      [xmin, ymin],
    ].map(([px, py]) => view.toScreen(point(px, py)));
    if (pointInPolygon(outline, x, y)) return { kind: "move", cursor: "move" };
    return null;
  }

  function editedExtent(edit, x, y) {
    const p = view.toMap({ x, y });
    if (!p) return null;
    if (edit.kind === "move") {
      const dx = p.x - edit.origin.x;
      const dy = p.y - edit.origin.y;
      const { xmin, ymin, xmax, ymax } = edit.start;
      return new Extent({ xmin: xmin + dx, ymin: ymin + dy, xmax: xmax + dx, ymax: ymax + dy, spatialReference: view.spatialReference });
    }
    const min = view.resolution * MIN_DRAW_PX;
    const { anchor } = edit;
    const corner = {
      x: p.x < anchor.x ? Math.min(p.x, anchor.x - min) : Math.max(p.x, anchor.x + min),
      y: p.y < anchor.y ? Math.min(p.y, anchor.y - min) : Math.max(p.y, anchor.y + min),
    };
    return extentOf(anchor, corner);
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
    if (!layer.visible) return;
    if (s.drawing) {
      event.stopPropagation();
      if (event.action === "start") return;
      const from = view.toMap(event.origin);
      const to = view.toMap({ x: event.x, y: event.y });
      if (!from || !to) return;
      const extent = extentOf(from, to);
      drawExtent(extent);
      if (event.action !== "end") return;
      if (Math.abs(event.x - event.origin.x) < MIN_DRAW_PX || Math.abs(event.y - event.origin.y) < MIN_DRAW_PX) {
        drawExtent(s.extent);
        setStatus("dl-info", "框选范围太小，请重新拖动。", "error");
        return;
      }
      useExtent(extent);
      return;
    }
    if (event.action === "start") {
      const at = pressedAt ?? event.origin;
      const hit = frameHit(at.x, at.y);
      const origin = hit ? view.toMap(at) : null;
      if (!origin) return;
      edit = { ...hit, start: s.extent.clone(), origin, current: s.extent };
    }
    if (!edit) return;
    event.stopPropagation();
    if (event.action === "end") {
      const done = edit;
      edit = null;
      const next = editedExtent(done, event.x, event.y);
      if (next) useExtent(next);
      else drawExtent(s.extent);
      return;
    }
    const next = editedExtent(edit, event.x, event.y);
    if (!next) return;
    edit.current = next;
    drawExtent(next);
  });

  view.on("pointer-move", (event) => {
    if (!layer.visible || s.drawing || edit) return;
    view.container.style.cursor = frameHit(event.x, event.y)?.cursor ?? "";
  });

  function useExtent(extent) {
    s.extent = extent;
    setDrawing(false);
    drawExtent(extent);
    describeExtent();
    chooseDefaultLevel();
    analyze();
  }

  function describeExtent() {
    if (!s.extent) {
      setStatus("dl-info", "平移到目标位置，点上方按钮后在地图上拖动框选，长宽比不限。");
      return;
    }
    const { xmin, ymin, xmax, ymax } = s.extent;
    const k = Math.cos(Math.atan(Math.sinh((ymin + ymax) / 2 / EARTH_RADIUS)));
    const km = (v) => ((v * k) / 1000).toFixed(v * k < 10000 ? 2 : 1);
    setStatus("dl-info", `范围约 ${km(xmax - xmin)} × ${km(ymax - ymin)} km`);
  }

  // ------------------------------------------------------------ release and level

  function selectedRelease() {
    const num = Number($("dl-release").value);
    return getReleases().find((r) => r.releaseNum === num) ?? getReleases()[0];
  }

  function selectedCaptureDate() {
    const num = Number($("dl-release").value);
    return s.changes.find((c) => c.release.releaseNum === num)?.captures[0]?.date ?? null;
  }

  function renderReleaseOptions() {
    const select = $("dl-release");
    const current = select.value;
    const latest = getReleases()[0];
    const options = [new Option(`最新发布版本（${latest?.date ?? "--"}）`, String(latest?.releaseNum ?? ""))];
    if (s.changes.length) {
      const group = document.createElement("optgroup");
      group.label = "框内真正更新过的影像";
      for (const { release, captures } of s.changes) {
        group.append(new Option(`拍摄 ${captures[0].date ?? "未知"} · 发布 ${release.date}`, String(release.releaseNum)));
      }
      options.push(group);
    }
    select.replaceChildren(...options);
    if ([...select.options].some((o) => o.value === current)) select.value = current;
  }

  async function analyze() {
    s.analysisAbort?.abort();
    const abort = (s.analysisAbort = new AbortController());
    s.changes = [];
    renderReleaseOptions();
    const generalize = ((s.extent.ymax - s.extent.ymin) / ANALYSIS_PIXELS) * 2;
    setStatus("dl-analysis", "正在分析框内更新过的影像…", "busy");
    try {
      const { results, level } = await analyzer.analyzeArea(
        getReleases(),
        s.extent,
        chooseLevel(s.extent, ANALYSIS_PIXELS),
        generalize,
        {
          signal: abort.signal,
          onProgress: (phase, done, total) =>
            setStatus(
              "dl-analysis",
              phase === "tiles" ? `正在扫描框内的瓦片变化（第 ${done} 次请求）` : `正在查询拍摄日期 ${done} / ${total}`,
              "busy",
            ),
        },
      );
      if (abort !== s.analysisAbort) return;
      s.changes = captureChanges(results).reverse();
      s.deepest = level;
      renderReleaseOptions();
      setStatus("dl-analysis", s.changes.length ? `框内有 ${s.changes.length} 次不同的拍摄，可在上面选择` : "框内没有找到拍摄记录，可直接下载最新版本");
    } catch (err) {
      if (!abort.signal.aborted) setStatus("dl-analysis", `分析失败：${err.message}（仍可下载最新版本）`, "error");
    }
  }

  function chooseDefaultLevel() {
    let level = MIN_LEVEL;
    for (let z = 19; z >= MIN_LEVEL; z--) {
      const g = pixelGrid(s.extent, z);
      if (g.width * g.height <= DEFAULT_MAX_PIXELS) {
        level = z;
        break;
      }
    }
    setLevel(level);
  }

  function setLevel(level) {
    $("dl-level").value = level;
    updateEstimate();
  }

  function updateEstimate() {
    const level = Number($("dl-level").value);
    $("dl-level-label").textContent = level;
    if (!s.extent) {
      setStatus("dl-estimate", "框选范围后显示影像尺寸和文件大小");
      $("dl-start").disabled = true;
      return;
    }
    const g = pixelGrid(s.extent, level);
    const { ymin, ymax } = s.extent;
    const groundSize = g.pixelSize * Math.cos(Math.atan(Math.sinh((ymin + ymax) / 2 / EARTH_RADIUS)));
    const pixels = g.width * g.height;
    const mb = (pixels * 3) / 1048576;
    const text =
      `约 ${groundSize < 10 ? groundSize.toFixed(2) : groundSize.toFixed(0)} 米/像素 · ${g.width} × ${g.height} 像素 · ` +
      `${g.tiles} 张切片 · 约 ${mb < 10 ? mb.toFixed(1) : mb.toFixed(0)} MB`;
    const beyond = s.deepest !== null && level > s.deepest ? `；此处影像最高约 ${s.deepest} 级，更高级别只是放大` : "";
    if (pixels > MAX_PIXELS) {
      setStatus("dl-estimate", `${text}。超过 1 亿像素上限，请缩小范围或降低级别`, "error");
      $("dl-start").disabled = !s.downloadAbort;
      return;
    }
    setStatus("dl-estimate", text + (pixels > DEFAULT_MAX_PIXELS ? "。文件较大，下载需要一些时间" : "") + beyond);
    $("dl-start").disabled = false;
  }

  // ------------------------------------------------------------ download

  function setDownloading(on) {
    $("dl-start").textContent = on ? "■ 取消下载" : "⤓ 下载 GeoTIFF";
    $("dl-start").classList.toggle("primary", !on);
    for (const id of ["dl-draw", "dl-clear", "dl-release", "dl-level"]) $(id).disabled = on;
    for (const btn of document.querySelectorAll(".mode-btn")) btn.disabled = on;
  }

  async function startDownload() {
    if (s.downloadAbort) {
      s.downloadAbort.abort();
      return;
    }
    if (!s.extent) return;
    const release = selectedRelease();
    const level = Number($("dl-level").value);
    const abort = (s.downloadAbort = new AbortController());
    setDownloading(true);
    try {
      const { blob, grid, missing } = await downloadGeoTiff(release, s.extent, level, {
        signal: abort.signal,
        onProgress: (done, total) => setStatus("dl-status", `正在下载切片 ${done} / ${total}`, "busy"),
      });
      const date = selectedCaptureDate() ?? release.date;
      const a = Object.assign(document.createElement("a"), {
        href: URL.createObjectURL(blob),
        download: `wayback_${date}_z${level}_${grid.width}x${grid.height}.tif`,
      });
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
      setStatus(
        "dl-status",
        `已下载 ${grid.width} × ${grid.height} 像素 GeoTIFF（${(blob.size / 1048576).toFixed(1)} MB，EPSG:3857）` +
          (missing ? `；${missing} 张切片无影像，已留黑` : ""),
      );
    } catch (err) {
      setStatus("dl-status", abort.signal.aborted ? "已取消下载" : `下载失败：${err.message}`, abort.signal.aborted ? "" : "error");
    } finally {
      s.downloadAbort = null;
      setDownloading(false);
      updateEstimate();
    }
  }

  // ------------------------------------------------------------ wiring

  $("dl-draw").addEventListener("click", () => setDrawing(!s.drawing));
  $("dl-clear").addEventListener("click", clearExtent);
  $("dl-level").min = MIN_LEVEL;
  $("dl-level").max = MAX_LEVEL;
  $("dl-level").addEventListener("input", updateEstimate);
  $("dl-release").addEventListener("change", () => showRelease(selectedRelease()));
  $("dl-start").addEventListener("click", startDownload);

  describeExtent();
  updateEstimate();

  return {
    activate() {
      layer.visible = true;
      renderReleaseOptions();
      showRelease(selectedRelease());
    },
    deactivate() {
      setDrawing(false);
      layer.visible = false;
    },
    get busy() {
      return Boolean(s.downloadAbort);
    },
  };
}
