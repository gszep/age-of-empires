# Private lobby specification (#380)

The original's private unranked multiplayer lobby is the baseline for workflows
and settings, rebuilt as an original Lab interface, with any slot controllable
by a live model. First target: two allied humans on two machines versus three
independently controlled model armies (#380, #374). Today no lobby exists —
one fixed two-seat household match (docs/shared-play.md:3, server.ts:47). The
original's option values and defaults are never asserted; rows needing them
say **needs runtime capture** (#380 inventory). "roster.patch" cites the
reviewed contract /tmp/opencode/empires-handoff/roster/roster.patch; P1..P3 is
build order; `new` fields do not exist yet.

## 1. Lobby areas

Columns: simulation today (path:line) — lobby shows — data field — evidence needed — order. No row is present but inert.

### Room

| Setting | Today | Lobby shows | Field | Evidence | Order |
|---|---|---|---|---|---|
| Visibility | no room; fixed match (server.ts:47) | enabled: host creates an invite-only private room; no public listing | `new Room` | needs runtime capture (native visibility modes) | P1 |
| Invitation | none; a gateway URL is today's entry (shared-play.md:64) | enabled: host issues invitation links | `new RoomInvite` | needs runtime capture (native invite flow) | P1 |
| Password prompt | none | disabled: invitation token is the room credential; native flow needs runtime capture | `new`, later | needs runtime capture | P3 |
| Spectators (enable/delay) | none; spectator seats rejected (roster.patch `spectator-seat`) | hidden: command seats only this slice | — | needs runtime capture (spectator delay) | P3 |
| Hidden civ | none; picks rendered to every seat (hud.ts:783-785) | disabled: seated players see every pick; native option needs runtime capture | `new`, later | needs runtime capture | P3 |
| Region | none | hidden: single private household host; no matchmaking | — | needs runtime capture | P3 |
| Chat | none | disabled: no chat transport yet | `new`, later | needs runtime capture | P3 |

### Player slots

| Setting | Today | Lobby shows | Field | Evidence | Order |
|---|---|---|---|---|---|
| Slot assignment | partly: URL picks seat 1/2 (server.ts:118); not admission (#380 admission) | enabled: server assigns exclusive seats on invitation, each a unique army id 1..5 (0 is Gaia, never a seat; roster contract) | `new RoomMembership`; `ArmySeat.id` | five-seat sim slice under review (#374) | P1 |
| Team | none: fixed 1v1, no teams (#374) | enabled: host sets team 1..5 per seat | `ArmySeat.team` | five-start sim slice (#374) | P1 |
| Colour | none: colour implied by seat | enabled: host assigns unique colour 1..8 | `ArmySeat.color` | none | P1 |
| Civilization | partly: host picks both (hud.ts:765-786) | enabled: host assigns each seat's civ from server `availableCivs` | `ArmySeat.civ` | none | P1 |
| Controller (lab) | partly: one fixed live P2 (server.ts:40-46) | enabled: see §2 | `SeatController` | per-seat controller slice (#374) | P2 |

### Map

| Setting | Today | Lobby shows | Field | Evidence | Order |
|---|---|---|---|---|---|
| Location (map) | yes (match-setup.ts:39-46) | enabled, host-only | `MatchSetup.map` | native location list needs runtime capture | P1 |
| Seed (lab) | yes (match-setup.ts:11; setup-screen.ts:76-79) | enabled, host-only | `MatchSetup.seed` | none; the native single-player setup screen has no seed (aoe2de-menu-evidence.md:207); multiplayer lobby needs runtime capture | P1 |
| Map size | partly: fixed 120 tiny / 392 Windsor (play.md:34,141) | disabled: generator fixes size; native sizes need runtime capture | `new`, later | needs runtime capture | P3 |
| Map style | none | hidden: one generator family | `new` | needs runtime capture | P3 |
| Map preview | none | disabled: no pre-launch render | `new` | needs runtime capture | P3 |
| Team placement | none: no teams (#374) | disabled: five-seat placement set by sim slice; native options need runtime capture | `new` | needs runtime capture | P3 |
| Shared exploration | none: per-seat fog (#374 comment) | disabled: allied shared vision not simulated | `new` | needs runtime capture | P3 |

### Game rules

| Setting | Today | Lobby shows | Field | Evidence | Order |
|---|---|---|---|---|---|
| Game-mode variants | yes: random-map/regicide (match-setup.ts:8) | enabled, host-only | `MatchSetup.mode` | native variant list needs runtime capture | P1 |
| AI difficulty | none | disabled: model seats carry explicit identity, not difficulty; no substitution (#380) | — | needs runtime capture | P3 |
| Resources | none: fixed standard start | disabled: generator fixes start resources | `new`, later | needs runtime capture | P3 |
| Population | yes: 25..500 (match-setup.ts:18; play.md:106) | enabled, host-only | `MatchSetup.populationLimit` | none | P1 |
| Game speed | yes: shared, any seat (server.ts:156-161; play.md:143) | status display, not a lobby control: the authoritative speed is shown; speed is changed in-match as today | match settings `speed` | none | P1 |
| Reveal map | none: F4 is view-only (play.md:94) | disabled: not a match setting | `new`, later | needs runtime capture | P3 |
| Starting/ending age | none | disabled: fixed starting age | `new`, later | needs runtime capture | P3 |
| Treaty length | none | disabled: no treaty mechanic | `new`, later | needs runtime capture | P3 |
| Victory / time | partly: conquest shipped (evidence-coverage.md:35); Regicide is the game mode (play.md:118); the Wonder countdown is a separate toggle (match-setup.ts:19; play.md:111) | enabled: mode and Wonder toggle are separate entries; other victory settings not rendered | `MatchSetup.mode` + `MatchSetup.wonderVictory` | native victory list needs runtime capture | P1 |
| Team locks | none: locked anyway (play.md:132) | disabled: teams fixed by roster at launch; diplomacy read-only | — | needs runtime capture | P3 |
| Team assist | none | disabled: no ally-assist mechanic | `new` | needs runtime capture | P3 |
| Speed lock | none | hidden: one shared speed channel | `new` | needs runtime capture | P3 |
| Allow cheats | none: shared servers refuse (play.md:98-100) | disabled: refused server-side | — | needs runtime capture | P3 |
| Turbo | none | hidden: no turbo pacing | `new` | needs runtime capture | P3 |
| Full tech tree | none | hidden: rosters come from owned data | `new` | needs runtime capture | P3 |
| Farms | none: rules fixed (#321) | disabled: farm rules fixed by import | `new`, later | needs runtime capture | P3 |
| Recording | partly: replays load and verify checksums (play.md:203); automatic shared-match recording is implementation required | enabled: every match recorded automatically | existing replay JSON + new auto-record | native record toggle needs runtime capture | P1 |

### Ready and start

| Setting | Today | Lobby shows | Field | Evidence | Order |
|---|---|---|---|---|---|
| Guest Ready | none: `ready` is a snapshot ack (server.ts:151), not readiness (#380 admission) | enabled: per-seat ready flag; native ready circle (aoe2de-menu-evidence.md:182-183) | `new Membership.ready` | readiness transitions need runtime capture | P1 |
| Host Start | partly: P1 restart starts immediately (server.ts:162-167) | enabled: unlocked only when every occupied human seat is ready | `new` start gate | countdown needs runtime capture | P1 |
| Reset | greyed (setup-screen.ts:34-36) | disabled: native semantics unverified (aoe2de-menu-evidence.md §8.3) | — | needs runtime capture | P3 |
| Randomize | greyed (setup-screen.ts:36-38) | disabled: native semantics unverified; seed Random stays (play.md:102) | — | needs runtime capture | P3 |
| Leave / rejoin | partly: resync (server.ts:152); disconnect pauses (server.ts:171-181); no credential | enabled: token reconnect reclaims the same army | `new` seat credential | native reconnect flow needs runtime capture | P1 |
| Rematch | partly: host Restart sends the retained `activeSetup` (main.ts:668-673) and the server relaunches (server.ts:162-167) | enabled: relaunch same roster and setup after match end | roster + `MatchSetup` | native rematch needs runtime capture | P2 |

## 2. Lab extensions (model seats)

- Controller per slot is data: `human` or `live-model` with `id`/`providerID`/`variant`
and no auth material (roster.patch `SeatController`); generation stays behind the
separate per-match grant. Any slot may be either kind, on any team. A failed model
seat never falls back to a paid provider or to the built-in AI (#380 body: no paid
fallback, no silent bot substitution); it reports failure and stays idle.
- The host picks provider and model per model slot from the server allowlist
(`RosterRules.enabledModels`); anything else is rejected fail-closed
(`model-not-enabled`).
- Per model slot the lobby shows a request limit (host-set cap on in-flight and
per-period requests, extending today's single-seat `canRequest()` gate,
server.ts:195) and live status. `LiveController.onStatus` (server.ts:42-45)
reports only phases `requesting`/`received`/`discarded`/`failed`/`stopped`
(live-controller.ts:9-13) plus a sanitized reason; the status vocabulary and
remaining-budget readout are new telemetry whose phase mapping must be defined.
- No clutter: model controls sit behind a collapsed "Model seats (lab)"
disclosure in the Players panel. An all-human room renders the ordinary setup
unchanged — the legacy 1v1 roster is explicit data (`legacyTwoHumanRoster`) —
so nothing model-related appears unless a seat says `live-model`.

## 3. Permissions, sequence, reconnection, enforcement

- Host owns all setup — roster, teams, colours, civs, map, seed, mode,
population, Wonder — per the admission decision's host-only setup (#380
admission). Today's host instead takes a seat from a URL parameter
(server.ts:118), accepts duplicate claims for one seat (server.ts:142) and
lets any joined peer change shared settings (server.ts:156-161): gaps the
lobby closes with authenticated, server-side host checks, not interface
promises. Guests see read-only values (shared-play.md:103; hud.ts:750-762);
their actions are accept invitation, ready/unready, reconnect, resign/leave.
- Sequence: host creates the room and configures roster and setup → issues
invitations → the server assigns exclusive seats and rejects duplicate or
invalid claims (#380 acceptance) → each human readies; readiness clears on any
setup change or disconnection → host Start unlocks only when every intended
human seat is ready and every model seat holds generation authorization →
launch broadcasts authoritative settings to every client (#380 body).
- Reconnection: admission issues a per-seat credential; an interrupted guest
re-authenticates, reclaims the same army and receives a snapshot (today
server.ts:145,152). The server pauses on a seat's last disconnect
(server.ts:171-181) and must not restart accidentally (#380 acceptance).
- The server, not the interface, enforces: seat exclusivity and claim
validation; the protocol version gate (server.ts:127); setup validation
(server.ts:163) and fail-closed roster parsing; ready state and start gating;
command ownership — no human commands a model seat or another player's army
(server.ts:123-125 today; cross-seat rejection per #374); authoritative
settings preserved through launch, reconnect and checkpoint (#380 body);
per-seat authorized observations only (#374); admission separate from model
authorization; no credentials in rosters, logs or UI (roster.patch).

## 4. First playable lobby cut

Rows needed for two allied humans versus three model armies:
- Room: visibility, invitation. Slots: assignment, team (1,1,2,2,2), colour,
civ, controller (three distinct live models, each with generation
authorization, a request limit and status delivery). Map: location, seed.
Rules: game mode, population, victory (Wonder), recording. Flow: guest Ready,
gated host Start, token reconnection.
- Everything else stays disabled-with-reason or hidden until its evidence and
simulation support exist. Two-browser plus real two-machine acceptance is
required before this cut is called delivered (#380 body).

Sources: issues #380 and #374 (bodies and comments); docs/aoe2de-menu-evidence.md,
docs/play.md, docs/shared-play.md, docs/evidence-coverage.md; src/match-setup.ts,
src/view/setup-screen.ts, src/view/hud.ts, src/main.ts, src/shared/server.ts,
src/shared/live-controller.ts; roster.patch.
