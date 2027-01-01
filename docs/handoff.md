# Handoff

Current operational pointers; delivered scope is in [status](status.md), and the
tracker is the queue. Keep checkpoint narratives in feature evidence or dated
reviews. Do not append old test counts here as if they describe the latest tree.

## Source, releases and deployment (January 1, 2027)

### Integrated main and served versions

- `main` carries the full Path 1 sprint through Batch 18 (format 20, protocol
  12): 40 pure-view AoE2:DE UX improvements, zero-seam terrain/shoreline blend
  windows (`#113`/`#284`/`#320`), hand-authored historical co-op campaigns
  (Hastings 1066 2v1, Windsor 1216 2v2, Grand Siege of Windsor 2v3), household
  LAN co-op lobby with out-of-band All/Team chat (`#318`) and isometric/board
  allied flares (`#316`), Example AI `#124` finishing repertoire & passing
  `AI_PROGRESS_ACCEPTANCE=1`, `#413` 6-co-miner unstack, `#382` sparse seat
  accessors, native `.aoe2scenario` reader (`#309`), `#420` Grove wood-retask
  fix, and the `#354`/`#378` safe-point compression round (`verify:owned`
  reduced `1413.9s -> 1138.1s`, `-19.5%`; `test_import_aoe2.py` split into five
  focused test modules).
