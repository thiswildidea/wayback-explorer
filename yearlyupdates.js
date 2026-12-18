// Map overlay showing in how many of the recent years each place in the view got newly captured imagery.

import { queryFootprints, getChangedReleasesInExtent } from "./wayback.js";

export const DEFAULT_YEARS = 5;
export const MIN_YEARS = 2;
export const MAX_YEARS = 10;
const QUERY_WORKERS = 4;
// Zoomed-out views show coarse imagery with old dates; the yearly refreshes are in the high-resolution layers.
const MIN_METADATA_ZOOM = 15;

const $ = (id) => document.getElementById(id);

/** Fill colour for places updated in `k` of `n` years: blue for rarely, amber for often, red for every year. */
function bandColor(k, n) {
  if (k === n) return [255, 45, 85];
  const t = n > 2 ? (k - 1) / (n - 2) : 0;
  const from = [56, 189, 248];
  const to = [250, 170, 21];
  return from.map((c, i) => Math.round(c + (to[i] - c) * t));
}

const isEmpty = (geometry) => !geometry || !geometry.rings?.length;

/**
 * @param {Object} ctx
 * @param {import("@arcgis/core/views/MapView").default} ctx.view
 * @param {import("@arcgis/core/layers/GraphicsLayer").default} ctx.layer
 * @param {Object} ctx.sdk  { Graphic, Polygon, clipOperator, unionOperator, intersectionOperator, differenceOperator, areaOperator }
 * @param {() => import("./wayback.js").Release[]} ctx.getReleases  newest first
 */
