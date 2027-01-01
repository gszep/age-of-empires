#!/usr/bin/env python3
"""Extract the Dark Age vertical-slice content from a locally owned AoE2DE install.

Every value is read from the patch-matched DAT through the declarative
``import-spec.json``; graphic IDs are resolved from semantic slots or task
fields, never transcribed by hand.
"""

from __future__ import annotations

import argparse
import hashlib
import itertools
import json
import re
import sys
from pathlib import Path
from typing import Any

from genieutils.datfile import DatFile

from depot import Graphics, depot_root

# The DAT's stockpiles. 17 is its fish storage -- what a fish holds and a
# fishing task takes in -- and it lands in the food stockpile like meat and
# berries do.
RESOURCE_NAMES = {0: "food", 1: "wood", 2: "stone", 3: "gold", 17: "food"}
# The bit of a projectile's `smart_mode` that makes it lead a moving target.
PROJECTILE_LEADS_TARGET = 1
POPULATION_TYPE = 4

# View feedback effects not linked via DAT graphics: movement, spawn, research, construction, idle indicator.
FEEDBACK_PARTICLES = {
    "move", "spawn", "upgrade",
    "building_researching_glow_2x2", "building_researching_glow_3x3", "building_researching_glow_4x4",
    "building_research_complete_2x2", "building_research_complete_3x3", "building_research_complete_4x4",
    "construction_tiny_ground", "construction_small_ground", "construction_medium_ground", "construction_large_ground",
    "idlepointer",
}


# `creatable.hero_mode` bit: the unit asks before it is deleted.
HERO_CONFIRM_DELETE = 32

# The DAT names its strings by id into `key-value-strings-utf8.txt`. A unit's
# and a technology's `language_dll_name` and `language_dll_creation` index the
# file directly; `language_dll_help` is offset by this much (105121 on the
# villager is string 26121, the tooltip), which is the convention every
# community tool uses and the file itself bears out (issue #48).
HELP_STRING_OFFSET = 79000


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


class _SourceHashes(dict[str, str]):
    """A profile's provenance, with SLD reads shared by one extraction only."""

    def __init__(self, sld_hashes: dict[Path, str] | None = None):
        super().__init__()
        self.sld_hashes = sld_hashes if sld_hashes is not None else {}

    def add_sld(self, path: Path) -> None:
        # Cache by path, not published basename: different source roots must
        # never borrow one another's digest. Only requested files enter this
        # profile's public table, even when another profile hashed them first.
        if path not in self.sld_hashes:
            self.sld_hashes[path] = sha256(path)
        self[path.name] = self.sld_hashes[path]


def rounded(value: float) -> float:
    return round(value, 6)


Strings = dict[int | str, str]


def read_strings(path: Path) -> Strings:
    """The reference's string table: `<id> "<text>"` per line, `\\n` kept as-is."""
    strings: Strings = {}
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        match = re.match(r'^(\d+|[A-Z][A-Z0-9_]+)\s+"(.*)"\s*$', line)
        if match:
            key = match.group(1)
            strings[int(key) if key.isdecimal() else key] = match.group(2)
    return strings


def text_of(strings: Strings, name_id: int, creation_id: int, help_id: int) -> dict[str, str]:
    """What the reference calls a thing, and what its tooltip says."""
    text: dict[str, str] = {}
    if name_id in strings:
        text["name"] = strings[name_id]
    if creation_id in strings:
        text["create"] = strings[creation_id]
    if help_id - HELP_STRING_OFFSET in strings:
        text["help"] = strings[help_id - HELP_STRING_OFFSET]
    return text


def palx_alpha(path: Path) -> float:
    """The global alpha a `.palx` palette draws with, as a fraction: its
    `$ALPHA` header line, 0-255."""
    for line in path.read_text().splitlines():
        if line.startswith("$ALPHA"):
            return round(int(line.split()[1]) / 255, 4)
    raise ValueError(f"{path.name}: no $ALPHA header")


def read_jasc_pal(path: Path) -> list[tuple[int, int, int]]:
    """The 256 RGB rows of a JASC-PAL palette file."""
    lines = path.read_text(errors="replace").splitlines()
    if lines[0].strip() != "JASC-PAL":
        raise ValueError(f"{path.name}: not a JASC-PAL palette")
    count = int(lines[2])
    rows = []
    for line in lines[3:3 + count]:
        red, green, blue = (int(part) for part in line.split()[:3])
        rows.append((red, green, blue))
    if len(rows) != count:
        raise ValueError(f"{path.name}: {len(rows)} rows, header says {count}")
    return rows


# The game palette carries one 8-shade block per player at the DAT's own
# `player_colours[i].player_color_base`, dark through the player's hue to a
# pale highlight - the eight shades AoE2 has always drawn player colour with.
# The blocks in `playercolor_*.pal` are a different thing (DE's editable
# hue-to-target blends) and are not what a sprite's shade indexes.
PLAYER_SHADES = 8
# The grey player's block is the identity ramp: its entries are neutral greys,
# so it is exactly the shade a sprite's own grey stands for, and inverting it
# turns that grey into a position in any other player's block.
SHADE_AXIS = "grey"


def player_colors(
    dat: DatFile, palettes_dir: Path, names: list[str], hashes: dict[str, str]
) -> dict[str, Any]:
    """Each player's shade ramp and minimap colour, both straight from the DAT.

    `names` orders the players, which the DAT confirms rather than states: its
    `player_colours[i].minimap_color` indexes the game palette, and those
    entries come out as pure blue, red, green, yellow, cyan, magenta, grey,
    orange in exactly this order.
    """
    source = palettes_dir / "original.pal"
    palette = read_jasc_pal(source)
    hashes[f"palettes/{source.name}"] = sha256(source)

    colors: dict[str, Any] = {}
    for index, name in enumerate(names):
        entry = dat.player_colours[index]
        base = entry.player_color_base
        colors[str(index + 1)] = {
            "name": name,
            "colorBase": base,
            "minimapColor": list(palette[entry.minimap_color]),
            # What the game draws a unit's contour in when a building hides it.
            "outlineColor": list(palette[entry.unit_outline_color]),
            "ramp": [list(shade) for shade in palette[base:base + PLAYER_SHADES]],
        }

    axis = colors[str(names.index(SHADE_AXIS) + 1)]["ramp"]
    previous = -1
    for red, green, blue in axis:
        if not red == green == blue:
            raise ValueError(f"the {SHADE_AXIS} player's block is not neutral: {(red, green, blue)}")
        if red <= previous:
            raise ValueError(f"the {SHADE_AXIS} player's block does not rise: {axis}")
        previous = red
    return {
        "palette": source.name,
        # What grey each shade stands for, so a sprite's own grey resolves to a
        # position in every player's ramp.
        "shadeLevels": [shade[0] for shade in axis],
        "players": colors,
    }


def find_task(unit: Any, selector: dict[str, Any]) -> Any:
    for task in unit.bird.tasks or []:
        if task.action_type != selector["actionType"]:
            continue
        if "classId" in selector and task.class_id != selector["classId"]:
            continue
        if "unitId" in selector and task.unit_id != selector["unitId"]:
            continue
        return task
    raise ValueError(f"unit {unit.id}: no task matches {selector}")


# The resource a corpse stores is its remaining lifetime, not a stockpile.
CORPSE_LIFETIME_RESOURCE = 12
# Constants.xs: cTaskTypeRepair.
TASK_REPAIR = 106
#: `cTaskTypeGatherRebuild`: a gather task, one per class of node.
TASK_GATHER = 5


def corpse_seconds(corpse: Any) -> float | None:
    """How long the DAT says this corpse or rubble lies there, in seconds."""
    rate = getattr(corpse, "resource_decay", 0) or 0
    if rate <= 0:
        return None
    for storage in corpse.resource_storages:
        if storage.type == CORPSE_LIFETIME_RESOURCE and storage.amount > 0:
            return rounded(storage.amount / rate)
    return None


def base_graphic(dat: Any, unit: Any, graphic_id: int) -> int:
    """A composed standing graphic's base: a wall's is the animated flag drawn
    over the base named in its first delta, which carries the connection
    shapes; a dock's is a file-less composite whose deltas are a reflection
    (file-less too, from the Feudal Age on), the building's own sheet and
    the birds over it. The base is the first delta that has a file. Each
    age's variant is composed the same way."""
    deltas = dat.graphics[graphic_id].deltas or []
    for delta in deltas:
        if delta.graphic_id < 0:
            continue
        graphic = dat.graphics[delta.graphic_id]
        if graphic is not None and graphic.file_name and graphic.file_name != "None":
            return delta.graphic_id
    raise ValueError(f"unit {unit.id}: standing graphic has no base delta")


def resolve_graphic_id(unit: Any, animation: dict[str, Any], civ_units: Any, dat: Any = None) -> int:
    if "slot" in animation:
        slot = animation["slot"]
        if slot == "standing":
            return unit.standing_graphic[0]
        if slot == "gate-open":
            return civ_units[unit.building.transform_unit].standing_graphic[0]
        if slot == "base":
            return base_graphic(dat, unit, unit.standing_graphic[0])
        if slot == "dead":
            # What is left behind: the DAT models a corpse, a stump, or a pile
            # of rubble as its own unit, and its standing graphic is that art.
            if unit.dead_unit_id is None or unit.dead_unit_id < 0:
                raise ValueError(f"unit {unit.id} leaves nothing behind")
            # ...but only for something that can die. A forage bush has zero
            # hit points and no dying graphic, so the engine never reaches the
            # `dead_unit_id` it nominally shares with the oak (both name STUMP,
            # 415) -- an exhausted bush is removed, it does not leave a tree
            # stump. Asking for the slot anyway is a spec error, not a silent
            # fallback (issue #12).
            if (unit.dying_graphic is None or unit.dying_graphic < 0) and unit.hit_points <= 0:
                raise ValueError(
                    f"unit {unit.id} has no hit points or dying graphic, so it never reaches "
                    f"its dead unit {unit.dead_unit_id}"
                )
            return civ_units[unit.dead_unit_id].standing_graphic[0]
        if slot == "walking":
            return unit.dead_fish.walking_graphic
        if slot == "attack":
            return unit.type_50.attack_graphic
        if slot == "attack-2":
            return unit.type_50.attack_graphic_2
        if slot == "special":
            return unit.creatable.special_graphic
        if slot == "dying":
            return unit.dying_graphic
        if slot == "construction":
            return unit.building.construction_graphic_id
        raise ValueError(f"unknown slot {slot}")
    if "delta" in animation:
        # A named piece of a composed standing graphic: a fish is its leap
        # (the standing graphic, empty but for the frames it is in the air)
        # over a "(Underwater)" delta that is the school beneath the surface.
        wanted = animation["delta"]
        for delta in dat.graphics[unit.standing_graphic[0]].deltas or []:
            if delta.graphic_id < 0:
                continue
            graphic = dat.graphics[delta.graphic_id]
            if graphic is not None and wanted in (graphic.name or ""):
                return delta.graphic_id
        raise ValueError(f"unit {unit.id}: standing graphic has no {wanted!r} delta")
    task = find_task(unit, animation["task"])
    return getattr(task, f"{animation['graphic']}_graphic_id")


def graphic_sound_events(graphic: Any) -> list[dict[str, int]]:
    """DAT animation-wide and per-direction frame events, retaining raw frames."""
    events = []
    if graphic.wwise_sound_id:
        events.append({"frame": 0, "event": graphic.wwise_sound_id & 0xFFFFFFFF})
    if graphic.angle_sounds_used:
        for direction, row in enumerate(graphic.angle_sounds):
            for suffix in ("", "_2", "_3"):
                frame = getattr(row, f"frame_num{suffix}")
                event = getattr(row, f"wwise_sound_id{suffix}")
                if frame >= 0 and event:
                    events.append({"frame": frame, "direction": direction, "event": event & 0xFFFFFFFF})
    return events


def animation_entry(
    dat: DatFile, graphics_dir: Path | Graphics, graphic_id: int, hashes: dict[str, str]
) -> dict[str, Any]:
    """One graphic's art: the DAT's counts and timing, and the file to decode.

    `source` is the file actually decoded and `scale` its pixels per screen
    unit: the DAT's `_x1` at 1, or the Enhanced Graphics Pack's `_x2` twin at
    2 when that depot is present (`depot.Graphics.source`).
    """
    graphic = dat.graphics[graphic_id]
    if graphic is None or not graphic.file_name or graphic.file_name == "None":
        raise ValueError(f"graphic {graphic_id} has no source file")
    sld, scale = Graphics.of(graphics_dir).source(graphic.file_name)
    if not sld.is_file():
        raise FileNotFoundError(sld)
    # Each independent extraction reads sources afresh; its profiles share SLD
    # reads but still retain separate provenance and DAT animation metadata.
    if isinstance(hashes, _SourceHashes):
        hashes.add_sld(sld)
    else:
        hashes[sld.name] = sha256(sld)
    return {
        "graphicId": graphic_id,
        "source": sld.name,
        "scale": scale,
        "frames": graphic.frame_count,
        "directions": graphic.angle_count,
        "frameSeconds": rounded(graphic.frame_duration),
        "mirroringMode": graphic.mirroring_mode,
        "soundEvents": graphic_sound_events(graphic),
    }


def town_center_shadow(dat: DatFile, graphics_dir: Path | Graphics,
                       animation: dict[str, Any], hashes: dict[str, str],
                       *, body_layer: dict[str, Any] | None = None) -> None:
    """Keep the TC's extant back SLD, but take its cast mask from the DAT delta.

    This is deliberately not naval.graphic_layers: these negative-SLP parents
    still have body art. Only a single static, zero-offset leaf is reviewed.
    Mixed leaves require an explicit body-layer consumer; never mask them away.
    """
    parent = dat.graphics[animation["graphicId"]]
    shadows = [delta for delta in parent.deltas if delta.graphic_id >= 0
               and dat.graphics[delta.graphic_id].layer == 5]
    if not shadows:
        return
    if len(shadows) != 1:
        raise ValueError(f"TC graphic {animation['graphicId']}: multiple cast-shadow deltas")
    delta = shadows[0]
    graphic = dat.graphics[delta.graphic_id]
    if (delta.offset_x or delta.offset_y or graphic.frame_count != 1 or graphic.angle_count != 1
            or animation["frames"] != 1 or animation["directions"] != 1
            or any(child.graphic_id >= 0 for child in graphic.deltas)):
        raise ValueError(f"TC shadow {delta.graphic_id}: unreviewed offset/animation/composition")
    shadow = animation_entry(dat, graphics_dir, delta.graphic_id, hashes)
    # Andean (and any matching TC composition) has main art in the layer5
    # delta as well. A caller that cannot retain that layer must still fail.
    from sld_layers import decode_colors
    source = Graphics.of(graphics_dir).path(shadow["source"])
    if any(frame is not None and not frame.empty for frame in decode_colors(source.read_bytes())):
        if body_layer is None:
            raise ValueError(f"TC shadow {delta.graphic_id}: delta also contains body art; needs a body-layer consumer")
        if parent.layer <= graphic.layer:
            raise ValueError(f"TC shadow {delta.graphic_id}: unreviewed body layer order")
        body_layer.update(shadow)
    animation["shadow"] = shadow


def dead_standing_graphic(civ_units: Any, unit: Any) -> int:
    """The art of what a unit leaves behind, or -1 when it leaves nothing."""
    if unit.dying_graphic is None or unit.dying_graphic < 0:
        return -1
    if unit.dead_unit_id is None or unit.dead_unit_id < 0:
        return -1
    dead = civ_units[unit.dead_unit_id]
    return dead.standing_graphic[0] if dead is not None else -1


def empty_annex_graphic(dat: DatFile, graphic_id: int) -> bool:
    """The empty TC annex changed from -1 to the DAT's explicit BLANK.

    Do not treat other file-less graphics as empty: they may be compositions,
    particles or sound cues. Nonempty/unreviewed entries still reach the strict
    animation importer.
    """
    if graphic_id < 0:
        return True
    graphic = dat.graphics[graphic_id]
    return (graphic is not None and graphic.name == 'BLANK'
            and graphic.file_name == 'None' and graphic.slp == -1
            and not graphic.deltas and not graphic.particle_effect_name
            and graphic.sound_id == -1 and not graphic.wwise_sound_id
            and not graphic.angle_sounds_used and not graphic.angle_sounds)


def damage_stages(dat: DatFile, unit: Any) -> list[dict[str, Any]]:
    """The fires a building shows past each fraction of hit points lost.

    `damage_graphics` names, per `damage_percent`, a composite graphic with
    no file of its own whose deltas are the flame graphics -- FLM1A_NN and
    kin, HD-era sprites that DE draws instead as the particle effect each
    names (`particle_effect_name`, `fire_small_left` and so on) -- at an
    offset from the building's hotspot in sprite pixels, y down. Thresholds
    come out ascending, and the delta order is the file's.
    """
    stages: list[dict[str, Any]] = []
    for entry in unit.damage_graphics or []:
        if entry.graphic_id is None or entry.graphic_id < 0:
            continue
        composite = dat.graphics[entry.graphic_id]
        if composite is None:
            continue
        flames = []
        for delta in composite.deltas or []:
            if delta.graphic_id < 0:
                continue
            flame = dat.graphics[delta.graphic_id]
            if flame is None or not flame.particle_effect_name:
                continue
            flames.append({
                "effect": flame.particle_effect_name,
                "offset": [int(delta.offset_x), int(delta.offset_y)],
            })
        if flames:
            stages.append({"percent": int(entry.damage_percent), "flames": flames})
    stages.sort(key=lambda stage: stage["percent"])
    return stages


def ambient_particles(dat: DatFile, unit: Any) -> list[dict[str, Any]]:
    """The particle emitters a completed building plays on its standing art.

    The DAT hangs a building's ambient effects as deltas of its standing
    graphic, each a flipbook graphic DE draws as the particle it names
    (`particle_effect_name`) at an offset from the hotspot in sprite pixels,
    y down -- the blacksmith's chimney is delta 5314 'Effect Blacksmith',
    particle `smoke_chimney`; the dock's gulls are `dock_seagulls` at
    (0, -120) on every age's art. These sit exactly where a damaged
    building's flames do (issue #73), but on the pristine building, so they
    are recorded beside `damageStages`, keyed by the idle art they belong to.
    A construction foundation's dust delta is a different list
    (`feedback_effect_links`); the fires of a hurt building are
    `damage_stages`, not this (#441).
    """
    emitters: list[dict[str, Any]] = []
    standing = unit.standing_graphic[0] if unit.standing_graphic else None
    if standing is None or standing < 0:
        return emitters
    parent = dat.graphics[standing]
    if parent is None:
        return emitters
    for delta in parent.deltas or []:
        if delta.graphic_id < 0:
            continue
        emitter = dat.graphics[delta.graphic_id]
        if emitter is None or not emitter.particle_effect_name:
            continue
        emitters.append({
            "effect": emitter.particle_effect_name,
            "offset": [int(delta.offset_x), int(delta.offset_y)],
        })
    return emitters


