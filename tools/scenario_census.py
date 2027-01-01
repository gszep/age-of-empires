#!/usr/bin/env python3
"""Read AoE2:DE `.aoe2scenario` saves for exact terrain and object censuses (#309).

The reader parses the DE scenario container — the file header plus the
raw-DEFLATE-compressed body — and turns the saved editor state into a
machine-readable JSON census: per-tile terrain IDs and elevations, graphical
terrain-layer (mask overlay) usage, four-connected component statistics per
terrain ID, player rosters, and every placed object with DAT type ID, owner
and tile coordinates, plus nearest-town-centre distance distributions.

Provenance and licensing
------------------------
This module is an original, dependency-free implementation written for this MIT
project. It uses only the Python standard library (`zlib`, `struct`). The byte
layout it implements was derived by empirical byte-level probing of read-only
scenario files and cross-checked against the output of the GPL-3.0
AoE2ScenarioParser, which was used strictly as a local external oracle and never
imported, copied or committed here. See `docs/scenario-census.md` for the
library evaluation, the evidence and the known limits. No parser code, structure
tables or game-owned bytes are incorporated into this file or its tests.

What the format looks like (summary)
------------------------------------
File header (uncompressed, unchanged across DE 1.40-1.54):

    char[4]  version ASCII, e.g. "1.46"
    u32      header length (always 0 so far)
    s32      savable marker (5 for 1.35, 6 for later versions)
    u32      timestamp of last save
    str32    scenario instructions (usually empty)
    u32      player count
    u32      constant 1000, then u32 constant 1
    u32      amount of unknown numbers, then that many u32s
    str32    creator name
    u32      trigger count
    <body>   raw DEFLATE stream (wbits=-15)

One version nuance: 1.35-1.37 keep an `individual_victories_used` u32 right
after the instructions string (1.40 drops it), and if the stream does not
start where the header ends the reader scans the first 4 KiB for the best
clean inflation instead of giving up.

Strings are length-prefixed byte runs: `str32` = u32 length then exactly that
many bytes (an empty string carries a single NUL, length 1); `str16` = u16
length then that many bytes. Map-section strings are preceded by the two-byte
marker ``60 0a``, and 1.56+ civilization strings carry a similar tag (observed
as ``60 0a``; structure notes also mention ``05 0a``).

The decompressed body is a flat sequence of version-shaped sections:
DataHeader (players), Messages, Cinematics, BackgroundImage, PlayerDataTwo,
GlobalVictory, Diplomacy, Options, Map (terrain), Units (placed objects), then
Triggers/Files which this tool does not need. DataHeader player slot *i* is
player *i+1* (Gaia has no DataHeader slot); unit section *i* is player *i*
with section 0 being Gaia. A scenario file stores the editor-saved INITIAL
state; it is not a runtime match state.

Usage
-----
    uv run --locked python tools/scenario_census.py FILE [--pretty] \
        [--json PATH] [--tc-id 109] [--no-units] [--validate-only]
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import statistics
import struct
import sys
import zlib
from dataclasses import dataclass, field
from pathlib import Path

TOOL_VERSION = 1

# DAT unit type IDs used for census semantics, overridable on the CLI.
# The Town Centre default is DAT unit 109 ("RTWC"), grounded in the pinned
# owned DAT (tools/README.md cheat-sheet; `tools/datq.py get` confirmed 109).
DEFAULT_TC_TYPE_ID = 109

# Two-byte marker preceding each string in the Map section (all DE versions).
MAP_STRING_MARKER = b"\x60\x0a"
# Tags seen before 1.56+ civilization/architecture strings; anything else is
# recorded as an anomaly rather than rejected, since game- and parser-written
# files have been observed to differ here.
CIV_STRING_TAGS = (b"\x60\x0a", b"\x05\x0a")
# Body scan bound: the compressed body starts within the first few KiB.
MAX_HEADER_SCAN = 4096
# Sanity bounds used for validation; DE maps run from tiny (2p) to huge.
MAP_SIZE_MIN, MAP_SIZE_MAX = 8, 1024
MAX_UNITS_PER_SECTION = 200_000
PLAYER_SLOTS = 16  # DataHeader arrays are sized for player slots 1-16.
PD3_PLAYERS = 8  # PlayerDataThree/Four cover players 1-8 only.
DIPLOMACY_INDIVIDUAL_VICTORIES_BYTES = 11_520
# Versions whose byte layout was verified end to end against oracle-written
# or bundled files (see docs/scenario-census.md). 1.40 is excluded: the
# external oracle disagrees with its own 1.40 profile by a few bytes and no
# real 1.40 sample exists locally to adjudicate, so it stays "derived".
# Everything else in the supported range is "derived" too: same family shape,
# facts only.
VALIDATED_VERSIONS = {136, 137, 141, 142, 143, 144, 145, 146, 147, 148,
                       149, 151, 153, 154, 155, 156, 157, 158, 159}


class FormatError(Exception):
    """A scenario file could not be parsed; `offset` locates the failure."""

    def __init__(self, reason: str, section: str = "?", offset: int | None = None):
        self.reason = reason
        self.section = section
        self.offset = offset
        where = f" in {section}" if section != "?" else ""
        at = f" at body offset {offset:#x}" if offset is not None else ""
        super().__init__(f"invalid .aoe2scenario: {reason}{where}{at}")


class Reader:
    """Bounds-checked little-endian cursor over one bytes buffer."""

    def __init__(self, data: bytes, base: int = 0):
        self.data = data
        self.pos = base

    def _take(self, size: int, section: str) -> bytes:
        if size < 0 or self.pos + size > len(self.data):
            raise FormatError("truncated data", section, self.pos)
        chunk = self.data[self.pos : self.pos + size]
        self.pos += size
        return chunk

    def u8(self, section="?") -> int:
        return self._take(1, section)[0]

    def s8(self, section="?") -> int:
        return struct.unpack("<b", self._take(1, section))[0]

    def u16(self, section="?") -> int:
        return struct.unpack("<H", self._take(2, section))[0]

    def s16(self, section="?") -> int:
        return struct.unpack("<h", self._take(2, section))[0]

    def u32(self, section="?") -> int:
        return struct.unpack("<I", self._take(4, section))[0]

    def s32(self, section="?") -> int:
        return struct.unpack("<i", self._take(4, section))[0]

    def f32(self, section="?") -> float:
        return struct.unpack("<f", self._take(4, section))[0]

    def raw(self, size: int, section="?") -> bytes:
        return self._take(size, section)

    def string16(self, section="?") -> str:
        """`str16`: u16 length then that many raw bytes."""
        size = self.u16(section)
        return self.raw(size, section).decode("utf-8", "replace").rstrip("\0")

    def string32(self, section="?") -> str:
        """`str32`: u32 length then that many raw bytes (empty writes a NUL)."""
        size = self.u32(section)
        return self.raw(size, section).decode("utf-8", "replace").rstrip("\0")

    def fixed_string(self, size: int, section="?") -> str:
        """Fixed NUL-padded buffer (e.g. the c256 tribe names)."""
        return self.raw(size, section).split(b"\0", 1)[0].decode("utf-8", "replace")

    def marker(self, expected: bytes, section="?", what="marker") -> None:
        got = self.raw(len(expected), section)
        if got != expected:
            raise FormatError(
                f"unexpected {what}: expected {expected.hex()} got {got.hex()}",
                section,
                self.pos - len(expected),
            )


@dataclass
class PlayerSlot:
    """One DataHeader player record (slot i is player i+1)."""

    index: int
    active: bool
    human: bool
    civilization: int | str
    architecture_set: int | str | None
    cty_mode: int
    lock_civilization: int
    lock_personality: int | None
    tribe_name: str
    string_table_name_id: int
    color: int | None = None
    ai_name: str = ""
    ai_type: int | None = None
    starting_age: int | None = None
    population_cap: int | None = None


@dataclass
class Unit:
    """One placed object from a unit section (section index == owner)."""

    owner: int
    x: float
    y: float
    z: float
    reference_id: int
    type_id: int
    status: int
    rotation: float
    animation_frame: int
    garrisoned_in_id: int
    capture_flag: int | None = None
    caption_string_id: int | None = None


@dataclass
class Terrain:
    width: int
    height: int
    base: list[int] = field(default_factory=list)  # terrain ID per tile (row-major)
    elevation: list[int] = field(default_factory=list)
    layer: list[int] = field(default_factory=list)  # -1 = none, >= 0 = overlay
    water_definition: str = ""
    color_mood: str = ""
    script_name: str = ""
    population_caps: list[int] = field(default_factory=list)
    no_waves_on_shore: int | None = None


@dataclass
class Scenario:
    """Everything the census needs from one parsed save."""

    version_ascii: str = ""
    header_length: int = 0
    savable: int = 0
    timestamp: int = 0
    instructions: str = ""
    player_count: int = 0
    unknown_numbers: list[int] = field(default_factory=list)
    creator: str = ""
    trigger_count: int = 0
    body_offset: int = 0
    compression: str = ""
    body_version: float = 0.0
    player_capacity: int | None = None
    gaia_player_index: int | None = None
    next_unit_id: int = 0
    data_header_filename: str = ""
    players: list[PlayerSlot] = field(default_factory=list)
    terrain: Terrain | None = None
    units: list[Unit] = field(default_factory=list)
    section_unit_counts: list[int] = field(default_factory=list)
    units_end_offset: int = 0
    body_length: int = 0
    profile_status: str = "derived"
    anomalies: list[str] = field(default_factory=list)

    def version_tuple(self) -> tuple[int, int]:
        try:
            major, minor = self.version_ascii.split(".")
            return int(major), int(minor)
        except ValueError:
            return (0, 0)

    def body_version_hint(self) -> float:
        major, minor = self.version_tuple()
        return major + minor / 100.0


# ---------------------------------------------------------------------------
# Version profiles
# ---------------------------------------------------------------------------


@dataclass
class Profile:
    """Byte-layout flags for one DE scenario version."""

    minor: int
    status: str
    # FileHeader
    header_individual_victories: bool = False  # 1.35-1.37 only
    # DataHeader
    data_header_capacity: bool = False  # player_capacity + gaia index (1.53+)
    data_header_lock_personality: bool = False  # 1.53+
    pd1_architecture_set: bool = False  # 1.40+
    pd1_civ_string: bool = False  # 1.56+
    # Options
    option_lists_per_player: int = 8  # 16 from 1.55 on
    option_ai_map_type: bool = False  # ai_map_type + unknown byte (1.47+)
    option_unknown_1: int = 17  # 17 bytes <=1.46, 12 bytes from 1.47
    # Map
    map_legacy_35: bool = False  # 1.35: no collide/views/cameras, keeps unknown_5/4
    map_script_name: bool = False  # marker + script_name string (1.40+)
    map_villager_force_drop: bool = False  # 1.37+
    map_player_views: bool = False  # 16 PlayerView records (1.40+)
    map_block_humanity: bool = False  # 1.41 only
    map_player1_camera: bool = False  # two s32 (1.36-1.41)
    map_lock_coop: bool = False  # u8 (1.42+)
    map_ai_map_type: bool = False  # s32 in Map (1.42-1.46)
    map_population_caps: bool = False  # 16 u32 (1.44+)
    map_secondary_game_mode_single: bool = False  # extra u32 (1.45-1.46)
    map_unknown_5: bool = False  # 4 bytes (1.35, 1.47+)
    map_unknown_4: bool = False  # 4 bytes (1.35, 1.42+)
    # Units
    unit_caption_string_id: bool = False  # s32 (1.54+)
    unit_caption_string: bool = False  # str32 (1.55+)
    unit_capture_flag: bool = False  # s8 (1.59+)
    pd3_lenient_version: bool = False  # 1.53+: presence test is victory_version >= 2
    pd3_ai_system_dynamic: bool = False  # 1.53+: diplomacy_for_ai_system is pcd-driven


def profile_for(version: float) -> Profile:
    """Layout profile for a body version; raises for unsupported ones."""
    centi = round(version * 100)
    major, minor = divmod(centi, 100)
    supported = {135, 136, 137, 140, 141, 142, 143, 144, 145, 146, 147, 148, 149,
                 151, 153, 154, 155, 156, 157, 158, 159}
    if major != 1 or centi not in supported:
        raise FormatError(f"unsupported scenario version {version!r}", "body-version")
    p = Profile(minor=minor, status="validated" if centi in VALIDATED_VERSIONS else "derived")
    if minor == 35:
        # Derived from the one owned campaign file: the 1.35 file header keeps
        # the individual-victories field (like 1.36/1.37), while its map
        # section keeps the unknown_5/unknown_4 pair but none of the later
        # flag fields.
        p.header_individual_victories = True
        p.map_legacy_35 = True
        p.map_unknown_5 = True
        p.map_unknown_4 = True
    elif minor in (36, 37):
        p.header_individual_victories = True
        p.map_player1_camera = True
        if minor == 37:
            p.map_villager_force_drop = True
    else:
        # 1.40+ drops individual_victories_used from the file header.
        p.map_script_name = True
        p.map_villager_force_drop = True
        p.map_player_views = True
        p.pd1_architecture_set = True
        if minor == 41:
            p.map_block_humanity = True
            p.map_player1_camera = True
        if minor >= 42:
            p.map_lock_coop = True
            p.map_unknown_4 = True
            if minor <= 46:
                p.map_ai_map_type = True
            if minor >= 44:
                p.map_population_caps = True
            if 45 <= minor <= 46:
                p.map_secondary_game_mode_single = True
            if minor >= 47:
                p.map_unknown_5 = True
                p.option_ai_map_type = True
                p.option_unknown_1 = 12
        if minor >= 53:
            p.data_header_capacity = True
            p.data_header_lock_personality = True
            p.pd3_lenient_version = True
            p.pd3_ai_system_dynamic = True
        if minor >= 54:
            p.unit_caption_string_id = True
        if minor >= 55:
            p.option_lists_per_player = 16
            p.unit_caption_string = True
        if minor >= 56:
            p.pd1_civ_string = True
        if minor >= 59:
            p.unit_capture_flag = True
    return p


# ---------------------------------------------------------------------------
# File header + body location
# ---------------------------------------------------------------------------


def _inflate_at(data: bytes, offset: int) -> tuple[bytes, str] | None:
    """Inflate the stream at `offset`, trying DE's raw DEFLATE first."""
    for wbits, name in ((-15, "raw-deflate"), (15, "zlib"), (31, "gzip")):
        try:
            out = zlib.decompressobj(wbits).decompress(data[offset:])
        except zlib.error:
            continue
        if out:
            return out, name
    return None