export function createYearlyUpdates({ view, layer, sdk, getReleases }) {
  const { Graphic, Polygon, clipOperator, unionOperator, intersectionOperator, differenceOperator, areaOperator } = sdk;
  const s = {
    enabled: false,
    years: DEFAULT_YEARS,
    abort: null,
    status: "",
    statusKind: "",
    bands: [], // [{k, share}] for k = n..1
    span: "",
  };

  function setStatus(text, kind = "") {
    s.status = text;
    s.statusKind = kind;
    renderLegend();
  }

  function renderLegend() {
    const legend = $("yu-legend");
    legend.hidden = !s.enabled;
    if (!s.enabled) return;
    $("yu-years-label").textContent = s.years;
    $("yu-span").textContent = s.span;
    const status = $("yu-status");
    status.textContent = s.status;
    status.className = `legend-sum ${s.statusKind}`;
    const rows = s.bands.map(({ k, share }) => {
      const row = document.createElement("div");
      row.className = "legend-row";
      const swatch = document.createElement("span");
      swatch.className = "swatch";
      const color = bandColor(k, s.years).join(",");
      swatch.style.borderColor = `rgb(${color})`;
      swatch.style.background = `rgba(${color},0.45)`;
      const label = Object.assign(document.createElement("span"), {
        textContent: k === s.years ? `每年都更新（${k} 年）` : `${k} 年有更新`,
      });
      if (k === s.years) label.style.fontWeight = "600";
      const meta = Object.assign(document.createElement("span"), {
        className: "meta",
        textContent: `${share < 0.001 ? "<0.1" : (share * 100).toFixed(1)}%`,
      });
      row.append(swatch, label, meta);
      return row;
    });
    $("yu-rows").replaceChildren(...rows);
  }

  /**
   * Every release since the first of the last `n` years whose tiles changed in the view. Year-end releases
   * alone miss captures that were replaced again within the following year.
   */
  async function releasesToQuery(n, extent, zoom, signal) {
    const releases = getReleases();
    const latestYear = Number(releases[0].year);
    const years = Array.from({ length: n }, (_, i) => latestYear - n + 1 + i);
    const { releases: changed } = await getChangedReleasesInExtent(releases, extent, zoom, { signal });
    return { years, releases: changed.filter((r) => Number(r.year) >= years[0]) };
  }

  async function refresh() {
    s.abort?.abort();
    layer.removeAll();
    if (!s.enabled || !view.extent || !getReleases().length) {
      s.bands = [];
      renderLegend();
      return;
    }
    const abort = (s.abort = new AbortController());
    const n = s.years;
    const extent = view.extent.clone();
    const zoom = Math.max(Math.round(view.zoom), MIN_METADATA_ZOOM);
    let truncated = false;
    const latestYear = Number(getReleases()[0].year);
    s.span = `${latestYear - n + 1}–${latestYear}`;
    s.bands = [];
    setStatus("正在找出视野内换过影像的期次…", "busy");
    let years;
    let releases;
    try {
      ({ years, releases } = await releasesToQuery(n, extent, zoom, abort.signal));
    } catch (err) {
      if (abort === s.abort && !abort.signal.aborted) setStatus(`查询失败：${err.message}`, "error");
      return;
    }
    if (abort !== s.abort) return;
    setStatus(`正在查询 ${releases.length} 期影像的拍摄范围 0 / ${releases.length}`, "busy");

    // Footprints captured in each year, from every queried release that still shows them.
    const byYear = new Map(years.map((y) => [y, []]));
    const clipExtent = extent.expand(1.02);
    let next = 0;
    let done = 0;
    const worker = async () => {
      while (next < releases.length) {
        const release = releases[next++];
        const result = await queryFootprints(release, extent, zoom, view.resolution * 2, abort.signal);
        truncated ||= result.truncated;
        const { features } = result;
        for (const f of features) {
          const year = Number(f.date?.slice(0, 4));
          if (!byYear.has(year)) continue;
          const clipped = clipOperator.execute(new Polygon({ rings: f.rings, spatialReference: view.spatialReference }), clipExtent);
          if (!isEmpty(clipped)) byYear.get(year).push(clipped);
        }
        if (abort === s.abort) setStatus(`正在查询 ${releases.length} 期影像的拍摄范围 ${++done} / ${releases.length}`, "busy");
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(QUERY_WORKERS, releases.length) }, worker));
    } catch (err) {
      if (abort === s.abort && !abort.signal.aborted) setStatus(`查询失败：${err.message}`, "error");
      return;
    }
    if (abort !== s.abort) return;

    // atLeast[k] is the area updated in at least k of the years.
    const atLeast = new Array(n + 2).fill(null);
    for (const year of years) {
      const parts = byYear.get(year);
      if (!parts.length) continue;
      const area = unionOperator.executeMany(parts);
      if (isEmpty(area)) continue;
      for (let k = n; k >= 1; k--) {
        const reached = k === 1 ? area : atLeast[k - 1] && intersectionOperator.execute(atLeast[k - 1], area);
        if (isEmpty(reached)) continue;
        atLeast[k] = atLeast[k] ? unionOperator.execute(atLeast[k], reached) : reached;
      }
    }

    const viewArea = extent.width * extent.height;
    const graphics = [];
    const bands = [];
    for (let k = 1; k <= n; k++) {
      if (isEmpty(atLeast[k])) continue;
      const band = isEmpty(atLeast[k + 1]) ? atLeast[k] : differenceOperator.execute(atLeast[k], atLeast[k + 1]);
      if (isEmpty(band)) continue;
      const color = bandColor(k, n);
      const every = k === n;
      graphics.push(
        new Graphic({
          geometry: band,
          symbol: {
            type: "simple-fill",
            color: [...color, every ? 0.4 : 0.14 + (0.18 * (k - 1)) / Math.max(1, n - 1)],
            outline: { color: [...color, every ? 1 : 0.7], width: every ? 3 : 1 },
          },
        }),
      );
      bands.push({ k, share: Math.min(1, Math.abs(areaOperator.execute(band)) / viewArea) });
    }
    layer.addMany(graphics);
    s.bands = bands.reverse();
    const every = s.bands.find((b) => b.k === n);
    setStatus(
      (every
        ? `视野内约 ${(every.share * 100).toFixed(1)}% 的范围 ${s.span} 每年都有新拍摄的影像`
        : s.bands.length
          ? `视野内没有每年都更新的区域（${s.span}）`
          : `视野内 ${s.span} 没有新拍摄的影像`) + (truncated ? "。范围太大，部分拍摄记录被截断，放大地图可更准确" : ""),
    );
  }

  return {
    setEnabled(on) {
      s.enabled = on;
      layer.visible = on;
      refresh();
    },
    setYears(n) {
      s.years = Math.min(MAX_YEARS, Math.max(MIN_YEARS, n));
      refresh();
    },
    refresh() {
      if (s.enabled) refresh();
    },
  };
}
