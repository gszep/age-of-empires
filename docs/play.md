# Playing Open Empires Lab

Detailed controls and currently supported mechanics. Start with the [project overview](../README.md)
for the purpose and quick start; [status](status.md) distinguishes shipped features
from the cooperative-campaign and agent-experimentation goals.

## Play

```bash
npm install
npm run dev
```

- Public open-content build: <https://empires.gszep.com/>
- Current Ysgramor solo testing: <http://localhost:5173/?solo=1> or <https://ysgramor.tail6e864b.ts.net:5173/?solo=1>
- Shared game: <http://localhost:5173/> on Ysgramor; <http://localhost:5174/> on Artemis (its local gateway joins Ysgramor).
- Tailnet imported-content verification also supports `calcifer`; both hosts are in `vite.config.ts`'s `allowedHosts`.

The installed user service already occupies port 5173. The commands above are
for a fresh standalone setup; use `npm run dev -- --port 5175` for a separate
dev server alongside the service. Current agent handoff: [handoff.md](handoff.md).

The desktop/laptop layout is canonical. Landscape Chrome on mobile scales the same complete composition for remote QA.

### Controls

- Every match rolls one of Arabia's own eleven biomes — each with its own
  ground, forest, two forest variations and four blend terrains scattered over
  it in clumps, at the script's own percentages. Where two terrains meet the
  edge fades rather than stopping at the tile, through the reference's own
  blend masks; a farm bleeds into the ground around it the same way, and a
  lone tree stands on a patch of leaf litter.
- The map is 120x120 tiles, AoE2's "tiny", and a new match deals the v5
  opening, laid out at the distances the original's own random-map includes
  use: five lone straggler trees standing close around your town center, four
  starting sheep about eight tiles out with more beyond, berries and gold near
  their twelve-tile rings and stone near sixteen, and three solid seventy-tile
  woods starting twelve to twenty-four tiles away — a wood is something to
  walk round, or to wall with, until you have cut into it. You start with a
  scout, and you will need it: the town center sees eight tiles, and it is
  the scout that finds your food.
- Left-click selects; drag-select chooses multiple units; shift-click adds to
  the selection and double-click takes every unit of that kind on screen.
- A drag box keeps AoE2:DE's own marquee priority: drawn over a mix of
  soldiers and villagers it takes the soldiers, and over villagers and
  economic units alone it takes those. **Alt+drag** — or **Ctrl+Shift+drag**,
  the same request under Linux window managers that swallow Alt — narrows any
  box to villagers and economic units only, and **Ctrl+drag** takes military
  units only, coming up empty when only villagers are inside. Shift adds the
  box's picks to the current selection instead of replacing it.
- Right-click ground/resources/enemies issues context-sensitive move, gather, or attack orders; right-click a matching drop-off building (Town Center, Mill, Lumber Camp, Mining Camp, Dock) with carrying villagers to manually drop off their carried resources and resume gathering; right-click with a production building selected sets its rally point.
- Soldiers gain the reference's two move orders: the **Attack Move** button
  (`A` on the default grid) sends them toward clicked ground and engages every
  enemy met along the way, resuming the advance when the fight is won, and the
  **Patrol** button (`Q` on the same grid) loops them between where they stand
  and the target, weapons live the whole way round. **Shift+click** queues
  further waypoints for either order; Escape or arming any other command takes
  the mode back before the click, as with every armed intent.
- Selecting a production building keeps the ordinary cursor. **Set Gather Point
  (T)** explicitly arms the flag cursor for a left-click destination; Escape or
  right-click cancels that mode. The right-click rally shortcut still works
  without entering the mode. A rally set on a tree, berries, gold, stone or an
  animal snaps to the object itself rather than the raw click point, and
  follows a target that moves: villagers trained under it walk out to gather
  that node — or to claim, slaughter and bank a visible unclaimed sheep —
  exiting on the side that faces where the target stands now.
- Select an owned idle **Scout Cavalry** (including trained scouts, Light Cavalry,
  Hussars, and Inca Champi scouts) and use **Auto Scout** in the Stop slot (`G`
  under Definitive hotkeys) to continuously explore reachable unexplored ground.
  Pressing **Stop** or issuing any manual right-click order immediately cancels
  Auto Scout and hands back control without resuming after arrival.
