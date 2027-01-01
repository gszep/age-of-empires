"""Owned audio pack import integration tests: cart source gaps, music streams,
play layers and consumed-cue coverage. Split from test_import_aoe2.py (#378);
shared fixtures live in _import_test_helpers."""
import json
import shutil
import tempfile
import unittest
from pathlib import Path

from import_audio import Stream, import_audio, read_audio_packs, resolve_event
from _import_test_helpers import (
    AUDIO_PACK,
    extracted_content,
    _dat,
)


@unittest.skipUnless(
    AUDIO_PACK.is_file() and shutil.which("vgmstream-cli"),
    "owned sound depot and vgmstream are not installed",
)
class AudioImportIntegrationTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.packs = [AUDIO_PACK, AUDIO_PACK.with_name('Base.1.pck')]
        cls.banks = read_audio_packs(cls.packs)

    def test_persian_cart_source_gaps_publish_without_losing_its_available_sounds(self):
        self.assert_cart_source_gaps(8, 'persians', 'Persians', 271)

    def test_saracen_cart_source_gaps_publish_without_losing_its_available_sounds(self):
        self.assert_cart_source_gaps(9, 'saracens', 'Saracens', 271)

    def assert_cart_source_gaps(self, civ_index, key, switch, issue):
        # Exercise raw owned records, independent of profile enablement.
        from import_content import graphic_sound_events
        dat = _dat()
        cart = dat.civs[civ_index].units[128]
        events = graphic_sound_events(dat.graphics[cart.dying_graphic])
        profile = {'audio': {'switch': switch}, 'entities': {'trade-cart': {
            'internalName': cart.name,
            'sounds': {'select': cart.wwise_selection_sound_id, 'train': cart.wwise_train_sound_id,
                       'move': cart.bird.wwise_move_sound_id, 'attack': cart.bird.wwise_attack_sound_id},
            'animations': {'death': {'soundEvents': events}},
        }}}
        self.assertEqual({event['event'] for event in events}, {2892846699, 1206866217})
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            ui, content = root / 'ui.json', root / 'content.json'
            ui.write_text('{"sounds":{}}')
            content.write_text(json.dumps({'civilizations': {key: profile}}))
            # The same-order call reuses the class's parsed banks; the reversed
            # call re-reads the packs because pack order-independence is the
            # assertion (#378: dedupe the work, not the coverage).
            first = import_audio(self.packs, ui, root / 'first', content=content, banks=self.banks)
            second = import_audio(list(reversed(self.packs)), ui, root / 'second', content=content)
            self.assertEqual(first, second)
            prefix = f'civilizations/{key}/'
            self.assertTrue(all(gap['issue'] == issue for gap in first['unavailable'].values()))
            self.assertEqual({alias.removeprefix(prefix): gap['eventId']
                              for alias, gap in first['unavailable'].items()}, {
                'trade-cart-select': 3167914911, 'trade-cart-train': 955679769,
                'events/2892846699': 2892846699,
            })
            self.assertEqual(set(first['audio']), {prefix + suffix for suffix in
                             ('trade-cart-move', 'trade-cart-attack', 'events/1206866217')})
            for cue in first['audio'].values():
                self.assertTrue(cue['files'])
                for file in cue['files']:
                    self.assertGreater(file['seconds'], 0)
                    self.assertEqual((root / 'first' / file['file']).read_bytes(),
                                     (root / 'second' / file['file']).read_bytes())

    def test_second_pack_stream_decodes_completely_and_repeatably(self):
        from import_audio import music_catalogue
        #185872's consumed ordinary cues are embedded; the published Base.1
        # streams are music. Select a real gameplay dialogue leaf, not an
        # arbitrary unused event (which may legitimately lack complete media).
        # Decode through the public importer twice, not the index alone.
        banks = {int(bank.name): bank for bank in self.banks}
        track = next(t for t in music_catalogue(self.banks)['tracks']
                     if isinstance(banks[t['bankId']].media[t['mediaId']], Stream)
                     and banks[t['bankId']].media[t['mediaId']].pack.name == 'Base.1.pck')
        media_id = track['mediaId']
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            ui, content = root / 'ui.json', root / 'content.json'
            ui.write_text('{"sounds":{}}')
            content.write_text('{"entities":{}}')
            first = import_audio(self.packs, ui, root / 'first', content=content, music=True, banks=self.banks)
            second = import_audio(list(reversed(self.packs)), ui, root / 'second', content=content, music=True)
            self.assertEqual(first, second)
            files = first['audio'][f"music/{track['name']}"]['files']
            cue = next(file for file in files if file['mediaId'] == media_id)
            self.assertEqual((cue['pack'], cue['storage']), ('Base.1.pck', 'stream'))
            self.assertGreater(cue['seconds'], 1)
            self.assertEqual((root / 'first' / cue['file']).read_bytes(),
                             (root / 'second' / cue['file']).read_bytes())

    def test_owned_ingame_music_tree_publishes_complete_numbered_tracks(self):
        from import_audio import music_catalogue
        catalogue = music_catalogue(self.banks)
        self.assertEqual(catalogue['event'], 'Ingame_Music')
        names = [row['name'] for row in catalogue['tracks']]
        self.assertEqual(names, sorted(names))
        self.assertIn('MUSIC01', names)
        self.assertEqual([row['name'] for row in catalogue['unavailable']], ['MUSIC17', 'MUSIC27', 'MUSIC30'])
        published = json.loads(Path('public/imported/aoe2/audio/manifest.json').read_text())
        self.assertEqual(published['music']['tracks'], catalogue['tracks'])
        self.assertEqual(published['music']['unavailable'], catalogue['unavailable'])
        self.assertEqual(published['music']['playlist'], [f'music/{name}' for name in names])
        for alias in published['music']['playlist']:
            files = published['audio'][alias]['files']
            self.assertEqual(len(files), 1)
            self.assertEqual(files[0]['storage'], 'stream')
            self.assertGreater(files[0]['seconds'], 60)

    def test_owned_play_layers_and_timing_are_published_without_flattening(self):
        from import_audio import resolve_event_layers
        bank = next(bank for bank in self.banks if bank.name == '232745270')
        self.assertEqual(bank.version, 172)  #185872 BKHD; both parsers have synthetic coverage
        train = resolve_event_layers(bank, 1091801433, 'Britons')
        self.assertEqual(len(train), 2)
        self.assertEqual(train[0]['media'], [603334752])
        self.assertEqual([layer['delaySeconds'] for layer in train], [0, 0.5])
        attack = resolve_event_layers(bank, 542552093, 'Britons')
        self.assertEqual([layer['delaySeconds'] for layer in attack], [0, 0.1])
        ambient = resolve_event_layers(bank, 3923190460)
        self.assertEqual(len(ambient), 4)
        self.assertTrue(all(layer['fadeSeconds'] == 3 and layer['curve'] == 4 for layer in ambient))
        published = json.loads(Path('public/imported/aoe2/audio/manifest.json').read_text())
        cue = published['audio']['militia-train']
        self.assertEqual([layer['delaySeconds'] for layer in cue['layers']], [0, 0.5])
        self.assertEqual([[cue['files'][index]['mediaId'] for index in layer['fileIndices']]
                          for layer in cue['layers']], [layer['media'] for layer in train])

    def test_widget_event_resolves_through_hirc_to_owned_media(self):
        matches = [
            (int(bank.name), media_id)
            for bank in self.banks
            for media_id in resolve_event(bank, "Play_Button_UI")
        ]
        self.assertEqual(matches, [(232745270, 56802692)])

    def test_unit_voices_narrow_to_the_imported_civilisation(self):
        # A unit's voice event covers every civilisation through one switch
        # container, so playing it whole would import forty languages. The
        # militia's selection voice is three files for the Britons — exactly
        # the three the DAT lists for civ 1 (bvmms1..3.wav).
        from import_audio import resolve_event_id
        militia_select = -1993334441
        everyone = [m for bank in self.banks for m in resolve_event_id(bank, militia_select)]
        britons = [m for bank in self.banks for m in resolve_event_id(bank, militia_select, "Britons")]
        self.assertGreater(len(everyone), 100)
        self.assertEqual(len(britons), 3)
        self.assertTrue(set(britons) <= set(everyone))
        # An unknown switch narrows to nothing rather than falling back to all
        # of them, which would be a silent forty-language import.
        self.assertEqual([m for bank in self.banks
                          for m in resolve_event_id(bank, militia_select, "NoSuchCiv")], [])

    def test_every_consumed_cue_is_playable_or_an_explicit_reviewed_source_gap(self):
        # Owner-approved #271 exceptions remain visible and disjoint from playable
        # audio. Every other cue must still resolve; an existing broken event can
        # never qualify as an absent-source exception.
        from import_audio import consumed_cues, resolve_event_id, reviewed_unavailable_cue
        ui = Path("public/imported/aoe2/ui/manifest.json")
        content = Path(".local/aoe2de/content.json")
        if not (ui.is_file() and content.is_file()):
            self.skipTest("run the importer first")
        cues = consumed_cues(ui, content)
        self.assertGreater(len(cues), 10)
        published = json.loads(Path('public/imported/aoe2/audio/manifest.json').read_text())
        gaps = {}
        for cue in cues:
            media = [m for bank in self.banks for m in resolve_event_id(bank, cue["id"], cue["switch"])]
            if media:
                self.assertTrue(published['audio'][cue['alias']]['files'], cue['alias'])
                self.assertNotIn(cue['alias'], published.get('unavailable', {}))
            else:
                gap = reviewed_unavailable_cue(cue, self.banks)
                self.assertIsNotNone(gap, cue['alias'])
                gaps[cue['alias']] = gap
                self.assertNotIn(cue['alias'], published['audio'])
        self.assertEqual(published.get('unavailable', {}), gaps)
        # Every unit the slice trains speaks when it is picked.
        aliases = {cue["alias"] for cue in cues}
        for key in ("villager", "militia", "spearman", "archer", "skirmisher",
                    "scout-cavalry", "trade-cart"):
            self.assertIn(f"{key}-select", aliases)
        self.assertIn('militia-move', aliases)
        self.assertIn('militia-attack', aliases)
        self.assertIn('town-center-construction', aliases)
        self.assertIn('events/542552093', aliases)
        self.assertIn('terrain/3923190460', aliases)

    def test_world_audio_metadata_reaches_the_published_manifest(self):
        content = extracted_content()
        dat = _dat()
        militia = content['entities']['militia']
        unit = dat.civs[1].units[militia['id']]
        self.assertEqual(militia['sounds']['move'], unit.bird.wwise_move_sound_id)
        self.assertEqual(militia['sounds']['attack'], unit.bird.wwise_attack_sound_id)
        events = militia['animations']['attack']['soundEvents']
        graphic = dat.graphics[unit.type_50.attack_graphic]
        self.assertEqual(events[0], {'frame': graphic.angle_sounds[0].frame_num,
                                    'direction': 0, 'event': graphic.angle_sounds[0].wwise_sound_id & 0xffffffff})
        self.assertEqual(content['entities']['town-center']['sounds']['construction'],
                         dat.civs[1].units[109].building.wwise_construction_sound_id)
        published = json.loads(Path('public/imported/aoe2/manifest.json').read_text())
        for key in ('militia', 'villager-builder', 'town-center'):
            self.assertEqual(published['entities'][key]['sounds'], content['entities'][key]['sounds'])
            for name, animation in content['entities'][key]['animations'].items():
                self.assertEqual(published['entities'][key]['animations'][name]['soundEvents'], animation['soundEvents'])
        for key, terrain in content['terrain'].items():
            self.assertEqual(terrain['soundEvent'], dat.terrain_block.terrains[terrain['terrainId']].wwise_sound_id)
            self.assertEqual(published['terrain'][key]['soundEvent'], terrain['soundEvent'])

    def test_vgmstream_regenerates_byte_identical_browser_audio(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            ui = root / "ui.json"
            ui.write_text(json.dumps({"sounds": {"button_ui": "Play_Button_UI"}}))
            # Decode determinism is under test, not pack parsing: parse once.
            single = read_audio_packs([AUDIO_PACK])
            first = import_audio(AUDIO_PACK, ui, root / "first", banks=single)
            second = import_audio(AUDIO_PACK, ui, root / "second", banks=single)
            self.assertEqual(first, second)
            cue = first["audio"]["button_ui"]["files"][0]
            self.assertEqual(cue["mediaId"], 56802692)
            self.assertEqual(cue["seconds"], 0.239456)
            self.assertEqual(
                (root / "first" / cue["file"]).read_bytes(),
                (root / "second" / cue["file"]).read_bytes(),
            )


if __name__ == "__main__":
    unittest.main()
