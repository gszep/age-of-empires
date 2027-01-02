// OEL322IncaProbe.xs - Open Empires Lab native Dark Age Inca opening
// telemetry probe (issues #322, #349).
//
// *** SINGLE PLAYER ONLY. ***
// Attach this script only to a new, private, single player skirmish or
// scenario with P1 set to Incas. Never run it in a multiplayer match,
// and never install it as a per-player AI script.
//
// Purpose: read-only measurement of Player 1's Dark Age Inca opening on
// flat Arabia-like terrain across 31 one-second frames (seq 0..30, 30s):
//   - P1 civilization ID (cIncas = 21), initial Food/Wood/Gold/Stone,
//     starting Population Headroom (cAttributePopulationCap = attr 4),
//     Current Population (cAttributePopulation = attr 11), and object
//     first-storage pop support for TC (109 = +5), House (70 = +10 for
//     Inca), and Settlement (2556);
//   - Andean Town Center (object 109) ID, position, and HP;
//   - Exact starting Villager count (class 904) plus up to 4 sorted
//     villager slots (id, objectId, x, y, distance from TC);
//   - Exact starting Llama count (#322 item 3: DAT 305 Llama A or 1963
//     Llama B in class 958), unit ID, owner, position, distance from TC
//     (angle computed externally from (llamaX-tcX, llamaY-tcY)), HP,
//     speed, and LOS;
//   - Exact starting Champi Scout (DAT 2550 in build 188329, class 906;
//     also detects Eagle Scout 751 or Scout Cavalry 448 in class 947),
//     unit ID, class, position, distance from TC, HP, max HP, shown
//     attack, melee attack, melee armor, pierce armor, speed, LOS, and
//     attack reload time.
//
// Privacy & read-only guarantees:
//   - Zero commands, zero RNG, zero unit/player/diplomacy/attribute/task
//     mutations, zero network messaging.
//   - Only Gaia (player 0) and P1 (player 1) are ever queried. No other
//     player's units, buildings, or resources are ever read.
//   - No && or || short-circuit chains; every unit access is guarded by
//     an explicit prior xsDoesUnitExist and owner check.
//   - Every xsWrite* and xsCloseFile return value is checked; first error
//     stops remaining writes, latches failure permanently, and emits a
//     fixed diagnostic chat line.
//
// Frame format: exact 268-byte frame per sample (67 x 4-byte int32/float32),
// 31 frames total (seq 0..30) -> 8,308 bytes:
//   Header & Economy / Pop (13 fields = 52 bytes):
//     int   magic                 = 322001
//     int   seq                   (0..30)
//     int   gameTimeSec           (xsGetGameTime() observed at write time)
//     int   p1Civ                 (xsGetPlayerCivilization(1); 21 = Incas)
//     float food                  (xsPlayerAttribute(1, cAttributeFood))
//     float wood                  (xsPlayerAttribute(1, cAttributeWood))
//     float gold                  (xsPlayerAttribute(1, cAttributeGold))
//     float stone                 (xsPlayerAttribute(1, cAttributeStone))
//     float popHeadroom           (xsPlayerAttribute(1, cAttributePopulationCap))
//     float popCurrent            (xsPlayerAttribute(1, cAttributePopulation))
//     float tcPopSupport          (xsGetObjectAttribute(1, 109, cAmountFirstStorage))
//     float housePopSupport       (xsGetObjectAttribute(1, 70, cAmountFirstStorage))
//     float settlementPopSupport  (xsGetObjectAttribute(1, 2556, cAmountFirstStorage))
//   Andean Town Center (6 fields = 24 bytes):
//     int   tcStatus              (1 = found P1 TC obj 109, 0 = missing)
//     int   tcId                  (-1 when missing)
//     int   tcObjectId            (109 when found; -1 when missing)
//     float tcX, float tcY        (-1.0 when missing)
//     float tcHp                  (-1.0 when missing)
//   Starting Villagers (1 + 4 x 5 = 21 fields = 84 bytes):
//     int   villagerCount         (exact live P1 class-904 count)
//     4 slots (sorted ascending by unitId; sentinels -1 / -1.0 if absent):
//       int   vilId
//       int   vilObjectId
//       float vilX, float vilY
//       float vilDist             (Euclidean distance from TC)
//   Starting Llama (11 fields = 44 bytes):
//     int   p1LivestockCount      (exact live P1 class-958 count)
//     int   llamaCount            (live P1 or local <=16t Gaia Llama 305/1963 count)
//     int   llamaId               (-1 when absent)
//     int   llamaObjectId         (305 or 1963; -1 when absent)
//     int   llamaOwner            (1 = P1, 0 = Gaia; -1 when absent)
//     float llamaX, float llamaY  (-1.0 when absent)
//     float llamaDist             (Euclidean distance from TC; -1.0 when absent)
//     float llamaHp               (-1.0 when absent)
//     float llamaSpeed            (-1.0 when absent)
//     float llamaLos              (-1.0 when absent)
//   Starting Scout / Champi Scout (16 fields = 64 bytes):
//     int   scoutCount            (live P1 class-906 + class-947 count)
//     int   scoutId               (-1 when absent)
//     int   scoutObjectId         (2550 Champi / 751 Eagle / 448 Scout; -1 when absent)
//     int   scoutClass            (906 infantry or 947 scout-cav; -1 when absent)
//     float scoutX, float scoutY  (-1.0 when absent)
//     float scoutDist             (Euclidean distance from TC; -1.0 when absent)
//     float scoutHp               (xsGetUnitHitpoints; -1.0 when absent)
//     float scoutMaxHp            (xsGetUnitAttribute cHitpoints; -1.0 when absent)
//     float scoutShownAttack      (xsGetUnitAttribute cShownAttack; -1.0 when absent)
//     float scoutMeleeAttack      (xsGetUnitAttribute cAttack, cDamageClassMelee; -1.0 when absent)
//     float scoutMeleeArmor       (xsGetUnitAttribute cShownMeleeArmor; -1.0 when absent)
//     float scoutPierceArmor      (xsGetUnitAttribute cShownPierceArmor; -1.0 when absent)
//     float scoutSpeed            (xsGetUnitAttribute cMovementSpeed; -1.0 when absent)
//     float scoutLos              (xsGetUnitAttribute cLineOfSight; -1.0 when absent)
//     float scoutReloadTime       (xsGetUnitAttribute cAttackReloadTime; -1.0 when absent)
//
// Function provenance: every XS function and constant below is verified
// against AoE2:DE build 101.103.57257.0 #188329 Constants.xs, Effects.xs,
// MilitaryEvaluation.xs, and AoE2DE_s.exe builtin signatures.

