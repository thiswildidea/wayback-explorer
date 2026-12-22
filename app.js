import { loadReleases, getLocalChangeReleases, queryMetadata, queryFootprints, tileSourceRelease } from "./wayback.js";
import { createRegionAnalyzer, distinctCaptures } from "./analysis.js";
import { createRegionMode } from "./regionmode.js";
import { createDownloadMode } from "./downloadmode.js";
import { createYearlyUpdates } from "./yearlyupdates.js";
import { captureOrbit } from "./orbitvideo.js";

const loadModules = (names) => new Promise((resolve) => window.require(names, (...mods) => resolve(mods)));

const [
  EsriMap,
  MapView,
  SceneView,
  WebTileLayer,
  TileLayer,
  FeatureLayer,
  GraphicsLayer,
  Graphic,
  Polygon,
  Point,
  Extent,
  clipOperator,
  areaOperator,
  labelPointOperator,
  unionOperator,
  intersectionOperator,
  differenceOperator,
  Swipe,
  Search,
  LocatorSearchSource,
  reactiveUtils,
  BaseElevationLayer,
  ElevationLayer,
] = await loadModules([
  "esri/Map",
  "esri/views/MapView",
  "esri/views/SceneView",
  "esri/layers/WebTileLayer",
  "esri/layers/TileLayer",
  "esri/layers/FeatureLayer",
  "esri/layers/GraphicsLayer",
  "esri/Graphic",
  "esri/geometry/Polygon",
  "esri/geometry/Point",
  "esri/geometry/Extent",
  "esri/geometry/operators/clipOperator",
  "esri/geometry/operators/areaOperator",
  "esri/geometry/operators/labelPointOperator",
  "esri/geometry/operators/unionOperator",
  "esri/geometry/operators/intersectionOperator",
  "esri/geometry/operators/differenceOperator",
  "esri/widgets/Swipe",
  "esri/widgets/Search",
  "esri/widgets/Search/LocatorSearchSource",
  "esri/core/reactiveUtils",
  "esri/layers/BaseElevationLayer",
  "esri/layers/ElevationLayer",
]);

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const debounce = (fn, ms) => {
  let t = 0;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
};
const cmpDesc = (a, b) => b.date.localeCompare(a.date) || b.releaseNum - a.releaseNum;

const ATTRIBUTION = "Esri, Maxar, Earthstar Geographics, and the GIS User Community";
const MODES = ["explore", "swipe", "animate", "region", "download"];
// Modes that draw their own frame on the latest release, with footprints and no centre-tile filter.
const FRAME_MODES = ["region", "download"];
const MAX_EXAGGERATION = 10;

// Footprints are coloured by how long ago the imagery was captured.
// Older imagery gets a stronger fill and is drawn on top, so it stays visible where footprints share edges.
const AGE_CLASSES = [
  { value: "y1", label: "1 年内", color: [45, 212, 191], fill: 0.03, rank: 1, maxYears: 1 },
  { value: "y2", label: "1-2 年", color: [163, 230, 53], fill: 0.05, rank: 2, maxYears: 2 },
  { value: "y3", label: "2-3 年", color: [250, 204, 21], fill: 0.14, rank: 3, maxYears: 3 },
  { value: "y5", label: "3-5 年", color: [251, 146, 60], fill: 0.2, rank: 4, maxYears: 5 },
  { value: "old", label: "5 年以上", color: [239, 68, 68], fill: 0.26, rank: 5, maxYears: Infinity },
];
const UNKNOWN_AGE = { value: "unknown", label: "未知", color: [160, 160, 160], fill: 0.1, rank: 0 };
const LEGEND_MAX_ROWS = 10;

function ageClass(date) {
  if (!date) return UNKNOWN_AGE;
  const years = (Date.now() - Date.parse(date)) / (365.25 * 24 * 3600 * 1000);
  return AGE_CLASSES.find((c) => years <= c.maxYears);
}

const state = {
  releases: [], // newest first
  localReleases: null, // newest first; null until the first analysis finishes
  localOnly: true,
  mode: "explore",
  exploreView: "releases", // or "captures"
  captureResults: null, // per-release captures in the view, for the capture-date list
  active: null,
  swipe: { leading: null, trailing: null, direction: "horizontal", widget: null },
  anim: {
    frames: [], // oldest first
    excluded: new Set(),
    index: 0,
    playing: false,
    timer: 0,
    frameMs: 1000,
    loop: true,
    exporting: false,
    token: 0,
  },
};

// ---------------------------------------------------------------- map

const initial = readHash();

const referenceLayer = new TileLayer({
  url: "https://services.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer",
});

const fillSymbol = (ageClass) => ({
  type: "simple-fill",
  color: [...ageClass.color, ageClass.fill],
  outline: { color: [...ageClass.color, 0.95], width: ageClass.rank >= 3 ? 2 : 1.5 },
});

function createFootprintLayer() {
  return new FeatureLayer({
    title: "拍摄范围",
    // 3D hit tests only return the requested fields; click-to-frame needs idx.
    outFields: ["*"],
    source: [],
    objectIdField: "oid",
    geometryType: "polygon",
    spatialReference: { wkid: 3857 },
    fields: [
      { name: "oid", type: "oid" },
      // applyEdits renumbers object ids, so footprints are looked up by their own index
      { name: "idx", type: "integer" },
      { name: "date", type: "string" },
      { name: "age", type: "string" },
      { name: "rank", type: "integer" },
    ],
    orderBy: [{ field: "rank", order: "descending" }],
    renderer: {
      type: "unique-value",
      field: "age",
      uniqueValueInfos: [...AGE_CLASSES, UNKNOWN_AGE].map((c) => ({ value: c.value, label: c.label, symbol: fillSymbol(c) })),
    },
    popupEnabled: false,
  });
}

// Dates are labelled from separate points kept inside the view, so they are never cut by the map edge.
function createFootprintLabelLayer() {
  return new FeatureLayer({
    title: "拍摄日期",
    source: [],
    objectIdField: "oid",
    geometryType: "point",
    spatialReference: { wkid: 3857 },
    fields: [
      { name: "oid", type: "oid" },
      { name: "date", type: "string" },
    ],
    renderer: { type: "simple", symbol: { type: "simple-marker", size: 0, outline: null } },
    labelingInfo: [
      {
        labelExpressionInfo: { expression: "$feature.date" },
        labelPlacement: "center-center",
        symbol: {
          type: "text",
          color: "white",
          haloColor: [0, 0, 0, 0.85],
          haloSize: 1.5,
          font: { size: 11, weight: "bold" },
        },
      },
    ],
    popupEnabled: false,
  });
}

const createFootprintSlot = () => ({
  layer: createFootprintLayer(),
  labels: createFootprintLabelLayer(),
  token: 0,
  edits: Promise.resolve(),
  result: null,
  polygons: [], // idx -> unclipped footprint, for framing a footprint by clicking it
});

// Slot "a" follows the displayed release (the leading side in swipe mode), slot "b" the trailing swipe side.
const footprints = {
  enabled: initial.footprints,
  a: createFootprintSlot(),
  b: createFootprintSlot(),
};

const regionLayer = new GraphicsLayer({ visible: false });
const downloadLayer = new GraphicsLayer({ visible: false });
const yearlyLayer = new GraphicsLayer({ visible: false });

// Bottom to top, above the imagery.
const overlayLayers = new Set([
  yearlyLayer,
  footprints.a.layer,
  footprints.b.layer,
  footprints.a.labels,
  footprints.b.labels,
  referenceLayer,
  regionLayer,
  downloadLayer,
]);
const TERRAIN_URL = "https://elevation3d.arcgis.com/arcgis/rest/services/WorldElevation3D/Terrain3D/ImageServer";

/** The world terrain with every height multiplied by `exaggeration`. */
const ExaggeratedTerrain = BaseElevationLayer.createSubclass({
  properties: { exaggeration: 1 },
  load() {
    this._elevation = new ElevationLayer({ url: TERRAIN_URL });
    this.addResolvingPromise(
      this._elevation.load().then(() => {
        this.tileInfo = this._elevation.tileInfo;
        this.spatialReference = this._elevation.spatialReference;
        this.fullExtent = this._elevation.fullExtent;
      }),
    );
    return this;
  },
  fetchTile(level, row, col, options) {
    return this._elevation.fetchTile(level, row, col, options).then((data) => {
      const k = this.exaggeration;
      if (k === 1) return data;
      const { values, noDataValue } = data;
      for (let i = 0; i < values.length; i++) if (values[i] !== noDataValue) values[i] *= k;
      return data;
    });
  },
});

