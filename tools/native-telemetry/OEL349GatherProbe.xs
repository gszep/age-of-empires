// OEL349GatherProbe.xs - Open Empires Lab native gather-rate and
// villager-spacing telemetry probe (issue #349).
//
// *** SINGLE PLAYER ONLY. ***
// Attach this script only to a new, private, single player skirmish or
// scenario. Never run it in a multiplayer match, and never install it as
// a per-player AI script.
//
// Purpose: read-only instrumentation of player 1's first eight villagers
// (unit class 904) while they work gatherable resources - gold mining,
// stone mining, berry foraging and lumberjacking are the intended
// activities. Once eight distinct P1 villagers exist, their reference
// IDs are pinned permanently. The probe never chooses replacements.
// Native reuse of an actor ID could make a different unit look like the
// original; the parser treats a pin that stops being P1 as fully redacted
// rather than trusting identity continuity. Sampling aims for one frame
// per game second, 181 frames in total (sequence 0 through 180), each
// recording P1's banked food, wood, stone and gold, and per pinned
// villager: position, carried food/wood/stone/gold/berries, and the
// position of the villager's current gather target when that target is a
// live gaia unit. Those fields measure per-second banked income, carry
// transitions (loading and depositing), minimum pairwise villager
// spacing and node clearance after the fact, externally, from the file.
//
// Time stamps: every frame records the game second actually observed via
// xsGetGameTime() at the moment that frame is written. Frames are never
// stamped with scheduled or past times, and the sampler never catches up
// after a late tick: at most one frame is written per tick, so a
// scheduler gap appears in the data as a real gap between recorded
// seconds, and never as invented intermediate times.
//
// Privacy: never read or follow a target that is not gaia. The villager
// row first checks existence, then P1 ownership, before any detail is
// read. A non-P1 pin gets only its original pin and status 2. The
// villager's current target is followed only when it exists and its
// owner is gaia (player 0); only then are the target's object id and
// position recorded. A target that is missing, a building of any
// player, or a unit of any non-gaia player - including P1's own farms
// or drop sites - contributes no target fields at all: targetId stays -1
// and the target slots stay -1.0. Gaia units are scenery and resources;
// they reveal nothing about any opponent. No names, no chat text from
// the game, no other player is ever queried.
//
// Read-only guarantees: no RNG, no commands, no unit, player, diplomacy,
// attribute or task changes, no other players sampled, no network
// messaging. The only mutating call is xsSetContextPlayer, which selects
// whose profile data file the mandated xsCreateFile(true) append targets
// (update 87863 semantics); it does not touch the simulation.
//
// Carried-resource storage ids follow the engine resource table (the
// UGC XS resource reference and this repository's importer both read
// them this way): 0 food, 1 wood, 2 stone, 3 gold, 15 meat, 16 berries,
// 17 fish. A berry forager holds storage 16 while working and banks
// food on deposit, so both slots are sampled. Meat (shepherding) and
// fish (fishing) are out of scope for this probe and are not sampled.
//
// Failure handling: every field write is checked, and the first failed
// write stops all remaining field writes of that frame immediately. The
// failure latches, the sampler disarms permanently, a fixed diagnostic
// is chatted, and no success marker is emitted. The frame's close is
// always attempted and checked as well, and a failed close or an
// incomplete frame is never accepted - not even for the last frame. The
// in-game success line only reports that every write and every close
// returned success; it is NOT proof of persistence. Require BOTH that
// final line and the complete stream. Output may be buffered until exit:
// after the game ends, read the .xsdat externally and corroborate that
// it holds exactly 181 whole 508-byte frames with magic 349101,
// contiguous sequence numbers 0..180 and plausible per-second timestamps
// before trusting any telemetry (validate_gather.mjs does this).
//
// Chat output is limited to fixed lines that contain no names, no unit
// identifiers and no opponent data:
//   startup: "OEL349G: single-player gather-spacing probe active; waiting for 8 P1 villagers (class 904)."
//   seq 0:   "OEL349G: sample 0 written; gather run started."
//   seq 90:  "OEL349G: sample 90 written; run halfway."
//   seq 180: "OEL349G: sample 180 written; run finished. Corroborate externally."
//   timeout: "OEL349G FAILURE: 8 P1 villagers (class 904) not available within 300 game seconds; no telemetry written."
//   file:    "OEL349G FAILURE: telemetry file error; sampling stopped."
//
// Frame format: one 508-byte frame per sample, exact typed order, no
// other bytes. Byte order and native sizes are unverified until a canary
// run reads the file back.
//   Header (7 fields):
//           int magic = 349101
//           int seq (0..180)
//           int gameTimeSec (game second observed at write time)
//           float bankedFood (P1 food stock; berry and meat deposits land here)
//           float bankedWood (P1 wood stock)
//           float bankedStone (P1 stone stock)
//           float bankedGold (P1 gold stock)
//   Exactly eight rows, each (15 fields):
//           int pinnedId
//           int status (1 = exists and still P1, 0 = missing, 2 = not P1)
//           int owner (1 for status 1; -1 otherwise)
//           int objectId (P1 villager's object/type id; -1 otherwise)
//           int targetId (reference id of the villager's current live
//                         gaia target; -1 when there is none)
//           int targetObjectId (gaia target's object/type id; -1 otherwise)
//           float X, float Y (villager position; -1.0 for status != 1)
//           float heldFood, heldWood, heldStone, heldGold, heldBerries
//                        (storage 0/1/2/3/16 carried by the villager;
//                         -1.0 for status != 1)
//           float targetX, floatY (gaia target position; -1.0 when the
//                        target is not recorded)
//   For status != 1 only pinnedId and status carry real values; all
//   thirteen remaining fields are -1 / -1.0. For an untargeted or
//   non-gaia-targeted villager, targetId, targetObjectId, targetX and
//   targetY are -1 / -1.0 while the villager's own fields stay live:
//   a villager walking to a deposit carries resources with no recorded
//   target, which is exactly the deposit leg of a carry transition.
//
// Attaching (single player only): place this file as
// OEL349GatherProbe.xs in the game's resources/_common/xs folder next to
// Constants.xs and load it from a private custom random map script with
// "#includeXS OEL349GatherProbe.xs" before <PLAYER_SETUP>, or reference
// it by name in a private scenario. Give P1 at least eight villagers
// tasked to gold, stone, berries and trees before the 300 game second
// startup window ends; a standard random map start has three, so a
// canary usually trains the rest or places them in the scenario editor.
//
// Function provenance: the functions below are official AoE2:DE XS as
// documented on the Forgotten Empires XS scripting page
// (xsGetPlayerUnitIds, xsDoesUnitExist, xsGetUnitOwner, xsGetUnitPosition,
// xsGetUnitObjectId, xsGetUnitTargetUnitId, xsGetUnitAttributeHeld,
// xsPlayerAttribute, xsGetGameTime, xsCreateFile, xsWriteInt, xsWriteFloat,
// xsCloseFile, xsChatData), plus the same engine surface's array/vector/
// context functions (xsArrayGetSize, xsArrayGetInt, xsVectorGetX,
// xsVectorGetY, xsSetContextPlayer) and rule support. The only numeric
// literal with engine meaning is OEL349G_BERRY_STORAGE = 16, the engine
// berry storage resource id, per the UGC XS resource reference and this
// repository's own importer (RESOURCE_NAMES).

