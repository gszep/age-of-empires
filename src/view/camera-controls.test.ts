import { describe, expect, it } from 'vitest';
import {
  KEYBOARD_PAN_SPEED,
  MAX_CAMERA_ZOOM,
  MIN_CAMERA_ZOOM,
  cameraBoundsForMap,
  dragPanCamera,
  stepKeyboardPan,
  zoomCameraAtCursor,
} from './camera-controls';

const bounds = cameraBoundsForMap(120, 120);
const viewport = { width: 1440, height: 900 };

describe('camera controls: zoom-to-cursor, middle-drag pan, and normalized arrow pan', () => {
  it('keeps the isometric world point directly under the mouse cursor stationary when zooming in and out', () => {
    const startCenter = { x: 100, y: -1200 };
    const startZoom = 0.8;
    const cursor = { x: 1120, y: 240 };

    const isoBefore = {
      x: startCenter.x + (cursor.x - viewport.width / 2) / startZoom,
      y: startCenter.y - (cursor.y - viewport.height / 2) / startZoom,
    };

    const zoomedIn = zoomCameraAtCursor(startCenter, startZoom, -120, cursor, viewport, bounds);
    expect(zoomedIn.zoom).toBeCloseTo(0.88, 6);
    const isoAfterIn = {
      x: zoomedIn.center.x + (cursor.x - viewport.width / 2) / zoomedIn.zoom,
      y: zoomedIn.center.y - (cursor.y - viewport.height / 2) / zoomedIn.zoom,
    };
    expect(isoAfterIn.x).toBeCloseTo(isoBefore.x, 6);
    expect(isoAfterIn.y).toBeCloseTo(isoBefore.y, 6);

    const zoomedOut = zoomCameraAtCursor(zoomedIn.center, zoomedIn.zoom, 120, cursor, viewport, bounds);
    const isoAfterOut = {
      x: zoomedOut.center.x + (cursor.x - viewport.width / 2) / zoomedOut.zoom,
      y: zoomedOut.center.y - (cursor.y - viewport.height / 2) / zoomedOut.zoom,
    };
    expect(isoAfterOut.x).toBeCloseTo(isoBefore.x, 6);
    expect(isoAfterOut.y).toBeCloseTo(isoBefore.y, 6);

    // Clamps cleanly at zoom limits
    expect(zoomCameraAtCursor(startCenter, MAX_CAMERA_ZOOM, -100, cursor, viewport, bounds).zoom).toBe(MAX_CAMERA_ZOOM);
    expect(zoomCameraAtCursor(startCenter, MIN_CAMERA_ZOOM, 100, cursor, viewport, bounds).zoom).toBe(MIN_CAMERA_ZOOM);
  });

  it('pans proportionally to zoom on middle-mouse drag and clamps to map bounds', () => {
    const start = { x: 0, y: -1000 };
    const panned = dragPanCamera(start, { x: 500, y: 400 }, { x: 600, y: 450 }, 0.5, bounds);
    expect(panned.x).toBeCloseTo(-200, 6);
    expect(panned.y).toBeCloseTo(-900, 6);

    const clamped = dragPanCamera(start, { x: 0, y: 0 }, { x: -1_000_000, y: 1_000_000 }, 1, bounds);
    expect(clamped.x).toBe(bounds.maxX);
    expect(clamped.y).toBe(bounds.maxY);
  });

  it('normalizes diagonal arrow-key pan speed and scales inversely with zoom', () => {
    const start = { x: 0, y: -1000 };
    const dt = 0.1;
    const right = stepKeyboardPan(start, new Set(['ArrowRight']), dt, 1, bounds);
    expect(right.x - start.x).toBeCloseTo(KEYBOARD_PAN_SPEED * dt, 6);
    expect(right.y).toBe(start.y);

    const diag = stepKeyboardPan(start, new Set(['ArrowRight', 'ArrowUp']), dt, 1, bounds);
    const diagDist = Math.hypot(diag.x - start.x, diag.y - start.y);
    expect(diagDist).toBeCloseTo(KEYBOARD_PAN_SPEED * dt, 6);

    const zoomedOutRight = stepKeyboardPan(start, new Set(['ArrowRight']), dt, 0.5, bounds);
    expect(zoomedOutRight.x - start.x).toBeCloseTo((right.x - start.x) * 2, 6);
  });
});
