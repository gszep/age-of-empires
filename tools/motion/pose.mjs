/**
 * Pixel-only heuristic for an isolated BLUE unit near a selection ring.
 * Input is display-space RGBA (Buffer or Uint8ClampedArray); point is the
 * synchronous pixel centre returned by locateRing, NOT scene coordinates.
 * No annotations, history, assets or Node APIs are used here.
 *
 * This measures changing blue clothing shape, not walking semantics or fidelity.
 * A turn, occlusion or zoom can also change it; uncoloured limb motion can be
 * missed. Blue scenery/overlapping units are outside the isolated-unit contract.
 */
const COLS = 16, ROWS = 20, VERSION = 1;

/** Return a compact, translation-aligned silhouette descriptor, or null. */
export function samplePose(data, width, height, point, rx = 24) {
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y) ||
      !Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 ||
      data?.length !== width * height * 4 || !Number.isFinite(rx) || rx < 3) return null;
  const cx = Math.round(point.x), cy = Math.round(point.y), radius = Math.ceil(rx);
  // The ring is at the feet; do not centre the crop on the torso or rescale
  // from protocol coordinates. Require a complete crop rather than padding it.
  const left = cx - radius, right = cx + radius;
  const top = cy - Math.ceil(rx * 1.5), bottom = cy + Math.ceil(rx * 0.5);
  if (left < 0 || top < 0 || right >= width || bottom >= height) return null;

  const pixels = [];
  let mass = 0, mx = 0, my = 0, strong = 0;
  for (let y = top; y <= bottom; y++) for (let x = left; x <= right; x++) {
    const i = (y * width + x) * 4;
    const r = data[i], g = data[i + 1], b = data[i + 2];
    if (data[i + 3] < 200 || b < 55) continue;
    // Blue excess, not generic saturation: brown furrows and green grass are
    // saturated too. Soft weights reduce chroma/compression threshold chatter.
    const weight = Math.max(0, Math.min(1, (b - Math.max(r, g) - 4) / 80));
    if (!weight) continue;
    if (x === left || x === right || y === top || y === bottom) return null;
    pixels.push([x, y, weight]);
    mass += weight; mx += x * weight; my += y * weight;
    if (weight >= 0.5) strong++;
  }
  if (mass < 6 || strong < 4 || pixels.length > (right - left) * (bottom - top) * 0.35) return null;
  mx /= mass; my /= mass;

  // A small spatial histogram preserves shape rather than just moments.
  // Bilinear splatting and foreground-centroid alignment absorb pixel jitter
  // and whole-sprite translation WITHOUT counting terrain or ring motion.
  const bins = new Float32Array(COLS * ROWS), cell = rx / 12;
  for (const [x, y, weight] of pixels) {
    const gx = (x - mx) / cell + (COLS - 1) / 2;
    const gy = (y - my) / cell + (ROWS - 1) / 2;
    const ix = Math.floor(gx), iy = Math.floor(gy), fx = gx - ix, fy = gy - iy;
    if (ix < 0 || iy < 0 || ix + 1 >= COLS || iy + 1 >= ROWS) return null;
    bins[iy * COLS + ix] += weight * (1 - fx) * (1 - fy) / mass;
    bins[iy * COLS + ix + 1] += weight * fx * (1 - fy) / mass;
    bins[(iy + 1) * COLS + ix] += weight * (1 - fx) * fy / mass;
    bins[(iy + 1) * COLS + ix + 1] += weight * fx * fy / mass;
  }
  return { version: VERSION, rx, bins };
}

/**
 * Total-variation distance [0, 1]; null means unavailable, NEVER unchanged.
 * At the #350 fixture's 480x280 / rx=24 / 10fps, compare pairs within a short
 * window (up to 0.8 s), looking for repeated distances >0.30. Adjacent frames
 * can alias the gait; >0.15 on adjacent frames also fires on codec noise in
 * translated frozen controls and is NOT a reliable animation threshold.
 * This is a fixture-scale heuristic, not a universal activity classifier.
 */
export function poseChange(a, b) {
  const valid = d => d?.version === VERSION && Number.isFinite(d.rx) && d.rx >= 3 &&
    (Array.isArray(d.bins) || d.bins instanceof Float32Array) &&
    d.bins.length === COLS * ROWS && Array.from(d.bins).every(v => Number.isFinite(v) && v >= 0) &&
    Math.abs(d.bins.reduce((sum, v) => sum + v, 0) - 1) < 0.001;
  if (!valid(a) || !valid(b) || a.rx !== b.rx) return null;
  let difference = 0;
  for (let i = 0; i < a.bins.length; i++) difference += Math.abs(a.bins[i] - b.bins[i]);
  return Math.min(1, difference / 2);
}
