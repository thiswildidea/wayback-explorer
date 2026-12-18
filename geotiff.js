// Minimal GeoTIFF writer: uncompressed 8-bit RGB, georeferenced in Web Mercator (EPSG:3857).

const STRIP_BYTES = 64 * 1024;
// Classic TIFF uses 32-bit offsets.
const MAX_FILE_BYTES = 2 ** 32 - 1;

const SHORT = 3;
const LONG = 4;
const DOUBLE = 12;

/**
 * Lays out a GeoTIFF whose pixels the caller fills in place, so no second copy of the image is needed.
 * @param {number} width
 * @param {number} height
 * @param {{originX: number, originY: number, pixelSize: number}} georef  top-left corner and pixel size in metres
 * @returns {{bytes: Uint8Array, pixelOffset: number, rowBytes: number}} pixel (x, y) starts at pixelOffset + y * rowBytes + x * 3
 */
export function createGeoTiff(width, height, { originX, originY, pixelSize }) {
  const rowBytes = width * 3;
  const rowsPerStrip = Math.max(1, Math.floor(STRIP_BYTES / rowBytes));
  const strips = Math.ceil(height / rowsPerStrip);
  const geoKeys = [
    [1, 1, 0, 4], // directory version, revision, minor revision, key count
    [1024, 0, 1, 1], // GTModelTypeGeoKey: projected
    [1025, 0, 1, 1], // GTRasterTypeGeoKey: pixel is area
    [3072, 0, 1, 3857], // ProjectedCSTypeGeoKey: Web Mercator
    [3076, 0, 1, 9001], // ProjLinearUnitsGeoKey: metre
  ].flat();

  // Values too large for an IFD entry live after the directory.
  const tags = [
    [256, LONG, [width]],
    [257, LONG, [height]],
    [258, SHORT, [8, 8, 8]],
    [259, SHORT, [1]], // no compression
    [262, SHORT, [2]], // RGB
    [273, LONG, new Array(strips).fill(0)], // strip offsets, filled below
    [277, SHORT, [3]],
    [278, LONG, [rowsPerStrip]],
    [279, LONG, Array.from({ length: strips }, (_, i) => Math.min(rowsPerStrip, height - i * rowsPerStrip) * rowBytes)],
    [284, SHORT, [1]], // chunky
    [33550, DOUBLE, [pixelSize, pixelSize, 0]], // ModelPixelScale
    [33922, DOUBLE, [0, 0, 0, originX, originY, 0]], // ModelTiepoint
    [34735, SHORT, geoKeys],
  ];
  const size = { [SHORT]: 2, [LONG]: 4, [DOUBLE]: 8 };
  const ifdOffset = 8;
  const ifdBytes = 2 + tags.length * 12 + 4;
  let extra = ifdOffset + ifdBytes;
  const placed = tags.map(([tag, type, values]) => {
    const bytes = values.length * size[type];
    if (bytes <= 4) return { tag, type, values, offset: null };
    extra += extra % 8; // keep doubles aligned
    const offset = extra;
    extra += bytes;
    return { tag, type, values, offset };
  });
  const pixelOffset = extra + (extra % 8);
  const total = pixelOffset + rowBytes * height;
  if (total > MAX_FILE_BYTES) throw new Error("影像超过 4 GB，请缩小范围或降低级别");

  const stripOffsets = placed.find((p) => p.tag === 273);
  stripOffsets.values = stripOffsets.values.map((_, i) => pixelOffset + i * rowsPerStrip * rowBytes);

  const bytes = new Uint8Array(total);
  const view = new DataView(bytes.buffer);
  view.setUint16(0, 0x4949); // "II", little endian
  view.setUint16(2, 42, true);
  view.setUint32(4, ifdOffset, true);
  view.setUint16(ifdOffset, placed.length, true);
  const write = (type, at, value) => {
    if (type === SHORT) view.setUint16(at, value, true);
    else if (type === LONG) view.setUint32(at, value, true);
    else view.setFloat64(at, value, true);
  };
  placed.forEach(({ tag, type, values, offset }, i) => {
    const entry = ifdOffset + 2 + i * 12;
    view.setUint16(entry, tag, true);
    view.setUint16(entry + 2, type, true);
    view.setUint32(entry + 4, values.length, true);
    if (offset === null) values.forEach((v, k) => write(type, entry + 8 + k * size[type], v));
    else {
      view.setUint32(entry + 8, offset, true);
      values.forEach((v, k) => write(type, offset + k * size[type], v));
    }
  });
  view.setUint32(ifdOffset + 2 + placed.length * 12, 0, true); // no further IFD
  return { bytes, pixelOffset, rowBytes };
}
