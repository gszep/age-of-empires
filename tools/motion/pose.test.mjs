import { describe, it, expect } from 'vitest';
import { samplePose, poseChange } from './pose.mjs';
import { locateRing } from './track.mjs';

// Portable, deterministic pixels only. Real video evaluation is kept in ignored
// .local/: no sibling worktrees, ffmpeg, annotations or silent early-return tests.
const width = 160, height = 120, point = { x: 80, y: 72 }, threshold = 0.15;
const blue = [100, 120, 200];
function pixel(data, x, y, rgb, alpha = 255) {
  data.set([...rgb, alpha], (y * width + x) * 4);
}
function terrain(phase = 0) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const n = ((x + phase * 3) * 17 + (y - phase) * 13) & 31;
    pixel(data, x, y, (x + phase) % 9 < 4 ? [140 + n, 75 + n, 30 + n] : [70 + n, 110 + n, 35 + n]);
  }
  return data;
}
function circle(data, cx, cy, radius) {
  for (let y = cy - radius; y <= cy + radius; y++) for (let x = cx - radius; x <= cx + radius; x++) {
    if ((x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2) pixel(data, x, y, blue);
  }
}
// Retain the earlier worker's standing/bending shape coverage.
function farmer(data, p = point, bending = false) {
  const cy = p.y - 12;
  if (bending) {
    circle(data, p.x - 2, cy - 2, 2);
    circle(data, p.x + 2, cy + 2, 3);
  } else {
    circle(data, p.x, cy - 4, 3);
    circle(data, p.x, cy + 2, 2);
  }
  circle(data, p.x, cy + 6, 2);
  return data;
}
function ring(data, p) {
  for (let y = p.y - 14; y <= p.y + 14; y++) for (let x = p.x - 26; x <= p.x + 26; x++) {
    if (Math.abs(Math.hypot((x - p.x) / 24, (y - p.y) / 12) - 1) < 0.045) {
      pixel(data, x, y, [255, 255, 255]);
    }
  }
}
function sample(data, p = point) { return samplePose(data, width, height, p); }
function valid(data, p = point) {
  const d = sample(data, p);
  expect(d).not.toBeNull();
  expect(d.bins).toHaveLength(320);
  expect(d.bins.byteLength).toBe(1280);
  expect(poseChange(d, d)).toBe(0);
  return d;
}

describe('samplePose', () => {
  it('rejects null/invalid points, including an unawaited wrapper Promise', () => {
    const frame = farmer(terrain());
    for (const p of [null, {}, { x: NaN, y: 72 }, { x: 80, y: Infinity }, Promise.resolve(point)]) {
      expect(sample(frame, p)).toBeNull();
    }
  });
  it('rejects clipped crops on all four edges', () => {
    for (const p of [{x:2,y:72}, {x:158,y:72}, {x:80,y:2}, {x:80,y:118}]) {
      expect(sample(terrain(), p)).toBeNull();
    }
  });
  it('rejects invalid dimensions, radius and RGBA length', () => {
    const data = farmer(terrain());
    for (const [w,h,r] of [[0,120,24], [160,-1,24], [160.5,120,24], [160,120,NaN], [160,120,2]]) {
      expect(samplePose(data,w,h,point,r)).toBeNull();
    }
    expect(sample(data.subarray(4))).toBeNull();
    expect(sample(null)).toBeNull();
  });
  it('extracts a finite compact descriptor from Buffer and Uint8ClampedArray', () => {
    const frame = farmer(terrain());
    expect(poseChange(valid(frame), valid(Buffer.from(frame)))).toBe(0);
  });
  it('uses the synchronous locateRing pixel centre directly', () => {
    const frame = farmer(terrain()); ring(frame, point);
    const located = locateRing(frame,width,height);
    expect(located).not.toBeNull();
    expect(Math.hypot(located.x-point.x, located.y-point.y)).toBeLessThanOrEqual(1);
    valid(frame, located);
  });
  it('detects standing versus bending above the change threshold', () => {
    expect(poseChange(valid(farmer(terrain())),valid(farmer(terrain(),point,true)))).toBeGreaterThan(threshold);
  });
  it('reports identical frozen shape as zero', () => {
    expect(poseChange(valid(farmer(terrain())),valid(farmer(terrain())))).toBe(0);
  });
  it('absorbs all combinations of one-pixel ring jitter', () => {
    const frame=farmer(terrain()), original=valid(frame);
    for(let y=-1;y<=1;y++) for(let x=-1;x<=1;x++) {
      expect(poseChange(original,valid(frame,{x:point.x+x,y:point.y+y}))).toBe(0);
    }
  });
  it('rejects absent actors on moving saturated brown/green terrain and a white ring', () => {
    for(let i=0;i<9;i++) {
      const frame=terrain(i); ring(frame,point);
      expect(sample(frame)).toBeNull();
    }
  });
  it('rejects a completely blue crop, sparse speckles and transparent blue', () => {
    const frame=terrain();
    for(let y=30;y<100;y++)for(let x=50;x<110;x++) pixel(frame,x,y,blue);
    expect(sample(frame)).toBeNull();
    const noise=terrain();
    for(let i=0;i<3;i++)pixel(noise,point.x+i*5,point.y-10,blue);
    expect(sample(noise)).toBeNull();
    const transparent=farmer(terrain());
    for(let i=3;i<transparent.length;i+=4)transparent[i]=0;
    expect(sample(transparent)).toBeNull();
  });
  it('ignores changing terrain under a fixed sprite', () => {
    expect(poseChange(valid(farmer(terrain(1))),valid(farmer(terrain(23))))).toBe(0);
  });
  it('rejects translated frozen sprites as pose change, with moving terrain and ring jitter', () => {
    const reference=valid(farmer(terrain()));
    const changes=[];
    for(let i=0;i<24;i++) {
      const p={x:50+i*2,y:65+i%7}, frame=terrain(i);
      ring(frame,p);
      farmer(frame,p); // Selection ring is behind the unit, not an occluder.
      const located=locateRing(frame,width,height);
      expect(located).not.toBeNull();
      const jittered={x:located.x+i%3-1,y:located.y+(i+1)%3-1};
      changes.push(poseChange(reference,valid(frame,jittered)));
    }
    expect(changes).toHaveLength(24);
    // Soft weights accumulate at absolute pixel positions: allow only floating
    // arithmetic roundoff, not a perceptual or compression tolerance.
    expect(Math.max(...changes)).toBeLessThan(1e-12);
  });
  it.each([{spread:5,minimum:threshold}, {spread:8,minimum:0.30}])(
    'measures changing stride shapes while translating (spread $spread)', ({spread,minimum}) => {
    const descriptors=[];
    for(let i=0;i<24;i++) {
      const p={x:50+i*2,y:72}, frame=terrain(i);
      ring(frame,p);
      // Torso stays fixed; blue legs alternate spread/narrow poses.
      circle(frame,p.x,p.y-18,3);
      circle(frame,p.x,p.y-12,3);
      circle(frame,p.x-(i%2?spread:1),p.y-5,2);
      circle(frame,p.x+(i%2?spread:1),p.y-5,2);
      const located=locateRing(frame,width,height);
      expect(located).not.toBeNull();
      descriptors.push(valid(frame,located));
    }
    const changes=descriptors.slice(1).map((d,i)=>poseChange(descriptors[i],d));
    expect(changes).toHaveLength(23);
    // Retain sensitivity to small shape changes; only the larger change is
    // required to clear the conservative real-video decision threshold.
    expect(Math.min(...changes)).toBeGreaterThan(minimum);
  });
});

describe('poseChange', () => {
  it('returns null, not zero, when either descriptor is missing or invalid', () => {
    const d=valid(farmer(terrain()));
    for(const bad of [null, {}, {moments:[1,2]}, {...d,bins:[]}, {...d,version:2}, {...d,rx:NaN}]) {
      expect(poseChange(bad,d)).toBeNull();
      expect(poseChange(d,bad)).toBeNull();
    }
  });
  it('rejects non-finite, negative, empty and unnormalised histogram evidence', () => {
    const d=valid(farmer(terrain()));
    for(const value of [NaN, Infinity, -1, 2]) {
      const bins=Array.from(d.bins); bins[0]=value;
      expect(poseChange(d,{...d,bins})).toBeNull();
    }
    expect(poseChange(d,{...d,bins:new Float32Array(320)})).toBeNull();
    expect(poseChange(d,{...d,rx:12})).toBeNull();
  });
  it('is symmetric, bounded and supports a plain array descriptor', () => {
    const a=valid(farmer(terrain())), b=valid(farmer(terrain(),point,true));
    const difference=poseChange(a,b);
    expect(difference).toBe(poseChange(b,a));
    expect(difference).toBeGreaterThanOrEqual(0);
    expect(difference).toBeLessThanOrEqual(1);
    expect(poseChange(a,{...a,bins:Array.from(a.bins)})).toBe(0);
  });
});