extern const int OEL349G_MAGIC = 349101;
extern const int OEL349G_PLAYER = 1;
extern const int OEL349G_GAIA_PLAYER = 0;
extern const int OEL349G_VILLAGER_CLASS = 904;
extern const int OEL349G_REQUIRED_UNITS = 8;
extern const int OEL349G_LAST_SEQ = 180;
extern const int OEL349G_MARKER_SEQ = 90;
extern const int OEL349G_SAMPLE_INTERVAL_SEC = 1;
extern const int OEL349G_STARTUP_TIMEOUT_SEC = 300;
extern const int OEL349G_BERRY_STORAGE = 16;

int oel349gIdArray = -1;
int oel349gPin0 = -1;
int oel349gPin1 = -1;
int oel349gPin2 = -1;
int oel349gPin3 = -1;
int oel349gPin4 = -1;
int oel349gPin5 = -1;
int oel349gPin6 = -1;
int oel349gPin7 = -1;
int oel349gSeq = -1;
int oel349gLastStamp = -1;
int oel349gStartSec = -1;
bool oel349gFinished = false;
bool oel349gAnnounced = false;

// One-time startup status. Fixed line, no identifiers.
void OEL349GAnnounce() {
  if (oel349gAnnounced == false) {
    oel349gAnnounced = true;
    xsChatData("OEL349G: single-player gather-spacing probe active; waiting for 8 P1 villagers (class 904).");
  }
}