- **Household endpoints**:
  - Ysgramor `:5173` (`open-empires-shared.service`) serves the latest
    `play-20270101-*` pinned release with byte-identical backup verification of
    `.local/shared-match.json` on every rollout; previous releases remain for
    rollback via `node tools/install-shared.mjs host <releaseDir>`.
  - Ysgramor `:5175` runs Live 1v1 vs Astra 6.3 Fast (`MATCH_LIVE_MIND=1`,
    `/__match/ai/status`).
  - Artemis `:5174` runs `tools/shared-join.mjs` against Ysgramor.
  - Note: Ysgramor's live `public/imported/aoe2/blends/` still carries the
    classic blend sheets (covered cleanly by the renderer's classic fallback)
    until an explicit owned-asset blend import rollout is run on Ysgramor.
- **Public client** is deployed automatically from GitHub Actions
  (`.github/workflows/deploy.yml`) via Workload Identity Federation scoped to
  this repository, gating on `verify:full` plus `deploy/gcp.sh`'s public-only
  boundary check; watch runs with `gh run list --workflow=deploy.yml`.

### Environment facts you will hit immediately

- **Source resolution is pin-validated (#334, verified November 1)**:
  `tools/depot.py` auto-chooses only a depot tree whose DAT
  is the build `tools/aoe2-source.json` pins, and discovers installed-copy
  facades by the documented `~/.local/share/aoe2de-*-facade` naming
  convention ([owned-assets-setup](owned-assets-setup.md)). Measured on
  Artemis: the stale SteamCMD content is skipped, the 185872 facade resolves
  with no env var (`tools/depot.py --check` MATCH; the import-test module
  resolves the facade; the full owned checkpoint passed without an override).
  Ysgramor's valid SteamCMD tree is expected to keep
  resolving as before — that order is covered by the resolver's fixture
  test, not yet re-measured on that host. An explicit `AOE2DE_DEPOT_ROOT` is
  still used as given — `uv run --locked python tools/depot.py --check`
  reports any root's DAT hash against the pin without importing.
- gcloud on Artemis: `contact@gszep.com` was re-authenticated October 18 into
  the private `empires-deploy` config only; the human `default` config is
  unchanged. Actions deploys do not use this login at all.

## What the decompilation rounds produced, and how to use them

### Committed, durable evidence (read these first)

- [aoe2de-binary-learnings.md](aoe2de-binary-learnings.md) — the behavioral
  comparison: what the native audit showed, what we deliberately retain
  (plain-data rules/instance split, single-runtime architecture), and the
  candidate gaps with their evidence limits.
- [aoe2de-native-machinery-notes.md](aoe2de-native-machinery-notes.md) — prose
  analysis of the 11 priority decompiles (ActionObject::stop cluster,
  UnitAIModule teardown, task-bounds guards, PeriodicTask, cheat handler,
  scenario list, name tables, xDS assertion), including which decompiles were
  too poor to analyze and why.
- [formation-slots-evaluation.md](formation-slots-evaluation.md) — the measured
  **no-adopt** decision on formation slots (0.60–1.08 tile arrival radii at seed
  42 across 9/12/25-unit, mixed-radii, reverse and long-distance groups). Do not
  re-open formation slots without new native measurements (#311) first; the
  harness `tools/formation_slots_eval.mts` stays for re-measurement.

### Private raw evidence (Artemis only, never committed)

`/home/gszep/Documents/repos/age-of-empires/.local/worktrees/rea-audit-20261014/.local/rea-audit/`:
full objdump disassembly of all 24 binaries (`disasm/*.asm`, ~1.3 GB),
both-build string xref corpora (`disasm/big-xrefs*.json`, 1,866+1,919
referenced strings with function attribution), the `.pdata` function-table diff,
string-set build diffs, the recovered source-tree inventory (330 files:
`Aoc/Source/Game/{ai,objects,World,Comm,XS}`, RelicLink `Worldwide*`, XAL,
WPFG), `learnings-brief.md`, and the 11 priority pseudocode functions
(`ghidra/targeted-decompiles.c`, 5,238 lines). Behavioral facts only; never copy
pseudocode or disassembly into the repository.

### Leverage points worth acting on

- **Shared contract naming (#315)**: native diagnostics name the real contract —
  `ActionAttack::setState`, `ActionGather::update: state=%d (%s), timer=%f`,
  `ActionObject::stop (state, worldTime)`, `UnitAIModule`, task-bounds guards,
  `PeriodicTask`, `GiveResourceTaskProcessor`. Adopt vocabulary where it
  reduces confusion; ours stays authoritative where it is clearer.
- **Formation vocabulary**: column/line categories, widest line,
  per-slot offset/depth, `AttackPlanType`, locked types — useful for any future
  group-movement work after #311 native capture, per the no-adopt decision.
- **Desync telemetry**: native settings strings (`DesyncTrackingEnabled`,
  `DesyncUploadsWanted`, `SimulationFps`) motivated the #332 receipt; further
  desync diagnostics should build on that receipt rather than new formats.
- **Cheats**: a native `CheatCode` machinery cluster with classic strings is
  compiled into the exe (machinery notes §cheat handler). A bounded, playful
  slice if ever prioritized; keep it gated like `CheatsEnabled`.
- **UI strings** worth mining for shared-play polish: `RightClickGarrisonDropdown`,
  `MinimapFilter*`, `BattleFormations`, minimap player stats.
- **Do not re-litigate the no-adopts**: formation slots (measured), TLS/lock-free
  machinery (unsuitable by design), binary-verbatim class hierarchies
  (our JSON-serializable entities are deliberate).

### Reproducing decompiles cheaply (the hard-won method)

Full-binary auto-analysis of the 71 MB exe is all-or-nothing: ~13 CPU-hours were
lost across seven attempts before the working method landed. Use the targeted
path instead: Ghidra headless with `-noanalysis` + a postScript that creates
each function from its `.pdata` RUNTIME_FUNCTION start and decompiles it —
11 functions in ~10 minutes. The scripts (`DisableSlowAnalyzers`,
`DumpAnalyzerOptions`, `TargetedDecompiles`) live in the audit worktree's
`ghidra/direct-scripts/`; Ghidra projects must live in dot-free paths. If you
must run full analysis: disable "Decompiler Parameter ID"/"Decompiler Switch
Analysis" first, supervise under systemd (session-attached shells die with
server restarts), and verify configuration with the options-dump before
committing hours.

## Standing follow-ups

- **Human decisions:** `#323` (keep/drop BC4 mask sidecars, +9.7 GB) and `#357`
  (retire or retain old-replay compatibility markers).
- **Live human verification:** `#375` (shared multiplayer right-click delay —
  fixed in `66d3fd2`, kept open awaiting live confirmation in a reloaded tab).
- **Native Steam AoE2:DE private single-player telemetry captures** (`#349`,
  `#272`, `#322`): strictly private single-player overlay only; unattended
  launch cleanly aborted on Steam's `SynchronizingCloud "syncfailed"` dialog
  with fail-closed overlay cleanup (`cleanup.ok: true`). Requires one human
  click on Steam Cloud Sync before automated single-player capture runs.
- **Ysgramor owned-blend sync:** run or sync `#113` zero-seam blend imports
  (`npm run import:aoe2`) onto Ysgramor during a planned maintenance window to
  replace the classic fallback blend sheets live on Ysgramor.
- **Deploy-gate consolidation:** `.github/workflows/deploy.yml` re-runs
  `verify:full` after CI; gating on the same commit's CI receipt can trim deploy
  time.
