/**
 * Directional hill illumination for the world terrain (#417), shared by the
 * base ground meshes and every blend overlay drawn over them.
 *
 * The editor reference lights screen-right-facing slopes (#160), as does
 * `minimapReliefShade`: with +x down-left and +y down-right, tile direction
 * (+dx, -dy) projects to pure screen-left, so a surface climbs toward
 * screen-left exactly when its height increases along +dx - dy -- and the
 * slope below it faces screen-right and is lit.
 *
 * #417 strengthens only that signed slope term (0.07 per level-tile before,
 * 0.12 now) and gives lit faces modest headroom above 1. The flat/altitude
 * base response is exactly the old one -- `0.82 + level/maxElevation * 0.16`,
 * 0.98 on a uniformly flat board -- so flat lowland, farm crossings and the
 * ground under open water on mixed boards keep the brightness #401 and the
 * water tile path were calibrated against; only a slope's facing can move a
 * tile's shade now. The slope is measured from the same averaged corner
 * heights the terrain mesh renders with, so the shade never claims a slope
 * the drawn geometry does not have. Strength and clamps remain approximations
 * informed by the reference's orientation, not DE's lightmap; the ceiling
 * bounds the vertex factor only, not per-pixel products with the texture.
 */
export const HILL_LIGHT = {
  /** The old base at sea level, unchanged from the previous model. */
  base: 0.82,
  /** Shade per elevation level per tile of screen-right-facing climb. */
  strength: 0.12,
  /** Lowest shade, retained from the previous model so no shadow is new-crushed. */
  floor: 0.68,
  /** Highest shade: lit faces keep headroom above the old 1.0 clamp. */
  ceiling: 1.15,
} as const;

/**
 * The climb rate of `sample` toward screen-left at (x, y), in elevation
 * levels per tile: the +dx - dy convention the editor reference and the
 * minimap both use (#160). Positive means the surface descends toward
 * screen-right, so the slope faces screen-right and is lit.
 */
export function directionalSlope(
  sample: (x: number, y: number) => number, x: number, y: number,
): number {
  return (sample(x + 1, y) - sample(x - 1, y)) / 2
    - (sample(x, y + 1) - sample(x, y - 1)) / 2;
}

/**
 * The terrain shade for one vertex: the old base plus its altitude term,
 * plus the signed directional relief -- brighter climbing toward
 * screen-left (its screen-right face is lit), darker descending -- clamped
 * to the same floor as before with headroom above 1 for lit faces.
 */
export function hillShade(altitude: number, slope: number): number {
  const shade = HILL_LIGHT.base + altitude + slope * HILL_LIGHT.strength;
  return Math.max(HILL_LIGHT.floor, Math.min(HILL_LIGHT.ceiling, shade));
}
