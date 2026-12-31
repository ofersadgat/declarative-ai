# Hierarchical Workflow Specification

> **Provenance and scope.** This file is the canonical specification of the
> hierarchical-workflow formalism implemented by `@declarative-ai/hw`, migrated from
> `JaiRA/SPEC.md` (which remains the product spec for the JaiRA app).
> Normative for this library: §2.3–§2.4 (states, state IDs), §3 (state machine
> semantics), §4 (inputs/outputs/artifacts/conversations), §5 (state
> file format), §6 (expressions and static validation), §7.3 and §9 (worked examples,
> used as golden tests), §7.5 (function definitions — the callee side of §6, including the
> TypeScript signature extractor, the wire/marshalling boundary, and the hash-and-freeze
> integrity model), §8 (function states / interactive UI, realized here as
> interactive functions in `registry.functions`), §10.1–§10.4 (statuses, run records, durability, async
> children), §12 (versioning → snapshot hashing). Sections about tasks,
> boards, Git isolation, safety policy, and MVP scope describe the JaiRA
> product and are context for the library, not requirements on it.
>
> **How the library realizes this formalism** — the executor, the injected prompt `Executor` a
> `PromptOp` is dispatched to (`@declarative-ai/promptop`; config resolution per operation),
> session coordination by logical id, snapshot hashing/memoization, the typed
> `CapabilityRegistry`, and the `Persistence` port — is documented in
> [DESIGN.md](DESIGN.md) §7 (with the settled declarative model in §1). The typed operation
> vocabulary a state compiles to (`Operation`, `Parameter`, `Ref`, the ref families) lives in
> `@declarative-ai/ops`; its design is [DESIGN.md](DESIGN.md) §3.1 and its type surface is
> [API.md](API.md), which is also the precise `@declarative-ai/hw` API reference.

## 1. Purpose

JaiRA is a local-first, single-user project management and agent orchestration app.
It combines a Jira-style Kanban interface with hierarchical, declarative state
machines that can run local AI coding agents, collect human input, produce
artifacts, and move tasks through project-defined workflows.

The central design goal is to make AI-assisted work observable, resumable,
auditable, and configurable without letting agents directly own workflow control.

## 2. Core Concepts

### 2.1 Project

A project is the root unit of configuration and execution. It contains:

- Workflow state files.
- Tasks.
- Artifact references.
- Conversation artifacts.
- Execution history.
- Runtime configuration for local agents.
- Safety policy.

For the MVP, a JaiRA project maps to one local project directory. Workflow
state files live in a reserved, engine-owned directory (`.jaira/workflows/`)
inside the project. Agents have no read or write access to `.jaira/`.

### 2.2 Task

A task is a unit of work shown on a board. A task has exactly one active state at
a time within its current workflow level.

A task may:

- Move through workflow states.
- Spawn subtasks.
- Enter child workflows.
- Produce artifacts.
- Accumulate conversation history.
- Wait for user input.
- Wait for external events.

Subtasks are separate tasks. Substates are child states inside a workflow tree.
These are distinct concepts.

### 2.3 Workflow State

A workflow state is defined by one state file. State files form a tree.

Each state may define:

- Inputs (including configuration knobs — inputs with a `default`).
- Outputs.
- Variables (§4.8).
- A title — the instance's display name, computed from its inputs once, at entry (§5.3).
- Child states.
- Default child order.
- Agent execution behavior.
- UI behavior.
- Transition rules.
- Iteration limits.
- Safety requirements.

A state only knows about its own declared children. It does not know siblings,
parents, or arbitrary external states. The one exception is lexical: a state reads and
assigns the variables declared by the states that enclose it in the same workflow (§4.8),
as a nested block reads its enclosing function's variables.

### 2.4 State ID

A state ID is the state file path relative to the workflow root, without the file
suffix.

Examples:

```text
feature
feature/plan
feature/plan/critique
feature/plan/critique/address_weaknesses
```

### 2.5 Board

A board is a visual projection of the active states of tasks.

At any level, columns correspond to visible child states. Double-clicking a task
that is inside a state with a child workflow opens the sub-board for that state.

Example:

```text
feature
  plan
    goals
    context
    critique
  design
  implement
  review
```

At the feature board level, the task appears in `plan`, `design`, `implement`,
or `review`.

When the task is in `plan`, double-clicking opens the planning sub-board with
columns such as `goals`, `context`, and `critique`.

## 3. Hierarchical State Machine Semantics

### 3.1 Tree Structure

The workflow definition is a tree. Runtime movement is controlled by transitions
within each node's local scope.

A state can transition to:

- One of its own child states.
- A typed termination outcome.

A state cannot transition directly to a sibling, parent, or ancestor. If a child
needs to influence its parent, it terminates with structured outputs. The parent
then decides what to do.

### 3.2 Operations

A state does its work by running **its operation** and its child states. A state
declares at most one `operation` — one call, or a LIST of calls run in order (§7.1d). Each call is
of one of two kinds:

- `prompt`: one structured model call, driven by the state's prompt. The prompt comes from an
  inline `template` or a named `skill` (a reusable prompt template from `registry.skills`).
  Dispatched to the injected prompt `Executor`.
- `function`: a registered function invoked by name (`registry.functions`) that returns structured
  data. This one kind covers host code, an interactive UI component that collects input from the
  user, a sub-workflow, a composite unit, and a **delegated agent adapter** (`claude-code`, …)
  alike. Nothing about the operation distinguishes them — the resolved registry entry's
  capabilities do (§7.1).

Child states are entered by sequence order or by explicit transition. `children` may be omitted
entirely, in which case they are INFERRED from the state's own namespace: every state one path
segment below it, keyed by basename, in alphabetical order. `"children": {}` declares none.

A state may declare an operation, children, or both. Operations run one at a time
in a fixed priority order: the state's `operation` — every call of a list, in list order — then
child states in `sequence` order. The cursor HOLDS on the child it entered until that child resolves, so one child
runs at a time; `async: true` on a child is the sole exception and the sole meaning of the flag.
Concurrency is something an author asks for, never what a plain sequence falls into.

How an operation runs — the session it belongs to, the tools it may call, the conversation
preamble it receives, its permission baseline — is declared in the operation itself (§7.1). The
sibling `environment` block carries DEFAULTS for the operation instead, inherited by this state and
every descendant.

### 3.3 Evaluation Loop

1. Entering a state creates a new state instance. Declared inputs are resolved
   and validated; validation failure blocks the state. Every other bound field of
   the document — `title`, a computed `config.model`, … — is then evaluated once,
   in dependency order (§5.3); the operation waits for the fields it reads.
2. The engine runs the highest-priority operation that has not yet run in this
   instance.
3. When an operation completes, its outputs are validated and transitions are
   evaluated. A state's operation LIST completes when its last call does: the calls run back to
   back, and no transition is considered between them (§7.1d). A child that finished since the last evaluation contributes its
   OWN `transitions` first — in the order the state runs its children — and the
   state's list is considered after them. Within each list, declared order; the
   first transition whose `when` expression is true is taken.
4. A taken transition either enters a child state or terminates the state.
5. If no transition matches, the engine runs the next operation in priority
   order.
6. If no operations remain and no transition matches: if any children are
   still running, the state waits, and each child completion triggers another
   round of transition evaluation. Only when all children have finished and no
   transition applies does the state terminate with `terminate.success`.

If an operation fails unrecoverably, or a child terminates with `error` or
`timeout` and no transition handles it, the state terminates with
`terminate.error` instead of continuing. Only a *taken* transition handles it, and
only a rule whose guard **names the failed child's outcome** —
`.children.<key>.outcome` — can be taken while that failure stands. Every other
rule is not consulted in that round, whatever its condition would have said: a
guard that happens to hold over a dead child (`isEmpty(.children.draft.output.questions)`
is true of a child that wrote nothing) is not a decision about the failure, and an
unconditional rule names nothing. A rule whose guard is still waiting on a
deferred call has answered nothing either, so the failure ends the state and the
wait is withdrawn with it rather than holding the failed child open for a person
to move past. When several children have failed since the last round, the taken
rule must name each of them.

Transition order matters: child-completion conditions should be declared before
child-entry conditions, so that the evaluation that runs after a child
completes does not immediately re-enter it.

A transition written on a child mount (`children.<key>.transitions`) says the
same thing structurally, and is the better place for a rule that is about one
child: it is eligible ONLY in the round that child's completion triggered, so a
child that finished earlier no longer diverts anything and an unconditional `to`
means "after this child, go here" rather than "from now on, always go here".

A rule on the state's own list can answer the state's OWN operation the same way: `"after":
"operation"` makes it eligible only in the round that operation's completion triggered. That matters
for a state with both an operation and children — a rule that enters a child after the operation,
guarded on the operation's output, stays true; on the plain list, every later round that found nothing
else to do would enter that child again. Only the state's own list may say it, only a state with an
operation, and never a standing rule. A compiled script's composites write the rules after their own
code this way (SCRIPTS.md §6). A run that stopped between the operation and its first round still owes
that round when it is loaded: the operation completed, no transition taken, no child entered.

The guarantee is **once per completion**: every child that finishes has its list
evaluated exactly once, in the first evaluation round that STARTS after it
finished. A round fixes the set of children it answers for before it runs any
guard's call, so a child that finishes while a round is already in flight is
answered by the next one rather than being swept into a round whose guards were
prepared before it existed. Two async children may therefore share a round or take
one each — nothing an author writes should depend on which — and a looped child is
evaluated once per pass, because the eligibility is granted per completion and not
per child. Its
guards resolve in the enclosing state's scope like any other — this child is
`.children.<key>` from there, spelled out. Taking one HANDLES that child's
`error`/`timeout` termination, which is what makes per-child recovery expressible
without a state-level guard for each child:

```json
{
  "children": {
    "implement": {
      "state": "feature/implement",
      "transitions": [
        { "to": "repair", "when": ".children.implement.outcome === 'error'" }
      ]
    },
    "repair": {
      "state": "feature/repair",
      "inputs": { "failed_change": ".inputs.change" }
    },
    "review": { "state": "feature/review" }
  },
  "sequence": ["implement", "review"]
}
```

`implement` fails, its own rule routes to `repair`, and because a taken transition
handles the failure the state does not terminate with `error`. `repair` is not a
sequence member, so entering it does not move the cursor: when it finishes, the
spine resumes at `review`. When `implement` succeeds the guard is false, nothing
else matches, and the cursor reaches `review` the same way.

**Write a transition on the mount by default.** The state's own `transitions` are
for the rules that hold *whichever* child just finished, or none did — a decision
made from the state's own operation output, an entry into a child, an iteration
limit. A rule that is about one child belongs on that child, and the difference is
not stylistic: written at state level it has to name the child in its guard, stay
correctly ordered against every other rule in the list, and be re-evaluated after
every unrelated child completion. Written on the mount, the round it is eligible
in is already the one it is about.

Taking a transition to a child that appears in the `sequence` resets the
sequence cursor to that child and clears the recorded results of that child and
every later child in the sequence; default ordering then resumes from there.
For example, with sequence `[a, b, c, d]`, a transition from `d` back to `b`
clears `b`, `c`, and `d`; only `a` retains its results. Children outside the
sequence keep their results.

Starting an async child does not trigger transition evaluation; evaluation runs
when the child completes. A transition whose `when` expression references
outputs of a child that has started but not yet finished is skipped for that
evaluation round and becomes eligible again when the child resolves
(Section 10.4).

#### A guard that WAITS stops the list

Skipping is right for a guard that reads a child still running: the guard is a
question about data, the next transition is a different question, and the round
can answer that one meanwhile.

A guard may instead CALL an operation that waits on something outside the run —
a person, an event, a deadline. A registered function declares this with the
`deferred` capability, and it changes who waits: the engine STARTS such a call
and reads its answer in a later round, rather than awaiting it inside the round
that needed it. A call that may never finish must not hold a round open, because
a round holding open is a state that can neither report what it is waiting for
nor be woken by anything else that happens to it.

While that answer is outstanding the guard is `PENDING`, and this `PENDING`
**stops the evaluation and does not skip**:

- no later transition in the same list is considered, and neither is the state's
  own list if the waiting rule was on a child mount;
- the round consumes no eligibility — the children it was answering for are still
  owed an answer, and they get it from the round that runs when the call settles;
- the state does not terminate. A state with nothing left to run WAITS instead of
  succeeding, which is what makes it *paused on a decision* rather than one that
  quietly finished while somebody was still looking at it;
- the sequence does not advance. Nothing new starts in a state that is waiting to
  be told where to go.

The reason is that such a guard is not a question about data. It is a DECISION
that has been asked for and not yet made, and every transition after it is a rule
about what to do given that decision. Letting a later rule fire while the answer
is outstanding would take a branch the author wrote to be considered only if the
wait came back false.

**A wait is only STARTED for a rule the round can reach.** Guards are prepared in
the same order they are evaluated, and the preparation stops where the evaluation
will: at the first rule that fires (unconditional, or a guard already true) and at
the first rule that waits. A rule behind either of those is a rule about a decision
this round will not reach, so its call is not made — which for an ordinary call
saves the work, and for a deferred one is the difference between one outstanding
question and several. Two offers on a screen for one decision, only one of which
does anything, is not a cosmetic problem: it is a person told they may do something
the engine would ignore.

**A taken transition CANCELS the waits it did not answer.** A rule earlier in the
list can become true in a later round while a rule behind it is still waiting — the
list is walked from the top each time. When that earlier rule fires, every deferred
call the instance still has outstanding is cancelled, because the decision they were
asking about has been made by something else. The same happens when the instance
ends for any reason: a terminated, timed-out or superseded state leaves no
registration standing.

**A taken transition CONSUMES the answer.** The result of a deferred call is
forgotten when the instance takes a transition, and a call still in flight when
one is taken is cancelled. An event is not a memo: a guard that kept reading the
same `true` would re-take the same transition on every following round, and an
offer nobody withdrew would stand for a state that had already moved on. The next
round asks again, which registers a fresh wait — so a rule that says "let them do
it again" means that, rather than firing on the memory of the last time.

A wait is recorded in the run journal as a `call.waiting`/`call.settled` pair, so
a run parked on a person does not read as one that hung.

**Standing rules.** A transition marked `"standing": true` is an OFFER that stands
beside the state's ordinary progress, where an ordinary waiting rule is a decision
the state parks on. It is what a host generates for "a person may move this task
there":

```json
{ "when": "on_user_event('task_move', { to_state: 'ui' })", "to": "ui", "standing": true }
```

Its wait is started like any other, and it holds nothing:

- it is evaluated LAST — behind every ordinary rule of the round, the state's and
  the eligible children's alike, whatever position it was written in. An offer
  must never pre-empt a rule of the workflow it stands beside;
- while it waits, the rules behind it (other standing rules) still get their turn,
  the sequence advances, and a state with nothing left to run TERMINATES — the
  implicit "sequence ended → success" stays ahead of it, so a task nobody moves
  finishes instead of parking on a move nobody asked of it. Termination withdraws
  the offer like any other wait;
- when its guard comes true while a sync child holds the cursor, it is HELD: not
  taken, and not forgotten. The round that child's end triggers takes it — unless
  an ordinary rule fires in that round first, which cancels the wait exactly as
  any taken transition cancels the waits it did not answer.

A standing rule needs a `when` and must enter a child; validation refuses one with
no guard, or whose `to` is a `terminate.*` outcome.

**Listening waits.** A deferred function may also declare `listens`
(`HostCapabilities.listens`): its wait is a SUBSCRIPTION to the world — "the next push" — rather than
a question put to someone, and nobody answers it `false`. A guard waiting on one:

- stops nothing — the rules behind it are prepared, their waits registered, and evaluated; the first
  rule in list order whose guard comes true fires, while every other listening wait stays armed;
- is not withdrawn when a DIFFERENT rule fires. A taken rule consumes only the deferred answers its
  own guard read; a listening call it did not read keeps its registration, and an answer it already
  holds is taken by the next round rather than lost;
- still keeps the state waiting when nothing fires — the state neither terminates nor walks its
  sequence while it listens, exactly as with any other wait.

So a state whose rules are all `{ "when": "on_event('…')", "to": … }` listens for every one of them at
once, and hears whichever arrives first. A state that has never had a round — no operation, nothing
entered that finished — gets a real one before it may end, so a state that exists only to wait on
such rules registers them rather than succeeding at once.

**Waits stay armed while async children run.** A round is what registers a guard's wait, and a round
runs when a child finishes or a wait settles. So before a state blocks on its running async children —
the cursor free; a sync child holding it is the state being IN that child, and its rules wait for its
end — it ARMS its own rules: it walks the state's list as a round would, with nothing eligible, and
starts the deferred calls a round would start, stopping where a round would stop (an unconditional
rule, a guard already true, a question still waiting), while firing nothing and running no
computation. A question a taken rule withdrew is therefore asked again while the child it entered
still runs, and an event a rule listens for wakes the state rather than going unheard until some child
finishes. A wake that lands while a round is still evaluating is not waited for again: the next round
runs.

**A rule does not re-enter its running async chain.** Entering a child whose record is still running
aborts that record (§3.4). A STATE-LEVEL rule whose `to` is an `async` child therefore sits out —
its wait is not registered and it is not evaluated — while that child, or any child the child's own
transitions lead on to (the chain it starts), has a running record. It is armed again in the first
round after the chain ends. A second event that arrives meanwhile is the listener's to keep (a host
queues it), so the chains it starts run one after another, in order, and none is cut short. A child's
own list, and a sync target, keep the re-entry semantics above.

**Directed transitions.** Every transition above is taken because a rule fired. A
DIRECTED transition is one the HOST injects on somebody's behalf — a person who
dragged a card, or a conversation that holds the workflow as a tool and was told
"go there". The host hands the run `{ instanceId?, to, path?, inputs?, by, skip? }`
through a `DirectedTransitions` port (`EngineConfig.directed`):

