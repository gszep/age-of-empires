# Motion comparison

Use two local fixed-camera clips with **one** visible white selection ellipse,
same task, playback speed and camera angle. Crop around the entire path before
analysis. Do not include UI, other selections or a panning camera. For farmers,
align first work after approach and trim before the walk back to storage.

```sh
node tools/motion/compare.mjs before.mp4 after.mp4 .local/new-report 1.3 1.3 24 24
```

The last four numbers are start times in seconds, then horizontal ring radii
in pixels **after** fitting each input into 480×280. The expected vertical
radius is half the horizontal one. FFmpeg decodes only local files, at 10 Hz
for the shorter overlapping interval or 60 seconds, whichever comes first.
At least 90% of samples on both sides must have a usable detection.

Open `index.html` in the new directory offline. It contains the measured
positions, not the recordings. `report.json` contains the same data, including
clip basenames and time offsets. The 5th–95th percentile spans describe screen
motion, **not** path length, individual pose changes, or game-time speed.
Zoom, clipping and compression can affect them. Check the raw clips as well.
The first calibration was on Lab clips only; validate the ring size and manual
landmarks on a native recording before relying on a DE comparison.

For the blue farmer fixture, the report also compares centered foreground
silhouettes within each moving segment. Two changes above 0.30 within 0.8 s
are evidence of changing pose. Missing masks are unscored; a frozen figure
translated over terrain should read as low change. This is a calibrated visual
check, not an action classifier for other player colors, zooms or camera motion.