// A candidate is accepted only if it is a live unit currently owned by P1.
// Each unit access is guarded by an explicit prior check; no short-circuit
// chain protects any access (the file contains no && or || at all).
bool OEL349GValidVillager(int unitId = -1) {
  bool ok = false;
  if (unitId >= 0) {
    bool exists = xsDoesUnitExist(unitId);
    if (exists) {
      int owner = xsGetUnitOwner(unitId);
      if (owner == OEL349G_PLAYER) {
        ok = true;
      }
    }
  }
  return (ok);
}

// Startup phase only: pin the first eight distinct, live, P1-owned
// villager reference IDs the class-904 query reports. The pins are never
// changed afterwards, whatever later happens to the units or their tasks.
bool OEL349GTryPin() {
  oel349gIdArray = xsGetPlayerUnitIds(OEL349G_PLAYER, OEL349G_VILLAGER_CLASS, oel349gIdArray);
  if (oel349gIdArray < 0) {
    return (false);
  }
  int unitCount = xsArrayGetSize(oel349gIdArray);
  if (unitCount < OEL349G_REQUIRED_UNITS) {
    return (false);
  }
  int cand0 = xsArrayGetInt(oel349gIdArray, 0);
  int cand1 = xsArrayGetInt(oel349gIdArray, 1);
  int cand2 = xsArrayGetInt(oel349gIdArray, 2);
  int cand3 = xsArrayGetInt(oel349gIdArray, 3);
  int cand4 = xsArrayGetInt(oel349gIdArray, 4);
  int cand5 = xsArrayGetInt(oel349gIdArray, 5);
  int cand6 = xsArrayGetInt(oel349gIdArray, 6);
  int cand7 = xsArrayGetInt(oel349gIdArray, 7);
  if (cand0 == cand1) {
    return (false);
  }
  if (cand0 == cand2) {
    return (false);
  }
  if (cand0 == cand3) {
    return (false);
  }
  if (cand0 == cand4) {
    return (false);
  }
  if (cand0 == cand5) {
    return (false);
  }
  if (cand0 == cand6) {
    return (false);
  }
  if (cand0 == cand7) {
    return (false);
  }
  if (cand1 == cand2) {
    return (false);
  }
  if (cand1 == cand3) {
    return (false);
  }
  if (cand1 == cand4) {
    return (false);
  }
  if (cand1 == cand5) {
    return (false);
  }
  if (cand1 == cand6) {
    return (false);
  }
  if (cand1 == cand7) {
    return (false);
  }
  if (cand2 == cand3) {
    return (false);
  }
  if (cand2 == cand4) {
    return (false);
  }
  if (cand2 == cand5) {
    return (false);
  }
  if (cand2 == cand6) {
    return (false);
  }
  if (cand2 == cand7) {
    return (false);
  }
  if (cand3 == cand4) {
    return (false);
  }
  if (cand3 == cand5) {
    return (false);
  }
  if (cand3 == cand6) {
    return (false);
  }
  if (cand3 == cand7) {
    return (false);
  }
  if (cand4 == cand5) {
    return (false);
  }
  if (cand4 == cand6) {
    return (false);
  }
  if (cand4 == cand7) {
    return (false);
  }
  if (cand5 == cand6) {
    return (false);
  }
  if (cand5 == cand7) {
    return (false);
  }
  if (cand6 == cand7) {
    return (false);
  }
  if (OEL349GValidVillager(cand0) == false) {
    return (false);
  }
  if (OEL349GValidVillager(cand1) == false) {
    return (false);
  }
  if (OEL349GValidVillager(cand2) == false) {
    return (false);
  }
  if (OEL349GValidVillager(cand3) == false) {
    return (false);
  }
  if (OEL349GValidVillager(cand4) == false) {
    return (false);
  }
  if (OEL349GValidVillager(cand5) == false) {
    return (false);
  }
  if (OEL349GValidVillager(cand6) == false) {
    return (false);
  }
  if (OEL349GValidVillager(cand7) == false) {
    return (false);
  }
  oel349gPin0 = cand0;
  oel349gPin1 = cand1;
  oel349gPin2 = cand2;
  oel349gPin3 = cand3;
  oel349gPin4 = cand4;
  oel349gPin5 = cand5;
  oel349gPin6 = cand6;
  oel349gPin7 = cand7;
  return (true);
}