def _locate_body(data: bytes, expected: int) -> tuple[bytes, int, str]:
    """Return (body, body_offset, compression).

    The stream normally starts exactly at `expected`. If it does not (an
    unknown future header may shift), the first
    4 KiB is scanned and the largest clean inflation wins — raw DEFLATE can
    decode mid-stream on arbitrary bytes, so size ranking plus the earliest
    offset tiebreak keeps this robust without hiding a broken file.
    """
    direct = _inflate_at(data, expected)
    if direct is not None:
        return direct[0], expected, direct[1]
    best: tuple[int, int, bytes, str] | None = None
    limit = min(len(data), MAX_HEADER_SCAN)
    for offset in range(0, limit):
        got = _inflate_at(data, offset)
        if got is None:
            continue
        size, name = len(got[0]), got[1]
        if best is None or size > best[0]:
            best = (size, offset, got[0], name)
    if best is None or best[0] < 64:
        raise FormatError("no DEFLATE body found after the file header", "file-header")
    return best[2], best[1], best[3]


def parse_file_header(data: bytes) -> tuple[Scenario, bytes]:
    """Parse the uncompressed file header; returns it plus the inflated body."""
    r = Reader(data)
    version_bytes = r.raw(4, "file-header")
    try:
        version_ascii = version_bytes.decode("ascii")
    except UnicodeDecodeError as exc:
        raise FormatError(
            f"version field is not ASCII: {version_bytes!r}", "file-header", 0
        ) from exc
    if len(version_ascii) != 4 or version_ascii[0] != "1" or "." not in version_ascii:
        raise FormatError(
            f"not an .aoe2scenario file (version {version_ascii!r})", "file-header", 0
        )
    scn = Scenario(version_ascii=version_ascii)
    scn.header_length = r.u32("file-header")
    scn.savable = r.s32("file-header")
    scn.timestamp = r.u32("file-header")
    scn.instructions = r.string32("file-header")
    if scn.version_tuple() <= (1, 39):
        # 1.35-1.37 store an individual-victories flag here.
        r.u32("file-header")
    scn.player_count = r.u32("file-header")
    constant_1000 = r.u32("file-header")
    constant_1 = r.u32("file-header")
    if constant_1000 != 1000 or constant_1 != 1:
        scn.anomalies.append(
            f"file-header constants are {constant_1000}/{constant_1}, expected 1000/1"
        )
    amount = r.u32("file-header")
    if amount > 256:
        raise FormatError(
            f"implausible unknown-number count {amount}", "file-header", r.pos - 4
        )
    scn.unknown_numbers = [r.u32("file-header") for _ in range(amount)]
    scn.creator = r.string32("file-header")
    scn.trigger_count = r.u32("file-header")
    body, offset, compression = _locate_body(data, r.pos)
    scn.body_offset = offset
    scn.compression = compression
    return scn, body


