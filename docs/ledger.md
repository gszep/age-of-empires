# Ledger of approximations

## Blacksmith chimney smoke and building ambient particles (#441)

- **Owned:** the DAT attaches standing-art particle deltas to buildings — the
  Western Blacksmith's delta 5314 plays `smoke_chimney` at (-84,-110) on the
  Feudal picture and (-84,-108) on the Castle one (the Inca Andean art places
  the chimney at (-93,-130)/(-70,-145)), and the Dock plays `dock_seagulls`.
  `import_content.py` publishes them as `ambientParticles` keyed by idle art
  name beside `damageStages`, and the particle flipbooks (`smoke_chimney` is a
  3 s loop) publish in the same regeneration. Source definitions carry no
  `DisplayInFog`, so emitters are collected only for buildings the viewer can
  see right now — remembered fog ghosts keep their art but lose their smoke.
- **Chosen fallback, not owned art:** open content and manifests published
  before `ambientParticles` carry no flipbook, so a Blacksmith may instead
  play a subtle procedural rising smoke wisp — hand-authored grey puffs, an
  invented placeholder, never a substitute for the published flipbook. A
  resolved `ambientParticles` table always wins, and a regenerated manifest
  naming a building with no emitters is the source's answer, not a gap; the
  `BLACKSMITH_CHIMNEY_FALLBACK` compat table bridges pre-#441 manifests with
  the DAT's own chimney offsets, blacksmith only. Per-chimney phase offsets
  are deterministic from entity id so neighbouring chimneys do not breathe in
  lockstep. Presentation-only: no simulation, save or replay change.

## Trebuchet pack/unpack construction animation (#442)

- **Owned:** the DAT gives the packed (331) and unpacked (42) engine one
  shared `construction_graphic_id` (137, `u_sie_construction_trebuchet`,
  'Foundation Trebuchet') whose three zero-duration frames are the assembly
  stages, and task 125 (`cTaskTypeUnpackAndAttack`, the packed unit's own
  task) names no graphics — all four task graphic slots are -1. The frames
  advance by the work the task clocks (`packingWork` over `workRate`), not by
  their own timer, so the published entry carries `frameSeconds` 0 exactly as
  a building foundation's does.
- **Inferred playback:** the view plays the shared three-stage sheet forward
  (0→1→2) while unpacking and in reverse (2→1→0) while repacking, driven by
  the simulation's own packing duration (`unpacked.seconds` at 20 Hz) through
  `packingProgress`/`packingFrameInDirection`; a secondary pose piece
  cross-fades packed↔unpacked art when `animations.pack` is absent.
  Reversing the same sheet for repacking is our runtime interpretation — no
  owned source states the native scheduler's frame order. View-only: packing
  work, timings, saves and replay hashes are unchanged.

## Shallows terrain, passability and the manifest-slot-4 fallback (#435)

- **Owned:** DAT terrains Shallows (4) and Shallows Azure (59) have
  `is_water = 8` (walkable shallows); every shipped restriction row that
  admits the beach (2) also admits them, except walls (row 10) — verified
  across all 22 DAT rows and applied in `terrainAllows` without mutating
  frozen fallback hashes. Boat rows (3, 13) and the dock row (6) list the
  beach as the DAT does, and it is the closed engine that keeps hulls off
  the sand; movement and spawning (`groundAllows`) therefore admit shallows
  for boat rows too — a walkable and ship-navigable ford.
- **Chosen rendering fallback:** when an imported manifest ships the water
  slot but no dedicated `Shallows` (id 4) entry, the view synthesizes one
  from the shallow water tile (blend priority 155, blend type 4, waterClass
  `walkable`) so navigable river fords render as translucent sandy water
  instead of flat fallback grass; a published slot always wins. In the
  continuous shoreline wetness field (#431) shallows count as half-wet
  (`SHALLOWS_WETNESS 0.5`) between open water (1.0) and dry land (0).
- **Chosen mapgen use:** Windsor's multi-seat Thames carving converts narrow
  water components and 2×2 diagonal pinches into slot 4 before
  beachification so ships sail cleanly, and deals deterministic shore/deep
  fish (#432); native river shapes and RNG are not claimed.

## Ring-0 gather-slot priority (#427; match format 21)

**Measured on Steam DE (hands-free telemetry), not our own tuning:**
co-gatherers on one node work the inner rim at about `0.701t` of clearance
(0.70–0.76t band across resource kinds); all four #427 DE clearance gaps are
now flywheel calibration targets.

- **Chosen slot-selection bias, `solidResourceVersion: 3` (format 21):**
  candidate standing slots come from two rings — Ring 0, the inner working
  rim at `reach + 1e-3` (≈0.701t), and Ring 1, an outer overflow ring at
  `reach + 0.30` (≈1.000t). Ring 1 candidates carry a `+0.45t` approach-cost
  bias that strictly overcomes Ring 1's 0.30t radial head start (and
  adjacent-slot chord offset), so free Ring 0 slots win and co-gatherers match
  DE's rim clearance, while an unobstructed near-side Ring 1 slot still beats
  a >0.45t detour around an adjacent pile in a clustered bank. The version
  also requires a free entry as well as exit for a slot to qualify, and
  returning co-gatherers are allocated by longest outstanding journey.
  Formats through 20 keep their recorded slot choices byte-identically.

## In-game chat relay and overlay (#318)

**Our own chat surface, not imported widget art or DE multiplayer parity.**
The wire contract (`src/shared/chat.ts`) is ours end to end: two audiences
(`all`, `team`), a 200-code-point text cap, control characters stripped at
the relay and again on display, five messages per socket per second, and
delivery decided by `chatDeliveredTo` — everyone hears `all`, `team` stays
inside the sender's team, and spectators (defined in the routing contract
for future seats; no spectator wire surface exists yet) never see a team
line. Chat rides both WebSocket relays (household `server.ts`, private live
lobby `lobby-live.ts`) strictly out of band: it is never a `Command`, so
ticks, checkpoints, the synchronization hash, the in-memory live recording
and replay playback stay byte-identical; the household test asserts the
state checksum across a chat exchange and the live-lobby test asserts the
command log carries no chat text. The HUD overlay (`src/view/chat.ts`) is
our own translucent top-left strips plus the Enter composition box, with a
12-second line linger, a 64-line retained tail (12 shown while composing)
and per-seat names/colours from the score panel — the reference's exact
linger time, cap and layout are unverified, and no owned chat widget
geometry or strings were imported. A legacy household 1v1 has no army
marker, so team chat is refused there rather than silently dropped; solo
and replay matches echo the line locally. The standalone live-lobby page
gets a plain input and log, not the WEST chat overlay.

## Private loopback live lobby (#380)

**Chosen Lab transport and UI adapter, not DE multiplayer parity:** `tools/lobby_live.mts`
and `src/shared/lobby-live.ts` serve an opt-in loopback-only (`127.0.0.1`) room
over open content without touching the household `:5173` server or checkpoint.
Each seat receives only its own `ArmyMatch.inputFor(seat).observation` at a
chosen 125 ms view cadence (with unchanged terrain/explored omitted), ticks
advance only while at least one human socket is attached, sockets are capped at
16 connections, 16 KiB payloads, a 5 s hello deadline and 40 commands/s, and
`recording()` retains an in-memory batch receipt rather than a replay file.
Model seats require an explicit pre-authorized controller (`--fixture` wires
three idle test fixtures, never a live model or silent fallback), and the
browser page uses a compact marker board with a direct Delete control rather
than the full WEST HUD.

## Scout Auto Scout (#387)

