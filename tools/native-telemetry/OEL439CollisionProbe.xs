// OEL439CollisionProbe.xs - Open Empires Lab native unit / builder / Gaia
// separation telemetry probe (issue #439).
//
// *** SINGLE PLAYER ONLY. ***
// Attach this script only to a new, private, single player skirmish or
// scenario. Never run it in a multiplayer match, and never install it as
// a per-player AI script.
//
// Purpose: read-only instrumentation of 12 pinned local actors across three
// #439 collision/separation regimes:
//   - Slots 0..5  (role 1): 6 P1 villagers (class 904), capturing co-builders
//     constructing the same foundation (objectId 118/212) and co-gatherers
//     working the same resource pile (gold/berries/wood/stone);
//   - Slots 6..7  (role 2): 2 P1 infantry movers (class 906, e.g. Militia 74),
//     capturing moving units passing stationary villagers and sheep;
//   - Slots 8..11 (role 3): 4 local livestock/sheep (class 958, Gaia or P1,
//     nearest within 16 tiles of P1's TC), capturing mover-to-Gaia/sheep
//     clearance and sheep separation.
//
// Every frame also records P1's TC position, nearest Gaia Gold Mine position
// (for read-only anchor context), P1's building count, and the most recent
// non-TC P1 building/foundation (id, objectId, x, y, hp) so builder spacing
// around an active foundation is anchored to the real building coordinates
// and construction HP progress.
//
// Privacy & read-only guarantees:
//   - Zero commands, zero RNG, zero unit/player/diplomacy/task mutations.
//   - Only Gaia (player 0) and P1 (player 1) are ever queried. No enemy
//     player's units, buildings or targets are ever read.
//   - Villager/mover pins (roles 1-2) require owner == 1; sheep pins (role 3)
//     require owner == 0 or owner == 1 (handling automatic Gaia->P1 sheep
//     claim). Any pin owned by another player writes status 2 and redacts all
//     detail fields to -1 / -1.0.
//   - Unit targets are followed ONLY when targetOwner is Gaia (0) or P1 (1)
//     (covering P1 building foundations and Gaia resource piles).
//   - No && or || short-circuit chains; every unit access is guarded by an
//     explicit prior xsDoesUnitExist check.
//   - Every xsWrite* and xsCloseFile return value is checked; first error
//     stops remaining writes, latches failure permanently, and emits a fixed
//     diagnostic chat line.
//
// Frame format: exact 580-byte frame per sample (52-byte header + 12 x 44-byte rows),
// 121 frames total (seq 0..120) -> 70,180 bytes:
//   Header (13 fields = 52 bytes):
//     int   magic              = 439001
//     int   seq                (0..120)
//     int   gameTimeSec        (xsGetGameTime() observed at write time)
//     float tcX                (P1 Town Center X; -1.0 if missing)
//     float tcY                (P1 Town Center Y; -1.0 if missing)
//     float goldX              (nearest Gaia Gold Mine X; -1.0 if none)
//     float goldY              (nearest Gaia Gold Mine Y; -1.0 if none)
//     int   p1BuildingCount    (live P1 buildings in class 903)
//     int   foundationId       (latest live non-TC P1 building id; -1 if none)
//     int   foundationObjectId (objectId of foundationId; -1 if none)
//     float foundationX        (-1.0 if none)
//     float foundationY        (-1.0 if none)
//     float foundationHp       (xsGetUnitHitpoints(foundationId); -1.0 if none)
//   Twelve rows, each (11 fields = 44 bytes):
//     int   pinnedId
//     int   role               (1 = villager, 2 = mover, 3 = sheep)
//     int   status             (1 = live & authorized, 0 = missing, 2 = foreign)
//     int   owner              (0 or 1 for status 1; -1 otherwise)
//     int   objectId           (-1 otherwise)
//     int   targetId           (live Gaia/P1 target id; -1 otherwise)
//     int   targetObjectId     (-1 when targetId == -1)
//     float posX, float posY   (-1.0 for status != 1)
//     float targetX, targetY   (-1.0 when targetId == -1)
//
// Function provenance: every XS function below is live-verified on Steam
// AoE2:DE build 101.103.57257.0 #188329 in OEL349ArabiaProbe.xs,
// OEL349GatherProbe.xs, and OEL272Combat.xs.

