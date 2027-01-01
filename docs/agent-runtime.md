# Agent runtime: the implemented boundary and the next experiments

Human play and agent experimentation share one environment; see
[product priorities](product.md). Headless checks should shorten the feedback
loop, not become a separate game that only passes its own tests.

## One simulation, several clients

```text
human/browser ─┐
strategy      ─┼─ public commands → authoritative simulation → observations
replay driver ─┘
```

`src/sim/observe.ts` is the canonical player-filtered observation. Enemy orders,
production and hidden state are not strategy inputs. Text descriptions derive
from structured observations, not from a second interpretation of the world.

`src/protocol/types.ts` is authoritative for versions: observations are **v12**
(optional public livestock identity, own effective population ceiling and public Wonder completion countdowns,
plus v10's score totals and v9's own-building waiting research); new match configs/results/records
are **v20** (`MATCH_FORMAT_VERSION`; its comment lists each version's change, e.g. v19
enforced completed building prerequisites and Shift-queue plan preemption, and
v20 extends the solid resource stand-off and co-gatherer spacing to trees, #381).
Replay of v1–v3 retains pre-score hashes;
replay of v1/v2 also retains the pre-queue research rules, including
rejection of research commands sent to a busy building. Legacy v1 records mean random map
and cannot carry newer mode/population/Wonder settings. Explored terrain is
run-length encoded with unknown cells retained as unknown. Shared-network and
dev-snapshot versions are separate contracts, not observation versions.

Simulation behaviour changes also ride per-feature state markers stamped into
fresh matches (`src/sim/game.ts` `createGame`): a v20 match carries
`solidResourceVersion: 2`, meaning villagers stand off from solid gold, stone,
berries **and trees** while approaching, working and banking (#413, #381).
`createReplayGame` (`src/sim/replay.ts`) derives the historical markers from a
record's version — a v19 record replays with stand-off level 1 (gold, stone and
berries only), and earlier records omit the marker so legacy recordings replay
with their original policy.

### Attack-move and patrol commands

Military move orders are public commands with an exact wire shape
(`schemas/command.schema.json`):

```text
{ kind: 'attack-move', player, entityIds: number[] (>=1), target: {x,y}, queue?: boolean }
{ kind: 'patrol',      player, entityIds: number[] (>=1), target: {x,y}, queue?: boolean }
```

Only military units can take them (`canAttackMove`, `src/sim/game.ts`):
villagers, trade carts/cogs, fishing ships, Kings and animals are refused, as
is anything with zero speed or no damaging attack. Behaviour
(`updateAttackMoveOrPatrol`): the unit advances toward `target`, engages the
nearest visible hostile on the way, and resumes the march once that target dies
or leaves sight — the route is never lost. Attack-move ends idle at the
destination; patrol loops between its waypoints forever (`order.index` wraps).
A queued attack-move appends to the unit's order queue; a queued patrol appends
a waypoint to an existing patrol, bounded by `MAX_PATROL_WAYPOINTS` (16).
Rejections name the cause (`target is not on the map`, `no selected military
unit can execute that order`). A unit's own observation exposes
`order: 'attack-move' | 'patrol'`. The example AI does not issue either order
yet; they exist for strategies and the human UI (`docs/play.md`).

### Livestock identity (v12, #199)

Visible and remembered entities may carry `livestock: true`, derived from their
kind's match rules. It describes what the animal is, not its hidden live state;
unseen, unremembered entities are not disclosed. The field is optional, so
observations without it remain valid at v12. The AI retains its legacy sheep/deer
policy and also herds and eats imported livestock. Shared-play, snapshot,
checkpoint and replay versions are unchanged.

### Public ceilings and deadlines (v11, #281)

- `populationLimit` is the **observing player's** effective ceiling: explicit
  match override or rules default, plus that player's researched bonuses (e.g.
  Imperial Goths 210 at base 200). It is not housing (`populationCap` remains
  housing bounded by that ceiling). In v11 absence means unbounded legacy rules;
  `Infinity`/`null` are never emitted. Opponents' effective ceilings are not exposed.
