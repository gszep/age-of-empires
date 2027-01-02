import * as THREE from 'three/webgpu';
import { describe, expect, it } from 'vitest';
import type { Projectile } from '../sim/types';
import { type Atlas, type ContentAssets } from './assets';
import { createProjectileView, renderShotPosition, updateProjectileView } from './sprites';
import { worldToIso } from './iso';

const atlas = (image: string, widths = [8, 12]): Atlas => ({ image, size: [32, 8], framesInFile: widths.length, scale: 2,
  frames: widths.map(w => ({ x: 0, y: 0, w, h: w ? 8 : 0, cx: w / 2, cy: 4 })) });
const animation = { frames: 2, directions: 1, frameSeconds: .1, mirroringMode: 0 };
function fixture(): ContentAssets {
  return {
    textures: new Map([['ball', new THREE.Texture()], ['arrow', new THREE.Texture()], ['impact', new THREE.Texture()]]),
    entities: {
      'naval-cannonball': { category: 'projectile', projectile: { arc: 0 },
        animations: { idle: animation, ball: { ...animation, frameSeconds: .2, alpha: .8 } },
        atlases: { idle: atlas('shadow-only', [0, 0]), ball: atlas('ball') },
        animationLayers: { idle: [{ animation: 'idle', x: 0, y: 0 }, { animation: 'ball', x: 4, y: -6 }] } },
      arrow: { category: 'projectile', projectile: { arc: 0 },
        animations: { idle: { ...animation, frames: 3, frameSeconds: 0 } }, atlases: { idle: atlas('arrow', [4, 8, 12]) } },
    },
    particles: { impact: { atlas: atlas('impact'), loop: false, cycleSeconds: [1, 1], fadeInSeconds: 0, fadeOutSeconds: 0 } },
    skins: new Map(), playerRamps: new Map(), terrain: {}, ages: [],
  };
}