- **Shift + right-click** falls in behind what a unit is already doing rather
  than replacing it, so you can lay a route or a run of jobs in one go. What is
  queued is the click, not the order it became: a waypoint onto a tree somebody
  fells meanwhile becomes a walk to where it stood.
- **Shift + left-click** while a foundation is armed Shift-places it: busy
  builders hold the site in their queue and raise it once they finish what
  they are doing, while an idle one starts it at once, and the build menu
  stays armed for the next foundation. A plain left-click retasks every
  selected builder immediately and returns the build page to root; a wall
  drag queues every segment behind the first. A queued site that another
  builder finished in the meantime is skipped, never garrisoned into.
- **Right-click** while a foundation is armed cancels the placement and
  resets the build page to root; with **Shift** held it also queues the
  context order behind the builders' current work, like a Shift+right-click
  on the map would.
- **Shift+click** on a trainable unit queues five at once. The batch stops
  where resources or queue space actually run out instead of raising an
  error — in shared play too — and with several production buildings selected
  it spreads the five across them, filling the shortest queue first.
- Select a watch tower and right-click an enemy to make it concentrate fire there; right-click bare ground to release it back to choosing its own targets.
- Select a town center and use **Ring Town Bell (B)** to shelter the nearest available
  villagers up to its free capacity. Use the same button again to send those
  workers back to their previous jobs and queued orders. New player orders
  supersede the recall; manually garrisoned units stay when the bell is released.
- Right-click a selected production building onto itself to hold newly trained
  units inside (up to its garrison capacity). **Ungarrison All Units (G)** releases
  them. A full building lets subsequent completed units emerge outside.
- Infantry, foot archers, foot gunners and villagers can right-click a
  **Battering Ram** or **Capped Ram** to ride inside, up to six passengers;
  cavalry and monks in the same selection keep their orders instead of trying
  to board. A damaged ram under a villager's right-click is repaired instead;
  **Alt+right-click**, or the **Garrison** command on the selected foot units,
  forces the boarding intent even on a wounded ram. Select the ram and use
  **Ungarrison all units** to unload. Occupied buildings and rams display their
  owned garrison flag. Infantry speed/attack crew bonuses remain tracked as #161.
- Move the camera with arrow keys or screen edges; mouse wheel zooms; click/drag the minimap to navigate. A right-click on the minimap sends selected units there as one ground order; **Shift** queues it like a right-click on the map, and nothing is picked at the spot, so it is always movement.
- The minimap carries the reference's own view modes: **Alt+N** shows
  everything, **Alt+C** filters the map to combat units, and **Alt+R** to the
  economy — your idle villagers and trade units, plus every player's trade
  buildings. **Alt+M** cycles the three; Shift+Alt+M, a right-click on the
  mode button or a plain click cycles it too. A companion button switches the
  ground itself between full colour, greyscale and no terrain. The filters
  read the DAT's own unit classes and trade data, not name lists.
- The flare button arms one signal: the next left click on the map or the minimap drops the flare there, a click off the map keeps it armed, and the button again or **Escape** cancels it. Arming any intent — the flare, a build, a repair, an attack-ground, an attack-move, a patrol, a gather point, a ram board or an unload — clears the others, so a stale mode never takes the click after.
- `H` cycles and centers your town centers (`Shift+H` selects all); `.` cycles idle villagers (`Shift+.` selects all); `,` cycles idle military (`Shift+,` selects all).
- **Enter** opens the chat line to everyone; **Shift+Enter** opens it to your
  team only. Type and press **Enter** to send, **Escape** to discard, and the
  menu panel's chat button opens the same box. Lines appear as translucent
  strips under the resources and fade after a while; opening the box brings
  recent history back up while you compose. A click anywhere else dismisses a
  half-typed line. On a shared host the relay decides who hears you — team
  chat stays inside your team, and a household 1v1 without teams refuses it —
  while solo and replay matches have nobody else to reach, so the line stays
  on your own screen. Chat never touches the simulation, a replay or the
  match checksum.
- `Ctrl` + a letter walks your buildings of that kind one at a time, and
  `Ctrl+Shift` + the same letter selects the lot — `B` barracks, `A` archery
  range, `L` stable, `S` blacksmith, `M` market, `I` mill, `U` university,
  `V` castle, `Y` monastery, `K` siege workshop, `G` mining camp, `Z` lumber
  camp, `H` town centers, `W` wonder, `D` dock. The letters are the reference's own,
  imported from its `hotkeys.json` rather than chosen here.
