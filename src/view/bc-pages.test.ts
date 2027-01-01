import { describe, it, expect, afterEach, vi } from 'vitest';
import * as THREE from 'three/webgpu';
import { bc4Supported, bcCapabilities, bcSupported, forcePng, hasGpuUploadBackend, loadBcTexture, uploadBcTexture, type BcRenderer } from './bc-pages';
import { applyFrame } from './sprites';
import { TextureUploadPacer, loadContentAssets, type Atlas, type ContentAssets } from './assets';
import { SpriteResidency, spriteCachePolicy } from './sprite-residency';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('r180 BC capability', () => {
  it.each([false, true])('uses initialized WebGPU hasFeature: %s', enabled => {
    const hasFeature = vi.fn(() => enabled);
    const renderer = { backend: { isWebGPUBackend: true, device: {} }, hasFeature, initTexture: vi.fn() };
    expect(bcSupported(renderer)).toBe(enabled);
    expect(hasFeature).toHaveBeenCalledWith('texture-compression-bc');
  });
  it.each([[], ['WEBGL_compressed_texture_s3tc'], ['WEBGL_compressed_texture_s3tc_srgb'],
    ['WEBGL_compressed_texture_s3tc', 'WEBGL_compressed_texture_rgtc'],
    ['WEBGL_compressed_texture_s3tc', 'WEBGL_compressed_texture_s3tc_srgb']] as string[][])('requires both WebGL S3TC extensions: %j', (...extensions: string[]) => {
    const renderer = { backend: { isWebGLBackend: true, extensions: { has: (name: string) => extensions.includes(name) } },
      hasFeature: vi.fn(() => true), initTexture: vi.fn() };
    expect(bcSupported(renderer)).toBe(extensions.includes('WEBGL_compressed_texture_s3tc')
      && extensions.includes('WEBGL_compressed_texture_s3tc_srgb'));
    expect(renderer.hasFeature).not.toHaveBeenCalled();
  });
  it('does not infer a backend from the renderer class or a top-level device', () => {
    expect(bcSupported({ backend: {}, hasFeature: vi.fn(() => true), initTexture: vi.fn() })).toBe(false);
  });
  it.each([false, true])('detects BC4 support on WebGPU via texture-compression-bc (single hasFeature check): %s', enabled => {
    const hasFeature = vi.fn(() => enabled);
    const renderer = { backend: { isWebGPUBackend: true, device: {} }, hasFeature, initTexture: vi.fn() };
    expect(bcCapabilities(renderer)).toEqual({ bc1: enabled, bc4: enabled });
    expect(hasFeature).toHaveBeenCalledTimes(1);
    expect(bc4Supported(renderer)).toBe(enabled);
  });
  it.each([[], ['WEBGL_compressed_texture_s3tc'], ['EXT_texture_compression_rgtc'],
    ['WEBGL_compressed_texture_s3tc', 'WEBGL_compressed_texture_s3tc_srgb', 'EXT_texture_compression_rgtc']] as string[][])(
    'detects WebGL2 RGTC support independently of S3TC: %j', (...extensions: string[]) => {
      const renderer = { backend: { isWebGLBackend: true, extensions: { has: (name: string) => extensions.includes(name) } },
        hasFeature: vi.fn(() => true), initTexture: vi.fn() };
      expect(bc4Supported(renderer)).toBe(extensions.includes('EXT_texture_compression_rgtc'));
      expect(bcCapabilities(renderer)).toEqual({
        bc1: extensions.includes('WEBGL_compressed_texture_s3tc') && extensions.includes('WEBGL_compressed_texture_s3tc_srgb'),
        bc4: extensions.includes('EXT_texture_compression_rgtc'),
      });
    });
  it('detects live GPU backends for pre-upload without triggering on stubbed renderers', () => {
    expect(hasGpuUploadBackend(undefined)).toBe(false);
    expect(hasGpuUploadBackend({ backend: { isWebGPUBackend: true }, hasFeature: vi.fn(), initTexture: vi.fn() })).toBe(false);
    expect(hasGpuUploadBackend({ backend: { isWebGPUBackend: true, device: {} }, hasFeature: vi.fn(), initTexture: vi.fn() })).toBe(true);
    expect(hasGpuUploadBackend({ backend: { isWebGLBackend: true, gl: {} }, hasFeature: vi.fn(), initTexture: vi.fn() })).toBe(true);
  });
  it('forces PNG only for ?textures=png', () => {
    expect(forcePng('?textures=png')).toBe(true);
    expect(forcePng('?map=arabia&textures=png')).toBe(true);
    expect(forcePng('?textures=bc')).toBe(false);
    expect(forcePng('')).toBe(false);
  });
});

