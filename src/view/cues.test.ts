import { existsSync, readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { FALLBACK_RULES } from '../sim/data';
import { applyCommand, carryCapacityFor, createGame, placementLegal, stepGame } from '../sim/game';
import { buildingRulesFor } from '../sim/rules';
import { createArmyGame } from '../sim/army-scenario';
import { getSpatialEntities, updateVisibility } from '../sim/visibility';
import type { Entity, GameState, PlayerId } from '../sim/types';
import {
  ALERT_INTERVAL,
  ATTACK_AUDIO_MIN_INTERVAL,
  BATTLE_ZONE_RADIUS,
  MAX_BATTLE_ZONES,
  RESEED_GRACE,
  createCueWatcher,
  createWorldAlertWatcher,
  pollCues,
  pollWorldAlerts,
  type Cue,
} from './cues';
import { FallowFarmTracker } from './fallow-farms';
import { HerdableCues } from './herdable-cues';
import { StatusBarOverlay } from './hpbar-garrison';
import { detectEffectTriggers, type ViewSnapshot } from './effect-triggers';
import { resourceSlotTooltips } from './eco-tooltips';
import { playerFor } from '../sim/army-teams';

const run = (state: GameState, ticks: number) => {
  for (let i = 0; i < ticks; i++) stepGame(state);
};
const seconds = (state: GameState) => state.tick * 0.05;

function addMill(state: GameState, owner: 1 | 2 = 1): Entity {
  const mill = state.entities.find(e => !e.dead && e.owner === owner && e.kind === 'mill' && e.buildProgress === undefined);
  if (mill) return mill;
  const rules = state.rules.buildings.mill;
  const entity: Entity = {
    id: state.nextId++, kind: 'mill', owner, position: { x: 2, y: 2 },
    hp: rules.hp, maxHp: rules.hp, radius: rules.radius, activity: 'idle', order: { kind: 'idle' },
  };
  state.entities.push(entity);
  return entity;
}

const AUDIO_PATH = 'public/imported/aoe2/audio/manifest.json';
const importedAudio: { audio: Record<string, unknown> } | undefined = existsSync(AUDIO_PATH)
  ? JSON.parse(readFileSync(AUDIO_PATH, 'utf8')) as { audio: Record<string, unknown> }
  : undefined;

const EVERY_CUE: Cue[] = [
  'under_attack', 'under_attack_town', 'pop_capped', 'farm_depleted',
  'age_up', 'tech_researched', 'victory', 'defeat',
];

describe('feedback cues', () => {
  it.skipIf(!importedAudio)('names only cues the import actually brought in', () => {
    // The watcher answers with aliases the view feeds straight to the audio
    // manifest; a cue nobody imported would be silence with nothing to say so.
    for (const cue of EVERY_CUE) {
      expect(Object.keys(importedAudio!.audio), cue).toContain(cue);
    }
    // The two the view raises directly rather than by watching state.
    for (const cue of ['gatherpoint_set', 'error']) {
      expect(Object.keys(importedAudio!.audio), cue).toContain(cue);
    }
  });

  it('says nothing on the first look, however the world already is', () => {
    // A match resumed from a snapshot must not alert for every unit that was
    // already hurt before the view opened its eyes.
    const state = createGame(51);
    const villager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    villager.hp -= 5;
    const watcher = createCueWatcher();
    expect(pollCues(watcher, state, 1, seconds(state))).toEqual([]);
  });

  it('raises the town alert when a building of yours is being hit, once', () => {
    const state = createGame(52);
    const watcher = createCueWatcher();
    pollCues(watcher, state, 1, seconds(state));

    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    tc.hp -= 20;
    expect(pollCues(watcher, state, 1, 5)).toEqual(['under_attack_town']);
    // Still under attack a moment later, and still quiet: an alert every tick
    // would be a siren rather than a warning.
    tc.hp -= 20;
    expect(pollCues(watcher, state, 1, 6)).toEqual([]);
    // ...and still quiet past the rearm window, because it has not been left
    // alone for any of it. A fight that goes on is one alert; the cases where
    // it should speak again have their own tests below.
    tc.hp -= 20;
    expect(pollCues(watcher, state, 1, 5 + ALERT_INTERVAL)).toEqual([]);
  });

  it('tells a wounded unit from a wounded building', () => {
    const state = createGame(53);
    const watcher = createCueWatcher();
    pollCues(watcher, state, 1, seconds(state));
    const villager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    villager.hp -= 3;
    expect(pollCues(watcher, state, 1, 20)).toEqual(['under_attack']);
  });

  it('announces a sustained attack once, not once every ten seconds', () => {
    // The alert used to hang off a single timer for the whole player, so a
    // building being ground down re-announced itself every time that timer
    // lapsed. One fight, one alert.
    const state = createGame(56);
    const watcher = createCueWatcher();
    pollCues(watcher, state, 1, seconds(state));
    const town = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const raised: Cue[] = [];
    for (let second = 1; second <= 60; second++) {
      town.hp -= 5;
      raised.push(...pollCues(watcher, state, 1, second));
    }
    expect(raised).toEqual(['under_attack_town']);
  });

  it('announces a second building attacked while the first still is', () => {
    // The worse half of the same bug: with one timer, anything hit inside the
    // window was silently ignored — exactly the moment a player needs telling.
    const state = createGame(57);
    const watcher = createCueWatcher();
    pollCues(watcher, state, 1, seconds(state));
    const town = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const rules = state.rules.buildings.house;
    const house: Entity = {
      id: state.nextId++, kind: 'house', owner: 1, position: { x: 50.5, y: 50.5 },
      hp: rules.hp, maxHp: rules.hp, radius: rules.radius,
      activity: 'idle', order: { kind: 'idle' },
    };
    state.entities.push(house);
    pollCues(watcher, state, 1, 1);

    town.hp -= 5;
    expect(pollCues(watcher, state, 1, 2)).toEqual(['under_attack_town']);
    // Three seconds later, well inside the old ten-second window.
    town.hp -= 5;
    house.hp -= 5;
    expect(pollCues(watcher, state, 1, 5)).toEqual(['under_attack_town']);
  });

  it('alerts again once a thing has been left alone for a while', () => {
    const state = createGame(58);
    const watcher = createCueWatcher();
    pollCues(watcher, state, 1, seconds(state));
    const town = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    town.hp -= 5;
    expect(pollCues(watcher, state, 1, 2)).toEqual(['under_attack_town']);
    for (let second = 3; second < 2 + ALERT_INTERVAL; second++) {
      expect(pollCues(watcher, state, 1, second)).toEqual([]);
    }
    town.hp -= 5;
    expect(pollCues(watcher, state, 1, 2 + ALERT_INTERVAL + 1)).toEqual(['under_attack_town']);
  });

  it('plays the attack horn ONCE across multiple units and buildings hit continuously in the same battle (#464)', () => {
    const state = createGame(59);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const unitRules = state.rules.units.militia;
    const houseRules = state.rules.buildings.house;
    const soldiers: Entity[] = Array.from({ length: 6 }, (_, i) => ({
      id: state.nextId++,
      kind: 'militia',
      owner: 1,
      position: { x: tc.position.x + 2 + i * 1.5, y: tc.position.y + 2 },
      hp: unitRules.hp,
      maxHp: unitRules.hp,
      radius: unitRules.radius,
      activity: 'idle',
      order: { kind: 'idle' },
    }));
    const nearbyHouse: Entity = {
      id: state.nextId++,
      kind: 'house',
      owner: 1,
      position: { x: tc.position.x + 4, y: tc.position.y + 3 },
      hp: houseRules.hp,
      maxHp: houseRules.hp,
      radius: houseRules.radius,
      activity: 'idle',
      order: { kind: 'idle' },
    };
    state.entities.push(...soldiers, nearbyHouse);

    const watcher = createCueWatcher();
    pollCues(watcher, state, 1, 0);

    // First soldier hit starts the battle zone and sounds the horn ONCE.
    soldiers[0].hp -= 4;
    expect(pollCues(watcher, state, 1, 1)).toEqual(['under_attack']);
    expect(watcher.pendingAlerts).toHaveLength(1);
    expect(watcher.lastAlert).toEqual({
      x: soldiers[0].position.x,
      y: soldiers[0].position.y,
      kind: 'under_attack',
    });

    // Different soldiers in the same battle (within BATTLE_ZONE_RADIUS) getting hit
    // on consecutive seconds must NOT re-trigger the horn or spam minimap pings.
    for (let i = 1; i < soldiers.length; i++) {
      soldiers[i].hp -= 4;
      expect(pollCues(watcher, state, 1, 1 + i)).toEqual([]);
      expect(watcher.pendingAlerts).toEqual([]);
    }

    // First building hit inside the same active battle zone upgrades Spacebar lastAlert
    // and emits one quiet visual town ping, WITHOUT re-triggering the attack horn.
    nearbyHouse.hp -= 15;
    expect(pollCues(watcher, state, 1, 10)).toEqual([]);
    expect(watcher.pendingAlerts).toEqual([
      { x: nearbyHouse.position.x, y: nearbyHouse.position.y, kind: 'under_attack_town' },
    ]);
    expect(watcher.lastAlert).toEqual({
      x: nearbyHouse.position.x,
      y: nearbyHouse.position.y,
      kind: 'under_attack_town',
    });

    // Further hits on TC and nearby house in the same ongoing battle stay silent (no horn, no extra ping).
    tc.hp -= 10;
    nearbyHouse.hp -= 10;
    expect(pollCues(watcher, state, 1, 15)).toEqual([]);
    expect(watcher.pendingAlerts).toEqual([]);
    expect(watcher.battleZones).toHaveLength(1);

    // Once the battle goes quiet past ALERT_INTERVAL, a renewed attack alerts again.
    tc.hp -= 10;
    expect(pollCues(watcher, state, 1, 15 + ALERT_INTERVAL)).toEqual(['under_attack_town']);
    expect(watcher.pendingAlerts).toEqual([
      { x: tc.position.x, y: tc.position.y, kind: 'under_attack_town' },
    ]);
  });

  it('immediately triggers a fresh alert and horn for a new attack across the map while enforcing the anti-burst floor and ring cap (#464)', () => {
    const state = createGame(60);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const unitRules = state.rules.units.militia;
    const farUnit: Entity = {
      id: state.nextId++,
      kind: 'militia',
      owner: 1,
      position: { x: tc.position.x + BATTLE_ZONE_RADIUS + 8, y: tc.position.y + 4 },
      hp: unitRules.hp,
      maxHp: unitRules.hp,
      radius: unitRules.radius,
      activity: 'idle',
      order: { kind: 'idle' },
    };
    const thirdFlankUnit: Entity = {
      id: state.nextId++,
      kind: 'militia',
      owner: 1,
      position: { x: tc.position.x + 2, y: tc.position.y + BATTLE_ZONE_RADIUS + 10 },
      hp: unitRules.hp,
      maxHp: unitRules.hp,
      radius: unitRules.radius,
      activity: 'idle',
      order: { kind: 'idle' },
    };
    state.entities.push(farUnit, thirdFlankUnit);

    const watcher = createCueWatcher();
    pollCues(watcher, state, 1, 0);

    // Battle 1 starts at TC.
    tc.hp -= 10;
    expect(pollCues(watcher, state, 1, 2)).toEqual(['under_attack_town']);

    // Simultaneous second flank 0.2s later (< ATTACK_AUDIO_MIN_INTERVAL): registers zone &
    // emits minimap ping + Spacebar lastAlert immediately without clipping two overlapping horns.
    farUnit.hp -= 5;
    expect(pollCues(watcher, state, 1, 2.2)).toEqual([]);
    expect(watcher.pendingAlerts).toEqual([
      { x: farUnit.position.x, y: farUnit.position.y, kind: 'under_attack' },
    ]);
    expect(watcher.lastAlert).toEqual({
      x: farUnit.position.x,
      y: farUnit.position.y,
      kind: 'under_attack',
    });
    expect(watcher.battleZones).toHaveLength(2);

    // A third distinct flank past the tiny anti-burst floor (still well inside ALERT_INTERVAL,
    // while Battle 1 is still ongoing!) immediately triggers BOTH horn and minimap ping.
    tc.hp -= 10;
    thirdFlankUnit.hp -= 5;
    expect(pollCues(watcher, state, 1, 2 + ATTACK_AUDIO_MIN_INTERVAL + 0.5)).toEqual(['under_attack']);
    expect(watcher.pendingAlerts).toEqual([
      { x: thirdFlankUnit.position.x, y: thirdFlankUnit.position.y, kind: 'under_attack' },
    ]);
    expect(watcher.battleZones).toHaveLength(3);

    // Ring buffer stays bounded to MAX_BATTLE_ZONES even under many scattered engagements.
    const scattered: Entity[] = [];
    for (let i = 0; i < MAX_BATTLE_ZONES + 4; i++) {
      const unit: Entity = {
        id: state.nextId++,
        kind: 'militia',
        owner: 1,
        position: { x: (i % 5) * (BATTLE_ZONE_RADIUS + 4), y: Math.floor(i / 5) * (BATTLE_ZONE_RADIUS + 4) },
        hp: unitRules.hp,
        maxHp: unitRules.hp,
        radius: unitRules.radius,
        activity: 'idle',
        order: { kind: 'idle' },
      };
      scattered.push(unit);
      state.entities.push(unit);
    }
    pollCues(watcher, state, 1, 5);
    for (const unit of scattered) unit.hp -= 2;
    pollCues(watcher, state, 1, 7);
    expect(watcher.battleZones.length).toBeLessThanOrEqual(MAX_BATTLE_ZONES);
  });

  it('never alerts for somebody else being hit', () => {
    const state = createGame(54);
    const watcher = createCueWatcher();
    pollCues(watcher, state, 1, seconds(state));
    const enemy = state.entities.find(e => e.owner === 2 && e.kind === 'villager')!;
    enemy.hp -= 10;
    expect(pollCues(watcher, state, 1, 30)).toEqual([]);
  });

  it('sounds an age-up and a technology differently', () => {
    const state = createGame(55);
    const watcher = createCueWatcher();
    pollCues(watcher, state, 1, seconds(state));
    playerFor(state, 1).researched.push('loom');
    expect(pollCues(watcher, state, 1, 10)).toEqual(['tech_researched']);
    playerFor(state, 1).researched.push('feudal-age');
    expect(pollCues(watcher, state, 1, 11)).toEqual(['age_up']);
    // And nothing again for what it has already announced.
    expect(pollCues(watcher, state, 1, 12)).toEqual([]);
  });

  it('sounds the population cap on the way in, not while it stays there', () => {
    const state = createGame(56);
    const watcher = createCueWatcher();
    pollCues(watcher, state, 1, seconds(state));
    playerFor(state, 1).populationCap = 5;
    playerFor(state, 1).population = 5;
    expect(pollCues(watcher, state, 1, 10)).toEqual(['pop_capped']);
    expect(pollCues(watcher, state, 1, 11)).toEqual([]);
    playerFor(state, 1).population = 4;
    expect(pollCues(watcher, state, 1, 12)).toEqual([]);
    playerFor(state, 1).population = 5;
    expect(pollCues(watcher, state, 1, 13)).toEqual(['pop_capped']);
  });

  it('notices a farm running out', () => {
    const state = createGame(57);
    addMill(state);
    playerFor(state, 1).wood = 500;
    const builders = state.entities.filter(e => e.owner === 1 && e.kind === 'villager').map(e => e.id);
    let target: { x: number; y: number } | undefined;
    for (let x = 7; x < 16 && !target; x += 0.5) {
      for (const y of [12, 11, 13, 10]) {
        if (placementLegal(state, 'farm', { x, y }).ok) { target = { x, y }; break; }
      }
    }
    expect(target).toBeDefined();
    expect(applyCommand(state, {
      kind: 'build', player: 1, builderIds: builders, building: 'farm', target: target!,
    }).ok).toBe(true);
    for (let i = 0; i < 4000 && !state.entities.some(e => e.kind === 'farm' && e.buildProgress === undefined); i++) {
      stepGame(state);
    }
    const farm = state.entities.find(e => e.kind === 'farm')!;
    const watcher = createCueWatcher();
    pollCues(watcher, state, 1, seconds(state));
    farm.amount = 0;
    run(state, 2);
    // Held briefly, in case a villager is about to sow it again.
    const emptied = seconds(state);
    expect(pollCues(watcher, state, 1, emptied)).not.toContain('farm_depleted');
    expect(pollCues(watcher, state, 1, emptied + RESEED_GRACE)).toContain('farm_depleted');
    // And said once, not on every frame after.
    expect(pollCues(watcher, state, 1, emptied + RESEED_GRACE + 5)).not.toContain('farm_depleted');
  });

  it('says nothing when the farm is really sown again by a villager', () => {
    // Issue #33, driven the way a player meets it: the mill's option on, a
    // villager farming, and the farm worked out under it. `reseedFarm` puts a
    // new foundation on the same ground on the next tick and the player is
    // told nothing, because nothing needs doing.
    const state = createGame(57);
    playerFor(state, 1).wood = 2000;
    playerFor(state, 1).food = 2000;
    const builders = state.entities.filter(e => e.owner === 1 && e.kind === 'villager').map(e => e.id);
    // A mill, so the option has somewhere to be asked for.
    let millAt: { x: number; y: number } | undefined;
    for (let x = 7; x < 20 && !millAt; x += 0.5) {
      for (const y of [16, 15, 17, 14]) {
        if (placementLegal(state, 'mill', { x, y }).ok) { millAt = { x, y }; break; }
      }
    }
    expect(applyCommand(state, {
      kind: 'build', player: 1, builderIds: builders, building: 'mill', target: millAt!,
    }).ok).toBe(true);
    for (let i = 0; i < 6000 && !state.entities.some(e => e.kind === 'mill' && e.buildProgress === undefined); i++) {
      stepGame(state);
    }
    const mill = state.entities.find(e => e.kind === 'mill' && e.buildProgress === undefined)!;
    expect(applyCommand(state, { kind: 'reseed', player: 1, buildingId: mill.id, enabled: true }).ok).toBe(true);

    let farmAt: { x: number; y: number } | undefined;
    for (let x = 7; x < 20 && !farmAt; x += 0.5) {
      for (const y of [12, 11, 13, 10]) {
        if (placementLegal(state, 'farm', { x, y }).ok) { farmAt = { x, y }; break; }
      }
    }
    expect(applyCommand(state, {
      kind: 'build', player: 1, builderIds: builders, building: 'farm', target: farmAt!,
    }).ok).toBe(true);
    for (let i = 0; i < 6000 && !state.entities.some(e => e.kind === 'farm' && e.buildProgress === undefined); i++) {
      stepGame(state);
    }
    const farm = state.entities.find(e => e.kind === 'farm' && e.buildProgress === undefined)!;
    // Put a villager on it and leave it almost empty, so it runs out shortly.
    const worker = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [worker.id], target: farm.position, targetId: farm.id,
    }).ok).toBe(true);
    for (let i = 0; i < 4000 && worker.activity !== 'gathering'; i++) stepGame(state);
    expect(worker.activity).toBe('gathering');
    farm.amount = 2;
    const emptiedId = farm.id;

    const watcher = createCueWatcher();
    pollCues(watcher, state, 1, seconds(state));
    // Poll every tick, the way the frame loop does, right through the emptying
    // and well past the grace.
    const heard: Cue[] = [];
    for (let i = 0; i < 400; i++) {
      stepGame(state);
      heard.push(...pollCues(watcher, state, 1, seconds(state)));
    }
    expect(state.entities.some(e => e.kind === 'farm' && e.id !== emptiedId && !e.dead)).toBe(true);
    expect(heard).not.toContain('farm_depleted');
  });

  it('says nothing when the farm is sown again where it stood', () => {
    // Issue #33. Auto-reseeding replaces the farm on the tick after it empties,
    // so announcing the emptying cried about every farm the option exists to
    // stop the player having to think about.
    const state = createGame(57);
    addMill(state);
    playerFor(state, 1).wood = 500;
    const at = { x: 9, y: 12 };
    expect(placementLegal(state, 'farm', at).ok).toBe(true);
    const farm = state.entities.find(e => e.kind === 'farm')
      ?? (() => {
        const builders = state.entities.filter(e => e.owner === 1 && e.kind === 'villager').map(e => e.id);
        applyCommand(state, { kind: 'build', player: 1, builderIds: builders, building: 'farm', target: at });
        for (let i = 0; i < 4000 && !state.entities.some(e => e.kind === 'farm' && e.buildProgress === undefined); i++) {
          stepGame(state);
        }
        return state.entities.find(e => e.kind === 'farm')!;
      })();
    const watcher = createCueWatcher();
    pollCues(watcher, state, 1, seconds(state));

    // The farm empties, and on the next poll a fresh foundation stands on the
    // same ground -- which is exactly what `reseedFarm` builds.
    const where = { ...farm.position };
    farm.amount = 0;
    const emptied = seconds(state);
    expect(pollCues(watcher, state, 1, emptied)).not.toContain('farm_depleted');
    farm.dead = true;
    state.entities.push({
      ...farm, id: 99001, dead: false, hp: 1, buildProgress: 0, amount: undefined, position: where,
    });
    // Long past the grace, and still nothing to say.
    expect(pollCues(watcher, state, 1, emptied + RESEED_GRACE + 5)).not.toContain('farm_depleted');
    expect(pollCues(watcher, state, 1, emptied + RESEED_GRACE + 30)).not.toContain('farm_depleted');
  });

  describe('distant farm emptying on a full farmer load (#408)', () => {
    /**
     * Build a completed second-ring farm 6 tiles from the Town Center so a
     * final harvest that fills carry capacity takes ~2.25 seconds to walk home
     * and bank before `reseedFarm` runs -- 4.5x `RESEED_GRACE` (0.5 s), while
     * still inside the simulation's 3 s spent-farm corpse lifetime.
     */
    const setupBankingWalkFarm = (rules = FALLBACK_RULES, minRadius = 6, maxRadius = 6) => {
      const state = createGame(57, rules);
      // A completed Mill, so the farm build obeys the real format-19
      // prerequisite (#405) instead of a rule override.
      addMill(state);
      playerFor(state, 1).wood = 2000;
      playerFor(state, 1).food = 2000;
      const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
      const worker = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;

      let farmAt: { x: number; y: number } | undefined;
      for (let r = minRadius; r <= maxRadius && !farmAt; r += 0.5) {
        for (let angle = 0; angle < Math.PI * 2; angle += Math.PI / 16) {
          const candidate = {
            x: Math.round((tc.position.x + Math.cos(angle) * r) * 2) / 2,
            y: Math.round((tc.position.y + Math.sin(angle) * r) * 2) / 2,
          };
          if (placementLegal(state, 'farm', candidate, 'x', 1).ok) {
            farmAt = candidate;
            break;
          }
        }
      }
      expect(farmAt).toBeDefined();
      expect(applyCommand(state, {
        kind: 'build', player: 1, builderIds: [worker.id], building: 'farm', target: farmAt!,
      }).ok).toBe(true);
      for (let i = 0; i < 6000 && !state.entities.some(e => e.kind === 'farm' && e.buildProgress === undefined); i++) {
        stepGame(state);
      }
      const farm = state.entities.find(e => e.kind === 'farm' && e.buildProgress === undefined)!;
      for (let i = 0; i < 4000 && worker.activity !== 'gathering'; i++) stepGame(state);
      expect(worker.activity).toBe('gathering');

      // Leave 1 food on the crop and 1 slot in the farmer's arms so the next
      // unit harvested both empties the farm and triggers the multi-second
      // return walk to the Town Center before `reseedFarm`.
      const capacity = carryCapacityFor(state, 1, 'farmer');
      worker.carrying = { kind: 'food', amount: capacity - 1, task: 'farmer' };
      worker.gatherProgress = 0.95;
      farm.amount = 1;
      return { state, farm, worker };
    };

    it('stays silent across a multi-second banking walk when auto-reseed is on and affordable', () => {
      const { state, farm } = setupBankingWalkFarm();
      const farmCost = buildingRulesFor(state, 1, 'farm').cost.wood;
      playerFor(state, 1).autoReseedFarms = true;
      // Exact wood for one reseed: paying for the new foundation drops wood to
      // zero on the reseed tick itself, which must still not sound the alert.
      playerFor(state, 1).wood = farmCost;
      const emptiedId = farm.id;

      const watcher = createCueWatcher();
      pollCues(watcher, state, 1, seconds(state));

      const heard: Cue[] = [];
      let emptiedAt: number | undefined;
      let reseededAt: number | undefined;
      for (let i = 0; i < 300; i++) {
        stepGame(state);
        const now = seconds(state);
        if (farm.dead && emptiedAt === undefined) emptiedAt = now;
        if (reseededAt === undefined && state.entities.some(e => e.kind === 'farm' && e.id !== emptiedId && !e.dead)) {
          reseededAt = now;
        }
        heard.push(...pollCues(watcher, state, 1, now));
      }

      expect(emptiedAt).toBeDefined();
      expect(reseededAt).toBeDefined();
      expect(reseededAt! - emptiedAt!).toBeGreaterThan(RESEED_GRACE * 3);
      expect(playerFor(state, 1).wood).toBe(0);
      expect(heard).not.toContain('farm_depleted');
    });

    it('emits farm_depleted once when auto-reseed is on but wood is 1 short', () => {
      const { state, farm } = setupBankingWalkFarm();
      const farmCost = buildingRulesFor(state, 1, 'farm').cost.wood;
      playerFor(state, 1).autoReseedFarms = true;
      playerFor(state, 1).wood = farmCost - 1;
      const emptiedId = farm.id;

      const watcher = createCueWatcher();
      pollCues(watcher, state, 1, seconds(state));

      const heard: Cue[] = [];
      for (let i = 0; i < 300; i++) {
        stepGame(state);
        heard.push(...pollCues(watcher, state, 1, seconds(state)));
      }

      expect(state.entities.some(e => e.kind === 'farm' && e.id !== emptiedId && !e.dead)).toBe(false);
      expect(heard.filter(c => c === 'farm_depleted')).toEqual(['farm_depleted']);
    });

    it('emits farm_depleted once when auto-reseed is off even with ample wood', () => {
      const { state, farm } = setupBankingWalkFarm();
      playerFor(state, 1).autoReseedFarms = false;
      playerFor(state, 1).wood = 500;
      const emptiedId = farm.id;

      const watcher = createCueWatcher();
      pollCues(watcher, state, 1, seconds(state));

      const heard: Cue[] = [];
      for (let i = 0; i < 300; i++) {
        stepGame(state);
        heard.push(...pollCues(watcher, state, 1, seconds(state)));
      }

      expect(state.entities.some(e => e.kind === 'farm' && e.id !== emptiedId && !e.dead)).toBe(false);
      expect(heard.filter(c => c === 'farm_depleted')).toEqual(['farm_depleted']);
    });

    it('emits farm_depleted if the returning farmer is retasked before banking', () => {
      const { state, farm, worker } = setupBankingWalkFarm();
      playerFor(state, 1).autoReseedFarms = true;
      playerFor(state, 1).wood = 500;
      const emptiedId = farm.id;

      const watcher = createCueWatcher();
      pollCues(watcher, state, 1, seconds(state));

      const heardBeforeStop: Cue[] = [];
      let emptiedAt: number | undefined;
      for (let i = 0; i < 200; i++) {
        stepGame(state);
        const now = seconds(state);
        if (farm.dead && emptiedAt === undefined) emptiedAt = now;
        heardBeforeStop.push(...pollCues(watcher, state, 1, now));
        if (emptiedAt !== undefined && now - emptiedAt >= RESEED_GRACE + 0.5) break;
      }
      expect(emptiedAt).toBeDefined();
      expect(heardBeforeStop).not.toContain('farm_depleted');

      expect(applyCommand(state, { kind: 'stop', player: 1, entityIds: [worker.id] }).ok).toBe(true);
      const heardAfterStop: Cue[] = [];
      for (let i = 0; i < 40; i++) {
        stepGame(state);
        heardAfterStop.push(...pollCues(watcher, state, 1, seconds(state)));
      }
      expect(state.entities.some(e => e.kind === 'farm' && e.id !== emptiedId && !e.dead)).toBe(false);
      expect(heardAfterStop.filter(c => c === 'farm_depleted')).toEqual(['farm_depleted']);
    });

    it('uses the player rules farm cost rather than a hardcoded 60 wood', () => {
      const discounted = structuredClone(FALLBACK_RULES);
      discounted.buildings.farm.cost.wood = 36;

      const affordable = setupBankingWalkFarm(discounted);
      playerFor(affordable.state, 1).autoReseedFarms = true;
      playerFor(affordable.state, 1).wood = 36;
      const affordableWatcher = createCueWatcher();
      pollCues(affordableWatcher, affordable.state, 1, seconds(affordable.state));
      const affordableHeard: Cue[] = [];
      for (let i = 0; i < 300; i++) {
        stepGame(affordable.state);
        affordableHeard.push(...pollCues(affordableWatcher, affordable.state, 1, seconds(affordable.state)));
      }
      expect(affordableHeard).not.toContain('farm_depleted');

      const short = setupBankingWalkFarm(discounted);
      playerFor(short.state, 1).autoReseedFarms = true;
      playerFor(short.state, 1).wood = 35;
      const shortWatcher = createCueWatcher();
      pollCues(shortWatcher, short.state, 1, seconds(short.state));
      const shortHeard: Cue[] = [];
      for (let i = 0; i < 300; i++) {
        stepGame(short.state);
        shortHeard.push(...pollCues(shortWatcher, short.state, 1, seconds(short.state)));
      }
      expect(shortHeard.filter(c => c === 'farm_depleted')).toEqual(['farm_depleted']);
    });

    it('still emits farm_depleted if the spent farm expires before a remote farmer banks on pre-v19 formats', () => {
      const { state, farm } = setupBankingWalkFarm(FALLBACK_RULES, 7, 9);
      // Pre-v19 formats had no fallow-plot memory (#410), so an expired corpse
      // could not re-seed and legitimately alerted farm_depleted.
      delete state.controlFeelVersion;
      delete state.solidResourceVersion;
      playerFor(state, 1).autoReseedFarms = true;
      playerFor(state, 1).wood = 500;
      const emptiedId = farm.id;

      const watcher = createCueWatcher();
      pollCues(watcher, state, 1, seconds(state));

      const heard: Cue[] = [];
      for (let i = 0; i < 400; i++) {
        stepGame(state);
        heard.push(...pollCues(watcher, state, 1, seconds(state)));
      }

      expect(state.entities.some(e => e.kind === 'farm' && e.id !== emptiedId && !e.dead)).toBe(false);
      expect(heard.filter(c => c === 'farm_depleted')).toEqual(['farm_depleted']);
    });

    it('reseeds an outer farm cleanly without farm_depleted in v19 (#410/#408)', () => {
      const { state, farm } = setupBankingWalkFarm(FALLBACK_RULES, 7, 9);
      playerFor(state, 1).autoReseedFarms = true;
      playerFor(state, 1).wood = 500;
      const emptiedId = farm.id;

      const watcher = createCueWatcher();
      pollCues(watcher, state, 1, seconds(state));

      const heard: Cue[] = [];
      for (let i = 0; i < 400; i++) {
        stepGame(state);
        heard.push(...pollCues(watcher, state, 1, seconds(state)));
      }

      expect(state.entities.some(e => e.kind === 'farm' && e.id !== emptiedId && !e.dead)).toBe(true);
      expect(heard.filter(c => c === 'farm_depleted')).toEqual([]);
    });
  });

  it('calls the end of the match for the side it is watching', () => {
    const state = createGame(58);
    const watcher = createCueWatcher();
    pollCues(watcher, state, 1, seconds(state));
    state.winner = 2;
    expect(pollCues(watcher, state, 1, 40)).toEqual(['defeat']);
    expect(pollCues(watcher, state, 1, 41)).toEqual([]);

    const other = createCueWatcher();
    pollCues(other, state, 2, 40);
    state.winner = undefined;
    pollCues(other, state, 2, 41);
    state.winner = 2;
    expect(pollCues(other, state, 2, 42)).toEqual(['victory']);
  });
});

