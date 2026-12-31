# Native shadow overlap evidence (#288)

2026-10-06, reference build 185872.
2560×1440 fullscreen, default zoom 50%, UHD unchecked, shadows enabled.
No runtime code change. All colour values below are **sRGB screenshot bytes**,
not linear-light values. Native editor, flat grass, Teuton Feudal Watch Towers.

## Controlled same-pixel comparison

Two neighbouring 1×1 towers were placed with centres one diagonal tile apart
(48 screen px right, 24 down). Captured both, each separately, and bare terrain
with the editor's Delete tool (no rubble). Camera/zoom/terrain were unchanged.
All accepted captures have the placement grid off. ROI x=1580..1615,
y=625..645 is exposed terrain left of both building bodies, not their artwork.

| Pixel (x,y) | Bare terrain RGB | A only | B only | Both |
|---|---|---|---|---|
| 1600,635 | 161,175,81 | 54,59,29 | 109,119,56 | **44,47,24** |
| 1610,635 | 158,177,88 | 49,54,29 | 89,99,51 | **42,46,25** |
| 1600,645 | 168,173,86 | 82,85,44 | 103,107,54 | **49,51,28** |
| 1610,645 | 153,168,80 | 64,69,35 | 81,88,44 | **43,48,25** |

Within that conservative ROI, retain pixels where both single shadows lower
green by at least 15 and RGB attenuation ratios differ by less than .1 between
channels. All **603** retained pixels become more than 2 green bytes darker
than the darker individual shadow. Mean additional RGB darkening is
14.91/15.51/7.44; green range 5..51 bytes.

**Conclusion:** native exposed overlapping shadows can darken further. A strict
non-accumulating union (take the darkest single-shadow result) is contradicted
by this fixture. This does not identify the exact blend equation or justify any
arbitrary multiplicative implementation. In particular it does not settle
multi-part TC self-overlap policy or restore its missing cast-shadow asset.

## Private evidence

All files are in the durable #161 worktree's `.local/native/`:

- `shadow288-nearAB.png`, `shadow288-A.png`, `shadow288-nearB.png`,
  `shadow288-towerGround.png`: accepted full-window both/A/B/ground controls.
- Corresponding `-crop.png`: identical 50×40 ROI, origin (1570,615).
- `shadow288-nearAB-crop.png` was replaced by the measurement crop; use the
  full image to inspect complete tower geometry.
- `shadow288-measurements.json`: samples and aggregate results.
- Earlier house and horizontally separated tower attempts are retained but
  rejected: no established exposed overlap. Test mode with only houses ended
  in defeat; this evidence is explicitly the editor compositor, not that test.
- `speed-final-x-close.png` records the inherited graphics settings. No graphics
  settings were changed, and no game restart occurred.

East-Asian TC and an in-match repetition remain unmeasured. The compositor
finding is useful evidence against imposing a universal union rule, not full
acceptance for #288.

## Building shadow transfer (#379)

Build 185872. `SpriteShadows_ps` reads the shadow atlas red channel.
`CombineTerrainSpriteSMP_ps.so` (SHA256
`1426e9467e7595e3debecb4d012ee924ccde1d1859a38ae698bb1c5a26fc84aa`)
binds `g_ModulationTexture` at t3 and `g_ShadowStrength`/`g_ShadowColor`
at c12.x/yzw. SHDR word 160 samples t3; 246–274 clamp its alpha to
[0, 0.375] then add it to itself. Words 291, 412–450 apply the profile
and interpolate terrain toward terrain × shadow colour. For Default black
at strength one the resulting transmission is `1 - 2 * clamp(a, 0, 0.375)`.

Space and registration check: fit just one integer translation to the eight
single-tower green ratios above, keeping the measured 48×24 displacement.
Graphic 4199 x1, first sample at (−63,−12) from A's hotspot, yields mask
bytes A 85/88/65/75 and B 41/56/51/61. Applying the shader transmission
in screenshot sRGB predicts the ratios with RMS error 0.007. Even the best
translation for `1 - a` in sRGB gives 0.200. This is an inferred registration,
not a recorded camera coordinate. On x2 art at the same 96×48 tile size, the
Lab's maximum single-tower ratio error is 0.029. Overlap is still approximate:
we retain source-over mask accumulation before the ceiling, not a recovered
blend state. Both towers give 0.248–0.253 vs native 0.260–0.295. No fitting
of missing sharpening, grade or bloom.

The Dark Age TC's two exposed shelter lobes are on **one** mask (graphic
435, annex 0), not the masks of the individual posts. The reference
plateau is 89/255 → 0.302 transmitted; there is no matched native TC
pixel pair. The owned `debug:smoke` checks that prediction and both
footprints, not an invented TC screenshot target. The old linear draw
gave 0.820/0.821. The new pass gives 0.302/0.302.