function blocks(data = new Uint8Array(32)) {
  const fetcher = vi.fn(async () => new Response(data));
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}

describe('raw BC pages', () => {
  it('sets the BC1 format, sRGB, filters and upload version before initialization', async () => {
    blocks();
    const upload = vi.fn(async (texture: THREE.CompressedTexture) => {
      expect(texture.version).toBe(1);
      expect(texture.flipY).toBe(false);
    });
    const texture = await loadBcTexture('page.bc1', 'bc1', [8, 8], upload);
    expect(texture?.format).toBe(THREE.RGBA_S3TC_DXT1_Format);
    expect(texture?.colorSpace).toBe(THREE.SRGBColorSpace);
    expect(texture?.magFilter).toBe(THREE.LinearFilter);
    expect(texture?.minFilter).toBe(THREE.LinearFilter);
    expect(texture?.generateMipmaps).toBe(false);
    expect(upload).toHaveBeenCalledOnce();
  });
  it('loads BC4 as RED_RGTC1 linear data with top-down flip and upload validation', async () => {
    const fetcher = blocks();
    const upload = vi.fn(async (texture: THREE.CompressedTexture) => {
      expect(texture.version).toBe(1);
      expect(texture.flipY).toBe(false);
    });
    const texture = await loadBcTexture('mask.bc4', 'bc4', [8, 8], upload);
    expect(fetcher).toHaveBeenCalledWith('mask.bc4');
    expect(texture?.format).toBe(THREE.RED_RGTC1_Format);
    expect(texture?.colorSpace).toBe(THREE.NoColorSpace);
    expect(texture?.magFilter).toBe(THREE.LinearFilter);
    expect(texture?.minFilter).toBe(THREE.LinearFilter);
    expect(texture?.generateMipmaps).toBe(false);
    expect(texture?.repeat.y).toBe(-1);
    expect(texture?.offset.y).toBe(1);
    expect(upload).toHaveBeenCalledOnce();
  });
  it('rejects malformed BC4 payloads and falls back to PNG', async () => {
    blocks(new Uint8Array(31));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await loadBcTexture('bad.bc4', 'bc4', [8, 8])).toBeUndefined();
    expect(console.warn).toHaveBeenCalledOnce();
  });
  it.each([[250, 250], [0, 4], [-4, 4], [4, 4.5], [NaN, 4], [4, Infinity]])('rejects invalid dimensions %j before fetching', async (w, h) => {
    const fetcher = blocks();
    expect(await loadBcTexture('bad.bc1', 'bc1', [w, h])).toBeUndefined();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each([31, 33])('rejects short AND long payloads (%i bytes)', async length => {
    blocks(new Uint8Array(length));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await loadBcTexture('bad.bc1', 'bc1', [8, 8])).toBeUndefined();
    expect(console.warn).toHaveBeenCalledOnce();
  });
  it('returns fallback on HTTP and network failures', async () => {
    const fetcher = blocks();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetcher.mockResolvedValueOnce(new Response('', { status: 404 }));
    expect(await loadBcTexture('missing.bc1', 'bc1', [8, 8])).toBeUndefined();
    fetcher.mockRejectedValueOnce(new Error('offline'));
    expect(await loadBcTexture('offline.bc1', 'bc1', [8, 8])).toBeUndefined();
  });
  it('disposes a failed upload and releases its CPU blocks', async () => {
    blocks();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let failed!: THREE.CompressedTexture;
    const disposed = vi.fn();
    const result = await loadBcTexture('page.bc1', 'bc1', [8, 8], async texture => {
      failed = texture;
      texture.addEventListener('dispose', disposed);
      throw new Error('upload');
    });
    expect(result).toBeUndefined();
    expect(disposed).toHaveBeenCalledOnce();
    expect(failed.mipmaps).toEqual([]);
    expect(failed.image).toBeNull();
  });
});