extern const int OEL439_MAGIC = 439001;
extern const int OEL439_PLAYER = 1;
extern const int OEL439_GAIA = 0;
extern const int OEL439_TC_OBJECT_ID = 109;
extern const int OEL439_BUILDING_CLASS = 903;
extern const int OEL439_VILLAGER_CLASS = 904;
extern const int OEL439_INFANTRY_CLASS = 906;
extern const int OEL439_GOLD_CLASS = 932;
extern const int OEL439_LIVESTOCK_CLASS = 958;
extern const int OEL439_ROLE_VILLAGER = 1;
extern const int OEL439_ROLE_MOVER = 2;
extern const int OEL439_ROLE_SHEEP = 3;
extern const int OEL439_LAST_SEQ = 120;
extern const int OEL439_MARKER_SEQ = 60;
extern const int OEL439_SAMPLE_INTERVAL_SEC = 1;
extern const int OEL439_STARTUP_TIMEOUT_SEC = 300;

int oel439BldgArr = -1;
int oel439VilArr = -1;
int oel439InfArr = -1;
int oel439GoldArr = -1;
int oel439SheepGaiaArr = -1;
int oel439SheepP1Arr = -1;

int oel439Pin0 = -1;
int oel439Pin1 = -1;
int oel439Pin2 = -1;
int oel439Pin3 = -1;
int oel439Pin4 = -1;
int oel439Pin5 = -1;
int oel439Pin6 = -1;
int oel439Pin7 = -1;
int oel439Pin8 = -1;
int oel439Pin9 = -1;
int oel439Pin10 = -1;
int oel439Pin11 = -1;

float oel439TcX = -1.0;
float oel439TcY = -1.0;
float oel439GoldX = -1.0;
float oel439GoldY = -1.0;
int oel439BldgCount = 0;
int oel439FoundId = -1;
int oel439FoundObj = -1;
float oel439FoundX = -1.0;
float oel439FoundY = -1.0;
float oel439FoundHp = -1.0;

int oel439CandS0 = -1;
int oel439CandS1 = -1;
int oel439CandS2 = -1;
int oel439CandS3 = -1;
float oel439DistS0 = -1.0;
float oel439DistS1 = -1.0;
float oel439DistS2 = -1.0;
float oel439DistS3 = -1.0;

int oel439Seq = -1;
int oel439LastStamp = -1;
int oel439StartSec = -1;
bool oel439Finished = false;
bool oel439Announced = false;

void OEL439Announce() {
  if (oel439Announced == false) {
    oel439Announced = true;
    xsChatData("OEL439: single-player collision-separation probe active; waiting for 6 vils, 2 movers, 4 local sheep.");
  }
}

float OEL439Dist(float ax = -1.0, float ay = -1.0, float bx = -1.0, float by = -1.0) {
  float dx = ax - bx;
  float dy = ay - by;
  return (sqrt(dx * dx + dy * dy));
}

bool OEL439ValidP1(int unitId = -1) {
  bool ok = false;
  if (unitId >= 0) {
    if (xsDoesUnitExist(unitId)) {
      if (xsGetUnitOwner(unitId) == OEL439_PLAYER) {
        ok = true;
      }
    }
  }
  return (ok);
}

bool OEL439ValidLocalSheep(int unitId = -1) {
  bool ok = false;
  if (unitId >= 0) {
    if (xsDoesUnitExist(unitId)) {
      int owner = xsGetUnitOwner(unitId);
      if (owner == OEL439_GAIA) {
        ok = true;
      } else {
        if (owner == OEL439_PLAYER) {
          ok = true;
        }
      }
    }
  }
  return (ok);
}

