import { describe, it, expect } from 'vitest';
import { locateRing } from './track.mjs';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

/**
 * Create RGBA data for a 480x280 canvas with a white ellipse ring.
 * Center at (cx, cy) with semi-axes (rx, ry).
 */
function createTestImage(width, height, cx, cy, rx, ry, bgColor = [128, 128, 128, 255]) {
  const data = new Uint8ClampedArray(width * height * 4);

  // Fill with background
  for (let i = 0; i < data.length; i += 4) {
    data[i] = bgColor[0];
    data[i + 1] = bgColor[1];
    data[i + 2] = bgColor[2];
    data[i + 3] = bgColor[3];
  }

  // Draw white ellipse ring (outline)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = (x - cx) / rx;
      const dy = (y - cy) / ry;
      const dist = Math.sqrt(dx * dx + dy * dy);

      // Ring: white where distance is close to 1
      if (Math.abs(dist - 1) < 0.15) {
        const idx = (y * width + x) * 4;
        data[idx] = 255;
        data[idx + 1] = 255;
        data[idx + 2] = 255;
        data[idx + 3] = 255;
      }
    }
  }

  return data;
}

describe('locateRing', () => {
  it('detects perfect centered ellipse ring', () => {
    const data = createTestImage(480, 280, 240, 140, 24, 12);
    const result = locateRing(data, 480, 280, 24, 12);

    expect(result).not.toBeNull();
    expect(Math.abs(result.x - 240)).toBeLessThan(3);
    expect(Math.abs(result.y - 140)).toBeLessThan(3);
    expect(result.confidence).toBeGreaterThan(0.1);
  });

  it('detects ring with offset position', () => {
    const cx = 150, cy = 100;
    const data = createTestImage(480, 280, cx, cy, 24, 12);
    const result = locateRing(data, 480, 280, 24, 12);

    expect(result).not.toBeNull();
    expect(Math.abs(result.x - cx)).toBeLessThan(3);
    expect(Math.abs(result.y - cy)).toBeLessThan(3);
    expect(result.confidence).toBeGreaterThan(0.1);
  });

  it('rejects image with no white ring', () => {
    const data = new Uint8ClampedArray(480 * 280 * 4);
    // Fill with uniform medium gray
    for (let i = 0; i < data.length; i += 4) {
      data[i] = 128;
      data[i + 1] = 128;
      data[i + 2] = 128;
      data[i + 3] = 255;
    }
    const result = locateRing(data, 480, 280, 24, 12);
    expect(result).toBeNull();
  });

  it('detects ellipse with different semi-axes', () => {
    const cx = 240, cy = 140;
    const rx = 30, ry = 15;
    const data = createTestImage(480, 280, cx, cy, rx, ry);
    const result = locateRing(data, 480, 280, rx, ry);

    expect(result).not.toBeNull();
    expect(Math.abs(result.x - cx)).toBeLessThan(3);
    expect(Math.abs(result.y - cy)).toBeLessThan(3);
    expect(result.confidence).toBeGreaterThan(0.1);
  });
});

// Deterministic raster fixtures, independent of the detector's angular sampler.
function scene(width = 480, height = 280, background = [65, 105, 45, 255]) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) data.set(background, i);
  return { data, width, height };
}
function ellipse(image, cx, cy, rx = 24, ry = 12, options = {}) {
  const { color = [255,255,255,255], gap = () => false, solid = false, thickness = 1.5 } = options;
  for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++) {
    const dx = x - cx, dy = y - cy;
    const r = Math.hypot(dx / rx, dy / ry);
    const gradient = Math.hypot(dx / (rx * rx), dy / (ry * ry));
    const distance = gradient ? Math.abs(r - 1) * r / gradient : Infinity;
    if ((solid ? r <= 1 : distance <= thickness / 2) && !gap(x, y, Math.atan2(dy / ry, dx / rx))) {
      image.data.set(color, (y * image.width + x) * 4);
    }
  }
  return image;
}
function detect(image, rx = 24, ry = 12) { return locateRing(image.data, image.width, image.height, rx, ry); }
function near(result, x, y, tolerance = 2) {
  expect(result).not.toBeNull();
  expect(Math.hypot(result.x - x, result.y - y)).toBeLessThanOrEqual(tolerance);
  expect(result.confidence).toBeGreaterThan(0);
  expect(result.confidence).toBeLessThanOrEqual(1);
}

