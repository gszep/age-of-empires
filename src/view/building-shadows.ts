import * as THREE from 'three/webgpu';
import { pass, positionLocal, sRGBTransferEOTF, sRGBTransferOETF, vec4 } from 'three/tsl';
import type { EntityView } from './sprites';

// The opaque ground leaves alpha free for transmission. Preserve the existing
// source-over accumulation (1 - coverage), but don't darken RGB until all
// building masks have landed: the native ceiling applies to their combined mask.
const GROUND = 1;

export function buildingShadowPass(scene: THREE.Scene, camera: THREE.OrthographicCamera) {
  const layers = new THREE.Layers();
  layers.set(GROUND);
  // Three keys render lists by (scene, camera); don't overwrite the list
  // of bodies and overlays while rendering the ground.
  const groundCamera = camera.clone();
  const terrain = pass(scene, groundCamera).setLayers(layers);
  terrain.updateBeforeType = 'render'; // debug readbacks can share a frame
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

  function include(view: EntityView) {
    view.patch?.layers.set(GROUND);
    for (const piece of [view.shadow, ...(view.annexShadows ?? []), ...(view.layerShadows ?? [])]) {
      const mesh = piece.mesh;
      if (mesh.layers.mask === layers.mask) continue;
      mesh.layers.set(GROUND);
      const material = mesh.material as THREE.MeshBasicMaterial;
      material.blending = THREE.CustomBlending;
      material.blendSrc = material.blendSrcAlpha = THREE.ZeroFactor;
      material.blendDst = THREE.OneFactor;
      material.blendDstAlpha = THREE.OneMinusSrcAlphaFactor;
    }
  }
  return { include, setGround: (group: THREE.Group) => group.traverse(object => object.layers.set(GROUND)) };
}
