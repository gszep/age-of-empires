/** Cosmetic feedback owns its clocks, lifetime, geometry and random stream. */
import * as THREE from 'three/webgpu';
import type { ContentAssets, ParticleEffect } from './assets';
import { spriteTexture } from './assets';
import { makePiece, applyFrame } from './sprites';
import { groundLayerOrder, spriteLayerOrder, rallyLayerOrder } from './render-order';
import { isoDepth, worldToIso } from './iso';
import { ambientAnimationFrame, type BuildingAmbientEffect } from './building-ambient-fx';
import { random01, seedFrom } from '../sim/random';

export interface EffectSample { frame: number; alpha: number; done: boolean }
const cycleSeconds = (effect: ParticleEffect): number => Math.max(0.001, (effect.cycleSeconds[0] + effect.cycleSeconds[1]) / 2);
const stopSeconds = (effect: ParticleEffect): number => effect.stopMode === 'Fade' ? effect.stopDuration ?? effect.fadeOutSeconds : 0;

/** Once plays its flipbook then holds its last frame for the stop fade. */
export function effectSample(effect: ParticleEffect, ageSeconds: number, startDelaySeconds: number): EffectSample {
  const age = ageSeconds - startDelaySeconds;
  if (age < 0) return { frame: 0, alpha: 0, done: false };
  const cycle = cycleSeconds(effect), frames = Math.max(1, effect.atlas.framesInFile);
  const fadeIn = effect.startMode === 'Fade' ? effect.startDuration ?? effect.fadeInSeconds : effect.fadeInSeconds;
  const fadeOut = stopSeconds(effect);
  const frame = effect.loop ? Math.floor(age / cycle * frames) % frames : Math.min(frames - 1, Math.floor(age / cycle * frames));
  let alpha = effect.alpha ?? 1;
  if (fadeIn > 0) alpha *= Math.min(1, age / fadeIn);
  if (!effect.loop && age >= cycle && fadeOut > 0) alpha *= Math.max(0, 1 - (age - cycle) / fadeOut);
  if (effect.alphaStart !== undefined && effect.alphaEnd !== undefined) {
    alpha *= effect.alphaStart + (effect.alphaEnd - effect.alphaStart) * Math.min(1, age / cycle);
  }
  return { frame, alpha: Math.min(1, Math.max(0, alpha)), done: !effect.loop && age >= cycle + fadeOut };
}

export interface PackingDustAnchor {
  entityId: number;
  position: { x: number; y: number };
  progress: number;
}

interface ActiveEffect {
  definition: ParticleEffect;
  point: { x: number; y: number };
  piece: ReturnType<typeof makePiece>;
  started?: number;
  requestedReal: number;
  delay: number;
  entityId?: number;
  keyId?: number;
  stopped?: number;
  offsetY: number;
}

interface AmbientFlipbookInstance {
  mode: 'flipbook';
  key: string;
  entityId: number;
  effectName: string;
  definition: ParticleEffect;
  world: { x: number; y: number };
  screenOffset: { x: number; y: number };
  phase: number;
  piece: ReturnType<typeof makePiece>;
}

interface AmbientProceduralSmokeInstance {
  mode: 'procedural-smoke';
  key: string;
  entityId: number;
  effectName: 'smoke_chimney';
  world: { x: number; y: number };
  screenOffset: { x: number; y: number };
  phase: number;
  container: THREE.Group;
  puffs: THREE.Mesh[];
}

type ActiveAmbient = AmbientFlipbookInstance | AmbientProceduralSmokeInstance;

interface PackingDustInstance {
  entityId: number;
  position: { x: number; y: number };
  progress: number;
  container: THREE.Group;
  puffs: THREE.Mesh[];
}