void OEL439ScanBuildings() {
  oel439TcX = -1.0;
  oel439TcY = -1.0;
  oel439BldgCount = 0;
  oel439FoundId = -1;
  oel439FoundObj = -1;
  oel439FoundX = -1.0;
  oel439FoundY = -1.0;
  oel439FoundHp = -1.0;
  oel439BldgArr = xsGetPlayerUnitIds(OEL439_PLAYER, OEL439_BUILDING_CLASS, oel439BldgArr);
  if (oel439BldgArr < 0) {
    return;
  }
  int total = xsArrayGetSize(oel439BldgArr);
  int i = 0;
  int uid = -1;
  int obj = -1;
  bool isTcPart = false;
  vector pos = xsVectorSet(0.0, 0.0, 0.0);
  for (i = 0; < total) {
    uid = xsArrayGetInt(oel439BldgArr, i);
    if (xsDoesUnitExist(uid)) {
      if (xsGetUnitOwner(uid) == OEL439_PLAYER) {
        oel439BldgCount = oel439BldgCount + 1;
        obj = xsGetUnitObjectId(uid);
        pos = xsGetUnitPosition(uid);
        // Town Center main (109) plus TC annex parts (484, 618..621) are excluded
        // so foundationId matches only newly placed buildings/foundations.
        isTcPart = false;
        if (obj == OEL439_TC_OBJECT_ID) { isTcPart = true; }
        if (obj == 484) { isTcPart = true; }
        if (obj == 618) { isTcPart = true; }
        if (obj == 619) { isTcPart = true; }
        if (obj == 620) { isTcPart = true; }
        if (obj == 621) { isTcPart = true; }
        if (isTcPart) {
          if (obj == OEL439_TC_OBJECT_ID) {
            if (oel439TcX < 0.0) {
              oel439TcX = xsVectorGetX(pos);
              oel439TcY = xsVectorGetY(pos);
            }
          }
        } else {
          oel439FoundId = uid;
          oel439FoundObj = obj;
          oel439FoundX = xsVectorGetX(pos);
          oel439FoundY = xsVectorGetY(pos);
          oel439FoundHp = xsGetUnitHitpoints(uid);
        }
      }
    }
  }
}

void OEL439ScanNearestGold() {
  oel439GoldX = -1.0;
  oel439GoldY = -1.0;
  if (oel439TcX < 0.0) {
    return;
  }
  oel439GoldArr = xsGetPlayerUnitIds(OEL439_GAIA, OEL439_GOLD_CLASS, oel439GoldArr);
  if (oel439GoldArr < 0) {
    return;
  }
  int total = xsArrayGetSize(oel439GoldArr);
  int i = 0;
  int uid = -1;
  float bestD = -1.0;
  float d = 0.0;
  float gx = 0.0;
  float gy = 0.0;
  vector pos = xsVectorSet(0.0, 0.0, 0.0);
  for (i = 0; < total) {
    uid = xsArrayGetInt(oel439GoldArr, i);
    if (xsDoesUnitExist(uid)) {
      if (xsGetUnitOwner(uid) == OEL439_GAIA) {
        pos = xsGetUnitPosition(uid);
        gx = xsVectorGetX(pos);
        gy = xsVectorGetY(pos);
        d = OEL439Dist(oel439TcX, oel439TcY, gx, gy);
        if (bestD < 0.0) {
          bestD = d;
          oel439GoldX = gx;
          oel439GoldY = gy;
        } else {
          if (d < bestD) {
            bestD = d;
            oel439GoldX = gx;
            oel439GoldY = gy;
          }
        }
      }
    }
  }
}

void OEL439InsertSheepCandidate(int uid = -1, float d = -1.0) {
  if (uid < 0) {
    return;
  }
  if (d > 16.0) {
    return;
  }
  if (uid == oel439CandS0) {
    return;
  }
  if (uid == oel439CandS1) {
    return;
  }
  if (uid == oel439CandS2) {
    return;
  }
  if (uid == oel439CandS3) {
    return;
  }
  if (oel439DistS0 < 0.0) {
    oel439CandS0 = uid;
    oel439DistS0 = d;
  } else {
    if (d < oel439DistS0) {
      oel439CandS3 = oel439CandS2;
      oel439DistS3 = oel439DistS2;
      oel439CandS2 = oel439CandS1;
      oel439DistS2 = oel439DistS1;
      oel439CandS1 = oel439CandS0;
      oel439DistS1 = oel439DistS0;
      oel439CandS0 = uid;
      oel439DistS0 = d;
    } else {
      if (oel439DistS1 < 0.0) {
        oel439CandS1 = uid;
        oel439DistS1 = d;
      } else {
        if (d < oel439DistS1) {
          oel439CandS3 = oel439CandS2;
          oel439DistS3 = oel439DistS2;
          oel439CandS2 = oel439CandS1;
          oel439DistS2 = oel439DistS1;
          oel439CandS1 = uid;
          oel439DistS1 = d;
        } else {
          if (oel439DistS2 < 0.0) {
            oel439CandS2 = uid;
            oel439DistS2 = d;
          } else {
            if (d < oel439DistS2) {
              oel439CandS3 = oel439CandS2;
              oel439DistS3 = oel439DistS2;
              oel439CandS2 = uid;
              oel439DistS2 = d;
            } else {
              if (oel439DistS3 < 0.0) {
                oel439CandS3 = uid;
                oel439DistS3 = d;
              } else {
                if (d < oel439DistS3) {
                  oel439CandS3 = uid;
                  oel439DistS3 = d;
                }
              }
            }
          }
        }
      }
    }
  }
}

