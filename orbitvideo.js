// Captures a 3D video of an area: the camera moves slowly while each release is shown in turn.

export const ORBIT_FPS = 12;

/** Camera moves of the 3D video. "fixed" takes one shot per release; the others film a moving camera. */
export const CAMERA_MOTIONS = {
  orbit: "环绕",
  fixed: "固定视角",
  push: "推近",
  rise: "俯视转倾斜",
};
// A push-in starts this many times farther away than the framed distance.
const PUSH_FROM = 1.8;

const easeInOut = (t) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);

/** Camera heading, tilt and distance factor at progress `u` (0..1) through the whole video. */
function cameraAt(motion, u, { heading, tilt, sweep }) {
  const e = easeInOut(u);
  switch (motion) {
    case "fixed":
      return { heading, tilt, distance: 1 };
    case "push":
      return { heading, tilt, distance: PUSH_FROM + (1 - PUSH_FROM) * e };
    case "rise":
      return { heading, tilt: tilt * e, distance: 1 };
    default:
      return { heading: heading + sweep * (u - 0.5), tilt, distance: 1 };
  }
}
// The picture fills this share of the view, leaving a margin around the edges.
const SCREEN_FILL = 0.9;

/**
 * The part of a view a picture is taken from: the largest rectangle with the output's shape, centred in the
 * view. In 3D the frame is drawn as this same rectangle, so the video shows exactly what the frame covers.
 * `scale` grows or shrinks that rectangle (the user resizes it in 3D), but never past the edges of the view.
 * @returns {{x: number, y: number, width: number, height: number}} in view pixels
 */
export function screenArea(viewWidth, viewHeight, width, height, scale = 1) {
  const ratio = width / height;
  let cw = viewWidth * SCREEN_FILL;
  let ch = cw / ratio;
  if (ch > viewHeight * SCREEN_FILL) {
    ch = viewHeight * SCREEN_FILL;
    cw = ch * ratio;
  }
  const k = Math.min(scale, viewWidth / cw, viewHeight / ch);
  cw *= k;
  ch *= k;
  return {
    x: Math.round((viewWidth - cw) / 2),
    y: Math.round((viewHeight - ch) / 2),
    width: Math.round(cw),
    height: Math.round(ch),
  };
}

// A new release must load completely; never wait longer than this for it.
const RENDER_TIMEOUT_MS = 8000;
// Between shots the camera only turns a few degrees and the scene keeps refining for seconds; waiting
// this long gets the new edges in without making the capture crawl.
const STEP_TIMEOUT_MS = 700;

/**
 * @typedef {Object} OrbitShot
 * @property {Blob} blob     JPEG at the output size
 * @property {number} frame  index of the release in `releases`
 * @property {number} heading camera heading in degrees, for the north arrow
 */

/**
 * @param {Object} opts
 * @param {import("@arcgis/core/views/SceneView").default} opts.view
 * @param {(release: import("./wayback.js").Release) => void} opts.showRelease  puts a release's imagery on the map
 * @param {(view: any, signal: AbortSignal) => Promise<void>} opts.whenRendered resolves once the scene has drawn,
 *   rejects when `signal` aborts
 * @param {import("./wayback.js").Release[]} opts.releases  in video order
 * @param {number} opts.width   output width in pixels
 * @param {number} opts.height
 * @param {number} opts.shotsPerFrame  ignored for the fixed camera, which takes one
 * @param {keyof CAMERA_MOTIONS} [opts.motion]
 * @param {number} [opts.heading]  degrees clockwise from north the camera looks towards, at the middle of an orbit
 * @param {number} opts.tilt    degrees from straight down
 * @param {number} opts.sweep   total degrees the camera turns over the whole orbit
 * @param {AbortSignal} [opts.signal]
 * @param {(done: number, total: number) => void} [opts.onProgress]
 * @returns {Promise<OrbitShot[]>}
 */
export async function captureOrbit({
  view,
  showRelease,
  whenRendered,
  releases,
  width,
  height,
  shotsPerFrame,
  motion = "orbit",
  heading = 0,
  tilt,
  sweep,
  signal,
  onProgress,
  screenScale = 1,
}) {
  if (motion === "fixed") shotsPerFrame = 1;
  // The picture is the screen-parallel frame of the view, so it is taken from the same centred area.
  const area = screenArea(view.width, view.height, width, height, screenScale);
  const total = releases.length * shotsPerFrame;
  const cameraFor = (i) => cameraAt(motion, total > 1 ? i / (total - 1) : 0, { heading, tilt, sweep });
  // The look-at point and distance are the view's own: the frame is centred on the view, at its scale.
  const center = view.center.clone();
  const scale = view.scale;
  await view.goTo({ target: center, scale, tilt, heading }, { animate: false });
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  // Look at the ground itself; with exaggerated terrain sea level can be far below it.
  center.z = await view.map.ground
    .queryElevation(center)
    .then((r) => r.geometry.z ?? 0)
    .catch(() => 0);

  const checkAborted = () => {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  };
  const shots = [];
  for (const [frame, release] of releases.entries()) {
    showRelease(release);
    for (let k = 0; k < shotsPerFrame; k++) {
      checkAborted();
      const camera = cameraFor(shots.length);
      await view.goTo({ center, scale: scale * camera.distance, tilt: camera.tilt, heading: camera.heading }, { animate: false });
      // Abort the wait on timeout, so unfinished waits do not pile up over hundreds of shots, and at
      // once when the capture is cancelled.
      const wait = new AbortController();
      const timer = setTimeout(() => wait.abort(), k === 0 ? RENDER_TIMEOUT_MS : STEP_TIMEOUT_MS);
      const cancel = () => wait.abort();
      signal?.addEventListener("abort", cancel);
      await whenRendered(view, wait.signal).catch(() => {});
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      checkAborted();
      const screenshot = await view.takeScreenshot({ area, width, height, format: "jpg", quality: 92 });
      const blob = await (await fetch(screenshot.dataUrl)).blob();
      shots.push({ blob, frame, heading: camera.heading });
      onProgress?.(shots.length, total);
    }
  }
  return shots;
}
