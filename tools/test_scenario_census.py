"""Tests for `tools/scenario_census.py` — the AoE2:DE scenario census reader (#309).

The suite builds synthetic `.aoe2scenario` binaries completely in memory —
covering the DE 1.46 and 1.53+ era layouts (plus a 1.35-era header shape) —
and verifies the reader against known terrain, elevation, layer, player and
object content, the census statistics computed from them, and the rejection of
malformed input.

The synthetic builder is this suite's own encoder, written against the same
version-profile facts the reader implements (the reader imports the profile
table; the byte emission is written independently here so both directions are
exercised). No game-owned or GPL-licensed bytes are used anywhere.

Run with:

    taskset -c 16-31 uv run --locked python -m unittest discover -s tools \\
        -p 'test_scenario_census.py' -v
"""

from __future__ import annotations

import contextlib
import io
import json
import struct
import sys
import tempfile
import unittest
import zlib
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import scenario_census as sc  # noqa: E402


def u8(v: int) -> bytes:
    return struct.pack("<B", v)


def u16(v: int) -> bytes:
    return struct.pack("<H", v)


def s16(v: int) -> bytes:
    return struct.pack("<h", v)


def u32(v: int) -> bytes:
    return struct.pack("<I", v & 0xFFFFFFFF)


def s32(v: int) -> bytes:
    return struct.pack("<i", v)


def f32(v: float) -> bytes:
    return struct.pack("<f", v)


def f64(v: float) -> bytes:
    return struct.pack("<d", v)


def str16(text: str) -> bytes:
    """`str16`: u16 length then the raw bytes (game writers include a NUL)."""
    data = text.encode("utf-8") + b"\0" if text else b""
    return u16(len(data)) + data


def str32(text: str) -> bytes:
    """`str32`: u32 length then the raw bytes; empty strings carry one NUL."""
    data = text.encode("utf-8") + b"\0" if text else b"\0"
    return u32(len(data)) + data


def c256(text: str) -> bytes:
    raw = text.encode("utf-8")
    assert len(raw) < 256
    return raw.ljust(256, b"\0")