const terrain = { exaggeration: initial.exaggeration };
const terrainLayers = (k) => (k > 0 ? [new ExaggeratedTerrain({ exaggeration: k })] : []);

// The 2D map and the 3D scene share one map; only the active one has a container. The terrain only affects 3D.
const map = new EsriMap({ layers: [...overlayLayers], ground: { layers: terrainLayers(terrain.exaggeration) } });
const mapView = new MapView({
  container: "viewDiv",
  map,
  spatialReference: { wkid: 3857 },
  center: initial.center ?? [115.955, 39.03],
  zoom: initial.zoom ?? 14,
  rotation: initial.rotation,
  constraints: { minZoom: 2, maxZoom: 22, rotationEnabled: true },
  background: { color: "#0e1319" },
  popup: { dockEnabled: false },
  popupEnabled: false,
  // The compass appears once the map is rotated; clicking it turns the map back to north.
  ui: { components: ["zoom", "compass", "attribution"] },
});
const sceneView = new SceneView({
  container: null,
  map,
  viewingMode: "global",
  spatialReference: { wkid: 3857 },
  popup: { dockEnabled: false },
  popupEnabled: false,
  ui: { components: ["zoom", "navigation-toggle", "compass", "attribution"] },
  environment: { atmosphereEnabled: true, starsEnabled: false },
});
const views = { "2d": mapView, "3d": sceneView };
// Set while a capture moves the camera itself, so the usual after-move refresh stays out of its way.
let settledPaused = false;
// Tilt applied when entering 3D, so the terrain is visible straight away.
const ENTER_3D_TILT = 55;
let activeView = mapView;

/**
 * Stands in for whichever view is active, so the modes and modules work unchanged in 2D and 3D.
 * `on` listens on both views (only the active one receives input); a scene has no `resolution`, so it
 * is derived from the visible extent.
 */
const view = new Proxy(
  {},
  {
    get(_, prop) {
      if (prop === "on") {
        return (...args) => {
          const handles = Object.values(views).map((v) => v.on(...args));
          return { remove: () => handles.forEach((h) => h.remove()) };
        };
      }
      if (prop === "resolution" && activeView === sceneView) {
        return sceneView.extent && sceneView.width ? sceneView.extent.width / sceneView.width : 1;
      }
      const value = activeView[prop];
      return typeof value === "function" ? value.bind(activeView) : value;
    },
    set(_, prop, value) {
      activeView[prop] = value;
      return true;
    },
  },
);

// geocode-api.arcgis.com (the widget's default) needs an API key; the classic endpoint allows anonymous search.
const search = new Search({
  view: mapView,
  includeDefaultSources: false,
  popupEnabled: false,
  resultGraphicEnabled: false,
  // Two Chinese characters are already a meaningful place name.
  minSuggestCharacters: 1,
  sources: [
    new LocatorSearchSource({
      url: "https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer",
      name: "地名",
      placeholder: "搜索地名，例如 雄安新区",
      singleLineFieldName: "SingleLine",
      outFields: ["Match_addr"],
    }),
  ],
});
mapView.ui.add(search, { position: "top-right", index: 0 });

const layerCache = new Map();

// Swipe needs two distinct layer instances, and animation fades opacity, so each use gets its own slot.
function tileLayer(release, slot = "main") {
  const key = `${slot}:${release.releaseNum}`;
  let layer = layerCache.get(key);
  if (!layer) {
    layer = new WebTileLayer({ urlTemplate: release.url, title: release.date, copyright: ATTRIBUTION });
    layerCache.set(key, layer);
  }
  return layer;
}

/** Puts exactly `layers` (bottom to top) under the overlay layers, keeping layer views that are reused. */
function setImagery(layers) {
  for (const layer of map.layers.toArray()) {
    if (!overlayLayers.has(layer) && !layers.includes(layer)) map.layers.remove(layer);
  }
  layers.forEach((layer, i) => {
    if (map.layers.includes(layer)) map.layers.reorder(layer, i);
    else map.layers.add(layer, i);
  });
}

async function waitForLayer(layer) {
  const layerView = await view.whenLayerView(layer);
  await sleep(50);
  await reactiveUtils.whenOnce(() => !layerView.updating);
}

function visibleReleases() {
  return state.localOnly && state.localReleases ? state.localReleases : state.releases;
}

// ---------------------------------------------------------------- explore mode

let exploreToken = 0;

async function showExplore() {
  const layer = tileLayer(state.active);
  const previous = map.layers.filter((l) => !overlayLayers.has(l) && l !== layer).toArray();
  // Keep the previous imagery underneath until the new release has drawn, so switching does not flash.
  setImagery([...previous, layer]);
  showActiveLabel();
  updateExploreButtons();
  refreshFootprints();
  writeHash();

  const token = ++exploreToken;
  await waitForLayer(layer).catch(() => {});
  if (token === exploreToken && state.mode === "explore") setImagery([layer]);
}

function setActive(release) {
  endPreview();
  state.active = release;
  updateListMarks();
  renderTimeline();
  if (state.exploreView === "captures") renderCaptureList();
  showExplore();
}

/** The changed release whose imagery the active release actually shows at this spot. */
function sourceRelease() {
  return state.localReleases?.find((r) => cmpDesc(state.active, r) <= 0) ?? null;
}

function showActiveLabel() {
  if (!state.active) return;
  const source = sourceRelease();
  const latest = state.active === state.releases[0];
  const same = source && source !== state.active ? `影像同 ${source.date}` : "";
  setBadge([state.active.date + (latest ? " 最新" : ""), same].filter(Boolean).join(" · "));
  $("explore-current").textContent = state.active.date + (latest ? " 最新" : "");
  const note = $("explore-source");
  note.textContent = same ? `此处沿用 ${source.date} 版本的影像` : "";
  note.hidden = !same;
}

function updateListMarks() {
  const source = sourceRelease();
  // When the active release is filtered out of the list, highlight the release it shows instead.
  const shown = visibleReleases().includes(state.active) ? state.active : source ?? state.active;
  for (const el of $("release-list").querySelectorAll(".item")) {
    const num = Number(el.dataset.num);
    el.classList.toggle("active", num === shown.releaseNum);
    el.classList.toggle("source", Boolean(source) && source !== shown && num === source.releaseNum);
  }
  $("release-list").querySelector(".item.active")?.scrollIntoView({ block: "nearest" });
}

// ---------------------------------------------------------------- hover preview

let previewTimer = 0;
let previewLayer = null;

function previewRelease(release) {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(() => {
    if (state.mode !== "explore" || release === state.active) return endPreview();
    const layer = tileLayer(release, "preview");
    if (previewLayer && previewLayer !== layer) map.layers.remove(previewLayer);
    previewLayer = layer;
    if (!map.layers.includes(layer)) map.layers.add(layer, map.layers.indexOf(footprints.a.layer));
    setBadge(`预览 ${release.date}`);
  }, 120);
}

function endPreview() {
  clearTimeout(previewTimer);
  if (previewLayer) map.layers.remove(previewLayer);
  previewLayer = null;
  if (state.mode === "explore" && state.active) showActiveLabel();
}

/** Adds hover preview and click selection to a list item. */
function bindReleaseItem(el, release) {
  el.addEventListener("mouseenter", () => previewRelease(release));
  el.addEventListener("click", () => setActive(release));
}

// ---------------------------------------------------------------- release timeline

const SVG_NS = "http://www.w3.org/2000/svg";
const timeline = { xOf: null };