# ---------------------------------------------------------------------------
# Body sections
# ---------------------------------------------------------------------------


def _read_data_header(r: Reader, scn: Scenario, prof: Profile) -> None:
    section = "DataHeader"
    scn.next_unit_id = r.u32(section)
    scn.body_version = r.f32(section)
    if prof.data_header_capacity:
        scn.player_capacity = r.s32(section)
        scn.gaia_player_index = r.s32(section)
    tribe_names = [r.fixed_string(256, section) for _ in range(PLAYER_SLOTS)]
    string_table_ids = [r.s32(section) for _ in range(PLAYER_SLOTS)]
    players: list[PlayerSlot] = []
    for i in range(PLAYER_SLOTS):
        active = r.u32(section)
        human = r.u32(section)
        if prof.pd1_civ_string:
            tag = r.raw(2, section)
            if tag not in CIV_STRING_TAGS:
                scn.anomalies.append(
                    f"player {i + 1} civilization tag is {tag.hex()}, not a known form"
                )
            civilization: int | str = r.string16(section)
            tag = r.raw(2, section)
            if tag not in CIV_STRING_TAGS:
                scn.anomalies.append(
                    f"player {i + 1} architecture tag is {tag.hex()}, not a known form"
                )
            architecture: int | str | None = r.string16(section)
        else:
            civilization = r.u32(section)
            architecture = r.u32(section) if prof.pd1_architecture_set else None
        cty_mode = r.u32(section)
        players.append(
            PlayerSlot(
                index=i,
                active=bool(active),
                human=bool(human),
                civilization=civilization,
                architecture_set=architecture,
                cty_mode=cty_mode,
                lock_civilization=0,
                lock_personality=None,
                tribe_name=tribe_names[i],
                string_table_name_id=string_table_ids[i],
            )
        )
    for player in players:
        player.lock_civilization = r.u32(section)
    if prof.data_header_lock_personality:
        for player in players:
            player.lock_personality = r.u32(section)
    r.raw(9, section)
    scn.data_header_filename = r.string16(section)
    scn.players = players