def feedback_effect_links(dat: DatFile, unit: Any) -> dict[str, str]:
    """DAT links shared by full extraction and the isolated feedback probe."""
    result: dict[str, str] = {}
    def link(key: str, graphic_id: int) -> None:
        graphic = dat.graphics[graphic_id] if graphic_id >= 0 else None
        if graphic and graphic.particle_effect_name:
            result[key] = graphic.particle_effect_name
    if unit.creatable:
        link('spawnEffect', unit.creatable.spawning_graphic)
    if unit.building:
        link('researchingEffect', unit.building.researching_graphic)
        link('researchCompleteEffect', unit.building.research_completed_graphic)
        # Construction graphics are foundations; dust is a particle delta.
        foundation = unit.building.construction_graphic_id
        if foundation >= 0 and dat.graphics[foundation]:
            dust = sorted({dat.graphics[d.graphic_id].particle_effect_name
                           for d in dat.graphics[foundation].deltas
                           if d.graphic_id >= 0 and dat.graphics[d.graphic_id]
                           and dat.graphics[d.graphic_id].particle_effect_name})
            if len(dust) > 1:
                raise ValueError(f'foundation graphic {foundation} names several particle effects: {dust}')
            if dust:
                result['constructionEffect'] = dust[0]
    return result


def particle_effects(
    particles_dir: Path, names: set[str], hashes: dict[str, str],
    composed_dir: Path = Path('.local/aoe2de/particle-atlases'),
) -> dict[str, Any]:
    """The reference's particle definitions, for the effects the content names.

    A particle effect is a flipbook defined by `particles/<name>.json`:
    - AtlasFile (DDS or PNG): frames from a TexturePacker atlas
    - AtlasImagesRaw: numbered frame files from a pattern directory
    At `Scale`, looping over `Duration1`..`Duration2` seconds and fading in
    and out over `StartDuration`/`StopDuration`. The frames' rectangles are
    read here from the atlas's own table; the converter cuts them out.
    Extra timing/visibility fields are carried into the manifest.
    """
    effects: dict[str, Any] = {}
    tables: dict[str, dict[str, Any]] = {}

    for name in sorted(names):
        path = particles_dir / f"{name}.json"
        definition = json.loads(path.read_text())
        hashes[f"particles/{name}.json"] = sha256(path)

        # Dispatch by atlas format
        if "AtlasImagesRaw" in definition:
            frames, image_paths = _load_atlas_raw(definition, particles_dir, hashes, composed_dir)
        elif "AtlasFile" in definition:
            frames, image_paths = _load_atlas_file(definition, particles_dir, tables, hashes)
        else:
            raise ValueError(f"particle {name}: no AtlasFile or AtlasImagesRaw defined")

        # Build the effect entry with all fields
        effect: dict[str, Any] = {
            "atlas": str(image_paths[0]),
            "scale": rounded(definition.get("Scale", (definition.get("ScaleStart1", 1.0) + definition.get("ScaleStart2", 1.0)) / 2)),
            "flipHorizontal": bool(definition.get("FlipH", False)),
            "loop": definition.get("Type") == "Loop",
            "cycleSeconds": [rounded(definition.get("Duration1", definition.get("Duration", 1.0))),
                             rounded(definition.get("Duration2", definition.get("Duration", 1.0)))],
            "fadeInSeconds": rounded(definition.get("StartDuration", 0.0)),
            "fadeOutSeconds": rounded(definition.get("StopDuration", 0.0)),
            "frames": frames,
        }

        # Optional timing/visibility fields with camelCase keys
        if "StartMode" in definition:
            effect["startMode"] = definition["StartMode"]
        if "StartDuration" in definition:
            effect["startDuration"] = rounded(definition["StartDuration"])
        if "StopMode" in definition:
            effect["stopMode"] = definition["StopMode"]
        if "StopDuration" in definition:
            effect["stopDuration"] = rounded(definition["StopDuration"])
        if "AlphaStart" in definition:
            effect["alphaStart"] = rounded(definition["AlphaStart"])
        if "AlphaEnd" in definition:
            effect["alphaEnd"] = rounded(definition["AlphaEnd"])
        if "Alpha" in definition:
            effect["alpha"] = rounded(definition["Alpha"])
        if "Layer" in definition:
            effect["layer"] = definition["Layer"]
        if "DisplayInFog" in definition:
            effect["displayInFog"] = bool(definition["DisplayInFog"])
        if "DisplayInHidden" in definition:
            effect["displayInHidden"] = bool(definition["DisplayInHidden"])
        if "DimInFog" in definition:
            effect["dimInFog"] = bool(definition["DimInFog"])
        if "StartDelay" in definition or "StartDelay2" in definition:
            effect["startDelay"] = [
                rounded(definition.get("StartDelay", 0.0)),
                rounded(definition.get("StartDelay2", definition.get("StartDelay", 0.0)))
            ]
        if "Timer" in definition:
            effect["timer"] = definition["Timer"]
        if "SortBias" in definition:
            effect["sortBias"] = int(definition["SortBias"])
        if "DisplayLevel" in definition:
            effect["displayLevel"] = definition["DisplayLevel"]

        effects[name] = effect

    return effects


def _load_atlas_file(
    definition: dict[str, Any], particles_dir: Path, tables: dict[str, dict[str, Any]], hashes: dict[str, str]
) -> tuple[list[dict[str, Any]], list[Path]]:
    """Load frames from AtlasFile (DDS or PNG)."""
    atlas = Path(definition["AtlasFile"].replace("\\", "/"))
    table_path = particles_dir / atlas.with_suffix(".json")
    image_path = particles_dir / atlas.with_suffix(".png")

    if not image_path.is_file():
        image_path = particles_dir / atlas  # some shipped flipbooks are DDS-only

    if atlas.as_posix() not in tables:
        tables[atlas.as_posix()] = json.loads(table_path.read_text())
        hashes[f"particles/{atlas.with_suffix('.json').as_posix()}"] = sha256(table_path)
        hashes[f"particles/{image_path.relative_to(particles_dir).as_posix()}"] = sha256(image_path)

    table = tables[atlas.as_posix()]
    first, count = int(definition["ImageFirst"]), int(definition["ImageCount"])
    frames_table = table["frames"][first:first + count]

    if len(frames_table) != count:
        raise ValueError(f"AtlasFile {atlas.name}: {count} frames from {first} outrun the atlas table")

    frames = [
        {
            "x": f["frame"]["x"], "y": f["frame"]["y"], "w": f["frame"]["w"], "h": f["frame"]["h"],
            "rotated": bool(f["rotated"]),
            "sourceX": f["spriteSourceSize"]["x"], "sourceY": f["spriteSourceSize"]["y"],
            "sourceW": f["sourceSize"]["w"], "sourceH": f["sourceSize"]["h"],
            "pivotX": f["pivot"]["x"], "pivotY": f["pivot"]["y"],
        }
        for f in frames_table
    ]

    return frames, [image_path]


def _load_atlas_raw(
    definition: dict[str, Any], particles_dir: Path, hashes: dict[str, str], composed_dir: Path
) -> tuple[list[dict[str, Any]], list[Path]]:
    """Compose numbered frame files into a single PNG atlas (near-square grid layout)."""
    from PIL import Image
    import math

    raw = definition["AtlasImagesRaw"]
    fmt = raw["Format"].replace("\\", "/")
    first = int(raw["First"])
    last = int(raw["Last"])
    count = last - first + 1
    if count <= 0:
        raise ValueError('AtlasImagesRaw: empty frame range')

    # Load each frame file and measure dimensions
    frame_images = []
    frame_sizes = []

    for i in range(first, last + 1):
        frame_path = particles_dir / fmt.replace("%04d", f"{i:04d}")
        if not frame_path.exists():
            raise ValueError(f"AtlasImagesRaw: frame file missing: {frame_path}")

        hashes[f"particles/{frame_path.relative_to(particles_dir).as_posix()}"] = sha256(frame_path)
        with Image.open(frame_path) as source:
            img = source.convert('RGBA')
        frame_images.append(img)
        frame_sizes.append(img.size)

    # Layout frames in a near-square grid: columns = ceil(sqrt(n)), row-major order
    cols = math.ceil(math.sqrt(count))
    rows = math.ceil(count / cols)

    # Measure grid dimensions (assume uniform or find max per column/row)
    max_width = max(w for w, h in frame_sizes) if frame_sizes else 1
    max_height = max(h for w, h in frame_sizes) if frame_sizes else 1

    atlas_width = cols * max_width
    atlas_height = rows * max_height

    # Assert atlas fits within GPU texture limit (8192 px)
    if atlas_width > 8192 or atlas_height > 8192:
        raise ValueError(
            f"AtlasImagesRaw: composed atlas {atlas_width}×{atlas_height} exceeds 8192 px limit"
        )

    # Compose into a single grid PNG
    # Owned depots are read-only. Generated sheets belong to private scratch.
    composed_dir.mkdir(parents=True, exist_ok=True)

    # Name: extract from format (e.g., "textures/test_move/p_all_move_%04d.png" -> "p_all_move.png")
    composed_name = Path(fmt).stem.replace("_%04d", "") + ".png"
    composed_path = composed_dir / composed_name

    # Create grid atlas and paste frames row-major
    atlas = Image.new("RGBA", (atlas_width, atlas_height), (0, 0, 0, 0))
    frames = []

    for idx, img in enumerate(frame_images):
        row = idx // cols
        col = idx % cols
        x = col * max_width
        y = row * max_height

        # Paste frame (top-left aligned in its cell)
        # Copy RGBA verbatim: using alpha as a paste mask squares coverage.
        atlas.paste(img, (x, y))

        width, height = img.size
        frames.append({
            "x": x, "y": y, "w": width, "h": height,
            "rotated": False,
            "sourceX": 0, "sourceY": 0,
            "sourceW": width, "sourceH": height,
            "pivotX": 0.5, "pivotY": 0.5,
        })
        img.close()

    atlas.save(composed_path)

    return frames, [composed_path]


def costs_of(creatable: Any) -> tuple[dict[str, int], int]:
    paid: dict[str, int] = {}
    population = 0
    for cost in creatable.resource_costs:
        if cost.type == POPULATION_TYPE:
            population = int(cost.amount)
        elif cost.flag and cost.type in RESOURCE_NAMES:
            paid[RESOURCE_NAMES[cost.type]] = int(cost.amount)
    return paid, population


def selection_of(unit: Any) -> dict[str, Any]:
    """What a selection draws on the ground for this unit.

    Obstruction type 5 is the round unit outline; everything else marks its
    outline box (buildings and resources, whose box can exceed the collision
    box — a barracks collides at 1.5 half-tiles but outlines at 1.6).
    """
    return {
        "shape": "round" if unit.obstruction_type == 5 else "square",
        "outline": [rounded(unit.outline_size_x), rounded(unit.outline_size_y)],
    }