function svgEl(name, attrs) {
  const el = document.createElementNS(SVG_NS, name);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

function renderTimeline() {
  const container = $("timeline");
  const width = container.clientWidth;
  if (!width || !state.releases.length) return;

  const first = Date.parse(state.releases.at(-1).date);
  const last = Date.parse(state.releases[0].date);
  const pad = 6;
  const xAt = (t) => pad + ((width - pad * 2) * (t - first)) / (last - first);
  timeline.xOf = (r) => xAt(Date.parse(r.date));

  const local = new Set((state.localReleases ?? []).map((r) => r.releaseNum));
  const svg = svgEl("svg", { viewBox: `0 0 ${width} 46` });
  for (const r of state.releases) {
    const x = timeline.xOf(r);
    const on = local.has(r.releaseNum);
    svg.append(svgEl("line", { class: on ? "tick local" : "tick", x1: x, x2: x, y1: on ? 8 : 14, y2: 30 }));
  }
  for (let year = new Date(first).getUTCFullYear() + 1; year <= new Date(last).getUTCFullYear(); year += 2) {
    const text = svgEl("text", { x: xAt(Date.UTC(year, 0, 1)), y: 43, "text-anchor": "middle" });
    text.textContent = year;
    svg.append(text);
  }
  const x = timeline.xOf(state.active);
  svg.append(svgEl("line", { class: "now", x1: x, x2: x, y1: 4, y2: 32 }));
  svg.append(svgEl("path", { class: "now", d: `M${x - 5} 0 L${x + 5} 0 L${x} 6 Z` }));

  const tip = Object.assign(document.createElement("div"), { className: "tl-tip", hidden: true });
  container.replaceChildren(svg, tip);
}

function timelineRelease(event) {
  const container = $("timeline");
  if (!timeline.xOf) return null;
  const x = event.clientX - container.getBoundingClientRect().left;
  let best = null;
  for (const r of visibleReleases()) {
    const d = Math.abs(timeline.xOf(r) - x);
    if (!best || d < best.d) best = { r, d };
  }
  return best?.r ?? null;
}

$("timeline").addEventListener("mousemove", (event) => {
  const release = timelineRelease(event);
  const tip = $("timeline").querySelector(".tl-tip");
  if (!release || !tip) return;
  const local = state.localReleases?.includes(release);
  tip.hidden = false;
  tip.style.left = `${timeline.xOf(release)}px`;
  tip.textContent = release.date + (local ? " · 此处有变化" : "");
  previewRelease(release);
});
$("timeline").addEventListener("mouseleave", () => {
  const tip = $("timeline").querySelector(".tl-tip");
  if (tip) tip.hidden = true;
  endPreview();
});
$("timeline").addEventListener("click", (event) => {
  const release = timelineRelease(event);
  if (release) setActive(release);
});

// ---------------------------------------------------------------- capture-date list

const analyzer = createRegionAnalyzer({ Polygon, clipOperator, intersectionOperator, areaOperator, unionOperator });
let captureAbort = null;

function listMessage(container, text, kind = "") {
  container.replaceChildren(Object.assign(document.createElement("div"), { className: `empty ${kind}`, textContent: text }));
  return container.firstChild;
}

async function refreshCaptureList() {
  if (state.mode !== "explore" || state.exploreView !== "captures" || !view.extent) return;
  captureAbort?.abort();
  const abort = (captureAbort = new AbortController());
  const message = listMessage($("capture-list"), "正在扫描视野内的瓦片变化…", "busy");
  try {
    const { results } = await analyzer.analyzeArea(state.releases, view.extent.clone(), view.resolution * 2, {
      signal: abort.signal,
      onProgress: (phase, done, total) =>
        (message.textContent =
          phase === "tiles" ? `正在扫描视野内的瓦片变化（第 ${done} 次请求）` : `正在查询有变化的 ${total} 期元数据 ${done} / ${total}`),
    });
    if (abort !== captureAbort) return;
    state.captureResults = results;
    renderCaptureList();
  } catch (err) {
    if (!abort.signal.aborted) listMessage($("capture-list"), `分析失败：${err.message}`);
  }
}

function renderCaptureList() {
  const container = $("capture-list");
  if (!state.captureResults) return;
  const captures = distinctCaptures(state.captureResults);
  if (!captures.length) {
    listMessage(container, "视野内没有拍摄记录");
    return;
  }
  const inActive = new Set(
    state.captureResults
      .filter((r) => r.release === state.active)
      .flatMap((r) => r.captures ?? [])
      .map((c) => c.key),
  );
  const items = [
    Object.assign(document.createElement("div"), {
      className: "hint",
      textContent: `视野内共 ${captures.length} 次不同的拍摄。带圆点的是当前版本里能看到的；点击跳到它首次发布的版本。`,
    }),
  ];
  let year = null;
  for (const c of captures) {
    const y = c.date?.slice(0, 4) ?? "未知";
    if (y !== year) {
      year = y;
      items.push(Object.assign(document.createElement("div"), { className: "year", textContent: `${year} 年拍摄` }));
    }
    const age = ageClass(c.date);
    const btn = document.createElement("button");
    btn.className = "item" + (c.first === state.active ? " active" : "");
    btn.title =
      `${c.provider}${c.resolution ? ` · ${c.resolution} m` : ""} · 最多占视野 ${Math.round(c.share * 100)}%\n` +
      `首次发布于 ${c.first.date} 版本`;
    const dot = Object.assign(document.createElement("span"), { className: "dot" + (inActive.has(c.key) ? " on" : "") });
    const swatch = Object.assign(document.createElement("span"), { className: "swatch inline" });
    swatch.style.borderColor = `rgb(${age.color.join(",")})`;
    const text = document.createElement("span");
    text.className = "two-line";
    text.append(
      Object.assign(document.createElement("strong"), { textContent: c.date ?? "未知" }),
      Object.assign(document.createElement("small"), { textContent: `首发 ${c.first.date} · ${c.provider}` }),
    );
    const meta = Object.assign(document.createElement("span"), { className: "meta", textContent: `${Math.round(c.share * 100)}%` });
    btn.append(dot, swatch, text, meta);
    bindReleaseItem(btn, c.first);
    items.push(btn);
  }
  const scroll = container.scrollTop;
  container.replaceChildren(...items);
  container.scrollTop = scroll;
}

function setExploreView(viewName) {
  state.exploreView = viewName;
  for (const b of $("explore-view").querySelectorAll("button")) b.classList.toggle("active", b.dataset.view === viewName);
  $("release-list").hidden = viewName !== "releases";
  $("capture-list").hidden = viewName !== "captures";
  if (viewName === "captures") refreshCaptureList();
  else captureAbort?.abort();
}

function neighbour(dir) {
  const list = visibleReleases();
  // Stepping back from a release that reuses older imagery should skip the release it reuses.
  const a = dir < 0 ? sourceRelease() ?? state.active : state.active;
  return dir < 0 ? list.find((r) => cmpDesc(a, r) < 0) : [...list].reverse().find((r) => cmpDesc(a, r) > 0);
}

function stepExplore(dir) {
  const next = neighbour(dir);
  if (next) setActive(next);
}

function updateExploreButtons() {
  $("explore-older").disabled = !neighbour(-1);
  $("explore-newer").disabled = !neighbour(1);
}

function renderReleaseList() {
  const container = $("release-list");
  container.replaceChildren();
  const list = visibleReleases();
  const local = new Set((state.localReleases ?? []).map((r) => r.releaseNum));

  if (!list.length) {
    container.append(Object.assign(document.createElement("div"), { className: "empty", textContent: "没有可用版本" }));
    return;
  }

  let year = null;
  for (const r of list) {
    if (r.year !== year) {
      year = r.year;
      container.append(Object.assign(document.createElement("div"), { className: "year", textContent: year }));
    }
    const changed = local.has(r.releaseNum);
    const btn = document.createElement("button");
    btn.className = "item" + (state.localReleases && !changed ? " dim" : "");
    btn.dataset.num = r.releaseNum;
    btn.title = changed ? "此版本在当前位置有影像更新" : "此版本在当前位置沿用更早的影像";
    const dot = Object.assign(document.createElement("span"), { className: "dot" + (changed ? " on" : "") });
    const text = document.createElement("span");
    text.className = "two-line";
    text.append(
      Object.assign(document.createElement("strong"), { textContent: r.date }),
      Object.assign(document.createElement("small"), { className: "capture" }),
    );
    const meta = Object.assign(document.createElement("span"), {
      className: "meta",
      textContent: r === state.releases[0] ? "最新" : "",
    });
    btn.append(dot, text, meta);
    bindReleaseItem(btn, r);
    container.append(btn);
  }
  container.scrollTop = 0;
  updateListMarks();
  updateCaptureMarks();
  updateExploreButtons();
}

// Capture date at the map centre for each changed release, filled in as the metadata queries return.
const centerCaptures = new Map(); // releaseNum -> date, null when unknown
let centerKey = "";
const CENTER_CAPTURE_WORKERS = 4;

async function loadCenterCaptures(token) {
  if (state.mode !== "explore" || !state.localReleases || !view.center) return;
  const { x, y } = view.center;
  const zoom = view.zoom;
  const key = [x, y, zoom].map(Math.round).join("|");
  if (key !== centerKey) {
    centerKey = key;
    centerCaptures.clear();
    updateCaptureMarks();
  }
  const todo = state.localReleases.filter((r) => !centerCaptures.has(r.releaseNum));
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const release = todo[next++];
      const md = await queryMetadata(release, x, y, zoom).catch(() => null);
      if (token !== localToken || key !== centerKey) return;
      centerCaptures.set(release.releaseNum, md?.date ?? null);
      updateCaptureMarks();
    }
  };
  await Promise.all(Array.from({ length: CENTER_CAPTURE_WORKERS }, worker));
}