// Revalidate the actor for every row. Only a current P1 actor gets
// details, and only a current live gaia target gets target details.
bool OEL349GWriteRow(int pinnedId = -1) {
  int status = 0;
  int recordedOwner = -1;
  int objectId = -1;
  int targetId = -1;
  int targetObjectId = -1;
  float posX = -1.0;
  float posY = -1.0;
  float heldFood = -1.0;
  float heldWood = -1.0;
  float heldStone = -1.0;
  float heldGold = -1.0;
  float heldBerries = -1.0;
  float targetX = -1.0;
  float targetY = -1.0;
  bool exists = xsDoesUnitExist(pinnedId);
  if (exists) {
    int owner = xsGetUnitOwner(pinnedId);
    if (owner == OEL349G_PLAYER) {
      status = 1;
      recordedOwner = OEL349G_PLAYER;
      objectId = xsGetUnitObjectId(pinnedId);
      vector pos = xsGetUnitPosition(pinnedId);
      posX = xsVectorGetX(pos);
      posY = xsVectorGetY(pos);
      heldFood = xsGetUnitAttributeHeld(pinnedId, cAttributeFood);
      heldWood = xsGetUnitAttributeHeld(pinnedId, cAttributeWood);
      heldStone = xsGetUnitAttributeHeld(pinnedId, cAttributeStone);
      heldGold = xsGetUnitAttributeHeld(pinnedId, cAttributeGold);
      heldBerries = xsGetUnitAttributeHeld(pinnedId, OEL349G_BERRY_STORAGE);
      int target = xsGetUnitTargetUnitId(pinnedId);
      if (target >= 0) {
        bool targetExists = xsDoesUnitExist(target);
        if (targetExists) {
          int targetOwner = xsGetUnitOwner(target);
          if (targetOwner == OEL349G_GAIA_PLAYER) {
            targetId = target;
            targetObjectId = xsGetUnitObjectId(target);
            vector targetPos = xsGetUnitPosition(target);
            targetX = xsVectorGetX(targetPos);
            targetY = xsVectorGetY(targetPos);
          }
        }
      }
    } else {
      status = 2;
    }
  }
  bool ok = xsWriteInt(pinnedId);
  if (ok == true) {
    ok = xsWriteInt(status);
  }
  if (ok == true) {
    ok = xsWriteInt(recordedOwner);
  }
  if (ok == true) {
    ok = xsWriteInt(objectId);
  }
  if (ok == true) {
    ok = xsWriteInt(targetId);
  }
  if (ok == true) {
    ok = xsWriteInt(targetObjectId);
  }
  if (ok == true) {
    ok = xsWriteFloat(posX);
  }
  if (ok == true) {
    ok = xsWriteFloat(posY);
  }
  if (ok == true) {
    ok = xsWriteFloat(heldFood);
  }
  if (ok == true) {
    ok = xsWriteFloat(heldWood);
  }
  if (ok == true) {
    ok = xsWriteFloat(heldStone);
  }
  if (ok == true) {
    ok = xsWriteFloat(heldGold);
  }
  if (ok == true) {
    ok = xsWriteFloat(heldBerries);
  }
  if (ok == true) {
    ok = xsWriteFloat(targetX);
  }
  if (ok == true) {
    ok = xsWriteFloat(targetY);
  }
  return (ok);
}