class SynthBuilder:
    """Builds minimal synthetic `.aoe2scenario` files for one DE version.

    Only the sections the census reader consumes are emitted (DataHeader
    through Units); Triggers/Files after Units are not needed because the
    reader stops at the end of the Units section.
    """

    def __init__(self, minor: int, width: int = 12, height: int = 10):
        assert minor in (35, 36, 37, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49,
                        51, 53, 54, 55, 56, 57, 58, 59)
        self.minor = minor
        self.prof = sc.profile_for(1 + minor / 100)
        self.width = width
        self.height = height
        # Header knobs.
        self.creator = "CensusProbe"
        self.instructions = ""
        self.timestamp = 1_750_091_160
        self.player_count = 2
        self.unknown_numbers = [2, 3, 4, 5, 6, 7][:6] if minor < 54 else \
            [2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 13, 14, 15, 17, 16]
        if minor >= 59:
            self.unknown_numbers = [2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 13, 14, 15, 16, 17, 18, 19]
        self.trigger_count = 0
        # Content knobs.
        self.tribe_names: dict[int, str] = {}  # slot -> player i+1 name
        self.civs: dict[int, int | str] = {}  # slot -> civilization
        self.active: set[int] = {0, 1}  # DataHeader slots that are active
        self.base = [[0] * width for _ in range(height)]
        self.elevation = [[0] * width for _ in range(height)]
        self.layer = [[-1] * width for _ in range(height)]
        self.units: dict[int, list[dict]] = {0: [], 1: [], 2: []}
        self.next_unit_id = 100
        self.water_definition = ""
        self.color_mood = "Empty"
        self.script_name = ""
        # Malformed-input tests can declare a size that differs from the grid.
        self.declared_width: int | None = None
        self.declared_height: int | None = None

    # -- content setters ---------------------------------------------------

    def set_tile(self, x: int, y: int, base: int, elevation: int = 0, layer: int = -1):
        self.base[y][x] = base
        self.elevation[y][x] = elevation
        self.layer[y][x] = layer

    def add_unit(self, owner: int, type_id: int, x: float, y: float, z: float = 0.0,
                 rotation: float = 0.0, reference_id: int | None = None,
                 status: int = 2, garrison: int = -1):
        self.units.setdefault(owner, []).append(
            {
                "type": type_id,
                "x": x,
                "y": y,
                "z": z,
                "rotation": rotation,
                "ref": self.next_unit_id if reference_id is None else reference_id,
                "status": status,
                "garrison": garrison,
            }
        )
        self.next_unit_id += 1

    # -- body sections ------------------------------------------------------

    def _data_header(self) -> bytes:
        p = self.prof
        out = bytearray()
        out += u32(self.next_unit_id)
        out += f32(1 + self.minor / 100)
        if p.data_header_capacity:
            out += s32(16)
            out += s32(8)
        for slot in range(16):
            out += c256(self.tribe_names.get(slot, ""))
        out += b"".join(s32(-2) for _ in range(16))
        for slot in range(16):
            out += u32(1 if slot in self.active else 0)
            out += u32(1)  # human
            if p.pd1_civ_string:
                out += b"\x60\x0a" + str16(str(self.civs.get(slot, "RANDOM-CIV")))
                out += b"\x60\x0a" + str16("RANDOM-CIV")
            else:
                out += u32(self.civs.get(slot, 40))
                if p.pd1_architecture_set:
                    out += u32(40)
            out += u32(4)  # cty mode
        out += b"".join(u32(0) for _ in range(16))  # lock civilization
        if p.data_header_lock_personality:
            out += b"".join(u32(0) for _ in range(16))
        out += bytes.fromhex("010000000000000000")
        out += str16(f"census-probe-1.{self.minor}.aoe2scenario")
        return bytes(out)

    def _messages(self) -> bytes:
        out = bytearray()
        out += b"".join(u32(0xFFFFFFFE) for _ in range(6))
        out += str16("") * 6
        return bytes(out)

    def _cinematics(self) -> bytes:
        return str16("") * 3

    def _background_image(self) -> bytes:
        return str16("") + u32(3) + u32(0) + s32(0) + s16(1)

    def _player_data_two(self) -> bytes:
        out = bytearray()
        out += str16("") * 32
        out += str16("") * 16  # ai names
        for _ in range(16):
            out += b"\0" * 8
            out += str32("")
        out += b"\x01" * 16  # ai types
        out += u32(0xFFFFFF9D)
        for slot in range(16):
            out += s32(0) * 6 + s32(slot)  # resources; colour = slot index
        return bytes(out)

    def _global_victory(self) -> bytes:
        return (
            u32(0xFFFFFF9D) + u32(1) + u32(0) + u32(0) + u32(0) + u32(0)
            + u32(0) + u32(0) + u32(0) + u32(900) + u32(9000)
        )

    def _diplomacy(self) -> bytes:
        out = bytearray()
        for _ in range(16):
            out += b"".join(u32(3) for _ in range(16))
        out += b"\0" * sc.DIPLOMACY_INDIVIDUAL_VICTORIES_BYTES
        out += u32(0xFFFFFF9D)
        out += b"".join(u32(0) for _ in range(16))
        out += u8(0) + u8(1) + u8(0) + u8(4)
        return bytes(out)

    def _options(self) -> bytes:
        p = self.prof
        out = bytearray()
        for _ in range(3):  # disabled techs, units, buildings
            out += b"".join(u32(0) for _ in range(16))
            # list repeats: 8 players up to 1.54, 16 from 1.55 on
            for _ in range(p.option_lists_per_player):
                pass  # counts are zero, so no list bytes follow
        out += u32(0) + u32(0) + u32(0)  # combat, naval, all technologies
        out += b"".join(u32(2) for _ in range(16))  # starting ages
        out += b"\x9d" + b"\xff" * (p.option_unknown_1 - 1)
        if p.option_ai_map_type:
            out += s32(0) + b"\0"
        out += b"\0" * 8  # base priorities
        out += b"\0" * 7
        out += u32(self.trigger_count)
        return bytes(out)

    def _map(self) -> bytes:
        p = self.prof
        out = bytearray()
        out += b"\x60\x0a" + str16(self.water_definition)
        out += b"\x60\x0a" + str16(self.color_mood)
        if p.map_script_name:
            out += b"\x60\x0a" + str16(self.script_name)
        if p.map_block_humanity:
            out += b"\0"
        if not p.map_legacy_35:
            out += u8(0)  # collide and correct
        if p.map_villager_force_drop:
            out += u8(0)
        if p.map_player_views:
            out += b"".join(s32(0) + s32(0) for _ in range(16))
        if p.map_player1_camera:
            out += s32(0) + s32(0)
        if p.map_lock_coop:
            out += u8(0)
        if p.map_ai_map_type:
            out += s32(0)
        if p.map_population_caps:
            out += b"".join(u32(200) for _ in range(16))
        if p.map_lock_coop:
            out += u32(0)  # secondary game modes
        if p.map_secondary_game_mode_single:
            out += u32(0)
        if p.map_unknown_5:
            out += bytes.fromhex("0df0adde")
        if p.map_unknown_4:
            out += bytes.fromhex("02000000")
        out += struct.pack("<b", 1)  # no waves on shore
        out += s32(self.declared_width if self.declared_width is not None else self.width)
        out += s32(self.declared_height if self.declared_height is not None else self.height)
        for y in range(self.height):
            for x in range(self.width):
                out += u8(self.base[y][x])
                out += u8(self.elevation[y][x])
                out += bytes.fromhex("00ffff")  # unused bytes (observed default)
                out += s16(self.layer[y][x])
        return bytes(out)

    def _units(self) -> bytes:
        p = self.prof
        out = bytearray()
        owners = sorted(self.units)
        out += u32(len(owners))
        for _ in range(sc.PD3_PLAYERS):
            out += f32(0) * 7
        out += u32(len(owners))
        for player in range(sc.PD3_PLAYERS):
            out += str16("Scenario Editor Phantom")
            out += f32(40.0) + f32(40.0) + s16(40) + s16(40)
            out += u8(0)  # aok allied victory
            out += u16(9)
            out += bytes([3, 0, 3, 3, 3, 3, 3, 3, 3])
            out += b"".join(u32(v) for v in (0, 1, 4, 4, 4, 4, 4, 4, 4))
            out += u32(player + 1)  # colour
            # Era-correct victory version: 2.0 up to 1.51, 2.1 from 1.53 on.
            out += f32(2.0 if self.minor <= 51 else 2.1)
            out += u16(0)  # campaign block count (grand theft empires)
            out += b"\0" * 7
            out += u8(0)  # campaign block count (ww campaign 2)
            out += b"\0" * 7
            out += s32(-1)
        for owner in owners:
            units = self.units[owner]
            out += u32(len(units))
            for unit in units:
                out += f32(unit["x"]) + f32(unit["y"]) + f32(unit["z"])
                out += s32(unit["ref"])
                out += u16(unit["type"])
                out += u8(unit["status"])
                out += f32(unit["rotation"])
                out += u16(0)  # animation frame
                out += s32(unit["garrison"])
                if p.unit_capture_flag:
                    out += struct.pack("<b", -1)
                if p.unit_caption_string_id:
                    out += s32(-1)
                if p.unit_caption_string:
                    out += str32("")
        return bytes(out)

    def body(self) -> bytes:
        return (
            self._data_header()
            + self._messages()
            + self._cinematics()
            + self._background_image()
            + self._player_data_two()
            + self._global_victory()
            + self._diplomacy()
            + self._options()
            + self._map()
            + self._units()
        )

    def file_header(self, body: bytes) -> bytes:
        out = bytearray()
        out += f"1.{self.minor:02d}".encode("ascii")
        out += u32(0)  # header length
        out += s32(5 if self.minor == 35 else 6)  # savable
        out += u32(self.timestamp)
        out += str32(self.instructions)
        if self.minor <= 39:
            out += u32(0)  # individual victories used (1.35-1.37)
        out += u32(self.player_count)
        out += u32(1000) + u32(1)
        out += u32(len(self.unknown_numbers))
        out += b"".join(u32(n) for n in self.unknown_numbers)
        out += str32(self.creator)
        out += u32(self.trigger_count)
        return bytes(out)

    def build(self, compress: str = "raw") -> bytes:
        body = self.body()
        if compress == "raw":
            packed = zlib.compress(body, 9)[2:-4]  # strip zlib header/adler32
        elif compress == "zlib":
            packed = zlib.compress(body, 9)
        else:
            packed = body
        return self.file_header(packed) + packed