describe('pre-publication upload', () => {
  function gpu(error: GPUError | null = null, syncFailure = false) {
    const calls: string[] = [];
    const renderer: BcRenderer = {
      backend: { isWebGPUBackend: true, device: {
        pushErrorScope: (filter: string) => { calls.push(filter); },
        popErrorScope: () => { calls.push('pop'); return Promise.resolve(error); },
      } },
      hasFeature: vi.fn(() => true),
      initTexture: () => { calls.push('upload'); if (syncFailure) throw new Error('sync'); },
    };
    return { renderer, calls };
  }
  it('forces upload and pops all scopes before another concurrent upload starts', async () => {
    const { renderer, calls } = gpu();
    const a = uploadBcTexture(renderer, new THREE.CompressedTexture([], 4, 4));
    const b = uploadBcTexture(renderer, new THREE.CompressedTexture([], 4, 4));
    expect(calls).toEqual(Array(2).fill(['validation', 'out-of-memory', 'upload', 'pop', 'pop']).flat());
    await Promise.all([a, b]);
  });
  it('rejects asynchronous GPU validation/OOM errors and synchronous throws', async () => {
    for (const fixture of [gpu({ message: 'validation' }), gpu({ message: 'out-of-memory' }), gpu(null, true)]) {
      await expect(uploadBcTexture(fixture.renderer, new THREE.CompressedTexture([], 4, 4))).rejects.toThrow();
      expect(fixture.calls.slice(-2)).toEqual(['pop', 'pop']);
    }
  });
  it('rejects WebGL upload errors without caching the failed format', async () => {
    const getError = vi.fn(() => 1281);
    const renderer: BcRenderer = {
      backend: { isWebGLBackend: true, gl: { NO_ERROR: 0, getError } },
      hasFeature: vi.fn(), initTexture: vi.fn(),
    };
    const tex = new THREE.CompressedTexture([], 4, 4, THREE.RGBA_S3TC_DXT1_Format);
    await expect(uploadBcTexture(renderer, tex)).rejects.toThrow('WebGL');
    await expect(uploadBcTexture(renderer, tex)).rejects.toThrow('WebGL');
    expect(getError).toHaveBeenCalledTimes(2);
  });
  it('validates WebGL compressed format once per context and skips gl.getError in steady state', async () => {
    const getError = vi.fn(() => 0);
    const initTexture = vi.fn();
    const renderer: BcRenderer = {
      backend: { isWebGLBackend: true, gl: { NO_ERROR: 0, getError } },
      hasFeature: vi.fn(), initTexture,
    };
    const bc1a = new THREE.CompressedTexture([], 4, 4, THREE.RGBA_S3TC_DXT1_Format);
    const bc1b = new THREE.CompressedTexture([], 8, 8, THREE.RGBA_S3TC_DXT1_Format);
    const bc4a = new THREE.CompressedTexture([], 4, 4, THREE.RED_RGTC1_Format);
    const bc4b = new THREE.CompressedTexture([], 8, 8, THREE.RED_RGTC1_Format);
    await uploadBcTexture(renderer, bc1a);
    await uploadBcTexture(renderer, bc1b);
    await uploadBcTexture(renderer, bc1b);
    expect(getError).toHaveBeenCalledTimes(1);
    expect(initTexture).toHaveBeenCalledTimes(3);
    await uploadBcTexture(renderer, bc4a);
    await uploadBcTexture(renderer, bc4b);
    expect(getError).toHaveBeenCalledTimes(2);
    expect(initTexture).toHaveBeenCalledTimes(5);
  });
});

