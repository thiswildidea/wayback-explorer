// Data access for Esri World Imagery Wayback (public, no API key required).

const CONFIG_URL =
  "https://s3-us-west-2.amazonaws.com/config.maptiles.arcgis.com/waybackconfig.json";
const TILEMAP_URL =
  "https://wayback.maptiles.arcgis.com/arcgis/rest/services/World_Imagery/MapServer/tilemap";

// The metadata services publish one sub-layer per resolution: layer 0 matches zoom 23, layer 13 matches zoom 10.
const METADATA_MAX_ZOOM = 23;
const METADATA_LAYER_COUNT = 14;
// How many coarser metadata layers to try when the requested zoom is beyond the imagery's deepest level.
const METADATA_MAX_FALLBACK = 5;
const TILEMAP_MAX_ZOOM = 23;

/**
 * @typedef {Object} Release
 * @property {number} releaseNum
 * @property {string} date        YYYY-MM-DD
 * @property {string} year
 * @property {string} url         WebTileLayer url template
 * @property {string} metadataUrl
 * @property {string} itemId
 */

/** @returns {Promise<Release[]>} newest first */
export async function loadReleases() {
  const res = await fetch(CONFIG_URL);
  if (!res.ok) throw new Error(`Wayback config HTTP ${res.status}`);
  const config = await res.json();

  const releases = [];
  for (const [key, item] of Object.entries(config)) {
    const match = /(\d{4}-\d{2}-\d{2})/.exec(item.itemTitle || "");
    if (!match) continue;
    releases.push({
      releaseNum: Number(key),
      date: match[1],
      year: match[1].slice(0, 4),
      url: item.itemURL,
      metadataUrl: item.metadataLayerUrl,
      itemId: item.itemID,
    });
  }
  releases.sort((a, b) => b.date.localeCompare(a.date) || b.releaseNum - a.releaseNum);
  return releases;
}

/** URL of one tile of a release; the server redirects to the release the tile really comes from. */
export function tileUrl(release, level, row, col) {
  return release.url.replace("{level}", level).replace("{row}", row).replace("{col}", col);
}

/**
 * The release a tile really shows when `release` is the one displayed: where `release` has no tile of its own,
 * the tilemap names the older release it is taken from ("select"). Returns `release` itself when it has its own.
 */
export async function tileSourceRelease(releases, release, z, row, col, signal) {
  const res = await fetchTile(`${TILEMAP_URL}/${release.releaseNum}/${z}/${row}/${col}`, { signal });
  if (!res.ok) throw new Error(`Tilemap HTTP ${res.status}`);
  const tilemap = await res.json();
  const num = tilemap.select?.[0];
  return releases.find((r) => r.releaseNum === num) ?? release;
}

