// OEL349Probe.xs - Open Empires Lab native telemetry pilot (issue #349).
//
// *** SINGLE PLAYER ONLY. ***
// Attach this script only to a new, private, single player skirmish or
// scenario. Never run it in a multiplayer match, and never install it as
// a per-player AI script.
//
// Purpose: read-only instrumentation of player 1's first three villagers
// (unit class 904) and player 1's wood stock. Once three distinct P1
// villagers exist, their reference IDs are pinned permanently. The probe
// never chooses replacements. Native reuse of an actor ID could make a
// different P1 unit look like the original; check this in a private
// canary before assuming identity continuity. Sampling aims for one
// frame per game second, 181 frames in total (sequence 0 through 180).
// Startup waits for the three villagers with a bounded timeout of 300
// game seconds and writes nothing if they never appear.
//
// Time stamps: every frame records the game second actually observed via
// xsGetGameTime() at the moment that frame is written. Frames are never
// stamped with scheduled or past times, and the sampler never catches up
// after a late tick: at most one frame is written per tick, so a
// scheduler gap appears in the data as a real gap between recorded
// seconds, and never as invented intermediate times.
//
// Privacy: never read or follow a target, even if it might be a pin.
// For each pinned actor, check existence and then ownership before
// reading details. A non-P1 actor gets only its original pin and status 2;
// the owner and all remaining fields are redacted.
//
// Read-only guarantees: no RNG, no commands, no unit, player, diplomacy,
// attribute or task changes, no other players sampled, no network
// messaging. The only mutating call is xsSetContextPlayer, which selects
// whose profile data file the mandated xsCreateFile(true) append targets
// (update 87863 semantics); it does not touch the simulation.
//
// Failure handling: every field write is checked, and the first failed
// write stops all remaining field writes of that frame immediately. The
// failure latches, the sampler disarms permanently, a fixed diagnostic is
// chatted, and no success marker is emitted. The frame's close is always
// attempted and checked as well, and a failed close or an incomplete
// frame is never accepted - not even for the last frame. The in-game
// success line only reports that every write and every close returned
// success; it is NOT proof of persistence. Require BOTH that final line
// and the complete stream. Output may be buffered until exit: after
// the game ends, read the .xsdat externally and corroborate that it
// holds exactly 181 whole 112-byte frames with magic 349001, contiguous
// sequence numbers 0..180 and plausible per-second timestamps before
// trusting any telemetry.
//
// Chat output is limited to fixed lines that contain no names, no unit
// identifiers and no opponent data:
//   startup: "OEL349: single-player telemetry probe active; waiting for 3 P1 villagers (class 904)."
//   seq 0:   "OEL349: sample 0 written; telemetry run started."
//   seq 90:  "OEL349: sample 90 written; run halfway."
//   seq 180: "OEL349: sample 180 written; telemetry run finished. Corroborate externally."
//   timeout: "OEL349 FAILURE: 3 P1 villagers (class 904) not available within 300 game seconds; no telemetry written."
//   file:    "OEL349 FAILURE: telemetry file error; sampling stopped."
//
// Frame format: one 112-byte frame per sample, exact typed order, no
// other bytes. Byte order and native sizes are unverified until a canary
// run reads the file back.
//   Header: int magic = 349001
//           int seq (0..180)
//           int gameTimeSec (game second observed at write time)
//           float stockWood (P1 wood stock)
//   Exactly three rows, each:
//           int pinnedId
//           int status (1 = exists and still P1, 0 = missing, 2 = not P1)
//           int owner (1 for status 1; -1 otherwise)
//           int objectId (P1 villager's object/type id; -1 otherwise)
//           int reserved (former targetId slot; always -1)
//           float X, float Y (villager position; -1.0 for status != 1)
//           float woodHeld (wood carried by the villager; -1.0 otherwise)
//   For status != 1 only pinnedId and status carry real values; all six
//   remaining fields are -1, so no foreign detail is ever stored.
//
// Attaching (single player only): place this file as OEL349Probe.xs in
// the game's resources/_common/xs folder next to Constants.xs and load it
// from a private custom random map script with "#includeXS OEL349Probe.xs"
// before <PLAYER_SETUP>, or reference it by name in a private scenario.
//
// Function provenance: the functions below are official AoE2:DE XS as
// documented on the Forgotten Empires XS scripting page
// (xsGetPlayerUnitIds, xsDoesUnitExist, xsGetUnitOwner, xsGetUnitPosition,
// xsGetUnitObjectId, xsGetUnitAttributeHeld, xsPlayerAttribute,
// xsGetGameTime, xsCreateFile, xsWriteInt, xsWriteFloat, xsCloseFile,
// xsChatData), plus the same engine surface's array/vector/context
// functions (xsArrayGetSize, xsArrayGetInt, xsVectorGetX, xsVectorGetY,
// xsSetContextPlayer) and rule support.