void OEL439ScanSheepArray(int arrId = -1) {
  if (arrId < 0) {
    return;
  }
  int total = xsArrayGetSize(arrId);
  int i = 0;
  int uid = -1;
  vector pos = xsVectorSet(0.0, 0.0, 0.0);
  float d = 0.0;
  for (i = 0; < total) {
    uid = xsArrayGetInt(arrId, i);
    if (OEL439ValidLocalSheep(uid)) {
      pos = xsGetUnitPosition(uid);
      d = OEL439Dist(oel439TcX, oel439TcY, xsVectorGetX(pos), xsVectorGetY(pos));
      OEL439InsertSheepCandidate(uid, d);
    }
  }
}

bool OEL439TryPin() {
  OEL439ScanBuildings();
  if (oel439TcX < 0.0) {
    return (false);
  }
  oel439VilArr = xsGetPlayerUnitIds(OEL439_PLAYER, OEL439_VILLAGER_CLASS, oel439VilArr);
  if (oel439VilArr < 0) {
    return (false);
  }
  if (xsArrayGetSize(oel439VilArr) < 6) {
    return (false);
  }
  oel439InfArr = xsGetPlayerUnitIds(OEL439_PLAYER, OEL439_INFANTRY_CLASS, oel439InfArr);
  if (oel439InfArr < 0) {
    return (false);
  }
  if (xsArrayGetSize(oel439InfArr) < 2) {
    return (false);
  }

  int v0 = xsArrayGetInt(oel439VilArr, 0);
  int v1 = xsArrayGetInt(oel439VilArr, 1);
  int v2 = xsArrayGetInt(oel439VilArr, 2);
  int v3 = xsArrayGetInt(oel439VilArr, 3);
  int v4 = xsArrayGetInt(oel439VilArr, 4);
  int v5 = xsArrayGetInt(oel439VilArr, 5);
  int m0 = xsArrayGetInt(oel439InfArr, 0);
  int m1 = xsArrayGetInt(oel439InfArr, 1);

  if (v0 == v1) { return (false); }
  if (v0 == v2) { return (false); }
  if (v0 == v3) { return (false); }
  if (v0 == v4) { return (false); }
  if (v0 == v5) { return (false); }
  if (v1 == v2) { return (false); }
  if (v1 == v3) { return (false); }
  if (v1 == v4) { return (false); }
  if (v1 == v5) { return (false); }
  if (v2 == v3) { return (false); }
  if (v2 == v4) { return (false); }
  if (v2 == v5) { return (false); }
  if (v3 == v4) { return (false); }
  if (v3 == v5) { return (false); }
  if (v4 == v5) { return (false); }
  if (m0 == m1) { return (false); }

  if (OEL439ValidP1(v0) == false) { return (false); }
  if (OEL439ValidP1(v1) == false) { return (false); }
  if (OEL439ValidP1(v2) == false) { return (false); }
  if (OEL439ValidP1(v3) == false) { return (false); }
  if (OEL439ValidP1(v4) == false) { return (false); }
  if (OEL439ValidP1(v5) == false) { return (false); }
  if (OEL439ValidP1(m0) == false) { return (false); }
  if (OEL439ValidP1(m1) == false) { return (false); }

  oel439CandS0 = -1;
  oel439CandS1 = -1;
  oel439CandS2 = -1;
  oel439CandS3 = -1;
  oel439DistS0 = -1.0;
  oel439DistS1 = -1.0;
  oel439DistS2 = -1.0;
  oel439DistS3 = -1.0;
  oel439SheepGaiaArr = xsGetPlayerUnitIds(OEL439_GAIA, OEL439_LIVESTOCK_CLASS, oel439SheepGaiaArr);
  OEL439ScanSheepArray(oel439SheepGaiaArr);
  oel439SheepP1Arr = xsGetPlayerUnitIds(OEL439_PLAYER, OEL439_LIVESTOCK_CLASS, oel439SheepP1Arr);
  OEL439ScanSheepArray(oel439SheepP1Arr);

  if (oel439CandS0 < 0) { return (false); }
  if (oel439CandS1 < 0) { return (false); }
  if (oel439CandS2 < 0) { return (false); }
  if (oel439CandS3 < 0) { return (false); }

  oel439Pin0 = v0;
  oel439Pin1 = v1;
  oel439Pin2 = v2;
  oel439Pin3 = v3;
  oel439Pin4 = v4;
  oel439Pin5 = v5;
  oel439Pin6 = m0;
  oel439Pin7 = m1;
  oel439Pin8 = oel439CandS0;
  oel439Pin9 = oel439CandS1;
  oel439Pin10 = oel439CandS2;
  oel439Pin11 = oel439CandS3;
  return (true);
}