extern const int OEL322_MAGIC = 322001;
extern const int OEL322_PLAYER = 1;
extern const int OEL322_GAIA = 0;
extern const int OEL322_TC_OBJECT_ID = 109;
extern const int OEL322_HOUSE_OBJECT_ID = 70;
extern const int OEL322_SETTLEMENT_OBJECT_ID = 2556;
extern const int OEL322_LLAMA_A_OBJECT_ID = 305;
extern const int OEL322_LLAMA_B_OBJECT_ID = 1963;
extern const int OEL322_CHAMPI_SCOUT_ID = 2550;
extern const int OEL322_EAGLE_SCOUT_ID = 751;
extern const int OEL322_SCOUT_CAV_ID = 448;
extern const int OEL322_BUILDING_CLASS = 903;
extern const int OEL322_VILLAGER_CLASS = 904;
extern const int OEL322_INFANTRY_CLASS = 906;
extern const int OEL322_SCOUT_CAV_CLASS = 947;
extern const int OEL322_LIVESTOCK_CLASS = 958;
extern const int OEL322_LAST_SEQ = 30;
extern const int OEL322_MARKER_SEQ = 15;
extern const int OEL322_SAMPLE_INTERVAL_SEC = 1;
extern const int OEL322_STARTUP_TIMEOUT_SEC = 120;

int oel322BldgArr = -1;
int oel322VilArr = -1;
int oel322InfArr = -1;
int oel322CavArr = -1;
int oel322LiveP1Arr = -1;
int oel322LiveGaiaArr = -1;

int oel322Seq = -1;
int oel322LastStamp = -1;
int oel322StartSec = -1;
bool oel322Finished = false;
bool oel322Announced = false;

int oel322TcStatus = 0;
int oel322TcId = -1;
int oel322TcObj = -1;
float oel322TcX = -1.0;
float oel322TcY = -1.0;
float oel322TcHp = -1.0;

