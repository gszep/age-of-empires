// OEL349ArabiaProbe.xs - Open Empires Lab native Arabia opening-geometry
// telemetry probe (issue #349). Sibling of OEL349Probe.xs (magic 349001);
// this probe writes magic 349002 frames.
//
// *** SINGLE PLAYER ONLY. ***
// Attach this script only to a new, private, single player skirmish or
// scenario on Arabia. Never run it in a multiplayer match, and never
// install it as a per-player AI script.
//
// Purpose: read-only measurement of player 1's opening map geometry.
// Once P1's Town Center (object id 109, found through P1's building
// query) exists, the probe writes ten frames, one per observed game
// second, sampling the first ten seconds of the match (ticks 1..10):
//   - the TC's own position;
//   - the five nearest Gaia trees (the up-to-5 TC straggler trees of
//     stragglers.inc) as Euclidean tile distances;
//   - the count of Gaia trees within 8.0 tiles (the straggler band used
//     by the reconciled ARABIA_V5 opening bounds);
//   - the nearest Gaia tree beyond that 8.0-tile band (the nearest
//     woodline; owned Arabia.rms places its global forest only with
//     set_avoid_player_start_areas, so no fixed band exists for it and
//     it is recorded as a measurement only);
//   - the nearest livestock (sheep, or the biome's goose/turkey/
//     capybara/pig starting herdable - all DAT class 58) across Gaia
//     and P1, plus how many stand within the reconciled band edge;
//   - the nearest forage bush (berries), gold mine and stone mine,
//     each with the count within its reconciled band edge.
// The reconciled band edges come from the owned DE Arabia sources
// (stragglers.inc, herdable_starting.inc, starting_resources.inc) as
// captured in tools/playtest-sweep/lib.mjs ARABIA_DE_OPENING_BOUNDS:
// sheep 14.0, berries 16.5, gold 17.5, stone 21.0, stragglers 8.0.
//
// Objects are enumerated by engine class queries, all values provenance
// checked against the pinned DAT (empires2_x2_p1.dat, build 185872):
//   DAT class  3 building   - Constants.xs cBuildingClass    = 903
//   DAT class  7 forage bush- Constants.xs cForageBushClass  = 907
//   DAT class  8 stone mine - Constants.xs cStoneMineClass   = 908
//   DAT class 15 tree       - Constants.xs cTreeClass        = 915
//   DAT class 48 ore mine   - Constants.xs cOreMineClass     = 948
//   DAT class 58 livestock  - Constants.xs cLivestockClass  = 958
// The Town Center is object id 109 ('RTWC', DAT class 3). Every
// straggler tree variant Arabia's biomes can spawn (1051 Dragon Tree,
// 2570 Monkey Puzzle, 414 Jungle Tree, 350 Pine, 348 Bamboo, 1053
// Bush B, 351 Palm, 1250 Dead Tree, 302 Bush A, 1349 Olive, 1717
// Birch) is DAT class 15, and every starting herdable variant (594
// Sheep, 1243 Goose, 833 Turkey, 2590 Capybara, 1245 Pig) is DAT
// class 58, so the class queries cover every biome.
//
// Privacy: only Gaia (player 0) and player 1 are ever queried. No other
// player's units, buildings or livestock are enumerated, read or
// followed, and no target is ever read. Sheep are queried for BOTH
// Gaia and P1 because herdable_starting.inc places the first starting
// herdable as a player-owned object and the rest as Gaia. Every unit
// access is guarded by an explicit prior xsDoesUnitExist check; no
// short-circuit chain protects any access (the file contains no && or
// || at all).
//
// Read-only guarantees: no RNG, no commands, no unit, player, diplomacy,
// attribute or task changes, no network messaging. The only mutating
// call is xsSetContextPlayer, which selects whose profile data file
// the mandated xsCreateFile(true) append targets (update 87863
// semantics); it does not touch the simulation.
//
// Time stamps: every frame records the game second actually observed
// via xsGetGameTime() at the moment that frame is written. The first
// frame is written at the first rule invocation that observes a game
// second of at least 1 with the TC present (tick 1); at most one frame
// is written per tick and never before the previous frame's actually
// observed stamp is at least one second old. A scheduler gap appears
// in the data as a real gap between recorded seconds, never as a
// catch-up burst and never as invented intermediate times.
//
// Failure handling: every field write is checked, and the first failed
// write stops all remaining field writes of that frame immediately.
// The failure latches, the sampler disarms permanently, a fixed
// diagnostic is chatted, and no success marker is emitted. The frame's
// close is always attempted and checked as well; a failed close or an
// incomplete frame is never accepted - not even for the last frame.
// The in-game success line only reports that every write and every
// close returned success; it is NOT proof of persistence. Require BOTH
// that final line and the complete stream. Output may be buffered
// until exit: after the game ends, read the .xsdat externally and
// corroborate that it holds exactly 10 whole 84-byte frames with magic
// 349002, contiguous sequence numbers 0..9 and plausible per-second
// timestamps before trusting any measurement.
//
// Chat output is limited to fixed lines that contain no names and no
// unit identifiers:
//   startup: "OEL349A: single-player Arabia opening-geometry probe active; waiting for P1 Town Center (unit 109)."
//   seq 0:   "OEL349A: sample 0 written; opening-geometry run started."
//   seq 9:   "OEL349A: sample 9 written; opening-geometry run finished. Corroborate externally."
//   timeout: "OEL349A FAILURE: P1 Town Center (unit 109) not available within 120 game seconds; no telemetry written."
//   file:    "OEL349A FAILURE: telemetry file error; sampling stopped."
//
// Frame format: one 84-byte frame per sample, exact typed order, no
// other bytes. Byte order and native sizes are unverified until a
// canary run reads the file back (validate_arabia.mjs checks them
// post-exit). All distances are Euclidean, computed with sqrt over
// tile-space positions.
//   int   magic = 349002
//   int   seq (0..9)
//   int   gameTimeSec (game second observed at write time)
//   int   tcStatus (1 = P1 Town Center found, 0 = not found this tick)
//   float tcX, float tcY (TC position; -1.0 when tcStatus != 1)
//   int   stragglerCount (Gaia trees within 8.0 tiles of the TC)
//   float treeDist0..treeDist4 (five nearest Gaia tree distances,
//                                ascending; -1.0 for absent slots)
//   float woodlineDist (nearest Gaia tree distance beyond 8.0 tiles;
//                       -1.0 when none)
//   int   sheepCount (livestock within 14.0 tiles, Gaia and P1)
//   float sheepDist (nearest livestock distance; -1.0 when none)
//   int   berryCount (forage bushes within 16.5 tiles)
//   float berryDist (nearest forage bush distance; -1.0 when none)
//   int   goldCount (gold mines within 17.5 tiles)
//   float goldDist (nearest gold mine distance; -1.0 when none)
//   int   stoneCount (stone mines within 21.0 tiles)
//   float stoneDist (nearest stone mine distance; -1.0 when none)
// When tcStatus != 1 the position and all distance fields are the
// -1.0 sentinel and all five counts are 0: a frame without a reference
// point never invents geometry.
//
// Canary items this probe cannot verify from inside the game (all are
// checked post-exit by validate_arabia.mjs, and all must be confirmed
// by one private canary run before the numbers are trusted):
//   - byte order and native int/float sizes of the .xsdat stream;
//   - whether xsGetPlayerUnitIds enumerates Gaia (player 0) objects
//     and P1 buildings when given a class id (documented for units;
//     resources and buildings are unverified until the canary reads
//     back nonzero counts and plausible distances);
//   - whether xsGetUnitPosition reports tile-space floats (the
//     validator sanity-checks magnitudes against plausible map
//     bounds instead of assuming them).
//
// Attaching (single player only): place this file as
// OEL349ArabiaProbe.xs in the game's resources/_common/xs folder next
// to Constants.xs and load it from a private custom random map script
// with "#includeXS OEL349ArabiaProbe.xs" before <PLAYER_SETUP>, or
// reference it by name in a private scenario.
//
// Function provenance: the functions below are official AoE2:DE XS as
// documented on the Forgotten Empires XS scripting page and the
// community UGC XS reference it links (xsGetPlayerUnitIds,
// xsDoesUnitExist, xsGetUnitOwner, xsGetUnitPosition,
// xsGetUnitObjectId, xsGetGameTime, xsCreateFile, xsWriteInt,
// xsWriteFloat, xsCloseFile, xsChatData), plus the same engine
// surface's array/vector/context functions (xsArrayGetSize,
// xsArrayGetInt, xsVectorGetX, xsVectorGetY, xsVectorSet,
// xsSetContextPlayer), the sqrt math builtin, rule support and the
// engine's canonical loop syntax as used by the shipped Effects.xs
// ("for (i = 0; < bound)").

