import * as THREE from 'three/webgpu';
import { describe, expect, it } from 'vitest';
import { createGame } from '../sim/game';
import { TERRAIN_WATER } from '../sim/mapgen';
import type { ContentAssets, WaterPreset } from './assets';
import { buildingShadowPass } from './building-shadows';
import { createWaterMaterial, surfaceOpacity, surfaceRepeatTiles, waterPresetFor } from './water';
import { createGround } from './world';

const preset = (name: string): WaterPreset => ({ name } as WaterPreset);
const assets = {
  water: { 0: preset('Default'), 3: preset('Calm'), 6: preset('Dimmed') },
} as unknown as ContentAssets;

describe('the water preset a board takes', () => {
  it('is the engine default on a sea and a pond preset on Arabia', () => {
    // Islands names no water_definition, so its sea is preset 0; Arabia's
    // WATER_POND rolls Calm or Dimmed (includes/water_preset.inc, 65/35).
    expect(waterPresetFor(createGame(1, undefined, undefined, 'islands'), assets)?.name).toBe('Default');
    const seen = new Set<string>();
    for (let seed = 1; seed <= 40; seed++) {
      const name = waterPresetFor(createGame(seed), assets)?.name;
      expect(['Calm', 'Dimmed']).toContain(name);
      seen.add(name!);
    }
    expect(seen.size).toBe(2);
  });

  it('holds for the match and is nothing without owned water', () => {
    const state = createGame(9);
    expect(waterPresetFor(state, assets)).toBe(waterPresetFor(createGame(9), assets));
    expect(waterPresetFor(state, { water: undefined } as unknown as ContentAssets)).toBeUndefined();
  });
});

describe('the surface over a water tile', () => {
  const preset: WaterPreset = {
    name: 'Default', normal: 'water/surface.png', sky: 'water/sky.png', seaFloor: 'water/floor.png',
    mapScale: 0.0045, waveRepeatLength: 20, waveAmplitude: 0.01, waveAnimationSpeed: 2,
    seaFloorScale: 8, seaFloorIntensity: 0.1, skyIntensity: 2, skyRotation: 178.5, skyScale: -0.35,
    skyColor: [1, 1.5, 1.25], waterColor: [1, 1, 1], sunColor: [1, 1, 1], sunDirection: [0.7, -0.68, 0.45],
    specularPower: 1600, specularIntensity: 0.7, normalVelocity: [0.125, 0.125],
    types: { shallow: { opacity: 32, reflectivity: 144 }, normal: { opacity: 32, reflectivity: 144 }, walkable: { opacity: 24, reflectivity: 64 } },
  } as unknown as WaterPreset;

  it('repeats every 10.8 tiles on a 120-tile board and scales with the board, as the shader normalises by the map', () => {
    // wave_repeat_length * map_scale * g_mapWidth: the position the shader
    // divides is the map-normalised one (Water_vs), so a bigger board has
    // a longer ripple. Calibrated against the reference (docs/ledger.md).
    expect(surfaceRepeatTiles(preset, 120)).toBeCloseTo(10.8, 6);
    expect(surfaceRepeatTiles(preset, 200)).toBeCloseTo(18, 6);
  });

  it('weighs the body by two layers of the class opacity, and falls back to the normal class', () => {
    // 1 - (1 - 32/255)^2: the 0.235 the reference's sea sits above its
    // texture by, in both zones (water.ts header).
    expect(surfaceOpacity(preset, 'shallow')).toBeCloseTo(0.2352, 3);
    expect(surfaceOpacity(preset, 'walkable')).toBeCloseTo(1 - (1 - 24 / 255) ** 2, 6);
    expect(surfaceOpacity(preset, 'ocean')).toBe(surfaceOpacity(preset, 'normal'));
    expect(surfaceOpacity(preset, null)).toBe(surfaceOpacity(preset, 'normal'));
  });

  it('uses reflectivity for Dimmed pond presets without altering Default or Calm (#401)', () => {
    const calm: WaterPreset = {
      ...preset, name: 'Calm', skyIntensity: 1.2, seaFloorIntensity: 0.3,
      types: {
        land: { opacity: 8, reflectivity: 54 },
        walkable: { opacity: 60, reflectivity: 76 },
        shallow: { opacity: 60, reflectivity: 84 },
        normal: { opacity: 60, reflectivity: 102 },
        deep: { opacity: 60, reflectivity: 128 },
        ocean: { opacity: 60, reflectivity: 128 },
      },
    };
    const dimmed: WaterPreset = {
      ...preset, name: 'Dimmed',
      types: {
        land: { opacity: 0, reflectivity: 0 },
        walkable: { opacity: 10, reflectivity: 50 },
        shallow: { opacity: 10, reflectivity: 50 },
        normal: { opacity: 10, reflectivity: 100 },
        deep: { opacity: 10, reflectivity: 200 },
        ocean: { opacity: 10, reflectivity: 250 },
      },
    };
    const calmOpacity = 1 - (1 - 60 / 255) ** 2;
    expect(surfaceOpacity(calm, 'shallow')).toBeCloseTo(calmOpacity, 6);
    expect(surfaceOpacity(calm, 'normal')).toBeCloseTo(calmOpacity, 6);
    expect(surfaceOpacity(dimmed, 'land')).toBe(0);
    expect(surfaceOpacity(dimmed, 'shallow')).toBeCloseTo(50 / 255, 6);
    expect(surfaceOpacity(dimmed, 'normal')).toBeCloseTo(100 / 255, 6);
    expect(surfaceOpacity(dimmed, 'deep')).toBeCloseTo(calmOpacity, 6);
    expect(surfaceOpacity(dimmed, 'ocean')).toBeCloseTo(calmOpacity, 6);

    // Arabia v5 seed 2 and historical v1 seed 2989336821 both roll Dimmed and
    // carry shallow pond tiles; createGround must assign the reflective
    // surfaceWeight rather than 7.7%.
    const textures = new Map<string, THREE.Texture>();
    for (const name of [dimmed.normal, dimmed.sky, dimmed.seaFloor, 'terrain/g_wtr.png']) {
      textures.set(name, new THREE.Texture());
    }
    const pondAssets = {
      textures,
      water: { 0: preset, 3: calm, 6: dimmed },
      terrain: {
        water: {
          terrainId: TERRAIN_WATER, name: 'Water, Shallow', texture: 'g_wtr', image: 'terrain/g_wtr.png',
          dimensions: [10, 10], blendPriority: 166, blendType: 3, minimapColor: [48, 93, 182], waterClass: 'shallow',
        },
      },
    } as unknown as ContentAssets;
    for (const state of [
      createGame(2),
      createGame(2989336821, undefined, undefined, 'arabia', undefined, undefined, undefined, 1),
    ]) {
      expect(waterPresetFor(state, pondAssets)?.name).toBe('Dimmed');
      const ground = createGround(state, pondAssets);
      const waterMesh = ground.getObjectByName('terrain-water') as THREE.Mesh;
      expect(waterMesh).toBeTruthy();
      const weights = waterMesh.geometry.getAttribute('surfaceWeight');
      expect(weights.count).toBeGreaterThan(0);
      for (let i = 0; i < weights.count; i++) {
        expect(weights.getX(i)).toBeCloseTo(50 / 255, 5);
      }
    }
  });

  it('builds its node graph from the preset and the board', () => {
    const textures = new Map<string, THREE.Texture>();
    for (const name of [preset.normal, preset.sky, preset.seaFloor, 'tile']) textures.set(name, new THREE.Texture());
    const material = createWaterMaterial({ textures } as unknown as ContentAssets, preset, {
      span: 10, board: [120, 120], tile: textures.get('tile')!,
    });
    expect(material.colorNode).toBeTruthy();
    expect(material.transparent).toBe(false);
    const masked = createWaterMaterial({ textures } as unknown as ContentAssets, preset, {
      span: 10, board: [120, 120], tile: textures.get('tile')!, masked: new THREE.Texture(),
    });
    expect(masked.transparent).toBe(true);
    expect(masked.opacityNode).toBeTruthy();
    expect(() => createWaterMaterial({ textures: new Map() } as unknown as ContentAssets, preset, {
      span: 10, board: [120, 120], tile: textures.get('tile')!,
    })).toThrow(/no textures/);
  });
});

