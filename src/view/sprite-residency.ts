import type { CompressedTexture, Texture } from 'three/webgpu';
import type { BcRenderer } from './bc-pages';

/** Presentation cache policy, not an emulation of DE's undocumented cache.
 * Active art is never evicted to meet the soft budget. A short grace keeps
 * animation pages warm; the idle timeout also cleans up below the budget. */
export const SPRITE_CACHE_POLICY = {
  budgetBytes: 1024 * 1024 * 1024,
  idleMs: 120_000,
  graceMs: 60_000,
  sweepMs: 1000,
};

const SOFTWARE_RENDERER = /swiftshader|llvmpipe|software|mesa offscreen/i;

/** Choose a VRAM-aware soft sprite budget while keeping idle expiry unchanged.
 * High-VRAM discrete GPUs keep late-game working sets resident without
 * thrashing; software/low-memory environments retain a conservative 512 MiB cap. */
export function spriteCachePolicy(renderer?: BcRenderer): typeof SPRITE_CACHE_POLICY {
  const deviceMemory = (globalThis.navigator as { deviceMemory?: number } | undefined)?.deviceMemory;
  const backend = renderer?.backend as {
    isWebGPUBackend?: boolean;
    isWebGLBackend?: boolean;
    device?: { limits?: { maxBufferSize?: number; maxTextureDimension2D?: number } };
    gl?: {
      getParameter?: (pname: number) => unknown;
      getExtension?: (name: string) => unknown;
      MAX_TEXTURE_SIZE?: number;
      RENDERER?: number;
    };
  } | undefined;
  if (backend?.isWebGPUBackend && backend.device) {
    const { maxBufferSize = 0, maxTextureDimension2D = 0 } = backend.device.limits ?? {};
    if (maxBufferSize >= 1024 * 1024 * 1024 || maxTextureDimension2D >= 16384
      || (deviceMemory !== undefined && deviceMemory >= 8)) {
      return { ...SPRITE_CACHE_POLICY, budgetBytes: 2 * 1024 * 1024 * 1024 };
    }
  } else if (backend?.isWebGLBackend && backend.gl) {
    const gl = backend.gl;
    const getParameter = gl.getParameter;
    if (typeof getParameter === 'function') {
      const debugInfo = typeof gl.getExtension === 'function'
        ? gl.getExtension('WEBGL_debug_renderer_info') as { UNMASKED_RENDERER_WEBGL?: number } | null
        : null;
      const unmasked = typeof debugInfo?.UNMASKED_RENDERER_WEBGL === 'number'
        ? String(getParameter.call(gl, debugInfo.UNMASKED_RENDERER_WEBGL) ?? '')
        : '';
      const masked = typeof gl.RENDERER === 'number' ? String(getParameter.call(gl, gl.RENDERER) ?? '') : '';
      if (SOFTWARE_RENDERER.test(unmasked) || SOFTWARE_RENDERER.test(masked)) {
        return { ...SPRITE_CACHE_POLICY, budgetBytes: 512 * 1024 * 1024 };
      }
      const maxTex = typeof gl.MAX_TEXTURE_SIZE === 'number' ? Number(getParameter.call(gl, gl.MAX_TEXTURE_SIZE) ?? 0) : 0;
      if (maxTex >= 16384 || (deviceMemory !== undefined && deviceMemory >= 8)) {
        return { ...SPRITE_CACHE_POLICY, budgetBytes: 2 * 1024 * 1024 * 1024 };
      }
    }
  }
  if (deviceMemory !== undefined && deviceMemory <= 4) {
    return { ...SPRITE_CACHE_POLICY, budgetBytes: 512 * 1024 * 1024 };
  }
  return { ...SPRITE_CACHE_POLICY };
}

export class SpriteResidency {
  private pages = new Map<string, { texture: Texture; bytes: number; used: number }>();
  private nextSweep = 0;
  private bytes = 0;
  private evictions = 0;

  constructor(
    private textures: Map<string, Texture>,
    private now: () => number = () => performance.now(),
    private policy = SPRITE_CACHE_POLICY,
  ) {}

  currentTime(): number {
    return this.now();
  }

  get evictionCount(): number {
    return this.evictions;
  }

  get touchIntervalMs(): number {
    return Math.min(this.policy.graceMs, this.policy.idleMs) * 0.25;
  }

  touch(image: string): void {
    const page = this.pages.get(image);
    if (page) page.used = this.now();
  }

  add(image: string, texture: Texture): void {
    const size = texture.image as { width?: number; height?: number } | null | undefined;
    // Every THREE.Texture has a `mipmaps` array; only compressed ones set this flag.
    const bytes = (texture as CompressedTexture).isCompressedTexture
      ? (texture as CompressedTexture).mipmaps.reduce((sum, mip) => sum + mip.data.byteLength, 0)
      : (size?.width ?? 0) * (size?.height ?? 0) * 4; // RGBA8, no sprite mipmaps
    const prev = this.pages.get(image);
    if (prev) this.bytes -= prev.bytes;
    this.textures.set(image, texture);
    this.pages.set(image, { texture, bytes, used: this.now() });
    this.bytes += bytes;
  }

  /** Called after scene synchronization: every drawable page has been touched. */
  sweep(): void {
    const now = this.now();
    if (now < this.nextSweep) return;
    this.nextSweep = now + this.policy.sweepMs;
    let candidates: [string, { texture: Texture; bytes: number; used: number }][] | undefined;
    for (const entry of this.pages) {
      if (now - entry[1].used >= this.policy.graceMs) {
        (candidates ??= []).push(entry);
      }
    }
    if (!candidates) return;
    if (candidates.length > 1) candidates.sort((a, b) => a[1].used - b[1].used);
    for (const [image, page] of candidates) {
      if (now - page.used < this.policy.idleMs && this.bytes <= this.policy.budgetBytes) break;
      this.pages.delete(image);
      this.textures.delete(image);
      this.bytes -= page.bytes;
      this.evictions++;
      const sourceData = page.texture.source.data as { close?: () => void } | null | undefined;
      page.texture.dispose();
      // Hidden materials can still reference the old Texture object. Release
      // its decoded image (and ImageBitmap backing store) as well as its GPU
      // allocation; the next use rebinds a newly loaded texture. THREE.Cache is disabled by default.
      if (typeof sourceData?.close === 'function') sourceData.close();
      page.texture.source.data = null;
      if ((page.texture as CompressedTexture).isCompressedTexture) page.texture.mipmaps = [];
    }
  }

  get stats(): { pages: number; bytes: number; evictions: number } {
    return { pages: this.pages.size, bytes: this.bytes, evictions: this.evictions };
  }
}
