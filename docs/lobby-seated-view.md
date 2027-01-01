# Seated isometric lobby view (#380)

The private live lobby (`lobby-live.html`) has an opt-in seated isometric
client for this seat's authorized server observation. The tactical marker
board remains the default and the fallback if WebGL is unavailable.

## How to open it

- Insert `&view=iso` **before** the `#` in a loopback lobby link, or use
  **Switch to isometric view (experimental)** below the live controls.
- The switch link carries only `port`, `room` and optionally `view=iso`.
  The initial fragment is stripped; the host or guest reconnect capability
  stays in the tab's `sessionStorage` under `lobby-live:<roomId>`. Switching
  or reloading reclaims the seat without copying a credential to the new URL.
- No authority, protocol, simulation, `main.ts` or network code changed. The
  page still speaks only to its loopback private lobby host.

## What the seated view does

- `src/view/seated-model.ts` is the pure view model. It works on the
  sanitized `LiveView` plus the public `LiveLaunchInfo` roster. It never
  imports or casts to `GameState`, a seed, replay, or another seat's data.
- `src/view/seated-scene.ts` is a small Three.js orthographic scene using
  only original geometric primitives: explored tile diamonds, pitched roofs
  and a town-centre pennant, villagers with hats and team-coloured tunics,
  trees and resource clusters. No owned graphics, textures or manifests
  are loaded. The pieces use the projection's pixel units, above the terrain
  and selection ring in depth. Meshes follow entity ids; like pieces share
  geometry and one flat-colour material. A clock-only update does not cause
  a WebGL draw. A single pending animation frame consumes the latest view.
- `src/view/lobby-seated.ts` draws the public HUD panels (own resources,
  selection, public scoreboard) and handles canvas input. Projection and
  hit-testing reuse `src/view/iso.ts` (`worldToIso` / `isoToWorld`,
  `TILE_W`/`TILE_H`). Tile +x is down-left and +y is down-right. Picking
  casts through drawn bodies first, then checks proximity to their feet;
  both are restricted to ids still admitted by the latest observation.
- `src/view/lobby-live.ts` keeps the existing WebSocket, session, selection,
  movement, train, delete, result and reconnect paths. In `?view=iso` mode it
  delegates rendering/picking to the seated client and sends the same public
  commands (`order`, `train`, `delete`). Left click selects an own present
  entity; right click orders the selected own entity to the clicked tile (with
  an optional present non-own context target). Wheel zooms, WASD/arrow keys
  pan in screen directions. After the result, Train and Delete are disabled.
  Right-clicking with a surviving unit sends only an own-unit ground order;
  both views show the host's refusal, not a simulated success or local error.

### Data boundary

- Only `view.entities` are rendered and pickable. `view.memory` (last-seen
  snapshots) is deliberately ignored, so no prior/hidden opponent data is
  drawn, picked or submitted.
- Terrain is drawn only for tiles that are both `explored === '1'` **and**
  have reported `terrain >= 0`. Unexplored tiles, missing visibility masks,
  and `terrain === -1` are omitted (dark background), never guessed or
  inferred from the other array.
- Terrain/explored deltas: the host omits those arrays while the fog string is
  unchanged. Both views use one seat-scoped cache, updated before scheduling
  the next frame. WebGL context loss discards the scene, picks and selection
  and redraws the marker board from that same seat's observation. On welcome,
  socket close or page exit, the cache, pending frame, picks, selection, HUD,
  actors, board pixels and result are cleared. A mismatched view closes the
  connection rather than mixing seats.
- Selection is reconciled against currently present own entities on every
  view; an actor leaving sight clears itself from selection and picks.
- The HUD uses `publicScoreRows` in `src/view/hud.ts` (extracted to share the
  `#374` `ScoreRow` shape) and `scoreTeamTotals` from `src/view/diplomacy.ts`.
  Scores come only from `view.scores`; an absent score is omitted, never shown
  as zero. Team and seat come from the public launch roster. Selected unit
  details come only from the present `ObservedEntity` (kind, id, hp/maxHp and
  own training/research fields the host already reports).

## Limitations and exact boundary to the full shared HUD

- The game `Hud`/`World` contracts take `ReadonlyGameState` and hidden state
  (fog, visibility, full entity stats, assets, command grid, minimap, audio
  and owned textures). The seated view does **not** call `Hud.updateScore` /
  `setSelection` directly because constructing/running the full HUD expects
  that hidden state and the owned UI assets. Instead it shares the pure
  `ScoreRow` + `publicScoreRows` helper and `scoreTeamTotals`, and renders
  plain DOM panels for resources, selection and scores. The exact boundary is:
  the seated HUD may consume only public `LiveView` fields (`scores`, own
  resources/population/time, present entities' public fields and own
  training/research) and the public launch roster; anything requiring
  `GameState` stays out until the shared HUD exposes a public-observation
  view model.
- Terrain elevation is not displaced in this prototype (flat tinted tiles by
  terrain id, not the reference art); unknown terrain is omitted as above.
  This is **not** complete fog parity with the game renderer: explored
  terrain is drawn as reported, unexplored/unknown tiles are omitted, and no
  visibility mask is invented. Own units are also only as current as the
  host's view interval.
- The scoreboard shows public seat, team, own mark, optional score and team
  totals; it does not show public ages/defeat flags (not in the sanitized
  `LiveView` type) and does not render the owned HUD skin.
- The view is loopback-only, open-content (FALLBACK_RULES), one private host,
  memory-only. No seed reconstruction, replay, debug-bridge broadcast, owned
  assets or fake players exist here.

## Toward full shared HUD and two machines

1. Publish a narrow public-observation HUD adapter (score rows, selection
   info, own resources) from the shared `#374` HUD layer so this view and the
   game HUD render the same component from `LiveView` without a `GameState`.
2. Add a shared public minimap/terrain adapter (or keep the marker board as
   the fallback) that accepts the same explored rows/terrain runs and current
   entities; elevate tiles if elevation is wanted.
3. For two machines, move the private host off loopback behind an
   authenticated HTTPS/WSS endpoint and serve the page over the same secure
   origin; the seated view needs no wire changes because it already uses the
   existing `lobby-live-protocol.ts` messages.

## Verification

- `npx tsc --noEmit` and `npx vitest run --maxWorkers=1
  src/view/lobby-seated.test.ts src/view/five-seat-view.test.ts
  src/view/iso.test.ts` cover the data boundary, camera, Three geometry,
  ray picks, reuse and loss. They **do not** establish browser visibility.
- In an isolated browser slot, run `OPEN_CONTENT_ONLY=1 npx tsx
  tools/lobby_live_smoke.mts` with and without `--iso`. Both require the
  requested mode, real host/guest input, movement, paid training, reclaim,
  terminal state, a refusal on the wire and in the page, leak checks and
  launcher cleanup. `--iso` also measures owner-coloured sRGB pixels in the
  composited viewport over the town-centre roof and villager tunic on both
  tabs. Set `LOBBY_LIVE_EVIDENCE` to an existing private directory to keep
  the opening screenshots even if a later step fails.