function updateCaptureMarks() {
  const local = state.localReleases ?? [];
  for (const el of $("release-list").querySelectorAll(".item")) {
    const num = Number(el.dataset.num);
    const release = state.releases.find((r) => r.releaseNum === num);
    const source = release && local.find((l) => cmpDesc(release, l) <= 0);
    const date = source ? centerCaptures.get(source.releaseNum) : undefined;
    el.querySelector(".capture").textContent = date ? `拍摄 ${date}` : date === null ? "拍摄 未知" : "";
  }
}

// ---------------------------------------------------------------- swipe mode

function ensureSwipeDefaults() {
  const s = state.swipe;
  const list = visibleReleases();
  if (!s.trailing) s.trailing = state.active ?? list[0];
  if (!s.leading) {
    const older = list.filter((r) => cmpDesc(s.trailing, r) < 0);
    s.leading = older.at(-1) ?? state.releases.at(-1);
  }
}

function renderSwipeSelects() {
  const list = visibleReleases();
  for (const key of ["leading", "trailing"]) {
    const current = state.swipe[key];
    const options = current && !list.includes(current) ? [...list, current].sort(cmpDesc) : list;
    $(`swipe-${key}`).replaceChildren(
      ...options.map((r) => new Option(r.date, r.releaseNum, false, r === current)),
    );
  }
}

function showSwipe() {
  const s = state.swipe;
  const a = tileLayer(s.leading, "a");
  const b = tileLayer(s.trailing, "b");
  setImagery([a, b]);
  const in3d = activeView === sceneView;
  $("swipe-2d").hidden = in3d;
  $("swipe-3d").hidden = !in3d;

  if (in3d) {
    // The Swipe widget is 2D only; in 3D the trailing release fades in over the leading one instead.
    destroySwipe();
    b.opacity = Number($("swipe-fade").value) / 100;
  } else {
    b.opacity = 1;
    const leadingLayers = [a, footprints.a.layer, footprints.a.labels];
    const trailingLayers = [b, footprints.b.layer, footprints.b.labels];
    if (!s.widget) {
      s.widget = new Swipe({ view: mapView, leadingLayers, trailingLayers, direction: s.direction, position: 50 });
      mapView.ui.add(s.widget);
    } else {
      s.widget.leadingLayers = leadingLayers;
      s.widget.trailingLayers = trailingLayers;
      s.widget.direction = s.direction;
    }
  }

  const vertical = s.direction === "vertical" && !in3d;
  $("map-wrap").classList.toggle("vertical", vertical);
  $("swipe-leading-label").textContent = vertical ? "上方影像" : "左侧影像";
  $("swipe-trailing-label").textContent = vertical ? "下方影像" : "右侧影像";
  setSideBadges(s.leading.date, s.trailing.date);
  refreshFootprints();
  writeHash();
}

function destroySwipe() {
  const s = state.swipe;
  tileLayer(s.trailing ?? state.releases[0], "b").opacity = 1;
  if (!s.widget) return;
  mapView.ui.remove(s.widget);
  s.widget.destroy();
  s.widget = null;
}

// ---------------------------------------------------------------- animate mode

const anim = state.anim;

function playable() {
  return anim.frames.map((_, i) => i).filter((i) => !anim.excluded.has(anim.frames[i].releaseNum));
}

function nextPlayable(from, dir) {
  const p = playable();
  if (!p.length) return null;
  const candidate = dir > 0 ? p.find((i) => i > from) : [...p].reverse().find((i) => i < from);
  if (candidate !== undefined) return candidate;
  return anim.loop ? (dir > 0 ? p[0] : p.at(-1)) : null;
}

function showFrame(index) {
  anim.index = index;
  anim.frames.forEach((f, i) => {
    tileLayer(f, "anim").opacity = i === index ? 1 : 0;
  });
  setBadge(anim.frames[index]?.date ?? "");
  for (const row of $("frame-list").querySelectorAll(".item")) {
    const on = Number(row.dataset.index) === index;
    row.classList.toggle("active", on);
    if (on) row.scrollIntoView({ block: "nearest" });
  }
  refreshFootprints();
}

function setPlaying(playing) {
  anim.playing = playing;
  clearTimeout(anim.timer);
  $("anim-play").textContent = playing ? "⏸" : "▶";
  if (playing) scheduleTick();
}

function scheduleTick() {
  anim.timer = setTimeout(() => {
    const next = nextPlayable(anim.index, 1);
    if (next === null) return setPlaying(false);
    showFrame(next);
    scheduleTick();
  }, anim.frameMs);
}

function togglePlay() {
  if (anim.exporting) return;
  if (anim.playing) return setPlaying(false);
  const p = playable();
  if (!p.length) return;
  if (!p.includes(anim.index)) showFrame(p[0]);
  else if (!anim.loop && anim.index === p.at(-1)) showFrame(p[0]);
  setPlaying(true);
}

function stepFrame(dir) {
  if (anim.exporting) return;
  setPlaying(false);
  const next = nextPlayable(anim.index, dir);
  if (next !== null) showFrame(next);
}

/** Rebuilds the frame set from the visible releases; a no-op if nothing changed. */
async function refreshAnimate(force = false) {
  const frames = [...visibleReleases()].reverse();
  const same =
    frames.length === anim.frames.length && frames.every((f, i) => f === anim.frames[i]);
  if (same && !force) return;

  const currentNum = anim.frames[anim.index]?.releaseNum;
  setPlaying(false);
  anim.frames = frames;
  const kept = frames.findIndex((f) => f.releaseNum === currentNum);
  anim.index = kept >= 0 ? kept : Math.max(0, frames.length - 1);

  renderFrameList();
  const layers = frames.map((f) => tileLayer(f, "anim"));
  setImagery(layers);
  showFrame(anim.index);

  // Every frame stays in the map at opacity 0 so its tiles are fetched up front and playback is instant.
  const token = ++anim.token;
  let loaded = 0;
  setProgress(`正在预加载影像 0 / ${layers.length}`, "busy");
  await Promise.all(
    layers.map((layer) =>
      waitForLayer(layer)
        .catch(() => {})
        .then(() => {
          if (token === anim.token) setProgress(`正在预加载影像 ${++loaded} / ${layers.length}`, "busy");
        }),
    ),
  );
  if (token === anim.token && !anim.exporting) setProgress(`已就绪 · 共 ${frames.length} 帧`);
}

function renderFrameList() {
  const container = $("frame-list");
  container.replaceChildren();
  if (!anim.frames.length) {
    container.append(Object.assign(document.createElement("div"), { className: "empty", textContent: "没有可播放的帧" }));
    return;
  }
  anim.frames.forEach((f, i) => {
    const row = document.createElement("div");
    row.className = "item" + (anim.excluded.has(f.releaseNum) ? " skipped" : "");
    row.dataset.index = i;

    const cb = Object.assign(document.createElement("input"), {
      type: "checkbox",
      checked: !anim.excluded.has(f.releaseNum),
      title: "是否参与播放",
    });
    cb.addEventListener("click", (e) => e.stopPropagation());
    cb.addEventListener("change", () => {
      if (cb.checked) anim.excluded.delete(f.releaseNum);
      else anim.excluded.add(f.releaseNum);
      row.classList.toggle("skipped", !cb.checked);
    });

    const date = Object.assign(document.createElement("span"), { textContent: f.date });
    const meta = Object.assign(document.createElement("span"), { className: "meta", textContent: `#${i + 1}` });
    row.append(cb, date, meta);
    row.addEventListener("click", () => {
      if (anim.exporting) return;
      setPlaying(false);
      showFrame(i);
    });
    container.append(row);
  });
}

function setAllFrames(include) {
  for (const f of anim.frames) {
    if (include) anim.excluded.delete(f.releaseNum);
    else anim.excluded.add(f.releaseNum);
  }
  renderFrameList();
  showFrame(anim.index);
}