def _skip_messages(r: Reader) -> None:
    for _ in range(6):
        r.u32("Messages")
    for _ in range(6):
        r.string16("Messages")


def _skip_cinematics(r: Reader) -> None:
    for _ in range(3):
        r.string16("Cinematics")


def _skip_background_image(r: Reader) -> None:
    section = "BackgroundImage"
    r.string16(section)
    r.u32(section)  # picture version
    width = r.u32(section)
    height = r.s32(section)
    r.s16(section)  # picture orientation
    if width * height:
        # BITMAPINFOHEADER-style block (44 bytes) then width*height image bytes.
        r.raw(44, section)
        r.raw(width * height, section)


def _read_player_data_two(r: Reader, scn: Scenario) -> None:
    """Skip PlayerDataTwo precisely while lifting per-player colour and AI info."""
    section = "PlayerDataTwo"
    for _ in range(32):
        r.string16(section)
    ai_names = [r.string16(section) for _ in range(16)]
    for _ in range(16):  # ai_files: 8 raw bytes + str32 text each
        r.raw(8, section)
        size = r.u32(section)
        r.raw(size, section)
    ai_types = r.raw(16, section)
    separator = r.u32(section)
    if separator != 0xFFFFFF9D:
        scn.anomalies.append(f"PlayerDataTwo separator is {separator:#x}")
    for i, player in enumerate(scn.players):
        player.ai_name = ai_names[i]
        player.ai_type = ai_types[i]
    for i in range(16):
        # Seven s32 per player: gold, wood, food, stone, ore, trade, colour.
        # Only the colour is census-relevant; resource levels are not read out.
        _gold, _wood, _food, _stone, _ore, _trade, color = struct.unpack(
            "<7i", r.raw(28, section)
        )
        if i < len(scn.players):
            scn.players[i].color = color