extern const int OEL349_MAGIC = 349001;
extern const int OEL349_PLAYER = 1;
extern const int OEL349_VILLAGER_CLASS = 904;
extern const int OEL349_REQUIRED_UNITS = 3;
extern const int OEL349_LAST_SEQ = 180;
extern const int OEL349_MARKER_SEQ = 90;
extern const int OEL349_SAMPLE_INTERVAL_SEC = 1;
extern const int OEL349_STARTUP_TIMEOUT_SEC = 300;

int oel349IdArray = -1;
int oel349Pin0 = -1;
int oel349Pin1 = -1;
int oel349Pin2 = -1;
int oel349Seq = -1;
int oel349LastStamp = -1;
int oel349StartSec = -1;
bool oel349Finished = false;
bool oel349Announced = false;

// One-time startup status. Fixed line, no identifiers.
void OEL349Announce() {
  if (oel349Announced == false) {
    oel349Announced = true;
    xsChatData("OEL349: single-player telemetry probe active; waiting for 3 P1 villagers (class 904).");
  }
}

// A candidate is accepted only if it is a live unit currently owned by P1.
// Each unit access is guarded by an explicit prior check; no short-circuit
// chain protects any access (the file contains no && or || at all).
bool OEL349ValidVillager(int unitId = -1) {
  bool ok = false;
  if (unitId >= 0) {
    bool exists = xsDoesUnitExist(unitId);
    if (exists) {
      int owner = xsGetUnitOwner(unitId);
      if (owner == OEL349_PLAYER) {
        ok = true;
      }
    }
  }
  return (ok);
}

// Startup phase only: pin the first three distinct, live, P1-owned
// villager reference IDs the class-904 query reports. The pins are never
// changed afterwards, whatever later happens to the units.
bool OEL349TryPin() {
  oel349IdArray = xsGetPlayerUnitIds(OEL349_PLAYER, OEL349_VILLAGER_CLASS, oel349IdArray);
  if (oel349IdArray < 0) {
    return (false);
  }
  int unitCount = xsArrayGetSize(oel349IdArray);
  if (unitCount < OEL349_REQUIRED_UNITS) {
    return (false);
  }
  int cand0 = xsArrayGetInt(oel349IdArray, 0);
  int cand1 = xsArrayGetInt(oel349IdArray, 1);
  int cand2 = xsArrayGetInt(oel349IdArray, 2);
  if (cand0 == cand1) {
    return (false);
  }
  if (cand0 == cand2) {
    return (false);
  }
  if (cand1 == cand2) {
    return (false);
  }
  if (OEL349ValidVillager(cand0) == false) {
    return (false);
  }
  if (OEL349ValidVillager(cand1) == false) {
    return (false);
  }
  if (OEL349ValidVillager(cand2) == false) {
    return (false);
  }
  oel349Pin0 = cand0;
  oel349Pin1 = cand1;
  oel349Pin2 = cand2;
  return (true);
}