extern const int OEL349A_MAGIC = 349002;
extern const int OEL349A_PLAYER = 1;
extern const int OEL349A_GAIA = 0;
extern const int OEL349A_TC_OBJECT_ID = 109;
extern const int OEL349A_BUILDING_CLASS = 903;
extern const int OEL349A_TREE_CLASS = 915;
extern const int OEL349A_FORAGE_CLASS = 907;
extern const int OEL349A_GOLD_CLASS = 948;
extern const int OEL349A_STONE_CLASS = 908;
extern const int OEL349A_LIVESTOCK_CLASS = 958;
extern const int OEL349A_LAST_SEQ = 9;
extern const int OEL349A_FIRST_SAMPLE_SEC = 1;
extern const int OEL349A_SAMPLE_INTERVAL_SEC = 1;
extern const int OEL349A_STARTUP_TIMEOUT_SEC = 120;

int oel349aSeq = -1;
int oel349aLastStamp = -1;
int oel349aStartSec = -1;
bool oel349aFinished = false;
bool oel349aAnnounced = false;
int oel349aBuildingArr = -1;
int oel349aTreeArr = -1;
int oel349aLivestockGaiaArr = -1;
int oel349aLivestockPlayerArr = -1;
int oel349aForageArr = -1;
int oel349aGoldArr = -1;
int oel349aStoneArr = -1;
int oel349aTcStatus = 0;
float oel349aTcX = -1.0;
float oel349aTcY = -1.0;
int oel349aStragglerCount = 0;
float oel349aTree0 = -1.0;
float oel349aTree1 = -1.0;
float oel349aTree2 = -1.0;
float oel349aTree3 = -1.0;
float oel349aTree4 = -1.0;
float oel349aWoodline = -1.0;
int oel349aSheepCount = 0;
float oel349aSheepDist = -1.0;
int oel349aBerryCount = 0;
float oel349aBerryDist = -1.0;
int oel349aGoldCount = 0;
float oel349aGoldDist = -1.0;
int oel349aStoneCount = 0;
float oel349aStoneDist = -1.0;
float oel349aScanDist = -1.0;
int oel349aScanCount = 0;