function drawVideoFrame(ctx, shot) {
  const { width, height } = ctx.canvas;
  ctx.putImageData(shot.image, 0, 0);

  const scale = Math.max(1, width / 1200);
  ctx.font = `600 ${Math.round(28 * scale)}px "Segoe UI", sans-serif`;
  const pad = 14 * scale;
  const textWidth = ctx.measureText(shot.date).width;
  ctx.fillStyle = "rgba(10,14,19,0.78)";
  ctx.beginPath();
  ctx.roundRect(20 * scale, 20 * scale, textWidth + pad * 2, 48 * scale, 10 * scale);
  ctx.fill();
  ctx.fillStyle = "#ffffff";
  ctx.textBaseline = "middle";
  ctx.fillText(shot.date, 20 * scale + pad, 44 * scale);

  ctx.font = `${Math.round(12 * scale)}px "Segoe UI", sans-serif`;
  ctx.fillStyle = "rgba(255,255,255,0.85)";
  ctx.textAlign = "right";
  ctx.fillText(`Esri World Imagery Wayback · ${ATTRIBUTION}`, width - 12 * scale, height - 14 * scale);
  ctx.textAlign = "left";
}

async function exportVideo() {
  const p = playable();
  if (anim.exporting || !p.length) return;
  if (typeof MediaRecorder === "undefined") {
    setProgress("当前浏览器不支持录制视频", "error");
    return;
  }

  setPlaying(false);
  anim.exporting = true;
  setExportUi(true);
  refreshFootprints.now();
  const startIndex = anim.index;

  try {
    const shots = [];
    for (const [k, i] of p.entries()) {
      setProgress(`正在截取帧 ${k + 1} / ${p.length}`, "busy");
      showFrame(i);
      await sleep(50);
      await reactiveUtils.whenOnce(() => !view.updating);
      const shot = await view.takeScreenshot({ format: "png" });
      shots.push({ image: shot.data, date: anim.frames[i].date });
    }

    const canvas = document.createElement("canvas");
    canvas.width = shots[0].image.width;
    canvas.height = shots[0].image.height;
    const ctx = canvas.getContext("2d");

    const mimeType = ["video/mp4;codecs=avc1", "video/webm;codecs=vp9", "video/webm"].find((t) =>
      MediaRecorder.isTypeSupported(t),
    );
    const recorder = new MediaRecorder(canvas.captureStream(30), { mimeType, videoBitsPerSecond: 8_000_000 });
    const chunks = [];
    recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    const stopped = new Promise((resolve) => (recorder.onstop = resolve));

    drawVideoFrame(ctx, shots[0]);
    recorder.start();
    for (const [k, shot] of shots.entries()) {
      setProgress(`正在编码视频 ${k + 1} / ${shots.length}`, "busy");
      drawVideoFrame(ctx, shot);
      await sleep(anim.frameMs);
    }
    // Redraw once more so the last frame gets its full duration before the stream ends.
    drawVideoFrame(ctx, shots.at(-1));
    await sleep(100);
    recorder.stop();
    await stopped;

    const ext = mimeType.startsWith("video/mp4") ? "mp4" : "webm";
    const blob = new Blob(chunks, { type: mimeType.split(";")[0] });
    const a = Object.assign(document.createElement("a"), {
      href: URL.createObjectURL(blob),
      download: `wayback_${shots[0].date}_${shots.at(-1).date}.${ext}`,
    });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    setProgress(`已导出 ${shots.length} 帧视频（${ext.toUpperCase()}）`);
  } catch (err) {
    setProgress(`导出失败：${err.message}`, "error");
  } finally {
    anim.exporting = false;
    setExportUi(false);
    showFrame(startIndex);
  }
}

function setExportUi(busy) {
  for (const id of ["anim-play", "anim-prev", "anim-next", "anim-export", "anim-all", "anim-none"]) $(id).disabled = busy;
  for (const btn of document.querySelectorAll(".mode-btn")) btn.disabled = busy;
}

// ---------------------------------------------------------------- capture footprints

function footprintTargets() {
  if (!footprints.enabled || anim.exporting) return {};
  if (state.mode === "explore" || FRAME_MODES.includes(state.mode)) return { a: state.active };
  if (state.mode === "swipe") return { a: state.swipe.leading, b: state.swipe.trailing };
  return { a: anim.frames[anim.index] };
}

function updateFootprints() {
  const targets = footprintTargets();
  for (const slot of ["a", "b"]) {
    const fp = footprints[slot];
    const release = targets[slot];
    fp.layer.visible = Boolean(release);
    fp.labels.visible = Boolean(release);
    if (!release) {
      fp.token++;
      fp.result = null;
      continue;
    }
    loadFootprints(fp, release);
  }
  renderLegend();
}

const refreshFootprints = Object.assign(debounce(updateFootprints, 250), { now: updateFootprints });

async function loadFootprints(fp, release) {
  if (!view.extent) return;
  const token = ++fp.token;
  const extent = view.extent.clone();
  fp.result = { release, loading: true, items: [] };
  try {
    const zoom = Math.round(view.zoom);
    const { features, truncated, level } = await queryFootprints(release, extent, zoom, view.resolution);
    if (token !== fp.token) return;
    // Fills are clipped to a slightly enlarged view so the cut edges stay out of sight; label points come
    // from the part inside a shrunken view so a whole date label always fits on screen.
    const clipExtent = extent.expand(1.04);
    const labelExtent = extent.expand(0.9);
    const graphics = [];
    const labels = [];
    const polygons = [];
    for (const f of features) {
      const polygon = new Polygon({ rings: f.rings, spatialReference: { wkid: 3857 } });
      const geometry = clipOperator.execute(polygon, clipExtent);
      if (!geometry) continue;
      const age = ageClass(f.date);
      const date = f.date ?? "未知";
      graphics.push(
        new Graphic({
          geometry,
          attributes: { oid: graphics.length + 1, idx: polygons.length, date, age: age.value, rank: age.rank },
        }),
      );
      polygons.push(polygon);
      const inner = clipOperator.execute(polygon, labelExtent);
      if (inner) {
        labels.push(new Graphic({ geometry: labelPointOperator.execute(inner), attributes: { oid: labels.length + 1, date } }));
      }
    }
    // Edits on one layer are chained so a slow, stale replacement cannot land after a newer one.
    fp.edits = fp.edits.then(async () => {
      if (token !== fp.token) return;
      const [existing, existingLabels] = await Promise.all([fp.layer.queryFeatures(), fp.labels.queryFeatures()]);
      await Promise.all([
        fp.layer.applyEdits({ deleteFeatures: existing.features, addFeatures: graphics }),
        fp.labels.applyEdits({ deleteFeatures: existingLabels.features, addFeatures: labels }),
      ]);
    });
    await fp.edits;
    if (token !== fp.token) return;
    fp.polygons = polygons;
    fp.result = { release, items: features, truncated, fallbackLevel: level < zoom ? level : null };
  } catch (err) {
    if (token !== fp.token) return;
    fp.result = { release, items: [], error: err.message };
  }
  renderLegend();
}

let legendCollapsed = true;

function legendSection(fp, heading) {
  const section = document.createElement("div");
  section.className = "legend-section";
  const { release, items, loading, error, truncated, fallbackLevel } = fp.result;
  section.append(Object.assign(document.createElement("div"), { className: "legend-head", textContent: `${heading}${release.date} 版本` }));

  const sum = document.createElement("div");
  sum.className = "legend-sum" + (error ? " error" : "");
  const dates = items.map((f) => f.date).filter(Boolean).sort();
  if (loading) sum.textContent = "正在查询拍摄范围…";
  else if (error) sum.textContent = `查询失败：${error}`;
  else if (!items.length) sum.textContent = "当前视野内没有拍摄范围记录";
  else
    sum.textContent =
      `视野内共 ${items.length} 块影像，拍摄于 ` +
      (dates.length ? `${dates[0]} ~ ${dates.at(-1)}` : "未知日期") +
      (truncated ? "（结果过多，已截断）" : "") +
      (fallbackLevel !== null ? `。此处影像最高 ${fallbackLevel} 级，当前为放大显示` : "");
  section.append(sum);
  if (legendCollapsed) return section;

  // One row per distinct capture, newest first.
  const groups = new Map();
  for (const f of items) {
    const key = `${f.date}|${f.provider}|${f.resolution}`;
    const g = groups.get(key) ?? { ...f, count: 0 };
    g.count++;
    groups.set(key, g);
  }
  const rows = [...groups.values()].sort((x, y) => (y.date ?? "").localeCompare(x.date ?? ""));
  for (const g of rows.slice(0, LEGEND_MAX_ROWS)) {
    const age = ageClass(g.date);
    const row = document.createElement("div");
    row.className = "legend-row";
    const swatch = document.createElement("span");
    swatch.className = "swatch";
    swatch.style.borderColor = `rgb(${age.color.join(",")})`;
    swatch.style.background = `rgba(${age.color.join(",")},0.25)`;
    swatch.title = age.label;
    const meta = Object.assign(document.createElement("span"), {
      className: "meta",
      textContent: [g.provider, g.resolution ? `${g.resolution} m` : null, g.count > 1 ? `×${g.count}` : null]
        .filter(Boolean)
        .join(" · "),
    });
    row.append(swatch, Object.assign(document.createElement("span"), { textContent: g.date ?? "未知" }), meta);
    section.append(row);
  }
  if (rows.length > LEGEND_MAX_ROWS) {
    section.append(
      Object.assign(document.createElement("div"), { className: "legend-more", textContent: `另有 ${rows.length - LEGEND_MAX_ROWS} 个拍摄日期…` }),
    );
  }
  return section;
}