bool OEL439WriteRow(int pinnedId = -1, int role = -1) {
  int status = 0;
  int recordedOwner = -1;
  int objectId = -1;
  int targetId = -1;
  int targetObjectId = -1;
  float posX = -1.0;
  float posY = -1.0;
  float targetX = -1.0;
  float targetY = -1.0;

  if (xsDoesUnitExist(pinnedId)) {
    int owner = xsGetUnitOwner(pinnedId);
    bool authorized = false;
    if (role == OEL439_ROLE_SHEEP) {
      if (owner == OEL439_GAIA) {
        authorized = true;
      } else {
        if (owner == OEL439_PLAYER) {
          authorized = true;
        }
      }
    } else {
      if (owner == OEL439_PLAYER) {
        authorized = true;
      }
    }
    if (authorized) {
      status = 1;
      recordedOwner = owner;
      objectId = xsGetUnitObjectId(pinnedId);
      vector pos = xsGetUnitPosition(pinnedId);
      posX = xsVectorGetX(pos);
      posY = xsVectorGetY(pos);
      int target = xsGetUnitTargetUnitId(pinnedId);
      if (target >= 0) {
        if (xsDoesUnitExist(target)) {
          int targetOwner = xsGetUnitOwner(target);
          bool tgtAuth = false;
          if (targetOwner == OEL439_GAIA) {
            tgtAuth = true;
          } else {
            if (targetOwner == OEL439_PLAYER) {
              tgtAuth = true;
            }
          }
          if (tgtAuth) {
            targetId = target;
            targetObjectId = xsGetUnitObjectId(target);
            vector tpos = xsGetUnitPosition(target);
            targetX = xsVectorGetX(tpos);
            targetY = xsVectorGetY(tpos);
          }
        }
      }
    } else {
      status = 2;
    }
  }

  bool ok = xsWriteInt(pinnedId);
  if (ok == true) { ok = xsWriteInt(role); }
  if (ok == true) { ok = xsWriteInt(status); }
  if (ok == true) { ok = xsWriteInt(recordedOwner); }
  if (ok == true) { ok = xsWriteInt(objectId); }
  if (ok == true) { ok = xsWriteInt(targetId); }
  if (ok == true) { ok = xsWriteInt(targetObjectId); }
  if (ok == true) { ok = xsWriteFloat(posX); }
  if (ok == true) { ok = xsWriteFloat(posY); }
  if (ok == true) { ok = xsWriteFloat(targetX); }
  if (ok == true) { ok = xsWriteFloat(targetY); }
  return (ok);
}

