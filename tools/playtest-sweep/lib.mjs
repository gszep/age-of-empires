/**
 * Shared pure helpers for the first-15-minutes playtest sweep (#378): report
 * formatting, invariant math and geometry conversions that both the headless
 * simulation sweep and the private-browser sweep need. No imports at all, so
 * the unit test and both scripts load it instantly and the functions stay
 * honest about taking their data as arguments.
 */

/** One check result. `status` is pass, fail or absent (a feature that is not
 * in the build at all, which is a finding but not a broken behaviour). */
export const check = (group, name, ok, detail = '', status = ok ? 'pass' : 'fail') =>
  ({ group, name, status, detail });

export const isFailure = result => result.status === 'fail';

/** Support both `--flag=value` and `--flag value` CLI styles. Pure helper so
 * the unit test can cover browser-sweep's arguments without importing the
 * browser/vite harness. */
export function readCliArg(argv, name, fallback = undefined) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith(`--${name}=`)) return arg.slice(name.length + 3);
    if (arg === `--${name}` && i + 1 < argv.length) return argv[i + 1];
  }
  return fallback;
}

/** The first failing check of a group, in the order the sweep ran them. */
export const firstFailure = results => results.find(isFailure) ?? undefined;

/**
 * Render the report as a fixed-width table: one row per check, grouped in
 * run order, with the group's first failure called out. Plain text so a log
 * or a handoff bundle carries it without a viewer.
 */
export function formatReport(report) {
  const lines = [];
  lines.push(`playtest-sweep ${report.kind} — ${report.headline}`);
  lines.push(`base ${report.base} · maps ${report.maps.join(', ')} · seeds ${report.seeds.join(', ')}`
    + ` · ${report.startedAt}`);
  lines.push('');
  const statuses = { pass: 'pass', fail: 'FAIL', absent: 'absent' };
  let currentGroup;
  for (const result of report.results) {
    if (result.group !== currentGroup) {
      currentGroup = result.group;
      const first = firstFailure(report.results.filter(r => r.group === currentGroup));
      lines.push(`── ${currentGroup}${first ? `  (first failing check: ${first.name})` : ''}`);
    }
    const mark = statuses[result.status] ?? result.status;
    lines.push(`  [${mark.padEnd(6)}] ${result.name}${result.detail ? ` — ${result.detail}` : ''}`);
  }
  lines.push('');
  const counts = summarize(report.results);
  lines.push(`summary: ${counts.pass} pass, ${counts.fail} fail, ${counts.absent} absent`
    + ` — ${counts.fail ? 'FAILURES PRESENT' : 'all checks passed'}`);
  return lines.join('\n');
}

export const summarize = results => ({
  pass: results.filter(r => r.status === 'pass').length,
  fail: results.filter(r => r.status === 'fail').length,
  absent: results.filter(r => r.status === 'absent').length,
});

/**
 * How far apart two round units may stand: the sum of their radii. An overlap
 * deeper than `slack` of that for several consecutive samples is an anomaly,
 * because separation settles non-travelling pairs apart every tick.
 */
export const overlapDepth = (a, b) =>
  Math.hypot(a.position.x - b.position.x, a.position.y - b.position.y)
    - (a.radius + b.radius);

/**
 * Severe co-miner / melee ally overlap (#413 / #365): center-to-center distance
 * below `0.5 * (r1 + r2)` across sustained samples means bodies are stacked on
 * top of each other rather than brushing past in transit.
 */
export const isSevereUnitOverlap = (a, b) =>
  Math.hypot(a.position.x - b.position.x, a.position.y - b.position.y)
    < 0.5 * (a.radius + b.radius);

/** Solid land resource nodes that mobile units must stand around, never inside (#413). */
export const SOLID_RESOURCE_NODES = ['gold', 'stone', 'berries', 'tree'];

/**
 * Clearance of a mobile unit outside a solid resource pile (#413):
 * `dist(unit, resource) - (unit.radius + resource.radius)`.
 * Penetration deeper than `slack` (`0.12` tiles) means the unit walked inside
 * the gold/stone/berry/tree footprint.
 */
