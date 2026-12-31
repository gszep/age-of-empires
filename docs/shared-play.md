# Household shared play

One host on Ysgramor, two player seats, one match. No account or lobby setup.

For an independent solo match against the AI, add `?solo=1` to either play
URL. This bypasses the match connection and uses the normal browser simulation,
map/seed options and local session saving. Remove the parameter to join shared
play again.

Startup discovery distinguishes a missing shared endpoint from a failed one
(#276). HTTP/network/JSON/configuration failures leave the loading notice visible
and retry at the existing1500ms reconnect cadence; they do not start a separate
solo game or overwrite the saved match. A later valid configuration joins without
a reload. Standalone404, a successful HTML fallback, explicit `enabled:false`,
and `?solo=1` retain independent play. A protocol mismatch is shown explicitly
and requires reloading matching client code.

## Installed arrangement

- Ysgramor: `open-empires-shared.service` runs a pinned release's `tools/shared-host.mts` on
  localhost:5173 behind the existing Tailscale route. Your usual link is unchanged.
- Artemis: the same user-service name runs `tools/shared-join.mjs` on
  localhost:5174. Open **http://localhost:5174/** on Artemis.
- Since October 18, 13:45 JST, Ysgramor serves `.local/releases/autonomous-20261018-364824c`
  (source `364824c`, protocol 10, fingerprint
  `163697cb14825d6c104d89bca6f6065c7d307fcf4f63c29e3d7d860e4f0670bf`): the AoE2DE
  binary-audit learnings program — local checksum-mismatch receipt diagnostics (#332),
  shift-queued building placement (#290) and its queue-continuation regression tests,
  the measured formation-slots no-adopt evaluation (#333), and the native-machinery
  notes. Before switching, the release's own `shared_smoke.mts` passed privately
  (SHARED SMOKE GREEN, including host-restart checkpoint recovery and automatic guest
  reconnection) and no shared checkpoint or client existed (zero join activity in the
  preceding two hours). Afterwards the service was active with zero restarts
  (NRestarts=0), logged the verified release fingerprint at startup, and answered
  HTTP 200 locally and over Tailscale. The previous
  `autonomous-20261010-7e7f214` release remains for rollback:
  `node tools/install-shared.mjs host <that absolute path>`.
- Since October 10, 20:21 BST, Ysgramor served `.local/releases/autonomous-20261010-7e7f214`
  (twelve profiles, minimap modes, Objectives, feedback particles); see the handoff for its acceptance.
  The superseded October 5 arrangement follows.
- From October 5, 12:11 BST, Ysgramor served
  `.local/releases/autonomous-20261005-c519be9` (source `c519be9`, protocol 4),
  fingerprint `d3673108ba99ba5e9e35c1e7aafe81097a58d4f13a9a2da77efc0db5c6759099`.
  Before switching, the release's own `shared_smoke.mts` passed privately
  (1546 ticks, zero unintended resyncs, guest reload, checkpoint restart) and
  its real `shared-host.mts` entrypoint started on a private port. No shared
  checkpoint existed and no client was connected. Afterwards the service was
  active with zero restarts, served protocol 4 locally and over Tailscale, and a
  live solo page loaded the new code without page errors. The previous
  `autonomous-20261002-43e10ad` release remains for rollback:
  `node tools/install-shared.mjs host <that absolute path>`.
- Artemis was unreachable over SSH on October 5 (timeout), so its gateway was
  neither checked nor changed. It follows the host protocol and proxies the new
  frontend, but serves its October 2 seven-profile x1 art: Saracen art is
  absent there, and farm construction shows only its first stage until that
  import is refreshed. A live Artemis join remains unverified.
  Artemis's gateway and isolated owned base-art runtime are under
  `/home/gszep/Documents/repos/age-of-empires/.local/owned-runtime-0d86953`;
  that candidate directory now contains source385da49 (recorded in its
  `.local/source-revision.txt`), including the reset-socket gateway fix.
  It proxies the newer frontend from Ysgramor; no asset regeneration or gateway
  restart was needed for the shared-discovery fix.
  `MATCH_ASSETS` points to its `public` directory. The gateway follows the host
  protocol and selects player 2. The08:59 joint check reported both services at
  protocol 2/active/NRestarts0; Artemis SSH timed out at09:14 and 12:35,
  so that is the last remote live-health evidence.
- Both machines now have seven profiles with184 definitions per profile.
  Artemis serves 4598 x1 sprite pages; Ysgramor serves 4750 x2 pages. Both have 3666
  audio aliases and 0 missing referenced files, and their simulation-rules hashes
  agree. Each renderer uses its own frame metadata/scale. Fresh remote 186 owned
  tests,49 fish outcomes and original-species/fog browser acceptance pass; the one
  x2-only import test is inapplicable to Artemis's base import. Earlier Byzantine,
  Chinese and A/B acceptance evidence remains in the preceding deployment logs.
- Actual cross-machine acceptance passed both train clicks, equal state,
  selection-preserving resync, guest reload,1500+ticks without unintended resyncs,
  local guest PNG delivery and checkpoint restart. A second check used the actual
  pinned host entrypoint for Islands fish/islet/art, Byzantine/Japanese menu,
  paid training and reload acceptance before installation. Logs and exact hashes
  are in [handoff.md](handoff.md).
- The preceding385da49/5ced752 host releases and Artemis `owned-runtime-a208f7c` remain
  intact for rollback, alongside older rollback directories. The original dirty
  Artemis clone was preserved. No current shared checkpoint existed before or
  after stopping the old host; route JSON is byte-identical before/after the
  authorised switch. Private QA processes were stopped and ports rechecked.
- The gateway serves `/imported/` locally and proxies everything else,
  including the application code and match WebSocket, to Ysgramor. There is
  no need to update Artemis's application clone for each code change.

## Match behaviour

Current source uses shared **protocol 11** (`SHARED_VERSION`): Settlement farm reseeding
changes local simulation (#321), so older peers must reload. Protocol 10 added Inca
Settlement and source herdables (#199). Marker-less v5 checkpoints retain Mill-only
reseeding. In-game **Restart / Start Game** creates a new match with Settlement
reseeding enabled; reloading or restarting the host service resumes the saved
checkpoint and leaves it Mill-only. Protocol 4
introduced configurable population ceilings (#253) and optional Wonder countdowns (#110).
The Ysgramor host and its frontend run protocol 4 since October 5; the switch
needed no checkpoint migration because none existed. Protocol2 checkpoints are
not migrated.
The host owns the population selection, includes it in authoritative snapshots
and setup metadata, and preserves it across restart/checkpoint/rejoin. Guests
see disabled setup controls. Wonder deadlines are authoritative state and travel
with snapshots/checkpoints; ordinary ordered ticks reproduce expiry and victory.
Older clients are rejected before simulation.

The server imports `src/sim/` and owns the clock, command order and AI.
Clients receive the host's actual rules and current snapshot, then reproduce
the accepted commands at each tick. A checksum every 100 ticks detects drift;
a mismatch or reconnection requests another snapshot. The synchronization hash
sorts object fields and preserves array order: JSON transport drops undefined
properties, so insertion order is not a reliable state invariant (#153).
Legacy v1 replay checksums remain unchanged. Art never selects rules.

Large snapshots negotiate the standard WebSocket `permessage-deflate` extension
with independent streams (#174); clients without it receive the same plain JSON.
Ordinary host ticks, settings and errors explicitly bypass compression, so their
delivery does not acquire compression buffering. Snapshot-backlog acknowledgement
and the application protocol version are unchanged.

Incoming ticks enter a 100 ms wall-clock buffer, independent of game speed.
Scheduled tasks drain at most a 4 ms work batch (one expensive tick/hash can
exceed that budget), yielding between batches so a catch-up burst does not
monopolize rendering. Ready batches use a MessageChannel so nested zero-delay
timers do not impose an artificial 4 ms catch-up ceiling. Displayed mobile-unit and projectile positions interpolate
between simulated ticks; simulation state is never interpolated or skipped.
Picking and selection markers use the displayed unit positions. Pause drains
earlier ticks before being displayed, and resume starts a fresh timing anchor.

Same-map snapshot recovery keeps terrain, scenery, fog geometry, HUD, camera,
loaded assets and valid selections. The normal scene update reconciles entity
ids. Only a changed map rebuilds the presentation.

Player 1 is Ysgramor; player 2 is Artemis. The AI controls player 2 until a
human first joins that seat. It stays disabled thereafter, including across
reconnections and host restarts. A player disconnecting pauses the match;
F3 resumes after reconnecting. Pause and speed are shared. Only player 1 can
restart the match. **F10 → Game Settings → Start Game** selects a map,
seed and Regicide mode; Random clears the seed field for a fresh board. The guest's controls
are read-only. URL map/seed parameters do not replace a running shared match.
Launch metadata travels in snapshots and checkpoints. Unlike map/seed launch
metadata, game mode also belongs to authoritative state and replay hashes.
Mode-less legacy data means random map; inconsistent mode metadata is rejected.
Old saves without launch metadata remain readable under their matching rules/version.
Their menu offers Start Game to choose a known setup; Restart becomes available
once the map and original seed are recorded, rather than guessing them.

The host saves `.local/shared-match.json` every five seconds and on shutdown.
If there is no checkpoint, the first player-1 browser can hand over its
existing dev-session snapshot, provided the rules match. Open that browser
first when moving an existing standalone match into shared play. Subsequent
joins always receive the host's state. Opening an old standalone link in a
different browser cannot recover another browser's session storage.

`npm run dev` remains standalone for development, replays and private probes;
use `npm run dev -- --port 5175` while the shared service occupies port 5173.
After editing simulation/host code, deploy matching host and browser versions
only after verifying checkpoint compatibility. Recovery requires the saved
version **and rules hash** to match; otherwise retain the old runtime/rules
and prove a migration privately first. Bump `SHARED_VERSION` when checkpoint
compatibility changes.
Regicide uses **shared protocol 2**; version 1 clients/checkpoints are deliberately
not silently reinterpreted. The implementation acceptance used private hosts;
it does not itself replace a live managed match or archive its checkpoint.
A checkpoint with a different version or rules hash is preserved and fails
startup with status 78 (`CONFIG`), as does malformed checkpoint JSON. The
service does not retry that permanent failure. Restore the matching game
rules/version to resume it, or explicitly move the checkpoint aside to start
a new match. The diagnostic prints the exact saved path.

**Historical 2026-09-26 audit:** live config returned protocol 1 while its mutable Vite root
serves protocol 2 frontend modules. Reload therefore fails the client's version
check. No default checkpoint was present during passive inspection, so recovery
of any in-memory match is not established. No v1→v2 migration exists; matching-
version recovery tests do not prove one. The managed service was left running.
See [deployment evidence and required preservation work](shared-reference-audit.md#deployment-and-deferred-dependencies).

**2026-10-01 resolution:** the owner confirmed no current match needed preservation.
A passive recheck found the rebooted host already at protocol 2. The real two-browser
acceptance then exposed another mismatch: `shared-join.mjs` hardcoded version 1.
It now fetches the host config and overrides only the player seat; failed host
config requests return 502. Both installed endpoints now report version 2 with
their respective seats. Private two-browser acceptance passed clicks, reload,
1500+ ticks without unintended resyncs and checkpoint restart. This is a fresh
deployment, not proof of a generic v1→v2 migration.

The host installer requires a verified snapshot generated by
`tools/shared-release.mjs`. Application code and JSON metadata are copied and
hashed; mutable main no longer supplies the running frontend. Bulk art and npm
dependencies are shared local resources: don't replace them during active play.
See [checkpoint workflow](checkpoint-workflow.md) for candidate verification.

**Standing permission (human, 2026-09-21):** when neither Artemis nor Ysgramor
has accessed the shared match for at least one hour, an agent may terminate
that match without asking again. Verify inactivity from connection/access
evidence; checkpoint modification time alone is not last access, since the
host saves periodically. A host continuously down for over an hour also
establishes that neither machine could have accessed its match. Archive the
checkpoint when ending it and leave the host available for a new match. This
is operational permission, not an automatic expiry timer in the application.

## Operations

```bash
systemctl --user status open-empires-shared
systemctl --user restart open-empires-shared
journalctl --user -u open-empires-shared -n 50

# Install/update the user service on the appropriate machine:
node tools/shared-release.mjs unique-release-name
# Verify the candidate privately before installing it:
node tools/install-shared.mjs host /absolute/path/to/.local/releases/unique-release-name
node tools/install-shared.mjs join /absolute/path/to/asset/public
```

Reinstall an older service to apply the restart policy: `Restart=on-failure`,
`RestartPreventExitStatus=78`, at most five starts per 60 seconds. Transient
failures still retry after three seconds; after hitting the rate limit, repair
the cause, then `systemctl --user reset-failed open-empires-shared` and
`systemctl --user start open-empires-shared`. No checkpoint is automatically
deleted or replaced during incompatible startup.

`tools/session_start.sh` reports the managed service's active/substate, last
exit status, result and restart counter even when no process is running. The
owned checkpoint records its log and result in `.local/checkpoint.latest.json`,
so named runs are reported instead of a stale default log.
For a private host test, `MATCH_CHECKPOINT` overrides the saved path and
`MATCH_PORT` overrides the listener port; normal household defaults are unchanged.

The join script needs only Node, not npm dependencies. `MATCH_HOST` overrides
the default `https://ysgramor.tail6e864b.ts.net:5173`; `MATCH_ASSETS` is the
public directory containing `imported/`; `PORT` defaults to 5174.

### Owner only: human player 1 versus live player 2

This is a foreground replacement for the **Ysgramor** host, not a lobby
setting. Use a verified, installed release containing the live launcher.
Wait for both players to leave, close any auto-reconnecting tabs, and check
that the owner's OpenCode service is already running. Confirm the account's
subscription, spending and overage settings yourself before authorizing
requests: **an OAuth sign-in is not proof of subscription-only billing**.
Only use the trusted household route: anyone who can join as player 1 can
use the authorized budget. The Artemis gateway still selects player 2,
which is now reserved.

Run in a Bash terminal on Ysgramor. This example authorizes up to **10**
request attempts. It uses the installed release and a separate, new save directory,
not the service's household checkpoint. Do not put these options in the
unit: an automatic process restart would give the model a fresh budget.

```bash
(
  set -eu
  unit=open-empires-shared.service
  cd "$(systemctl --user show "$unit" -p WorkingDirectory --value)"
  test -f release.json && test -f src/shared/live-host.ts || exit 1
  opencode service status
  save=$(mktemp -d "$PWD/.local/live-XXXXXXXX")
  echo "Live save: $save/match.json"
  systemctl --user stop "$unit"
  MATCH_CHECKPOINT="$save/match.json" MATCH_PORT=5173 \
    MATCH_LIVE_MODEL='openai/gpt-6.3-astra' MATCH_LIVE_AUTHORIZE=1 \
    MATCH_LIVE_LIMIT=10 MATCH_LIVE_INTERVAL_MS=5000 MATCH_LIVE_TIMEOUT_MS=30000 \
    env -u GOOGLE_CLIENT_SECRET_JSON_FILE node node_modules/tsx/dist/cli.mjs tools/shared-host.mts
)
```

Wait for **live player 2 reserved**. In a fresh browser session open
**http://localhost:5173/** on Ysgramor (no `?solo=1`). Joining an unpaused
match starts decisions. `GET /__match/config` includes `liveSeat` with
`providerID`, `modelID`, `phase`, `reason`, `requestsUsed`, `requestLimit`,
`reviewsAccepted` and `reviewsRejected`. Check it
from another terminal with `curl -fsS http://127.0.0.1:5173/__match/config`.
`received` means a decision batch arrived, not necessarily a model reply.
The review counters count valid and invalid Grove replies, not routine
executions, cancelled requests, transport errors or direct commands. They
and the request count span the host process. Pause, reconnect and in-game
restart never refund a request. Player 2 stays reserved even after terminal
failure; the host never substitutes the built-in AI.

**Return to normal:** close the live tab, press Ctrl+C in the foreground
terminal, then run the following (also after a refused start). Reload the
usual household links. The saved two-human match and service unit are unchanged.

```bash
systemctl --user start open-empires-shared.service
systemctl --user is-active open-empires-shared.service
curl -fsS http://127.0.0.1:5173/__match/config  # no liveSeat
```

With no `MATCH_LIVE_*` variables the launcher does not contact OpenCode.
Otherwise `MATCH_LIVE_MODEL=provider/model` (optional `#variant`),
`MATCH_LIVE_AUTHORIZE=1` and `MATCH_LIVE_LIMIT=1…4096` are mandatory.
Optional interval: 100–60000 ms; timeout: 1–300000 ms.
Use decimal integers. Invalid options or failed checks stop
startup with exit 78 before the listener opens.

The default `MATCH_LIVE_STRATEGY=grove` selects Britons for player 2
and requires that profile in the installed release. Keep player 2 Britons
on restart. Grove runs a local routine every three game seconds, using its
opening while the first model review is pending. Only strategic reviews
spend the cap (normally every 120 game seconds, sooner under threat).
Its default minimum wall interval is 100 ms and timeout is 24000 ms.
To ask the model for individual commands instead, add
`MATCH_LIVE_STRATEGY=direct` to the same environment assignments above
the `node` command. Direct mode normally spends one request per decision and defaults
to 1000 ms interval and 30000 ms timeout. Neither switches strategies on error.

The host discovers, never starts, the local OpenCode service. It requires
one enabled chat model matching the exact model and provider IDs. Only
`openai`, `anthropic` and `google-ai-plan` are allowed. The provider must
resolve to the same integration ID, with at least one connection and **all**
connections healthy OAuth sign-ins. A key, environment connection or mixed
methods on that integration disqualify it. Google's separate `google`
(Gemini API key) route is refused even if it reports OAuth. Display names
and editable account labels play no part in admission.

The host checks the same service at startup and before **every** decision,
including the first after a restart. It checks again in each new session
location. Discovery and in-game checks get three 1-second attempts, 100 ms
apart, for temporary outages. Startup route and catalogue checks and new
location checks allow for cold providers: three 800 ms attempts, 400 ms
apart, including not-found responses. No approval is cached. While a decision
check is pending, the simulation continues existing commands but the routine
issues no new ones. Do not change account or provider settings during play:
checking and sending are separate operations.

**All live providers use the same OpenCode session API**, not the headless
text endpoint. Each attempt gets a fresh temporary directory and text-only
agent. The host waits for that agent (initial read, then 600 and 1000 ms
delays), checks deny-all permissions and empty MCP and skill lists, and
submits no attachments. The model cannot run shell commands, read files,
use tools, MCP or skills, or search the web. The owner's installed service
plugins still run, including sign-in handling, but the model cannot call them.
Repository instructions are outside the temporary location. The owner's
global instructions, date and environment context may still reach the model.
This is not a sandbox for an untrusted service or plugin.

The host enforces a single reply by inspecting the stored messages rather
than setting a step limit, which can add an unsupported assistant prefill.
It requires exactly the submitted user message, one normally completed
assistant message with no tool calls, then successful idle. It checks the
agent, provider, model and any requested variant and uses only the reply
text, not reasoning. Unexpected transcripts trigger interruption and refusal.
The host removes each session and temporary directory; cancellation interrupts
generation and holds the transport until cleanup settles. This does not erase
service or provider logs.

`requestsUsed` counts attempts claimed, even if setup fails. A model or
provider not found after verification permits **one** retry after 800 ms,
with a new check and another claim within the original timeout and cap.
No other generation error triggers a retry or model change. Admission is
not proof that a provider will answer.

The player sees `Live player 2: <code>`. `reason` is normally `null`.

| Code or condition | Outcome |
| --- | --- |
| `route-refused` | Disallowed route, unhealthy sign-in, unverified session or model mismatch: stop without further requests. |
| `verification-unavailable` | Verification still unavailable after the bound: stop without sending. At startup, either failure prevents listening. |
| `reply-invalid` | Grove rejected a reply. Keep the last order (or opening) and review at normal cadence. The request stays spent. The warning clears on acceptance or restart. |
| `replies-invalid` | Three consecutive invalid Grove replies stop the seat. A valid reply resets the streak. |
| `timeout`, `model-not-found`, `provider-not-found`, `provider-rate-limit`, `provider-authentication`, `provider-error` or another request failure | Stop after any applicable cold retry. Direct mode also stops on invalid commands. |
| `cleanup-failed` | Cannot confirm session retirement. Stop; do not reuse the affected transport. |
| Budget spent | The current Grove routine continues locally without more reviews. A fresh strategy (including after pause or restart) or the next direct request fails with `request-cap`. |

Grove accepts one flat JSON order, optionally fenced or surrounded by prose.
All eight fields must pass the same strict validation. Terminal failures set
`phase: "failed"` and persist across reconnect and resume. Only an explicit
restart can start a new strategy with any remaining budget.

The credentials that matter belong to **the OpenCode service**. The host
does not read credential files or know the service's full environment.
As a secondary precaution it rejects key-, token- or secret-like variable
names for OpenAI, Anthropic/Claude and Google/Gemini in the launcher
environment (even empty) and in environment connections reported by the
service. The name check also catches `GOOGLE_CLIENT_SECRET_JSON_FILE` even
when it only points to a Workspace sign-in file. The example uses `env -u`
to omit that name **only for the host process**, not the terminal or the
running service. Do not print variable values or bypass a refused route.
These checks cannot see account-side overage settings, prove a
plan tier, or guarantee how a request will be billed.

### Private cross-machine acceptance

`tools/shared_smoke.mts` defaults to its private local host 5201/gateway 5202 and
two local pages. It also accepts the paired environment variables
`SHARED_GUEST_URL` and `SHARED_GUEST_BROWSER_URL`: the guest page then runs in a
dedicated remote Chrome, while the host page remains local. All original click,
checksum, reload/resync,1500-tick and checkpoint-restart assertions remain active.

For a two-machine check, prepare a separate remote gateway pointing to this
private host through an SSH reverse tunnel, plus a dedicated remote headless
Chrome/CDP port through a local tunnel. Keep those ports bound to127.0.0.1 and
use a separate temporary browser profile. For example, remote15201 forwards to
local 5201; remote gateway15202 uses that host and the candidate local-art directory;
local 15222 forwards to the dedicated remote CDP15222. Then run:

```bash
SHARED_GUEST_URL=http://127.0.0.1:15202 \
SHARED_GUEST_BROWSER_URL=http://127.0.0.1:15222 \
npx tsx tools/shared_smoke.mts
```

The guest URL is interpreted by the remote browser. The probe closes its created
guest page and disconnects CDP; the operator retains ownership of the remote
browser/gateway/tunnel processes and must clean them by recorded PID. Existing
household services and a user's interactive browser are separate from this setup.
Failure diagnostics are saved under `.local/browser-diagnostics/shared-{host,guest}`
with the original error and bounded requests/DOM/GPU evidence; clocks are unchanged.

### Watcher scope and frozen releases

Vite's dev watcher excludes the resolved project's `.local/` archives/worktrees
and `public/imported/` bulk assets. Its own `src/` still hot-reloads, including
when the project root happens to live under an ancestor `.local/` directory.
Imported metadata continues to require a page reload after publication.

An inline `watch: null` was found to disappear during Vite config merging (#273).
Pinned hosts now use the merge-stable `immutableWatch` ignore-all option and
`hmr: false`; actual watcher-registration tests verify both behaviours. Excessive
filesystem scanning previously delayed small compressed module responses by
seconds and exceeded the private shared probe's30-second navigation limit.

Local asset responses have `X-Empires-Assets: local`. A missing local file
returns 404 and names the path. Sprite loads have bounded concurrency and
failed loads retry after a cooldown; local storage still requires image
decoding and GPU memory. Page eviction remains tracked as #152.

The gateway also handles a host closing an idle HTTP keep-alive socket just as
Node reuses it (#275). Before any response headers, an `ECONNRESET` on a reused
socket permits one fresh-connection retry for a body-free GET/HEAD. POSTs,
body-bearing requests, fresh-socket errors and partial responses are not replayed.
This is a bounded transport recovery policy, not a change to match commands.
Retry diagnostics name the method/path; a failed retry still returns 502. An
interrupted response is terminated without crashing the gateway.

## Verification

```bash
npx vitest run src/shared/match.test.ts
npx tsx tools/shared_smoke.mts
npx tsx tools/map_menu_smoke.mts
npm run verify:owned > .local/verify-owned.log 2>&1
```

The shared smoke starts private servers on 5201/5202 and drives two real
browser pages: adoption of an evolved Islands match, late joining, both
players' train-button clicks, independent home cameras, equal paused-state
checksums, locally served PNGs and a visible tree body, reload/rejoin, and
host restart with disk-checkpoint recovery. Its private checkpoint is
deleted on completion. Tests cover host ordering, ownership rejection, AI
commands and handover, training outcomes, restart, and deterministic clients.
The map-menu smoke additionally drives the actual map/seed controls in solo
and shared modes, validates seed input and keyboard isolation, checks reload
persistence, and verifies terrain after switching between 120- and 392-tile
boards.

For browser probes use the page-local dev hook
`await window.__empiresDebug({type: 'sim'})`; it includes the legacy `checksum`,
transport-stable `synchronizationHash`, player seat, connected/pause state,
pending ticks, hash/step timings, check/resync/snapshot counts and presentation
rebuild count. `snapshot` exports the full state; `resync` deliberately requests
a diagnostic recovery. HTTP `/__debug` still broadcasts and is unsuitable for distinguishing
two pages on the same host.

### Measured on 2026-09-20

- Real Chrome on Artemis, using its regenerated x1 import and a private host
  on Ysgramor over SSH/Tailscale: connected UI in 14.21 s from a cold browser;
  122 PNG responses served locally, zero remote PNG responses, zero page or
  imported-resource errors. A real player-2 train-button click spent 50 food.
- Both machines reported tick 126 and checksum `63d085c4` after that action.
  A tree body was visible and its 23,716-pixel readback was nonblank.
- The installed localhost:5174 gateway separately served a local tree sheet
  and opened its match WebSocket through the live HTTPS/Tailscale route.
- A 3,137,920-byte Windsor snapshot survived five seconds with its receiving
  TCP socket deliberately paused, then reproduced the host's tick-100 checksum.
  Snapshot bytes have their own backpressure allowance until acknowledged.
- Both owned DAT files had SHA-256
  `ce3530df36cf0b333a9751cb0ff94460fe904f811feecec8ae9794701622b4cf`.

### Desync and pacing follow-up (#153)

The human's save reproduced a false checksum mismatch 318 ticks after a JSON
join: the values were identical, but `path`, `pathGoal` and `carrying` had
different insertion order. The new hash sorts object fields; regression tests
exercise JSON transport instead of `structuredClone`. Primitive terrain/fog
arrays use native JSON encoding, avoiding a replacer call for every cell.

On Artemis, a copy of the human's saved match completed 9,387 ticks across
Slow, Normal, Extra Fast and 10x, with 94 successful checksum checks, no resyncs
and no scene rebuilds. A final 10x run after hash/scheduler optimization added
6,075 ticks and 61 successful checks, still with no resyncs. Its paused/faster
frame rates were 5.80/5.90 fps **under forced SwiftShader software rendering**;
the claim is stable frame rate, not hardware-GPU performance. Mean hash time
fell from about 32 ms in the initial run to 13.65 ms, and peak pending ticks
from 372 to 32 after removing nested-timer clamping. The final host and guest
agreed at tick 51,026, synchronization hash `7c3f9a8f`.

These are warm-dependency-cache measurements: the identical 2.55 MB Three.js
chunk was preloaded locally after cold transfers measured only 28.5 KB/s
(#154). Artwork remained local and game-state traffic crossed Tailscale.
The two-browser smoke also verifies 1,500+ fast-forward ticks without unintended
resyncs and a forced recovery with unchanged selection and scene-rebuild count.

These checks cover scripted play and reconnection, not a long two-human match
or a hardware-GPU performance benchmark. A worker is deferred: normal speeds
kept up and increased speed did not collapse measured rendering throughput.
Sprite-page eviction is still #152.

## Synchronization references

- [Ensemble's AoE networking account](https://www.gamedeveloper.com/programming/1500-archers-on-a-28-8-network-programming-in-age-of-empires-and-beyond): command replication, separate communications/rendering turns and metering.
- [Deterministic lockstep](https://gafferongames.com/post/deterministic_lockstep/): playback buffering and bounded catch-up.
- [Fixed-timestep rendering](https://gafferongames.com/post/fix_your_timestep/): view interpolation without changing simulation steps.
- [Factorio's serialization desync investigation](https://factorio.com/blog/post/fff-340): ordering and state reconstruction can undermine determinism.