def build_default_scenario(minor: int) -> SynthBuilder:
    """A scenario with two active players, crafted terrain and known objects."""
    b = SynthBuilder(minor, width=12, height=10)
    b.tribe_names = {0: "AlphaOne", 1: "BetaTwo"}
    b.civs = {0: 1, 1: 21}  # numeric era: Britons, Hindustanis-like ids
    if b.prof.pd1_civ_string:
        b.civs = {0: "BRITON-CIV", 1: "RANDOM-CIV"}
    b.player_count = 2
    # Terrain: grass 0 base with a 4x3 patch of terrain 7 and two-layer tiles.
    for y in range(2, 5):
        for x in range(3, 7):
            b.set_tile(x, y, 7, elevation=y - 2)
    b.set_tile(0, 0, 0, elevation=0, layer=2)
    b.set_tile(1, 0, 0, elevation=0, layer=2)
    b.set_tile(2, 0, 0, elevation=0, layer=4)
    # Objects: gaia sheep and a relic, P1 TC + villager, P2 TC + archer.
    b.add_unit(0, 594, 1.5, 1.5)
    b.add_unit(0, 285, 5.5, 8.5)
    b.add_unit(1, 109, 10.5, 10.5)  # town centre
    b.add_unit(1, 83, 11.5, 10.5)
    b.add_unit(2, 109, 1.5, 9.5)  # town centre
    b.add_unit(2, 7, 2.25, 9.75, z=1.0, rotation=0.5)
    return b