export const solidResourceClearance = (unit, resource) =>
  Math.hypot(unit.position.x - resource.position.x, unit.position.y - resource.position.y)
    - (unit.radius + resource.radius);

export const penetratesSolidResource = (unit, resource, slack = 0.12) =>
  resource.kind === 'resource'
  && SOLID_RESOURCE_NODES.includes(resource.node)
  && !resource.dead
  && (resource.amount ?? 0) > 0
  && solidResourceClearance(unit, resource) < -slack;

/**
 * Oscillation score over a window of per-tick samples `{order, x, y}`: how
 * many times the order changed while the walker got nowhere. A villager that
 * flips between jobs without net displacement is stuck even when every single
 * frame looks busy.
 */
export function oscillationScore(samples) {
  if (samples.length < 2) return { changes: 0, displacement: 0 };
  let changes = 0;
  const signature = sample => `${sample.order}@${sample.target ?? ''}`;
  for (let i = 1; i < samples.length; i++) {
    if (signature(samples[i]) !== signature(samples[i - 1])) changes++;
  }
  const first = samples[0];
  const last = samples[samples.length - 1];
  const displacement = Math.hypot(last.x - first.x, last.y - first.y);
  return { changes, displacement };
}

/** A villager with no order and work in sight is stuck; work out of sight is
 * the engine's own bounded-sight rule and idling there is correct. */
export const stuckIdle = (villager, workInSight, idleTicks) =>
  villager.order?.kind === 'idle' && workInSight && idleTicks > 100; // 100 ticks = 5 game-seconds

/**
 * Ground selection-ring radius (half-extent in tiles) for a live unit,
 * mirroring `resolveSelectionMarker` + `updateSelectionRing` (#377): imported
 * DAT `selection.outline` takes precedence over the sim collision `radius`.
 */
export const selectionRingExtent = (importedSelection, fallbackRadius) => {
  const outline = importedSelection?.outline;
  if (Array.isArray(outline) && outline.length >= 2
    && Number.isFinite(outline[0]) && Number.isFinite(outline[1])) {
    return Math.max(outline[0], outline[1]);
  }
  return fallbackRadius;
};

/**
 * Expected large-over-small selection-ring screen-width ratio (e.g. scout over
 * villager: `0.4 / 0.2 = 2.0` from DAT `selection.outline`, falling back to
 * `0.25 / 0.20 = 1.25` in open-content mode when outlines are absent).
 */
export const expectedRingRatio = (
  smallSelection, largeSelection, smallFallbackRadius, largeFallbackRadius,
) => selectionRingExtent(largeSelection, largeFallbackRadius)
  / selectionRingExtent(smallSelection, smallFallbackRadius);

/** A ring measurement is only meaningful when it found the ring at all. */
export const ringMeasured = measurement => measurement.width >= 8 && measurement.count >= 20;

/** Horizontal pixels one tile of selection-outline extent renders wide: the
 * ring's rx is `extent * TILE_W * SELECTION_RING_SCALE` in scene units
 * (`src/view/world.ts` `updateSelectionRing`, TILE_W 96 from `src/view/iso.ts`,
 * scale 0.75), then the sweep's camera zoom shrinks it on screen; the full
 * width is twice that. */
export const RING_TILE_PIXELS = 96;
export const RING_SCENE_SCALE = 0.75;

export const expectedRingPixelWidth = (extentTiles, zoom) =>
  extentTiles * RING_TILE_PIXELS * RING_SCENE_SCALE * 2 * zoom;

/**
 * Ring verification from a selected-vs-unselected pixel-mask pair (#132
 * follow-up): the readbacks share one paused, static scene, so every matched
 * cream pixel that appears on selection IS the ring — terrain scatter, plaster
 * walls and furrows cancel out. `expectedExtentTiles` is the unit's selection
 * outline in tiles; a pixel counts as on-ring when its normalised ellipse
 * radius sits within `bandPixels` of the expected rim.
 *
 * Masks are row-major `0`/`1` strings, `width` x `height` long.
 */