describe('ground pass camera sync and physical pixel sizing (#401)', () => {
  it('syncs groundCamera before PassNode.updateBefore renders and floors fractional DPR targets', () => {
    const scene = new THREE.Scene();
    const camera = new THREE.OrthographicCamera(-400, 400, 300, -300, 0.1, 1000);
    buildingShadowPass(scene, camera);
    const resolve = scene.children.find((child): child is THREE.QuadMesh => child instanceof THREE.QuadMesh)!;
    expect(resolve).toBeDefined();

    let passNode: (THREE.Node & { renderTarget: THREE.RenderTarget }) | undefined;
    (resolve.material as THREE.NodeMaterial).fragmentNode?.traverse(node => {
      if ((node as { isPassNode?: boolean }).isPassNode) {
        passNode = node as THREE.Node & { renderTarget: THREE.RenderTarget };
      }
    });
    expect(passNode).toBeDefined();

    // Pan and zoom the main camera; Three r180 invokes PassNode.updateBefore
    // BEFORE resolve.onBeforeRender, so groundCamera must already match here.
    camera.position.set(320, -240, 10);
    camera.zoom = 1.5;
    camera.updateProjectionMatrix();

    let renderedPos: THREE.Vector3 | undefined;
    let renderedZoom: number | undefined;
    let renderedProj: THREE.Matrix4 | undefined;
    let renderedWorld: THREE.Matrix4 | undefined;
    let renderedLayerMask: number | undefined;
    let targetSize: [number, number] | undefined;

    const fakeRenderer = {
      getOutputRenderTarget: () => null,
      getPixelRatio: () => 1.25,
      getSize: (v: THREE.Vector2) => v.set(1537, 865),
      getRenderTarget: () => null,
      getMRT: () => null,
      setRenderTarget: () => {},
      setMRT: () => {},
      render: (_s: THREE.Scene, c: THREE.OrthographicCamera) => {
        renderedPos = c.position.clone();
        renderedZoom = c.zoom;
        renderedProj = c.projectionMatrix.clone();
        renderedWorld = c.matrixWorld.clone();
        renderedLayerMask = c.layers.mask;
        targetSize = [passNode!.renderTarget.width, passNode!.renderTarget.height];
      },
    };

    passNode!.updateBefore({ renderer: fakeRenderer } as unknown as THREE.NodeFrame);

    expect(renderedPos).toEqual(new THREE.Vector3(320, -240, 10));
    expect(renderedZoom).toBe(1.5);
    expect(renderedProj?.equals(camera.projectionMatrix)).toBe(true);
    expect(renderedWorld?.equals(camera.matrixWorld)).toBe(true);
    expect(renderedLayerMask).toBe(1 << 1);
    expect(camera.layers.mask).toBe(1);
    expect(targetSize).toEqual([Math.floor(1537 * 1.25), Math.floor(865 * 1.25)]);
  });
});