- The number keys are control groups: **Ctrl+1**–**9** assign the current
  selection to a group, **Shift+1**–**9** append it without duplicates (a
  group never mixes buildings with units), **1**–**9** recall its living
  members, and a second tap within 0.4 s of a recall also centres the camera
  on the group. A portrait badge shows the lowest group a unit belongs to.
- `Delete` destroys what you have selected, of your own. The completed town
  center, castle and wonder ask before dying — twice: the confirm dialog
  opens and a second `Delete` within two and a half seconds accepts it, the
  Delete button showing a CONFIRM badge meanwhile, while `Shift+Delete`
  answers at once. A watch tower, the monastery, the King and the rest of
  the DAT's confirmation list keep the single dialog; foundations and
  everything else — a house, a barracks, a soldier — go on the keypress. The
  list is the reference's own, from the DAT's confirmation flag.
- Every command has a fixed cell in the fifteen-cell grid — the one the
  reference's own data gives it — and a line keeps its cell: the militia and
  the champion are both the barracks' first, Forging and Blast Furnace the
  blacksmith's first, the three ages the town center's eleventh, so nothing
  moves when a technology lands. The hotkey is the cell's letter, `Q W E R T`
  / `A S D F G` / `Z X C V B`, shown on the button: `Q` and `W` open a
  villager's economic and military build pages, `G` is stop, `Esc` is back —
  the reference's own grid layout.
- `Esc` or a right-click cancels placement, or `Esc` opens the menu; `F3`
  pauses, raising a banner — "Game Paused (F3 to resume)", "Shared Match —
  Game Paused (F3 to resume)" in shared play — and `F10` toggles the menu.
- **F1** opens a Controls & Hotkeys guide over the match: three sections —
  selection and groups, commands, interface — listing the bindings this page
  describes. It never opens by itself, closes on `F1`, Escape, the close
  button or a backdrop click, and touches nothing but its own dialog.
- **F2** opens your civilisation's technology tree: age bands of unit,
  building and technology nodes with live status — researched, available at
  your current age, locked behind prerequisites or unsupported — a
  civilisation summary, and a bar that switches to another civilisation for
  static comparison, strictly fog-safe because it never shows enemy research.
  The tree needs the imported owned tech-tree data; without it the
  command-grid button explains that a reimport is required.
- **F7** opens the diplomacy and tribute dialog directly — the same one the
  market page's Pay Tribute button reaches — or your profile's own Diplomacy
  binding.
- **F11** shows the match clock under the top-right menu bar: elapsed match
  time, the speed multiplier with its setting label, your age, population
  against cap and a Paused marker while F3 holds. F11 hides it again.
- The **settings gear** or **F10 → Options** opens persistent game speed,
  hotkey profile, interface colour palette, music and sound volume controls.
  **Apply/OK** saves locally; **Cancel** discards unapplied edits. Owned hotkeys
  offer Definitive, Classic, HD and Left-handed layouts, including the letters
  shown on command buttons. The control notes here use the default Definitive
  layout. Interface palettes update score/diplomacy colours, selection health
  bars and the minimap; battlefield sprite-palette support remains #246.
  Shared speed changes use the host's settings channel; local preferences never
  overwrite the running shared speed merely by joining or reloading.
- `F4` toggles a debug reveal of the whole map. It is strictly a view-side
  override — the simulation's fog, the AI's observation and every checksum are
  untouched, so a revealed match replays identically to a fogged one.