describe('composite projectile flight (#297)', () => {
  it('draws the ball after an empty leading layer with its own clock, scale, offsets and projectile height', () => {
    const assets = fixture(), view = createProjectileView(), point = { x: 20, y: 10 };
    const iso = worldToIso(point.x, point.y);
    updateProjectileView(view, assets, point, 0, .5, 10, 2, 'naval-cannonball', .1, 7);
    expect(view.body.mesh.visible).toBe(false);
    const ball = view.annexes[0];
    expect(ball.mesh.visible).toBe(true);
    expect(ball.textureImage).toBe('ball');
    expect(ball.mesh.scale.x).toBe(4); // .1 is still the ball's first .2s frame
    expect(ball.mesh.position.x).toBe(iso.x + 4);
    expect(ball.mesh.position.y).toBe(iso.y + 24 + 7 + 6);
    expect((ball.mesh.material as THREE.MeshBasicMaterial).opacity).toBe(.8);
    updateProjectileView(view, assets, point, 0, .5, 10, 2, 'naval-cannonball', .2, 7);
    expect(ball.mesh.scale.x).toBe(6);
    expect(ball.mesh.position.y).toBe(iso.y + 24 + 7 + 6); // offsets do not accumulate
  });

  it('requests a cold secondary page, draws it on arrival, and suppresses intentionally empty frames', () => {
    const assets = fixture(), view = createProjectileView(), requested: string[] = [];
    assets.textures.delete('ball'); assets.loadTexture = image => { requested.push(image); };
    updateProjectileView(view, assets, { x: 0, y: 0 }, 0, .5, 10, 0, 'naval-cannonball', 0);
    expect(requested).toEqual(['ball']); // no request for the empty shadow-only body
    expect(view.annexes[0].mesh.visible).toBe(false);
    expect(view.annexes[0].pendingTexture).toBe('ball');
    assets.textures.set('ball', new THREE.Texture());
    updateProjectileView(view, assets, { x: 0, y: 0 }, 0, .5, 10, 0, 'naval-cannonball', 0);
    expect(view.annexes[0].mesh.visible).toBe(true);
    assets.entities['naval-cannonball'].atlases.ball.frames[1].w = 0;
    updateProjectileView(view, assets, { x: 0, y: 0 }, 0, .5, 10, 0, 'naval-cannonball', .2);
    expect(view.annexes[0].mesh.visible).toBe(false);
    expect(view.annexes[0].textureImage).toBeUndefined();
  });

  it('retires composite layers when switching to an impact or a single-sheet projectile', () => {
    const assets = fixture(), view = createProjectileView();
    const draw = (key: string, impact?: string) => updateProjectileView(view, assets, { x: 0, y: 0 }, 0, .5, 10, 0, key, 0, 0, impact);
    draw('naval-cannonball');
    expect(view.annexes[0].mesh.visible).toBe(true);
    draw('naval-cannonball', 'impact');
    expect(view.body.textureImage).toBe('impact');
    expect(view.annexes[0].mesh.visible).toBe(false);
    expect(view.annexes[0].textureImage).toBeUndefined();
    draw('naval-cannonball'); draw('arrow');
    expect(view.body.mesh.visible).toBe(true);
    expect(view.frameIndex).toBe(1); // flat, unanimated arrow uses its pitch frame
    expect(view.body.mesh.scale.x).toBe(4);
    expect(view.annexes[0].mesh.visible).toBe(false);
    draw('missing-art');
    expect(view.body.textureImage).toBe('arrow'); // existing imported-arrow fallback
  });

  it('recovers true parabolic arc & heading for attack-ground / dead-target siege shots and fans cosmetic secondary stones (#463)', () => {
    const assets = fixture();
    assets.textures.set('rock', new THREE.Texture());
    assets.entities['trebuchet-rock'] = {
      category: 'projectile',
      projectile: { arc: 0.65 },
      animations: { idle: { frames: 2, directions: 1, frameSeconds: 0.0155, mirroringMode: 0 } },
      atlases: { idle: atlas('rock', [32, 32]) },
    };
    assets.entities['dat-projectile-369'] = {
      category: 'projectile',
      projectile: { arc: 0.4 },
      animations: { idle: { frames: 2, directions: 1, frameSeconds: 0.0167, mirroringMode: 0 } },
      atlases: { idle: atlas('rock', [20, 20]) },
    };

    // Simulate attack-ground trebuchet boulder mid-flight (targetId: 0 -> caller passes left=0, progress=1, heading=0).
    const trebView = createProjectileView();
    const trebShot: Projectile = {
      id: 101, owner: 1, shooterId: 10, targetId: 0,
      origin: { x: 40, y: 40 }, position: { x: 47, y: 40 }, aim: { x: 54, y: 40 },
      speed: 3.5, attacks: [{ class: 11, amount: 250 }], launchHeight: 9.5, art: 'trebuchet-rock',
    };
    const pos = renderShotPosition(trebView, trebShot, trebShot.position, undefined, 1);
    updateProjectileView(trebView, assets, pos, 0, 1, 7, 9.5, 'trebuchet-rock', 0.2, 0);
    const groundIso = worldToIso(47, 40);
    // Midpoint (progress=0.5, span=14): height = 9.5*0.5 + 4*0.65*14*0.25 = 13.85 tiles -> +166.2px above ground!
    expect(trebView.body.mesh.position.y).toBeGreaterThan(groundIso.y + 150);

    // Tick-0 launch with missing target (span=0, progress=0) still lifts to launchHeight!
    const launchView = createProjectileView();
    const launchShot: Projectile = {
      id: 102, owner: 1, shooterId: 11, targetId: 0,
      origin: { x: 40, y: 40 }, position: { x: 40, y: 40 }, aim: { x: 48, y: 40 },
      speed: 3.5, attacks: [], launchHeight: 1.8, art: 'dat-projectile-369',
    };
    const lPos = renderShotPosition(launchView, launchShot, launchShot.position, undefined, 1);
    updateProjectileView(launchView, assets, lPos, 0, 0, 0, 1.8, 'dat-projectile-369', 0, 0);
    expect(launchView.body.mesh.position.y).toBeGreaterThan(worldToIso(40, 40).y + 18);

    // Multiple cosmetic Mangonel/Onager secondary stones (dat-projectile-369) fan out deterministically
    // instead of collapsing onto a single rigid rail.
    const ys: number[] = [];
    const xs: number[] = [];
    for (const id of [201, 202, 203, 204, 205]) {
      const v = createProjectileView();
      const s: Projectile = {
        id, owner: 1, shooterId: 11, targetId: 0,
        origin: { x: 40, y: 40 }, position: { x: 44, y: 40 }, aim: { x: 48, y: 40 },
        speed: 3.5, attacks: [], launchHeight: 1.8, art: 'dat-projectile-369',
      };
      const p = renderShotPosition(v, s, s.position, undefined, 1);
      updateProjectileView(v, assets, p, 0, 1, 4, 1.8, 'dat-projectile-369', 0.1, 0);
      xs.push(v.body.mesh.position.x);
      ys.push(v.body.mesh.position.y);
      // Every stone is lofted high above ground (parabolic arc restored!).
      expect(v.body.mesh.position.y).toBeGreaterThan(worldToIso(44, 40).y + 35);
    }
    expect(Math.max(...xs) - Math.min(...xs)).toBeGreaterThan(4);
    expect(Math.max(...ys) - Math.min(...ys)).toBeGreaterThan(2);
  });

  it('tracks arc pitch on flaming arrows (mirroringMode = 24 with non-zero frameSeconds) instead of tumbling (P1-7, #466)', () => {
    const assets = fixture();
    assets.textures.set('fire-arrow', new THREE.Texture());
    assets.textures.set('boulder', new THREE.Texture());
    const elevenWidths = Array.from({ length: 11 }, (_, i) => 6 + i * 2);
    assets.entities['dat-projectile-522'] = {
      category: 'projectile',
      projectile: { arc: 0.15 },
      animations: { idle: { frames: 11, directions: 1, frameSeconds: 0.0465, mirroringMode: 24 } },
      atlases: { idle: atlas('fire-arrow', elevenWidths) },
    };
    assets.entities['trebuchet-rock'] = {
      category: 'projectile',
      projectile: { arc: 0.65 },
      animations: { idle: { frames: 11, directions: 1, frameSeconds: 0.0155, mirroringMode: 0 } },
      atlases: { idle: atlas('boulder', elevenWidths) },
    };

    const arrowView = createProjectileView();
    // At a fixed point in the arc (progress=0.05 -> climbing), advancing wall time must NOT tumble the arrow.
    const climbingFrames = [0, 0.0465, 0.1, 0.25, 0.9].map(t => {
      updateProjectileView(arrowView, assets, { x: 10, y: 10 }, 0, 0.05, 12, 1.5, 'dat-projectile-522', t);
      return arrowView.frameIndex!;
    });
    expect(new Set(climbingFrames).size).toBe(1);

    // Along the flight arc (0.05 climb -> 0.50 apex -> 0.95 dive), pitch progresses monotonically from upward to downward.
    const arcFrames = [0.05, 0.5, 0.95].map(progress => {
      updateProjectileView(arrowView, assets, { x: 10, y: 10 }, 0, progress, 12, 1.5, 'dat-projectile-522', 0.1);
      return arrowView.frameIndex!;
    });
    expect(arcFrames[0]).toBeLessThan(arcFrames[1]);
    expect(arcFrames[1]).toBeLessThan(arcFrames[2]);

    // Meanwhile a tumbling rock (mirroringMode = 0, frameSeconds > 0) still rotates with wall time!
    const rockView = createProjectileView();
    const rockFrames = [0, 0.031, 0.062].map(t => {
      updateProjectileView(rockView, assets, { x: 10, y: 10 }, 0, 0.5, 12, 9.5, 'trebuchet-rock', t);
      return rockView.frameIndex!;
    });
    expect(new Set(rockFrames).size).toBe(3);
  });
});
