# Native scenario censuses (#309)

`tools/scenario_census.py` reads AoE2:DE `.aoe2scenario` saves — the file
header plus the raw-DEFLATE-compressed body — and emits a machine-readable
JSON census of the **saved editor state**: exact map dimensions, per-tile
terrain IDs, elevations and graphical terrain-layer (mask overlay) IDs, the
player roster, and every placed object with DAT type ID, owner and tile
coordinates, plus four-connected component statistics per terrain ID and
nearest-town-centre distance distributions.

This replaces screenshot-and-minimap surveys (as used by
[`arabia-snow-calibration.md`](arabia-snow-calibration.md),
[`islands-calibration.md`](islands-calibration.md) and
[`relic-placement-calibration.md`](relic-placement-calibration.md)) with
exact tile-level numbers wherever a native save of the map exists.

## Usage

```sh
# census to stdout
uv run --locked python tools/scenario_census.py FILE.aoe2scenario --pretty

# census to a file, omitting the per-unit list
uv run --locked python tools/scenario_census.py FILE.aoe2scenario --no-units --json out.json

# parse-only validation (exit 0 clean, exit 2 malformed)
uv run --locked python tools/scenario_census.py FILE.aoe2scenario --validate-only
```

Tests:

```sh
taskset -c 16-31 uv run --locked python -m unittest discover -s tools \
    -p 'test_scenario_census.py' -v
```

The JSON top level is `meta`, `map`, `terrain`, `players`, `objects`.
`meta.state.kind` is always `saved_scenario_initial_state` with an explicit
caveat: a scenario file stores the saved **initial** map and placements;
runtime state (claimed units, gathered resources, movement) is not present
in it. `objects.nearest_town_centre` uses DAT unit 109 (Town Centre, "RTWC",
confirmed via `tools/datq.py` on the pinned owned DAT) by default;
`--tc-id` overrides it for other centre types.

## Library evaluation (decision per [`library-strategy.md`](library-strategy.md))

**Choice: own stdlib-only reader in `tools/scenario_census.py`; the GPL
`AoE2ScenarioParser` stays a local, external validation oracle only.**

| Criterion (decision rule) | AoE2ScenarioParser 0.9.7 | Own reader |
|---|---|---|
| Licence | GPL-3.0; already approved for *local private tool use* only (`tools/scenarios/README.md`), never committed or imported | MIT project code, committed |
| Dependencies | External package (plus its own deps) via `uv run --no-project --with` | None — Python stdlib `zlib` + `struct` only; runs under the locked tools env |
| Version coverage (reading) | 1.40–1.59 in 0.9.7; 1.36–1.54 in 0.4.7; **no 1.35** | 1.35–1.59 |
| Boundary | Whole-file object model; census would need the package at analysis time | ≈1,160-line reader, one narrow CLI |
| Determinism | Library-controlled struct tables change per release | Layout fixed in this repo; version profiles explicit |
| Parity tests | N/A (the oracle itself) | Validated against the oracle and real files (below) |

Rationale: the census needs only six of the body's twelve sections
(DataHeader through Units; Triggers/Files are never parsed), the format is a
stable, small family of per-version deltas, and the reader is the cheap side
of the decision rule (less lifecycle cost than binding a GPL package into
the toolchain for every future map-survey task). The parser remains the
*external* oracle for layout validation, exactly as `rms-check` is for RMS —
used read-only, never copied. No parser code, structure tables or game-owned
bytes are committed.

## Format summary (as implemented; derived empirically, see provenance)

File header (uncompressed; unchanged 1.40–1.54): `char[4]` version ASCII,
u32 header length, s32 savable (5 in 1.35, 6 later), u32 timestamp,
`str32` instructions, u32 player count, u32 1000, u32 1, a u32 count and
that many u32s, `str32` creator, u32 trigger count — then the raw DEFLATE
stream (`wbits=-15`). 1.35–1.37 keep one extra u32
(`individual_victories_used`) after the instructions string. Strings are
length-prefixed byte runs: `str32` = u32 length + bytes (empty strings
carry a single NUL, length 1), `str16` = u16 length + bytes; Map-section
strings are preceded by the two-byte marker `60 0a`, and 1.56+
civilization/architecture strings carry a similar tag (`60 0a` observed in
parser-written files; structure notes also mention `05 0a`, so unknown tags
are reported as anomalies, not rejected).

The decompressed body is a flat sequence of version-shaped sections:
DataHeader (players), Messages, Cinematics, BackgroundImage, PlayerDataTwo,
GlobalVictory, Diplomacy, Options, Map (terrain), Units (objects), then
Triggers/Files which this tool does not read. Key semantics:

- **DataHeader player slot *i* is player *i+1*** (16 slots; Gaia has no
  DataHeader slot). Player names are the 16 fixed c256 `tribe_names`;
  civilizations are u32 (1.35–1.55) or tagged strings like `BRITON-CIV`
  (1.56+).
- **Unit section *i* is player *i*** — section 0 is Gaia, sections 1–8 are
  players 1–8 (`number_of_unit_sections` is normally 9).
- **Terrain tile** = 7 bytes: `u8 terrain_id`, `u8 elevation`, 3 unused
  bytes, `s16 layer`. The base terrain ID is the label; `layer >= 0` marks a
  graphical overlay layer painted over it (`-1` = none). The census reports
  base counts, layer counts and the joint base|layer table separately.
- **Unit** = `f32 x/y/z`, `s32 reference_id`, `u16 unit_const` (DAT type
  ID), `u8 status`, `f32 rotation`, `u16 animation frame`, `s32 garrisoned
  in`, plus `s8 capture flag` (1.59+), `s32 caption_string_id` (1.54+) and
  `str32 caption string` (1.55+).
- PlayerDataThree (inside Units) is mostly opaque, but two of its fields are
  **conditional**: the 7-byte `unknown_2` and the 1-byte `unknown_5`
  (block counts for two campaign blob structures) exist only when the
  record's `victory_version` is exactly 2 (up to 1.52) or at least 2
  (1.53+). The reader implements both branches.

Per-version deltas live in `profile_for()` in `tools/scenario_census.py`
(header fields; DataHeader capacity/lock arrays; Options disabled-list
width 8→16 players and `ai_map_type`; Map flag fields per era; unit record
growth). The reader validates as it goes (map-size bounds, marker bytes,
count sanity, header/Options trigger-count cross-check) and collects
non-fatal surprises in `meta.anomalies` instead of hiding them.

## Validation evidence

All comparisons are exact: every tile's (terrain, elevation, layer), every
unit's (owner, type, position), and all 16 player names.

| Evidence | Result |
|---|---|
| Oracle-written probe scenarios at 1.59 (custom terrain/elevation/layer patterns, Gaia + player units with known coordinates/rotations, per-player civs) | PASS — census matches ground truth; distances verified by hand (e.g. relic→TC `hypot(4,1)=4.123`) |
| Bundled default scenarios 1.54–1.59 (parser package fixtures), my reader vs oracle | PASS — identical tile histograms, names, unit counts; civ encoding switch at 1.56 handled |
| Synthetic files built by this repo's own test writer, read back by oracle 0.4.7, for 1.36, 1.37, 1.41–1.49, 1.51, 1.53, 1.54 | PASS (14 versions, full content comparison) |
| Owned real campaign file `0_E3_Scenario.aoe2scenario` (v1.35, read-only; never copied or committed) | PASS — full census, zero anomalies: 120×120 map, 8 players (Japanese/Byzantines/Franks/Aztecs/Malians/Saracens/Burmese + unnamed P1), 4,023 placed objects, 44 terrain IDs, 4,398 layered tiles, 4 Town Centres |
| Malformed inputs (13 cases in the test suite) | PASS — all rejected with `FormatError` naming the section and body offset; exit code 2 |

`profile_status` in the census metadata says which profile the parse used:
`validated` for versions byte-verified per the table above, `derived` for
the rest (1.35, 1.38–1.40 — same family shape, not byte-verified).

## Limits and open gaps

- **1.40 is `derived`, not validated.** The external oracle's own 1.40
  profile disagrees with this repo's 1.40 layout by a few bytes somewhere
  before the Units section, no bundled 1.40 default exists, and no real
  1.40 file is available locally to adjudicate. Real 1.40 saves, if ever
  encountered, will parse or fail loudly with the exact offset.
- **1.35 is validated against exactly one real file** (the owned E3 demo
  campaign). Its Map layout (`unknown_5`/`unknown_4` present, no later
  flag fields) was derived from that file's bytes.
- No locally saved **editor** `.aoe2scenario` (current-game 1.59) exists in
  the sanctioned search locations; 1.59 evidence comes from the bundled
  parser fixture and oracle-written files. Existing private editor saves
  live in another worktree's ignored `.local/` and were not read.
- Civilization values are reported raw: numeric u32 (1.35–1.55) or the
  game's internal string names (1.56+); no name mapping is applied. The
  per-player `color` is the raw PlayerDataTwo `player_colour` resource
  value, not a resolved palette colour.
- The census joins no DAT names (terrain or unit). `tools/datq.py` remains
  the way to resolve a DAT id by hand; a name-join flag can be added when
  a survey actually needs it.
- Nearest-TC distances are Euclidean tile distances to TC positions of any
  owner. AoE2's gameplay distances (with obstruction) can be larger; this
  is a placement statistic, not a pathing one.