def extract_entity(
    dat: DatFile,
    civ_units: Any,
    spec: dict[str, Any],
    graphics_dir: Path | Graphics,
    hashes: dict[str, str],
    strings: Strings | None = None,
) -> dict[str, Any]:
    unit = civ_units[spec["unitId"]]
    if unit is None:
        raise ValueError(f"unit {spec['unitId']} missing for {spec['key']}")
    category = spec["category"]
    if "attack" in spec["animations"] and unit.type_50 and unit.type_50.attack_graphic_2 >= 0:
        spec = {**spec, "animations": {**spec["animations"], "attack-2": {"slot": "attack-2"}}}

    entity: dict[str, Any] = {
        "id": unit.id,
        **({"availabilityId": spec["availabilityId"]} if "availabilityId" in spec else {}),
        **({"treeUnitId": spec["treeUnitId"]} if "treeUnitId" in spec else {}),
        "internalName": unit.name,
        "hotkeyTextId": unit.language_dll_hotkey_text - 139000,
        "category": category,
        "hitPoints": unit.hit_points,
        "lineOfSight": rounded(unit.line_of_sight),
        # The row of `terrain_restrictions` it obeys: which terrains it may
        # stand on. Land units are row 7, buildings row 4, walls row 10 --
        # and the table, not a rule, is what keeps a villager out of a pond.
        "terrainRestriction": unit.terrain_restriction,
        "hillMode": unit.hill_mode,
        "minimapMode": unit.minimap_mode,
        "placementSideTerrain": [terrain for terrain in unit.placement_side_terrain if terrain >= 0],
        "collision": [rounded(unit.collision_size_x), rounded(unit.collision_size_y)],
        # Whether anything has to walk round it. A farm has a collision box
        # like any building but no height to it and no obstruction class, and
        # nothing walks round a farm in the reference. The town center reads
        # the same way and must not: its four annexes carry its obstruction,
        # which is why having none is part of the test (issue #40).
        "passable": (
            unit.collision_size_z == 0
            and unit.obstruction_class == 0
            and not [a for a in (unit.building.annexes or []) if a.unit_id and a.unit_id > 0]
        ) if unit.building is not None else False,
        "clearance": [rounded(value) for value in unit.clearance_size],
        # What a selection draws on the ground: obstruction type 5 is the round
        # unit outline, everything else marks its outline box (buildings and
        # resources, whose box can exceed the collision box — a barracks
        # collides at 1.5 half-tiles but outlines at 1.6).
        "selection": selection_of(unit),
        # The DAT's unit class. Technology effects are mostly addressed to a
        # class rather than a unit -- Loom is "+15 hit points to class 4", the
        # civilians -- so this is what lets those be resolved to our entities
        # instead of being listed by hand.
        "class": unit.class_,
        # Whether the thing keeps being drawn once its tile goes dark. Gaia's
        # resources and its huntables/herdables are 1; every player unit and
        # building is 0. This is the field that decides a unit does not linger
        # in the fog -- buildings are remembered by the engine's separate
        # last-seen memory, which no DAT field states.
        "fogVisibility": int(unit.fog_visibility),
        # What a siege shot may hurt. A target is caught in a blast when its
        # defense level is at least the shooter's `blast_attack_level`: every
        # unit is 3, every building 2, a tree 1, a bush or a mine 0 -- so a
        # mangonel (2) reaches soldiers and buildings, an onager (1) fells
        # trees as well, and nothing harvests a bush by shooting it (issue #46).
        "blastDefenseLevel": int(unit.blast_defense_level),
    }
    # What the reference calls it, verbatim from its own string table -- the
    # DAT's `language_dll_name` is "Man-at-Arms", not the slug's "Man At
    # Arms" -- with the create-button text and the tooltip beside it.
    # A skin is another DAT unit with the same rules and its own art and voice
    # -- the female villager (293) beside the male (83), and a counterpart for
    # every task unit. It is drawn instead of the unit it skins, at the odds
    # `objreplacement.json` states, and is nothing on the simulation's side.
    if "kind" in spec:
        entity["kind"] = spec["kind"]
    if "skinOf" in spec:
        entity["skinOf"] = spec["skinOf"]
        entity["skin"] = spec["skin"]
    # Flight art gets none: a projectile's string ids are leftovers (the
    # trebuchet's rock points at the Kipchak's tooltip), and a wrong name is
    # worse than no name.
    if strings and category != "projectile":
        text = text_of(strings, unit.language_dll_name, unit.language_dll_creation, unit.language_dll_help)
        if text:
            entity["text"] = text
    # What is left behind is its own unit in the DAT with its own obstruction:
    # a carcass stops being a body in the way and marks a flat box on the
    # ground instead of the live animal's ring.
    if "dead" in {a.get("slot") for a in spec["animations"].values()}:
        corpse = civ_units[unit.dead_unit_id] if unit.dead_unit_id and unit.dead_unit_id >= 0 else None
        if corpse is not None:
            entity["selection"]["dead"] = selection_of(corpse)
            # ...and its own lifetime. Only dead units carry a type-12 resource
            # storage, and it drains at the corpse's own `resource_decay`: 300
            # at 1.0 a second for every unit corpse in the file, 60 for every
            # building's rubble. Live units carry types 4, 11 and 19 instead,
            # which is what says this one is a clock rather than a stockpile.
            seconds = corpse_seconds(corpse)
            if seconds is not None:
                entity["corpseSeconds"] = seconds
    if unit.icon_id >= 0:
        entity["iconId"] = unit.icon_id
    if unit.speed and unit.speed > 0:
        entity["speedTilesPerSecond"] = rounded(unit.speed)

    if unit.creatable is not None:
        # UGC attribute109 (XS cRegenerationRate) occupies this legacy field.
        # Berserk/Elite Berserk both carry40 HP/minute, not hero-mode bit4.
        if category == "unit" and unit.creatable.rear_attack_modifier > 0:
            entity["regenerationPerMinute"] = rounded(unit.creatable.rear_attack_modifier)
        # `hero_mode` is a flag field: 1 full heal, 2 cannot be converted, 4
        # regenerates, 8 defensive stance, 16 protected formation, 32 asks
        # before Delete, 64 hero glow. Across this roster it reads 0, 32 or
        # 34: the town center, watch tower, monastery, castle and wonder ask,
        # and the rest go on the keypress -- which is the reference's own
        # division, not "buildings ask" (issue #47).
        if unit.creatable.hero_mode & HERO_CONFIRM_DELETE:
            entity["confirmDelete"] = True
        if unit.creatable.hero_mode & 2:
            entity["conversionImmune"] = True
        # Stacked buildings expose a construction head, not the finished
        # building's train row. TC 109 -> head 621 -> stack 109: the latter
        # owns the paid stone, 150-second construction and villager button.
        construction = unit
        if spec.get("constructionId"):
            construction = civ_units[spec["constructionId"]]
        elif category == "building" and unit.building.head_unit > 0:
            head = civ_units[unit.building.head_unit]
            if head.building and head.building.stack_unit_id == unit.id:
                construction = head
        cost, population = costs_of(construction.creatable)
        if not population and category == "unit":
            population = next((int(-s.amount) for s in unit.resource_storages if s.type == 4 and s.amount < 0), 0)
        if cost:
            entity["cost"] = cost
        if population:
            entity["populationCost"] = population
        train = construction.creatable.train_locations[0]
        if category == "unit" and len(construction.creatable.train_locations) > 1:
            # Keep disabled slots: Anarchy activates the second entry rather
            # than replacing the castle entry (XS attributes158 then42).
            entity["trainLocations"] = [{"buildingId": row.unit_id, "seconds": row.train_time,
                "button": row.button_id, "hotkeyTextId": row.hot_key_id}
                for row in construction.creatable.train_locations]
        if category == "building":
            entity["build"] = {"builderId": train.unit_id, "seconds": train.train_time}
            if spec.get("gate"):
                entity["gate"] = True
                entity["collision"] = [rounded(construction.collision_size_x), rounded(construction.collision_size_y)]
            if construction is not unit:
                entity["build"]["sourceId"] = construction.id
            if unit.id == 109 and construction is not unit:
                # The finished TC exists in Dark Age; its construction head
                # is enabled by tech 187 (Castle Age). Replacement before
                # that gate is a count-dependent engine rule (ledger #177).
                entity["build"]["additionalAge"] = available_age(dat, construction.id)
            # Where it sits in the villager's build menu. The DAT states the
            # slot and not the page, but it states the page's *shape*: two
            # buildings may share a button id only if they are on different
            # pages, and every collision is one economic building against one
            # military one -- house against barracks, mill against archery
            # range, farm against outpost, blacksmith against palisade wall.
            # That is the reference for the layout (issue #25).
            if train.button_id > 0:
                entity["build"]["button"] = train.button_id
        elif train.unit_id >= 0:
            entity["train"] = {"buildingId": train.unit_id, "seconds": train.train_time}
            # Its cell in the building's command grid, 1-15 across then down.
            # A line shares one: the militia and everything it upgrades into
            # sit at the barracks' slot 1, which is why a button never moves
            # when a technology lands.
            if train.button_id > 0:
                entity["train"]["button"] = train.button_id

    combat = unit.type_50
    # Armour is imported even for something that never attacks. Damage is
    # scored class by class and a class the target has no entry for scores
    # nothing, so a building with no armours at all took exactly the minimum
    # damage from everything -- one point a hit, whatever hit it, and no
    # blacksmith upgrade could change it (issue #26). Every building in the
    # DAT has armours; only the four that shoot were being asked for them.
    if combat is not None and (any(attack.amount for attack in combat.attacks)
                               or combat.armours):
        entity["combat"] = {
            "abilityFlags": int(combat.break_off_combat),
            "reloadSeconds": rounded(combat.reload_time),
            "frameDelay": combat.frame_delay,
            "minimumRange": rounded(combat.min_range),
            "maximumRange": rounded(combat.max_range),
            "attacks": [{"class": a.class_, "amount": a.amount} for a in combat.attacks],
            "armors": [{"class": a.class_, "amount": a.amount} for a in combat.armours],
            # The chance a shot is aimed true. The DAT varies it widely -- an
            # archer 80, a cavalry archer 50, a longbowman 70, a tower 100 --
            # and Thumb Ring is an effect that sets it to 100 for the archer
            # classes, so it is a real attribute rather than a constant.
            "accuracyPercent": combat.accuracy_percent,
        }
        # ...and how far a shot that fails that roll lands from where it was
        # aimed, in tiles. Archers are 0.33, the trebuchet 0.2, everything
        # that cannot miss 0 (issue #45).
        if combat.accuracy_dispersion and combat.accuracy_dispersion > 0:
            entity["combat"]["accuracyDispersion"] = rounded(combat.accuracy_dispersion)
        # Ranged shooters name the projectile they launch; the arrow's own
        # entry carries its travel speed and art.
        if combat.projectile_unit_id is not None and combat.projectile_unit_id >= 0:
            entity["combat"]["projectileUnitId"] = combat.projectile_unit_id
            # The projectile unit's own `speed` is how fast the shot flies
            # (arrows 7, the mangonel's and trebuchet's stones 3.5, the town
            # center's volley 8). It was left to the hand-written fallback
            # until the review found the onager flying at 5 (issue #105).
            projectile = civ_units[combat.projectile_unit_id]
            if projectile is not None and projectile.speed:
                entity["combat"]["projectileSpeed"] = rounded(projectile.speed)
        # Where the shot leaves the shooter. The z component is what puts a
        # tower's arrows at its top, so a close shot points down rather than up.
        if combat.graphic_displacement:
            entity["combat"]["launchOffset"] = [rounded(v) for v in combat.graphic_displacement]
        # A mangonel's stone hurts what it lands beside, not only what it hit.
        entity["combat"]["blastRadius"] = rounded(combat.blast_width)
        entity["combat"]["blastAttackLevel"] = int(combat.blast_attack_level)
        entity["combat"]["blastDamage"] = rounded(combat.blast_damage)

    # Garrison (issue #75). A building says how many it holds
    # (`garrison_capacity`), who may enter (`building.garrison_type`, a flag
    # field over the editor's categories: 1 villagers, 2 infantry and foot
    # archers, 4 cavalry, 8 monks, 16 livestock, 32 siege -- 11 for a town
    # center and a tower, 15 for a castle, 0 for a production building) and
    # how fast those inside mend (`garrison_heal_rate`). What it shoots when
    # they are in is `creatable.total_projectiles` to `max_total_projectiles`
    # -- the town center's own projectile is -1, so it fires only the
    # garrison's arrows, which are `secondary_projectile_unit` (54) and deal
    # that unit's own damage.
    if category == "building" and unit.garrison_capacity > 0 and unit.building is not None:
        entity["garrison"] = {
            "capacity": int(unit.garrison_capacity),
            "types": int(unit.building.garrison_type),
            "healRate": rounded(unit.building.garrison_heal_rate),
        }
        if unit.creatable is not None and unit.creatable.max_total_projectiles > 0:
            volley = {
                "base": rounded(unit.creatable.total_projectiles),
                "max": int(unit.creatable.max_total_projectiles),
            }
            secondary = unit.creatable.secondary_projectile_unit
            if secondary is not None and secondary >= 0 and civ_units[secondary] is not None:
                arrow = civ_units[secondary]
                volley["arrowUnitId"] = int(secondary)
                volley["arrowSpeed"] = rounded(arrow.speed)
                volley["arrowAttacks"] = [
                    {"class": a.class_, "amount": a.amount} for a in arrow.type_50.attacks
                ] if arrow.type_50 is not None else []
            entity["garrison"]["volley"] = volley
    # What a unit adds to the volley of the building it sits in: the
    # archers' 1.0 is the reference's arrow apiece. The villagers' -2.5 (and
    # the fishing ships' -1.0, two heroes' -7.5 and -4.5) is an encoding the
    # owned files do not explain; it is carried as the number it is.
    if category in ("unit", "unit-variant") and unit.type_50 is not None:
        entity["garrisonFirepower"] = rounded(unit.type_50.garrison_firepower)
    if category == "unit" and unit.class_ == 13 and unit.garrison_capacity > 0:
        entity["infantryCapacity"] = int(unit.garrison_capacity)
        # Help establishes the mechanic, not these inferred engine constants.
        if unit.id in (35, 1258, 422, 548):
            entity["infantryCrew"] = {"speed": 0.05, "buildingAttack": 10}
        wall_task = next((task for task in unit.bird.tasks if task.action_type == 14), None)
        if unit.id == 1105 and wall_task is not None:
            entity["unloadOverWall"] = {"targetClass": wall_task.class_id}
            entity["passengerTypes"] = 11
            entity["infantryCrew"] = {"speed": 0.05, "buildingAttack": 0}

    if category == "projectile" and unit.projectile is not None:
        # `projectile_arc` is a fraction of the shot's distance. Its sign varies
        # between units in ways this import does not interpret; the renderer
        # uses the magnitude for the visual arc height.
        entity["projectile"] = {
            "hitMode": unit.projectile.hit_mode,
            "vanishMode": unit.projectile.vanish_mode,
            "arc": rounded(unit.projectile.projectile_arc),
            # Whether the shot leads a moving target. `smart_mode` is a flag
            # field and this is its low bit: Ballistics sets every projectile
            # to 1, or to 3 for the fourteen that already carry a second flag,
            # and that single `set attribute` is the whole of that technology.
            "leadsTarget": bool(unit.projectile.smart_mode & PROJECTILE_LEADS_TARGET),
        }

    if "trade" in spec:
        # A trade cart carries goods between markets rather than gathering from
        # a node: the DAT gives its rate and how much it can hold, and names
        # the building the route runs between.
        task = find_task(unit, spec["trade"]["task"])
        entity["trade"] = {
            "ratePerSecond": rounded(unit.bird.work_rate),
            "capacity": int(unit.resource_capacity),
            "buildingId": task.unit_id,
        }

    if "repairer" in spec:
        # Repair is its own task unit in the DAT -- VMREP (156) beside the
        # builder -- whose work rate is hit points a second, and whose repair
        # tasks (action 106) say by class what takes it slower: the default
        # row at 1.0 is a building, and siege and ships are named at 0.25.
        # The classes it names are also the only units it will mend at all;
        # everything else is a monk's work (issue #74).
        repairer = civ_units[spec["repairer"]]
        tasks = [t for t in repairer.bird.tasks if t.action_type == TASK_REPAIR]
        entity["repair"] = {
            "hitPointsPerSecond": rounded(repairer.bird.work_rate),
            "classFactors": {
                str(t.class_id): rounded(t.work_value_1) for t in tasks if t.class_id >= 0
            },
        }

    if "heal" in spec:
        # A monk mends what it stands beside. The rate is the unit's work rate;
        # the task's own range is how close it has to come.
        task = find_task(unit, spec["heal"]["task"])
        entity["heal"] = {
            "hitPointsPerSecond": rounded(unit.bird.work_rate * task.work_value_1),
            "range": rounded(task.work_range),
        }

    if "convert" in spec:
        # Conversion is a wait, not a blow: the DAT gives the earliest second it
        # can succeed and the second by which it must. The range is the unit's
        # own maximum, which is what a monk reaches with.
        task = find_task(unit, spec["convert"]["task"])
        entity["convert"] = {
            "minSeconds": rounded(task.work_value_1),
            "maxSeconds": rounded(task.work_value_2),
            "range": rounded(unit.type_50.max_range),
            "tasks": [{"unitId": t.unit_id, "classId": t.class_id,
                "minSeconds": rounded(t.work_value_1), "maxSeconds": rounded(t.work_value_2),
                "range": rounded(t.work_range), "requiredResource": t.unused_resource,
                "failureMessage": strings.get(int(t.search_wait_time), "") if strings else ""}
                for t in unit.bird.tasks if t.action_type == task.action_type],
        }

    if category == "unit-variant" or (category == "unit" and "task" in spec):
        task = find_task(unit, spec["task"])
        resource_type = task.resource_out if task.resource_out >= 0 else task.resource_in
        if resource_type in RESOURCE_NAMES:
            entity["gather"] = {
                "resource": RESOURCE_NAMES[resource_type],
                "ratePerSecond": rounded(unit.bird.work_rate),
                "capacity": int(unit.resource_capacity),
                "task": spec["task"],
                # What the work rate is multiplied by per class of node it
                # gathers from (`work_value_1` on each gather task): the
                # fishing ship works a deep-sea fish (class 5) at 1.75 and a
                # shore fish (class 33) at 1.0.
                "classFactors": {
                    str(t.class_id): rounded(t.work_value_1)
                    for t in unit.bird.tasks
                    if t.action_type == TASK_GATHER and t.class_id >= 0
                },
            }
        else:
            entity["work"] = {"task": spec["task"]}
    if category in ("unit", "unit-variant") and unit.bird is not None:
        drop_sites = [site for site in unit.bird.drop_sites if site >= 0]
        if drop_sites:
            entity["dropSites"] = drop_sites

    if category == "animal" and unit.bird is not None:
        # Food on the killed animal drains at the live unit's rate. The
        # dead_unit_id instead names the later corpse's type-12 lifetime.
        entity["foodDecayPerSecond"] = rounded(unit.resource_decay)
        # How close something has to come before the animal reacts. The deer's
        # 1.0 is exactly the one tile the reference startles it at; the sheep's
        # 4.0 is the reach of a different behaviour, so which animals flee is a
        # rule (see `docs/ledger.md`), not this number.
        entity["searchRadius"] = rounded(unit.bird.search_radius)

    if category in ("resource", "animal"):
        storage = {
            RESOURCE_NAMES[s.type]: int(s.amount)
            for s in unit.resource_storages
            if s.type in RESOURCE_NAMES and s.amount > 0
        }
        entity["storage"] = storage
    if category == "building":
        for s in unit.resource_storages:
            if s.type == POPULATION_TYPE and s.flag == 4 and s.amount > 0:
                entity["popSupport"] = int(s.amount)

    entity["age"] = available_age(dat, unit.id)
    if spec.get("gate"):
        entity["age"] = available_age(dat, spec["constructionId"])

    # The DAT names a unit's voices by Wwise id directly, so the audio import
    # resolves them without a name to hash.
    sounds = {
        name: getattr(unit, f"wwise_{field}_sound_id")
        for name, field in (("select", "selection"), ("train", "train"))
        if name in spec.get("sounds", []) and getattr(unit, f"wwise_{field}_sound_id")
    }
    if category in ("unit", "unit-variant", "animal", "building"):
        if unit.wwise_selection_sound_id:
            sounds["select"] = unit.wwise_selection_sound_id
        if unit.bird is not None:
            for name in ("move", "attack"):
                event = getattr(unit.bird, f"wwise_{name}_sound_id")
                if event:
                    sounds[name] = event
        if category == "building" and unit.building is not None:
            if unit.building.wwise_construction_sound_id:
                sounds["construction"] = unit.building.wwise_construction_sound_id
    if sounds:
        entity["sounds"] = sounds

    # An animation may name another unit to read its slot from: a gate's open
    # leaf is a unit of its own in the DAT, sharing everything but the art.
    entity["animations"] = {
        name: animation_entry(
            dat,
            graphics_dir,
            resolve_graphic_id(
                civ_units[animation["unitId"]] if "unitId" in animation else unit,
                animation,
                civ_units,
                dat,
            ),
            hashes,
        )
        for name, animation in spec["animations"].items() if not spec.get("composite")
    }
    if spec.get("composite"):
        from naval import graphic_layers
        entity["animationLayers"] = {}
        for name, animation in spec["animations"].items():
            graphic_id = resolve_graphic_id(civ_units[animation["unitId"]] if "unitId" in animation else unit,
                                           animation, civ_units, dat)
            parent_sound_events = graphic_sound_events(dat.graphics[graphic_id]) if graphic_id >= 0 else []
            layers = [(graphic_id, 0, 0)] if spec.get("gate") and name not in ("idle", "open") else graphic_layers(dat, graphic_id)
            if spec.get("gate") and name in ("idle", "open"):
                # The preview owns the complete gate, including posts/flags.
                preview = civ_units[spec["constructionId"]]
                layers = [(graphic_id if g == unit.standing_graphic[0] else g, x, y)
                          for g, x, y in graphic_layers(dat, preview.standing_graphic[0])]
            if spec.get("gate") and name in ("death", "decay"):
                # Replace doorway/posts at owned offsets; flags do not survive.
                replacements = {unit.standing_graphic[0]: graphic_id}
                for annex in unit.building.annexes:
                    if annex.unit_id <= 0:
                        continue
                    part = civ_units[annex.unit_id]
                    base = graphic_layers(dat, part.standing_graphic[0])[0][0]
                    replacements[base] = resolve_graphic_id(part, animation, civ_units, dat)
                preview = civ_units[spec["constructionId"]]
                layers = [(replacements[g], x, y)
                          for g, x, y in graphic_layers(dat, preview.standing_graphic[0]) if g in replacements]
            layers.sort(key=lambda layer: dat.graphics[layer[0]].layer)
            if not layers:
                continue
            entity["animationLayers"][name] = []
            for index, (graphic_id, x, y) in enumerate(layers):
                key = name if index == 0 else f"{name}-layer-{index}"
                entity["animations"][key] = animation_entry(dat, graphics_dir, graphic_id, hashes)
                if "(Underwater)" in dat.graphics[graphic_id].name:
                    entity["animations"][key]["alphaPalette"] = "n_alpha_underwater.palx"
                entity["animationLayers"][name].append({"animation": key, "x": x, "y": y})
            if parent_sound_events:
                entity["animations"][name]["soundEvents"] = parent_sound_events

    if "attack-2" in entity["animations"]:
        second = dat.graphics[unit.type_50.attack_graphic_2]
        entity["combat"]["secondAttackReleaseSeconds"] = rounded(unit.type_50.frame_delay * second.frame_duration)

    if spec["key"] == "trebuchet":
        # Current-build #259 has explicit work50/target42. Pinned task125 has
        # work0/target-1: keep the field absent, not a fabricated source value.
        # The runtime documents its current-native compatibility default.
        task = find_task(unit, {"actionType": 125})
        if (task.unit_id == unit.building.transform_unit == 42 and task.work_value_1 > 0
                and task.work_value_2 == 1 and task.gather_type == 1):
            entity["packingWork"] = rounded(task.work_value_1)
        elif not (task.unit_id == -1 and task.work_value_1 == 0 and task.work_value_2 == 0 and task.gather_type == 0):
            raise ValueError(f"unreviewed trebuchet packing task on {unit.id}")
    if spec["key"] == "trebuchet-unpacked":
        entity["workRate"] = rounded(unit.bird.work_rate)
    if spec["key"] in ("trebuchet", "trebuchet-unpacked"):
        # The transition's art (#442): task 125 (`cTaskTypeUnpackAndAttack`,
        # the packed unit's own task) names no graphics -- every task graphic
        # slot is -1 -- and the DAT gives the packed and the unpacked engine
        # one shared `construction_graphic_id` (137, 'Foundation
        # Trebuchet'), whose three zero-duration frames are the assembly
        # stages. The frames advance by the work the task clocks
        # (`packingWork` over `workRate`), not by their own timer, so
        # frameSeconds is 0 exactly as a building foundation's is; packing
        # replays them backwards, which is a runtime interpretation recorded
        # in the ledger, not a source fact.
        construction = unit.building.construction_graphic_id
        if construction is None or construction < 0:
            raise ValueError(f"unit {unit.id} names no pack/unpack construction graphic")
        entity["animations"]["pack"] = animation_entry(dat, graphics_dir, construction, hashes)
    if spec["key"] == "fish-trap":
        entity["foodAmount"] = rounded(dat.civs[1].resources[88])
        task = find_task(civ_units[13], {"actionType": 101, "unitId": 199})
        entity["build"]["seconds"] = rounded(entity["build"]["seconds"] / (civ_units[13].bird.work_rate * task.work_value_1))
    if spec["key"] == "fishing-ship":
        entity["gather"]["trapFactor"] = rounded(find_task(unit, {"actionType": 5, "unitId": 199}).work_value_1)
    if spec["key"] == "transport-ship":
        entity["transportCapacity"] = unit.garrison_capacity
    if category == "unit" and not spec.get("composite") and unit.creatable and unit.type_50.projectile_unit_id >= 0 and unit.creatable.total_projectiles > 1:
        count = int(unit.creatable.total_projectiles)
        attack = dat.graphics[unit.type_50.attack_graphic]
        # DAT owns animation/counts, not the engine's inter-missile scheduler.
        # Distribute this bounded volley through the remaining attack frames.
        interval = attack.frame_duration * max(1, attack.frame_count - unit.type_50.frame_delay) / count
        entity["volley"] = {"count": count, "intervalSeconds": rounded(interval)}
        if unit.creatable.secondary_projectile_unit >= 0:
            entity["volley"]["secondaryId"] = unit.creatable.secondary_projectile_unit
    elif spec.get("composite") and category == "unit":
        entity["projectilesPerAttack"] = max(1, int(unit.creatable.total_projectiles))
    if category == "unit" and unit.creatable and unit.creatable.charge_type == 6 and unit.creatable.charge_target == 127:
        charge = unit.creatable
        graphic = dat.graphics[charge.special_graphic]
        projectile = civ_units[charge.charge_projectile_unit]
        count = charge.max_total_projectiles
        entity["alternateAttack"] = {
            "maximum": rounded(charge.max_charge), "rechargePerSecond": float(charge.recharge_rate),
            "rangeModifier": rounded(charge.charge_event), "unitTargetsOnly": charge.charge_event < 0,
            "projectileId": charge.charge_projectile_unit, "count": count,
            "minRange": rounded(projectile.type_50.min_range),
            "releaseSeconds": rounded(unit.type_50.frame_delay * graphic.frame_duration),
            "intervalSeconds": rounded(graphic.frame_duration * max(1, graphic.frame_count - unit.type_50.frame_delay) / count),
            "animation": "attack-special",
            "bulk": bool(unit.type_50.break_off_combat & 16),
        }
    if spec["key"].startswith(("demolition-", "heavy-demolition-")):
        entity["selfDestruct"] = True
    if unit.id == 440:
        entity["selfDestruct"] = True
        entity["detonateOnAttackOnly"] = True
        effects = [dat.graphics[delta.graphic_id].particle_effect_name
                   for delta in dat.graphics[unit.dying_graphic].deltas
                   if delta.graphic_id >= 0 and dat.graphics[delta.graphic_id].particle_effect_name]
        if len(effects) != 1:
            raise ValueError("petard death must resolve one owned particle effect")
        entity["deathEffect"] = effects[0]
    if spec.get("deathParticleGraphic") is not None:
        gid = spec["deathParticleGraphic"]
        if gid not in [d.graphic_id for d in dat.graphics[unit.dying_graphic].deltas]:
            raise ValueError(f"death particle {gid} is not a child of {unit.id}'s death graphic")
        entity["deathEffect"] = dat.graphics[gid].particle_effect_name
    entity.update(feedback_effect_links(dat, unit))
    if spec["key"] == "trade-cog":
        entity["trade"] = {"ratePerSecond": rounded(unit.bird.work_rate), "capacity": unit.resource_capacity, "buildingId": 45}
    if spec["key"] == "naval-fire":
        # Projectile 676 is file-less (SLP 4193); use the owned flame flipbook.
        # The binding/one-puff representation is inferred, recorded in the ledger.
        entity["particleEffect"] = "flamethrower_flame"
    if unit.id == 2629:
        tracking = civ_units[unit.dead_fish.tracking_unit]
        entity["particleEffect"] = dat.graphics[tracking.standing_graphic[0]].particle_effect_name
        entity["impactEffect"] = dat.graphics[unit.dying_graphic].particle_effect_name
    if unit.id in (676, 2629) and not entity["animations"]:
        # Reviewed file-less fire-projectile carrier, not a missing SLD.
        # Naval specs select the particle path before shared combat additions.
        carrier = dat.graphics[unit.standing_graphic[0]]
        tracking = civ_units[unit.dead_fish.tracking_unit]
        particle = dat.graphics[tracking.standing_graphic[0]]
        if carrier.file_name != "None" or particle.particle_effect_name != entity.get("particleEffect"):
            raise ValueError(f"unreviewed file-less projectile {unit.id}")
        entity["sourceAbsence"] = {"graphicId": unit.standing_graphic[0],
            "reason": "DAT file-less particle carrier", "particleGraphicId": tracking.standing_graphic[0]}
    if category == "unit" and unit.creatable and unit.bird:
        charge = unit.creatable
        tasks = [t for t in unit.bird.tasks if t.action_type == 133 and t.work_flag_2 == 2001]
        # Non-depleting charge movement (Samurai). Other charge modes have
        # separate contracts; this does not infer their damage or targeting.
        if charge.special_ability == 3 and charge.charge_type == 1 and charge.charge_event == 0 and charge.max_charge >= 1 and tasks:
            if len(tasks) != 1 or tasks[0].class_id != -1 or tasks[0].unit_id != -1:
                raise ValueError(f"unreviewed charge movement targets on {unit.id}")
            task = tasks[0]
            entity["attackApproach"] = {
                "minimumDistance": rounded(task.work_value_1), "maximumDistance": rounded(task.work_value_2),
                "speedMultiplier": rounded(task.work_range),
                "source": {"task": 133, "flag": task.work_flag_2, "type": charge.charge_type,
                    "event": charge.charge_event, "ability": charge.special_ability,
                    "maximum": rounded(charge.max_charge), "rechargePerSecond": rounded(charge.recharge_rate)},
            }
    if unit.creatable and unit.creatable.charge_projectile_unit == 2629:
        charge = unit.creatable
        shot = civ_units[charge.charge_projectile_unit]
        entity["fireCharge"] = {
            "maximum": rounded(charge.max_charge), "type": charge.charge_type,
            "rechargePerSecond": rounded(charge.recharge_rate), "event": charge.charge_event, "target": charge.charge_target,
            "projectile": {"id": shot.id, "speed": rounded(shot.speed),
                "attacks": [{"class": a.class_, "amount": a.amount} for a in shot.type_50.attacks],
                "radius": rounded(shot.type_50.blast_width), "level": shot.type_50.blast_attack_level,
                "impactEffect": dat.graphics[shot.dying_graphic].particle_effect_name},
        }

    # Ageing up replaces the building with the next age's unit, so the art for
    # each age is that unit's standing graphic (issue #13) -- and its own
    # collapse and rubble, because the variant carries its own `dying_graphic`
    # and names its own rubble unit (`House Age2 (Rubble)`), so a razed Feudal
    # house falls as a Feudal house (issue #61). A collapse is a hundred-frame
    # sheet, so an age whose art is the previous age's (the Imperial house is
    # the Castle one) is left to the renderer's age chain rather than decoded
    # twice. Stats use the same IDs, including unchanged-art Imperial variants.
    def garrison_flags(carrier, age_key):
        from naval import graphic_layers
        if carrier.creatable is None or carrier.garrison_capacity <= 0:
            return
        layers = graphic_layers(dat, carrier.creatable.garrison_graphic)
        flags = []
        for graphic_id, x, y in layers:
            name = f"garrison-{graphic_id}"
            if name not in entity["animations"]:
                entity["animations"][name] = animation_entry(dat, graphics_dir, graphic_id, hashes)
            flags.append({"animation": name, "x": x, "y": y})
        if flags:
            entity.setdefault("garrisonFlags", {})[age_key] = flags

    garrison_flags(unit, "idle")
    if category == "building":
        # What it burns with as it loses hit points (issue #73): the DAT's
        # `damage_graphics` are one composite per threshold whose deltas are
        # the reference's fire particles at their places on this picture, so
        # each age's picture has its own, keyed by the idle art it belongs to.
        stages = damage_stages(dat, unit)
        if stages:
            entity["damageStages"] = {"idle": stages}
        # What it plays while it simply stands there (#441): the chimney
        # smoke a blacksmith keeps on every age's picture, keyed by that
        # picture exactly as the fires above are, so the renderer's age chain
        # finds each age's own placement.
        ambient = ambient_particles(dat, unit)
        if ambient:
            entity["ambientParticles"] = {"idle": ambient}
        last_death = unit.dying_graphic
        last_decay = dead_standing_graphic(civ_units, unit)
        composed = spec["animations"].get("idle", {}).get("slot") == "base"
        for age, variant_id in age_variants(dat, unit.id).items():
            variant = civ_units[variant_id]
            if variant is None:
                continue
            entity.setdefault("ageStats", {})[age] = {
                "id": variant_id, "hp": variant.hit_points,
                "lineOfSight": rounded(variant.line_of_sight),
                "armors": [{"class": a.class_, "amount": a.amount} for a in variant.type_50.armours],
            }
            if variant.standing_graphic[0] < 0:
                continue
            standing = variant.standing_graphic[0]
            garrison_flags(variant, f"idle-{age}")
            entity["animations"][f"idle-{age}"] = animation_entry(
                dat, graphics_dir, base_graphic(dat, variant, standing) if composed else standing, hashes
            )
            variant_stages = damage_stages(dat, variant)
            if variant_stages and variant_stages != stages:
                entity.setdefault("damageStages", {})[f"idle-{age}"] = variant_stages
                stages = variant_stages
            variant_ambient = ambient_particles(dat, variant)
            if variant_ambient and variant_ambient != ambient:
                entity.setdefault("ambientParticles", {})[f"idle-{age}"] = variant_ambient
                ambient = variant_ambient
            if "death" in spec["animations"] and variant.dying_graphic >= 0 \
                    and variant.dying_graphic != last_death:
                entity["animations"][f"death-{age}"] = animation_entry(
                    dat, graphics_dir, variant.dying_graphic, hashes
                )
                last_death = variant.dying_graphic
            decay = dead_standing_graphic(civ_units, variant)
            if "decay" in spec["animations"] and decay >= 0 and decay != last_decay:
                entity["animations"][f"decay-{age}"] = animation_entry(
                    dat, graphics_dir, decay, hashes
                )
                last_decay = decay

    # How long the death graphic runs, so the simulation can keep the corpse
    # until it has played out. A building's collapse is 8.3 seconds where a
    # villager's is 1.5, and a flat window shorter than either makes the
    # building vanish mid-fall and never reach its rubble.
    death = entity["animations"].get("death")
    if death and death.get("frames") and death.get("frameSeconds"):
        entity["deathSeconds"] = rounded(death["frames"] * death["frameSeconds"])

    if spec.get("includeAnnexes") and unit.building is not None:
        annexes = []
        for annex in unit.building.annexes:
            if annex.unit_id < 0:
                continue
            annex_unit = civ_units[annex.unit_id]
            if annex_unit is None or empty_annex_graphic(dat, annex_unit.standing_graphic[0]):
                continue
            annexes.append(
                {
                    "unitId": annex.unit_id,
                    "misplacement": [annex.misplacement_x, annex.misplacement_y],
                    "animations": {
                        "idle": animation_entry(
                            dat, graphics_dir, annex_unit.standing_graphic[0], hashes
                        ),
                        # The annex ids on a town center are the same in every
                        # age; it is the annex units themselves the age
                        # technology upgrades, so each is followed separately.
                        **{
                            f"idle-{age}": animation_entry(
                                dat, graphics_dir,
                                civ_units[variant_id].standing_graphic[0], hashes,
                            )
                            for age, variant_id in age_variants(dat, annex.unit_id).items()
                            if civ_units[variant_id] is not None
                            and civ_units[variant_id].standing_graphic[0] >= 0
                        },
                    },
                }
            )
        entity["annexes"] = annexes

    if spec["key"] == "town-center":
        for name, animation in list(entity["animations"].items()):
            if name == "idle" or name.startswith("idle-"):
                body_layer = {}
                town_center_shadow(dat, graphics_dir, animation, hashes, body_layer=body_layer)
                if body_layer:
                    key = f"{name}-cast-body"
                    entity["animations"][key] = body_layer
                    entity.setdefault("animationLayers", {})[name] = [
                        {"animation": name, "x": 0, "y": 0},
                        {"animation": key, "x": 0, "y": 0, "belowBody": True, "shadow": False},
                    ]

    return entity


