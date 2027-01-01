import { afterEach, describe, expect, it, vi } from 'vitest';
import { createArmedIntentController, handleBuildModeRightClick, minimapCanvasPoint, minimapOrderTarget, wireMinimapPointer } from './map-input';
import { Minimap } from './minimap';
import { createGame } from '../sim/game';

/** A minimap canvas that records its listeners instead of drawing. */
class CanvasStub {
  width = 240;
  height = 130;
  /** Drawn at twice the canvas resolution, like the shipped panel. */
  rect = { left: 10, top: 20, width: 480, height: 260 };
  private readonly listeners = new Map<string, Array<(event: never) => void>>();
  getBoundingClientRect(): { left: number; top: number; width: number; height: number } {
    return this.rect;
  }
  addEventListener(type: string, listener: (event: never) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  press(type: string, event: Record<string, unknown>): void {
    for (const listener of [...this.listeners.get(type) ?? []]) listener(event as never);
  }
}

type WindowStub = {
  /** Fire a captured window-level listener, as the browser would. */
  fire(type: string, event: Record<string, unknown>): void;
  /** The window-level listener types still attached. */
  armed(): string[];
};

/** The helper drags the camera through the window's own pointer listeners,
 * which this Node suite does not have (#391). */
const stubWindow = (): WindowStub => {
  const listeners = new Map<string, Array<(event: never) => void>>();
  vi.stubGlobal('addEventListener', (type: string, listener: (event: never) => void) => {
    listeners.set(type, [...(listeners.get(type) ?? []), listener]);
  });
  vi.stubGlobal('removeEventListener', (type: string, listener: (event: never) => void) => {
    listeners.set(type, (listeners.get(type) ?? []).filter(each => each !== listener));
  });
  return {
    fire: (type, event) => {
      for (const listener of [...listeners.get(type) ?? []]) listener(event as never);
    },
    armed: () => [...listeners.entries()].filter(([, list]) => list.length > 0).map(([type]) => type),
  };
};

const fresh = () => {
  const canvas = new CanvasStub();
  const window = stubWindow();
  // Typed as the mock functions they are, not the wire's handler interface,
  // so the tests can re-arm `flare` through mockImplementation.
  const handlers: Record<'navigate' | 'order' | 'flare', ReturnType<typeof vi.fn>> = {
    navigate: vi.fn(),
    order: vi.fn(),
    flare: vi.fn((): boolean => false),
  };
  wireMinimapPointer(canvas as unknown as HTMLCanvasElement, handlers);
  return { canvas, window, ...handlers };
};

afterEach(() => vi.unstubAllGlobals());

describe('a right press on the minimap (#391)', () => {
  it('orders exactly one ground movement, without navigating or arming a drag', () => {
    const { canvas, window, navigate, order, flare } = fresh();
    canvas.press('pointerdown', { button: 2, shiftKey: false, clientX: 130, clientY: 150 });
    // The panel's CSS size is undone: client (130,150) at half scale is (60,65).
    expect(order).toHaveBeenCalledTimes(1);
    expect(order).toHaveBeenCalledWith({ x: 60, y: 65 }, false);
    expect(navigate).not.toHaveBeenCalled();
    expect(flare).not.toHaveBeenCalled();
    expect(window.armed()).toEqual([]); // no camera drag was started
  });

  it('queues the order when Shift is held, like a press on the map', () => {
    const { canvas, order } = fresh();
    canvas.press('pointerdown', { button: 2, shiftKey: true, clientX: 130, clientY: 150 });
    expect(order).toHaveBeenCalledWith({ x: 60, y: 65 }, true);
  });

  it('never lets the browser context menu open over the minimap', () => {
    const { canvas } = fresh();
    const preventDefault = vi.fn();
    canvas.press('contextmenu', { preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(1);
  });

  it('orders even while a flare is armed, without consuming it', () => {
    const { canvas, order, flare } = fresh();
    flare.mockImplementation(() => true); // stays armed until a left press
    canvas.press('pointerdown', { button: 2, clientX: 130, clientY: 150 });
    expect(order).toHaveBeenCalledTimes(1);
    expect(flare).not.toHaveBeenCalled(); // a right press never drops flares
    canvas.press('pointerdown', { button: 0, clientX: 130, clientY: 150 });
    expect(flare).toHaveBeenCalledTimes(1);
    expect(flare).toHaveLastReturnedWith(true); // the armed flare took the left press
  });
});

describe('left presses keep the shipped camera behaviour', () => {
  it('navigates on a press and drags until the pointer is released', () => {
    const { canvas, window, navigate, flare } = fresh();
    canvas.press('pointerdown', { button: 0, clientX: 130, clientY: 150 });
    expect(flare).toHaveBeenCalledWith({ x: 60, y: 65 }); // asked first, unarmed
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith({ x: 60, y: 65 });
    expect(window.armed()).toEqual(['pointermove', 'pointerup', 'pointercancel', 'blur']);
    window.fire('pointermove', { clientX: 250, clientY: 20 });
    expect(navigate).toHaveBeenLastCalledWith({ x: 120, y: 0 });
    window.fire('pointerup', {});
    expect(window.armed()).toEqual([]); // listeners are genuinely detached on release
    window.fire('pointermove', { clientX: 10, clientY: 20 });
    expect(navigate).toHaveBeenCalledTimes(2); // the drag had already ended
  });

  it('cleans up drag listeners on pointercancel and blur', () => {
    const { canvas, window, navigate } = fresh();
    canvas.press('pointerdown', { button: 0, clientX: 130, clientY: 150 });
    window.fire('pointercancel', {});
    expect(window.armed()).toEqual([]);
    window.fire('pointermove', { clientX: 250, clientY: 20 });
    expect(navigate).toHaveBeenCalledTimes(1);

    canvas.press('pointerdown', { button: 0, clientX: 130, clientY: 150 });
    window.fire('blur', {});
    expect(window.armed()).toEqual([]);
    window.fire('pointermove', { clientX: 250, clientY: 20 });
    expect(navigate).toHaveBeenCalledTimes(2);
  });

  it('still navigates for the middle button, which is no order button', () => {
    const { canvas, window, order, navigate } = fresh();
    canvas.press('pointerdown', { button: 1, clientX: 130, clientY: 150 });
    expect(order).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith({ x: 60, y: 65 });
    expect(window.armed()).toEqual([]); // only left button arms continuous drag
  });
});

describe('an armed flare takes left presses (#389)', () => {
  it('spends itself on a valid spot once, then the camera takes the next press', () => {
    const { canvas, window, navigate, flare } = fresh();
    let armed = true;
    flare.mockImplementation(() => {
      const was = armed;
      armed = false; // the consumer disarms as it drops on a valid spot
      return was;
    });
    canvas.press('pointerdown', { button: 0, clientX: 130, clientY: 150 });
    expect(flare).toHaveBeenCalledTimes(1);
    expect(flare).toHaveBeenCalledWith({ x: 60, y: 65 });
    expect(navigate).not.toHaveBeenCalled();
    expect(window.armed()).toEqual([]); // no drag was armed either
    canvas.press('pointerdown', { button: 0, clientX: 130, clientY: 150 });
    expect(flare).toHaveBeenCalledTimes(2); // asked, but no longer armed
    expect(navigate).toHaveBeenCalledTimes(1); // so this press moved the camera
  });

  it('keeps the arm when the spot is refused (off the map), without panning or dragging', () => {
    const { canvas, window, navigate, flare } = fresh();
    flare.mockImplementation(() => true); // armed, but every drop is refused
    canvas.press('pointerdown', { button: 0, clientX: 130, clientY: 150 });
    canvas.press('pointerdown', { button: 0, clientX: 130, clientY: 150 });
    expect(flare).toHaveBeenCalledTimes(2); // asked again: still armed
    expect(navigate).not.toHaveBeenCalled(); // and never a camera move
    expect(window.armed()).toEqual([]); // nor a camera drag
  });
});

describe('the off-diamond ground guard (#391)', () => {
  it('accepts ground inside the map and refuses its edges and beyond', () => {
    const map = { width: 100, height: 80 };
    expect(minimapOrderTarget(map, { x: 0, y: 0 })).toEqual({ x: 0, y: 0 });
    expect(minimapOrderTarget(map, { x: 99.9, y: 79.9 })).toEqual({ x: 99.9, y: 79.9 });
    expect(minimapOrderTarget(map, { x: -0.1, y: 40 })).toBeUndefined();
    expect(minimapOrderTarget(map, { x: 50, y: -0.1 })).toBeUndefined();
    expect(minimapOrderTarget(map, { x: 100, y: 40 })).toBeUndefined();
    expect(minimapOrderTarget(map, { x: 50, y: 80 })).toBeUndefined();
  });

  it('refuses the panel corners that project off the map diamond', () => {
    const state = createGame(92);
    const minimap = new Minimap({ width: 240, height: 130, getContext: () => null } as unknown as HTMLCanvasElement);
    for (const [cx, cy] of [[0, 0], [239, 0], [0, 129], [239, 129]] as const) {
      expect(minimapOrderTarget(state, minimap.fromCanvas(state, cx, cy))).toBeUndefined();
    }
    const centre = minimapOrderTarget(state, minimap.fromCanvas(state, 120, 65));
    expect(centre).toBeDefined();
    expect(centre!.x).toBeGreaterThanOrEqual(0);
    expect(centre!.x).toBeLessThan(state.width);
    expect(centre!.y).toBeGreaterThanOrEqual(0);
    expect(centre!.y).toBeLessThan(state.height);
  });

  it('rejects NaN and non-finite coordinates, including from a zero-sized canvas', () => {
    const map = { width: 100, height: 80 };
    for (const bad of [
      { x: Number.NaN, y: 40 },
      { x: 50, y: Number.NaN },
      { x: Number.NaN, y: Number.NaN },
      { x: Number.POSITIVE_INFINITY, y: 40 },
      { x: Number.NEGATIVE_INFINITY, y: 40 },
      { x: 50, y: Number.POSITIVE_INFINITY },
      { x: 50, y: Number.NEGATIVE_INFINITY },
    ]) {
      expect(minimapOrderTarget(map, bad)).toBeUndefined();
    }
    const state = createGame(92);
    const minimap = new Minimap({ width: 240, height: 130, getContext: () => null } as unknown as HTMLCanvasElement);
    const collapsed = new CanvasStub();
    collapsed.rect = { left: 10, top: 20, width: 0, height: 0 };
    const point = minimapCanvasPoint(collapsed as unknown as HTMLCanvasElement, 10, 20);
    expect(minimapOrderTarget(state, minimap.fromCanvas(state, point.x, point.y))).toBeUndefined();
  });
});

describe('mutually exclusive armed intents (#391 review)', () => {
  const harness = () => {
    let buildMode: string | undefined;
    let wallStart: { x: number; y: number } | undefined;
    let repairMode = false;
    let groundAttackers: number[] = [];
    let gatherPointBuildings: number[] = [];
    let unloadShips: number[] = [];
    let flareArmed = false;
    const consumeFlare = vi.fn(() => { flareArmed = false; });
    const controller = createArmedIntentController({
      clearCommands: () => {
        buildMode = undefined;
        wallStart = undefined;
        repairMode = false;
        groundAttackers = [];
        gatherPointBuildings = [];
        unloadShips = [];
      },
      hasCommand: () => groundAttackers.length > 0 || gatherPointBuildings.length > 0
        || unloadShips.length > 0 || buildMode !== undefined || repairMode,
      isFlareArmed: () => flareArmed,
      consumeFlare,
    });
    return {
      controller,
      consumeFlare,
      setFlare: (armed: boolean) => { flareArmed = armed; controller.onFlareArmed(armed); },
      armBuild: (kind: string, dragStart?: { x: number; y: number }) => {
        controller.armCommand(() => { buildMode = kind; wallStart = dragStart; });
      },
      armRepair: () => { controller.armCommand(() => { repairMode = true; }); },
      armAttackGround: (ids: number[]) => { controller.armCommand(() => { groundAttackers = ids; }); },
      armGatherPoint: (ids: number[]) => { controller.armCommand(() => { gatherPointBuildings = ids; }); },
      armUnload: (ships: number[]) => { controller.armCommand(() => { unloadShips = ships; }); },
      snapshot: () => ({
        buildMode, wallStart, repairMode, groundAttackers, gatherPointBuildings, unloadShips, flareArmed,
      }),
    };
  };

  it('preserves transport unloadShips when arming ungarrison after clearing prior intents', () => {
    const state = harness();
    state.armBuild('house');
    state.setFlare(true);
    expect(state.snapshot()).toMatchObject({ buildMode: undefined, flareArmed: true });
    state.consumeFlare.mockClear();

    state.armUnload([17, 23]);
    expect(state.consumeFlare).toHaveBeenCalledTimes(1);
    expect(state.snapshot()).toEqual({
      buildMode: undefined,
      wallStart: undefined,
      repairMode: false,
      groundAttackers: [],
      gatherPointBuildings: [],
      unloadShips: [17, 23],
      flareArmed: false,
    });
  });

  it('clears every command mode when arming flare, and leaves modes intact when disarming flare', () => {
    const state = harness();
    state.armBuild('palisade-wall', { x: 4, y: 5 });
    state.consumeFlare.mockClear();
    state.setFlare(true);
    expect(state.consumeFlare).not.toHaveBeenCalled();
    expect(state.snapshot()).toMatchObject({ buildMode: undefined, wallStart: undefined, flareArmed: true });

    state.armRepair();
    expect(state.snapshot()).toMatchObject({ repairMode: true, flareArmed: false });
    state.setFlare(false);
    expect(state.snapshot()).toMatchObject({ repairMode: true, flareArmed: false });
  });

  it('keeps only the newest command mode across build, attack-ground, gather-point and repair', () => {
    const state = harness();
    state.armAttackGround([9]);
    expect(state.snapshot().groundAttackers).toEqual([9]);
    state.armGatherPoint([3, 4]);
    expect(state.snapshot()).toMatchObject({ groundAttackers: [], gatherPointBuildings: [3, 4] });
    state.armUnload([8]);
    expect(state.snapshot()).toMatchObject({ gatherPointBuildings: [], unloadShips: [8] });
    state.armRepair();
    expect(state.snapshot()).toMatchObject({ unloadShips: [], repairMode: true });
  });

  it('consumes Escape when any command mode or flare is armed, and yields to menu when idle', () => {
    const state = harness();
    expect(state.controller.escape()).toBe(false);

    state.armUnload([11]);
    expect(state.controller.escape()).toBe(true);
    expect(state.snapshot().unloadShips).toEqual([]);
    expect(state.controller.escape()).toBe(false);

    state.setFlare(true);
    expect(state.controller.escape()).toBe(true);
    expect(state.snapshot().flareArmed).toBe(false);
    expect(state.controller.escape()).toBe(false);
  });

  it('clears both command modes and flare on cancel/reset via clear(true)', () => {
    const state = harness();
    state.armBuild('barracks');
    state.controller.clear(true);
    expect(state.snapshot().buildMode).toBeUndefined();

    state.setFlare(true);
    state.controller.clear(true);
    expect(state.snapshot().flareArmed).toBe(false);
  });
});

describe('right-click while buildMode is armed (#406)', () => {
  it('cancels buildMode without issuing a context order on plain right-click', () => {
    let buildMode: string | undefined = 'house';
    let wallStart: { x: number; y: number } | undefined = { x: 4, y: 5 };
    const queuedOrder = vi.fn();

    const handled = handleBuildModeRightClick(false, {
      isBuildArmed: () => buildMode !== undefined,
      cancelBuildMode: () => { buildMode = undefined; wallStart = undefined; },
      issueQueuedContextOrder: queuedOrder,
    });

    expect(handled).toBe(true);
    expect(buildMode).toBeUndefined();
    expect(wallStart).toBeUndefined();
    expect(queuedOrder).not.toHaveBeenCalled();
  });

  it('disarms buildMode AND dispatches the queued context order on Shift+right-click, then yields when unarmed', () => {
    let buildMode: string | undefined = 'house';
    const queuedOrder = vi.fn();
    const bindings = {
      isBuildArmed: () => buildMode !== undefined,
      cancelBuildMode: () => { buildMode = undefined; },
      issueQueuedContextOrder: queuedOrder,
    };

    expect(handleBuildModeRightClick(true, bindings)).toBe(true);
    expect(buildMode).toBeUndefined();
    expect(queuedOrder).toHaveBeenCalledTimes(1);

    // Next right-click sees buildMode disarmed and falls through to normal contextOrder
    expect(handleBuildModeRightClick(false, bindings)).toBe(false);
    expect(queuedOrder).toHaveBeenCalledTimes(1);
  });
});