def _skip_global_victory(r: Reader) -> None:
    for _ in range(11):
        r.u32("GlobalVictory")


def _skip_diplomacy(r: Reader) -> None:
    section = "Diplomacy"
    for _ in range(PLAYER_SLOTS):  # stance rows: u32 per player
        r.raw(PLAYER_SLOTS * 4, section)
    r.raw(DIPLOMACY_INDIVIDUAL_VICTORIES_BYTES, section)
    r.u32(section)
    r.raw(PLAYER_SLOTS * 4, section)
    r.raw(4, section)  # lock teams, choose teams, random start points, teams


def _read_options(r: Reader, prof: Profile, scn: Scenario) -> None:
    section = "Options"
    lists = prof.option_lists_per_player
    for _ in range(3):  # disabled techs, units, buildings
        counts = [r.u32(section) for _ in range(PLAYER_SLOTS)]
        for count in counts[:lists]:
            if count > 10_000:
                raise FormatError(
                    f"implausible disabled-list length {count}", section, r.pos
                )
            r.raw(4 * count, section)
    r.u32(section)  # combat mode
    r.u32(section)  # naval mode
    r.u32(section)  # all technologies
    starting_ages = [r.u32(section) for _ in range(PLAYER_SLOTS)]
    r.raw(prof.option_unknown_1, section)
    if prof.option_ai_map_type:
        r.s32(section)
        r.raw(1, section)
    r.raw(8, section)  # per-player base priority
    r.raw(7, section)
    triggers_here = r.u32(section)
    if triggers_here != scn.trigger_count:
        scn.anomalies.append(
            f"Options trigger count {triggers_here} differs from header {scn.trigger_count}"
        )
    for i, player in enumerate(scn.players):
        player.starting_age = starting_ages[i]


def _read_map(r: Reader, prof: Profile, scn: Scenario) -> None:
    section = "Map"
    r.marker(MAP_STRING_MARKER, section, "string marker")
    water = r.string16(section)
    r.marker(MAP_STRING_MARKER, section, "string marker")
    mood = r.string16(section)
    script = ""
    population_caps: list[int] = []
    collide_and_correct: int | None = None
    if prof.map_script_name:
        r.marker(MAP_STRING_MARKER, section, "string marker")
        script = r.string16(section)
    if not prof.map_legacy_35:
        if prof.map_block_humanity:
            r.raw(1, section)
        collide_and_correct = r.u8(section)
        if prof.map_villager_force_drop:
            r.u8(section)
        if prof.map_player_views:
            r.raw(PLAYER_SLOTS * 8, section)
        if prof.map_player1_camera:
            r.s32(section)
            r.s32(section)
        if prof.map_lock_coop:
            r.u8(section)
        if prof.map_ai_map_type:
            r.s32(section)
        if prof.map_population_caps:
            population_caps = [r.u32(section) for _ in range(PLAYER_SLOTS)]
        if prof.map_lock_coop:
            r.u32(section)  # secondary game modes bitmask (always present from 1.42)
        if prof.map_secondary_game_mode_single:
            r.u32(section)  # 1.45-1.46 keep an extra singular field here
    if prof.map_unknown_5:
        r.raw(4, section)
    if prof.map_unknown_4:
        r.raw(4, section)
    no_waves = r.s8(section)
    width = r.s32(section)
    height = r.s32(section)
    if not (
        MAP_SIZE_MIN <= width <= MAP_SIZE_MAX and MAP_SIZE_MIN <= height <= MAP_SIZE_MAX
    ):
        raise FormatError(
            f"implausible map size {width}x{height}", section, r.pos - 8
        )
    tile_count = width * height
    blob = r.raw(7 * tile_count, section)
    # Each 7-byte tile is [u8 terrain][u8 elevation][3 unused][s16 layer].
    scn.terrain = Terrain(
        width=width,
        height=height,
        base=list(blob[0::7]),
        elevation=list(blob[1::7]),
        layer=[struct.unpack_from("<h", blob, 7 * i + 5)[0] for i in range(tile_count)],
        water_definition=water,
        color_mood=mood,
        script_name=script,
        population_caps=population_caps,
        no_waves_on_shore=no_waves,
    )
    if collide_and_correct is not None and collide_and_correct not in (0, 1):
        scn.anomalies.append(f"collide_and_correct is {collide_and_correct}")


def _skip_player_data_four(r: Reader) -> None:
    for _ in range(PD3_PLAYERS):
        r.raw(28, "Units")  # seven f32 duplicates per player


