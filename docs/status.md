# Project status

Current scope, not a chronological run log. Operational state and the latest
verification receipt live in [handoff.md](handoff.md); inferred or chosen rules
live in [ledger.md](ledger.md). The issue tracker is the work queue. Historical
checkpoint counts remain in git and [reviews](reviews/2026-10-01.md).

## Product direction

Human play and agent experimentation reinforce each other. The immediate target
is engaging shared play on Ysgramor and Artemis; the north star is historical
co-op campaigns generated from accounts and geography, then open-ended strategic
experimentation as the environment hardens. The smallest playable two-human
co-op scenario is delivered on the opt-in private live lobby (#316); the
household two-seat path remains competitive 1v1. [Priorities](product.md)
and [research decisions](research-directions.md) guide the next playable subset.

## Opt-in team simulation (#374)

`createArmyGame` supports 2–5 occupied seats on fixed teams, on the flat
prototype board by default or an opt-in generated Arabia (v5) or Black Forest
(v5) board with one start per seat on team arcs (#366). Allies share sight from
tick zero, not command authority. Conquest eliminates individual seats and ends
with `teamVictory` or a draw. `observe` includes allies, enemies and defeated
seats; `teamScores` sums seat totals. Army Regicide and Wonder victory are
unavailable. See
[team rules](ledger.md#opt-in-army-scenario-fixed-teams-and-conquest-374)
and `src/sim/team-rules.test.ts`. A loopback-only private five-seat lobby with
host settings, Start gating and pre-authorized model seats shipped as dev
tooling (#380, [ledger](ledger.md#private-loopback-live-lobby-380)); match
records v1–v21 remain strictly two-player, so no army wire format, household
multi-seat service or public lobby exists.

## Smallest playable two-human co-op scenario (#316)

The hand-authored scenario is pure shared data
([`src/shared/coop-scenario.ts`](../src/shared/coop-scenario.ts)): two humans
on **separate allied seats** — one army each, Britons and Inca when both are
loaded, substituted honestly from the loaded policy otherwise — versus one or
two live-model opponents, on a fixed seed (316), Arabia, population 200; the
objective is conquest under the engine's own team rules. The live lobby host
accepts `preset: 'coop-2v1' | 'coop-2v2'` and deals the room pre-configured
through ordinary host lobby actions, so 3–4 seat co-op rooms are now launchable
(five seats remains the default lobby). **Allied flares** are new on the live
wire: a flare message is checked against the dealt board and shared with the
sender's team only — the sender included — and the tactical board page can
drop and draw them; the builtin example AI is the tool's injected opponent
(`npx tsx tools/lobby_live.mts --coop-2v1`, loopback host, open content).
Evidence: `src/sim/coop-scenario.test.ts` (deterministic authored 2v1 battle —
an ally-shared sighting decides a real engagement, a fallen ally's team fights
on to the shared team victory — plus a lockstep 2v2 replay),
`src/shared/coop-scenario.test.ts` (preset data, fail-closed roster, lobby
actions) and `src/shared/lobby-live.test.ts` (the preset room over real
sockets: allied vision on the wire, allied flares both ways, invalid spots
refused, team-only delivery, a scripted concession ends the match for both
allies, and the recording replays from seed 316). `tools/lobby_live.mts` binds
`127.0.0.1` fail-closed by default and accepts explicit `--host <ip>` /
`--public-host <ip>` with same-origin `Host`/`Origin` admission for household
LAN play; pre-dealt co-op rooms align opponent grants at startup so two humans
can Ready and Start directly, and allied flares render in both the marker board
and isometric (`?view=iso`) views. Authored historical co-op scenarios
(Hastings 1066 2v1, Windsor 1216 2v2, Grand Siege of Windsor 2v3) are playable
through the setup picker and verified deterministically via
`tools/campaign-cli.mjs --verify`, alongside ready-to-launch five-player
200×200 Dark-Age Black Forest v5 co-op presets (2v3/3v2) with per-seat
clearing ponds and home-bank shore fish (#432; 41 multi-seed QA gates). Limits:
Regicide and Wonder victory stay
unavailable in army matches, and opponents in `tools/lobby_live.mts --coop-*`
default to the local example AI unless `--live-model` is explicitly authorized.

## Play

- Ysgramor: <http://localhost:5173/>; independent solo: <http://localhost:5173/?solo=1>.
- Tailnet: <https://ysgramor.tail6e864b.ts.net:5173/>.
- Artemis local-art gateway: <http://localhost:5174/>.
- Public open-content build: <https://empires.gszep.com/>.
- Standalone development: `npm install`, then `npm run dev`. When the managed
  host occupies 5173, use `npm run dev -- --port 5175`.
- Solo `?map=islands&seed=3` (plus `solo=1` on the shared host) selects a board;
  F10 settings select map/seed/civilisations/mode without editing the URL.
   Shared setup is controlled by player one. Controls are in [play](play.md).

The installed household release (Ysgramor `:5173` shared host, `:5175` live
model 1v1, Artemis `:5174` gateway) and the automatic public deployment are
recorded in [shared play](shared-play.md#installed-arrangement) and
[handoff](handoff.md); this page does not restate release versions. Code and
JSON metadata are release-pinned; bulk art/dependencies remain shared local
resources.

## Delivered scope

| Area | Working scope | Evidence and limits |
| --- | --- | --- |
| Simulation | Fixed-20Hz deterministic economy, construction/repair, production/refunds, gathering/hunting/farms, combat/projectiles/armour/elevation, garrisons/transports, research (queued per building, paid at queue time, #293) and fog memory; manual-derived player score (#139); per-step cost-effect rounding (#301) and floored discounted research (#302/#260); DAT-derived trebuchet packing (#259); packed idle trebuchets no longer auto-deploy (#131); Siphons charge kept vs buildings (#242); first-full/half-extra monk healing stacking (#267); Mangonel-family automatic friendly-blast avoidance; DAT building-prerequisite chains, Shift-queued plan preemption, solid gold/stone/berries stand-off with 6-co-miner unstack spacing, and gate lock/unlock (formats 19–20, #405/#406/#413); sparse per-seat state accessors (#382); walking/settling/boarding separation and melee approach spacing (formats 16–18, #373/#384/#383/#365); cached blocked-endpoint path queries (#175); Steam DE-calibrated unit/builder/Gaia collision avoidance (#439), Ring-0 solid-resource gather clearance (format 21, #427), shepherd/TC sheep-rally continuation, DAT drop-off auto-gather including the Inca Settlement, and one-worker-per-farm distribution (#429/#430/#436) | `src/sim/`; public-command outcome tests and deterministic replay; behaviour changes are recording-version gated (legacy recordings replay unchanged); 41 multi-seed BF-200 co-op QA gates in `map-quality.test.ts`; targeting prediction/legacy-order boundaries in ledger |
| Civilisations | Britons, Franks, Goths, Teutons, Japanese, Chinese, Byzantines, Saracens, Turks, Vikings, Mongols, Celts and Inca (first playable slice, #199) with roster/research/bonus/art integration | [coverage](civilization-coverage.md), [bonus contract](civilization-bonuses.md); October 5–6 current-build (185872) calibrations: Turks #302, Vikings #301, Mongols #305 (Nomads persistent housing), Byzantines #267, Chinese #260, Saracen Bimaristan #285, conversion stats #178; Celts livestock #304 and Stronghold geometry #306 remain open, shared Trade Cart audio gaps #271; Inca free-llama team bonus delivered (observation v12, shared v10); Settlement auto-reseed toggle delivered (#321, recording v13/shared v11; marker-less saves remain Mill-only), counted farm queues remain #345; wider catalogue is inventory only |
| Buildings/specialists | Additional TCs, fortifications with authoritative automatic gate state, monasteries/relics (stored relics raise the building flag, #291), siege, ram foot-gunner crews (#302), conversion snapshots, nested cargo capacity and owner-preserving mobile-carrier conversion | [buildings](civ-buildings-integration.md), [specialists](civ-specialists-integration.md), [conversion](conversion-reference-checklist.md); gate trigger distance/timing remain inferred ([ledger](ledger.md), [gate calibration](gate-calibration.md)) |
| Naval | Briton dock roster, transports, trade cogs and fish traps; enabled profiles' regional ships; distinct snapper/salmon/dorado and shore fish | Owned DAT/task/art imports; all four fish identities gather/deplete/bank in open and imported modes and retain original art in fog; no claim of every native exception |
| Modes/shared play | Solo and household two-seat play (including an owner-run live model player 2 through a verified OpenCode session, #397), reconnect/checkpoints, Regicide/Treason, locked diplomacy/tribute, configurable population ceilings and opt-in Wonder victory through menu/headless/replays; in-game chat with team/all audiences on the household host and the private live lobby (#318); opt-in private live lobby (#380) dealing the hand-authored two-human co-op scenario (#316: separate allied seats, shared allied vision, allied flares, team victory) as 2v1/2v2 presets | [shared play](shared-play.md), [Wonder evidence](wonder-victory.md), [co-op scenario](#smallest-playable-two-human-co-op-scenario-316); chat is relayed out of band and never enters commands, checkpoints, replays or checksums (`src/shared/chat.*`, relay tests in `server.test.ts`/`lobby-live.test.ts`); the installed Ysgramor release is in [shared play](shared-play.md#installed-arrangement) |
| Maps | Arabia, Black Forest, Islands, Windsor, Senlac and painted proof; RMS-inspired phases, surveys, elevation, relics and corrected spacing; global Islands fish reach both resource-islet coasts; new matches deal all eleven Arabia biomes (#118), place Islands deep-water fish offshore per RMS zone clearance (#95) and use Arabia's DE-calibrated v5 opening — straggler trees, starting rings, woodlines and level pond skirts (#398/#399); five-player 200×200 Black Forest v5 army boards deal per-seat clearing ponds and home-bank shore fish (#432), Inca Champi guards fix the Windsor accounts (#433), and multi-seat Windsor boards carve navigable `TERRAIN_SHALLOWS` rivers with clumped groves (#435) | [generation design](map-generation-design.md); home-land mirroring and native placement/slope semantics remain inferred; native Islands seasons/additional objects tracked in #274; Arabia snow dusting (#118), native fish counts/water mask (#95) and relic masks (#130) remain open; legacy seeds unchanged via map markers |
| Rendering | Owned x1/x2 sprites and ordinary A/B attack graphics, masks/contours/shadows, fog memory, source-backed water/foam, native blend families with composed blend windows joined across tile edges (#320, the #284 tile-grid seams) and shoreline tile-grid correction (#284), terrain plants and their shadows, Town Center DAT cast-shadow deltas and annex shadows (#288), ground-cast tree/unit/ship/rally-flag/scatter shadows through the shared clamp-and-double pass (#395/#396), and draped sloped farms over world hillshade (#404/#417); BC4-compressed shadow and building-damage sheets with a pixel-identical PNG fallback, GPU-instanced static trees/resources and scatter behind viewport culling, coalesced fog/scatter/minimap texture uploads and native WebGPU adapter warm-up with hardware limits (#438); smooth curved shorelines over a continuous wet-coverage field with zero-seam beach/grass joins (#431); live Blacksmith `smoke_chimney` and three-stage Trebuchet pack/unpack animations (#441/#442); multi-layer projectiles (#297), staged farm construction terrains (#296) and per-age annex player colour (#294) | [blend coverage and shoreline evidence](terrain-blend-coverage.md), [decode contract](block-decode-contract.md), October 5 smokes in [handoff](handoff.md); farm stage thresholds are inferred; native compositor and exact calibration remain open |
| UI | Native command cells/icons/cursors, garrison/training/production controls, notifications/confirmation/end screens, map menu and persistent options; units selectable over farms while right-click retains crop targeting (#289); research shown in the production slot and cancelled with a refund (#295), with queued research icons and indexed cancel (#293); in-game command help with the immediate next age's prerequisite status (#392), minimap right-click and Shift-queued ground orders (#391), the one-shot flare with exclusive armed intents (#389) and the ram Garrison board intent (#418); score panel totals (#139); owned-mode technology tree from CivTechTrees (#138); top-bar labels from the owned distance-font atlas (#92), non-overlapping Market Buy/Sell layout and fitted Age Advance banner (#437/#440), pixel-exact screen-space marquee box (#434); `Ctrl+Alt+R` solo resource cheat for testing | [UI reference](ui-reference.md), [feedback review](reviews/2026-09-24-issue58.md), owned/fallback `tools/farm_selection_smoke.mts`, `tools/research_cancel_smoke.mts`; browser text rasterisation and some surfaces remain approximations |
| Audio | Voices, combat/construction/ambient playback, layered action timing, herdable-discovery cue and villager work foley (#400), and 27-track soundtrack | [audio reference](audio-reference.md); missing streams and native mix/spatial behaviour remain tracked |
| AI | Observation-only economy/building/combat strategy, coastal fishing, public-command sheep return, staggered multi-seat AI decision ticks (#438), bounded late-game castle/trebuchet production and attacks, and the #124 finishing repertoire: full blacksmith attack/armour lines, the four economy technologies, unit upgrades (pinned Britons/Inca prices, `finishing` A/B control) and a Castle-Age siege-workshop/ram follow-through | [fishing](ai-fishing.md), [siege](trebuchet-automation.md), herding outcomes; staged siege and ram chains pass; AI stops housing at the effective population ceiling and answers announced enemy Wonder deadlines (#281); deterministic repertoire, ram-plan and faster-decisive-victory tests in `src/sim/ai-finishing.test.ts`; #124 closed and Dark-Age integrated acceptance passes under `AI_PROGRESS_ACCEPTANCE=1` (`src/sim/economy-strategy.test.ts`) |
| Agents/replays | Browser/Node share commands; versioned observations (protocol 12: research queues, scores, own effective ceiling, announced Wonder timers and optional livestock identity) and records (format 21 adds Ring-0 solid-resource gather clearance, `solidResourceVersion: 3`; format 20: gate lock/unlock, co-miner unstack, DAT building prerequisites, Shift-queue preemption, manual drop-off, tower aim, fallow-reseed patience and solid resource stand-off; formats 14–18 added in-field farm motion and the separation family; historical formats retain their simulation policies), subprocess/WebSocket/MCP agents, deterministic batch/replay tools | Provider-dependent tests opt-in; open fallback stops at Castle Age |

<!-- current-claims:start -->
- #179 (CLOSED): Briton scoped roster/research completion; native conversion exceptions remain separate.
- #180 (CLOSED): Frankish unique-tech/elite and Heresy acceptance completed.
- #55 (CLOSED): Terrain plants are drawn; density calibration and final compositing remain separate.
<!-- current-claims:end -->

Briton/Frank scoped completion includes fortifications, relics, Warwolf and unique
research. [Civilisation evidence](civilization-coverage.md#briton-completion-pass-2026-09-26)
and [terrain evidence](dat-field-audit.md) retain their source and fidelity limits.
Zero-time bonuses follow their explicit prerequisites without an extra producer
gate; a native paid Frankish farm without a Mill and a Briton control establish
the Feudal case ([calibration](free-research-calibration.md), #254). Current-build
Bimaristan rate/overlap/self/relic controls and speed/reset observations are in
[Bimaristan](bimaristan-calibration.md) and [speed](speed-calibration.md). The
October 5–6 run used the installed build 185872 as evidence by owner decision;
results are in [ram crew](ram-crew-calibration.md), [population](population-calibration.md),
[Turks](turks-calibration.md), [Vikings](vikings-calibration.md),
[Mongols](mongols-calibration.md), [Byzantines](byzantines-calibration.md),
[Chinese](chinese-calibration.md), [Samurai/Kataparuto](samurai-kataparuto-calibration.md),
[siege targeting](siege-targeting-calibration.md), [Siphons](siphons-calibration.md),
[conversion stats](conversion-stats-calibration.md), [Islands](islands-calibration.md),
[relics](relic-placement-calibration.md), [shadow overlap](shadow-overlap-calibration.md)
and partial [Caravanserai](caravanserai-calibration.md), [Stronghold](stronghold-calibration.md),
[Celtic livestock](celts-livestock-calibration.md), [Incendiaries](incendiaries-calibration.md),
[gates](gate-calibration.md), [fog animation](fog-animation-reference.md) and
[Arabia snow](arabia-snow-calibration.md) references. The installed build 185872 is
the calibration reference by owner decision (#312); the pinned build is no longer used.

## Imports and fidelity boundaries

### HUD distance-font first surfaces (#92)

Owned resource values, population and age now use the reference's RGB distance
glyph atlas, losslessly subsetted by the UI importer. Accessible DOM text and
CSS fallback remain; other HUD text still uses the composite TTF face. The
private HUD browser probe covers nonblank pixels, unchanged-label caching,
DPR1/2 and fallback. A supplied build185872 capture now calibrates counter/age
weight and black outlines: all six matching labels meet the ledger's fixed
coverage/core/outline tolerances, including an estimated-native-background
outline control. White tint is widget-sourced; weight/edge/halo settings are
**fitted**, not native uniforms. Exact geometry, other scales and the modern
multi-page shader remain unverified; this is **not** native pixel parity or
completion of #92. See the
[ledger](ledger.md#92-first-owned-distance-font-surfaces-2026-10-06). Requires
coordinated full import before rollout; private output is not published.

The Persian audio publication blocker (#271) has a narrowly scoped, owner-approved
resolution: three absent Trade Cart events are explicitly `unavailable`, while
other missing events and broken audio still fail. The isolated eight-profile
audio fixture passes with 4321 playable cues and exactly 3 gaps; the regular audio
browser acceptance passes. Persians itself is not enabled: its preserved profile
still needs integration, full regeneration, civilisation-specific browser checks
and the owned checkpoint. See [handoff](handoff.md) and
[audio evidence](audio-reference.md#reviewed-persian-trade-cart-source-gaps-271).

`npm run import:aoe2` is the only full publication entrypoint. It resolves pinned
owned depots, verifies source container integrity, imports DAT/RMS/UI/audio and
converts sprites/blends. Enhanced Graphics Pack art is sourced at scale 2 and
drawn at half size; atlases above 8192px continue on pages. Western x1 monk sources
were recovered and installed. A newly consumed Slavic x1 file still needs default
depot copy-back (#277); its existing original recovery copy validates. See
[source integrity](source-integrity.md).

Production colour art uses PNG; BC4 shadow and building-damage sheets decode
on-GPU where the adapter offers `texture-compression-bc`, with a
pixel-identical PNG fallback (`?textures=png`) and decoration scatter shadows
kept on PNG — the first #163 rollout (#438). Player-colour masks stay PNG
(#323). RGB565 endpoint promotion is corrected; permitted vendor interpolation
is distinct from that bug. [Compression evaluation](block-compression-evaluation.md)
records the measured allocation benefit and pixel-equivalence limits.

Sprites load on demand. Scene-required pages may exceed the soft residency
budget — now VRAM-aware, 512 MiB on software/low-memory adapters up to 2 GiB
on hardware GPUs; it is not a hard total-memory cap. Eviction, warm grace and
idle expiry are chosen application policies. Living units retain their last complete pose
while a cold body/colour/shadow/composite page loads, following position and
depth; first appearance waits for those layers together (#287). Other first-use
or expired art can still be temporarily absent. The private-browser regression
holds a first public move's pages: 11/12 missing-body frames before, 0/12 after.

Asset manifest schema 4 interns repeated frame arrays while retaining every
hotspot/page/scale. Seven-profile metadata measured 552→53MB; whole-manifest
expansion reproduced its original SHA256. Legacy inline metadata remains readable.
This removes a reproduced JavaScript string-limit failure (#268); it does not
change the PNG decoder or establish an FPS improvement.

Layer-aware, namespace-independent atlas reuse has a full owned x1 verification:
24715 cached/fresh publication files are byte-identical after a real BC1 correction;
the single controlled run saved 31.03% atlas elapsed time and 32.67% aggregate CPU.
See [cache verification](reviews/2026-10-02-atlas-cache.md) for inputs and limits.

Owned files do not settle every engine rule. Conversion exceptions, volley/charge
cadence, zero-time activation order, RMS window/placement semantics and
audio mixing remain explicitly qualified in the ledger. Closed scoped civilisation
tickets are not a claim of complete native-DE equivalence.

The machine-check, memory-pressure and provider-stall incidents have distinct
evidence. Do not reuse one incident's diagnosis for every later failure.

## Verification

Verification is exposed through npm: selected/full tests alongside public build,
then owned import tests and real-browser smoke for the complete checkpoint.
`npm run verify:owned` is the commit checkpoint; [testing](TESTING.md) records the policy;
`tools/session_start.sh` reports the actual latest run, not a recalled count.

The [orchestration workflow](orchestration.md) adds issue-backed Project helpers,
parallel durable worker worktrees, compression checkpoints and tracked-text
footprint measurements. Public GitHub Actions uses conservative PR selection
and full main/nightly checks, with a documentation-only PR fast path; it does not
replace the owned checkpoint. The linked `gszep` Project #1 has live helper
read/write/readback verification and the open backlog (#292). No automatic
distributed task claims or compression threshold service is claimed.

The harness targets OpenCode V2: Opus 5.5 coordinates bounded Haiku 4.5 workers,
with Astra escalation and independent review. Live role routing and resolved
permissions were verified on October 4, 2026. The installed-CLI safeguard smoke
passed eleven native-shell cases and completed-tool heartbeat recording; fixture
tests are supplementary, not a substitute for that execution evidence. Writable
children use an initialization/session-move handshake before implementation.

Feature-specific browser acceptance is additional. `node tools/acceptance.mjs plan
HEAD` lists mapped scenarios and unmapped changed paths; `run <scenario>
<scope-note>` records a pass/failure bound to code and imported JSON metadata.
`check HEAD` rejects stale/missing selected receipts. The registry is deliberately
explicit about known gaps and endurance tiers; it is not universal coverage.
Review its generated scope diff for changes to assertions, supplied state and
time limits. #124's Dark-Age-start acceptance (`tools/acceptance.json`
`ai-progression`) now passes under `AI_PROGRESS_ACCEPTANCE=1` alongside the
Feudal-start component fixture.

The first-15-minutes playtest sweep (#378, `tools/playtest-sweep/`) complements
those: the headless `sim-sweep` plays real openings through public commands and
reports every opening invariant, and the private-browser `browser-sweep` adds
real DOM and WebGPU pixel checks plus an eight-view visual oracle against the
reference captures. The combined `tools/playtest-sweep/regression-gate.mjs` gate
passes 184/184 sim invariants, 57/57 browser checks, and 8/8 visual-oracle PNG
diffs, and its lumberjack parity check banked first wood at 88.4/89.8 s
against Steam DE's measured 93.0 s. Owned verification also runs its waves
concurrently when host capacity permits, and Python importer tests shard in
parallel behind a pre-fork copy-on-write DAT warm-up (#378).

Population setup (#253) is verified through real menu selection, solo reload and
restart, a headless record loaded through the browser file input, CLI/batch
replay and private host/guest checkpoint/rejoin. Paid production stays at 100%
when the chosen ceiling is full despite spare houses, then releases after a loss;
Gothic Imperial+10 still requires housing. On the installed build 185872 the
reset-lobby default is 200 and Goths reach 210 only in Imperial with surplus
housing ([population calibration](population-calibration.md)); pinned-build
runtime remains unverified. [Population/Wonder evidence](wonder-victory.md) records
the checkpoint verification; latest checkpoint results come from session startup.

### Waves 1–3 measured receipts (`91a0c95`)

- **Renderer (#438):** a bounded `requestAdapter` warm-up (6×100 ms) survives
  Linux Chrome 162's one-shot cold-start GPU-process failure and requests
  hardware limits above r180's 8192/256 defaults; 2,216 BC4 shadow sheets
  decode on-GPU (decoration scatter shadows stay PNG); static trees, resources
  and scatter draw as GPU-instanced batches behind viewport culling — a dense
  forest pan fell 3,639→148 draw calls and rose 4.0→58.0 FPS; six view scanners
  on the spatial `nonResRefs` index run 32.4× faster, and coalesced
  fog/scatter/minimap uploads make eco-counters 92×, score 11.8× and
  construction cues 160× faster.
- **Simulation/playback (#438, #443):** heavy-tick `TickPlayback` pacing keeps
  one heavy tick plus its hash per frame; late-Windsor `stepGame` runs
  22.44→5.39 ms/tick and `synchronizationHash` 160→15 ms; lean resync
  snapshots are 80% smaller and 250-tick delta catch-up 99.98% faster;
  Late-Windsor play moved 6.2→40.6 FPS (p50 16.7 ms) and a 5-player BF-200
  board holds p50/p90/p99 = 16.7 ms with 55% idle. The simulation still runs
  on the render thread: the measured next lever is a Web Worker sim split,
  not WASM leaf kernels (only 1.06–1.36× on this host).
- **Playtest QA (#432/#433/#435):** 41 multi-seed 5-player BF-200 v5 co-op
  gates pass across seeds 523–532 — fair reachable openings, legal Inca
  rosters, wet-pond/dock gates and 2,000–20,000-tick five-AI-seat runs.
- **Steam AoE2:DE telemetry flywheel** (`tools/native-telemetry/flywheel.mjs`):
  23/23 regression gates and 9/9 calibration targets are green across the
  Arabia opening (#349), gather clearance (#427, 0.701t), unit/builder/Gaia
  collision (#439, 0.390t/0.246t/0.388t) and live active combat (#272,
  +5/+5 kills, −4 HP at 2.0 s, 18.0 s/18.4 s time-to-kill), captured
  hands-free with zero install-tree writes.

Durable pre-Wave measurements, with their original scope:

- Ten-ship estimated RGBA residency: 3.88GB→0.875GB, identical rendered pixels.
- 156.67-minute browser soak: no invalid bindings; peak estimated sprite data
  3,329.88MiB; the Windsor 10× spike was later traced to repeated blocked-endpoint path searches and reduced (p95 131→42ms, #175). See [performance report](reviews/2026-09-23-performance.md).
- 27-track natural music cycle and 39-minute combined audio/browser soak; the latter
  completed 19 tick-limit rounds. These are not physical-GPU FPS or AI victory claims.

## Projection invariant

AoE2 tile +x projects down-left and +y down-right; tile(0,0) is the diamond's top.
`worldToIso`/`isoToWorld`, minimap mapping/image transform, sprite facing,
blend-neighbour indices, tile-corner UVs, wall/gate axes, surveyed-map transpose
and water framing must agree. Player 1 at x=W/4 is on the screen's right.
Verify a projection change against a mirrored previous layout to the tile;
sprites themselves must not be mirrored. Water shader-world x is the mirror of
tile x; the eye is along world(1,-1). DAT footprints and RMS remain in tile space.

## Remaining work

See the tracker, bugs first; [handoff](handoff.md) names operational blockers.
The scoped completion declarations in [current-claims.json](current-claims.json)
are checked against the tracker and the mirrored block above by
`node tools/check-current-docs.mjs`. Targeted #264 wording guards also read
status, handoff, backlog and overnight; reviews, ledger and other prose are
excluded. This bounded regression check does not certify arbitrary prose as fresh.
Not yet delivered: historical campaigns generated dynamically from arbitrary
battle accounts and geography (hand-authored Hastings 1066 and Windsor 1216
co-op scenarios are delivered), public multiplayer, selectable formations,
unlocked diplomatic relations/cooperative victories, native final compositing,
all owned civilisations, complete RMS/elevation fidelity and several HUD surfaces.
The Wonder has an opt-in fixed 200-year completion countdown with owned banners,
public focus/notices and solo/shared/replay preservation; automatic map-size
defaults and matching-build calibration remain open ([evidence](wonder-victory.md)).
The [DAT](dat-field-audit.md), [manual](manual-audit.md) and
[provenance](genie-rms-provenance.md) audits distinguish actual remaining gaps from
old requests that were already implemented.