describe('#438 view scanners stay off the entity array', () => {
  /** The measured board: a five-seat Black Forest at 200×200 whose ~22.7k
   * entities are 99% static Gaia trees, with a small working economy for the
   * scanners to read. */
  function twentyTwoThousandTreeBoard(): GameState {
    const civ = FALLBACK_RULES.civilization.key;
    const seats = [1, 2, 3, 4, 5].map((id, index) => ({
      id: id as PlayerId, team: index < 2 ? 1 : 2, civ,
    }));
    const state = createArmyGame(5, FALLBACK_RULES, seats, { map: 'black-forest' });
    const villagers = state.entities.filter(e => e.owner === 1 && e.kind === 'villager');
    const nodes = state.entities.filter(e => e.kind === 'resource' && !e.dead);
    const pick = (matches: (e: Entity) => boolean): number => nodes.find(matches)!.id;
    const targets = [
      pick(e => e.resourceKind === 'gold'),
      pick(e => e.node === 'berries'),
      pick(e => e.resourceKind === 'wood'),
      pick(e => e.resourceKind === 'gold'),
    ];
    villagers.slice(0, targets.length).forEach((villager, i) => {
      villager.order = { kind: 'gather', targetId: targets[i] };
    });
    updateVisibility(state);
    return state;
  }

  it('polls all six scanners over a 22,000-tree board in under 1 ms', () => {
    const state = twentyTwoThousandTreeBoard();
    const spatial = getSpatialEntities(state);
    expect(state.width).toBe(200);
    // The measured shape: at least 22,000 resource nodes, of which the six
    // scanners must see none.
    expect(spatial.resCount).toBeGreaterThanOrEqual(22000);
    expect(state.entities.length - spatial.nonResRefs.length).toBe(spatial.resCount);
    expect(spatial.nonResRefs.length).toBeLessThan(1000);

    const cueWatcher = createCueWatcher();
    const worldWatcher = createWorldAlertWatcher();
    const fallow = new FallowFarmTracker();
    const herdables = new HerdableCues();
    const bars = new StatusBarOverlay();
    const selected = state.entities
      .filter(e => e.owner === 1 && e.kind === 'villager')
      .slice(0, 2).map(e => e.id);
    const getEntityData = (entity: Entity) => ({ imported: undefined, visible: true });
    let snapshot: ViewSnapshot | undefined;

    const pollFrame = (atSeconds: number): void => {
      pollWorldAlerts(worldWatcher, state, 1, atSeconds);
      pollCues(cueWatcher, state, 1, atSeconds);
      fallow.sync(state, 1, false, atSeconds);
      herdables.poll(state, 1, atSeconds);
      bars.update(state, 1, selected, entity => entity.position, false, undefined, true);
      snapshot = detectEffectTriggers(state, snapshot, getEntityData).snapshot;
      resourceSlotTooltips(state, 1);
    };

    // The opening frame pays the once-per-roster-change costs — the spatial
    // index build and the resource-id map — once, exactly as a match's first
    // frame does; record it, then measure the steady per-frame cost.
    const coldStart = performance.now();
    pollFrame(0);
    const coldMs = performance.now() - coldStart;
    pollFrame(0);  // settle watchers to their silent baselines

    // Best of several steady-state frames — the recurring per-frame cost the
    // render loop pays for the whole scanner batch, 60 times a second.
    let best = Infinity;
    for (let i = 0; i < 7; i++) {
      const start = performance.now();
      pollFrame(i + 1);
      best = Math.min(best, performance.now() - start);
    }

    // The board still scans to real answers, not a vacuous fast path.
    expect(resourceSlotTooltips(state, 1).wood).toMatch(/lumberjack/);
    expect(resourceSlotTooltips(state, 1).food).toMatch(/forager/);
    expect(bars.activeCount()).toBeGreaterThan(0);
    expect(snapshot!.visibleIds.size).toBeGreaterThan(0);
    bars.dispose();

    console.log(
      `#438 six-scanner poll over ${spatial.resCount} resource nodes + `
      + `${spatial.nonResRefs.length} entities: first frame ${coldMs.toFixed(3)} ms, `
      + `steady best of 7 = ${best.toFixed(3)} ms`,
    );
    expect(best).toBeLessThan(1);
  });
});