def effect_entry(
    dat: DatFile, graphics_dir: Path | Graphics, spec: dict[str, Any], hashes: dict[str, str]
) -> dict[str, Any]:
    """Art the engine draws itself, with no unit behind it to resolve it from.

    The gather-point flag is one: nothing in the DAT's unit table points at it,
    so the graphic is found by its own name — and a name that matches more than
    one graphic, or none, is an error rather than a silent first hit.
    """
    matches = [index for index, graphic in enumerate(dat.graphics)
               if graphic is not None and graphic.name == spec["graphic"]]
    if len(matches) != 1:
        raise ValueError(f"graphic {spec['graphic']!r} matched {len(matches)} entries")
    return {
        "category": "effect",
        "animations": {"idle": animation_entry(dat, graphics_dir, matches[0], hashes)},
    }


# Effect command kinds this import understands, from the DAT's own tables.
EFFECT_ENABLE = 2          # a = unit, b = 1 makes it available
EFFECT_UPGRADE_UNIT = 3    # a = unit, b = what it becomes
EFFECT_ATTRIBUTE_ADD = 4   # a = unit, b = class, c = attribute, d = amount

# The age each of these technologies grants, by the name this project uses for
# it. Ageing up in AoE2 replaces a building with the next age's unit, which is
# where the taller mill and the stone barracks come from; the DAT states every
# swap as an `upgrade unit` command on the age technology itself.
AGE_UPGRADE_TECHS = {"feudal": 101, "castle": 102, "imperial": 103}
ATTRIBUTE_HIT_POINTS = 0
ATTRIBUTE_ARMOR = 8        # d packs the armour class in the high byte

# Age techs, in order. The DAT's own names are one age behind — tech 101 is
# called "Middle Age" and its effect is "Feudal Age" — so the effect name is
# what identifies an age, exactly as a graphic's file name identifies a unit.
AGE_TECHS = (104, 101, 102, 103)


def enabling_tech(dat: DatFile, unit_id: int) -> Any:
    """The "(make avail)" tech that turns a unit on, or None if it starts on."""
    for tech in dat.techs:
        if tech.effect_id is None or not 0 <= tech.effect_id < len(dat.effects):
            continue
        for command in dat.effects[tech.effect_id].effect_commands:
            if command.type == EFFECT_ENABLE and command.a == unit_id and command.b == 1:
                return tech
    return None


def age_variants(dat: DatFile, unit_id: int) -> dict[str, int]:
    """What this unit becomes in each later age, as the age technology says.

    A building is not restyled in AoE2, it is replaced: the Feudal Age
    technology carries `upgrade unit` commands turning the barracks (12) into
    "Barracks Age2" (498), the house into HOUS2, and the town center and each
    of its four annex pieces into their Feudal selves. Reading those commands
    is how the age art is found; nothing here lists a unit id by hand.
    """
    found: dict[str, int] = {}
    for age, tech_id in AGE_UPGRADE_TECHS.items():
        tech = dat.techs[tech_id]
        if tech.effect_id is None or not 0 <= tech.effect_id < len(dat.effects):
            continue
        for command in dat.effects[tech.effect_id].effect_commands:
            if command.type == EFFECT_UPGRADE_UNIT and int(command.a) == unit_id:
                found[age] = int(command.b)
                break
    # Regional buildings can put the same age replacement in an automatic
    # child gated by their make-available tech (Settlement1354/1355). Only
    # accept the exact age + enable pair, not arbitrary bonus/count gates.
    for tech in dat.techs:
        required = {r for r in tech.required_techs if r >= 0}
        ages = required & set(AGE_UPGRADE_TECHS.values())
        if tech.civ != -1 or tech.effect_id < 0 or tech.required_tech_count != 2 \
                or len(required) != 2 or len(ages) != 1 \
                or any(l.location_id >= 0 or l.research_time > 0 for l in tech.research_locations):
            continue
        enabling_id, = required - ages
        enable = dat.techs[enabling_id]
        if enable.effect_id < 0 or not any(c.type == EFFECT_ENABLE and c.b == 1 and c.a == unit_id
                for c in dat.effects[enable.effect_id].effect_commands):
            continue
        for command in dat.effects[tech.effect_id].effect_commands:
            if command.type == EFFECT_UPGRADE_UNIT and command.a == unit_id:
                age = next(name for name, tid in AGE_UPGRADE_TECHS.items() if tid in ages)
                found[age] = int(command.b)
    return found


def available_age(dat: DatFile, unit_id: int) -> int:
    """Which age a unit becomes available in, read from what gates it."""
    tech = enabling_tech(dat, unit_id)
    if tech is None:
        return 0
    for required in tech.required_techs:
        if required in AGE_TECHS:
            return AGE_TECHS.index(required)
    return 0


# Which DAT attribute each effect command changes, under the name the rules
# use for it. Anything not here is not modelled; the importer records it rather
# than dropping it silently (see `unmodelled` in the technology entry).
ATTRIBUTE_NAMES = {
    0: "hitPoints",
    1: "lineOfSight",
    2: "garrisonCapacity",
    5: "speed",
    8: "armor",
    9: "attack",
    10: "reloadSeconds",
    11: "accuracyPercent",
    12: "range",
    13: "workRate",
    14: "carryCapacity",
    22: "blastRadius",
    23: "searchRadius",
    101: "trainSeconds",
    102: "totalProjectiles",
    130: "garrisonFirepower",
    100: "cost",
    103: "foodCost",
    104: "woodCost",
    105: "goldCost",
    106: "stoneCost",
    107: "garrisonMaxProjectiles",
    108: "garrisonHealRate",
    59: "maxCharge",
    62: "chargeType",
    61: "chargeRangeModifier",
    # How close is too close. A watch tower and a castle each have a tile of
    # it, and Murder Holes is one `set` of this to zero.
    20: "minRange",
    # On a projectile, whether the shot leads a moving target. Ballistics is
    # one `set` of this and nothing else.
    19: "leadsTarget",
}
# 8 and 9 pack an armour class into the high byte. The low byte is the amount
# for `set` and `add`, and a percentage for `multiply` -- Heated Shot arrives
# as 4321, which is class 16 and x2.25, and Siege Engineers as 2936, class 11
# and x1.2. Both are exactly what those technologies do in AoE2.
PACKED_ATTRIBUTES = {"armor", "attack"}
OPERATION_NAMES = {0: "set", 4: "add", 5: "multiply"}

# Importing a starting value does not implement the mechanic. Only these
# attributes have simulation consumers for research effects (issue #53).
SUPPORTED_PLAYER_ATTRIBUTES = {"farmFoodAmount", "unitRepairCost", "buildingRepairCost",
    "relicRate", "convertResistMinAdj", "convertResistMaxAdj", "theocracy", "heresy",
    "spies", "tradeVigRate", "tributeInefficency", "huntingProductivity", "unitLimit",
    "convertBuilding", "convertPriest", "resource-29", "healRange", "researchCostMod",
    "startingFood", "startingWood", "startingGold", "startingStone", "spawnCap", "resource-69",
    "healRateModifer", "infantryKillReward"}
# `b` on a type 1 command: 0 writes the value, 1 adds to it.
RESOURCE_OPERATIONS = {0: "set", 1: "add"}


def player_attribute_ids(text: str) -> dict[str, int]:
    """Names from Constants.xs's Attributes section, not its later effect enums.

    Keep the existing farmFoodAmount manifest spelling for cAttributeFarmFood;
    every other key lowercases only the first letter of the owned name.
    """
    section = re.search(r"// Attributes\s*\n(.*?)// Player Age\b", text, re.DOTALL)
    if section is None:
        raise ValueError("Constants.xs: missing Attributes / Player Age section boundaries")
    result: dict[str, int] = {}
    for line in section[1].splitlines():
        declaration = line.split("//", 1)[0].strip()
        if not declaration:
            continue
        match = re.fullmatch(r"extern\s+const\s+int\s+cAttribute(\w+)\s*=\s*(\d+)\s*;", declaration)
        if match is None:
            raise ValueError(f"Constants.xs: unsupported player attribute declaration: {declaration}")
        source_name, index = match.groups()
        name = "farmFoodAmount" if source_name == "FarmFood" else source_name[0].lower() + source_name[1:]
        if name in result:
            raise ValueError(f"Constants.xs: duplicate player attribute {name}")
        result[name] = int(index)
    if not result:
        raise ValueError("Constants.xs: empty player attribute table")
    return dict(sorted(result.items()))


def player_attributes(resources: list[float], ids: dict[str, int]) -> dict[str, float]:
    """The configured civilisation's initial values; never guess an absent slot."""
    result = {}
    for name, index in ids.items():
        if not 0 <= index < len(resources):
            raise ValueError(f"player attribute {name}: resource {index} outside DAT table ({len(resources)})")
        result[name] = rounded(resources[index])
    return result


def slug(name: str) -> str:
    """A stable key from a technology's own name: `Bodkin Arrow` -> bodkin-arrow."""
    cleaned = "".join(c.lower() if c.isalnum() else "-" for c in name)
    while "--" in cleaned:
        cleaned = cleaned.replace("--", "-")
    return cleaned.strip("-")