- **Owned sources:** `depot_813781/resources/_common/dat/hotkeys.json` maps
  `AUTO_SCOUT` (`button_action_list: [213]`, string `19350`) to `G` (Definitive),
  `P` (Classic), `F` (HD) and `L` (Left-handed); `IconAction075` provides the
  compass-rose action icon. Pinned DAT `trait` bit `16` (`0x10`) marks the
  eligible scout families (Scout Cavalry 448, Light Cavalry 546, Hussar 441,
  Eagle line 751–753, Winged Hussar 1707, and Inca Champi Scout line
  2550/2588/2552/2554). Official AoE2DE patch notes (#35584, #111772, #153015)
  establish manual-order takeover with no resumption, eligibility for trained
  scouts, and idle-only activation in the Stop slot.
- **Chosen Lab exploration policy, not DE's internal heuristic:** `sim/auto-scout.ts`
  builds a walkability grid strictly from the owning player's explored tiles,
  terrain on explored tiles, visible/allied static obstacles, and fogged memory
  snapshots (never reading unexplored terrain or hidden entities). A deterministic
  8-connected BFS selects reachable explored frontier tiles (falling back to
  shoreline/barrier vision frontiers when no direct walkable frontier remains),
  scoring by BFS distance, heading continuity, unexplored neighbor count, and a
  multi-scout target spread penalty, with tile-index tie-breaking and zero extra
  RNG. Unreachable targets are recorded in a bounded per-order backoff list so
  scouts stop cleanly rather than oscillating on impassable edges. Native DE's
  exact path-choosing heuristic and unexplored-sector weighting are not claimed.
  Eligibility is checked via a static DAT-ID/kind/class/startingScout predicate
  so existing `FALLBACK_RULES` checkpoint hashes stay unchanged without a full
  asset re-import.

## Opt-in army scenario, fixed teams and conquest (#374)

**Chosen Lab policy, awaiting native calibration:** seats on the same explicit team
share current line of sight and exploration from allied entities from tick zero.
Each occupied seat still owns separate fog arrays and last-seen memory; allies'
resources, orders, research and cargo remain private in observations. This is
not evidence of DE's exact team-vision timing, research requirements or diplomacy.
No treaty changes or historical explored-map merging are implemented. Owned
Spies help 28408 supports excluding locked allies from the villager price;
sharing the resulting sight (not the research) with the whole team is chosen.

**Chosen test scenario, not native map generation:** `createArmyGame` places
legal starts on the fixed flat grass prototype board with a ring of town
centres and fixed resource offsets by default; an opt-in `map` option deals a
real generated Arabia (v5) or Black Forest (v4) board with one start per seat
on team arcs (#366), reusing the existing generator adapters without claiming
native RMS RNG parity. It uses existing simulation rules. Legacy `createGame`
never opts into this.

**Chosen team semantics, not native evidence:** owned diplomacy layout and
Allied Victory wording do not establish team behaviour (see
[evidence coverage](evidence-coverage.md)). Allies count as own for attacks,
conversion, direct hits, blast exclusions and catapult caution, healing,
repair, auras, steering and gate passage. A siege blast that can hurt the
shooter’s army can hurt allies too, without enemy kill credit. No allied
farm/herd seizure. Orders, building work, garrisons, deposits, research and
civilisation effects remain owner-specific. Trade still needs a different
owner; tribute is not restricted to allies at the simulation level (`tribute`
accepts `to` or `recipient` for living occupied non-self seats up to `10000`
per transfer under DAT `tributeInefficency` `30%` / Coinage `20%` / Banking
`0%`, while the locked-team Diplomacy UI enables tribute buttons for allied
teammates only and surfaces HUD notices exclusively to sender and recipient).

Conquest retains the Lab predicate per seat: no living Town Center, **or**
neither units nor production. At tick end defeat sticks; survivors remain
visible on the board with active orders and production stopped. No new
commands or transfer of control. The last team with an undefeated seat wins
as a whole (even earlier casualties); no surviving teams means a draw. Team
scores sum displayed individual totals. Army Regicide and Wonder victory
are refused: no calibrated team King loss or countdown/tie policy. No change
to legacy two-player victory, tie rules or recording format.

## Displayed unit travel (#381)

**Chosen, not measured:** turn at 720° per game second on the shortest
world-space arc while stationary or within 11.25° of travel. Larger moving
turns align immediately rather than walking backwards. Maximum moving error:
11.25° in world space before projection and atlas-row rounding. The native
per-second limit is a lead, not a calibrated value. Current-format views
ignore roundoff up to 0.000001 tiles. Normal tick steps and their shared
interpolation pass through unchanged. Corrections use resolved walking speed
`v`, up to `2v` above two ticks of error or catching a continuing walker.
The shared correction clock stays within the last applied tick interval,
including accelerated drains. A shot seen at release from a displaced shooter
interpolates from its displayed anchor to the first clear flight endpoint
over one solo tick or half a nominal shared tick (to allow 2× playback).
Any subsequent step can be intercepted, so no launch offset survives that
first segment. Contacts on release bypass the correction entirely. Neither
impact location nor release time changes.
For a fixed target, distance `D` closes within `D/v` game seconds rounded
up to a frame (0.24 tiles at 0.8 tiles/s: at most 0.30 s). Only count
time with locomotion loaded and outside the authoritative release tick.
Cold locomotion can only continue inside the travel cone. Otherwise the last
complete pose holds until the first frame at 0.25 game seconds or beyond
1/3 tile from the authoritative position, then snaps there. Credit at most
two ticks of waiting on resumption. Deployed forms, death and units missing *all* applicable
walk art snap to the corrected position without interpolating a stationary
pose. Fresh views and replacement snapshots snap;
if an entire boarding and landing falls between renders, a displacement
over one tile beyond possible travel is treated as a discontinuity.
These are presentation policies, not simulation, replay or DAT changes.

## Local checksum-mismatch receipt (#332)

**Chosen diagnostic policy:** keep only the latest host/client checksum mismatch
in client statistics, captured before recovery clears playback. Preserve both
hashes, host/local/received ticks, pending tick count, player, generation, protocol
version, internal match seed and a detached copy of launch setup when supplied.
The internal seed is not the original menu seed; absent setup is not reconstructed.
Recovery and manual resync preserve the receipt; the next mismatch replaces it.
It is session-local memory exposed by the existing development debug connection,
not authoritative state, a saved replay or an automatic upload.

**Motivation, not native semantics:** AoE2DE binary audit (.local), 2026-10,
names desync tracking/upload settings. Those strings do not specify native
retention, payloads or upload behavior. This adapter adds no DAT/RMS/XS value,
gameplay timing or compatibility marker. See the
[comparison and evidence limits](aoe2de-binary-learnings.md).

## Solid tree stand-off and co-lumberjack perimeter spacing (#381; match format 20)

**Lab approximation.** Imported DAT `tree-oak` (`FOAK`, unit 349) has the same
`collision: [0.5, 0.5]`, `clearance: [0.5, 0.5]` and `passable: false` footprint
as gold, stone and forage bushes, and the first validated single-player Steam DE
trace (#349) showed co-lumberjacks holding `0.399998` tiles during simultaneous
chopping and `>= 0.2968` tiles while moving (versus `0.0004–0.011` stacking and
`-0.136` tree-disc penetration in Lab). `solidResourceVersion: 2` (match format
20) extends the `#413` solid-resource contract to `'tree'` with a per-tick cell
bucket spatial index, mid-tick depletion/felling invalidation and diagonal
corner-seam guard so woodlines remain solid walls at scale, and keeps
non-gatherer walkers (`moveDirect`, `moveTowardOnGround` and `steerUnits`)
outside solid resource stand-off discs (skirting protruding caps on walkable
segments and stopping flush at blocked woodlines). Formats through 18 omit
`solidResourceVersion`; format 19 keeps `solidResourceVersion: 1` (gold, stone
and berries only, gatherer-only steering) so recorded v19 matches and snapshots
replay byte-identically.

## Co-miner unstack yielding (#413, #365; match format 20)

**Lab approximation.** The v16 traveling-pair steering contributes at most a
quarter-stride of separation, which lets two same-side co-miners walking to
adjacent stand-off slots on the same face of a gold cluster funnel onto one
pile-rim line and hold `0.158` tiles of centre distance (below the severe
`0.5*(r1+r2)` stacking bound) for over a game-second — where the #349 native
trace keeps `>= 0.2968` tiles between moving villagers. Under format 20
(`controlFeelVersion` with `solidResourceVersion: 2`), a traveling pair of solid
gatherers overlapped past half the contact distance now unstacks by *yielding*:
the stacked walker commits its correction from its proposed walking endpoint
along the accumulated push, with the magnitude capped both to one walking step
of separation from that endpoint and to one stride of net displacement from the
tick start (the #371 discipline, so the motion audit still attributes every
move within budget). The correction is still refused by solid stand-off discs
and blocked tiles; pushes with no room (a full stride sideways) fall back to the
recorded quarter-stride steering, and settling, melee, formation and
non-gatherer traffic keep their existing commits. Formats through 19 keep the
recorded steering byte-identically. This is a chosen white-box spacing rule, not
native collision calibration.

## Melee approach spacing (#365, #381; match format 18)

**Lab approximation.** No owned source states how DE spaces melee attackers
sharing a target. `meleeSpacingVersion: 1` gives same-side melee attackers with
the same attack order deterministic ranked standing positions: an angular fan
inside hit tolerance around a unit target, or ordered points along the
reachable side of a building footprint. An already-attacking unit holds its
strike (and is still an anchored disc for incoming same-side walkers);
an approaching attacker that overlaps it sidesteps through free ground rather
than starting a frozen overlapping pose. Under `controlFeelVersion: 1`
(format 19+), both the evasive sidestep and any arrival-tick settling nudge
cap their correction from the proposed locomotion endpoint (as well as net tick
displacement from tick start) to one walking step so separation cannot reverse
a forward stride into a `2x`-step bounce (#371, #381); formats through 18 keep
their recorded trajectories. Building attackers no longer close
from the hit tolerance during reload. The separation budget, target reach,
damage, deterministic order and pathing are unchanged, and no renderer offset
is involved. This is a chosen white-box spacing rule, not native collision
calibration; tight groups larger than the chosen side or ring allow can still
fall back to soft contact. Formats through 17 omit the marker and retain their
earlier approach and stacking exactly.

## Settling without interrupting work (#384, #381; match format 17)

**Lab approximation.** The evidence for contact does not tell us how DE
settles a crowd. `movingSeparationVersion: 2` keeps the format 16 steering
budget. Gatherers and idle units settle separately. An arriving gatherer can
keep walking apart until it stops or collects its first resource. Thereafter
it holds its spot while other arrivals still see its disc. In-field walks
remain real travel. A resting idle unit only starts a new correction of at
least one walking step. If its radius reaches blocked ground on either
axis, it also needs at least half a radius of net push. This limits repeated
restarts in herds crowded against a Town Center without preventing groups
in open ground from spreading. A walk already in progress can take a shorter
final step. This accepts some overlap instead of repeatedly moving a stationary
unit. A real step aside can still be brief, particularly on fresh spawns.

After steering and construction, an in-place deposit or in-reach handoff
uses the work activity, not an invented travel tick. No work or resources
are credited by this pose correction. The separation budget while displaying
work or idle is **zero tiles**, both per tick and accumulated: actual movement
must walk. This is not a view debounce or a change to cold-page snap rules.
In the seed 42 flat-lane test with eight workers per resource over 120 game
seconds, simply pinning all gatherers raised output about 5% over format 15.
Letting empty-handed arrivals settle kept both yields within 2%.
Format 16 records and snapshots retain marker 1 and the earlier behavior.

## Boarding separation (#383; match format 18)

**Lab fix, not a native calibration.** On the tick a unit boards a mobile
carrier, `updateGarrisoner` moves the passenger to the carrier and removes it
from the map. Through format 17 that removed passenger could still enter the
separation pass with its carrier: format 15's pair loop displaced both by
0.325 tiles, and later steering displaced both when the passenger started at
the carrier position. Match format 18 sets `boardingSeparationVersion: 1`:
the movable set and its start snapshots drop units no longer in `state.entities`
before separation. Marker-less saves and formats 1–17 keep their recorded
behavior (`game.ts`, `replay.ts`, `match-view.ts`).

## Walking separation (#373, #371, #365; match format 16)

**Lab approximation, not native collision response.** The static evidence for
separate overlap/path contact and group destinations does not establish how
DE resolves a pile each tick. The #333 measurements below sampled arrival,
not travel. A shared tile path can keep even separately ordered, equal-speed
units exactly coincident until then.

`movingSeparationVersion` selects a sweep over the proposed unit discs. Pairs
of the same owner moving in the same general direction steer; opposing traffic can pass through.
Idle units and gatherers settle together, not against passing traffic. Use the
sum of radii for contact, with a 1e-6 tile ID/golden-angle bias
to split a tie without RNG. Sum corrections before applying them. Limit steering
to a quarter-stride contribution and retain 95–100% of the intended step;
settling, including the last approach step, spends at most one walking step.
These are chosen limits. Separation cannot enter another blocked tile and
does not move a strike. Gathering can continue while stepping apart, with the
walk activity on that tick. This is soft contact: tight spaces, opposing paths
and already engaged units can still overlap. It is not a formation, a guarantee
of melee spacing, or new pathfinding. Formats 1–15 and marker-less saves keep
the original stationary pair loop, including its landing jumps.

## Deterministic formation slots (#333)

**Chosen geometry under `controlFeelVersion` (format 19+), not recovered native AoE2:DE formation rules:** Multi-unit ground move orders (including Shift-queued ground waypoints) partition matched movers by terrain restriction (`restrictionOf`) and assign deterministic line/column slots (`src/sim/formation.ts`) centred on the clicked destination:
- **Layout & sizing:** `columns = ceil(sqrt(N * 1.5))` across the front (perpendicular to the group-centroid → destination march vector) by `rows = ceil(N / columns)` deep. Row depths use each rank's maximum DAT `radius`; lateral column offsets accumulate adjacent `r_a + r_b + 0.12` tiles (`FORMATION_GAP = 0.12`) and centre each rank, keeping mixed-radii groups overlap-free.
- **Stable assignment:** Units project onto the forward march and lateral right-hand axes (front ranks and left-to-right flanks preserved on reverse/wheeling orders) with ascending `entity.id` tie-breaking so stacked starts are invariant to `entityIds` permutation and consume no RNG.
- **Blocked terrain & march lanes:** Blocked slots fold toward the clicked anchor or clamp within the nearest reachable free tile; `moveAlong` preserves each walker's sub-tile slot offset along A* waypoints (clamped clear of adjacent blocked tiles) so parallel columns do not collapse onto a shared `+.5` tile centreline mid-march. Selectable formation modes (box/line/staggered/flank), slowest-member speed limiting, and garrison-formation restoration remain unimplemented.
- **Historical recordings:** Formats 1–18 and marker-less snapshots omit `controlFeelVersion`, retaining identical shared-point orders and `separateUnits` / `steerUnits` replay hashes.

## Herdable claim owner ruling (#308/#330, 2026-10-13)

**Owner ruling, inferred rather than natively measured:** The first claimant
within range takes an unclaimed herdable. On an exact same-tick tie, the lower
player slot wins. New **Gaia** claims are evaluated each simulation tick, not the old
five-tick animal-AI cadence, so arrivals on adjacent ticks are not collapsed into
a tie. Once owned, herdables use exactly the pre-change stealing policy:
five-tick evaluation, original `herdRange`, and contested rejection. No permanent
ownership lock or expanded defense/stealing range is introduced; the earlier
claimant retains ownership while defended within that original range. **Stealing
has not been calibrated natively and remains a follow-up**, outside the Gaia-only
owner ruling and #329 measurement. The owner-stated Celts exception—protection within a Celt
unit's LOS and Celt priority on simultaneous approach—is **not implemented**
(deferred civ, #304). Ordinary claimant eligibility is unchanged; this is not a
calibration of the unpacked-trebuchet eligibility gap noted in #308.

**Capture distance, inferred from native measurement #329:** a P1 villager captures
at centre distance 3.25 but not 3.5 on build 185872. The Gaia-only formula is
centre distance ≤ herdable.lineOfSight + herdable.radius (for sheep: 3 + 0.3 = 3.3).
Pinned `depot_813781/resources/_common/dat/empires2_x2_p1.dat`, Gaia
`civs[0].units[594]`: `line_of_sight=3`, `collision_size_x≈0.300000012`
(importer rounds to 0.3). `import_content.py` publishes `lineOfSight`/`collision`;
`rulesFromManifest` consumes LOS and `collision[0]` for radius. The fallback has
the same LOS/radius. **The formula, not the fields, is inferred**: this bracket
does not establish the exact engine threshold or generalized livestock geometry.
Native evidence starts at 1 s and does not prove first-second sub-tile stationarity.
No new native measurement or full import was run for this change.

Match format 11 gates the rule with `herdClaimVersion`. Pre-v11 recordings and
marker-less snapshots retain five-tick claim timing, contested rejection, and
their original `herdRange` (2.5 fallback / sheep LOS3 imported), without adding
radius. The marker is read only during play, so replay initialization removes it
after `createGame` without changing generation. Huntable AI retains its existing
five-tick cadence in both modes.

## Current-match Objectives dialog (#138, slice B)

| Owned sources | Adaptation / limits |
| --- | --- |
| Pinned `depot_813782/widgetui/{objectivespanel,dialogobjectives}.json`, `materials.json`, `stringreference.json`; `depot_813781/resources/en/strings/key-value/key-value-strings-utf8.txt`: 10910 title, 9249 close, 9823 Conquest, 11436 Build a Wonder, 11301 year timer. The UI importer carries both layouts, referenced original textures and those strings. Dialog geometry uses the 1358×1512 viewport, BackgroundObjectives title/body boxes, font sizes/colours and ButtonCancel (Escape/27) with its original red button states. | **Inferred:** a read-only current-match subset of the widget dialog, not campaign objectives, completion checkboxes, hints/scouts/decisions tabs or the alternate active WPFG `dialog/dialogobjectives.xaml` (also inspected). Compose the owned build label with the configured 200-year timer even before completion; append each side's earliest valid public countdown with the existing score-panel player name. Conquest is always listed as requested, not a claim to enumerate every other mode's win rule. Countdown selection and ceiling/clamp formatting are shared with the Wonder HUD (5 seconds/year, see [Wonder evidence](wonder-victory.md)); no new simulation rules. Browser font rasterisation, responsive scaling, paragraph spacing, backdrop, common button cue and focus restoration are view adapters, not measured native parity. Missing/old owned UI disables the menu entry with a reason; fallback keeps it visible. Acceptance uses original source UI/PNG files served read-only on private port 5233 over the open simulation, not a regenerated full owned publication. Native visual parity and full-publication integration remain coordinator checks. |

## Caravanserai native evidence, not a shipped adapter (#269)

At base `b43eae1`, Persians are absent from the import profile allow-list and
Caravanserai is absent from the simulation entity kinds. The issue's earlier
description of a centre-square/strongest-aura integration is not delivered in
this tree. No substitute adapter was introduced by this calibration.

**Observed visually on installed DE185872, not pinned48987:** a damaged Persian
Trade Cart healed1HP/game-second with either of two Caravanserais independently
and with both together; removing both stopped healing. Movement captures support
a speed increase near one source and loss farther away, without establishing
the exact multiplier or square/circle, centre/edge and boundary semantics.
The same short market route displayed bank0→3→7 with and without a source;
fractional payout and individual arrivals were not resolved. Native trade
formula parity is not claimed; existing travel-time income remains approximate.

Pinned/installed DAT hashes differ, while inspected Persian units1754/128/204
and opening tech223/259 effect records agree. Equal records do not prove equal
engine behavior. Full provenance, accepted/rejected captures, reproduction and
unmet checks: [Caravanserai calibration](caravanserai-calibration.md). Speed
stacking and opening/Regicide lifecycle remain unmeasured; #186/#269 stay open.

## Public score (#139)

**Owned:** `depot_813781/Docs/en/AoK Manual.pdf`, printed p18 / PDF21,
values stockpiles at 0.1/resource, completed construction/units/research at
0.2/resource, transfers **that same 0.2 value** on kills/conversions (not 0.4),
and awards 10 points per 1% explored. `depot_813782/widgetui/commandpanel.json`
`ScoreStatsAnchor` names Military/Economy/Technology/Society (English labels
9886–9889). English help 42300–42304 places exploration under Technology,
Castles/Wonders under Society, other surviving assets/stockpiles under Economy,
and destroyed/converted enemy value under Military.

**Inferred from the AoK manual, not DE-calibrated:** `sim/score.ts` uses those
four columns with current actual paid prices captured at enqueue/foundation,
not the manual's obsolete House price. Surviving completed assets carry their
value; death, Delete, farm depletion and self-destruction remove it. Enemy kills
bank it for the killer, including buildings, splash and sunk cargo; Gaia and
friendly kills give no military award. Held conversions move into Military,
not also Economy: recapture or death removes that held value, preserving the
manual's single transfer. Foundations/unfinished queues have no asset value;
cancels only restore stockpile, and completion credits once. Starting assets
use their initial DAT prices; automatic free unit grants carry zero paid cost.
Garrisoned assets are counted recursively. Research is accumulated in raw paid
resources, scaled only when read. Missing legacy history counters mean zero;
missing legacy asset receipts use entity-local current prices, not reconstructed
historic discounts. Past research/kill history cannot be recovered from old saves.

The sources are not a modern engine calibration: DE help 42301 includes paid
tribute whereas the manual explicitly removes it from the sender. This change
follows the manual (tribute affects stockpiles only). Literal DE help could also
imply cumulative conversions/Society construction rather than the manual's
transferable held assets. A later native DE post-game score-table comparison
must settle those differences, starting/free assets, upgrades, foundations,
Heresy, demolition and rounding. Fractions are retained internally and the
displayed total is floored once, an inferred integer display policy.

HUD and observation share totals for **both** players regardless of fog; category
details/private receipts are not exposed to opponents. Observation v10 adds
`scores` to v9; shared admission v6 introduced rejection of score-unaware
simulators whose hashes would differ (retained by v7's additional #305 admission
boundary). Match format v4 enables score accounting; v1–v3 replay
strips initial receipts and omits `scoreVersion`, preserving pre-score hashes.
Checkpoint/snapshot envelopes are unchanged and accept old JSON without
injecting counters. Old snapshots likewise retain pre-score accounting: their
display derives living assets/stockpiles/exploration, but cannot accumulate
research/kill history without starting a new score-enabled match.
The open fallback now retains the existing score-panel layout instead of hiding
the entire panel; unavailable owned textures/icons remain empty as before.

## Building prerequisites and Dark Age farm availability (#405; match format 19)

**DAT-backed building chains:**
`empires2_x2_p1.dat` `(make avail)` automatic technologies gate secondary
construction behind completed (`initiate_tech`) primary buildings: Archery Range
(`tech 147`) and Stable (`tech 25`) require Barracks (`tech 122`, via `667`);
Market (`tech 148`) and Farm (`tech 216`) require Mill (`tech 110`) or Inca
Settlement (`tech 1357`, via `666`); Siege Workshop (`tech 149`) requires
Blacksmith (`tech 106`, via `668`). Both `tools/import_content.py`
(`requiresBuildings`) and `DEFAULT_BUILDING_PREREQUISITES` (`src/sim/data.ts`,
keeping frozen `FALLBACK_RULES` and pre-reimport manifest `rulesHash` digests
byte-identical) enforce these chains in `applyCommand`, the villager build menu,
and the Tech Tree dialog. As in DE's `initiate_tech` triggers, completing a
prerequisite building unlocks its dependent tier permanently for that player
(active `triggeredByBuildings` automatic bonus nodes remain researched if the
building is later razed; Khmer `automatic-638` bypasses building gates when
enabled).

**Raze permanence depends on owned DAT trigger nodes.** The permanent unlock
is carried by `civilizationBonuses.nodes[*].triggeredByBuildings` automatic
records (Barracks `automatic-122`, Mill `automatic-110`, Settlement
`automatic-1357`, Blacksmith `automatic-106`), which the owned import
supplies. The open fallback rules carry no such nodes: there a razed
prerequisite building re-locks its dependent tier until a replacement
completes, because `unmetBuildingPrerequisites` falls back to counting living
completed buildings. The fallback difference is recorded here rather than
papered over.

**Legacy compatibility:** `buildingPrereqVersion: 1` marks new format-19
matches. Replays and saved states through format 18 omit the marker and retain
their recorded prerequisite-free construction and checksums (including frozen
`pre-farm-motion-v13.json` Dark Age farms); only new format-19 matches reject
missing prerequisites.

## Research queues (#293)

Owned `depot_813782/widgetui/commandpanel.json` supplies the `QueueButtons`
anchor; English localization 42100/42108 describes active/waiting research
cancellation, 300178 describes the unit/technology queue, and 72608 explicitly
describes DE mixed queuing. Research uses existing DAT costs, times, prerequisites
and technology icons. **Inferred integration:** separate research FIFO paid on
enqueue, exact paid-cost refund on cancellation, player-wide duplicate exclusion,
and a single refund if a queued technology completes elsewhere before starting.
Default cancellation removes the last entry, matching our training command;
portrait clicks explicitly name the displayed index (active is zero).
Death/capture discard research without refunds, matching the existing capture policy.
The pre-existing concurrent training/research lanes remain: **DE's single mixed
queue is not modelled**. Waiting research is drawn before the training row using
the existing portrait geometry; no new native timing/layout calibration is claimed.
Protocol v9 exposes a detached, own-player-only research queue. Match format v3
enables these rules; v1/v2 replay states omit `researchQueueVersion` and retain
busy-building rejection, legacy duplicate admission and corpse research fields.
Legacy snapshots likewise retain their old research behavior.
Shared client admission is v5: v4 simulators cannot join. Checkpoint compatibility
is separate; the host still loads v4 checkpoints without adding a research marker,
preserving their state and paid research. Subsequent saves use a v5 envelope.

Every value, rule or picture in imported mode that is **not** read from the
owned files, with where it came from and where it lives. `AGENTS.md`'s
"downloaded-content first" rule requires each to be recorded here the day it
ships; a reader who wants "what is hand-authored" reads this file and nothing
else. The open fallback (`src/sim/data.ts` `FALLBACK_RULES`, the fallback
palettes in `src/view`) is hand-authored by definition and is not listed.

Source classes: **owned** — read from a file (listed only where the reading
is the approximation); **engine** — behaviour the closed runtime has and the
files do not state; **inferred** — from memory of the game or its community
references, unverified against a file; **human** — a number the human read
off the reference; **measured** — fitted to a reference screenshot;
**chosen** — the agent's own number.

## Turks profile and shared foot-gunner garrison adapter (#188)

- **Owned:** pinned DAT civ 10, tree effect 263, team effect 410, `TURKS.json`,
  English help 120159 and civilization metadata define this profile. Janissaries
  46/557 use the existing single-projectile model (projectile 380, accuracy
  50/65%, dispersion .75), not a new approximated gunpowder attack. Mining tech
  300 addresses gold workers 579/581 only; skins share one simulation worker.
  Team attribute 101 multiplies **train time** by .8; it does not reduce unit
  costs. Sipahi 491 adds 20 HP and Artillery 10 adds 2 range/sight/search radius
  to source-addressed targets. No new civilization-specific runtime branch.
- **Inferred engine adapter:** class 44 (`cHandCannoneerClass` in Constants.xs)
  now joins foot archers/infantry in garrison mask bit 2. DAT Janissaries and
  Hand Cannoneers share class 44 and creatable type 4 (ordinary Archer is
  class 0/type 3); original unit help calls Janissaries Foot Gunners. Mapping
  that class to bit 2 is inferred, not a claim that these fields encode it.
  The existing hand-maintained garrison table
  omitted this class entirely. Public castle admission/elite-upgrade coverage
  now exercises it. Current-build 185872 editor tests observed HC + Janissary
  admission to TC, Guard Tower, Castle and Battering Ram for Turks and Teutons
  (#302, [capture table](turks-calibration.md)); this is not pinned-build evidence.
  Rams used a separate class-4/6 gate despite the building mask adapter;
  class 44 now also passes that gate. Other ram variants inherit the correction
  without individual native measurements. No mask, capacity or crew bonus changed;
  native Siege Tower/arrow-contribution calibration remains open.
- **Inherited inferences, not new native measurements:** zero-time research
  follows required-count gates, without requiring its paid research building
  (#254). Empty effects 95/285 are not substitute upgrade implementations:
  tree 263 sets Chemistry/Light Cavalry/Hussar prices and times to zero.
  HP remains fractional (Janissary 35 × 1.25 = 43.75). Current-build panels show
  Janissary 44/44 versus control 35/35; Damage Object 43 leaves 1/44, which
  cannot distinguish stored fractional HP from display rounding. Invalid decimal
  trigger quantities reset to -1; that failed probe is not threshold evidence.
  Cannon Galleon/Elite show 150/188 versus Byzantine 120/150, also panel readings.
  Native stored-HP rounding still needs calibration as in #260/#267.
  **Measured payment correction (#302):** current-build Turks Elite Cannon Galleon
  tooltip is 262W/250G, 5000W becomes 4738W, and exactly 262W suffices (zero left).
  Spanish tooltip is 525W/500G. `researchCostFor` now truncates transformed
  definition costs before the existing player-wide multiplier/rounding, rather
  than charging 263 for source 525 × .5. General truncation for other fractional
  definitions/modifier order remains inferred; Chinese player-factor rounding is
  not claimed calibrated by this experiment. Exact budget/debit/refund tests cover
  the correction. Bombard Tower 400F/200W and Elite Janissary 850F/750G payments
  also match their tooltips; Artillery tooltip remains the full 600F/650G.
  The 1v1 locked-enemy model applies the team bonus to its owner only; there is
  no allied-seat propagation claim. Conversion snapshots remain the #178 policy.
- **Scope retained:** foreign/scenario targets (e.g. Sipahi 1738/1740, Artillery
  1709) remain explicit `unmodelled` diagnostics, not extra trainable units.
  Tree type-8 commands `(a=235/236, b=12, c=-1, d=1)` address **technologies**
  Make Camels Available/Heavy Camel, not tower unit IDs: XS names the operation
  `cModifyTech` and attribute 12 `cTechStackingEnabled`. Repeat/stack activation
  is not implemented; the existing one-time camel availability/upgrade pipeline
  remains in use. Current-build Castle-start → paid Imperial age → paid Heavy
  Camel gives Turks 120→120→140 HP versus Byzantines 100→100→120; neither Stable
  offers another Camel upgrade after Heavy. Bloodlines accounts for the +20;
  Imperial Camel tech 521 is restricted to Hindustanis, not Turks. This does not
  measure trigger-forced repeated activation.
  Effects 224/225 enable/upgrade camels, not a Turkish camel HP bonus; source
  details and the installed/pinned prerequisite difference are in the #302
  capture table. These commands stay diagnostic. General
  Chemistry projectile-art replacements and shared specialist limitations are
  not solved by making Chemistry free. Full native calibration, imported
  browser acceptance and rollout remain coordinator work.
- **Owned audio gap / explicit silence:** an independent audit of all 534 Turks
  cues against Base.pck and Base.1.pck found exactly three absent event objects:
  Trade Cart selection 3167914911, training 955679769 and graphic 2892846699.
  Only these exact Turks aliases publish as unavailable under #271; all other
  graphs resolve with the original Turks switch. No borrowed voice, ignored
  malformed graph or asset is introduced. Extend #271 to include these aliases.

## Saracen healing aura and source discrepancy (#187/#285)

- **Owned (build48987):** DAT civ 9/tree 261/team 409, current tree research28/454/368,
  `xs/Effects.xs` EffectFunction7 and `xs/Constants.xs` define the Bimaristan
  task's work values 75/1, range 5, target classes, owner 4/combat-level 2,
  search-wait 109/gather-type 21 and help string 13404. The importer expands only
  this reviewed function into unit research effects; unknown script functions
  remain unsupported. Mameluke282/556 stats/art and bonuses are imported normally.
- **Build185872 importer exclusion (#324):** Saracen Bimaristan technology28
  (effect28) is **omitted**, logged and recorded in `skippedTechnologies`.
  Its XS EffectFunction7 uses `xsModifyObjectTasks` with a complement class
  mask, which the current healingAura contract cannot represent faithfully.
  This owner-approved deferred-civilisation exclusion requires exactly the
  reviewed DAT invocation and XS program/constant values; drift fails loudly.
  It does not reuse build48987's explicit target list. The build48987 import
  and its runtime description below remain unchanged.
- **Inferred runtime:** interpret 75 as HP/minute (1.25HP/s), use inclusive
  centre-distance range 5, strongest-only overlapping auras, exclude the emitter
  itself and garrisoned sources/recipients, and continue during movement, healing,
  conversion and relic carrying. Apply fractional HP each fixed tick after unit
  actions. Captured monks retain the researched aura with their conversion rules;
  its beneficiaries follow their current owner. The two-seat locked-enemy model
  means owner 4 ally targeting currently reduces to same-owner recipients.
  Current-build185872 native editor observations support no self-healing and a
  working relic-carrier aura: isolated monks stayed 25/45, then both recovered
  when brought together. Timed Knight controls with0/1/2 relic-carrier emitters
  support 75HP/minute and non-additive overlap: both healing runs recovered20HP
  in about 16 game seconds; zero emitters left the wound intact. October6
  current-build Guard Tower controls show an exterior Crossbowman staying15/35
  while an ordinary or relic-carrying Monk is garrisoned, then reaching35/35
  after unloading. The relic carrier excludes direct-healing confounding.
  Research activated while the source was inside; already-active aura entry,
  garrisoned recipients, exact boundaries, scheduling and captured-aura rules
  remain unmeasured. The conversion attempt was rejected for unverified
  selection/ownership and disappearance of the intended monk, not interpreted
  as aura loss. Pinned-runtime acceptance is still open. See
  [Bimaristan calibration](bimaristan-calibration.md) and #285.
- **Source mismatch:** team 409 adds class 21 attack+3 to DAT class 0, whereas owned
  English120158 says+2 versus buildings. Preserve DAT arithmetic and original
  localization rather than silently editing either. Current-build185872 attack
  tooltips (observed visually) show Standard Buildings3 for both Saracen Archer
  and Skirmisher, absent in Teuton controls: this supports DAT+3, not text+2.
  Both installed and pinned DATs have the same effect409 and base attacks;
  both descriptions say+2. Allied recipients and actual native building damage
  were not measured. Installed Bimaristan XS uses a class-removal target mask
  instead of the pinned explicit class list; do not infer full target equivalence.
- Feedback currently uses recipient health and original research text. The
  original aura overlay/tooltip marker remains part of particle-feedback #49.
  Existing market curve, conversion inheritance and projectile timing inferences
  still apply. Retired Zealotry/Madrasah impossible-prerequisite research is not
  offered; this is the pinned modern profile, not a remembered historical tree.
- **Owned source gap / explicit silence:** both supplied audio packs contain no
  HIRC objects for Saracen Trade Cart events3167914911,955679769,2892846699.
  The fresh all-cue audit found exactly these three unresolved events. Publish
  only their exact Saracens alias/ID/switch tuples as unavailable (#271), without
  substituted voices. Existing/broken events and missing streams still fail;
  recovered events automatically take the normal decode path. These are the same
  three underlying regional-cart events as the owner-reviewed Persian exceptions,
  with separately audited profile aliases; duplicate#286 was folded into#271.

## Opt-in Wonder countdown (#110)

- **Owned:** Wonder task 120, existing building DAT stats, announcement/timer
  strings 3019–3024/3058/11300/11301/300180/300182 and `wonderpanel.json` geometry/
  original player banners. String9786 gives300years/25 minutes.
- **Measured on installed185872, not pinned engine:** paid completion announces
  200 years;353 game seconds elapse for71displayed years; eventual victory occurs
  with the opponent's TC standing. The trial and rejected house-only/preplaced
  fixtures are distinguished in [wonder-victory.md](wonder-victory.md).
- **Chosen scope:** fixed opt-in200 years, five simulation seconds/year, off when
  omitted. This is not a recovered automatic map-size default table or full
  Standard victory. It applies wherever explicitly selected, including surveys.
- **Inferred integration:** only actual completion arms a deadline; each building
  retains its own deadline, with one earliest banner per side. Destruction or
  ownership change cancels it; a rebuild starts fresh. Combat/death and ordinary
  conquest/royal loss resolve before expiry; opposing simultaneous expiries draw.
  Display rounds remaining years up. Native boundary/tie/multiple-Wonder/Atheism
  behaviour is not claimed. A banner's public focus position does not reveal fog.
- **View adapters:** adjacent flags pack one source flag-width apart; original
  default player colours and browser text rendering are used. Import every player
  banner because the widget's blue material is an engine-swapped placeholder.
  Visible controls beat the menu PNG's transparent hit rectangle without raising
  the cloth above its art. Palette/compositor/SDF parity remains unverified.
- Optional state/config/record fields preserve omitted legacy checksums. Shared
  protocol 4 rejects older simulators; installed services were still on protocol 2
  when this landed (the current installed release's protocol is recorded in
  [shared play](shared-play.md#installed-arrangement)).
  `sim/wonder.ts`, `view/wonder.ts`, `tools/wonder_smoke.mts`.

## Configurable population ceiling (#253)

- **Owned:** `screensingleplayercreate.json` PopulationDropDown names label 13516
  ("Population:") and help93516 (maximum units each player can create). The
  importer publishes both. Existing XS resource 32/Gothic effect 418 remains the
  independent Imperial+10 modifier, not housing.
- **Measured on installed DE,2026-10-03:** native selector offers 25,50,75,100,
  125,150,175,200,225,250,300,400,500. Full-resolution dropdown/min/max captures
  are indexed privately under `native253-population-*`. The installed executable
  is101.103.54800.0 (#185872), newer than the pinned DAT; these are not claimed
  as recovered pinned-engine constants. Its saved choice was 250, which does
  **not** establish a factory default. **Observed on current build185872:**
  the skirmish lobby Reset sets 200 (#280, [speed calibration](speed-calibration.md)).
  The rules-bundle default 200 matches that reset-lobby path, not a claimed
  universal clean-install or pinned-build default.
- **Implementation policy:** optional authoritative `state.populationLimit`
  overrides every side's base ceiling; per-player resource 32 is added afterwards.
  Housing remains a separate bound. The menu uses these measured choices in the
  existing compact setup form, not the native lobby's full layout. No mid-match
  cap command is provided; Start Game applies the choice to a new match.
- **Compatibility:** absent fields retain rules-bundle defaults, including old
  uncapped rules, without inserting a new checksum field. Explicit limits travel
  in v2 configs/records and JSON snapshots; v1 cannot carry one. Shared protocol 3
  rejects older simulators and incompatible checkpoints rather than silently
  ignoring the ceiling (subsequently protocol 4 for Wonder victory). Installed
  services were release-pinned on protocol 2 when this landed; this change did
  not deploy or migrate their live state.
- **Observed visually on reference build 185872, 2026-10-06:**
  with the same 225 housing and limit 200, Goths Imperial shows 1/210,
  Goths Castle 1/200, and Teutons Imperial 1/200. Goths Imperial with no houses
  shows 1/0; Teutons at limit 300 confirms 1/225. These separate editor Test starts
  support a ceiling bonus, not free housing; they do not measure an in-match
  research transition. [Method, crops and failed setups](population-calibration.md).
  Pinned-runtime parity remains unverified (#279). `src/sim/population.ts`,
  `rules.ts`, `match-setup.ts`, `tools/map_menu_smoke.mts`.

## Agent public ceilings/deadlines (#281)

- **Source/public policy:** the population section above (setup help93516,
  resource 32 and Gothic effect 418) supports the observer's own effective
  ceiling, not an opponent-bonus disclosure. Wonder help300180/300182 explicitly
  announces own/opponent completion, countdown and focus position; see
  [source evidence](wonder-victory.md#independent-source-and-native-measurement).
  Observation v11 forwards the existing authoritative timer channel without
  revealing ordinary entities, terrain or memory. Omitted ceiling means legacy
  unbounded rules; omitted timers means no active announcements.
- **Inferred example-AI adapter:** Promisory `buildings.per` distinguishes
  housing-headroom from population-headroom; `threats.per` responds to enemy
  Wonders and victory-time. Our bounded policy stops new houses at the effective
  ceiling and prioritizes the earliest announced enemy deadline (id tie-break),
  bypassing ordinary army/siege staging thresholds. Idle/moving troops approach
  public coordinates; only visible Wonders receive targeted attacks. Existing
  attacks continue, because reissuing them aborts windup. This is not a port of
  native strategic numbers, timing thresholds or victory-race tactics.
- **Compatibility:** no new simulation fields/rules; recorded command replay
  and shared command followers keep their hash formats/versions. Fresh AI runs
  may issue different commands. Tests cover fog safety, exact countdown deltas,
  own bonus/default/uncapped ceilings, paid damage and shared JSON following;
  `tools/agent_public_smoke.mts` compares the real browser and Node observers.

## Persian Trade Cart unavailable audio (#271)

- **Owned absence:** DAT8 unit 128 and death graphic 4862 reference Wwise events
  3167914911,955679769 and2892846699, absent from the inspected pinned common and
  English bank object tables. Legacy sound 305's ordinary cart filenames do not
  establish a native fallback. Detailed source evidence is in
  [audio-reference.md](audio-reference.md#reviewed-persian-trade-cart-source-gaps-271).
- **Human-approved application policy, 2026-10-02:** these exact Persian
  selection/training/death aliases may remain silent and explicitly listed as
  `unavailable` rather than blocking the civilisation import. No foreign/default
  voice or synthetic audio is substituted. Other cart sounds import normally.
  This is a source-gap exception, not native-DE audio parity or recovered media.
- **Strict boundary:** only the three reviewed alias/ID/switch tuples qualify,
  and only while the event has no object in any loaded bank. Existing broken
  events and all other missing cues still fail. If original playable definitions
  become available, normal decoding wins automatically. Code: `import_audio.py`.

## Catapult automatic friendly-blast avoidance (#278; calibration #131)

**Trebuchet compatibility (#131):** recordingv8 and new-state
`trebuchetTargetingVersion:1` select the native-calibrated packed-idle exclusion.
Recordingsv1–v7 clear only this policy marker during replay initialization;
marker-less JSON snapshots retain suppression-aware idle deployment, including
manual Pack hold and Stop releasing that hold. Snapshot restore does not upgrade
policy; new matches/shared restarts do. This follows the separate packingv6 and
Siphonsv7 boundaries without changing their rules. Browser and headless loaders
share `sim/replay.ts` initialization for all these boundaries; saved-state restore
never runs it. Frozen pre-change v7 evidence
comes from untouched1c316d8; see `src/headless/fixtures/README.md` and
[calibration receipt](siege-targeting-calibration.md).

- **Owned intent:** bundled TC Manual printed 3/5 (physical 5/7) says Mangonels,
  Onagers and Siege Onagers avoid automatic attacks that may harm friendly units.
  These are legacy manual statements, not a measurement of current DE targeting.
  Pinned DAT280/550/588 gives blast radii 1/1.25/1.5, levels 2/1/1, friendly-fire
  damage 1 and accuracy 100. Existing resolved rules supply the actual radius,
  projectile speed, research effects and blast-defense eligibility.
- **Observed visually, current185872, not pinned48987:** idle Mangonel and
  Onager held fire while two adjacent opposing rams fought, then killed the
  enemy ram after the friendly ram was deleted. This supports the qualitative
  avoidance policy, not its exact geometry/prediction/retarget clock. See
  [captures and controls](siege-targeting-calibration.md).
- **Inferred prediction:** test current same-owner bodies using the existing
  circular splash geometry, around the target's current centre and nominal led
  aim when the existing Ballistics policy leads it. Do not simulate future
  friendly movement, interception or scatter; an already airborne shot may still
  hit a friend who subsequently enters. Same-owner eligible buildings are guarded
  too because the current splash consumer damages them. Generic DAT friendly-fire
  scaling remains separate#54 work.
- **Chosen control/state adapter:** unsafe automatic targets are skipped; a held
  automatic order rechecks every simulation step, cancels pending windup/volley,
  keeps its cooldown running and seeks a safe alternative at the existing 10-tick
  acquisition cadence. An optional saved attack-order marker preserves that
  intent through JSON. Explicit attack/attack-ground and unmarked legacy orders
  retain their existing friendly-fire behavior. Other unit families are unchanged.
- The open fallback's Mangonel/Onager now also carry their owned Combat Ability26
  flags, restoring deliberate ground attack rather than weakening the new
  fallback acceptance. Native pursuit, prediction, override and retarget timing
  remain#131; no exact modern-DE parity is claimed.

## Household startup discovery (#276)

- **Application policy, not a DE networking model:** HTTP/network/JSON/config
  failures keep startup pending and preserve the saved match; retry uses the
  existing1500ms WebSocket reconnect cadence. Static404/successful HTML fallback,
  explicit disabled configuration and `?solo=1` establish standalone mode.
- **Chosen diagnostic:** the existing startup banner displays an unavailable/
  reconnecting notice with the HTTP/parse failure, and protocol mismatch requests
  a reload. The owned English table's `IDS_MPS_RECONNECTING` concerns an already
  lost Multiplayer Services connection, not this application's initial HTTP
  gateway discovery. No native DE recovery timing or message parity is claimed.

## Islands fish (#95; remaining seasons/content #274)

- **Owned:** `GeneratingObjects.inc` GNR_STANDARDFISH requests global Gaia shore
  fish (9999, temporary spacing 6), then scaled FISH_A/FISH_B (6/170, spacing 4/8,
  `max_distance_to_other_zones 4`). The owned TC RMS Guide defines this as
  keeping objects **away from** other zones/shore, not requiring proximity.
  These blocks have no player-distance band, terrain override or forest/cliff
  exclusion. DAT row19 permits both generated sea terrains1/23, not just23.
  DAT69/455/456/458 provide shore/dorado/salmon/snapper
  food, classes, placement restrictions, original underwater/leap graphics and
  localization. `tools/fish_reference.py` checks the numeric map reference.
- **Inferred adapter:** global shuffled tile candidates use the existing isolated
  fish RNG, area/10000 scaling with nearest-integer counts, square spacing and the
  existing full-square near-non-water mask as a proxy for native zone clearance.
  New Islands `mapgenVersion:2` accepts the mask's complement (clear of land
  within4); exact native zone boundaries/eight-point versus full-square sampling
  remain uncalibrated. Recordv9 selects it; records1–8 and marker-less saved
  Islands retain the old inverted near-land predicate and exact old digests.
  Shared admission9 excludes old peers; checkpoint format5 is unchanged.
  Moving deep-fish footprints can change the later relic candidate sequence in
  new maps, while shore fish/earlier terrain and resources remain unchanged.
  Removing
  compulsory fish mirroring permits the two unpaired resource-islet coasts; it
  does not reproduce native placement order, random draws or distance semantics.
- **Season boundary:** PH_SPRING/PH_MEDISOUTH supply salmon/snapper and PH_DESERT
  dorado/snapper. The borrowed Nearctic-temperate dressing uses the spring pair as
  an explicit inference. Native weighted Islands seasons and additional object
  passes remain#274; grown water-mask clumps remain#95/#130 calibration scope.
- **Native counterexample (current185872, not pinned48987):** the partial
  [five-map survey](islands-calibration.md) selected Snapper/Dorado approximately
  28.8/18.7 tiles from land. This contradicted the old four-box-tile near-land
  restriction. The owned-guide-backed direction correction moves the50-seed
  generated deep-fish Euclidean range from1–5.66 to5–31.89 tiles; this is not
  native distribution parity. Full native counts, island allocation, exact
  spacing and narrow-pocket/depth-mask measurements remain blocked.

## Ordinary second attack graphics (#270; native cadence #272)

- **Owned:** `type_50.attack_graphic_2` supplies second attack artwork for Camel
  Riders, Long/Two-Handed Swordsmen, Huskarls, Teutonic Knights and naval composites.
  Both graphics' frame clocks, original sound events and file-bearing deltas are
  retained. Camel pairs have frameDelay20 and.025s frames; the selected other
  pairs have zero frame delay. No decoder/packing function changes are required.
- **Documented interpretation:** UGC attribute131 describes alternating the two
  graphics. **Inferred scheduling:** start with the primary, alternate on each
  started ordinary windup, retain the last choice across retasking/Stop and saves.
  Each chosen source clock drives its windup and cooldown. A charged special
  weapon keeps its own graphic/clock and resets the next ordinary choice to the
  primary. If an upgrade removes the second slot, stale state uses the primary.
- **Native limits:** first-choice, cancellation/reset and continuous naval recoil
  cadence remain#272. Naval parent placeholders can have zero duration while their
  second composite is timed; drawing both owned compositions does not establish
  the closed engine's exact animation scheduler. The cosmetic source choice is
  authoritative saved state, never a view-side random draw.

## Shared atlas frame metadata (#268)

- **Chosen wire representation:** asset manifest schema4 stores repeated entity/
  annex frame arrays in `atlasFrames`, keyed by SHA256 of canonical frame JSON.
  Each atlas keeps its own image/pages/size/scale/count and refers to `framesRef`.
  Browser hydration restores shared arrays before any renderer consumes them;
  legacy inline manifests remain accepted. Missing references fail rather than
  supplying guessed geometry. This is transport/memory encoding, not a gameplay
  approximation: no frame, hotspot, page index, source pixel or rule is removed.
- **Measured trigger:** adding the seventh profile produced551,770,741 bytes of
  minified JSON, exceeding V8's0x1fffffe8 string limit before tests or rendering
  could load it. The six-profile pinned release was 452,630,984 bytes. Shared PNG
  URLs alone did not deduplicate the repeated frame arrays.

## Byzantine healing, trample and bonuses (#185; calibration #267)

- **Owned:** DAT7/tree 256/team 400; Cataphracts40/553 and Camel Riders329/330,
  independent tech gates, MEDI buildings/HUD/flags, icons and Byzantine voices.
  Tree research-cost operation 2 multiplies Imperial food/gold by.67; operations 0/1
  remain set/add. Free Town Watch/Patrol and staged building-HP factors are imported.
- **Owned:** healing task 105 has work_value_1=2 and Monk work_rate=1.25; team 400
  sets resource 89 (`healRateModifer`, source spelling) to2, and help120156 says
  +100% healing. **Inferred integration:** task amount times work rate gives 2.5HP/s;
  resource 0 means the ordinary rate and a positive resource multiplies it. This
  corrects the old task-amount omission for all imported monks. Fractional progress
  uses the existing integer-HP accumulator. Captured monks freeze this resolved
  unit-local rate under the shared conversion policy. **Native current-build
  calibration (#267):** visually observed on185872, not pinned48987, one/two/three
  Byzantine monks support approximately5/7.5/10HP/s; Teuton one/two support
  2.5/3.75. The runtime now gives the first actual healer per patient/tick full
  rate and later healers half. Equal-rate aggregate stacking is measured;
  traversal-order priority for mixed-rate/captured monks and extension beyond
  three are inferred integration policies. Subsecond cadence/sentinel semantics
  remain open. See [measurements, failures and limits](byzantines-calibration.md).
- **Owned + documented interpretation:** Cataphract blast_damage=-5 and Logistica
  radius+.5/+6 infantry attack; UGC attribute115 describes negative area damage as
  fixed HP. **Inferred geometry:** use the existing target-centred radius plus
  bystander hitbox, exclude owner/direct target, respect blast defense classes and
  deal exactly 5 collateral HP without armour/elevation scaling. Installed185872
  effect493 lacks pinned493's +6 infantry commands; installed40/553 instead have
  base infantry attack13/18 versus pinned9/12. Paid current-build Logistica and
  a direct24HP strike were observed; a nearby Militia took0, but unsettled geometry
  and failed positive collateral controls do not establish a radius rule. The
  candidate disagreement remains#267; the pinned bonus is preserved. Positive melee
  blast damage scales the ordinary damage calculation. No native boundary/hill
  calibration is claimed. Greek Fire's source radius/range changes and projectile
  replacements506→537/508→1798 reach building and unit shots; shared ranged splash
  assumptions remain unchanged.
- **Inferred numeric policy:** building HP retains the source's fractional chained
  factors 1.1/1.0909/1.0833/1.0769, with existing wound/foundation handling rather than
  substituting exact10/20/30/40% values. Current185872 House panels read
  605/900/1170/1260, but cannot distinguish fractional internal HP from display
  rounding; no runtime change follows. Ordinary Palisade165/300/325/350 and
  Watch935/1020/1326→Guard2100 also fit exact staged bonuses, nearest-per-command,
  nearest-final and float32-chain/ceiling-display models. Final-floor and naive
  double-ceiling models do not fit all panels. **HP-only follow-up:** Imperial
  Mill1400, Castle6720 and Bombard Tower3108 still do not distinguish nearest
  rounding stages. Both DAT trees deny Byzantines Masonry/Architecture; paid
  Spanish Architecture gives Tower2442→2686, rejecting strict float32-chain/
  ceiling display2687. Timed2686 Damage Object destroyed that tower: unrounded
  2686.2 with death only at zero does not fit, but trigger versus HP/death
  quantization is not isolated. Castle6719-damage reads1/6720 but accidentally
  damaged all Player1 objects. These are retained observations/limits, not a
  fitted building rule. No authoritative/display code changed; internal rounding
  and replay-safe policy remain#267. Details and failed probes are in the
  [HP follow-up](byzantines-calibration.md#hp-only-follow-up-candidate-scan-and-fractional-control).
- **Owned graphic composition:** MEDI garrison parents retain legacy 2260/2263
  names (`I`, `R`, `B`, `RTWC2GI`, `MRKT2GI`, `ARRG2GI`, `STBL2GI`, `DOCK2GI`,
  `BRKS2GI`) without corresponding SLD files. Their delta11380 supplies the DE
  flag, retaining each original offset. The TC uses y−159/−165/−180 by age.

## Chinese opening, research and weapons (#184; calibration #260)

- **Owned:** DAT6/tree 257/team 402;226 deducts starting food 200/wood 50 after
  Town Center Spawn639,302 requires 639 and annex307 and spawns three 83 villagers
  at annex619 with spawnCap234=1.425 sets TC first resource storage to15 and adds 7
  sight/search. **Inferred integration:** the automatic graph grants once at the
  first eligible completed TC, using the existing safe production exit placement;
  no subsequent TC rebuild, save/reload or age change repeats it. Starting-resource
  adjustments apply once to the current opening bank, including Regicide's preset.
- **Owned:** researchCostMod85 is1/.95/.9/.85 through304/350/351/352. The price
  at command acceptance uses the current factor, including age advances and Spies.
  **Measured current185872, not pinned48987 (#260):** Chinese Fletching pays
  95F/47G, Bodkin180F/90G, Plate Mail255F/127G. Fixed research prices now truncate
  after the player modifier, rather than rounding47.5/127.5 up. Float32 product
  evaluation and generalization beyond these prices remain **inferred**; Spies'
  dynamic-price branch is unchanged/unmeasured. Pending accepted research is not
  repriced; prices remain visible to HUD/agents. See [calibration](chinese-calibration.md).
- **Owned:** team 402 makes repeatable232 free/zero-time;232 copies resource 36
  multiplied by1.1 and multiplies resource 69 (localization15069: Farm Food
  Multiplier, initial 1). **Inferred reapplication:** use that multiplier once on the final additive farm
  capacity once (including later Horse Collar/Heavy Plow), round when sowing and
  keep existing crops unchanged. The resource 36 copy and 69 multiplier are paired,
  not two independent10% increases. Other232 targets (pastures/Folwarks)
  remain diagnostics outside this roster; native reapplication details are#260.
- **Owned:** Chu Ko Nu73/559 fire 3/5 projectiles, first from the shooter and
  subsequent from 510; Rocket Carts1904/1907 fire 8/10 shooter-strength rockets.
  **Inferred scheduling:** distribute non-bulk shots through the remaining owned
  attack-animation duration, quantized to the 20Hz simulation clock. Pending shots
  snapshot their damage/art, cancel on retask/Stop or target loss, and survive JSON
  saves. Source counts/stats are not proof of native cadence/spread;#260 retains it.
  Their embedded aura task 155 templates are dormant: Combat Ability is0, without
  the enabling 32 bit documented by UGC. They are not unconditional Chinese buffs.
  **Partial native185872 observation (#260):** stationary Siege Ram loses3HP
  per sampled normal Chu Ko Nu cycle,4HP per sampled Elite cycle,64HP in one
  Rocket Cart burst. High pierce armor and unseparated misses prevent a primary/
  secondary split or cadence conclusion from those ram samples. **Later current
  build185872 follow-up:** Chinese Castle attack9/11 versus a zero-armour farm
  yielded full cycles15/23, supporting primary shooter damage plus secondary3,
  not full-strength or Fletching-boosted secondary arrows. Shorter cycles12/20
  also occurred; all-hit arithmetic is not a native hit-rate guarantee. Elite
  versus pierce2 War Elephant yielded four13HP cycles while the nearby elephant
  stayed450/450. This establishes no observed collateral at that placement,
  not a universal no-collateral rule. Pinned/installed spawning-area fields agree
  at normal `(0,0,1)` / Elite `(1,1,1)`; they are not currently consumed and their
  spatial semantics remain uncalibrated. See the per-volley table and rejected
  fixtures in [calibration](chinese-calibration.md). No combat rule was changed. Fire Lancer
  produced no verified strike in the attempted window; Lou Chuan was not measured.
  Editor one-villager/TC start yielded4 villagers/15 housing, but custom resources
  do not establish the normal opening deductions. Remaining gaps stay on#260.
- **Owned + documented interpretation:** Fire Lancers1901/1903 use type 6,
  target 127, range modifier 4/5, special graphics13031/13067 and three1925 bullets;
  raw recharge precision preserves the 30-second threshold. Lou Chuan1948 uses
  type 6/target 127/range modifier−3 and ten 1936 arrows. English help26601 identifies
  arrows versus units and the long-range primary versus buildings/siege.
  **Inferred targeting/timing:** use that split, full-charge readiness, source
  special-animation windup and source bulk flag16; recharge in ordinary on-map
  simulation ticks. Fire Lancers close to melee while charge is unavailable.
  A weapon-mode change restarts its windup/animation together; ordinary pursuit
  with the same weapon keeps the existing windup. Native switching policy is#260.
  Arrow range follows attribute 61 separately from the primary weapon's range.
- **Owned:** Rocketry483 changes weapon attacks and redirects1936→1879;
  Chemistry redirects1936→1937 and 510→522. Projectile tables retain their own
  research effects, including repeated source commands. **Inferred redirection:**
  the latest completed replacement for an original projectile ID wins, then follow
  its replacement chain; already fired/pending shots keep their payload. Native
  order-dependent Chemistry/Rocketry redirection is explicitly unresolved in#260.
- **Owned + UGC interpretation:** `type_50.break_off_combat` corresponds to
  Combat Ability63: bits 1/2 ignore melee/pierce armour/resist that bypass,8 permits
  Attack Ground,16 releases a bulk volley. Projectile hitMode1/vanishMode0 intercepts
  the first enemy and disappears; vanishMode1 keeps the existing piercing path.
  Rocket splash shares the same armour-bypass calculation. **Inferred geometry:**
  existing swept-radius collision, nearest intercepted enemy and melee splash
  against enemies only; native blast/friendly-fire boundaries remain uncalibrated.
- **Owned UI:** Attack Ground label 4123/help4923, hotkey action 23 (Definitive T)
  and the imported action-sheet rock/ground icon 60. **Chosen layout:** cell5 in the
  current compact command grid; the owned buttons.json subset has no ground-fire
  placement row. A selected artillery unit receives a public coordinate order;
  subsequent targeting, damage and cancellation remain simulation-owned.

## Japanese bonus and unique-unit integration (#183; calibration #259)

- **Owned:** Japanese DAT5/tree 255/team 406; automatic190/306/340/341/422–424
  supply cavalry-archer attack exceptions, fishing HP/work, camp prices and
  Feudal infantry reload. Negative packed command−9730 means class 38/−2,
  cancelling the class 15/+2 bonus against skirmishers. Values, research gates,
  Samurai291/560, Elite Cannon Galleon691, Asia art/flags and voices are imported.
  Elite Cannon Galleon's tree row lacks `Node Type`; its `Link ID`420 and
  `Trigger Tech ID`376 still identify the paid upgrade.
- **Owned:** Yasama484/effect 539 adds 2 to both total-projectile attribute102
  and maximum 107 on Watch Tower/Guard Tower/Keep. The existing secondary-arrow
  damage/scatter model supplies those extra shots; native volley calibration
  remains part of the shared garrison boundary.
- **Owned + measured current-build packing (#259):** Kataparuto59 multiplies
  deployed42 work rate4.5 by4 and reload duration by.75. Installed build185872
  (not pinned48987) packed331 task125 specifies target42/work50/value2=1/gather1;
  the pinned task instead has target−1/work0/value2=0/gather0. Twelve native
  transitions support **work/rate**, about11.1±.3 game seconds normally and
 2.8±.3 after paid Kataparuto. The construction graphic137 has3 frames/duration0,
  so cannot establish a clock. Runtime now uses50/4.5 and50/18, rounded to222/56
  simulation ticks (11.10/2.80 game seconds). **Explicit compatibility inference:**
  pinned legacy tasks and older manifests use the current-build50-work default;
  imported explicit task work takes precedence. This is not measured pinned
  engine parity. Native sub-tick rounding remains unknown; in-progress research
  still leaves accepted transitions unchanged and is uncalibrated. See
  [cycle table, source difference and failed attempts](samurai-kataparuto-calibration.md).
- **Recording compatibility (#259 review):** v6/new matches carry
  `packingVersion:1` and use222/56 ticks. v1–v5 replay reconstructs the pre-change
  packing rules, including civilisation profiles, removes the marker, and retains
 90/23 ticks; a frozen pre-change v5 recording protects original checksums. JSON
  snapshots retain their embedded rules/timers without that replay adapter. Shared
  admission stays unchanged: old packing rules hashes are rejected on checkpoint
  startup with EX_CONFIG78, not silently migrated. Coordinate any future rollout.
- **Owned + community interpretation:** Samurai task 133 carries initiation
  distances 2–6 (elite 2–7) and speed multiplier 1.25, with flag 2001, ability 3,
  type 1/event 0. UGC's task 133/attribute 61 documentation describes attack
  approach speed and non-depleting event 0. **Inferred integration:** measure
  centre distance, latch the boost for the ordered target during pursuit, clear
  it on retask/idle; move orders use ordinary speed. This bounded mode adds no
  speculative charge damage or cooldown. Both running/task graphic slots are
  absent, so the owned walking animation remains the visual. Exact native
  boundary/pursuit/damage semantics require#259, not a claim of measured parity.
  **Known native disagreement (2026-10-06):** build185872 visually showed normal
  and Elite charge bars depleting during ram combat, with displayed attack bonus
  dropping by1. A normal Samurai's bar stayed full during the house-attack trace.
  The afternoon isolated follow-up measured three complete recharges at about
  **30 game seconds** (F11 endpoint uncertainty roughly1–2s), consistent with
  max1/recharge`.03333330154418945`. Stationary Teuton Dark Militia with0 melee
  armour lost **12HP both on the full-charge hit and the following normal hit**;
  a fresh full-charge hit independently lost12HP. The displayed10+3→10+2 does
  **not** establish +1 damage. An isolated House again left the meter full;
  a confirmed Battering Ram hit depleted it (175→160HP, not a paired damage
  control). See the [accepted/rejected traces](samurai-kataparuto-calibration.md#charge-follow-up-current-build-185872-afternoon).
  The inspected installed/pinned charge fields agree; engine equivalence does not
  follow. Non-depletion is therefore not native-verified and the missing charge
  movement/consumption contract remains unresolved; no speculative damage or
  timer-only fix was added. These are current-build visual observations, not
  historical build parity or exact tick calibration.
- **Owned graphic placeholders:** Japanese `F` graphics reference legacy
  SLP2220 (including garrison-flag parents and ship composites), with no F.sld.
  Treat F like existing W/X/M/E placeholder parents and traverse its deltas;
  file-bearing child offsets and original Asian flag sprites are preserved.

## Heresy conversion death (#180, shared conversion caveats #178)

- **Owned:** technology439/effect 188 sets player attribute192 (`heresy`) to1;
  its monastery cost is1000 gold and research time 60 seconds. English help28412
  explicitly says converted units die instead of changing to the enemy's colour.
- **Inferred integration:** successful conversion spends the usual monk/group
  faith, reads the defending player's current Heresy attribute, and enters the
  existing death lifecycle without changing ownership or creating a conversion
  snapshot. Carrier unloading/sinking, relic release and demolition effects use
  that same lifecycle. The general conversion timing/faith model and the precise
  native Heresy cargo/demolition exceptions remain uncalibrated under#178;
  regression tests establish deterministic implementation, not native parity.

## Teuton monastery, fortification and bonus integration (#182)

- **Owned:** action 104 task rows identify target-specific min/max windows,
  adjacency range, research permission attributes27/28/29 and failure strings.
  The importer now preserves these fields, including the source label 15029 for
  the unnamed XS attribute 29. Source hero immunity plus excluded wall/gate/farm
  classes implement the non-convertible structures named in help28315.
- **Inferred scheduling:** specific-unit tasks override class/default tasks;
  zero task range uses the monk's normal conversion range, positive range uses
  the task's adjacency distance. The existing uniform probability model is
  unchanged, now using 15–25-second building windows. Per-unit conversion modifiers,
  resource 182 odds, foundation eligibility and native exceptions remain#178.
- **Owned healing evidence:** Teuton effect 345 sets healRange90 to8 and help120153
  describes +100% healing range. **Inferred engine default:** a0 task/initial
  resource range means normal range 4; this corrects the former adjacent-only
  imported monk. Captured monks retain the resolved unit-local range snapshot.
- **Owned capacity and projectiles:** effects 335/352 separately modify capacity 2
  and maximum-projectiles107. Existing volley contribution/rounding interpretation
  remains inferred; capacities, free healing and infantry-powered castle arrows
  are measured through public orders and actual projectiles.
- **Zero-time grants (#254):** Murder Holes retains a200-food source cost after
  tree 262 sets its time and stone to0, while owned help calls it free. Zero-time
  public technologies now auto-complete without payment or an extra research
  venue gate. **Measured on current build185872, not pinned48987:** a Castle
  Teuton tower damages an adjacent ram without University (Dark control does
  not); a wounded villager heals 10→17 without Monastery versus 10→11 in a
  comparable Dark control. Editor-start food remains 1000, not 800. Readings
  are observed visually; [captures and failed attempts](free-research-calibration.md)
  bound the evidence. Exact activation ordering, live age-up payment accounting
  and remain open; no exact healing multiplier is claimed.
- **Building capture:** see the converted-entity section below for retained donor
  rules and the inferred queue/cargo policy. Bombard Tower construction gates,
  projectile506 and the .5 fractional class 3 attack addition are owned; the
  shared projectile collision/blast model remains the existing approximation.

## Gothic shared mechanics (#181)

- **Cost rounding (#301):** current-build185872, not pinned48987, Castle
  Spearman/Pikeman tooltip **and debit** are27F/19W; Huskarl57F/27G. Dark→Imperial
  militia-line debits43/17,40/16,38/15,35/14; Feudal spear28F/20W, Imperial
  pike25F/18W and Huskarl53F/25G. Both DATs have the same inspected costs and
  multipliers. This supports shared per-effect rounding rather than final-only
  rounding (which gives Castle spear26F and Huskarl26G). Separate editor starts,
  not live age-ups; see [capture table](vikings-calibration.md#goth-review-follow-up).
- **Owned:** Anarchy16 selects train-location entry 1 with attribute158 and
  writes barracks 12 through attribute 42. Huskarl41/555 preserve castle 13s/button 1
  and secondary16s/button 4/hotkey 16748. **Inferred integration:** tree 759/761 are
  represented by the corresponding41/555 secondary slot, based on the actual
  Anarchy commands and matching nonzero combat/cost/graphics; the extra zero
  attack entry on41 is not a different playable unit. Slots, queue start times,
  HUD cells and native hotkey bindings use the selected producer.
- **Owned:** TC annex619 triggers 307, satisfying Gothic automatic343, whose
  effect sets paid Loom to1 second. **Inferred representation:** completion of
  a parent triggers its declared annex bookkeeping without separate sim actors.
- **Owned:** hunting productivity268×1.23, worker rate×.8130081296 and hunter
  capacity+15. **Inferred integration:** preserve integer carried/banked food,
  multiply output work by productivity, consume 1/productivity source food per
  carried unit, and clamp only productivity-adjusted terminal residue below 1e−9.
  Ordinary gathering keeps its previous path; decay still consumes raw carcass
  food. Native fractional/last-unit rounding remains uncalibrated.
- **Owned:** Imperial technology406/effect 418 adds 10 to unit-limit resource 32,
  distinct from housing; help63208 describes200→210. **Chosen mode default:** new
  rules bundles default to200 population; explicit match setup may override it,
  while missing legacy fields retain
  uncapped behaviour. **Implementation, supported by current-build native
  observations:** cap is min(housing, ceiling+bonus), with no free houses.
  Configurable setup is implemented; #253's reset-lobby default and Gothic
  bonus/housing calibration are recorded above and in
  [population calibration](population-calibration.md), not pinned-runtime parity.
  This replaces the previous unlimited housing sum for new rule bundles.
- **Owned graphics:** Gothic garrison composites include the fileless`E`
  placeholder (e.g.2416); its file-bearing children remain traversed. No missing
  real asset is substituted and no atlas decoder rule changes.

## Incendiaries death replacement (#181/#252)

- **Owned:** technology910/effect 916 replaces fire-ship death with unit 2624:
  HP−1,10 melee/+5 class60 attack, radius 3, blast level 2, sink graphic 9347 and
  child12206's`explosion_demo_ships`. Costs200 food/325 gold,50 seconds, requiring
  Imperial and Siphons. Help528007 explicitly specifies detonation when sunk.
- **Inferred integration:** apply the source payload immediately through the
  existing non-owner blast/death lifecycle, including public Delete and Heresy;
  retain the source death-art identity/duration in serializable entity state.
  The explosion particle uses the existing single-feedback renderer rather than
  native simultaneous sinking/explosion/water-splash compositing. Native delay,
  death-reason/friendly-fire exceptions and exact layering remain#252.
- **Partial current-build observation (2026-10-06):** [native calibration](incendiaries-calibration.md)
  on185872 (not pinned48987) confirms identical parsed tech910/effect916/unit2624.
  Delete showed flame/smoke by the next captured game-clock second; a nearby own
  Fishing Ship remained50/50. Neither proves damaging-payload timing or exclusion
  without a positive enemy control. Lethal-trigger attempts were inconclusive
  (moving targets/research ordering); no integration inference above is promoted
  to calibrated behavior. Enemy/land/building damage, radius, conversion and
  killed-versus-deleted payload comparison remain open.

## Audio pack boundary (#57)

- **Owned:** shared PCK bank/stream tables, HIRC objects and DIDX prefetch
  entries. Complete PCK streams replace matching embedded prefixes. Repeated
  pack inputs resolve cross-bank references with bank-local ID precedence;
  ambiguous global IDs are excluded from fallback. See `docs/audio-reference.md`.
- **Remaining inferred resolver boundary:** random/sequence container children
  are found by matching packed IDs, not a complete versioned Wwise node parser.
  Per-action media pools do not reproduce container weights, continuous loops
  or bus DSP. Play-action layers/delays/fades/probability are preserved (#248). Music
  HIRC10–13 is inventoried; gameplay music uses its separate HIRC15 decision
  tree rather than this effects-only resolver.
  Decoded WAV identity is verified; reference mixer equivalence is not claimed.

## World audio playback (#114, calibration #243)

- **Owned:** separate selection, move and attack-acknowledgement event IDs,
  task/female variants, building construction IDs, terrain ambient IDs, and
  graphic-wide/per-direction `angle_sounds` frame events. Parent sound events
  survive file-less composite ship graphics. No simulation state is written.
- **Inferred timing:** a building's construction cue plays when an observed
  owned foundation becomes complete. Graphic-wide cues start at frame 0; raw
  DAT frame numbers are interpreted on the existing zero-based sprite clock.
  These timings need reference-audio alignment, not just source-field tests.
- **Chosen playback:** cosmetic per-action round robin; one acknowledgement
  group; at most 24 simultaneous/scheduled HTMLAudio elements; UI/voice gain 1, world 0.6,
  ambience 0.18. Owned v154 Play-action delay/fade/probability and delay ranges
  are consumed (#248); chance/range draws are a separate match-seeded cosmetic
  stream. Sounds load lazily after a gesture and release on end/error,
  restart or hidden tab. World sounds are raised only from on-screen, actually
  visible frames (debug reveal does not bypass it). Already-triggered layers
  may finish after the camera moves. A missed interval emits at most
  one occurrence of each event per entity, not a fast-forward sound backlog.
- **Chosen ambient integration:** one layered event from the visible camera-centre
  terrain; change/leave/pause stops it, all layers ending permits another invocation
  with a minimum two seconds between starts. Continuous nested loop/weight
  semantics are not Wwise's full graph.
  There is no continuous distance attenuation, panning or imported bus DSP yet.
  First sight/reconnect sets a silent baseline; existing corpses do not cry
  again. #243 owns mixing, ambient timing and spatial/reference calibration.

## In-game soundtrack (#115)

- **Owned:** `Ingame_Music` HIRC15 and its MUSIC01–30 state hashes, source
  objects and complete media.27 streams are available across the shared packs;
  three have only prefetches and are explicitly excluded/tracked as #244.
  Source resolution fails closed on unexpected dialogue-tree layouts.
- **Chosen/inferred playlist:** ascending numbered states, repeat after the
  last available track, no civilisation intro/theme or chapter transitions.
  The localization's Classic description motivates that scope, but exact
  ordering is not asserted from the engine. Default gain 0.35, pause with the
  match/hidden tab, restart at track one; one native media element at a time.
  Browser WAV playback preserves decoded PCM; Wwise bus DSP and music-mode
  selection remain outside this consumer (mixing #243). #141 supplies persisted
  music/sound volume controls, including silent pause at zero music volume.

## Explicit gather-point targeting (#239)

- **Human correction:** selecting a production building does not itself turn
  the pointer into the flag cursor. Only the Set Gather Point action arms it.
- **Owned:** buttons.json action 51, icon 45, zero-based sequence4 → cell5;
  hotkeys.json definitive T independently confirms the grid cell. Localization
 4144/4944 supplies the label/help. The UI import retains native command-button
  metadata rather than baking the new button's source values into imported mode.
- **Integration policy:** left-click issues public rally commands for the armed
  owned producers and returns to normal; Escape/right-click/selection change
  cancels without changing a rally. Ordinary right-click rally remains available.

## Local options and native hotkey profiles (#141)

- **Owned:** WPFG screenoptions and its audio/game/interface/hotkey tabs;
  original panel 00 nine-slice,1810×1500 panel metrics, font sizes and native
  button resources. Localization supplies the option/profile/palette labels.
  Both shared and game-specific hotkey-group lists are read; unit hotkey-text
  IDs minus 139000 and technology description IDs plus 10000 identify native
  string bindings. Four native profiles preserve explicit missing bindings.
- **Chosen UI adapter:** the supported controls share one centered compact
  panel rather than reproducing all five full-screen tabs. Browser select/range
  controls and linear 0–100 volume scaling are integration choices. Defaults
  preserve the preceding sound gain 1/music gain.35 and Normal speed. Apply/OK
  persist a validated local preference; Cancel discards the uncommitted draft.
- **Boundary:** speed stays a pacing preference; shared changes use the public
  settings channel and joining/reloading never sends local saved speed. Keys
  and palettes remain view-only. Native ram unloadT/cell5 and relic dropQ/cell 1
  replace the old generic unit-unload cell when the source bindings are known.
- **Palette scope:** owned UI roles colour score/diplomacy badges, text,
  non-default selection health bars and live/remembered minimap dots. The field
  is labelled Interface: Color Blind Mode. World sprites/portrait ramps still
  use their existing original.pal blocks; the separately inspected256-entry
  colour-blind sprite LUTs require their actual shader addressing (#246).

## Example fishing policy and explored-map input (#91)

- **Owned policy evidence:** Promisory watercontrol uses a14-tile deep-fish
  allowance and 25-tile dock-centred search; units/buildings have conditional
  fishing goals and 4/8/12-boat limits. Dock150 wood/radius 1.5/row 6/hill 3 and
  ship75 wood/40s/row 13 are the current DAT baseline. See the bounded eight-file
  reading in `docs/ai-fishing.md`; the scripts themselves are not copied.
- **Chosen adapter:** a fixed four-boat cap, baseline price reservations,
  housing/wood-economy precedence, restaffing paid dock foundations, rotating
  eight nearby coast candidates every three game seconds, coarse obstacle
  spacing and known-land/water component checks. One idle boat explores known
  water frontiers; current gather/bank orders are not repeatedly replaced.
  This is example-strategy policy, not DE's full buildability/search runtime.
- **Protocol choice:** observation v8 carries run-length encoded explored
  terrain/elevation as `[length,id,height]`, with−1 for unknown. Static ground
  is public once explored; no hidden tile or neighbour changes the output.
  The strategy never receives privileged GameState or queries placementLegal.
  Command acceptance remains authoritative. Simulation/record/shared-wire
  formats are unchanged by this observation/strategy addition.

## Civilisation roster / selection foundation (#122)

- **Owned:** identity, era, HUD family, display/computer names and emblems come
  from `civilizations.json`/localization. Typed tree nodes, including absence,
  determine availability. DAT entities, per-civ graphics, flags, icons and voices
  are extracted independently. `M` is another file-less SLP-2260 composition
  marker (Frankish garrison graph); child layers supply the art.
- **Chosen integration policy:** the 53 base-era inventory entries are not 53
  playable profiles. Extraction and enablement are separate. Reviewed DAT-keyed
  units use supported combat mechanics, not every unit with a train location.
- **Chosen UI adaptation:** two native HTML selects extend the existing map
  menu; the label is owned `IDS_MPS_CIVILIZATION`, not a reproduction of the full
  native lobby. HUD family/emblem use metadata; other families need review.
- **Inferred presentation:** captured units retain unit-local stat snapshots
  while their art/voice lookup follows the recipient profile. The shared supported
  roster includes foreign unique definitions for capture/upgrade rendering.
- **Owned alias evidence:** the palisade's completed 789 points to head 792,
  whose stack points back. Ram technology 712 (common, Dark Age 104 prerequisite)
  upgrades tree unit 1258 to the imported 35; both Briton/Frank records share
  name ID 5094, 175 HP, speed ~0.6, workshop 49, 36 seconds and button 1. The
  reviewed `treeUnitId` spec alias and reciprocal head lookup preserve these
  permissions under typed absence denial. Cuman tech 706 has different gates
  and is not enabled by this milestone. Catalogue missing IDs exclude represented
  aliases/heads, rather than calling each a missing playable unit.

## Petard, siege tower and ram crews (#131/#161/#179/#180)

- **Owned:** petard 440 trains at castle 82: HP 50, speed .8, 65 food/20 gold,
  25 seconds; attacks 26:100, 11:500, 4:25, 20:60, 22:900; blast .5, level 2.
  Tower 1105: capacity 10, speed .96, HP 175, 100 wood/120 gold, 36 seconds at
  workshop 49, no attacks. Task 14 targets class 27; XS calls it
  `cTaskTypeUnloadOverWall`, help 26445/3123 describes crossing enemy walls.
  Both civs, tasks and ram identity aliases were inspected.
- **Inferred crew constants:** living class-6 infantry adds .05 tiles/s to a
  ram/tower and 10 class-11 attack to a ram. Villagers add neither. Tower
  archers/monks can ride without speed. DAT/tasks/XS/help establish the mechanic,
  not these constants. Passenger mask 11 is inferred from the foot/mounted
  prohibition. Contributions stay live, never in conversion snapshots; #161's
  patch-matched numeric calibration remains open.
- **#161 secondary corroboration (2026-09-28):** the public Battering Ram and
  Capped Ram references document +.05 speed/+10 anti-building damage per infantry,
  excluding villagers and Siege Engineers amplification of the crew addition.
  This supports the existing constants but is not a pinned native-runtime
  measurement. Fresh actual-distance/HP/unload/browser checks pass; source links
  and the exact remaining boundary are in `docs/civ-specialists-integration.md`.
- **#161 current-build native (2026-10-06):** **measured on current build185872,
  not pinned48987**, **observed visually** in the native attack tooltip:
  Teuton Battering Ram All Buildings attack 150/160/170/190 for 0/1/2/4 Militia;
  unloading restores 150 and one Villager leaves 150. This supports the +10
  crew attack addition and villager attack exclusion. A follow-up simultaneous
  flat-ground race measured displacement 366/486/366 screen pixels for
  empty/four-Militia/one-Villager rams over the same interval: ratios
  1/1.328/1 (approximately ±.02), consistent with .6/.8/.6 tiles/s.
  Absolute tile speed and individual speed increments were not independently
  measured; this is current-build ratio corroboration, not a DAT import.
  Capped Ram only has a valid empty baseline. Method, rejected attempts and
  private capture paths: `docs/ram-crew-calibration.md`.
- **Inferred petard semantics:** one blast on attack contact, none on interception/
  deletion. Reuses demolition owner immunity, full damage within radius, armour/
  elevation and centre-to-target-radius resolution. This is not established by
  the DAT's numbers (including `friendly_fire_damage = 1`).
- **Chosen landing geometry:** completed enemy wall of the task class, nearest
  cardinal face, tower outside; passengers just beyond one footprint at offsets
  0/±half of its half-extent and .1 clearance. Blocked cargo retries; double walls
  cannot be jumped. Diagonal/gate crossing, cadence and ordinary egress/destruction
  retain explicit approximations.
- **Owned feedback:** death 5461 → delta 12217 → `impact_petard.json` uses
  `impact_explosions.png` frames 90..174, 85 frames, 1.5 s, scale .6, replacing
  the parent's misleading idle filename on the saved corpse clock. Tower slots/
  flags are its own. Native sound cues remain #114. See the specialist contract.

## Briton deployed research and paid production

- **Owned, 2026-09-26:** DAT technology 461/effect 540 adds blast width .5
  and sets accuracy 100 on deployed trebuchet 42, whose baseline blast is zero.
  Technology 377 addresses both packed class 51 and deployed class 54 separately;
  applying both to one attack would double Siege Engineers. The rule resolver
  retains the deployed target identity, armour, sight and search values separately.
  XS constants name blast/search attributes 22/23 and garrison firepower 130.
- **Owned:** Shipwright 373/effect 371 multiplies ship training time by .65
  and wood cost by .8; the localized description's “50% faster” is not used to
  replace the DAT multiplier. Caravan 48/effect 482 multiplies both speed and
  work by 1.2. Work now reaches trader income, and ship training reads the
  researched duration. Existing paid entries retain their original price in
  snapshots and refunds.
- **Inferred:** active paid production keeps its purchased clock; waiting
  production takes the effective duration when it begins. Legacy saves without
  price receipts refund their current rule cost because the original payment
  cannot be reconstructed. Search radius is limited by the unit's sight for
  autonomous acquisition. Existing blast geometry/damage interpretation remains
  the shared approximation; Warwolf does not introduce a second damage model.
- **Evidence:** `briton-research.test.ts` measures splash damage and projectile
  JSON continuation, actual Siege Engineers shot/range, Shipwright completion
  and cancellation after discounts/JSON. `test_briton_research.py` connects the
  consumed values to DAT effects. The published-manifest monastery browser probe
  also clicks Warwolf and verifies damage to a neighbouring unit. Its targets
  are inside the splash boundary, rather than on a floating-point boundary.

## Block-compressed sprite pages (#163)

**Measured on native RTX4060 WebGPU, 2026-09-30:** direct source BC1/BC4
substitution is not pixel-identical to the existing CPU decode/PNG path. Main
samples differ by up to7/255 in unorm data space (16/255 in linear-light readback
from sRGB textures); shadow data differs by up to5/255. PNG agrees with the
current decoder. An isolated eight-texture experiment measures about 128MiB of
dedicated GPU allocation for RGBA8 versus 16MiB for BC1; physical allocation is
not inferred from file size. BC1/BC4 bytes are the SLD's own blocks, copied
without re-encoding; a page is advertised only when the copy is lossless
(aligned inheritance, transparent or zero fringe), and geometry, hotspots and
simulation are unchanged. Scope, hashes, colour spaces and reproduction:
[evaluation](block-compression-evaluation.md).

**Rollout status after Wave 1 (#438):** BC4 shadow and building-damage sheets
are the first deployed consumer — the renderer samples `bc4-r-unorm` where the
adapter offers `texture-compression-bc`, with a pixel-identical PNG fallback
(`?textures=png`); decoration scatter shadows stay PNG. Colour art and
player-colour masks remain PNG (masks per decision #323), and hardware decode
legitimately differing from the portable 8-bit decode stays accepted per the
#256 contract below. No re-encoding was introduced.

**#256 follow-up:** the primary D3D11.3 specification requires high-bit
replication for RGB565 promotion. `_rgb565` now implements it: source white is
255/255/255, correcting the old 248/252/248 export. The portable BC1 interpolation
rounding stays as before. BC4 retains its existing floor-to8-bit PNG export,
an explicitly quantized approximation to a format requiring at least UNORM16
sampling; it is not claimed to preserve native sub-byte mask precision.
The spec allows vendor-dependent BC1–BC5 interpolation within per-channel
bounds, so the earlier zero-PNG-difference requirement is not a universal
hardware-fidelity contract. Float readbacks on RTX4060 pass those bounds and
exact endpoints over 2,121,728 texels. Shader-resource inspection confirms
post-sample luma/team processing, not a runtime bound-format capture. Source,
verification and rollout boundaries: [decode contract](block-decode-contract.md).

## Converted-entity inheritance (#178)

- **Native stat-panel corroboration (2026-10-06):** measured on current build
  **185872, not pinned48987**, screenshot readings **observed visually**.
  Real Monk conversions of Viking Long Swordsman/Berserk to Teutons retain
  sampled donor maximum HP, attack and armour; recipient Chain Mail/Teuton
  armour do not replace them, and later recipient Iron Casting affects only
  the native control. A fresh wounded conversion brackets55/72→55/72 before
  subsequent healing. This supports the existing snapshot model, not a new
  runtime rule or blanket exception claim. Speed, task/projectile, reconversion
  and building/cargo exceptions remain unmeasured (inferred); #178 closed October 10.
  [Capture table, failed attempts and regression](conversion-stats-calibration.md).
- **Owned inspection (2026-09-24):** root resolved with the main checkout's
  `tools/depot.py`. Pinned `depot_813781/resources/_common/dat/empires2_x2_p1.dat`
  Briton/Frank unit records 8/83/125 were read, including unit-local HP, speed,
  sight, attacks and terrain restriction. Longbowman 8 exists in both DAT civ
  arrays (35 HP, speed ~0.96, sight 7), independently of train availability.
  Loom effect 22 changes villager-class HP/armour; Ballistics effect 93 changes
  projectile smart-mode, not the shooter. `xs/Constants.xs` distinguishes
  `cUpgradeUnit = 3`, unit conversion modifiers, and player resources such as
  `cAttributeConvertResistance = 77`. English help 4925 says conversion changes
  player colour/control. These sources expose the data boundaries; none of
  these inspected entries specifies runtime inheritance. **2026-09-26 update:**
  the shipped English PDFs are now extracted with locked pypdf. AoK printed p33
  (PDF36) explicitly states that converted units retain their conversion-time
  attributes and cannot be upgraded. This is owned legacy prose, not a modern
  exception table; see [bounded audit](shared-reference-audit.md).
- **Owned legacy prose / community corroboration:** the AoE II section of
  <https://ageofempires.fandom.com/wiki/Conversion> (read 2026-09-24) says
  converted unit attributes lock, retain civilisation-specific properties and
  no longer receive upgrades, with exceptions for civilisation/player-side
  properties. This is not a patch-matched DE runtime measurement. `Entity`'s
  `convertedRules` snapshots resolved unit-local rules before ownership changes;
  `unitRulesForEntity` uses that snapshot, including for captured unique units
   and directly converted entities. HP/wounds are unchanged. Future research on either side and
  later reconversions cannot promote or alter these captured unit attributes.
  Research queues/production still use the receiving player's catalogue.
- **Explicit remaining reference gaps:** player-level attributes, build/tree
  permissions, economic gather rates/capacities and projectile Ballistics
  currently follow the recipient's existing systems. The DAT's separate task
  and projectile records motivate that distinction but do not prove the closed
  runtime's conversion exceptions. Gather-task switching (villagers/fishing
  ships), projectile smart-mode,
   special future civilisation abilities, and reconversion/building-passenger inheritance
  still need patch-matched DE captures before claiming full parity. Building
  conversion is now implemented by the Teuton pass below. Pre-existing snapshots without conversion
  provenance retain their legacy current-owner resolution; lost donor data
  cannot be reconstructed.
- **Building extension (#182):** `convertedBuildingRules` freezes the donor's
  resolved building stats before ownership changes. Combat, armour, sight,
  garrison/healing, production work rate, repair cost, navigation and owner HUD
  read that snapshot; later age/research promotions skip it. Existing HP/wounds
  persist. **Inferred integration:** former production/research queues and rally
  orders are cleared without refunds; future production uses recipient units and
  technology permissions at the retained building work rate. New active/waiting
  production entries receive the recipient's unit upgrades even though the
  building itself remains locked. Cargo uses the
   existing building-cargo capture/immunity policy, stopping at mobile carriers.
   Native queue/building-cargo/presentation
  exceptions remain#178, not source-established facts.
- **Evidence:** `src/sim/conversion-inheritance.test.ts` uses deliberately
  synthetic contrasting profiles and public monk orders, research, movement,
  combat, boarding/unloading and construction. It measures retained wounds,
  damage/armour, sight/range, speed, promotion exclusion, recipient farm food,
  JSON save continuation (transport-stable synchronization hash), and a recorded
  train/convert/research replay. Waypoint/overlap separation costs up to part of
  one initial movement tick, so the one-second displacement check allows 0.05
  tiles (3 donor vs 0.6 recipient); no test timeout was widened. Two owned Loom
  cases additionally measure preserved wounded HP and militia damage (3 with
  donor Loom's +1 melee armour, 4 without), despite subsequent recipient/donor
  research. Integration guards corpse/blast lookup for non-unit resource nodes;
   animals remain valid unit-rule consumers.
- **Mobile cargo correction (user-supplied behaviour, 2026-09-30):** the user
  states that converting a unit with garrison leaves passengers aboard under
  their original owners; only the carrier's new owner can eject them. Heavy
  nonlethal damage does not eject mobile cargo. `inheritConvertedUnit` therefore
  stops at a mobile carrier, preserving all nested cargo and existing provenance
  without creating passenger conversion snapshots. Unconverted passengers remain
  eligible for their own owner's research; the research walk now reaches nested
  cargo too. Population already counts each unit's owner recursively. This
  supersedes the earlier recursive mobile-capture inference and the legacy TC
  ram-ejection description for supported gameplay. It is a user-supplied rule,
  not a native capture made by the agent; building conversion cargo remains
  inferred. Tests cover ram/tower retention, forbidden former-owner ejection,
  new-owner ejection, original-owner upgrades, nested transport reconversion,
  wounded HP, nonlethal damage and JSON synchronization. The private
  `tools/conversion_cargo_smoke.mts` verifies real ejection clicks, captured HUD,
  enemy ownership and reload in owned and fallback modes.

## HUD feedback (#58)

- **Owned notifications:** `notificationpanel.json` origin (40,305), 600-wide
  BlackPanel Surround, grid step 32, inset (10,10), line size 40. The old 250-high
  template is a maximum, not a fixed-height box: **human capture** (2026-09-24,
  2560×1440, HUD 100%, Normal notifications, Readability Panels on) shows one
  line at 60 reference pixels including padding, two at 100. Bold white text
  replaces the template's brown placeholder; the HUD's existing 0.70 widget
  text scale remains **inferred**. Localized prompts 10213/10214, Yes/No
  4003/4004, research template 37157 and creation template 37159 are **owned**.
  UIColors palettes and UiColors.txt tags retain source alpha.
- **Native confirmation:** the empty `widgetui/dialogyesnoboxgeneral.json` has
  a substantive sibling in `wpfg/dialog/dialogyesnoboxgeneral.xaml`. The latter,
  `DialogBackgroundRect`, ButtonLarge and text/font resources now supply the
  black/gold frame, 560-wide buttons, 85×87 close button, 52-point Times New Roman
  Bold message and Trajan Pro Bold buttons. This supersedes reuse of the replay
  parchment dialog. Nine-slice PNG pixels and source dimensions are imported;
  auto row layout is mapped to CSS. Browser line-height 1.15, disabled kerning,
  drop shadow and 92% black modal dimmer are **inferred** from the supplied
  capture, not closed-runtime values. Browser focus/tab behaviour is used;
  simulation continues while confirmation is open. DAT eligibility and explicit
  mixed-selection No semantics are preserved; lifecycle abort dispatches no
  command. Captured match identity is checked before deletion.
- **Chosen feedback policy:** five recent messages, six wall-clock seconds per
  message, oldest overflow eviction, existing 250 ms panel fade; wrapping text
  scrolls to the newest line. The template's brown MultiColorTextBox placeholder
  is replaced with the owned White tag for readability over BlackPanel art.
  Font-face/index mapping and 0.70 text scale reuse the existing HUD inference.
  Attack/farm alert wording is project text after inspecting owned localization
  and sound aliases; research and newly created units use owned templates.
- **Blocked production:** warning requires an owned producer whose paid unit
  is ready but cannot fit under the population cap, matching the simulation's
  actual wait condition. Being at the cap with no blocked producer does not
  show it. Red wording 3075 is **owned**. The 828×134 panel, centre +200 from
  viewport centre, bottom inset 374 and 34-reference-pixel bold Times text are
  **human-capture-derived/inferred** from the supplied 2000×1125 preview of the
  2560×1440 screenshot; the nine-cell art is owned. `PopulationFlash` supplies
  its 140×72 box and normalized yellow alpha 0.7; one-second blinking is chosen.
- **Global queue:** `technologyprogresspanel.json` supplies origin (0,115),
  width 3050 and height 150. The screenshot's two-row setting gives 75×75 cells.
  Research/unit art is owned; click selects the producer through the existing
  view callback. One entry per paid slot, active/pending rows, green/yellow/red
  overlay amounts and count typography are **inferred** integration, not a
  complete reconstruction of engine aggregation. No production rules change.
- **Palette scope:** #141 now owns the persisted interface selector and its
  score/diplomacy, selection-health and minimap roles (above); source tags still
  supply default lower-HUD healthy bars and modal backdrop. World sprite LUTs
  remain #246. `GameMsgPanel.json` supplies nine empty full-
  screen anchors, not the message typography described in the original issue.
- **Defeat announcement:** collection origin (1140,110), 520×100 Surround,
  75×75 civilisation icon, 42×42 number badge and label at x=144.5 are **owned**
  from `GameNotificationPanel.json`; wording is the full symbolic localization
  key `IDS_GAME_NOTIFICATION_PANEL_DEFEAT`. Substituting the loser's existing
  score-row name/colour/civ icon for the template's Ashley/FlatColor/red
  placeholders is **inferred** runtime binding. It appears when the current
  two-player match reports a winner and expires after six wall-clock seconds
  (**chosen**, matching the message policy); it does not change defeat rules.
  The ObjectiveChangeAnchor belongs to future objectives work under #138.
- **Full end screen:** `wpfg/dialog/dialogendgame.xaml` supplies the 5160×1352
  frame at (-660,316), row layout, 200-point Trajan Pro title, divider and
  626-wide Return/Leave buttons. Frame/crest PNGs, separator, fonts, gradients
  and strings 9004/9005 plus `IDS_RETURN_TO_MAP`/`IDS_LEAVE_MAP` are **owned**.
  Shiny2's centre-preserving horizontal slices are mapped to a CSS grid;
  glint modulation is not reproduced. The supplied loss capture corroborates
  the crest/line/button positions. Browser line metrics/kerning and dimmer
  remain **inferred**. Return dismisses without changing the finished match;
  Leave opens this project's existing match launcher, since it has no DE
  postgame/main-menu shell. This is **chosen** navigation, not an imported
  achievements screen. Dismissal survives view hot reload.
- **End-screen embers:** `emberwindow.xaml` and `applicationwindow.xaml` bind
  alpha/additive overlays; `ember_ps.so`'s documented SM2 stream supplies a
  procedural capsule-distance quadratic fade. No ember emitter parameters or
  texture were found in the enumerated WPFG/particle resources. The browser
  pre-rasterizes that falloff and animates 900 independently seeded motes at
  30 fps; distribution, velocity, warm colours and scale are **chosen/inferred**
  from the human's animated-lights description and screenshot, not a measured
  DE trajectory. It uses no simulation RNG and stops on dismissal/destruction.
- **Generic OK popup:** `popupmessage.json` provides the centred 1280×720
  viewport, parchment, message rectangle, 442×60 button at (420,575), normal
  38-point and hover/pressed 45-point sizes; OK is owned string 4001. Using this
  modal for malformed/incompatible replay files and shared-mode replay refusal
  is **chosen project error presentation**, not an assertion about DE's error
  routing. Existing diagnostic wording is retained. Imported parchment corners
  preserve source alpha instead of painting the open-fallback beige behind it.
  Native modal focus/Escape behaviour and the existing 0.70 text scale remain
  approximations. The human explicitly accepted owned-source treatment without
  a runtime screenshot on 2026-09-24; this is not a #58 blocker or a claim of
  screenshot equivalence.

## Simulation

The [2026-09-26 bounded audit](shared-reference-audit.md) distinguishes owned
legacy prose from current DAT values for market/conversion/Treason. Siphons'
task 133 and target 64/vanish2 meanings remain unresolved under #242; their mere
presence is not an implemented rule. AoK's Lock Teams ally-only tribute also
conflicts with the current enemy-tribute adapter (#138); modern calibration is
pending. No user approval of these remaining interpretations is claimed.

The [2026-10-06 Siphons calibration](siphons-calibration.md) remains **partial**:
observed visually on owner-authorized current build185872, not pinned48987.
Inspected charge/task133/projectile2629 fields and effect915 match the pinned
DAT for Britons/Franks/Byzantines. Paid Byzantine Siphons adds a charge bar;
the native Fire Ship retains full charge while damaging a Dock, but spends it
against a Transport Ship. The authorized continuation fixes that disagreement
by excluding the generic building category from Siphons charge expenditure,
not by hardcoding Dock or guessing a target64 class-bit mapping. Dock is the
native sample; generalization to buildings is owner-directed. Samurai's separate
type1/task133 approach and Chinese alternate weapons remain unchanged, covered
by public Dock/Transport attack orders and JSON continuation. New matches carry
`siphonsVersion:1` (introduced with recordingv7); v1–v6 replay and marker-less snapshots
retain the prior charged-building projectile and consumption. The frozen v6
Fire Galley/TC command stream comes from untouched98979f6; no historical hashes
were regenerated by the new policy. Chinese Dragon Ship1302 shares the Siphons
tuple and building exclusion. Partial/full bar observations at01:15/01:32/01:41 are
consistent with, not an exact calibration of, the source25-second recharge.
First-hit bonus, land eligibility, bystander/friendly damage and vanish2 remain
unmeasured; the optional Fire Galley shore attempt established the charge bar
but no target HP outcome. The other release/damage semantics below remain
inferred; no full native-parity claim is made.

### Town-center construction (#177)

The importer follows completed unit 109's `building.head_unit` to 621, whose
`stack_unit_id` points back to 109. **Owned** construction values (Britons and
Franks): 275 wood + 100 stone, 150 seconds, villager builder 118, button 11.
The finished unit retains its HP, annexes, hill mode 2, five population and
drop-site roles. Tech-tree building connection 621 enables through tech 187,
whose only prerequisite is Castle Age tech 102; there is no other building
prerequisite. Connection 109 has no enabling research. The age upgrade effects
also replace construction heads (621 → 617/484/597), with the same base cost,
button and time. This change implements no civilisation discounts.

**Inferred engine interpretation**, supported by owned data/scripts rather than
a DE runtime capture: before that age, allow a replacement only if the player
has no living TC, counting foundations immediately. `Constants.xs` names
resource 218 `FeudalTownCenterLimit` (Briton/Frank initial value 1), and resource
48 `TownCenterUnavailable` (0). `Promisory/buildings.per` 204–229 explicitly
rebuilds when the TC count is below one and no pending TC exists, without an
age condition; 399–413 additionally checks `town-center-foundation` (621).
DAT shadow techs 308/722 name the foundation and early TC but contain no
replacement predicate. We represent the finished building and foundation as
one entity, so one live-entity count implements the slot reservation. Dead
TCs/rubble do not consume it. Before-Castle construction has no additional
building prerequisite in the inspected sources. The diagnostic limit message
is project wording. Cuman early expansion and scenario TC prohibitions are
outside this Briton/Frank prerequisite; resource 218 is not treated as a live
counter. Old manifests missing construction-head metadata use the transcribed
open-rule cost/time/button until regeneration.

Verification: `src/sim/town-center.test.ts`, focused owned importer test
`test_town_center_construction_uses_the_head_not_the_finished_building`, and
`tools/town_center_smoke.mts` (private browser; `TC_CONTENT` optionally overlays
freshly extracted TC metadata in memory without publishing a partial import).

| What | Shipped as | Source | Where | Issue |
|---|---|---|---|---|
| Minimap terrain/filter modes | View-only Full/Simple/No Terrain and Normal/Combat/Economic cycles; open text controls; incomplete owned publications disable with a reimport reason | **Owned:** `mappanel.json` geometry/sound, `materials.json` icons (all18 states imported), English40048–40049/41050–41053 (no terrain; combat units only; own idle villagers/traders and all trade buildings). Labels transcribed pending localized extraction. **Inferred:** grayscale uses 0.299R+0.587G+0.114B in sRGB; no-terrain uses black, retaining entity colours; combat uses DAT attack/heal/convert excluding class4 workers, gatherers/animals; trade buildings use traders' producers. Explicit41053 takes precedence over tip44529 mentioning resources. Private owned/open browser cycles measured; native pixel/classification calibration and mode statistics remain unverified/out of slice. Full publication remains coordinator-owned | `view/minimap.ts`, `view/hud.ts`, `tools/minimap_modes_smoke.mts` | #138 slice A |
| Slope-sensitive building placement | DAT `hillMode` 0 allows any relief, 2 requires equal levels, 3 permits a maximum-minus-minimum of one level over every covered tile; old manifests use the transcribed open-rule modes. Unused/unrecognized nonzero modes use flat-only treatment | Building mode **owned** from `unit.hill_mode`, including Thracian barracks 0 versus Briton 3 and both TCs 2. Mode meanings **community-documented** in [UGC attribute 187](https://ugc.aoe2.rocks/general/attributes/attributes/#187-hill-mode). Applying them to half-open tile-centre samples, fractional survey differences and all one-level corner orientations is **inferred**, not a patch-matched runtime measurement of DE's discrete slope/corner topology. Existing red/green preview and rejected-click feedback reuse authoritative legality; diagnostic “placement is on unsuitable elevation” is project wording after inspecting owned placement messages 3094–3096 | `import_content.py`, `data.ts`, `elevation.ts`, `game.ts` | #176; exact topology remains #134 |
| Starting town-center pads | At match generation, level only tiles inside each player TC footprint to its centre tile's authored level; never mutate baked source arrays or terraform later construction | **chosen** minimal playability edit. Windsor's original starts span levels 0–1 and 1–2, violating owned TC `hill_mode` 2; Senlac and current generated starts already pass. Renderer, fog and combat receive the resulting authoritative grid before the initial visibility pass | `game.ts` `createGame`, `elevation.ts` `levelStartingFootprint` | #176 |
| Elevation combat | post-armour damage ×1.25 downhill, ×0.75 uphill, ×1 on equal ground; retains fractional HP, including multiplying the existing minimum damage; projectile origin versus each victim's impact-time tile level | **inferred** base multipliers from [community Elevation article](https://ageofempires.fandom.com/wiki/Elevation#Age_of_Empires_II). Owned tutorial 73020 confirms higher-ground advantage. XS `cAttributeElevationBonusHigher/Lower` (211/212) and `ElevationDamageHigher/Lower` (272/273) are modifiers: Gaia/Britons/Franks all zero in the pinned DAT; Tatar effect adds 0.25 to 211 and Georgian effect adds −0.15 to 273. Those are not the base rule. Launch-point lifetime, victim-at-impact timing, fractional survey comparisons and minimum-damage ordering are inferred integration, not runtime-measured; civilisation modifiers remain #123 | `sim/elevation.ts`, `game.ts` | #134 |
| Generated hills | Arabia non-extreme global roll; Black Forest clearing/forest passes; mirrored cost-grown footprints eroded inward into one-level eight-neighbour terraces, preserving a four-tile starting square; independent seed stream | Heights/counts/chances **owned** from `Arabia.rms` 265–278/897–925 and `Black_Forest.rms` 298–315; flat baseline 2 from help 30534, normalized to zero. **Chosen** growth/erosion, 100×100 quota scaling inherited from this generator, start protection and independent stream. Actual RMS spawn placeholders/biome-specific spawn elevation and engine `cleanElevation` are not reproduced; maxima are ceilings, not guaranteed peaks. Water remains flat; surveys are untouched; ordinary slopes retain existing traversal and LOS, cliffs require explicit geometry/obstructions | `mapgen.ts` `generateHills` | #134 |
| Stationary collision tie-break (through v15) | add a 1e-6-tile, entity-id/golden-angle perturbation to collision normals; contact distance remains the sum of unit radii | **chosen** numerical symmetry breaking for #83's reproduced arrival line, not DE formation geometry. Inspected owned `selection_group_def.json` (selection categories) and `hotkeys.json` (box/line/staggered/flank actions 84–87); neither specifies collision resolution. Uses existing DAT-backed radii and no simulation RNG; explicit formation slots remain unimplemented | `nav.ts` `separateUnits` | #83 |
| Remaining DAT movement/foundation/combat fields | audited values, not silently supported rules | `dead_fish.min_collision_size_multiplier`, general foundation terrain/rubble, armed-idle art, reaction flags, target-unit conversion modifiers, generic friendly-fire scaling and full 19-entry slope shapes remain unconsumed. Source values do not establish exact runtime semantics. Garrison/audio/terrain passability and plants have since gained consumers; see `docs/dat-field-audit.md` and `tools/README.md` for the current matrix and exceptions | importer/runtime audit only | #54 |
| Starting resources | 200 food / 200 wood / 100 gold / 200 stone | game setting (the reference's Standard); the DAT's `civs[1].resources[0..3]` are 0 | `data.ts` `rulesFromManifest` | #109 |
| Herdable claim rule | claimed by whoever comes within its line of sight | inferred rule; the distance is the DAT's `line_of_sight` (3) | `data.ts` `animal`, `game.ts` | — |
| Training beyond housing | paid queues may exceed the population cap; the active unit finishes at 100% and waits until its full population cost fits, then releases before the next entry trains | **inferred** engine timing from #143's reference behavior; housing message **owned** string 3005 (also 20607), production-halted strings 3075/3076 corroborate the state. Reuses the existing population-cap cue for a one-shot message and keeps the same message in the selected blocked producer's status; exact reference alert timing/layout not measured | `game.ts` `updateBuildingProduction`, `main.ts` | #143 |
| Drop-site acceptance | building resource sets and task-specific return-site lists come from worker DAT sites intersected with JSON worker/class/resource rows; a carried load retains its gathering task | **owned** `dropsites.json` plus `bird.drop_sites`/tasks; Gaia-only target classes come from the already imported resource rather than empty player DAT slots. Open/older manifests retain transcribed defaults. JSON target-state transitions are outside the current entity-state representation; imported `acceptsLivestock` is metadata, not livestock-delivery behavior. #136 separately implements AI sheep move orders to the TC, not an automatic simulator follow/delivery rule | `import_content.py` `import_drop_sites`, `data.ts`, `game.ts` `nearestDropSite` | #52/#136 |
| Speed / train / reload / frame defaults when a manifest field is absent | `?? 0.8`, `?? 25`, `?? 2`, `?? 10` | chosen; only reached when a manifest key is missing (`imported-rules.test.ts` holds the stated ones) | `data.ts` `rulesFromManifest` | — |
| Match-speed names and multipliers | Slow1.0 / Casual1.5 / Normal1.7 / Fast2.0; fresh local/pristine shared default index2 | Names **owned** strings13101/13126/13102/13103; nominal multipliers **measured** directly in native185872's game-clock overlay while using owned VK_ADD/VK_SUBTRACT bindings. Earlier20033–20036 "Default/Fast/Extra Fast" evidence was the **replay** hotkey group, not match presets. Numeric indices/multipliers are retained, so existing saved 1 remains 1.5 and is now labelled Casual. Current-build Game-pane reset displays Casual and reaches new editor tests; skirmish-lobby Reset instead selects Normal and launches a Normal1.7 match, supporting our fresh default for that path. Sustained current-build clock samples measure Slow1.000, Casual1.494, Fast2.000 and Normal1.628–1.667 depending on the sampled frame cap; these are observations, not replacement constants. Pinned runtime and native multiplayer defaults remain unverified; see `docs/speed-calibration.md`. Fast-forward 5×/10× are still project extensions; fixed 20Hz/replay state is unchanged | `main.ts`, `preferences.ts`, `shared/protocol.ts`, `tools/options_smoke.mts` | #280 |
| A foundation's line of sight | 0 | chosen against observed behaviour (issue #1); DAT has no construction-time LOS | `visibility.ts` | — |
| Conversion odds | uniform over the selected DAT task's window: ordinarily 5–9 s for units,15–25 s for buildings, plus defender adjustments | chosen shape; task endpoints and ranges owned; per-unit modifiers/resource 182 odds remain uncalibrated | `game.ts`, `monastery.ts` | #178 |
| Converted-unit stat inheritance | unit-local rules snapshot before ownership changes; stored HP/wounds persist; later research/promotions skip captures. Mobile passengers keep their owners and remain aboard, with ejection controlled by the carrier owner | **Owned legacy prose** (AoK p33), plus reference build 185872 visual measurements of infantry HP/attack/armour and recipient later research; mobile cargo rule **user-supplied 2026-09-30**. Economic/projectile/reconversion/building-cargo exceptions remain **inferred**. Synthetic outcomes, owned Loom combat/HP and JSON/replay verify implementation; no blanket DE parity claim | `game.ts` `updateConverter`, `rules.ts` `unitRulesForEntity`, `types.ts` | #178 (closed October 10; residuals inferred) |
| Blast falloff | none inside `blast_width` | chosen; DAT states no falloff | `game.ts` | — |
| Scorpion bolt travel and contact | swept circle, one hit per enemy, no friendly damage, full shooter attack on the intended target and projectile attacks on others; travels maximum range +3 | **inferred** engine interpretation of owned hit/vanish mode 1; extra three tiles and friendly immunity corroborated by [community Scorpion article](https://ageofempires.fandom.com/wiki/Scorpion_(Age_of_Empires_II)); radius, speed, primary/collateral attacks and upgrade effects owned | `game.ts` `releaseAttack`, `updateProjectiles` | #127 |
| Miss scatter, fallback rules only | 1 tile | chosen; imported units use `accuracy_dispersion` | `game.ts` `MISS_TILES` | — |
| Trade gold | `bird.work_rate` × travel seconds, capped at `resource_capacity`, paid on return | **chosen** formula. Owned legacy AoK p47/PDF50 establishes greater profit for longer routes, foreign counterparties, no stockpile goods consumed and banking at one's own market/dock; it does not establish the implemented equation, cap, distance metric or modern payout/rounding exceptions. See `docs/manual-audit.md` | `game.ts` | #128 |
| Trebuchet packed/unpacked pairing | named by hand (331 ↔ 42) | chosen; task 109 names no target unit | `data.ts` | — |
| Trebuchet deployed acquisition and ordered approach | idle packed engines stay packed; deployed engines fire at visible buildings in bounds; packed explicit attacks approach then set up; distant explicit targets trigger repacking | **Owned legacy prose**: AoK p81/PDF84 explicitly describes packed right-click approach/unpack/attack. Numeric ranges/clocks **owned** DAT331/42, including Japanese modifiers. **Observed visually on reference build 185872:** no idle packed deployment, deployed automatic house fire, nearer villager ignored, no repack for99game seconds after destruction. [Captures](siege-targeting-calibration.md). General building-only filtering, inherited 10-tick cadence (task109 wait3 remains uncalibrated), circular range tolerances, no automatic pursuit, target-loss/setup completion, move cancellation and manual hold **inferred** beyond these fixtures. [Contract](trebuchet-automation.md) | `game.ts`, `types.ts`; `trebuchet.test.ts`, `tools/trebuchet_smoke.mts` | #131/#259 |
| Farm re-sow from the mill/settlement | core `createGame`/`launchGame` off by default; fresh human launches enable it by default (`launchHumanGame`: solo P1, shared non-live P1/P2, shared restart); Mill/Settlement toggle remains opt-out; v19 (`controlFeelVersion: 1`) remembers a depleted plot on the banking farmer for up to 20 s of retry patience past corpse expiry | engine convenience; DAT gives the farm one build location. Core simulation stays off by default for replay/headless compatibility, while fresh human matches enable it as a Lab owner preference (#394); saved checkpoints, dev sessions and legacy matches are preserved untouched, and live-agent P2 stays unset. The 20 s fallow-plot retry ceiling (#410) is **chosen** so outer farms re-seed cleanly after long banking walks without idling permanently if another structure claims the ground | `game.ts`, `launch-game.ts`, `shared/server.ts`, `shared/match.ts`, `shared/client.ts`, `main.ts`, `cues.ts` | #321/#394/#410 |
| Farm reservation and overflow | current gather order reserves a farm across owners during travel and banking; surplus direct orders choose a visible free owned farm within 3×LOS of the clicked farm, otherwise idle; one participating builder becomes its farmer | single-worker limit **owned** (farm help string 26149); reservation lifetime, cross-owner arbitration, overflow search and deterministic first-worker/lowest-id legacy conflict resolution **inferred**. Stop/death/retasking releases the reservation; queued orders re-evaluate on execution. Automatic continuation and mill-completion assignment retain their own-farm policy; foreign capture requires an explicit target | `game.ts` `farmWorker`, `farmAvailable`, `nearbyFreeFarm` | #82/#156 |
| Abandoned enemy farms | villagers can gather completed, nonempty farms without an incumbent; transfer ownership on entering the existing gathering range; preserve crop, HP and maximum HP; credit worker's owner and reseed at that owner's expense | Permission and one-worker rule **owned** (26149); farmer 259 task 5 targets farm 50/class 49, but inspected fields do not define capture timing/arbitration. Capture by starting to gather is corroborated by the [community Farm reference](https://ageofempires.fandom.com/wiki/Farm_(Age_of_Empires_II)); exact contact timing, retained crop/HP and order-reservation policy are **inferred/chosen**, not native-runtime calibrated. No remote/hover ownership mutation; friendly incoming claimants prevent surplus workers attacking the still-foreign farm. Enemy occupied farms retain normal hostile targeting; fish-trap ownership policy unchanged | `game.ts`; `farm-claim.test.ts`, `farm_occupancy_smoke.mts` | #156 |
| Gathering after camp construction | participating lumber-camp builders choose trees; mining-camp builders choose nearest gold/stone; mill builders choose berries/free owned farms; queued orders take precedence | target categories checked against owned `resources/_common/dat/dropsites.json` (562/584/68; farms `worker_num: 0`); narrower mill policy **human-specified** in #79, not the full food drop-off list. Worker-centred nearest selection, existing visible 3×LOS bound, elbow-room filter, id tie-break and priority over adjacent same-kind construction **inferred**; no full reachability guarantee. Depletion audit (2027-01): the same gates bind every continuation search (`nextToWork`, solid `nextSolidNode`), and a candidate that leaves every line of sight between the working spot and the banking walk is *not* continued — the worker banks and parks honestly; visibility is currently-visible, not explored memory | `game.ts` `workAfterBuilding` | #79 |
| Fishing continuation | check clearance outside the entire resource footprint; after banking a vanished node's load, return to the ship's last working position before selecting visible fish | half-extents **owned**: DAT Gaia 458 deep fish 1×1, 69 shore fish 0.5×0.5; ship 13 collision 0.4×0.4, LOS 5, terrain row 13. Remembered-position return and existing visible 3×LOS search **inferred**; the ship's owned `bird.search_radius = 12` has not been established as this task's continuation radius. No unseen fish are selected and no global reachability guarantee is added | `game.ts` `hasElbowRoom`, `updateGatherer`; `types.ts` `fishingPosition` | #87 |
| Example AI construction continuity | do not retask active builders; houses/ranges fall back to the other existing building-position lists | **chosen** strategy, not an imported engine rule. #79 changed idle-worker timing and exposed abandoned foundations and exhausted position lists on seed 7; passive-opponent victory retains its 2400-second bound | `ai.ts`, `ai-construction.test.ts` | #79; related #146, #86 |
| AI recovery of paid house foundations | one replacement per unstaffed owned house, oldest id first; prefer idle villagers, then nearest gatherer with id tie-break; reserve assignments against the rest of the same decision and keep builders out of demolition | **chosen** strategy. Owned `ai/Promisory/buildings.per` lines 1284–1304 exclude active builders when placing another house and reassign builders to pending houses; lines 11916–11929 also assign house builders. These support reassignment but do not specify our selection policy. Observation v2 exposes own `buildTargetId` instead of guessing assignments from proximity. Presence of `buildProgress`, including a rounded 1, identifies unfinished foundations. Reachability of a still-assigned builder remains the navigation system's responsibility | `ai.ts`, `observe.ts`, `ai-house-recovery.test.ts` | #146 |
| AI mill redundancy and camp supply | scan known unserved nodes rather than stopping at the nearest served node; exclude fish from the land economy's mill targets; unfinished camps still block another placement, including rounded 100% foundations. Mills require supply outside the existing mill's 8-tile service bound plus the 4.5-tile maximum placement radius, and a snapped placement farther than 8 tiles from existing mills. Lumber/mining camps retain the shorter-walk criterion | **chosen** strategy implementing #147's human distinction between mills and potentially useful adjacent lumber/mining camps; reuses existing 8/4.5 constants, not an owned minimum-mill-distance rule. Owned `Promisory/buildings.per` 3899–3911 explicitly considers a second mill for additional/distant forage; 2032–2042 permits adjacent lumber dropsites. DAT mill 68 collision half-extent 1 confirms the 2×2 placement. Selection still uses known resource memory and centre distances, not path-cost or a full resource-cluster model | `ai.ts` `supply` and camp loop; `ai-camps.test.ts` | #147 |
| AI Feudal infrastructure reserve | reserve the next archery range's 175 wood, then blacksmith's 150, against extra camps/farms and archer training; housing, first drop sites and first farm remain available; release once both buildings exist | **chosen** strategy fixing #86's repeated small-purchase starvation, reusing existing building prices. Owned `Promisory/buildings.per` 11217–11239 explicitly targets and builds a blacksmith after a lumber camp; our reserve and exceptions are not an import of its goal system. Fresh imported seeds 1/7 now finish blacksmiths; seed 42 finishes a range and wins before its smith. Further building/unit policy remains #124 | `ai.ts`, `ai-military-buildings.test.ts` | #86 |
| Grove lumberjack relocation | an empty lumberjack on an unserved tree is retasked only to a served patch beyond the engine's villager continuation range (lineOfSight 4 × 3), whose saved loaded+empty bank trip exceeds the one-time walk, holding at least one full load; a tree the engine already moved that worker off is never re-proposed to it, recorded in a per-match ledger the policy owns | **chosen** strategy. The engine's automatic same-family continuation (`game.ts` `autoContinueRange`, #413) owns tree-to-tree walks inside one clump: a served tree within that range cannot hold a retask — the continuation walks the worker straight back, so the order only cleared the active route — and re-proposing an engine-rejected (crowded or sealed) tree cleared it every decision, measured on Arabia v5 seed 7 at exactly 5.0-second intervals over 204 identical orders (#420). Deliberate surplus retasks to another resource and idle assignment are unchanged; the frozen lock-step command trace replays byte-identically | `shared/grove/eco.ts`, `shared/grove/executor.ts`; `shared/grove/eco-wood-420.test.ts` | #420 |
| Example AI trebuchet finish | with10infantry/archer-line soldiers and known enemy buildings, prepare one castle from Castle Age; two non-food workers gather missing stone; reserve 200W/200G and a population slot from Imperial; cap4 engines including active castle training; visible building attacks and coordinate moves to memory | Quota/army prerequisite adapted from **owned** `Promisory/finaling.per`81–88; producer policy corroborated by `units.per`12145–12164.650S castle and 200W/200G engine are owned baseline budgets; actual public-command payment remains civilisation-specific. Worker choice, budget/placement integration, foundation recovery and target priorities **chosen**. Upgraded infantry/archers count and archer production follows upgrades. Staged paid end-to-end evidence, not natural-start balance parity. [Contract](trebuchet-automation.md) | `ai.ts`, `ai-siege.ts`, `ai-siege.test.ts` | #131/#124 |
| Repair targets beyond the class table (a farm) | repairs at the building rate | chosen | `game.ts` | — |
| `garrison_heal_rate` unit | hit points a second | inferred | `game.ts` | — |
| Briton relics | Gaia285 pickup → carrier 286 → monastery104, persisted identity, gold income and drop/death release | **Owned** monk 125 task 132 (target 285, result 286, range 0), carrier task 136 (target 104, result 125, range 1), Gaia285 HP30/radius0.5, resource 191=30, original relic/carry art. Per-minute interpretation, integer banking with persisted fraction, nearest non-full owned monastery, unchanged monk collider/stat snapshot, damage immunity and deterministic release point are **inferred** integration. Reuses public ungarrison; Drop Relic wording is owned40106/41106, icon/cell reuse and count/faith text are **chosen** UI. Transport sinking retains existing passenger-loss policy. No relic victory (#110) | `relics.ts`, `game.ts`, `sprites.ts`, `main.ts` | #130 |
| Briton monastery research consumers | Devotion/Faith delay enemy conversion, Theocracy spares other participants' faith, Illumination accelerates recharge, Block Printing extends actual conversion range, Herbal Medicine increases actual garrison healing | **Owned** effects 46/45 add 1/4 to178/179;494 sets 193;219 multiplies class 18 attribute 10 by1.875;220 adds 3 range;41 multiplies class 3/52 attribute108 by6. Monk reload 1.6 as faith points/sec over 100, additive seconds and participant charge policy are **inferred** engine semantics atop the existing uniform conversion window. `convertedRules` remains locked; player resources remain live. No new conversion permissions, chance or healing modifiers | `monastery.ts`, `rules.ts`, `import_content.py`; owned offered-tech assertions + outcome tests | #128 |
| Shared relic placement | Tiny Arabia 1 central + 2/player; Black Forest 2/player; Islands 2/player + 1 on land 20 | **Owned** numeric/flag contract in `refdata/relic-placement.json`, deterministically extracted by `tools/relic_reference.py` and compared with owned RMS by the import suite. Arabia BALANCED and BF PLAYER use `includes/relics.inc`; Islands uses `GeneratingObjects.inc` PER2PL and `Islands.rms` 2498–2507. Circular player distances for Arabia/BF, box distances for Islands and Arabia central; spacing, forest exclusion, edge margins, land-ID/zone clearance and Arabia `require_path` are enforced without distance relaxation. Forest means tree entities; heights are not cliffs, and cliff exclusion is vacuous until #134 supplies cliff entities. No fictitious standard-mode resource actor areas: 10102/10202/10302 are Empire Wars-only | `relic-placement.ts`, `tools/relic_reference.py` | #130 |
| RMS placement adapter | seeded scans over generated land IDs, independent relic RNG; generated metadata survives saves | **Inferred**, not exact DE RNG/placement parity: forest/actor radii use square tile masks; zone clearance checks the entire square (the prior algorithm read documents eight compass samples); central actor 2000 is the analytic union of radius 3 boxes about the radius0.20×map-side neutral marker region, rather than 2048 sampled placeholders. Central spacer 11500 uses actor 1500 radius 2 + spacer 26; player spacing uses box24. Closest-first sorting implements `find_closest`; Islands has no closest/circular flag. Arabia's uncarved dry base has one land zone; BF retains grown clearing IDs; resource islets retain 20/23. Exhausted constraints throw an explicit initialization error rather than silently dropping relics. **Native current-build185872 observation:** five distinct Tiny Arabia starts each have five relics; estimated distances/spacing/edge clearance are compatible with this policy, not proof of engine semantics. [Calibration](relic-placement-calibration.md) records25 positions,50 generated seeds, measurement error and unresolved boundaries; no runtime change | `relic-placement.ts`, `mapgen.ts` | #130 |
| Arabia start geometry prerequisite | tiny two-player radius drawn from 32–34%, rounded to tiles; existing horizontal mirroring retained | **Owned** `Arabia.rms` 832–838: `circle_radius rnd(32,34) 6`. **Chosen adapter** retains horizontal orientation, separate xorshift stream and omits variance 6 jitter. Previous quarter-width starts were 60 tiles apart: their 32-tile box exclusions leave no valid central tile inside the radius 24+actor 3 neutral area. Correcting the source radius changes opening layouts; distances were not weakened. Shore carving can expose a forest diagonal; the dry corner is filled without planting on a beach | `game.ts`, `mapgen.ts` | #130 |
| Authored-map relic fallback | five seeded, initially accessible relics on Windsor, Senlac and painted-proof | **Authored**, not native RMS behavior: these survey/proof boards have no patch-matched DE script. Uses public relic mechanics, free ground and reachability from at least one start, without imposing unrelated Arabia placement distances | `relic-placement.ts` | #130 |
| Unsupported relic thresholds | Non-stockpile technology costs disable automatic nodes; legacy automatic699–702 return no technology/effects | **Owned** resource 7 costs on699–702 are count prerequisites lost by old extraction. **Chosen fail-closed guard**, not implementation of Lithuanian bonuses or resource counters | `technologies.ts`, `import_content.py` | #130 |
| Market exchange / Guilds | public 100/500-unit buy/sell orders, shared prices, owner-specific researched fee, atomic rejection, JSON continuation and observation quotes | **Owned** resources 78=.3 and T15→effect 15 sets .15; localization41072–41078 specifies100/Shift500 and changing prices; hotkeys determine wood/food/stone cells 7–9/12–14. **Owned legacy prose**, AoK pp46–47, establishes all-player shared prices updated after each transaction. Initial bases 100 wood/food,130 stone; ±3/lot,20–10000 bounds and ceiling buy/floor sell remain **inferred**, not DAT values or measured DE parity. The manual's sell-wood 70 is an example, not an initial table. [Audit](shared-reference-audit.md) lists inspected resource/AI/docs sources | `market.ts`, `main.ts`, observation v6 | #128/#179 |
| Tribute / Coinage / Banking | full recipient credit; same-resource sender fee; completed sender market; four-resource atomic confirmation and execution-time CTRL-all | **Owned** resource 46=.3, T23→effect 23=.2, T17→effect 17=0; localization30353–30356 states 100/Shift500/CTRL-all and same-resource fee. **Inferred integration**: ceiling fee on each resource total; CTRL-all is the maximum integer gift affordable including that fee (an indivisible remainder may remain); pending drafts reserve no simulation stock. One public `tribute-batch` validates all resources and current market/research/stock before paying; old single-resource commands remain valid. No trade-cart income change | `market.ts`, `schemas/command.schema.json` | #128/#179/#138 |
| Two-player diplomacy dialog | enabled native menu button and market entry, player/civilisation/stance rows, tribute buttons, Clear/OK/Cancel, keyboard-modal lifecycle and read-only replay | **Owned** `widgetui/diplomacy.json`, WPFG `dialog/dialogdiplomacy.xaml` and `SystemResourcesDiplomacyItem.xaml`: imported columns, row height, fonts, button dimensions and 16 original tribute icon states; existing owned nine-slice/button theme. **Chosen two-player adaptation** reduces eight player rows to two and retains fixed opposing teams: Ally/Neutral/Enemy and Allied Victory are disabled, Lock Teams is shown checked. Unlocked relations/cooperative victory are not offered. Right-click subtract 100/Shift500 and Ctrl-right clear interpret the owned right-mouse-sensitive buttons; exact subtraction runtime behavior, two-row vertical compaction and modal dimmer remain inferred. No native slider exists in this inspected template | `view/diplomacy.ts`, `hud.ts`, `import_feedback.py`, `main.ts` | #138 |
| Random-map Spies | live 200-gold-per-enemy-villager cost at command acceptance, HUD and observations; includes garrisoned living villagers; completed research shares all enemy unit/building LoS while keeping orders/queues private | **Owned** T408→effect 420 sets resource 183=1, base cost 200/research1s/castle 82/slot 14; help28408 states the per-villager formula, enemy sight and locked-team ally exclusion. Current1v1 has no allied players. Zero villagers means zero price; no additional engine cap is inferred. Permanent research uses the existing journal; Regicide blocks both purchase and its visibility consumer (owned T117 is named Disable Spies, Regicide only) | `technologies.ts`, `visibility.ts`, `main.ts`, observation v7 | #179 |
| Regicide King | one King434/player, 75HP, speed 1.32, LOS6, radius.3, unarmed/untrainable, conversion immune, asks before Delete; original idle/walk/death/decay/icon 48/voice for Britons and Franks | Stats, no attacks, train location−1 and hero_mode34 **owned**. Original King garrison graphic is−1; sheltering uses the already imported Castle/TC occupancy flag. Task3 targets transport 20/building 3; mapping King class 59 to civilian garrison mask 1 is **inferred**. Explicit move/stop/shelter controls are supported; extra task 109 (auto-search1/wait 3, unnamed by the inspected XS enum) and Guard13 are not newly interpreted | `data.ts`, `game.ts`, `import-spec.json`, `import_content.py` | #240 |
| Regicide starting actors | ten villagers and a free Castle/player; modern King nearest 5, Castle within circular 13 with zone 4/forest 3/edge 4; Arabia centre-facing, Black Forest edge-facing; Islands7 extra villagers at box6, King box6–8, Castle box10 | **Owned** narrow contract `refdata/regicide.json`, extracted by `tools/regicide_reference.py` from `includes/regicide.inc`, `villagers.inc`, Black Forest REGICIDE_BACKWARD and Islands GNR_REGICIDECLASSIC. **Inferred adapter** uses integer candidates, independent xorshift tie rolls, simplified actor exclusion/footprints and existing land IDs, before opening resources. Cliff distances 1/3 are retained but vacuous without cliff entities; height is not a cliff. Authored survey maps choose nearest legal starts, not native RMS policy. Starting stockpiles inherit the existing random-map preset: selected RMS has no override, DAT91–94 are zero modifiers; exact native Regicide preset remains unverified | `regicide.ts`, `mapgen.ts`, `game.ts` | #240/#134 |
| Royal loss and immunity in carriers | scan living Kings recursively at carrier positions; loss of all own Kings ends Regicide even if other units survive; a razed building may release its King, a sunk transport loses cargo; simultaneous losses draw | Royal-loss condition **owned** strings13081/30171/9846. Mobile passengers retain their owners under the **user-supplied 2026-09-30** rule, including Kings and their nested carriers. Recursive survival/position accounting and end-of-tick simultaneous draw are **inferred integration**. Population follows each living unit's owner through nested cargo. Ordinary conquest tie policy is unchanged. Draw has an explicit protocol/state flag; HUD uses owned Game over wording plus authored simultaneous-loss explanation rather than declaring one player victorious | `regicide.ts`, `game.ts`, `rules.ts`, runner/protocol/HUD | #240/#178 |
| Regicide Treason | immediate400 gold/use from an owned completed Castle, repeatable, separate temporary King-position channel; no research journal/queue or normal fog reveal; live positions follow garrison/transport carriers | **Owned** localization28408/40112/41112:400 per use, enemy Kings to team, few seconds, flashing minimap X; T117 disables permanent Spies408 in Regicide. **Inferred** ten simulation seconds, refreshing from latest paid use, live rather than frozen positions, half-second blink, ten-backing-pixel X/line width2, completed-Castle availability without age/busy-research gating, and reuse of408's icon 19/slot 14. Current locked two-player teams contain one player each. Lifetime, presentation and action availability are not claimed as measured DE parity | `regicide.ts`, `minimap.ts`, `main.ts`, observation v7 | #240 |
| Siphons charge | Fire Galley/Fire Ship/Fast Fire Ship and Chinese Dragon Ship1302 mode 6/event 0/target 64; ready normal attacks against non-buildings release one additional explosive projectile in new matches; one charge recovers at .04/s and keeps its reservoir through conversion/saves | **Owned** T909/effect 915 sets attributes62=6,59=1 on1103/529/532/1302; University209,45s,100 food/175 gold. Creatable fields name projectile2629: speed 3, blast.5/level 2, its own class attacks; smart mode 1, arc.45, vanish mode 2. Tracking677→graphic 3823 names `flamethrower_flame`; dying graphic12726 names `impact_grenade` (85 original frames 90–174,1.5s,scale.2). **Native on reference build 185872**: Dock attacks retain charge, Transport attacks spend it; owner-authorized building-category exclusion, not a decoded target64 mask (see #242 calibration above). Recordingv7/state `siphonsVersion:1` selects the exclusion; v1–v6 replay/marker-less snapshots retain charged building attacks. Full initial charge, one extra projectile per ready normal swing, land-target eligibility, no repeated damaging ticks during the retained impact, and ordinary blast friendly-fire remain **inferred bounded engine semantics**, not a general charge engine or full runtime calibration. Original impact art expires on saved simulation time; relics are immune to splash | `fire-charge.ts`, `game.ts`, `sprites.ts`, `tools/naval.py` | #179/#242 |
| Garrison firepower and volley resolution | positive firepower multiplies ranged DPS; a negative value adds its magnitude as flat DPS (villager −2.5 → 2.5 DPS); sum contributions, divide by the researched building's pierce DPS, floor and cap; an absent primary projectile consumes neither the nominal base arrow nor its maximum slot | signed field **owned**; sign meaning **community-documented** in [UGC attribute 130](https://ugc.aoe2.rocks/general/attributes/attributes/#130-garrison-firepower). Ranged-DPS basis, flooring and absent-primary slot interpretation **inferred** engine integration, tested through actual released volleys. Replaces the old fixed-one-arrow treatment; not claimed as a patch-matched runtime measurement | `game.ts` `volleyArrows` | #137 |
| Town bell recall and return | nearest eligible owned villagers first, stable ID ties, up to free TC capacity minus incoming garrison reservations; remember interrupted order/queue, bank carried loads on entry, restore work on bell release; newer orders cancel the remembered task; newly trained villagers shelter while the bell rings | toggle/return behavior **owned** help 41111, button actions 163/165 at zero-based sequence 14 → cell 15/B with icons 49/61 (#245); cue aliases `townbell_start/stop` **owned**. Global nearest-worker selection with no radius cutoff, reservation policy, preserving manually sheltered units and new-villager handling **chosen/inferred**; exact DE bell search radius/overflow routing is not stated by inspected files | `game.ts`, `main.ts`, observation v5 | #137 |
| Production and ram shelter | self-rally holds trainees; type-0 producers refuse returning units; overflow emerges outside. Rams carry infantry/villagers, reject archers/cavalry, unload to passable land and release on destruction where possible | self-rally **owned** help 4944; production capacity 10/type 0, ram 35/422 capacity 6 **owned**. Filtering/egress **inferred/chosen**; live crew constants and their remaining calibration caveat are recorded above | `data.ts`, `game.ts` | #137/#161 |
| Garrison categories by DAT class | editor table | chosen | `game.ts` `GARRISON_CATEGORY` | — |
| Shift-click queue count | 5 | inferred (the reference's count); `hotkeys.json` binds nothing | `main.ts` | — |
| Shift-click route: an unshifted order or Stop clears the route | rule | inferred | `game.ts` | — |
| Delete confirmation | `hero_mode` bit 32 | owned (corrected from "buildings ask") | `data.ts` | — |
| Auto-continue bound | 3 × line of sight, visible only | chosen; the human asked for "approximately their line of sight" | `game.ts` | — |
| Carcass food spoilage | sheep/deer lose 0.25 food/s, boar 0.4 after death, independent of gathering; fractional progress removes whole food units | rates **owned**: live Gaia DAT units 594/65/48 `resource_decay`, distinct from dead-unit type-12 lifetime. Whole-food accounting and starting decay immediately on death **chosen** integration with integer gathering. Corpse remains edible until empty; existing corpse visual lifetime remains separate | `import_content.py`, `data.ts`, `game.ts` | #85 |
| Coordinated herd feeding | AI chooses one known edible animal: carcass first, then an already assigned animal, then nearest home/id; automatic same-kind continuation prefers carcasses and already assigned animals within its existing visible bound | **human-requested** one-at-a-time policy in #85. Owned `Promisory/gatherers.per` 3753–3812 tracks current/next livestock and directs 1–7 shepherds to current livestock (8+ may use next); our single-target policy, rankings and corpse observation v4 are **chosen**, not a full import of that strategy. Own gather target IDs are public only to their owner | `ai.ts`, `observe.ts`, `game.ts` `nextToWork` | #85 |
| Claimed sheep and AI herding | human-controlled sheep keep ordinary orders; AI moves idle owned sheep to a completed TC before assigning shepherds | User clarified “bring sheep to TC”, not automatic discoverer-following. Owned `Promisory/gatherers.per`3637–3733 issues explicit livestock moves; legacy AoK Manual pp10/25 describes moving sheep to food drops. Earlier “reference follows” claim was unsupported (automatic scout-following is documented for AoE4). TC-centre target,2.5-tile readiness radius, idle-only sheep commands and redirecting old shepherd assignments away from incoming livestock are **chosen strategy**. Existing carcasses stay first; no simulator claim/follow rules or human orders changed | `ai.ts`, `ai-herding.test.ts`, `herd_food_smoke.mts` | #136 |
| Corpse window, fallback rules only | 3 s | chosen | `game.ts` | — |
| Animal think interval | 5 ticks | chosen | `game.ts` `ANIMAL_INTERVAL` | — |
| Engagement tolerances | `radius + 1.6`, margins 0.15-0.4, spawn ring +0.2, node pop ≤ 0.12 | chosen | `game.ts` | — |
| Villager task gathering | hunter 0.41/35, farmer 0.53/10, shepherd 0.33/10, forager 0.31/10, fisher 0.43/10, lumberjack 0.39/10, gold miner 0.38/10, stone miner 0.36/10 (rate/capacity); each variant's technology effects | **owned** DAT `bird.work_rate`/`resource_capacity` on 122/259/592/120/56/123/579/124, already published as `villager-*.gather`; open fallback copies these numbers. Heavy Plow gives farmer +1 capacity; Wheel Barrow's patch-specific class-4 multiplier is **1.2695**, Hand Cart's 1.5. Whole-resource collection rounds fractional capacity upward: Viking forager full-load/first-bank13/20 **observed visually on current185872, not pinned48987** ([evidence](vikings-calibration.md#optional-forager-check)); generalized integer storage remains **inferred**. Switching tasks uses the new target's capacity and banks an overfull load first (**inferred**). A carried load remembers its task if its source disappears; legacy loads lacking both source and task default to forager | `data.ts` `villagerGather`, `game.ts` `rateOn`/`holdOf` | #132/#301 |
| Technology prerequisites and automatic bonuses | full nonnegative DAT prerequisite IDs plus `required_tech_count`; foreign/disabled alternatives remain unsatisfied. Completed buildings supply `building.tech_id`. Initial tree/team effects and eligible locationless/free research activate once in completion order, without an extra research-location building gate | gates, IDs, costs, amounts and triggers **owned**. **Measured on reference build 185872:** newly paid Feudal Frankish farm without a Mill retains243food, versus Briton165+10 carried=175; Castle Teutons fire at an adjacent ram without University and heal faster without Monastery than Dark controls, with no editor-start food deduction. Applying this to remaining zero-time technologies, fixed-point activation order and historical building-trigger persistence remain **inferred engine semantics**; live age-up accounting remains open. Positive counts with empty lists remain blocked. Legacy manifests retain their former all-listed path | `import_content.py`, `technologies.ts`, `game.ts`; [contract](civilization-bonuses.md), [native evidence](free-research-calibration.md) | #123/#129/#179/#180/#254 |
| Bonus prices and production | cost effects in completion order, each rounded from its float32 result to nearest whole resource (half up); production/research advances by building work rate | multipliers **owned**: TC wood ×0.5; castle ×0.85 then ×0.882353; range work ×1.1. **Measured on reference build 185872:** Viking ship and Gothic infantry payments support per-effect rather than final-only rounding ([evidence](vikings-calibration.md)). Float32/internal arithmetic, other combinations and tick quantization remain **inferred**. TC wood138 and castle stone553/488 remain implementation outcomes, not native measurements. Existing HP policy adds max-HP delta preserving absolute damage; converted entities skip bulk HP/upgrades | `rules.ts`, `game.ts` | #123/#178/#301 |
| Bonus scope and remaining effects | current 1v1 applies each player's own team effect; unsupported commands/attributes remain diagnostic. No allied teams, timed locationless research or general enable/disable-unit effect execution | **owned** commands retained; range/sight, gathering, production, prices, cavalry HP, building age baselines, relic income and the documented monastery/market/Spies resources have consumers. This is not a general all-civilisation effect engine | `civilizationBonuses.nodes`, `import_content.py` | #123/#128/#126/#130/#180 |
| Remaining attribute coverage | 23 limits combat acquisition and 130 modifies actual garrison firepower; generic 48/49 and noncombat automatic-search semantics remain diagnostic or outside the implemented consumers | owned fields; consumer scope explicit rather than treating decoder recognition as completeness | `rules.ts`, `game.ts`, manifest `unmodelled` | #128 |
| Named player-attribute coverage | all named DAT initial values plus resource 29 imported; research consumers include farm food, repair, relic gold, conversion permissions/resistance/Heresy/Theocracy, healing range, hunting productivity, population ceiling, Spies, market and tribute fees. Other resource effects remain unmodelled; initial food/population/score entries are not live counters | names/indices **owned** from XS, with29 identified by owned localization15029; values **owned** from configured civ. Lower-first-letter keys, legacy `FarmFood` → `farmFoodAmount` and numeric `resource-29` are schema conventions | `import_content.py`, `rules.ts`, `monastery.ts`, `relics.ts`, `market.ts` | #53/#128/#130/#182 |
| Skipped technologies | not researchable, reason each | owned | manifest `skippedTechnologies` | #128, #97 |
| Building age and paid upgrades | stable age variants select HP/armour/LOS; paid tower/wall/gate upgrades replace kind, retaining damage and scaling foundation gains by built fraction | baselines, IDs, costs/gates/armour **owned**; absolute damage retention, fractional foundation scaling and shared gate HP **inferred**. Generic sole-age rows 71/72 normalize into baselines with `includedTechs` preventing graph reapplication; source float precision retained | `tools/buildings.py`, `rules.ts`, `game.ts`; building contract | #126/#179/#180 |
| Gate topology, state and art | stone/fortified four-tile construction with two-tile doorway and solid posts; two axes preserved by upgrade. Palisade/stone/fortified gates carry checksum-visible `closed/open/blocked` state, shared physical collision and matching imported pose. Owner routes may approach a closed uncontested gate; enemy doorway contact closes it for everybody | geometry, links and graphics **owned**: DAT789↔790,793↔794,64↔78 change obstruction type 2↔0; inspected gate tasks are empty and poses have one frame/zero duration. Help41104 supports automatic owner opening; AI constants identify closed/open units. **Observed visually on reference build 185872:** palisade and stone open during owner passage and shut with owner still nearby; stone stays open for a stationary owner in the doorway. Editor screen-horizontal palisade placement succeeds. These challenge, but do not replace, the **inferred** 2.5-tile centre-box owner range. Enemy doorway-half-extents-plus-radius contact, enemy precedence, neutral exclusion, instantaneous pre-movement-tick transitions, no close delay, shared HP and missing legacy state treated as closed remain **inferred**. Exact tile boundaries/delay, controlled enemy/allied/Gaia cases and diagonal construction/passage remain open; [partial native evidence and rejected attempts](gate-calibration.md) | `gates.ts`, `nav.ts`, `game.ts`, `sprites.ts`; `gates.test.ts`, `tools/gates_smoke.mts` | #133 |
| Stone/fortified wall frames | x=0, y=1, post/junction=2, horizontal/vertical screen diagonals=3/4 | **Measured** by composing owned x2 frames at hotspots divided by scale (`tools/probes/building_wall_art.py`). Neighbour-footprint junction selection **inferred**; palisades keep their separate mapping | `sprites.ts` `wallShape` | #126 roster slice |
| Mirror-symmetric board | exact mirror | chosen divergence; the paired batch rests on it | `mapgen.ts` | — |
| Land versus terrain clumping defaults | omitted land factors use 8 for player lands and resource islets; terrain/elevation growth retains 20; explicit factors are preserved | **Owned** TC Random Map Scripting Guide LAND/TERRAIN_GENERATION definitions. Its historical land range 1–15 is not imposed on modern RMS, which explicitly uses 22 for Islands homes. The shared cost-growth/phase adapter remains reconstructed; guide contract comparison and source hash are in `docs/map-generation-design.md` | `mapgen.ts`, `mapgen-defaults.test.ts` | #56 |
| Candidate spacing enforcement | live exclusion masks for forest/pond seed scans and opening-group anchors; reserve after accepted placement | Fixes array reassignment during `for…of`. Preserves existing **inferred** square geometry: exclude only when both axis distances are strictly below the margin; exact boundary allowed. Existing spacing values, scan order and mirroring remain; no new native-RMS parity claim. Seeds now produce different woods/resources where exclusions previously failed; depleted candidate bands stop without violating spacing | `mapgen.ts`, `mapgen-spacing.test.ts`; private before/after browser comparisons | #90 |
| Black Forest v4 | Paired rotated starts, weighted lanes, forest/ground variants, up to five starting trees, optional ponds and shore fish | **Owned** `Black_Forest.rms` 185872 (SHA256 `84c8adf1844cccd1687691d9d75eb77fe24d551dc5ea4420fbf30ad82ebf7482`): random placement, 50% pond branch, 48 tiles per clump before cleaning, spacing 1, clumping 15, terrain passes, forest costs 6/8/6, two neritic passes; `includes/stragglers.inc`. **Adapter:** only the Europe temperate terrain subset; constrained uniform start and 180° pairing, inherited land/relief and opening resources (not native bonus resources, seasons or wildlife), growth masks, four-way routing over forest and spawn costs with reflected 3-wide clearance, ponds in the 14–26 square band after routing, existing beach 2 rather than theme 52, home-facing cardinal fish banks and square actor exclusion. When space runs out, keep legal tree pairs and omit both ponds if a complete clump cannot fit. Not native RNG, placement distribution, mask or actor-area parity. The old seed 7 far-gold shortfall is historical. Fresh Black Forest starts and format 15 records explicitly carry generation 4. Without that marker, formats 12–15 and old spectator starts retain v3; earlier recordings keep their original dispatch. | `mapgen.ts`, `game.ts`, `replay.ts`, `black-forest-v4.test.ts`, `black-forest-pond-play.test.ts` | #366 |
| Straggler clearance, neutral wood counts | scaled from the script | chosen | `mapgen.ts` | — |
| Water-masking depth chain | applied as the converged rule (shallow ≤ 5 tiles) | chosen; the include grows clumps | `mapgen.ts` | #95 |
| Single land tiles at sea | dropped | chosen (no RMS evidence) | `mapgen.ts` | — |
| Beach sweep | every land tile with open water among eight neighbours becomes Beach | **inferred**; scripts confirm only that the engine does a sweep | `mapgen.ts` | #113 |
| Dock placement | reaches the water and touches the land | inferred | `game.ts` `placementLegal` | — |
| Naval roster and research | current Britons galley/fire/demolition/hulk lines, Cannon Galleon, transport and trade cog; no unavailable Carrack/Elite Cannon Galleon | **owned** DAT and `CivTechTrees/BRITONS.json`; shared researches 34/35, including automatic children 911/246 with sole prerequisite 35; cannon unit prerequisite 47. Normal projectile/volley attack timing uses existing simulation rules; the Hulk's negative class-21 attack subtracts before the minimum damage (**inferred** arithmetic, not a reference damage measurement) | `tools/naval.py`, `import_content.py`, `data.ts`, `game.ts` | #97 |
| Ship composites and fire shot | flatten owned file-bearing hull/sail deltas in layer order with their own frame clocks, offsets and colour/shadow/outline masks; file-less fire projectile 676 uses `flamethrower_flame` | composite graphics **owned**, including placeholder W/X and file-less SLP -1 parents; underwater alpha from owned palette. Flame atlas/29 frames/scale endpoints **owned**; binding to projectile 676, mean start scale and one puff per projectile with flight-normalized animation **inferred**, not the closed engine's emitter. Hull occlusion decides the whole ship's contour | `naval.py`, `sprites.ts` | #97 |
| Demolition detonation | contact attack or lethal damage detonates once at the DAT radius; enemy units/buildings take full shared-class damage; friendly units are spared; deletion does not detonate | radius/attacks and self-destruction wording **owned**; interpretation of blast level 66 as low-bit level 2, full damage without falloff, death-trigger/friendly-fire rules **inferred** | `game.ts` `kill`, `applyBlast` | #97 |
| Transport boarding/unloading | capacity includes each carried unit and its nested passengers; rechecked on arrival, owner HUD/observation use the same count. Board at interaction range, preserve loads/population; Unload selects a shore, retains cargo offshore or when blocked; cargo is lost on sinking. Conversion leaves cargo aboard with original owners; only the carrier owner can unload it | capacity and load/unload action **owned** unit 545/help26443; unload strings 3053/4107, definitive hotkey Q. TC Manual p8/PDF10 explicitly counts ram passengers as well as the ram. #251 fixes the reproduced26-in20 undercount; legacy over-capacity saves retain cargo but admit no further boarders, a **chosen** compatibility policy. Captured carriers use their stored capacity. Mobile conversion retention/authority **user-supplied 2026-09-30**; adjacent landing samples (32 angles at carrier radius + passenger radius +0.6), eligibility, cargo loss and targeting-path semantics remain **inferred** | `garrison.ts`, `game.ts`, `observe.ts`, `main.ts` | #97/#251/#178 |
| Fish Trap economy | ship-built water-only trap, 100 wood, 700 food, one reserved fishing ship, manual rebuilding on depletion; ship's 0.24/s × task factor 1.45, dock drop-off | cost, resource 88, builder 13, task factor **owned**. Build duration derived as DAT 40 / (0.24 × build task 3.57); applying that work-rate interpretation and the existing multi-builder rule, exclusive reservation, open-water placement and no automatic reseed **inferred**. Fishing Lines/Gillnets affect collection/carry; construction uses the imported baseline duration | `import_content.py`, `game.ts` | #97 |
| Trade Cog income | dock-to-foreign-dock round trips, 0.375375 per travel second, capacity 200 | work rate/capacity/dock target **owned**; travel-time income reuses the existing trade-cart approximation rather than reproducing DE's distance formula | `game.ts` `updateTrader` | #97 |
| A ship is afloat or nowhere; final approach slides along the bank | rule | inferred from the table's shape | `game.ts` `groundAllows`, `moveTowardOnGround` | — |
| Placement-side neighbourhood | any of the eight neighbouring tiles satisfies the DAT's `placement_side_terrain` alternatives | inferred engine interpretation; the shore fish's beach IDs 2/35 are owned | `mapgen.ts` `dealFish` | #145 |
| Islands resource islets | tiny-map lands 20/23, zones 56/57, 1% each; gold 2×3 on20, stone 2 on23; fifth relic on20 | **Owned** `Islands.rms` 121–147,2498–2558: exactly **two** tiny-map islets (21/22/24 belong to larger branches), borders 30%, fuzz 10, avoidance 7. **Inferred adapter** reserves connected islets before mirrored home growth, selects centres furthest from starts with seeded tie order, uses square base_size3 (omitted RMS engine default from earlier algorithm read), existing cost growth/default clumping and cleaning. This differs from native land-phase order/RNG, but retains quotas, named IDs and water separation. Fish now use global Gaia candidate scans, including both unpaired islet coasts; see the Islands fish section above for remaining season/distance inferences. | `mapgen.ts`, `refdata/relic-placement.json` | #130/#274 |
| Black Forest clearing quota | 44% of actual map area shared across players, not a fixed1580/player | **Owned185872** `Black_Forest.rms` create_player_lands: land_percent44, base_size14, clumping10, avoidance6. **Compatibility:** new match format12 selects `mapgenVersion:3`; pre-v12 recordings and marker-less generation use the complete source-attributed48987 land parameters in `black-forest-48987.json` (clumping2), before RNG/terrain generation. Snapshots retain their existing board/marker; restarts create current games. Explicit pre-v10 spawn callers that omit the map policy retain the prior generation ceiling2; explicit generation3 remains independent of spawn policy. Both data contracts have owned-source checks; frozen legacy hashes are unchanged. At120×120 quota is3168/player before cleaning.185872 also removes `set_circular_base`; the inherited circular stamp, mirrored growth/road and native default-base geometry remain an **inferred adapter**, not claimed native185872 shape parity (#130). The old half-size quota made source24-tile relic constraints infeasible | `mapgen.ts`, `game.ts`, `replay.ts`, `refdata/relic-placement.json`, `refdata/black-forest-48987.json` | #130/#324 |
| The AI never orders a villager onto a boar | rule | chosen (deliberate) | `ai.ts` | — |
| AI tuning constants | `ARMY_BEFORE_AGE`, `FARM_SPOTS`, camp costs… | chosen; strategy, not fidelity | `ai.ts` | #124 |
| The wonder wins nothing | current staged placeholder | human approved cosmetic first, then a reference countdown after settings; settings now exist, but exact map-size defaults/query-clock conversion remain unverified after the DAT task 120/manual/strings/AI read recorded on #110 | `game.ts` | #110 |
| The 2026-08-28 UTC genie-rms read | algorithm understanding only; original project implementation written fresh as declared in the contemporary trace | Historical GitHub licence result `GPL-3.0`; inspected Land/Terrain/Objects/Elevation generators, Map cleaning, CRandom, Module/StackNode and script examples on upstream `master`. Exact upstream revision was not retained. Design/implementation sessions, successful versus failed reads, UTC/BST dates and commit `fbd277a` are reconstructed in `docs/genie-rms-provenance.md`. No runtime dependency or vendored upstream files; not a new source-similarity audit. Owned-guide precedence remains #56 | `mapgen.ts`; policy #112 | #142, recorded |

## View

| What | Shipped as | Source | Where | Issue |
|---|---|---|---|---|
| Sprite page residency | VRAM-aware soft budget — 2 GiB on high-VRAM hardware GPUs (1 GiB base default), 512 MiB on software/low-memory adapters — 60 s warm grace, 120 s idle expiry, 1 s sweep; scene requests override the budget, terrain/water pinned | **chosen** application memory policy, not DE runtime constants. #170's normal-gathering soak increased grace from 10 s: 586 → 44 evictions over seven-minute windows, at 1,051 → 1,459 MiB resident sprite data. Owned x2 dimensions supply byte estimates. Off-camera and remembered art remain active. Living units hold their previous complete pose during cold frame loads (#287); retained locomotion follows position/elevation/depth, stationary poses hold their anchor (#381). First appearance waits for body, colour, shadow and composite layers together. This is a **chosen** asynchronous presentation policy, not an inferred native animation rule; owned frame timing continues and optional contours load independently. Other expired art may be absent during PNG reload. BC4 shadow/damage sheets now upload compressed (#163's Wave 1 rollout, #438); colour pages remain PNG | `sprite-residency.ts`, `sprites.ts`, `assets.ts` | #152, #170, #287, #438 |
| Order-flash cadence and colour | 0.2 s on/off for 1.2 s, marker colour | chosen; `unit_selection_color_1/2` hold palette 0, no widget | `main.ts` `ORDER_FLASH_*` | — |
| Occlusion contour threshold | ≥ half the sprite's box covered | chosen (stands in for the per-pixel test) | `sprites.ts` `HIDDEN_FRACTION` | — |
| World render-pass ordering | existing pass bases with each old within-pass depth/piece key mapped by `k / (1 + abs(k))`; bodies/scatter, projectiles, contours and rally flags cannot cross into other passes or placement overlays | **chosen** rendering implementation, extending the existing ground-layer policy rather than recovering the DE compositor. Relative body/piece ordering is preserved; piece offsets belong inside the bounded key. Near/far owned readbacks agree (321 Galley / 147 villager blue pixels), placement overlays cover every opaque contour sample, camera round trips and fog checks pass | `render-order.ts`, `sprites.ts`, `scatter.ts`; full reference compositor remains #149 | #238 |
| Context cursor bindings | owned native CUR files, actual header dimensions/hotspots; bindings follow the first selected unit's pure order plan, defensive targeting or a producer's rally command. Build/repair/unload modes take precedence; unsupported repair targets use CSS `not-allowed` | images/hotspots **owned** from `resources/_common/cursors`; selecting the `32x32` filename family and mapping current actions/group priority are **inferred** integration, not a recovered DE cursor-state table. `flag32x32.cur` is actually 48×48 with hotspot (9,43); convert is (15,15). Missing assets use the ordinary CSS cursor | `import_ui.py`, `view/cursors.ts`, `game.ts` `resolveUnitOrder`/`planContextCommand`, `main.ts` | #51 |
| Remembered Gaia interaction | hover/picking/selection read last-seen positions and metadata instead of hidden live objects; a vanished remembered target falls back to moving to the clicked last-seen location | **chosen** integration with existing authoritative visibility/memory; prevents the old picker bypass for unseen Gaia from leaking through new cursor feedback. Stale-target movement is a project UX fallback, not a measured DE command-resolution rule | `view/selection.ts` `contextTargets`, `main.ts`, `game.ts` `applyCommand` | #51 |
| Selecting units over farms | left-click selects the nearest eligible living unit when the distance picker would otherwise choose a farm; context orders/cursors retain the crop target | Ability to manually select the villager is **human-requested** (#289). Farm-only priority is a **chosen** picking policy consistent with the ground patch under unit art, not a recovered native hit-test algorithm. Retains the existing radius-adjusted distance and 0.9-tile tolerance, visibility/interpolation, and distance-based carcass/ordinary-building picking. Owned and fallback browser clicks cover the villager, exposed field, Shift selection and right-click gathering | `view/selection.ts` `pickTarget`, `main.ts`, `tools/farm_selection_smoke.mts` | #289 |
| Sprite shadow profile/composition | imported Default `shadow_strength` (1.0), black `shadow_color`. Ground-casting sprite masks (buildings, trees, units, resources, ships, remembered fog snapshots, rally flags and scatter) accumulate transmission over ground before applying the owned clamp/double in sRGB | Profile and shader operation **owned**; working in sRGB **measured** on towers. Retaining source-over coverage accumulation and reusing Default for every biome are **inferred**. [Calibration and remaining overlap error](shadow-overlap-calibration.md#building-shadow-transfer-379). No separate TC, tree or unit multiplier | `building-shadows.ts`, `sprites.ts` `configureShadow`, `import_content.py` `shadow_profile` | #379, #395, #396, #149 |
| World terrain hillshade | `+dx-dy` over shared corner heights (`hill-light.ts`), applied to base terrain, blend overlays and draped sloped farms; flat-ground lighting stays invariant while single-level slopes produce ~0.24 linear-sRGB face contrast | Direction **human/reference-informed** by the 2026-09-22 editor capture and #417 playtest calibration. Owned `TerrainSolid_vs/ps` transform/sample the tile; `TerrainAttributes_ps` samples `g_LightmapTexture` into output zw, and `CombineTerrainSpriteSMP_ps` names base/ambient/diffuse lighting. Our vertex shade is not that lightmap/compositor. **Measured** normalized linear-sRGB 5×5 world crops across WebGL2 and WebGPU: face-pair contrast 0.2373–0.2406 on both fallback and imported terrain with flat ground unchanged | `hill-light.ts`, `world.ts` `createGround`, `tools/world_relief_smoke.mts` | #160, #417; full composite #149 |
| Selection outline width and colour, scene background | 2.5 px constant-width iso band (shared by square outlines and round rings, clamped on tiny rings below tip curvature radius), `0xf5f0dc`, `0x000000` (matching unexplored shroud) | chosen | `main.ts`, `world.ts` | #377, #403 |
| Round selection ring radius | DAT `selection.outline` half-extents (fallback `entity.radius`, 0.05-tile guard, no 0.4 floor) projected at `0.75 * TILE_W` horizontal / `TILE_H / TILE_W` vertical | outline radii **owned** from DAT `outline_size_x/_y` (fallback `entity.radius`); `0.75 * TILE_W` projection scale, band width and colour remain **chosen** approximations, not measured DE pixel parity | `main.ts`, `world.ts` | #377 |
| Damage soot curve | linear in hit points lost | chosen; the shader's curve is unread | `sprites.ts` | — |
| Which build targets take the seed-sowing graphic | the farm | inferred (engine rule) | `sprites.ts` | — |
| Resource cheat key | `Ctrl+Alt+R` adds 1000 of each resource to the local player; solo only | 1000 per resource matches AoE2's remembered `cheese steak jimmy's`/`lumberjack`/`robin hood`/`rock on` codes (**inferred**, not read from owned files). The key is **chosen**: every F-key and Alt+R are bound in the owned hotkey profiles, and there is no chat to type codes into (#138). Not in the protocol schema, so shared servers and agents reject it | `main.ts`, `game.ts` `cheat-resources` | — |
| Farm construction stages | under construction a farm shows `Farm Cnst1/2/3` (terrains 29/30/31, `g_fc1-3`) for build progress below 1/3, below 2/3 and the rest, then `Farm1` (7) | terrains and textures **owned**; the farm's `foundation_terrain_id` is 7 and the DAT gives no stage thresholds, so equal thirds are **inferred** | `sprites.ts` `farmTerrainSlot`, `import-spec.json` | #296 |
| Spent/fallow farm plots | harvest-depleted farms (`dead && hp > 0 && amount <= 0 && buildProgress === undefined`) keep a view-only fallow patch for 180 game seconds, drawing `farm-dead` (terrain 8, `g_fm2`) if imported or `farm-construction` (`g_fc1`) with dry-earth tint `0xc4c0b6` otherwise, and clearing when overlapped by a visible living building | DAT unit 357 (`FARM_D`) owns `foundation_terrain_id = 8` (`Farm2`, `g_fm2`, string 4711 `"Farm, Dead"`) and type-12 lifetime 180 s; because `farm-dead` is not yet in the deployed manifest, reusing `g_fc1` with tint `0xc4c0b6` and tracking the 180 s plot view-side (keeping simulation state, saves and replay checksums unchanged) is **chosen** | `view/fallow-farms.ts`, `view/sprites.ts`, `view/world.ts`, `main.ts` | #393 |
| Farm furrow pitch | `FARM_TILES_PER_SPAN = 10` (twelve furrows across) | **human** ("approx 12"); `terrain_dimensions` shown not to mean tiles per span | `world.ts` | — |
| Farm furrow orientation | quarter turn | human ("amend by 90 degrees"), retired by the handedness flip | `world.ts` | — |
| Fog edge softness | `FOG_EDGE_INNER/OUTER` 0.425/0.575 | chosen, then halved by eye | `world.ts` | — |
| Fog sampler | cubic B-spline | chosen; the shader names bilinear (pulls the contour inward a fraction of a tile) | `world.ts` | — |
| Fog levels | unseen 1.0, explored 0.5 | owned (`colorcorrection.json`); current-build native OFF is near black with postprocessing retained. [Native fog reference](fog-animation-reference.md) records ON/OFF colour/scale and restored settings; clouds were static in two running fixtures, so speed, direction and border animation remain uncalibrated. No runtime change | `world.ts` | #117 |
| Whole sprites at a fog boundary | ground fog below bodies; current visibility admits the whole sprite; last-seen sprites retain opaque silhouettes with RGB ×0.5; scenery obeys its anchor tile too | **human** comparison supplied for #88 shows whole trees over the ground contour; reusing Default's explored-ground multiplier for remembered sprites is **inferred**, pending the full reference compositor | `world.ts`, `sprites.ts` `dimFogSnapshot`, `scatter.ts` | #88, #149 |
| Blend shapes | all eight mapped land/farm/road/snow/ice/water families compose every configuration's window from the family's own authored fade ramp, plus its authored four-edge hole; each missing family falls back to classic diamond masks | **Owned:** `terrain/blends/*.png` red channel, with source hashes. **Measured:** each sheet fades along its borders; the top and left bands are complete fades, the bottom/right run off the sheet part-faded, so the published ramp is the mean of the two complete bands normalized (endpoints forced 0/1). **Inferred:** windows composed as edge fades `r(±u/±v)`, corner wedges = products of adjacent edge fades, configuration field = max over contributions, one window per neighbour-bit pattern; the classic per-column variant selection and corner suppression become redundant under the max. **Why:** the old hand-cut windows disagreed across shared edges — adjoining watershore 22/19 jumped 0.360 alpha and landland 22/8 jumped 0.359 at the same edge point (#320/#284's pale tile-grid seams), and a tile compositing an edge plus corner window disagreed with the union its neighbour presented. One world-anchored field per family closes every join: the blend-join test enumerates all 1969 adjoining two-sided boards × both edge orientations byte for byte, and the authored shore cuts (which stopped mid-fade, up to 15.2% exposed sand) are gone because every edge a water neighbour touches reads exactly 1.0. No synthetic noise, contrast gain or alpha remapping; the hole is published as authored because it meets only water. `TerrainBlend_vs` passes UVs through and does not establish the engine's own window UVs; source sampling is not DE parity; `herbwatershore`/`reserved` remain unmapped. See `terrain-blend-coverage.md` | `world.ts`, `assets.ts`, `blend-windows.ts`, `import_blends.py`, `tools/land_blend_smoke.mts`, `tools/shore_blend_smoke.mts` | #284/#320/#148/#116/#113 |
| Land crossings through the overlay masks, both ways | the higher terrain over the lower's tile at shape × its `overlay_mask_name`, and the lower back over the higher's tile the same way | **Owned:** `TerrainBlend_ps` uses an RGB lerp through `g_MaskTexture` at terrain UV and independent shape alpha. **Inferred:** texture-role assignments, the equivalent coverage model at overlaps, the reverse pass and land-on/water-off gating. **Sampler correction,2026-10-01:** reflection/instructions bind mask/blend through `sBilinear` s1 and terrain pictures through `sAnisotropic` s4; overlay masks now use anisotropy 1 rather than 16. The existing two-way-policy probe's error falls 0.030495→0.001896 without widening its limit. Exact mip/minification state and native junction ordering remain uncalibrated | `world.ts` `masked`, `assets.ts`; `terrain-blend-coverage.md` | #116 |
| Smooth shoreline water and two-way land crossings (#431) | a continuous tile-grid wet-coverage field (open water `1`, shallows `0.5`, dry land `0`) is sampled bilinearly and mapped to shoreline water opacity through `smoothstep(0.18, 0.72)`, cutting across protruding 0.25 diagonal shore corners and filling 0.75 recessed notches while leaving open-water interior unchanged; land overlays take complementary crossing weights `0.5 + 0.5 * (M_there - M_here)` (clamped), which sum to `1` at every pixel so constant masks such as `beach_soft.png` (149/255) show no straight tile-edge seam against grass or leaves | **Chosen** render constants atop the authored blend fade ramps (#320/#284): no synthetic noise, contrast gain or alpha remapping; the beach/grass joins measure `maxSeamExposure=0`. Native DE shoreline compositing remains uncalibrated (#149) | `world.ts` `shoreWaterAlpha`/`landCrossingWeight`, `world.test.ts` | #431 |
| Farm blend families and corners | select the receiving terrain pair's family, refresh moved previews, use native diagonal corner windows; classic fallback retains the side-only ring | Farm7/construction29 blend type 1 and absent overlay mask are **owned**. Pair-table use fixes confusing a terrain category with a family index (farm/grass uses 3, not watershore 1). Native25-tile versus classic 21-tile patch coverage follows the existing inferred neighbour topology, not a recovered engine UV table. Mixed-family material groups and preview invalidation are **implementation**. Both stages pass 450 source-alpha samples; furrow scale/orientation are preserved | `world.ts`, `sprites.ts`, `tools/land_blend_smoke.mts` | #116 |
| Water surface arithmetic | `Water_ps`'s SM2 build, read: height field summed over rgb, three drifting layers, central difference at 0.05, normal over 0.1, dome through `skyDomeMtx`, glint at `specularPower` | owned; register map c0 = (seaFloorIntensity, skyIntensity, specularIntensity, specularPower), c1 = (waveAnimationSpeed, waveRepeatLength, waveAmplitude, mapScale), c2 = (seaFloorScale, lightDirection), c3-c5 specularColor/waterColour/skyColor, c6-c7.xy skyDomeMtx, c7.z time, c7.w terrainScale, c8.x SampleBlendTexture; s4 surface, s5 floor, s0 dome, s1 visibility, s2 depth, s3 beach blend | `water.ts` | #94 |
| Water world frame | world x = tile -x, world y = tile +y; the eye looks along world (1, -1) at 30 degrees | measured: the sun `(0.7, -0.68, 0.45)` reaches the eye only from beyond the surface, and the surface's rows lie at the down-left tile axis's 155 degrees in the reference | `water.ts` `VIEW` | #94 |
| Water `g_terrainScale` | 1, so the Default preset repeats every `20 * 0.0045 * mapWidth` tiles (10.8 on 120) | engine-set, unstated; measured: the reference's streaks decorrelate along their length at that repeat's rate | `water.ts` `TERRAIN_SCALE` | #94 |
| Water `g_time` unit | seconds times the preset's `water_normals_def.velocity` (0.125 in every preset), on the wall clock | inferred: the velocity has no shader input of its own; at a second per second the human found the drift fast | `water.ts` | #94 |
| Water dome orientation | the dome's v not turned over: a flat sea looks up the lower-right quarter (83, 126, 169) | measured: the only quarter whose body sits under both of the reference's zones at one weight | `water.ts` `skyDomeMatrix` | #94 |
| Water surface weight | `1 - (1 - opacity/255)^2` = 0.235 for the 32/255 classes, summed in linear light; when a preset pins `opacity < 24` across depths (`Dimmed` = 10), fallback to `min(1 - (1 - 60/255)^2, reflectivity/255)` | measured (`Default`): the 2026-09-19 composite's rim and open sea sit above their textures by one weight in all three channels (six numbers within 4%); the form is two layers of the stated opacity, whether the engine draws two is unread. **Chosen (`Dimmed`):** without DE's darkened seabed pass, 10/255 (7.7%) left static `g_wtr.png` unshaded while `Dimmed` encodes depth in `reflectivity` (50–250); capping at `Calm`'s 41.5% ceiling avoids HDR sky clipping | `water.ts` `surfaceOpacity` | #94, #401 |
| Water glint scale | 0.15 of the shader's, standing in for `g_VisibilityTexture`'s blue channel, which the engine fills | measured: at 1 a white dash on every mirroring facet, and the reference's open sea has none (99.9th percentile 16 over the mean at 0.52 of 1080p; 0.15 gives 13, 0.3 gives 25) | `water.ts` `GLINT_SCALE` | #94 |
| Water shimmer | three fifths of the reference's fine contrast (high-pass std 3.2 against 5.2 at 0.52 of 1080p), symmetric as the reference's is | measured gap; the wobble reads a smooth quarter of the dome | `water.ts` | #94, #113 |
| Shore foam frame placement | one 256-texel frame in each shore-side water tile's own 96x48 screen rectangle, lifted by the water tile's corner-elevation plane; `diag` for a single land edge, `ortho` across two adjacent ones; the far side is the frame turned over | owned: `WaveAnim_ps` (white at the atlas's red), the frames' 45/0-degree crests and their roll; **measured** (`islands-coast-2026-09-19.png`): the reference's band is ten pixels with a two-pixel core at its 0.8 zoom, which is the frame at one tile, and the crest's arrival at 82 texels then lands three pixels inside the tile edge; **inferred**: that a stepped pair takes `ortho`, the quarter turn for a run down the screen (the reference shows no such run), and extrapolating `cornerElevation` to the quad corners so shore midpoints match `createGround` | `foam.ts` | #89, #401 |
| Shore foam tempo and phase | 28 frames a second through a loop of 112, the sequence's last sixteen frames faded over its first (the 128th to the first is a cut, five times any other step, which ran along the coast as a wave); the human times DE's roll at about four seconds; a coast rolls together, each tile's phase a fiftieth of the roll on from its neighbour's along either axis (a coin per tile made each tile's crest leap on its own), the mirrored pair changing every twelve tiles | chosen; the reference shows a stretch at one point of the roll | `foam.ts` `FRAME_RATE`, `PHASE_TILES`, `VARIANT_TILES` | #89 |
| Shore foam gaps | no frame on a water tile tucked into a corner (land on two adjacent sides and on a flanking diagonal), in a one-tile channel (land on opposite sides), or in a 4-connected open-water component under 64 tiles (`MIN_SURF_TILES`) | cove/bend gaps **inferred** from `islands-coast-gaps-2026-09-19.png` (straight runs and stair-steps carry foam); pond surf suppression reflects **owned** `includes/water_preset.inc` (`WATER_POND` sets `enable_waves 0`), with the 64-tile component threshold **chosen** so inland ponds/puddles omit ocean surf while seas on the same board retain it | `foam.ts` | #89, #401 |
| Shore foam strength | the frames' alpha at 0.4 | measured: the reference's band along a straight shore is red +25 to +60 over the water's 80 with no bright core (white at 0.15-0.35) where the frames carry 0.3-0.75; the blend state is the engine's | `foam.ts` `STRENGTH` | #89 |
| Default zoom | 0.8 | measured (the reference's default draws the 2x assets at 0.80) | `main.ts` | — |
| DE's default zoom | 0.80 of ours (a 77-px tile) | measured: a 143-texel mangrove stands 115 px, the water's repeat vector is (404, 202) px | `docs/status.md` | — |
| Minimap wood overlay | use Forest terrain slot 10's imported relief palette for live and remembered trees unless the node has its own colour; flat RGB (21,118,21) | palette **owned**: terrain `colors` (197,235,53) through `original.pal` gives (37,116,57)/(21,118,21)/(0,114,0). Tree units 349/351/348 have `minimap_color=0`; using the forest palette for their existing resource-dot overlay is **inferred**, supported by DE Desert Islands reference pixels near (21,117,21). Replaces the scaled-image sample (41,140,33) in imported mode; resource-dot geometry remains approximate | `minimap.ts` | #96 |
| Minimap relief classification | choose the imported light/flat/dark shade from the sign of `dHeight/dx - dHeight/dy`; clamp boundaries, leave plateaus neutral, treat magnitude ≤1e-6 as numerical flatness | colours **owned**. Screen-right lighting **reference-informed** by the human's 2026-09-22 editor screenshot: +x projects down-left and +y down-right, so the provisional `-dx-dy` axis was wrong. Four-neighbour classification, equal axis weights, diagonal/corner treatment and tolerance remain **inferred/chosen**; no original height grid or raw reference-pixel comparison. Fog attenuation remains separate; missing shade metadata uses flat colour | `minimap.ts` `minimapReliefShade` | #96 |
| Minimap building squares | uniform snapped 2×2 backing pixels for live and remembered buildings, about 3×3 CSS pixels in the 2000px reference; farms hidden by DAT minimap_mode 0 | **measured** compact blue markers in `hud-bottom-2026-09-17.png`, sRGB; treating all mode-1 buildings uniformly **inferred**, since DAT and MapView state no per-building marker size | `minimap.ts` `drawBuilding` | #84 |
| Fogged minimap dim | `REMEMBERED_FACTOR` 0.55 | chosen | `minimap.ts` | — |
| Minimap flare | 4 s pulsing ring | chosen; `sounds.json` names the cue only | `minimap.ts` `FLARE_MS` | — |
| Double-click window | 350 ms | chosen | `main.ts` | — |
| HUD text | Owned resource values, population and age use the packed RGB distance atlas; other labels and missing-data fallback retain Georgia Bold at 0.70 × PointSize and Palatino digits | Glyph pixels, advances and offsets are **owned**; distance/size/outline limits below. Not a claim of native pixel parity | `sdf-text.ts`, `hud.ts`, `sdf_font.py` | #92 |
| Font index → face mapping | inferred | inferred | `import_ui.py` | — |
| Names drop a trailing parenthetical qualifier | rule | chosen; the file's own buildable gate argues for it | `names.ts` | — |
| Stop / Back / Cancel / pack / unpack / build-page cells | the cells the layout leaves | chosen | `main.ts` | — |
| Training queue runtime placement | 70px portraits at Progress's x, 4px below its bottom; active portrait at the same x and StatusLabel's y; adjacent equal kinds grouped with counts | **measured** from the human's 2000×1125 barracks-queue screenshot (2026-09-20): active ≈(482,978), queue ≈(482,1029), 36px portraits at 36–37px pitch, groups 3/3/1; `commandpanel.json` gives the status/bar boxes but QueueButtons has no runtime geometry | `hud.ts` `setTrainingQueue`, `style.css` | #140 |
| Grouped queue interaction and active tint | groups count waiting units only; clicking a group cancels its first waiting entry; separate active portrait cancels index 0; green fill at 30% opacity tracks progress | **human-confirmed**: active militia is additional to the first three waiting militia. **Chosen**: cancellation within a waiting group and tint alpha; wrapping tested through 14 alternating waiting entries plus the active unit (15 total) | `hud.ts`, `style.css` | #140 |
| The AI's computer name | dealt by seed from `civilizations.json`'s table | chosen dealing, owned table | `ai.ts` | — |
| Under-attack alert rearm | 10 s | chosen; `sounds.json` names the cue, not its rearm | `cues.ts` `ALERT_INTERVAL` | — |
| Fallow-farm alert grace | 0.5 game seconds | chosen | `cues.ts` `RESEED_GRACE` | — |
| RMS aesthetic scatter | view-only sprites | chosen (the script deals objects); existing biome aesthetic passes remain separate from DAT terrain plants | `scatter.ts` | — |
| Scenery soft shadows | matching owned idle-shadow variant, own hotspot and atlas scale; existing ground-shadow pass 500, owned Default profile strength/colour | **owned** SLD masks and profile values; reuses the entity-shadow renderer policy. Previously omitted by scatter. Plants/ground both use sRGB; measured flat Islands3 ground factor 0.98 versus plant 1.0 is a separate terrain-shading approximation. No guessed tint, blur or extra alpha attenuation added; full native composite/grade remains #149 | `scatter.ts`, `terrain_scatter_smoke.mts` | #250 |
| DAT terrain plants | import all used terrain-unit rows, draw only non-blocking Gaia scenery | Unit IDs, densities, masked densities, centering, graphics and variant counts are **owned**. Seven class 14 plant types have zero collision/obstruction; resource-tree rows have no decoration key. Independent density/1000 probability (capped at1), tile/unit-seeded RNG, uniform uncentered jitter, position-hashed variants and hiding under known building/farm footprints are **inferred/chosen**. Masked density is retained but not yet applied; exact native row weights, mask semantics and density remain #249. Fog uses existing sprite policy and last-seen building memory; no sim entities/RNG/state are added or changed | `import_content.py`, `scatter.ts`; source contract and browser pixels/reload checks | #55/#249 |
| Nearctic snow dusting | not dealt; native board captured, tile-shape calibration still blocked | **Observed** installed DE185872 nearctic board on fresh Arabia attempt5, with mottled snow inside broad localised patches. **Owned** RMS also requests terrain_mask1; snow125 shares minimap colours with grass0/9/12 and names snow_light.png (3456 bright pixel components at red>127). Pixel speckles do not establish disconnected terrain tiles or negative-clumping semantics. Current marker1 seeds4/14/18/21/26 each have zero snow tiles. No growth/compositing fit introduced; the earlier contiguous-clump attempt remains reverted. See `arabia-snow-calibration.md` for source hashes, captures, pixel diagnostics and missing tile statistics | `mapgen.ts` (unchanged) | #118 |
| Arabia biome table | new Arabia matches carry `mapgenVersion:5` (see the Arabia v5 row); all eleven biomes, ten at9% and Palaearctic Asia at10%, including Afrotropical/desert 50/50 blend pairs; record v5 and shared admission v8 | **Owned** twelve terrain constants, selection weights and aesthetic IDs from pinned `Arabia.rms` THEME_SELECTION/MAP_CONSTANTS. **Chosen adapter** alphabetical cumulative draw on the existing independent dressing stream, not native seed parity. Marker-less states/record v1–4 retain the frozen four-biome adapter; Islands remains unchanged (#274). Existing growth, forest tree-species simplification, season omission and snow clumping are not resolved here. DAT46 Quicksand is walkable but not buildable (rows1/4/10); fallback and imported terrain restrictions retain that distinction. Restored snapshots/checkpoints are not regenerated or marked. A checkpoint rules-hash mismatch is accepted only if stripping these17 added terrain slots from all profiles reproduces its exact prior hash and its marker-less board uses none of them; unrelated rule changes still fail closed | `mapgen.ts`, `game.ts`, `scatter.ts`, `checkpoint-compat.ts`, `test_arabia_biomes.py` | #118 |
| Arabia v5 opening, woodlines and pond skirts | new Arabia matches carry `mapgenVersion:5` (and record `mapgenVersion:5` from match format 18+, the format Batch 12 lands before this generation); marker-less Arabia recordings retain `mapgenVersion:1` | **Owned185872** `Arabia.rms` (v3.3) and `includes/{stragglers,forest,starting_resources,herdable_starting,herdable,lureable,huntable}.inc`: 5 TC spawn stragglers (`min_distance_to_players 5`, `find_closest`, `spacing 4`, `avoid_forest_zone 2`); circular `find_closest` starting distances (`4` starting sheep at `8`, `6` primary forage at `12`, `7/4/4` gold at `12/22/28`, `5/4` stone at `16/22`, `2×1` boars at `18` spacing `16`, `2×2` extra sheep at `22` spacing `20`, `4` deer at `20–24`) with 12-tile primary-resource spacing and 8-tile secondary/tertiary mine spacing; global neutral forest scaled by board area (`land_percent`) on army boards. **Chosen/inferred adapter:** fixed 3×70-tile player woods in `[12,24]` (representing DE's 2–5-clump `NEAR..REMOTE` roll without native `create_player_lands` placeholder masks), neutral woods/mends excluded inside the 12-tile player clearing, per-member floors of 6.5 tiles (starting sheep) and 9.5 tiles (primary gold) from every Town Center so staged groups cannot spill off their seed tile onto the TC (the bands alone left sheep at 5.7 on 25/150 seeds and gold at 7.9), 2-tile wood depth on forest ponds so `beachify` leaves a tree ring, and a 1-tile flat (`elevation = 0`) skirt around open water so pond vertices stay level. **Chosen recording rule:** a recorded match never out-writes its own wire format — before format 18 existed, `prepareMatch` dealt recorded default-Arabia matches on the capped generation-1 board (marker-less, replayable at every format); from format 18 recorded default-Arabia matches record `mapgenVersion:5` like any new game, and the generation-1 cap is inert. Mirrored 1v1 and Voronoi army adapters do not claim native RMS RNG parity | `mapgen.ts`, `game.ts`, `army-scenario.ts`, `replay.ts`, `runner.ts`, `launch-game.ts`, `scatter.ts` | #398/#399/#401 |
| Deer startle | hop 1.5 tiles, rest 14-20 s | inferred (AoE wiki); the 1-tile trigger is the DAT's `search_radius` | `data.ts` | — |
| Base monk source integrity | clean pinned x1 files restored and verified in the default depot | Original files were zero-filled after 1MiB, not an alternate outline format. Fresh owner download and copy-back pass 569/569 source walks; full isolated x1 import and idle/attack browser contours pass without decoder changes. Structural pre-cache validation prevents silent incomplete art; original/recovered hashes are in `docs/source-integrity.md` | `sld_integrity.py`, atlas-step preflight | #119/#247 |
| Which file the Enhanced Graphics Pack draws, and at what size | the DAT's `<stem>_x1.sld` becomes the pack's `<stem>_x2.sld`, drawn at half size | inferred: the DAT names `_x1` only; the pack ships a `_x2` for each and its drawn pixels sit within one x1 pixel of the x1 art's once halved about the hotspot (`test_the_pack_sources_every_sprite_at_twice_the_density`); `widgetui/build_atlas.ps1` states the UI's UHD level is twice HD, nothing states the sprites' | `depot.py` `Graphics.source`, `sprites.ts` `applyFrame` | #151 |
| Shared-match presentation pacing | 100 ms wall-clock input buffer; yield after a 4 ms work batch (or 32 messages); linear position interpolation between adjacent simulated ticks | chosen engineering policy for household play, not read DE networking behaviour; fixed-timestep and lockstep sources in `docs/shared-play.md` | `src/shared/playback.ts`, `src/shared/client.ts`, `main.ts` | #153 |
| Shared snapshot compression | negotiate permessage-deflate for snapshots ≥1 KiB, no context takeover; ordinary server ticks/settings/errors stay plain | **chosen** transport policy using the existing `ws` implementation and its default compression level, not DE networking behaviour; extension opt-out preserves the same raw JSON protocol | `src/shared/snapshot-compression.ts`, `server.ts` | #174 |
| Map selection UI | compact native map/seed controls in the existing menu, rather than the full reference catalogue; positive uint32 seeds, blank for a clock-generated seed | chosen project layout/policy after inspecting `screenmapselection.json` and `editorbottommappanel.json`; labels and standard map names imported from strings 9472, 9682, 9691, 10107, 10658, 10875, 10878, 10885; surveyed/proof names are project names | `hud.ts`, `match-setup.ts`, `import_content.py` | #144 |

### #92: first owned distance-font surfaces (2026-10-06)

`fonts/combined.txt` declares 7,697 glyphs at source size64. Its pages are
**RGB multi-channel** distance fields, not a red-channel grayscale SDF; the
abandoned PoC's spread6 was not sourced. UI import now derives coverage from the
published content's localized strings, ages, names/help, all civilization
profiles, tech-tree text and widget Text, plus printable ASCII for dynamic
numbers/punctuation/project labels. Missing source characters fail extraction;
unknown runtime text falls back as a whole label rather than losing characters.
It packs exact source pixels with two-texel gutters, preserves floating metrics,
and records source hashes. The private English fixture needs95 glyphs from5
pages: 14,744,283 source PNG bytes become a512×462 RGB PNG of99,412 bytes plus
9,775 bytes of font metadata (not six full2048² pages). No owned bytes are tracked.

**Read:** `mdsf_font_ps.so`'s SM2 build, inspected with `sm2dis.py`, bilinearly
samples RGB, takes `max(min(r,g), min(max(r,g),b))`, sums the absolute difference
from two offset samples, and smoothsteps around **0.5** for fill. The outer
threshold is uniform `outlineWidth`; it blends `outlineColor` to `fontColor`,
then multiplies alpha by outer coverage and font alpha. The vertex shader
forwards `srcTextureWidth` as both offset components. No spread or emboldening
constant appears. `mdsf_font_multiple_ps.so` has no Aon9/SM2 chunk; strings name
the same uniforms plus `filtering`. The installed Windows disassembler was
blocked by script execution policy; this was not bypassed. Modern multi-page
shader equivalence is **unverified**.

**Remaining inference:** the CPU path uses one source texel for that uniform's
offset and source-size scaling at widget PointSize×UI scale. Native uniform
values/FontIndex mapping are not stated in the inspected widget data. No font
style/weight/shadow definitions were found in the inspected widgetui JSON or
the common resource JSON/INI/XML. `combined.txt` has advances but no kerning
pairs; no extra kerning is invented. The shader's literal0.5 fill cutoff is
retained as the unfitted renderer default, not claimed to match native HUD
weight. The initial0.5/peach rendering failed the coordinator's visual review.

**Fitted to native capture (coordinator retry):** build185872,2560×1440,
Imperial Age, `.local/native-topbar-reference-2560.png`, SHA256
`aea8a15bcd3298c369eca409035004253326074e0bee01d3a3d59affc8be008d`.
Widget TextColor is white (mixed0–1/0–255 encoding), now read for SDF labels
rather than inheriting the old peach CSS approximation. Counters use fill
threshold0.06 (bias−0.44), forward-difference edge multiplier2.25, black outline
distance0.025. Age uses threshold0.12 (bias−0.38), edge multiplier1.75, twice
the widget's0.05 outline distance, plus black alpha-dilated halo radius
`round(fontSize × DPR × 3/88)` (1physical pixel at this capture scale, padded
rather than clipped). All of these treatment settings, including that outline
multiplier/halo, are **fitted**, not discovered native uniforms. Two surface
classes, no per-string adjustments. Distance cutoff must remain positive;
an early rejected outline candidate would have drawn opaque glyph-box
backgrounds. Tests now enforce transparent zero-distance pixels and halo padding.

`tools/sdf_metrics.py --check` compares matching strings at the same2560×1440
scale. Bright masks use display/sRGB luminance≥180 and RGB spread≤10 to reject
beige panel art. Glyphs normalize to64px bright height by nearest sampling,
without added smoothing. Core luminance is measured in that mask; outline
darkness is the mean in the adjacent1-native-pixel ring. Fixed per-label
tolerances, selected before the browser sweep: bright occupied fraction±0.05,
core luminance±10/255, ring luminance±25/255, actual bright height±1px.
Because native Byzantine art is lighter than our Western panel, a second
outline control composites the exported RGBA on the native patch's median
clean top3-row background; its ring must also be within25/255. This exposed
an otherwise hidden age-outline miss during fitting. After the crop/segmentation
correction below, the fitted halo's age error is+15.80/255, within the unchanged
25/255 limit. This is an estimated-background control, not recovery of native
per-pixel background/alpha.

| Label | Native / ours bright fraction | Native / ours core sRGB luminance | Native / ours ring luminance |
| --- | --- | --- | --- |
| 5000 | .4809 / .4533 | 236.65 / 242.39 | 78.48 / 72.33 |
| 4700 | .4473 / .4151 | 236.89 / 239.51 | 77.74 / 70.18 |
| 4800 | .4616 / .4742 | 236.29 / 239.34 | 87.94 / 67.96 |
| 0 | .4988 / .5130 | 238.35 / 234.41 | 88.70 / 68.88 |
| 4/20 | .4173 / .3886 | 234.14 / 237.75 | 89.30 / 70.58 |
| Imperial Age | .3015 / .3165 | 245.07 / 243.85 | 44.76 / 59.56 |

All six pass. Maximum absolute errors:3.22percentage points,5.75core levels,
19.98ring levels; estimated-native-background ring error≤15.81levels. Old
5000/Imperial Age fractions were.3922/.2251 (old peach white-balanced only for
segmentation, not for reported luminance). Actual counter glyphs remain14px
versus native13px; height-normalized weight passing is not exact geometry or
native shader equivalence. The supplied capture is a newer native build than
the pinned assets. Other sizes/settings/scripts/surfaces remain uncalibrated.

**Reviewer correction:** the original age crop ended at the descender's bright
bound and truncated its bottom outline ring. It is now(889,26)–(1034,56), with
native bright margins(left,top,right,bottom)=(4,3,5,4)px. Every measured crop
must retain at least the1px dilation radius on all four sides. Expanding the
crop exposed bright beige trim admitted by the former spread≤30 mask; spread≤10
rejects that trim consistently for every label. No renderer setting was retuned
and no acceptance tolerance was widened. Input and result lists require exactly
the six expected nonempty labels, and strict zip rejects truncation. The unused
TypeScript descriptor parser and its copied-owned-row tests were removed;
synthetic renderer tests and the Python parser/import coverage remain.

**Initial private acceptance (before the native weight fit):** `tools/sdf_text_smoke.mts` instantiates the real HUD at
2000×1125, DPR1/2, from `.local/sdf-ui`, with no live game/service access. Owned
before/after top-bar crops differ in3,013 display/sRGB pixels, confined to
(54,21)–(789,42); fallback before/after PNGs are byte-identical. All six canvas
labels have nonzero coverage, real DOM text (Dark Age present in Chrome's full
accessibility tree), broken-page/unknown-glyph CSS fallbacks, and DPR-sized
backing stores. Changing one resource causes one rasterisation;1,000 unchanged
updates cause zero. Initial cold raster work was7.2ms/10 cache misses; full
unchanged updateResources averaged0.0121ms, versus0.0111ms with the owned CSS
face (not an isolated raster cost). These are local measurements, not a native
reference pixel comparison or a full-game rendering benchmark.

The calibrated rerun retains the same accessibility, missing-data/character,
DPR and unchanged-label coverage, and adds a matching2560×1440 fixture. Initial
raster work15.7ms/10misses;1,000unchanged updates still cause zero rasterisations
and averaged0.0217ms per full updateResources call in that run. Side-by-side
native/current crops, original-scale and estimated-background controls, and
machine-readable metrics are under `.local/sdf-browser/native-metrics*`.

Regeneration: the coordinator's normal `npm run import:aoe2` must run its UI
stage to publish `ui/manifest.json`'s `sdfFont` and `ui/fonts/hud-msdf.png`.
Existing TTF fallback files remain. No DAT/content schema or sprite/terrain
decoder/cache change is required; never publish just this private UI fixture.

## Adding a row

A row is added in the same commit as the value. "Where" is a file and a
symbol; "Source" is one of the classes above; an inferred rule says so even
when the result looks right. When a row is later read from a file, delete it
— `git log` keeps the record.

## Vikings source-backed runtime boundaries (#189, #301)

- **Regeneration:** Berserk 692/Elite 694 `creatable.rear_attack_modifier=40`,
  the legacy field corresponding to UGC/XS attribute 109 `cRegenerationRate`;
  hero_mode is 0. Owned help 26574/26576 explicitly says they regenerate HP.
  Import 40 HP/minute, rather than guessing a hero-mode constant. Continuous
  per-tick healing, max-HP clamping, healing while garrisoned in addition to
  building healing, and conversion-snapshot retention are **inferred scheduling
  semantics**. Reference build 185872 outdoor observation
  gave +19 displayed HP over29 game seconds, consistent with40 HP/minute;
  it does not establish cadence/garrison/conversion behavior. Dead units never
  regenerate. Evidence and limits: [Vikings calibration](vikings-calibration.md).
- **Chieftains:** tech 463/effect 517 adds 5 cavalry/+4 camel attack, increments
  resource 274 and invokes `Effects.xs` function 5. The reviewed adapter preserves
  its 20-gold Loot tasks on TradeBoat 2/Monk 18/RelicMonk 43/WarriorPriest 1831 and
  5 on Villager 4. It deduplicates the repeated RelicMonk task. Contrary to
  help 28312/120160, the script does not add a TradeCart 23 task, nor 5 gold for
  monks. Killer credit at a direct lethal attack, once per victim, no deletion
  reward, and productivity from the killer owner's live resource 274 are
  **inferred task semantics**. Converted infantry retain the task snapshot but
  read their current owner's resource. General splash/delayed-dead-shooter loot
  is not implemented (the supported Vikings infantry are melee, without blast).
  No blanket resource 33 support or invented tooltip-based reward is enabled.
  Current-build185872 effect517 removes both resource274 and the XS invocation;
  retained XS text alone is not activation. No accepted native kill deltas were
  obtained; pinned loot behavior is not contradicted by this different effect.
- **Warships:** retain DAT 395=.9 then 501/502=.94117, not a hand-written exact
  10/15/20-percent discount from localization. Current-build185872 payments,
  using matching source base costs/multipliers, establish Fire-line prices
  68W/41G,64W/39G,60W/37G across Feudal/Castle/Imperial. Cost effects now round
  each float32 result, not only the final cumulative product. This arithmetic
  model is **inferred from native outcomes**, corroborated by Gothic infantry;
  other cost-effect combinations,
  native refunds and live age transitions remain uncalibrated. Team 411 is Dock cost×.85,
  not five resource attributes: 45/133/47/51/1189 are unit IDs, 100 the attribute.
- **Shared rounding scope:** price changes demonstrated natively are Vikings
  and Goths. The same consumer also handles Briton TC wood, Frank castles,
  Byzantine trash/camels, Japanese economic buildings, Saracen Market and
  Teuton farms; their existing single-effect prices are not newly native-calibrated
  here. The extracted Shipwright wood-cost effect is present for Britons,
  Byzantines, Celts, Chinese, Goths, Japanese, Mongols and Turks, so those paths
  also traverse the policy (presence alone is not an availability claim).
  Chinese/Byzantine player-wide research discounts and Turkish gunpowder-tech
  costs use separate research-price consumers and were not changed. Scope audit:
  local `review-cost-scope.txt`; published six-decimal amounts are covered, not
  just raw DAT float constants.
- **Longboats:** 250/533 have dead_unit_id −1 and four total projectiles. Use
  existing ship composite art/death and simultaneous multi-projectile attacks;
  spread and per-projectile native damage/cadence remain shared inferred naval
  semantics (#260/#272). Bogsveigar 49 adds 1 attack to each line's shooter.
- **Free economy:** tree 276 sets 213/249 price and time to zero. Existing
  required-count activation, not empty automatic 392/400 effects, supplies the
  grant. Free research venue/order policy remains #254. Infantry 416 multiplies
  HP×1.2 from Feudal; 391/415 are inert, despite their old names.
  Wheelbarrow capacity×1.2695 then Hand Cart×1.5 yields fractional thresholds
  12.695/19.0425 from 10; the unchanged integer gather loop therefore banks
  13/20 on a full forager trip. Current-build185872 screenshots show full loads
  13/20 and first-trip food banks5000→5013/5020, agreeing with this path. These
  are **visually observed integer readouts**, not proof of internal fractional
  storage or long-run accumulation; pinned execution remains unmeasured.

## Celts unique unit and bonuses (#191)

- **Owned:** DAT civ 13, tree effect 275, team effect 401, `CELTS.json`, HUD
  family `CivWest`, English civilization help 120162. Woad Raider 232 / Elite
  534 have 70/85 HP, both base speed 1.17 and cost 70 food / 25 gold, trained
  at castle 82 in 10 seconds. Elite tech 370 costs 1000 food / 800 gold. Despite
  the upgrade help saying "faster", the pinned unit speeds are equal; no speed
  increase is invented beyond the age-gated infantry bonuses.
- **Owned passives:** tech 385 / effect 384 multiplies lumberjack units 123/218
  work by 1.15 from the start (not Castle Age). Tech 386 / effect 385 multiplies
  siege classes 13/55/54 and named additional unit IDs' reload by .8, also with
  no age prerequisite. These are siege weapons, not the workshop building's
  fire rate. Team effect 401 multiplies workshop 49/150 work by 1.2.
  Infantry techs 393/898/899/900 require Dark/Feudal/Castle/Imperial respectively
  and multiply class 6 / unit 1831 speed by 1.05/1.04762/1.04545/1.04348.
  Those source operands compound to approximately +5/10/15/20%; tests use the
  imported operands, not exact help-text percentages.
- **Owned unique research:** Stronghold tech 482 / effect 537 costs 250 food /
  200 gold, 30 seconds, Castle Age; reload ×.75 targets castle 82 and tower
  IDs 79/234/236/235 (including the unavailable Bombard Tower definition).
  Resource 33 = 8 invokes `Effects.xs` EffectFunction8: castle 82 gets aura
  task 155, work 30/1, range 7, owner 4, combat-level flag 4, search-wait 109,
  gather-type 21, help 13405, targets infantry class 6 and unit 1831. The
  adapter reads and guards this script's full statement order and count before
  extracting values; reordered assignments and inserted resets/reassignments
  are rejected by fixture tests. The shared `auras.ts` now admits living,
  completed building sources and matches target classes or unit IDs without
  civilization-name branches. The retained regression reaches 3 HP from 1 in
  four seconds; radius 7 is included and 7.01 excluded. Foundations, zero-HP
  and destroyed castles do not emanate healing; opponent infantry is excluded.
  Unit 1831 is not in the playable roster: its independent ID-mask consumer
  test uses a synthetic captured-rule identity (owned DAT class 43), not an
  invented trainable/visible Warrior Priest.
  A saved-scenario donor building-rule snapshot retains the aura after ownership
  changes, heals the new owner's infantry rather than the former owner's, and
  survives JSON continuation. This snapshot-consumer regression does not make
  normally conversion-immune castles convertible by monks.
  Furor Celtica tech 5 / effect 239 costs 750 food / 450 gold, 50 seconds,
  Imperial Age; HP ×1.4 includes both trebuchet forms and siege classes
  13/55/51/54 plus named additional IDs. Unimported foreign targets stay
  explicitly unmodelled, not fabricated units.
- **Deferred livestock protection (#304):** tech 405 / effect 417 **sets**
  resource 97 (`dominantSheepControl`) to 1. Help 120162 says livestock in Celt
  unit LOS cannot be stolen; the text does not specify acquisition precedence.
  The ordinary shared herd-range/contested-claim loop cannot represent that
  precedence. Owner/Gaia/enemy livestock, competing protected owners, LOS
  sources, garrisons and leaving sight need a bounded shared consumer and native
  calibration. [Partial native observations](celts-livestock-calibration.md)
  on reference build 185872, include a Celt stealing enemy-owned
  sheep, a Celt acquiring contested Gaia sheep, and an Outpost-only negative
  control. The ordinary King control also retained sheep, so a protection-only
  patch is not justified; approach order and competing-owner precedence remain
  unresolved. This command remains explicitly unmodelled.
- **Inherited inference:** per-tick movement, reload rounding, production work
  integration, damage-preserving HP increases and donor-stat capture remain
  shared engine policies, not native calibration receipts. Stronghold reuses
  the healing family's HP-per-minute / 60 interpretation, inclusive centre
  distance and strongest-overlap policy. Only deployed entities source or
  receive auras: garrisoned infantry gets ordinary castle healing (.2 HP/s,
  accumulated as whole HP), with no extra aura; ungarrison restores .5 HP/s.
  Tests measure 1 to 2 HP in six seconds inside, then 1 to 3 in four seconds
  outside, including JSON continuation. These scheduling/geometry/stacking/cargo
  choices were **inferred**. [Partial native calibration](stronghold-calibration.md)
  on reference build 185872, visually observed Long Swordsman
  healing consistent with .5 HP/s, equal overlapping Castles not doubling it,
  and Knight/Crossbowman negative controls. Cargo32→54HP over about18s mostly
  inside supports ordinary Herbal Medicine healing without an extra aura, but
  lacks an isolated no-Stronghold control. Geometry attempts did not establish
  measured offsets; inclusive centre distance remains inferred. Task flag4 versus
  Bimaristan's2, unequal-source stacking, unit1831, garrison scheduling and allied
  behavior remain open under #306, not script-decoded scheduler claims. Current locked
  two-player opponents supply the owner filter; allied teams are not offered.
- **Evidence boundary:** strict all-consumed-cue audit resolves every Celts cue
  against both pinned audio packs, with zero reviewed gaps. Source animation
  files and roster identities are tested; sprite publication, real UI/browser
  acceptance and the owned checkpoint remain coordinator work. A private
  extracted profile is not a published/playable-asset verification.

## Mongols source reconciliation and remaining boundaries (#190, #305)

- **Owned:** DAT civ 12/tree 277/team 407, `MONGOLS.json`, English 120161.
  Mangudai 11/561 use projectile 477 at 95% accuracy, not Janissary projectile
  380/75%. Source corpse 135 supplies decay art; no synthetic composite or decay
  suppression is needed. Steppe Lancer 1370/1372 is a regional stable line.
- **Owned bonuses:** tech 389/effect 388 multiplies hunter 122/216 work rate
  by 1.4. Tech 394/effect 393 multiplies cavalry-archer class 36 reload by .8.
  Team effect 407 adds 2 to XS attributes 1 (line of sight) and 23 (search
  radius) for 448/546/441/1707, not armour and not Steppe Lancers. Owner-local
  team effects follow the existing two-opponent model, not an implemented alliance.
- **HP branch consumer:** Castle techs 286/288 and Imperial 287/388 each disable
  the alternative with type 102. `disabledByTechs` derives reciprocal automatic
  exclusions only (other runtime disables remain unmodelled under #128), preserving this relationship
  from the DAT and checks completed research history, including after JSON reload.
  Bloodlines 435 is the extra prerequisite of 286/287. Their ×100, −2000,
  multiplier, +2000, ×.01 sequence excludes Bloodlines' additive 20 HP from the
  multiplier; these are HP operations, not costs. There is no Feudal HP bonus.
- **HP branch calibration, current build185872 (not pinned48987):** Imperial
  no-Bloodlines tech 388 uses raw 1.083999991 → imported 1.084, whereas 287 uses
  1.083330035 → 1.08333. Preserve those source multipliers, but round each marked
  HP command to nearest integer. Light Cavalry without Bloodlines survived77
  Damage Object damage at1/78 and died at78, rejecting retained78.048. Native
  Hussar118 and Scout79 with paid Bloodlines before Castle or before Imperial
  reject rounding only the final117.4997/78.49982 values. Paid Bloodlines after
  Imperial also gave118/79, from98/59. Installed and pinned DAT branch commands
  and base HP match exactly. Source effect lists remain in order; only these
  four calibrated branches carry the integer-write marker. This yields
  no-Bloodlines Light/Steppe78, Elite Steppe104, and Bloodlines Light98 in every
  tested order. Other civilisations and fractional combat/current-HP display
  rules are not generalized. All native readings are **observed visually**;
  [the calibration](mongols-calibration.md) records controls, rejected setup,
  arithmetic candidates, captures and remaining capture gaps. Pinned native
  execution remains #279; current-build measurements do not claim a pinned run.
- **Drill, owned:** tech 6/effect 457; Imperial Castle research (building 82),
  500 wood/450 gold, 60 seconds; speed ×1.5. Targets include rams, mangonels,
  scorpions and Siege Tower, not trebuchets. Imported definitions of foreign
  siege targets do not grant Mongols permission to train them.
- **Nomads, #305 (capture policy inferred):** tech 487/effect 542 upgrades houses 70/463/464 to
  Castle house 191; automatic 641/effect 681 upgrades house variants to Imperial
  house 192. Both use resource storage type 4, amount 5, flag 8; normal houses
  use flag 4. English 28280 says lost houses do not decrease population space.
  The replacement storage is adapted to the existing age-skinned House rule.
  Completed destruction/delete adds five unclipped support to an optional
  owner counter; no corpse retention, retroactive lost-house grant or second
  Imperial grant. Missing legacy counters mean zero. Current-build 185872
  deletion/rebuilding/cap observations support this behavior (not pinned-build
  parity). Native capture remains unmeasured: the existing converted-building
  snapshot carries persistence with the building and credits its current owner
  on death. This is an **inferred policy, not native-validated**; capture/recapture
  remains an explicit fidelity gap, not a gate requiring further native work
  before integration. Native
  foundation/combat timing also remains unmeasured. See
  [observations and gaps](mongols-calibration.md).
- **Audio:** all consumed Mongols cue graphs resolve against both pinned base
  packs. No new #271 exception, substitution or relaxed missing-event guard.

## Relic storage garrison flags (#291)

- **Read:** pinned Briton monastery104 has capacity 10 and
  `creatable.garrison_graphic=4786` (`CRCH3GW`), whose file-bearing layer 11385
  is `GarrisonFlag WEST`, `b_west_garrison_flag_x1`, offset(-74,-221),90 frames
  at ~0.033333s. The existing import selects its owned x2 counterpart at scale 2.
- **Owner-reported / inferred trigger:** stored building relics raise that same
  occupancy flag; carried monk relics do not. No distinct relic-only art or
  newly invented placement/timing is introduced. Exact native trigger semantics
  have not been calibrated in the live reference game. Open content retains the
  existing geometric player-colour flag.
- **Published coverage (2026-10-06 root manifest):** building entries with
  `garrisonFlags` are archery-range, barracks, bombard-tower, castle, dock,
  guard-tower, keep, market, monastery, siege-workshop, stable, town-center and
  watch-tower. Other flagged keys are battering-ram, capped-ram, dat-unit-548,
  siege-tower and transport-ship. Imported entries without `garrisonFlags`
  still draw zero flags; this change does not invent missing art or claim every
  profile/building is covered.
- **Visibility / protocol:** the existing `hasGarrison` public occupancy flag
  now includes stored relics, while private counts/contents remain owner-only.
  Fog uses the last-seen bit, never hidden live contents. No additional protocol-version bump is needed:
  no wire field/type changed and the documented occupancy-indicator contract is
  unchanged; this corrects the relic case of that contract.

## In-game technology tree, first read-only slice (#138)

- **Read:** pinned `CivTechTrees/*.json` supplies every shipped civilisation's
  typed node IDs, production-building columns, ages, links, prerequisites,
  icon indices and `NotAvailable` flags. `ResearchedCompleted` is static source
  metadata, **not** live player research. The root Britons profile is included.
  Original names/help use localization (help IDs minus the existing 79000
  offset); `stringreference.json` resolves the screen's title and Back button.
  `eras.json` supplies age names; `screentechtree.json` supplies 3840×2160,
  256-wide age labels and 380/430/400/410 row proportions. Missing native
  `Node Type` on some Elite Cannon Galleon rows stays missing, not invented.
- **Identity:** sim technologies match numeric tech IDs; units/buildings match
  DAT/tree/availability IDs. Construction heads use imported `build.sourceId`;
  the Goth barracks Huskarls use the already reviewed `combatRoster.rosterAliases`
  and their Anarchy gate, not English-name guesses. Unmapped native nodes remain
  visible as unsupported; Nomads remains the explicit #305 simulation gap.
- **Project adapter / inferred presentation:** this is a current-player modal,
  not the native full-screen civ selector. Two compact cards per building/age
  cell, responsive scrolling, plain parchment, status colours/borders, legend,
  and a bottom text preview are project CSS. Hardcoded English status labels,
  legend, preview prompts and accessibility copy are project presentation, not
  imported localization. Native node icons reuse existing
  HUD lookups where imported. Names flatten native line breaks. Help markup,
  unresolved cost/stat placeholders and empty parentheses are stripped; this
  first tree is not a live stat/cost calculator. Native background/path art,
  dependency connectors, age illustrations and civ-switching are not delivered.
  `techtreepreviewpanel.json` was inspected; its full category/civ-bonus preview
  is not reproduced by this compact node-description panel.
- **Column grouping:** preserve native `Building in new column` and
  `Building upgraded from ID`. Explicit false joins its upgrade, construction
  identity or building-link target; unlinked auxiliaries follow the preceding
  building. Forward links (Market/Mill) are grouped without dropping nodes.
  Construction TC621 shares TC109's column but retains its Castle Age gate;
  tower upgrade nodes share a column. This is a compact column adapter, not a
  claim of pixel-matched native node placement.
- **Live state:** researched highlighting reads only the current player's sim
  history. Available means unlocked in the tree, using sim research/build/train
  gates, not affordable or command-ready: stockpile, producer presence, queues,
  placement/count limits and current research-in-progress remain the command
  grid's responsibility. The modal is informational, never issues research or
  mutates state, and does not pause the match. Escape/Back restore focus.
- **Open fallback / publication:** the visible button is disabled with an owned
  data requirement, rather than inventing a second tree. Older owned manifests
  without the new fields behave likewise. Only UI-stage output changes
  (`ui/manifest.json`: `techTrees`, shared `techTreeStrings`, `techTreeLayout`, source hashes); coordinator
  publication still requires the complete `npm run import:aoe2` pipeline, never
  a standalone UI-stage publish. Private extraction/browser evidence does not
  replace that integration/import/checkpoint slot.
- **Measured UI-manifest budget (12 civs, 2061 nodes):** pre-feature publication
  1,063,776 bytes raw / 133,862 gzip; reviewed v1 2,080,178 / 258,224;
  revised shared-localization publication 1,603,293 / 182,095. Gzip is level 9
  with mtime 0 over complete manifest bytes. The 452-entry string table saves
  476,885 raw / 76,129 gzip bytes versus v1, even with column metadata retained.
  Every node's localized name/help round-trips in the owned extraction test.

## View feedback particles (#49)

| Owned sources | Adaptation / limits |
| --- | --- |
| `particles/move.json`: 15 raw 800×600 frames, Once, 0.5 s, Scale 0.5, Timer Real, hidden/fog display enabled. Raw RGBA is copied without multiplying alpha, composed in private scratch (3200×2400), then scaled/pivoted by the existing particle converter. This intermediate size is **not a published atlas/residency budget**; the coordinator measures the full import. DDS/PNG tables, source hashes and optional timing/visibility metadata survive publication. | **Inferred:** an accepted command triggers the marker only if the sim's pure resolver gives at least one selected mobile unit a ground move (not garrison, tower target-clear, rally, attack or gather); no invented fallback art. Textures remain evictable: after a miss, an instance starts its clock when all pages are ready. One-shots are dropped at a 2 s wall-time cap rather than appearing stale; keyed research loops keep waiting until ready or stopped/hidden/removed. Active pages are touched, not permanently pinned. Real timers use wall time; other timers use simulation time. Delay randomness is a separate view stream seeded with `seed ^ 0x49e7`. |
| DAT `creatable.spawning_graphic` → `spawn`; building research graphics 12289–12294 → `building_researching_glow_*` / `building_research_complete_*`. Construction dust comes from **foundation graphic deltas**, e.g. TC 355 → 12214, house 210 → 12212, not directly from the construction graphic's name. Byte-identical converted PNG pages share the first sorted effect/page URL (including glow/completion), without merging timing or hotspots. | **Inferred:** linear snapshot diff emits visible newly allocated unit/foundation IDs, resumes current research loops, and emits completion only when that building's previous technology newly enters its owner's researched list (including queued handoff). Initial/load/replay/restart/resync snapshots suppress historical one-shots; old IDs returning from fog/garrison do not count as training. Renderer visibility governs all entity feedback, with immediate culling on fog/death/removal rather than a leaking fade. Preload is limited to referenced Once effects with maximum cycle ≤1 s, plus the UI's one-shot idle-pointer exception: move/spawn/idlepointer total 7.116 MiB decoded in the coordinator's October 10 publication. Longer effects load on demand; research completion reuses its glow's resident page. |
| Particle JSON names Terrain/Top, alpha, start/stop modes/durations, delays and cycle ranges. `idlepointer.json` is a Real-time 2 s Loop with no DAT trigger link. | **Inferred:** Terrain is a pass above ground fog/below sprites, Top above sprites; unspecified layers use sprite depth with SortBias. Cycle ranges use their midpoint; Once holds its final frame through an explicit stop fade. Missing fade duration falls back to imported legacy duration (zero if absent); native engine defaults/phase timing are uncalibrated. Alpha above 1 is saturated, **not** HDR/additive glow. Idle-villager selection shows the pointer for one cycle, 60 screen pixels above its ground hotspot. Native trigger timing/placement and perceptual parity remain uncalibrated; #319 tracks upgrade/age-up/blood, not delivered here. |

## Inca source reconciliation and first playable boundaries (#199)

- **Owned:** pinned DAT civ 21 (`incas`, English "Inca", help 120170), tree effect 3,
  team effect 4, `INCAS.json`. The pinned source is the Champi/Settlement era: opening
  scout is resource 263 = 2550 (Champi Scout → 2588 Runner → 2552 Warrior → 2554 Elite;
  techs 1350/1402/1351/1352). Eagles 751/752/753 are not in the Inca tree and are not
  substituted. Kamayuk 879→881 (508/509), Slinger 185 (528), Andean Sling 516,
  Fabric Shields 517 (internally "Couriers"; no Eagles, no speed).
- **Tree commands:** type 2 with `b = 0` disables units (Mill 68, Lumber Camp 562,
  Mining Camp 584, Militia 74); applied generically. Type 8 (XS `cModifyTech`) with
  attribute 12 (`cAttrSetState`), value 1 = Ready makes techs 1353, 1350, 1402, 1351,
  1352, 528, 378 and 913 available. Ready is bookkeeping only: paid upgrades stay paid
  and are never auto-completed. Other enabled profiles gain only provenance and empty
  automatic nodes (Goth/Byzantine 886, Chinese 1034); no newly available unit.
- **Settlement:** 2556 (Feudal 2558, Castle 2560), kind `settlement`, 3×3, 125 wood,
  builder 118, 40 s, popSupport 5, accepts food/wood/gold/stone through `dropsites.json`.
  It is a secondary research venue for the economy techs that list location 2556.
  The open fallback carries only an inert, non-buildable placeholder.
- **Bonuses through existing consumers:** food cost 152–155 (attribute 103 on the listed
  classes; ordered reciprocal operands ×.85; ×1.176·×.8; ×1.25·×.75; ×1.33333·×.7 are
  preserved with existing per-effect rounding, not idealized percentages); villager
  Blacksmith 474–479 (class 4, gated by 113/Castle); housing 495 (+5, including
  Settlements); stone 519 (classes 3/52/27/39 ×.85, TC forms reciprocally excluded) and
  158 (TC ×.85, triggered by Shadow TC Annex 307).
- **Inferred / approximate:** Andean TC ages 2–4 keep main colour art and soot inside the
  layer-5 "shadow" deltas 13682/13698/13714. Sources, zero offsets and relative layer
  order are DAT-derived; drawing them as one below-body layer reuses the existing
  painter-order and building-soot interpretation. Native/browser visual calibration is
  unverified. No decoder semantics changed.
- **Llama grant (48987):** team effect4 makes hidden tech730 automatic through639 and
  completed TC-annex307. Effect678 sets spawnCap1 and calls reviewed XS
  EffectFunction1: one uniformly selected llama305/1963 at annex619. Source IDs,
  statements, random bounds, target/count and spawn constant fail closed on drift.
  DAT class58 and food metadata drive match-scoped herdable classification;
  food, decay and art come from Gaia. Gathering, proximity capture, carcass
  observation and AI return-to-TC reuse shared livestock machinery. Observation
  v12 exposes only visible/remembered kind identity. Team benefits remain
  owner-only in the 1v1 model. Persisted simulation RNG and existing TC-perimeter
  spawn placement are deterministic adaptations, not native RNG/geometry
  calibration; the existing proximity policy and AI staging remain inferred.
  The researched ledger grants once per match, including after another TC or
  JSON continuation. Native repeatable bookkeeping timing is not calibrated.
- **185872 llama activation (#324):** generic startup tech79/effect79 now
  disables730 (type102/d730). Inca tree3 re-enables it through Team Modify
  Technology18/a730/b12/c−1/d1; owned XS names attribute12 SetState and value1
  Ready. Team effect4 is empty.730 stays generic(civ−1), repeatable1,
  required639+307/count2, location−1, but now time0/no costs. Effect678 and
  EffectFunction1 still set spawnCap1 and spawn one random305/1963 at619.
  The importer resolves startup disable before tree readiness, retaining the
  existing runtime count-gated spawn rather than auto-granting to every civ.
  Python genieutils has raw command fields; the command18 team classification
  is documented by [AGE's effect labels](https://github.com/Tapsa/AGE/blob/master/AGE_Frame/Techs.cpp).
  Source-native recipients include Inca's team, not enemy/standalone Britons.
  **Existing bounded/inferred integration retained:** this two-player initial
  enemy model applies team benefits to the owner only; initial allied-team
  propagation/full-tech-tree mode is not delivered. Grant-once bookkeeping,
  native startup ordering, TC-perimeter placement and simulation RNG remain
  the existing uncalibrated adaptations above, not new native timing claims.
- **Britons185872 roster exclusion (#331, owner decision):** Mounted
  Crossbowman2700/Heavy Mounted Crossbowman2701 remain absent, explicitly
  unavailable and listed/logged as deferred. The source catalogue retains the
  missing IDs rather than claiming parity or substituting Cavalry Archers.
- **Not implemented:** Xolotl 1570 and Catapult
  Galleon are availability-only. Settlement construction→gather continuation is limited to
  conventional camps until native behaviour is observed. Graphic 3822 is a file-less
  particle carrier (676/2629 → 677 → 3823 `flamethrower_flame`), not missing art.
- **Inca example strategy — chosen, not native-AI parity.** The lowest-ID observed owned
  Champi handles scouting, including upgrades; if it is lost, the oldest observed survivor
  (possibly a paid recruit) takes over. The strategy permits one Dark-Age army recruit
  before saving, but never postpones an already affordable Feudal advance. The AI treats
  Settlement as a food/wood/gold/stone bank and builds it instead of the camps the Inca
  tree disables. These branches use the public civilisation identity because observations
  do not yet expose buildable/bank capabilities. Boundary and scout-loss regressions cover them.
- **Settlement reseeding (#321).** Owner observed in native AoE2DE (2026-10-18) that the Inca
  Settlement offers farm reseeding like the Mill. Implemented as the same player-wide auto-reseed
  toggle at Mill or Settlement; both buildings offer it to the UI button and to AI. Native
  counted queue buttons (add 1/5 farms) are separate (#345).
  Recording format 13 gates Settlement acceptance: earlier recordings may contain rejected
  commands. Marker-less saved matches/checkpoints remain Mill-only until restarted.

## Grid-locked load-time unit placement (#325, owner clarification 2026-10-12)

- **Owner observation of DE, clarified scope:** only units placed when the game
  loads use tile centres (`floor + 0.5` on each axis): starting villagers/scouts,
  regicide starting units and map landmark units. Mapgen objects already use
  tile centres. Movement remains continuous; buildings are unchanged. The
  earlier “every appearance” interpretation is superseded by the owner comment
  [6133035997](https://github.com/gszep/age-of-empires/issues/325#issuecomment-6133035997).
- **Source inspected:** pinned `F_StartingVills.inc` and `includes/regicide.inc`
  specify placement distances, closest-point and tile-placeholder requests,
  not the executable's exact selection order. **Inferred until #308:** starting
  offsets and regicide integer tile selection retain their existing deterministic
  order, with unit coordinates snapped before insertion. The load-only generator
  clearance callback reserves already placed units against map objects. Its
  centred half-tile footprint already covers the whole tile; the additional
  fractional-foundation runtime clearance tweak is removed, not needed here.
- **Runtime unchanged:** training, technology grants (including grants activated
  during initialization), building/transport ungarrison, destruction releases and
  Siege Tower unloads use exactly the base f56c30e continuous placement functions,
  regardless of marker. No snapped candidates, new deduplication, unit-occupancy
  checks or new nav-tile screening remain in those paths. Existing runtime
  stacking, radius-only clearance and hemmed-in producer fallback are preserved,
  not claimed as new native parity or silently fixed by this load-placement change.
- **Compatibility:** match format 10 (9 already belongs to Islands generation)
  selects `gridSpawnVersion: 1` before any initial placements. Formats 1–9 and
  marker-less snapshots retain historical starts/checksums. Runtime placement
  does not consult the marker. Deleting it after generation cannot restore old
  starts. Both existing snapshot/hash paths include optional simulation fields.

## Observation-only AI placement and farm reservations (#326)

- **Shared rule, not a new native rule:** the example strategy calls the same
  `elevationAllowsPlacement` predicate as construction, with only its decoded
  public terrain/elevation grid. Unknown footprints are rejected rather than
  treated as flat ground. Terrain restrictions, map edges and known stationary
  footprints are screened before reserving a builder; military-site search
  continues past an illegal candidate instead of retrying its slope forever.
- **Strategy metadata limitation:** like its existing price knowledge and
  fishing policy, it uses public `FALLBACK_RULES` building/node metadata, not
  hidden match rules. Imported-profile differences and stale fog memories can
  still cause the final public build command to reject a screened site. This
  is not a claim that an observation-only agent can certify every hidden
  obstruction or imported footprint. Dock selection retains its existing
  observation-only shore screen. No simulation construction rule is relaxed.
- **Spacing review:** `b4318eb` introduced the old circular bulk estimate to
  avoid repeated overlapping build orders, not as a deliberate buffer rule.
  It is superseded by the observation-only footprint/terrain predicate. Candidate
  offsets and their deterministic rotation still express the strategy's layout
  preference, and mobile units still do not block construction. This removes
  false vetoes on legal adjacent farms and military buildings without relaxing
  authoritative placement or reading hidden obstructions.
- **Farm assignment:** an owned public `gatherTargetId` reserves the farm while
  its worker walks, gathers or banks food. The example AI excludes those plots
  and reserves new assignments within the same command batch. Otherwise a
  successful public order can legitimately resolve back to idle when the farm
  is occupied, leaving a stateless agent retrying forever. Unassigned workers
  select another known food source/free farm; existing construction policy can
  add a farm when food is needed. Rounded 100% foundations remain unavailable
  until construction actually completes. This is strategy bookkeeping, not a
  change to simulation farm occupancy or an assertion about native AI policy.
- **Worked forage banking:** the strategy plans a mill (Inca: Settlement) for
  an observed gather target beyond the existing 8-tile camp-service range. It
  searches only the existing camp fan/radii through the observation-only legality
  predicate, retains duplicate/pending/camp-count and early-economy guards, and
  chooses a nearby observed forager as builder. Urgent housing stays first;
  a known buildable food-bank plan reserves its existing public 100/125-wood price
  against discretionary farm/archer/boat/siege spending. Unknown/unbuildable sites
  reserve nothing. The reservation and issued build are counted once, including
  the inert open Settlement placeholder's otherwise zero cost. This is an
  observation-only strategy priority, not new native placement or economy rules.

## Example AI finishing repertoire (#124)

- **Strategy policy, not native AI:** the wish list grew from Q2's seven
  technologies to the DAT's full Britons/Inca-relevant lines -- the Castle and
  Imperial blacksmith attack/armour rows, the four economy technologies, and
  the infantry/archer unit upgrades -- with every price, `requiresAge` and
  prerequisite written out from the owned DAT (probed 2027-01-01) exactly like
  the strategy's other price knowledge. Entries list dependencies before
  dependents; wood-costing wishes wait behind the military buildings' wood
  reserve; food-costing wishes still wait behind the age fund. The
  `finishing: false` option replays the pre-#124 strategy for A/B
  measurement, the same shape as Q2's `blacksmith` control.
- **Pinned-civilisation gate:** the finishing lines are bought only for the
  civilisations whose imported trees the prices were pinned from (Britons,
  Inca). The open-content fallback table carries none of them, and proposing
  them there is an always-refused command -- the #86 wish-list lesson,
  measured again here as 2 rejected commands a match becoming 174 the moment
  the economy lines fired against the open table. A third civilisation
  extends the gate with its own pins. The Inca buy their economy lines at the
  Settlement because the DAT names Settlement2556 as those technologies' own
  research venue, not as a convenience.
- **Castle-Age ram follow-through:** once the #131 castle stands and the
  winning-game posture is active (ten soldiers, known enemy buildings), the
  strategy builds a Siege Workshop behind its 200 wood and trains a bounded
  pack of battering rams (DAT unit35: 160 wood, 75 gold; cap three, counting
  queued). One ram's budget at a time is held back from houses, farms and
  discretionary units exactly as the trebuchet's is, and the plan stops at
  the Imperial Age, where the trebuchet policy owns the finish. Idle rams
  take the same visible-first target orders as trebuchets: a fog memory is a
  coordinate, never an attack on a hidden entity.
- **One decision, one coherent batch:** trains proposed in the same decision
  now count their food, wood and gold against the later train gates in that
  decision, so a fifty-food villager no longer leaves a man-at-arms proposed
  behind food that is no longer there when the batch lands. Researches stay
  deliberately uncounted: an affordable age-up keeps proposing the recruit
  beside it (#199's contract). This is bookkeeping inside the stateless
  strategy, not a simulation change.

## Farmer movement while harvesting (#350)

From match format 14, every two food carried selects a new point on a ring
inside the field. The starting direction varies by worker. The farmer uses
normal ground movement and unit speed. The walk animation is selected only on
actual displacement, and work resumes at rest. This uses the existing food
clock during repositioning; the distance back to a drop site can still change
delivery time. Replays through v13 and older snapshots retain stationary work.

The owned publication has separate walk, work, and carry clips. It does not
establish the native waypoint shape, interval, or food gain during movement.
Those choices are Lab approximations pending a matched native capture. In the
seed 350 browser fixture the first load was still 10 food, but delivery moved
from tick 492 to tick 532. See `tools/farm_motion_smoke.mts` for the measurement.

## Shift-queued building placement (#290, #406)

**Implemented:** a Shift-held placement sends `queue: true` on the `build`
command (`src/main.ts` `placeBuilding(kind, targets, queue)`), so a busy
builder falls in behind its current order instead of being pulled off it: the
foundation becomes an entry in the villager's `orderQueue`, tagged
`build: true`, and the idle builder in the same selection still starts the
site at once. A wall drag queues every segment after the first behind it.
A plain (unshifted) build remains a retask that replaces the whole plan,
clearing the builder's queue, and a queued entry whose site was finished by
another builder is skipped rather than re-read as a right-click onto the
completed building (no garrisoning into a finished watch tower).

**Simulation layer:** a queued plan now preempts the automatic worker
continuations: nearby-node retargeting on depletion and on unreachable
goals, farm reseeding, the fishing ship's return to a swept ground, the
hunter's carcass pickup, and the farm/fish-trap farmer assignment on
completion. Every one of these guards, the queued-build append and the
plain-build queue clear live behind `state.orderQueueVersion: 1`
(match format 19); a pre-v19 replay deletes the marker and keeps the exact
base behaviour, which `src/sim/replay.test.ts` pins by replaying a
queued-order + plain-build stream byte-identically to base `8434093` at
formats 13, 17 and 18. Each guard has its own deterministic test
(`game.test.ts`, `economy-hunting.test.ts`, `naval-units.test.ts`), and
`economy-construction.test.ts` covers two Shift-placed houses and a
Shift-queued gather completing in order.

**Limits (not implemented):**
- **Drag-place wall runs:** the reference allows dragging to place a whole wall in one gesture; we still place walls one segment at a time on individual clicks. The Shift-held mode queues them the same way separate clicks would.

## Garrison mechanics audit (extra arrows, healing, ungarrison)

- **Extra arrows (`volleyArrows` in `src/sim/game.ts`):** TC (`ownProjectile: false`, 0 empty -> capped at 10), Watch Tower / Guard Tower / Keep (`base 1` -> `max 5`), and Castle (`base 5` -> `max 21`) sum garrisoned unit DPS contributions using DAT `garrisonFirepower`, skipping dead passengers and guarding non-finite values.
- **Garrison healing (`updateGarrison` in `src/sim/game.ts`):** runs exclusively for completed buildings with `garrison.healRate > 0` (Castle `0.2 HP/s` > TC/Towers `0.1 HP/s`; Herbal Medicine multiplies `garrisonHealRate` by 6). Dead units (`dead` or `hp <= 0`) and Battering Ram passengers never heal; healed HP clamps strictly to `maxHp`.
- **Ungarrison & Back-to-Work:** `ungarrisonAll` searches 4 expanding `spawnFree` rings around the building footprint so released units never strand inside solid trees/buildings (retaining passengers safely inside if completely blocked), and `town-bell` off restores each bell-sheltered worker's prior gather/build job. Manual `ungarrison` currently leaves released units `idle` at the spawn ring rather than marching them to `rallyPoint` (preserved as a replay-safe approximation so historical v1..v19 replays remain bit-identical).
- **UI text cues:** the reference may highlight or annotate the build cursor differently under Shift; we have no such feedback.
- **Foundation legality recheck on Shift-held:** if a Shift-queued placement fails (e.g., overlaps with another building placed in the meantime), we reject it and keep the mode active. The player sees the rejection once and may click again or release Shift.
- **Queue length cap:** the queue accepts as many Shift-queued entries as the player clicks; a long palisade drag queues one entry per segment, with no cap yet.
- **Shift-placing behind a gathering villager waits for the node:** a queued foundation behind a working gatherer starts only when that work ends (or the node runs out), matching "fall in behind what it is doing"; the reference behaves the same way, but the delay can surprise (a house queued behind a 100-wood tree waits for the tree).

## Siege mechanics audit (ram garrison, trebuchet pack/unpack, splash & pass-through)

- **Battering Ram:** infantry garrison boosts movement speed and anti-building damage, never heals passengers, and ejects passengers onto `spawnFree` ground (avoiding water/obstacles) when the Ram is destroyed.
- **Trebuchet:** packed -> unpacking -> unpacked firing -> repacking transitions clamp `packingTicks >= 1` against non-finite durations, enforce DAT `minRange`, and stop cleanly on death/cancel.
- **Mangonel & Scorpion:** enforce `minRange` refusal (`tooClose`), `applyBlast` guards non-finite radius/damage and skips `dead`/`directHitId` (preventing double-kills), and Scorpion pass-through tracks `bolt.hitIds` so each enemy along the line is hit at most once.

## Herdable collection cue fallback (`animal_found`) and villager work foley volume (#400)

**Chosen fallback until next full audio import:** `sounds.json` defines
`animal_found` (`Play_Animal_Discovered`, Wwise event `825619767` -> embedded
media `36544150` in `Base.pck`), now declared in `tools/import-spec.json`.
Until `npm run import:aoe2` republishes `public/imported/aoe2/audio/manifest.json`
with `animal_found`, `resolveHerdableCollectionCue` falls back to the newly
claimed herdable's own imported `select` cue (`sheep-select` /
`dat-unit-305-select`) on the `'ui'` channel so discovering Gaia livestock gives
immediate audible feedback without cutting off unit `'voice'` acknowledgements.
Subtle villager `work*` animation foley (such as shepherd/hunter meat carving
`events/364962026`, whose source PCM RMS is ~0.0078 vs ~0.06–0.10 for combat and
deaths) plays at `worldSoundVolume` `1.0` instead of the `0.6` attenuation used
for combat/death/idle world events.

## The load's own task names a carrier's corpse art (#315)

**Demonstrated defect, fixed in the view:** `chooseAnimation` derived a
villager's task art from the gather order's target, so the moment the order no
longer named a node the resource kind alone decided. Food was the forager's
whatever its provenance: a farmer killed while carrying the harvest, or one
force-dropping it (`#414`), lay as the forager instead of the farmer. The
simulation already records the answer on the load itself -- `carrying.task` is
set on every gather tick (`game.ts`, `villagerTaskOn`) and is what `holdOf`
reads when a depleted target disappears -- so the fix is one branch in
`chooseAnimation`: when the order names no node and the load carries a task,
that task selects the variant. States where the order still names a node are
untouched (the target's farm/fish/animal answer keeps ruling, which is what
`farm-motion` and `naval` pin), and loads gathered before this field existed
fall back to the resource kind exactly as before.

**Limit (not measured):** which task art the reference draws for a villager
redirected, load in hand, onto a different node is unmeasured -- the load's
recorded task and the new node's task can disagree, and this fix deliberately
keeps the node's answer there. The native comparison decided for #312 would
settle it.
