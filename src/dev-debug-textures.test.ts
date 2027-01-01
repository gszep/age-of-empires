import { describe, expect, it, vi } from 'vitest';
import { CompressedTexture, DataTexture, RGBA_S3TC_DXT1_Format, Texture } from 'three/webgpu';
import { spriteTextureStats, worldPointToScreen } from './dev-debug';
import { worldToIso } from './view/iso';
import { SpriteResidency } from './view/sprite-residency';
import { ELEVATION_PIXELS, elevatedWorldToIso } from './view/world';

describe('read-only textures debug query', () => {
  it('reports an empty open fallback', () => {
    expect(spriteTextureStats()).toEqual({ resident: 0, bytes: 0, compressed: 0, png: 0 });
  });
  it('counts mixed BC and PNG pages using real residency bytes without touching or sweeping them', () => {
    let clock = 0;
    const textures = new Map<string, Texture>();
    const spriteResidency = new SpriteResidency(textures, () => clock);
    const png = new DataTexture(new Uint8Array(64), 4, 4);
    const bc = new CompressedTexture([{ data: new Uint8Array(8), width: 4, height: 4 }], 4, 4, RGBA_S3TC_DXT1_Format);
    spriteResidency.add('png', png); spriteResidency.add('bc', bc);
    const touch = vi.spyOn(spriteResidency, 'touch'), sweep = vi.spyOn(spriteResidency, 'sweep');
    const assets = { textures, spriteResidency };
    clock = 121_000;
    expect(spriteTextureStats(assets)).toEqual({ resident: 2, bytes: 72, compressed: 1, png: 1 });
    expect(spriteTextureStats(assets)).toEqual({ resident: 2, bytes: 72, compressed: 1, png: 1 });
    expect(touch).not.toHaveBeenCalled(); expect(sweep).not.toHaveBeenCalled();
    spriteResidency.sweep();
    expect(spriteTextureStats(assets)).toEqual({ resident: 0, bytes: 0, compressed: 0, png: 0 });
  });
  it('distinguishes sprite residency from the broader content map format counts', () => {
    const textures = new Map<string, Texture>();
    const spriteResidency = new SpriteResidency(textures);
    textures.set('terrain', new DataTexture(new Uint8Array(64), 4, 4));
    expect(spriteTextureStats({ textures, spriteResidency })).toEqual({ resident: 0, bytes: 0, compressed: 0, png: 1 });
  });
  it('reads the current assets through a context getter after hot replacement', () => {
    const textures = new Map<string, Texture>();
    let current: { textures: Map<string, Texture>; spriteResidency: SpriteResidency } | undefined;
    const context = { get assets() { return current; } };
    expect(spriteTextureStats(context.assets)).toEqual({ resident: 0, bytes: 0, compressed: 0, png: 0 });
    textures.set('terrain', new DataTexture(new Uint8Array(64), 4, 4));
    current = { textures, spriteResidency: new SpriteResidency(textures) };
    expect(spriteTextureStats(context.assets)).toEqual({ resident: 0, bytes: 0, compressed: 0, png: 1 });
  });
});

describe('elevated debug entity screen projection (#379)', () => {
  it('matches worldToIso on flat ground and elevatedWorldToIso on hills when lookAt centers an entity', () => {
    const width = 16;
    const height = 16;
    const flat = { width, height, elevation: Array<number>(width * height).fill(0) };
    const flatCenter = elevatedWorldToIso(flat as never, 8.5, 8.5);
    expect(flatCenter).toEqual(worldToIso(8.5, 8.5));
    expect(worldPointToScreen(flat, 8.5, 8.5, flatCenter, 0.8, 1440, 900)).toEqual({ x: 720, y: 450 });

    // A plateau of elevation 2 raises the rendered sprite and shadow hotspot by 2 * ELEVATION_PIXELS;
    // when lookAt centers that point, e.screen must still land at (720, 450), not 38.4px below.
    const hill = { width, height, elevation: Array<number>(width * height).fill(2) };
    const hillCenter = elevatedWorldToIso(hill as never, 8.5, 8.5);
    expect(hillCenter.y - flatCenter.y).toBe(2 * ELEVATION_PIXELS);
    expect(worldPointToScreen(hill, 8.5, 8.5, hillCenter, 0.8, 1440, 900)).toEqual({ x: 720, y: 450 });
    expect(worldPointToScreen(hill, 8.5, 8.5, flatCenter, 0.8, 1440, 900)).toEqual({
      x: 720,
      y: 450 - 2 * ELEVATION_PIXELS * 0.8,
    });
  });
});