int oel322VilCount = 0;
int oel322VilId0 = -1;
int oel322VilObj0 = -1;
float oel322VilX0 = -1.0;
float oel322VilY0 = -1.0;
float oel322VilD0 = -1.0;
int oel322VilId1 = -1;
int oel322VilObj1 = -1;
float oel322VilX1 = -1.0;
float oel322VilY1 = -1.0;
float oel322VilD1 = -1.0;
int oel322VilId2 = -1;
int oel322VilObj2 = -1;
float oel322VilX2 = -1.0;
float oel322VilY2 = -1.0;
float oel322VilD2 = -1.0;
int oel322VilId3 = -1;
int oel322VilObj3 = -1;
float oel322VilX3 = -1.0;
float oel322VilY3 = -1.0;
float oel322VilD3 = -1.0;

int oel322P1LiveCount = 0;
int oel322LlamaCount = 0;
int oel322LlamaId = -1;
int oel322LlamaObj = -1;
int oel322LlamaOwner = -1;
float oel322LlamaX = -1.0;
float oel322LlamaY = -1.0;
float oel322LlamaDist = -1.0;
float oel322LlamaHp = -1.0;
float oel322LlamaSpeed = -1.0;
float oel322LlamaLos = -1.0;

int oel322ScoutCount = 0;
int oel322ScoutId = -1;
int oel322ScoutObj = -1;
int oel322ScoutCls = -1;
float oel322ScoutX = -1.0;
float oel322ScoutY = -1.0;
float oel322ScoutDist = -1.0;
float oel322ScoutHp = -1.0;
float oel322ScoutMaxHp = -1.0;
float oel322ScoutShownAtk = -1.0;
float oel322ScoutMeleeAtk = -1.0;
float oel322ScoutMeleeArm = -1.0;
float oel322ScoutPierceArm = -1.0;
float oel322ScoutSpeed = -1.0;
float oel322ScoutLos = -1.0;
float oel322ScoutReload = -1.0;

void OEL322Announce() {
  if (oel322Announced == false) {
    oel322Announced = true;
    xsChatData("OEL322: single-player Inca opening telemetry probe active; waiting for P1 Town Center (unit 109).");
  }
}

float OEL322Dist(float ax = -1.0, float ay = -1.0, float bx = -1.0, float by = -1.0) {
  float dx = ax - bx;
  float dy = ay - by;
  return (sqrt(dx * dx + dy * dy));
}

bool OEL322IsLlamaObj(int obj = -1) {
  if (obj == OEL322_LLAMA_A_OBJECT_ID) {
    return (true);
  }
  if (obj == OEL322_LLAMA_B_OBJECT_ID) {
    return (true);
  }
  return (false);
}

bool OEL322IsPreferredScout(int obj = -1) {
  if (obj == OEL322_CHAMPI_SCOUT_ID) {
    return (true);
  }
  if (obj == OEL322_EAGLE_SCOUT_ID) {
    return (true);
  }
  if (obj == OEL322_SCOUT_CAV_ID) {
    return (true);
  }
  return (false);
}

