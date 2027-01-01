/** Open geometric pieces for the seated view. All lengths are in iso.ts
 * pixels (96 × 48 per tile), not tile coordinates. No map or asset lookup. */
import * as THREE from 'three';
import type { ObservedEntity } from '../protocol/types';
import { isBuilding } from '../sim/data';
import type { Point } from '../sim/types';
import { isoDepth, isoToWorld, worldToIso } from './iso';
import { visibleTerrain, type SeatedCamera, type TerrainObservation } from './seated-model';

/** Bake flat shading and the owner livery into one mesh per appearance.
 * An unlit material keeps the sun-facing colours in the scoreboard palette. */
function figure(entity: ObservedEntity, livery: string): THREE.BufferGeometry {
  const positions: number[] = [], colors: number[] = [];
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  function part(shape: THREE.BufferGeometry, paint: string | number, x: number, y: number, z = 0) {
    const color = new THREE.Color(paint);
    const points = shape.getAttribute('position');
    const index = shape.index;
    for (let i = 0; i < (index?.count ?? points.count); i += 3) {
      a.fromBufferAttribute(points, index ? index.getX(i) : i);
      b.fromBufferAttribute(points, index ? index.getX(i + 1) : i + 1);
      c.fromBufferAttribute(points, index ? index.getX(i + 2) : i + 2);
      for (const p of [a, b, c]) positions.push(p.x + x, p.y + y, p.z + z);
      const normal = b.sub(a).cross(c.sub(a)).normalize();
      const light = normal.x > 0.15 ? 0.56 : normal.y < -0.2 ? 0.35 : 1;
      for (let j = 0; j < 3; j++) colors.push(color.r * light, color.g * light, color.b * light);
    }
    shape.dispose();
  }
  const timber = 0x523225;
  if (isBuilding(entity.kind)) {
    const hall = entity.kind === 'town-center';
    const size = hall ? 92 : 54, height = hall ? 58 : 34;
    const block = (h: number) => new THREE.BoxGeometry(size, h, size).rotateY(Math.PI / 4);
    part(block(height), 0xffdea2, 0, height / 2);
    part(block(9), timber, 0, 4);
    part(block(7), livery, 0, height - 4);
    part(new THREE.BoxGeometry(18, 28, 3).rotateY(-Math.PI / 4), timber, -size * 0.36, 14, size * 0.36);
    const roof = size * 0.6;
    part(new THREE.ConeGeometry(size * 0.84, roof, 4), livery, 0, height + roof / 2);
    if (hall) {
      part(new THREE.BoxGeometry(4, 38, 4), timber, 0, height + roof + 14);
      part(new THREE.BoxGeometry(29, 17, 3), livery, 15, height + roof + 24);
    }
  } else if (entity.owner === 0) {
    if (entity.resource === 'wood') {
      part(new THREE.CylinderGeometry(5, 6, 22, 6), timber, 0, 11);
      part(new THREE.ConeGeometry(21, 54, 7), 0x234e39, 0, 42);
      part(new THREE.ConeGeometry(16, 42, 7), 0x387851, 0, 56);
    } else if (entity.kind === 'relic') {
      part(new THREE.BoxGeometry(17, 27, 17).rotateY(Math.PI / 4), 0xffdd75, 0, 14);
    } else {
      const paint = entity.resource === 'gold' ? 0xffca42 : entity.resource === 'stone' ? 0xb9bbc5
        : entity.resource === 'food' ? 0xe8855a : 0xe7d9bd;
      part(new THREE.DodecahedronGeometry(17).scale(1.15, 0.78, 1), paint, 0, 12);
    }
  } else {
    const villager = entity.kind === 'villager';
    for (const x of [-5, 5]) part(new THREE.BoxGeometry(7, 13, 9), timber, x, 6);
    part(new THREE.CylinderGeometry(9, 12, 22, 8), livery, 0, 21);
    part(new THREE.DodecahedronGeometry(8), 0xffce97, 0, 38);
    part(new THREE.CylinderGeometry(5, villager ? 13 : 9, 6, 8), villager ? 0xf6ca65 : 0xa6b9c9, 0, 45);
    if (!villager) part(new THREE.CylinderGeometry(2, 2, 55, 5), timber, 14, 27);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  // Tilt toward the viewer so the ground-plane diamond has the tile's 2:1 aspect.
  return geometry.rotateX(Math.PI / 6);
}

/** One epoch's displayed objects double as the pick list. No remembered
 * positions, and no geometry retained after its last instance disappears. */
export class SeatedActors extends THREE.Group {
  private readonly pieces = new Map<number, THREE.Mesh>();
  private readonly shapes = new Map<string, THREE.BufferGeometry>();
  private readonly material = new THREE.MeshBasicMaterial({ vertexColors: true });
  private readonly ring = new THREE.Mesh(new THREE.RingGeometry(0.88, 1, 48), new THREE.MeshBasicMaterial({ color: 0xffffff }));

  constructor(private readonly colorOf: (owner: number) => string) {
    super();
    this.ring.visible = false;
    this.add(this.ring);
  }

  sync(entities: readonly ObservedEntity[], selected?: number): boolean {
    const present = new Set<number>(), used = new Set<string>();
    let changed = false;
    for (const entity of entities) {
      const color = this.colorOf(entity.owner);
      const key = `${entity.kind}:${entity.resource ?? ''}:${entity.owner}:${color}`;
      present.add(entity.id);
      used.add(key);
      let geometry = this.shapes.get(key);
      if (!geometry) this.shapes.set(key, geometry = figure(entity, color));
      let mesh = this.pieces.get(entity.id);
      if (!mesh) {
        mesh = new THREE.Mesh(geometry, this.material);
        // Keep the entire solid above terrain (z=0) and the ring (z=2).
        // Compress only depth so nearby bodies layer by their ground position.
        mesh.scale.z = 0.01;
        mesh.userData.id = entity.id;
        this.pieces.set(entity.id, mesh);
        this.add(mesh);
        changed = true;
      }
      const at = worldToIso(entity.x, entity.y);
      if (mesh.geometry !== geometry || at.x !== mesh.position.x || at.y !== mesh.position.y || !mesh.position.z) {
        mesh.geometry = geometry;
        mesh.position.set(at.x, at.y, 5 + isoDepth(entity.x, entity.y));
        mesh.updateMatrixWorld();
        changed = true;
      }
      if (selected === entity.id) {
        const radius = entity.kind === 'town-center' ? 91 : isBuilding(entity.kind) ? 54 : 22;
        this.ring.scale.set(radius, radius / 2, 1);
        this.ring.position.set(at.x, at.y, 2);
      }
    }
    for (const [id, mesh] of this.pieces) {
      if (present.has(id)) continue;
      this.remove(mesh);
      this.pieces.delete(id);
      changed = true;
    }
    for (const [key, geometry] of this.shapes) {
      if (used.has(key)) continue;
      geometry.dispose();
      this.shapes.delete(key);
    }
    const choice = selected !== undefined && present.has(selected) ? selected : undefined;
    if (choice !== this.ring.userData.id) {
      this.ring.userData.id = choice;
      this.ring.visible = choice !== undefined;
      changed = true;
    }
    return changed;
  }

  /** Cast through the drawn body, including hats and roofs above the ground
   * anchor. The caller also checks admission against the latest observation. */
  pick(at: Point, admits: (id: number) => boolean, reach = 0): number | undefined {
    const { x, y } = worldToIso(at.x, at.y);
    const ray = new THREE.Raycaster(new THREE.Vector3(x, y, 1000), new THREE.Vector3(0, 0, -1));
    const hit = ray.intersectObjects([...this.pieces.values()], false).find(hit => admits(hit.object.userData.id));
    if (hit || !reach) return hit?.object.userData.id;
    // Preserve the foot tolerance, but only at *drawn* positions. A pending
    // view may have moved a piece or introduced a unit not yet on screen.
    let nearest: number | undefined;
    for (const [id, mesh] of this.pieces) {
      const ground = isoToWorld(mesh.position.x, mesh.position.y);
      const gap = Math.hypot(ground.x - at.x, ground.y - at.y);
      if (gap <= reach && admits(id)) { nearest = id; reach = gap; }
    }
    return nearest;
  }

  dispose(): void {
    this.sync([]);
    this.ring.geometry.dispose();
    this.ring.material.dispose();
    this.material.dispose();
    this.clear();
  }
}

function terrainGeometry(observation: TerrainObservation): THREE.BufferGeometry {
  const positions: number[] = [], colors: number[] = [], indices: number[] = [];
  const color = new THREE.Color();
  for (const tile of visibleTerrain(observation)) {
    const base = positions.length / 3;
    const corners = [
      worldToIso(tile.x, tile.y), worldToIso(tile.x + 1, tile.y),
      worldToIso(tile.x + 1, tile.y + 1), worldToIso(tile.x, tile.y + 1),
    ];
    for (const corner of corners) positions.push(corner.x, corner.y, 0);
    if (tile.terrain === 0) color.setHex(0x53763e);
    else color.setHSL((tile.terrain * 47 % 360) / 360, 0.28, 0.30, THREE.SRGBColorSpace);
    for (let i = 0; i < 4; i++) colors.push(color.r, color.g, color.b);
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.setIndex(indices);
  return geometry;
}

export interface SeatedFlare {
  readonly x: number;
  readonly y: number;
  readonly seat: number;
  readonly alpha: number;
  readonly radius: number;
}

/** Team-colored ground rings for allied flares (#316) in the seated isometric view. */
export class SeatedFlares extends THREE.Group {
  private readonly geometry = new THREE.RingGeometry(0.72, 1, 36);
  private readonly meshes: THREE.Mesh<THREE.RingGeometry, THREE.MeshBasicMaterial>[] = [];

  constructor(private readonly colorOf: (owner: number) => string) {
    super();
  }

  sync(flares: readonly SeatedFlare[]): boolean {
    if (!flares.length && !this.meshes.length) return false;
    while (this.meshes.length > flares.length) {
      const mesh = this.meshes.pop()!;
      this.remove(mesh);
      mesh.material.dispose();
    }
    for (let i = 0; i < flares.length; i++) {
      const flare = flares[i]!;
      let mesh = this.meshes[i];
      if (!mesh) {
        mesh = new THREE.Mesh(this.geometry, new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false }));
        this.meshes.push(mesh);
        this.add(mesh);
      }
      const at = worldToIso(flare.x, flare.y);
      mesh.material.color.set(this.colorOf(flare.seat));
      mesh.material.opacity = Math.max(0, Math.min(1, flare.alpha));
      mesh.scale.set(flare.radius, flare.radius / 2, 1);
      mesh.position.set(at.x, at.y, 2.5);
      mesh.userData.seat = flare.seat;
    }
    return true;
  }

  dispose(): void {
    this.sync([]);
    this.geometry.dispose();
    this.clear();
  }
}

