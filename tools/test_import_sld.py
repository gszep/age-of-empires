"""SLD/atlas packing rules on synthetic frames plus the pack's source rule.
Split from test_import_aoe2.py (#378); shared fixtures live in
_import_test_helpers."""
import tempfile
import unittest
from pathlib import Path

from depot import Graphics


class AtlasPackingTest(unittest.TestCase):
    """The packer and the pack's source rule, on synthetic frames: no depot."""

    def test_a_sheet_that_outgrows_the_device_limit_continues_on_a_page(self):
        from sld_layers import ColorFrame, MAX_SHEET, pack_color_atlas
        # Five frames 8000 wide and 3000 tall: one per row, two rows per
        # page, so three pages, and every frame keeps its own index.
        frames = [ColorFrame(8000, 3000, 10 * i, 7, bytearray(b"\xff" * (8000 * 3000 * 4))) for i in range(5)]
        images, atlas, bc_pages = pack_color_atlas(frames, len(frames))
        self.assertEqual(atlas["pages"], [[MAX_SHEET, 6000], [MAX_SHEET, 6000], [MAX_SHEET, 3000]])
        self.assertEqual(atlas["size"], [MAX_SHEET, 6000])
        self.assertEqual([image.size for image in images], [(MAX_SHEET, 6000), (MAX_SHEET, 6000), (MAX_SHEET, 3000)])
        self.assertEqual([frame["page"] for frame in atlas["frames"]], [0, 0, 1, 1, 2])
        self.assertEqual([frame["cx"] for frame in atlas["frames"]], [0, 10, 20, 30, 40])
        last = atlas["frames"][4]
        self.assertEqual(images[2].getpixel((last["x"] + 1, last["y"] + 1)), (255, 255, 255, 255))

    def test_a_sheet_that_fits_keeps_the_one_page_shape(self):
        from sld_layers import ColorFrame, pack_color_atlas
        frames = [ColorFrame(4, 4, 1, 1, bytearray(64)) for _ in range(3)]
        images, atlas, bc_pages = pack_color_atlas(frames, 3)
        self.assertEqual(len(images), 1)
        self.assertNotIn("pages", atlas)
        self.assertTrue(all("page" not in frame for frame in atlas["frames"]))

    def test_a_published_atlas_names_its_further_pages_and_its_scale(self):
        from convert_sld import published
        atlas = {"size": [8192, 6000], "framesInFile": 5, "frames": [], "pages": [[8192, 6000], [8192, 3000]]}
        entry = published(atlas, "wonder/death.png", 2)
        self.assertEqual(entry["pages"], [
            {"image": "wonder/death.png", "size": [8192, 6000]},
            {"image": "wonder/death-p1.png", "size": [8192, 3000]},
        ])
        self.assertEqual(entry["scale"], 2)
        self.assertEqual(entry["image"], "wonder/death.png")
        # Base art is scale 1 and says nothing, so a manifest without the
        # pack reads as it always did.
        self.assertNotIn("scale", published({"size": [4, 4], "framesInFile": 1, "frames": []}, "a/b.png", 1))

    def test_the_pack_s_x2_file_wins_over_the_dat_s_x1_unless_empty(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory) / "base"
            uhd = Path(directory) / "uhd"
            base.mkdir()
            uhd.mkdir()
            (base / "u_a_x1.sld").write_bytes(b"1")
            (uhd / "u_a_x2.sld").write_bytes(b"22")
            (base / "u_b_x1.sld").write_bytes(b"1")
            (base / "u_c_x1.sld").write_bytes(b"")
            (uhd / "u_c_x2.sld").write_bytes(b"")
            (base / "n_flat.sld").write_bytes(b"1")
            with_pack = Graphics(base, uhd)
            self.assertEqual(with_pack.source("u_a_x1"), (uhd / "u_a_x2.sld", 2))
            self.assertEqual(with_pack.source("u_b_x1"), (base / "u_b_x1.sld", 1))
            self.assertEqual(with_pack.source("u_c_x1"), (base / "u_c_x1.sld", 1))
            self.assertEqual(with_pack.source("n_flat"), (base / "n_flat.sld", 1))
            self.assertEqual(with_pack.path("u_a_x2.sld"), uhd / "u_a_x2.sld")
            self.assertEqual(with_pack.path("u_b_x1.sld"), base / "u_b_x1.sld")
            without = Graphics(base)
            self.assertEqual(without.source("u_a_x1"), (base / "u_a_x1.sld", 1))
            self.assertEqual(without.path("u_a_x2.sld"), base / "u_a_x2.sld")


if __name__ == "__main__":
    unittest.main()