def effects_of(
    dat: DatFile, tech_id: int, entities: dict[str, Any], attribute_ids: dict[str, int],
    *, effect_id: int | None = None, scripted_effects=None,
) -> tuple[list[dict[str, Any]], list[str], list[str]]:
    """Decode one technology's effect commands against the entities we have.

    A command is addressed either to a unit (`a`) or to a whole unit class
    (`a` is -1 and `b` is the class), which is why every entity carries its
    DAT class: Loom is not "+15 hit points to the villager", it is "+15 to
    class 4", and the villager task variants are all class 4.

    Returns the effects that landed, the names of the attributes that did not,
    and -- for a technology where *nothing* landed -- what each of its commands
    was actually asking for, so "none of its effects reach anything imported"
    can say which effects and what they wanted.
    """
    effect_id = dat.techs[tech_id].effect_id if effect_id is None else effect_id
    by_id: dict[int, list[str]] = {}
    by_class: dict[int, list[str]] = {}
    for key, entity in entities.items():
        # A skin has no rules of its own to change: what lands on the unit it
        # skins lands on it.
        if "skinOf" in entity:
            continue
        if "id" in entity:
            by_id.setdefault(entity["id"], []).append(key)
        if "class" in entity:
            by_class.setdefault(entity["class"], []).append(key)
        arrow = entity.get("garrison", {}).get("volley", {}).get("arrowUnitId")
        if arrow is not None:
            alias = f"dat-projectile-{arrow}"
            if alias not in by_id.setdefault(arrow, []):
                by_id[arrow].append(alias)

    effects: list[dict[str, Any]] = []
    resource_names = {index: name for name, index in attribute_ids.items()}
    unmodelled: set[str] = set()
    unreached: set[str] = set()
    training_indices: dict[str, int] = {}
    for command in (dat.effects[effect_id].effect_commands if effect_id >= 0 else []):
        if command.type == 1 and command.a == 33 and command.b == 0 and scripted_effects and command.d in scripted_effects:
            aura = scripted_effects[command.d]
            if command.d == 1:
                choices = [next((key for key in by_id.get(uid, [])
                                 if entities[key].get('category') == 'animal'), None)
                           for uid in aura['unitIds']]
                homes = [key for key, e in entities.items() if e.get('category') == 'building'
                         and (e.get('id') == aura['buildingId'] or any(
                             a.get('unitId') == aura['buildingId'] for a in e.get('annexes', [])))]
                if all(choices) and len(homes) == 1:
                    effects.append({'spawn': {'units': choices, 'building': homes[0], 'count': aura['count']},
                                    'operation': 'set', 'amount': aura['count']})
                else:
                    unreached.add('EffectFunction1 requires both imported llama animals and one TC annex owner')
                continue
            if command.d == 5:
                for key, entity in entities.items():
                    if entity.get('class') == aura['sourceClass'] and 'skinOf' not in entity:
                        effects.append({'unit': key, 'attribute': 'killReward', 'operation': 'set', 'amount': 1,
                                        'killReward': aura})
                continue
            for key, entity in entities.items():
                if (entity.get('class') in aura['sourceClasses'] or entity.get('id') in aura.get('sourceUnitIds', [])) and entity.get('id') not in aura['excludedSourceIds'] and 'skinOf' not in entity:
                    effects.append({'unit': key, 'attribute': 'healingAura', 'operation': 'set', 'amount': 1,
                                    'healingAura': aura})
            continue
        if command.type == 7:
            spawned = next((key for key in by_id.get(int(command.a), []) if entities[key].get("category") == "unit"), None)
            homes = [key for key, e in entities.items() if e.get("category") == "building"
                     and (e.get("id") == command.b or any(a.get("unitId") == command.b for a in e.get("annexes", [])))]
            if spawned and len(homes) == 1 and command.c > 0:
                effects.append({"spawn": {"unit": spawned, "building": homes[0], "count": int(command.c)}, "operation": "set", "amount": int(command.c)})
                continue
        if command.type == 3:
            # Nomads replaces age-skinned houses with storage-flag-8 houses.
            # Runtime house identity/art already follows age; carry the storage
            # rule, not a bogus cavalry upgrade or a second population grant.
            if tech_id in (487, 641):
                replacement = dat.civs[dat.techs[tech_id].civ].units[int(command.b)]
                storage = next((s for s in replacement.resource_storages
                                if s.type == 4 and s.flag == 8 and s.amount > 0), None)
                if replacement.class_ != 3 or storage is None:
                    raise ValueError(f"Nomads {tech_id}: unexpected replacement house storage")
                for key in by_id.get(int(command.a), []):
                    if entities[key].get("category") == "building" and entities[key].get("class") == 3:
                        effects.append({"unit": key, "attribute": "persistentPopulationSupport",
                                        "operation": "set", "amount": rounded(storage.amount)})
                continue
            before = next((k for k in by_id.get(int(command.a), []) if entities.get(k, {}).get("category") == "projectile"), None)
            after = next((k for k in by_id.get(int(command.b), []) if entities.get(k, {}).get("category") == "projectile"), None)
            if before and after:
                effects.append({"projectileFrom": before, "projectileTo": after, "operation": "set", "amount": int(command.b)})
                continue
        if command.type == 103 and command.c in (0, 1, 2):
            effects.append({"technologyId": int(command.a), "attribute": "researchSeconds",
                "operation": {0: "set", 1: "add", 2: "multiply"}[int(command.c)], "amount": rounded(command.d)})
            continue
        if command.type in (1, 6):
            # A player attribute: a names the resource, b chooses write/add,
            # d is the amount. The owned farm-team row uses c=a as a scaled
            # resource copy, paired with its persistent farm multiplier69.
            resource = resource_names.get(int(command.a))
            resource_operation = "multiply" if command.type == 6 or (command.type == 1 and command.c == command.a and command.b == 0) else RESOURCE_OPERATIONS.get(int(command.b))
            if resource not in SUPPORTED_PLAYER_ATTRIBUTES or resource_operation is None:
                name = f" ({resource})" if resource is not None else ""
                reason = "not modelled" if resource not in SUPPORTED_PLAYER_ATTRIBUTES else f"unsupported operation {int(command.b)}"
                unreached.add(f"resource {int(command.a)}{name} at the player level: {reason}")
                continue
            effects.append({
                "resource": resource,
                "operation": resource_operation,
                "amount": rounded(float(command.d)),
                **({"reapplyMultiplier": True} if command.type == 1 and command.c == command.a and command.b == 0 else {}),
                **({"reapplyMultiplierFrom": "resource-69"} if command.type == 1 and command.a == 36 and command.c == 36
                   and any(c.type == 6 and c.a == 69 for c in dat.effects[effect_id].effect_commands) else {}),
            })
            continue
        operation = OPERATION_NAMES.get(command.type)
        if operation is None:
            unreached.add(f"effect type {command.type}: a={command.a}, b={command.b}, c={command.c}, d={command.d}")
            continue  # handled separately where supported; never silently effective
        target = int(command.a)
        targets = by_id.get(target, []) if target >= 0 else by_class.get(int(command.b), [])
        attribute_id = int(command.c)
        if attribute_id == 21:
            supported = [key for key in targets if entities[key].get("category") == "building" and entities[key].get("popSupport", 0) > 0]
            for key in supported:
                effects.append({"unit": key, "attribute": "populationSupport", "operation": operation, "amount": rounded(command.d)})
            if supported:
                continue
        if attribute_id == 57 and operation == "set":
            spawned = next((key for key in by_id.get(int(command.d), [])
                if entities[key].get("hitPoints", 0) < 0 and entities[key].get("combat", {}).get("blastRadius", 0) > 0), None)
            if spawned:
                payload = entities[spawned]
                combat = payload["combat"]
                for key in targets:
                    effects.append({"unit": key, "attribute": "deathExplosion", "operation": "set", "amount": int(command.d),
                        "deathExplosion": {"art": spawned, "seconds": payload.get("deathSeconds", 0),
                            "radius": combat["blastRadius"], "level": combat["blastAttackLevel"] & 3,
                            "attacks": combat["attacks"]}})
                continue
        if attribute_id == 158 and operation == "set":
            for key in targets:
                training_indices[key] = int(command.d)
            continue
        if attribute_id == 42 and operation == "set":
            buildings = [key for key in by_id.get(int(command.d), []) if entities[key].get("category") == "building"]
            for key in targets:
                index = training_indices.get(key, 0)
                if len(buildings) == 1 and index < len(entities[key].get("trainLocations", [entities[key].get("train")])):
                    effects.append({"unit": key, "attribute": "trainLocation", "operation": "set",
                        "amount": int(command.d), "trainingIndex": index, "trainingBuilding": buildings[0]})
                else:
                    unreached.add(f"training location {int(command.d)} entry {index} on {key}")
            continue
        if not targets:
            # Something this slice of the game does not have. Say which
            # attribute it wanted to change and on what, by the DAT's own
            # numbers -- naming them would be guessing at attributes this
            # importer does not model.
            where = f"unit {target}" if target >= 0 else f"unit class {int(command.b)}"
            unreached.add(f"attribute {attribute_id} on {where}")
            continue
        attribute = ATTRIBUTE_NAMES.get(attribute_id)
        if attribute == "cost" and operation != "multiply":
            unreached.add(f"attribute {attribute_id} {operation}: only cost multiplication is modelled")
            continue
        if attribute is None:
            unmodelled.add(f"attribute {attribute_id}")
            unreached.add(f"attribute {attribute_id} on {targets[0]}, which is not modelled")
            continue
        amount = float(command.d)
        for key in targets:
            if attribute == "chargeRangeModifier" and not entities.get(key, {}).get("alternateAttack"):
                unreached.add(f"attribute {attribute_id} on {key}: unsupported alternate weapon")
                continue
            if attribute in ("maxCharge", "chargeType") and not entities.get(key, {}).get("fireCharge"):
                unreached.add(f"attribute {attribute_id} on {key}: unsupported charge mode")
                continue
            effect: dict[str, Any] = {
                "unit": key, "attribute": attribute, "operation": operation,
            }
            if attribute in PACKED_ATTRIBUTES:
                packed = int(abs(amount))
                effect["armorClass"] = packed >> 8
                low = (abs(amount) - ((packed >> 8) << 8)) * (-1 if amount < 0 else 1)
                effect["amount"] = rounded(low / 100) if operation == "multiply" else low
            else:
                effect["amount"] = rounded(amount)
            if tech_id in (286, 288, 287, 388) and attribute == "hitPoints":
                # Build185872 calibration: keep the fixed-point command chain,
                # rounding each HP write, not just the final bonus. In particular
                # Bloodlines Hussar is118, not round(117.4997)=117 (#305).
                effect["integerHitPoints"] = True
            effects.append(effect)
    return effects, sorted(unmodelled), sorted(unreached)


def technology_entry(
    dat: DatFile, spec: dict[str, Any], hashes: dict[str, str], attribute_ids: dict[str, int],
    strings: Strings | None = None,
) -> dict[str, Any]:
    """One researchable technology: what it costs, where, and what it changes."""
    tech = dat.techs[spec["techId"]]
    effect = dat.effects[tech.effect_id] if tech.effect_id >= 0 else None
    if "effect" in spec and effect is not None and effect.name != spec["effect"]:
        raise ValueError(f"tech {spec['techId']} effect is {effect.name!r}, not {spec['effect']!r}")
    primary = next(l for l in tech.research_locations if l.location_id >= 0)
    # The tree can select a secondary DAT venue (Settlement economy). Its
    # time/button/hotkey travel together; never invent a venue from its name.
    location = next((l for l in tech.research_locations
                     if l.location_id == spec.get("researchLocationId")), primary)
    entry: dict[str, Any] = {
        "techId": spec["techId"],
        "requiredTechs": [int(r) for r in tech.required_techs if r >= 0],
        "requiredTechCount": int(tech.required_tech_count),
        "name": effect.name if effect else tech.name,
        "cost": {RESOURCE_NAMES[c.type]: int(c.amount) for c in tech.resource_costs
                 if c.flag and c.type in RESOURCE_NAMES},
        "researchSeconds": location.research_time,
        "researchedAt": location.location_id,
        "requiresAge": next(
            (AGE_TECHS.index(r) for r in tech.required_techs if r in AGE_TECHS), 0
        ),
    }
    if tech.icon_id is not None and tech.icon_id >= 0:
        entry["iconId"] = tech.icon_id
    # Its cell in the grid, as for a unit: Forging, Iron Casting and Blast
    # Furnace all sit at the blacksmith's slot 1, the three ages at 11.
    if location.button_id > 0:
        entry["button"] = location.button_id
    entry["hotkeyTextId"] = tech.language_dll_description + 10000
    if location is not primary and location.hot_key_id >= 0:
        entry["hotkeyTextId"] = location.hot_key_id
    if strings:
        text = text_of(strings, tech.language_dll_name, tech.language_dll_description, tech.language_dll_help)
        if "create" in text:
            # A technology's second string is its description, the button
            # text: "Research Loom (Villagers +15 HP and +1 melee/+2 pierce armor)".
            text["description"] = text.pop("create")
        if text:
            entry["text"] = text
    if spec["techId"] in AGE_TECHS:
        entry["grantsAge"] = AGE_TECHS.index(spec["techId"])

    # What it changes, decoded from the effect commands against the entities
    # this game actually has, rather than transcribed into the spec.
    effects, unmodelled, unreached = effects_of(dat, spec["techId"], spec["entities"], attribute_ids,
                                             scripted_effects=spec.get('scriptedEffects'))
    if effects:
        entry["effects"] = effects
    if unmodelled or (effects and unreached):
        # Kept so a half-applied technology is visible rather than a surprise.
        # A technology that lands *something* still says what it did not: Heavy
        # Plow's farm food arrives and its +1 carry for the farmer villagers
        # (DAT units 214 and 259) does not, because this game has no farmer
        # variant to put it on.
        entry["unmodelled"] = sorted(set(unmodelled) | (set(unreached) if effects else set()))
    # Only of interest when nothing landed; the caller strips it otherwise.
    entry["_unreached"] = unreached
    return entry


def civilization_entry(
    dat: DatFile, dat_path: Path, spec: dict[str, Any], hashes: dict[str, str],
    strings: Strings | None = None,
) -> dict[str, Any]:
    """The civilisation this content is imported for, and what its tree lacks.

    The depot ships a tech tree per civilisation next to the DAT, and each node
    in it carries a `Node Status`. `NotAvailable` is the game's own record that
    a civilisation does not get something: the Britons have no Thumb Ring, no
    Paladin, no Hussar and no Bloodlines, which is exactly their real tree.
    Those are recorded by DAT id, so the rules can refuse them by the same
    number the technology and unit entries already carry.
    """
    civ_spec = spec["civilization"]
    tree_path = dat_path.parent / "CivTechTrees" / civ_spec["treeFile"]
    if not tree_path.is_file():
        raise ValueError(f"no tech tree at {tree_path}")
    hashes[tree_path.name] = sha256(tree_path)
    tree = json.loads(tree_path.read_text())
    nodes = tree["civ_techs_buildings"] + tree["civ_techs_units"]

    # `Use Type` says which table a node's id belongs to, so a technology and a
    # unit that share a number are not confused for one another.
    buckets = {"Tech": "technologies", "Unit": "units", "Building": "buildings"}
    unavailable: dict[str, list[int]] = {name: [] for name in buckets.values()}
    for node in nodes:
        if node["Node Status"] != "NotAvailable":
            continue
        bucket = buckets.get(node["Use Type"])
        if bucket is None:
            continue
        node_id = int(node["Node ID"])
        if node_id not in unavailable[bucket]:
            unavailable[bucket].append(node_id)
    for name in unavailable:
        unavailable[name].sort()
    # Absence is not permission: foreign uniques often have no node at all.
    present = {bucket: {int(n["Node ID"]) for n in nodes if buckets.get(n["Use Type"]) == bucket}
               for bucket in buckets.values()}
    from civilization_profiles import tree_unit_id
    for entity in spec["entities"]:
        bucket = {"unit": "units", "building": "buildings"}.get(entity.get("category"))
        if bucket and entity.get("civ") != "gaia" and not entity.get("skinOf"):
            tree_id = tree_unit_id(dat, spec["civIndex"], entity)
            if tree_id not in present[bucket] or tree_id in unavailable[bucket]:
                unavailable[bucket].append(entity["unitId"])
    # Initial DAT unit disables override the presentation tree. Keep the
    # entities/art (captured actors still need them), but refuse production.
    civ = dat.civs[spec["civIndex"]]
    for command in dat.effects[civ.tech_tree_id].effect_commands:
        if command.type == EFFECT_ENABLE and command.b == 0:
            uid = int(command.a)
            bucket = "buildings" if civ.units[uid].type == 80 else "units"
            unavailable[bucket].append(uid)
    unavailable = {key: sorted(set(values)) for key, values in unavailable.items()}
    entry: dict[str, Any] = {
        "key": civ_spec["key"],
        "datIndex": spec["civIndex"],
        # The DAT's own name for the civilisation, which is not always the
        # modern one: civ 1 is "British" where everything else says Britons.
        "name": dat.civs[spec["civIndex"]].name,
        "treeFile": civ_spec["treeFile"],
        "unavailable": unavailable,
    }
    # What the reference calls it, and what it calls a computer player of it.
    # `civilizations.json` beside the DAT names the civilisation's string
    # (10271 "Britons") and the offset of its computer-name table: the string
    # at the offset is the count, and the names follow (4401 "Henry V" ...).
    civ_list = dat_path.parent / "civilizations.json"
    if civ_list.is_file():
        hashes["civilizations.json"] = sha256(civ_list)
        for civ in json.loads(civ_list.read_text())["civilization_list"]:
            if civ.get("tech_tree_name") != civ_spec["treeFile"].removesuffix(".json"):
                continue
            entry["internalName"] = civ["internal_name"]
            entry["hudStyle"] = civ["hud_style"]
            if strings and civ.get("name_string_id") in strings:
                entry["displayName"] = strings[civ["name_string_id"]]
            offset = civ.get("computer_name_string_table_offset")
            if strings and offset is not None and offset in strings and strings[offset].isdigit():
                count = int(strings[offset])
                entry["computerNames"] = [strings[offset + i] for i in range(1, count + 1) if offset + i in strings]
            break
    # Emit startingScout if different from default Scout Cavalry (448)
    civ_data = dat.civs[spec["civIndex"]]
    starting_scout_id = int(civ_data.resources[263])
    if starting_scout_id >= 0 and starting_scout_id != 448:
        entry["startingScout"] = f"dat-unit-{starting_scout_id}"
    return entry


def tree_nodes(dat_path: Path, spec: dict[str, Any]) -> list[dict[str, Any]]:
    """Every node of the configured civilisation's own tech tree."""
    tree_path = dat_path.parent / "CivTechTrees" / spec["civilization"]["treeFile"]
    tree = json.loads(tree_path.read_text())
    return tree["civ_techs_buildings"] + tree["civ_techs_units"]


def initial_team_research_gates(dat, civ_index):
    """Initial Team Modify Technology readiness, within the owner-only 1v1 profile.

    Generic zero-time descendants are not necessarily enabled: normal startup
    research can disable them before a civ tree enables them for its team.
    Limit this adapter to the reviewed SetState/Ready form, not arbitrary18.
    """
    commands = [c for civ in dat.civs if civ.tech_tree_id >= 0
                for c in dat.effects[civ.tech_tree_id].effect_commands if c.type == 18]
    ready_commands = [c for c in commands if c.b == 12 and c.c == -1 and c.d == 1]
    targets = {int(c.a) for c in ready_commands}
    if not targets:
        return set(), set()
    disabled = set()
    for tech in dat.techs:
        if (tech.civ != -1 or tech.full_tech_mode != 0 or tech.required_tech_count != 0
                or tech.effect_id < 0 or any(r >= 0 for r in tech.required_techs)
                or any(l.location_id >= 0 or l.research_time != 0 for l in tech.research_locations)
                or any(c.flag and c.type >= 0 and c.amount > 0 for c in tech.resource_costs)):
            continue
        disabled.update(int(c.d) for c in dat.effects[tech.effect_id].effect_commands
                        if c.type == 102 and int(c.d) in targets)
    own = dat.effects[dat.civs[civ_index].tech_tree_id].effect_commands
    enabled = {int(c.a) for c in own if c.type == 18 and c.b == 12 and c.c == -1 and c.d == 1}
    if not enabled.issubset(disabled):
        raise ValueError(f'Team Modify Technology readiness without reviewed initial disable: {sorted(enabled - disabled)}')
    return disabled, enabled