describe('perimeter evidence rather than a bright-pixel centroid', () => {
  it.each([[40,40], [431,243], [191.4,73.7], [260,210]])('finds thin rings at %s,%s', (x,y) => {
    near(detect(ellipse(scene(), x,y)), x,y);
  });
  it('does not modify the input or depend on previous frames', () => {
    const a = ellipse(scene(), 62,78), copy = a.data.slice();
    const first = detect(a);
    near(detect(ellipse(scene(),400,220)),400,220);
    expect(detect(a)).toEqual(first);
    expect(a.data.every((v,i) => v === copy[i])).toBe(true);
  });
  it('keeps the expected ring when a differently sized ring is present', () => {
    const a = ellipse(ellipse(scene(), 140,110), 400,50,15,8);
    near(detect(a),140,110);
  });
  it.each([4,6,8,12,24,40,60,210])('rejects two expected-size rings separated by %s pixels', separation => {
    expect(detect(ellipse(ellipse(scene(),100,110),100+separation,110))).toBeNull();
  });
  it.each([[0,4],[0,12],[0,40],[4,4],[20,10]])('rejects vertically/diagonally overlapping rings at offset %s,%s', (dx,dy) => {
    expect(detect(ellipse(ellipse(scene(),100,110),100+dx,110+dy))).toBeNull();
  });
  it('rejects ambiguity even if one ring is partially occluded', () => {
    const a = ellipse(ellipse(scene(),100,100),360,180,24,12,{gap: (x,y,a) => a > 0 && a < 0.8});
    expect(detect(a)).toBeNull();
  });
  it.each([[10,110],[23,110],[23.5,110],[460,110],[455.5,110],[200,7],[200,11.5],[200,267.5],[200,274]])('rejects clipped ring at %s,%s', (x,y) => {
    expect(detect(ellipse(scene(),x,y))).toBeNull();
  });
  it('allows a contiguous occlusion of one fifth of the perimeter', () => {
    near(detect(ellipse(scene(),210,130,24,12,{gap: (x,y,a) => a > -1.6 && a < -0.35})),210,130);
  });
  it('allows deterministic 30 percent scattered gaps and channel noise', () => {
    let seed = 817;
    const random = () => { seed = (Math.imul(seed,1664525)+1013904223)>>>0; return seed/2**32; };
    const a = ellipse(scene(),230,135,24,12,{thickness:3,gap:()=>random()<.3});
    for(let i=0;i<a.data.length;i+=4) for(let c=0;c<3;c++) a.data[i+c] += Math.round((random()-.5)*24);
    near(detect(a),230,135);
  });
  it('allows video chroma bleed into an antialiased white ring', () => {
    near(detect(ellipse(scene(),170,85,24,12,{color:[239,246,192,255]})),170,85);
  });
  it('searches independently of a large distant bright patch', () => {
    const a = ellipse(scene(),78,75);
    for(let y=160;y<240;y++) for(let x=320;x<440;x++) a.data.set([255,255,255,255],(y*480+x)*4);
    near(detect(a),78,75);
  });
  it.each([[128,128,128,255],[255,255,255,255],[210,210,210,255]])('rejects a uniform background %j', color => {
    expect(detect(scene(480,280,color))).toBeNull();
  });
  it('rejects solid ellipses, transparent rings, coloured rings and short arcs', () => {
    for(const options of [{solid:true},{color:[255,255,255,0]},{color:[255,220,0,255]},
      {gap:(x,y,a)=>a<0 || a>Math.PI/2}]) expect(detect(ellipse(scene(),240,140,24,12,options))).toBeNull();
  });
  it('rejects a rectangular white outline and deterministic bright speckles', () => {
    const a = scene();
    for(let y=100;y<=124;y++) for(let x=200;x<=248;x++) {
      if(y===100 || y===124 || x===200 || x===248) a.data.set([255,255,255,255],(y*480+x)*4);
    }
    expect(detect(a)).toBeNull();
    const b = scene();
    let seed=350;
    for(let i=0;i<b.data.length;i+=4) {
      seed=(Math.imul(seed,1664525)+1013904223)>>>0;
      if(seed%20===0) b.data.set([245,245,245,255],i);
    }
    expect(detect(b)).toBeNull();
  });
  it.each([[16,9],[30,15],[38,20]])('uses supplied radii %s,%s', (rx,ry) => {
    near(detect(ellipse(scene(320,210),95,80,rx,ry),rx,ry),95,80);
  });
  it('rejects invalid shapes and dimensions without throwing', () => {
    for(const [w,h,rx,ry] of [[0,280,24,12],[480.5,280,24,12],[480,280,0,12],
      [480,280,24,NaN],[480,280,Infinity,12],[20,20,24,12]]) {
      expect(locateRing(new Uint8Array(480*280*4),w,h,rx,ry)).toBeNull();
    }
    expect(locateRing(new Uint8Array(3),480,280)).toBeNull();
  });
});