export function ringDeltaStats(beforeMask, afterMask, width, height, expectedExtentTiles, zoom, bandPixels = 4) {
  const rx = expectedRingPixelWidth(expectedExtentTiles, zoom) / 2;
  const ry = rx / 2;
  const centerX = width / 2;
  const centerY = height / 2;
  const band = bandPixels / (rx || 1);
  let deltaCount = 0;
  let inAnnulus = 0;
  let radialSum = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (afterMask[i] !== '1' || beforeMask[i] === '1') continue;
      deltaCount++;
      const dx = (x + 0.5 - centerX) / rx;
      const dy = (y + 0.5 - centerY) / ry;
      const radial = Math.sqrt(dx * dx + dy * dy);
      if (Math.abs(radial - 1) > band) continue;
      inAnnulus++;
      radialSum += radial;
    }
  }
  // The rendered rim's diameter, fitted as the mean normalised radial distance
  // of the ring's own pixels times the expected diameter. A span of banded
  // pixels would include the band's own thickness, and the rim's extreme
  // columns drop out at subpixel offsets; the mean radial is robust to both.
  const meanRadial = inAnnulus ? radialSum / inAnnulus : 1;
  return {
    deltaCount,
    inAnnulus,
    annulusFraction: deltaCount ? inAnnulus / deltaCount : 0,
    width: inAnnulus ? expectedRingPixelWidth(expectedExtentTiles, zoom) * meanRadial : 0,
    expectedWidth: expectedRingPixelWidth(expectedExtentTiles, zoom),
  };
}

/** A delta measurement is only meaningful when the ring actually appeared. */
export const ringDeltaMeasured = stats => stats.inAnnulus >= 25 && stats.annulusFraction >= 0.6;

/**
 * Deterministic skin roll in `[0, 1)` mirroring `src/view/skins.ts` (`skinRoll`)
 * so browser-sweep can verify female vs male villager HUD portraits (#407)
 * from `(entity.id, matchSeed)` without importing TypeScript view modules.
 */
export function villagerSkinRoll(id, salt = 0) {
  let x = Math.imul((id ^ salt) | 0, 0x9E3779B1) >>> 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x85EBCA6B) >>> 0;
  x ^= x >>> 13;
  x = Math.imul(x, 0xC2B2AE35) >>> 0;
  x = (x ^ (x >>> 16)) >>> 0;
  return x / 4294967296;
}

export const isFemaleVillagerId = (id, matchSeed = 0, femaleChancePercent = 50) =>
  villagerSkinRoll(id, matchSeed) * 100 < femaleChancePercent;

/**
 * Raw floating-point tail detector for HUD text (#415): flags numbers with three
 * or more fractional digits such as `1751 / 1750.0004999999999`, while leaving
 * legitimate two-decimal stats untouched.
 */
export const FLOAT_TAIL_RE = /\d+\.\d{3,}/;

export function findFloatTailLiterals(texts) {
  const hits = [];
  for (const text of texts) {
    if (typeof text !== 'string') continue;
    const match = text.match(FLOAT_TAIL_RE);
    if (match) hits.push(match[0]);
  }
  return hits;
}

/**
 * Arabia opening geometry reconciled with ARABIA_V5 (`mapgenVersion: 5`,
 * `#398` / `#399`), matching owned DE `Arabia.rms` + `includes/*.inc`:
 * - `stragglers.inc`: 5 TC straggler trees (`min_distance_to_players 5`,
 *   `find_closest`), contract band `>= 4` within 8 Euclidean tiles of TC.
 * - `herdable_starting.inc`: 4 starting sheep near ring `8..14`, loose spread
 *   `2`; contract band `[6.0, 14.0]` tiles for the nearest sheep (`>= 6.0`).
 * - `starting_resources.inc`: 6 primary berries near ring `12..18` with
 *   `find_closest` -> band `[8, 16.5]`; 7 primary gold near ring `12..20`
 *   with `find_closest` -> band `[9.0, 17.5]` (`>= 9.0` for nearest gold tile);
 *   5 primary stone near ring `16..24` -> band `[11, 21]`.
 * Exact bands below are Euclidean tile distances from the player's Town Center.
 */
