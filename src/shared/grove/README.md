# Grove, shared live seat (#374)

`groveLiveFactory({ client, model, authorize: true, lifetimeRequestCap })`
returns options for `LiveController` / `sharedMatchPlugin`. This is a host
dependency, not a new endpoint, launcher, or browser selection. No browser
entry imports this directory; `SharedMatch` imports only the controller
**type**. Keep the injected OpenCode client and grant on the host. The owner
must approve the subscription route; catalogue membership cannot prove billing.
Only the existing P2 slot and the Britons profile are supported.

## Source

`SOURCE.sha256` records the input hashes relative to the read-only Grove
export (`issue-350-visual-check`, `887dd1d87682bc38882b4e759941450b9786e8ca`,
paths originally under `.local/`). Verify from that export with
`sha256sum -c /path/to/src/shared/grove/SOURCE.sha256`. They are **not**
hashes of the port.

- `learn/base`, `learn/tactics`, `second-plot/{eco,sites,scout,repair}` and
  `recovery-final/recover` supply the corresponding routine stages. Imports
  now use repository modules and `opposition.ts` owns duel assumptions
  (including how to present an observation to the existing baseline routine).
  `exampleAiCommands` is the qualified policy's proposal source on every
  call, never a substitute strategy after model failure. `eco`'s lumberjack
  relocation has since gained the #420 guards: a retask must leave the
  engine's tree-to-tree continuation range, pay for its walk and hold a
  load, and a tree the engine bounced a worker off is never re-proposed
  (`eco-wood-420.test.ts`); the original stage had none of these.
- `plan.ts` keeps the eight-field parser from `learn/agent` and the tested
  opening in `grove-pair/match`. `executor.ts` combines `second-plot/agent`
  and `second-plot/executor`. The seat checks time, identity and profile
  before spending a request; a fresh lifecycle can start at a nonzero tick.
  The earlier, unused `learn/eco` and coach executor are not shipped.
- `prompt.ts` folds the `learn/base`, `learn/coach`, `points/selection` and
  `grove-pair/selection` prompt layers into the selected balanced/focus form.
  Live prompts do not claim a Black Forest mirror against the same executor.
  No qualification file reads, git checks, CLI, model discovery or scoring
  harness run in the host.
- `seat.ts` replaces the blocking `grove-pair/seat` wait. Run the routine
  every three game seconds (subject to host cadence), using the trial opening
  until a review is ready. Only a later call adopts the parsed order. Schedule
  from review **start** (+120 seconds, or +30 after a threat/loss), retaining
  new signals and refusals while busy. Keep the first 64 commands in order.
  The client bounds the review (default 24 seconds). Live intake accepts one
  flat order with optional formatting, without changing the frozen parser.
  Invalid orders leave the current plan in force; the controller stops after
  three consecutive rejections. Exhaustion stops reviews, not the current
  routine. Generation errors and timeouts are terminal. Invalidation clears staged plans, aborts and
  awaits the raw wire. The explicit synchronous background-review contract
  defers the controller's drain to retirement; normal strategies still drain
  after each decision. The controller never awaits either path in a tick.

## Frozen regression

`frozen.json` is the command trace from the original lock-step seat, **not**
the port. A scratch copy outside the repository used this checkout's `src`
for repository imports. The export omits qualification data and the prior
gate. Only in that scratch copy, remove the gate/read imports and qualification
checks in `grove-pair/selection`, and substitute `chosen = 'balanced-focus'`
for the league lookup in `points/selection` (the exact winner asserted by
Grove). Leave the seat, prompts, pending helper and executors unchanged.
This is a behavior check, not requalification.

Use `runMatch` with the fixture config, idle P1 and the frozen P2 seat.
Supply `replies` in order at reviews; save the review times, SHA-256 of
each seat prompt, and `record.commands`. `inputs.json.br` is the Brotli-compressed
JSON array of all 60 original strategy inputs. Replaying those inputs avoids
both a 3,600-tick simulation and coupling the policy test to future map or
simulation changes. Both fixture runs use open rules, labeling only the
strategy observation `britons` to exercise the original profile guard
without distributing owned data. This does not supply imported research
gates or measure age progression. `groveLockstep` waits for a reply before
executing that observation and is for headless comparison only.
