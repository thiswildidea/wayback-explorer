// Stitches the Wayback tiles covering an area into one georeferenced GeoTIFF.

import { tileUrl, fetchTile } from "./wayback.js";
import { createGeoTiff } from "./geotiff.js";

const ORIGIN = 20037508.342789244;
const TILE = 256;
// Where a level has no tile, magnify an ancestor instead, up to this many levels up.
const MAX_ANCESTORS = 5;
const WORKERS = 6;

/**
 * @typedef {Object} PixelGrid
 * @property {number} level
 * @property {number} pixelSize  metres per pixel in Web Mercator
 * @property {number} x0         first pixel column at this level
 * @property {number} y0         first pixel row at this level
 * @property {number} width
 * @property {number} height
 * @property {number} tiles      tiles to fetch
 * @property {number} originX    Web Mercator x of the top-left corner
 * @property {number} originY
 */

/** The whole-pixel grid at `level` that covers a Web Mercator extent. @returns {PixelGrid} */
export function pixelGrid(extent, level) {
  const pixelSize = (2 * ORIGIN) / (TILE * 2 ** level);
  const x0 = Math.floor((extent.xmin + ORIGIN) / pixelSize);
  const x1 = Math.ceil((extent.xmax + ORIGIN) / pixelSize);
  const y0 = Math.floor((ORIGIN - extent.ymax) / pixelSize);
  const y1 = Math.ceil((ORIGIN - extent.ymin) / pixelSize);
  const cols = Math.floor((x1 - 1) / TILE) - Math.floor(x0 / TILE) + 1;
  const rows = Math.floor((y1 - 1) / TILE) - Math.floor(y0 / TILE) + 1;
  return {
    level,
    pixelSize,
    x0,
    y0,
    width: x1 - x0,
    height: y1 - y0,
    tiles: cols * rows,
    originX: x0 * pixelSize - ORIGIN,
    originY: ORIGIN - y0 * pixelSize,
  };
}

/** Draws tile (row, col) of `level` into a 256x256 context, magnifying an ancestor if needed. */
async function drawTile(ctx, release, level, row, col, signal) {
  for (let up = 0; up <= MAX_ANCESTORS && up <= level; up++) {
    const res = await fetchTile(tileUrl(release, level - up, row >> up, col >> up), { signal });
    if (!res.ok) continue;
    const bitmap = await createImageBitmap(await res.blob());
    const part = TILE / 2 ** up;
    const srcX = (col - ((col >> up) << up)) * part;
    const srcY = (row - ((row >> up) << up)) * part;
    ctx.drawImage(bitmap, srcX, srcY, part, part, 0, 0, TILE, TILE);
    bitmap.close();
    return true;
  }
  return false;
}

/**
 * Downloads every tile of `release` inside `extent` at `level` and returns them as one GeoTIFF.
 * Tiles that exist at no level are left black.
 * @param {{signal?: AbortSignal, onProgress?: (done: number, total: number) => void}} [opts]
 * @returns {Promise<{blob: Blob, grid: PixelGrid, missing: number}>}
 */
export async function downloadGeoTiff(release, extent, level, { signal, onProgress } = {}) {
  const grid = pixelGrid(extent, level);
  const { bytes, pixelOffset, rowBytes } = createGeoTiff(grid.width, grid.height, grid);
  const x1 = grid.x0 + grid.width;
  const y1 = grid.y0 + grid.height;
  const jobs = [];
  for (let row = Math.floor(grid.y0 / TILE); row <= Math.floor((y1 - 1) / TILE); row++) {
    for (let col = Math.floor(grid.x0 / TILE); col <= Math.floor((x1 - 1) / TILE); col++) jobs.push([row, col]);
  }

  let next = 0;
  let done = 0;
  let missing = 0;
  const worker = async () => {
    const ctx = new OffscreenCanvas(TILE, TILE).getContext("2d", { willReadFrequently: true });
    ctx.imageSmoothingQuality = "high";
    while (next < jobs.length) {
      const [row, col] = jobs[next++];
      ctx.clearRect(0, 0, TILE, TILE);
      if (await drawTile(ctx, release, level, row, col, signal)) {
        // Copy the part of the tile inside the grid, dropping alpha.
        const tx = col * TILE;
        const ty = row * TILE;
        const ix0 = Math.max(tx, grid.x0);
        const iy0 = Math.max(ty, grid.y0);
        const w = Math.min(tx + TILE, x1) - ix0;
        const h = Math.min(ty + TILE, y1) - iy0;
        const rgba = ctx.getImageData(ix0 - tx, iy0 - ty, w, h).data;
        for (let r = 0; r < h; r++) {
          let dst = pixelOffset + (iy0 - grid.y0 + r) * rowBytes + (ix0 - grid.x0) * 3;
          let src = r * w * 4;
          for (let c = 0; c < w; c++, src += 4) {
            bytes[dst++] = rgba[src];
            bytes[dst++] = rgba[src + 1];
            bytes[dst++] = rgba[src + 2];
          }
        }
      } else {
        missing++;
      }
      onProgress?.(++done, jobs.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(WORKERS, jobs.length) }, worker));
  return { blob: new Blob([bytes], { type: "image/tiff" }), grid, missing };
}