export const ARABIA_DE_OPENING_BOUNDS = {
  minStragglersWithin8: 4,
  sheep: [6.0, 14.0],
  berries: [8.0, 16.5],
  gold: [9.0, 17.5],
  stone: [11.0, 21.0],
};

export function evaluateArabiaOpeningBounds(tcPosition, entities, bounds = ARABIA_DE_OPENING_BOUNDS) {
  const dist = e => Math.hypot(e.position.x - tcPosition.x, e.position.y - tcPosition.y);
  const trees = entities.filter(e => !e.dead && e.kind === 'resource' && e.node === 'tree' && (e.amount ?? 0) > 0);
  const stragglersWithin8 = trees.filter(t => dist(t) <= 8).length;
  const nearestDist = predicate => {
    const distances = entities.filter(e => !e.dead && (e.amount ?? 0) > 0 && predicate(e)).map(dist);
    return distances.length ? Math.min(...distances) : Infinity;
  };
  const nearest = {
    sheep: nearestDist(e => e.kind === 'sheep'),
    berries: nearestDist(e => e.kind === 'resource' && e.node === 'berries'),
    gold: nearestDist(e => e.kind === 'resource' && e.node === 'gold'),
    stone: nearestDist(e => e.kind === 'resource' && e.node === 'stone'),
  };
  const inBand = (value, [lo, hi]) => Number.isFinite(value) && value >= lo && value <= hi;
  return {
    stragglersWithin8,
    stragglersOk: stragglersWithin8 >= bounds.minStragglersWithin8,
    nearest,
    bandsOk: {
      sheep: inBand(nearest.sheep, bounds.sheep),
      berries: inBand(nearest.berries, bounds.berries),
      gold: inBand(nearest.gold, bounds.gold),
      stone: inBand(nearest.stone, bounds.stone),
    },
    allResourcesInBounds: ['sheep', 'berries', 'gold', 'stone'].every(k => inBand(nearest[k], bounds[k])),
  };
}

/**
 * Audio manifest coverage audit for herdable collection & villager gather work
 * foley (#400): checks that claim-sheep has a playable cue (`animal_found` or
 * `sheep-select`) and every gather variant's `work` `soundEvents` resolve to
 * non-empty `events/<id>` entries in `audio/manifest.json`.
 */
export function auditGatherAndHerdableAudio(contentEntities, audioTable) {
  const audio = audioTable ?? {};
  const hasFiles = alias => Array.isArray(audio[alias]?.files) && audio[alias].files.length > 0;
  const claimAlias = hasFiles('animal_found')
    ? 'animal_found'
    : hasFiles('sheep-select')
      ? 'sheep-select'
      : null;
  const variants = [
    'villager-shepherd',
    'villager-lumberjack',
    'villager-goldminer',
    'villager-stonemason',
    'villager-forager',
    'villager-farmer',
    'villager-hunter',
  ];
  const missingGather = [];
  const resolvedGather = [];
  for (const variant of variants) {
    const events = contentEntities?.[variant]?.animations?.work?.soundEvents ?? [];
    const ids = [...new Set(events.map(e => e.event).filter(Number.isFinite))];
    if (!ids.length) {
      missingGather.push(`${variant}:no-work-soundEvents`);
      continue;
    }
    for (const id of ids) {
      const key = `events/${id}`;
      if (hasFiles(key)) resolvedGather.push(`${variant}->${key}`);
      else missingGather.push(`${variant}->${key}`);
    }
  }
  return {
    claimAlias,
    claimOk: claimAlias !== null,
    gatherOk: missingGather.length === 0 && resolvedGather.length > 0,
    resolvedGather,
    missingGather,
  };
}