class ReaderRoundTrip(unittest.TestCase):
    """Full reader round trips against synthetic binaries, per era."""

    def check_common(self, scn: sc.Scenario, minor: int):
        self.assertEqual(scn.version_ascii, f"1.{minor:02d}")
        self.assertEqual(scn.creator, "CensusProbe")
        self.assertEqual(scn.trigger_count, 0)
        self.assertEqual(scn.player_count, 2)
        self.assertEqual(scn.anomalies, [])
        self.assertEqual(scn.terrain.width, 12)
        self.assertEqual(scn.terrain.height, 10)
        # Players: slot 0 -> player 1, slot 1 -> player 2.
        self.assertEqual(scn.players[0].tribe_name, "AlphaOne")
        self.assertEqual(scn.players[1].tribe_name, "BetaTwo")
        self.assertEqual([p.active for p in scn.players[:3]], [True, True, False])
        self.assertEqual(scn.players[0].color, 0)
        self.assertEqual(scn.players[1].color, 1)
        self.assertEqual([p.starting_age for p in scn.players[:2]], [2, 2])
        # Terrain content.
        self.assertEqual(scn.terrain.base.count(7), 12)
        self.assertEqual(scn.terrain.base.count(0), 108)
        self.assertEqual(scn.terrain.elevation.count(1), 4)
        self.assertEqual(scn.terrain.elevation.count(2), 4)
        self.assertEqual(sorted(set(scn.terrain.layer)), [-1, 2, 4])
        # Units.
        self.assertEqual(len(scn.units), 6)
        by_owner = {o: [u for u in scn.units if u.owner == o] for o in (0, 1, 2)}
        self.assertEqual([u.type_id for u in by_owner[0]], [594, 285])
        self.assertEqual([u.type_id for u in by_owner[1]], [109, 83])
        self.assertEqual([u.type_id for u in by_owner[2]], [109, 7])
        self.assertEqual(by_owner[2][1].x, 2.25)
        self.assertEqual(by_owner[2][1].z, 1.0)
        self.assertAlmostEqual(by_owner[2][1].rotation, 0.5)

    def test_round_trip_1_46(self):
        b = build_default_scenario(46)
        scn = sc.parse_scenario_bytes(b.build())
        self.check_common(scn, 46)
        self.assertEqual(scn.players[0].civilization, 1)
        self.assertEqual(scn.players[1].civilization, 21)
        self.assertIsNone(scn.players[0].lock_personality)
        self.assertIsNone(scn.player_capacity)
        self.assertEqual(scn.profile_status, "validated")

    def test_round_trip_1_53(self):
        b = build_default_scenario(53)
        scn = sc.parse_scenario_bytes(b.build())
        self.check_common(scn, 53)
        self.assertEqual(scn.player_capacity, 16)
        self.assertEqual(scn.gaia_player_index, 8)
        self.assertEqual(scn.players[0].lock_personality, 0)
        self.assertEqual(scn.players[0].civilization, 1)
        self.assertEqual(scn.profile_status, "validated")

    def test_round_trip_1_54(self):
        b = build_default_scenario(54)
        scn = sc.parse_scenario_bytes(b.build())
        self.check_common(scn, 54)
        # caption_string_id exists from 1.54 on; the reader stores it.
        self.assertEqual(scn.units[0].caption_string_id, -1)

    def test_round_trip_1_59(self):
        b = build_default_scenario(59)
        scn = sc.parse_scenario_bytes(b.build())
        self.check_common(scn, 59)
        self.assertEqual(scn.players[0].civilization, "BRITON-CIV")
        self.assertEqual(scn.units[0].capture_flag, -1)
        self.assertEqual(scn.unknown_numbers[-1], 19)

    def test_round_trip_1_35_header_shape(self):
        """The 1.35 era shares the 1.36 header/map-minus-flags layout."""
        b = build_default_scenario(35)
        data = b.build()
        scn = sc.parse_scenario_bytes(data)
        # 1.35 uses the 1.36-era header (with individual-victories field) and a
        # map section without the later collide/views/camera fields.
        self.assertEqual(scn.player_count, 2)
        self.assertEqual(scn.terrain.width, 12)
        self.assertEqual(scn.terrain.height, 10)
        self.assertEqual(scn.terrain.base.count(7), 12)
        self.assertEqual(len(scn.units), 6)
        self.assertEqual(scn.profile_status, "derived")
        self.assertEqual(scn.anomalies, [])
        # The body stream starts exactly where the header ends.
        self.assertGreater(scn.body_offset, 0)

    def test_zlib_body_accepted(self):
        b = build_default_scenario(54)
        scn = sc.parse_scenario_bytes(b.build(compress="zlib"))
        self.check_common(scn, 54)
        self.assertEqual(scn.compression, "zlib")

    def test_uncompressed_body_rejected_cleanly(self):
        b = build_default_scenario(54)
        with self.assertRaises(sc.FormatError) as ctx:
            sc.parse_scenario_bytes(b.build(compress="none"))
        # The scan finds some inflate or reports none; either way a FormatError
        # with a clear reason must result, never a silent wrong census.
        self.assertIsInstance(str(ctx.exception), str)