bool OEL439WriteSample(int seq = 0) {
  int stampSec = xsGetGameTime();
  OEL439ScanBuildings();
  OEL439ScanNearestGold();
  xsSetContextPlayer(OEL439_PLAYER);
  bool opened = xsCreateFile(true);
  if (opened == false) {
    xsSetContextPlayer(-1);
    return (false);
  }
  bool ok = xsWriteInt(OEL439_MAGIC);
  if (ok == true) { ok = xsWriteInt(seq); }
  if (ok == true) { ok = xsWriteInt(stampSec); }
  if (ok == true) { ok = xsWriteFloat(oel439TcX); }
  if (ok == true) { ok = xsWriteFloat(oel439TcY); }
  if (ok == true) { ok = xsWriteFloat(oel439GoldX); }
  if (ok == true) { ok = xsWriteFloat(oel439GoldY); }
  if (ok == true) { ok = xsWriteInt(oel439BldgCount); }
  if (ok == true) { ok = xsWriteInt(oel439FoundId); }
  if (ok == true) { ok = xsWriteInt(oel439FoundObj); }
  if (ok == true) { ok = xsWriteFloat(oel439FoundX); }
  if (ok == true) { ok = xsWriteFloat(oel439FoundY); }
  if (ok == true) { ok = xsWriteFloat(oel439FoundHp); }

  if (ok == true) { ok = OEL439WriteRow(oel439Pin0, OEL439_ROLE_VILLAGER); }
  if (ok == true) { ok = OEL439WriteRow(oel439Pin1, OEL439_ROLE_VILLAGER); }
  if (ok == true) { ok = OEL439WriteRow(oel439Pin2, OEL439_ROLE_VILLAGER); }
  if (ok == true) { ok = OEL439WriteRow(oel439Pin3, OEL439_ROLE_VILLAGER); }
  if (ok == true) { ok = OEL439WriteRow(oel439Pin4, OEL439_ROLE_VILLAGER); }
  if (ok == true) { ok = OEL439WriteRow(oel439Pin5, OEL439_ROLE_VILLAGER); }
  if (ok == true) { ok = OEL439WriteRow(oel439Pin6, OEL439_ROLE_MOVER); }
  if (ok == true) { ok = OEL439WriteRow(oel439Pin7, OEL439_ROLE_MOVER); }
  if (ok == true) { ok = OEL439WriteRow(oel439Pin8, OEL439_ROLE_SHEEP); }
  if (ok == true) { ok = OEL439WriteRow(oel439Pin9, OEL439_ROLE_SHEEP); }
  if (ok == true) { ok = OEL439WriteRow(oel439Pin10, OEL439_ROLE_SHEEP); }
  if (ok == true) { ok = OEL439WriteRow(oel439Pin11, OEL439_ROLE_SHEEP); }

  xsSetContextPlayer(-1);
  bool closed = xsCloseFile();
  if (ok == true) {
    if (closed == true) {
      oel439LastStamp = stampSec;
      return (true);
    }
  }
  return (false);
}

void OEL439Tick() {
  if (oel439Finished) {
    return;
  }
  OEL439Announce();
  int now = xsGetGameTime();
  if (oel439StartSec < 0) {
    oel439StartSec = now;
  }
  if (oel439Seq < 0) {
    int waited = now - oel439StartSec;
    if (waited > OEL439_STARTUP_TIMEOUT_SEC) {
      oel439Finished = true;
      xsChatData("OEL439 FAILURE: 6 vils, 2 movers, 4 local sheep not available within 300 game seconds; no telemetry written.");
      return;
    }
    if (OEL439TryPin() == true) {
      if (OEL439WriteSample(0) == true) {
        oel439Seq = 0;
        xsChatData("OEL439: sample 0 written; collision-separation run started.");
      } else {
        oel439Finished = true;
        xsChatData("OEL439 FAILURE: telemetry file error; sampling stopped.");
      }
    }
    return;
  }
  if (oel439Seq < OEL439_LAST_SEQ) {
    int elapsed = now - oel439LastStamp;
    if (elapsed >= OEL439_SAMPLE_INTERVAL_SEC) {
      int next = oel439Seq + 1;
      if (OEL439WriteSample(next) == true) {
        oel439Seq = next;
        if (next == OEL439_MARKER_SEQ) {
          xsChatData("OEL439: sample 60 written; collision-separation run halfway.");
        }
        if (next == OEL439_LAST_SEQ) {
          oel439Finished = true;
          xsChatData("OEL439: sample 120 written; collision-separation run finished. Corroborate externally.");
        }
      } else {
        oel439Finished = true;
        xsChatData("OEL439 FAILURE: telemetry file error; sampling stopped.");
      }
    }
  }
}

void main() {
  OEL439Announce();
}

rule OEL439CollisionSampler active minInterval 1
{
  OEL439Tick();
}