def civilization_bonuses(dat, civ_index, entities, technologies, attribute_ids, *, scripted_effects=None):
    """Resolve only source-addressed bonuses and their complete prerequisite graph.

    IDs remain DAT IDs, including foreign/unsatisfied alternatives. Tree/team
    effects are not tech IDs: reserved negative nodes make them initial effects.
    No civilisation name, bonus value or farm-tech list is special-cased.
    """
    civ = dat.civs[civ_index]
    tree = dat.effects[civ.tech_tree_id].effect_commands
    modifiers = [*tree, *dat.effects[civ.team_bonus_id].effect_commands]
    time_overrides = {}
    disabled = {int(c.d) for c in tree if c.type == 102}
    ready = {int(c.a) for c in tree if c.type == 8 and c.b == 12 and c.d == 1}
    team_disabled, team_ready = initial_team_research_gates(dat, civ_index)
    ready.update(team_ready)
    unavailable_team_research = team_disabled - ready
    by_id = {t["techId"]: key for key, t in technologies.items()}
    buildings = {e["id"]: key for key, e in entities.items()
                 if e.get("category") == "building" and "skinOf" not in e}
    triggers = {}
    for uid, key in buildings.items():
        unit = civ.units[uid]
        if unit.building and unit.building.tech_id >= 0:
            triggers.setdefault(unit.building.tech_id, []).append(key)
        if unit.building:
            for annex in unit.building.annexes:
                child = civ.units[annex.unit_id] if annex.unit_id > 0 else None
                if child and child.building and child.building.tech_id >= 0:
                    owners = triggers.setdefault(child.building.tech_id, [])
                    if key not in owners:
                        owners.append(key)
        entities[key]["workRate"] = rounded(unit.bird.work_rate)
    # Tree research cost/time commands: c=0 sets, c=1 adds, c=2 multiplies. Unknown forms stay
    # in the provenance report instead of silently enabling free research.
    handled = {f"effect type {c.type}: a={c.a}, b={c.b}, c={c.c}, d={c.d}" for c in tree
               if c.type == 102 or c.type == EFFECT_ENABLE and c.b == 0
                or c.type == 8 and c.b == 12 and c.d == 1
                or c.type == 18 and int(c.a) in team_ready and c.b == 12 and c.c == -1 and c.d == 1}
    for c in modifiers:
        if c.type == 103 and c.c == 0:
            time_overrides[int(c.a)] = rounded(c.d)
        key = by_id.get(int(c.a))
        if key is None or c.type not in (101, 103) or c.c not in (0, 1, 2):
            continue
        tech = technologies[key]
        if c.type == 101 and int(c.b) in RESOURCE_NAMES:
            resource = RESOURCE_NAMES[int(c.b)]
            value = tech["cost"].get(resource, 0)
            tech["cost"][resource] = rounded(c.d if c.c == 0 else value + c.d if c.c == 1 else value * c.d)
        elif c.type == 103:
            value = tech["researchSeconds"]
            tech["researchSeconds"] = rounded(c.d if c.c == 0 else value + c.d if c.c == 1 else value * c.d)
        else:
            continue
        handled.add(f"effect type {c.type}: a={c.a}, b={c.b}, c={c.c}, d={c.d}")
    ids = set(by_id) | set(triggers) | set(time_overrides) | ready | {
        i for i, t in enumerate(dat.techs) if t.civ == civ_index
        and not any(l.location_id >= 0 for l in t.research_locations)
    }
    def include_prerequisites():
        pending = list(ids)
        while pending:
            for r in dat.techs[pending.pop()].required_techs:
                if r >= 0 and r not in ids:
                    ids.add(r)
                    pending.append(r)
    include_prerequisites()
    # Relevant generic automatic descendants are not necessarily prerequisites
    # of a public button. Arrowslits' 610/611 rows depend on paid tower upgrades
    # plus 608; retain their full count gates and foreign alternatives.
    decoded = {}
    descendants = {}
    for tid, tech in enumerate(dat.techs):
        if tech.civ != -1 or tid in ids or tid in unavailable_team_research or tech.effect_id < 0 \
                or any(l.location_id >= 0 or l.research_time > 0 for l in tech.research_locations):
            continue
        required = {r for r in tech.required_techs if r >= 0}
        if not required:
            continue
        decoded[tid] = effects_of(dat, tid, entities, attribute_ids, scripted_effects=scripted_effects)
        if decoded[tid][0]:
            descendants[tid] = required
    while True:
        added = {tid for tid, required in descendants.items() if tid not in ids and required & ids}
        if not added:
            break
        ids.update(added)
        include_prerequisites()
    nodes = {}
    for tid in sorted(ids):
        tech = dat.techs[tid]
        public = technologies.get(by_id.get(tid))
        automatic = not any(l.location_id >= 0 or time_overrides.get(tid, l.research_time) > 0 for l in tech.research_locations)
        # Teuton Murder Holes is zero-time but retains a200-food source price;
        # its owned civilisation help explicitly calls it free. The zero-time
        # bonus is automatic, not a paid instant button.
        free = public is not None and public["researchSeconds"] == 0
        effects, unmodelled, unreached = decoded[tid] if tid in decoded else effects_of(
            dat, tid, entities, attribute_ids, scripted_effects=scripted_effects)
        node = {
            "key": by_id.get(tid, f"automatic-{tid}"),
            "requiredTechs": [int(r) for r in tech.required_techs if r >= 0],
            "requiredTechCount": int(tech.required_tech_count),
            "automatic": automatic or free,
            "effects": [] if public else effects,
        }
        if tid in ready:
            # XS cAttrSetState=12 / cTechStateReady=1 enables research, not
            # cTechStateDone=3. Preserve paid research and its count gates.
            node["initialState"] = "ready"
            # A zero-time make-available row can name a venue (Champi Scout)
            # without being paid research. It is bookkeeping, not an upgrade.
            if not public and tech.effect_id >= 0 \
                    and all(c.type == EFFECT_ENABLE and c.b == 1
                            for c in dat.effects[tech.effect_id].effect_commands) \
                    and all(l.research_time == 0 for l in tech.research_locations) \
                    and not any(c.flag and c.amount > 0 for c in tech.resource_costs):
                node["automatic"] = True
        if tid in disabled or tid in unavailable_team_research or tech.civ not in (-1, civ_index):
            node["disabled"] = True
        if any(c.flag and c.type >= 0 and c.type not in RESOURCE_NAMES for c in tech.resource_costs):
            node["disabled"] = True  # live counter gates are outside this Briton implementation
        if tid in AGE_TECHS:
            node["age"] = AGE_TECHS.index(tid)
        if tid in triggers:
            node["triggeredByBuildings"] = sorted(triggers[tid])
        if free:
            node["researchedAt"] = buildings[public["researchedAt"]]
        if unmodelled or unreached:
            node["unmodelled"] = sorted(set(unmodelled + unreached))
        nodes[str(tid)] = node
    # Reciprocal type-102 automatic branches (Mongol HP with/without
    # Bloodlines) disable the alternative when they complete. Do not broaden
    # this to arbitrary runtime exclusions: e.g. generic117's Spies exclusion
    # needs a separate trigger audit. Unsupported commands remain unmodelled.
    exclusions = {tid: {int(c.d) for c in dat.effects[dat.techs[tid].effect_id].effect_commands
                        if c.type == 102} for tid in ids if dat.techs[tid].effect_id >= 0}
    for tid in sorted(ids):
        tech = dat.techs[tid]
        if tech.effect_id < 0:
            continue
        for command in dat.effects[tech.effect_id].effect_commands:
            target_id = int(command.d)
            target = nodes.get(str(target_id)) if command.type == 102 else None
            if target is None or target_id == tid or not nodes[str(tid)]['automatic'] \
                    or not target['automatic'] or tid not in exclusions.get(target_id, set()):
                continue
            target.setdefault('disabledByTechs', []).append(tid)
            reason = f"effect type {command.type}: a={command.a}, b={command.b}, c={command.c}, d={command.d}"
            node = nodes[str(tid)]
            if reason in node.get('unmodelled', []):
                node['unmodelled'].remove(reason)
    for tid, eid in [(-1, civ.tech_tree_id), (-2, civ.team_bonus_id)]:
        effects, unmodelled, unreached = effects_of(dat, 0, entities, attribute_ids,
                                                  effect_id=eid, scripted_effects=scripted_effects)
        if tid in (-1, -2):
            unreached = [r for r in unreached if r not in handled]
            # Tree modifiers above are already folded into the profile tables;
            # automatic-tech modifiers remain ordered runtime effects.
            effects = [e for e in effects if e.get("technologyId") not in by_id]
        nodes[str(tid)] = {"key": f"automatic-{tid}", "automatic": True,
                           "requiredTechs": [], "requiredTechCount": 0, "effects": effects,
                           "unmodelled": sorted(set(unmodelled + unreached))}
    return {"treeEffectId": civ.tech_tree_id, "teamEffectId": civ.team_bonus_id, "nodes": nodes}


def building_prerequisites(
    dat: DatFile,
    civ_index: int,
    entities: dict[str, Any],
    unavailable_buildings: set[int] | None = None,
) -> dict[str, list[list[str]]]:
    """Completed-building prerequisite clauses from DAT `EFFECT_ENABLE` techs (#405).

    `CivTechTrees/*.json` carries empty `"Prerequisite IDs"` on standard
    `Building` nodes because UI link arrows use `linkType: "BuildingTech"` while
    actual construction unlocking lives in automatic `(make avail)` technologies
    gated by shadow `unit.building.tech_id` triggers (`122` Barracks, `110` Mill,
    `1357` Settlement, `106` Blacksmith). Farm (`tech 216`) is included with
    Market under the same `tech 666` Mill-or-Settlement gate; legacy replays
    through match format 18 keep the recorded prerequisite-free construction.
    """
    civ = dat.civs[civ_index]
    tree = dat.effects[civ.tech_tree_id].effect_commands
    disabled = {int(c.d) for c in tree if c.type == 102}
    disabled_units = {int(c.a) for c in tree if c.type == EFFECT_ENABLE and c.b == 0}
    if unavailable_buildings:
        disabled_units |= set(unavailable_buildings)

    buildings = {
        e["id"]: key
        for key, e in entities.items()
        if e.get("category") == "building" and "skinOf" not in e
    }
    triggers: dict[int, list[str]] = {}
    for uid, key in buildings.items():
        unit = civ.units[uid]
        if unit and unit.building and unit.building.tech_id >= 0:
            triggers.setdefault(int(unit.building.tech_id), []).append(key)
        if unit and unit.building:
            for annex in unit.building.annexes:
                child = civ.units[annex.unit_id] if annex.unit_id > 0 else None
                if child and child.building and child.building.tech_id >= 0:
                    owners = triggers.setdefault(int(child.building.tech_id), [])
                    if key not in owners:
                        owners.append(key)

    def normalize_cnf(clauses: list[frozenset[str]]) -> list[frozenset[str]]:
        unique = sorted(set(clauses), key=lambda c: (len(c), sorted(c)))
        out: list[frozenset[str]] = []
        for clause in unique:
            if not any(existing <= clause for existing in out):
                out.append(clause)
        return out

    def conjoin(a: list[frozenset[str]], b: list[frozenset[str]]) -> list[frozenset[str]]:
        return normalize_cnf([*a, *b])

    def disjoin(a: list[frozenset[str]], b: list[frozenset[str]]) -> list[frozenset[str]]:
        if not a or not b:
            return []
        return normalize_cnf([ca | cb for ca in a for cb in b])

    def solve_tech(tid: int, seen: frozenset[int] = frozenset()) -> list[frozenset[str]] | None:
        if tid in seen or tid < 0 or tid >= len(dat.techs):
            return None
        tech = dat.techs[tid]
        if tid in disabled or tech.civ not in (-1, civ_index):
            return None
        if tid in AGE_TECHS:
            return []
        if tid in triggers:
            avail = [
                k for k in triggers[tid]
                if (entities[k].get("availabilityId") or entities[k]["id"]) not in disabled_units
            ]
            return [frozenset(avail)] if avail else None
        is_paid = any(loc.location_id >= 0 or loc.research_time > 0 for loc in tech.research_locations)
        if is_paid:
            return None
        reqs = [int(r) for r in tech.required_techs if r >= 0]
        need = int(tech.required_tech_count)
        if need <= 0:
            return [] if not reqs else None
        next_seen = seen | {tid}
        sub_results = [r for r in (solve_tech(sub, next_seen) for sub in reqs) if r is not None]
        if len(sub_results) < need:
            return None
        combined: list[frozenset[str]] | None = None
        for combo in itertools.combinations(sub_results, need):
            conj: list[frozenset[str]] = []
            for item in combo:
                conj = conjoin(conj, item)
            combined = conj if combined is None else disjoin(combined, conj)
            if combined == []:
                return []
        return combined

    result: dict[str, list[list[str]]] = {}
    for key, e in sorted(entities.items()):
        if e.get("category") != "building" or "skinOf" in e:
            continue
        check_uid = e.get("availabilityId") or e["id"]
        if check_uid in disabled_units:
            continue
        unit = civ.units[check_uid]
        if unit is None or unit.enabled:
            continue
        enable_tids = [
            tid for tid, tech in enumerate(dat.techs)
            if tech.effect_id is not None and 0 <= tech.effect_id < len(dat.effects)
            and any(
                c.type == EFFECT_ENABLE and int(c.a) == check_uid and int(c.b) == 1
                for c in dat.effects[tech.effect_id].effect_commands
            )
        ]
        if not enable_tids:
            continue
        combined: list[frozenset[str]] | None = None
        for tid in enable_tids:
            solved = solve_tech(tid)
            if solved is not None:
                combined = solved if combined is None else disjoin(combined, solved)
        if combined:
            result[key] = [sorted(clause) for clause in combined]
    return result


def technologies_from_tree(
    dat: DatFile,
    dat_path: Path,
    spec: dict[str, Any],
    entities: dict[str, Any],
    civilization: dict[str, Any],
    hashes: dict[str, str],
    attribute_ids: dict[str, int],
    strings: Strings | None = None,
) -> tuple[dict[str, Any], list[dict[str, str]]]:
    """Every technology the civilisation's tree offers that this game can hold.

    The tree is the list, not a hand-written one: a `Research` node names the
    technology, the building it happens at and the age it appears in. A node is
    taken when the civilisation has it, when its building is a building we
    import, and when at least one of its effect commands lands on an entity we
    have. Anything left out is returned with the reason.
    """
    buildings = {
        entity["id"]: key
        for key, entity in entities.items()
        if entity.get("category") == "building" and "id" in entity
    }
    units = {
        entity["id"]: key
        for key, entity in entities.items()
        if entity.get("category") in ("unit", "animal", "building") and "id" in entity
        and "skinOf" not in entity and not key.endswith("-y")
    }
    keep: dict[str, Any] = {}
    skipped: list[dict[str, str]] = []
    nodes = tree_nodes(dat_path, spec)
    disabled_techs = {int(c.d) for c in dat.effects[dat.civs[spec["civIndex"]].tech_tree_id].effect_commands
                      if c.type == 102}
    research_types = ('Research', 'UniqueTech', 'RegionalTech')
    research_ids = {int(n["Node ID"]) for n in nodes if n.get("Node Type") in research_types}
    scripted_effects = {}
    scripted_exclusions = {}
    if any(n.get('Node ID') == 463 and n.get('Node Status') != 'NotAvailable' for n in nodes):
        from scripted_effects import infantry_loot
        scripted_effects[5] = infantry_loot(dat_path.parent.parent, hashes)
    if any(n.get('Node ID') == 28 and n.get('Node Status') != 'NotAvailable' for n in nodes):
        from scripted_effects import healing_aura, UnsupportedBimaristanMask, deferred_script_exclusion
        try:
            scripted_effects[7] = healing_aura(dat_path.parent.parent, hashes)
        except UnsupportedBimaristanMask as error:
            scripted_exclusions[28] = deferred_script_exclusion(
                civilization['key'], spec['civIndex'], 28, dat.techs[28].civ, dat.techs[28].effect_id, error,
                commands=dat.effects[28].effect_commands)
            print(scripted_exclusions[28], file=sys.stderr)
    if any(n.get('Node ID') == 482 and n.get('Node Status') != 'NotAvailable' for n in nodes):
        from scripted_effects import stronghold_aura
        scripted_effects[8] = stronghold_aura(dat_path.parent.parent, hashes)
    for node in nodes:
        # A `UnitUpgrade` node is a technology too -- it just replaces one unit
        # with another rather than adding to it, and the tree names the
        # technology that does it separately from the unit it produces. A
        # civilisation's unique unit takes the same shape: the Elite Longbowman
        # is a `UniqueUnit` node carrying a `Trigger Tech ID`, where the plain
        # Longbowman is a `UniqueUnit` with none because it simply exists.
        # Some owned upgrade rows (Elite Cannon Galleon691) omit Node Type.
        # Their linked unit plus trigger still identify the paid upgrade.
        upgrade = (node.get("Node Type") in ("UnitUpgrade", "UniqueUnit", "RegionalUnit")
                   or ("Node Type" not in node and node.get("Use Type") == "Unit" and "Link ID" in node)) \
                  and node.get("Trigger Tech ID")
        if node.get("Node Type") not in research_types and not upgrade:
            continue
        name = node["Name"]
        tech_id = int(node["Trigger Tech ID"]) if upgrade else int(node["Node ID"])
        if upgrade and tech_id in research_ids:
            continue  # one shared Warships button, not three identical upgrades
        if node["Node Status"] == "NotAvailable":
            skipped.append({"name": name, "techId": tech_id,
                            "reason": f"the {civilization['name']} do not have it"})
            continue
        if tech_id in scripted_exclusions:
            skipped.append({'name': name, 'techId': tech_id, 'reason': scripted_exclusions[tech_id]})
            continue
        building = buildings.get(int(node["Building ID"]))
        if building is None:
            skipped.append({"name": name, "techId": tech_id,
                            "reason": f"researched at DAT unit {node['Building ID']}, not imported"})
            continue
        # A tree node the DAT gives nowhere to research (the Fast Fire Ship's
        # locations are all -1) or nothing to do (the Galleon's effect is -1)
        # is listed but not offered.
        tech = dat.techs[tech_id]
        # Some RegionalUnit roots carry a Trigger Tech ID for an enable-only
        # row, not an upgrade button (e.g. Champi Scout1350).
        if tech.effect_id >= 0 and dat.effects[tech.effect_id].effect_commands \
                and all(c.type == EFFECT_ENABLE and c.b == 1
                        for c in dat.effects[tech.effect_id].effect_commands):
            continue
        if not any(l.location_id >= 0 for l in tech.research_locations):
            if {int(r) for r in tech.required_techs if r >= 0}.issubset(research_ids):
                continue  # automatic child of a research button below
            skipped.append({"name": name, "techId": tech_id,
                            "reason": "the DAT gives it no research location or no effect"})
            continue
        entry = technology_entry(
            dat, {"techId": tech_id, "entities": entities, "scriptedEffects": scripted_effects,
                  "researchLocationId": int(node["Building ID"])}, hashes, attribute_ids, strings
        )
        commands = list(dat.effects[tech.effect_id].effect_commands) if tech.effect_id >= 0 else []
        # Heavy Warships (35) has no effect itself: automatic technologies
        # 911 and 246, whose sole prerequisite is 35, upgrade its ships.
        for child_id, child in enumerate(dat.techs):
            if child.effect_id >= 0 and child.civ in (-1, spec["civIndex"]) \
                    and child_id not in disabled_techs \
                    and not any(l.location_id >= 0 for l in child.research_locations) \
                    and child.required_tech_count == 1 \
                    and {int(r) for r in child.required_techs if r >= 0} == {tech_id}:
                commands.extend(dat.effects[child.effect_id].effect_commands)
        becomes = [
            {"from": units[int(c.a)], "to": units[int(c.b)]}
            for c in commands
            if c.type == EFFECT_UPGRADE_UNIT
            and int(c.a) in units and int(c.b) in units
        ]
        if upgrade and not becomes:
            missing = units.get(int(node.get("Link ID", -1)), f"unit {node['Node ID']}")
            skipped.append({"name": name, "techId": tech_id,
                            "reason": f"upgrades to a unit that is not imported ({missing})"})
            continue
        if becomes:
            entry["upgrades"] = becomes
        if not entry.get("effects") and "grantsAge" not in entry and not entry.get("upgrades"):
            # Say what it was actually asking for. "None of its effects reach
            # anything imported" is true of twenty technologies and tells the
            # next reader nothing about which twenty or why.
            wanted = entry.get("_unreached") or []
            detail = "; ".join(wanted[:4]) if wanted else "it changes no attribute at all"
            if len(wanted) > 4:
                detail += f"; and {len(wanted) - 4} more"
            skipped.append({"name": name, "techId": tech_id,
                            "reason": f"none of its effects reach anything imported ({detail})"})
            continue
        entry.pop("_unreached", None)
        # The tree's own name keys the technology; the reference's display
        # name, where the strings file has one, is what the panel shows.
        entry["name"] = entry.get("text", {}).get("name", name)
        keep[slug(name)] = entry

    # A second pass for prerequisites, now that the set is known. The DAT lists
    # each technology's requirements as technology ids -- Iron Casting needs
    # Forging, Hand Cart needs Wheelbarrow -- alongside the age technology and
    # some bookkeeping nodes that are not researchable at all ("Shadow Node+
    # for Age Four"). Only the ones this game offers become requirements; the
    # age is already a field of its own.
    by_tech_id = {entry["techId"]: key for key, entry in keep.items()}
    for key, entry in keep.items():
        required = [
            by_tech_id[int(other)]
            for other in dat.techs[entry["techId"]].required_techs
            if int(other) >= 0 and int(other) in by_tech_id
            and by_tech_id[int(other)] != key
            and int(other) not in AGE_TECHS
        ]
        if required:
            entry["requires"] = sorted(required)
    skipped.sort(key=lambda row: row["name"])
    return keep, skipped