function renderLegend() {
  const legend = $("fp-legend");
  const sections = [];
  const vertical = state.swipe.direction === "vertical";
  if (footprints.a.result) sections.push(legendSection(footprints.a, state.mode === "swipe" ? (vertical ? "上方 · " : "左侧 · ") : ""));
  if (footprints.b.result) sections.push(legendSection(footprints.b, vertical ? "下方 · " : "右侧 · "));
  legend.hidden = !sections.length;
  if (!sections.length) return;

  const toggle = Object.assign(document.createElement("button"), {
    type: "button",
    className: "legend-toggle",
    textContent: legendCollapsed ? "拍摄范围 ▸ 展开明细" : "拍摄范围 ▾ 收起",
  });
  toggle.addEventListener("click", () => {
    legendCollapsed = !legendCollapsed;
    renderLegend();
  });

  const scale = document.createElement("div");
  scale.className = "legend-scale";
  for (const c of AGE_CLASSES) {
    const item = document.createElement("span");
    const swatch = document.createElement("span");
    swatch.className = "swatch";
    swatch.style.borderColor = `rgb(${c.color.join(",")})`;
    item.append(swatch, c.label);
    scale.append(item);
  }
  legend.replaceChildren(toggle, ...sections, scale);
}

// ---------------------------------------------------------------- mode switching

function setMode(mode) {
  if (anim.exporting || regionMode.busy || downloadMode.busy) return;
  endPreview();
  state.mode = mode;
  for (const btn of document.querySelectorAll(".mode-btn")) btn.classList.toggle("active", btn.dataset.mode === mode);
  for (const m of MODES) $(`panel-${m}`).hidden = m !== mode;
  // Frame modes find their own changes inside the drawn frame; the centre-tile filter does not apply there.
  document.querySelector(".filter-row").hidden = FRAME_MODES.includes(mode);

  if (mode !== "region") regionMode.deactivate();
  if (mode !== "download") downloadMode.deactivate();
  if (mode !== "explore") captureAbort?.abort();
  if (mode !== "swipe") {
    destroySwipe();
    setSideBadges(null);
    $("map-wrap").classList.remove("vertical");
  }
  if (mode !== "animate") {
    setPlaying(false);
    anim.token++;
    anim.frames = [];
  }
  setBadge(null);

  if (mode === "explore") {
    renderReleaseList();
    renderTimeline();
    setExploreView(state.exploreView);
    showExplore();
    loadCenterCaptures(localToken);
  } else if (mode === "swipe") {
    ensureSwipeDefaults();
    renderSwipeSelects();
    showSwipe();
  } else if (mode === "animate") {
    refreshAnimate(true);
  } else {
    const latest = state.releases[0];
    if (!footprints.enabled) {
      footprints.enabled = true;
      $("fp-toggle").checked = true;
    }
    showRegionRelease(latest);
    if (mode === "region") regionMode.activate();
    else downloadMode.activate();
  }
  writeHash();
}

/**
 * Shows a release. With `focus` ({level, x, y}, Web Mercator), the map first zooms out to that level around
 * the point, because an old capture may exist only at a coarse level and finer imagery would hide it.
 */
function showRegionRelease(release, focus) {
  state.active = release;
  setImagery([tileLayer(release)]);
  const latest = state.releases[0];
  setBadge(release === latest ? `${release.date} · 最新发布` : release.date);
  updateRegionBadge();
  if (focus) zoomOutToLevel(focus);
  refreshFootprints();
  writeHash();
}

let badgeAbort = null;

/**
 * Names the imagery the 2D map really shows at the centre. A tile is often taken from an older release than the
 * one shown, and the badge says which. Runs once the map has settled.
 */
async function updateRegionBadge() {
  const shown = state.active;
  if (state.mode !== "region" || activeView !== mapView || !shown) return;
  const latest = state.releases[0];
  badgeAbort?.abort();
  const abort = (badgeAbort = new AbortController());
  // Web Mercator: the world is 2 * HALF wide, tiles count from the top-left corner.
  const HALF = 20037508.342789244;
  const z = Math.min(23, Math.max(0, Math.round(Math.log2(LEVEL0_SCALE / mapView.scale))));
  const n = 2 ** z;
  const { x, y } = mapView.center;
  const col = Math.min(n - 1, Math.max(0, Math.floor(((x + HALF) / (2 * HALF)) * n)));
  const row = Math.min(n - 1, Math.max(0, Math.floor(((HALF - y) / (2 * HALF)) * n)));
  try {
    const source = await tileSourceRelease(state.releases, shown, z, row, col, abort.signal);
    if (state.mode !== "region" || activeView !== mapView) return;
    setBadge(
      source === shown
        ? shown === latest
          ? `${shown.date} · 最新发布`
          : shown.date
        : `此处影像取自 ${source.date} 发布`,
    );
  } catch (err) {
    // An aborted lookup is replaced by a newer one; a failed one leaves the badge as it is.
    if (err.name !== "AbortError") console.warn("badge:", err.message);
  }
}

/** Scale of Web Mercator level 0 at 96 dpi; each level halves it. */
const LEVEL0_SCALE = 591657527.591555;

function zoomOutToLevel({ level, x, y }) {
  const scale = LEVEL0_SCALE / 2 ** level;
  if (view.scale >= scale) return;
  view.goTo({ center: new Point({ x, y, spatialReference: view.spatialReference }), scale }, { animate: true }).catch(() => {});
}

/**
 * Captures the 3D orbit for the video page: switches to 3D, hides every overlay so only imagery is
 * filmed, then puts the map, the release and the camera back.
 */
async function captureOrbitForRegion(opts) {
  const startedIn2d = activeView !== sceneView;
  if (startedIn2d) await setDimension("3d", { force: true });
  const shown = [...overlayLayers].filter((l) => l.visible);
  for (const l of shown) l.visible = false;
  const camera = sceneView.camera.clone();
  const release = state.active;
  // Every camera step makes the view stationary; refreshing footprints and lists then would keep the
  // scene busy for the whole capture.
  settledPaused = true;
  try {
    return await captureOrbit({
      ...opts,
      view: sceneView,
      showRelease: (r) => setImagery([tileLayer(r)]),
      whenRendered: async (v, signal) => {
        await sleep(60);
        await reactiveUtils.whenOnce(() => !v.updating, signal);
      },
    });
  } finally {
    for (const l of shown) l.visible = true;
    showRegionRelease(release);
    await sceneView.goTo(camera, { animate: false }).catch(() => {});
    settledPaused = false;
    onViewSettled();
    // The preview switched the map to 3D; a capture started from 2D puts the map back there.
    if (startedIn2d) await setDimension("2d", { force: true });
  }
}

const regionMode = createRegionMode({
  view,
  layer: regionLayer,
  sdk: { Graphic, Extent, Polygon, Point },
  analyzer,
  getReleases: () => state.releases,
  showRelease: showRegionRelease,
  captureOrbit: captureOrbitForRegion,
  terrainKey: () => terrain.exaggeration,
  turn: currentTurn,
});

const downloadMode = createDownloadMode({
  view,
  layer: downloadLayer,
  sdk: { Graphic, Extent, Polygon, Point },
  analyzer,
  getReleases: () => state.releases,
  showRelease: showRegionRelease,
});

