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
    const res = await fetch(`${TILEMAP_URL}/${releaseNum}/${z}/${row}/${col}`);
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

  localChangeCache.set(key, result);
  return result;
}

const ORIGIN = 20037508.342789244;
const TILEMAP_MAX_BLOCK = 32;
// How many levels to step down when the area has no tiles at the requested level.
const TILEMAP_MAX_FALLBACK = 5;

function tileRange(extent, z) {
  const n = 2 ** z;
  const col = (x) => Math.min(n - 1, Math.max(0, Math.floor(((x + ORIGIN) / (2 * ORIGIN)) * n)));
  const row = (y) => Math.min(n - 1, Math.max(0, Math.floor(((ORIGIN - y) / (2 * ORIGIN)) * n)));
  return { c0: col(extent.xmin), c1: col(extent.xmax - 1e-6), r0: row(extent.ymax), r1: row(extent.ymin + 1e-6) };
}

/**
 * Indices of the releases that supplied at least one tile of the block at some point. One request
 * answers a whole block, and the next request jumps straight to the newest release still worth asking.
 */
async function changedReleasesInBlock(releases, indexByNum, z, block, signal, onRequest) {
  const found = new Set();
  let i = 0;
  while (i < releases.length) {
    const { releaseNum } = releases[i];
    const url = `${TILEMAP_URL}/${releaseNum}/${z}/${block.row}/${block.col}/${block.width}/${block.height}`;
    const res = await fetch(url, { signal });
    if (!res.ok) throw new Error(`Tilemap HTTP ${res.status}`);
    const tilemap = await res.json();
    onRequest?.();
    let next = Infinity;
    (tilemap.data || []).forEach((hasTile, k) => {
      if (!hasTile) return;
      let j = indexByNum.get((tilemap.select && tilemap.select[k]) || releaseNum);
      if (j === undefined || j < i) j = i;
      found.add(j);
      next = Math.min(next, j + 1);
    });
    if (next === Infinity) break;
    i = next;
  }
  return found;
}

/**
 * Releases whose tiles changed anywhere inside a Web Mercator extent. Releases in between reuse the
 * tiles of the previous one, so only these need their metadata inspected.
 *
 * @param {Release[]} releases newest first
 * @returns {Promise<{releases: Release[], level: number}>} newest first; level actually scanned
 */
export async function getChangedReleasesInExtent(releases, extent, zoom, { signal, onRequest } = {}) {
  const indexByNum = new Map(releases.map((r, i) => [r.releaseNum, i]));
  const top = Math.max(0, Math.min(TILEMAP_MAX_ZOOM, Math.round(zoom)));
  for (let z = top; z >= Math.max(0, top - TILEMAP_MAX_FALLBACK); z--) {
    const { c0, c1, r0, r1 } = tileRange(extent, z);
    const found = new Set();
    for (let row = r0; row <= r1; row += TILEMAP_MAX_BLOCK) {
      for (let col = c0; col <= c1; col += TILEMAP_MAX_BLOCK) {
        const block = {
          row,
          col,
          width: Math.min(TILEMAP_MAX_BLOCK, c1 - col + 1),
          height: Math.min(TILEMAP_MAX_BLOCK, r1 - row + 1),
        };
        for (const j of await changedReleasesInBlock(releases, indexByNum, z, block, signal, onRequest)) found.add(j);
      }
    }
    if (found.size) return { releases: [...found].sort((a, b) => a - b).map((j) => releases[j]), level: z };
  }
  return { releases: [], level: top };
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
    const res = await fetch(`${release.metadataUrl}/${layerId}/query?${query}`, { signal });
    if (!res.ok) throw new Error(`Metadata HTTP ${res.status}`);
    const json = await res.json();
    if (json.error) throw new Error(json.error.message || "Metadata query failed");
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