#: `water_def.json`'s per-class rows, by the DAT's `is_water` flag.
WATER_CLASSES = {4: "shallow", 1: "normal", 2: "deep", 8: "walkable"}


def terrain_entry(
    dat: DatFile, terrain_id: int, palette: list[tuple[int, int, int]] | None = None,
    decoration_keys: dict[int, str] | None = None,
) -> dict[str, Any]:
    """Texture name, tile span, and minimap color for one DAT terrain slot."""
    terrain = dat.terrain_block.terrains[terrain_id]
    if not terrain.name_2:
        raise ValueError(f"terrain {terrain_id} has no texture name")
    width, height = terrain.terrain_dimensions
    # `colors` is three *indices* into the game palette, not an RGB triple:
    # the minimap's shade for a tile sloping up, lying flat, and sloping
    # down. Read raw, grass came out (55, 236, 54), which is green by luck,
    # and water (19, 19, 19), which is black by the same luck the other way.
    # Read as the first entry, grass was the up-slope highlight (0, 169, 0),
    # which issue #80 reported as too bright: DE's own minimap draws flat
    # grass at (51, 149, 39), the middle entry to within the screenshot's
    # rounding, and open sea at the middle entry of `Water, Medium` the same
    # way. Flat ground is what a board here mostly is.
    shades = [list(palette[index]) for index in terrain.colors] if palette else None
    minimap = shades[1] if shades else list(terrain.colors)
    return {
        "terrainId": terrain_id,
        "scatter": [
            {"unitId": unit_id, "density": terrain.terrain_unit_density[i],
             "maskedDensity": terrain.terrain_unit_masked_density[i],
             "centered": bool(terrain.terrain_unit_centering[i]),
             **({"key": decoration_keys[unit_id]} if decoration_keys and unit_id in decoration_keys else {})}
            for i, unit_id in enumerate(terrain.terrain_unit_id[:terrain.number_of_terrain_units_used])
            if unit_id >= 0
        ],
        "soundEvent": terrain.wwise_sound_id & 0xFFFFFFFF,
        "name": terrain.name,
        "texture": terrain.name_2,
        # Tiles covered by one repeat of the texture, so the view can lay it out
        # at the authored scale instead of guessing a tiling rate.
        "dimensions": [width, height],
        # Which terrain wins where two meet, and which family of blend masks
        # the edge is drawn with: the higher priority is painted over its
        # neighbour. Both are the DAT's own fields.
        "blendPriority": terrain.blend_priority,
        "blendType": terrain.blend_type,
        "minimapColor": minimap,
        # Up-slope, flat, down-slope, for a minimap that shades relief.
        "minimapShades": shades,
        # Which of a water preset's classes the surface takes over it: the
        # DAT's `is_water` is 4 for shallow water, 1 for medium, 2 for deep,
        # 8 for walkable shallows, 16 for beach and 32 for land. Nothing
        # carries the presets' `ocean` class: `Deep Ocean` is 2 like `Deep`.
        "waterClass": WATER_CLASSES.get(terrain.is_water),
        # The irregular mask `TerrainBlend_ps` gates this terrain by where it
        # is drawn over a neighbour (`g_MaskTexture`, sampled at the tile's
        # own uv): a file in `terrain/masks`, or nothing for a terrain that
        # names none.
        "overlayMask": terrain.overlay_mask_name or None,
    }



#: The water presets a board can roll, by `water_def.json` index: 0 is the
#: engine's default (Islands names none), 3 "Calm" and 6 "Dimmed" are what
#: Arabia's `WATER_POND` rolls between (includes/water_preset.inc, 65/35).
WATER_PRESETS = (0, 3, 6)


def shadow_profile(dat_path: Path, hashes: dict[str, str]) -> dict[str, Any]:
    """Default shadow settings read by CombineTerrainSpriteSMP. Per-biome
    colour grading is not yet rendered; preserve the Default profile here."""
    tail = Path("resources/_common/terrain/colorcorrection_json/colorcorrection.json")
    candidates = [depot_root() / "depot_813782" / tail] + [
        parent / "depot_813782" / tail for parent in dat_path.parents
    ]
    for path in candidates:
        if path.is_file():
            hashes["terrain/colorcorrection.json"] = sha256(path)
            profile = next(p for p in json.loads(path.read_text())["correction_types"] if p["name"] == "Default")
            return {"profile": profile["name"], "strength": profile["shadow_strength"], "color": profile["shadow_color"]}
    return {}


def water_presets(dat_path: Path, hashes: dict[str, str]) -> dict[str, Any]:
    """DE renders water through a shader, not a tile: `water_def.json`
    beside the terrain names, per preset, a normal map and its drift, a sky
    dome to reflect, a sea-floor texture and its intensity, the sun and the
    colours. The three presets the shipped maps roll are carried whole;
    the textures are converted by the atlas step."""
    # The DAT depot and the terrain depot are different depots; the water
    # definition lives beside the terrain textures, in 813782.
    tail = Path("resources/_common/terrain/water_json/water_def.json")
    candidates = [depot_root() / "depot_813782" / tail] + [
        parent / "depot_813782" / tail for parent in dat_path.parents
    ]
    for candidate in candidates:
        if candidate.is_file():
            path = candidate
            break
    else:
        return {}
    hashes["terrain/water_def.json"] = sha256(path)
    types = json.loads(path.read_text())["water_types"]
    presets: dict[str, Any] = {}
    for index in WATER_PRESETS:
        entry = types[index]
        normal = entry["water_normals_def"][0]
        presets[str(index)] = {
            "name": entry["water_type_name"],
            # Texture paths as the file spells them, resolved by the atlas step.
            "normal": normal["normalFileName"].replace("\\", "/"),
            "normalVelocity": [normal["velocity_min"], normal["velocity_max"]],
            "normalDirection": [normal["direction_min"], normal["direction_max"]],
            "normalAzimuth": normal["azimuth"],
            "normalScale": normal["scale"],
            "sky": entry["water_sky_texture"].replace("\\", "/"),
            "seaFloor": entry["sea_floor_texture"].replace("\\", "/"),
            "sunDirection": entry["sun_direction"],
            "sunColor": entry["sun_color"],
            "skyColor": entry["sky_color"],
            "waterColor": entry["water_color"],
            "seaFloorIntensity": entry["sea_floor_intensity"],
            "skyIntensity": entry["sky_intensity"],
            "skyRotation": entry["sky_rotation"],
            "skyScale": entry["sky_scale"],
            "specularIntensity": entry["specular_intensity"],
            "specularPower": entry["specular_power"],
            "mapScale": entry["map_scale"],
            "seaFloorScale": entry["sea_floor_scale"],
            "waveAnimationSpeed": entry["wave_animation_speed"],
            "waveRepeatLength": entry["wave_repeat_length"],
            "waveAmplitude": entry["wave_amplitude"],
            # Per water class: how much sky it reflects and how opaque it is
            # over the floor, 0..255.
            "types": {
                kind["name"]: {"reflectivity": kind["reflectivity"], "opacity": kind["opacity"]}
                for kind in entry["water_types_def"]
            },
        }
    return presets


def terrain_restrictions(
    dat: DatFile, rows: set[int], terrain_ids: list[int]
) -> dict[str, list[int]]:
    """For each row of `terrain_restrictions` something imported obeys, the
    shipped terrain ids it may stand on -- the DAT's own passability table,
    cut down to the terrains the board can hold. A nonzero multiplier is
    passable; the multiplier itself (a damage factor) is not modelled."""
    return {
        str(row): [
            terrain_id for terrain_id in terrain_ids
            if dat.terrain_restrictions[row].passable_buildable_dmg_multiplier[terrain_id] != 0
        ]
        for row in sorted(rows)
    }


def ages_of(dat_path: Path, strings: Strings | None) -> list[dict[str, Any]]:
    """The base era's ages: name (from the string table) and shield material.

    `eras.json` lists each age's `NameId` (4201 "Dark Age" ...) and
    `ShieldMaterialName` (`ShieldDarkAge` ...); the panel's `AgeUp` button
    draws the material `ButtonsShieldDark-AgeNormal`, which is that name
    spelled the way the material table spells it.
    """
    path = dat_path.parent / "eras.json"
    if not path.is_file():
        return []
    base = next((era for era in json.loads(path.read_text()) if era.get("Name") == "base"), None)
    ages: list[dict[str, Any]] = []
    for age in (base or {}).get("Ages", []):
        if "ShieldMaterialName" not in age:
            continue
        entry: dict[str, Any] = {"shield": age["ShieldMaterialName"]}
        if strings and age.get("NameId") in strings:
            entry["name"] = strings[age["NameId"]]
        ages.append(entry)
    return ages


def skin_chances(dat_path: Path, entities: dict[str, Any], hashes: dict[str, str]) -> None:
    """How often a skin is drawn instead of the unit it skins.

    `objreplacement.json` sits beside the DAT and states it per unit: the
    villager (83) is replaced by the female villager (293) with `chance` 50,
    and she by him with the same. Only the base unit has a row -- a trained
    villager is unit 83 -- so the chance lands on the skin of the base unit,
    and the task variants of the same `skin` family follow it in the view.
    """
    path = dat_path.parent / "objreplacement.json"
    if not path.is_file():
        return
    hashes["objreplacement.json"] = sha256(path)
    replaced_by: dict[int, int] = {}
    for row in json.loads(path.read_text()).get("objects", []):
        override = row.get("object_override", {})
        # Only a chance-driven row is a skin; the rest of the file swaps a
        # building for another under a technology or a civilisation attribute.
        if "replacement_object" in override and "chance" in override:
            replaced_by[override["replacement_object"]] = override["chance"]
    for entity in entities.values():
        if "skinOf" in entity and entity["id"] in replaced_by:
            entity["chance"] = replaced_by[entity["id"]]


def import_drop_sites(
    dat_path: Path, civ_units: Any, entities: dict[str, Any], hashes: dict[str, str],
) -> None:
    """Intersect worker DAT sites with dropsites.json's worker/target rows.

    The base villager's sites are not the lumberjack's or fisher's. Keep the
    raw DAT list for provenance; gather.dropSites is the modelled intersection.
    Farms appear in the JSON but not in the farmer's DAT return-site list.
    """
    path = dat_path.parent / "dropsites.json"
    rows = json.loads(path.read_text())["drop_site_list"]
    hashes["dropsites.json"] = sha256(path)
    resources = {**RESOURCE_NAMES, 15: "food", 16: "food"}  # XS Meat/Berries -> food stockpile
    buildings = {e["id"]: e for e in entities.values() if e.get("category") == "building"}
    # Task targets include Gaia-only resources: their slots in a player's unit
    # table may be absent. The already extracted entity has the correct origin.
    target_classes = {e["id"]: e["class"] for e in entities.values() if "id" in e and "class" in e}
    accepted: dict[int, set[str]] = {index: set() for index in buildings}
    for index, building in buildings.items():
        building["acceptsLivestock"] = any(row["building_id"] == index and row.get("accepts_livestock", False) for row in rows)
    for worker in entities.values():
        gather = worker.get("gather")
        if not gather:
            continue
        unit = civ_units[worker["id"]]
        classes: set[int] = set()
        for task in unit.bird.tasks:
            if task.action_type != gather["task"]["actionType"]:
                continue
            resource = resources.get(task.resource_out if task.resource_out >= 0 else task.resource_in)
            if resource != gather["resource"]:
                continue
            if task.class_id >= 0:
                classes.add(task.class_id)
            if task.unit_id in target_classes:
                classes.add(target_classes[task.unit_id])
            elif task.unit_id >= 0 and civ_units[task.unit_id] is not None:
                classes.add(civ_units[task.unit_id].class_)
        sites: set[int] = set()
        for row in rows:
            index = row["building_id"]
            if index not in buildings or index not in worker.get("dropSites", []):
                continue
            if "worker_object_group" in row and row["worker_object_group"] != worker["class"]:
                continue
            if "worker_object_list" in row and worker["id"] not in row["worker_object_list"]:
                continue
            if not any(target.get("object_group") in classes
                       and resources.get(target.get("attribute_type")) == gather["resource"]
                       for target in row["target_list"]):
                continue
            sites.add(index)
            accepted[index].add(gather["resource"])
        gather["dropSites"] = sorted(sites)
    for index, building in buildings.items():
        building["accepts"] = [resource for resource in ("food", "wood", "gold", "stone") if resource in accepted[index]]


def focused_import_blockers(civ_key, bonuses):
    """Do not ship newly encountered activation semantics for the focused roster."""
    if civ_key not in ('britons', 'incas'):
        return []
    blockers = [f'{civ_key}: DAT tree effect{bonuses["treeEffectId"]}: {reason}; '
            'technology activation/recipient semantics are not implemented. '
            'Build185872 Inca llama tech730 changed from team cost/time grants to '
            'tree command18 with zero-cost/zero-time research; implementation decision required'
            for reason in bonuses['nodes'].get('-1', {}).get('unmodelled', [])
            if reason.startswith('effect type 18:')]
    return blockers


def focused_roster_blockers(catalogue):
    blockers = []
    for key in ('britons', 'incas'):
        row = catalogue.get(key, {})
        missing = [uid for uid in row.get('missingRoster', [])
                   if not (key == 'britons' and uid in (2700, 2701))]
        if missing:
            names = {n['Node ID']: n.get('Name', '') for n in row.get('roster', [])}
            blockers.append(f'{key}: focused source roster is not imported: '
                            + ', '.join(f'{uid} {names.get(uid, "")}' for uid in missing)
                            + '; source roster implementation decision required')
    return blockers


def deferred_roster_exclusions(catalogue):
    row = catalogue.get('britons', {})
    names = {n['Node ID']: n.get('Name', '') for n in row.get('roster', [])}
    exclusions = [{'unitId': uid, 'name': names.get(uid, ''), 'issue': 331,
                   'reason': 'owner-deferred Britons roster #331; not available in this implementation'}
                  for uid in row.get('missingRoster', []) if uid in (2700, 2701)]
    if exclusions:
        row['deferredExclusions'] = exclusions
        for entry in exclusions:
            print(f"deferred-civ exclusion #331: Britons unit{entry['unitId']} {entry['name']}", file=sys.stderr)
    return exclusions


