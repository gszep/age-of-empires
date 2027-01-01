"""The shore family's authored fade must complete, and its four-edge window
must keep an islet's centre.

The renderer composes every configuration's shore window from the family's
own ramp (src/view/blend-windows.ts), so what the import must guarantee is
the ramp: the sheet's real border fades, complete at both ends. The opaque
water join then follows from the composition, which the blend-join test
enumerates."""
from pathlib import Path
import unittest

import numpy as np
from PIL import Image

from depot import depot_root
from import_blends import DE_SHORE_TILE, border_ramp, hole_window

SOURCE = depot_root() / 'depot_813782/resources/_common/terrain/blends/watershore.png'


@unittest.skipUnless(SOURCE.is_file(), 'owned shoreline mask unavailable')
class ShoreWindowTest(unittest.TestCase):
    def setUp(self):
        with Image.open(SOURCE) as image:
            self.sheet = np.asarray(image.convert('RGB'))[:, :, 0].astype(float) / 255
        self.tile = DE_SHORE_TILE

    def test_the_authored_bands_reach_full_opacity_within_the_window(self):
        # The ramp normalizes each complete band by its inner end; that must
        # stretch no truncated fade to full. The source's own bands reach
        # within a few percent of full opacity by the window's inner side
        # (the remainder is the sheets' edge dither, not a cut-off fade).
        tile = self.tile
        top = self.sheet[0:tile, tile:512 - tile].mean(axis=1)
        left = self.sheet[tile:512 - tile, 0:tile].mean(axis=0)
        self.assertGreaterEqual(float(top[-1]), .9)
        self.assertGreaterEqual(float(left[-1]), .9)

    def test_ramp_is_the_mean_of_the_two_complete_bands_with_forced_ends(self):
        ramp = border_ramp(self.sheet, self.tile)
        tile = self.tile
        top = self.sheet[0:tile, tile:512 - tile].mean(axis=1)
        left = self.sheet[tile:512 - tile, 0:tile].mean(axis=0)
        normalized = [top / top[-1], left / left[-1]]
        expected = np.clip(np.mean(normalized, axis=0) / np.mean(normalized, axis=0)[-1], 0, 1)
        expected[0] = 0.0
        self.assertTrue(np.allclose(ramp, expected, atol=1e-12))
        self.assertEqual(float(ramp[0]), 0.0)
        self.assertEqual(float(ramp[-1]), 1.0)

    def test_the_four_edge_window_keeps_an_islet_centre(self):
        hole = hole_window(np.round(self.sheet * 255).astype(np.uint8), self.tile)
        centre = self.tile // 2
        self.assertLess(float(hole[centre - 4:centre + 4, centre - 4:centre + 4].mean()), 30)
        for corner in (hole[:8, :8], hole[:8, -8:], hole[-8:, -8:], hole[-8:, :8]):
            self.assertGreater(float(corner.mean()), 200)