def _skip_player_data_three(r: Reader, prof: Profile) -> None:
    section = "Units"
    for _ in range(PD3_PLAYERS):
        r.string16(section)  # constant name, e.g. "Scenario Editor Phantom"
        r.raw(8, section)  # editor camera x/y
        r.raw(4, section)  # initial camera x/y
        r.raw(1, section)  # aok allied victory
        player_count = r.u16(section)
        if player_count > 16:
            raise FormatError(
                f"implausible diplomacy player count {player_count}",
                section,
                r.pos - 2,
            )
        r.raw(player_count, section)  # diplomacy for interaction
        if prof.pd3_ai_system_dynamic:
            r.raw(4 * player_count, section)  # diplomacy for AI system
        else:
            r.raw(36, section)  # diplomacy for AI system (fixed 9 u32)
        r.u32(section)  # colour
        victory_version = r.f32(section)
        # The two trailing blob-count fields exist only when the victory
        # version qualifies: exactly 2 up to 1.52, at least 2 from 1.53 on.
        has_blob_counts = (
            victory_version >= 2.0 if prof.pd3_lenient_version else victory_version == 2.0
        )
        gte_blocks = r.u16(section)
        if gte_blocks > 16:
            raise FormatError(
                f"implausible campaign block count {gte_blocks}", section, r.pos - 2
            )
        if has_blob_counts:
            r.raw(7, section)  # unknown_2
        r.raw(44 * gte_blocks, section)
        ww_blocks = 0
        if has_blob_counts:
            ww_blocks = r.u8(section)
            if ww_blocks > 16:
                raise FormatError(
                    f"implausible campaign block count {ww_blocks}", section, r.pos - 1
                )
        r.raw(7, section)  # unknown_3
        r.raw(32 * ww_blocks, section)
        r.s32(section)


def _read_units(r: Reader, prof: Profile, scn: Scenario) -> None:
    section = "Units"
    section_count = r.u32(section)
    if not (1 <= section_count <= 16):
        raise FormatError(
            f"implausible unit-section count {section_count}", section, r.pos - 4
        )
    _skip_player_data_four(r)
    player_count_field = r.u32(section)
    if not (1 <= player_count_field <= 16):
        raise FormatError(
            f"implausible player count {player_count_field}", section, r.pos - 4
        )
    _skip_player_data_three(r, prof)
    units: list[Unit] = []
    counts: list[int] = []
    for owner in range(section_count):
        count = r.u32(section)
        if count > MAX_UNITS_PER_SECTION:
            raise FormatError(f"implausible unit count {count}", section, r.pos - 4)
        counts.append(count)
        for _ in range(count):
            x = r.f32(section)
            y = r.f32(section)
            z = r.f32(section)
            reference_id = r.s32(section)
            type_id = r.u16(section)
            status = r.u8(section)
            rotation = r.f32(section)
            animation_frame = r.u16(section)
            garrisoned_in_id = r.s32(section)
            capture_flag = r.s8(section) if prof.unit_capture_flag else None
            caption_string_id = r.s32(section) if prof.unit_caption_string_id else None
            if prof.unit_caption_string:
                r.string32(section)
            units.append(
                Unit(
                    owner=owner,
                    x=x,
                    y=y,
                    z=z,
                    reference_id=reference_id,
                    type_id=type_id,
                    status=status,
                    rotation=rotation,
                    animation_frame=animation_frame,
                    garrisoned_in_id=garrisoned_in_id,
                    capture_flag=capture_flag,
                    caption_string_id=caption_string_id,
                )
            )
    scn.units = units
    scn.section_unit_counts = counts
    scn.units_end_offset = r.pos
    if player_count_field != section_count:
        scn.anomalies.append(
            f"Units section counts differ: {section_count} sections vs "
            f"{player_count_field} players"
        )


def parse_scenario_bytes(data: bytes) -> Scenario:
    """Parse one complete `.aoe2scenario` byte string."""
    scn, body = parse_file_header(data)
    scn.body_length = len(body)
    prof = profile_for(scn.body_version_hint())
    r = Reader(body)
    _read_data_header(r, scn, prof)
    if abs(scn.body_version - scn.body_version_hint()) > 0.02:
        scn.anomalies.append(
            f"body version {scn.body_version:.2f} differs from header version "
            f"{scn.version_ascii}"
        )
    _skip_messages(r)
    _skip_cinematics(r)
    _skip_background_image(r)
    _read_player_data_two(r, scn)
    _skip_global_victory(r)
    _skip_diplomacy(r)
    _read_options(r, prof, scn)
    _read_map(r, prof, scn)
    _read_units(r, prof, scn)
    scn.profile_status = prof.status
    return scn


# ---------------------------------------------------------------------------
# Census
# ---------------------------------------------------------------------------


def _components(width: int, height: int, tiles: list[int]) -> dict[int, dict]:
    """Four-connected component statistics per value over the row-major grid."""
    per_value: dict[int, list[int]] = {}
    seen = bytearray(len(tiles))
    for start in range(len(tiles)):
        if seen[start]:
            continue
        value = tiles[start]
        seen[start] = 1
        stack = [start]
        size = 0
        while stack:
            index = stack.pop()
            size += 1
            x = index % width
            y = index // width
            for neighbour in (
                index - 1 if x else -1,
                index + 1 if x < width - 1 else -1,
                index - width if y else -1,
                index + width if y < height - 1 else -1,
            ):
                if neighbour >= 0 and not seen[neighbour] and tiles[neighbour] == value:
                    seen[neighbour] = 1
                    stack.append(neighbour)
        per_value.setdefault(value, []).append(size)
    stats: dict[int, dict] = {}
    for value, sizes in per_value.items():
        sizes.sort(reverse=True)
        stats[value] = {
            "count": len(sizes),
            "largest": sizes[0],
            "smallest": sizes[-1],
            "median": statistics.median(sizes),
            "sizes_top": sizes[:10],
        }
    return stats