- `wonderCountdowns` contains each announced, surviving completed Wonder's
  `{owner, entityId, x, y, remainingSeconds}` for **both players**, even in
  unexplored fog. Seconds are simulation time, clamped at zero after expiry.
  Absence means no active announcements, including disabled Wonder victory,
  construction, preplaced/unannounced Wonders and canceled/destroyed deadlines.
  A public coordinate does not reveal terrain, HP, orders or other hidden stats,
  and the id is not authorization to target an unseen entity. Text summaries
  include both fields; no alternate text-only state channel exists.
- Source policy: [population ledger](ledger.md#configurable-population-ceiling-253)
  (owned setup help 93516, resource 32/Gothic effect 418) and
  [Wonder source/measurement](wonder-victory.md#independent-source-and-native-measurement)
  (owned help 300180/300182 explicitly supplies an opponent timer and focus
  location); [Wonder ledger](ledger.md#opt-in-wonder-countdown-110) records the
  integration inferences. This does not claim native hidden-stat disclosure.

The example AI stops buying houses at its effective ceiling. An announced enemy
Wonder takes priority over ordinary waves/raids: earliest deadline, then entity
id; idle/moving soldiers and trebuchets head to its coordinate and target its id
only once visible. Existing attacks are left alone to avoid aborting windups.
Siege preparation no longer waits for ten soldiers/known buildings during an
enemy countdown. This bounded deterministic strategy is an inferred adapter,
not native tactical-AI parity (see the ledger).

Observation/AI policy does not change authoritative rules or checksum fields.
New AI decisions can change future matches; headless replay consumes recorded
commands, and the shared host broadcasts its accepted AI commands to followers
which never rerun AI. Such policy changes alone never move
`MATCH_FORMAT_VERSION` or `SHARED_VERSION`; format bumps come from recorded
behaviour changes and are replay-gated as above.

## What runs today

`src/headless/runner.ts` accepts a strategy with `decide(input)` returning public
commands and an optional `stop()`. It passes observations and rejected-command
feedback to each player, validates commands through the simulation, and records
commands plus periodic checksums. Replay runs those commands without calling
the original model or strategy again.

`src/headless/strategies.ts` supplies trusted in-process, JSONL subprocess,
deadline subprocess, WebSocket and MCP adapters. They return the same commands;
MCP is an adapter, not the core protocol. Ordinary subprocess strategies can be
written in any language. Trusted in-process strategies are not a sandbox.

```bash
npm run match -- --seed 7 --p1 builtin --p2 idle --replay .local/match.json
npm run batch -- --matches 16 --concurrency 8 --out .local/batches/run
npm run test:live-agent # explicit opt-in; uses existing machine authentication
```

The browser can load a headless replay. `src/headless/batch.ts` provides concurrent
paired evaluation. Map, seed, rules/profile and decision cadence belong in the
experiment's description; comparing unlike conditions is not a strategy gain.

## Live model seats and the AI Mind

The same command/observation boundary also drives live model seats through the
local OpenCode service. The shared host admits one live player 2
(`MATCH_LIVE_MODEL=provider/model[#variant]`, `MATCH_LIVE_AUTHORIZE=1`,
`MATCH_LIVE_STRATEGY` `grove|direct`, `MATCH_LIVE_LIMIT` 1–4096 lifetime
requests, `MATCH_LIVE_INTERVAL_MS` 100–60000, `MATCH_LIVE_TIMEOUT_MS`
1–300000; API-key environment variables are refused) — setup is owner-only and
described in [shared play](shared-play.md). In dual-agent spectator mode
(#352), `MATCH_LIVE_AGENTS=2` plus `MATCH_LIVE_MODEL_1`/`MATCH_LIVE_MODEL_2`
gives both seats a model (`MATCH_LIVE_STRATEGY_1`/`_2` may differ; each
defaults to the shared `MATCH_LIVE_STRATEGY`, then `grove`), and the browser
preview at `?agents=2` — a deliberately dev-only, fallback-rules tactical 2D
view — is documented in [agent spectator](agent-spectator.md). Spectators
cannot issue commands; in dual mode they may pause, change speed and restart.
Both modes reuse the per-seat `LiveController` (`src/shared/live-controller.ts`)
and the grove/OpenCode factories (`src/shared/grove/seat.ts`,
`src/shared/opencode-live.ts`).

Opting a live match into the **AI Mind** (#402) with `MATCH_LIVE_MIND=1`
(single or dual; the mind follows seat 2) exposes two same-origin, JSON-only
endpoints while the host runs:

- `GET /__match/ai/status` returns a `LiveAiMindSnapshot`
  (`src/shared/live-mind.ts`): phase, request usage against the lifetime cap,
  reviews accepted/rejected, the current plan, pending player directives and a
  ring buffer of sanitized review entries (50 by default, with bounded
  reasoning excerpts). A numeric `since` cursor returns only entries newer than
  that id. When no live AI is active the endpoint answers 404 with
  `{active: false}`. The HUD drawer (`src/view/ai-mind.ts`) polls it.
- `POST /__match/ai/prompt` queues a mid-game player directive (≤500
  characters after sanitization, sender ≤32, at most 8 pending — 429 when
  full, 413 above a 4096-byte body, 403 cross-origin). Directives are consumed
  at the next live AI review turn.

The store sits strictly outside authoritative simulation state, tick streams
and replay checksums, and records only privacy- and fog-safe summaries; it
does not reveal hidden entities or credentials.

## Five-seat fixed-team matches

`PlayerId` spans seats 1–5 (`src/sim/types.ts`), but seats are sparse: a
`SeatMap` carries entries only for seats the match occupies, legacy games are
exactly `[1, 2]`, and `applyCommand` refuses commands naming an unoccupied seat
(`occupiedSeats`/`isOccupied` in `src/sim/army-teams.ts`). The opt-in army
match slice (#374) launches five seats with fixed per-seat teams through
`createArmyGame` (`src/sim/army-scenario.ts`) and drives the whole
authoritative loop in memory from `src/shared/army-match.ts`: every seat gets
its own `LiveController`, commands are applied exactly once per tick in one
stable order (human submissions in arrival order, then model seats ascending),
and a fog gate refuses any command naming an entity the issuing seat cannot
currently see, with a static identity-free refusal that leaks nothing about
hidden state. A stopped or failed model seat simply issues nothing; there is
no builtin fallback, and a rejecting observer never breaks the loop.

There is deliberately no new wire or record schema: the versioned two-player
schemas are untouched (match records remain strictly two-player), and the
opt-in army boundaries widen only the command seat enums
(`army-command`/`army-strategy-message` in `src/protocol/validate.ts`,
enforced by `parseArmyStrategyLine`). The private loopback live lobby (#380,
`tools/lobby_live.mts`) is dev tooling that serves its own rooms and never
touches the household match; the lobby contract is in
[lobby spec](lobby-spec.md).

## Timing and feedback

- **Synchronous:** a match waits at decision boundaries for the strategy.
- **Deadline:** a bounded external response window keeps a slow strategy from
  controlling wall-clock progress indefinitely; inspect the adapter's diagnostics.
- **Accelerated:** deterministic policies run without rendering or realtime waits.

Use these existing modes before inventing a training framework. For a player
report, capture the map/seed, tick or replay, relevant commands, asset/code
revision and camera settings. Headless state can establish that a projectile
exists and impacts correctly; a person may still be the fastest judge of whether
its animation looks right. Neither result substitutes for the other.

## Later, when the environment is dependable

Historical co-op scenarios need objectives and a scenario contract before
an account-to-campaign generator; the five-seat fixed-team slice supplies the
seat/team primitive but no objectives. Their asymmetry can be intentional: paired
competitive win-rate symmetry is not the acceptance criterion for a siege.

For strategy discovery, start with a small versioned opponent pool, paired seeds,
held-out seeds and a matchup table. Keep the existing command/replay boundary.
Only then consider counter-strategy generation, program evolution, leagues or
learned policies. [Research choices](research-directions.md) explains the sources.

Not implemented: an evolutionary/search coordinator, tournament-grade capability
sandbox, general snapshot-fork evaluator, tensor/MessagePack observation adapters,
or automatic historical campaign generation. These are possible extensions, not
requirements to build pre-emptively or claims about current isolation.
