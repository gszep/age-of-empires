// OEL272Combat.xs - Open Empires Lab native combat telemetry probe (issue #272).
//
// *** SINGLE PLAYER ONLY. ***
// Attach this script only to a new, private, single player skirmish or
// scenario. Never run it in a multiplayer match, and never install it as
// a per-player AI script.
//
// Purpose: read-only instrumentation of two P1 combat actors to pair
// deterministic game-second timestamps, actor positions, unit object IDs,
// held combat attribute (e.g. HP / charge), and P1 kill-count transitions
// with private single-player video/frame captures for #272 (alternate
// attack graphic selection, Stop/re-task sequence retention, and naval
// recoil cadence).
//
// Pinning policy:
//   - Slot 0 prefers P1's first Infantry unit (class 906); if none exist,
//     falls back to P1's first Warship (class 922) so naval-only scenarios
//     are also supported.
//   - Slot 1 prefers P1's first Warship (class 922) distinct from Slot 0;
//     if none exist, falls back to P1's second Infantry unit (class 906) so
//     land-only scenarios are also supported.
//   - Once two distinct live P1 combat actors exist, their reference IDs
//     are pinned permanently; the probe never chooses replacements.
//
// Sampling: one frame per game second, 121 frames total (seq 0..120).
// Startup waits up to 300 game seconds and writes nothing if two distinct
// P1 combat actors never appear.
//
// Read-only & privacy guarantees:
//   - Zero commands, zero RNG, zero unit/player/diplomacy/task mutations.
//   - Never reads or follows enemy/foreign units. A non-P1 actor writes
//     only pinnedId and status 2; all six detail slots are redacted to
//     -1 / -1.0.
//   - No && or || short-circuit chains; every unit access is guarded by
//     explicit nested checks.
//   - Every xsWrite* and xsCloseFile return value is checked; first error
//     stops remaining writes, latches failure permanently, and emits a
//     fixed diagnostic line.
//
// Frame format: exact 80-byte frame per sample (16-byte header + 2 x 32-byte rows):
//   Header:
//     int   magic        = 272001
//     int   seq          (0..120)
//     int   gameTimeSec  (xsGetGameTime() observed at write time)
//     float p1Kills      (xsPlayerAttribute(1, cAttributeUnitsKilled))
//   Two rows, each:
//     int   pinnedId
//     int   status       (1 = exists & P1, 0 = missing, 2 = not P1)
//     int   owner        (1 for status 1; -1 otherwise)
//     int   objectId     (xsGetUnitObjectId; -1 otherwise)
//     int   slotRole     (1 = infantry class 906, 2 = warship class 922; -1 otherwise)
//     float posX         (-1.0 otherwise)
//     float posY         (-1.0 otherwise)
//     float attrHeld     (xsGetUnitAttributeHeld(id, cAttributeHitPoints); -1.0 otherwise)
//
// Attaching (single player only): place OEL272Combat.xs in
// resources/_common/xs next to Constants.xs and load via
// "#includeXS OEL272Combat.xs" in a private scenario or custom RMS.

extern const int OEL272_MAGIC = 272001;
extern const int OEL272_PLAYER = 1;
extern const int OEL272_INFANTRY_CLASS = 906;
extern const int OEL272_WARSHIP_CLASS = 922;
extern const int OEL272_ROLE_INFANTRY = 1;
extern const int OEL272_ROLE_WARSHIP = 2;
extern const int OEL272_LAST_SEQ = 120;
extern const int OEL272_MARKER_SEQ = 60;
extern const int OEL272_SAMPLE_INTERVAL_SEC = 1;
extern const int OEL272_STARTUP_TIMEOUT_SEC = 300;

int oel272InfArray = -1;
int oel272ShipArray = -1;
int oel272Pin0 = -1;
int oel272Role0 = -1;
int oel272Pin1 = -1;
int oel272Role1 = -1;
int oel272Seq = -1;
int oel272LastStamp = -1;
int oel272StartSec = -1;
bool oel272Finished = false;
bool oel272Announced = false;

void OEL272Announce() {
  if (oel272Announced == false) {
    oel272Announced = true;
    xsChatData("OEL272: single-player combat telemetry probe active; waiting for 2 P1 combat actors (class 906/922).");
  }
}

bool OEL272ValidActor(int unitId = -1) {
  bool ok = false;
  if (unitId >= 0) {
    bool exists = xsDoesUnitExist(unitId);
    if (exists) {
      int owner = xsGetUnitOwner(unitId);
      if (owner == OEL272_PLAYER) {
        ok = true;
      }
    }
  }
  return (ok);
}