- `Ctrl+Alt+R` is a testing cheat: it gives you 1000 food, wood, gold and stone
  (AoE2's four resource cheat codes, in one key). Unlike `F4` it is a real
  simulation command, so it changes the match. It works in solo play only;
  shared-play servers and agents refuse it.
- **F10 → Game Setup (Lab)** shows the current board's seed to both players.
  **Start Game** draws a fresh seed when the field is blank (**Random** clears
  it). Type a seed to reproduce a board with the same map, settings, rules and
  generator. Editing alone does not change the live game. **Restart** rolls
  again for a random match, but repeats an explicit seed or an older saved
  setup without a random flag. In shared play only Ysgramor starts matches.
  The host sends one resolved number to both players and saves it in the
  checkpoint. Rejoining or restarting the service resumes that board.
- If a random board cannot be generated, the game tries the next seed, up
  to four attempts in total, wrapping from 4294967295 to 1. The displayed
  and recorded seed is the one that worked. A typed seed, URL pin or replay
  is never substituted. A failed restart reports the error and leaves the
  current match intact. A failed solo link offers a new random launch.
- **Population** in Game Settings chooses a match ceiling from 25 through 500
  (the native selector's choices). Houses still provide population space, up to
  that ceiling; civilisation bonuses such as Gothic Imperial+10 apply separately.
  Start Game, Restart, reload, saved setup and replays retain the choice. Headless
  matches and batches accept `--population-limit 25` (or another offered value).
- **Wonder:200 Years** in Game Settings enables an optional completion countdown.
  Complete a Wonder and defend it for 1000 game seconds to win; destroying it
  cancels its timer. The original player banner shows the years remaining and
  focuses the Wonder when clicked. The setting survives restart/reload/shared
  checkpoints and replays; headless runners accept `--wonder-victory true`.
  This fixed setting is separate from native automatic map-size defaults and
  relic victory. [Evidence and remaining calibration](wonder-victory.md).
- **Regicide Mode** in Game Settings starts each side with ten villagers,
  a King and a Castle. Losing the King ends the match, including loss aboard a
  sinking transport; simultaneous King loss is a draw. Mode persists through
  reload/restart and recordings. `?mode=regicide` selects it directly;
  `?mode=random-map` selects the ordinary mode. Kings can shelter in owned
  buildings/transports and cannot attack, be trained or be converted.
- In Regicide, select a Castle and use **Treason**: **400 gold per use** for a
  temporary flashing X at enemy King positions, including inside carriers.
  It is repeatable and reveals no ordinary unit/building sight. The current
  ten-second lifetime and marker cadence are explicit calibration choices (#240).
  Ordinary random-map **Spies** remains the permanent researched ability.
- **Diplomacy** opens the two-player tribute dialog. Click 100, Shift-click 500,
  Ctrl-click all affordable stock including the fee; right-click subtracts.
  **OK** pays the whole draft atomically; Clear/Cancel discard it. Coinage and
  Banking reduce fees. Current opposing teams are locked; relation controls
  and Allied Victory are read-only. Replay viewing cannot pay tribute.
- **Enter** opens the in-game chat box addressed to everyone and
  **Shift+Enter** addresses your team; the menu's Chat button opens the same
  box to everyone. Lines are plain text — the relays strip control characters
  before broadcasting and the feed renders them as text, never markup —
  capped at 200 characters, five lines a second per seat. The translucent
  feed at the top-left keeps the last sixty-four lines for scrollback, shows
  a line for about twelve seconds and holds the last twelve on screen while
  you type. Chat travels outside the tick stream entirely, so replays,
  checkpoints and checksums never notice it; a solo match simply echoes your
  line back.
- `?solo=1&map=black-forest&seed=352` pins a solo board. Without a pin, a
  fresh game uses the last map (initially Arabia), not the last seed. The
  browser stores the launch number in setup preferences and dev saves.
  A saved household game takes precedence over a joining browser's URL.
- On **Match observer**, leave **Next seed** blank for a new draw at each start.
  The live seed appears beside the tick and in the downloaded recording.
  `npm run match` also draws unless given `--seed`; `npm run batch` chooses a
  starting seed unless given `--seed-start` and keeps each swapped pair on
  one board. Results and replay files contain the actual seed. The programmatic
  match API still requires a seed. Use the recording, not just the seed, to
  replay orders or reproduce a historical generation.
- `?map=` in the URL picks the board: `islands` (one island each, sea
  between; the shore and the water are where terrain blending shows best),
  `black-forest`, `senlac` (the real ground
  at Battle, East Sussex), `windsor` (392x392 real ground at 15 m/tile around
  Windsor Castle, the Long Walk, Snow Hill and the Thames), `painted-proof`, or nothing for Arabia. Real-ground maps
  use Environment Agency LIDAR/VOM. Asking explicitly always deals a fresh board.
- `+` and `-` step the game speed through the original's own four match settings —
  Slow(1×), Casual(1.5×), Normal(1.7×) and Fast(2×) — and then two fast-forward steps past them
  for watching a whole match go by. The first visit starts at **Normal** and
  subsequent visits remember your selected speed. Normal is the
  match setting shown as 1.7 by the native clock: every duration in the
  data is quoted in game seconds, so a 25-second villager takes about 15 real
  seconds at Normal. Existing saved speed indices keep their previous pace
  (saved 1 remains 1.5×, now correctly labelled Casual). The simulation's tick
  length does not change — the speed only decides how many of the same ticks a
  second holds — so a match run fast plays out exactly as it would at any other
  speed, and replays and checksums are unaffected.
- Select a building to research what it offers: technologies taken from the selected civilisation's own tech tree in the owned files. The town center has Loom and keeps the immediate next age visible in slot 11 — disabled with its remaining building, prerequisite, resource or researching/queued status until ready; the blacksmith has the armour and attack lines; the university has Ballistics, which is what makes your arrows lead a moving target. Markets, blacksmiths, archery ranges and stables arrive in Feudal; monasteries, siege workshops, universities and castles in Castle. Buildings also need their completed predecessors, as the data's own chains state: the archery range and stable need a barracks, the market and the farm a mill (or the Inca settlement), and the siege workshop a blacksmith. Further technologies and unit upgrades wait on the Imperial Age. Other technologies appear only once their age and prerequisite chain allow: Iron Casting appears once Forging is done, not beside it. Hovering any command button (including disabled ones) opens an in-game help panel above the command grid showing cost, requirements, upgrades, live stats and hotkey.
- A unit upgrade replaces rather than adds. Research Man-at-Arms and every militia you own becomes one, wounds and all, and the barracks stops offering the militia — through to the champion, the halberdier, the arbalester and the elite longbowman. Active and waiting training entries upgrade too. Your buildings change with the age: the town center goes from open timber to thatch to tile to slate.
- A selected production building shows the active unit beside its creation percentage. Below it, consecutive **waiting** units of the same type share a portrait with a count, keeping separate batches in queue order. These counts exclude the active unit. Click a batch portrait to cancel one waiting entry and refund its cost without interrupting current progress; the active portrait cancels the current unit and starts the next. The command-grid cancel button still removes the last entry.
- A building that is researching shows the technology's icon in that active slot, beside "Researching" and its percentage. Click the icon to stop the research and get its full cost back. Research runs alongside training, so any units being trained move to the row below it. Agents can do the same with the `cancel-research` command.
- Training queues may exceed available housing. A completed unit waits at **100%** with “You need to build more houses.” until population space becomes available; then it emerges and the next queued unit starts training.
- Half your villagers are women, at the odds the reference's own
  `objreplacement.json` states, each with her own art and voice; who is who is
  a view-side roll, so a replay never notices.
- Select a villager to place land and shoreline buildings — the build menu has an economic and a military page, as in the original. Select a town center to train villagers, a barracks for militia and spearmen, an archery range for archers, skirmishers and cavalry archers, a stable for scout cavalry and knights, a market for trade carts, a siege workshop for battering rams, mangonels and scorpions, a monastery for monks, a castle for the civilisation's unique unit, or a dock — placed across a shoreline — for fishing ships, transports, trade cogs and warships.
- Owned-content match setup offers **Britons** (default), **Franks**, **Goths**, **Teutons**, **Japanese**, **Chinese**, **Byzantines**, **Saracens**, **Turks**, **Vikings**, **Mongols**, **Celts** and **Inca**. Open the menu with **F10** to choose the sides and start a match. Their ages, availability, bonuses, unique units and technologies come from the owned files; open content retains a reduced fallback. The Britons, for example, have no Thumb Ring, Bloodlines, Hussar or Paladin.
- A monk right-clicked onto a wounded ally heals it, and onto an enemy soldier converts it to your side — it takes between five and nine seconds, and walking out of the monk's reach loses all of that work. A mangonel's stone hurts everything it lands beside, your own soldiers included, so keep them clear.
- Castles train **Trebuchets** in the Imperial Age. Right-click an enemy with a
  packed trebuchet to approach, unpack and attack. Idle trebuchets automatically
  deploy for visible enemy buildings within firing range. Ground moves pack them
  before travel; **Pack/Unpack** works on groups, and manual Pack holds them packed
  until another order. The example AI can prepare castles and field a bounded
  late-game siege force; [source and calibration limits](trebuchet-automation.md).
- Mangonels, Onagers and Siege Onagers skip automatic targets whose predicted
  blast area contains a friendly unit or building. They hold fire or pick a safe
  alternative, then resume when the area clears. Explicit right-click attacks and
  **Attack Ground** retain friendly fire. The guard checks current friendly
  positions; a unit can still walk into a stone that is already in flight.
- Devotion/Faith extend that base conversion window; monks expend faith and recharge after converting. Right-click an Arabia relic to carry it to an owned monastery for gold income; **Drop Relic** releases it, and destroying its carrier or monastery releases it too.
- Teuton **Redemption** enables conversion of eligible enemy buildings and siege; **Atonement** enables enemy monks. Buildings, rams and trebuchets require adjacency. Captured units/buildings retain their resolved donor stats; future production at a captured building uses the recipient's roster. Teutons also offer **Bombard Towers** after the required University research. Native conversion exceptions and free-research timing remain documented in `docs/ledger.md`.
- Japanese offer **Samurai/Elite Samurai**, **Yasama** (two extra Watch Tower-line arrows), **Kataparuto** (faster Trebuchet packing and firing) and **Elite Cannon Galleons**. Their source-backed bonuses include cheaper mills/camps, faster Feudal infantry attacks, stronger/faster-working fishing ships, cavalry-archer bonus damage excluding skirmishers and extra Galley-line sight. Samurai speed up while closing to attack; native charge/packing calibration is tracked in #259.
- Chinese start with **six villagers**, **0 food** and **150 wood** in standard random maps, with **15 population space** per Town Center. Technologies cost **5/10/15% less** in Feudal/Castle/Imperial Age; their farm team bonus adds **10% food** to new crops. They offer **Chu Ko Nu/elite**, **Fire Lancers/elite**, **Rocket Carts/heavy**, **Dragon Ships**, **Lou Chuans**, **Siege Rams**, **Great Wall** and **Rocketry**, with the pinned source's availability and weapon rules. Fire Lancers fire a recharging firearm before melee; Lou Chuans use arrows against units and siege shots against buildings/siege. Native volley timing and bonus rounding calibration is tracked in #260.
- Byzantines offer **Cataphracts/Elite Cataphracts**, discounted **Camel Riders/Heavy Camel Riders**, stronger buildings by age, free **Town Watch/Town Patrol**, and **670 food/536 gold** Imperial research. Their monks heal twice as fast, and Fire Ships/Dromons attack faster. **Logistica** adds infantry damage and fixed collateral damage; **Greek Fire** extends Fire Ship range and enlarges Dromon/Bombard Tower blasts with the original projectile art. Native healing cadence, blast boundaries and fractional building-HP rounding remain #267.
- Saracens offer **Mamelukes/Elite Mamelukes**, +25% camel HP, 75-wood Markets with a 5% trading fee, faster galleys and stronger/larger transports. **Bimaristan** adds passive monk healing; **Counterweights** improves Mangonel-line and Trebuchet damage. Aura calibration and the owned team-bonus text/DAT mismatch remain #285; the three original Trade Cart audio events shared with Persians are explicitly unavailable under #271.
- Artillery with the owned **Attack Ground** ability offers a command button (**T** under Definitive hotkeys). Choose it, then click a map location. **Stop** cancels unfinished volleys. The public `attack-ground` command is also available to agents and replays.
- Scorpion bolts pass through enemies in a line, sparing allies. With owned content, research Heavy Scorpion at the siege workshop in the Imperial Age to upgrade the line.
- Hills affect combat: attacks deal **25% more damage downhill** and **25% less uphill**, including projectiles and siege splash. Arabia and Black Forest generate hills; Windsor and Senlac use their surveyed relief.
- Building previews account for elevation. Most buildings allow one level of relief across their footprint; houses, farms, gates and towers have unrestricted hill placement. Red previews reject unsuitable ground without spending resources. Exact DE slope/corner geometry remains an approximation documented in `docs/ledger.md`.
- Right-click a trade cart onto the opponent's market to open a trade route: it loads there and banks gold each time it reaches your own market, and a longer road pays more.
- Select a completed **Market** to buy/sell **100** wood, food or stone; Shift-click trades **500**, quoted lot by lot and accepted atomically. **Guilds** reduces the exchange fee. **Pay Tribute** opens resource buttons for the other player; Coinage/Banking reduce the sender's extra fee from 30% to 20%/0%, while the recipient receives the full amount. This compact market-page interface implements tribute in the current 1v1 mode.
- **Spies** at the Imperial-age castle has a base price of **200 gold per living enemy villager**, including garrisoned villagers, before civilisation research discounts. Its live price appears on the button and in observations; payment reveals enemy line of sight permanently. In **Regicide**, the castle instead offers repeatable **Treason** to reveal enemy Kings temporarily.
- With owned content, **Siphons** at the **University** gives the Fire Ship line a recharging explosive shot. Its original flame flight and grenade impact art are imported; selection shows charge percentage. Charge timing/impact interpretation and the market price curve are explicit engine approximations in `docs/ledger.md`.
- On `?map=islands` the sea is full of fish. Right-click a fishing ship onto one and it works the school and banks food at the dock; a villager can cast for a fish from the beach and bank at the dock, the mill or the town center.
- The current Britons dock roster includes the Galley, Hulk, Fire Galley and Demolition Raft lines, plus Cannon Galleons in Imperial after Chemistry. **Medium Warships** upgrades the galley, fire and hulk lines together; **Heavy Warships** upgrades to Galleons and Fast Fire Ships. Demolition ships detonate in close combat. Britons have neither Carracks nor Elite Cannon Galleons.
- Board a **Transport Ship** by selecting land units and right-clicking the ship beside the coast. Its base capacity is **20** passengers; owned standard age bonuses raise this to **25 in Castle Age** and **35 in Imperial Age**. Nested passengers count against capacity, and all still count against population. Select the loaded ship, choose **Unload (Q)**, then click the destination shore. Passengers retain carried resources; sinking the transport loses its cargo.
- From Feudal Age, select a fishing ship and use **Build Fish Trap** to place one on water. A trap costs **100 wood**, supplies **700 food**, and reserves one fishing ship while it gathers and banks at the dock. Rebuild an exhausted trap with another build order.
- A **Trade Cog** trades with another player's dock and banks the gold at your own dock, like a trade cart's sea-going counterpart.
- Shore fish spawn only beside beach tiles; start a new Islands match to apply placement changes to an older saved board.
- Killed sheep and deer lose **0.25 food per game second**, and boar lose **0.4**,
  even unattended. The example AI finishes one herd animal before killing the next.
- Sheep join whoever walks up to them and then stand where they are: select them
  and walk them home like any other unit — a villager sent onto one works it with a shepherd's crook. Villagers hunt with a bow, so game that is walking away still gets shot: a deer startles only when something comes within a tile, hops a short way, and then grazes for a quarter of a minute. A boar charges whoever wounds it, arrow or not, so send more than one villager. Click a carcass to see how much food is left on it, and right-click any villager onto it to help eat it.
- Gather food, wood, gold, and stone. Mills, lumber camps, and mining camps shorten the walk for the resources they accept; the town center takes all four. Farms keep food coming once the berries run out, and watch towers (stone) shoot on their own.
- Villagers working a gold, stone or berry pile stand off the pile itself — outside its whole footprint — and keep their spacing with everyone already on it, through the approach, the work and the walk home; they never stand inside the resource.
- Each farm supports one villager, including while that farmer walks back to deposit food. Sending a group onto a farm assigns surplus villagers to nearby free farms, or leaves them idle when none is available. Fresh human matches start with automatic farm reseeding enabled (spending the farm's wood when a plot runs out); select a completed Mill or Settlement to toggle it off or back on.
- A farm that runs dry keeps a bare fallow patch on its ground for three minutes; rebuilding on the spot, or an auto-reseed, clears it at once.
- Units answer selections and orders in their own voice, and the game raises the original's alerts: under attack, population capped, a farm run out, a technology or an age landing.
- On a shared-host match with a live AI seat, an **AI Mind** drawer appears
  beside the HUD: a collapsible panel named for the driving model that polls
  a privacy-safe status endpoint — about every 1.5 s open, every 4 s
  collapsed — for the AI's fog-safe strategic reviews, plan and reasoning
  excerpts, and takes a typed mid-game prompt for the AI's next review turn,
  up to eight queued at 500 characters each. It stays hidden when no live AI
  session is running, and it sits strictly outside the simulation: the tick
  stream, replays and checksums never see it.
- Load a headless `--replay` JSON from **F10 → Load replay…**; playback verifies periodic authoritative checksums.

## Headless matches

```bash
npm run match -- --seed 7 --p1 builtin --p2 idle --replay .local/match.json
npm run batch -- --matches 16 --concurrency 16 --out .local/batches/run
npm run test:live-agent   # opt-in: one bounded call using existing machine auth
```

Strategies may be `builtin`, `idle`, `cmd:<shell>`, `deadline-cmd:<shell>`, `ws:<url>`, or `mcp:<shell>`. JSONL subprocesses, WebSockets, and MCP tools all return the same versioned public commands consumed by the browser and simulation.

See [verification commands and policy](TESTING.md). The ordinary `npm run build`
is asset-inclusive and may copy many gigabytes; `npm run build:public` checks the
application without copying owned content.

## Two-machine shared play

For solo testing against the AI on the same server, open
**<http://localhost:5173/?solo=1>** (or add `solo=1` to your usual Tailscale
link). Map and seed options work normally, e.g. `?solo=1&map=islands&seed=7`.
Remove `solo=1` to rejoin the shared match.

Ysgramor hosts one authoritative match; Artemis joins as player 2 and reads
its artwork from its own disk. Each player has their own camera, selection,
fog and HUD. The host sends snapshots on join/reconnect and ordered commands
between them; both browsers run the same simulation and compare checksums.

The host can also reserve player 2 for a live model seat driven through the
local OpenCode service — an owner-only arrangement with its own launch recipe
in [shared play](shared-play.md#owner-only-human-player-1-versus-live-player-2).
Separately, a loopback-only private five-seat lobby exists as dev tooling
(`tools/lobby_live.mts`, [ledger](ledger.md#private-loopback-live-lobby-380));
it serves its own room and never touches the household match.

```bash
# Ysgramor (in place of npm run dev)
npm run shared:host

# Artemis: game code comes from Ysgramor, artwork from this public directory
MATCH_ASSETS=/path/to/local/public npm run shared:join
```

On Ysgramor open the usual `http://localhost:5173/` or existing Tailscale
link. **On Artemis open <http://localhost:5174/>**. A remote web page cannot
read the local Steam installation; the join service is what serves the local
import. It never falls back to downloading a missing texture from Ysgramor.
Base and Enhanced Graphics Pack imports both work, independently per machine.

`node tools/install-shared.mjs host` (Ysgramor) or
`node tools/install-shared.mjs join /path/to/local/public` (Artemis) installs
the user service `open-empires-shared`, starting automatically with the user
session. See [shared-play setup and checks](shared-play.md).

Imported Microsoft content is generated under ignored `public/imported/` and is never committed. Owners can follow the cross-platform [Steam asset setup guide](owned-assets-setup.md), including Linux, macOS, and Windows/WSL2 paths. Batch results, replay files, and local tool state belong under ignored `.local/`.

## Architecture

- `src/sim/` — authoritative fixed-tick rules, economy, construction, navigation, combat, visibility, commands, checksums, and example AI
- `tools/sld_layers.py` — standalone SLD decoder for every consumed layer: the BC1 main graphics, the BC4 shadow and player-colour masks (the pinned openage decoder corrupts the heap on those), and the outline layer's own command stream
- `src/protocol/` and `schemas/` — versioned observations/actions/results and JSON Schemas
- `src/headless/` — JSONL/MCP/WebSocket strategies, match/replay runner, concurrent paired batches, and opt-in live-agent check
- `src/view/` and `src/main.ts` — observation-driven WEST HUD, dimetric renderer, fog, minimap, interactions, and replay playback
- `src/sim/mapgen.ts` — the original's own two generator primitives, the
  biomes `Arabia.rms` rolls between, and the terrain passes that dress a board
- `tools/import_blends.py` — the terrain blend masks, decoded from
  `blendomatic_x1.dat` and grouped by the neighbour each one faces
- `tools/` — deterministic local DAT/SLD/widgetui/blendomatic/hotkey/strings/
  font import pipeline, run in that order by `tools/import_aoe2.sh`
- `deploy/` — legally isolated open-content Cloud Run deployment and operations notes
- `docs/status.md` — delivered scope, measurements and verification; `docs/ledger.md` — every approximation and its source