- `to` is a declared child of the instance named (the run's root when none is).
  `inputs` are handed to the target over the mount's wiring, per name, exactly as
  a transition's own `inputs` are. Where a standing rule to the same child carries
  `inputs`, a directed move takes that wiring too, the asker's values winning.
- it is taken AHEAD of every rule, and it answers for whatever had finished or
  failed and not yet been answered: the person said where the run goes.
- without `skip` it is HELD while a sync child holds the cursor, and taken when
  that child ends. The latest move handed over wins. A state's own operation
  always runs first — every call of a list — since a move is between children.
- with `skip` the running sequence children (and the child holding the cursor)
  are INTERRUPTED. **The jump is decided before the interrupt lands**: an
  interrupted operation may well complete — an agent's turn cut short returns the
  partial answer as a success — and a completion landing on an undecided parent is
  an ordinary round that walks the run into the next member. So the children are
  marked, the transition and every `skipped` row are journaled, and only then is
  anything aborted; the interrupted child's own end, whatever it is, answers
  nothing. The target is entered once the interrupted calls have wound down.
- FORWARD, every sequence member between the cursor and the target that was never
  entered is recorded too, as an `instance.entered`/`instance.terminated` pair with
  outcome `skipped` — so it reads as `outcome: "skipped"` to an expression, live
  and after a load, where a member an AUTHORED jump passes over stays absent.
  BACKWARD is the workflow's own machinery: the target is re-entered as the next
  occurrence, a new pass opens, and the usual reset applies.
- it is journaled as `transition.taken` with `by` (`"person"` or `"control"`),
  `skip` and the `inputs` handed over. A rule-taken transition has no `by`.
- a NESTED target is a move with a `path`: the child keys beneath `to`, one per
  level. A composite that has not been entered has no id to be named by, so the
  engine takes the way down itself — the moment `to` is entered, `path[0]` is
  directed at the instance it just made, with the same `by` and `skip`, and so on
  to the end. The whole path is checked against the definition before the first
  step is taken. `inputs` are the TARGET's (the end of the path); a composite on
  the way is handed only what a standing rule wires. Each step is journaled on the
  composite that takes it, its `transition.taken` carrying `descent` — the rest of
  the way still to go and the target's inputs.

A move handed to the port while no run is attached is QUEUED, and claimed by the
instance it names when a loaded run builds it — which is how a FINISHED run takes
a move: it is loaded with one waiting. The instance named, and every ancestor on
the way down to it, is REOPENED — continued exactly as a live instance is — and
its `transition.taken` row is what says so in the journal. A stopped run reopened
with `skip` steps past the children it would have interrupted without continuing
them first. `LoadedInstance.directed` carries a directed transition that was
journaled and whose target never entered; the loaded instance makes that entry
first, without journaling the transition again — and, where the row carried a
`descent`, the way down continues from the instance it enters.
`LoadedInstance.descent` is a step of a way down that an ENTERED instance still
owes: the loaded instance takes it, journaled, before it walks its own spine, so a
move to a nested target survives a restart part-way down. A move the port hands
that instance is the later word and replaces it.

### 3.4 State Instances

Entering a state — including re-entering it via a transition — creates a fresh
instance. Outputs and child results belong to the instance. References such as
`children.<id>.outputs` resolve to the most recent instance of that child
within the current parent instance, and evaluate to `undefined` if the child
has not run.

`run.iteration` is the count of transitions taken so far within the current
state instance, starting at 0. It is the standard guard for cycles.

`run.cursor` is the key of the child most recently ENTERED — where the sequence cursor is — and
`run.position` its index in the sequence (`-1` before any child is entered). Transitions are
evaluated after an operation completes or a child terminates, so "the cursor is at x" means x has
run; a guard can therefore say *if we are at x and y holds, go to z*.

### 3.5 Active Path

A task has an active path through the state tree.

Example:

```text
feature/plan/critique
```

When `critique` terminates, control returns to the active `plan` instance,
which validates the child's outputs and continues its own evaluation loop.

### 3.6 Termination

Termination is a typed return from a child state to its parent. The termination
outcome describes how the state finished, not what it decided:

```text
terminate.success
terminate.error
terminate.canceled
terminate.timeout
```

Domain-level results such as "approved" or "needs changes" are ordinary
schema-validated outputs. Parents branch on `children.<id>.outputs.*` for
decisions and on `children.<id>.outcome` for failure handling.

A fifth outcome, `skipped`, is one no author can transition to. It is what a
directed transition (§3.3) records for the running child it interrupted and for
every sequence member it stepped over without entering. `children.<id>.outcome`
reads `"skipped"` for such a child — a fact about the run, where a child that
never ran reads as absent — and a consumer of its outputs finds none. It is not a
failure: nothing has to handle it, and a load never revives it.

A child termination includes:

- A termination outcome.
- Validated outputs.
- Produced artifacts.
- Execution metadata.

Output validation failure or an unrecoverable operation failure terminates the
state with `terminate.error`.

### 3.7 Parent-Owned Control

Parents own:

- Child ordering.
- Child input wiring.
- Child result handling.
- Output remapping.
- Parent-level transitions.

Children do not directly mutate parent state.

A parent's declared outputs are resolved when the parent terminates. Where something takes them as
they resolve — a mount's `assigns`, an attached state's (§4.3) — they are also handed on before then;
what the parent returns is still what they are when it terminates.

## 4. Inputs, Outputs, and Artifacts

### 4.1 Declared Slots

`inputs` and `outputs` are maps of name → **slot**. A slot is a `Parameter`:

```text
kind         "text" | "json" | "blob" | "prompt" | "function" — the slot's value type.
             Defaults to "text" for a string-typed schema, "json" otherwise; a `blob`
             (artifact) slot declares its kind explicitly (§4.6).
schema       A plain JSON Schema document. Absent = unconstrained (accepts anything).
binding      Where the value comes from (§4.2). Absent = a FREE slot, filled by the
             caller: the parent's wiring for an input, the operation for an output.
index        Positional sort key for bare/tuple ingestion. Wiring, not type.
default      Value used when nothing is wired in. Also the explicit opt-out from the
             reachability rule (§6.2). A value (§5.3), so `{ "$expr": … }` computes it — at
             entry for an input, in the state's own scope, so it may read the inputs that
             WERE provided; at termination for an output. A literal object here is the
             value it always was: only the `expr` and wrapped spellings are read as bindings.
optional     Slots are required by default; `true` relaxes that.
description  Human-readable documentation for the slot.
```

The whole type of a slot lives in `schema` — there is no parallel `type`/`enum`/`items`/
`properties`/`required`/`format` vocabulary beside it. An artifact-typed slot is a `blob`-kind
slot whose schema names the content's media type (§4.6); an unconstrained slot (no `schema`) is
the generic/passthrough case (§4.4).

`kind`, `schema`, `binding`, and `index` are the slot proper; `default`, `optional`, and
`description` are authoring metadata carried alongside it. An output slot may also declare a
`name`, which otherwise defaults to its key in the `outputs` map.

**A `prompt` or `function` slot carries a SIGNATURE, not a JSON Schema.** A callable's type is its
I/O contract, and that contract already has a shape: the `input` slot map and the `output` slot an
operation declares (§7.1), which is also what a document, a TypeScript parameter list, and a registry
entry are each read into (§7.5.2). So the `schema` of a callable slot is that same shape, and there is
no second vocabulary for describing a function:

```json
{
  "reviewer": {
    "kind": "function",
    "schema": {
      "input": {
        "doc": { "schema": { "type": "string" } },
        "mode": { "schema": { "type": "string", "enum": ["plan", "code"] }, "optional": true }
      },
      "output": {
        "schema": { "type": "object", "properties": { "verdict": { "type": "string" } }, "required": ["verdict"] }
      }
    }
  }
}
```

The `kind` must be written: nothing in a signature says which of the two it types, and an object with
no `type` would otherwise read as `json`. `prompt` is a callable whose body is a template — a skill
passed by value — rendered under the caller's `config` and `system` and dispatched to the prompt
executor; `function` is every other callee, dispatched as §7.1 describes. A signature with no `input`
accepts any arguments; one with no `output` returns the unconstrained type; a callable slot with no
`schema` at all is "some callable", which §6.2 treats exactly as it treats an unannotated `.js`
module: usable, untyped, and warned about.

The VALUE of a callable slot is a reference to a callee — one resolved along the search path, or an
embedded operation — never source text. An uncalled reference in an expression (`classify`,
`$/prompts/turns/revise.md`, `.inputs.reviewer`) has callable type; `map(xs, classify)` has always
relied on that (§6). What the signature adds is that the type now CARRIES the contract the reference
resolved to, so a value passed into a `function` slot is checked against the slot's signature at load,
a call made THROUGH such a value is typed (§6.2), and a callable bound into `operation.function` types
the operation it becomes (§7.1).

Inputs and outputs are required by default.

A field is optional only when:

- It declares `optional: true`.
- It declares a `default` value.

Schema validation failure blocks the state.

### 4.2 Inputs and Wiring

Inputs are named values available to a state. Inputs may come from:

- Task fields.
- Parent-provided values.
- Previous child outputs.
- Artifacts.
- Conversation artifacts.
- Literal values (including a `default`, which makes an input a configuration knob).

A child state receives only its declared inputs. It does not know where those
inputs came from.

Good:

```json
{
  "critique": {
    "state": "feature/plan/critique",
    "inputs": {
      "plan_doc": ".children.context.outputs.plan_doc",
      "goals": ".children.goals.outputs.goals"
    }
  }
}
```

Bad:

```text
The critique state directly reads ../context.outputs.plan_doc.
```

A wiring value is a **binding**: a structured object, never a path string. Five binding
forms are the base vocabulary; the rest are authoring **sugar** that the loader lowers onto
the base forms, so the validator, the snapshot hasher, and the engine only ever see base
cases.

| Authored binding | Meaning | Lowers to |
| --- | --- | --- |
| `{ "text": "significant" }` | A string literal. | itself (base) |
| `{ "json": { "n": 3 } }` | A JSON literal of any shape. | itself (base) |
| `{ "result": … }` | Reuse of an already-existing generation result. | itself (base) |
| `{ "refs": … }` | An inline arrangement (array/object) whose leaves are refs. | itself (base) |
| `{ "op": … }` | A producer edge: a declared child's key, or an embedded operation. | itself (base) |
| `{ "child": "context" }` | The child output named by THE SLOT BEING BOUND. | a producer edge on the child, plus a `select` producer projecting that property |
| `".children.context.outputs.plan_doc"` | One named output of the child. | the same, projecting `plan_doc` |
| `".children.context.outputs"` | The child's whole outputs object, as one value. | `{ "op": "context" }` |
| `".inputs.issue"` | This state's declared input, by name. | a `scope.get` producer |
| `{ "$expr": ".outputs.weaknesses" }` | A small computation in the expression DSL (§6). | an `expr.eval` producer whose output schema is the inferred type |
| `".artifacts.design_doc"` | A session-owned artifact, by name. | an `artifact.get` producer |
| `"messages(<session ref>)"` | A conversation, by ref — a session is a position, not a name. | a `conversation.get` producer |

Every sugar becomes a **producer edge** (or a literal), so the base vocabulary stays closed
and one uniform mechanism resolves all wiring: a producer edge on a declared child resolves
to that child's outputs when it has run, and parks the consumer while it is still in flight
(§10.4).

`{ "result": … }` and `{ "child": … }` are different concepts: the former references a result
that already exists, the latter is an edge the engine may still have to run.

Literals are wired by their own form; there is no wrapper object:

```json
{ "severity_threshold": { "text": "significant" } }
```

The same binding forms wire a child's inputs (`children.<key>.inputs`), fill an operation's
input slots (`operation.input`), derive a state's outputs (§4.3) — and, since every value in a state
file is a binding (§5.3), compute its `title`, its `config.model`, or its `function`.

**An `{ "$expr" }` binding may carry two more keys.** Both are about how the expression is EVALUATED
rather than what it is worth:

```text
environment   An `environment` layer (§7.1a) for every call the expression makes, merged
              nearest-wins ABOVE the state's own. `{ "session": null }` here gives a
              title-generating prompt a fresh conversation of its own, keyed on the call site;
              a ref expression names a position to continue from. A session NAME is refused —
              a binding is not a scope a name is qualified by (§7.1b). Absent, a call borrows
              the enclosing instance's tools and permissions and joins no conversation, as a
              guard's call does.
failureValue  The value this binding takes if evaluation FAILS — a callee that errors or times
              out, or a result the field's schema refuses. Type-checked against the field exactly
              as the expression is. With it, the failure is journaled and the value stands in;
              without it, the failure is the instance's, as it is for any unresolvable binding
              (§5.3).
```

```json
{
  "title": {
    "binding": {
      "$expr": "title(.inputs.issue).title",
      "environment": { "session": null },
      "failureValue": "Untitled"
    }
  }
}
```

### 4.3 Outputs

Outputs are named values produced by a state. An output slot with no `binding` is produced by
the state's operation and validated when the operation completes. An output slot **with** a
`binding` is *derived*: the binding is resolved against the state's context when the state
terminates.

```json
{
  "outputs": {
    "plan_doc": {
      "kind": "blob",
      "schema": { "type": "string", "contentMediaType": "markdown" },
      "binding": ".children.context.outputs.plan_doc"
    },
    "outcome": {
      "schema": { "type": "string", "enum": ["complete", "blocked"] },
      "binding": { "$expr": ".children.critique.outputs.outcome === 'clean' ? 'complete' : 'blocked'" }
    }
  }
}
```

Outputs should be schema-validated when they are used for:

- Transitions.
- UI decisions.
- Parent control flow.
- Automation.

**Outputs that resolve early.** An output HAS a value as soon as it resolves: a bound one when its
binding resolves (is no longer pending, and is not an error), one the operation produces when the
operation has produced it. A default is not a value it has — it is what the slot ends with when
nothing produced one. What the state RETURNS is still resolved at termination, as above. But a
variable that shows an output is filled as soon as the output has a value, and follows it if it
changes later:

- a mount's `assigns` (a canvas edge from a workflow node into a variable, §5.5) writes the output to
  the parent's variable as it resolves, again whenever its value changes while the child runs, and at
  the child's success only if that value is not the one already written;
- an `attach`'s `assigns` (§5.5) hands the child's outputs to the state attached to it the same way —
  a backed canvas's `output` node shows its workflow's output of that name while the canvas keeps
  the workflow open.

Each write is a variable write like any other (§4.8): journaled as `var.written` with the producing
instance's address as `by`, so a resumed run has the value back, and does not write it again.

> **As built (2026-12-12).** The engine keeps a set of the live instances something follows (a mount
> with `assigns`, a state with `attachedAssigns`); every other instance pays nothing. A followed
> instance's outputs are looked at (`outputsSoFar`) before each wait of its evaluation loop — so a
> workflow whose own work is done while its attached canvas keeps it open has its outputs then, a
> script's return value included — and after every variable write in the run, which may move a
> binding (`.vars.draft`). Both are cheap: a binding is resolved against the instance's scope, and
> nothing that has to run is run — a binding with a call in it, an artifact (`blob`) output, a stream,
> or a value its slot refuses is left for termination. A target is written only when the output's
> value differs from what was last written there (canonical JSON), the target's own value counting
> the first time — which is what keeps a resumed run from writing it twice. A write that cannot be
> made mid-run is skipped; at success it fails the child, as before. Writes wait for code in flight,
> as any host write does, and the loop never waits on them.

### 4.4 Generic Passthrough Outputs

Some wrapper or delegation states need to return whatever a child state produces.
This is supported explicitly, as a slot that declares no `schema` — an unconstrained
slot constrains nothing, so any producer satisfies it.

`output` DEFAULTS to the name of the slot being bound, because
`"plan_doc": { "binding": ".children.context.outputs.plan_doc" }` says the same word twice
and the repeat is the one people forget to change. `"*"` is the escape hatch for the whole object.

Example — the three forms side by side:

```json
{
  "outputs": {
    "plan_doc": { "binding": ".children.context.outputs.plan_doc" },
    "summary": { "binding": ".children.context.outputs.notes" },
    "child_outputs": { "binding": ".children.critique.outputs" },
    "ctx_*": { "binding": ".children.context.outputs.binding" }
  }
}
```

The last is a **spread**: a slot key ending in `*` republishes every output of the named child as an
output of this state, prefixed with whatever precedes the `*` (so `ctx_plan_doc`, `ctx_notes`, …),
each keeping its own schema and optionality. A bare `"*"` spreads them unprefixed, and an explicitly
declared slot always wins over one a spread would have produced.

The marker is in the slot KEY rather than in `output` because a spread declares N slots and that has
to be visible where the slots are declared — and because `{ "output": "ctx_" }` could not be told
apart from selecting an output genuinely named `ctx_`.

Rule:

```text
Generic outputs may be stored or passed upward. Transition-relevant outputs
should be explicitly typed.
```

### 4.5 Configuration Knobs

There is no separate `params` concept: a state that configures reusable behavior does so with
ordinary **inputs** that carry a `default`. An input with a default is optional — the caller may
override it by wiring the input, and otherwise the default stands. This is the same collapse the
operation model already makes (an operation has inputs, not params); a state is no different.

Example:

```json
{
  "inputs": {
    "severity_threshold": {
      "schema": { "type": "string", "enum": ["minor", "significant", "critical"] },
      "default": "significant"
    },
    "max_findings": {
      "schema": { "type": "number" },
      "default": 10
    }
  }
}
```

A configuration input is read exactly like any other input: by a binding
(`".inputs.severity_threshold"`), by an expression (`inputs.severity_threshold`), or by
prompt interpolation (`{{.inputs.severity_threshold}}`).

### 4.6 Artifacts

Artifacts are durable work products. Examples:

- Markdown plans.
- Design documents.
- Patches.
- Test reports.
- Review notes.
- Conversation summaries.
- Full conversation logs.

An artifact-typed slot is a **`blob`-kind slot** (§4.1) whose schema names the content's media type:

```json
{ "kind": "blob", "schema": { "type": "string", "contentMediaType": "markdown" } }
```

The slot's `kind` is what marks it; `contentMediaType` names the artifact's content format. Both are
ordinary JSON Schema — there is no bespoke marker keyword, because a produced artifact is simply a
blob-kind output slot rather than a parallel output channel. The value travelling through such a slot
is bytes, an artifact reference, or inline string content, and a prompt operation that produces one is
asked for its content as a string.

Git is responsible for artifact versioning. JaiRA records artifact references
and workflow metadata, but artifact history is delegated to the project Git
repository.

### 4.7 Conversations

Conversations are artifacts. A state may choose how to use prior conversation
context.

Supported conversation modes:

```text
full_history
summary
fresh
selected_artifacts
```

The initial default is `full_history`, but the schema must support all modes so
projects can move toward more controlled context selection over time.

A state selects its mode in `operation.conversation` (§7.1); the selected preamble is injected
into that state's own call. It may be inherited from an ancestor's `environment`, so a subtree can
be put on one mode in one place.

Transcripts are scoped per **session** (`operation.session`, DESIGN.md §1.6/§5.1):
`full_history` threads the prior exchanges of the *same* session. A state that declares no session gets
its OWN conversation — there is no run-wide default to fall into, since an implicit shared transcript is
what drives unbounded context growth. Threading across states is asked for, by naming a session once at a
common ancestor's `environment` and letting the inheritance chain carry it down.

Injecting a preamble and *reading a transcript as data* are different things. The `operation.conversation`
block is the preamble; a `{ "conversation": "<session>", "message": n }` binding (§4.2) wires a
transcript — or one message of it — into a slot as an ordinary value, which is how a state summarizes or
answers questions about an earlier session.

### 4.8 Variables

> **Status: BUILT (2026-12-11)** in `packages/hw` (`vars.ts`, wired through `engine.ts`, `loader.ts`,
> `validate.ts`), with the deviations from the text below listed under **As built** at the end of
> this section. The script compiler hands its code the scope (SCRIPTS.md §8, built 2026-12-11). Canvas
> files (§5.5) and variable arguments to UI functions (§8.3) are built on it, each with its own
> **As built** note.

Inputs and outputs are values handed across a boundary. A **variable** is a value a state OWNS, that
the states it encloses read and assign, and that keeps changing while they run — a programming
language's lexical variable. It is what a text box on a canvas holds, what a script's `let` is
(SCRIPTS.md §8), and what a UI function edits while a run goes on around it.

**Declaring.** A state declares its variables in `vars`, a map of name → slot (§4.1): a `schema`, a
`default` that is the variable's initial value (a binding, §5.3, evaluated at entry in the state's own
scope), a `description`, and `const: true` for one that is never reassigned after entry. The NAMES a
state declares are structure, fixed at load like `children`; only their initial values are computed.
Because declarations are static, the loader resolves which declaration every use refers to, and a use
that resolves to none is a load error. No use site looks anything up that the loader has not already
decided (§7.1b's rule, kept).

```json
{
  "vars": {
    "draft":    { "schema": { "type": "string" }, "default": "" },
    "comments": { "schema": { "type": "array" }, "default": { "json": [] } },
    "outline":  { "schema": { "type": "string" }, "default": ".inputs.outline", "const": true }
  }
}
```

**The scope is an object, and its prototype is the enclosing scope.** Every instance has a scope
object, `__vars__`. Its own properties are the variables its state declares; its prototype is the
scope object of the nearest enclosing instance in the same workflow. Reading a name is the ordinary
prototype lookup, so the nearest declaration wins and a nearer one SHADOWS a farther one. The scope
is a `Proxy`, and its traps are the semantics:

| Trap | Does |
| --- | --- |
| `get` | the prototype lookup; records the read (below) |
| `set` | if this scope owns the name, sets it here; otherwise walks up to the scope that owns it and sets it there. A name no scope owns is a `ReferenceError`, as in strict JavaScript; a `const` is a `TypeError`. The instance's failure, like any unresolvable binding (§5.3) |
| `defineProperty` | only the engine, at entry, from `vars` — this is what a declaration is |
| `deleteProperty` | refused |

A plain prototype chain would shadow on assignment — setting an inherited property creates an own one
— and a write would never reach the variable. The `set` trap is what makes an assignment reach its owner.

**Lexical, within one workflow.** A scope's prototype is the enclosing instance's scope when the
enclosed state is part of the enclosing state's own definition: its state id is a descendant path of
the encloser's (`feature/plan` under `feature`), which covers every state a script compiles to
(SCRIPTS.md §12) and every node of a canvas (§5.5). A state mounted from ELSEWHERE — a library state
whose id is not a descendant path (§6.2), a called state, a function — starts a new chain: its root
scope's prototype is `null`. Everything is a workflow, and a workflow reaches outward only in its
declared ways: inputs and outputs, `environment` (§7.1a), events, and host functions. Lexical
variables are not among them.

**Instances, not definitions.** A scope belongs to an INSTANCE, as a scoped name's key does (§7.1c):
a variable declared above a loop is one variable on every pass, one declared inside it is a new one
per pass, and an `each` element is a scope of its own whose prototype is the scope around the mount —
so elements read and assign the variables declared outside them, and each has its own for the ones
declared inside. A variable's key is `name#<instance address>`, the key a scoped name already
resolves to, so the two can never disagree about which instance owns a name.

**Objects keep their identity.** A variable's value is an ordinary value — JSON, or a type with a wire
form (§7.5.3) — but an object or array in it is a HEAP object: assigning it to a second variable,
passing it as an input, or holding it in two closures shares one object, and a mutation through one is
seen through all of them, as in JavaScript. Within a run nothing is copied. A value crosses the wire
boundary only where it leaves the engine — dispatched to an executor, or written to an output a host
reads — and there it is marshalled as it always was.

**One thread.** The engine evaluates one binding, guard or code segment at a time, each to completion
(a compiled script's code between two calls is one segment, SCRIPTS.md §7). A segment that reads a
variable, waits on a call and reads it again may see a different value the second time, exactly as
JavaScript code does across an `await`; what to do about that is the workflow's business, written in
its structure, not a merge rule. A write from outside the run — a UI function editing a variable
(§8.3), a host — is processed between segments, in the order it arrived.

**Reads are recorded.** The `get` trap records which variables each binding, guard and segment read,
by key and version; the journal carries the set on `value.settled` and `operation.completed`
(`reads`). Nothing in this specification acts on it yet. It is there so a host can tell what to redraw
when a variable changes, and so a later evaluation mode can tell what is out of date without a second
mechanism.

**Changes are events.** Every write emits `var.changed { key, version, by }`, where `by` is the
instance address of the segment that wrote it or the host's own tag (`ui`, `external`). A guard
listens for it as for any event, `on_event('var.changed', { var: 'outline' })`, with the name
resolved lexically at load to its key: a listening wait (§3.3).

**The journal.** Four records, each variable stored once, under its key, in the scope that declared it:

```text
var.declared   { key, scope, name, schema, const?, initial }       at the declaring instance's entry
var.written    { key, version, objects, by }                        a write from outside a segment
operation.completed { …, writes: [{ key, version, objects }], reads }  a segment's writes, ATOMIC with it
heap.snapshot  { objects, scopes }                                  periodically, to bound replay
```

`objects` carries only the heap objects the write changed, by id; a reference to a heap object is
written `{ "$obj": "<id>" }`, so an object reachable from several variables is stored once and a
cycle is no problem. A scope object is a heap object too, with `$proto` naming its prototype's id.
A segment's writes are journaled with its completion and not before, so a segment interrupted by a
crash left no writes and simply runs again (§10.3).

**Restoring** rebuilds the heap, then links it: every object is created first, from the last
`heap.snapshot` and the writes after it in journal order; then references are resolved, each scope's
prototype is set to the scope `$proto` names, and each scope is wrapped in its proxy. The prototype
chain is the instance tree, which a resumed run already rebuilds (§10.3), so nothing about it is
stored that the tree does not already say.

**Hosts.** A host reads and writes a live instance's variables through the engine
(`run.vars(address)`), and every write it makes is a `var.written`. That is how a UI function edits a
variable (§8.3) and how a person edits a canvas's variables (§5.5, §8.4). Where a variable's value is
STORED is a port, `VarStore`, with the journal as the default; a host may keep a root scope's variables
somewhere of its own, and the journal then records versions only, so a value is never kept twice. (Until
2026-12-12 a canvas kept its `canvas` variable in its file this way, through `canvasVarStore` and
`VarStore.keeps`; both are gone, and no run writes a canvas file.)

**As built (2026-12-11).** Where the implementation differs from, or says more than, the text above:

- **How code reaches the scope.** A segment's entry function is called `(inputs, entry, scope)`: the
  scope object is its third argument (`SegmentFunction`). Compiled script code reads and assigns what
  lives across its cuts there (`$scope`, SCRIPTS.md §8).
- **What a segment is.** One whole run of a `$script` operation, from its start to its return or
  throw, including any `await` inside it. A host's write waits while ANY segment in the run is running,
  and until that segment's completion is journaled; queued writes then apply in arrival order.
- **Concurrent segments are not isolated in the journal.** Segments of instances running side by side
  (async siblings, a parallel fan-out) can interleave at their `await`s. Each write lands correctly
  and every version is right, but a heap change made by one DURING another's `await` may be journaled
  in the `writes` of whichever segment ends first, with that segment's address as `by`. What a segment
  writes before its first `await` — all of it, for code that awaits nothing — is recorded the moment
  its code returns, before any other segment runs (2026-12-11), so segments that do not `await` are
  each journaled with exactly their own writes.
- **A mutation is a write.** Changing an object a variable holds — through any variable, or through
  anything else holding the same object — moves that variable's version on and emits `var.changed`,
  like an assignment. It is found when the next record is made (a segment's end, a host write, a
  declaration) by comparing what was written since the last record with the record last journaled for
  it — see **Tracked writes** below. Until 2026-12-11 every record walked the whole live heap to find
  out, which made each record cost as much as the heap.
- **Tracked writes (as built 2026-12-11).** The code that writes inside an object says which OBJECT it
  wrote; the heap does not look for it. The script compiler rewrites every write it compiles so the
  object is touched after it (SCRIPTS.md §8.2), and `touched(obj)` (`writeTracking.ts`) adds the
  object to the heap's dirty set — one `Set` add, and nothing at all for a primitive or an object no
  heap holds. A record (`VarSpace.flush`) then serializes only the scopes assigned through since the
  last record, the objects touched, and the objects that became reachable from those (an object never
  journaled, found by following the references of a record that changed), and compares each with
  what was last journaled for it, as before. Which variables reach each object is kept as objects are
  found, so the variables told `var.changed` are every variable reaching a changed object — a second
  variable holding the same object included — without a walk to find them. That index may hold stale
  entries between snapshots (a reference since dropped leaves one behind, which can only tell a
  variable of a change it no longer holds); the full walks that `heap.snapshot` and restoring make
  start it over. The outputs of a record — the objects journaled, the keys written, `var.changed` —
  are what the walk produced. (The VIEWS a canvas's text nodes were until 2026-12-12 are gone.) Touching one object of a thousand serializes one record
  (`VarSpace.stats` counts them).
- **The fallback, for code nobody compiled.** A segment is trusted to have touched what it wrote only
  when its module says so: compiled modules export `$tracksWrites = true`. Hand-written JavaScript
  segments, code compiled before tracking existed (with no marker), and a module the compiler marked
  untracked (SCRIPTS.md §8.2) are walked instead — but only from what they could have reached: the
  segment's inputs and the variables it READ (its recorded reads) are walked in full at each of its
  records. Objects compiled code hands to code nobody compiled (an imported package's function, an
  `as: "operation"` import) are walked at the next record and again when the segment ends, which
  covers code that writes after an `await`. A registered function (a function operation, a script's
  `$REGISTRY` import) is handed resolved inputs that may be a variable's objects: those, and the
  variables its operation read, are HELD while it runs — walked at every record — and walked once more
  after it returns. A host writes through `assign` or a scope's proxy, which marks the scope; a host
  that mutates an object it read through `run.vars` without assigning it is not seen.
- **Verification.** `EngineConfig.vars.verifyTracking: true` — or `HW_VERIFY_TRACKING=1` in the
  environment, when the option is not given — makes every record also walk the whole heap as before
  and compare. A record that differs from what was journaled, or an object reachable from a variable that
  the reach index lacks, is a MISS: recorded (read and cleared with
  `takeWriteTrackingMisses()`) and thrown as `WriteTrackingError`, so the segment whose record it was
  fails. It costs what tracking saves, and is for tests: the suites for scripts, variables, canvases,
  `.tsx` scripts and tracking itself run with it on and assert no misses.
- **A segment that throws** keeps what it wrote before it threw, as JavaScript does; its writes are
  carried on `operation.failed` (`writes`, and `reads`), exactly as a completed segment's are on
  `operation.completed`. A segment whose instance was aborted or timed out under it — whose completion
  is never journaled — has its writes journaled as `var.written` (`by` its address) instead of lost.
  An assignment made through a scope object OUTSIDE any segment (code that kept the scope past its
  segment, in a timer) is journaled at once as its own `var.written`.
- **The records, exactly.** `var.declared { instanceId, stateId, key, scope, name, schema?, const?,
  initial?, version, objects? }` — `scope` is the scope's heap id, `initial` the initial value in heap
  encoding, and `objects` the scope's record plus every object the initial value holds;
  `var.written { instanceId, stateId, key, version, objects?, by }`; `var.changed { instanceId, stateId,
  key, version, by }`; `heap.snapshot { objects, scopes, versions }` — the version of every key rides
  with the snapshot so a restore needs nothing before it. A snapshot is written after every 64 journaled
  writes by default (`EngineConfig.vars.snapshotEvery`; 0 never). `writes` entries are `{ key,
  version, objects? }`; `reads` entries `{ key, version }`.
- **Heap encoding.** A scope's id is `@<instance address>` (`@/` for the root), an object's `o<n>`.
  A record is `{ object }`, `{ array }`, `{ date }`, `{ map }`, `{ set }` or `{ scope: { $proto,
  vars } }`; a value inside one is a JSON primitive, `{ "$obj": id }`, `{ "$undefined": true }` or
  `{ "$num": "NaN" | "Infinity" | "-Infinity" }`. A value with no heap form — a function, a symbol, a
  bigint, a class instance other than `Date`/`Map`/`Set`, a scope object — is refused on assignment
  with a `TypeError`. A `schema` is checked against the value's JSON reading; a value with none (one
  holding a `Map`, or a cycle) is not schema-checked.
- **Only scopes that declare something are stored.** A scope declaring no variables is still a link in
  the chain, but not a heap object: `$proto` names the nearest enclosing scope that IS stored. A scope
  whose instance has terminated leaves the heap (its objects stay wherever a live variable holds them).
- **Restoring** is `heapImageOf(journal)` — the fold described above — handed to
  `WorkflowEngine.loadRun(loaded, { heap })`. Each LIVE instance the load rebuilds takes its scope's
  variables back from the image under its own declarations (a name the definition no longer declares
  is dropped; one the image lacks is declared afresh, as at entry), and its prototype is set from the
  rebuilt instance tree; `$proto` is written for readers and not consulted. A terminated instance's
  variables are not restored — nothing reads them.
- **Initial values** are evaluated after the instance's input bindings and before its computed fields,
  in declaration order, so one may read the inputs and the variables declared before it or above it,
  and not a field, a child or an output (the validator refuses those, as for an input's computed
  default). `default` is a VALUE first: a string is that string unless it is a leading-dot runtime
  reference; an array or a plain object is that literal; only `{ "$expr" }`, `{ "$literal" }` and a
  base ref (`{ "json" }`, `{ "text" }`) are read as bindings. A variable name is an identifier
  (`[A-Za-z_][A-Za-z0-9_]*`).
- **Load-time resolution and typing.** Every `.vars.<name>` the loader can see — in bindings, guards,
  computed fields, initial values, and `on_event('var.changed', { var })` calls — must resolve, or the
  load fails naming the mount path. A state reached down several mounts is checked on each; its
  `varScope` (what `.vars` is TYPED from: closed, each name by its declared schema) is taken from the
  first mount the loader reached it through. A `{{.vars.x}}` in a prompt template and a name used in
  script code are not checked at load; at run time a name no scope declares reads `undefined`.
- **What is recorded as read.** Reads are journaled on `value.settled` (a computed field) and on
  `operation.completed`/`operation.failed` (the operation's input bindings plus its segment's code).
  A guard's reads, and those of a binding that has no record of its own (a child's wire, an output),
  are recorded nowhere.
- **`on_event('var.changed', { var })`** is answered by the ENGINE: any call of a function named
  `on_event` whose arguments are the literal `'var.changed'` and an object literal naming `var` is a
  listening wait the engine settles itself, with `{ key, version, by }`, at the variable's next change
  after the wait was armed; a change made while no wait is armed (between a rule consuming its answer
  and re-arming) is not seen. The host must still register an `on_event` — the guard has to lower and
  type-check against its signature — but is never called for this event. The name is resolved at
  load (refused if nothing declares it) and, at run time, to its key along the instance's scope chain,
  which by construction is the same declaration; no key is written into the definition.
- **Lexical chains, exactly.** A child's scope is enclosed by its parent's when the child's SOURCE id
  (variant suffix stripped) is a path under the parent's and the mount is neither `called: true` nor
  entered by a script's call; anything else — a library state, a called state, a newer version of the
  root — starts a chain with prototype `null`.
- **Hosts.** The host API is `WorkflowEngine.vars(address)`, by `InstanceAddress` or its path
  (`"/"`, `"review/critique:1"`, `"item[2]"`), answering `{ address, names(), read(name),
  write(name, value, by = "external") }` for a LIVE instance (`undefined` otherwise). `read` is the
  prototype lookup, unrecorded; `write` assigns where the name is declared and resolves to `{ key,
  version }`, or to `{ error }` for an undeclared name, a `const`, or a value the schema refuses —
  never a throw.
- **`VarStore`** is `{ read(name), write(name, value, version) }` (`EngineConfig.vars.store`), for the
  ROOT scope only. A value `read` returns at entry stands in for the declared default; `write` is told
  every change of a root variable, assignment or mutation. With a store, the journal's records for root
  variables carry keys and versions and no values or objects. On load, a store-kept root variable is
  declared again from the store (one more `var.declared`, at its restored version).
- **Identity across a boundary.** Within the engine a heap object passed along keeps its identity only
  where the engine hands the value on by reference; a value marshalled to an executor, or copied by a
  binding, is a copy, as §7.5.3 says of every value leaving the engine.

## 5. State File Format

State files are declarative JSON for the MVP.

The implementation may later support JSON5, YAML, or editor-friendly syntaxes,
but the MVP should define canonical JSON semantics first.

### 5.1 Top-Level Fields

```text
id
label
title
description
inputs
outputs
vars
operation
environment
children
sequence
transitions
limits
```

### 5.2 Field Summary

`id`
: State ID, equal to relative path without suffix.

`label`
: Human-readable state name — static, the same for every instance of the state.

`title`
: The INSTANCE's display name — a slot-shaped field of type string whose binding is evaluated
  once, when the instance is created (§5.3). A task displays the title of the nearest instance on
  its active path that declares one, itself included, and that state's `label` while the title is
  still settling or when no state on the path declares one. The field exists so a board card can
  say what a task is about rather than which state it is in.

`description`
: Short explanation of the state purpose.

`inputs`
: Declared slots for values the state receives — including configuration knobs (inputs with a `default`, §4.5).

`outputs`
: Declared slots for values the state emits.

`vars`
: Variables the state owns, by name: slots whose `default` is the initial value. The states it
  encloses in the same workflow read and assign them (§4.8).

`operation`
: The state's operation (§7.1): `{ "kind": "prompt", … }` (a structured model call from an
  inline `template` or a named `skill`) or `{ "kind": "function", "function": "<name>", … }` (a
  registered function — host code, an interactive UI component, a sub-workflow, or a delegated
  agent adapter) — or a non-empty ARRAY of those, run in order, whose result is the array of their
  results (§7.1d).