export class SeatedScene {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 2000);
  private actors?: SeatedActors;
  private flares?: SeatedFlares;
  private terrain?: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
  private observation?: TerrainObservation;

  constructor(private readonly canvas: HTMLCanvasElement, private readonly colorOf: (seat: number) => string) {
    this.renderer = new THREE.WebGLRenderer({ canvas });
    this.renderer.setClearColor(0x0b0d0a, 1);
  }

  pick(at: Point, admits: (id: number) => boolean, reach: number): number | undefined {
    return this.actors?.pick(at, admits, reach);
  }

  render(observation: TerrainObservation, entities: readonly ObservedEntity[], selected: number | undefined,
    camera: SeatedCamera, zoom: number, flares: readonly SeatedFlare[] = []): void {
    if (!this.actors) this.scene.add(this.actors = new SeatedActors(this.colorOf));
    if (!this.flares) this.scene.add(this.flares = new SeatedFlares(this.colorOf));
    let changed = this.actors.sync(entities, selected);
    if (this.flares.sync(flares)) changed = true;
    if (this.observation !== observation) {
      this.observation = observation;
      const geometry = terrainGeometry(observation);
      if (this.terrain) {
        this.terrain.geometry.dispose();
        this.terrain.geometry = geometry;
      } else {
        this.terrain = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ vertexColors: true }));
        this.scene.add(this.terrain);
      }
      changed = true;
    }
    const centre = worldToIso(camera.x, camera.y);
    if (this.camera.position.x !== centre.x || this.camera.position.y !== centre.y || this.camera.zoom !== zoom
      || !this.camera.position.z) {
      this.camera.left = -this.canvas.width / 2;
      this.camera.right = this.canvas.width / 2;
      this.camera.top = this.canvas.height / 2;
      this.camera.bottom = -this.canvas.height / 2;
      this.camera.zoom = zoom;
      this.camera.position.set(centre.x, centre.y, 1000);
      this.camera.updateProjectionMatrix();
      changed = true;
    }
    // Time, stockpiles and production clocks alone don't change a single pixel.
    if (changed) this.renderer.render(this.scene, this.camera);
  }

  clear(): void {
    this.actors?.dispose();
    this.actors = undefined;
    this.flares?.dispose();
    this.flares = undefined;
    this.terrain?.geometry.dispose();
    this.terrain?.material.dispose();
    this.terrain = undefined;
    this.observation = undefined;
    this.scene.clear();
    this.camera.position.set(0, 0, 0);
    this.renderer.renderLists.dispose();
    this.renderer.clear();
  }

  dispose(): void {
    if (this.actors) this.clear();
    this.renderer.dispose();
  }
}
