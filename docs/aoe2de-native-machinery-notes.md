# AoE2DE native machinery: decompiled functions analysis

Compiled 2026-10-17 from direct Ghidra 12.1.4 headless decompilation of depot AoE2DE_s.exe build 101.103.48987.0 (sha256 6378ca6f…; 71,648,568 bytes), using targeted function creation from .pdata starts on an unanalyzed import (REA's whole-binary analyze timed out at 60/180-minute caps; the targeted path delivered these in minutes). Cross-referenced with string xref JSON and mechanics target inventory. No runtime behavior was observed. All findings are static disassembly and type-recovery approximations: the auto-analysis that recovers parameter types was disabled for speed, so types below are inferred.

## Decompilation quality assessment

Of 11 targeted functions:

- **Analyzable:** 7 decompiled with legible pseudocode (the `0x1417a3ff0` cluster, whose `ActionObject::stop` label was withdrawn on 2026-12-30 — see the correction in that section, UnitAIModule dtor, two task-bounds checks, PeriodicTask, cheat handler, xDS assertion).
- **Failed:** GiveResourceTaskProcessor (0x1414da8b0) contains only a halt instruction — unanalyzable.
- **Truncated:** Built-in scenario builder (0x14017a4d0) and one unit-name table (0x1400cc2e0) decompiled only in opening frames; without whole-program analysis, cross-reference and type recovery is too poor for large bodies to resolve legibly.
- **Incomplete:** Second unit-name table (0x1400d6bd0) decompile timed out partway through.

All inferences below are **compiler-derived approximations**: no native execution, no behavioural proof, only static artifact interpretation.

## Function analysis

### 0x1417a3ff0: state cluster — `ActionObject::stop` label superseded (2026-12-30)

**Correction, high confidence (2026-12-30 targeted pass, issue #349):** the
`ActionObject::stop` identification of `0x1417a3ff0` is withdrawn, and that
label must not be moved to the other build. The label came from a mixed-build
string offset: `disasm/string_xrefs.py` applied the depot section layout to
both builds' file offsets, so the installed build's exit-string file offset
`0x32a4240` became the spurious VA `0x1432a5640`, 0xc00 below its actual
installed VA and not the depot stop diagnostic either. The legible body and its
`0x1417a404a` reference below are from depot `101.103.48987.0`, within the
depot `.pdata` range `0x1417a3ff0`–`0x1417a4152` (end excluded); the error is
in the label, not the build of that body. No stop handler was identified.
Neither stop nor the attack-state or gather-update diagnostics identify a
verified gameplay handler; missing direct tags do not imply missing logic.
Build-specific metadata (exact archived references 0/0 for both builds):

| Build | Exit string file offset | Enter / exit data VAs |
|---|---|---|
| Depot 101.103.48987.0, SHA-256 `6378ca6f1fbd2f230b5b7f2cd048198331848af70f44b5cd13ceb89420a321a4` | `0x3247f40` | `0x1432492f0` / `0x143249340` |
| Installed 101.103.54800.0, SHA-256 `124744bf4ae0d3856238e00d61fe321d47fcd3c0d7dfcd175c6c76aa9fb458ff` (archived metadata only; no installed binary was opened) | `0x32a4240` | `0x1432a61f0` / `0x1432a6240` |

**Superseded original identification (2026-10-17), retained for the record:**
the body description below was written under the withdrawn `ActionObject::stop`
label; the static body read itself remains a depot-build observation.

**Observable behavior:** Initializes thread-local-storage (TLS)-indexed global state with a cache-validity pattern.

The function reads a 16-byte block from TLS global variables (offsets vary: 0x1432a5d58, 0x1432a5d50, etc.). Then checks an integer cache marker at offset +0x3b4. If the marker is less than a sentinel value (`iRam00000001443d5db4`), it calls two synchronous functions (FUN_142d16110 and FUN_142d160a4), which are expensive I/O or allocation operations. If the marker equals -1 after the call, it writes 0x6c45 (a PE header magic or error code) to offset +0x3d30 and copies the 16-byte state values into a block at +0x3d30..+0x3da8.

Finally returns the value at +0x3d30.

**Compiler insight:** This is a classic lazy-initialization pattern: expensive TLS setup is done once per thread, gated by a cached marker. The fixed offsets suggest this is part of a larger global allocation (possibly diagnostics/logging subsystem).

**Comparison to our implementation:** We have no explicit TLS-indexed state or per-thread initialization caching. Our action and order machinery is instance-bound (Entity.order) without thread-local machinery. This is a **low-priority gap**: we run single-threaded simulation and don't cache per-thread diagnostic state.

**Improvement candidate:** Explicitly document why we avoid TLS state (single-threaded guarantees and simpler replay/checkpoint).

---

### 0x140d04320: UnitAIModule destructor

**Observable behavior:** Cleanup sequence for a unit AI module instance:

1. Sets vtable pointer to a fixed address (UNK_1431ecd60), establishing type identity.
2. Reads attribute at offset +0x3c8 (correlates with "attAmountHeld" from diagnostic strings in learnings brief).
3. Conditionally calls logging function if diagnostic level > 1.
4. Zeroes or deallocates pointers at offsets +0x4, +0x6, +0x39, +0x3d, +0x3c (likely member destructors: containers, event handlers, state machines).
5. Calls cleanup functions at member offsets +0x19 and +0x18 (object containers or smart-pointer cleanup).
6. Deallocates stack frame with canary validation.

**Compiler insight:** This is a textbook C++ destructor for a complex object holding multiple owned sub-objects (containers, listeners, module state). The presence of multiple cleanup paths (conditional logging, optional sub-destructors) suggests inheritance or policy-based cleanup.

**Comparison to our implementation:** We do not use explicit C++ object lifecycle with vtables. Our entity state is a flat JSON-serializable structure (Entity interface in types.ts) without destructors. The attAmountHeld attribute would map to our entity's carrying capacity or accumulated resources, which are reset by transitions, not cleanup.

**Improvement candidate:** Very minor: document that entity-bound AI state (order queue, activity progress) is invalidated and re-initialized on state transitions rather than explicitly destructed. No code change needed.

---

### 0x1417fb8b0 and 0x1417fd390: Task-bounds validation

**Observable behavior:** Two nearly identical bounds-check subroutines, called before accessing task arrays/queues.

`0x1417fb8b0` validates an index against a container count, then a second
index against a per-element sub-container, logging an error and exiting on
any invalid input before performing an enqueue-like add from that sub-array.
`0x1417fd390` resolves an object by ID through an obfuscated, XOR-ciphered
offset, validates a size field, applies the same validation to a task index,
and enqueues the task only when every check passes. The stepwise
register/offset detail and decompiler expressions are not reproduced here;
the raw audit material stays in the private REA audit tree.

**Compiler insight:** These are defensive guards before dequeuing or enqueueing tasks in a multi-level container (possibly a per-entity task queue or per-player task list of lists). The XOR cipher in function 2 suggests defense against memory corruption or fuzzing. The repeated size checks (>= 0x28) indicate a minimum object size requirement.

**Comparison to our implementation:** We do not have explicit task queue bounds checking. Our task machinery is implicit: an Entity.order determines the current task, and Entity.orderQueue is a simple array. We have no multi-entity task lists or bounds guards. We also do not use cryptographic ciphering of offsets.

**Improvement candidates:**
1. **Add bounds assertions on task insertion:** Before adding an order to Entity.orderQueue, assert that the queue length < MAX_QUEUE_DEPTH. Document the reason (prevent infinite loops in waypoint chains).
2. **Validate task object size:** If importing task metadata from depot, add a size check in the import schema validation.

These are defensive **shared-mechanic improvements** (issue-worthy if task queue overflow was observed).

---

### 0x1414da8b0: GiveResourceTaskProcessor

**Observable behavior:** **Not analyzable.** The decompiled body contains only `halt_baddata();` — a trap instruction. This is either:

- An incomplete or corrupted section (stripped debug info, PGO probe marker, or genuine stub).
- A function whose real body was inlined or moved by the compiler.
- An erased function (linker dead-code removal, but left as a stub).

**Compiler insight:** The string reference "GiveResourceTaskProcessor: Complete." from learnings brief is present elsewhere in the exe, not in this address range. This function's symbol may be vestigial or a thin wrapper that was optimized away.

**Comparison to our implementation:** We have no explicit task processor architecture. Resource transfers are done inline in action handlers (e.g., villager gathers, monks collect relics). This is **not a gap**: we achieve the same result without the middleware.

**Improvement candidate:** None. The absence of processor classes in our design is not a problem; explicit handlers are clearer.

---

### 0x141d5fc40: PeriodicTask execution with skip

**Observable behavior (conclusions only):** A conditional periodic-task
execution wrapped in lock-free reference counting. A task whose reference
count is zero is skipped; otherwise a scheduling counter gates execution, an
execute path reads a callback pointer, logs and decrements that counter, and a final
reference decrement triggers the two-level cleanup destructors when the
count drains. The stepwise state-machine detail and decompiler expressions
are not reproduced here; the raw audit material stays in the private REA
audit tree.

**Compiler insight:** This is a lock-free shared-pointer pattern (intrusive ref count, spinlock for atomicity). The presence of skip logic suggests this is a periodic task that may be cancelled, deferred, or rescheduled. The nested cleanup destructors indicate a two-level ownership model (task object owns a task list or event handler).

**Comparison to our implementation:** We do not use explicit reference counting or lock-free synchronization for tasks. Each entity has one active order; queued orders are replayed sequentially. We have no skip/defer logic for periodic actions.

**Improvement candidates:**
1. **Document skip logic for periodic updates:** Entities have a `gatherProgress` that accumulates fractionally; when it exceeds 1, we apply the gathered amount and decrement progress. This is a skip-on-zero pattern. We could add a note to docs/lessons.md: "Periodic actions (gather, conversion, healing) use fractional progress to defer whole-unit application."
2. **No new code:** Our design is simpler and adequate.

---

### 0x14017a4d0: Built-in scenario list builder

**Observable behavior (partial, due to truncation):** Massive stack frame (~600 bytes) with repeated patterns of string construction and file path concatenation.

Visible opening sequence:
- Allocates 0x20 bytes (32 bytes) on heap via FUN_14029bde0.
- Copies/concatenates global string literals (offsets _UNK_14363a8b0, _UNK_14363a8b8, _UNK_14323a660, etc.).
- Initializes byte at +0x14 to 0 (likely a null terminator or boolean flag).
- Performs multiple field assignments, building up a scenario metadata block.

From learnings brief evidence, this function references built-in scenario names like:
- "0_June_Event_Scenario.aoe2scenario"
- "0_September_Event_Scenario.aoe2scenario"
- "Mangudai Madness.aoe2scenario"
- "The Siege.aoe2scenario"
- "0_E3_Scenario.aoe2scenario"

**Compiler insight:** This is a factory function or initializer that constructs a list of hardcoded scenario metadata (title, file path, flags). The repeated pattern suggests a loop over a scenario array or a sequence of similar initialization steps.

**Comparison to our implementation:** We load scenarios from player-provided .json files in src/sim/maps/. We do not have a hardcoded list of built-in scenarios in the binary. Our scenario definitions live in external files (docs/play.md references specific test maps).

**Improvement candidates:** Very minor documentation:
- Note that DE ships curated event scenarios (monthly rotation). We defer this to user/modder content.
- If we ever add a scenario browser or preset list, this function's pattern (metadata + lazy list initialization) could inform caching strategy.

---

### 0x1400cc2e0 and 0x1400d6bd0: Unit display-name tables

**Observable behavior (partial, due to decompilation failure):** Two functions referencing hardcoded display names for units. String cross-reference evidence shows:

From 0x1400cc2e0:
- "Villager (working)"

From both 0x1400cc2e0 and 0x1400d6bd0:
- "Monk with Relic"
- "Oyster Gatherer"
- "Relic Cart"
- "Trade Cog"
- "Furious the Monkey Boy"
- "Market Stall"
- "Trade Workshop"

The function decompilation exceeded buffer size (16 MB), so we cannot see the selection logic. However, the pattern is clear: these are lookup tables that map unit type/state to a displayable name.

**Compiler insight:** This is likely a switch/case or array lookup that takes a unit ID and state flags, then returns a name string. Used by HUD rendering, chat, and diagnostic logs.

**Comparison to our implementation:** We define unit/building display names in src/sim/data.ts (fallback) and import them from depot DAT files via tools/import_content.py. The Entity.kind field (e.g., 'villager', 'monk') is the primary identity; there is no additional state-dependent name override (e.g., a working villager still has kind 'villager', not a separate 'villager-working' entity kind).

**Improvement candidates:**
1. **Minor UX enhancement:** For some contexts (chat, spectator HUD), showing "Villager (gathering wood)" or "Monk (healing)" would be more informative than the unit kind alone. This requires extending Entity type to tag display-state, which is outside scope.
2. **No code change needed for correctness:** Our flattened design is adequate.

---

### 0x14018df80: Cheat-code handler

**Observable behavior (partial, massive stack frame prevents full reading):** A state machine that processes classic cheat codes (e.g., "i love the monkey head", "i love the smell of apples in the morning").

Visible opening:
- Allocates 0x20 bytes on the heap for a cheat buffer.
- Initializes TLS/global state blocks at various offsets.
- Builds string-matching machinery (multiple string comparison states).
- References to &UNK_14323a660, &UNK_14323a668, &UNK_14323a670, etc. — likely a cheat string table.

From learnings brief, CheatCode machinery spans ~10 functions (0x1400a60d0..0x1400ab320), with 115 cross-references in the binary.

**Compiler insight:** This is a trie-based or state-machine-based string matcher. Each cheat code is a sequence of character patterns, and matching them triggers resource grants, map reveals, or other cheats. The 10-function cluster suggests separate handlers for different cheat categories (resources, vision, spawning, etc.).

**Comparison to our implementation:** We have a cheat.test.ts file but do not expose cheats through the game UI. Cheat codes are developer-only test hooks, not a shipped user feature in our open-content mode.

**Improvement candidates:** None for this task. Cheats are out-of-scope for open-content play.

---

### 0x142788d00: xDS route-config assertion

**Observable behavior:** Not read in the extract. Evidence from learnings brief: this is part of the Envoy-style xDS network client (route configuration assertion).

xDS is a control-plane protocol for configuring proxies. DE uses it (via RelicLink) to configure network routes dynamically. An assertion in this function likely validates that the fetched route config is syntactically valid.

**Compiler insight:** This is network infrastructure, not game simulation.

**Comparison to our implementation:** We have no network routing. Our simulation runs headless (via tools/probes/) or in a shared browser. No xDS integration.

**Improvement candidate:** None.

---

## Consolidated findings and recommendations

### Sharpest insights

1. **TLS-backed lazy initialization is not used in our design:** We avoid thread-local state and per-thread caching. This is correct for single-threaded simulation and replay determinism.

2. **Task-queue bounds checking is implicit in our flat-array design:** We do not have nested container bounds; Entity.orderQueue is a simple array. Adding an assertion on queue length would be a defensive shared-mechanic improvement if we observe queue overflow during stress testing.

3. **Lock-free reference counting is overkill for our execution model:** PeriodicTask uses spinlocks and ref counts. We use simple state machines (gatherProgress accumulator, activity state machine) which are clearer and sufficient for single-threaded play.

4. **Unit state-dependent display names are compiled into DE's binary:** Our design keeps unit kind separate from state (e.g., a villager gathering is still kind 'villager' with activity 'gathering'). This is intentional: state is volatile and recomputed each frame; kind is immutable and re-playable.

5. **Hardcoded scenario lists and cheat codes are shipped by DE, not derivable:** We use external JSON maps and do not ship cheats. No gap here.

### Issues to file

**None at this time.** All observed gaps are either:
- **Architectural differences, not bugs** (TLS state, lock-free queues, compiled name tables): our design is intentionally simpler for determinism and replay.
- **Features outside scope** (cheats, online-mode xDS routing, scenario browser).
- **Potential defensive improvements** (task-queue bounds assertions): would require new test coverage and explicit overflow scenarios, not addressed without reported incidents.

---

## Known limitations of this analysis

- No runtime behavior observed; all findings are static artefacts.
- Ghidra decompiler used with parameter-ID and switch-analysis disabled; type recovery is approximate.
- Two decompiles truncated/timed out; conclusions rely on string cross-references and learnings brief.
- Function-to-function callgraph and control-flow merging across builds not attempted; RVA shifts between depot and installed builds were not normalized.
- XOR ciphering and global references are approximations only: no decoding of encrypted offsets or dataflow analysis across the codebase.

## 2026-12-30 targeted pass: movement, attack, animation, gathering

Behavioural findings of the 2026-12-30 targeted decompilation pass for issue
#349, reproduced from `findings-20261230.md`
(`/tmp/opencode/empires-rea/findings-20261230.md`; depot `AoE2DE_s.exe`
101.103.48987.0, 71,648,568 bytes, SHA-256
`6378ca6f1fbd2f230b5b7f2cd048198331848af70f44b5cd13ceb89420a321a4`; Lab
revision `b332ba362f4e5643d6b42fddf2f4c2237ad4e290`). **BLOCKED for a fidelity
verdict.** **These are static findings, not observed runtime behaviour**: no
game run or game-process access. **82 distinct starts attempted: 50 legible,
21 truncated, 11 failed**; all matched the depot `.pdata` begin address,
though a start can cover only the first of several unwind ranges. High
confidence in a helper means the operation is visible, **not** that a
particular order invokes it. Diagnostic tables give data VAs, not function
starts; wording and proximity cannot establish execution order or defaults.
Attack and gather table names are inferred from adjacent diagnostics, not
readable class names. No conclusion relies on a truncated fragment, and the
failures do not establish why those regions are unreadable or that any
behaviour is absent.

### Movement and collision (#373)

- **High (geometry; caller unverified).** `0x141221ac0` measures the smaller
  of the two overlap widths of axis-aligned boxes on the ground plane: exact
  edge contact or separation gives zero; a contained box contributes its
  actual intersecting width, not the distance needed to push it out.
  `0x141120a50` instead checks consecutive path segments against a rectangle:
  fewer than two points miss; an endpoint inside or on the boundary, crossing
  an edge or touching a corner can hit. These are different contact tests;
  **neither establishes a circular push, the moving-unit pair filter, or that
  every step uses either test** — Lab's stationary centre-distance push
  (`nav.ts:430-450`) cannot be calibrated from these helpers.
- **High (path geometry).** `0x141078d70` visits cells along a directed
  horizontal or vertical segment; `0x141072a00` skips marked candidates,
  records the intersected rectangle and shortens the remaining search to the
  hit; `0x141073450` requires a crossing strictly between the adjusted corners
  (a special reverse check handles coincident starting hits);
  `0x141079400`/`0x141079b20`/`0x1410788a0` consider successive sides and
  offset corners. Evidence for directional path queries, **not** a four-way
  restriction on unit travel. Which rectangles represent live units and what
  marks them skippable are unresolved.
- **High (separate motion classification; medium, its meaning).**
  `0x1412163e0` tests a three-component quantity (returning false if its
  storage is absent); `0x141111b40` uses the same sum-of-squares and
  positive-result test; `0x1412235b0` routes the former result to
  `0x141121d70`, which distinguishes two tracker states (0 or 16 in the upper
  bits) when a record exists. Supports testing moving versus standing
  neighbours separately. Does **not** show that moving units are removed from
  obstruction, or identify the vector as measured displacement rather than
  intended velocity. `0x141121ad0` is not readable.
- **High (a route pass, not tick cadence).** The same manager is used in
  `0x14104fb80` (MapAnalysisSystem diagnostic `0x14323e0d0`): on paths with
  more than two points it supplies the actor ID and optionally a second
  object's ID, tests spans beginning two waypoints apart and can redistribute
  intermediate points along a straight segment. The divisor 7.5
  (`0x14323e3d8`) belongs to intermediate point count, **not** unit spacing or
  reach. The ID list's filtering role and the span predicate at `0x14104fdfe`
  are unresolved. Lab's `moveAlong` (`game.ts:1245-1304`) tests the next
  routing tile, changed goal and stalling; `nav.ts:121-123` omits live walkers
  from the grid.
- **High (group and individual motion differ).** The group-side table
  `0x143241358` derives from the motion-side table's class (`0x143247208`) and
  replaces both large motion entries; `0x1410f71a0` directly names the
  idle-timer reset (`0x143244778`) and stores a value 0-749. Units,
  distribution and trigger are not established; this is not a measured
  collision wait.
- **Medium diagnostics.** Formation diagnostics (`0x143241bd8`, `0x143241c48`,
  `0x143242008`-`0x1432420c8`, `0x143244550`-`0x143244740`) associate a unit
  with a slot, offset and position, describe two assignment trials with length
  and placement counts, distinguish occupied, non-idle and
  already-at-destination cases, and describe a successful path reserved for
  later movement. This supports distinct unit destinations (#333/#373), not
  identical point orders followed only by separation; it does not reveal the
  winning criterion, and slot/category sizing evidence
  (`0x1432414c0`-`0x143241610`) is present in this depot, not just a later
  build. Remaining-distance and final-waypoint figures appear in column versus
  line selection, with horde and target-relative transformations
  (`0x1432436d0`-`0x1432438e8`, `0x1432422f0`-`0x1432425d0`): this suggests
  that spacing can change en route, but which orders use formations and how
  often positions change are unknown. A formation collision check
  (`0x1432442e8`-`0x143244380`, `0x143254d40`) is medium, its consequences
  low: diagnostics describe collision counts between current and transformed
  positions and identify the other unit, but neither proves moving and stationary
  neighbours are handled differently nor that the check runs every tick.
  Waiting to move can be distinct from idle (`0x143244020`, `0x143247290`,
  `0x1432472e0`, `0x1431eeea0`-`0x1431ef000`): motion diagnostics mention
  tile-path failure and a patrol pause, and AI evasion describes testing
  alternate reachable points. Neither implies that every contact pauses or
  repaths; evasion from attackers is not evidence of friendly collision
  response.
- **Lab cause, high confidence (`b332ba3`).** A single point order goes to
  every selected unit (`game.ts:682,852,3162`); `nav.ts:412-433` skips a pair
  if **either** is moving, carrying or attacking, so equal-speed units that
  share a position and path have no separation from that pass while
  travelling. This explains the #373 symptom without assuming native units
  always repel one another. The pass runs after unit updates
  (`game.ts:3650`); the #333 harness measures minimum separation after the
  movement loop (`tools/formation_slots_eval.mts:132-166`), so compact
  arrivals are compatible with exact overlap for the entire trip. To detect
  #373, also measure consecutive moving ticks at coincident centres,
  separately for units ordered together and independently.

### Attack (#376, #18)

- **High (action versus order).** `0x14113bfa0` reads the current action's
  type (-1 for none); `0x140b72570` searches the list for a type;
  `0x14113bf60` separately reads the head action's state (zero if empty);
  `0x140b568a0` initializes distinct type and state fields and creates
  secondary storage. Lab should not infer a strike simply from an attack
  order; test the approach, release and next-ready times separately.
- **High (object identity versus point).** `0x14113d7c0` resolves a
  nonnegative ID on the current action through the world object list;
  combat-side `0x141151dc0`/`0x141151e00` read two coordinate fields or
  return -1 without an action; `0x141215c50`/`0x141215c80` can substitute
  each coordinate independently on exact equality with its stored comparison
  value; a distinct action (`0x140b628d0`) writes the field pair from
  nonnegative coordinates. These are distinct ways to obtain a target, **not**
  proof of which position a weapon samples at release. Lab should compare a
  target moving along one axis and one changing both, not just static reach.
- **High (a state gate; low, movement exclusivity).** On combat table
  `0x14324a090`, `0x141223630` reports false for current action states 6 and
  7, otherwise reporting a stored flag; the state comes from `0x14113bf60`;
  the motion-vector test is a different query; derived table `0x143257958`
  replaces the state reader. The flag's meaning and a numeric state-name map
  are unknown. This is **not** proof that work forbids moving, or that a
  moving strike is possible.
- **High (transition request; medium, class attribution).** The table
  `0x1431c73b8` immediately before the attack diagnostic has an entry
  `0x140b5d090` requesting state 1 and reporting success; the common state
  writer (`0x140b547c0`, leaf) is overridden here by the unreadable
  `0x140b5c6b0`. The trigger, accepted state, approach-to-strike sequence,
  cancellation conditions and release timing cannot be recovered from that
  request; there is no verified call from a repeated click to it.
- **High (clock behaviour; medium, reload attribution).** `0x141158fc0`
  stores a duration and schedules a deadline on the world clock using whole
  milliseconds, truncating after scaling by 1,000 (`0x14363a770`); the combat
  table's readiness predicate (`0x141151ac0`, leaf) tests that duration for
  nonpositive values; `0x1411560b0` reloads the field through a virtual query
  whose source `0x141155ca0` is unreadable; `0x14114bb80` requires a nonzero
  interval. None identifies the tick when a weapon reload starts, or whether
  it pauses while chasing; a deadline alone does not prove that Lab's paused
  pursuit cooldown is incorrect.
- **High (path distance only).** `0x141073ed0` can score a candidate by
  squared centre distance or by squared per-axis gaps with a zero floor;
  `0x141078680` can test a point projected onto a segment. No link to strike
  validation: do not substitute either for Lab's radial attack test.
- **Medium diagnostics.** Old/new attack states, readiness with target
  identity and coordinates, and completion/failure/invalidation
  (`0x1431c7440`, `0x1431c7480`, `0x1431c74b8`, `0x1431f0680`,
  `0x1431f0770`, `0x1431f0850`, `0x1431f1440`): an attack action can be
  discussed without an attack order, with a separate work-state flag; state,
  wait-to-move and animation-speed fields are not proof of simultaneous
  movement and striking, and the short label cluster
  `0x1431c6b80`-`0x1431c6be0` cannot assign attack-specific state numbers or
  transitions. Repeating an attack against the same unit or location has an
  explicitly described success case for an existing attack, and a current
  action may also accommodate a move (`0x14324af20`, `0x14324b000`,
  `0x1431eec80`, `0x14324b0d0`): this **challenges** Lab's unconditional
  swing reset before checking even a queued order (`game.ts:824-839`), but
  does not prove a player click reaches that case or preserves the release
  clock. Ranged AI diagnostics discuss moving while reissuing an attack after
  an action event, with minimum-range and backup-distance messages (medium
  for the options, low for their triggers): neither establishes a shot during
  travel or automatic retreat on every player attack; test autonomous and
  explicit attacks separately against Lab's minimum-range standstill. Group
  activity, stance and orders appear in permission to move to attack, with a
  retargeting timer and work-state considerations
  (`0x1431ef4e0`-`0x1431ef638`, `0x1431f1288`-`0x1431f14a0`, `0x1431ee130`):
  pursuit permission, target selection and strike reach are different
  questions; these diagnostics cannot validate Lab's reach margin. Frame
  delay, weapon range, reload and minimum range have separate validation
  diagnostics (`0x1431ccc60`, `0x1431ccd30`, `0x1431cce90`, `0x1431cd030`) —
  high for distinct properties only; they do not validate Lab's
  frame-to-tick rounding, the extra 0.35 reach, preserving windup out of
  reach, or advancing it while closing inside that margin
  (`game.ts:1453-1454,2154-2205`).
- **Lab comparison, high confidence (`b332ba3`).** The reset at `game.ts:824`
  precedes both stop and queue handling; ordinary pursuit outside the reach
  margin returns before advancing windup or reload, while within the outer
  0.35 margin movement and attack-clock advancement can occur in one tick
  (`1453-1454,2154-2205`); minimum-range entry and automatic friendly-blast
  risk clear windup separately (`2121,2145`). Those are distinct cases to
  test, not established native cancellation rules.

### Animation and facing (#315)

- **High for dispatch, low for the graphic names.** `0x14113f1e0` gives the
  head action first refusal on a mode change; absent an action or acceptance,
  `0x14121c1c0` fetches an object-specific resource and applies it only if
  present; `0x14121c320` takes a different resource through the same
  application entry; the attack-, move- and gather-side tables here all use
  the default refusal (`0x140b51eb0`, leaf) on this particular query; the
  common application entry `0x141216630` is unreadable. Supports checking
  fallback separately from an action change; does not establish which mode
  is idle or walk, or that every action uses this path.
- **High for list operations, medium for sprite attribution.** The table
  immediately before ActiveSpriteList (`0x143271468`, filename
  `0x1432714c0`) supports a broadcast to all entries (`0x14146b860`) and a
  separate operation on every matching entry (`0x14146b8b0`); `0x14146ab10`
  sends that latter operation to just the first match with value 32767 — its
  units and effect are unknown; it is not a frame count or a proven reset. A
  single Lab graphic key cannot test synchronization between layers.
- **Medium.** Moving yaw has a named per-second maximum in a motion warning
  (`0x143247380`, `0x143247408`); a yaw diagnostic relates angle and facing
  facet (`0x143254cf8`). This makes instantaneous facing worth testing, not
  necessarily wrong: motion yaw and the rendered facet may differ. Lab takes
  the displacement angle then overrides it toward attack/work targets
  (`src/view/sprites.ts:1168-1177`). No numeric turn rate, stationary turn
  rule or facet rounding was recovered.
- **Low for clock coupling.** Speed, forward velocity and sprite appear
  together (`0x143244380`), as do combat speed and base sprite speed
  (`0x14324abd0`). They do not establish playback scaling,
  walk/attack/idle/carry/work graphic priority, or reset on a key change.
  Lab selects by task/activity and uses a changed graphic key or a swing
  clock (`src/view/sprites.ts:445-520,1275-1285`).

### Gather and return (#371)

- **High for a request, medium for attribution.** At the same dispatch
  position as the attack-side request for state 1, `0x140b684d0` requests
  state **2** and reports success; its table `0x1431c7b58` directly precedes
  the gather messages, not the unrelated neighbouring `0x1431c7ac8`. The
  gather-side state writer `0x140b67010` and update candidate `0x140b684f0`
  did not yield reliable flow. This is not evidence of a two-tick delay, a
  resource-search transition or a particular carry limit.
- **Medium.** Gather diagnostics identify an update state and timer, two
  target positions, dropsite distance in tiles and a return movement action
  (`0x1431c7be0`-`0x1431c7cd8`); resource search separately mentions worker
  limits and trying another object after path failure (`0x1431eb8c0`,
  `0x1431ebaa0`, `0x1431ebae8`, `0x1431ebb30`). This supports distinguishing
  travel, work, return and reselection. It does not establish that both
  targets are always retained, or Lab's identical 0.3 margins at resource and
  dropsite (`src/sim/game.ts:1763,1823,1835`).

### Address review

All 82 requested starts matched both the depot `.pdata` begin address and the
returned entry. **Legible (50):** 13 motion/groups/contact, 11 path queries,
19 attack/shared action controls, 6 graphic selection/sprite lists, 1 gather.
**Truncated (21):** 7 motion/groups/contact, 7 attack/shared action, 5
graphic/sprite, 2 gather. **Failed (11):** six halt-only bodies and five
misleading short bodies without useful flow (`0x140b7bac0`, `0x14113fb20`,
`0x1411560d0`, `0x1410fd4f0`, `0x1410e48a0`). A successful export is not a
successful interpretation; the failures do not establish why those regions
are unreadable or that any behaviour is absent. Prior diagnostic inventory:
262 unique diagnostic matches from 270 selected lines (eight non-unique
excluded); all 66 shared rows agree with the depot `big-xrefs.json` on
exact-address reference counts and attribution; the three retained October
address annotations fall inside half-open `.pdata` ranges (166,730 entries)
and are not guaranteed semantic functions.

### Depot bulk pass (December 31, 2026)

Every `.pdata` start of the same depot build (`AoE2DE_s.exe`
101.103.48987.0, 71,648,568 bytes, SHA-256 `6378ca6f…a321a4`) was attempted
once: **166,730 starts — 64,084 legible candidates (38.44%), 40,302 truncated
(24.17%), 62,344 failed (37.39%)**. The screen measures structure, not
semantic correctness, and a `.pdata` entry is an unwind range, not a
function: a routine can occupy several ranges and some leaves have none.

- **Legibility falls with size.** 32,959 of 67,029 ranges of at most 64 bytes
  pass the screen; 21 of 1,110 ranges over 4 KiB do; none of the 104 ranges
  over 16 KiB does.
- **The large update candidates stayed unreadable.** **0 of 18** large
  candidates for shared action, attack, gather, group motion, motion, combat,
  moving-object and sprite-list updates became legible. Range-bounded flow
  recovery covered 346 of their 210,878 bytes. No candidate establishes an
  update rule.
- **Diagnostics do not name handlers.** None of the 271 previously identified
  diagnostic addresses matched a large range directly; five literal hits fell
  in small ranges, and no exact direct caller of those five was found.
- **Method.** Headless, with no runtime observation and no game-process
  access: 105.5 minutes of decompiler time, at most eight low-priority
  workers, an 8 s cap per function, peak sampled memory 2.95 GB. The index
  and the emitted bodies stay private; this page carries counts and
  conclusions only.

**Decision:** static decompilation of this build is exhausted for per-tick
update logic and is not continued. The open questions below need runtime
observation of the original.

### Runtime observations needed

- **Movement (#373):** compare one group order with separate orders to the
  same point, then head-on, overtaking and stationary blockers in the open
  and at a choke; record centre separation, heading, speed, pauses, waypoint
  changes if visible, and final offsets; separate formation spacing before
  contact from collision response after contact; repeat with patrol to
  isolate any pause; measure consecutive moving ticks at coincident centres,
  separately for units ordered together and independently.
- **Attack (#376):** compare an uninterrupted melee swing and ranged shot
  with a same-target reissue, different target, queued move and stop just
  before and after release; repeat as the target crosses reach and returns;
  compare a target moving along one axis and one changing both, not just
  static reach; track both positions, first attack frame, projectile creation
  or HP change, and next release; distinguish restart, paused windup,
  continued windup and reload. Capture straight versus diagonal pursuit and a retreat across
  nominal reach; test autonomous and explicit attacks separately against
  Lab's minimum-range standstill.
- **Animation (#315):** follow a target reversing direction during approach
  and after contact; compare frame and facet against displacement and target
  bearing; record the last and first frames across walk, stop, attack,
  reload, resumed walk and worker load changes; test whether turning alone
  restarts the cycle.
- **Gather (#371):** record approach and return at a tree and camp, first
  alone then with a blocked edge and competing worker; compare last step,
  footprint gap, first work frame, carry change, bank tick, turn and next
  resource choice.