`environment`
: DEFAULTS for `operation` — the same shape with every field optional, inherited by this state and
  every descendant, nearest layer winning (§7.1a). Only a state that declares an `operation` gets
  one.

`children`
: Declared child states, their input wiring, async flags, per-mount `environment`
  defaults, and per-mount `transitions` — considered when that child finishes,
  ahead of the state's own list (§3.3).

`sequence`
: Order the cursor advances through children. Optional — absent means the order the children were
  declared in; `[]` means no spine, so a child runs only when a transition enters it.

`transitions`
: Transition rules that apply to the state as a whole — a decision from its own
  operation output, an entry into a child, an iteration limit. A rule about one
  child belongs on that child's mount instead (§3.3), which is the default. A rule is
  `{ name?, to, when?, inputs?, standing? }`. `name` is an optional label, unique within
  its list: what a layer that references the list filters by (§5.4), what an editor
  shows, and what `transition.taken` reports — never part of any call's identity.
  `inputs` hands the child the rule enters values over the mount's wiring, per name,
  resolved in the world the guard saw; there, and only there, `.event` reads what the
  rule's deferred call resolved to (the first one's, when the guard read several), so
  `{ "when": "on_event('git.merge_request.opened')", "to": "triage", "inputs": { "mr":
  ".event.merge_request" } }` hands `triage` the merge request that woke the rule.

`limits`
: Iteration and timeout limits.

### 5.3 Every Value Is a Binding

A state file is a document of VALUES the engine reads, and any of them may be computed. Every value
position accepts the binding forms of §4.2 — a literal, a reference, an `{ "$expr" }` — with five
exceptions, each of which is STRUCTURE the checker resolves values against rather than a value:

```text
id            the state's identity — derived from its location, never computed
children      the map of mounts: which states this one composes, under which keys
sequence      the spine — what definite-assignment analysis (§6.2) proves reachability over
transitions   the rules — what reachability and the outcome-handling rule (§3.3) are read from
schema        any slot's — the type every binding is checked against
```

`children.<key>.inputs`, `children.<key>.environment` and a transition's `inputs` are bindings
already and stay so; it is the SHAPE of the graph — which mounts exist, in what order, under which
rules — that stays authored. Everything else is a value: `label`, `title`, `description`,
`limits.*`, a slot's `default`, `operation.function`, `operation.prompt`, `tools`, the permission
baseline and its `profile`/`default`/`other`, and every field of `operation` and `environment` down
to the leaves of `config`. A mount's `async` is a value too, with one difference in timing: it is
resolved in the PARENT's scope when the mount is entered, which is the moment the flag is read.

**Two spellings, decided by the position.** Where the format knows the field's type — a string, a
number, a session, a callee — the binding is written BARE in the value's place:
`"label": { "$expr": "…" }`, `"function": { "$expr": ".inputs.reviewer" }`. Inside `config` and
`args`, whose values are opaque JSON handed to an executor, a bare binding could not be told from a
literal object that happens to have an `expr` key, so there the binding is WRAPPED:
`"model": { "$binding": { "$expr": ".inputs.model" } }`. The wrapper is the slot form outputs and
`title` already use, and a `binding` key is one no executor's configuration legitimately contains,
so a wrapped object is never an accident. A slot-shaped field — an output, `title` — carries its
binding under `binding` as it always has.

**Type checking is the ordinary rule.** A binding's inferred type (§6.2) must satisfy the field's
type: the format's own for a built-in field (`title` is a string, `limits.max_iterations` a number,
`function` a callable), the slot's `schema` for a slot. `failureValue` is checked the same way. A
callable position is where signature-carrying types (§4.1) earn their place —
`"function": { "$expr": ".inputs.reviewer" }` types the operation's output off the slot's declared
signature, exactly as a name would off the declaration it resolved to.

**Evaluation is once, at entry, in dependency order.** When an instance is created its inputs bind
first; that is the one ordering the format fixes. Every other binding in the document is a node in a
DEPENDENCY GRAPH: it reads inputs, it may read any other field of the state by name (§6.1), and it is
evaluated once everything it reads has settled. A field that reads an input still pending — one wired
to a sibling in flight (§10.4) — settles when the input does, and that is still its one evaluation. A
cycle between fields is a load error. The operation is a node in the same graph: it is dispatched once
every field of its effective operation has settled and not before, so an expression-valued
`config.model` delays the call, and a `title` that nothing reads delays nothing.

**Ready bindings run in parallel, prioritized top to bottom.** Whatever is ready is started. Where
the engine must choose — under a cap on concurrent model calls, when one exists — it prefers the
binding declared EARLIER in a depth-first walk of the document: `title` before
`operation.config.model` before `outputs.summary`. Declaration order is a scheduling hint and not a
semantic. JSON promises no key order, and a document whose meaning changed when a formatter sorted
its keys would be a document with a bug in it; dependency order is the semantic.

**A failed binding is the instance's failure, unless the binding says otherwise.** A callee that
errors, a value the field's schema refuses, a call that times out: the instance terminates with
`error`, as it does for any unresolvable binding, because a value nobody can compute is a workflow
with a hole in it and silence is the wrong response to that. `failureValue` (§4.2) is the escape
hatch, per binding: the failure is journaled, the fallback stands in, and the instance continues.

**Every settled value is journaled.** A `value.settled` event carries the instance, the field's path,
and its value — or its error and the fallback that stood in for it. Between `instance.entered` and
that event the field is PENDING, which a board renders as it sees fit. Durability follows: a resumed
run reads its settled values back from the journal rather than recomputing them, which is what
"once" means across a restart, and what keeps a title from being paid for twice and coming back
different the second time.

**The snapshot hashes the expression, not its value.** Two runs of one workflow may resolve
`config.model` differently and are still runs of the same workflow; the run record says which model
each call was actually made with.

### 5.4 `$ref` Expressions

A `{ "$ref": … }` whose string is not a path — it holds a parenthesis, a bracket, a quote, a
comparison or logical operator, a comma or whitespace (the characters a path never contains) — is an
EXPRESSION, evaluated at load over the documents it names. It is how one layer
of a workflow says "the other layer's, changed": nothing has run yet, so the language here reads
DOCUMENTS and plain values and nothing else.

- A reference spelling inside it (`$BASE/workflows/system/events.transitions`, `$/lib/rules`, a bare
  `lib.rules`) is the value that reference names — resolved along the same roots and layers as a
  path `$ref`, its target expanded in its own file's scope. A `/`-segment that is not an identifier
  is quoted: `$BASE/workflows/'my-flow'.transitions`.
- Arrow lambdas — `(t) => …`, `t => …`, `(acc, x) => …` — are values, applied by `filter`, `map`,
  `flatMap`, `find`, `some`, `every` and `reduce` (`reduce(xs, (acc, x) => …, seed)`). Inside
  one, a parameter is read by its bare name and `t.name` is its property: a parameter shadows a
  document of the same name.
- Every built-in and operator means what it means at run time; `recv.name(args)` is
  `name(recv, args)`, and `includes` is `contains` — so list membership reads
  `['a', 'b'].includes(t.name)`. A leading-dot read (`.inputs.x`) is refused: there is no instance.
- A leading `...` on a `$ref` that is an ITEM of a list SPLICES the list it produces into that list —
  a path (`"...$BASE/wf.transitions"`) or an expression. Anywhere else it is refused, and so are
  sibling keys beside it.

```jsonc
"transitions": [
  { "name": "release_push", "when": "on_event('git.push', { branch: 'release/*' })", "to": "release_build" },
  { "$ref": "...filter($BASE/workflows/system/events.transitions, (t) => !['push_main'].includes(t.name))" }
]
```

The project's own line comes first, then every line of the base layer's list but `push_main`. What
an expression produces must fit its position — a list where a list belongs, an object where an
object does (sibling keys then override it, as they override a referenced node) — and one that fails,
produces the wrong shape, or produces a lambda is a load error naming the expression.

### 5.5 A JSON Canvas file as a state

> **Status: BUILT (2026-12-12).** The revised design below is built, with the deviations listed under
> **As built (2026-12-12)** at the end of this section; **Superseded (2026-12-11)** lists what the
> earlier design built that is gone.

