/**
 * Pure presentation-only camera math: zoom-to-cursor, middle-mouse drag pan,
 * normalized 8-direction arrow-key pan, and isometric map bounds clamping.
 * Never mutates simulation state or iso handedness.
 */
import type { Point } from '../sim/types';
import { TILE_H, TILE_W, worldToIso } from './iso';

export const MIN_CAMERA_ZOOM = 0.4;
export const MAX_CAMERA_ZOOM = 2;
export const KEYBOARD_PAN_SPEED = 900;

export interface CameraBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

export function cameraBoundsForMap(width: number, height: number): CameraBounds {
  const bottom = worldToIso(width, height);
  const limitX = Math.abs((width + height) * TILE_W / 4);
  return {
    minX: -limitX,
    maxX: limitX,
    minY: bottom.y - TILE_H,
    maxY: TILE_H * 2,
  };
}

export function clampCameraCenter(center: Point, bounds: CameraBounds): Point {
  return {
    x: Math.max(bounds.minX, Math.min(bounds.maxX, center.x)),
    y: Math.max(bounds.minY, Math.min(bounds.maxY, center.y)),
  };
}

/**
 * Zoom around the mouse cursor so the isometric world point directly beneath
 * `(cursor.x, cursor.y)` remains stationary across wheel ticks.
 */
export function zoomCameraAtCursor(
  center: Point,
  zoom: number,
  deltaY: number,
  cursor: Point,
  viewport: { width: number; height: number },
  bounds: CameraBounds,
): { center: Point; zoom: number } {
  const factor = deltaY > 0 ? 0.9 : deltaY < 0 ? 1.1 : 1;
  const nextZoom = Math.max(MIN_CAMERA_ZOOM, Math.min(MAX_CAMERA_ZOOM, zoom * factor));
  if (nextZoom === zoom) return { center: clampCameraCenter(center, bounds), zoom };
  const ox = cursor.x - viewport.width / 2;
  const oy = -(cursor.y - viewport.height / 2);
  const scaleDiff = 1 / zoom - 1 / nextZoom;
  const shifted = {
    x: center.x + ox * scaleDiff,
    y: center.y + oy * scaleDiff,
  };
  return { center: clampCameraCenter(shifted, bounds), zoom: nextZoom };
}

/**
 * Grab-and-drag camera pan delta (in orthographic iso units) for middle-mouse
 * dragging from `from` to `to` in screen pixels at `zoom`.
 */
export function dragPanCamera(
  center: Point,
  from: Point,
  to: Point,
  zoom: number,
  bounds: CameraBounds,
): Point {
  return clampCameraCenter({
    x: center.x - (to.x - from.x) / zoom,
    y: center.y + (to.y - from.y) / zoom,
  }, bounds);
}

/**
 * Advance camera center by held arrow keys with zoom-scaled, diagonally
 * normalized speed.
 */
export function stepKeyboardPan(
  center: Point,
  heldKeys: ReadonlySet<string>,
  dt: number,
  zoom: number,
  bounds: CameraBounds,
): Point {
  let dx = 0;
  let dy = 0;
  if (heldKeys.has('ArrowLeft')) dx -= 1;
  if (heldKeys.has('ArrowRight')) dx += 1;
  if (heldKeys.has('ArrowUp')) dy += 1;
  if (heldKeys.has('ArrowDown')) dy -= 1;
  if (dx === 0 && dy === 0) return clampCameraCenter(center, bounds);
  const norm = dx !== 0 && dy !== 0 ? Math.SQRT1_2 : 1;
  const speed = KEYBOARD_PAN_SPEED * dt / zoom;
  return clampCameraCenter({
    x: center.x + dx * norm * speed,
    y: center.y + dy * norm * speed,
  }, bounds);
}