// Revalidate the actor for every row. Only a current P1 actor gets details.
bool OEL349WriteRow(int pinnedId = -1) {
  int status = 0;
  int recordedOwner = -1;
  int objectId = -1;
  float posX = -1.0;
  float posY = -1.0;
  float woodHeld = -1.0;
  bool exists = xsDoesUnitExist(pinnedId);
  if (exists) {
    int owner = xsGetUnitOwner(pinnedId);
    if (owner == OEL349_PLAYER) {
      status = 1;
      recordedOwner = OEL349_PLAYER;
      objectId = xsGetUnitObjectId(pinnedId);
      vector pos = xsGetUnitPosition(pinnedId);
      posX = xsVectorGetX(pos);
      posY = xsVectorGetY(pos);
      woodHeld = xsGetUnitAttributeHeld(pinnedId, cAttributeWood);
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
    ok = xsWriteInt(-1); // Reserved, independent of the actor's state.
  }
  if (ok == true) {
    ok = xsWriteFloat(posX);
  }
  if (ok == true) {
    ok = xsWriteFloat(posY);
  }
  if (ok == true) {
    ok = xsWriteFloat(woodHeld);
  }
  return (ok);
}

// One complete 112-byte frame, stamped with the game second actually
// observed when it is written. Appends only (xsCreateFile(true)); the
// first failed field write stops all remaining field writes; the close is
// always attempted and checked, and the frame is only accepted when
// every write and the close all succeeded. Context is P1 before opening
// and -1 before closing, per update 87863.
bool OEL349WriteSample(int seq = 0) {
  int stampSec = xsGetGameTime();
  xsSetContextPlayer(OEL349_PLAYER);
  bool opened = xsCreateFile(true);
  if (opened == false) {
    xsSetContextPlayer(-1);
    return (false);
  }
  bool ok = xsWriteInt(OEL349_MAGIC);
  if (ok == true) {
    ok = xsWriteInt(seq);
  }
  if (ok == true) {
    ok = xsWriteInt(stampSec);
  }
  if (ok == true) {
    ok = xsWriteFloat(xsPlayerAttribute(OEL349_PLAYER, cAttributeWood));
  }
  if (ok == true) {
    ok = OEL349WriteRow(oel349Pin0);
  }
  if (ok == true) {
    ok = OEL349WriteRow(oel349Pin1);
  }
  if (ok == true) {
    ok = OEL349WriteRow(oel349Pin2);
  }
  xsSetContextPlayer(-1);
  bool closed = xsCloseFile();
  if (ok == true) {
    if (closed == true) {
      oel349LastStamp = stampSec;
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
void OEL349Tick() {
  if (oel349Finished) {
    return;
  }
  OEL349Announce();
  int now = xsGetGameTime();
  if (oel349StartSec < 0) {
    oel349StartSec = now;
  }
  if (oel349Seq < 0) {
    int waited = now - oel349StartSec;
    if (waited > OEL349_STARTUP_TIMEOUT_SEC) {
      oel349Finished = true;
      xsChatData("OEL349 FAILURE: 3 P1 villagers (class 904) not available within 300 game seconds; no telemetry written.");
      return;
    }
    if (OEL349TryPin() == true) {
      if (OEL349WriteSample(0) == true) {
        oel349Seq = 0;
        xsChatData("OEL349: sample 0 written; telemetry run started.");
      } else {
        oel349Finished = true;
        xsChatData("OEL349 FAILURE: telemetry file error; sampling stopped.");
      }
    }
    return;
  }
  if (oel349Seq < OEL349_LAST_SEQ) {
    int elapsed = now - oel349LastStamp;
    if (elapsed >= OEL349_SAMPLE_INTERVAL_SEC) {
      int next = oel349Seq + 1;
      if (OEL349WriteSample(next) == true) {
        oel349Seq = next;
        if (next == OEL349_MARKER_SEQ) {
          xsChatData("OEL349: sample 90 written; run halfway.");
        }
        if (next == OEL349_LAST_SEQ) {
          oel349Finished = true;
          xsChatData("OEL349: sample 180 written; telemetry run finished. Corroborate externally.");
        }
      } else {
        oel349Finished = true;
        xsChatData("OEL349 FAILURE: telemetry file error; sampling stopped.");
      }
    }
  }
}

// Random map load entry point: report status only. All sampling is driven
// by the rule below.
void main() {
  OEL349Announce();
}

rule OEL349Sampler active minInterval 1
{
  OEL349Tick();
}
