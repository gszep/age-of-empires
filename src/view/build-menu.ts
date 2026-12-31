/**
 * The villager's build menu, laid out the way the DAT states it.
 *
 * AoE2 puts two build buttons on a villager -- economic buildings and military
 * buildings -- and each opens a page of the command grid. The DAT gives every
 * building the villager can put up a **build button id**, which is its slot in
 * that grid, and although it never says which page a building belongs to it
 * says the page's *shape*: two buildings may share a slot only when they are
 * on different pages. Every collision in the Britons' list is one economic
 * building against one military one:
 *
 * | slot | economic | military |
 * | --- | --- | --- |
 * | 1 | house | barracks |
 * | 2 | mill | archery range |
 * | 3 | mining camp | stable |
 * | 4 | lumber camp | siege workshop |
 * | 6 | farm | outpost |
 * | 7 | blacksmith | palisade wall |
 * | 8 | market | stone / fortified wall |
 * | 9 | monastery | watch tower |
 * | 10 | university | — |
 * | 11 | town center | stone / fortified gate |
 * | 12 | wonder | palisade gate |
 * | 13 | — | castle |
 *
 * That is the reference for the layout, and it is also a check: the split that
 * was here before put the blacksmith and the monastery on the military page,
 * where they collided with the palisade wall and the watch tower. A test
 * asserts no page collides with itself, so the next building added cannot
 * quietly land in the wrong half (issue #25).
 */
import type { GameRules } from '../sim/data';
import type { BuildingKind } from '../sim/types';

export type BuildPage = 'economic' | 'military';

/**
 * The military half. Membership is the DAT's own pairing wherever a slot
 * collides, and the reference game's grouping for the four that do not:
 * the market, the university and the wonder are economic, the castle is not.
 */
export const MILITARY_BUILDINGS: ReadonlySet<string> = new Set<string>([
  'barracks', 'archery-range', 'stable', 'siege-workshop',
  'outpost', 'watch-tower', 'castle', 'bombard-tower',
  // Gate slots come from construction heads, not the finished doorway units.
  'palisade-wall', 'palisade-gate',
  'stone-wall', 'fortified-wall', 'stone-gate', 'fortified-gate', 'guard-tower', 'keep',
]);

export const pageOf = (kind: string): BuildPage =>
  MILITARY_BUILDINGS.has(kind) ? 'military' : 'economic';

/**
 * State transitions for the villager build sub-page (`economic` / `military`
 * vs root `undefined`, issue #409):
 * - Any explicit selection or re-selection action returns the command grid to
 *   root (and drops any armed placement preview).
 * - Committing an accepted building or wall-line placement without Shift exits
 *   `buildMode` and returns `page` to root (`undefined`); holding Shift keeps
 *   both `buildMode` and `page` active for batch placement, and a rejected
 *   placement click clears `buildMode` while keeping `page` open so the player
 *   can retry or pick another building on that page.
 * - Cancelling an armed `buildMode` returns to root (`page = undefined`).
 */
export interface BuildMenuBindings {
  getPage(): BuildPage | undefined;
  setPage(page: BuildPage | undefined): void;
  getMode(): BuildingKind | undefined;
  setMode(mode: BuildingKind | undefined): void;
}

export interface BuildMenuController {
  readonly page: BuildPage | undefined;
  readonly mode: BuildingKind | undefined;
  openPage(page: BuildPage): void;
  closePage(): void;
  armBuild(kind: BuildingKind): void;
  clearMode(): void;
  cancelBuildMode(): void;
  onSelectionChanged(): void;
  onSelectionPruned(hasSelectedVillager: boolean): void;
  onPlacementCommitted(accepted: boolean, keepQueued: boolean): void;
}

export function createBuildMenuController(bindings?: BuildMenuBindings): BuildMenuController {
  let pageState: BuildPage | undefined;
  let modeState: BuildingKind | undefined;
  const getPage = bindings ? bindings.getPage : () => pageState;
  const setPage = bindings ? bindings.setPage : (next: BuildPage | undefined) => { pageState = next; };
  const getMode = bindings ? bindings.getMode : () => modeState;
  const setMode = bindings ? bindings.setMode : (next: BuildingKind | undefined) => { modeState = next; };
  return {
    get page() { return getPage(); },
    get mode() { return getMode(); },
    openPage(next) { setPage(next); },
    closePage() { setPage(undefined); },
    armBuild(kind) { setMode(kind); },
    clearMode() { setMode(undefined); },
    cancelBuildMode() {
      setMode(undefined);
      setPage(undefined);
    },
    onSelectionChanged() {
      setMode(undefined);
      setPage(undefined);
    },
    onSelectionPruned(hasSelectedVillager) {
      if (!hasSelectedVillager) {
        setMode(undefined);
        setPage(undefined);
      }
    },
    onPlacementCommitted(accepted, keepQueued) {
      if (keepQueued) return;
      setMode(undefined);
      if (accepted) setPage(undefined);
    },
  };
}

/**
 * The buildings on one page, in the DAT's own order. Anything the DAT gives no
 * build button in an older manifest sorts after
 * what does, by name, so the slots that are stated stay where they are stated.
 */
export function buildMenu(rules: GameRules, age: number, page: BuildPage, researched: readonly string[] = []): BuildingKind[] {
  const upgrades = Object.entries(rules.technologies).flatMap(([key, tech]) =>
    (tech.upgrades ?? []).map(step => ({ ...step, done: researched.includes(key) })));
  return (Object.keys(rules.buildings) as BuildingKind[])
    .filter(kind => rules.buildings[kind].buildable
      && (rules.buildings[kind].requires ?? []).every(key => researched.includes(key))
      && !upgrades.some(u => u.from === kind && u.done)
      && (!upgrades.some(u => u.to === kind) || upgrades.some(u => u.to === kind && u.done))
      && (rules.buildings[kind].builderKind ?? 'villager') === 'villager'
      && (rules.buildings[kind].age ?? 0) <= age
      && pageOf(kind) === page)
    .sort((a, b) => {
      const left = rules.buildings[a].buildButton ?? Infinity;
      const right = rules.buildings[b].buildButton ?? Infinity;
      return left - right || a.localeCompare(b);
    });
}
