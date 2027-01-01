"""Shared read-only fixtures for the owned-import integration suites.

Sibling suites (test_vikings, test_inca, ...) and the split stage modules
(test_import_content/ui/audio/sld/blends) import these DAT/content/audio
fixtures from here. The leading underscore keeps unittest discovery
(-p 'test_*.py') from treating this file as a test module (#378).
"""
from functools import lru_cache
from pathlib import Path
import json

from depot import Graphics, depot_root, uhd_graphics_dir
from import_content import extract


ROOT = depot_root()
DAT = ROOT / "depot_813781/resources/_common/dat/empires2_x2_p1.dat"
SOUNDS = ROOT / "depot_813781/resources/_common/dat/sounds.json"
GRAPHICS = ROOT / "depot_813784/resources/_common/drs/graphics"
PALETTES = ROOT / "depot_813781/resources/_common/palettes"
WIDGETUI = ROOT / "depot_813782/widgetui"
HOTKEYS = ROOT / "depot_813781/resources/_common/dat/hotkeys.json"
STRINGS = ROOT / "depot_813781/resources/en/strings/key-value/key-value-strings-utf8.txt"
TERRAIN = ROOT / "depot_813782/resources/_common/terrain/textures/2x"
AUDIO_PACK = ROOT / "depot_813783/wwise/Base.pck"
SPEC = json.loads(Path(__file__).with_name("import-spec.json").read_text())
SOURCE = Path(__file__).with_name("aoe2-source.json")
# The Enhanced Graphics Pack, when downloaded: every sprite then imports from
# its `_x2` file at scale 2 (issue #151), and the suite runs against that.
UHD = uhd_graphics_dir(ROOT)
SOURCES = Graphics(GRAPHICS, UHD)


def sld(stem: str) -> str:
    """The source file the import records for a DAT graphic: the pack's `_x2`
    when it is present, else the base depot's `_x1`."""
    return f"{stem}_x2.sld" if UHD else f"{stem}_x1.sld"


@lru_cache(maxsize=1)
def extracted_content():
    return extract(DAT, GRAPHICS, PALETTES, SPEC, json.loads(SOURCE.read_text()), STRINGS, uhd_dir=UHD, _dat=_dat())


@lru_cache(maxsize=1)
def _dat():
    from genieutils.datfile import DatFile
    return DatFile.parse(DAT)


def assert_roster_gaps(test, content, key, expected):
    """Exact185872 additions, not permission to lose existing roster coverage."""
    row = content['civilizationCatalog'][key]
    test.assertEqual(row['missingRoster'], expected)
    profile = content if key == content['civilization']['key'] else content['civilizations'][key]
    imported = {e['id'] for e in profile['entities'].values() if e.get('category') in ('unit', 'building')}
    for uid in expected:
        node, = [n for n in row['roster'] if n['Node ID'] == uid and n['Use Type'] == 'Unit']
        test.assertNotEqual(node['Node Status'], 'NotAvailable')
        test.assertNotIn(uid, imported)
