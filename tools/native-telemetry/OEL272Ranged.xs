// OEL272Ranged.xs - Open Empires Lab native ranged Archer combat telemetry
// probe (issues #272 + #349).
//
// *** SINGLE PLAYER ONLY. ***
// Attach this script only to a new, private, single player skirmish or
// scenario. Never run it in a multiplayer match, and never install it as
// a per-player AI script.
//
// Purpose: read-only instrumentation of five pinned P1 Archers (class 900,
// objectId 4) in a sealed ranged firing corridor to pair deterministic
// game-second timestamps, alive counts, individual unit HP trajectories,
// per-volley HP deltas, first-hit timing, firing cadence (reload + frame
// delay + projectile flight), P1 kill-count transitions, and TTK with
// Open Empires Lab simulation checks.
//
// Pinning policy:
//   - Waits until at least 5 distinct live P1 Archers (cArcherClass = 900)
//     exist (up to 300 game seconds); writes nothing if never met.
//   - Permanently pins the first 5 distinct live P1 Archer IDs (slots 0..4);
//     never chooses replacements when units die.
//
// Sampling: one frame per game second, 61 frames total (seq 0..60).
//
// Read-only & privacy guarantees:
//   - Zero commands, zero RNG, zero unit/player/diplomacy/task mutations.
//   - Only Player 1 (P1) units and attributes are ever queried. Enemy (P2)
//     units are never read or followed; P2 kills of P1 are inferred solely
//     from P1's own alive archer count (p1InitialArchers - p1AliveArchers).
//   - Any pinned unit that becomes non-P1 writes status 2 and redacts all
//     5 detail fields to -1 / -1.0.
//   - No && or || short-circuit chains; every unit access is guarded by
//     explicit nested xsDoesUnitExist / xsGetUnitOwner checks.
//   - Every xsWrite* and xsCloseFile return value is checked; first error
//     stops remaining writes, latches failure permanently, and emits a
//     fixed diagnostic line.
//
// Frame format: exact 164-byte frame per sample (24-byte header + 5 x 28-byte rows),
// 61 frames total (seq 0..60) -> 10,004 bytes:
//   Header (6 fields = 24 bytes):
//     int   magic            = 272002
//     int   seq              (0..60)
//     int   gameTimeSec      (xsGetGameTime() observed at write time)
//     int   p1AliveArchers   (live P1 class-900 count with hp > 0.0)
//     int   p1InitialArchers (constant 5 pinned at startup)
//     float p1Kills          (xsPlayerAttribute(1, cAttributeKills))
//   Five rows, each (7 fields = 28 bytes):
//     int   pinnedId
//     int   status           (1 = exists & P1, 0 = missing, 2 = not P1)
//     int   owner            (1 for status 1; -1 otherwise)
//     int   objectId         (xsGetUnitObjectId; -1 otherwise)
//     float posX             (-1.0 otherwise)
//     float posY             (-1.0 otherwise)
//     float hp               (xsGetUnitHitpoints(id); -1.0 otherwise)
//
// Function provenance: every XS function below is live-verified on Steam
// AoE2:DE build 101.103.57257.0 #188329 in OEL272Combat.xs,
// OEL349GatherProbe.xs, and OEL439CollisionProbe.xs.
//
// Attaching (single player only): place OEL272Ranged.xs in
// resources/_common/xs next to Constants.xs and load via
// "#includeXS OEL272Ranged.xs" in a private scenario or custom RMS.

extern const int OEL272R_MAGIC = 272002;
extern const int OEL272R_PLAYER = 1;
extern const int OEL272R_ARCHER_CLASS = 900;
extern const int OEL272R_PIN_COUNT = 5;
extern const int OEL272R_LAST_SEQ = 60;
extern const int OEL272R_MARKER_SEQ = 30;
extern const int OEL272R_SAMPLE_INTERVAL_SEC = 1;
extern const int OEL272R_STARTUP_TIMEOUT_SEC = 300;