class CensusContent(unittest.TestCase):
    """Census statistics computed from known synthetic content."""

    def census_default(self, minor: int = 53) -> dict:
        b = build_default_scenario(minor)
        scn = sc.parse_scenario_bytes(b.build())
        return sc.census(scn)

    def test_state_metadata_distinguishes_saved_map_from_runtime(self):
        result = self.census_default()
        state = result["meta"]["state"]
        self.assertEqual(state["kind"], "saved_scenario_initial_state")
        self.assertIn("not a runtime match state", state["objects"])
        self.assertIn("runtime state", state["caveat"])

    def test_terrain_counts_and_layer_separation(self):
        result = self.census_default()
        terrain = result["terrain"]
        self.assertEqual(terrain["base_counts"], {"0": 108, "7": 12})
        self.assertEqual(terrain["elevation_counts"], {"0": 112, "1": 4, "2": 4})
        overlays = terrain["layer_overlays"]
        # Layers are graphical overlays: the base label stays 0 underneath.
        self.assertEqual(overlays["tiles_with_layer"], 3)
        self.assertEqual(overlays["by_layer"], {"2": 2, "4": 1})
        self.assertEqual(overlays["base_and_layer"], {"0|2": 2, "0|4": 1})

    def test_components(self):
        result = self.census_default()
        comps = result["terrain"]["components"]
        self.assertEqual(comps["7"]["count"], 1)
        self.assertEqual(comps["7"]["largest"], 12)
        self.assertEqual(comps["7"]["largest_bbox_x1_y1_x2_y2"], [3, 2, 6, 4])
        self.assertEqual(comps["0"]["count"], 1)
        self.assertEqual(comps["0"]["largest"], 108)

    def test_component_shapes(self):
        b = SynthBuilder(46, width=8, height=8)
        # A plus-shaped island of terrain 9 inside terrain 0.
        for x, y in ((3, 2), (2, 3), (3, 3), (4, 3), (3, 4)):
            b.set_tile(x, y, 9)
        scn = sc.parse_scenario_bytes(b.build())
        comps = sc.census(scn)["terrain"]["components"]
        self.assertEqual(comps["9"]["count"], 1)
        self.assertEqual(comps["9"]["largest"], 5)
        self.assertEqual(comps["9"]["largest_bbox_x1_y1_x2_y2"], [2, 2, 4, 4])
        # Terrain 0 surrounds it: still one component.
        self.assertEqual(comps["0"]["count"], 1)
        self.assertEqual(comps["0"]["largest"], 59)

    def test_components_checkerboard(self):
        b = SynthBuilder(46, width=8, height=8)
        for y in range(8):
            for x in range(8):
                b.set_tile(x, y, (x + y) % 2 + 1)
        scn = sc.parse_scenario_bytes(b.build())
        comps = sc.census(scn)["terrain"]["components"]
        # 4-connected neighbourhoods never connect diagonals.
        self.assertEqual(comps["1"]["count"], 32)
        self.assertEqual(comps["1"]["largest"], 1)
        self.assertEqual(comps["2"]["count"], 32)
        self.assertEqual(comps["2"]["median"], 1)

    def test_object_counts_and_units(self):
        result = self.census_default()
        objects = result["objects"]
        self.assertEqual(objects["total"], 6)
        self.assertEqual(objects["by_owner"], {"1": 2, "2": 2, "gaia": 2})
        self.assertEqual(objects["by_type"], {"7": 1, "83": 1, "109": 2, "285": 1, "594": 1})
        self.assertEqual(objects["by_owner_and_type"]["gaia"], {"285": 1, "594": 1})
        self.assertEqual(objects["by_owner_and_type"]["1"], {"83": 1, "109": 1})
        unit = objects["units"][0]
        self.assertEqual(unit["owner"], "gaia")
        self.assertEqual(unit["type"], 594)
        self.assertEqual(unit["x"], 1.5)

    def test_nearest_tc_distances(self):
        result = self.census_default()
        nearest = result["objects"]["nearest_town_centre"]
        self.assertEqual(nearest["tc_type_id"], 109)
        self.assertEqual(len(nearest["tc_positions"]), 2)
        # The gaia relic sits at (5.5, 8.5): nearest TC is P2's at (1.5, 9.5)
        # -> distance 4.031 (hypot(4, 1)), exactly as float32 inputs allow.
        relic = nearest["by_type"]["285"]
        self.assertEqual(relic["count"], 1)
        self.assertAlmostEqual(relic["min"], 4.123, places=2)
        # Villager at (11.5, 10.5) has P1's TC at (10.5, 10.5) one tile away.
        villager = nearest["by_type"]["83"]
        self.assertAlmostEqual(villager["min"], 1.0, places=3)
        # Sheep at (1.5, 1.5): distances hypot(9, 9) and hypot(0, 8).
        sheep = nearest["by_type"]["594"]
        # One sheep: its nearest-TC distance is 8.0, so min == max == median.
        self.assertAlmostEqual(sheep["min"], 8.0, places=3)
        self.assertAlmostEqual(sheep["max"], 8.0, places=3)
        self.assertEqual(sheep["histogram_buckets_of_2_tiles"], [[8, 1]])
        # Own-TC grouping by owner.
        self.assertEqual(nearest["by_owner"]["gaia"]["count"], 2)

    def test_no_town_centres_means_empty_distributions(self):
        b = SynthBuilder(46)
        b.add_unit(0, 285, 3.5, 3.5)
        scn = sc.parse_scenario_bytes(b.build())
        nearest = sc.census(scn)["objects"]["nearest_town_centre"]
        self.assertEqual(nearest["tc_positions"], [])
        self.assertEqual(nearest["by_type"], {})
        self.assertEqual(nearest["by_owner"], {})

    def test_custom_tc_id(self):
        b = build_default_scenario(46)
        scn = sc.parse_scenario_bytes(b.build())
        result = sc.census(scn, tc_type_id=83)  # treat the villager as the centre
        nearest = result["objects"]["nearest_town_centre"]
        self.assertEqual(len(nearest["tc_positions"]), 1)
        self.assertEqual(nearest["tc_positions"][0]["owner"], 1)

    def test_players_section_shape(self):
        result = self.census_default()
        players = result["players"]
        self.assertEqual(players[0]["player"], 0)  # gaia sentinel
        self.assertIn("no DataHeader slot", players[0]["note"])
        self.assertEqual(players[1]["player"], 1)
        self.assertEqual(players[1]["name"], "AlphaOne")
        self.assertEqual(players[1]["active"], True)
        self.assertEqual(players[1]["human"], True)
        self.assertEqual(players[2]["name"], "BetaTwo")
        self.assertEqual(players[16]["player"], 16)

    def test_meta_shape(self):
        result = self.census_default()
        meta = result["meta"]
        self.assertEqual(meta["format"]["version_ascii"], "1.53")
        self.assertEqual(meta["format"]["profile_status"], "validated")
        self.assertEqual(meta["player_count_header"], 2)
        self.assertEqual(meta["anomalies"], [])
        # Synthetic minimal files stop after Units; the reader reports that.
        self.assertEqual(meta["body_remaining_after_units"], 0)