/**
 * Map-edge void vs unexplored shroud pixel check (#403): both the off-map void
 * outside the diamond and unexplored shroud inside the map must render pure
 * black `#000000` (within `tolerance` sRGB levels).
 */
export function isPureBlackShroud(meanRgb, tolerance = 3) {
  return Array.isArray(meanRgb)
    && meanRgb.length >= 3
    && meanRgb[0] <= tolerance
    && meanRgb[1] <= tolerance
    && meanRgb[2] <= tolerance;
}

/** The 8 canonical visual-oracle capture views for `--capture-dir` (#132). */
export const CANONICAL_CAPTURE_SPECS = [
  { id: '01-opening-tc', file: '01-opening-tc.png',
    focus: 'Opening Town Center, villagers, scout, straggler trees and ground shadows' },
  { id: '02-sloped-farms', file: '02-sloped-farms.png',
    focus: 'Farms around the Town Center / Mill on sloped terrain and farm textures' },
  { id: '03-gold-camp', file: '03-gold-camp.png',
    focus: 'Mining Camp and villagers gathering at a gold pile (stand-off & overlap check)' },
  { id: '04-forest-pond', file: '04-forest-pond.png',
    focus: 'Water / forest pond shoreline, elevation skirt, shore blends and foam' },
  { id: '05-map-edge-shroud', file: '05-map-edge-shroud.png',
    focus: 'Map boundary where unexplored shroud meets the outer void (#000000 continuity)' },
  { id: '06-tc-selection-panel', file: '06-tc-selection-panel.png',
    focus: 'Bottom HUD with Town Center selected (HP formatting, garrison row, age button)' },
  { id: '07-multi-select-villagers', file: '07-multi-select-villagers.png',
    focus: 'Multi-selected villagers showing male/female & task-specific HUD portraits' },
  { id: '08-global-queue-idle', file: '08-global-queue-idle.png',
    focus: 'Top-left resource bar idle-villager count badge and condensed global production queue' },
];

export function buildCaptureIndex({ map, seed, base, viewport, startedAt, captures }) {
  return {
    schemaVersion: 1,
    kind: 'playtest-visual-oracle',
    map,
    seed,
    base,
    viewport,
    startedAt,
    referenceIndex: '.local/reference/index.md',
    expectedCount: CANONICAL_CAPTURE_SPECS.length,
    captures,
  };
}

/**
 * World tile coordinates -> minimap canvas fraction: `toCanvas` maps
 * (x, y) -> (w/2 + (y - x) * scaleX, (x + y) * scaleY) with
 * scaleX = w / (width + height), scaleY = h / (width + height).
 */
export const worldToMinimapFraction = (x, y, mapWidth, mapHeight, canvasWidth, canvasHeight) => {
  const scaleX = canvasWidth / (mapWidth + mapHeight);
  const scaleY = canvasHeight / (mapWidth + mapHeight);
  return { fx: 0.5 + (y - x) * scaleX / canvasWidth, fy: (x + y) * scaleY / canvasHeight };
};

/**
 * The inverse: a minimap canvas fraction (or a flare ring's recorded one) back
 * to the world tile it names, exactly inverting `fromCanvas`.
 */
export const minimapFractionToWorld = (fx, fy, mapWidth, mapHeight) => {
  const span = mapWidth + mapHeight;
  return { x: span * (fy - fx + 0.5) / 2, y: span * (fy + fx - 0.5) / 2 };
};

/** Luma of an sRGB mean, the number the shadow fans compare. */
export const lumaOf = mean => Math.round(mean[0] * 0.2126 + mean[1] * 0.7152 + mean[2] * 0.0722);

/** Default camera zoom in solo/live matches (`src/main.ts`: 2x UHD sprites at 0.80). */
export const DEFAULT_SWEEP_ZOOM = 0.8;

