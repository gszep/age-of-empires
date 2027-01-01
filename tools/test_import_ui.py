"""Owned UI import integration tests: widgets, layouts, materials, icons,
hotkeys, cursors, tech trees and the SDF font. Split from test_import_aoe2.py
(#378); shared fixtures live in _import_test_helpers."""
import json
import re
import struct
import tempfile
import unittest
from pathlib import Path

from PIL import Image

from import_content import sha256
from import_ui import extract_ui
from _import_test_helpers import (
    ROOT,
    DAT,
    SOUNDS,
    WIDGETUI,
    HOTKEYS,
    SPEC,
    extracted_content,
)


@unittest.skipUnless(WIDGETUI.is_dir() and DAT.is_file(), "owned AoE2DE fixture is not installed")
class UiImportIntegrationTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.directory = tempfile.TemporaryDirectory()
        cls.result = extract_ui(
            WIDGETUI, SOUNDS, SPEC, extracted_content(), Path(cls.directory.name), HOTKEYS,
            (ROOT / 'depot_813781/resources/_common/fonts')
            if (ROOT / 'depot_813781/resources/_common/fonts/combined.txt').is_file() else None
        )

    @classmethod
    def tearDownClass(cls):
        cls.directory.cleanup()

    def test_minimap_modes_publish_all_owned_states_deterministically(self):
        # mappanel's placeholders do not name every engine-selected mode.
        # Assert actual extraction, not just the spec's prefix inventory.
        from import_ui import load_material_index, resolve_texture
        materials, textures = load_material_index(WIDGETUI)
        modes = {
            "MinimapColorFull": "minimap_mode_color",
            "MinimapColorGreyscale": "minimap_mode_grayscale",
            "MinimapColorNoTera": "minimap_mode_noterrain",
            "MinimapFilterAll": "minimap_filter_all",
            "MinimapFilterMilitary": "minimap_filter_military",
            "MinimapFilterEconomy": "minimap_filter_economy",
        }
        wanted = {base + state: stem + "_" + state.lower() + ".png"
                  for base, stem in modes.items() for state in ("Normal", "Hover", "Active")}
        selected = {name: entry for name, entry in self.result["materials"].items()
                    if name.startswith(("MinimapColor", "MinimapFilter"))}
        self.assertEqual(list(selected), sorted(wanted))
        for name, filename in wanted.items():
            with self.subTest(material=name):
                definition = materials[name]
                relative = textures[definition["TextureRef"]]
                self.assertEqual(Path(relative).name, filename)
                self.assertEqual(selected[name]["texture"], relative)
                self.assertEqual(selected[name]["blend"], definition["Blend"])
                source = resolve_texture(WIDGETUI, relative)
                self.assertEqual((Path(self.directory.name) / relative).read_bytes(), source.read_bytes())
                self.assertEqual(self.result["source"]["sha256"][relative], sha256(source))
        # Reordering the allow-list must neither lose a sibling nor reorder or
        # change the emitted materials. Use the real extractor and owned files.
        reordered = json.loads(json.dumps(SPEC))
        reordered["ui"]["materialPrefixes"].reverse()
        with tempfile.TemporaryDirectory(dir=self.directory.name) as again:
            result = extract_ui(WIDGETUI, SOUNDS, reordered, extracted_content(), Path(again))
            repeated = {name: entry for name, entry in result["materials"].items()
                        if name.startswith(("MinimapColor", "MinimapFilter"))}
            self.assertEqual(list(repeated.items()), list(selected.items()))
            for entry in repeated.values():
                relative = entry["texture"]
                self.assertEqual((Path(again) / relative).read_bytes(),
                                 (Path(self.directory.name) / relative).read_bytes())

    @unittest.skipUnless((ROOT / 'depot_813781/resources/_common/fonts/combined.txt').is_file(),
                         'owned distance font unavailable')
    def test_ui_stage_publishes_distance_font_and_all_display_characters(self):
        from sdf_font import hud_characters
        font = self.result['sdfFont']
        required = hud_characters(extracted_content(), self.result['layouts'], self.result['techTreeStrings'])
        self.assertTrue(set(map(ord, required)) <= set(map(int, font['glyphs'])))
        self.assertEqual(font['sourceSize'], 64)
        self.assertEqual(len(font['pages']), 1)
        self.assertTrue((Path(self.directory.name) / font['pages'][0]).is_file())
        self.assertIn('fonts/combined.txt', self.result['source']['sha256'])

    def test_tech_tree_publication_includes_root_localization_and_native_age_proportions(self):
        trees = self.result['techTrees']
        self.assertEqual(set(trees), {SPEC['civilization']['key'], *SPEC['enabledCivilizations']})
        layout = self.result['techTreeLayout']
        self.assertEqual((layout['width'], layout['height'], layout['ageWidth']), (3840, 2160, 256))
        self.assertEqual([a['height'] for a in layout['ages']], [380, 430, 400, 410])
        self.assertEqual([a['name'] for a in layout['ages']], ['Dark Age', 'Feudal Age', 'Castle Age', 'Imperial Age'])
        self.assertEqual(layout['title'], 'Technology Tree')
        self.assertEqual(layout['close'], 'Back')
        loom = next(n for n in trees['britons']['nodes'] if n['useType'] == 'Tech' and n['nodeId'] == 22)
        self.assertIn('Villagers +15 HP', self.result['techTreeStrings'][str(loom['helpStringId'])])
        self.assertNotIn('help', loom)
        self.assertIn('CivTechTrees/BRITONS.json', self.result['source']['sha256'])
        tc = next(n for n in trees['britons']['nodes'] if n['useType'] == 'Building' and n['nodeId'] == 621)
        self.assertEqual(tc['simId'], 109)
        self.assertIs(tc['newColumn'], False)
        guard = next(n for n in trees['britons']['nodes'] if n['useType'] == 'Building' and n['nodeId'] == 234)
        self.assertIs(guard['newColumn'], False)
        self.assertEqual(guard['upgradedFromId'], 79)
        huskarl = next(n for n in trees['goths']['nodes'] if n['useType'] == 'Unit' and n['nodeId'] == 759)
        self.assertEqual(huskarl['simId'], 41)

    def test_gather_point_uses_native_action_icon_zero_based_sequence_and_strings(self):
        buttons = json.loads(SOUNDS.with_name('buttons.json').read_text())['command_button_list']
        for action in (51, 78, 163, 165):
            source = next(row for row in buttons if row['button_action_id'] == action)
            gathered = self.result['commandButtons'][str(action)]
            self.assertEqual(gathered['slot'], source['sequence_id'] + 1)
            self.assertEqual(gathered['iconId'], source['icon_id'])
            self.assertEqual(gathered['name'], source['name'])
        self.assertEqual(extracted_content()['strings']['setGatherPoint'], 'Set Gather Point')
        self.assertIn('new units', extracted_content()['strings']['setGatherPointHelp'])

    def test_options_profiles_and_panel_come_from_owned_metadata(self):
        profiles = self.result['hotkeyProfiles']
        self.assertEqual(set(profiles), {'classic', 'definitive', 'high definition', 'left handed'})
        for profile, key in [('classic', 'C'), ('definitive', 'Q'), ('high definition', 'A'), ('left handed', 'Y')]:
            self.assertEqual(profiles[profile]['commands']['train-villager']['key'], key)
        self.assertIsNone(profiles['classic']['commands']['research-loom'])
        self.assertEqual(profiles['definitive']['commands']['research-loom']['key'], 'A')
        self.assertEqual(profiles['classic']['commands']['build-house']['key'], 'E')
        self.assertEqual(profiles['left handed']['names']['GOTO_TOWN_CENTER']['key'], 'G')
        self.assertEqual(profiles['left handed']['names']['NEXT_IDLE_VILLAGER']['key'], 'V')
        self.assertEqual(profiles['definitive']['actions']['172']['key'], 'T')
        options = self.result['nativeFeedback']['options']
        self.assertEqual((options['panelWidth'], options['panelHeight']), (1810, 1500))
        self.assertEqual(len(options['frame']['images']), 9)
        self.assertEqual(extracted_content()['strings']['paletteDeuteranopia'], 'Deuteranopia')
        self.assertEqual(extracted_content()['strings']['hotkeysClassic'], 'Classic Hotkeys')

    def test_context_cursors_preserve_owned_bytes_dimensions_hotspots_and_publication(self):
        cursors = self.result["cursors"]
        self.assertEqual(set(cursors), set(SPEC["ui"]["cursors"]))
        for name, cursor in cursors.items():
            source = SOUNDS.parent.parent / "cursors" / f"{name}32x32.cur"
            data = source.read_bytes()
            self.assertEqual((Path(self.directory.name) / cursor["image"]).read_bytes(), data)
            self.assertEqual(cursor["hotspot"], list(struct.unpack_from("<HH", data, 10)))
            with Image.open(source) as image:
                self.assertEqual(cursor["size"], list(image.size))
            self.assertEqual(self.result["source"]["sha256"][cursor["image"]], sha256(source))
        self.assertEqual(cursors["flag"]["size"], [48, 48])
        self.assertEqual(cursors["flag"]["hotspot"], [9, 43])
        self.assertEqual(cursors["convert"]["hotspot"], [15, 15])
        path = Path("public/imported/aoe2/ui/manifest.json")
        if path.is_file():
            published = json.loads(path.read_text())
            self.assertEqual(published["cursors"], cursors)
            for cursor in cursors.values():
                self.assertEqual((path.parent / cursor["image"]).read_bytes(),
                                 (Path(self.directory.name) / cursor["image"]).read_bytes())

    def test_panels_keep_source_geometry_and_materials(self):
        layouts = self.result["layouts"]
        self.assertEqual(
            set(layouts),
            set(SPEC["ui"]["panels"]),
        )
        # The score panel is a Surround anchored at the bottom right, its
        # bottom edge at y=1800 (issue #67).
        score = layouts["scorepanel"]["widgets"][0]
        self.assertEqual(score["Name"], "Background")
        self.assertEqual(score["ViewPort"], {"xorigin": 3840, "yorigin": 1800, "width": 400, "height": 400, "alignment": "BottomRight"})
        resource = layouts["resourcepanel"]
        self.assertEqual(resource["viewPort"]["width"], 1935)
        dumped = json.dumps(resource)
        self.assertIn('"ResourceWood"', dumped)
        self.assertIn('"ResourceFood"', dumped)
        self.assertIn('"ResourceGold"', dumped)

    def test_wonder_panel_retains_its_banner_anchor_boxes_and_original_art(self):
        layout = self.result["layouts"]["wonderpanel"]
        banner = layout["widgets"][0]["ChildWidgets"][0]["ChildWidgets"][0]
        self.assertEqual(banner["Anchor"], {"xorigin": -105, "yorigin": -55})
        flag = banner["ChildWidgets"][0]
        self.assertEqual((flag["ViewPort"]["width"], flag["ViewPort"]["height"]), (90, 457))
        children = {child["Name"]: child for child in flag["ChildWidgets"]}
        self.assertEqual(children["Icon1"]["ViewPort"]["yorigin"], 175)
        self.assertEqual(children["TimeText1"]["ViewPort"]["yorigin"], 235)
        self.assertEqual(children["Years"]["Text"], 11300)
        self.assertTrue(self.result["materials"]["WonderBanner0"]["texture"].endswith("player_banner_blue.png"))
        self.assertTrue(self.result["materials"]["WonderBanner1"]["texture"].endswith("player_banner_red.png"))

    def test_feedback_fields_and_color_palettes_survive_extraction(self):
        layouts = self.result["layouts"]
        event = layouts["notificationpanel"]["widgets"][0]
        self.assertEqual(event["Box"]["gridstep"], 32)
        text = event["ChildWidgets"][0]
        self.assertEqual(text["ViewPort"]["width"], 580)
        self.assertEqual(text["TextBox"]["linesize"], 40)
        self.assertEqual(text["StateMaterials"]["StateTextNormal"]["Font"]["PointSize"], 40)
        self.assertEqual(layouts["GameMsgPanel"]["widgets"][0]["StateMaterials"]["StateNormal"]["Color"]["a"], 0)
        self.assertEqual(layouts["dialogyesnoboxgeneral"]["widgets"], [])
        self.assertEqual(layouts["dialogyesnoboxgeneral"]["viewPort"]["width"], 1280)
        controls = layouts["dialogconfirmrestartreplay"]["widgets"][0]["ChildWidgets"]
        self.assertEqual(controls[1]["HotKey"]["Key"], 13)
        self.assertEqual(controls[2]["HotKey"]["Key"], 27)
        self.assertEqual(controls[1]["StateMaterials"]["StateHover"]["Material"], "ButtonRedHover")
        for name, palette in self.result["colorPalettes"].items():
            path = WIDGETUI / f"uicolors_{name}.json"
            self.assertEqual(palette, json.loads(path.read_text()))
            self.assertEqual(self.result["source"]["sha256"][path.name], sha256(path))
        self.assertEqual(self.result["colorTags"]["Black50"], [0, 0, 0, 127])
        self.assertEqual(self.result["colorTags"]["LifeBarHealthy"], [0, 255, 0, 255])

    def test_defeat_and_popup_consumed_fields_match_the_owned_widgets(self):
        def find(widgets, name):
            for widget in widgets:
                if widget.get("Name") == name:
                    return widget
                found = find(widget.get("ChildWidgets", []), name)
                if found:
                    return found

        defeat = self.result["layouts"]["GameNotificationPanel"]
        self.assertEqual(defeat["viewPort"], {
            "xorigin": 1140, "yorigin": 110, "width": 520, "height": 100, "alignment": "TopLeft",
        })
        background = find(defeat["widgets"], "Background")
        self.assertEqual(background["Box"]["gridstep"], 32)
        self.assertEqual(background["StateMaterials"]["StateCCNormal"]["Material"], "BlackPanel_CC")
        self.assertEqual(find(defeat["widgets"], "DefeatAnchor")["Anchor"], {"xorigin": 0, "yorigin": 0})
        self.assertEqual(find(defeat["widgets"], "PlayerCivIcon")["ViewPort"]["width"], 75)
        badge = find(defeat["widgets"], "ButtonPlayerNumberIcon")
        self.assertEqual(badge["ViewPort"]["width"], 42)
        self.assertEqual(badge["StateMaterials"]["StateDisabled"]["Font"]["PointSize"], 30)
        label = find(defeat["widgets"], "PlayerName")
        self.assertEqual(label["ViewPort"]["xorigin"], 144.5)
        self.assertEqual(label["TextBox"]["linesize"], 40)
        popup = self.result["layouts"]["popupmessage"]
        self.assertEqual(popup["viewPort"]["width"], 1280)
        self.assertEqual(popup["viewPort"]["height"], 720)
        self.assertEqual(find(popup["widgets"], "Background")["StateMaterials"]["StateNormal"]["Material"], "PoppupBackground_2")
        message = find(popup["widgets"], "MessageBox")
        self.assertEqual(message["ViewPort"]["width"], 1100)
        self.assertEqual(message["StateMaterials"]["StateTextNormal"]["Font"]["PointSize"], 50)
        button = find(popup["widgets"], "ButtonOk")
        self.assertEqual(button["ViewPort"]["yorigin"], 575)
        self.assertEqual(button["StateMaterials"]["StateHover"]["Font"]["PointSize"], 45)
        self.assertEqual(button["StateMaterials"]["StateNormal"]["Font"]["PointSize"], 38)

    def test_diplomacy_reads_native_columns_and_original_tribute_button_states(self):
        data = self.result['nativeFeedback']['diplomacy']
        self.assertEqual(data['width'], 2800)
        self.assertEqual(data['columns'], ['100', '*', '400', '200', '200', '200', '200', '150', '150', '150', '150'])
        self.assertEqual(data['rowHeight'], 940 / 9)
        self.assertEqual(data['tributeSize'], [121, 84])
        self.assertEqual(data['closeSize'], [85, 87])
        self.assertEqual(data['fonts'], {'title': 80, 'name': 52, 'civilization': 30, 'stance': 40})
        self.assertEqual(len(data['icons']), 16)
        for path in data['icons'].values():
            owned = SOUNDS.parent.parent / 'wpfg' / path.removeprefix('wpfg/')
            self.assertEqual((Path(self.directory.name) / path).read_bytes(), owned.read_bytes())
        self.assertIn('diplomacy', self.result['layouts'])
        self.assertIn('wpfg/dialog/dialogdiplomacy.xaml', self.result['source']['sha256'])
        self.assertIn('wpfg/SystemResourcesDiplomacyItem.xaml', self.result['source']['sha256'])

    def test_native_dialogs_read_xaml_fonts_and_keep_the_owned_nine_slice_pixels(self):
        native = self.result["nativeFeedback"]
        self.assertEqual(native["confirm"]["messageWidth"], 1100)
        self.assertEqual(native["confirm"]["buttonWidth"], 560)
        self.assertEqual(native["confirm"]["buttonMargin"], [0, 25, 40, 0])
        self.assertEqual(native["confirm"]["fontSize"], 52)
        self.assertEqual(native["confirm"]["close"], [85, 87])
        self.assertIn("Times New Roman", native["fontFamilies"]["Body2"])
        self.assertEqual(native["button"]["height"], 100)
        self.assertEqual(native["button"]["border"], 4)
        self.assertEqual(native["end"]["fontSize"], 200)
        self.assertEqual(native["end"]["frame"], {"left": -660, "top": 316, "width": 5160, "height": 1352})
        self.assertEqual(native["end"]["buttonWidth"], 626)
        out = Path(self.directory.name)
        for name, definition in (("dialog2_9slice", native["confirm"]["frame"]),
                                 ("dialog_defeat", native["end"]["defeat"]),
                                 ("dialog_victory", native["end"]["victory"])):
            with Image.open(out / native["images"][name]) as source:
                assembled = Image.new("RGBA", source.size)
                y = 0
                for row, height in enumerate(definition["rows"]):
                    x = 0
                    for col, width in enumerate(definition["columns"]):
                        with Image.open(out / definition["images"][row * 3 + col]) as part:
                            self.assertEqual(part.size, (width, height))
                            assembled.paste(part, (int(x), int(y)))
                        x += width
                    y += height
                self.assertEqual(assembled.tobytes(), source.convert("RGBA").tobytes())
        for name, path in native["fonts"].items():
            owned = SOUNDS.parent.parent / "wpfg" / path.removeprefix("wpfg/")
            self.assertEqual((out / path).read_bytes(), owned.read_bytes(), name)
        self.assertIn("wpfg/dialog/dialogyesnoboxgeneral.xaml", self.result["source"]["sha256"])
        self.assertEqual(self.result["layouts"]["technologyprogresspanel"]["widgets"][0]["ViewPort"]["yorigin"], 115)
        resource = self.result["layouts"]["resourcepanel"]
        def walk(widgets):
            for widget in widgets:
                yield widget
                yield from walk(widget.get("ChildWidgets", []))
        flash = next(w for w in walk(resource["widgets"]) if w.get("Name") == "PopulationFlash")
        self.assertEqual(flash["ViewPort"]["width"], 140)
        self.assertEqual(flash["ViewPort"]["height"], 72)
        self.assertEqual(flash["StateMaterials"]["StateNormal"]["Color"], {"r": 1, "g": 1, "b": 0, "a": 0.7})

    def test_player_coloured_icons_ship_opaque_with_their_weight_beside_them(self):
        # Every unit, building and technology icon material declares
        # `AlphaPlayerColor`: the DDS is opaque except the owner's cloth, whose
        # alpha is how much of the icon's own colour stays and whose RGB is the
        # shading the owner's colour takes (issue #77). A browser canvas
        # premultiplies and would lose that shading, so the importer ships the
        # picture opaque and the weight as a grey mask, white where all of it.
        materials = self.result["materials"]
        icons = self.result["icons"]
        for category in ("Units", "Buildings", "Techs"):
            for material in icons[category].values():
                self.assertEqual(materials[material]["blend"], "AlphaPlayerColor", material)
                self.assertTrue(materials[material]["playerColorMask"].endswith("-playercolor.png"))
        # The stat and menu sheets are plain pictures (a few of the stat icons
        # resolve to no material at all and are recorded as missing).
        for category in ("StatIcons", "MenuIcons"):
            for material in icons[category].values():
                self.assertNotIn("playerColorMask", materials.get(material, {}))
        villager = extracted_content()["entities"]["villager"]["iconId"]
        entry = materials[icons["Units"][f"{villager:03d}"]]
        root = Path(self.directory.name)
        with Image.open(root / entry["texture"]) as picture, Image.open(root / entry["playerColorMask"]) as mask:
            self.assertEqual(picture.size, mask.size)
            self.assertEqual(picture.getchannel("A").getextrema(), (255, 255))
            self.assertEqual(mask.mode, "L")
            weights = mask.histogram()
            # The villager's trousers: a few thousand pixels wholly the
            # owner's, the rest of the portrait none of it.
            self.assertGreater(weights[255], 3000)
            self.assertGreater(weights[0], 50000)
            # Where the weight is whole the picture still carries the shading.
            shaded = [
                picture.getpixel((x, y))[:3]
                for y in range(0, mask.height, 4) for x in range(0, mask.width, 4)
                if mask.getpixel((x, y)) == 255
            ]
            self.assertGreater(len({p for p in shaded}), 50)
            self.assertGreater(max(sum(p) for p in shaded), 300)

    def test_hotkeys_are_the_reference_s_own_keys(self):
        """The letters come from the owned file, not from whoever typed them.

        `hotkeys.json` gives four shipped layouts per binding; we take the
        definitive one. If the import ever stops resolving these, the interface
        silently binds nothing rather than binding something wrong -- so this
        asserts the handful the interface actually consumes.
        """
        hotkeys = self.result["hotkeys"]
        self.assertIn("goto", hotkeys)
        self.assertIn("selectAll", hotkeys)
        # Ctrl+Shift+B is the barracks, Ctrl+B walks to one.
        self.assertEqual(
            hotkeys["selectAll"]["barracks"], {"key": "B", "control": True, "shift": True})
        self.assertEqual(hotkeys["goto"]["barracks"], {"key": "B", "control": True})
        # The town centre is the one the reference gives an unmodified key.
        self.assertEqual(hotkeys["goto"]["town-center"], {"key": "H"})
        # Every action named in the spec resolved to a key.
        for action, mapping in hotkeys.items():
            for name, binding in mapping.items():
                self.assertTrue(binding.get("key"), f"{action}.{name} has no key")

    def test_the_geometry_the_hud_positions_by_survives_the_strip(self):
        """The two boxes issue #35 was about, read back from the extract.

        `strip_widget` keeps an allow-list of fields, and dropping one of these
        is silent: the HUD simply stops finding the widget and falls back to
        the hand-tuned CSS that put the minimap over its own border. The
        command grid hangs off an `Anchor`, which carries its origin in a field
        of that name rather than in a ViewPort, and was the field missing.
        """

        def find(widgets, name):
            for widget in widgets:
                if widget.get("Name") == name:
                    return widget
                found = find(widget.get("ChildWidgets") or [], name)
                if found:
                    return found
            return None

        layouts = self.result["layouts"]
        map_view = find(layouts["mappanel"]["widgets"], "MapView")
        self.assertIsNotNone(map_view)
        self.assertEqual(
            map_view["ViewPort"],
            {"alignment": "CentreCentre", "height": 400, "width": 720, "xorigin": 472, "yorigin": 216},
        )
        buttons = find(layouts["commandpanel"]["widgets"], "Buttons")
        self.assertIsNotNone(buttons)
        self.assertEqual(buttons["Anchor"], {"xorigin": 45, "yorigin": 90})
        first = find(layouts["commandpanel"]["widgets"], "Button11")
        self.assertEqual(first["ViewPort"]["width"], 80)
    def test_every_material_texture_was_converted(self):
        out = Path(self.directory.name)
        textured = 0
        for name, material in self.result["materials"].items():
            if "texture" in material:
                textured += 1
                self.assertTrue((out / material["texture"]).is_file(), name)
        self.assertGreater(textured, 200)

    def test_entity_icons_and_action_icons_resolve(self):
        icons = self.result["icons"]
        self.assertIn("002", icons["Buildings"])  # barracks
        self.assertIn("028", icons["Buildings"])  # town center
        self.assertIn("008", icons["Units"])  # militia
        self.assertIn("015", icons["Units"])  # villager
        for material in list(icons["Buildings"].values()) + list(icons["Units"].values()):
            self.assertIn("texture", self.result["materials"][material])
        self.assertTrue(
            any(name.startswith("IconAction") for name in self.result["materials"])
        )

    def test_nothing_the_game_can_show_is_left_without_an_icon(self):
        # Adding a unit and forgetting to re-run this import leaves a blank
        # button and nothing else -- no error, no missing file, just a hole in
        # the panel. Every entity that carries an `icon_id` must be in the
        # sheet its category is drawn from.
        icons = self.result["icons"]
        content = extracted_content()
        sheets = {
            "building": "Buildings",
            "unit": "Units", "unit-variant": "Units", "animal": "Units",
        }
        checked = 0
        for key, entity in content["entities"].items():
            sheet = sheets.get(entity.get("category"))
            if sheet is None or "iconId" not in entity:
                continue
            self.assertIn(f"{entity['iconId']:03d}", icons[sheet], f"{key} ({sheet})")
            checked += 1
        self.assertGreater(checked, 30)

    def test_every_technology_gets_its_own_button_art(self):
        # Research buttons were the only ones in the game with no art at all,
        # because the UI import took Buildings, Units and the stat sheets but
        # not Techs. Each technology carries its own `icon_id`.
        icons = self.result["icons"]
        self.assertIn("Techs", icons)
        content = extracted_content()
        for key, tech in content["technologies"].items():
            self.assertIn("iconId", tech, key)
            index = f"{tech['iconId']:03d}"
            self.assertIn(index, icons["Techs"], f"{key} icon {index}")
            material = icons["Techs"][index]
            self.assertIn("texture", self.result["materials"][material], key)
        # The sheet names each entry after the technology, so a wrong id shows
        # up as a wrong name rather than as a plausible picture.
        self.assertEqual(icons["Techs"][f"{content['technologies']['loom']['iconId']:03d}"],
                         "TechIconsT006Loom")
        self.assertEqual(icons["Techs"][f"{content['technologies']['ballistics']['iconId']:03d}"],
                         "TechIconsT025Ballistics")

    def test_west_style_variants_and_sounds_are_included(self):
        self.assertIn("CivWestResourcePanel", self.result["materials"])
        self.assertEqual(self.result["sounds"].get("button_ui"), "Play_Button_UI")


if __name__ == "__main__":
    unittest.main()
