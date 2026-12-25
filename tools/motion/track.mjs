/**
 * Locate a single white, axis-aligned selection ellipse in an RGBA frame.
 * Pure browser JS: no image decoder, scene coordinates, history or Node APIs.
 * rx/ry are the expected semi-axes in pixels. Mild gaps are allowed; a second
 * supported ellipse, a clipped ellipse or insufficient evidence returns null.
 * Confidence is perimeter support/contrast, not a calibrated probability.
 */
export function locateRing(data, width, height, rx = 24, ry = 12) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 ||
      !Number.isFinite(rx) || !Number.isFinite(ry) || rx < 3 || ry < 3 ||
      2 * rx + 3 > width || 2 * ry + 3 > height || data?.length !== width * height * 4) return null;

  const white = new Float32Array(width * height);
  const pixels = [];
  for (let p = 0; p < white.length; p++) {
    const i = p * 4;
    const lo = Math.min(data[i], data[i + 1], data[i + 2]);
    const hi = Math.max(data[i], data[i + 1], data[i + 2]);
    // Chroma-subsampled video mixes the thin white line with coloured terrain:
    // all channels must still be bright, but perfect RGB neutrality is not required.
    const value = Math.max(0, Math.min(1, (lo - 130) / 60)) *
      Math.max(0, Math.min(1, (120 - (hi - lo)) / 50)) * data[i + 3] / 255;
    white[p] = value;
  }
  // Do not let a bright solid panel dominate the candidate budget. Keep only
  // pixels near a darker neighbour; this still retains thick outline edges.
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const p = y * width + x, v = white[p];
    if (v < 0.35) continue;
    if ((x >= 4 && white[p - 4] < v - 0.25) ||
        (x + 4 < width && white[p + 4] < v - 0.25) ||
        (y >= 4 && white[p - 4 * width] < v - 0.25) ||
        (y + 4 < height && white[p + 4 * width] < v - 0.25)) pixels.push(p);
  }
  if (pixels.length < 20) return null;

  // Sparse Hough voting searches the WHOLE frame, not a bright-pixel centroid.
  // Fixed angular samples bound work even on large crops; no all-pixels x
  // all-centres scan. Deduplicate rounded offsets at small radii.
  const points = [], offsets = [], seen = new Set();
  for (let k = 0; k < 96; k++) {
    const a = k * Math.PI / 48, c = Math.cos(a), s = Math.sin(a);
    const x = Math.round(rx * c), y = Math.round(ry * s);
    points.push([x, y, Math.round((rx + 5) * c), Math.round((ry + 5) * s),
      Math.round((rx - 5) * c), Math.round((ry - 5) * s)]);
    const key = `${x},${y}`;
    if (!seen.has(key)) { seen.add(key); offsets.push([x, y]); }
  }
  const votes = new Uint16Array(white.length);
  for (const p of pixels) {
    const x = p % width, y = Math.floor(p / width);
    for (const [dx, dy] of offsets) {
      const cx = x - dx, cy = y - dy;
      if (cx >= 0 && cy >= 0 && cx < width && cy < height) votes[cy * width + cx]++;
    }
  }
  const peaks = [];
  for (let y = 1; y < height - 1; y++) for (let x = 1; x < width - 1; x++) {
    const p = y * width + x, v = votes[p];
    if (v < offsets.length * 0.3) continue;
    let peak = true;
    for (let dy = -1; dy <= 1 && peak; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (votes[p + dy * width + dx] > v) { peak = false; break; }
    }
    if (peak) peaks.push({ x, y, v });
  }
  peaks.sort((a, b) => b.v - a.v);
  const seeds = [];
  for (const p of peaks) {
    if (seeds.every(q => Math.hypot(q.x - p.x, q.y - p.y) > 2)) seeds.push(p);
    // Crowded/unresolved evidence must not silently hide a second ellipse.
    if (seeds.length > 64) return null;
  }
  const at = (x, y) => x >= 0 && y >= 0 && x < width && y < height ? white[y * width + x] : 0;
  const score = (x, y) => {
    let support = 0, contrast = 0;
    const quadrants = [0, 0, 0, 0];
    for (let k = 0; k < points.length; k++) {
      const [dx, dy, ox, oy, ix, iy] = points[k];
      let value = at(x + dx, y + dy);
      // A one-pixel shoulder accommodates antialiasing and fractional centres,
      // without the flat, several-pixel-wide optimum of a binary annulus.
      for (let sy = -1; sy <= 1; sy++) for (let sx = -1; sx <= 1; sx++) {
        value = Math.max(value, at(x + dx + sx, y + dy + sy) * (sx || sy ? 0.8 : 1));
      }
      support += value;
      quadrants[Math.floor(k / 24)] += value;
      contrast += value - (at(x + ox, y + oy) + at(x + ix, y + iy)) / 2;
    }
    return { support: support / 96, contrast: contrast / 96, minQuadrant: Math.min(...quadrants) / 24 };
  };
  const matches = [];
  for (const seed of seeds) {
    let best = null, sumX = 0, sumY = 0, ties = 0;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      const x = seed.x + dx, y = seed.y + dy, s = score(x, y);
      const quality = (s.support + s.contrast) / 2;
      if (!best || quality > best.quality + 1e-7) {
        best = { x, y, ...s, quality }; sumX = x; sumY = y; ties = 1;
      } else if (Math.abs(quality - best.quality) <= 1e-7) {
        sumX += x; sumY += y; ties++;
      }
    }
    best.x = sumX / ties; best.y = sumY / ties;
    if (best.support < 0.62 || best.contrast < 0.45 || best.minQuadrant < 0.25) continue;
    if (matches.every(q => Math.hypot(q.x - best.x, q.y - best.y) > 2)) matches.push(best);
  }
  if (matches.length !== 1) return null;
  const best = matches[0];
  if (best.x - rx < 1 || best.y - ry < 1 || best.x + rx >= width - 1 || best.y + ry >= height - 1) return null;
  return { x: best.x, y: best.y, confidence: Math.max(0, Math.min(1, best.quality)) };
}