/**
 * Calibrated CSS-pixel luma fan offsets at `DEFAULT_SWEEP_ZOOM = 0.8` (#379),
 * relative to an entity's elevated screen hotspot (`e.screen`).
 *
 * AoE2:DE's sun shines from screen lower-right, casting tree and unit shadows
 * into the upper-left quadrant (`dx < 0, dy < 0`) while leaving the lower and
 * lower-right perimeter (`dy > 0`) as unshadowed bare ground:
 * - Each 10-point fan pairs 4 cast-shadow probes (0% body/bark/boot overlap
 *   across all 42 `tree-oak` variants and all 16 male/female villager facings,
 *   so a shadow-off negative control reads `dip = 0` on uniform grass) with
 *   6 bare-ground perimeter controls so the fan median is always bare terrain.
 * - `TC_FAN` probes both Dark Age Town Center exposed shelter shadow plateaus
 *   (`[-126, 0]` left shelter and `[59, 16]` right shelter, matching
 *   `[-158, 0]` and `[74, 20]` at `0.8` zoom) plus 6 perimeter grass controls.
 */
export const TC_FAN = [
  [-126, 0], [-120, 4], [59, 16], [64, 18],
  [-168, 24], [-144, 44], [-48, 60], [0, 68], [48, 60], [120, 44],
];

export const TREE_FAN = [
  [-29, -10], [-35, -4], [-38, -9], [-48, -14],
  [-10, 16], [0, 16], [14, 14], [28, 12], [18, 22], [38, 20],
];

export const UNIT_FAN = [
  [-11, -5], [-12, -3], [-12, -4], [-14, -5],
  [-10, 10], [0, 10], [12, 8], [22, 6], [0, 16], [24, 14],
];

/** Scale a `DEFAULT_SWEEP_ZOOM`-calibrated fan proportionally for another zoom. */
export const scaleShadowFan = (fan, zoom = DEFAULT_SWEEP_ZOOM) =>
  zoom === DEFAULT_SWEEP_ZOOM
    ? fan
    : fan.map(([dx, dy]) => [
      Math.round(dx * zoom / DEFAULT_SWEEP_ZOOM),
      Math.round(dy * zoom / DEFAULT_SWEEP_ZOOM),
    ]);

/**
 * Native `CombineTerrainSpriteSMP_ps` Default-profile shadow attenuation (#379):
 * clamps combined shadow alpha to `[0, 0.375]` before doubling (`max = 0.75`).
 */
export const combineShadowAttenuation = alpha =>
  Math.min(Math.max(alpha, 0), 0.375) * 2;

/**
 * Shadow presence from a fan of patch lumas around an entity's base: the
 * deepest dip below the fan's median, which a cast shadow produces and bare
 * terrain variation rarely does.
 */
