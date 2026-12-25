/** Private, offline measurement of two user-selected fixed-camera crops.
 * Decode each image independently; no Lab simulation data is an input. */
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { locateRing } from './track.mjs';
import { samplePose, poseChange } from './pose.mjs';

const width = 480, height = 280, fps = 10, bytes = width * height * 4;

export function measure(points, rx) {
  const hits = points.filter(Boolean);
  const coverage = hits.length / points.length;
  if (points.length < 10 || coverage < .9) throw Error('Insufficient single-ring detections. Check the crop, zoom and selection.');
  // A diameter-relative displacement is independent of the capture scale. Never
  // sum raw frame deltas: even a stationary actor can jitter by a pixel.
  const quantile = (xs, q) => xs.sort((a,b) => a-b)[Math.floor((xs.length - 1) * q)];
  const range = key => quantile(hits.map(p => p[key]), .95) - quantile(hits.map(p => p[key]), .05);
  const dx = range('x'), dy = range('y');
  return { samples: points.length, valid: hits.length, dx, dy,
    horizontalDiameters: dx / (rx * 2), verticalDiameters: dy / rx };
}

// Never borrow a stationary work pose to explain a moving segment. Require
// two above-noise differences inside one 0.8-second window of moving poses.
export function motionEvidence(points, rx, difference = poseChange) {
  const threshold = .30, bouts = [];
  const states = points.map(p => p ? 'no sustained travel' : 'no detection');
  const moving = i => {
    const a = points[i-1], b = points[i];
    if (!a || !b) return false;
    const step = Math.hypot(b.x-a.x,b.y-a.y)/rx;
    return step > .05 && step < 1;
  };
  for (let i=1; i<points.length;) {
    if (!moving(i)) { i++; continue; }
    const start=i;
    while (moving(i)) i++;
    if (i-start<4) continue;
    let hits=0, missing=false;
    for (let j=start; j<i; j++) {
      let pairs=0;
      for (let a=j; a<Math.min(i,j+9); a++) {
        if (points[a].pose == null) { missing=true; break; }
        for (let b=j; b<a; b++) {
          const delta = difference(points[b].pose,points[a].pose);
          if (!Number.isFinite(delta)) missing=true;
          else if (delta>threshold) pairs++;
        }
      }
      hits=Math.max(hits,pairs);
    }
    const status=missing ? 'unscored' : hits>=2 ? 'pose changed' : 'low change';
    states.fill(`moving · ${status}`,start,i);
    bouts.push({start,end:i-1,status});
  }
  return {states,bouts,threshold};
}

async function sample(path, seconds, rx) {
  const ff = spawn('ffmpeg', ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe',
    '-i', resolve(path), '-ss', String(seconds), '-vf', `fps=${fps},scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`,
    '-frames:v', '600', '-an', '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1'],
    { stdio: ['ignore', 'pipe', 'ignore'], timeout: 120_000, killSignal: 'SIGKILL' });
  const done = new Promise(resolve => { ff.once('error', () => resolve(false)); ff.once('close', code => resolve(code === 0)); });
  const points = [], frame = Buffer.alloc(bytes);
  let n = 0;
  try {
    for await (const buf of ff.stdout) {
      let pos = 0;
      while (pos < buf.length) {
        const count = Math.min(buf.length-pos, bytes-n);
        buf.copy(frame, n, pos, pos+count); n += count; pos += count;
        if (n === bytes) {
          const center = locateRing(frame, width, height, rx, rx / 2);
          const pose = center && samplePose(frame, width, height, center, rx);
          points.push(center && { ...center, pose });
          n = 0;
        }
      }
    }
    if (!await done || n) throw Error('Could not decode a complete clip with ffmpeg.');
  } finally { if (ff.exitCode === null && !ff.signalCode) ff.kill('SIGKILL'); }
  return points;
}

export async function compare([left, right, out, t1='0', t2='0', r1='24', r2='24', ...extra]) {
  const offsets = [Number(t1),Number(t2)], radii = [Number(r1),Number(r2)];
  if (!left || !right || !out || extra.length || offsets.some(t => !Number.isFinite(t) || t<0 || t>86400)
    || radii.some(r => !Number.isInteger(r) || r<8 || r>60)) {
    throw Error('Use: compare.mjs A.mp4 B.mp4 NEW_DIR [startA_s startB_s radiusA_px radiusB_px]');
  }
  const a = await sample(left, offsets[0], radii[0]);
  const b = await sample(right, offsets[1], radii[1]);
  const frames = Math.min(a.length,b.length);
  const clips = [a,b].map((data,i) => {
    const points = data.slice(0,frames);
    const label = basename([left,right][i]).replace(/[^a-zA-Z0-9 ._-]/g, '_').slice(0,60);
    const pose = motionEvidence(points, radii[i]);
    const centers = points.map(p => p && {x:p.x,y:p.y,confidence:p.confidence});
    return { points:centers, label, offset: offsets[i], radius: radii[i], metrics: measure(points,radii[i]), pose };
  });
  const result = { width, height, fps, frames, clips };
  const json = JSON.stringify(result);
  mkdirSync(out, {mode:0o700});
  const template = readFileSync(new URL('./report.html', import.meta.url), 'utf8');
  writeFileSync(join(out, 'report.json'), json, {flag:'wx', mode:0o600});
  writeFileSync(join(out, 'index.html'), template.replace('/*METRICS*/null', json), {flag:'wx',mode:0o600});
  console.log(clips.map(c => c.metrics));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try { await compare(process.argv.slice(2)); }
  catch (e) { console.error(e.message); process.exitCode = 1; }
}