/** Soft 3-lobe radial wisp texture shared by procedural chimney smoke & assembly dust fallbacks. */
function createProceduralPuffTexture(): THREE.DataTexture {
  const size = 32;
  const data = new Uint8Array(size * size * 4);
  const lobes: readonly [number, number, number, number][] = [
    [0.50, 0.50, 0.34, 0.90],
    [0.37, 0.44, 0.24, 0.55],
    [0.62, 0.56, 0.23, 0.50],
  ];
  for (let y = 0; y < size; y++) {
    const ny = (y + 0.5) / size;
    for (let x = 0; x < size; x++) {
      const nx = (x + 0.5) / size;
      let density = 0;
      for (const [cx, cy, r, weight] of lobes) {
        const d = Math.hypot(nx - cx, ny - cy) / r;
        if (d < 1) {
          const s = 1 - d * d;
          density += s * s * weight;
        }
      }
      const edge = Math.hypot(nx - 0.5, ny - 0.5) * 2;
      const edgeFade = edge >= 0.94 ? 0 : Math.min(1, (0.94 - edge) / 0.22);
      const alpha = Math.max(0, Math.min(1, density * edgeFade));
      const shade = Math.round(192 + 44 * Math.min(1, density));
      const i = (y * size + x) * 4;
      data[i] = shade;
      data[i + 1] = shade;
      data[i + 2] = Math.max(0, shade - 4);
      data[i + 3] = Math.round(alpha * 255);
    }
  }
  const texture = new THREE.DataTexture(data, size, size);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  return texture;
}

const CHIMNEY_SMOKE_PUFFS = 3;
const CHIMNEY_SMOKE_CYCLE_SECONDS = 3.0;
const PACKING_DUST_PUFFS = 2;

export class EffectPlayer {
  readonly group = new THREE.Group();
  private effects = new Set<ActiveEffect>();
  private keyed = new Map<number, ActiveEffect>();
  private ambient = new Map<string, ActiveAmbient>();
  private packingDust = new Map<number, PackingDustInstance>();
  private wantedAmbient = new Set<string>();
  private wantedPacking = new Set<number>();
  private puffTexture?: THREE.DataTexture;
  private random: { seed: number };

  constructor(seed: number, private assets?: ContentAssets) {
    this.random = { seed: seedFrom(seed ^ 0x49e7) };
    this.preload();
  }

  /** Warm only brief feedback. Idlepointer is explicitly played Once by the UI
   * despite its source Loop definition; large, long-lived effects load on demand. */
  private preload(): void {
    const names = new Set(['move', 'idlepointer']);
    for (const entity of Object.values(this.assets?.entities ?? {})) {
      for (const name of [entity.spawnEffect, entity.researchingEffect, entity.researchCompleteEffect, entity.constructionEffect]) {
        if (name) names.add(name);
      }
    }
    const images = new Set<string>();
    for (const name of names) {
      const effect = this.assets?.particles?.[name];
      if (!effect || (name !== 'idlepointer' && (effect.loop || Math.max(...effect.cycleSeconds) > 1))) continue;
      for (const page of effect.atlas.pages ?? [effect.atlas]) images.add(page.image);
    }
    for (const image of images) this.assets?.loadTexture?.(image);
  }

  private ready(effect: ParticleEffect): boolean {
    // Touch all pages while active, but do not permanently pin feedback art.
    // Visit every page even on a miss so multi-page loads start together.
    const pages = effect.atlas.pages;
    if (!pages) return !!spriteTexture(this.assets!, effect.atlas.image);
    let allReady = true;
    for (let i = 0; i < pages.length; i++) {
      if (!spriteTexture(this.assets!, pages[i].image)) allReady = false;
    }
    return allReady;
  }

  spawn(name: string, point: { x: number; y: number }, gameSeconds: number, realSeconds = gameSeconds,
    options: { entityId?: number; keyId?: number; once?: boolean; offsetY?: number } = {}): void {
    const source = this.assets?.particles?.[name];
    if (!source) return; // Open fallback deliberately has no invented art.
    const definition = options.once ? { ...source, loop: false } : source;
    const piece = makePiece();
    piece.mesh.name = `feedback:${name}`;
    this.group.add(piece.mesh);
    const [low, high] = definition.startDelay ?? [0, 0];
    const active: ActiveEffect = { definition, piece, point: { ...point },
      started: this.ready(definition) ? (definition.timer === 'Real' ? realSeconds : gameSeconds) : undefined,
      requestedReal: realSeconds,
      delay: low + (high - low) * random01(this.random),
      entityId: options.entityId, keyId: options.keyId, offsetY: options.offsetY ?? 0 };
    this.effects.add(active);
    if (active.keyId !== undefined) this.keyed.set(active.keyId, active);
  }

  start(id: number, name: string, point: { x: number; y: number }, gameSeconds: number, realSeconds = gameSeconds): void {
    const old = this.keyed.get(id);
    if (old && old.stopped === undefined && old.piece.mesh.name === `feedback:${name}`) return;
    if (old) this.remove(old);
    this.spawn(name, point, gameSeconds, realSeconds, { entityId: id, keyId: id });
  }