void OEL322InsertVillager(int uid = -1, int obj = -1, float vx = -1.0, float vy = -1.0, float vd = -1.0) {
  if (uid < 0) {
    return;
  }
  if (oel322VilId0 < 0) {
    oel322VilId0 = uid;
    oel322VilObj0 = obj;
    oel322VilX0 = vx;
    oel322VilY0 = vy;
    oel322VilD0 = vd;
  } else {
    if (uid < oel322VilId0) {
      oel322VilId3 = oel322VilId2; oel322VilObj3 = oel322VilObj2; oel322VilX3 = oel322VilX2; oel322VilY3 = oel322VilY2; oel322VilD3 = oel322VilD2;
      oel322VilId2 = oel322VilId1; oel322VilObj2 = oel322VilObj1; oel322VilX2 = oel322VilX1; oel322VilY2 = oel322VilY1; oel322VilD2 = oel322VilD1;
      oel322VilId1 = oel322VilId0; oel322VilObj1 = oel322VilObj0; oel322VilX1 = oel322VilX0; oel322VilY1 = oel322VilY0; oel322VilD1 = oel322VilD0;
      oel322VilId0 = uid; oel322VilObj0 = obj; oel322VilX0 = vx; oel322VilY0 = vy; oel322VilD0 = vd;
    } else {
      if (oel322VilId1 < 0) {
        oel322VilId1 = uid; oel322VilObj1 = obj; oel322VilX1 = vx; oel322VilY1 = vy; oel322VilD1 = vd;
      } else {
        if (uid < oel322VilId1) {
          oel322VilId3 = oel322VilId2; oel322VilObj3 = oel322VilObj2; oel322VilX3 = oel322VilX2; oel322VilY3 = oel322VilY2; oel322VilD3 = oel322VilD2;
          oel322VilId2 = oel322VilId1; oel322VilObj2 = oel322VilObj1; oel322VilX2 = oel322VilX1; oel322VilY2 = oel322VilY1; oel322VilD2 = oel322VilD1;
          oel322VilId1 = uid; oel322VilObj1 = obj; oel322VilX1 = vx; oel322VilY1 = vy; oel322VilD1 = vd;
        } else {
          if (oel322VilId2 < 0) {
            oel322VilId2 = uid; oel322VilObj2 = obj; oel322VilX2 = vx; oel322VilY2 = vy; oel322VilD2 = vd;
          } else {
            if (uid < oel322VilId2) {
              oel322VilId3 = oel322VilId2; oel322VilObj3 = oel322VilObj2; oel322VilX3 = oel322VilX2; oel322VilY3 = oel322VilY2; oel322VilD3 = oel322VilD2;
              oel322VilId2 = uid; oel322VilObj2 = obj; oel322VilX2 = vx; oel322VilY2 = vy; oel322VilD2 = vd;
            } else {
              if (oel322VilId3 < 0) {
                oel322VilId3 = uid; oel322VilObj3 = obj; oel322VilX3 = vx; oel322VilY3 = vy; oel322VilD3 = vd;
              } else {
                if (uid < oel322VilId3) {
                  oel322VilId3 = uid; oel322VilObj3 = obj; oel322VilX3 = vx; oel322VilY3 = vy; oel322VilD3 = vd;
                }
              }
            }
          }
        }
      }
    }
  }
}

bool OEL322FindTc() {
  oel322TcStatus = 0;
  oel322TcId = -1;
  oel322TcObj = -1;
  oel322TcX = -1.0;
  oel322TcY = -1.0;
  oel322TcHp = -1.0;
  oel322BldgArr = xsGetPlayerUnitIds(OEL322_PLAYER, OEL322_BUILDING_CLASS, oel322BldgArr);
  if (oel322BldgArr < 0) {
    return (false);
  }
  int total = xsArrayGetSize(oel322BldgArr);
  int i = 0;
  int uid = -1;
  int obj = -1;
  vector pos = xsVectorSet(0.0, 0.0, 0.0);
  for (i = 0; < total) {
    if (oel322TcStatus == 0) {
      uid = xsArrayGetInt(oel322BldgArr, i);
      if (xsDoesUnitExist(uid)) {
        if (xsGetUnitOwner(uid) == OEL322_PLAYER) {
          obj = xsGetUnitObjectId(uid);
          if (obj == OEL322_TC_OBJECT_ID) {
            pos = xsGetUnitPosition(uid);
            oel322TcStatus = 1;
            oel322TcId = uid;
            oel322TcObj = obj;
            oel322TcX = xsVectorGetX(pos);
            oel322TcY = xsVectorGetY(pos);
            oel322TcHp = xsGetUnitHitpoints(uid);
          }
        }
      }
    }
  }
  return (oel322TcStatus == 1);
}

void OEL322ScanVillagers() {
  oel322VilCount = 0;
  oel322VilId0 = -1; oel322VilObj0 = -1; oel322VilX0 = -1.0; oel322VilY0 = -1.0; oel322VilD0 = -1.0;
  oel322VilId1 = -1; oel322VilObj1 = -1; oel322VilX1 = -1.0; oel322VilY1 = -1.0; oel322VilD1 = -1.0;
  oel322VilId2 = -1; oel322VilObj2 = -1; oel322VilX2 = -1.0; oel322VilY2 = -1.0; oel322VilD2 = -1.0;
  oel322VilId3 = -1; oel322VilObj3 = -1; oel322VilX3 = -1.0; oel322VilY3 = -1.0; oel322VilD3 = -1.0;
  oel322VilArr = xsGetPlayerUnitIds(OEL322_PLAYER, OEL322_VILLAGER_CLASS, oel322VilArr);
  if (oel322VilArr < 0) {
    return;
  }
  int total = xsArrayGetSize(oel322VilArr);
  int i = 0;
  int uid = -1;
  int obj = -1;
  float vx = 0.0;
  float vy = 0.0;
  float vd = -1.0;
  vector pos = xsVectorSet(0.0, 0.0, 0.0);
  for (i = 0; < total) {
    uid = xsArrayGetInt(oel322VilArr, i);
    if (xsDoesUnitExist(uid)) {
      if (xsGetUnitOwner(uid) == OEL322_PLAYER) {
        oel322VilCount = oel322VilCount + 1;
        obj = xsGetUnitObjectId(uid);
        pos = xsGetUnitPosition(uid);
        vx = xsVectorGetX(pos);
        vy = xsVectorGetY(pos);
        if (oel322TcStatus == 1) {
          vd = OEL322Dist(oel322TcX, oel322TcY, vx, vy);
        } else {
          vd = -1.0;
        }
        OEL322InsertVillager(uid, obj, vx, vy, vd);
      }
    }
  }
}