// One complete 508-byte frame, stamped with the game second actually
// observed when it is written. Appends only (xsCreateFile(true)); the
// first failed field write stops all remaining field writes; the close is
// always attempted and checked, and the frame is only accepted when
// every write and the close all succeeded. Context is P1 before opening
// and -1 before closing, per update 87863.
bool OEL349GWriteSample(int seq = 0) {
  int stampSec = xsGetGameTime();
  xsSetContextPlayer(OEL349G_PLAYER);
  bool opened = xsCreateFile(true);
  if (opened == false) {
    xsSetContextPlayer(-1);
    return (false);
  }
  bool ok = xsWriteInt(OEL349G_MAGIC);
  if (ok == true) {
    ok = xsWriteInt(seq);
  }
  if (ok == true) {
    ok = xsWriteInt(stampSec);
  }
  if (ok == true) {
    ok = xsWriteFloat(xsPlayerAttribute(OEL349G_PLAYER, cAttributeFood));
  }
  if (ok == true) {
    ok = xsWriteFloat(xsPlayerAttribute(OEL349G_PLAYER, cAttributeWood));
  }
  if (ok == true) {
    ok = xsWriteFloat(xsPlayerAttribute(OEL349G_PLAYER, cAttributeStone));
  }
  if (ok == true) {
    ok = xsWriteFloat(xsPlayerAttribute(OEL349G_PLAYER, cAttributeGold));
  }
  if (ok == true) {
    ok = OEL349GWriteRow(oel349gPin0);
  }
  if (ok == true) {
    ok = OEL349GWriteRow(oel349gPin1);
  }
  if (ok == true) {
    ok = OEL349GWriteRow(oel349gPin2);
  }
  if (ok == true) {
    ok = OEL349GWriteRow(oel349gPin3);
  }
  if (ok == true) {
    ok = OEL349GWriteRow(oel349gPin4);
  }
  if (ok == true) {
    ok = OEL349GWriteRow(oel349gPin5);
  }
  if (ok == true) {
    ok = OEL349GWriteRow(oel349gPin6);
  }
  if (ok == true) {
    ok = OEL349GWriteRow(oel349gPin7);
  }
  xsSetContextPlayer(-1);
  bool closed = xsCloseFile();
  if (ok == true) {
    if (closed == true) {
      oel349gLastStamp = stampSec;
      return (true);
    }
  }
  return (false);
}

// Periodic driver. Loop-free by design; at most one frame is written per
// invocation, written only after the previous frame's actually observed
// stamp is at least one second old. A late tick therefore produces one
// frame stamped with the late, actually observed second - never a burst
// of frames with invented past times.
void OEL349GTick() {
  if (oel349gFinished) {
    return;
  }
  OEL349GAnnounce();
  int now = xsGetGameTime();
  if (oel349gStartSec < 0) {
    oel349gStartSec = now;
  }
  if (oel349gSeq < 0) {
    int waited = now - oel349gStartSec;
    if (waited > OEL349G_STARTUP_TIMEOUT_SEC) {
      oel349gFinished = true;
      xsChatData("OEL349G FAILURE: 8 P1 villagers (class 904) not available within 300 game seconds; no telemetry written.");
      return;
    }
    if (OEL349GTryPin() == true) {
      if (OEL349GWriteSample(0) == true) {
        oel349gSeq = 0;
        xsChatData("OEL349G: sample 0 written; gather run started.");
      } else {
        oel349gFinished = true;
        xsChatData("OEL349G FAILURE: telemetry file error; sampling stopped.");
      }
    }
    return;
  }
  if (oel349gSeq < OEL349G_LAST_SEQ) {
    int elapsed = now - oel349gLastStamp;
    if (elapsed >= OEL349G_SAMPLE_INTERVAL_SEC) {
      int next = oel349gSeq + 1;
      if (OEL349GWriteSample(next) == true) {
        oel349gSeq = next;
        if (next == OEL349G_MARKER_SEQ) {
          xsChatData("OEL349G: sample 90 written; run halfway.");
        }
        if (next == OEL349G_LAST_SEQ) {
          oel349gFinished = true;
          xsChatData("OEL349G: sample 180 written; run finished. Corroborate externally.");
        }
      } else {
        oel349gFinished = true;
        xsChatData("OEL349G FAILURE: telemetry file error; sampling stopped.");
      }
    }
  }
}

// Random map load entry point: report status only. All sampling is driven
// by the rule below.
void main() {
  OEL349GAnnounce();
}

rule OEL349GatherSampler active minInterval 1
{
  OEL349GTick();
}
