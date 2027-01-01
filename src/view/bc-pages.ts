import * as THREE from 'three/webgpu';

/** The initialized r180 renderer, including its selected fallback backend. */
export type BcRenderer = {
  backend: object;
  // r180's JS returns boolean; @types/three incorrectly declares false | void.
  hasFeature(name: string): unknown;
  initTexture(texture: THREE.Texture): void;
};
type BcBackend = {
  isWebGPUBackend?: boolean;
  isWebGLBackend?: boolean;
  extensions?: { has(name: string): boolean };
  device?: Pick<GPUDevice, 'pushErrorScope' | 'popErrorScope'> & {
    limits?: { maxBufferSize?: number; maxTextureDimension2D?: number };
  };
  gl?: Pick<WebGL2RenderingContext, 'getError' | 'NO_ERROR'> & {
    getParameter?: (pname: number) => unknown;
    getExtension?: (name: string) => unknown;
    MAX_TEXTURE_SIZE?: number;
    RENDERER?: number;
  };
};

export interface BcCapabilities {
  bc1: boolean;
  bc4: boolean;
}

/** Query BC1 and BC4 support in one pass so WebGPU `hasFeature` is checked once. */
export function bcCapabilities(renderer: BcRenderer): BcCapabilities {
  const backend = renderer.backend as BcBackend;
  if (backend.isWebGPUBackend) {
    const bc = !!renderer.hasFeature('texture-compression-bc');
    return { bc1: bc, bc4: bc };
  }
  if (!backend.isWebGLBackend || !backend.extensions) return { bc1: false, bc4: false };
  // WebGLBackend.hasFeature maps either S3TC extension to BC. Main colour
  // pages need BOTH S3TC and S3TC-sRGB; BC4 shadow/damage masks need RGTC.
  return {
    bc1: !!(backend.extensions.has('WEBGL_compressed_texture_s3tc')
      && backend.extensions.has('WEBGL_compressed_texture_s3tc_srgb')),
    bc4: !!backend.extensions.has('EXT_texture_compression_rgtc'),
  };
}

export function bcSupported(renderer: BcRenderer): boolean {
  return bcCapabilities(renderer).bc1;
}

export function bc4Supported(renderer: BcRenderer): boolean {
  return bcCapabilities(renderer).bc4;
}

/** Whether the renderer exposes a live GPU backend suitable for pre-uploading PNG textures. */
export function hasGpuUploadBackend(renderer?: BcRenderer): boolean {
  if (!renderer) return false;
  const backend = renderer.backend as BcBackend;
  return !!((backend.isWebGPUBackend && backend.device) || (backend.isWebGLBackend && backend.gl));
}

export function forcePng(search: string = globalThis.location?.search ?? ''): boolean {
  return new URLSearchParams(search).get('textures') === 'png';
}

/** Per-WebGL2-context set of compressed formats validated by an initial upload.
 * Checking `gl.getError()` on every upload forces a synchronous CPU<->GPU flush
 * on every page; once a format succeeds on this context, steady-state uploads
 * skip `gl.getError()` while dimensions/payload lengths remain checked up front. */
const validatedWebGlFormats = new WeakMap<object, Set<number>>();

/** Force r180's synchronous createTexture/writeTexture before publishing a page.
 * Pop scopes immediately (before yielding) so concurrent page loads cannot nest
 * their scopes. Device loss or errors from a later draw are not recoverable here.
 */
export async function uploadBcTexture(renderer: BcRenderer, texture: THREE.CompressedTexture): Promise<void> {
  const backend = renderer.backend as BcBackend;
  const device = backend.isWebGPUBackend ? backend.device : undefined;
  if (device) {
    device.pushErrorScope('validation');
    device.pushErrorScope('out-of-memory');
    const errors: Promise<GPUError | null>[] = [];
    try {
      renderer.initTexture(texture);
    } finally {
      errors.push(device.popErrorScope(), device.popErrorScope());
      const results = await Promise.all(errors);
      const error = results.find(result => result !== null);
      if (error) throw new Error(error.message);
    }
  } else {
    const gl = backend.gl;
    const validated = gl ? validatedWebGlFormats.get(gl) : undefined;
    const needsCheck = !!gl && !validated?.has(texture.format);
    renderer.initTexture(texture);
    if (needsCheck) {
      if (gl.getError() !== gl.NO_ERROR) {
        throw new Error('BC texture upload produced a WebGL error');
      }
      if (validated) validated.add(texture.format);
      else validatedWebGlFormats.set(gl, new Set([texture.format]));
    }
  }
}

/** Raw, top-down BC1 (sRGB main art) or BC4 (linear single-channel mask) blocks. */
export async function loadBcTexture(
  url: string,
  format: 'bc1' | 'bc4',
  size: [number, number],
  upload?: (texture: THREE.CompressedTexture) => Promise<void>,
): Promise<THREE.CompressedTexture | undefined> {
  let texture: THREE.CompressedTexture | undefined;
  try {
    if ((format !== 'bc1' && format !== 'bc4')
      || !size.every(n => Number.isSafeInteger(n) && n > 0 && n % 4 === 0)) return undefined;
    // Both BC1 and BC4 are 8 bytes per 4x4 block (0.5 bytes/pixel).
    const expectedBytes = size[0] * size[1] / 2;
    if (!Number.isSafeInteger(expectedBytes)) return undefined;
    const response = await fetch(url);
    if (!response.ok) return undefined;
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength !== expectedBytes) {
      throw new Error(`${format.toUpperCase()} buffer size: expected ${expectedBytes}, got ${buffer.byteLength}`);
    }
    const threeFormat = format === 'bc4' ? THREE.RED_RGTC1_Format : THREE.RGBA_S3TC_DXT1_Format;
    texture = new THREE.CompressedTexture(
      [{ data: new Uint8Array(buffer), width: size[0], height: size[1] }],
      size[0], size[1], threeFormat, THREE.UnsignedByteType,
    );
    texture.magFilter = THREE.LinearFilter;
    texture.minFilter = THREE.LinearFilter;
    texture.generateMipmaps = false;
    texture.colorSpace = format === 'bc4' ? THREE.NoColorSpace : THREE.SRGBColorSpace;
    // applyFrame's PNG UVs are bottom-up. Compressed uploads cannot flip rows;
    // reflect the sampling coordinate instead, also when a pending page binds.
    texture.repeat.y = -1;
    texture.offset.y = 1;
    texture.updateMatrix();
    texture.needsUpdate = true;
    await upload?.(texture);
    return texture;
  } catch (error) {
    if (texture) {
      texture.dispose();
      texture.mipmaps = [];
      texture.source.data = null;
    }
    console.warn(`BC page ${url} failed; using PNG`, error);
    return undefined;
  }
}