void OEL322RecordLlama(int uid = -1, int obj = -1, int owner = -1, float lx = -1.0, float ly = -1.0, float ld = -1.0) {
  oel322LlamaId = uid;
  oel322LlamaObj = obj;
  oel322LlamaOwner = owner;
  oel322LlamaX = lx;
  oel322LlamaY = ly;
  oel322LlamaDist = ld;
  oel322LlamaHp = xsGetUnitHitpoints(uid);
  oel322LlamaSpeed = xsGetUnitAttribute(uid, cMovementSpeed);
  oel322LlamaLos = xsGetUnitAttribute(uid, cLineOfSight);
}

void OEL322ScanLivestockArray(int arrId = -1, int expectedOwner = -1) {
  if (arrId < 0) {
    return;
  }
  int total = xsArrayGetSize(arrId);
  int i = 0;
  int uid = -1;
  int obj = -1;
  int owner = -1;
  float lx = 0.0;
  float ly = 0.0;
  float ld = -1.0;
  bool take = false;
  vector pos = xsVectorSet(0.0, 0.0, 0.0);
  for (i = 0; < total) {
    uid = xsArrayGetInt(arrId, i);
    if (xsDoesUnitExist(uid)) {
      owner = xsGetUnitOwner(uid);
      if (owner == expectedOwner) {
        if (owner == OEL322_PLAYER) {
          oel322P1LiveCount = oel322P1LiveCount + 1;
        }
        obj = xsGetUnitObjectId(uid);
        if (OEL322IsLlamaObj(obj)) {
          pos = xsGetUnitPosition(uid);
          lx = xsVectorGetX(pos);
          ly = xsVectorGetY(pos);
          if (oel322TcStatus == 1) {
            ld = OEL322Dist(oel322TcX, oel322TcY, lx, ly);
          } else {
            ld = -1.0;
          }
          bool inScope = false;
          if (owner == OEL322_PLAYER) {
            inScope = true;
          } else {
            if (ld >= 0.0) {
              if (ld <= 16.0) {
                inScope = true;
              }
            }
          }
          if (inScope) {
            oel322LlamaCount = oel322LlamaCount + 1;
            take = false;
            if (oel322LlamaId < 0) {
              take = true;
            } else {
              // Prefer P1-owned Llama over Gaia, otherwise nearest to TC.
              if (oel322LlamaOwner != OEL322_PLAYER) {
                if (owner == OEL322_PLAYER) {
                  take = true;
                }
              }
              if (oel322LlamaOwner == owner) {
                if (ld >= 0.0) {
                  if (oel322LlamaDist < 0.0) {
                    take = true;
                  } else {
                    if (ld < oel322LlamaDist) {
                      take = true;
                    }
                  }
                }
              }
            }
            if (take) {
              OEL322RecordLlama(uid, obj, owner, lx, ly, ld);
            }
          }
        }
      }
    }
  }
}