class MalformedInput(unittest.TestCase):
    """Every malformed input must raise FormatError, never a bogus census."""

    def parse(self, data: bytes):
        return sc.parse_scenario_bytes(data)

    def test_not_a_scenario(self):
        with self.assertRaises(sc.FormatError) as ctx:
            self.parse(b"PK\x03\x04" + b"\0" * 64)
        self.assertIn("not an .aoe2scenario", str(ctx.exception))

    def test_truncated_header(self):
        with self.assertRaises(sc.FormatError):
            self.parse(b"1.5")

    def test_no_deflate_body(self):
        b = build_default_scenario(46)
        header = b.file_header(b"") + b"plain text, no compression at all"
        with self.assertRaises(sc.FormatError) as ctx:
            self.parse(header)
        self.assertIn("no DEFLATE body", str(ctx.exception))

    def test_corrupt_body(self):
        b = build_default_scenario(46)
        good = b.build()
        # Keep the header, replace the stream with corrupt bytes.
        header_len = len(good) - len(zlib.compress(b.body(), 9)[2:-4])
        corrupt = bytearray(good)
        for i in range(header_len, len(corrupt)):
            corrupt[i] = (i * 31) & 0xFF
        # Either no stream is found, or one decodes but fails section parsing.
        with self.assertRaises(sc.FormatError):
            self.parse(bytes(corrupt))

    def test_unsupported_version(self):
        b = build_default_scenario(46)
        data = bytearray(b.build())
        data[0:4] = b"1.99"
        with self.assertRaises(sc.FormatError) as ctx:
            self.parse(bytes(data))
        self.assertIn("unsupported scenario version", str(ctx.exception))

    def test_absurd_map_size(self):
        b = build_default_scenario(46)
        b.declared_width = 4096  # grid stays 12x10; the header lies
        with self.assertRaises(sc.FormatError) as ctx:
            self.parse(b.build())
        self.assertIn("implausible map size", str(ctx.exception))

    def test_truncated_terrain(self):
        b = build_default_scenario(46)
        body = b.body()
        size_words = struct.pack("<b", 1) + s32(b.width) + s32(b.height)
        index = body.find(size_words)
        assert index > 0, "map size words not found"
        terrain_start = index + len(size_words)
        cut = terrain_start + (7 * b.width * b.height) // 2  # mid-terrain
        packed = zlib.compress(body[:cut], 9)[2:-4]
        data = b.file_header(packed) + packed
        with self.assertRaises(sc.FormatError) as ctx:
            self.parse(data)
        self.assertEqual(ctx.exception.section, "Map")

    def test_unit_count_overflow(self):
        b = build_default_scenario(46)
        body = bytearray(b.body())
        marker = struct.pack("<I", 2) + struct.pack("<f", 1.5)  # first gaia section
        index = body.find(marker)
        assert index > 0, "gaia unit section not found in synthetic body"
        body[index : index + 4] = struct.pack("<I", 0xFFFFFFF)  # absurd count
        packed = zlib.compress(bytes(body), 9)[2:-4]
        data = b.file_header(packed) + packed
        with self.assertRaises(sc.FormatError) as ctx:
            self.parse(data)
        self.assertIn("implausible unit count", str(ctx.exception))

    def test_map_marker_mismatch(self):
        b = build_default_scenario(46)
        body = bytearray(b.body())
        # Corrupt the first map string marker (0x600a) in the assembled body.
        index = body.find(b"\x60\x0a")
        assert index > 0
        body[index : index + 2] = b"\x00\x00"
        packed = zlib.compress(bytes(body), 9)[2:-4]
        data = b.file_header(packed) + packed
        with self.assertRaises(sc.FormatError) as ctx:
            self.parse(data)
        self.assertIn("unexpected string marker", str(ctx.exception))

    def test_string_length_overrun(self):
        b = build_default_scenario(46)
        body = bytearray(b.body())
        # The creator string in the FILE header claims an impossible length.
        data = bytearray(b.build())
        creator_len_at = data.find(b"CensusProbe") - 4
        data[creator_len_at : creator_len_at + 4] = struct.pack("<I", 10**9)
        with self.assertRaises(sc.FormatError):
            self.parse(bytes(data))

    def test_header_unknown_number_count_absurd(self):
        b = build_default_scenario(46)
        data = bytearray(b.build())
        # amount of unknown numbers sits right before the numbers themselves.
        numbers_at = data.find(struct.pack("<I", 1000) + struct.pack("<I", 1)) + 8
        data[numbers_at : numbers_at + 4] = struct.pack("<I", 10**6)
        with self.assertRaises(sc.FormatError) as ctx:
            self.parse(bytes(data))
        self.assertIn("implausible unknown-number count", str(ctx.exception))


