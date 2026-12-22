// Compares what the Wayback releases contain inside an area, based on their capture metadata.

import { queryFootprints, getReleaseLevelsInExtent } from "./wayback.js";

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
 * @property {number} level       zoom level whose tiles of this release were queried
 * @property {Capture[]|null} captures largest first; null when the query failed
 */

/** @param {{Polygon: any, clipOperator: any, intersectionOperator: any, areaOperator: any, unionOperator: any}} sdk ArcGIS modules used for the geometry */
export function createRegionAnalyzer({ Polygon, clipOperator, intersectionOperator, areaOperator, unionOperator }) {
  const cache = new Map();

  /** `region` is an Extent, or a Polygon for a rotated frame, whose area the geometry engine works out. */
  function summarize(features, region) {
    const total = typeof region.width === "number" ? region.width * region.height : Math.abs(areaOperator.execute(region));
    const byKey = new Map();
    for (const f of features) {
      const polygon = new Polygon({ rings: f.rings, spatialReference: { wkid: 3857 } });
      // clipOperator only takes an Extent; a rotated frame needs a polygon intersection.
      const clipped = typeof region.width === "number" ? clipOperator.execute(polygon, region) : intersectionOperator.execute(polygon, region);
      if (!clipped) continue;
      const key = `${f.date}|${f.provider}|${f.resolution}`;
      const capture = byKey.get(key) ?? { key, date: f.date, provider: f.provider, resolution: f.resolution, parts: [] };
      capture.parts.push(clipped);
      byKey.set(key, capture);
    }
    // One capture can come as overlapping polygons; adding their areas would count the overlap twice.
    const captures = [];
    for (const { parts, ...capture } of byKey.values()) {
      const area = parts.length > 1 ? unionOperator.executeMany(parts) : parts[0];
      const share = Math.min(1, Math.abs(areaOperator.execute(area)) / total);
      if (share >= MIN_SHARE) captures.push({ ...capture, share });
    }
    return captures.sort((a, b) => b.share - a.share);
  }

  function capturesIn(release, extent, level, generalize, signal, region) {
    const { xmin, ymin, xmax, ymax } = extent;
    // A rotated region shares its bounding box with others, so its corners are part of the key.
    const shape = region.width === undefined ? `|${region.rings[0].flat().map(Math.round).join(",")}` : "";
    const key = [release.releaseNum, level, xmin, ymin, xmax, ymax].map((v) => Math.round(v)).join("|") + shape;
    if (!cache.has(key)) {
      const promise = queryFootprints(release, extent, level, generalize, signal).then(({ features }) =>
        summarize(features, region),
      );
      promise.catch(() => cache.delete(key));
      cache.set(key, promise);
    }
    return cache.get(key);
  }

  /**
   * Queries the captures of every (release, level) pair inside `extent`.
   * @param {Array<{release: import("./wayback.js").Release, level: number}>} jobs
   * @param {import("@arcgis/core/geometry/Extent").default} extent Web Mercator
   * @param {number} generalize metres
   * @returns {Promise<ReleaseCaptures[]>} in the order of `jobs`
   */
  async function analyze(jobs, extent, generalize, { signal, onProgress, region = extent } = {}) {
    const results = new Array(jobs.length);
    let next = 0;
    let done = 0;
    async function worker() {
      while (next < jobs.length) {
        const i = next++;
        const { release, level } = jobs[i];
        try {
          results[i] = { release, level, captures: await capturesIn(release, extent, level, generalize, signal, region) };
        } catch (err) {
          if (signal?.aborted) throw err;
          console.warn(`footprints of ${release.releaseNum} at ${level} failed:`, err?.message ?? err);
          results[i] = { release, level, captures: null };
        }
        onProgress?.(++done, jobs.length);
      }
    }
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    return results;
  }

  /**
   * Finds every release with its own tiles inside `extent` at every level (fast tilemap requests), then
   * reads the capture metadata of each (release, level) pair. Old releases answer slowly, so only the
   * pairs that actually carry tiles are queried.
   * @param {(phase: "tiles"|"metadata", done: number, total?: number) => void} [onProgress]
   * @returns {Promise<{results: ReleaseCaptures[], level: number}>} results newest first; level is the deepest with tiles
   */
  async function analyzeArea(releases, extent, generalize, { signal, onProgress, region } = {}) {
    let requests = 0;
    const entries = await getReleaseLevelsInExtent(releases, extent, {
      signal,
      onRequest: () => onProgress?.("tiles", ++requests),
    });
    const jobs = entries.flatMap(({ release, levels }) => levels.map((level) => ({ release, level })));
    const results = await analyze(jobs, extent, generalize, {
      signal,
      region,
      onProgress: (done, total) => onProgress?.("metadata", done, total),
    });
    const level = jobs.reduce((deepest, j) => Math.max(deepest, j.level), 0);
    return { results, level };
  }

  return { analyze, analyzeArea };
}

const signature = (captures) => [...new Set(captures.map((c) => c.date ?? "?"))].sort().join(";");

// Of two results showing the same captures, the one drawn from the finer level is the better picture.
const finer = (a, b) => {
  if (a.level !== b.level) return a.level > b.level;
  return (a.captures[0].resolution ?? Infinity) < (b.captures[0].resolution ?? Infinity);
};

/**
 * One result per distinct imagery inside the area, ordered by capture date (oldest first). Results with the
 * same captures are merged into the one drawn from the finest level, else the newest release.
 * @param {ReleaseCaptures[]} results newest first
 * @returns {ReleaseCaptures[]}
 */
export function captureChanges(results) {
  const bySignature = new Map();
  for (const result of results) {
    if (!result.captures?.length) continue;
    const sig = signature(result.captures);
    const kept = bySignature.get(sig);
    if (!kept || finer(result, kept)) bySignature.set(sig, result);
  }
  const mainDate = (r) => r.captures[0].date ?? "";
  return [...bySignature.values()].sort(
    (a, b) => mainDate(a).localeCompare(mainDate(b)) || a.release.date.localeCompare(b.release.date),
  );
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