// One-time startup status. Fixed line, no identifiers.
void OEL349AAnnounce() {
  if (oel349aAnnounced == false) {
    oel349aAnnounced = true;
    xsChatData("OEL349A: single-player Arabia opening-geometry probe active; waiting for P1 Town Center (unit 109).");
  }
}

// Euclidean distance in the tile plane.
float OEL349ADistance(float ax = -1.0, float ay = -1.0, float bx = -1.0, float by = -1.0) {
  float dx = ax - bx;
  float dy = ay - by;
  return (sqrt(dx * dx + dy * dy));
}

// Nearest of two distances, treating the -1.0 sentinel as absent.
float OEL349AMinDist(float a = -1.0, float b = -1.0) {
  if (a < 0.0) {
    return (b);
  }
  if (b < 0.0) {
    return (a);
  }
  if (a < b) {
    return (a);
  }
  return (b);
}

// Insert one tree distance into the ascending five-nearest list.
// Empty slots hold the -1.0 sentinel and appear only at the tail, so
// the slot-by-slot checks below keep the list sorted with no loop, no
// break, no continue and no short-circuit chain.
void OEL349ATreeInsert(float d = -1.0) {
  if (oel349aTree0 < 0.0) {
    oel349aTree0 = d;
  } else {
    if (d < oel349aTree0) {
      oel349aTree4 = oel349aTree3;
      oel349aTree3 = oel349aTree2;
      oel349aTree2 = oel349aTree1;
      oel349aTree1 = oel349aTree0;
      oel349aTree0 = d;
    } else {
      if (oel349aTree1 < 0.0) {
        oel349aTree1 = d;
      } else {
        if (d < oel349aTree1) {
          oel349aTree4 = oel349aTree3;
          oel349aTree3 = oel349aTree2;
          oel349aTree2 = oel349aTree1;
          oel349aTree1 = d;
        } else {
          if (oel349aTree2 < 0.0) {
            oel349aTree2 = d;
          } else {
            if (d < oel349aTree2) {
              oel349aTree4 = oel349aTree3;
              oel349aTree3 = oel349aTree2;
              oel349aTree2 = d;
            } else {
              if (oel349aTree3 < 0.0) {
                oel349aTree3 = d;
              } else {
                if (d < oel349aTree3) {
                  oel349aTree4 = oel349aTree3;
                  oel349aTree3 = d;
                } else {
                  if (oel349aTree4 < 0.0) {
                    oel349aTree4 = d;
                  } else {
                    if (d < oel349aTree4) {
                      oel349aTree4 = d;
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}

// One pass over a class query's unit-id array: keep the nearest
// distance to the TC and count units within bandTiles of it. Results
// land in the shared scan slots; the caller reads them before its next
// scan. Every unit access is guarded by an explicit prior existence
// check. A negative array handle (failed query) counts nothing.
void OEL349AScanList(int arrId = -1, float band = 0.0) {
  oel349aScanDist = -1.0;
  oel349aScanCount = 0;
  int total = 0;
  int i = 0;
  int unitId = -1;
  float d = 0.0;
  float px = 0.0;
  float py = 0.0;
  vector pos = xsVectorSet(0.0, 0.0, 0.0);
  if (arrId >= 0) {
    total = xsArrayGetSize(arrId);
    for (i = 0; < total) {
      unitId = xsArrayGetInt(arrId, i);
      if (xsDoesUnitExist(unitId)) {
        pos = xsGetUnitPosition(unitId);
        px = xsVectorGetX(pos);
        py = xsVectorGetY(pos);
        d = OEL349ADistance(oel349aTcX, oel349aTcY, px, py);
        if (oel349aScanDist < 0.0) {
          oel349aScanDist = d;
        } else {
          if (d < oel349aScanDist) {
            oel349aScanDist = d;
          }
        }
        if (d <= band) {
          oel349aScanCount = oel349aScanCount + 1;
        }
      }
    }
  }
}

// Find P1's Town Center: the first P1-owned live unit in P1's
// building-class query whose object id is 109. Only the winning
// candidate is ever read; later candidates are skipped once a TC is
// found, and no non-P1 building is ever touched.
bool OEL349AFindTc() {
  oel349aTcStatus = 0;
  oel349aTcX = -1.0;
  oel349aTcY = -1.0;
  int total = 0;
  int i = 0;
  int unitId = -1;
  int owner = -1;
  int objectId = -1;
  bool exists = false;
  vector pos = xsVectorSet(0.0, 0.0, 0.0);
  oel349aBuildingArr = xsGetPlayerUnitIds(OEL349A_PLAYER, OEL349A_BUILDING_CLASS, oel349aBuildingArr);
  if (oel349aBuildingArr < 0) {
    return (false);
  }
  total = xsArrayGetSize(oel349aBuildingArr);
  for (i = 0; < total) {
    if (oel349aTcStatus == 0) {
      unitId = xsArrayGetInt(oel349aBuildingArr, i);
      exists = xsDoesUnitExist(unitId);
      if (exists) {
        owner = xsGetUnitOwner(unitId);
        if (owner == OEL349A_PLAYER) {
          objectId = xsGetUnitObjectId(unitId);
          if (objectId == OEL349A_TC_OBJECT_ID) {
            pos = xsGetUnitPosition(unitId);
            oel349aTcX = xsVectorGetX(pos);
            oel349aTcY = xsVectorGetY(pos);
            oel349aTcStatus = 1;
          }
        }
      }
    }
  }
  return (oel349aTcStatus == 1);
}

// Tree pass: stragglers within the 8.0-tile band, the five nearest
// tree distances, and the nearest woodline beyond the band. Trees are
// Gaia objects (DAT class 15), which includes every straggler variant
// Arabia's biomes can spawn.
void OEL349AMeasureTrees() {
  int total = 0;
  int i = 0;
  int unitId = -1;
  float d = 0.0;
  float px = 0.0;
  float py = 0.0;
  vector pos = xsVectorSet(0.0, 0.0, 0.0);
  oel349aTreeArr = xsGetPlayerUnitIds(OEL349A_GAIA, OEL349A_TREE_CLASS, oel349aTreeArr);
  if (oel349aTreeArr >= 0) {
    total = xsArrayGetSize(oel349aTreeArr);
    for (i = 0; < total) {
      unitId = xsArrayGetInt(oel349aTreeArr, i);
      if (xsDoesUnitExist(unitId)) {
        pos = xsGetUnitPosition(unitId);
        px = xsVectorGetX(pos);
        py = xsVectorGetY(pos);
        d = OEL349ADistance(oel349aTcX, oel349aTcY, px, py);
        if (d <= 8.0) {
          oel349aStragglerCount = oel349aStragglerCount + 1;
        }
        OEL349ATreeInsert(d);
        if (d > 8.0) {
          if (oel349aWoodline < 0.0) {
            oel349aWoodline = d;
          } else {
            if (d < oel349aWoodline) {
              oel349aWoodline = d;
            }
          }
        }
      }
    }
  }
}

// One complete independent measurement: reset every slot, find the TC,
// and only when the TC exists measure geometry against it. No
// measurement is cached between ticks; each frame is a fresh
// snapshot, so a frame without a TC carries sentinels, never stale
// numbers.
void OEL349AMeasure() {
  float gaiaSheepDist = -1.0;
  int gaiaSheepCount = 0;
  oel349aTcStatus = 0;
  oel349aTcX = -1.0;
  oel349aTcY = -1.0;
  oel349aStragglerCount = 0;
  oel349aTree0 = -1.0;
  oel349aTree1 = -1.0;
  oel349aTree2 = -1.0;
  oel349aTree3 = -1.0;
  oel349aTree4 = -1.0;
  oel349aWoodline = -1.0;
  oel349aSheepCount = 0;
  oel349aSheepDist = -1.0;
  oel349aBerryCount = 0;
  oel349aBerryDist = -1.0;
  oel349aGoldCount = 0;
  oel349aGoldDist = -1.0;
  oel349aStoneCount = 0;
  oel349aStoneDist = -1.0;
  OEL349AFindTc();
  if (oel349aTcStatus == 1) {
    OEL349AMeasureTrees();
    // Livestock is the one type split across two owners: the first
    // starting herdable is player-owned, the rest are Gaia. Scan both
    // queries and combine: nearest of the two distances, summed count.
    oel349aLivestockGaiaArr = xsGetPlayerUnitIds(OEL349A_GAIA, OEL349A_LIVESTOCK_CLASS, oel349aLivestockGaiaArr);
    OEL349AScanList(oel349aLivestockGaiaArr, 14.0);
    gaiaSheepDist = oel349aScanDist;
    gaiaSheepCount = oel349aScanCount;
    oel349aLivestockPlayerArr = xsGetPlayerUnitIds(OEL349A_PLAYER, OEL349A_LIVESTOCK_CLASS, oel349aLivestockPlayerArr);
    OEL349AScanList(oel349aLivestockPlayerArr, 14.0);
    oel349aSheepDist = OEL349AMinDist(gaiaSheepDist, oel349aScanDist);
    oel349aSheepCount = gaiaSheepCount + oel349aScanCount;
    oel349aForageArr = xsGetPlayerUnitIds(OEL349A_GAIA, OEL349A_FORAGE_CLASS, oel349aForageArr);
    OEL349AScanList(oel349aForageArr, 16.5);
    oel349aBerryDist = oel349aScanDist;
    oel349aBerryCount = oel349aScanCount;
    oel349aGoldArr = xsGetPlayerUnitIds(OEL349A_GAIA, OEL349A_GOLD_CLASS, oel349aGoldArr);
    OEL349AScanList(oel349aGoldArr, 17.5);
    oel349aGoldDist = oel349aScanDist;
    oel349aGoldCount = oel349aScanCount;
    oel349aStoneArr = xsGetPlayerUnitIds(OEL349A_GAIA, OEL349A_STONE_CLASS, oel349aStoneArr);
    OEL349AScanList(oel349aStoneArr, 21.0);
    oel349aStoneDist = oel349aScanDist;
    oel349aStoneCount = oel349aScanCount;
  }
}

// One complete 84-byte frame, stamped with the game second actually
// observed when it is written. Measurement completes before the file
// is touched. Appends only (xsCreateFile(true)); the first failed
// field write stops all remaining field writes; the close is always
// attempted and checked, and the frame is only accepted when every
// write and the close all succeeded. Context is P1 before opening and
// -1 before closing, per update 87863.
bool OEL349AWriteSample(int seq = 0) {
  int stampSec = xsGetGameTime();
  OEL349AMeasure();
  xsSetContextPlayer(OEL349A_PLAYER);
  bool opened = xsCreateFile(true);
  if (opened == false) {
    xsSetContextPlayer(-1);
    return (false);
  }
  bool ok = xsWriteInt(OEL349A_MAGIC);
  if (ok == true) {
    ok = xsWriteInt(seq);
  }
  if (ok == true) {
    ok = xsWriteInt(stampSec);
  }
  if (ok == true) {
    ok = xsWriteInt(oel349aTcStatus);
  }
  if (ok == true) {
    ok = xsWriteFloat(oel349aTcX);
  }
  if (ok == true) {
    ok = xsWriteFloat(oel349aTcY);
  }
  if (ok == true) {
    ok = xsWriteInt(oel349aStragglerCount);
  }
  if (ok == true) {
    ok = xsWriteFloat(oel349aTree0);
  }
  if (ok == true) {
    ok = xsWriteFloat(oel349aTree1);
  }
  if (ok == true) {
    ok = xsWriteFloat(oel349aTree2);
  }
  if (ok == true) {
    ok = xsWriteFloat(oel349aTree3);
  }
  if (ok == true) {
    ok = xsWriteFloat(oel349aTree4);
  }
  if (ok == true) {
    ok = xsWriteFloat(oel349aWoodline);
  }
  if (ok == true) {
    ok = xsWriteInt(oel349aSheepCount);
  }
  if (ok == true) {
    ok = xsWriteFloat(oel349aSheepDist);
  }
  if (ok == true) {
    ok = xsWriteInt(oel349aBerryCount);
  }
  if (ok == true) {
    ok = xsWriteFloat(oel349aBerryDist);
  }
  if (ok == true) {
    ok = xsWriteInt(oel349aGoldCount);
  }
  if (ok == true) {
    ok = xsWriteFloat(oel349aGoldDist);
  }
  if (ok == true) {
    ok = xsWriteInt(oel349aStoneCount);
  }
  if (ok == true) {
    ok = xsWriteFloat(oel349aStoneDist);
  }
  xsSetContextPlayer(-1);
  bool closed = xsCloseFile();
  if (ok == true) {
    if (closed == true) {
      oel349aLastStamp = stampSec;
      return (true);
    }
  }
  return (false);
}

// Periodic driver. Loop-free per invocation: at most one frame is
// written per tick. Startup waits for P1's Town Center with a bounded
// timeout and writes nothing if it never appears. The first frame is
// written only once a game second of at least 1 is actually observed
// (tick 1); later frames are written only after the previous frame's
// actually observed stamp is at least one second old, so a late tick
// produces one frame stamped with the late, actually observed second -
// never a burst of frames with invented past times.
void OEL349ATick() {
  if (oel349aFinished) {
    return;
  }
  OEL349AAnnounce();
  int now = xsGetGameTime();
  if (oel349aStartSec < 0) {
    oel349aStartSec = now;
  }
  if (oel349aSeq < 0) {
    int waited = now - oel349aStartSec;
    if (waited > OEL349A_STARTUP_TIMEOUT_SEC) {
      oel349aFinished = true;
      xsChatData("OEL349A FAILURE: P1 Town Center (unit 109) not available within 120 game seconds; no telemetry written.");
      return;
    }
    bool hasTc = OEL349AFindTc();
    if (hasTc == true) {
      if (now >= OEL349A_FIRST_SAMPLE_SEC) {
        if (OEL349AWriteSample(0) == true) {
          oel349aSeq = 0;
          xsChatData("OEL349A: sample 0 written; opening-geometry run started.");
        } else {
          oel349aFinished = true;
          xsChatData("OEL349A FAILURE: telemetry file error; sampling stopped.");
        }
      }
    }
    return;
  }
  if (oel349aSeq < OEL349A_LAST_SEQ) {
    int elapsed = now - oel349aLastStamp;
    if (elapsed >= OEL349A_SAMPLE_INTERVAL_SEC) {
      int next = oel349aSeq + 1;
      if (OEL349AWriteSample(next) == true) {
        oel349aSeq = next;
        if (next == OEL349A_LAST_SEQ) {
          oel349aFinished = true;
          xsChatData("OEL349A: sample 9 written; opening-geometry run finished. Corroborate externally.");
        }
      } else {
        oel349aFinished = true;
        xsChatData("OEL349A FAILURE: telemetry file error; sampling stopped.");
      }
    }
  }
}

// Random map load entry point: report status only. All sampling is
// driven by the rule below.
void main() {
  OEL349AAnnounce();
}

rule OEL349ArabiaSampler active minInterval 1
{
  OEL349ATick();
}