describe('BC4 shadow/damage indexing, upload pacer and VRAM cache policy', () => {
  it('indexes entity shadow and damage BC4 while keeping decoration scatter shadows on PNG', async () => {
    const atlas = (name: string, format: 'bc1' | 'bc4'): Atlas => ({
      image: `${name}.png`, size: [8, 8], bc: { image: `${name}.${format}`, format },
      frames: [{ x: 0, y: 0, w: 8, h: 8, cx: 4, cy: 4 }], framesInFile: 1,
    });
    const manifest = {
      entities: {
        'town-center': {
          category: 'building',
          animations: {},
          atlases: {
            idle: atlas('tc/idle', 'bc1'),
            'idle-shadow': atlas('tc/idle-shadow', 'bc4'),
            'idle-damage': atlas('tc/idle-damage', 'bc4'),
          },
        },
        'plant-bush': {
          category: 'decoration',
          animations: {},
          atlases: {
            idle: atlas('bush/idle', 'bc1'),
            'idle-shadow': atlas('bush/idle-shadow', 'bc4'),
          },
        },
      },
    };
    const fetcher = vi.fn(async (url: string) => url.endsWith('manifest.json')
      ? new Response(JSON.stringify(manifest)) : new Response(new Uint8Array(32)));
    vi.stubGlobal('fetch', fetcher);
    const png = vi.spyOn(THREE.TextureLoader.prototype, 'loadAsync').mockImplementation(async () =>
      new THREE.Texture({ width: 8, height: 8 } as HTMLImageElement));
    const renderer: BcRenderer = {
      backend: { isWebGLBackend: true, extensions: { has: () => true } },
      hasFeature: vi.fn(() => true), initTexture: vi.fn(),
    };
    const assets = (await loadContentAssets(renderer))!;
    for (const img of ['tc/idle.png', 'tc/idle-shadow.png', 'tc/idle-damage.png', 'bush/idle-shadow.png']) {
      assets.loadTexture!(img);
    }
    await vi.waitFor(() => expect(assets.textures.size).toBe(4));
    expect((assets.textures.get('tc/idle.png') as THREE.CompressedTexture).format).toBe(THREE.RGBA_S3TC_DXT1_Format);
    expect((assets.textures.get('tc/idle-shadow.png') as THREE.CompressedTexture).format).toBe(THREE.RED_RGTC1_Format);
    expect(assets.textures.get('tc/idle-shadow.png')!.colorSpace).toBe(THREE.NoColorSpace);
    expect((assets.textures.get('tc/idle-damage.png') as THREE.CompressedTexture).format).toBe(THREE.RED_RGTC1_Format);
    expect((assets.textures.get('bush/idle-shadow.png') as THREE.CompressedTexture).isCompressedTexture).toBeUndefined();
    expect(png).toHaveBeenCalledTimes(1);
  });

  it('paces cold GPU uploads across animation frames by time and byte budgets while guaranteeing progress', async () => {
    let clock = 0;
    const frames: (() => void)[] = [];
    const pacer = new TextureUploadPacer({
      maxMsPerFrame: 4,
      maxBytesPerFrame: 16 * 1024 * 1024,
      now: () => clock,
      schedule: cb => { frames.push(cb); },
    });
    const order: string[] = [];
    // One oversized 32 MiB texture + two small 2 MiB textures + one slow 5ms texture
    const p1 = pacer.enqueue(32 * 1024 * 1024, () => { order.push('huge'); clock += 1; });
    const p2 = pacer.enqueue(2 * 1024 * 1024, () => { order.push('slow'); clock += 5; });
    const p3 = pacer.enqueue(2 * 1024 * 1024, () => { order.push('small1'); clock += 1; });
    const p4 = pacer.enqueue(2 * 1024 * 1024, () => { order.push('small2'); clock += 1; });
    expect(order).toEqual([]);
    expect(frames).toHaveLength(1);

    // Frame 1: huge (32 MiB) runs alone and hits the 16 MiB byte budget.
    frames.shift()!();
    expect(order).toEqual(['huge']);
    expect(frames).toHaveLength(1);

    // Frame 2: slow takes 5ms (>= 4ms budget), so small1/small2 defer to frame 3.
    frames.shift()!();
    expect(order).toEqual(['huge', 'slow']);
    expect(frames).toHaveLength(1);

    // Frame 3: both small1 (1ms, 2 MiB) and small2 (1ms, 2 MiB) fit in one frame.
    frames.shift()!();
    expect(order).toEqual(['huge', 'slow', 'small1', 'small2']);
    expect(frames).toHaveLength(0);
    await Promise.all([p1, p2, p3, p4]);
  });

  it('sizes sprite cache budget for high-VRAM GPUs vs software renderers and closes ImageBitmaps on eviction', () => {
    const highWebGpu: BcRenderer = {
      backend: { isWebGPUBackend: true, device: { limits: { maxBufferSize: 2 * 1024 * 1024 * 1024 } } },
      hasFeature: vi.fn(), initTexture: vi.fn(),
    };
    const swiftShader: BcRenderer = {
      backend: { isWebGLBackend: true, gl: { RENDERER: 1, MAX_TEXTURE_SIZE: 2,
        getExtension: (name: string) => name === 'WEBGL_debug_renderer_info' ? { UNMASKED_RENDERER_WEBGL: 3 } : null,
        getParameter: (p: number) => p === 3
          ? 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device))'
          : p === 1 ? 'WebKit WebGL' : 16384 } },
      hasFeature: vi.fn(), initTexture: vi.fn(),
    };
    const rtxWebGl: BcRenderer = {
      backend: { isWebGLBackend: true, gl: { RENDERER: 1, MAX_TEXTURE_SIZE: 2,
        getExtension: (name: string) => name === 'WEBGL_debug_renderer_info' ? { UNMASKED_RENDERER_WEBGL: 3 } : null,
        getParameter: (p: number) => p === 3
          ? 'ANGLE (NVIDIA, RTX 5000 Ada)'
          : p === 1 ? 'WebKit WebGL' : 16384 } },
      hasFeature: vi.fn(), initTexture: vi.fn(),
    };
    expect(spriteCachePolicy(highWebGpu).budgetBytes).toBe(2 * 1024 * 1024 * 1024);
    expect(spriteCachePolicy(rtxWebGl).budgetBytes).toBe(2 * 1024 * 1024 * 1024);
    expect(spriteCachePolicy(swiftShader).budgetBytes).toBe(512 * 1024 * 1024);

    let now = 0;
    const textures = new Map<string, THREE.Texture>();
    const residency = new SpriteResidency(textures, () => now);
    const close = vi.fn();
    const tex = new THREE.Texture({ width: 8, height: 8, close } as unknown as HTMLImageElement);
    residency.add('page.png', tex);
    now = 121_000;
    residency.sweep();
    expect(close).toHaveBeenCalledOnce();
    expect(tex.image).toBeNull();
  });
});

