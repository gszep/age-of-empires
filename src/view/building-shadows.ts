import * as THREE from 'three/webgpu';
import { pass, positionLocal, sRGBTransferEOTF, sRGBTransferOETF, vec4 } from 'three/tsl';
import type { EntityView } from './sprites';

// The opaque ground leaves alpha free for transmission. Preserve the existing
// source-over accumulation (1 - coverage), but don't darken RGB until all
// ground-shadow masks have landed: the native ceiling applies to their combined mask.
export const GROUND_SHADOW_LAYER = 1;

export function buildingShadowPass(scene: THREE.Scene, camera: THREE.OrthographicCamera) {
  const layers = new THREE.Layers();
  layers.set(GROUND_SHADOW_LAYER);
  // Three keys render lists by (scene, camera); don't overwrite the list
  // of bodies and overlays while rendering the ground.
  const groundCamera = camera.clone();
  const terrain = pass(scene, groundCamera).setLayers(layers);
  terrain.updateBeforeType = 'render'; // debug readbacks can share a frame
  const setSize = terrain.setSize.bind(terrain);
  terrain.setSize = (width: number, height: number) => {
    setSize(width, height);
    const w = Math.max(1, Math.floor(terrain.renderTarget.width));
    const h = Math.max(1, Math.floor(terrain.renderTarget.height));
    if (terrain.renderTarget.width !== w || terrain.renderTarget.height !== h) {
      terrain.renderTarget.setSize(w, h);
    }
  };
  const updateBefore = terrain.updateBefore.bind(terrain);
  terrain.updateBefore = frame => {
    camera.updateMatrixWorld();
    groundCamera.copy(camera);
    updateBefore(frame);
  };
  const ground = terrain.getTextureNode();

  // Default (black, strength 1). CombineTerrainSpriteSMP_ps SHDR 246–274,
  // 291, 412–450: twice the modulation alpha capped at 3/8 BEFORE doubling.
  // The matched tower pairs establish the space of the multiplication (#379).
  const attenuation = ground.a.oneMinus().clamp(0, 0.375).mul(2);
  const shaded = sRGBTransferEOTF(sRGBTransferOETF(ground.rgb).mul(attenuation.oneMinus()));
  const material = new THREE.NodeMaterial();
  material.depthTest = material.depthWrite = false;
  material.vertexNode = vec4(positionLocal, 1);
  material.fragmentNode = vec4(attenuation.greaterThan(0).select(shaded, ground.rgb), 1);
  const resolve = new THREE.QuadMesh(material);
  resolve.frustumCulled = false;
  resolve.onBeforeRender = () => { groundCamera.copy(camera); };
  scene.add(resolve);

  function includeMesh(mesh: THREE.Mesh) {
    if (mesh.layers.mask === layers.mask) return;
    mesh.layers.set(GROUND_SHADOW_LAYER);
    const meshMaterial = mesh.material as THREE.MeshBasicMaterial;
    meshMaterial.blending = THREE.CustomBlending;
    meshMaterial.blendSrc = meshMaterial.blendSrcAlpha = THREE.ZeroFactor;
    meshMaterial.blendDst = THREE.OneFactor;
    meshMaterial.blendDstAlpha = THREE.OneMinusSrcAlphaFactor;
    meshMaterial.needsUpdate = true;
  }

  /**
   * Dynamic mobile unit shadows draw directly on main layer 0 right above the
   * resolved static ground+shadow quad (`renderOrder = 0`) and cleanly below
   * ground fog (`900`), selection rings (`950`), and all bodies (`1000+`).
   * Enabling their `dynamicShadowUniform` applies the matching AoE2 sRGB
   * shadow attenuation curve without ever invalidating the cached static
   * `GROUND_SHADOW_LAYER` render target (#455).
   */
  function includeDynamicPiece(piece: EntityView['shadow']) {
    if (piece.dynamicShadowUniform && piece.dynamicShadowUniform.value !== 1) {
      piece.dynamicShadowUniform.value = 1;
    }
    const mesh = piece.mesh;
    if (mesh.layers.mask !== 1) {
      mesh.layers.set(0);
    }
    const meshMaterial = mesh.material as THREE.MeshBasicMaterial;
    if (meshMaterial.blending !== THREE.NormalBlending) {
      meshMaterial.blending = THREE.NormalBlending;
      meshMaterial.needsUpdate = true;
    }
  }

  function includeDynamic(view: EntityView) {
    includeDynamicPiece(view.shadow);
    const annexShadows = view.annexShadows;
    if (annexShadows) {
      for (let i = 0; i < annexShadows.length; i++) includeDynamicPiece(annexShadows[i]);
    }
    const layerShadows = view.layerShadows;
    if (layerShadows) {
      for (let i = 0; i < layerShadows.length; i++) includeDynamicPiece(layerShadows[i]);
    }
  }

  function includeStaticPiece(piece: EntityView['shadow']) {
    if (piece.dynamicShadowUniform && piece.dynamicShadowUniform.value !== 0) {
      piece.dynamicShadowUniform.value = 0;
    }
    includeMesh(piece.mesh);
  }

  function include(view: EntityView) {
    if (view.patch && view.patch.layers.mask !== layers.mask) view.patch.layers.set(GROUND_SHADOW_LAYER);
    includeStaticPiece(view.shadow);
    const annexShadows = view.annexShadows;
    if (annexShadows) {
      for (let i = 0; i < annexShadows.length; i++) includeStaticPiece(annexShadows[i]);
    }
    const layerShadows = view.layerShadows;
    if (layerShadows) {
      for (let i = 0; i < layerShadows.length; i++) includeStaticPiece(layerShadows[i]);
    }
  }

  function includeEntity(view: EntityView) {
    if (view.dynamicShadow) {
      includeDynamic(view);
      return;
    }
    if (view.patch && view.patch.layers.mask !== layers.mask) view.patch.layers.set(GROUND_SHADOW_LAYER);
    if (view.shadow.dynamicShadow) includeDynamicPiece(view.shadow);
    else includeStaticPiece(view.shadow);
    const annexShadows = view.annexShadows;
    if (annexShadows) {
      for (let i = 0; i < annexShadows.length; i++) {
        if (annexShadows[i].dynamicShadow) includeDynamicPiece(annexShadows[i]);
        else includeStaticPiece(annexShadows[i]);
      }
    }
    const layerShadows = view.layerShadows;
    if (layerShadows) {
      for (let i = 0; i < layerShadows.length; i++) {
        if (layerShadows[i].dynamicShadow) includeDynamicPiece(layerShadows[i]);
        else includeStaticPiece(layerShadows[i]);
      }
    }
  }

  function includeScatter(group: THREE.Group) {
    group.traverse(object => {
      if (object instanceof THREE.Mesh && object.userData.shadow) includeMesh(object);
    });
  }

  return {
    include,
    includeDynamic,
    includeEntity,
    includeScatter,
    setGround: (group: THREE.Group) => group.traverse(object => object.layers.set(GROUND_SHADOW_LAYER)),
  };
}