function lonLatToTile(lon, lat, z) {
  const n = 2 ** z;
  const latRad = (Math.max(Math.min(lat, 85.0511), -85.0511) * Math.PI) / 180;
  const col = Math.floor(((lon + 180) / 360) * n);
  const row = Math.floor(((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n);
  return { col: Math.min(Math.max(col, 0), n - 1), row: Math.min(Math.max(row, 0), n - 1) };
}

const localChangeCache = new Map();

/**
 * Returns the releases whose imagery actually differs at the given location.
 * Where the imagery does not reach the requested zoom, the map shows the deepest available level
 * magnified, so the analysis falls back to that level too.
 *
 * @param {Release[]} releases newest first
 * @returns {Promise<{releases: Release[], level: number}>} releases newest first; level actually analysed
 */
export async function getLocalChangeReleases(releases, lon, lat, zoom) {
  for (let z = Math.max(0, Math.min(TILEMAP_MAX_ZOOM, Math.round(zoom))); z >= 0; z--) {
    const found = await localChangesAtLevel(releases, lon, lat, z);
    if (found.length) return { releases: found, level: z };
  }
  return { releases: [], level: 0 };
}

/**
 * The tilemap endpoint reports, for a release, which release the tile was really taken from ("select"),
 * so we hop from the newest release straight to the next distinct one instead of probing every release.
 */
async function localChangesAtLevel(releases, lon, lat, z) {
  const { col, row } = lonLatToTile(lon, lat, z);
  const key = `${z}/${row}/${col}`;
  if (localChangeCache.has(key)) return localChangeCache.get(key);

  const indexByNum = new Map(releases.map((r, i) => [r.releaseNum, i]));
  const result = [];
  let i = 0;
  while (i < releases.length) {
    const { releaseNum } = releases[i];
    const res = await fetchTile(`${TILEMAP_URL}/${releaseNum}/${z}/${row}/${col}`);
    if (!res.ok) break;
    const tilemap = await res.json();
    if (!tilemap.data || !tilemap.data[0]) break;

    const selected = tilemap.select && tilemap.select[0] ? tilemap.select[0] : releaseNum;
    const j = indexByNum.get(selected);
    if (j === undefined || j < i) {
      result.push(releases[i]);
      i += 1;
    } else {
      result.push(releases[j]);
      i = j + 1;
    }
  }

  const distinct = await dropRepublishedTiles(result, z, row, col);
  localChangeCache.set(key, distinct);
  return distinct;
}

const TILE_HASH_WORKERS = 6;

/**
 * The tilemap sometimes marks a tile as regenerated in a release while its bytes equal the previous
 * release's. Of each run of neighbouring releases with an identical tile, keeps the earliest one.
 * A tile that cannot be read counts as different, so nothing is dropped on doubt.
 *
 * @param {Release[]} changed newest first
 * @returns {Promise<Release[]>} newest first
 */
async function dropRepublishedTiles(changed, z, row, col) {
  const hashes = new Array(changed.length).fill(null);
  let next = 0;
  const worker = async () => {
    while (next < changed.length) {
      const i = next++;
      try {
        const res = await fetchTile(tileUrl(changed[i], z, row, col));
        if (!res.ok) continue;
        const digest = await crypto.subtle.digest("SHA-1", await res.arrayBuffer());
        hashes[i] = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
      } catch {
        // Unknown content counts as different.
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(TILE_HASH_WORKERS, changed.length) }, worker));

  const kept = [];
  for (let i = changed.length - 1; i >= 0; i--) {
    const previous = i + 1 < changed.length ? hashes[i + 1] : null;
    if (hashes[i] === null || hashes[i] !== previous) kept.push(changed[i]);
  }
  return kept.reverse();
}

const ORIGIN = 20037508.342789244;
const TILEMAP_MAX_BLOCK = 32;

function tileRange(extent, z) {
  const n = 2 ** z;
  const col = (x) => Math.min(n - 1, Math.max(0, Math.floor(((x + ORIGIN) / (2 * ORIGIN)) * n)));
  const row = (y) => Math.min(n - 1, Math.max(0, Math.floor(((ORIGIN - y) / (2 * ORIGIN)) * n)));
  return { c0: col(extent.xmin), c1: col(extent.xmax - 1e-6), r0: row(extent.ymax), r1: row(extent.ymin + 1e-6) };
}

// Every zoom level the video and download analysis looks at: from the finest imagery down to the
// coarsest level that still carries old captures.
export const SCAN_FINEST = 21;
export const SCAN_COARSEST = 17;

/**
 * Records, into `owned`, which releases supplied tiles of the block at level `z`, and at which level.
 * One request answers a whole block, and the next request jumps straight to the newest release still
 * worth asking. A tile counts for the release it was really taken from ("select"), so an inherited tile
 * is never credited to the release that merely displays it.
 * @param {Map<number, Set<number>>} owned release index -> levels where it has tiles of its own
 */
async function recordOwnTilesInBlock(releases, indexByNum, z, block, signal, onRequest, owned) {
  let i = 0;
  while (i < releases.length) {
    const { releaseNum } = releases[i];
    const url = `${TILEMAP_URL}/${releaseNum}/${z}/${block.row}/${block.col}/${block.width}/${block.height}`;
    const res = await fetchTile(url, { signal });
    if (!res.ok) throw new Error(`Tilemap HTTP ${res.status}`);
    const tilemap = await res.json();
    onRequest?.();
    let next = Infinity;
    (tilemap.data || []).forEach((hasTile, k) => {
      if (!hasTile) return;
      let j = indexByNum.get((tilemap.select && tilemap.select[k]) || releaseNum);
      if (j === undefined || j < i) j = i;
      if (!owned.has(j)) owned.set(j, new Set());
      owned.get(j).add(z);
      next = Math.min(next, j + 1);
    });
    if (next === Infinity) break;
    i = next;
  }
}

/**
 * Every release that has tiles of its own inside a Web Mercator extent, at every level from SCAN_FINEST
 * down to SCAN_COARSEST. Old releases often only have their own tiles at coarse levels, so each level is
 * scanned; a release's levels say where its imagery is actually its own rather than inherited.
 *
 * @param {Release[]} releases newest first
 * @returns {Promise<Array<{release: Release, levels: number[]}>>} newest first; levels finest first
 */
export async function getReleaseLevelsInExtent(releases, extent, { signal, onRequest } = {}) {
  const indexByNum = new Map(releases.map((r, i) => [r.releaseNum, i]));
  const owned = new Map();

  async function scanLevel(z) {
    const { c0, c1, r0, r1 } = tileRange(extent, z);
    for (let row = r0; row <= r1; row += TILEMAP_MAX_BLOCK) {
      for (let col = c0; col <= c1; col += TILEMAP_MAX_BLOCK) {
        const block = {
          row,
          col,
          width: Math.min(TILEMAP_MAX_BLOCK, c1 - col + 1),
          height: Math.min(TILEMAP_MAX_BLOCK, r1 - row + 1),
        };
        await recordOwnTilesInBlock(releases, indexByNum, z, block, signal, onRequest, owned);
      }
    }
  }

  const levels = [];
  for (let z = SCAN_FINEST; z >= SCAN_COARSEST; z--) levels.push(z);
  await Promise.all(levels.map(scanLevel));
  return [...owned.entries()]
    .sort(([a], [b]) => a - b)
    .map(([j, zs]) => ({ release: releases[j], levels: [...zs].sort((a, b) => b - a) }));
}

/**
 * Releases whose tiles changed inside an extent, newest first, plus the deepest level that has tiles.
 * Thin wrapper over getReleaseLevelsInExtent for callers that only need the releases.
 */
export async function getChangedReleasesInExtent(releases, extent, zoom, opts = {}) {
  const entries = await getReleaseLevelsInExtent(releases, extent, opts);
  const deepest = Math.max(SCAN_COARSEST, ...entries.flatMap((e) => e.levels));
  return { releases: entries.map((e) => e.release), level: entries.length ? deepest : Math.round(zoom) };
}

/**
 * @typedef {Object} CaptureInfo
 * @property {string|null} date  YYYY-MM-DD capture date
 * @property {string} provider
 * @property {number|null} resolution metres
 * @property {number|null} accuracy   metres
 */

function metadataLayerId(zoom) {
  return Math.max(0, Math.min(METADATA_LAYER_COUNT - 1, METADATA_MAX_ZOOM - Math.round(zoom)));
}

/** @returns {CaptureInfo} */
function parseCaptureInfo(attrs) {
  // 99999 is the service's "unknown" marker for resolution and accuracy.
  const valid = (v) => (typeof v === "number" && v > 0 && v < 99999 ? Math.round(v * 100) / 100 : null);
  return {
    date: attrs.SRC_DATE2 ? new Date(attrs.SRC_DATE2).toISOString().slice(0, 10) : null,
    provider: attrs.NICE_DESC || attrs.NICE_NAME || "未知",
    resolution: valid(attrs.SRC_RES),
    accuracy: valid(attrs.SRC_ACC),
  };
}

// Pauses before each retry of a metadata query that failed for a transient reason.
const METADATA_RETRY_DELAYS_MS = [400, 1200];

/**
 * Fetches JSON from a metadata service. Network errors, server errors and service error replies are retried
 * after a short pause, since many queries run at once and the odd one is dropped; aborts are not retried.
 */
async function fetchMetadataJson(url, signal) {
  for (let attempt = 0; ; attempt++) {
    let error;
    try {
      const res = await fetch(url, { signal });
      if (!res.ok) {
        error = new Error(`Metadata HTTP ${res.status}`);
      } else {
        const json = await res.json();
        if (!json.error) return json;
        error = new Error(json.error.message || "Metadata query failed");
      }
    } catch (err) {
      if (signal?.aborted) throw err;
      error = err;
    }
    if (attempt >= METADATA_RETRY_DELAYS_MS.length) throw error;
    await new Promise((resolve) => setTimeout(resolve, METADATA_RETRY_DELAYS_MS[attempt]));
  }
}

// Pauses before each retry of a tile or tilemap request that failed for a transient reason.
const TILE_RETRY_DELAYS_MS = [400, 1200];

/**
 * fetch() for tiles and tilemaps. A network error or a server error (5xx, 429) is retried after a short pause,
 * since a stalled request is common when many are in flight. Any other reply, including "no tile here" (404),
 * is returned as it is for the caller to judge; aborts are not retried.
 */
export async function fetchTile(url, options = {}) {
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(url, options);
    } catch (err) {
      if (options.signal?.aborted || attempt >= TILE_RETRY_DELAYS_MS.length) throw err;
      await new Promise((resolve) => setTimeout(resolve, TILE_RETRY_DELAYS_MS[attempt]));
      continue;
    }
    const transient = res.status >= 500 || res.status === 429;
    if (!transient || attempt >= TILE_RETRY_DELAYS_MS.length) return res;
    await new Promise((resolve) => setTimeout(resolve, TILE_RETRY_DELAYS_MS[attempt]));
  }
}

