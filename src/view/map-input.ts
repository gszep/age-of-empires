import type { Point } from '../sim/types';

/**
 * The minimap's own pointer surface, split out of the Hud so its narrow
 * input rules can be regression-tested without a booted page.
 *
 * Left presses keep the shipped behaviour — click or drag moves the camera —
 * and an armed flare takes a left press instead until one spends it on a
 * valid spot (#389, #391 review). The right button orders the selected units
 * to that ground spot (#391): it never navigates, drags, or lets a context
 * menu open, and Shift queues the order like a press on the map would.
 */
export interface MinimapPointerHandlers {
  /** A left press or drag: move the camera to this canvas point. */
  navigate(point: Point): void;
  /** A right press: order the selected owned units to this canvas point;
   * `queue` is Shift's batch modifier (#391). */
  order(point: Point, queue: boolean): void;
  /** An armed flare takes the press: report the spot here and return true,
   * and the press does nothing else. The handler decides whether the spot is
   * on the map and whether the arm is spent — a refused, off-board press
   * keeps it armed, so the next left press asks again (#389). */
  flare(point: Point): boolean;
}

/** The canvas point a press lands on, undoing the CSS size the panel draws
 * the canvas at (`Minimap.fromCanvas` finishes the job to world space). */
export function minimapCanvasPoint(
  canvas: HTMLCanvasElement, clientX: number, clientY: number,
): Point {
  const rect = canvas.getBoundingClientRect();
  return {
    x: (clientX - rect.left) / rect.width * canvas.width,
    y: (clientY - rect.top) / rect.height * canvas.height,
  };
}

/** Wire the minimap canvas's pointer input (#391, #389). */
export function wireMinimapPointer(canvas: HTMLCanvasElement, handlers: MinimapPointerHandlers): void {
  // A right press orders instead of navigating, so the browser's own context
  // menu must never open over the minimap either.
  canvas.addEventListener('contextmenu', event => event.preventDefault());
  canvas.addEventListener('pointerdown', event => {
    const point = minimapCanvasPoint(canvas, event.clientX, event.clientY);
    if (event.button === 2) {
      handlers.order(point, event.shiftKey);
      return; // exactly one order: no navigation, no camera drag
    }
    // An armed flare takes the click instead of the camera; whether the
    // drop is accepted — and the arm spent — is the handler's call.
    if (handlers.flare(point)) return;
    handlers.navigate(point);
    // Only the primary (left) button arms a continuous minimap drag.
    if (event.button !== 0) return;
    const move = (moveEvent: PointerEvent) => handlers.navigate(minimapCanvasPoint(canvas, moveEvent.clientX, moveEvent.clientY));
    const end = () => {
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', end);
      removeEventListener('pointercancel', end);
      removeEventListener('blur', end);
    };
    addEventListener('pointermove', move);
    addEventListener('pointerup', end);
    addEventListener('pointercancel', end);
    addEventListener('blur', end);
  });
}

/**
 * The ground spot a minimap right press orders to: the panel's corners
 * project off the map diamond — `fromCanvas` is the inverse of a linear map
 * over the whole canvas rect — and ground movement is refused there (#391).
 */
export function minimapOrderTarget(map: { width: number; height: number }, world: Point): Point | undefined {
  return Number.isFinite(world.x) && Number.isFinite(world.y)
    && world.x >= 0 && world.y >= 0 && world.x < map.width && world.y < map.height
    ? { x: world.x, y: world.y }
    : undefined;
}

export interface ArmedIntentBindings {
  /** Clear every armed command mode (build, wall drag, repair, attack-ground, gather point, unload). */
  clearCommands(): void;
  /** True when any command mode is currently armed. */
  hasCommand(): boolean;
  /** True when the flare button is currently armed. */
  isFlareArmed(): boolean;
  /** Disarm the flare button if armed. */
  consumeFlare(): void;
}

export interface ArmedIntentController {
  /** Clear all command modes and (when `flareToo`) any armed flare. */
  clear(flareToo: boolean): void;
  /** Clear every prior armed intent first, then apply the new command arm
   * so a caller cannot arm a mode and immediately wipe it (#391 review). */
  armCommand(arm: () => void): void;
  /** Synchronise after the flare button toggles: arming it clears every
   * command mode while leaving the flare armed (#391 review). */
  onFlareArmed(armed: boolean): void;
  /** Clear every armed intent on Escape; return true when anything was
   * armed so Escape is consumed instead of opening the menu. */
  escape(): boolean;
}

export interface BuildModeRightClickBindings {
  isBuildArmed(): boolean;
  cancelBuildMode(): void;
  issueQueuedContextOrder(): void;
}

/**
 * Right-click handling on the battlefield canvas while `buildMode` is armed (#406):
 * - When `buildMode` is NOT armed, returns `false` so normal `contextOrder(point, shiftKey)` runs.
 * - When `buildMode` IS armed:
 *   - Always disarms `buildMode` (and any wall drag anchor) so the ghost does
 *     not stay stuck active and the next left-click cannot place an unwanted building.
 *   - Without Shift, consumes the press as a pure cancel (`issueQueuedContextOrder`
 *     is NOT called, preserving the villager's active/queued build plan).
 *   - With Shift, also dispatches the Shift+right-click queued context order
 *     behind the Shift-placed foundation(s).
 */
export function handleBuildModeRightClick(
  shiftKey: boolean,
  bindings: BuildModeRightClickBindings,
): boolean {
  if (!bindings.isBuildArmed()) return false;
  bindings.cancelBuildMode();
  if (shiftKey) bindings.issueQueuedContextOrder();
  return true;
}

/**
 * Coordinate mutually exclusive armed intents — command modes and the flare
 * button (#391 review): only one armed intent ever exists, so the click after
 * a drop or cancel can never fire a stale mode.
 */
export function createArmedIntentController(bindings: ArmedIntentBindings): ArmedIntentController {
  const clear = (flareToo: boolean): void => {
    bindings.clearCommands();
    if (flareToo) bindings.consumeFlare();
  };
  return {
    clear,
    armCommand: arm => { clear(true); arm(); },
    onFlareArmed: armed => { if (armed) clear(false); },
    escape: () => {
      const armed = bindings.hasCommand() || bindings.isFlareArmed();
      clear(true);
      return armed;
    },
  };
}