function onReleaseListChanged() {
  const local = state.localReleases;
  // The newest release stays selected even without a local change; its badge names the release it reuses.
  if (state.localOnly && local && !local.includes(state.active) && state.active !== state.releases[0]) {
    // A release without local changes shows the imagery of the newest changed release at or before it.
    const equivalent = local.find((r) => cmpDesc(state.active, r) <= 0);
    if (equivalent) {
      state.active = equivalent;
      if (state.mode === "explore") showExplore();
    }
  }

  if (state.mode === "explore") {
    renderReleaseList();
    renderTimeline();
    showActiveLabel();
  } else if (state.mode === "swipe") renderSwipeSelects();
  else if (state.mode === "animate") refreshAnimate();
}

// ---------------------------------------------------------------- local change analysis

let localToken = 0;

async function refreshLocalChanges() {
  if (!state.releases.length || !view.center) return;
  const token = ++localToken;
  const { longitude, latitude } = view.center;
  setStatus("正在分析当前区域的影像变化…", "busy");
  try {
    const { releases: list, level } = await getLocalChangeReleases(state.releases, longitude, latitude, view.zoom);
    if (token !== localToken) return;
    const changed =
      !state.localReleases ||
      list.length !== state.localReleases.length ||
      list.some((r, i) => r !== state.localReleases[i]);
    state.localReleases = list;
    loadCenterCaptures(token);
    setStatus(
      `当前区域共有 ${list.length} 个不同的影像版本` +
        (level < Math.round(view.zoom) ? `（此处影像最高 ${level} 级，当前为放大显示）` : ""),
    );
    if (changed) onReleaseListChanged();
  } catch (err) {
    if (token === localToken) setStatus(`区域变化分析失败：${err.message}`, "error");
  }
}

// ---------------------------------------------------------------- metadata popup

let clickToken = 0;

function releaseAt(event) {
  if (state.mode === "explore" || FRAME_MODES.includes(state.mode)) return state.active;
  if (state.mode === "animate") return anim.frames[anim.index];
  const s = state.swipe;
  if (!s.widget) return null;
  const ratio = s.direction === "vertical" ? event.y / view.height : event.x / view.width;
  return ratio * 100 < s.widget.position ? s.leading : s.trailing;
}

function metadataContent(release, md) {
  const table = document.createElement("table");
  table.className = "md-table";
  const rows = [
    ["影像版本", release.date],
    ["拍摄日期", md.date ?? "未知"],
    ["数据来源", md.provider],
    ["分辨率", md.resolution ? `${md.resolution} m` : "未知"],
    ["精度", md.accuracy ? `${md.accuracy} m` : "未知"],
  ];
  if (md.level < Math.round(view.zoom)) rows.push(["说明", `此处影像最高 ${md.level} 级，当前为放大显示`]);
  for (const [k, v] of rows) {
    const tr = table.insertRow();
    tr.insertCell().textContent = k;
    tr.insertCell().textContent = v;
  }
  return table;
}

/** In region mode a click on a capture footprint frames that footprint instead of opening the popup. */
async function frameClickedFootprint(event) {
  if (state.mode !== "region" || regionMode.drawing || !footprints.a.layer.visible) return false;
  if (regionMode.isOnFrame(event.x, event.y)) return false;
  const { results } = await view.hitTest(event, { include: [footprints.a.layer] });
  const polygon = footprints.a.polygons[results[0]?.graphic?.attributes?.idx];
  if (!polygon) return false;
  regionMode.frameFootprint(polygon.extent);
  return true;
}

view.on("click", async (event) => {
  if (await frameClickedFootprint(event)) return;
  const release = releaseAt(event);
  if (!release || anim.exporting) return;
  const token = ++clickToken;
  view.openPopup({ location: event.mapPoint, title: "影像元数据", content: "正在查询…" });
  try {
    const md = await queryMetadata(release, event.mapPoint.x, event.mapPoint.y, view.zoom);
    if (token !== clickToken) return;
    view.popup.content = md ? metadataContent(release, md) : "该位置在此版本中没有元数据";
  } catch (err) {
    if (token === clickToken) view.popup.content = `元数据查询失败：${err.message}`;
  }
});

// ---------------------------------------------------------------- overlays, status, url

function setBadge(text) {
  const badge = $("badge");
  badge.hidden = !text;
  badge.textContent = text ?? "";
}

function setSideBadges(a, b) {
  $("swipe-badge-a").hidden = !a;
  $("swipe-badge-b").hidden = !b;
  $("swipe-badge-a").textContent = a ?? "";
  $("swipe-badge-b").textContent = b ?? "";
}

function setStatus(text, kind = "") {
  const el = $("local-status");
  el.textContent = text;
  el.className = `status ${kind}`;
}

function setProgress(text, kind = "") {
  const el = $("anim-progress");
  el.textContent = text;
  el.className = `status ${kind}`;
}

/** Map rotation in degrees, clockwise from north, kept in [0, 360). */
function normalizeRotation(degrees) {
  return ((degrees % 360) + 360) % 360;
}

function readHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  const c = (p.get("c") ?? "").split(",").map(Number);
  const zoom = Number(p.get("z"));
  const exaggeration = Number(p.get("e") ?? 1);
  return {
    exaggeration: Number.isFinite(exaggeration) ? Math.min(MAX_EXAGGERATION, Math.max(0, exaggeration)) : 1,
    center: c.length === 2 && c.every(Number.isFinite) ? c : null,
    zoom: Number.isFinite(zoom) && zoom > 0 ? zoom : null,
    rotation: normalizeRotation(Number(p.get("a")) || 0),
    mode: MODES.includes(p.get("mode")) ? p.get("mode") : "explore",
    release: Number(p.get("r")) || null,
    localOnly: p.get("local") !== "0",
    footprints: p.get("fp") !== "0",
    dim: p.get("d") === "3d" ? "3d" : "2d",
  };
}

function writeHash() {
  if (!view.center || !(view.zoom >= 0)) return;
  const p = new URLSearchParams({
    mode: state.mode,
    c: `${view.center.longitude.toFixed(5)},${view.center.latitude.toFixed(5)}`,
    z: String(Math.round(view.zoom)),
    r: String(state.active?.releaseNum ?? ""),
    local: state.localOnly ? "1" : "0",
    fp: footprints.enabled ? "1" : "0",
    d: activeView === sceneView ? "3d" : "2d",
    e: String(terrain.exaggeration),
    a: String(Math.round(currentTurn()) % 360),
  });
  history.replaceState(null, "", `#${p}`);
}

// ---------------------------------------------------------------- UI wiring

// The turn is how far the picture is turned clockwise from north-up. In 2D it is the map rotation; in 3D the
// camera looks towards the heading, so the picture is turned by 360° minus the heading. Both views share it,
// so switching between them keeps the same orientation and the region frame stays upright in either.
/** The map's turn in degrees clockwise from north-up, kept in [0, 360). */
function currentTurn() {
  return activeView === sceneView ? normalizeRotation(-sceneView.camera.heading) : normalizeRotation(mapView.rotation);
}

/** Turns the picture to `degrees` in whichever view is showing. */
function setTurn(degrees) {
  const turn = normalizeRotation(degrees);
  if (activeView === sceneView) sceneView.goTo({ heading: normalizeRotation(-turn) }, { animate: true }).catch(() => {});
  else mapView.goTo({ rotation: turn }, { animate: true }).catch(() => {});
}

// Step buttons turn the map, the centre button shows the angle and faces north.
const ROTATE_STEP = 15;
$("rotate-left").addEventListener("click", () => setTurn(currentTurn() - ROTATE_STEP));
$("rotate-right").addEventListener("click", () => setTurn(currentTurn() + ROTATE_STEP));
$("rotate-north").addEventListener("click", () => setTurn(0));

function updateRotateLabel() {
  const turn = Math.round(currentTurn()) % 360;
  const north = turn === 0;
  $("rotate-north").textContent = north ? "正北" : `${turn}°`;
  $("rotate-north").title = north ? "已指向正北" : "点击回到正北";
}