describe('BC orientation through production applyFrame', () => {
  it('samples asymmetric top/down rows at multiple frame positions and page sizes, without changing PNG UVs', async () => {
    // Endpoints only: four coloured quadrants, and selectors varying vertically
    // inside EVERY block (top red/green/blue/white; bottom black).
    const makePage = (w: number, h: number) => {
      const data = new Uint8Array(w * h / 2);
      const endpoints = [0xf800, 0x07e0, 0x001f, 0xffff];
      for (let by = 0; by < h / 4; by++) for (let bx = 0; bx < w / 4; bx++) {
        const i = (by * w / 4 + bx) * 8, c = endpoints[(by % 2) * 2 + bx % 2];
        data[i] = c & 255; data[i + 1] = c >> 8;
        data[i + 6] = data[i + 7] = 0x55; // selector 1 (black), rows 2,3
      }
      return data;
    };
    const pages = [{ image: 'one.png', size: [8, 8] as [number, number] },
      { image: 'two.png', size: [16, 12] as [number, number] }];
    const textures = new Map<string, THREE.Texture>();
    const data = pages.map(p => makePage(...p.size));
    for (let p = 0; p < pages.length; p++) {
      blocks(data[p]);
      textures.set(pages[p].image, (await loadBcTexture('page.bc1', 'bc1', pages[p].size))!);
    }
    const assets = { textures } as ContentAssets;
    const atlas: Atlas = { ...pages[0], pages, framesInFile: 3, frames: [
      { x: 0, y: 0, w: 4, h: 4, cx: 0, cy: 0 },
      { x: 4, y: 4, w: 4, h: 4, cx: 0, cy: 0 },
      { x: 8, y: 4, w: 4, h: 4, cx: 0, cy: 0, page: 1 },
    ] };
    const piece = { mesh: new THREE.Mesh(new THREE.PlaneGeometry(), new THREE.MeshBasicMaterial()) };
    for (const [index, frame] of atlas.frames.entries()) {
      const p = frame.page ?? 0, page = pages[p], [w, h] = page.size;
      const bc = textures.get(page.image)!;
      applyFrame(piece, assets, atlas, index, { x: 0, y: 0 }, 0xffffff);
      const uv = piece.mesh.geometry.getAttribute('uv');
      const original = Array.from(uv.array);
      for (let corner = 0; corner < 4; corner++) {
        const sample = new THREE.Vector2(uv.getX(corner), uv.getY(corner)).applyMatrix3(bc.matrix);
        const x = Math.floor(sample.x * w), y = Math.floor(sample.y * h);
        expect(x).toBe(frame.x + (corner % 2 ? frame.w - 1 : 0));
        expect(y).toBe(frame.y + (corner >= 2 ? frame.h - 1 : 0));
        const offset = (Math.floor(y / 4) * (w / 4) + Math.floor(x / 4)) * 8;
        const selector = (data[p][offset + 4 + y % 4] >> ((x % 4) * 2)) & 3;
        expect(selector).toBe(corner >= 2 ? 1 : 0);
      }
      const png = new THREE.Texture();
      textures.set(page.image, png);
      applyFrame(piece, assets, atlas, index, { x: 0, y: 0 }, 0xffffff);
      expect(Array.from(uv.array)).toEqual(original);
      expect(png.flipY).toBe(true);
      expect(png.matrix.equals(new THREE.Matrix3())).toBe(true);
      textures.set(page.image, bc);
    }
  });
});