class CommandLine(unittest.TestCase):
    """The CLI contract: exit 0 on success, 2 on malformed input."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)

    def test_json_output(self):
        data = build_default_scenario(53).build()
        path = self.dir / "probe.aoe2scenario"
        path.write_bytes(data)
        out = self.dir / "census.json"
        with contextlib.redirect_stdout(io.StringIO()):
            code = sc.main([str(path), "--no-units", "--json", str(out), "--pretty"])
        self.assertEqual(code, 0)
        result = json.loads(out.read_text())
        self.assertEqual(result["tool"], "scenario_census")
        self.assertEqual(result["meta"]["source"]["sha256"],
                         __import__("hashlib").sha256(data).hexdigest())
        self.assertEqual(result["meta"]["source"]["size_bytes"], len(data))
        self.assertEqual(result["objects"]["units"], "omitted (--no-units)")

    def test_validate_only_and_errors(self):
        data = build_default_scenario(53).build()
        good = self.dir / "good.aoe2scenario"
        good.write_bytes(data)
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(sc.main([str(good), "--validate-only"]), 0)
        bad = self.dir / "bad.aoe2scenario"
        bad.write_bytes(b"nope")
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(sc.main([str(bad), "--validate-only"]), 2)


if __name__ == "__main__":
    unittest.main()
