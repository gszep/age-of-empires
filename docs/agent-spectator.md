# Live agent spectator (development preview)

Open `http://localhost:5173/?agents=2` with the local Vite server running.
Choose two models from the local OpenCode catalogue, a map (Arabia by default,
or Black Forest for a forest skirmish), and a seed. **Start match** begins
generation. **Stop match** cancels work; a retained replay can be downloaded. Opening the page
does not start generation. Model calls may consume provider quota or money;
request-count/time limits are not a dollar spending guarantee.

This preview is deliberately **dev-only, fallback-rules and tactical 2D**.
It is not the normal Three.js/owned-art spectator experience. Normal solo play
and startup remain at `?solo=1`. An unavailable OpenCode service or model is
reported explicitly; no builtin bot is silently substituted.

## Reading the match

The map is revealed to spectators. Player 1 is blue and player 2 is red.
Squares mark buildings, circles mark villagers and claimed animals, and
diamonds mark other units. Garrisoned units count towards their owner's
totals but do not have a separate marker. Military includes combat and
support units, not every diamond.
The clock shows game time. The map name, seed and tick in the live strip
identify the match being watched, even when another tab started it.
Editing setup fields only changes the next match.

Each side shows its age, current population against available housing,
villagers, military, stockpiles, model decisions and recorded orders. An
order counts even if the simulation rejects it. **Lab score** uses the
simulation's estimate, not a calibrated Steam score or a victory condition.
Reconnecting restores earlier orders from the match record. A reconstruction
error hides the map and game statistics rather than presenting them as reliable.

## How it works

The server uses the official OpenCode client and stateless text generation.
Models receive their player-filtered canonical observation and command schema;
commands undergo protocol and simulation validation. The browser has no player
command endpoint. Local Start/Stop require same-origin and capability checks;
provider credentials and raw error payloads are not exposed to the browser.
Snapshot/command streams reconstruct the shared simulation and verify initial,
periodic and terminal consistency. Overflow requires a fresh snapshot.

## Verification and limits

`node --import tsx tools/agents_browser_smoke.mts` uses a private local server
and a fake provider. It exercises the scoreboard and tactical map, late joins,
Stop, replay download and reload, failure states, local security checks and
normal-game training. It does not start a paid match. TLS coverage exercises
socket metadata, not real HTTPS/WSS handshakes. In-flight browser reload and
slow-network behavior are not fully established. Full-renderer spectating,
owned-rules matches and autonomous bug-report validation remain follow-ups.