def _component_bboxes(width: int, height: int, tiles: list[int]) -> dict[int, list[int]]:
    """Largest-component bounding box per value: [x1, y1, x2, y2] inclusive."""
    best: dict[int, tuple[int, list[int]]] = {}
    seen = bytearray(len(tiles))
    for start in range(len(tiles)):
        if seen[start]:
            continue
        value = tiles[start]
        seen[start] = 1
        stack = [start]
        size = 0
        min_x = max_x = start % width
        min_y = max_y = start // width
        while stack:
            index = stack.pop()
            size += 1
            x = index % width
            y = index // width
            min_x, max_x = min(min_x, x), max(max_x, x)
            min_y, max_y = min(min_y, y), max(max_y, y)
            for neighbour in (
                index - 1 if x else -1,
                index + 1 if x < width - 1 else -1,
                index - width if y else -1,
                index + width if y < height - 1 else -1,
            ):
                if neighbour >= 0 and not seen[neighbour] and tiles[neighbour] == value:
                    seen[neighbour] = 1
                    stack.append(neighbour)
        if value not in best or size > best[value][0]:
            best[value] = (size, [min_x, min_y, max_x, max_y])
    return {value: box for value, (_, box) in best.items()}


def _distance_stats(distances: list[float]) -> dict:
    """Distribution of distances in 2-tile buckets keyed by bucket start."""
    if not distances:
        return {"count": 0}
    ordered = sorted(distances)
    histogram: list[list[float]] = []
    for distance in ordered:
        bucket = math.floor(distance / 2) * 2
        if histogram and abs(histogram[-1][0] - bucket) < 1e-9:
            histogram[-1][1] += 1
        else:
            histogram.append([bucket, 1])
    return {
        "count": len(distances),
        "min": round(ordered[0], 3),
        "median": round(statistics.median(ordered), 3),
        "mean": round(statistics.fmean(ordered), 3),
        "max": round(ordered[-1], 3),
        "histogram_buckets_of_2_tiles": histogram,
    }


