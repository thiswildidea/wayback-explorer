// Compares what the Wayback releases contain inside an area, based on their capture metadata.

import { queryFootprints, getChangedReleasesInExtent } from "./wayback.js";

// Captures covering less than this share of the area are seams and generalisation noise, not real content.
const MIN_SHARE = 0.003;
const CONCURRENCY = 8;

/**
 * @typedef {Object} Capture
 * @property {string} key        date|provider|resolution, identifies one capture
 * @property {string|null} date
 * @property {string} provider
 * @property {number|null} resolution
 * @property {number} share      fraction of the area it covers, 0..1
 */

/**
 * @typedef {Object} ReleaseCaptures
 * @property {import("./wayback.js").Release} release
 * @property {Capture[]|null} captures largest first; null when the query failed
 */

/** @param {{Polygon: any, clipOperator: any, areaOperator: any, intersectionOperator: any}} sdk ArcGIS modules used for the geometry */
export function createRegionAnalyzer({ Polygon, clipOperator, areaOperator, intersectionOperator }) {
  const cache = new Map();

  function summarize(features, extent, clipPolygon) {
    const total = clipPolygon ? Math.abs(areaOperator.execute(clipPolygon)) : extent.width * extent.height;
    if (!total) return [];
    const byKey = new Map();
    for (const f of features) {
      const polygon = new Polygon({ rings: f.rings, spatialReference: { wkid: 3857 } });
      const clipped = clipPolygon ? intersectionOperator.execute(polygon, clipPolygon) : clipOperator.execute(polygon, extent);
      if (!clipped) continue;
      const share = Math.abs(areaOperator.execute(clipped)) / total;
      if (share < MIN_SHARE) continue;
      const key = `${f.date}|${f.provider}|${f.resolution}`;
      const capture = byKey.get(key) ?? { key, date: f.date, provider: f.provider, resolution: f.resolution, share: 0 };
      capture.share += share;
      byKey.set(key, capture);
    }
    return [...byKey.values()].sort((a, b) => b.share - a.share);
  }

  function capturesIn(release, extent, level, generalize, signal, clipPolygon) {
    const { xmin, ymin, xmax, ymax } = extent;
    const shape = clipPolygon ? clipPolygon.rings[0].map((p) => `${Math.round(p[0])},${Math.round(p[1])}`).join(";") : "";
    const key = [release.releaseNum, level, xmin, ymin, xmax, ymax].map((v) => Math.round(v)).join("|") + (shape ? `|${shape}` : "");
    if (!cache.has(key)) {
      const promise = queryFootprints(release, extent, level, generalize, signal).then(({ features }) =>
        summarize(features, extent, clipPolygon),
      );
      promise.catch(() => cache.delete(key));
      cache.set(key, promise);
    }
    return cache.get(key);
  }

  /**
   * Queries every release's captures inside `extent`.
   * @param {import("./wayback.js").Release[]} releases
   * @param {import("@arcgis/core/geometry/Extent").default} extent Web Mercator
   * @param {number} level zoom level whose metadata describes the pixels that will be shown
   * @param {number} generalize metres
   * @returns {Promise<ReleaseCaptures[]>} in the order of `releases`
   */
  async function analyze(releases, extent, level, generalize, { signal, onProgress, clipPolygon } = {}) {
    const results = new Array(releases.length);
    let next = 0;
    let done = 0;
    async function worker() {
      while (next < releases.length) {
        const i = next++;
        try {
          results[i] = {
            release: releases[i],
            captures: await capturesIn(releases[i], extent, level, generalize, signal, clipPolygon),
          };
        } catch (err) {
          if (signal?.aborted) throw err;
          results[i] = { release: releases[i], captures: null };
        }
        onProgress?.(++done, releases.length);
      }
    }
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    return results;
  }

  /**
   * Finds the releases whose tiles changed inside `extent` (fast tilemap requests), then reads the capture
   * metadata of those releases only. Metadata services of old releases can take tens of seconds each,
   * so this is much quicker than querying all of them.
   * @param {(phase: "tiles"|"metadata", done: number, total?: number) => void} [onProgress]
   * @param {import("@arcgis/core/geometry/Polygon").default} [options.clipPolygon] 3D 框选地面多边形，只统计落在里面的瓦片
   * @returns {Promise<{results: ReleaseCaptures[], level: number}>} results newest first
   */
  async function analyzeArea(releases, extent, zoom, generalize, { signal, onProgress, clipPolygon } = {}) {
    let requests = 0;
    const { releases: candidates, level } = await getChangedReleasesInExtent(releases, extent, zoom, {
      signal,
      onRequest: () => onProgress?.("tiles", ++requests),
    });
    const results = await analyze(candidates, extent, level, generalize, {
      signal,
      clipPolygon,
      onProgress: (done, total) => onProgress?.("metadata", done, total),
    });
    return { results, level };
  }

  return { analyze, analyzeArea };
}

const signature = (captures) =>
  captures
    .map((c) => c.key)
    .sort()
    .join(";");

/**
 * Releases at which the set of captures inside the area changed, oldest first. The oldest release with
 * data is always included as the starting point.
 * @param {ReleaseCaptures[]} results newest first
 * @returns {ReleaseCaptures[]}
 */
export function captureChanges(results) {
  const changes = [];
  let previous = null;
  for (let i = results.length - 1; i >= 0; i--) {
    const { captures } = results[i];
    if (!captures || !captures.length) continue;
    const sig = signature(captures);
    if (sig !== previous) changes.push(results[i]);
    previous = sig;
  }
  return changes;
}

/**
 * Every distinct capture seen inside the area, newest capture first, with the release that first carried it.
 * @param {ReleaseCaptures[]} results newest first
 * @returns {Array<Capture & {first: import("./wayback.js").Release}>}
 */
export function distinctCaptures(results) {
  const byKey = new Map();
  for (const { release, captures } of results) {
    for (const c of captures ?? []) {
      const entry = byKey.get(c.key) ?? { ...c };
      entry.first = release;
      entry.share = Math.max(entry.share, c.share);
      byKey.set(c.key, entry);
    }
  }
  return [...byKey.values()].sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""));
}