export function shadowDip(values) {
  if (!values.length) return { median: 0, dip: 0, min: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const min = sorted[0];
  return { median, min, dip: median - min };
}

/**
 * Single-tick displacement ceiling in tiles (#371). At 20 ticks/s, a Dark Age
 * villager walks `0.8 / 20 = 0.04` tiles/tick and a scout cavalry `1.55 / 20 =
 * 0.0775` tiles/tick; single-tick displacements above `0.20` tiles catch camp
 * crowd shoves (like #371's 0.24-tile jump beside a busy lumber camp) and
 * pathing teleports that 50-tick coarse soak snapshots would smooth over.
 */
export const SINGLE_TICK_JUMP_THRESHOLD = 0.20;

/** Dark Age buildings that count toward AoE2's 2-building Feudal prerequisite. */
export const QUALIFYING_DARK_AGE_BUILDINGS = [
  'barracks',
  'mill',
  'lumber-camp',
  'mining-camp',
  'dock',
  'settlement',
];

const DEFAULT_MOBILE_KINDS = new Set([
  'villager',
  'scout-cavalry',
  'militia',
  'man-at-arms',
  'long-swordsman',
  'two-handed-swordsman',
  'champion',
  'spearman',
  'pikeman',
  'archer',
  'crossbowman',
  'arbalester',
  'skirmisher',
  'elite-skirmisher',
  'cavalry-archer',
  'knight',
  'cavalier',
  'light-cavalry',
  'battering-ram',
  'capped-ram',
  'siege-ram',
  'mangonel',
  'onager',
  'scorpion',
  'trebuchet',
  'fishing-ship',
  'galley',
  'war-galley',
  'galleon',
  'fire-ship',
  'transport-ship',
  'trade-cart',
  'trade-cog',
  'monk',
  'king',
  'sheep',
  'dat-unit-2550',
  'dat-unit-2588',
  'dat-unit-2552',
  'dat-unit-2554',
]);

/**
 * Per-tick motion-jump tracker (#371). Call `.step(state.tick, state.entities)`
 * after every single `stepGame(state)` tick.
 *
 * Excludes newly spawned units on their birth tick and garrisoned units while
 * inside a carrier/building (plus their ungarrison exit tick, since they were
 * not on-map on `tick - 1`), while catching any continuous on-map unit that
 * jumps more than `threshold` tiles in one simulation tick.
 */
export function createMotionJumpTracker({
  threshold = SINGLE_TICK_JUMP_THRESHOLD,
  isMobileUnit = entity => !entity.dead && entity.owner !== 0 && DEFAULT_MOBILE_KINDS.has(entity.kind),
} = {}) {
  let lastTick = null;
  let sampledTicks = 0;
  let missedTicks = 0;
  let maxDisplacement = 0;
  let maxSample = null;
  let prevOnMap = new Map();
  const violations = [];

  return {
    step(tick, entities) {
      const garrisonedIds = new Set();
      for (const entity of entities) {
        if (Array.isArray(entity.garrison)) {
          for (const passenger of entity.garrison) {
            if (passenger && typeof passenger.id === 'number') garrisonedIds.add(passenger.id);
          }
        }
      }
      const isConsecutive = lastTick !== null && tick === lastTick + 1;
      if (lastTick !== null && tick > lastTick + 1) {
        missedTicks += tick - lastTick - 1;
      }

      const nextOnMap = new Map();
      for (const entity of entities) {
        if (!entity || entity.dead || garrisonedIds.has(entity.id) || !entity.position) continue;
        if (!isMobileUnit(entity)) continue;
        const pos = { x: entity.position.x, y: entity.position.y };
        if (isConsecutive && prevOnMap.has(entity.id)) {
          const prev = prevOnMap.get(entity.id);
          const displacement = Math.hypot(pos.x - prev.x, pos.y - prev.y);
          const rounded = Math.round(displacement * 10000) / 10000;
          if (displacement > maxDisplacement) {
            maxDisplacement = displacement;
            maxSample = {
              tick,
              id: entity.id,
              kind: entity.kind,
              owner: entity.owner,
              displacement: rounded,
            };
          }
          if (displacement > threshold) {
            violations.push({
              tick,
              id: entity.id,
              kind: entity.kind,
              owner: entity.owner,
              displacement: rounded,
              activity: entity.activity ?? 'unknown',
              order: typeof entity.order === 'string' ? entity.order : (entity.order?.kind ?? 'idle'),
              from: { x: Math.round(prev.x * 1000) / 1000, y: Math.round(prev.y * 1000) / 1000 },
              to: { x: Math.round(pos.x * 1000) / 1000, y: Math.round(pos.y * 1000) / 1000 },
            });
          }
        }
        nextOnMap.set(entity.id, pos);
      }

      prevOnMap = nextOnMap;
      lastTick = tick;
      sampledTicks++;
    },

    summary() {
      return {
        threshold,
        sampledTicks,
        missedTicks,
        maxDisplacement: Math.round(maxDisplacement * 10000) / 10000,
        maxSample,
        violations,
      };
    },
  };
}

/**
 * Pure evaluator for an earned Dark -> Feudal progression + per-tick #371
 * motion-jump audit trace. Fails closed if resources were injected out-of-band,
 * fewer than 2 qualifying Dark Age buildings completed, Feudal research never
 * started/finished, any tick was skipped, or any single-tick jump exceeded the
 * threshold.
 */
export function evaluateEarnedFeudalAudit(trace) {
  const qualifying = trace.qualifyingBuildings ?? [];
  const distinctQualifying = [...new Set(qualifying)];
  const jumps = trace.jumpSummary?.violations ?? [];
  const missedTicks = trace.jumpSummary?.missedTicks ?? 0;
  const maxStep = trace.jumpSummary?.maxDisplacement ?? 0;
  const threshold = trace.jumpSummary?.threshold ?? SINGLE_TICK_JUMP_THRESHOLD;

  const startedInDarkAge = trace.startAge === 0;
  const noResourceInjection = (trace.injectedResources ?? 0) === 0
    && (trace.startingFood ?? 200) < 500;
  const enoughQualifyingBuildings = distinctQualifying.length >= 2 || qualifying.length >= 2;
  const feudalStarted = trace.feudalCommandAccepted === true
    && Number.isFinite(trace.feudalStartedTick);
  const reachedFeudal = (trace.finalAge ?? 0) >= 1
    && Number.isFinite(trace.feudalCompletedTick);
  const progressionOk = startedInDarkAge
    && noResourceInjection
    && enoughQualifyingBuildings
    && feudalStarted
    && reachedFeudal;

  const noMotionJumps = jumps.length === 0 && missedTicks === 0 && (trace.jumpSummary?.sampledTicks ?? 0) > 0;
  const ok = progressionOk && noMotionJumps;

  const reasons = [];
  if (!startedInDarkAge) reasons.push(`startAge=${trace.startAge} (expected 0)`);
  if (!noResourceInjection) {
    reasons.push(`injectedResources=${trace.injectedResources ?? 0}, startingFood=${trace.startingFood}`);
  }
  if (!enoughQualifyingBuildings) {
    reasons.push(`qualifying Dark Age buildings=[${qualifying.join(', ') || 'none'}] (need >= 2)`);
  }
  if (!feudalStarted) reasons.push('feudal-age research never started via public command');
  if (!reachedFeudal) {
    reasons.push(`finalAge=${trace.finalAge} after ${trace.ticksElapsed} ticks (feudalCompletedTick=${trace.feudalCompletedTick ?? 'never'})`);
  }

  const progressionDetail = progressionOk
    ? `Feudal started tick ${trace.feudalStartedTick}, reached age ${trace.finalAge} at tick ${trace.feudalCompletedTick} `
      + `(${((trace.feudalCompletedTick ?? 0) / 20).toFixed(1)}s), villagers=${trace.finalVillagers ?? '?'}, `
      + `qualifying=[${distinctQualifying.join(', ')}], busyCampTicks=${trace.woodCampBusyTicks ?? 0}, injected=0`
    : `earned Feudal failed: ${reasons.join('; ')}`;

  const jumpDetail = noMotionJumps
    ? `0 jumps > ${threshold.toFixed(2)} tiles across ${trace.jumpSummary?.sampledTicks ?? 0} consecutive ticks `
      + `(max step ${maxStep.toFixed(4)} tiles${trace.jumpSummary?.maxSample ? ` by ${trace.jumpSummary.maxSample.kind}#${trace.jumpSummary.maxSample.id} at tick ${trace.jumpSummary.maxSample.tick}` : ''})`
    : missedTicks > 0
      ? `motion tracker missed ${missedTicks} ticks (must inspect every single tick)`
      : jumps.length > 0
        ? `${jumps.length} single-tick jumps > ${threshold.toFixed(2)} tiles; first at tick ${jumps[0].tick}: `
          + `${jumps[0].kind}#${jumps[0].id} moved ${jumps[0].displacement} tiles `
          + `(${jumps[0].from.x},${jumps[0].from.y} -> ${jumps[0].to.x},${jumps[0].to.y}, activity=${jumps[0].activity}, order=${jumps[0].order})`
        : 'no ticks sampled';

  return {
    ok,
    progressionOk,
    noMotionJumps,
    noResourceInjection,
    enoughQualifyingBuildings,
    feudalStarted,
    reachedFeudal,
    progressionDetail,
    jumpDetail,
  };
}