  stop(id: number, gameSeconds: number, realSeconds = gameSeconds): void {
    const active = this.keyed.get(id);
    if (active && active.stopped === undefined) active.stopped = active.definition.timer === 'Real' ? realSeconds : gameSeconds;
  }

  private remove(active: ActiveEffect): void {
    this.group.remove(active.piece.mesh);
    active.piece.mesh.geometry.dispose();
    (active.piece.mesh.material as THREE.Material).dispose();
    this.effects.delete(active);
    if (active.keyId !== undefined) this.keyed.delete(active.keyId);
  }

  private getPuffTexture(): THREE.DataTexture {
    return this.puffTexture ??= createProceduralPuffTexture();
  }

  private createPuffMeshes(count: number, colorHex: number): THREE.Mesh[] {
    const map = this.getPuffTexture();
    const puffs: THREE.Mesh[] = [];
    for (let i = 0; i < count; i++) {
      const mat = new THREE.MeshBasicMaterial({
        map,
        color: colorHex,
        transparent: true,
        depthWrite: false,
        depthTest: false,
        opacity: 0,
      });
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat);
      mesh.visible = false;
      puffs.push(mesh);
    }
    return puffs;
  }

  private removeAmbient(inst: ActiveAmbient): void {
    if (inst.mode === 'flipbook') {
      this.group.remove(inst.piece.mesh);
      inst.piece.mesh.geometry.dispose();
      (inst.piece.mesh.material as THREE.Material).dispose();
    } else {
      this.group.remove(inst.container);
      for (const puff of inst.puffs) {
        puff.geometry.dispose();
        (puff.material as THREE.Material).dispose();
      }
    }
    this.ambient.delete(inst.key);
  }

  private removePackingDust(inst: PackingDustInstance): void {
    this.group.remove(inst.container);
    for (const puff of inst.puffs) {
      puff.geometry.dispose();
      (puff.material as THREE.Material).dispose();
    }
    this.packingDust.delete(inst.entityId);
  }

  /**
   * Synchronize looping ambient building emitters (#441) such as Blacksmith
   * `smoke_chimney` and Dock `dock_seagulls`. Uses the published AoE2:DE
   * particle flipbook when present in `assets.particles`, and falls back to a
   * subtle rising procedural smoke wisp for `smoke_chimney` when the manifest
   * predates particle publication or runs in open-content mode.
   */
  syncAmbient(buildings: readonly BuildingAmbientEffect[]): void {
    const wanted = this.wantedAmbient;
    wanted.clear();
    for (let b = 0; b < buildings.length; b++) {
      const building = buildings[b];
      for (let a = 0; a < building.anchors.length; a++) {
        const anchor = building.anchors[a];
        const definition = this.assets?.particles?.[anchor.effect];
        const mode = definition ? 'flipbook'
          : anchor.effect === 'smoke_chimney' ? 'procedural-smoke' : undefined;
        if (!mode) continue;
        const key = `${building.entityId}:${anchor.index}`;
        wanted.add(key);
        const existing = this.ambient.get(key);
        if (existing && existing.mode === mode && existing.effectName === anchor.effect
          && (existing.mode !== 'flipbook' || existing.definition === definition)) {
          existing.world.x = anchor.world.x;
          existing.world.y = anchor.world.y;
          existing.screenOffset.x = anchor.screenOffset.x;
          existing.screenOffset.y = anchor.screenOffset.y;
          existing.phase = anchor.phase;
          continue;
        }
        if (existing) this.removeAmbient(existing);
        if (mode === 'flipbook' && definition) {
          const piece = makePiece();
          piece.mesh.name = `ambient:${anchor.effect}`;
          this.group.add(piece.mesh);
          this.ready(definition);
          this.ambient.set(key, {
            mode: 'flipbook',
            key,
            entityId: building.entityId,
            effectName: anchor.effect,
            definition,
            world: { x: anchor.world.x, y: anchor.world.y },
            screenOffset: { x: anchor.screenOffset.x, y: anchor.screenOffset.y },
            phase: anchor.phase,
            piece,
          });
        } else {
          const container = new THREE.Group();
          container.name = 'ambient:smoke_chimney:fallback';
          const puffs = this.createPuffMeshes(CHIMNEY_SMOKE_PUFFS, 0xe8e8e6);
          container.add(...puffs);
          this.group.add(container);
          this.ambient.set(key, {
            mode: 'procedural-smoke',
            key,
            entityId: building.entityId,
            effectName: 'smoke_chimney',
            world: { x: anchor.world.x, y: anchor.world.y },
            screenOffset: { x: anchor.screenOffset.x, y: anchor.screenOffset.y },
            phase: anchor.phase,
            container,
            puffs,
          });
        }
      }
    }
    for (const [key, inst] of this.ambient) {
      if (!wanted.has(key)) this.removeAmbient(inst);
    }
  }

  /** Synchronize subtle low-ground assembly dust wisps under packing/unpacking siege engines (#442). */
  syncPackingDust(anchors: readonly PackingDustAnchor[]): void {
    const wanted = this.wantedPacking;
    wanted.clear();
    for (let i = 0; i < anchors.length; i++) {
      const anchor = anchors[i];
      wanted.add(anchor.entityId);
      const existing = this.packingDust.get(anchor.entityId);
      if (existing) {
        existing.position.x = anchor.position.x;
        existing.position.y = anchor.position.y;
        existing.progress = anchor.progress;
        continue;
      }
      const container = new THREE.Group();
      container.name = 'ambient:packing-dust';
      const puffs = this.createPuffMeshes(PACKING_DUST_PUFFS, 0xd8cab0);
      container.add(...puffs);
      this.group.add(container);
      this.packingDust.set(anchor.entityId, {
        entityId: anchor.entityId,
        position: { x: anchor.position.x, y: anchor.position.y },
        progress: anchor.progress,
        container,
        puffs,
      });
    }
    for (const [id, inst] of this.packingDust) {
      if (!wanted.has(id)) this.removePackingDust(inst);
    }
  }

  reset(seed: number): void {
    for (const active of this.effects) this.remove(active);
    for (const inst of this.ambient.values()) this.removeAmbient(inst);
    for (const inst of this.packingDust.values()) this.removePackingDust(inst);
    this.random = { seed: seedFrom(seed ^ 0x49e7) };
  }

  setAssets(assets: ContentAssets | undefined): void {
    for (const active of this.effects) this.remove(active);
    for (const inst of this.ambient.values()) this.removeAmbient(inst);
    for (const inst of this.packingDust.values()) this.removePackingDust(inst);
    this.assets = assets;
    this.preload();
  }

  update(gameSeconds: number, realSeconds = gameSeconds, visibleIds?: ReadonlySet<number>,
    elevation: (point: { x: number; y: number }) => number = () => 0): void {
    for (const active of this.effects) {
      const effect = active.definition;
      if (active.entityId !== undefined && visibleIds && !visibleIds.has(active.entityId)) {
        this.remove(active); continue;
      }
      const now = effect.timer === 'Real' ? realSeconds : gameSeconds;
      if (active.started === undefined) {
        // One-shots must not appear stale. Research loops remain current while
        // their key lives; stop/death/fog still dispose them before readiness.
        if ((!effect.loop && realSeconds - active.requestedReal >= 2) || active.stopped !== undefined) {
          this.remove(active); continue;
        }
        if (!this.ready(effect)) continue;
        active.started = now;
      } else if (!this.ready(effect)) {
        // Active pages are touched every frame; an unexpected loss must not
        // leave a disposed texture bound or restart a half-played cue.
        this.remove(active); continue;
      }
      const sample = effectSample(effect, now - active.started, active.delay);
      if (sample.done || (active.stopped !== undefined && now - active.stopped >= stopSeconds(effect))) {
        this.remove(active); continue;
      }
      if (active.stopped !== undefined) sample.alpha *= Math.max(0, 1 - (now - active.stopped) / stopSeconds(effect));
      // applyFrame preserves the source hotspot; never overwrite its position.
      applyFrame(active.piece, this.assets!, effect.atlas, sample.frame, active.point, 0xffffff);
      active.piece.mesh.position.y += elevation(active.point) + active.offsetY;
      const depth = isoDepth(active.point.x, active.point.y);
      active.piece.mesh.renderOrder = effect.layer === 'Terrain' ? groundLayerOrder(950, depth)
        : effect.layer === 'Top' ? rallyLayerOrder(depth) : spriteLayerOrder(depth, effect.sortBias ?? 0);
      (active.piece.mesh.material as THREE.Material).opacity = sample.alpha;
    }

    const safeGameTime = Number.isFinite(gameSeconds) ? Math.max(0, gameSeconds) : 0;
    for (const inst of this.ambient.values()) {
      if (visibleIds && !visibleIds.has(inst.entityId)) {
        this.removeAmbient(inst); continue;
      }
      if (inst.mode === 'flipbook') {
        const effect = inst.definition;
        if (!this.assets || !this.ready(effect)) {
          inst.piece.mesh.visible = false;
          continue;
        }
        const now = effect.timer === 'Real' ? realSeconds : safeGameTime;
        const frame = ambientAnimationFrame(inst, effect, now);
        applyFrame(inst.piece, this.assets, effect.atlas, frame, inst.world, 0xffffff);
        inst.piece.mesh.position.x += inst.screenOffset.x;
        inst.piece.mesh.position.y += elevation(inst.world) + inst.screenOffset.y;
        const depth = isoDepth(inst.world.x, inst.world.y);
        inst.piece.mesh.renderOrder = effect.layer === 'Terrain' ? groundLayerOrder(950, depth)
          : effect.layer === 'Top' ? rallyLayerOrder(depth)
            : spriteLayerOrder(depth, effect.sortBias ?? 9);
        (inst.piece.mesh.material as THREE.Material).opacity = Math.min(1, Math.max(0, effect.alpha ?? 1));
      } else {
        const iso = worldToIso(inst.world.x, inst.world.y);
        const baseX = iso.x + inst.screenOffset.x;
        const baseY = iso.y + elevation(inst.world) + inst.screenOffset.y;
        const depth = isoDepth(inst.world.x, inst.world.y);
        for (let k = 0; k < inst.puffs.length; k++) {
          const rawU = (safeGameTime / CHIMNEY_SMOKE_CYCLE_SECONDS + inst.phase + k / inst.puffs.length) % 1;
          const u = rawU < 0 ? rawU + 1 : rawU;
          const riseY = 4 + u * 34;
          const driftX = u * 12 + Math.sin((u * 2 + inst.phase + k * 0.37) * Math.PI * 2) * (2.5 + u * 3.5);
          const sizeW = 14 + u * 22;
          const sizeH = 12 + u * 18;
          const fadeIn = Math.min(1, u / 0.18);
          const fadeOut = Math.pow(Math.max(0, 1 - u), 1.35);
          const opacity = 0.42 * fadeIn * fadeOut;
          const puff = inst.puffs[k];
          puff.visible = opacity > 0.005;
          puff.position.set(baseX + driftX, baseY + riseY, 0);
          puff.scale.set(sizeW, sizeH, 1);
          puff.renderOrder = spriteLayerOrder(depth, 9 + k * 0.01);
          (puff.material as THREE.MeshBasicMaterial).opacity = opacity;
        }
      }
    }

    for (const inst of this.packingDust.values()) {
      if (visibleIds && !visibleIds.has(inst.entityId)) {
        this.removePackingDust(inst); continue;
      }
      const iso = worldToIso(inst.position.x, inst.position.y);
      const baseY = iso.y + elevation(inst.position);
      const depth = isoDepth(inst.position.x, inst.position.y);
      const envelope = Math.sin(Math.max(0, Math.min(1, inst.progress)) * Math.PI);
      for (let k = 0; k < inst.puffs.length; k++) {
        const rawU = (safeGameTime / 1.4 + inst.entityId * 0.37 + k * 0.5) % 1;
        const u = rawU < 0 ? rawU + 1 : rawU;
        const side = k === 0 ? -1 : 1;
        const dx = side * (10 + u * 16);
        const dy = 2 + u * 12;
        const size = 12 + u * 14;
        const opacity = 0.28 * envelope * Math.min(1, u / 0.2) * Math.pow(Math.max(0, 1 - u), 1.4);
        const puff = inst.puffs[k];
        puff.visible = opacity > 0.005;
        puff.position.set(iso.x + dx, baseY + dy, 0);
        puff.scale.set(size * 1.25, size * 0.85, 1);
        puff.renderOrder = spriteLayerOrder(depth, 2 + k * 0.01);
        (puff.material as THREE.MeshBasicMaterial).opacity = opacity;
      }
    }
  }
}