bool OEL272TryPin() {
  oel272InfArray = xsGetPlayerUnitIds(OEL272_PLAYER, OEL272_INFANTRY_CLASS, oel272InfArray);
  oel272ShipArray = xsGetPlayerUnitIds(OEL272_PLAYER, OEL272_WARSHIP_CLASS, oel272ShipArray);
  int infCount = 0;
  if (oel272InfArray >= 0) {
    infCount = xsArrayGetSize(oel272InfArray);
  }
  int shipCount = 0;
  if (oel272ShipArray >= 0) {
    shipCount = xsArrayGetSize(oel272ShipArray);
  }

  int cand0 = -1;
  int role0 = -1;
  int cand1 = -1;
  int role1 = -1;

  // Prefer mixed scenario: Slot 0 = Infantry (906), Slot 1 = Warship (922).
  if (infCount >= 1) {
    cand0 = xsArrayGetInt(oel272InfArray, 0);
    role0 = OEL272_ROLE_INFANTRY;
    if (shipCount >= 1) {
      cand1 = xsArrayGetInt(oel272ShipArray, 0);
      role1 = OEL272_ROLE_WARSHIP;
    } else {
      if (infCount >= 2) {
        cand1 = xsArrayGetInt(oel272InfArray, 1);
        role1 = OEL272_ROLE_INFANTRY;
      }
    }
  } else {
    if (shipCount >= 2) {
      cand0 = xsArrayGetInt(oel272ShipArray, 0);
      role0 = OEL272_ROLE_WARSHIP;
      cand1 = xsArrayGetInt(oel272ShipArray, 1);
      role1 = OEL272_ROLE_WARSHIP;
    }
  }

  if (cand0 < 0) {
    return (false);
  }
  if (cand1 < 0) {
    return (false);
  }
  if (cand0 == cand1) {
    return (false);
  }
  if (OEL272ValidActor(cand0) == false) {
    return (false);
  }
  if (OEL272ValidActor(cand1) == false) {
    return (false);
  }

  oel272Pin0 = cand0;
  oel272Role0 = role0;
  oel272Pin1 = cand1;
  oel272Role1 = role1;
  return (true);
}

bool OEL272WriteRow(int pinnedId = -1, int role = -1) {
  int status = 0;
  int recordedOwner = -1;
  int objectId = -1;
  int recordedRole = -1;
  float posX = -1.0;
  float posY = -1.0;
  float attrHeld = -1.0;

  bool exists = xsDoesUnitExist(pinnedId);
  if (exists) {
    int owner = xsGetUnitOwner(pinnedId);
    if (owner == OEL272_PLAYER) {
      status = 1;
      recordedOwner = OEL272_PLAYER;
      objectId = xsGetUnitObjectId(pinnedId);
      recordedRole = role;
      vector pos = xsGetUnitPosition(pinnedId);
      posX = xsVectorGetX(pos);
      posY = xsVectorGetY(pos);
      attrHeld = xsGetUnitAttributeHeld(pinnedId, cAttributeHitPoints);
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
    ok = xsWriteInt(recordedRole);
  }
  if (ok == true) {
    ok = xsWriteFloat(posX);
  }
  if (ok == true) {
    ok = xsWriteFloat(posY);
  }
  if (ok == true) {
    ok = xsWriteFloat(attrHeld);
  }
  return (ok);
}

bool OEL272WriteSample(int seq = 0) {
  int stampSec = xsGetGameTime();
  xsSetContextPlayer(OEL272_PLAYER);
  bool opened = xsCreateFile(true);
  if (opened == false) {
    xsSetContextPlayer(-1);
    return (false);
  }
  bool ok = xsWriteInt(OEL272_MAGIC);
  if (ok == true) {
    ok = xsWriteInt(seq);
  }
  if (ok == true) {
    ok = xsWriteInt(stampSec);
  }
  if (ok == true) {
    ok = xsWriteFloat(xsPlayerAttribute(OEL272_PLAYER, cAttributeUnitsKilled));
  }
  if (ok == true) {
    ok = OEL272WriteRow(oel272Pin0, oel272Role0);
  }
  if (ok == true) {
    ok = OEL272WriteRow(oel272Pin1, oel272Role1);
  }
  xsSetContextPlayer(-1);
  bool closed = xsCloseFile();
  if (ok == true) {
    if (closed == true) {
      oel272LastStamp = stampSec;
      return (true);
    }
  }
  return (false);
}

void OEL272Tick() {
  if (oel272Finished) {
    return;
  }
  OEL272Announce();
  int now = xsGetGameTime();
  if (oel272StartSec < 0) {
    oel272StartSec = now;
  }
  if (oel272Seq < 0) {
    int waited = now - oel272StartSec;
    if (waited > OEL272_STARTUP_TIMEOUT_SEC) {
      oel272Finished = true;
      xsChatData("OEL272 FAILURE: 2 P1 combat actors (class 906/922) not available within 300 game seconds; no telemetry written.");
      return;
    }
    if (OEL272TryPin() == true) {
      if (OEL272WriteSample(0) == true) {
        oel272Seq = 0;
        xsChatData("OEL272: sample 0 written; combat telemetry run started.");
      } else {
        oel272Finished = true;
        xsChatData("OEL272 FAILURE: telemetry file error; sampling stopped.");
      }
    }
    return;
  }
  if (oel272Seq < OEL272_LAST_SEQ) {
    int elapsed = now - oel272LastStamp;
    if (elapsed >= OEL272_SAMPLE_INTERVAL_SEC) {
      int next = oel272Seq + 1;
      if (OEL272WriteSample(next) == true) {
        oel272Seq = next;
        if (next == OEL272_MARKER_SEQ) {
          xsChatData("OEL272: sample 60 written; combat run halfway.");
        }
        if (next == OEL272_LAST_SEQ) {
          oel272Finished = true;
          xsChatData("OEL272: sample 120 written; combat telemetry run finished. Corroborate externally.");
        }
      } else {
        oel272Finished = true;
        xsChatData("OEL272 FAILURE: telemetry file error; sampling stopped.");
      }
    }
  }
}

void main() {
  OEL272Announce();
}

rule OEL272Sampler active minInterval 1
{
  OEL272Tick();
}