// Local acceptance is opt-in so protected clips never become source fixtures.
// Set MOTION_RING_CLIPS to a JSON array of {name,video,samples,crop:[x,y],
// frames,harvestStart}. Missing/broken inputs FAIL when explicitly requested;
// the ordinary public suite reports this test as skipped, never as a fake pass.
const clipManifest = process.env.MOTION_RING_CLIPS;
const clips = clipManifest ? JSON.parse(readFileSync(clipManifest, 'utf8')) : [{ name: 'set MOTION_RING_CLIPS for local video acceptance' }];
if (clipManifest && (!Array.isArray(clips) || clips.length === 0)) throw Error('Empty video acceptance manifest');
describe('decoded video acceptance', () => {
  it.skipIf(!clipManifest).each(clips)('$name', clip => {
    const probe = JSON.parse(execFileSync('ffprobe', ['-v','error','-select_streams','v:0',
      '-show_entries','stream=width,height,nb_frames,r_frame_rate','-of','json',clip.video], {encoding:'utf8'}));
    const {width,height,nb_frames,r_frame_rate} = probe.streams[0];
    expect(Number(nb_frames)).toBe(clip.frames);
    expect(r_frame_rate).toBe('10/1');
    const size = width*height*4;
    const data = execFileSync('ffmpeg', ['-v','error','-i',clip.video,'-an','-f','rawvideo','-pix_fmt','rgba','pipe:1'],
      {maxBuffer:(clip.frames+1)*size,timeout:30_000});
    expect(data.length).toBe(clip.frames*size);
    const {rows} = JSON.parse(readFileSync(clip.samples,'utf8'));
    expect(rows.length).toBeGreaterThanOrEqual(clip.frames);
    expect(clip.crop).toHaveLength(2);
    expect(clip.crop.every(Number.isFinite)).toBe(true);
    expect(clip.harvestStart).toBeGreaterThanOrEqual(0);
    expect(clip.harvestStart).toBeLessThan(clip.frames);
    const errors = [];
    const elapsed = [];
    for(let i=0;i<clip.frames;i++) {
      expect(rows[i].tick).toBe((i+1)*2);
      const start = performance.now();
      const found = locateRing(data.subarray(i*size,(i+1)*size),width,height);
      elapsed.push(performance.now()-start);
      errors.push(found ? Math.hypot(found.x-rows[i].screen.x+clip.crop[0],found.y-rows[i].screen.y+clip.crop[1]) : null);
    }
    for(const start of [0,clip.harvestStart]) {
      const part=errors.slice(start), valid=part.filter(x=>x!==null).sort((a,b)=>a-b);
      expect(valid.length/part.length).toBeGreaterThanOrEqual(.9);
      const median = (valid[Math.floor((valid.length-1)/2)]+valid[Math.floor(valid.length/2)])/2;
      expect(median).toBeLessThanOrEqual(3);
      // Also disallow a high detection count made up of wrong locations.
      expect(valid.filter(x=>x<=3).length/part.length).toBeGreaterThanOrEqual(.9);
      console.info(JSON.stringify({clip:clip.name,start,frames:part.length,detected:valid.length,medianError:median}));
    }
    elapsed.sort((a,b)=>a-b);
    console.info(JSON.stringify({clip:clip.name,medianMs:elapsed[Math.floor(elapsed.length/2)],maxMs:Math.max(...elapsed)}));
  });
});