/** Keeps the label and the region frame in step with the turn, whichever view moved it. */
function onTurnChanged() {
  updateRotateLabel();
  regionMode.viewChanged();
}
reactiveUtils.watch(() => mapView.rotation, onTurnChanged);
reactiveUtils.watch(() => sceneView.camera?.heading, onTurnChanged);
// The 3D frame is the ground under a fixed screen rectangle, so it follows whatever moves the 3D camera.
// The 3D frame's footprint changes when the camera moves; it is found again once the view has settled, so the
// analysis does not run in the middle of a move. (Watching centre/scale during a move stalled goTo.)
reactiveUtils.watch(() => sceneView.stationary, (stationary) => {
  if (stationary && activeView === sceneView) regionMode.viewChanged();
});
// The badge follows the imagery under the centre once the 2D map has settled.
reactiveUtils.watch(() => mapView.stationary, (stationary) => {
  if (stationary) updateRegionBadge();
});
updateRotateLabel();

for (const btn of document.querySelectorAll(".mode-btn")) {
  btn.addEventListener("click", () => setMode(btn.dataset.mode));
}

$("local-only").addEventListener("change", (e) => {
  state.localOnly = e.target.checked;
  onReleaseListChanged();
  writeHash();
});
$("ref-toggle").addEventListener("change", (e) => (referenceLayer.visible = e.target.checked));

const yearly = createYearlyUpdates({
  view,
  layer: yearlyLayer,
  sdk: { Graphic, Polygon, clipOperator, unionOperator, intersectionOperator, differenceOperator, areaOperator },
  getReleases: () => state.releases,
});
$("yu-toggle").addEventListener("change", (e) => yearly.setEnabled(e.target.checked));
$("yu-years").addEventListener("change", (e) => yearly.setYears(Number(e.target.value)));
$("yu-years").addEventListener("input", (e) => ($("yu-years-label").textContent = e.target.value));
$("fp-toggle").addEventListener("change", (e) => {
  footprints.enabled = e.target.checked;
  refreshFootprints.now();
  writeHash();
});

$("explore-older").addEventListener("click", () => stepExplore(-1));
$("explore-newer").addEventListener("click", () => stepExplore(1));
for (const btn of $("explore-view").querySelectorAll("button")) {
  btn.addEventListener("click", () => setExploreView(btn.dataset.view));
}
for (const id of ["release-list", "capture-list"]) $(id).addEventListener("mouseleave", endPreview);
window.addEventListener("resize", debounce(renderTimeline, 200));

for (const key of ["leading", "trailing"]) {
  $(`swipe-${key}`).addEventListener("change", (e) => {
    state.swipe[key] = state.releases.find((r) => r.releaseNum === Number(e.target.value));
    showSwipe();
  });
}
$("swipe-fade").addEventListener("input", (e) => {
  if (state.mode === "swipe" && state.swipe.trailing) tileLayer(state.swipe.trailing, "b").opacity = Number(e.target.value) / 100;
});

// ---------------------------------------------------------------- 2D / 3D

/**
 * Moves the map into the 2D map view or the 3D scene, keeping the place on screen. `force` lets a
 * running export (the 3D orbit) switch anyway.
 */
async function setDimension(dim, { force = false } = {}) {
  const next = views[dim];
  if (!next || next === activeView) return;
  if (!force && (anim.exporting || regionMode.busy || downloadMode.busy)) return;
  endPreview();
  const prev = activeView;
  const center = prev.center.clone();
  const scale = prev.scale;
  // The turn carries over, so a rotated 2D map is also rotated in 3D, and back.
  const turn = currentTurn();
  // Entering 3D looks at the 2D frame, so the screen rectangle that the 3D frame is lands on it.
  const target = (dim === "3d" && regionMode.preferredCentre()) || center;
  if (prev === mapView) destroySwipe();
  view.closePopup();
  prev.ui.remove(search);
  // Until the camera is placed, the new view shows its default (the whole globe); nothing should query that.
  const wasPaused = settledPaused;
  settledPaused = true;
  prev.container = null;
  activeView = next;
  next.container = "viewDiv";
  search.view = next;
  next.ui.add(search, { position: "top-right", index: 0 });
  for (const b of $("dim-toggle").querySelectorAll("button")) b.classList.toggle("active", b.dataset.dim === dim);
  $("map-wrap").classList.toggle("is-3d", dim === "3d");
  regionMode.dimensionChanging();
  await next.when();
  if (dim === "3d") await next.goTo({ center: target, scale, tilt: ENTER_3D_TILT, heading: normalizeRotation(-turn) }, { animate: false }).catch(() => {});
  else await next.goTo({ center: target, scale, rotation: turn }, { animate: false }).catch(() => {});
  regionMode.dimensionChanged();
  settledPaused = wasPaused;
  if (state.mode === "swipe") showSwipe();
  onViewSettled();
}

for (const btn of $("dim-toggle").querySelectorAll("button")) {
  btn.addEventListener("click", () => setDimension(btn.dataset.dim));
}

function showExaggeration() {
  $("terrain-exaggeration").value = terrain.exaggeration;
  $("terrain-label").textContent = terrain.exaggeration > 0 ? `× ${terrain.exaggeration.toFixed(1)}` : "关闭";
}

// Replacing the layer reloads the terrain at the new heights; a running 3D capture keeps the heights it started with.
const applyExaggeration = debounce(() => {
  if (regionMode.busy) return applyExaggeration();
  map.ground.layers = terrainLayers(terrain.exaggeration);
  writeHash();
}, 300);

$("terrain-exaggeration").addEventListener("input", (e) => {
  terrain.exaggeration = Number(e.target.value);
  showExaggeration();
  applyExaggeration();
});
showExaggeration();

$("swipe-exchange").addEventListener("click", () => {
  const s = state.swipe;
  [s.leading, s.trailing] = [s.trailing, s.leading];
  renderSwipeSelects();
  showSwipe();
});
for (const btn of $("swipe-direction").querySelectorAll("button")) {
  btn.addEventListener("click", () => {
    state.swipe.direction = btn.dataset.dir;
    for (const b of $("swipe-direction").querySelectorAll("button")) b.classList.toggle("active", b === btn);
    showSwipe();
  });
}

$("anim-play").addEventListener("click", togglePlay);
$("anim-prev").addEventListener("click", () => stepFrame(-1));
$("anim-next").addEventListener("click", () => stepFrame(1));
$("anim-loop").addEventListener("change", (e) => (anim.loop = e.target.checked));
$("anim-speed").addEventListener("input", (e) => {
  anim.frameMs = Number(e.target.value);
  $("anim-speed-label").textContent = `${(anim.frameMs / 1000).toFixed(1)} s`;
});
$("anim-export").addEventListener("click", exportVideo);
$("anim-all").addEventListener("click", () => setAllFrames(true));
$("anim-none").addEventListener("click", () => setAllFrames(false));

document.addEventListener("keydown", (e) => {
  if (e.target.closest("input, select, textarea, #viewDiv")) return;
  if (state.mode === "explore" && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
    stepExplore(e.key === "ArrowLeft" ? -1 : 1);
    e.preventDefault();
  } else if (state.mode === "animate" && e.key === " ") {
    togglePlay();
    e.preventDefault();
  }
});

// ---------------------------------------------------------------- start

try {
  state.releases = await loadReleases();
} catch (err) {
  setStatus(`加载 Wayback 版本列表失败：${err.message}`, "error");
  throw err;
}
$("release-count").textContent = state.releases.length;
state.active = state.releases.find((r) => r.releaseNum === initial.release) ?? state.releases[0];
if (initial.release == null) state.active = state.releases[0];
state.localOnly = initial.localOnly;
$("local-only").checked = state.localOnly;
footprints.enabled = initial.footprints;
$("fp-toggle").checked = footprints.enabled;
referenceLayer.visible = true;
$("ref-toggle").checked = true;

await view.when();
if (new URLSearchParams(location.search).has("debug")) window.__wayback = { view, state, captureOrbitForRegion, regionMode };
setMode(initial.mode);
// Panning across the antimeridian leaves x outside the world; every query and tile calculation expects it inside.
const WORLD_HALF_WIDTH = 20037508.342789244;
const onViewSettled = debounce(() => {
  if (settledPaused) return;
  // Same place on screen. An instant re-centre does not make the view stationary again, so carry on here.
  if (Math.abs(view.center.x) > WORLD_HALF_WIDTH) view.center = [view.center.longitude, view.center.latitude];
  writeHash();
  refreshLocalChanges();
  refreshFootprints.now();
  refreshCaptureList();
  yearly.refresh();
}, 400);
for (const v of Object.values(views)) {
  reactiveUtils.when(() => v.stationary, () => v === activeView && onViewSettled(), { initial: v === mapView });
}
if (initial.dim === "3d") await setDimension("3d");