void OEL322ScanLlamas() {
  oel322P1LiveCount = 0;
  oel322LlamaCount = 0;
  oel322LlamaId = -1;
  oel322LlamaObj = -1;
  oel322LlamaOwner = -1;
  oel322LlamaX = -1.0;
  oel322LlamaY = -1.0;
  oel322LlamaDist = -1.0;
  oel322LlamaHp = -1.0;
  oel322LlamaSpeed = -1.0;
  oel322LlamaLos = -1.0;
  oel322LiveP1Arr = xsGetPlayerUnitIds(OEL322_PLAYER, OEL322_LIVESTOCK_CLASS, oel322LiveP1Arr);
  OEL322ScanLivestockArray(oel322LiveP1Arr, OEL322_PLAYER);
  oel322LiveGaiaArr = xsGetPlayerUnitIds(OEL322_GAIA, OEL322_LIVESTOCK_CLASS, oel322LiveGaiaArr);
  OEL322ScanLivestockArray(oel322LiveGaiaArr, OEL322_GAIA);
}

void OEL322RecordScout(int uid = -1, int obj = -1, int cls = -1, float sx = -1.0, float sy = -1.0, float sd = -1.0) {
  oel322ScoutId = uid;
  oel322ScoutObj = obj;
  oel322ScoutCls = cls;
  oel322ScoutX = sx;
  oel322ScoutY = sy;
  oel322ScoutDist = sd;
  oel322ScoutHp = xsGetUnitHitpoints(uid);
  oel322ScoutMaxHp = xsGetUnitAttribute(uid, cHitpoints);
  oel322ScoutShownAtk = xsGetUnitAttribute(uid, cShownAttack);
  oel322ScoutMeleeAtk = xsGetUnitAttribute(uid, cAttack, cDamageClassMelee);
  oel322ScoutMeleeArm = xsGetUnitAttribute(uid, cShownMeleeArmor);
  oel322ScoutPierceArm = xsGetUnitAttribute(uid, cShownPierceArmor);
  oel322ScoutSpeed = xsGetUnitAttribute(uid, cMovementSpeed);
  oel322ScoutLos = xsGetUnitAttribute(uid, cLineOfSight);
  oel322ScoutReload = xsGetUnitAttribute(uid, cAttackReloadTime);
}

void OEL322ScanScoutClass(int arrId = -1, int cls = -1) {
  if (arrId < 0) {
    return;
  }
  int total = xsArrayGetSize(arrId);
  int i = 0;
  int uid = -1;
  int obj = -1;
  float sx = 0.0;
  float sy = 0.0;
  float sd = -1.0;
  bool take = false;
  vector pos = xsVectorSet(0.0, 0.0, 0.0);
  for (i = 0; < total) {
    uid = xsArrayGetInt(arrId, i);
    if (xsDoesUnitExist(uid)) {
      if (xsGetUnitOwner(uid) == OEL322_PLAYER) {
        oel322ScoutCount = oel322ScoutCount + 1;
        obj = xsGetUnitObjectId(uid);
        pos = xsGetUnitPosition(uid);
        sx = xsVectorGetX(pos);
        sy = xsVectorGetY(pos);
        if (oel322TcStatus == 1) {
          sd = OEL322Dist(oel322TcX, oel322TcY, sx, sy);
        } else {
          sd = -1.0;
        }
        take = false;
        if (oel322ScoutId < 0) {
          take = true;
        } else {
          if (OEL322IsPreferredScout(oel322ScoutObj) == false) {
            if (OEL322IsPreferredScout(obj) == true) {
              take = true;
            }
          }
        }
        if (take) {
          OEL322RecordScout(uid, obj, cls, sx, sy, sd);
        }
      }
    }
  }
}

void OEL322ScanScout() {
  oel322ScoutCount = 0;
  oel322ScoutId = -1;
  oel322ScoutObj = -1;
  oel322ScoutCls = -1;
  oel322ScoutX = -1.0;
  oel322ScoutY = -1.0;
  oel322ScoutDist = -1.0;
  oel322ScoutHp = -1.0;
  oel322ScoutMaxHp = -1.0;
  oel322ScoutShownAtk = -1.0;
  oel322ScoutMeleeAtk = -1.0;
  oel322ScoutMeleeArm = -1.0;
  oel322ScoutPierceArm = -1.0;
  oel322ScoutSpeed = -1.0;
  oel322ScoutLos = -1.0;
  oel322ScoutReload = -1.0;
  oel322InfArr = xsGetPlayerUnitIds(OEL322_PLAYER, OEL322_INFANTRY_CLASS, oel322InfArr);
  OEL322ScanScoutClass(oel322InfArr, OEL322_INFANTRY_CLASS);
  oel322CavArr = xsGetPlayerUnitIds(OEL322_PLAYER, OEL322_SCOUT_CAV_CLASS, oel322CavArr);
  OEL322ScanScoutClass(oel322CavArr, OEL322_SCOUT_CAV_CLASS);
}