A `.canvas` file — [JSON Canvas 1.0](https://jsoncanvas.org/spec/1.0/), the open format Obsidian
uses — loads as a state, so a whole graph can live in one file that other tools also open. Its id is
its path without the suffix, as for any state file. The file is plain JSON Canvas with a few more keys
on the file, on nodes and on edges, each named for what it is (no wrapper key), and no node types
beyond the spec's four. A reader that knows nothing of hw draws the same picture. Only these flat keys
are read; any other key is unknown, and binds nothing.

A canvas is a workflow in either of two ways, freely mixed in one file:

- **Wired.** Workflow nodes, and edges between them and variables, are the workflow: a person builds
  one by drawing it.
- **Backed.** The file names a workflow, `"workflow": "<path>"`, and the canvas is that workflow's UI:
  its nodes show and edit the workflow's variables, and draw what it asks.

**Variables.** A node of ANY type is a variable when it has `role`: `"input"`, `"output"` or
`"variable"` (what each means is below). Its name is `name`, an identifier, else the node's id when
that is one; a node with a role and neither is a load error naming it. Its value depends on its type:

| Node | Its variable's value |
| --- | --- |
| `text` | its text — a string, or, with a `schema` that is not a string, the text parsed as JSON |
| `file` | a file reference, `{ path, subpath?, mediaType }`; the content is read when used, so an input may be a page, a PDF or an image — and a file that is a workflow is a reference too: the role says the node is a value |
| `link` | its URL |
| `group` | an object with one field per variable inside it (membership is the group's rectangle, as in the spec), so a group is a structured input or output; a node inside it with no role is no field |

A variable may carry `schema`, a JSON Schema; without one its type is its node type's (a string, a
file reference, a URL, an object of its members' types). A node without `role` is not a variable:
it is a note, a page or a picture, drawn and edited as itself, or a workflow node (below). `name`
alone means nothing to hw; a board may show it as the node's label.

**The file holds defaults; a run holds values.** A run starts each variable from its node. From then
on the value lives in the run — in memory, journaled for replay and resume like any variable (§4.8) —
and nothing the run does writes the file: not an assignment, not a person typing into a variable's
node, not a workflow's output. Editing the CANVAS — adding, removing, moving, sizing or wiring nodes,
typing into a node that is not a variable — edits the file, as editing code does. Writing a variable's
current value back as its node's default ("make default") is a later addition. Assigning a file
variable changes the reference it holds, not the file on disk; writing a project file is a step a
workflow takes, reaching outward like any other effect.

**Workflow nodes.** A workflow node is never a variable: it has no role.

| Node | Is |
| --- | --- |
| `text` with no `role` whose whole text is one fenced code block with info string `hw` (a state document), `hw-yaml`, `hw-ts` or `hw-tsx` (a script, SCRIPTS.md) | An INLINE workflow: a child of the canvas, compiled as a file of that kind would be, with the state id `<canvas id>/<node id>`. It is part of the canvas's definition, so its scope's prototype is the canvas's (§4.8): it reads and assigns the canvas's variables by name. |
| `file` with no `role` naming a workflow — a state file, a script, another `.canvas` | A child MOUNT, keyed by the node's id, of the state that file is. It is a state from elsewhere, so it starts a new scope chain and reaches the canvas only through its ports. |

The same node WITH a role is a variable holding what it holds: a text node its text, the fenced
source as a string; a file node a reference to the workflow's file. It does not run.

A workflow node may carry `inputs`: values for inputs no edge wires, written as bindings as in
`children.<key>.inputs`. An input with neither takes its `default`.

**Ports and edges.** A workflow node's PORTS are its inputs and outputs; a `.canvas` node's are its
signature (below). An edge binds when it joins a variable — a node with a role — and a workflow node,
or two workflow nodes; every other edge is drawn only.

| Edge | Means |
| --- | --- |
| variable → workflow | the input is bound to the variable |
| workflow → workflow | the input is bound to the output (`.children.<from>.outputs.<output>`) |
| workflow → variable | the output is ASSIGNED to the variable as soon as it has a value, and again whenever it changes (§4.3) — a write, with the child's address as `by` |

`toPort` names the input at the edge's workflow end, `fromPort` the output. A variable end never takes
a port: it has one value. Left out, a port is the end's only one on that side, else the one named like
the variable at the other end; an edge neither decides is a load error naming it. The board writes
the port whenever the node has more than one, so only hand-written files rely on names.

**Typing.** Every variable has a type and every port its declared one, and an edge is a binding like
any other, checked at load (§6.2): an edge whose types do not match is a load error naming it. A
workflow output that is not a string does not go into a text variable without a `schema` that says
what it is.

**The signature of a wired canvas.** A variable's `role` says what it is to the canvas: `"input"`
makes it one of the canvas's inputs, named and typed as the variable is, its node's value the
default; `"output"` makes it an output, the variable's value at the end; `"variable"` keeps it
internal, in neither. Called by another workflow, or placed as a node on another canvas, the canvas
takes its inputs and returns its outputs as any state does.

**A member's own role.** A variable inside a group variable is a field of the group's object, and
its role means there what it means on any node. An `input` member is itself an input: in a wired
canvas, one of the canvas's inputs, its node's value the default, filling its field when the canvas
starts; in a backed canvas, bound to the workflow's input of its name, its field read-only. An
`output` member is itself an output: in a wired canvas, the field's value at the end; in a backed
canvas, the workflow's output of its name, handed to its field as soon as it has a value (§4.3), its
field read-only. A `variable` member is a field and nothing more. The group's own role still governs
the group as a whole, so some pairs cannot work and are load errors naming the node: an `output`
member inside a group — at any depth — whose role is `input`, or an `input` member inside an `output`
group, would be two writers of one value; and in a backed canvas, an `input` member inside a group
that is the workflow's root variable has nowhere to write, since the workflow fills that variable. A
member with its group's own role is redundant, and allowed: both are in the signature, and the
member's value is its field of the group's — filled by the group's input, carried by the group's
output. An input is named once, and an output once: two nodes, top-level or member, giving one input
(or one output) its name is a load error naming both.

**The backing workflow.** With `"workflow": "<path>"`, the canvas state is that workflow with the
canvas mounted in its root scope:

- **Roles bind to the workflow's names, by kind.** An `input` node binds the workflow's input of its
  name (a script's parameter), read-only. An `output` node binds its output, read-only, drawn as soon
  as it has a value (§4.3 — when the workflow's own work is done, a script's return value included,
  or earlier where its binding resolves earlier). A `variable` node binds the variable of its name
  the workflow's root declares (a script's top-level `let`, a state's `vars`) when there is one, and
  otherwise declares a variable of the canvas's own, in the canvas's scope, and is drawn as one. No
  edge is needed: the name is the link. An `input` or `output` node naming something the workflow
  does not have as an input or an output is a load error naming the node.
- **Scopes.** The canvas's scope's prototype is the workflow root's, so an inline node reads and
  assigns the workflow's variables through the chain (§4.8), and a change from the workflow redraws
  the node (§8.3).
- **Typing.** A node bound to a workflow name has the workflow's type; a node whose type does not fit
  it is a load error, so renaming a variable in the workflow breaks the canvas at load, not silently.
- **The signature is the workflow's.** A backed canvas is called as its workflow is: its `input` and
  `output` nodes show the workflow's, and add none of their own.
- **Opening it** starts a run of the workflow, or takes up one, as for any run; the canvas's own
  workflow nodes run inside it as children. The run ends when a person closes the canvas, or stops
  the run; the canvas state's outputs are the workflow's as they are then.

**Running.** A canvas is translated into an hw state and runs as one; the engine adds nothing for it.
The translation makes two states of one file:

- **Called** — mounted by a workflow, or a node on another canvas — its `sequence` is the workflow
  nodes its outputs need, in dependency order (the order the edges' `needs` give). A cycle among them
  is a load error for a called canvas.
- **Opened** — by a person — its `sequence` is `[]`, and each workflow node has a rule entering it on
  `on_user_event('canvas.run', { node: '<id>' })`, so a person runs a node, and running it again is a
  new pass (§3.4). A node one of whose producers has never finished is refused, naming the producer.
  It stays open until a person closes it (`on_user_event('canvas.close')`), or the run is stopped.

A node runs as any state does: its transitions, waits and UI functions are its own. Where its
drawings appear is §8.4's.

**Drawing is not hw's.** Positions, sizes, colours, groups' layout (`layout`, `flex`), the view
(`viewport`) and how a page is drawn (`render`, `cards`) are kept by the canvas package of the app that
draws the canvas (mist-weaver-framework `canvas`). The loader ignores them, and changing them changes
no snapshot hash; neither does a variable's default, which is a value, not definition. A group's
rectangle matters to hw only where it holds variables, since that is a group variable's shape. The
snapshot hashes the graph: which nodes run, which variables exist and their types, which edges bind.

**As built (2026-12-12).** The text above is built. Where the implementation differs from it, or says
more than it:

- **What a canvas is read into.** `canvasStates(document, id, options)` turns the file into ordinary
  state documents, which `loadBundle` then loads like any other; a `.canvas` key in `loadBundle`'s
  files, or a `.canvas` file under `loadBundleFromDir`, goes through it. `loadBundle` reads every other
  file first, then each canvas, so a file node's workflow and a canvas's `workflow` are read for their
  ports and types (`options.stateOf`). A canvas another canvas names is read first; two that name each
  other read each other's ports off their edges.
- **Called or opened.** `LoadBundleOptions.openCanvas: true` reads the ROOT canvas as opened; without
  it, and always for a canvas that is mounted (by a state, or as a file node on another canvas), a
  canvas is read as called. `canvasStates` takes the same choice as `mode: "called" | "opened"`,
  `"called"` by default.
- **Only the flat format.** A canvas is read as it is; nothing is rewritten first. Unknown keys and node
  types are kept in the document and bind nothing; a wired canvas's signature comes only from `role`.
- **Variables.** Each top-level variable is a `vars` entry whose `default` is its node's value, marked
  `fileValue` so it stays out of the snapshot hash. A text node with a `schema` that is not a string's
  is parsed as JSON; empty text gives no default, and text that does not parse is a load error. A file
  node's media type is read off its extension (`mediaTypeOf`), its type is `CANVAS_FILE_SCHEMA`. A
  file node with a role is a variable even when its file is a workflow, and a text node with a role
  is its text even when that is one fenced workflow. A name must be an identifier, and `canvas` is the
  document's. A `role` other than the three is a load error; without one, `name` is not read at all.
  hw exports the roles as `CANVAS_ROLES` (`CanvasRole`, `isCanvasRole`).
- **Groups.** A variable sits in the smallest group WITH A ROLE whose rectangle holds its own (a
  group, in a strictly larger one), and is then a field of the group's value, not a variable of its
  own. A group's type is an object of its members' types unless it carries a `schema`. A group with
  no role is layout only. An edge from a member binds
  `.vars.<group>.<member>`; one into a member assigns that field (`ChildAssign.path`, new: the object
  is copied with the field set, and the copy assigned). `canvasVariableNodes(document)` lists each
  variable node with its path, for a board drawing values over nodes.
- **Members with a role of their own.** Wired, an `input` member is `inputs.<name>` (its default the
  node's, `fileValue`), and its group's variable carries `boundFields` (new, `VarDecl.boundFields`,
  for any file-held default: `[{ path, binding }]`, fields computed at entry over the file's value —
  here `.inputs.<name>` at the member's path; the file's value stays out of the snapshot hash, the
  bindings are hashed); an `output` member is `outputs.<name>` bound to `.vars.<group>.<path>`, and a
  called canvas runs what writes the group. Backed, an `input` member is a board input wired from the
  workflow's, as a top-level one is, filling its field through the same `boundFields`; an `output`
  member is an `attach.assigns` entry with its `path` — into the workflow's root variable, too, when
  the group is that. Either field is named in its group's `variables` entry as `readOnlyFields` (new,
  `CanvasVariableDecl.readOnlyFields`, paths inside the group's value), which the hub hands the
  drawing and refuses a change to. An edge from a workflow node into such a field — or into a group or
  member that holds it — is a load error. Inside a group with the member's own role, a backed member
  is only checked against the workflow (it must have that input or output, of a type that fits).
- **Ports.** A port is inferred from the node's document: an inline `hw`/`hw-yaml` node's
  `inputs`/`outputs`, a script node's compiled root, a file node's state when it is loaded beside the
  canvas. Between two workflow nodes either side may be inferred from the port named on, or inferred
  for, the other. A node whose document cannot be read (a file node's state not in the bundle) must
  have its ports written, and an edge that leaves one out is a load error saying so. An edge into an
  input already wired, or wired again by the node's `inputs`, is a load error.
- **Typing.** An edge's types are checked as the canvas is read, wherever both ends declare one: a
  variable into an input, an output into an input, an output into a variable. An output's type that
  is not declared (an inline node computing it) is not checked there. `validateBundle` also checks
  every `assigns` (new, for any state): the child's output type must fit the variable's, or the
  field's. `ChildAssign.text`, which wrote a non-string as JSON text, is gone.
- **Called.** The `sequence` is the workflow nodes that write an output variable, and those they read
  from — an edge between them, or a variable one assigns and the other reads — in dependency order;
  a node nothing an output needs is not run, and a canvas with no output runs nothing. A cycle is a
  load error naming it. A called canvas has no operation (it draws nothing), and its children are not
  async; the `needs` an opened canvas uses are dropped, since the order already holds them.
- **Opened.** As in the design: `render_canvas` as the operation (§8.4), `sequence: []`, each node
  mounted `async: true` with the rule `on_user_event('canvas.run', { node: '<id>' })`, and a wired
  producer becoming the mount's `needs`; then a last rule, `close`:
  `on_user_event('canvas.close')` → `terminate.success` (`CANVAS_CLOSE_EVENT`, new). Without it a
  canvas with no workflow node listened for nothing and ended at once — and a backing workflow with
  it. `on_user_event` must be registered as a LISTENING deferred function (`deferred: true, listens:
  true`): that is what keeps the canvas waiting for the next "Run", since `render_canvas` answers at
  once. Several nodes may run at once. A node one of whose `needs`
  has no successful record is refused: `instance.blocked` names the producer and the canvas goes on
  listening.
- **Inline nodes are enclosed by the canvas** through a new mount flag, `ChildDecl.encloses: true`: a
  mount that is part of its parent's definition whatever the ids say. The canvas writes it on every
  inline node, which is what lets a backed canvas's nodes (under `<id>/$canvas`) see its scope.
- **The backing workflow — the engine shape.** A backed canvas `<id>` is a state that mounts the
  workflow as `children.workflow`, with the workflow's inputs as its own (optional where the
  workflow's have a default or binding) wired straight through, its outputs bound to
  `.children.workflow.output.<name>`, and `sequence: ["workflow"]`. Opened, that mount carries
  `attach: { state: "<id>/$canvas", inputs }` (new, `ChildDecl.attach`). The loader then loads a variant
  of the workflow with one more child, `$attached` (`ATTACHED_CHILD`), mounted `async` and
  `encloses`, listed in `LoadedState.attached`; the engine enters an attached child as the instance
  starts, before its operation, without moving the cursor, and the instance ends when it and the rest
  of its work have. The board `<id>/$canvas` holds `canvas`, the canvas's own variables, its inline
  nodes and its run rules, and draws itself; its scope's prototype is the workflow root's. A
  `variable` node named like a root variable of the workflow declares nothing and reads and writes
  the workflow's. An `input` node is a read-only variable of the board (`const`, default
  `.inputs.<name>`, wired from the workflow's inputs). An `output` node is a read-only board variable (`const`) that
  holds the node's default until the output has a value: the mount's `attach.assigns` (new,
  `LoadedState.attachedAssigns` on the variant) hands each output to it as it resolves and again when
  it changes (§4.3), by the workflow's address — the one write a `const` takes (`VarScope.assign`'s
  `overConst`, the engine's alone). The workflow's outputs are still the canvas state's, computed
  when the workflow ends, and an opened workflow ends only when its board does — when a person
  closes it or the run is stopped. An edge assigning a workflow input or output is a load error.
  Called, a backed canvas is the wrapper alone: its own nodes are a person's, and are not loaded.
- **A node that fails ends the canvas.** It is an unhandled child failure (§3.3) like any other.
- **`hw-ts` and `hw-tsx` compile as scripts**, as built on 2026-12-11 and still true: through the script
  compiler (`canvasScriptCompiler`), which `loadBundleFromDir` builds itself when a canvas has one and
  `loadBundle` takes as `compileScript`; without one, either is a load error. An `hw-tsx` node compiles
  as the `.tsx` script it is (SCRIPTS.md §19), from `<canvas dir>/<canvas id>/<node id>.tsx`; its text
  is code, so it is in the snapshot hash.
- **The snapshot hash** leaves out `canvas`'s default, every variable node's default and every input
  default a node holds (`fileValue` on a var, on an input, and on its `SlotMeta`).

**Superseded (2026-12-12).** A variable is marked by its role, not its name. Gone: a node of any type
made a variable by `name` alone (and a named file node a reference, a named fenced text node a load
error); a backed canvas refusing `role`, and binding a node to whichever of its workflow's root
variables, inputs or outputs had its name, in that order. Built first the same day and gone since:
`input` and `output` refused on a member of a group variable ("put it on the group").

**Superseded (2026-12-11).** Gone with the earlier design: text-node variables as views into `canvas`
(`VarDecl.view`, `canvasVarStore`, `VfsWriter`, `VarStore.keeps`), output values written as JSON
text, a called canvas that ran nothing, and every wrapped key — a file is read only in the flat format
above.

## 6. Transition Expressions

Expressions use a small language with JavaScript evaluation semantics:
equality, comparison, and truthiness behave exactly as in JavaScript. One
deviation: property access on `undefined` or missing values yields `undefined`
instead of throwing (implicit optional chaining), so `children.x.outputs.y` is
safely `undefined` when `x` has never started.

References to a child that has started but not yet finished are pending, not
`undefined`: a transition using a pending reference is skipped for that
evaluation round, and input wiring using one waits for it to resolve
(Section 10.4).

The same language is used for transition conditions (`when`), for `{ "$expr": … }` binding leaves
(§4.2), and for `{{…}}` interpolation in prompt templates. It is no longer the wiring default:
ordinary data references are structured bindings, not expression strings, so the DSL survives only
where a computation is genuinely needed.

The expression language should support:

- Literals.
- Identifiers.
- Property access.
- Parentheses.
- Unary `!`.
- Binary comparison operators.
- Boolean operators.
- Conditional (ternary) expressions.
- Numeric comparisons.
- String comparisons.
- `.length` for arrays and strings.
- Calls — `name(args)`, where `name` resolves along the search path (§7.5), and `e(args)`, where
  `e` is ANY expression of callable type: a `function`- or `prompt`-kind input, a field of the
  state, an uncalled reference that was passed in. The signature the arguments bind against is the
  callee's declaration in the first case and the value's type in the second (§6.2); the argument
  rules (§6.3) are the same for both.
- Object literals — `{ to_state: 'deploy', urgent: .inputs.severity > 2 }`. Keys are bare
  identifiers or quoted strings, never computed (`get(o, k)` is the spelling for a computed read);
  values are full expressions. The aggregate literal, standing beside the scalar ones — its use is
  an OPTIONS BAG at a call site, where naming what an argument means beats counting positions, and
  where a call whose options grow renumbers nobody.
- Array literals — `['push_main', 'nightly']`, a trailing comma allowed. Sugar for `append` folded
  over the items, so nothing downstream needs a case for it.
- Arrow lambdas — `(t) => t.name`, `t => …` — which only a load-time `$ref` expression applies
  (§5.4). A run-time callee is an operation named along the search path, so lowering refuses a
  lambda anywhere else.

**Receiver calls.** `recv.name(args)` is sugar for `name(recv, args)` and lowers to the same tree,
as `xs[i]` already lowers to `at(xs, i)` — so `.any.map('remaining').indexOf(max)` is
`indexOf(map(.any, 'remaining'), max)`. It applies when `recv` is a RUNTIME value — a leading-dot
read, or a call's result — and `name` is an operation. A bare `confidence.score(…)` stays a module
symbol (a bare dotted path is one name), and `.inputs.f(x)` stays a call of a callable VALUE when the
declared type of `.inputs` has a property `f`. `includes` is JavaScript's spelling of `contains`, so
`['a', 'b'].includes(x)` reads as written.

Two builtin spellings make that read as written: `map(xs, 'key')` with a STRING plucks the property
off each element (it is `pluck(xs, 'key')`), and `indexOf(xs, v)` answers where `v` is (`-1` for
nowhere) — with `indexOf(xs, op)` meaning `indexOf(xs, op(xs))`, so `indexOf(xs, max)` is where the
largest sits. `max`/`min` accordingly take two numbers or ONE list.

Supported operators:

```text
==
!=
===
!==
<
<=
>
>=
&&
||
!
?:
```

The expression language is CLOSED — it has no way to reach anything the host did not put in front
of it. It must not support:

- Arbitrary JavaScript execution.
- Imports.
- Mutation.
- Loops.
- Filesystem access.
- Network access.

⚠️ **"No function calls" and "no async execution" no longer hold, and were the wrong line to draw.**
An expression may CALL an operation resolved along the search path (EXPRESSIONS.md §3) — which is
not an escape from the sandbox but the opposite: the callee is a document or a registered function
the host chose to make available, resolved by name, exactly like the built-in operators it is
indistinguishable from. What purity buys — no ambient authority, no mutation, no way to name
something that was not offered — is preserved by that resolution rule and not by the absence of
parentheses.

A call may also WAIT (§3.3, "A guard that WAITS stops the list"). The expression itself stays
synchronous: it resolves to `PENDING` and is re-resolved in a later round, which is the same
protocol a reference to a running child already follows. Nothing in the language awaits anything.

**A call runs only if evaluation reaches it.** `?:` evaluates its test and then ONE branch; `&&`
evaluates its right side only when the left is truthy, `||` only when the left is falsy, and
`coalesce(a, b)` (the language's `??`) evaluates `b` only when `a` is `null` or `undefined`. That
holds for what the engine RUNS, not only for the value it computes: in a guard, a wire, an output, a
field or an operation's argument, a call — or a `map`/`filter`/`flatMap`/`reduce` application — in
a branch not taken is never dispatched and never recorded, so `.inputs.risky ?
confirm(.inputs.request) : 'allow'` asks only when `.inputs.risky` holds. Static checks
(§6.2) still read every branch: a call in a branch not taken is checked against its callee all the
same.

A callee may also be a **user's own js/ts module** (§7.5), which genuinely does step outside the
closure above: it can import, mutate, and reach the filesystem. That is not an exception smuggled
into this section but a different guarantee, made elsewhere and by different means. The language
stays closed because nothing it can *name* is unvetted — a module runs only when its content hash
carries an approval, and only from the frozen copy taken before the run started (§7.5.5). Purity is
preserved for expressions; for modules, provenance replaces it.

### 6.1 Expression Context

Expressions may read from a controlled context. The namespaces split by **role**.

The **ref vocabulary** — the data namespaces authored bindings address. They are readable from
`{ "$expr": … }` leaves and from guards too, since an expr leaf is itself a producer over the same
data:

```text
inputs.*
outputs.*
children.<id>.outputs.*
children.<id>.outcome
children.<id>.inputs.*
children.<id>.failure
operation.*
children.<id>.operation.*
artifacts.*
vars.*
```

`vars.<name>` reads a variable (§4.8) through the instance's scope: the nearest declaration of
`<name>` in the same workflow, resolved at load. An expression reads variables and never assigns them
— the language has no mutation; a variable is written by a script's code, an edge that assigns an
output (§5.5), or a host (§8.3) — and each read is recorded, by key and version, on the binding's
`value.settled`.

> **Status: BUILT (2026-12-11)** with §4.8. A use nothing in scope declares is a load error; `vars`
> is typed closed, each name by its declaration's schema. Reads are recorded on `value.settled` for a
> computed field and on `operation.completed` for an operation's input bindings — not for a guard, or
> for a binding with no record of its own (§4.8, **As built**).

`children.<id>.inputs` is what the child was ENTERED with, and `children.<id>.failure` how it failed
(`{ classification, reason }`, absent on success). A failed child publishes no outputs, so a rule that
handles its failure and carries on — a compiled script's `catch` (§7.6) is the first — reads the state of
things from what the child was handed rather than from what it never produced.

`operation.*` is the state's **own** call as an addressable node, which is what makes engine metadata
reachable without going through the events journal. It is a namespace rather than a child on purpose:
a child would perturb the instance tree and make `run.cursor` / `run.position` / `sequence`
ambiguous. Its shape is a **typed union** — a common core on every kind plus llm-only extras — so
`operation.output.session` on a `ui` operation is a load-time authoring error rather than a runtime
`undefined`:

| Field | Kinds | Notes |
| --- | --- | --- |
| `outcome` | all | `success` \| `error` \| `timeout` \| `canceled`; mirrors `children.<id>.outcome` |
| `usage` | all | the measurement record, passed through rather than re-shaped |
| `cost` | all | USD — lifted out of `usage` because it is the field asked for by name, and a *failed* call still spends money and still reports it |
| `model` | all | the model the call was actually made with, post-resolution |
| `outputs.session` | prompt only | a `SessionRef` — `{ id }`, plus `end`, which is another `SessionRef` |

A state whose operation is a LIST (§7.1d) has one such node per call, and `operation` is the array
of them: `.operation[1].output` is what the second call returned, `.operation[1].model` the model it
ran on. The array also answers for the list as a whole, the way `.children.<key>` is the array of its
passes that also answers as its last one:

| On the list | Is |
| --- | --- |
| `.operation.output` | the array of the calls' results, in list order — `[r0, r1, …]` |
| `.operation.outcome` | the first call's outcome that is not `success`, else `success` |
| `.operation.cost` | the sum of the calls' costs |

`usage` and `model` are per call only: a list has no one model, and a sum of measurement records is a
record nobody measured.

`provider` and `attempts` are **absent on purpose**. Neither reaches the engine's seam today — they
are things an executor knows and does not report — so declaring them would hand the lint a field it
could never resolve and every author a value that is always `undefined`.

The ref schema is closed (`additionalProperties: false`), which is what makes
`operation.output.session.position` — a plausible thing to reach for, given how the notation reads —
a lint error rather than a runtime `undefined`. A ref is opaque, and the schema says so.

**`operation.output.session` is the END position.** A call appends *at* a position but does not know
its end until the provider resolves, so the end marker is the only value that can exist when the
engine reads it — and it is what a consumer actually wants ("append after me", "fork after me").
There is deliberately no start marker: recovery after an error does not need one, since instance-scoped
resolution (§4.7) forks from the right place on its own.

**`operation.output.session.end` is the same conversation with no position.** The two are what an
author chooses between when they wire a conversation into a later state's `session`:

| Written | Means | When the conversation moved on in between |
| --- | --- | --- |
| `.operation.output.session` | continue from exactly the point this call ended at | branches, so the later state never silently inherits turns it was not shown |
| `.operation.output.session.end` | continue from wherever the conversation has got to | appends after them — three states in a row are one thread, not a fork each |

A conversation reaches a later state as DATA — the parent wires the ref into the consumer's input, and
the consumer names that input as its session — so the choice is made at the point of wiring:

```json
{
  "children": {
    "plan": { "state": "feature/plan" },
    "refine": {
      "state": "feature/refine",
      "inputs": { "thread": ".children.plan.operation.output.session.end" }
    },
    "explore_risks": {
      "state": "feature/explore",
      "inputs": { "thread": ".children.plan.operation.output.session" }
    },
    "explore_cost": {
      "state": "feature/explore",
      "inputs": { "thread": ".children.plan.operation.output.session" }
    }
  },
  "sequence": ["plan", "refine", "explore_risks", "explore_cost"]
}
```

Each consumer declares `"session": { "$expr": ".inputs.thread" }`. `refine` CONTINUES the planning
thread — `.end` resolves at the head, so it appends after `plan` and would append after anything else
that had spoken since. The two `explore_*` children wire the POSITION instead, and `refine` has since
claimed it: each branches from the point immediately after `plan`, so each sees `plan`'s turn and
neither sees `refine`'s or the other's. One primitive does both jobs, and the ref that was wired is
what decides which.

`end` is the ONE property a ref carries beyond `id`, and it is a real value, materialized when the
node is published — not a marker interpreted at the consuming site. So it survives a spread, a
round-trip through JSON, and the events journal, and it is an ordinary `SessionRef` everywhere
downstream. There is no `.end.end`: `end` is already unpositioned, so a second hop is a lint error.

A plain session **name** already behaves as `end` does — a name is unpositioned by construction — so
this distinction only arises where a conversation reaches a state as data.

Note the granularity. **Authored forking is per-operation**: one agentic call that appends forty
entries cannot be branched at entry twenty from a workflow. A store may address finer positions so a
human can scrub a transcript in a UI, but the expression language exposes operation boundaries only.
`{}` before the operation has run, so a guard reading it early sees absence rather than an error.

The **guard-only scalars** — control-flow state, never addressable by a reference binding,
reachable only from `when` guards and `{ "$expr": … }` leaves:

```text
run.iteration
run.cursor
run.position
limits.max_iterations
limits.timeout
```

There is no `function.*` namespace. A function operation's result is an ordinary state output, so
guards read `outputs.*` and `children.<id>.outputs.*` uniformly.

The **state's own fields** — every top-level field of the document is a root under its own name.
This is why data lives under `inputs.*` rather than at the top, and why the namespaces above are
spelled the way they are: the top level was always reserved for the document's fields, and
`limits.*` was already one of them.

```text
title
label
description
limits.*
operation.<field>       the effective operation's AUTHORED fields: config, input, function,
                        prompt, session, tools, …
environment.<field>     the resolved environment layer
```

These read a field's SETTLED value (§5.3), so a reference from one field to another is a dependency
edge: `.operation.config.model` reading `.title` waits for the title. `operation.*` therefore
carries two things under one root — the authored fields above and the call's RESULT node
(`outcome`, `usage`, `cost`, `model`, `outputs.session`) described earlier. The key sets do not
overlap, so `.operation.config.model` is the model the field resolved to and `.operation.model` is
the model the call was actually made with: the same value once the call has run, and only the
first exists before it.

A reference whose root is not one of these namespaces is a validation error, as is a reference to
an undeclared input, output, child, or field.

### 6.2 Static Validation

A workflow is validated before it is accepted for execution. Errors block execution; warnings do
not. Beyond the structural checks (a child naming an unknown state, a required child input left
unwired, a duplicate `sequence` entry, a transition target that is neither a declared child nor a
`terminate.*` outcome, an unknown slot `kind`), three checks make the wiring itself type-safe.

**Binding compatibility.** Every binding is checked against the schema of the slot it fills:
`isSubschema(producer, consumer)` — "is every value the producer can emit necessarily valid for
this consumer?". The producer's schema is read from what the binding lowers to:

- a `{ "text" }` / `{ "json" }` literal — the exact value, as a `const`-constrained schema, so a
  literal satisfies an `enum`-constrained consumer;
- a producer edge on a declared child — that child's declared outputs as one object schema
  (each output's own schema, required unless it is `optional` or has a `default`);
- `{ "child", "output" }` — the named property's schema; selecting an output the child does not
  declare is an error;
- `{ "input" }` — the declared slot's own schema;
- `{ "$expr" }` — the inferred result type (below);
- `{ "artifact" }` / `{ "conversation" }` — session-owned resources whose contents are known only
  at run time, so the check defers to run-time validation.

An unconstrained consumer slot accepts anything and is skipped. Compatibility is sound structural
subtyping (object width honoring `additionalProperties: false`, `required` coverage, `integer` ⊆
`number`, `enum`/`const` ⊆) and **conservative** otherwise: an unmodeled keyword or a union
rejects with a precise reason rather than passing silently.

**An output's schema is optional, and an undeclared one is INFERRED from its binding.** A declared
schema constrains twice — the binding filling the slot is checked against it, and so is every
consumer reading it. Declaring none must not therefore mean "the top type": a schema every value
satisfies is one no typed consumer accepts, so an undeclared output would be unwirable into
anything typed, and the error would be reported against the parent, about a slot the parent did not
write — making the declaration mandatory wherever the value was actually used. So an output with a
binding and no schema takes the producer type of that binding, computed by the same rule as above,
in the declaring state's own scope. An output with NO binding is filled by the operation, whose
result is not statically typed, and stays unconstrained — genuinely unknown rather than merely
undeclared. Inference is cut off at a state already being inferred, so a child that mounts an
ancestor terminates rather than looping.

**Expression typing.** Every `when` guard and every `{ "$expr": … }` leaf is type-inferred against
the namespaces of §6.1: member access projects property schemas, comparison and `!` yield boolean,
`&&`/`||` and `?:` yield the join of their branches, and a literal infers to its exact value — so
`cond ? 'complete' : 'blocked'` infers as the enum `["complete", "blocked"]` and satisfies an
enum-constrained slot instead of widening to `string`. A guard **must infer to boolean**: this is
strict, with no truthiness coercion, so a `when` that infers to a number is a validation error
rather than a falsy surprise at run time. A `schema` declared on an `{ "$expr" }` leaf is an
*assertion*, checked against the inferred type; it is not the only source of typing.

**A call is checked against its callee's slots.** The callee declares them — a document's `input`, a
TypeScript parameter list, a registry entry's signature — so both directions are answerable and both
are answered:

- an argument past the last slot is an **error**. It used to be dropped silently, which was tolerable
  while slots came from a document written by hand beside the call and is not now that a signature
  can change under a call site that still type-checks;
- a parameter the callee has no slot for is an error, and a **required** slot nothing will fill is an
  error. "Nothing will fill it" is the precise question: a state's operation is dispatched with
  `{ …the state's resolved inputs, …the operation's bound slots }`, so a state whose declared input
  shares the slot's name fills it with nothing wired, while an expression's call has no enclosing
  instance to draw from and its arguments are all it gets.

**A call THROUGH a value is checked against the value's signature.** `.inputs.reviewer(.inputs.doc)`
binds its arguments to the `input` slots the `reviewer` slot's schema declares and types to its
`output`, by the rules above — the slot's signature (§4.1) stands where a resolved declaration would.
A callable slot that declares no signature constrains nothing, and a call through it infers to the
unconstrained type: the degradation §7.5.2 already defines for a `.js` module, reported as a warning
naming the slot, never silently.

**Callable subtyping.** A producer signature P satisfies a consumer signature C when:

- every slot C declares is one P accepts, with C's schema a subschema of P's — an argument the
  consumer will pass must be one the producer takes, so inputs are CONTRAVARIANT;
- every slot P REQUIRES is one C declares — the consumer must be able to fill it;
- P's output is a subschema of C's — outputs are COVARIANT.

A consumer with no `input` asks nothing of the producer's parameters, and one with no `output`
accepts any return. An uncalled reference infers to the signature it resolved to, so passing
`classify` where a `function` slot expects a text-to-label callable is checked at load — and so is
`"function": { "$expr": ".inputs.reviewer" }` (§7.1), where the consumer is the operation itself.

A callee that declares no slots constrains nothing, which is what an implementation registered
without a signature has always meant.

**Reachability.** The *type* of a producer edge is always statically known; whether the producer
has *run* by the time the edge is resolved is a control-flow property, settled by definite-assignment
analysis over `sequence` and `transitions`. The rule is strict: a reference to a child not proven
to have run on every path reaching its evaluation point is an **error**, so an absent value never
propagates silently. Reading a child's outputs from an expression carries the same obligation as
wiring it.

- Members of `sequence` are proven, in order.
- An `async` sequence member is also proven: async means "started but not awaited", so its outputs
  may be *pending* at read time — and pending is a run-time park (the dataflow join, §10.4), not a
  permanently-missing value. The engine parks the consumer until the producer resolves.
- A child reachable only through a conditional transition is **not** proven.
- A **standing** rule (§3.3) is outside the proof, both ways. It pre-empts nothing: a run nobody moves
  follows the workflow as if the rule were not there, so what `sequence` proved before the rule was
  written it still proves. And a child entered *only* by standing rules — off the spine, named by no
  ordinary rule — is entered because somebody sent the run there, so its wires are typed and not held
  to the proof: the host settles its inputs at the move, and a wire that still resolves to nothing
  blocks the entry with the input named, as it does for the target of any directed transition.
- `optional: true` or a `default` on the *consuming* slot is the explicit opt-out: both declare
  that an absent value is acceptable here.

The analysis is deliberately conservative: it proves ordered sequences and refuses everything else.

A guard that cannot be LOWERED is an error too, and it is worth stating separately because it is not
a parse failure. Resolving a callee needs the search path, the referring state and a filesystem, so it
happens at load; the loader carries the verdict as data rather than throwing, so one bad guard cannot
hide the rest of a workflow's mistakes. The engine then SKIPS a transition carrying that verdict —
reading an unresolvable guard as unconditional would be the worst available interpretation of a typo
— which makes reporting it mandatory rather than a nicety. Unreported, a mistyped callee produced a
workflow with one fewer rule and said nothing anywhere.

Warnings, which do not block execution, cover the cases that are suspicious rather than wrong: a
child state that is not a descendant path of its parent (legal, so shared library states stay
expressible), a transition back into a `sequence` member with neither `limits.max_iterations` nor a
`run.iteration` guard, a prompt operation with neither a template nor a skill, and a state that
declares no operation, no children **and no bound output**.

That last one takes all three. An output with a binding is resolved when the state terminates
(§3.7), so a state whose outputs bind is a pure computation — it has no operation and no children
*because* it needs neither, and terminating immediately is precisely what it is for. Warning on that
shape made the message unreadable in the workflows that lean on it: a scoring state over signals
already in the run, or an arithmetic verdict over its inputs.

Static validation cannot settle values, only types. Run-time validation of actual values against
declared schemas (a nondeterministic producer can emit anything) remains at every boundary.

### 6.3 Arguments: counted, or named

A call binds its arguments to the callee's declared `input` slots. There are two ways to say which
slot an argument fills, and they mix freely in one argument list:

```text
positional   review(doc, 'strict')
             The i-th argument fills the i-th slot, in the callee's own declared order.

named        review(...{ document: doc, mode: 'strict' })
             The keys of the spread name the slots. Order is irrelevant, and a call whose
             options grow renumbers nobody.
```

A spread's operand is a full expression — `...{ a: .inputs.x }`, `...opts`, `...load_config()`. What
it must be is an object whose type is STATICALLY COMPUTABLE, because binding is static: an argument
that fills no slot is the mistake the whole form has to keep visible, and nothing can catch it if
nobody can say which slots were filled.

"Computable" is a question about the TYPE, not about how much the type constrains. `{"properties":
{"a": {}}}` is fully typable — it declares one property whose type is the unconstrained one — and is
a perfectly good spread operand. What is refused is a type that declares no properties at all, since
then nothing names the slots being filled.

Each property's type is then checked against the slot it fills by the rule §6.2 already gives for an
inferred type meeting a declared one: an unconstrained type is unknown rather than wrong, and
passes.

That requirement is checked in one of two places, and the difference is worth understanding because
it is the only difference:

- **Written out** (`...{ mode: 'plan' }`), the keys are in the source, so the call binds at LOAD.
  A key the callee has no slot for, or a slot filled twice, fails there.
- **Any other operand** (`...opts`), the keys are in the operand's TYPE — computed against a scope
  built from the whole loaded workflow, which does not exist while the call is being lowered. So the
  argument rides on the operation unexpanded, the VALIDATOR checks it under exactly the rules above,
  and the resolver expands it into the slots at dispatch. An operand whose type declares no
  properties is a validation error, not an unchecked bind.

Filling one slot twice is refused whichever pair of forms did it — two spreads naming the same key,
a spread naming what a position already filled, or a call and an `args` block disagreeing (§7.1).

## 7. Operations and the Execution Environment

### 7.1 The Operation and Its Environment

A state declares at most one `operation`, of one of two kinds.

**`kind` is optional.** A prompt operation carries a `prompt`; a function operation names a
`function`. Those are disjoint, so the discriminator restated what the fields already said and the
only thing it could add was a way to be wrong. Writing it is still allowed, and it still settles the
one shape the fields cannot — a block naming both, which is refused unless `kind` says which it
means. A block naming NEITHER is incomplete, not ambiguous: it inherits its operation from an
ancestor's `environment` (§7.1a), or it is an error.

The kind is read per LAYER, which is what makes the inheritance chain behave. An `environment`
supplying only `model` and `tools` declares no kind and belongs to whatever inherits it; one
carrying a `prompt` is prompt-shaped, and a child that names a `function` is CHANGING the kind — so
the ancestor's prompt and its model configuration are dropped rather than handed to a gate as if the
author had written them there.

A **prompt operation** is one structured model call:

```text
kind        "prompt" — optional; a `prompt` already says so.
prompt      { "template": "…" }, { "skill": "<name>" } or { "$expr": "…" } — exactly one. All
            render with {{.inputs.*}} interpolation; a skill resolves through registry.skills, and
            an expr yields a prompt-kind value (§4.1) — a skill passed by value.
system      Optional system prompt.
config      The model-configuration surface (model, sampling, configRef, …).
input       Slots (§4.1) feeding the call; a bound slot is resolved before the call runs. The op's
            resolved inputs ARE the template's {{.inputs.*}} scope, so a render variable (e.g. a
            skill invocation's arguments) is just a bound input.
output      The operation's output slot. Defaults to one object slot built from the state's
            declared outputs — which is what a `{ "child", "output" }` binding projects against.
```

A **function operation** invokes a registered function:

```text
kind        "function" — optional; a `function` already says so.
function    A callee name, resolved along the search `path` like any other (§7.5) — or that name
            APPLIED: `"function": "show_prompt(.inputs.doc, ...{ mode: 'plan' })"` — or a binding
            whose value is a function-kind callable (§4.1): `{ "$expr": ".inputs.reviewer" }`.
args        The authored arguments, bound to the call's input slots BY NAME. Shorthand for `input`
            where the value is a constant and there is nothing to say about its type; a slot the
            author declared in `input` wins. They used to arrive as one blob in a slot called
            `config`, because a registered function had no way to declare named parameters and
            there were no slots to bind to — there are now (§7.5.2), and an impl reads `inputs.mode`.
input       Slots feeding the call.
output      As above — and optional, because a resolved callee already says what it returns.
```

**`function` may be written applied.** `{"function": "review", "args": {"mode": "plan"}}` and
`{"function": "review(...{ mode: 'plan' })"}` are one operation written two ways. The second is
parsed with the expression parser, so a call in a `function` field and a call in a binding are the
same grammar with the same argument rules (§6.3) — there is no second dialect to keep in step. The
form is available wherever `function` is written: a state's `operation`, an ancestor's
`environment`, and a callee document alike.

Three consequences follow from it being the same call:

- Arguments are expressions, so `review(.inputs.doc)` reads this state's data exactly as the same
  text does inside a binding.
- A positional argument needs a callee whose positions something declared. Naming one that resolves
  nowhere is an error rather than a warning — unlike the bare-name case below, since there is no
  signature to give a position meaning. Named arguments carry their own meaning and stay a warning.
- `args` and an applied `function` may both be present. Saying the same thing twice is ordinary —
  an inherited call and a nearer `args` routinely restate one value — and saying two different
  things about one slot in one block is an error, because neither half is the more specific
  statement and so neither can win.

**`function` and `prompt` may be bound.** `"function": { "$expr": ".inputs.reviewer" }` runs
whatever callable the input carries; `"prompt": { "$expr": ".inputs.instructions" }` renders a
prompt-kind value — a skill passed by value — under this state's `config` and `system`, so `expr`
stands beside `template` and `skill` as the third of the exactly-one forms. Each is a value position
like any other (§5.3), typed by the signature the expression infers to (§4.1): the operation's output
and its argument slots are checked at load exactly as they are for a name, and a value whose slot
declares no signature degrades to the unconstrained type with a warning (§6.2). What a bound value
cannot do is change the KIND. The field it is bound to says whether this is a prompt or a function
operation, and a callable of the other kind there is a type error, not a reinterpretation.

**What a call returns is the callee's to say.** A state that declares no `output`/`outputs` takes
the callee's, read off a module's return type, a document's `outputs`, or a registry entry's
signature. A state that declares one is making an assertion about that same value, and it must
NARROW: `{"type": "string"}` against a callee's `{"type": ["string", "null"]}` is a state saying it
knows more about this call site than the signature does, which is legitimate and checkable, while
contradicting it is an error. It used to be silent — the declaration simply replaced the callee's, so
a call typed against a value it could never produce validated clean and every consumer downstream was
checked against fiction. A side that declared nothing has said nothing to disagree with.

**The registry is a CONTRIBUTOR on the search path**, spelled `$REGISTRY` where a workflow wants to
say where it sits. Resolving a callee is therefore one walk over uniform contributors — a document, a
js/ts symbol, a registered entry — and which one answers is decided by position:

```text
path         ["./ops", "$INHERITED"]        the registry is appended, so ./ops/review.json wins
path         ["$REGISTRY", "$INHERITED"]    the registered `review` wins
```

Omitting `$REGISTRY` puts it last, which is the precedence host-shipped documents used to have and
for the same reason: what the host provides is a default, not a reservation. A path is a list of
places an author knows about, and the registry is not one of those — a workflow writing
`"path": ["./ops"]` is saying where ITS documents live, not renouncing `claude-code`.

This is what collapses the last separate namespace. `operation.function` used to mean "a name in
`registry.functions`" and nothing else: it did not search, so a state's own call was the one call in
the system that could not reach a document or a module, and a host that wanted its function callable
from an expression had to ship an operation DOCUMENT alongside the implementation — because
registering the implementation said what it does and nothing about how it is called. An entry
declares its own named, typed parameters now (§7.5.2), so `review(doc)` and `"function": "review"`
reach the same declaration by the same route.

**What a state adds to the callee it names.** The callee's slot carries the TYPE; the caller's
carries the VALUE. A state's `input` slot of the same name overrides only what it restates, so a
caller cannot quietly re-type a parameter it does not own, and an `args` key the callee has no slot
for is an error — an argument nothing reads, which is exactly what the old `config` blob made
unaskable. A callee that declared no slots has said nothing to disagree with, so nothing is checked
against it. A name that resolves nowhere keeps its older meaning: a bare ref the engine looks up at
dispatch, and the validator warns about rather than refusing, since a state the run never enters
never needs its function.

**There is no separate runtime concept.** A delegated agent runtime (`claude-code`, and future
adapters) is a plain function operation naming a registered adapter. So are sub-workflows,
composite units, interactive UI components, and pure host transforms — one op shape for all of
them. What distinguishes them is the **capabilities of the resolved registry entry**
(`mutatesWorkspace`, `memoizable`, `policyEnforcement`, …), never the shape of the operation. The
`llm` runtime is not one of these entries: a prompt operation is dispatched to an injected prompt
`Executor` instead, which is the same seam every other executor implements.

Adapters are therefore still adapters with capabilities, not interchangeable strings: a bare model
call and a file-editing agent differ in what they can do. See [DESIGN.md](DESIGN.md) §4.4 for the
composed-vs-delegated distinction.

Everything about *how* an operation runs — as opposed to what it is — is written in the operation
alongside the rest, because each of these is a per-CALL decision:

```text
session       The conversation this call joins (DESIGN.md §1.6, and §7.1b below for the
              full grammar). A NAME shares an append-only stream by declaration, and is
              qualified by the SCOPE it was written in; {"$join": …} takes an ancestor's
              declaration without naming it; {"$expr": …} names an exact position computed
              at run time, normally from `operation.output.session` — or its `.end`, the
              same conversation with no position, which continues the thread rather than
              branching from a point (§6.1); `null` starts a fresh one, and absent means
              this state gets its own. `$fork` is a property OF the session, not a field
              beside it. A session names a conversation and nothing else — see `workspace`.
workspace     The RESOURCE BUNDLE this call runs in (§7.1c): the directory its tools act
              within, the permission ledger, the scope a "session" approval covers. A scoped
              name like `session`'s, or `null` for a fresh private one; absent inherits. Declared
              apart from the session, so many sessions may share one workspace and one
              session may cross several.
tools         Logical names of tools the operation may call mid-loop, resolved through
              registry.tools. A composed prompt operation runs them in a bounded loop; a
              delegated agent is handed the allow-list.
conversation  { "mode": "full_history" | "summary" | "fresh" | "selected_artifacts",
                "artifacts": [ … ] } — the preamble injected into this call (§4.7).
permissions   The authored per-operation permission baseline: `profile`, `default`, per-tool modes
              (§7.4).
```

#### 7.1b The scope of a session name

> **Deprecated (2026-12-11)** in favour of variables (§4.8), which are the same idea — a name
> qualified by the instance that declared it, keyed `name#<instance address>` — for any value, not
> only sessions, workspaces and model roles. Scoped names keep working, unchanged, and are still
> validated; new workflows should not start using them. They correspond as follows, and may later be
> lowered onto variables by the loader:
>
> | Scoped names | Variables |
> | --- | --- |
> | `environment.names.<name>` on a state | `vars.<name>` declared on that state |
> | `$in: "parent"` | declaring the variable one scope up |
> | `$join: "nearest"` | an ordinary lexical read: the nearest declaration |
> | `$join: "parent"` or a state id | a read that must resolve to that scope's declaration, or fail at load |
>
> One difference is deliberate: `$join` can reach across a mount of a state from elsewhere, and a
> variable cannot. A workflow from elsewhere is reached through its inputs, its outputs and
> `environment`.

A name used to live in one flat, run-global namespace: `"review"` written anywhere reached
everywhere, and nothing in the spelling said so. That is wrong in three ways at once — a loop's
second pass rejoined the first pass's conversation, a subtree mounted twice collapsed onto one
transcript *and* one worktree, and two independently authored subtrees that both said `"main"`
merged silently.

So a name is qualified by a **scope**, and **the scope is decided at the place that writes the
name**, never at the places that use it. That is the property worth protecting: a reader learns what
a name means from one place, without visiting a single use site.

```text
"review"                               { "$ref": "review", "$in": <the state that scopes it> }
{ "$ref": "review", "$in": "parent" }  the name lives in the enclosing composite
{ "$ref": "review", "$in": "batch" }   ...in the nearest enclosing `batch`
{ "$ref": "review", "$in": "global" }  ...at the run root
{ "$join": "nearest" }                 take the nearest ancestor's declaration, whatever it is called
{ "id": … } | { "$expr": … }           an absolute position, and one computed per instance
null                                   a fresh, private conversation
```

Every form but `null` also takes `"$fork": true` — always branch, rather than appending when the
position is still the head. Every key the state system acts on is a `$`-key (§7.1c); the old
spellings (`name`, `in`, `join`, `fork`, `expr`) are REFUSED, each with a message naming its
replacement, rather than read as synonyms.

**`$in` qualifies a name; `$join` takes someone else's.** `$in` answers *"when I write `review`, which
other `review`s do I mean?"* — it never selects a session by itself. A declaration that produces no
name produces a session nothing can refer to, which is what `null` already says, so `{ "$in": … }`
with no `$ref` is a load error. `$join` is the other half, for a state that wants in without knowing
what the conversation is called, and its value chooses **how much structural change should break
the assumption**:

| `$join` | asserts | breaks when |
| --- | --- | --- |
| `"parent"` | my immediate parent declares one | a wrapper composite is inserted between us |
| `<state id>` | that specific ancestor declares one | that state is renamed or stops declaring |
| `"global"` | the run root declares one | the root stops declaring |
| `"nearest"` | *someone* above declares one | nothing above declares at all |

`"parent"` failing where `"nearest"` would silently retarget is the point of having both: `nearest`
survives the refactor by joining a *different* transcript, and nothing says so.

Three rules make the whole thing total:

- **A declaration is canonicalized where it is WRITTEN**, before the environment merge. This is what
  lets a root set one session for its whole subtree (§7.1a) while a leaf writing the same word gets
  its own: after the merge the two are the same value, and only the loader still knows who wrote it.
  It also means there is no lookup anywhere — no use site resolves anything, so no inserted layer can
  change what a name already means.
- **`$join` is resolved at load time**, to the concrete `{ $ref, $in }` it names. It never reaches a
  run. "Declares" means *wrote*, never *inherited* — a state that only inherited a session is not a
  writer, which is what lets `$join: "parent"` fail where `$join: "nearest"` succeeds.
- **A scope resolves to an INSTANCE**, addressed by its path in the tree. This is why loops need no
  rule of their own: a scope above the loop is one instance on every pass, so the worktree and the
  permission ledger survive the iterations (DESIGN §5.1), and one inside it is a new instance each
  time, because that is what was asked for. A retry is the same story — a retried state is a new
  instance, its ancestor is not.

Two consequences read as surprises exactly once, and both are the inverse of what the flat namespace
did silently. **Two siblings that each write `"review"` do not share** — two writers, two scopes; they
share by naming a common one, `{ "$ref": "review", "$in": "parent" }`, or by an ancestor DECLARING the
name (`environment.names`, §7.1c), which scopes every use below it there. And **a bare name on a leaf
is private**, since a leaf's scope is itself; it is `null` with a label on it.

`"document"` is reserved and refused. It was specified as "the file this declaration was written
in", and there is no such unit here: a state *is* a file (§3.1 infers children from the directory
listing), so a document's root is the writer itself and the keyword would mean nothing that an
absent `$in` does not. The unit it was reaching for — the root of a mounted subtree, the nearest
ancestor reached by a cross-namespace reference — is real and computable, and is left unnamed rather
than given a word that means something else.

#### 7.1c Scoped names in any position

> **Deprecated (2026-12-11)** with §7.1b: variables (§4.8) are the replacement.

What §7.1b says of a session name holds for a name in ANY position; `session` is only its first
user (`scope.ts`). There is no new structure — everything rides the shape-mismatch rule of §2.1:

| In the position | Means |
| --- | --- |
| a **string** where an object is expected | a **variable string** |
| — starting with `$` | a **reference**: file resolution, unchanged (`$/lib/review.operation`) |
| — anything else | a **scoped name** — if an enclosing scope declares it, or the position provides; else a path off the default root, as before |
| an **object** where a string is expected | `{ "$ref": <variable string> }`, read the same two ways |
| an object **with `$`-keys** | a special object: `$`-keys instruct, plain keys configure |

In an untyped position — a function's `args` — only the explicit `{ "$ref" }` form counts.

**`$`-keys.** A key the state system acts on is spelled with a leading `$`, so a reader can tell an
instruction from payload: `$ref`, `$in`, `$join`, `$fork`, `$any`, `$pick`, `$expr`, and `$binding`
(the wrapper for a computed value inside `args`/`config`). The format's own structural keys —
`inputs`, `children`, a slot's `binding`, a mount wire's `each` — are never payload and stay bare.

**Where a name is scoped.** (1) If an `environment.names.<name>` entry is visible at the use —
written by this state or inherited — the scope is the state that WROTE THE ENTRY. (2) Otherwise it is
the state that wrote the use. (3) `$in` / `$join` redirect either. Resolved at load to
`(name, state id)`; at run time the state resolves to its nearest enclosing INSTANCE and the key is
`name#<instance address>` — one key above a loop, a new one per pass inside it, `key[i]` per `each`
element, and the same key in a resumed run.

```jsonc
"environment": {
  "names": {
    "impl":   { "from": "main" },                    // a workspace's configuration
    "plan":   { "$any": [ … ], "$pick": "…" },       // a model role
    "review": {}                                     // scoped HERE, so children writing "review" share it
  },
  "session":   "draft",                              // no entry needed: the position provides
  "workspace": "impl",
  "model":     { "$ref": "plan" }
}
```

**An inner entry of the same name** is one of three things: `{ "from": "dev" }` OVERRIDES (a new
name scoped here, configured only by this block — `names` is the one key that does not deep-merge
down the tree); `{ "$ref": "impl", "from": "dev" }` is the same with the ENCLOSING entry's block
pasted in (inside an entry its own name means the enclosing one, so this is templating, not a cycle);
`{ "$in": "parent", "branch": "x" }` CONTRIBUTES to the ancestor's identity. Contributions and the
plain keys beside a use's `$ref` are collected over the whole tree before anything reads them, so a
sibling sees what a sibling contributed — and two writers that give one identity CONFLICTING
configuration are a lint error, at the second — compared by VALUE, so key order never reads as a
disagreement. The plain keys beside a `$ref` are overrides of the NAME in every position that takes
one: `session`, `workspace`, and a value. **One name is one type**: whichever position first
binds it (a session, a workspace, a value) says what it is, and a bind that disagrees is refused at
that bind point. The configuration is held to the position's type there too: a name bound into a
function's parameter or a typed call setting is checked against it like any literal, and one bound
as a `session` or `workspace` against the schema the HOST gives for that position
(`validateBundle(bundle, { positions: { workspace: … } })`) — the engine hands that configuration
to the host opaquely, so only the host can say what it is.

**In a value position** a name reads as its configuration with its key beside it —
`{ "to": "origin", "$key": "review#/" }` — which is how a function keeps "the same merge request on
every pass" without the format knowing what one is. A typed position takes the payload and drops
that one key — and only that one: any other `$`-key in a computed value (a response schema's
`$schema`, `$defs`) is the value's own. A name may sit INSIDE a literal argument, at any depth, and
is read in place: the argument is assembled around it — whatever the argument is CALLED; inside
`args` there are no format keys, so a parameter named `workspace` or `session` holds a name like any
other. A name is usable only where a VALUE is read (a binding, an argument, a call setting,
`tools`, `permissions`): in a position that holds STRUCTURE (`inputs`, `operation.input`, `children`)
a declared name is passed over and the string means the file it always did. A name that no enclosing
scope declares, in a position that cannot provide one, and that names no file, is a load error.

**`workspace`** is the second providing position. The engine hands `workspaceFor(key, { name,
configuration })` the key and the name's `names` entry; what a workspace IS stays the host's. It is
narrower than `session` on purpose: no `{ id }` and no `$expr`, because a bundle is fixed when its
instance is created. `null` means what it means on a session — a FRESH, PRIVATE one, whatever the
chain named: the bundle of the instance that wrote it (key `#<instance address>`), shared with the
subtree below and with nothing else. The run's own bundle is reached by declaring nothing, or
explicitly by a name scoped at the run (`{ "$ref": "main", "$in": "global" }`).

**`environment.functions.<name>.args`** gives a function its default arguments for a subtree, under
the function's NAME — which is what keeps them typed (the block is checked against that function's
parameters, at the block — a child mount's `environment.functions` included) and alive (it is not
the operation's `args`, so a layer that changes `kind` never drops it). Precedence: the state's own
`args`, then the nearest block (merged per key down the tree), then the function's own default.
`null` takes a default away. The merge is deep for literal maps and WHOLE wherever either side is an
instruction, at every depth: a nearer `{ "opts": { "remote": { "draft": true } } }` replaces a
default's `{ "opts": { "remote": { "$ref": "review" } } }` at `remote`, and keeps `opts`' other keys.

**`$any` / `$pick`** — a value may be alternatives with a rule for choosing:

```jsonc
{ "$any":  [ { "model": "claude-fable-5-1", "reasoning": { "effort": "high" } }, { "model": "…" } ],
  "$pick": ".any[.any.map(model_limits).map('remaining').indexOf(max)]" }
```

`$pick` is an expression and what it RETURNS is the value used; it reads the alternatives as `.any`.
Absent, the first alternative wins. `null` is a VALUE — it may be listed and it may be chosen
(`"remote": { "$any": [ … , null ] }`). What is not USABLE is an alternative that references
something that is not there: `{ "$ref": "$/roles.plan" }` with no such file on any layer (or no such
property in it) is skipped, with a warning, which is what lets a base layer list a role a project may
not define. Absence is asked of the alternative's OWN reference only — a role file that is there and
itself points at something missing is a mistake, and a load error like any other. A ROLE — a `names`
entry holding `$any` — is declared whole where it is scoped (a `$in` contribution may not add
alternatives), has no identity and so no key, and a use of it IS the pick: the plain keys beside that
use's `$ref` are its own, laid over whichever alternative is chosen. WHEN the pick runs belongs to the position, not to the
author: a `model` is fixed when its session is created — chosen by the first call in the
conversation, journaled (`value.settled`) under every instance that runs on it, read back on a load,
and chosen afresh by the next session (a call that continues the conversation BY REF is a position in
it, not another session, and does not choose again) — and anything else is fixed when the instance
that reads it is entered. A model alternative may be an object: its other keys are call configuration, laid UNDER
what the state itself wrote.

#### 7.1a Inheritance

`environment` is an `operation` with every field optional. A state's effective operation is

```text
merge(root.environment, …, parent.environment, mount.environment, own.environment, own.operation)
```

with the nearest layer winning, so a root can set the model, the session and the tool set once for
a whole subtree. An operation LIST (§7.1d) is merged per element: each call is its own
`own.operation` over the same chain. Only a state that DECLARES an `operation` gets one — `{}` is the opt-in to a fully
inherited one, and without it a pure composite under an `environment`-declaring root stays a pure
composite instead of inheriting an operation and running it.

`mount.environment` is `children.<key>.environment`: a layer the parent applies to ONE child rather
than to all of them. Without it the chain was per-state, so two children of one parent could not
differ in it — which is exactly what "review this change with two different agents" needs (§10.4).
It sits under the child's own layers, so a state that names its own `operation.function` still wins;
a state meant to be mounted under several runtimes leaves that field to the chain.

A state mounted under two parents that give it different environments is running as two different
things, so it loads as two entries: the first mount keeps the plain id and any later one that
inherits something different gets a `#`-suffixed VARIANT id, hashed from the inherited environment.
Two parents passing the same environment collapse back onto one entry. Everything downstream — the
checker, snapshots, the event log — goes on seeing one id with one operation per state.

Most fields merge per key (`config`, `input`, `permissions.tools`); `prompt`, `schema` and `binding`
are replaced whole, because merging them produces documents that are not prompts or bindings at all.
Arrays (`tools`) replace, which is what makes `[]` the way to drop an inherited tool. A layer that
changes `kind` drops the inherited `config`/`prompt`/`system`/`function`, since those mean different
things per kind.

#### 7.1d An operation list

`operation` may be an ARRAY of operations. It is still the state's one operation — the thing that runs
before any child, once per instance — made of several calls:

```json
{
  "operation": [
    { "prompt": "Plan the change to {{.inputs.issue}}.", "output": { "plan": { "schema": { "type": "string" } } } },
    { "function": "claude-code", "input": { "prompt": { "binding": ".operation[0].output.plan" } } }
  ],
  "outputs": {
    "plan":   { "schema": { "type": "string" }, "binding": ".operation[0].output.plan" },
    "result": { "binding": ".operation[1].output" }
  }
}
```

- **The calls run IN ORDER, one at a time.** A call starts when the one before it has succeeded, and
  the first that fails ends the list: the state terminates with `terminate.error` as it would for a
  single failed operation, and the calls after it never run. Concurrency is something an author asks
  for (§3.2), and a list does not ask for it.
- **The result is the array of results.** `.operation.output` is `[r0, r1, …]`, and `.operation[i]` is
  call i's own node (§6.1). The SHAPE follows what was written, not how many calls there are: `[op]`
  returns `[r0]`, where `op` returns `r0`. `[]` is refused at load — a state with no operation leaves
  the field out.
- **A call may read the calls before it.** `.operation[j].output` in call i's `input`, `args` or
  applied `function` is an ordinary binding when `j < i`, resolved against the value call j returned.
  Reading call i itself, or a later one, is a load error: that value cannot exist when call i is
  made.
- **Transitions wait for the whole list.** No rule is evaluated between two calls; the list is one
  operation, and the round it triggers runs when its last call completes. A directed move is held
  until then too (§3.3).
- **Every output binds.** A single operation's record-shaped result may fill the state's unbound
  outputs by name; an array has no names to pour, so a state whose operation is a list must bind each
  declared output (`.operation[1].output.x`, a child, an expression), and an unbound one is a load
  error.
- **The type is a tuple.** `.operation.output` is typed `{ "type": "array", "prefixItems": [ … ] }`,
  one entry per call, each what that call's own `output` (or its callee) says it returns, so
  `.operation[1].output.x` is checked against call 1's return exactly as `.operation.output.x` is
  against a single call's.

**Each call inherits on its own.** §7.1a's merge runs once per element —
`merge(…, own.environment, operation[i])` — so a root's model, tools and session reach every call, and
a call may still name its own `kind`, `function`, `session` or `model`. `environment` is never a list:
it is a layer of DEFAULTS, and a list of defaults would have nothing to be the default of.

**One conversation, unless a call asks for another.** A call that declares no `session` runs in the
state's own conversation (§4.7), and the calls of a list SHARE it: call 1 continues where call 0
ended, which is what "run these in order" means for a conversation. A call that writes
`"session": null` gets a fresh one private to that call; a named session means what it always
means. A state's `$join` target (§7.1b) is its `environment.session`: a list's calls each declare
their own, so no one of them is what the state declared.

**What is journaled.** `operation.started`, `operation.dispatched`, `operation.completed` and
`operation.failed` carry `index` — which call of the list — and each call dispatches at its own site
(`OperationScope.sequence` is `-i` for call i, so call 0 keeps the state's site 0 and no call shares
a record identity with another or with a call site, which count up from 1). A loaded instance carries
one record per completed call (`LoadedInstance.operation` is then an array, the completed PREFIX of
the list); a live one resumes at the first call without a record, so a restart between two calls
re-runs neither.

### 7.2 Agent Responsibilities

An agent operation (e.g. a delegated local code agent) may:

- Inspect the project.
- Modify files within the project directory.
- Run allowed commands.
- Produce artifacts.
- Produce structured outputs matching the state schema.
- Propose transitions when allowed by the state.

An agent operation may not:

- Bypass human approval gates.
- Mutate workflow state directly.
- Manipulate Git history.
- Access files outside the project directory.
- Execute blocked commands.

### 7.3 Operation State Example

```json
{
  "id": "feature/plan/critique",
  "label": "Critique Plan",
  "description": "Review the current plan for significant weaknesses.",
  "inputs": {
    "plan_doc": {
      "kind": "blob",
      "schema": { "type": "string", "contentMediaType": "markdown" }
    },
    "severity_threshold": {
      "schema": {
        "type": "string",
        "enum": ["minor", "significant", "critical"]
      },
      "default": "significant"
    }
  },
  "outputs": {
    "outcome": {
      "schema": {
        "type": "string",
        "enum": ["clean", "needs_changes", "blocked"]
      }
    },
    "weaknesses": {
      "schema": {
        "type": "array",
        "items": { "type": "string" }
      }
    },
    "critique_report": {
      "kind": "blob",
      "schema": { "type": "string", "contentMediaType": "markdown" }
    },
    "human_decision": {
      "schema": {
        "type": "string",
        "enum": ["approve", "request_changes", "block"]
      },
      "optional": true,
      "binding": ".children.human_review.outputs.decision"
    }
  },
  "operation": {
    "kind": "prompt",
    "config": { "model": "critic" },
    "conversation": { "mode": "full_history" },
    "prompt": {
      "template": "Review the plan document. Find significant weaknesses at or above the configured severity threshold. Return structured output matching this state's output schema."
    }
  },
  "children": {
    "address_weaknesses": {
      "state": "feature/plan/critique/address_weaknesses",
      "inputs": {
        "plan_doc": ".inputs.plan_doc",
        "weaknesses": { "$expr": ".outputs.weaknesses" },
        "critique_report": { "$expr": ".outputs.critique_report" }
      },
      "transitions": [
        {
          "to": "terminate.success",
          "when": ".children.address_weaknesses.outcome === 'success'"
        }
      ]
    },
    "human_review": {
      "state": "feature/plan/critique/human_review",
      "inputs": {
        "plan_doc": ".inputs.plan_doc",
        "critique_report": { "$expr": ".outputs.critique_report" }
      },
      "transitions": [
        {
          "to": "terminate.success",
          "when": ".children.human_review.outcome === 'success'"
        }
      ]
    }
  },
  "transitions": [
    {
      "to": "terminate.success",
      "when": ".outputs.outcome === 'clean'"
    },
    {
      "to": "human_review",
      "when": ".outputs.outcome === 'blocked'"
    },
    {
      "to": "address_weaknesses",
      "when": ".outputs.outcome === 'needs_changes'"
    }
  ]
}
```

Execution walk-through: the state's operation runs first. `clean` terminates
immediately, before any child runs. `needs_changes` runs one fix pass and then
terminates so the parent can decide whether to re-plan. `blocked` collects a
human decision, surfaced through the `human_decision` output — an output derived
from a binding rather than produced by the operation, and `optional` because the
child that produces it runs only on the conditional path (§6.2). The two
child-completion rules live on the mounts they are about, so nothing depends on
their position in a list: each is eligible only in the round its own child ended.
What stays in the state's own `transitions` is the decision the state's OPERATION
makes — terminate on `clean`, enter one child or the other on `blocked` /
`needs_changes` — which is about no child in particular and would be wrong
anywhere else. The retry loop lives in the parent (Section 9),
which re-runs the whole planning pass and gets a fresh critique instance each time.

Handing the same state to a delegated agent instead of the prompt runner changes only the
operation block — the slots, wiring, children, and transitions are untouched:

```json
{
  "operation": {
    "kind": "function",
    "function": "claude-code",
    "args": { "permissionMode": "plan" },
    "session": "planning",
    "tools": ["read_file"],
    "permissions": { "profile": "plan" },
    "input": {
      "prompt": {
        "binding": { "text": "Review the plan document and report significant weaknesses." }
      }
    }
  }
}
```

Every authored value reaches the adapter as one named input — `prompt` from the `input` block,
`permissionMode` from `args`, both in one flat `FunctionInputs`. The engine hands a delegated adapter
raw tools, because such an entry declares that it authorizes its own loop's calls (§7.4).

### 7.4 Tool-Call Permissions

When an operation is given tools, each tool call is authorized by a **profile × mode** (full detail in
[DESIGN.md](DESIGN.md) §5.1):

- **profile** — which effects are in scope: `read-only`, `plan`, or `full`. A `read-only`/`plan` profile
  admits only tools that declare themselves read-only; `plan` stays read-only until a human approves an
  exit that rebinds the session to `full`.
- **mode** — how an in-scope call is authorized: `allow`, `deny`, or `ask`. An `ask` invokes a human
  approval gate whose decision persists at a chosen scope — `once`, `always this session`, `always this
  workflow run`, or `always` (the host process) — all in-memory; durable policy is authored, not decided.

A state authors its starting policy via `operation.permissions` (`profile` / `default` / per-tool
modes), possibly inherited from an ancestor's `environment` (§7.1a), overriding a workflow-wide default; live human decisions overlay on top, most-specific scope
winning. The gate is only active when the host supplies an approver; otherwise tools run unguarded. A
delegated adapter — a registry entry declaring that it enforces policy through its own callback —
receives raw tools and routes its native approval callback back through the same approver, so it is
gated once, not twice.

### 7.5 Function Definitions

A state's `operation` is one call that state makes. A **function definition** is the other direction:
a callable an expression names, resolved along the search `path` exactly as §6 describes, and
indistinguishable at the call site from `eq` or `max`.

There is one rule, and everything below is its consequence:

> **A callee is an operation.** Its declared `input` slots are the signature its positional arguments
> bind against (§6, "the CALLEE's own parameter order binds the arguments"). What differs between a
> built-in, a registered function, and a user's own file is only where the name resolves and where
> the body comes from — never the shape of the call.

It said "an operation DOCUMENT" until a registered function could declare slots. It could not, which
is why the registry was a namespace of its own that nothing searched, and why a host with a function
to expose had to write a document restating the parameters its implementation already had. A
registry entry declares them directly now, so the three body forms below sit beside a fourth source
of a callee — the registry, a contributor on the path like any directory (§7.1) — under one rule
rather than beside an exception to it.

#### 7.5.1 Three body forms

A function definition supplies its body in one of three ways. The first two are documents on the
search path; the third is a module beside them.

```text
expression   { "$expr": "max(0, 1 - 0.35 * .inputs.severity)" }
             The closed language of §6. No file to approve, no compiler, no runtime.

embedded     { "kind": "function", "input": {…}, "outputs": {…},
               "body": "Math.max(0, 1 - 0.35 * severity)" }
             A JSON document declaring its slots as a state does, with a js/ts body. The
             engine wraps the body in a synthetic function whose parameters are the declared
             inputs, in `index` order.

module       functions/confidence.ts
             A js/ts file. The source is definitive: the signature is READ from it (§7.5.2)
             rather than declared alongside it.
```

The three are one authoring surface at three levels of power, and the choice between them is real
rather than a matter of taste. An expression cannot loop. An embedded body can, and pays for it with
an approval prompt and a compile step. A module can additionally `require` other code, and pays for
that with a resolution story.

**Why an embedded body needs no separate approval.** A callee document is *inlined* into the state
that names it during loading, and `snapshotHash` hashes the resolved form (§12) — so an embedded
body is already part of the workflow's identity, and editing one produces a different workflow. A
module cannot be inlined that way, which is exactly why it needs §7.5.5. The two forms differ in
integrity machinery *because* they differ in whether the body is part of the document.

**A body is a statement list or a single expression**, the distinction an arrow function already
draws between `x => { return f(x); }` and `x => f(x)`. All three of these are the same function:

```text
"return Math.max(0, 1 - 0.35 * severity);"
"Math.max(0, 1 - 0.35 * severity);"
"Math.max(0, 1 - 0.35 * severity)"
```

The rule is the obvious one: **a body that parses as a single expression is one, and its value is
returned.** Anything else is a statement list and must `return` for itself. A trailing semicolon
decides nothing, since an expression followed by one still parses as an expression statement.

This matters more than the keystrokes it saves. The expression form is what makes the three body
forms a genuine progression rather than three unrelated syntaxes: an `{ "$expr" }` document that
outgrows the closed language of §6 — it needs a loop, or a built-in the language does not have —
becomes an embedded body by changing which key it is written under, and the text between the quotes
often does not change at all.

One inherited ambiguity comes with it. A body beginning with `{` is read as a **statement list**,
exactly as JavaScript reads it, so an object literal must be parenthesised:

```text
"{ score: s, reasons: r }"      a block, and a syntax error
"({ score: s, reasons: r })"    the record a multi-output function returns
```

**An embedded body may not import.** It is self-contained by construction, which is what keeps the
property above true. Code that needs imports is a module.

#### 7.5.2 The signature

For a module, TypeScript is the source of truth. A parameter list already carries almost everything
a `ParameterDecl` (§4.1) holds, and reading it is strictly better than asking an author to restate it
in JSON where the two can drift:

| Slot field | Read from |
| --- | --- |
| name | the parameter name |
| `index` | the parameter's **position** — so positional binding needs no annotation |
| `schema` | the parameter's type, converted to the wire schema (§7.5.3) |
| `optional` | `?`, or a `\| undefined` member |
| `default` | a parameter default — `function f(limit = 3)` declares the slot's default |
| `description` | a JSDoc `@param` tag, if present |

A module therefore declares **no** signature in JSON; there is nowhere for one to disagree. An
embedded body is the opposite case — it has no parameter list to read — so it declares its slots the
way a state does, and its `index` (or key order) orders the synthetic function's parameters.

Three degradations, all to the same place:

- A `.js` module has no annotations. Every slot is untyped.
- A parameter typed `any` or `unknown` is untyped.
- A **generic** function has no instantiation at extraction time, so its type variables are
  unconstrained and the slots they appear in are untyped. Generic functions are legal and not
  usefully typed.

"Untyped" means the unconstrained schema, which §6.2 already defines as accepting anything. It is
reported as a warning naming the parameter, never silently: a slot that accepts anything and is then
wired into a typed consumer is the failure §6.2 argues against for undeclared outputs, and it should
be visible in both places.

⚠️ **`noImplicitAny` is load-bearing.** Under a configuration that does not require annotations,
every unannotated parameter is implicitly `any`, and the rule above turns the whole feature off with
no error anywhere. The default compiler configuration (§7.5.6) sets it, and disabling it warns.

**Exports, and what a module contributes.** A document on the search path contributes exactly one
symbol: its own name. A module is different — a file can hold a library — so it contributes a set:

| The module holds | Contributes |
| --- | --- |
| a **default export** that is a function | the module's **filename**. `functions/confidence.ts` is called as `confidence`. |
| a **default export** that is an object | one symbol per key, nested to any depth. `{ text: { slug } }` contributes `text.slug`. |
| **named exports** | their names, and their contents where they are objects. `export const text = { slug }` also contributes `text.slug`. |
| **no export at all** | its top-level declarations, which the transpile step exports for it. |

Note what the second row means: for an object export the **filename contributes nothing**. That is
deliberate, and it is what lets a symbol live wherever its author put it — `text.slug` is `text.slug`
whether it was written in `text.ts`, in `strings.ts`, or beside forty other helpers in `lib.ts`.

**A prefix match is not a match.** This is the whole resolution rule, and it is ordinary `PATH`
semantics applied at full symbol depth rather than at the first segment:

> Resolving `text.slug` looks for a file that provides *that whole symbol*. A file providing `text`,
> or `text.trim`, but not `text.slug`, has **missed** — and a miss continues the search.

**A module is not found by its name.** This is what makes the rule above true rather than merely
intended, and it is worth stating as mechanism. A *document* is located by matching the reference
against the directory listing, longest prefix first — which works precisely because a document
contributes one symbol and its name IS that symbol. Applying the same machinery to modules would
answer only the coincidental case: `text.slug` living in a file called `text`. It could never find
`text.slug` in `strings.ts`, because nothing in the reference names `strings`.

So the two are located differently, and in this order:

1. **The document split**, exactly as before. A state file or JSON document always wins, so no
   existing reference can be captured by a module contributing a matching symbol.
2. **The module index**, asked for the whole dotted symbol in that directory. Reached only where
   step 1 finds nothing — which is why this section adds a resolution route rather than altering
   one.

Then the next entry on the search path, and so on. `text.ts` exporting `{ text: { trim } }` never
becomes a candidate for `text.slug` at all: it is not a document, and the index is asked for a symbol
rather than for a filename. Without this the first file whose *first segment* matched would swallow
the reference and report "no `slug` in `text`" — a lie whenever another file has one.

**The rule applies to documents too**, which is what keeps it a rule rather than a special case for
modules. `plan.json` is a candidate for `plan.inner` and does not necessarily *hold* an `inner`: if it
does, it answers and the index is never consulted; if it does not, it has missed, and the search moves
on to the module contributing that symbol. Without this a document's name would claim its whole dotted
subtree, and `plan.inner` could never be reached in a directory that also held a `plan.json`.

This is the one place resolution reads a file rather than only listing a directory. Parsed documents
are cached per file, so the cost is one read each however many references are resolved against them.

**A total miss is RE-RUN with the rule relaxed**, and only to recover the better error. The strict
pass fails with "names no symbol on the path", which is right when something else might have held the
symbol and unhelpful when nothing did — the reader wanted to be told that `plan.json` has no `inner`.
So the relaxed pass, which is exactly the behavior that predates modules, runs again: the first name
match wins, and the missing property is reported against the file it is missing from, at the point of
use. Nothing is traded away; the precise diagnostic is recovered rather than replaced.

One consequence worth stating, because it makes an existing warning sharper: two candidate files are
only AMBIGUOUS when both genuinely provide the symbol. A `user.json` that lacks `address` is not
competing with `user.address.json` for `user.address`, so the "also matches" warning no longer fires
for it.

Three consequences:

- **Only a whole-symbol match at two places is shadowing**, and it is reported by the existing
  search-path shadowing warning (§7.1). Falling through a partial match is silent, because a file
  that lacks the symbol is not competing for it.
- **Partial matches are remembered, for the error.** When nothing on the path provides the symbol,
  the failure names what was found instead — "no `text.slug` on the search path; `lib/text.ts`
  provides `text.trim` and `text.format`". A near miss is almost always a typo or a stale rename, and
  the diagnosis is worth more than the refusal.
- **An explicit reference still pins a file.** Spelling the extension makes the module a document
  split again — `functions/strings.ts.text.slug` is the file `strings.ts` and the property
  `text.slug`, through the same `selectProperty` a JSON document's property reference goes through.
  That is the escape hatch when the path would otherwise answer with someone else's `text.slug`.

A resolved symbol that is **not callable** is data, not an operation — the same shape-mismatch rule
`bindingForDocument` applies to a resolved document, so a module exporting a table of constants
contributes a table of constants, readable in a binding and an error in callee position.

#### 7.5.3 The wire boundary

hw's values are JSON. A function's parameters are TypeScript. These are not the same vocabulary, and
the spec is precise about which one each part of the system speaks:

> **The JSON Schema is the wire type. Marshalling is the adapter between the wire and TypeScript.**

Every static check — `isSubschema`, binding compatibility, expression inference (§6.2) — operates on
wire types and is untouched by this section. The marshalling table is metadata on the slot, beside
`kind`, and not part of its schema.

Marshalling is defined **per leaf type**, and its traversal is derived structurally: `Date` has one
rule, and `Date[]`, `{ when: Date }` and `Date | null` need no further instruction. The table runs in
both directions — a function returning `Date` is demarshalled back to a wire string before the value
reaches an output slot.

Two shapes are rejected at signature extraction rather than guessed at:

- **A union whose members are indistinguishable on the wire once marshalled.** `Date | string` is
  `{"type":"string","format":"date-time"}` against `{"type":"string"}`; nothing at a leaf can decide
  which rule to apply, so the signature is an authoring error rather than a coin flip.
- **A type with no wire form at all** — `bigint`, `symbol`, a function, a class instance whose
  identity is its methods. Accepting one produces a signature that does not describe the call.

Recursive types are fine: the walker follows `$ref` and does not revisit a node it is already inside,
by the same rule §6.2 uses to cut off output inference.

#### 7.5.4 Module resolution

A module is transpiled to **CommonJS**, because `require` is synchronous and interceptable and the
ESM loader hooks are neither. Its resolution is not Node's ambient one: the require path is derived
from the state's search `path` (§7.1), each entry contributing itself and its `node_modules`:

```text
path            ["$JAIRA/functions", "./ops"]
require path    ["$JAIRA/functions", "$JAIRA/functions/node_modules",
                 "./ops",            "./ops/node_modules"]
```

So a function resolves other code the same way a state resolves a document, and one search path
governs both.

**A specifier is a reference.** The require hook resolves what a module asks for through the same
scheme every other reference in this system goes through (§5), not through Node's:

```text
require('./helper')            relative — resolved against the requiring file, as expected
require('$JAIRA/lib/review')   a ROOT VARIABLE, the same `$JAIRA` a state's `path` and a
                               `{"$ref": …}` already resolve
require('/opt/shared/x')       absolute
require('helper')              bare — searched along the require path above
require('zod')                 bare — same search, found in a `node_modules` entry
```

The point is that an author writes one spelling of "where things are" and it means the same thing in
a state file, in a `$ref`, and in an import. A function reaching for a shared library should not have
to know it is inside a module rather than beside one.

Two consequences are worth stating outright, because each is easy to assume the other way:

- **A bare specifier is not the same thing as a dependency.** `require('helper')` finds
  `$JAIRA/functions/helper.js` before it looks in any `node_modules`. Every rule that treats
  `node_modules` differently is therefore keyed on the **resolved path** — "is this file under a
  `node_modules` directory" — never on how the specifier was spelled.
- **The require path is resolution, not containment.** Node builtins resolve ahead of it, so
  `require('fs')` works regardless of what the path holds. Nothing in this section is a sandbox;
  §7.5.5 is what makes that acceptable, and the path is not.

**Type checking uses the same resolver.** The compiler's module resolution is overridden with the
function above rather than left to `tsconfig` defaults. Two resolvers would let a signature be
checked against one `helper.ts` and executed against another, with no error anywhere.

#### 7.5.5 Integrity: hashing, approval, and the freeze

The threat model is a single user running their own code on their own machine. The risk is therefore
not privilege — it is **code changing without the user knowing**, which in a system where an agent
can write files includes code the user never wrote in the first place.

**Every user file is hashed independently**, and the property to hold is the strong form:

> Every file loaded through the user-module resolver must carry an approved content hash.
> **An unknown file is an unapproved file.**

The strong form is what covers shadowing: a new file earlier on the search path changes which module
a specifier resolves to without modifying anything that already existed, and only "unknown means
unapproved" stops it.

Files resolving under a `node_modules` directory are exempt — their integrity is the lockfile's
concern, and re-hashing a dependency tree per run buys nothing. Per §7.5.4 this is a test on the
resolved path, not on the specifier.

**Approval shows a diff, never a hash.** A changed hash carries nothing a person can act on, and
§7.4's approval gate already holds that an approver must be able to see what it is authorizing. First
approval and re-approval are distinct questions and are presented as such: the first is "should this
run at all", the second is "here is what changed".

**Approvals are machine-local and are never synced.** An approval is a statement about a file on one
disk; propagating it would let one compromised machine confer trust on the rest.

**The freeze.** Before a run starts, the workflow's definition is made immutable, and user files are
part of that definition:

1. every reachable function module is resolved, and its hash checked against its approval;
2. any mismatch, and any file with no approval, **stops the run before anything executes** — an
   error, not a prompt, because a run is not the moment to be deciding what code to trust;
3. the **transpiled** output of each module is copied into the snapshot directory beside the state
   files.

Copying the transpiled form rather than the source is what makes a frozen run actually frozen. A
stored hash can only *detect* drift and refuse; it cannot execute the version that was approved.
Storing the emitted code also removes the compiler from replay entirely, so a later toolchain upgrade
cannot change what a pinned run does.

**Those hashes fold into the snapshot hash** (§12). A workflow's identity is what it will do, and a
module reached by name is part of that. Without this, a task pinned to a snapshot would run edited
code under an unchanged version — the precise failure snapshot hashing exists to prevent, and the
reason it hashes the resolved form rather than the authored bytes.

On resume, a run whose frozen copies no longer match the files on disk still executes the **frozen**
copies, and reports drift. The choice that offers — continue the old run, or start a new one against
the current code — belongs to the user, so drift surfaces as a decision rather than a log line.

#### 7.5.6 Execution

**Nothing reaches a function but its parameters.** There is no context object, no session handle, no
ambient binding to the run. This is the closure §6 states for expressions, held one level further
out, and it is why a function can be understood from its signature alone.

The one carve-out is a **cancellation signal**, which a function may accept as a trailing
`AbortSignal` parameter. It is a carve-out and not a hole: it carries no workflow data, is absent
from the wire signature, and exists so that a function can cooperate with the deadline below rather
than be abandoned by it.

**Nothing leaves but the return value**, and every call is wrapped: a throw, a rejection, or a
module-load failure becomes a classified `Failure` rather than an exception crossing the seam, so a
retriable error raised inside a function reaches the retry machinery with its classification intact.

**A deadline is a deadline, not a kill.** A call may be bounded in wall-clock time, and on expiry the
operation reports `outcome: "timeout"` and the run proceeds. The function itself is *abandoned*, not
terminated: JavaScript offers no way to stop a promise, and synchronous code cannot be interrupted at
all — a function that never yields the event loop prevents even the timer from firing. This is stated
rather than papered over, because a spec promising termination would be promising what the runtime
cannot deliver. A function that wants to be cancellable takes the signal above.

**Function results are not memoized.** A call is dispatched afresh each time an expression demands
it, which keeps a function reading a clock, a file, or a network from replaying a stale answer. Two
consequences follow, and both are already the engine's behavior for deferred calls:

- A call that WAITS is registered **once**, however many guards or rounds demand it (§3.3), and a
  taken transition consumes its answer — so waiting does not re-dispatch.
- A call that **completes within a round** has nothing pending, so a guard re-evaluated in a later
  round calls it again. **A function called from a guard must be idempotent.** This is an authoring
  rule rather than machinery: guards are re-evaluated by design, and a function with side effects does
  not belong in one.

**The compiler configuration** has a default that sets `strict` (see §7.5.2 on `noImplicitAny`) and
`isolatedModules` — the latter because emit is per-file, and an author is better told at check time
that a construct will not survive that than at run time. A project may override the configuration;
overriding `noImplicitAny` warns, since it disables typed signatures rather than loosening them.

#### 7.5.7 Example

The three scoring documents of a phase gate, as one module. Every slot below is read from the
parameter list; nothing about this signature is declared in JSON.

```ts
// $JAIRA/functions/confidence.ts
export interface Confidence {
  score: number;
  reasons: string[];
  must_ask: string[];
}

/**
 * @param maxSeverityRank blocker=3 … note=0.
 * @param iteration Converging on pass 3 is not converging.
 */
export default function confidence(
  maxSeverityRank: number,
  iteration: number,
  maxIterations = 3,
  runnerUpMargin = 1,
  mandatoryMargin = 1,
): Confidence {
  const score = Math.max(
    0,
    1 - 0.35 * (maxSeverityRank / 3) - 0.25 * (iteration / maxIterations)
      - 0.2 * (1 - Math.min(1, runnerUpMargin)) - 0.2 * (1 - Math.min(1, mandatoryMargin)),
  );
  const reasons: string[] = [];
  if (maxSeverityRank >= 2) reasons.push("the critique exited at or above the severity threshold");
  if (iteration > 1) reasons.push("it took more than one pass to converge");
  const must_ask: string[] = [];
  if (iteration >= maxIterations) must_ask.push("three rounds that did not converge");
  return { score, reasons: reasons.slice(0, 3), must_ask };
}
```

Called from a state, positionally, in the parameter order the file already fixes:

```json
{
  "outputs": {
    "confidence": { "$binding": { "$expr": "confidence(.inputs.max_severity_rank, .inputs.iteration)" } }
  }
}
```

**One call, one output.** The three fields reach their consumer as properties of that one value —
`.children.confidence.outputs.confidence.score` — rather than as three sibling outputs each binding
its own call. That is not a stylistic preference: function results are not memoized (§7.5.6), so
three bindings that each name `confidence(…)` are three invocations of it. A function returning a
record is called once and projected many times.

Three files sharing an unwritten contract over eight caller-declared inputs become one file whose
contract is its signature. `maxIterations` and the two margins carry defaults, so a caller with no
exploration to report omits them rather than wiring a constant — and the `empty` seed that existed
only because the expression grammar has no array literal has nowhere left to be.

#### 7.5.8 Generic signatures

A registered function may have a result type that depends on what it is passed. The case that asked
for it is a host's "draw this component and return what it submits":

```ts
get_ui_submit_value<T, R>(component: (props: T & { onSubmit: (value: R) => void; submitted?: R }) => void, props: T): R
```

Nothing about `R` is known when the function is registered — it is whatever the component passed in
submits — so a fixed output schema can only say "anything", and every consumer of the answer would be
untyped. A **generic** signature says it instead. Its slot schemas may hold the parameter holes
schema templates already have, `{ "$param": "R" }`, and a callable slot's schema may carry one more
form, `"$rest": { "$param": "T" }`:

```json
{
  "input": {
    "component": {
      "kind": "function", "index": 0,
      "schema": {
        "input": {
          "onSubmit": { "kind": "function", "schema": { "input": { "value": { "kind": "json", "schema": { "$param": "R" } } } } },
          "submitted": { "kind": "json", "optional": true, "schema": { "$param": "R" } }
        },
        "$rest": { "$param": "T" }
      }
    },
    "props": { "kind": "json", "index": 1, "schema": { "$param": "T" } }
  },
  "output": { "name": "output", "kind": "json", "schema": { "$param": "R" } }
}
```

**Instantiation, per call.** The variables are bound by MATCHING the types of the arguments a call
passes against the slots that mention them — structurally, never by solving:

- a hole meets the type standing where it stands;
- a callable meets a callable parameter by parameter, BY NAME, as every call in hw binds its
  arguments, and result against result;
- an object meets an object property by property, an array item by item;
- `$rest` on a callable binds its variable to one closed object of every parameter the matched
  callable declares that the template does not name — how `T & { onSubmit … }` is written when
  parameters are named slots.

Callable slots are matched first, since they are where a variable is usually determined; the first
type a variable meets is its binding. The call's result is the output schema with the bindings put
in, and every DATA argument is then checked against its slot as instantiated — which is where
`props` that the component does not take, or two arguments disagreeing about one variable, are
reported. A variable nothing binds is the universal schema (the generic floor §6.2 already gives an
untyped slot), so an argument of unknown type leaves the result unknown, never wrong.

This applies wherever a call is typed: a call in an expression, an operation reached by name in a
binding, and a state's own call — so `"function": "get_ui_submit_value(show_counter, {count: 3})"`
types `.operation.output` as what `show_counter`'s `onSubmit` takes. The arguments of a state's own
call are typed without the state's scope, which is still being built when its `operation` node is:
a literal, a record or an operation passed as a value types exactly, and a read of an input binds
nothing.

**An operation passed as a value.** `show_counter` above is not called: it fills a `function`-kind
parameter, so the callee receives the operation itself (§4.1) — the slot's kind, not the argument's
shape, is what says so, and a call's walk of its arguments does not run it first.

**Only the typing is generic.** The operation a registry entry resolves to carries its slots with
every hole collapsed to the universal schema and `$rest` dropped, so what runs — and every checker
that knows nothing of type variables — never meets one. Generic instantiation reads the signature
from the registry the bundle is validated against (`validateBundle(bundle, { functions })`); without
one, a generic call is typed by its collapsed output, which is the universal schema.

Generic signatures are for REGISTERED functions. A module's TypeScript generics are still the
degradation §7.5.2 describes.

### 7.6 Workflow Scripts

A state may be written as CODE: a `.ts`/`.js` file — a superset of the Claude Code workflow script —
that COMPILES to ordinary state documents. [SCRIPTS.md](SCRIPTS.md) is the design; what follows is what
the rest of this specification relies on.

- **A script is a state.** Its `meta` (a pure literal, first after the imports) sets the standard
  properties — label, title, description, environment, limits — and never the structure. Its inputs and
  outputs are its exported function's signature (§7.5.2), or `args` in and its exports out when the body
  is the function.
- **Compiling is a mode** (`meta.compile`), coarsest to finest: `"function"` (a function module, as
  §7.5, that may call `llm()`), `"state"` (one state whose operation is the whole body, Claude's
  execution model), `"phases"` (a child state per `phase()`), and `"calls"`, the default under a
  workflows root: a state per phase and, inside each, a state per NON-DETERMINISTIC call — `llm()`,
  `agent()`, a called state, a registered function, `now()`, `random()`, `sleep()`. No state makes more
  than one. A call's `label` keys its state; without one it is `call_<n>`.
- **The output is ordinary.** Control flow becomes rules (§3.3), a variable that lives across a cut
  is declared in the scope it belongs to (§4.8; SCRIPTS.md §8 — built 2026-12-11, replacing the wire
  each such variable became), a
  fan-out (`parallel`, `pipeline`, `Promise.all` over a map) becomes an `each` mount whose failed
  elements read as the mount's `failureValue`, and code between calls is the operation `operation.script`
  (`{ code, file }`), a call of the engine's own `$script` with the code as its input — so the code is
  in the state's identity and its snapshot. The compiled tree is validated like an authored one.
- **Non-deterministic calls are never memoized.** Each is asked afresh wherever the code makes it: two
  `now()` calls are two readings, three identical skeptic calls three draws. A call's answer is
  recorded — as a state's operation in `"calls"` mode, at a journaled site (`script.call.settled`) in
  the coarser modes — so a restart re-reads what was answered and asks only what was not.
  `Date.now()`, `Math.random()` and argless `new Date()` throw in a script and in the code it imports.
- **A called state is a real instance** (`instance.entered.calledAt`) the calling code waits on: its
  failure is thrown into the code, and two calls run side by side. On resume it is re-attached, not
  called again.
- **`llm<T>()`** converts `T` to the call's output schema with the §7.5.3 converter; a string `T` is
  text. The call goes through route binding (§7.1) like any prompt operation.
- **A function that calls `llm()` from a guard** is warned about: a guard is re-evaluated every round
  and its completed calls are not memoized (§7.5.6), so it would ask, and pay, again each time.

## 8. Function States (Interactive UI)

> **Not to be confused with §7.5.** A *function definition* is a callable an expression names. A
> *function state*, below, is a state whose operation happens to be of kind `function` and whose
> registered entry is interactive. They share a word and nothing else.

Human interaction is modeled as a `function` operation whose registered function is interactive — not as a
special human runtime. An interactive function displays state inputs and returns structured data;
transition logic remains in the state file. (Non-interactive functions — pure transforms, data fetches,
validators — use the same operation kind; a UI component is just the interactive case, marked by the
registry entry's capabilities, not by the operation.)

### 8.1 MVP Built-In Components

Suggested MVP interactive functions:

- `choose_option`
- `review_artifact`
- `edit_markdown`
- `fill_form`
- `confirm_action`

### 8.2 Function State Example

```json
{
  "id": "feature/plan/critique/human_review",
  "label": "Human Review",
  "inputs": {
    "plan_doc": {
      "kind": "blob",
      "schema": { "type": "string", "contentMediaType": "markdown" }
    },
    "critique_report": {
      "kind": "blob",
      "schema": { "type": "string", "contentMediaType": "markdown" }
    }
  },
  "outputs": {
    "decision": {
      "schema": {
        "type": "string",
        "enum": ["approve", "request_changes", "block"]
      }
    },
    "comments": {
      "schema": { "type": "string", "format": "markdown" },
      "optional": true
    }
  },
  "operation": {
    "kind": "function",
    "function": "choose_option",
    "args": {
      "prompt": "Review the critique result.",
      "options": ["approve", "request_changes", "block"]
    }
  }
}
```

The interactive function's authored surface — its prompt text and options — rides the operation's
input slots, one per argument; the operation shape gains nothing for being interactive.

This state declares no transitions: once the operation completes, no
operations remain, so the state terminates with `terminate.success` and its
validated outputs. The parent branches on `outputs.decision`.

### 8.3 Drawing a variable, and editing it

> **Status: BUILT (2026-12-11)** in `packages/hw` (`loader.ts`, `fields.ts`, `interaction.ts`;
> `WorkflowEngine.varsOf` and `InstanceVars.binding` in `engine.ts`) and `packages/hw-ui` (the props
> contract), with the deviations from the text below listed under **As built** at the end of this
> section.

A UI function drawn by name just renders; one asked through `get_ui_submit_value` also answers, once
(JaiRA decision 0035). Neither suits a text box that is edited for as long as a run lasts. So an
argument may be a VARIABLE (§4.8), written `{ "$var": "<name>" }` in `args` and resolved lexically at
load like `vars.<name>`:

```json
{ "operation": { "kind": "function", "function": "edit_markdown",
                 "args": { "text": { "$var": "draft" }, "title": "Draft" } } }
```

- **The prop is the variable's value**, and the component is drawn again whenever the variable
  changes, from anywhere — a script's code, an edge that assigns it, another component.
- **`assign(prop, value)`** is passed to every component that has a `$var` argument. It writes the
  variable behind that prop: a `var.written` with `by: "ui"`, processed between segments (§4.8). A value
  the variable's schema refuses is not written, and `assign` reports the schema's error.
- **It lives as long as the variable.** The state that draws the component may terminate at once (a
  render-only call does); the drawing stays bound while the instance that DECLARED the variable is
  live, and is drawn read-only, with the last value, after it ends.

This is the contract `@declarative-ai/hw-ui` adds beside `onSubmit`/`submitted`: a component is
handed values and `assign`, and knows nothing of scopes or the journal. A `.tsx` script gets the same
by passing a variable as a prop and assigning it in a handler (SCRIPTS.md §19).

**As built (2026-12-11).** Where the implementation differs from, or says more than, the text above:

- **How the call carries it.** A `{ "$var": name }` argument (exactly that one key) is bound to
  `.vars.<name>`, so the function is called with the value, and the names travel beside it in one
  more input, `$vars` (`VAR_ARGS_INPUT`), `{ <prop>: <name> }`, which validation does not hold
  against the function's signature. An undeclared name is a load error; so is a `$var` argument to a
  prompt operation. Only top-level `args` are read: a `$var` inside a `get_ui_submit_value`'s
  `props` is not.
- **The host side is the `InteractionHub`.** `hub.draw(registry, name, taskId?, vars?)` registers a
  UI function drawn by name (it answers `null` at once); `hub.register(…, vars?)` an asked one, whose
  `HubRequest` then carries a `drawingId`. `vars` is a `UiVarSource` — the run's engine, through
  `varsOf(instanceId)` (new) and `vars(address)`. A call passing variables is kept as a
  `HubDrawing { drawingId, component, props, vars, live }`, published through `onDrawing` when made
  and whenever its props or liveness change, which is how a host streams updated props to a window.
- **Redrawing needs the run's events.** The host forwards its engine's events to `hub.observe`
  (`EngineConfig.onEvent`): `var.changed` of a bound variable redraws, and `instance.terminated` of
  the instance that declared one makes the drawing read-only (`live: false`).
- **`hub.assign(drawingId, prop, value)`** writes with `by: "ui"` and answers `{ key, version }` or
  `{ error }` — the schema's refusal, a prop that is not a variable, or a drawing that is read-only.
- **The component's props.** `UiFunctionView` (`@declarative-ai/hw-ui/react`) takes `assign` and
  `readOnly` and passes them on; `readOnly: true` replaces `assign` once the drawing is read-only.
  `assign` and `readOnly` are host props (`UI_HOST_PROPS`), never typed as arguments.
- **A variable default is copied per declaration.** A literal `default` that is an object or array
  is cloned for each instance that declares it (before, every instance shared — and mutated — the
  definition's own object).

### 8.4 `render_canvas`

> **Status: BUILT (2026-12-12).** The contract below is built, as listed under **As built
> (2026-12-12)** at the end of this section; drawing it is the app's.

`render_canvas` is a UI function that draws a JSON Canvas document (§5.5), and the variables its
nodes show:

```json
{ "kind": "function", "function": "render_canvas", "args": { "canvas": { "$var": "canvas" } } }
```

- **The document is a variable.** A canvas state declares `canvas`, whose value is the file's document
  (its definition). Editing the canvas — moving, sizing, wiring, adding or removing nodes, typing into
  a node that is not a variable — is one `assign` of the whole document (§8.3), and the app that opened
  the file writes it back to disk. A workflow can build or rearrange a canvas the same way, by
  assigning a variable it draws with `render_canvas`.
- **Values are drawn over it.** A variable's node is drawn with the variable's current value, not its
  node's default, and redrawn when it changes. Editing it assigns the variable (`by: "ui"`), never the
  document, so a run's values never reach the file (§5.5). The host hands `render_canvas` the canvas
  scope's variables by name, each bound as a `$var` argument is (§8.3), with `assign` for each.
- **Running.** A person's "Run" on a workflow node is the `canvas.run` user event its rule listens for;
  closing the canvas is `canvas.close`, which ends the canvas state.
- **Outputs.** A node that shows an output — a backed canvas's `output` node, or a variable wired
  from a workflow node's output — is drawn with the output's value as soon as it has one, and redrawn
  as it changes (§4.3); before then it shows its default.

**Where a workflow's drawings appear.** hw journals every drawing with the address of the instance
that made it and the config it was drawn with (`ui.drawn`, SCRIPTS §18.1 and §19). Placing it is
`render_canvas`'s, from those alone:

1. **In its node.** A drawing made by a workflow node, or by anything under it, is drawn inside the
   nearest node above it in the instance tree, in place of the node's idle face (its name and status)
   while the drawing is open. Several open in one node stack, the newest in front.
2. **In a transient node.** A drawing with no node — one the backing workflow (§5.5) makes, or one too
   large for its node — is drawn in a node that exists only on the board: beside the node that asked,
   or in view for the backing workflow, with an edge to the asker, and gone when the drawing closes. It
   is never written to the file; pinning it writes a slot (3) where it stood.
3. **In a slot.** Any node may carry `slot: "<name>"`. A drawing whose config names that slot —
   `renderUI(<Redline …/>, { slot: "review" })` in a script, the same key in a state's drawing config —
   is drawn there instead. That is how an author lays out where a question or a diff appears. A slot
   no drawing names shows the node as it is.

A drawing that stays open without waiting — a redline accepted piece by piece — is placed by the same
rules as a question. `slot` is a config key hw passes through untouched; placement adds nothing to the
engine.

**hw specifies the contract, not the drawing.** Laying a canvas out and drawing it needs a screen, so
the implementation belongs to the app's canvas package (mist-weaver-framework `canvas`), which
registers it under this name. Layout it computes — a group's `layout` — it writes back into the nodes'
`x`, `y`, `width` and `height`, through `assign`, so any JSON Canvas reader draws the same picture.

**As built (2026-12-12).** The contract is built; drawing it is the app's. Where the implementation
differs from the text above, or says more than it:

- **The operation.** A canvas's board draws itself with
  `render_canvas({ canvas: { "$var": "canvas" }, variables: { <name>: { owner, readOnly?, schema?, readOnlyFields? } } })`:
  `variables` is a literal naming each variable its nodes show, who owns it (`"workflow"` for a node
  its role binds to the backing workflow, else `"canvas"`), whether a person may assign it (a backing workflow's input
  or output may not, nor a group's field that is one: `readOnlyFields`), and its type. hw exports `RENDER_CANVAS`, `RENDER_CANVAS_SIGNATURE` (`canvas`,
  an object; `variables`, an optional object; returns `null`), `RenderCanvasArgs`,
  `CanvasVariableDecl`, `CANVAS_VAR`, `CANVAS_RUN_EVENT` (`"canvas.run"`, its options `{ node }`) and
  `CANVAS_CLOSE_EVENT` (`"canvas.close"`, no options; hw-ui exports it too).
- **Outputs on the board** are variable writes (§4.3), so the hub needs nothing for them: the
  `var.changed` of a node's variable redraws it, as for any other write.
- **The host's half is `InteractionHub`.** Registered with `hub.draw(registry, "render_canvas", …)`,
  the drawing is bound to `canvas` as §8.3 says, and the hub reads each name in `variables` from the
  drawing's scope and hands the drawing `props.variables`: per name, `{ value, owner, schema?,
  readOnly?, readOnlyFields? }`, the value the run holds now. A `var.changed` of one draws it again.
  `hub.assignVariable(drawingId, name, value)` writes one, `by: "ui"`, and answers the new version or
  why not: a name the canvas does not show, a read-only one, a value that changes one of its
  `readOnlyFields`, a value its schema refuses, or a drawing
  whose instance has ended. A name bound to the backing workflow's variable is written where the
  workflow declared it.
- **What a drawing carries for placement.** Every `HubDrawing` now carries `address` (the instance
  that drew it) and, for a `.tsx` element, `present` (its `renderUI` config, from `ui.drawn`).
  `slot` is a config key like any other: `renderUI(el, { slot })`, a script call's config and a
  state's `present` all pass it through untouched, and it appears on `ui.drawn`'s `present`.
- **hw-ui** exports the props contract: `CanvasVariableView` (`{ value, owner, schema?, readOnly?, readOnlyFields? }`),
  `CanvasDrawing` (`{ id, nodeId?, slot?, title? }`), `CanvasAssignResult`, and `RenderCanvasProps`:
  `canvas`, `variables`, `assignVariable(name, value)` (answering nothing, or `{ error }`; may be
  async), `drawings`, plus the host props (`assign`, `readOnly`, …). `canvasDrawingOf(canvasAddress,
  drawingAddress, config)` answers `{ nodeId?, slot? }`: the node is the first step below the canvas
  instance on the way to the drawing's instance (hw addresses: `/` for the root, else child keys
  joined by `/`, `key:n` for a re-entry, `key[i]` for a fan-out element), and the slot is
  `config.slot` when it is a string. A drawing the canvas instance made, or one not under it (a
  backing workflow's), has no node. The host builds `drawings` from the hub's drawings with it; hw
  does not.
- **Placing drawings** — in a node, a transient node or a slot — is the board's, as the text says; hw
  adds nothing for it to the engine.

**Superseded (2026-12-11).** The contract of 2026-12-11 had `canvas` as the only prop beside the host's,
the document as the store of the text nodes' values, and no placement data on a drawing. hw-ui's
`RENDER_CANVAS`, `CANVAS_RUN_EVENT`, `UiAssign`, `UiAssignResult`, `UiHostProps`, `UI_HOST_PROPS` and
`UiDrawingUpdate` are unchanged.

## 9. Parent State Example

```json
{
  "id": "feature/plan",
  "label": "Planning",
  "title": {
    "binding": {
      "$expr": "title(.inputs.issue).title",
      "environment": { "session": null },
      "failureValue": "Planning"
    }
  },
  "inputs": {
    "issue": {
      "kind": "blob",
      "schema": { "type": "string", "contentMediaType": "markdown" }
    }
  },
  "outputs": {
    "outcome": {
      "schema": {
        "type": "string",
        "enum": ["complete", "blocked"]
      },
      "binding": {
        "$expr": ".children.critique.outputs.outcome === 'clean' ? 'complete' : 'blocked'"
      }
    },
    "plan_doc": {
      "kind": "blob",
      "schema": { "type": "string", "contentMediaType": "markdown" },
      "binding": ".children.context.outputs.plan_doc"
    },
    "critique": {
      "binding": ".children.critique.outputs.critique"
    }
  },
  "children": {
    "goals": {
      "state": "feature/plan/goals",
      "inputs": {
        "issue": ".inputs.issue"
      }
    },
    "context": {
      "state": "feature/plan/context",
      "inputs": {
        "issue": ".inputs.issue",
        "goals": ".children.goals.outputs.goals"
      }
    },
    "critique": {
      "state": "feature/plan/critique",
      "inputs": {
        "plan_doc": ".children.context.outputs.plan_doc",
        "severity_threshold": { "text": "significant" }
      },
      "transitions": [
        {
          "to": "terminate.success",
          "when": ".children.critique.outputs.outcome === 'clean'"
        },
        {
          "to": "goals",
          "when": ".children.critique.outputs.outcome === 'needs_changes' && .run.iteration < .limits.max_iterations"
        },
        {
          "to": "terminate.success",
          "when": ".children.critique.outcome === 'success'"
        }
      ]
    }
  },
  "sequence": ["goals", "context", "critique"],
  "limits": {
    "max_iterations": 3
  }
}
```

Every rule here is about `critique` — what the critique said, and whether to go
round again — so all three live on its mount and the state declares no
`transitions` of its own. The re-plan loop still lives here: `needs_changes`
transitions back to `goals`, which resets the sequence and clears the recorded
results of `goals`, `context`, and `critique`, so the next pass runs fresh
instances. On the mount they are not merely false until `critique` runs again;
they are not evaluated at all until it finishes. When the iteration limit is
reached, or critique reports `blocked`, the third rule fires and the `outcome`
output resolves to `blocked`.

The whole file type-checks statically (§6.2): the `outcome` expression is a conditional over two
string literals, so it infers as the enum `["complete", "blocked"]` and satisfies the slot's
schema; `plan_doc` projects a `markdown` artifact off `context`'s declared outputs; `critique` is
the passthrough case, an unconstrained slot bound to the child's whole outputs object; and every
child edge is reachable-proven because `goals`, `context`, and `critique` are all `sequence`
members.

## 10. Execution Lifecycle

### 10.1 State Run Status

A state run may be in one of these statuses:

```text
queued
running
waiting_for_user
waiting_for_event
sleeping
blocked
failed
completed
canceled
```

### 10.2 State Run Record

Each state run records:

- Task ID.
- State ID.
- Workflow version.
- State file content hash.
- Input artifact references.
- Output artifact references.
- Conversation references.
- Operation kind, target (prompt template/skill, or function name), and configuration.
- Settled field values — `title`, a computed `config.model`, any bound field — each with its
  error and fallback where `failureValue` stood in (§5.3).
- Commands requested.
- Commands executed.
- Commands blocked.
- Function data returned.
- Transition decisions.
- Validation errors.
- Start time.
- End time.
- Token or cost metadata when available.

### 10.3 Durable Execution

The engine must persist enough information to resume after app restart.

At minimum, the persisted data must answer:

- Which task was active?
- Which state path was active?
- Was an operation running?
- Was user input pending?
- Which artifacts had been produced?
- Did a transition already occur?
- Which workflow version was in use?

### 10.4 Async Child States

A child entry may declare `"async": true`. When the sequence cursor reaches an
async child, or a transition targets it, the child starts and the engine
immediately continues with the next operation instead of waiting. Multiple
async children may run concurrently.

Waiting is dataflow-driven; no explicit join construct is needed:

- A child whose input wiring references outputs of an unresolved async child
  does not start until those outputs resolve.
- A transition whose `when` expression references outputs of an unresolved
  async child is skipped until that child resolves.
- Each child completion triggers another round of transition evaluation.
- If no transitions apply and no children are left to run, still-running async
  children are waited for. The state terminates only when all children have
  finished and no transition applies.
- Terminating a state cancels any still-running descendant states.

Example — fan-out reviews with a dataflow join:

```json
{
  "children": {
    "claude_review": {
      "state": "review/agent_review",
      "async": true,
      "environment": { "kind": "function", "function": "claude-cli" },
      "inputs": {
        "change": ".inputs.change"
      }
    },
    "codex_review": {
      "state": "review/agent_review",
      "async": true,
      "environment": { "kind": "function", "function": "codex-cli" },
      "inputs": {
        "change": ".inputs.change"
      }
    },
    "synthesize": {
      "state": "review/synthesize",
      "inputs": {
        "review_a": ".children.claude_review.outputs.report",
        "review_b": ".children.codex_review.outputs.report"
      }
    }
  },
  "sequence": ["claude_review", "codex_review", "synthesize"]
}
```

Both reviews start without blocking. The sequence cursor reaches `synthesize`
immediately, but its inputs reference both review outputs, so it waits for
both to resolve before starting. With no transitions declared, the state
terminates with `terminate.success` once all three children finish.

Note what makes the two reviews DIFFERENT: one `review/agent_review` state, mounted twice under two
per-mount `environment` layers (§7.1a), so the reviewed state names no agent of its own and needs no
duplicate file. The two mounts load as two variants of one id.

The two producer edges into `synthesize` pass the reachability check (§6.2) even though the
reviews are async: an async sequence member is still proven to run, and "in flight" is a run-time
park, not a permanently-missing value.

### 10.5 Branch Isolation and Concurrent Tasks

Tasks may run concurrently. Isolation is Git-based:

- A task may be bound to a Git branch. The engine materializes concurrently
  active branches as separate worktrees, so concurrent tasks never share a
  working tree.
- A task may spawn subtasks that share its branch, for collaborative patterns
  such as multiple agents reviewing the same change. Coordinating writes
  within a shared branch is the workflow author's responsibility in the MVP.
- Async children of a single state run in the task's own branch context.

## 11. Safety Policy

### 11.1 Required MVP Restrictions

Agents are limited to their task's worktree of the project directory.

Agents have no read or write access to the engine-owned `.jaira/` directory,
including workflow state files and run records.

Agents cannot bypass human approval gates.

Agents cannot destroy Git history.

Agents cannot execute denied commands.

### 11.2 Git Operations

Agents may use Git constructively: commit, create branches, switch branches,
and inspect history.

The policy layer blocks operations that destroy history or discard work,
equivalent to:

```text
git push --force
git push --mirror
git reset --hard
git rebase
git filter-branch
git filter-repo
git gc / git prune
git reflog expire / git reflog delete
rm -rf .git
```

The actual implementation should block by parsed command intent, not only by raw
string matching.

### 11.3 Commands Requiring Approval

The MVP should require explicit user approval for:

- Pushes.
- Merges.
- Deployments.
- Package publishing.
- Commands that access network resources.
- Commands that modify global configuration.
- Commands that access secrets.
- Commands that install or execute remote scripts.

### 11.4 Approval Gates

Approval gates are ordinary interactive-`function` states; there is no separate policy mechanism.
The engine guarantees that an interactive function's outputs can only be produced by a
real user interaction in the app, and runtimes have no channel to write another
state's outputs. A transition guarded on such a state's outputs is therefore
user-controlled by construction.

An agent may include a recommendation in its artifacts or outputs, but a
recommendation never satisfies a gate.

## 12. Workflow Versioning

Each task run pins the workflow version it started with.

The MVP can represent a workflow version as:

- The Git commit hash when available.
- The hash of all referenced state files.
- The project-local workflow version ID.

If state files change while a task is active, the task continues using its pinned
version unless the user explicitly migrates it. The engine executes a task from
its pinned snapshot of the state files, not from the current on-disk copies.

## 13. History and Pruning

JaiRA stores state run history by default.

Stored history includes:

- State runs.
- Transitions.
- Agent outputs.
- UI outputs.
- Artifact references.
- Conversation references.

Users may prune historical records.

Pruning should preserve task correctness. A task cannot prune data required to
resume its current active state.

## 14. MVP Scope

### 14.1 Included

- Single local project.
- Single user.
- One file per state.
- Declarative JSON state files.
- Hierarchical state execution.
- Default child ordering.
- Local child-only transitions.
- Async child states.
- Typed termination outcomes.
- Schema-validated inputs and outputs.
- Generic passthrough outputs.
- Built-in UI components.
- Local agent runtime abstraction.
- Conversation artifacts.
- Artifact references.
- Durable state run records.
- Kanban board and sub-board navigation.
- Branch-per-task isolation via Git worktrees.
- Safety policy for local agents.
- Blocking on schema validation failure.

### 14.2 Deferred

- Multi-user collaboration.
- Remote hosted agents.
- GitHub or GitLab integration.
- Deployment automation.
- Arbitrary custom UI components.
- Arbitrary webhooks.
- General DAG execution beyond async child states.
- Cross-project workflow libraries.
- Rich workflow migration tooling.

## 15. Open Design Questions

These questions are not required for the first implementation, but should be
resolved before expanding beyond the MVP:

1. Should artifacts be stored in a reserved JaiRA directory, or can users choose
   project-specific artifact paths?
2. Should the state file extension be `.json`, `.state.json`, or something else?
3. Should state files be allowed to omit `id` and derive it from the file path?
4. What is the minimum built-in UI component set for a useful MVP?
5. Which local agent provider should be implemented first?
6. How should agent adapters report partial progress?
7. Should workflow validation happen continuously, on save, or only when a task
   starts?
8. What is the first task database format: SQLite, plain files, or embedded app
   storage?
9. How should subtasks relate to parent task completion?
10. Should spawned subtasks block parent completion by default?
11. How are skills (named prompt templates) authored and registered into
    `registry.skills` (project-level library format), and what inputs does a
    skill-sourced prompt render take?
12. How does a task get bound to a branch: at creation, by a state, or by the
    user?

## 16. Design Principles

1. State files are declarative.
2. States only know their own children.
3. Children return structured outputs; parents decide what those outputs mean.
4. UI components produce data; state files own transition logic.
5. Agents produce artifacts and proposals; the engine owns workflow control.
6. Transition expressions are pure and limited.
7. Schema validation is mandatory for state outputs.
8. Generic passthrough is explicit.
9. Cycles require iteration limits.
10. Workflow versions are pinned per task run.
11. Human approval gates cannot be bypassed.
12. Agent filesystem access is scoped to the task's worktree.
13. Destructive Git operations are blocked; constructive Git use is allowed.
14. Execution history is stored by default and can be pruned safely.
15. Operations run in fixed priority order: the state's single operation, then
    children in `sequence` order.
16. Entering a state creates a fresh instance; results never leak across
    instances.
17. Workflow definitions are engine-owned; agents cannot read or modify them.
18. User code runs only by approved content hash, and only from the copy frozen
    before the run began.
19. Every value in a state file may be computed; the structure those values are
    checked against — identity, mounts, spine, rules, schemas — may not.