def extract(
    dat_path: Path,
    graphics_dir: Path,
    palettes_dir: Path,
    spec: dict[str, Any],
    source: dict[str, Any],
    strings_path: Path | None = None,
    uhd_dir: Path | None = None,
    _dat: DatFile | None = None,
    _sld_hashes: dict[Path, str] | None = None,
    _inventory_only: bool = False,
) -> dict[str, Any]:
    """Everything the game reads off the owned data, as `content.json`.

    `uhd_dir` is the Enhanced Graphics Pack's graphics directory when that
    depot is downloaded: every animation whose `_x2` twin it holds is then
    sourced from the pack at scale 2 (issue #151).
    """
    if spec.get("naval"):
        from naval import specs
        keys = {e["key"] for e in spec["entities"]}
        spec = {**spec, "entities": [*spec["entities"], *(e for e in specs() if e["key"] not in keys)]}
    if spec.get("buildingRoster"):
        from buildings import building_specs
        keys = {e["key"] for e in spec["entities"]}
        spec = {**spec, "entities": [*spec["entities"], *(e for e in building_specs() if e["key"] not in keys)]}
    dat = _dat if _dat is not None else DatFile.parse(dat_path)
    # Terrain trees remain authoritative resources. Only zero-collision Gaia
    # scenery becomes view-only decoration; keep all source rows in terrain.
    decoration_keys = {e["unitId"]: e["key"] for e in spec["entities"]
                       if e.get("civ") == "gaia" and e.get("category") == "decoration"}
    terrain_specs = []
    for slot in spec.get("terrain", {}).values():
        terrain = dat.terrain_block.terrains[slot["terrainId"]]
        for unit_id in terrain.terrain_unit_id[:terrain.number_of_terrain_units_used]:
            if unit_id < 0 or unit_id in decoration_keys:
                continue
            unit = dat.civs[spec["gaiaIndex"]].units[unit_id]
            if unit is None or unit.class_ != 14 or unit.obstruction_class != 0 or any(
                (unit.collision_size_x, unit.collision_size_y, unit.collision_size_z)
            ):
                continue
            key = f"terrain-plant-{unit_id}"
            decoration_keys[unit_id] = key
            terrain_specs.append({"key": key, "unitId": unit_id, "civ": "gaia", "category": "decoration",
                                  "animations": {"idle": {"slot": "standing"}}})
    spec = {**spec, "entities": [*spec["entities"], *terrain_specs]}
    from civilization_profiles import shared_combat_specs
    spec = {**spec, "entities": [*spec["entities"], *shared_combat_specs(dat, spec)]}
    graphics = Graphics.of(graphics_dir, uhd_dir)
    hashes = _SourceHashes(_sld_hashes)
    hashes["dat"] = sha256(dat_path)
    constants_path = dat_path.parent.parent / "xs/Constants.xs"
    attribute_ids = player_attribute_ids(constants_path.read_text(encoding="utf-8-sig"))
    # Missing from Constants.xs's named subset, but conversion tasks reference
    # this gate and owned localization15029 calls it Enable Siege Conversion.
    attribute_ids["resource-29"] = 29
    # Localization15069 names Farm Food Multiplier, also absent from XS.
    attribute_ids["resource-69"] = 69
    hashes["xs/Constants.xs"] = sha256(constants_path)
    attributes = player_attributes(dat.civs[spec["civIndex"]].resources, attribute_ids)
    if not SUPPORTED_PLAYER_ATTRIBUTES.issubset(attributes):
        raise ValueError("Constants.xs: missing supported player attributes")
    strings: Strings | None = None
    if strings_path is not None and strings_path.is_file():
        strings = read_strings(strings_path)
        hashes["strings"] = sha256(strings_path)
    # The reviewed XS spawn is a hidden automatic technology, not a public
    # tech-tree button. Its animals need shared Gaia rules/art just like sheep
    # (including after capture), regardless of which side receives the grant.
    scripted_spawns = {}
    if any(c.type == 1 and c.a == 33 and c.b == 0 and c.d == 1
           for effect in dat.effects for c in effect.effect_commands):
        from scripted_effects import free_llama
        scripted_spawns[1] = free_llama(dat_path.parent.parent, hashes)
        known = {e['unitId'] for e in spec['entities']}
        animals = []
        for uid in scripted_spawns[1]['unitIds']:
            if dat.civs[spec['gaiaIndex']].units[uid].class_ != 58:
                raise ValueError(f'EffectFunction1 animal {uid} is no longer a herdable')
            if uid not in known:
                animals.append({'key': f'dat-unit-{uid}', 'unitId': uid, 'civ': 'gaia', 'category': 'animal',
                                'animations': {name: {'slot': slot} for name, slot in
                                    [('idle', 'standing'), ('walk', 'walking'), ('death', 'dying'), ('decay', 'dead')]}})
        spec = {**spec, 'entities': [*spec['entities'], *animals]}
    entities: dict[str, Any] = {}
    for entity_spec in spec["entities"]:
        civ_index = spec["gaiaIndex"] if entity_spec.get("civ") == "gaia" else spec["civIndex"]
        entities[entity_spec["key"]] = extract_entity(
            dat, dat.civs[civ_index].units, entity_spec, graphics, hashes, strings
        )
    for effect_spec in spec.get("effects", []):
        entities[effect_spec["key"]] = effect_entry(dat, graphics, effect_spec, hashes)
    from buildings import age_stat_baselines
    age_stat_baselines(dat, spec["civIndex"], entities, age_variants)
    if "fish-trap" in entities:
        entities["fish-trap"]["foodAmount"] = rounded(dat.civs[spec["civIndex"]].resources[88])
    import_drop_sites(dat_path, dat.civs[spec["civIndex"]].units, entities, hashes)
    # The particle definitions the buildings' fires name, from the directory
    # beside the DAT's.
    flame_names = {
        flame["effect"]
        for entity in entities.values()
        for stages in entity.get("damageStages", {}).values()
        for stage in stages
        for flame in stage["flames"]
    }
    flame_names.update(e["particleEffect"] for e in entities.values() if "particleEffect" in e)
    flame_names.update(e["deathEffect"] for e in entities.values() if "deathEffect" in e)
    flame_names.update(e["impactEffect"] for e in entities.values() if "impactEffect" in e)
    flame_names.update(e["spawnEffect"] for e in entities.values() if "spawnEffect" in e)
    flame_names.update(e["researchingEffect"] for e in entities.values() if "researchingEffect" in e)
    flame_names.update(e["researchCompleteEffect"] for e in entities.values() if "researchCompleteEffect" in e)
    flame_names.update(e["constructionEffect"] for e in entities.values() if "constructionEffect" in e)
    # The standing buildings' own effects (#441): the blacksmith's chimney
    # smoke, the dock's gulls. Their flipbooks publish with the fires'.
    flame_names.update(
        emitter["effect"]
        for entity in entities.values()
        for emitters in entity.get("ambientParticles", {}).values()
        for emitter in emitters
    )
    flame_names.update(FEEDBACK_PARTICLES)
    particles = particle_effects(dat_path.parent.parent / "particles", flame_names, hashes)
    for entity in entities.values():
        if "fireCharge" in entity:
            projectile = entity["fireCharge"]["projectile"]
            projectile["impactSeconds"] = max(particles[projectile["impactEffect"]]["cycleSeconds"])
        if "deathEffect" in entity:
            entity["deathSeconds"] = max(entity.get("deathSeconds", 0),
                                         max(particles[entity["deathEffect"]]["cycleSeconds"]))
    skin_chances(dat_path, entities, hashes)
    civilization = civilization_entry(dat, dat_path, spec, hashes, strings)
    building_nodes = {int(n["Node ID"]) for n in tree_nodes(dat_path, spec) if n.get("Use Type") == "Building"}
    for entity in entities.values():
        head = entity.get("build", {}).get("sourceId")
        if entity.get("category") == "building" and entity["id"] not in building_nodes and head in building_nodes:
            entity.setdefault("availabilityId", head)
    technologies, skipped_technologies = technologies_from_tree(
        dat, dat_path, spec, entities, civilization, hashes, attribute_ids, strings
    )
    bonuses = civilization_bonuses(dat, spec["civIndex"], entities, technologies, attribute_ids,
                                   scripted_effects=scripted_spawns)
    unavailable_buildings = set(civilization["unavailable"]["buildings"])
    for key, clauses in building_prerequisites(dat, spec["civIndex"], entities, unavailable_buildings).items():
        entities[key]["requiresBuildings"] = clauses
    blockers = focused_import_blockers(civilization['key'], bonuses)
    if blockers and not _inventory_only:
        raise ValueError('; '.join(blockers))
    by_tech_id = {value["techId"]: key for key, value in technologies.items()}
    by_unit_id = {value["id"]: value for value in entities.values() if value.get("category") in ("unit", "building")}
    # Explicit replacements inherit their tree node's age/requirements.
    # Construction heads do not: early TC replacement has a separate count gate.
    by_unit_id.update({row["treeUnitId"]: entities[row["key"]] for row in spec["entities"] if "treeUnitId" in row})
    for node in tree_nodes(dat_path, spec):
        if node.get("Use Type") not in ("Unit", "Building"):
            continue
        entity = by_unit_id.get(int(node["Node ID"]))
        if entity is None:
            continue
        entity["age"] = int(node["Age ID"]) - 1
        if node.get("Node Type") in ("Unit", "UniqueUnit") or node.get("Use Type") == "Building":
            # Tree JSON pads prerequisite slots with zero; DAT tech slots use -1.
            requires = [by_tech_id.get(i, f"dat-tech-{i}") for i in node.get("Prerequisite IDs", []) if i > 0]
            if requires:
                entity["requires"] = requires
    palette_path = palettes_dir / "original.pal"
    palette = read_jasc_pal(palette_path) if palette_path.is_file() else None
    # An animation drawn through one of the engine's alpha palettes: the
    # underwater school of a fish takes `n_alpha_underwater.palx`, whose
    # `$ALPHA` header (86 of 255) is how far under the surface it reads.
    # Which graphics take it is the engine's convention for its "(Underwater)"
    # deltas, so the spec names the palette on the animation.
    for entity_spec in spec["entities"]:
        for name, animation in entity_spec["animations"].items():
            if "alphaPalette" not in animation:
                continue
            palx = palettes_dir / animation["alphaPalette"]
            hashes[f"palettes/{palx.name}"] = sha256(palx)
            entities[entity_spec["key"]]["animations"][name]["alpha"] = palx_alpha(palx)
    for entity in entities.values():
        for animation in entity["animations"].values():
            if "alphaPalette" in animation:
                palx = palettes_dir / animation.pop("alphaPalette")
                hashes[f"palettes/{palx.name}"] = sha256(palx)
                animation["alpha"] = palx_alpha(palx)
    # A gaia object's own minimap dot, where the DAT gives one: gold (255,
    # 199, 0), stone (145, 145, 145), the huntables, herdables, fish and
    # bushes (165, 196, 108), the relic white -- each a palette index, and
    # what DE's own minimap draws them in. Trees are 0, black, and DE draws
    # them anyway, so the minimap keeps its own wood.
    if palette:
        for entity_spec in spec["entities"]:
            civ_index = spec["gaiaIndex"] if entity_spec.get("civ") == "gaia" else spec["civIndex"]
            unit = dat.civs[civ_index].units[entity_spec["unitId"]]
            if unit is not None and unit.minimap_color:
                entities[entity_spec["key"]]["minimapColor"] = list(palette[unit.minimap_color % 256])
    terrain = {
        key: terrain_entry(dat, slot["terrainId"], palette, decoration_keys)
        for key, slot in spec.get("terrain", {}).items()
    }
    result = {
        "terrain": terrain,
        "water": water_presets(dat_path, hashes),
        "shadows": shadow_profile(dat_path, hashes),
        # The shore foam's frames (`WaveAnim_ps`): four sequences of 128
        # frames, each over two 8x8 atlases of 256 px in `terrain/water`;
        # `diag` for a shore along a tile edge, `ortho` for one stepped
        # across the screen's axes, each with a mirrored variant (#89).
        "foam": {
            "diag": [f"water/atlas_v1_diag_{i}.png" for i in (1, 2, 3, 4)],
            "ortho": [f"water/atlas_v1_ortho_{i}.png" for i in (1, 2, 3, 4)],
            "frameSize": 256, "framesPerRow": 8,
        },
        "terrainRestrictions": terrain_restrictions(
            dat,
            {entity["terrainRestriction"] for entity in entities.values() if "terrainRestriction" in entity},
            [slot["terrainId"] for slot in spec.get("terrain", {}).values()],
        ),
        # The ages, from `eras.json` beside the DAT: each names its string and
        # the shield the resource panel's `AgeUp` button shows for it.
        "ages": ages_of(dat_path, strings),
        "audio": spec.get("audio", {}),
        "civilization": civilization,
        # Independent profiles are populated below, including profile-local bonuses.
        "civilizations": {},
        # Complete named initial table, including attributes whose mechanics
        # are not yet modelled. IDs and source hash keep each value traceable.
        "playerAttributes": attributes,
        "playerAttributeIds": attribute_ids,
        "technologies": technologies,
        "civilizationBonuses": bonuses,
        "particles": particles,
        # The reference's own words for a refused order (issue #70): the
        # strings file's 3001-3005, shown when a button is pressed that the
        # bank or the housing cannot meet -- the reference lets the click
        # through and says why rather than greying the button.
        "strings": {
            name: strings[string_id]
            for name, string_id in (
                ("notEnoughFood", 3001), ("notEnoughWood", 3002), ("notEnoughStone", 3003),
                ("notEnoughGold", 3004), ("needMoreHouses", 3005),
                ("unload", 4107), ("unloadWhere", 3053),
                ("sellFood", 13251), ("sellWood", 13252), ("sellStone", 13253),
                ("buyFood", 13254), ("buyWood", 13255), ("buyStone", 13256),
                ("sellWoodHelp", 41072), ("sellFoodHelp", 41073), ("sellStoneHelp", 41074),
                ("buyWoodHelp", 41076), ("buyFoodHelp", 41077), ("buyStoneHelp", 41078),
                ("payTribute", 9856), ("tribute", 11555),
                ("tributeWoodHelp", 30353), ("tributeFoodHelp", 30354),
                ("tributeGoldHelp", 30355), ("tributeStoneHelp", 30356),
                ("diplomacy", 9851), ("ally", 9853), ("neutral", 9854), ("enemy", 9855),
                ("alliedVictory", 9857), ("alliedVictoryHelp", 99857), ("clearTributes", 9859),
                ("clearTributesHelp", 99859), ("diplomacyName", 9862), ("theirStance", 9865),
                ("tributeNeedsMarket", 9863), ("lockTeams", 13523), ("lockTeamsHelp", 30630),
                ("allyHelp", 30350), ("neutralHelp", 30351), ("enemyHelp", 30352), ("cancel", 4006),
                ("townBell", 40111), ("townBellHelp", 41111),
                ("setGatherPoint", 4144), ("setGatherPointHelp", 4944),
                ("attackGround", 4123), ("attackGroundHelp", 4923),
                ("options", 8800), ("apply", 4011), ("optionsOk", 4001), ("optionsCancel", 4002),
                ("optionsGame", 4058), ("optionsInterface", 4060), ("optionsAudio", 4062), ("optionsHotkeys", 8801),
                ("musicVolume", 8837), ("musicVolumeHelp", 98837), ("soundVolume", 8840), ("soundVolumeHelp", 98840),
                ("gameSpeed", "IDS_OPTIONS_GAMESPEED"), ("gameSpeedHelp", "IDS_OPTIONS_GAMESPEED_HELP"),
                ("hotkeyProfile", "IDS_HOTKEYS_SELECTED_PROFILE"),
                ("hotkeysDefinitive", "IDS_HOTKEYS_DEFINITIVE"), ("hotkeysClassic", "IDS_HOTKEYS_CLASSIC"),
                ("hotkeysHd", "IDS_HOTKEYS_HD"), ("hotkeysLeft", "IDS_HOTKEYS_LEFT_HAND"),
                ("colorBlindMode", 8807), ("paletteDefault", "OPTIONS_PLAYER_COLOURS_OFF"),
                ("paletteDeuteranopia", "OPTIONS_PLAYER_COLOURS_DEUTERANOPIA"),
                ("paletteProtanopia", "OPTIONS_PLAYER_COLOURS_PROTANOPIA"),
                ("paletteTritanopia", "OPTIONS_PLAYER_COLOURS_TRITANOPIA"),
                ("backToWork", 40015), ("backToWorkHelp", 41015),
                ("creating", 4310), ("stopCreating", 42105),
                ("researching", 4309), ("stopResearching", 42100),
                ("confirmDelete", 10213), ("yes", 4003), ("no", 4004),
                ("confirmDeleteMany", 10214),
                ("researchComplete", 37157),
                ("ok", 4001), ("playerDefeated", "IDS_GAME_NOTIFICATION_PANEL_DEFEAT"),
                ("productionHoused", 3075), ("unitCreated", 37159),
                ("victoryTitle", 9004), ("defeatTitle", 9005),
                ("returnToMap", "IDS_RETURN_TO_MAP"), ("leaveMap", "IDS_LEAVE_MAP"), ("close", 10824),
                # Map setup labels and the three shipped random-map names (#144).
                ("mapType", 9691), ("mapSeed", 10658), ("startGame", 9472),
                ("populationLimit", 13516), ("populationLimitHelp", 93516),
                ("gameSpeedSlow", 13101), ("gameSpeedCasual", 13126),
                ("gameSpeedNormal", 13102), ("gameSpeedFast", 13103),
                ("wonderTimer", 11301), ("wonderYears", 11300),
                ("wonderStartedSelf", 3058), ("wonderStartedOther", 3019),
                ("wonderCompletedSelf", 3020), ("wonderCompletedEnemy", 3022),
                ("wonderDestroyedSelf", 3023), ("wonderDestroyedOther", 3024),
                ("wonderTimerSelf", 300180), ("wonderTimerEnemy", 300182),
                ("civilization", "IDS_MPS_CIVILIZATION"),
                ("gameSettings", 9682), ("randomSeed", 10107),
                ("regicideMode", 13078), ("regicideHelp", 13081), ("regicideObjective", 9846),
                ("treason", 40112), ("treasonHelp", 41112),
                ("gameOver", 9006),
                ("mapArabia", 10875), ("mapBlackForest", 10878), ("mapIslands", 10885),
            )
            if strings is not None and string_id in strings
        },
        # What the civilisation's tree offers that this game cannot represent,
        # and why. Recorded rather than dropped, so the gap is visible.
        "skippedTechnologies": skipped_technologies,
        "playerColors": player_colors(dat, palettes_dir, spec["playerColors"], hashes),
        "schemaVersion": spec["schemaVersion"],
        "source": {
            "game": "aoe2de",
            "datVersion": dat.version.strip(),
            "appId": source["appId"],
            "depots": source["depots"],
            "sha256": hashes,
        },
        "entities": entities,
    }
    if blockers:
        result['importBlockers'] = blockers
    if "profileCivilizations" in spec:
        from civilization_profiles import catalogue, profile_spec
        rows = catalogue(dat, dat_path, spec, hashes, strings, attribute_ids)
        result["civilizationCatalog"] = rows
        roster_exclusions = deferred_roster_exclusions(rows)
        if civilization['key'] == 'britons' and roster_exclusions:
            civilization['unavailable']['units'] = sorted(set(civilization['unavailable']['units'])
                                                         | {e['unitId'] for e in roster_exclusions})
        roster_blockers = focused_roster_blockers(rows)
        if roster_blockers and not _inventory_only:
            raise ValueError('; '.join(roster_blockers))
        if roster_blockers:
            result.setdefault('importBlockers', []).extend(roster_blockers)
        for key in spec["profileCivilizations"]:
            if key == civilization["key"]:
                continue
            profile = extract(dat_path, graphics_dir, palettes_dir, profile_spec(spec, rows[key]),
                              source, strings_path, uhd_dir, _dat=dat, _sld_hashes=hashes.sld_hashes,
                              _inventory_only=_inventory_only)
            profile["civilization"]["enabled"] = rows[key]["enabled"]
            result["civilizations"][key] = profile
            if profile.get('importBlockers'):
                result.setdefault('importBlockers', []).extend(profile['importBlockers'])
            result["particles"].update(profile["particles"])
            hashes.update(profile["source"]["sha256"])
    return result


def main() -> None:
    home = Path.home()
    content = home / "Steam/steamapps/content/app_813780/depot_813781"
    resources = home / "Steam/steamapps/content/app_813780/depot_813784"
    parser = argparse.ArgumentParser()
    parser.add_argument("--dat", type=Path, default=content / "resources/_common/dat/empires2_x2_p1.dat")
    parser.add_argument("--graphics", type=Path, default=resources / "resources/_common/drs/graphics")
    parser.add_argument("--uhd-graphics", type=Path, default=None,
                        help="the Enhanced Graphics Pack's graphics directory, preferred when given")
    parser.add_argument("--palettes", type=Path, default=content / "resources/_common/palettes")
    parser.add_argument("--strings", type=Path,
                        default=content / "resources/en/strings/key-value/key-value-strings-utf8.txt")
    parser.add_argument("--spec", type=Path, default=Path(__file__).with_name("import-spec.json"))
    parser.add_argument("--profiles", nargs="+", help="additional base-era profile keys, or 'base' for all; does not enable them")
    parser.add_argument("--source", type=Path, default=Path(__file__).with_name("aoe2-source.json"))
    parser.add_argument("--out", type=Path, default=Path(".local/aoe2de/content.json"))
    parser.add_argument('--inventory-only', action='store_true',
                        help='write diagnostic content including focused importBlockers; exits 2 if blocked, never production-ready')
    args = parser.parse_args()
    spec = json.loads(args.spec.read_text())
    if args.profiles is not None:
        requested = set(args.profiles)
        if "base" in requested:
            requested.remove("base")
            definitions = json.loads((args.dat.parent / "civilizations.json").read_text())["civilization_list"]
            requested.update(row["tech_tree_name"].lower() for row in definitions[1:] if row.get("era") == "base")
        spec["profileCivilizations"] = sorted(requested)
    result = extract(
        args.dat,
        args.graphics,
        args.palettes,
        spec,
        json.loads(args.source.read_text()),
        args.strings,
        uhd_dir=args.uhd_graphics,
        _inventory_only=args.inventory_only,
    )
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(result, indent=2, sort_keys=True) + "\n")
    print(args.out)
    if result.get('importBlockers'):
        for reason in result['importBlockers']:
            print(f'BLOCKED diagnostic inventory only: {reason}', file=sys.stderr)
        raise SystemExit(2)


if __name__ == "__main__":
    main()
