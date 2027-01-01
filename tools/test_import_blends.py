"""Blend mask decode, DE blend-ramp publication and atlas gutters, proven
against the owned blendomatic file (#113/#284/#320). Split from
test_import_aoe2.py's UiImportIntegrationTest (#378); shared fixtures live in
_import_test_helpers."""
import json
import tempfile
import unittest
from pathlib import Path

from PIL import Image

from _import_test_helpers import (
    ROOT,
)


@unittest.skipUnless(
    (ROOT / "depot_813781/resources/_common/dat/blendomatic_x1.dat").is_file()
    and (ROOT / "depot_813782/resources/_common/terrain/blends").is_dir(),
    "owned AoE2DE fixture is not installed",
)
class BlendImportTest(unittest.TestCase):
    def test_blendomatic_walks_to_its_last_byte(self):
        """The blend masks, proven by the file's own arithmetic.

        Nothing about this format is guessed: the modes divide the file
        exactly, the diamond holds exactly one `tile_size` of pixels, and the
        chunks past the dither patterns number exactly the `nr_tiles` the
        header states. If any of those stops being true the decode is wrong
        and the masks would be silently misread rather than fail.
        """
        import numpy as np

        from import_blends import (
            DITHER_CHUNKS, MODE_BYTES, ROWS, TILE_SIZE, NEIGHBOURS,
            coverages, read_modes, single_edge_groups,
        )

        path = ROOT / "depot_813781/resources/_common/dat/blendomatic_x1.dat"
        raw = path.read_bytes()
        modes, tiles = np.frombuffer(raw[:8], dtype="<u4")
        self.assertEqual(len(raw), 8 + int(modes) * MODE_BYTES, "modes do not fill the file")
        self.assertEqual(sum(ROWS), TILE_SIZE, "the diamond is not one tile_size of pixels")

        decoded = read_modes(path)
        self.assertEqual(len(decoded), int(modes))
        for index, masks in enumerate(decoded):
            self.assertEqual(len(masks), int(tiles), f"mode {index} is not nr_tiles masks")
        # Alpha is the classic 0..128, not 0..255.
        self.assertLessEqual(max(int(m.max()) for m in decoded[0]), 128)
        self.assertEqual(DITHER_CHUNKS + int(tiles), 35)

        # Each single-edge group must actually face its own neighbour. A byte
        # is how much *base* to keep, so the mask for a neighbour across an
        # edge keeps least of that edge's quadrant; `single_edge_groups`
        # raises if the reference's table and the bytes disagree.
        groups = single_edge_groups(decoded[0])
        cover = coverages(decoded[0])
        self.assertEqual(sorted(groups), sorted(NEIGHBOURS))
        for name, indexes in groups.items():
            self.assertEqual(len(indexes), 4, name)
            for i in indexes:
                weakest = min(cover[i], key=cover[i].get)
                self.assertEqual(weakest, name, f"mask {i} faces {weakest}, not {name}")
        # And the one mask for a tile out-ranked on every side keeps its
        # centre and gives up its edges -- the reading everything above
        # rests on.
        surrounded = decoded[0][30]
        self.assertGreater(int(surrounded[24, 44:53].mean()), 120)
        self.assertLess(int(surrounded[24, 0:4].mean()), 20)

    def test_de_blend_ramps_are_authored_complete_fades_and_hole_keeps_an_islet(self):
        """The renderer composes every configuration's window from one ramp
        per family (#320), so the ramp itself is the published contract: it
        must be the sheet's own border fades, complete at both ends, and the
        four-edge window must keep a surrounded tile's centre."""
        import numpy as np
        from import_blends import DE_FAMILIES, DE_SHORE_TILE, DE_TILE, border_ramp, hole_window
        directory = ROOT / "depot_813782/resources/_common/terrain/blends"
        for mode, family in DE_FAMILIES.items():
            tile = DE_SHORE_TILE if family == "watershore" else DE_TILE
            with Image.open(directory / f"{family}.png") as image:
                sheet = np.asarray(image.convert("RGB"))[:, :, 0].astype(float) / 255
            ramp = border_ramp(sheet, tile)
            self.assertEqual(len(ramp), tile, family)
            # A fade completes: fully transparent at the tile's far side,
            # fully opaque at the blend edge it meets water along. The ends
            # are forced so the composed algebra closes exactly.
            self.assertEqual(float(ramp[0]), 0.0, family)
            self.assertEqual(float(ramp[-1]), 1.0, family)
            # The bands the ramp averages must themselves be complete fades:
            # a band that stopped mid-fade would have its shortfall stretched
            # to full instead of composed away. The sheets end their fades
            # within a few percent of full (edge dither, not truncation).
            top = sheet[0:tile, tile:512 - tile].mean(axis=1)
            left = sheet[tile:512 - tile, 0:tile].mean(axis=0)
            self.assertGreater(float(top[-1]), 0.8, family)
            self.assertGreater(float(left[-1]), 0.8, family)
            # The fade is the authored one, not an invented curve: the two
            # complete bands normalized, averaged and normalized once more,
            # exactly as border_ramp builds it.
            normalized = [top / top[-1], left / left[-1]]
            mean = np.mean(normalized, axis=0)
            expected = np.clip(mean / mean[-1], 0, 1)
            expected[0] = 0.0
            self.assertTrue(np.allclose(ramp, expected, atol=1e-12), family)
            # A real fade: non-decreasing within the sheets' dither, and
            # nearly complete before the forced inner end. Where along the
            # tile each family places its transition is the sheet's own
            # choice (landland spreads it, farmland keeps the tile flat and
            # fades at the edge); the composition only needs the curve.
            self.assertGreaterEqual(float(np.diff(ramp).min()), -0.005, family)
            self.assertGreaterEqual(float(ramp[:-1].max()), 0.9, family)
            # The four-edge window keeps a surrounded tile's centre (an
            # islet) rather than the union's mid-fade middle.
            hole = hole_window(np.round(sheet * 255).astype(np.uint8), tile)
            centre = tile // 2
            self.assertLess(hole[centre - 4:centre + 4, centre - 4:centre + 4].mean(), 30, family)
            for corner in (hole[:8, :8], hole[:8, -8:], hole[-8:, -8:], hole[-8:, :8]):
                self.assertGreater(corner.mean(), 200, family)
            # The hole meets only water, but a authored fade floor still
            # shows: record how close its edges come to full opacity.
            edges = [hole[0, :].mean(), hole[:, -1].mean(), hole[-1, :].mean(), hole[:, 0].mean()]
            self.assertGreater(min(edges), 200, family)

    def test_de_blend_publication_is_deterministic_and_carries_the_authored_fades(self):
        import numpy as np
        from import_blends import DE_FAMILIES, DE_SHORE_TILE, DE_TILE, border_ramp, hole_window, publish_de_masks
        directory = ROOT / "depot_813782/resources/_common/terrain/blends"
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            (out / "blends").mkdir()
            metadata, hashes = publish_de_masks(directory, out)
            first = {name: (out / name).read_bytes() for name in metadata["holes"].values()}
            again, again_hashes = publish_de_masks(directory, out)
            self.assertEqual((metadata, hashes), (again, again_hashes))
            for name, data in first.items():
                self.assertEqual(data, (out / name).read_bytes())
            self.assertEqual(sorted(metadata["ramps"]), sorted(str(mode) for mode in DE_FAMILIES))
            self.assertEqual(
                metadata["holes"],
                {str(mode): f"blends/de-hole-{family}.png" for mode, family in DE_FAMILIES.items()},
            )
            for mode, family in DE_FAMILIES.items():
                tile = DE_SHORE_TILE if family == "watershore" else DE_TILE
                with Image.open(directory / f"{family}.png") as image:
                    sheet = np.asarray(image.convert("RGB"))[:, :, 0].astype(float) / 255
                self.assertEqual(
                    metadata["ramps"][str(mode)],
                    [round(float(value), 5) for value in border_ramp(sheet, tile)],
                )
                hole = np.asarray(Image.open(out / metadata["holes"][str(mode)]))
                self.assertTrue(np.array_equal(hole, hole_window(np.round(sheet * 255).astype(np.uint8), tile)))
            published = Path("public/imported/aoe2/manifest.json")
            if published.is_file():
                manifest = json.loads(published.read_text())
                self.assertEqual(manifest["blends"]["native"], metadata)
                for key, value in hashes.items():
                    self.assertEqual(manifest["source"]["sha256"][key], value)

    def test_blend_atlas_carries_each_mask_out_to_its_gutter(self):
        """Outside the diamond the file has nothing, and a zero there drew a
        dotted line of the terrain underneath along every blended edge:
        the quad's edges run along the diamond's, so the seam sample was
        half mask, half nothing. Each row's edge value now runs out to the
        column's edge, and every column has a gutter of it either side."""
        import numpy as np

        from import_blends import GUTTER, ROWS, TILE_W, extend, read_modes

        path = ROOT / "depot_813781/resources/_common/dat/blendomatic_x1.dat"
        mask = read_modes(path)[0][0]
        wide = extend(mask)
        for row, width in enumerate(ROWS):
            left = (TILE_W - width) // 2
            self.assertTrue((wide[row, :left] == mask[row, left]).all(), row)
            self.assertTrue((wide[row, left + width:] == mask[row, left + width - 1]).all(), row)
            # The diamond itself is untouched.
            self.assertTrue((wide[row, left:left + width] == mask[row, left:left + width]).all(), row)
        self.assertGreaterEqual(GUTTER, 1)
        published = Path("public/imported/aoe2/manifest.json")
        if published.is_file():
            blends = json.loads(published.read_text()).get("blends", {})
            self.assertEqual(blends.get("gutter"), GUTTER)
            sheet = np.asarray(Image.open(published.parent / blends["modes"][0]["image"]))
            self.assertEqual(sheet.shape[1], (TILE_W + 2 * GUTTER) * blends["modes"][0]["masks"])


if __name__ == "__main__":
    unittest.main()