/**
 * Queries the metadata layer for `zoom`, stepping to coarser layers while nothing is found, because beyond
 * the imagery's deepest level the map magnifies the coarser tiles.
 * @returns {Promise<{json: Object, level: number}>} level is the zoom level the answer describes
 */
async function queryMetadataLayer(release, zoom, params, signal) {
  const query = new URLSearchParams({
    f: "json",
    spatialRel: "esriSpatialRelIntersects",
    outFields: "SRC_DATE2,SRC_RES,SRC_ACC,NICE_DESC,NICE_NAME",
    ...params,
  });
  const first = metadataLayerId(zoom);
  const last = Math.min(METADATA_LAYER_COUNT - 1, first + METADATA_MAX_FALLBACK);
  for (let layerId = first; ; layerId++) {
    const json = await fetchMetadataJson(`${release.metadataUrl}/${layerId}/query?${query}`, signal);
    if ((json.features && json.features.length) || layerId >= last) {
      return { json, level: METADATA_MAX_ZOOM - layerId };
    }
  }
}

/**
 * Queries capture metadata for the imagery shown by a release at a Web Mercator point.
 * @returns {Promise<(CaptureInfo & {level: number})|null>}
 */
export async function queryMetadata(release, x, y, zoom) {
  const { json, level } = await queryMetadataLayer(release, zoom, {
    geometry: JSON.stringify({ x, y, spatialReference: { wkid: 102100 } }),
    geometryType: "esriGeometryPoint",
    returnGeometry: "false",
  });
  const attrs = json.features && json.features[0] && json.features[0].attributes;
  return attrs ? { ...parseCaptureInfo(attrs), level } : null;
}

/**
 * Queries the capture footprints that make up a release inside a Web Mercator extent.
 * @param {{xmin:number, ymin:number, xmax:number, ymax:number}} extent
 * @param {number} generalize max allowable offset in metres, usually one screen pixel
 * @param {AbortSignal} [signal]
 * @returns {Promise<{features: Array<CaptureInfo & {rings: number[][][]}>, truncated: boolean, level: number}>}
 */
export async function queryFootprints(release, extent, zoom, generalize, signal) {
  const { xmin, ymin, xmax, ymax } = extent;
  const { json, level } = await queryMetadataLayer(
    release,
    zoom,
    {
      geometry: JSON.stringify({ xmin, ymin, xmax, ymax, spatialReference: { wkid: 102100 } }),
      geometryType: "esriGeometryEnvelope",
      inSR: "102100",
      outSR: "102100",
      returnGeometry: "true",
      maxAllowableOffset: String(Math.max(1, Math.round(generalize))),
    },
    signal,
  );
  return {
    features: (json.features || [])
      .filter((f) => f.geometry && f.geometry.rings)
      .map((f) => ({ ...parseCaptureInfo(f.attributes), rings: f.geometry.rings })),
    truncated: Boolean(json.exceededTransferLimit),
    level,
  };
}