void OEL322Measure() {
  OEL322FindTc();
  OEL322ScanVillagers();
  OEL322ScanLlamas();
  OEL322ScanScout();
}

bool OEL322WriteVillagerSlot(int uid = -1, int obj = -1, float vx = -1.0, float vy = -1.0, float vd = -1.0) {
  bool ok = xsWriteInt(uid);
  if (ok == true) { ok = xsWriteInt(obj); }
  if (ok == true) { ok = xsWriteFloat(vx); }
  if (ok == true) { ok = xsWriteFloat(vy); }
  if (ok == true) { ok = xsWriteFloat(vd); }
  return (ok);
}

bool OEL322WriteSample(int seq = 0) {
  int stampSec = xsGetGameTime();
  OEL322Measure();
  int p1Civ = xsGetPlayerCivilization(OEL322_PLAYER);
  float food = xsPlayerAttribute(OEL322_PLAYER, cAttributeFood);
  float wood = xsPlayerAttribute(OEL322_PLAYER, cAttributeWood);
  float gold = xsPlayerAttribute(OEL322_PLAYER, cAttributeGold);
  float stone = xsPlayerAttribute(OEL322_PLAYER, cAttributeStone);
  float popHeadroom = xsPlayerAttribute(OEL322_PLAYER, cAttributePopulationCap);
  float popCurrent = xsPlayerAttribute(OEL322_PLAYER, cAttributePopulation);
  float tcPopSupport = xsGetObjectAttribute(OEL322_PLAYER, OEL322_TC_OBJECT_ID, cAmountFirstStorage);
  float housePopSupport = xsGetObjectAttribute(OEL322_PLAYER, OEL322_HOUSE_OBJECT_ID, cAmountFirstStorage);
  float settlementPopSupport = xsGetObjectAttribute(OEL322_PLAYER, OEL322_SETTLEMENT_OBJECT_ID, cAmountFirstStorage);

  xsSetContextPlayer(OEL322_PLAYER);
  bool opened = xsCreateFile(true);
  if (opened == false) {
    xsSetContextPlayer(-1);
    return (false);
  }
  bool ok = xsWriteInt(OEL322_MAGIC);
  if (ok == true) { ok = xsWriteInt(seq); }
  if (ok == true) { ok = xsWriteInt(stampSec); }
  if (ok == true) { ok = xsWriteInt(p1Civ); }
  if (ok == true) { ok = xsWriteFloat(food); }
  if (ok == true) { ok = xsWriteFloat(wood); }
  if (ok == true) { ok = xsWriteFloat(gold); }
  if (ok == true) { ok = xsWriteFloat(stone); }
  if (ok == true) { ok = xsWriteFloat(popHeadroom); }
  if (ok == true) { ok = xsWriteFloat(popCurrent); }
  if (ok == true) { ok = xsWriteFloat(tcPopSupport); }
  if (ok == true) { ok = xsWriteFloat(housePopSupport); }
  if (ok == true) { ok = xsWriteFloat(settlementPopSupport); }

  if (ok == true) { ok = xsWriteInt(oel322TcStatus); }
  if (ok == true) { ok = xsWriteInt(oel322TcId); }
  if (ok == true) { ok = xsWriteInt(oel322TcObj); }
  if (ok == true) { ok = xsWriteFloat(oel322TcX); }
  if (ok == true) { ok = xsWriteFloat(oel322TcY); }
  if (ok == true) { ok = xsWriteFloat(oel322TcHp); }

  if (ok == true) { ok = xsWriteInt(oel322VilCount); }
  if (ok == true) { ok = OEL322WriteVillagerSlot(oel322VilId0, oel322VilObj0, oel322VilX0, oel322VilY0, oel322VilD0); }
  if (ok == true) { ok = OEL322WriteVillagerSlot(oel322VilId1, oel322VilObj1, oel322VilX1, oel322VilY1, oel322VilD1); }
  if (ok == true) { ok = OEL322WriteVillagerSlot(oel322VilId2, oel322VilObj2, oel322VilX2, oel322VilY2, oel322VilD2); }
  if (ok == true) { ok = OEL322WriteVillagerSlot(oel322VilId3, oel322VilObj3, oel322VilX3, oel322VilY3, oel322VilD3); }

  if (ok == true) { ok = xsWriteInt(oel322P1LiveCount); }
  if (ok == true) { ok = xsWriteInt(oel322LlamaCount); }
  if (ok == true) { ok = xsWriteInt(oel322LlamaId); }
  if (ok == true) { ok = xsWriteInt(oel322LlamaObj); }
  if (ok == true) { ok = xsWriteInt(oel322LlamaOwner); }
  if (ok == true) { ok = xsWriteFloat(oel322LlamaX); }
  if (ok == true) { ok = xsWriteFloat(oel322LlamaY); }
  if (ok == true) { ok = xsWriteFloat(oel322LlamaDist); }
  if (ok == true) { ok = xsWriteFloat(oel322LlamaHp); }
  if (ok == true) { ok = xsWriteFloat(oel322LlamaSpeed); }
  if (ok == true) { ok = xsWriteFloat(oel322LlamaLos); }

  if (ok == true) { ok = xsWriteInt(oel322ScoutCount); }
  if (ok == true) { ok = xsWriteInt(oel322ScoutId); }
  if (ok == true) { ok = xsWriteInt(oel322ScoutObj); }
  if (ok == true) { ok = xsWriteInt(oel322ScoutCls); }
  if (ok == true) { ok = xsWriteFloat(oel322ScoutX); }
  if (ok == true) { ok = xsWriteFloat(oel322ScoutY); }
  if (ok == true) { ok = xsWriteFloat(oel322ScoutDist); }
  if (ok == true) { ok = xsWriteFloat(oel322ScoutHp); }
  if (ok == true) { ok = xsWriteFloat(oel322ScoutMaxHp); }
  if (ok == true) { ok = xsWriteFloat(oel322ScoutShownAtk); }
  if (ok == true) { ok = xsWriteFloat(oel322ScoutMeleeAtk); }
  if (ok == true) { ok = xsWriteFloat(oel322ScoutMeleeArm); }
  if (ok == true) { ok = xsWriteFloat(oel322ScoutPierceArm); }
  if (ok == true) { ok = xsWriteFloat(oel322ScoutSpeed); }
  if (ok == true) { ok = xsWriteFloat(oel322ScoutLos); }
  if (ok == true) { ok = xsWriteFloat(oel322ScoutReload); }

  xsSetContextPlayer(-1);
  bool closed = xsCloseFile();
  if (ok == true) {
    if (closed == true) {
      oel322LastStamp = stampSec;
      return (true);
    }
  }
  return (false);
}