int oel272rArr = -1;
int oel272rPin0 = -1;
int oel272rPin1 = -1;
int oel272rPin2 = -1;
int oel272rPin3 = -1;
int oel272rPin4 = -1;
int oel272rSeq = -1;
int oel272rLastStamp = -1;
int oel272rStartSec = -1;
bool oel272rFinished = false;
bool oel272rAnnounced = false;

void OEL272RAnnounce() {
  if (oel272rAnnounced == false) {
    oel272rAnnounced = true;
    xsChatData("OEL272R: single-player ranged archer telemetry probe active; waiting for 5 P1 Archers (class 900).");
  }
}

bool OEL272RValidActor(int unitId = -1) {
  bool ok = false;
  if (unitId >= 0) {
    bool exists = xsDoesUnitExist(unitId);
    if (exists) {
      int owner = xsGetUnitOwner(unitId);
      if (owner == OEL272R_PLAYER) {
        ok = true;
      }
    }
  }
  return (ok);
}

bool OEL272RTryPin() {
  oel272rArr = xsGetPlayerUnitIds(OEL272R_PLAYER, OEL272R_ARCHER_CLASS, oel272rArr);
  if (oel272rArr < 0) {
    return (false);
  }
  int total = xsArrayGetSize(oel272rArr);
  if (total < OEL272R_PIN_COUNT) {
    return (false);
  }

  int c0 = -1;
  int c1 = -1;
  int c2 = -1;
  int c3 = -1;
  int c4 = -1;
  int found = 0;
  int i = 0;
  int uid = -1;
  bool dup = false;

  for (i = 0; < total) {
    if (found < OEL272R_PIN_COUNT) {
      uid = xsArrayGetInt(oel272rArr, i);
      if (OEL272RValidActor(uid) == true) {
        if (xsGetUnitHitpoints(uid) > 0.0) {
          dup = false;
          if (uid == c0) { dup = true; }
          if (uid == c1) { dup = true; }
          if (uid == c2) { dup = true; }
          if (uid == c3) { dup = true; }
          if (uid == c4) { dup = true; }
          if (dup == false) {
            if (found == 0) { c0 = uid; }
            if (found == 1) { c1 = uid; }
            if (found == 2) { c2 = uid; }
            if (found == 3) { c3 = uid; }
            if (found == 4) { c4 = uid; }
            found = found + 1;
          }
        }
      }
    }
  }

  if (found < OEL272R_PIN_COUNT) {
    return (false);
  }

  oel272rPin0 = c0;
  oel272rPin1 = c1;
  oel272rPin2 = c2;
  oel272rPin3 = c3;
  oel272rPin4 = c4;
  return (true);
}

int OEL272RCountAliveArchers() {
  int alive = 0;
  oel272rArr = xsGetPlayerUnitIds(OEL272R_PLAYER, OEL272R_ARCHER_CLASS, oel272rArr);
  if (oel272rArr < 0) {
    return (0);
  }
  int total = xsArrayGetSize(oel272rArr);
  int i = 0;
  int uid = -1;
  for (i = 0; < total) {
    uid = xsArrayGetInt(oel272rArr, i);
    if (xsDoesUnitExist(uid)) {
      if (xsGetUnitOwner(uid) == OEL272R_PLAYER) {
        if (xsGetUnitHitpoints(uid) > 0.0) {
          alive = alive + 1;
        }
      }
    }
  }
  return (alive);
}