def census(scn: Scenario, tc_type_id: int = DEFAULT_TC_TYPE_ID) -> dict:
    """Build the machine-readable census for a parsed scenario."""
    terrain = scn.terrain
    assert terrain is not None  # guaranteed by parse_scenario_bytes
    tile_count = terrain.width * terrain.height

    base_counts: dict[int, int] = {}
    elevation_counts: dict[int, int] = {}
    layer_counts: dict[int, int] = {}
    joint_counts: dict[str, int] = {}
    for i in range(tile_count):
        base = terrain.base[i]
        base_counts[base] = base_counts.get(base, 0) + 1
        elevation = terrain.elevation[i]
        elevation_counts[elevation] = elevation_counts.get(elevation, 0) + 1
        layer = terrain.layer[i]
        if layer >= 0:
            layer_counts[layer] = layer_counts.get(layer, 0) + 1
            key = f"{base}|{layer}"
            joint_counts[key] = joint_counts.get(key, 0) + 1

    components = _components(terrain.width, terrain.height, terrain.base)
    bboxes = _component_bboxes(terrain.width, terrain.height, terrain.base)
    for value, stats in components.items():
        stats["largest_bbox_x1_y1_x2_y2"] = bboxes.get(value)

    by_owner: dict[str, int] = {}
    by_type: dict[str, int] = {}
    by_owner_type: dict[str, dict[str, int]] = {}
    for unit in scn.units:
        owner_key = "gaia" if unit.owner == 0 else str(unit.owner)
        type_key = str(unit.type_id)
        by_owner[owner_key] = by_owner.get(owner_key, 0) + 1
        by_type[type_key] = by_type.get(type_key, 0) + 1
        by_owner_type.setdefault(owner_key, {})
        by_owner_type[owner_key][type_key] = by_owner_type[owner_key].get(type_key, 0) + 1

    town_centres = [u for u in scn.units if u.type_id == tc_type_id]
    tc_positions = [
        {"owner": "gaia" if u.owner == 0 else u.owner, "x": u.x, "y": u.y}
        for u in town_centres
    ]
    nearest_by_type: dict[str, list[float]] = {}
    nearest_by_owner: dict[str, list[float]] = {}
    if town_centres:
        for unit in scn.units:
            distance = min(math.hypot(unit.x - tc.x, unit.y - tc.y) for tc in town_centres)
            nearest_by_type.setdefault(str(unit.type_id), []).append(distance)
            owner_key = "gaia" if unit.owner == 0 else str(unit.owner)
            nearest_by_owner.setdefault(owner_key, []).append(distance)

    players_json: list[dict] = [
        {
            "player": 0,
            "name": None,
            "civilization": None,
            "active": True,
            "human": False,
            "note": "Gaia owns unit section 0; it has no DataHeader slot",
        }
    ]
    for player in scn.players:
        players_json.append(
            {
                "player": player.index + 1,
                "name": player.tribe_name or None,
                "civilization": player.civilization,
                "architecture_set": player.architecture_set,
                "active": player.active,
                "human": player.human,
                "color": player.color,
                "ai_name": player.ai_name or None,
                "ai_type": player.ai_type,
                "lock_civilization": player.lock_civilization,
                "lock_personality": player.lock_personality,
                "starting_age": player.starting_age,
                "population_cap": (
                    player.population_cap
                    if player.population_cap is not None
                    else terrain.population_caps[player.index]
                    if terrain.population_caps
                    else None
                ),
                "string_table_name_id": player.string_table_name_id,
            }
        )

    return {
        "tool": "scenario_census",
        "tool_version": TOOL_VERSION,
        "meta": {
            "source": {"path": None, "size_bytes": None, "sha256": None},
            "format": {
                "version_ascii": scn.version_ascii,
                "version_body": scn.body_version,
                "compression": scn.compression,
                "body_offset": scn.body_offset,
                "body_bytes": scn.body_length,
                "profile_status": scn.profile_status,
            },
            "state": {
                "kind": "saved_scenario_initial_state",
                "terrain": "exact editor-saved initial per-tile terrain, elevation and layer IDs",
                "objects": "exact editor-saved initial placements; not a runtime match state",
                "caveat": "a scenario file stores the saved initial map; runtime state "
                "(claimed units, gathered resources, movement) is not present in it",
            },
            "creator": scn.creator,
            "timestamp_of_last_save": scn.timestamp,
            "instructions": scn.instructions or None,
            "player_count_header": scn.player_count,
            "trigger_count_header": scn.trigger_count,
            "data_header_filename": scn.data_header_filename,
            "next_unit_id": scn.next_unit_id,
            "player_capacity": scn.player_capacity,
            "gaia_player_index": scn.gaia_player_index,
            "unknown_numbers": scn.unknown_numbers,
            "units_end_body_offset": scn.units_end_offset,
            "body_remaining_after_units": scn.body_length - scn.units_end_offset,
            "anomalies": scn.anomalies,
        },
        "map": {
            "width": terrain.width,
            "height": terrain.height,
            "tiles": tile_count,
            "water_definition": terrain.water_definition or None,
            "color_mood": terrain.color_mood or None,
            "script_name": terrain.script_name or None,
            "population_caps_first_16": terrain.population_caps,
            "no_waves_on_shore": terrain.no_waves_on_shore,
        },
        "terrain": {
            "base_counts": {str(k): v for k, v in sorted(base_counts.items())},
            "elevation_counts": {str(k): v for k, v in sorted(elevation_counts.items())},
            "layer_overlays": {
                "note": "layer >= 0 marks a graphical terrain layer painted over the "
                        "base terrain; -1 means none. These overlays do not replace "
                        "the base terrain label.",
                "tiles_with_layer": sum(layer_counts.values()),
                "by_layer": {str(k): v for k, v in sorted(layer_counts.items())},
                "base_and_layer": dict(sorted(joint_counts.items())),
            },
            "components": {str(k): v for k, v in sorted(components.items())},
        },
        "players": players_json,
        "objects": {
            "total": len(scn.units),
            "by_owner": dict(sorted(by_owner.items())),
            "by_type": dict(sorted(by_type.items(), key=lambda kv: int(kv[0]))),
            "by_owner_and_type": {
                owner: dict(sorted(types.items(), key=lambda kv: int(kv[0])))
                for owner, types in sorted(by_owner_type.items())
            },
            "nearest_town_centre": {
                "tc_type_id": tc_type_id,
                "tc_positions": tc_positions,
                "by_type": {
                    k: _distance_stats(v) for k, v in sorted(nearest_by_type.items())
                },
                "by_owner": {
                    k: _distance_stats(v) for k, v in sorted(nearest_by_owner.items())
                },
            },
            "units": [
                {
                    "owner": "gaia" if u.owner == 0 else u.owner,
                    "type": u.type_id,
                    "x": u.x,
                    "y": u.y,
                    "z": u.z,
                    "reference_id": u.reference_id,
                    "status": u.status,
                    "rotation": u.rotation,
                    "garrisoned_in_id": u.garrisoned_in_id,
                }
                for u in scn.units
            ],
        },
    }


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def census_file(path: Path, tc_type_id: int) -> dict:
    """Parse one file and attach source identity to the census."""
    data = path.read_bytes()
    scn = parse_scenario_bytes(data)
    result = census(scn, tc_type_id=tc_type_id)
    result["meta"]["source"] = {
        "path": str(path),
        "size_bytes": len(data),
        "sha256": hashlib.sha256(data).hexdigest(),
    }
    return result


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("scenario", type=Path, help=".aoe2scenario file to read")
    parser.add_argument("--json", type=Path, default=None, help="write JSON here instead of stdout")
    parser.add_argument("--pretty", action="store_true", help="indent the JSON output")
    parser.add_argument(
        "--tc-id",
        type=int,
        default=DEFAULT_TC_TYPE_ID,
        help="DAT type id treated as a Town Centre (default 109)",
    )
    parser.add_argument(
        "--no-units", action="store_true", help="omit the per-unit list from the census"
    )
    parser.add_argument(
        "--validate-only", action="store_true", help="parse without emitting a census"
    )
    args = parser.parse_args(argv)

    try:
        if args.validate_only:
            parse_scenario_bytes(args.scenario.read_bytes())
            print(f"OK: {args.scenario} parsed cleanly")
            return 0
        result = census_file(args.scenario, args.tc_id)
    except FormatError as error:
        print(f"error: {error}", file=sys.stderr)
        return 2
    except (OSError, zlib.error) as error:
        print(f"error: {type(error).__name__}: {error}", file=sys.stderr)
        return 2
    if args.no_units:
        result["objects"]["units"] = "omitted (--no-units)"
    text = json.dumps(result, indent=2 if args.pretty else None)
    if args.json:
        args.json.write_text(text + "\n")
        print(f"wrote {args.json}")
    else:
        print(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