void OEL322Tick() {
  if (oel322Finished) {
    return;
  }
  OEL322Announce();
  int now = xsGetGameTime();
  if (oel322StartSec < 0) {
    oel322StartSec = now;
  }
  if (oel322Seq < 0) {
    int waited = now - oel322StartSec;
    if (waited > OEL322_STARTUP_TIMEOUT_SEC) {
      oel322Finished = true;
      xsChatData("OEL322 FAILURE: P1 Town Center (unit 109) not available within 120 game seconds; no telemetry written.");
      return;
    }
    if (OEL322FindTc() == true) {
      if (OEL322WriteSample(0) == true) {
        oel322Seq = 0;
        xsChatData("OEL322: sample 0 written; Inca opening telemetry run started.");
      } else {
        oel322Finished = true;
        xsChatData("OEL322 FAILURE: telemetry file error; sampling stopped.");
      }
    }
    return;
  }
  if (oel322Seq < OEL322_LAST_SEQ) {
    int elapsed = now - oel322LastStamp;
    if (elapsed >= OEL322_SAMPLE_INTERVAL_SEC) {
      int next = oel322Seq + 1;
      if (OEL322WriteSample(next) == true) {
        oel322Seq = next;
        if (next == OEL322_MARKER_SEQ) {
          xsChatData("OEL322: sample 15 written; Inca opening run halfway.");
        }
        if (next == OEL322_LAST_SEQ) {
          oel322Finished = true;
          xsChatData("OEL322: sample 30 written; Inca opening run finished. Corroborate externally.");
        }
      } else {
        oel322Finished = true;
        xsChatData("OEL322 FAILURE: telemetry file error; sampling stopped.");
      }
    }
  }
}

void main() {
  OEL322Announce();
}

rule OEL322IncaSampler active minInterval 1
{
  OEL322Tick();
}