bool OEL272RWriteRow(int pinnedId = -1) {
  int status = 0;
  int recordedOwner = -1;
  int objectId = -1;
  float posX = -1.0;
  float posY = -1.0;
  float hp = -1.0;

  bool exists = xsDoesUnitExist(pinnedId);
  if (exists) {
    int owner = xsGetUnitOwner(pinnedId);
    if (owner == OEL272R_PLAYER) {
      status = 1;
      recordedOwner = OEL272R_PLAYER;
      objectId = xsGetUnitObjectId(pinnedId);
      vector pos = xsGetUnitPosition(pinnedId);
      posX = xsVectorGetX(pos);
      posY = xsVectorGetY(pos);
      hp = xsGetUnitHitpoints(pinnedId);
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
    ok = xsWriteFloat(posX);
  }
  if (ok == true) {
    ok = xsWriteFloat(posY);
  }
  if (ok == true) {
    ok = xsWriteFloat(hp);
  }
  return (ok);
}

bool OEL272RWriteSample(int seq = 0) {
  int stampSec = xsGetGameTime();
  int aliveCount = OEL272RCountAliveArchers();
  xsSetContextPlayer(OEL272R_PLAYER);
  bool opened = xsCreateFile(true);
  if (opened == false) {
    xsSetContextPlayer(-1);
    return (false);
  }
  bool ok = xsWriteInt(OEL272R_MAGIC);
  if (ok == true) {
    ok = xsWriteInt(seq);
  }
  if (ok == true) {
    ok = xsWriteInt(stampSec);
  }
  if (ok == true) {
    ok = xsWriteInt(aliveCount);
  }
  if (ok == true) {
    ok = xsWriteInt(OEL272R_PIN_COUNT);
  }
  if (ok == true) {
    ok = xsWriteFloat(xsPlayerAttribute(OEL272R_PLAYER, cAttributeKills));
  }
  if (ok == true) {
    ok = OEL272RWriteRow(oel272rPin0);
  }
  if (ok == true) {
    ok = OEL272RWriteRow(oel272rPin1);
  }
  if (ok == true) {
    ok = OEL272RWriteRow(oel272rPin2);
  }
  if (ok == true) {
    ok = OEL272RWriteRow(oel272rPin3);
  }
  if (ok == true) {
    ok = OEL272RWriteRow(oel272rPin4);
  }
  xsSetContextPlayer(-1);
  bool closed = xsCloseFile();
  if (ok == true) {
    if (closed == true) {
      oel272rLastStamp = stampSec;
      return (true);
    }
  }
  return (false);
}

void OEL272RTick() {
  if (oel272rFinished) {
    return;
  }
  OEL272RAnnounce();
  int now = xsGetGameTime();
  if (oel272rStartSec < 0) {
    oel272rStartSec = now;
  }
  if (oel272rSeq < 0) {
    int waited = now - oel272rStartSec;
    if (waited > OEL272R_STARTUP_TIMEOUT_SEC) {
      oel272rFinished = true;
      xsChatData("OEL272R FAILURE: 5 P1 Archers (class 900) not available within 300 game seconds; no telemetry written.");
      return;
    }
    if (OEL272RTryPin() == true) {
      if (OEL272RWriteSample(0) == true) {
        oel272rSeq = 0;
        xsChatData("OEL272R: sample 0 written; ranged archer telemetry run started.");
      } else {
        oel272rFinished = true;
        xsChatData("OEL272R FAILURE: telemetry file error; sampling stopped.");
      }
    }
    return;
  }
  if (oel272rSeq < OEL272R_LAST_SEQ) {
    int elapsed = now - oel272rLastStamp;
    if (elapsed >= OEL272R_SAMPLE_INTERVAL_SEC) {
      int next = oel272rSeq + 1;
      if (OEL272RWriteSample(next) == true) {
        oel272rSeq = next;
        if (next == OEL272R_MARKER_SEQ) {
          xsChatData("OEL272R: sample 30 written; ranged run halfway.");
        }
        if (next == OEL272R_LAST_SEQ) {
          oel272rFinished = true;
          xsChatData("OEL272R: sample 60 written; ranged archer telemetry run finished. Corroborate externally.");
        }
      } else {
        oel272rFinished = true;
        xsChatData("OEL272R FAILURE: telemetry file error; sampling stopped.");
      }
    }
  }
}

void main() {
  OEL272RAnnounce();
}

rule OEL272RangedSampler active minInterval 1
{
  OEL272RTick();
}
