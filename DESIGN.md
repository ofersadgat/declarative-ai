# ai-exec: Shared AI Execution Library — Design

Status: implemented — 2026-07-22 (canonical; supersedes `JaiRA/AI-EXEC-DESIGN.md`)

> **Implementation status.** All eleven packages — `@declarative-ai/json`, `ops`, `exec`, `llm`,
> `promptop`, `validate`, `permissions`, `tools`, `hw`, `agents-api`, and `agents-cli` — are implemented
> and tested (731 tests, typecheck-clean), including the SPEC worked examples (§7.3, §9, §10.4) as
> golden tests. This document is the canonical home for the settled design: the declaration/environment
> split (§1.2), the composable wrapper stack (§1.4/§3.2), the resolution pipeline + `plan` (§1.5/§4.1),
> the session seam (§1.6/§3.6), file I/O + modality gating (§3.7), the typed operation spine (§3.1),
> the one execution seam (§3.2), and the runtime/tool/permission model (§5.1). Known limits and
> non-blocking follow-ups are tracked in §10.
> Notes: the hw engine
> executes runs in-process and emits a full `EngineEvent` stream through the
> `Persistence` port; a stopped run is continued by folding that journal and the call records
> into the machine `loadRun` constructs (`durable.ts`: `FileJournal`, `FileRecordStore`,
> `recordedExecutors`, `foldRun`) — `sessionResume: false` still; a function operation reached with no matching function
> registered is run-fatal (a rejecting function stays a state-level failure), while
> how interaction flows — block, auto-approve, refuse in a search context — is the
> workflow designer's composition through the registered functions, not an executor
> policy; conversation mode `summary` currently degrades
> to `full_history`. Neither consumer has migrated yet: JaiRA's app build is
> next (JaiRA `DESIGN.md` §14), then findmyprompt's op-vocabulary + registry-seam swap (§8.1).

Consumers: **findmyprompt** (`C:\UbuntuCode\findmyprompt`) and **JaiRA** (`C:\UbuntuCode\JaiRA`).
Companions: [API.md](API.md) (the full API reference), [SPEC.md](SPEC.md) (the
hierarchical-workflow formalism, migrated from JaiRA), [README.md](README.md) (orientation and runnable
examples), JaiRA `DESIGN.md` (the app on top of this library), findmyprompt
`DESIGN.md`/`IMPLEMENTATION.md`.

## 1. Purpose

Both consumer projects execute "AI units" and need the same machinery around
each execution: provider routing, structured output + validation + bounded
repair, error classification, retries, rate limiting, cost metering,
cancellation, and a normalized observable event stream. findmyprompt has
battle-tested implementations of most of this, extracted here from its
`src/engine/providers/**` and `src/engine/execution/**`. JaiRA's design
specifies a nearly congruent contract that is implemented here directly.

This library additionally owns the **hierarchical-workflow formalism** — the
declarative state-machine format and engine specified in [SPEC.md](SPEC.md) —
because it is app-agnostic shared infrastructure: JaiRA is the interactive
product built on the engine, findmyprompt is the optimizer built on it, and
neither owns it.

Confirmed decisions this design implements:

- One shared package set consumed by both projects.
- findmyprompt defers process-based units (no worker host yet); the contract
  supports them from day one, implementations land on JaiRA's schedule.
- Memoization treats side-effecting units soundly by including a workspace
  snapshot hash in the memo key.
- First searchable composite unit: the **hierarchical workflow**.
  findmyprompt's native op-graph remains its other multi-step formalism.

### 1.1 The declarative model (the principles every part inherits)

The organizing idea: **declare what you want, then execute it against a runtime.** An AI operation is a
*declaration* — a portable, serializable, content-hashable description of a call — that you run against an
injected *environment*. You `plan` a declaration to learn everything knowable without spending, then
`execute` it. ("Terraform for AI" is a useful first intuition — declare, inspect, apply — but only that; the
model stands on its own and the analogy is not load-bearing.) The principles below are settled and inherited
by every package.

### 1.2 Three layers, cleanly separated

Every operation splits into three layers, and keeping them apart is what makes calls portable, cacheable,
and swappable per deployment:

- **Declaration** — the pure, serializable, portable *"what"*: a `LlmConfiguration` (model **id**,
  prompt/messages, decoding knobs, reasoning, tool **declarations**, schema, output modalities, session
  ids). No functions, no secrets, no live handles — so it is content-hashable, and **its content hash is its
  identity** (§1.5, §3.4).
- **Environment** — the injected *"how/where"*: a model router (keys/endpoints), a validator, a session
  store, tool **executors**, a configuration registry, observers (logging/verification), a
  clock. Secret-bearing, non-serializable, swappable per deployment. **Every seam is optional**; the floor
  is one provider (a call that actually reaches a model errors at execution if none is present). Concretely
  this is `LlmCallEnvironment` for a direct call and `ExecServices` for the contract path.
- **Resolved transport** — internal only (`GenerateEnvironment`): the live model handle, the
  provider-adapted schema and its reverse transform, merged provider options, the built tool set. Never
  user-facing, never persisted.

`LlmCallRequest = LlmCallDefinition & { env }` is the one ergonomic bundle where a declaration and its
environment co-exist; the `executeRequest` convenience is the **only** place they mix, and it strips `env`
before anything hashes or serializes the declaration.

### 1.3 Declare, plan, execute

Two verbs mark the boundary between knowing and doing:

- **`plan(declaration)`** resolves the declaration and reports what *would* happen, entirely from the local
  model catalog — provider/model, content-hash identity, how a schema would be enforced, which
  params/modalities the model accepts, a token + cost estimate, and any fit issues. **No network, no spend.**
- **`execute`** runs the declaration against an environment through the composed executor stack. The run
  record / memo cache is the durable **state** a later identical call can be served from.

### 1.4 Separation of concerns via composition

A unit is the smallest thing that delivers its value. The prompt-executor core does exactly one thing: one
declaration → one outcome. Every cross-cutting concern — repair, rate limiting, deadline fail-fast,
sessions, memoization — is a **wrapping executor** (`Executor<RIn> → Executor<ROut>`) stacked around the
core (§3.2). Two properties make this safe rather than fragile:

- **Order encodes semantics.** `memoize` outermost caches the final (post-repair) result; per-attempt
  concerns (`rateLimit`/`deadline`) sit innermost so they apply to each attempt; `memoize` must not wrap a
  `session` layer — from outside, the resolved conversation is invisible, so a hit would replay a stale
  answer and skip the append — and it throws at composition time if you try. Inside one it is sound, and
  folds `ctx.session`'s POSITION into the key alongside `workspaceTreeHash`.
- **Loud failure, not silent degradation.** Each wrapper *consumes* its own trigger (`withDeadline` strips
  `ctx.deadline`; `withSession` strips the declaration's session ids), and the bare core **refuses** anything
  left unconsumed. A mis-composed stack fails immediately with a clear message. The `compose(core).with(…)`
  builder additionally **type-tracks** the ctx seams each wrapper reads, so forgetting one (e.g. `stepStartMs`
  after `withDeadline`) is a compile error (§3.2).

### 1.5 Resolution, parse-don't-validate, and identity

The pipeline every call config flows through, and where `plan` stops:

```text
resolve (defaults ← configRef ← inline; family-aware, replace-with-warning)
  → parse (parseLlmConfig: strict, sampling XOR reasoning)
  → hash  (content hash = identity / memo key)     ← plan stops here (+ capability/modality/cost)
  → execute (composed wrapper stack)
```

- **Parse, don't validate.** `resolveConfig` merges config fragments loosely low→high, then `parseLlmConfig`
  parses strictly — throwing on a malformed bag, an unknown key, or an illegal sampling+reasoning
  combination. A present-but-wrong-typed field is an error, never silently coerced or dropped.
- **Family-aware merge.** A higher layer that introduces `reasoning` clears accumulated sampling knobs (and
  vice versa), each with a warning — "replace, don't explode".
- **Identity = resolved content hash.** Registry ids and inline fragments are a *composition strategy*; the
  memo key is the content hash of the fully-resolved declaration that actually reaches the model. Registry
  ids are provenance only (§3.4).

### 1.6 Sessions

A session is an **append-only conversation**, and a declaration's `sessionId` is a **session ref** naming
one *at a position*. That single choice makes "continue from here" and "branch from here" the same
primitive: an id commits to content, so holding one is holding a fact rather than a name that may since
have moved. The ref is **opaque** — no executor parses it, and only the store reads its structure.

A ref may also be **unpositioned** — a conversation id on its own — and that is how "add to the end"
is said: it resolves at the head whenever it is used, so a chain of states appending in turn stays one
thread. Both spellings are refs and neither is parseable from outside, so a caller obtains the
unpositioned form from `ResolvedSession.at.id` and builds a positioned one with `SessionStore.refAt`,
never by splitting a string. A workflow publishes both after a call — the position it ended at, and
`.end` beside it (SPEC §6.1) — because which one a later state wires in *is* the choice between
continuing a thread and branching off it.

A declaration's **name is qualified by a scope**, and the scope is decided at the place that WRITES
the name — `"review"` is sugar for `{name: "review", in: <that state>}`, redirectable with
`in: "parent" | "global" | <ancestor id>`. A bare name used to be run-global, which made a loop's
second pass rejoin the first's conversation and two subtrees that both said `"main"` share one
transcript and one worktree. Scoping at the writer is what lets a reader learn what a name means
without visiting a use site; `{join: "parent" | "nearest" | "global" | <ancestor id>}` is the other
half, for a state that wants an ancestor's conversation without knowing its name, and its value is a
choice about how much structural change should break that assumption. Canonicalization happens
BEFORE the environment merge, which is the whole mechanism: afterwards a root's declaration and a
leaf's are the same value, so only the loader can still tell them apart — and it is why a root can
still set one session for a whole subtree. A scope resolves to an INSTANCE, addressed by its path,
so `fork`/retry/loop stability (§5.1) falls out rather than being configured. `fork` is a property
of the session rather than a field beside it, since as a sibling it inherited on its own and a root
writing `fork: true` branched every descendant's conversation. SPEC §7.1b is the grammar.

Resolution is a **reservation**, not an observation. `withSessionPosition` claims the next position before
the call goes out, so two writers racing the same conversation collide instead of both reading one head;
the loser FORKS. That is the whole of the repair-versus-retry rule, derived rather than configured: a
repair appends (the position it wants is free), a retry forks (the position it wants is taken). Nothing
switches on "is this a retry" — it falls out of whether the position was already claimed.

`providerSessionId` is honoured, not refused: an adapter that resumes natively (Claude Code `--resume`,
the Agent SDK) gets the handle from the record at the resolved position, and one that cannot replays the
materialized messages instead. A fork does not carry the handle across its first append, because two
branches must not write into one remote session. A call that comes back reporting a *different* handle
than the one it resumed is **divergence** — logged, and repairable by resync.

Compaction produces a **new** session with an edge back to the intact original. It is not a fork: a fork's
prefix is byte-identical, and a compacted conversation opens with a summary appearing nowhere in its
origin. `withSession` composes over a record-mode core with `withRecord` inside it — the payload IS the
conversation, so projecting it down to the op's output value any earlier would destroy what the record has
to store. The store seams themselves are §3.6; the persistence, provider matrix and known limits
are an app's concern (JaiRA's DESIGN §7.3 is the worked one).

### 1.7 Naming

- Packages are scoped `@declarative-ai/*` (§2 lists all eleven).
- `LlmConfiguration` **is** the declaration — a `Configuration` never contains a function. `LlmCallDefinition`
  adds the `CallSignature` (prompt inputs, output schema, time budget); `LlmCallConfig` is the
  sampling-XOR-reasoning union underneath.
- `LlmCallEnvironment` is the injected environment for a direct call; `ExecServices` is its contract-path
  counterpart.
- `LlmCallRequest = LlmCallDefinition & { env }` — the ergonomic bundle consumed by `executeRequest` (§1.2).

## 2. Packages

```text
ai-exec/
  packages/
    json/        @declarative-ai/json        the bottom of the graph: JsonValue/Jsonify/JsonSchema,
                                             SchemaDocument, the codec + type-name registry (x-type),
                                             schema templates ($param), inference, selectType,
                                             canonicalization + hashing, the classified error
                                             vocabulary (ErrorClass/Failure), and the shared
                                             Result/ResultWithMetrics envelope all three result types build on
    ops/         @declarative-ai/ops         the typed operation spine — the op model (ref families),
                                             the ONE function registry of discriminated entries,
                                             the Signature ⇄ schema bridge, the Metrics floor,
                                             OperationRecord, op metadata, the typed layer (§3.1)
    exec/        @declarative-ai/exec        the ONE execution seam: Executor/ExecHandle/ExecResult,
                                             the augmentable ExecServices, composition, memoization,
                                             rate limiting, deadline, retry, SessionStore
    llm/         @declarative-ai/llm         one structured LLM call end to end + the provider layer
                                             (node & edge-capable); exec-FREE. Four routes: anthropic,
                                             openrouter, local (an OpenAI-compatible server) and
                                             embedded (weights in-process), plus the weights store and
                                             the residency manager the last two need
    promptop/    @declarative-ai/promptop    PromptOp → LlmCallDefinition lowering, the prompt
                                             Executor, and the llm-aware wrappers
    validate/    @declarative-ai/validate    structural subtyping, the ONE generic binding checker,
                                             and the ajv wrapper — the only heavy dependency
    permissions/ @declarative-ai/permissions the tool-call permission model (profile × mode)
    tools/       @declarative-ai/tools       the Claude-Code-parity workspace tool library
    hw/          @declarative-ai/hw          the hierarchical-workflow formalism: state-file
                                             loader/validator, expression language, evaluator
                                             engine, snapshot hashing, and its executor (§7)
    agents-api/  @declarative-ai/agents-api  delegated agents reached through an in-process SDK,
                                             plus the normalized AgentQuery seam
    agents-cli/  @declarative-ai/agents-cli  the same adapter over a CLI subprocess —
                                             `claude` and `codex`, sharing the process seam
                                             and the MCP bridge and nothing else
```

```text
                          json
                     ┌──────┴──────┐
                    llm           ops
                     │             │
                     │            exec
                     │   ┌─────┬───┴────┬────────────┬────────────┐
                     └ promptop │   validate    permissions   agents-api
                             tools      └───────┬──────┘            │
                                                hw             agents-cli
                                                 ▲
                               ┌─────────────────┴──────────────┐
                          JaiRA app                        findmyprompt
                     (SQLite persistence impl,      (op model + registry imported
                      Electron UI, policy            from ops at IdFamily; memo,
                      authoring, worktrees)          search strategies stay put)
```

The edges, exactly: `ops → json`; `llm → json` and nothing else in the workspace; `exec → ops`;
`promptop → exec + llm`; `validate`, `permissions`, `tools`, and `agents-api` each → `exec`;
`hw → exec + validate + permissions`; `agents-cli → agents-api`.

Rules: `@declarative-ai/json` is the floor and **nothing in it can be declined** — its only
dependencies are `canonicalize` and `@noble/hashes`, both tiny and runtime-agnostic, with no `node:*`
imports (findmyprompt's `hash.ts` discipline — edge/Workflow-runtime safe). `@declarative-ai/ops`
adds only `json-schema-to-ts`, and that is TYPES ONLY, which is what lets findmyprompt adopt the same
op vocabulary without taking on the execution contract. **Packages are independently usable, and that
is enforced by test**: `npm i @declarative-ai/llm` installs no ajv, and a structured LLM call runs with
`json + llm` and nothing else. `@declarative-ai/llm` depends on the `ai` SDK + provider packages, and takes `node-llama-cpp` as an
**optional peer** — the in-process route's ~100 MB of native binaries are neither installed nor loaded,
nor followed by a bundler, unless an `embedded/` model is actually resolved (§4.1a).
`@declarative-ai/promptop` is the only thing that joins it to `exec`. `@declarative-ai/hw` **does not
depend on `promptop`** — that would drag the AI SDK and every provider package into the workflow engine.
It takes the prompt executor as a plain `Executor` (`exec`'s own type), so it never
learns that a `PromptOp` has an llm lowering; it executes child
operations through the injected `CapabilityRegistry` and `ctx.executor`. Its outward-facing ports
(`Persistence`, `CapabilityRegistry`) are defined in the library; apps supply
implementations (JaiRA: SQLite + real UI; findmyprompt: the bundled in-memory
persistence + scripted functions). Interactive behavior is no longer a
separate port: an interactive UI component is a registry entry of kind `host`
with `capabilities.interactive`. Neither consumer app is ever a dependency
of this library.

Optional capabilities declare their own seams by **augmenting `ExecServices`** (declaration merging),
so `exec` itself does not know that permissions or model routing exist (§3.2). Where a lower package
needs a capability a higher one implements, it declares instead the **minimal structural interface** it
consumes and never learns the concrete type — `json`'s three-line `OutputValidator`, which `validate`'s
ajv-backed `SchemaValidator` implements, is the load-bearing case: `promptop` needs the validation seam
without depending on `validate`, because that would put ajv back in the LLM path. Declaration merging is
used where it earns its global-namespace cost (`permissions` declares `policy`/`approve`; `promptop`
declares `modelRouter`); a plain interface is used where the type is small and universally needed
(`Workspace`'s `root` + `treeHash` live in `exec`, while the filesystem that reads them lives in `tools`).

Packages are consumed as TypeScript source (`exports` → `src/index.ts`);
consumers bundle (JaiRA via esbuild/vite; findmyprompt via Next
`transpilePackages`). Publishing compiled artifacts is deferred until the
contract stabilizes.

## 3. The Execution Contract (`@declarative-ai/exec`)

Sketches are normative in shape, not in every field name; the source of truth
is `packages/exec/src/contract.ts` (with the op vocabulary in `packages/ops/src/model.ts` and the
shared error/telemetry vocabulary in `packages/json/src/failure.ts`).

### 3.1 Operation and ExecResult

**What flows through the contract is an `Operation`.** There is ONE execution seam, and its payload is
the op model of `@declarative-ai/ops`: a `PromptOp` (one structured LLM call) or a `FunctionOp` (a
registered function). There is no third kind and no separate execution-spec taxonomy: dispatch is
`op.kind === "prompt"` → the prompt executor, `"function"` → the function executor (a registry lookup
by `functionRef`), and that is the whole of it. Because that is one ordinary seam, wrapper composition
(§3.2) reaches function ops as well as prompt ops.

**`OperationExecutor` dispatches; it is not either half.** `FunctionExecutor` owns the registry lookup,
the literal-input walk and the call; `PromptExecutor` owns the lowering and the provider call. The
dispatcher holds a reference to each and reads `op.kind`. It used to BE the function half — the lookup
and `runFunction` inlined as private methods — while the prompt half was an injected object, so one of
the two could be wrapped, subclassed and swapped and the other could not. Splitting them removes an
asymmetry, not a case: dispatch is still exactly two-way.

What the prompt slot holds is now a FAMILY rather than one class. `AgentExecutor` is a `PromptExecutor`
whose call reaches a delegated agent (§4.4), and `PromptRouterExecutor` chooses between them by the
`{route}/…` prefix of the op's model — dispatch by ROUTE, the sibling of this dispatch by KIND. None of
that adds a third op kind or a fourth registry facet: an agent is reached by being INSTALLED IN THE
PROMPT SLOT, which is exactly what keeps "there is no prompt facet" true.

Everything an op needs sits on the op or on the ctx, never on a wrapper payload in between: an op's
`input` parameters carry their bindings (so the op IS its inputs), the output schema is the op's
`output.schema`, and `workspace`/`timeoutMs`/`maxCostUsd`/`abortSignal`/`policy` are `ExecServices`
seams (§3.2).

```ts
/** What execution RETURNS — the value-or-failure envelope every layer shares, with its failure type
 *  pinned to the classified `Failure` and its metrics to `ExecMetrics`. NEVER thrown for a unit
 *  failure: always returned, and the failure branch may still carry a partial `value`. */
type ExecResult<O = ResolvedValue, M extends ExecMetrics = ExecMetrics> = ResultWithMetrics<O, Failure, M>;

// The shared envelope, declared once in `json` (§2.2):
type Result<S, E>               = { value: S } | { error: E; value?: S };  // success has NO `error` key
type ResultWithMetrics<S, E, M> = Result<S, E> & { metrics: M };
function isOk<S, E>(r: Result<S, E>): r is { value: S };                   // the narrowing check

/** What EXECUTION measures — timing and a child-call count, and nothing else. No tokens and no money:
 *  those belong to whatever ran (llm's `LlmMetrics`), and a richer `M` satisfies this floor
 *  structurally while adding its own fields. */
interface ExecMetrics {
  durationMs: number;               // wall-clock duration of the execution, ms
  startMs?: number;                 // when it started (ms epoch)
  childLlmCalls?: number;              // LLM calls a composite's children fanned out to, rolled up (a prompt op is one; a non-LLM function is none)
}

/** The classified failure — declared in `json`, and the SAME value for an llm call, an execution, and
 *  a stored record: it is not execution-specific, and it does not live in `exec`. */
interface Failure {
  classification: ErrorClass;
  reason: string;                   // the REAL underlying cause, never "retries exhausted"
  retryAfterMs?: number; rateLimited?: boolean;
}
type ErrorClass = "network-retriable" | "api-retriable" | "permanent" | "deadline"
                | "out-of-credits" | "canceled" | "policy-denied";
```

**Reading a result is `isOk(r) ? r.value : r.error`.** The success branch has no `error` key at all, so
`if (r.error)` does not compile — the narrowing checks are `isOk(r)` and `"error" in r`. A failed call
still keeps its partial `value`, which is what makes a failure diagnosable rather than empty.

**Execution returns only the op's output value.** What a *model* produced — `thinking`,
`toolCalls`, `finishReason` — is `@declarative-ai/llm`'s `LlmOutput`, and it stops at `promptop`: none
of it rides on an `ExecResult`, because none of it is meaningful for a function op. A caller who wants
the trace asks the llm layer, which is the layer that has it (§4.1).

**There is no `artifacts` channel.** A produced artifact is a `blob`-kind output slot like any other,
not a parallel output channel (§3.7).

`ExecResult` is generic in the produced value type, defaulting to `ResolvedValue` (JSON, or the bytes of
a blob slot) — never `unknown`.

`ErrorClass → action` mapping (halt / broken / defer / bad-draw) stays with
each caller (findmyprompt's evaluator, JaiRA's app); the *classification* is
shared so both callers reason over one vocabulary.

### 3.2 Executor and Events

```ts
// Generic in R — the env still REQUIRED at start(). Bare core + registry use the default (all seams
// optional); composing a ctx-reading wrapper NARROWS R so a stack's start demands exactly what it consumes.
interface Executor<R = ExecServices, M extends ExecMetrics = ExecMetrics> {
  readonly capabilities: Capabilities;      // the SAME total record a `runtime` registry entry carries
  readonly metrics: MetricsAlgebra<M>;      // how its measurements combine (across retries, child→parent)
  capabilitiesFor?(op: Operation<InlineFamily>): Capabilities;  // a DISPATCHER's per-op record, when its
                                            // entries differ; absent ⇒ `capabilities` is total for every op
  start(op: Operation<InlineFamily>, ctx: R): ExecHandle<ResolvedValue, M>;
}
// Every wrapper is `withX(config, inner?)`: `config` mirrors the ctx SEAMS it reads; providing a seam there
// drops it from what `.start` requires (`Omit`-tracked). Two ways to stack (identical nesting): direct
// nesting `withMemoize({cache}, withDeadline(core))` (inner as the last arg), or the inside-out builder
// `compose(core).with(a).with(b)` (type-tracks requirements). `composeExecutors(core, …)` is the loose
// variadic convenience. A wrapper is `ExecutorWrapper<RIn, ROut> = (Executor<RIn>) => Executor<ROut>`;
// `withDeadline()` needs `{ deadline, stepStartMs }` at start, `withDeadline({ deadline })` only `stepStartMs`,
// `withDeadline({ deadline, stepStartMs })` neither.
// The capability record is `ops`' — an executor IS what a `runtime` registry entry delegates to, so the
// two share ONE record and cannot drift. Required and TOTAL, never all-optional. That sentence is now
// literally true of the delegated agents: `createClaudeCodeFunction` builds an `AgentExecutor` and
// reads its capabilities, so the entry cannot claim an enforcement the executor does not perform.
interface RuntimeCapabilities {
  structuredOutput: boolean;        // native schema-constrained output
  sessionResume: boolean;           // can CONTINUE a conversation server-side
  sessionFork?: boolean;            // can BRANCH one. Absent ⇒ same as sessionResume, which is what every
                                    // adapter meant before codex (appends natively, cannot fork ⇒ replays)
  streaming: boolean;
  interactive: boolean;             // needs a human/renderer — search callers refuse it up front
  readOnly: boolean;                // what the read-only/plan profiles gate on
  mutatesWorkspace: boolean;        // requires ctx.workspace; memo key must include treeHash
  policyEnforcement: "callback" | "config" | "none";
  memoizable: boolean;              // sound under §3.4 keying
  runtime: "edge-safe" | "node";
}
type Capabilities = RuntimeCapabilities;

interface ExecHandle<O = ResolvedValue, M extends ExecMetrics = ExecMetrics> {
  events: AsyncIterable<ExecEvent>; // SINGLE-CONSUMER: events are delivered, not broadcast — attaching a
                                    // second iterator throws rather than splitting or hanging the stream
  result: Promise<ExecResult<O, M>>;  // resolves when done; never rejects for a unit failure
  cancel(): Promise<void>;          // genuinely stops the operation and settles `result` (a `canceled`
                                    // failure unless it finished); equivalent to aborting ctx.abortSignal
}
type ExecEvent =
  | { type: "progress"; message: string }
  | { type: "message"; role: string; content: JsonValue }         // transcript stream
  | { type: "child_result"; ref: { label?: string }; metrics: ExecMetrics }
  | { type: "command_request"; command: string; parsed?: JsonValue }  // process units
  | { type: "command_result"; decision: "allowed" | "blocked" | "approved" | "denied" }
  | { type: "output_partial"; text: string };
```

`ExecServices` is the injected seam bundle — the shared-library descendant of
findmyprompt's `RunCtx`, reduced to what *execution* (not search) needs. It is **augmentable**: each
optional package declares its own seam by declaration merging, so `exec` names only what it itself
understands:

```ts
interface ExecServices {
  meter?: BudgetMeter;              // reserve/settle/available (WalletMeter shape)
  validator?: OutputValidator;      // json's three-line seam; validate's SchemaValidator implements it
  clock?: Clock; deadline?: DeadlineConfig;   // deadline consumed by the withDeadline wrapper
  stepStartMs?: number;             // step-start origin for deadline arithmetic
  executor?: Executor;              // composite ops execute children through this
  tools?: Record<string, Tool>;     // executables the current operation may call mid-loop
  sessions?: SessionStore;          // run-scoped conversation lineage + resolution
  records?: RecordStore;            // where executions are RECORDED; a session IS its records
  sessionRequest?: SessionRequest;  // what the caller WANTS; `session` is where it resolved
  session?: ResolvedSession;        // set by withSessionPosition, read by the executor
  workspace?: Workspace;            // { root, treeHash? } — a Session-owned resource
  timeoutMs?: number;               // per-call wall-clock budget
  maxCostUsd?: number;              // per-call cost ceiling
  abortSignal?: AbortSignal;
}

// Declared elsewhere, by the package that owns the concept (§2, "augmenting ExecServices"):
declare module "@declarative-ai/exec" {          // in @declarative-ai/permissions
  interface ExecServices { policy?: ExecPolicy; approve?: Approver }
}
declare module "@declarative-ai/exec" {          // in @declarative-ai/promptop
  interface ExecServices { modelRouter?: ModelRouter }
}
// Rate limiting is NOT a ctx seam: it is construction-injected into the withRateLimit wrapper
// (composition encodes the policy; the bare core refuses unconsumed wrapper fields).
```

### 3.3 Interactive functions

The unification of "workflow UI states" and "search can't wait for humans". There is **no separate
interaction port**: an interactive UI component is simply a registry entry of kind `host` whose
capabilities declare `interactive: true` — it renders and awaits human input, and its promise is
treated like any other async value in the dataflow.

```ts
// One registry — a plain Map from `functionRef` to entry — with entries discriminated by HOW they run
// and capabilities REQUIRED and TOTAL per variant, so nothing can be "registered but uncharacterized".
type RegisteredFunction<Ctx, M> =
  | { kind: "pure";    impl: FunctionImpl;              capabilities: PureCapabilities }
  | { kind: "host";    impl: AsyncFunctionImpl<…, Ctx>; capabilities: HostCapabilities }
  | { kind: "runtime"; impl: AsyncFunctionImpl<…, Ctx>; capabilities: RuntimeCapabilities };

interface HostCapabilities { interactive: boolean; readOnly: boolean; memoizable: boolean }

registry.functions.set("choose_option", hostFunction(impl, { interactive: true, readOnly: true, memoizable: false }));
```

Errors are **data**: an impl RESOLVES a `Result` (`{ value } | { error: Failure; value? }`, plus an
optional `metrics` report) rather than throwing, so a 429 raised inside a function impl carries its
classification to the retry machinery instead of being reconstructed from `err.name`. `liftThrowing`
is the documented `catch` fallback for impls that throw anyway, and `runFunction` applies it at the one
place every dispatch goes through.

JaiRA registers its real renderer-backed implementations. findmyprompt registers **scripted
functions** whose responses come from the dataset item's fixtures, or — default for search — a
function that rejects, making any interactive state a `permanent` failure (score 0). Search contexts
therefore require either non-interactive definitions or a fixture script; both are checked before
spending money, by reading the resolved entry's `interactive` capability. The approval-gate security
property (SPEC §11.4) is preserved because registration is host-side: agents inside a unit never hold
the renderer.

### 3.4 Memo Keying

`@declarative-ai/exec` exports the canonical key function, over hashing primitives that live in
`@declarative-ai/json` (extracted from findmyprompt `artifacts/hash.ts` + `canonicalize.ts`,
RFC 8785 JCS + sha256):

```text
memoKey = sha256(canonicalize({
  operationHash,                           // hashOperation(op) — the op IS its inputs
  workspaceTreeHash?,                      // folded in whenever there IS a workspace;
                                           // REQUIRED for a `mutatesWorkspace` executor
  executorId?                              // WHO answered — so two executors sharing one cache (different
                                           // routing/registry, a real one and a stub) never collide
}))
```

That collapse is what the single execution seam buys: a **resolved op's `input` parameters carry
their bindings**, so the op already embeds the values a run was given. There is no `definition` +
`inputs` pair to hash separately and nothing asserting serializability on the caller's behalf. A blob
leaf is replaced by the hash of its bytes; a live stream throws with the remedy rather than silently
keying on object identity (§10.1).

`identify(op)` is the seam for an op with a cheaper or more canonical identity, so no caller computes
a hash it may never use. Nondeterminism is the caller's concern via findmyprompt's
existing unhashed `runId` draw-scope token — the library only guarantees the key
excludes it. For a hierarchical workflow, that identity **is** the workflow snapshot
hash folded with the op's own hash (`workflowIdentify(definition)`) — one identity for
"this exact workflow version and these inputs" across both consumers, passed as
`withMemoize({ cache, identify: workflowIdentify(definition) })`. `withMemoize` supplies the `executorId`
itself (a per-inner-executor token by default; a stable string for a durable cache). It also
**deduplicates in-flight**: N identical calls issued together share one execution rather than each
missing the not-yet-written cache, and a cache **hit reports zero** metrics, so an outer retry or budget
fold does not re-charge the time and money of the run that filled the cache.

### 3.5 Time budgets: `timeoutMs` vs `deadline` vs `withDeadline`

These three look redundant but sit at three different layers. The distinction only
matters for multi-step serverless runs; for a single call the deadline collapses
entirely into `timeoutMs` (see the note at the end).

- **`timeoutMs` — the primitive.** A per-call wall-clock *duration*, applied as
  `AbortSignal.timeout(timeoutMs)` at the actual provider call. "Cut off *this one call*
  after N ms." It appears at two layers that collapse into one number: the definition's own
  `timeoutMs` (serializable, baked into the "what") and `ctx.timeoutMs` (the per-execution limit,
  which a caller — or `withDeadline` — passes as the argument). Resolution is
  `argument ?? def.timeoutMs ?? DEFAULT`: the call-site value wins, because it is the clamp. With one
  field on `ExecServices` rather than one on a spec AND one on a definition, there is no longer a
  "definition budget above the spec limit" conflict for the core to refuse.

- **`ctx.deadline` (+ `ctx.stepStartMs`) — the window budget.** *Not* a duration for one
  call: "this serverless invocation started at `stepStartMs` and must finish by
  `stepStartMs + maxDurationMs − safetyMargin`, or the platform hard-kills it." It is
  **dynamic** (depends on `now`) and **shared** across every step in the invocation. The
  bare prompt executor does not interpret it — it **refuses** it (loud-failure discipline),
  because turning a window ceiling into a call action is a separable concern.

- **`withDeadline()` — the adapter.** The only thing that reads `ctx.deadline`/
  `ctx.stepStartMs`, translating the window budget into call behavior. It (1) **fails fast**:
  if `remainingMs = stepStartMs + maxDurationMs − margin − now` is below `floorMs`, it does
  NOT start the call and returns a `deadline`-classified failure so the caller *yields* to
  the next window (§time-vs-money) — which a plain `timeoutMs` cannot do (it would start a
  doomed call and let it get hard-killed mid-flight, losing the partial and the graceful
  classification); and (2) **enforces** the remaining window on the call itself — it clamps
  `ctx.timeoutMs` to `remainingMs`, and because that number is only advisory to an inner executor that
  may not read it, it also races the in-flight call against the window and cancels it with a `deadline`
  failure if it overruns, rather than trusting the clamp alone.

| field | answers | shape | applied by |
| --- | --- | --- | --- |
| `timeoutMs` | how long may *this call* run | absolute duration, static | always (abort signal) |
| `deadline` | when must the *whole window* end; worth starting? | relative to shared origin, dynamic | only via `withDeadline` |
| `withDeadline` | translate the window into a start/skip gate + an enforced cutoff | wrapper | you, by composing |

**Why it feels redundant (and when it genuinely is):** after `withDeadline` runs, the
deadline has been reduced to one remaining-window number — clamped onto `timeoutMs` and enforced as an
in-flight cutoff — so at the moment of the call there is just one bound. The distinction earns its keep
only through (1) the fail-fast/yield
decision and (2) the shared origin across many steps. If you make a single call and don't care
about yielding, `deadline` collapses into `timeoutMs` and you don't need it. `withDeadline`'s static
config **can** now be supplied at construction — `withDeadline({ deadline })` leaves only
`stepStartMs` (genuinely per-execution) required at `start`, and the builder tracks that in the type.
One cleanup is noted for later (not done): whether `timeoutMs` belongs in the serializable
*definition* at all, since by the "declaration is pure" rule it is arguably an execution concern.

### 3.6 The session store seam

One optional environment seam (`@declarative-ai/exec` `contract.ts`), kept as a pure interface so the
engine, the LLM layer, and consumers all share it:

```ts
// A conversation is APPEND-ONLY, and a ref names one AT a position. Lineage and resolution live here;
// the messages do not — a session IS the OperationRecords sharing a session id.
interface SessionStore<Msg = JsonValue> {
  resolve(request: SessionRequest): ResolvedSession<Msg> | Promise<ResolvedSession<Msg>>;
  fork(ref: string, seed?: string): string | Promise<string>;
  messages(ref: string): Msg[] | Promise<Msg[]>;
  compact?(ref: string, messages: readonly Msg[]): string | Promise<string>;
  resync?(ref: string, messages: readonly Msg[]): string | Promise<string>;
}
```

- **Optional.** An absent seam means the capability is simply unavailable: a session with no store is an
  error at resolve/execute time — never a silent no-op (loud-failure discipline).
- **There is no `get`/`put`.** An observe-then-write pair cannot express the position reservation: two
  calls both read head == 14, both decide "append", and the one that resumed a provider handle has
  already appended remotely by the time it loses. `withSessionPosition` resolves; `withRecord` claims the
  position by writing a record stub, and the store's uniqueness on `(session, seq)` IS the reservation —
  durable and cross-process, where a lock is neither. A loser FORKS; it must never retry at the next slot.
- A workflow injects a **run-scoped** store via `ctx.sessions` so states naming one conversation continue
  it (§7); an app-provided store takes precedence. `MapSessionStore` is the bundled in-memory
  implementation — it holds lineage AND records, because in the small the two are inseparable; apps
  supply durable ones; §1.6 is the model they implement.

**There is no blob store.** Binary data is a leaf VALUE, so hydration is the ref family's business — the
same as `text` and `json` — and a separate injected store beside that would be a second mechanism doing
the first one's job. There is no reference form to resolve: the library takes bytes, a base64 string, or
a URL, and a caller holding a content hash or a filesystem path resolves it **before** calling. That is
what keeps `json`, `ops`, and `llm` free of `fetch` and `node:fs`.

The other Session-owned resource is the **workspace** — `{ root, treeHash? }` on `ctx.workspace`. Two
plain fields, no filesystem: `root` is what every consumer needs and `treeHash` is what memoization
needs, while the fs-backed tools that actually read the directory live in `@declarative-ai/tools`.

### 3.7 File I/O and modality gating

Media is a first-class, serializable part of a declaration, closed symmetrically on input and output:

```ts
// A neutral file/media input. Exactly one source of bytes — resolved by the CALLER (§3.6).
interface FileInput {
  mediaType: string;              // IANA type: application/pdf, image/png, audio/mp3, …
  filename?: string;
  data: Uint8Array | { base64: string } | { url: string };
}
```

- **Input.** `attachments: FileInput[]` on the declaration are lowered to provider file/image message parts
  and merged into the user turn at the call boundary. Raw bytes, inline base64, and a URL the provider
  fetches are the three forms; there is no store to consult and no reference form to resolve.
- **Output.** A model-generated file lands in a **`blob`-kind output slot** — `outcome.value` carries the
  bytes when the op's output is a blob. There is deliberately no parallel `artifacts` channel: a produced
  artifact is an output slot like any other. `kindFor` derives `blob` from JSON Schema's own
  `contentEncoding`/`contentMediaType`, never a bespoke marker. Binary still bypasses the Ajv boundary.
- **Streams.** An inline-family blob leaf holds `Uint8Array | ByteStream`, and streaming is an
  input/output optimization that is **never part of a definition** — an authored document is JSON, so a
  stream only ever appears in a runtime value. Automatic materialization of a stream into bytes is *not*
  implemented (§10.1): the paths that need bytes raise instead, so the caller materializes first.
- **Modality gating at `plan`.** Each input is gated by the modality its media type requires
  (`image/*` → `image`, `audio/*` → `audio`, `video/*` → `video`, else `file`) against the model's
  `modalities.input`; each requested `outputModalities` entry against `modalities.output`. A text-only model
  handed an image input is an `issues` entry **before** you spend, not a runtime rejection after.

## 4. What Executes

There is one `Executor` interface and one payload (`Operation`), so "unit kinds" are gone as a
taxonomy. What remains is *which executor an op reaches*: a `PromptOp` reaches the prompt executor, a
`FunctionOp` reaches a registry entry. The sections below are the concrete implementations.

### 4.1 One structured LLM call (`@declarative-ai/llm` + `@declarative-ai/promptop`)

The extracted findmyprompt leaf, behavior-identical at the wire. It splits across two packages, and
the split is what makes `llm` usable on its own:

- **`@declarative-ai/llm` is `exec`-free.** `executeLlmCall(definition, environment)` →
  `generateStructured` is the whole direct path, including schema adaptation, reasoning adaptation,
  param filtering, streaming, cache-split token accounting, and provider-reported cost. It knows
  nothing about `Executor`, `ExecHandle`, or wrappers — a structured call runs with `json + llm` and
  nothing else, and that is asserted by test.
- **`@declarative-ai/promptop` is the `Executor`.** It owns the `PromptOp → LlmCallDefinition`
  lowering and the class family that applies it. `PromptExecutor` capabilities: `structuredOutput:
  true, streaming: true, interactive: false, readOnly: true, mutatesWorkspace: false, memoizable:
  true, runtime: edge-safe` (the undici long-timeout dispatcher install is node-only and conditional).
  A SUBCLASS advertises its own record — a delegated agent's is `structuredOutput: false,
  mutatesWorkspace: true, memoizable: false, runtime: node` — so the record above is this class's, not
  the family's.

  `run` is split into `protected` phases for that reason: `lower` → `applySession` → `invoke` →
  `project`. The split is where the family differs, which is one phase. A delegated agent lowers the
  same `LlmCallDefinition` (a system prompt, a turn list, a model, a tool set, a step budget — exactly
  what a coding-agent CLI is configured with) and resolves its session by the same rule; only `invoke`
  reaches somewhere else. A subclass that overrode more than that would be a second pipeline wearing
  the first one's name.

The declarative model of §1 lands entirely here:

- **The bare core (`createPromptExecutor`) is minimal** — lower the op, resolve the model, run one
  structured call, map the result onto an `ExecResult`, honor caller cancel, and *refuse* any unconsumed
  wrapper field. Repair, rate limiting, deadline fail-fast, sessions, budget, and memoization are the
  composable wrappers of §3.2, not core behavior — the generic ones in `exec`, the llm-aware ones
  (`withRateLimit`/`withBudget`/`withSession`) in `promptop`.
- **The environment is `LlmCallEnvironment`** (§1.2): `modelRouter` (the one near-floor seam),
  `validator`, `toolExecutors`, plus an `abortSignal`. `executeRequest(req)` is the convenience over
  the whole thing — a full declaration with `env` attached, split back apart before execution.
- **Two call shapes plus an environment.** A call is a `PromptOp` (the op-graph form) or an
  `LlmCallDefinition` (the direct form), each run against a separately-passed environment. The output
  `schema` lives IN the definition (via `CallSignature`) because it is declarative and serializable —
  keeping it out would force the lowering to smuggle it alongside and cast the phantom away. `timeoutMs`
  is a call-site *argument*, not a declaration field, because it is a clamp. A TEXT-mode call yields
  `LlmCallResult<string>`, not `LlmCallResult<JsonValue>` — a text call produces text.
- **`resolveConfig(layers)` composes the declaration** (§1.5): merge `[engineDefault, workflowDefault,
  registry.get(configRef), inline]` family-aware, split out the `SIGNATURE_KEYS`
  (`system`/`prompt`/`messages`/`attachments`/`timeoutMs`/`schema`) so the config bag parses strictly,
  then layer them back on. It returns ONE `LlmCallDefinition` — config knobs and signature together,
  which is possible because the config module lives *in* `llm` and can name the AI-SDK prompt types
  precisely. A `ConfigurationRegistry` (e.g. `MapConfigurationRegistry`) resolves named presets;
  identity remains the resolved content hash.
- **`plan(declaration)` is the dry run** (§1.3): resolve + content-hash identity + structured-output
  enforcement tier + param/modality fit + token/table-cost estimate, all from the local catalog — no
  network, no spend. It uses the *same* acceptance gate `executeLlmCall` filters with, so plan and
  execute cannot drift.
- **Routing is explicit.** Model ids are route-prefixed `{route}/{model}` (`anthropic` = native Anthropic,
  `openrouter` = everything else); a bare id is a fail-fast error, never guessed. The `ModelRouter`
  (`createModelRouter`) creates provider clients lazily, so a process that only calls one route never needs
  the other's key.

### 4.1a Models that run on your own machine

The `local` and `embedded` routes add no new execution seam: a locally-served model resolves to the same
`LanguageModel` the remote routes do, and everything above `resolveModel` — `generateStructured`, the
wrappers, the metrics — is untouched. What changes is the **economics**, and that is a design constraint
rather than a detail.

**A remote fleet meters you by rate and by money; your own machine meters you by memory, and the two are
nothing alike.** Rate headroom regenerates on its own, so waiting is always sufficient and a limiter only
ever has to decide *when*. Memory does not regenerate: something must be **unloaded** before something
else can load, the thing being unloaded may be in use, and the decision is *what to give up*. That is a
different kind of arbiter, which is why `withRateLimit` was not extended to cover it.

Three consequences shape the implementation.

**Loading is slow, so nothing may load at resolve time.** `resolveModel` is synchronous, and mapping a
GGUF takes seconds while fetching one takes minutes. Both local routes therefore return a handle
immediately and do their work on first use — a managed server boots inside the provider's `fetch`, and
embedded weights map on the first `doStream` (which returns `PromiseLike`, so this is within the
contract). A pleasant side effect: a router configured with a model it never calls starts nothing.

**Concurrency is bought with memory.** A llama.cpp context fixes its sequence count at load and each
sequence carries its own KV cache — measured, a 0.5B model was 374 MB of weights and 491 MB for four
4096-token sequences. So "one resident model serves many concurrent calls" is true only up to a number
chosen *at load time* and paid for in VRAM, and per-model concurrency is a residency decision rather than
a rate one. This is also why the placement tier is a property of **model + context + concurrency**, never
of the model alone: the same 32B sits entirely in VRAM at 4k context and spills at 32k.

**We do not own the GPU.** Free VRAM changes underneath us — during development of this feature it moved
by 11 GB between two commands. So the manager keeps an exact ledger of *its own* allocations, treats
capacity as a re-sampled observation, and treats admission as a prediction that allocation may still
refute. `local/` goes further: its memory belongs to another process entirely, so its residency is
declared uncontrolled rather than pretended — the same "state what you cannot do" move the codex adapter
makes with `policyEnforcement`.

The optional peer follows from the same honesty. `node-llama-cpp` ships ~100 MB of native binaries, so a
consumer who only calls Anthropic must not pay for it — which means not only declaring it optional but
making it *actually* invisible: reached through a runtime-assembled specifier so no bundler follows it
into platform shims and `.node` files for a route the consumer never used.

### 4.2 Hierarchical workflows (`@declarative-ai/hw`)

The shared state-machine engine and its executor. See §7.

### 4.3 Multi-step LLM workflows (findmyprompt)

**Not a new kind of anything.** findmyprompt's content-addressed `Operation` graphs
keep executing through `runOperation` natively, with each `PromptOp` leaf
dispatched to the shared prompt executor. Since the ops redesign the
`Operation` VOCABULARY is shared (`@declarative-ai/ops` at `IdFamily`) even though the
execution is not — so the two systems now describe operations in one language.
Where a *hierarchical* pipeline (guarded transitions, retry loops, sub-states)
is wanted, that is a workflow definition — searchable and serverless-safe today.

### 4.4 Delegated agents (`@declarative-ai/agents-api`, `@declarative-ai/agents-cli`)

There are two strategies for reaching agentic behavior, and a workflow author chooses **per operation**
which one they want:

| Quality | **Composed** (a prompt op with tools) | **Delegated** (`claude-code`, `opencode`) |
| --- | --- | --- |
| Owns the multi-turn loop | No — we drive a bounded tool loop | Yes — the agent loops internally |
| Operates on a workspace | Only via the tools we give it | Yes (a cwd + its own permissions) |
| Emits tool calls we can see | Yes, each in-loop call | Mostly no (a black box) |
| Tools | Our impls, run in-loop | Its built-ins by name, or ours, MCP-injected |

Two consequences are worth stating outright. **CLI is a transport, not a category** — a command-line
invocation is sometimes a plain function (`git status`, a linter) and sometimes the launch mechanism for
a delegated agent, so "CLI" never appears in the taxonomy; and **a prompt op with reasoning, tools, and
a step budget already *is* an agent**, because the bounded tool loop is the same machinery. Closing the
gap between composed and delegated is therefore mostly wiring and supplying tools, not building a second
loop — which is what makes "one model for coding, a second for review, a third for Q&A" a composition
choice rather than an integration project.

**That second consequence is now structural rather than aspirational.** `AgentExecutor extends
PromptExecutor` (§4.1): a delegated agent ANSWERS A PROMPT OP, lowered the same way, with the same
session rule, differing only in `invoke`. The wiring the paragraph above called "mostly wiring" was in
fact a second copy — request shaping existed twice, once in agent vocabulary
(`resume`/`forkSession`/`messages`) and once in provider vocabulary
(`messages`/`providerSessionId`) — and neither could reuse the other, so the fork rules had to be
maintained in two places and could not be tested against each other. They are now ONE inherited method
branching on ONE declared fact, `capabilities.sessionResume`: a transport that resumes natively reads
zero messages and carries a handle; one that cannot, replays. `agents-api/test/agentExecutor.test.ts`
asserts that by running the same expectations over both.

Two things follow that are worth knowing before wiring anything:

- **A prompt state can be served by an agent**, which is what makes a machine with a CLI subscription
  and no API key able to run a prompt-only workflow at all. `PromptRouterExecutor` selects by the
  model's route prefix, so `claude-cli/sonnet` picks the agent and `anthropic/claude-sonnet-5` picks
  the provider — one mechanism, expressed as a model id.
- **An agent tolerates a call that names no model.** `LlmConfiguration.model` is required because a
  provider call cannot be ROUTED without one; a delegated agent picks its own, from its own
  configuration. Refusing there would have made the zero-configuration case — the one an agent is best
  at — the one it could not serve, so `AgentExecutor` supplies an inert `agent/default` placeholder.

The adapters are built, and split by **invocation mechanism** rather than gathered into one `agents`
package:
`agents-api` reaches an agent through an in-process SDK (an optional peer on
`@anthropic-ai/claude-agent-sdk`), `agents-cli` through a CLI subprocess. Both drive the same
normalized `AgentQuery` seam and produce the same shape of `runtime` registry entry, so a workflow
authored against one runs against the other. The entry is now an ADAPTER over the executor rather than
a parallel implementation: `createClaudeCodeFunction` builds an `AgentExecutor`, runs a synthetic
prompt op through it, and maps the result back to `FunctionResult`. Keeping it is not compatibility
theatre — it is what `operation: {kind: "function", function: "claude-code"}` resolves to in every
existing workflow, and it is the subject §5.1's delegated-approval rule needs, since the engine decides
whether to wrap tools by reading a registry ENTRY's capabilities. One executor, two ways in. The `claude` adapters declare `policyEnforcement:
"callback"` — the SDK path routes each tool approval back through `ctx.approve` in-process, and the CLI
path does the same over an MCP bridge (`--mcp-config` + `--permission-prompt-tool`), because the
*guarantee* is what the capability describes, not the mechanism. `CLI_CONFIG_ONLY_CAPS`
(`policyEnforcement: "config"`) is the honest record for a caller that deliberately runs with no
approver, on an up-front posture alone. All are `mutatesWorkspace: true, runtime: node`.

**Codex is the second CLI, and it is what forced two capabilities apart.** `createCodexAgentFunction`
drives `codex exec --json`, which has no `--permission-prompt-tool` analogue at all, so no tool-use can
reach `ctx.approve` mid-run: it declares `"config"` — a sandbox pinned on every run
(`-c sandbox_mode=…`) — and is constructed with `approvalCallback: false`, so an approver is refused
rather than silently ignored. It also appends a conversation server-side (`codex exec resume <id>`) and
cannot BRANCH one, which is why `sessionFork` exists separately from `sessionResume`: an adapter that
replays a fork shapes a different request, not a slower version of the same one. Those two flags are
the whole of what `AgentCodexExecutor` has to state — the replay-vs-handle branch is read off them by
the inherited `applySession` (§4.1), so the transport declares the fact and inherits the behaviour.
Everything else
this transport cannot honour — a per-tool deny list, a native allow-list, MCP-injected tools, which it
reaches and then auto-denies — is refused loudly. A delegated agent that answers `user cancelled MCP
tool call` and reports success is indistinguishable from one that found nothing.

The canonical policy *model* lives in `@declarative-ai/permissions`; policy authoring and the approval
UI stay in JaiRA. findmyprompt adopts the adapters unchanged when it gains a worker host; until then
its registry simply doesn't register them.

## 5. Cross-cutting services

Extracted with minimal edits; all already interface-coupled. Each lives in the package that owns the
concern, and none of them is barrelled into a shared "services" module — that barrelling is exactly what
would put ajv back into `llm`'s module graph:

- **Validation** (`@declarative-ai/validate`) — `SchemaValidator` (ajv, with an injectable `$ref`
  resolver), the structural subtype checker, and the ONE generic binding checker parameterized by ref
  family. `exec` and `llm` consume only `json`'s three-line `OutputValidator` seam, so neither learns
  about ajv. **Repair** is no longer a separate loop: it is the `validation: { feedback: true }` axis
  of `withRetry` (§3.2), off by default so findmyprompt's "bad-draw scores 0, never re-roll" semantics
  are preserved; JaiRA turns it on.
- **Retry** (`@declarative-ai/exec`) — budget-gated, `retryAfterMs`-honoring backoff arithmetic plus
  the unified `withRetry` wrapper. Now that a function impl resolves a *classified* failure, this
  reaches function ops too — a 429 raised inside a registered async function is retried instead of
  being blanket-`permanent`.
- **Rate limiting** (`@declarative-ai/exec`) — `ConcurrencyLimiter`, `TokenBucket`,
  `AdaptiveRateController` (AIMD), model/provider limit resolution.
  Generalizes per-model → per-executor-pool by key. The prompt-aware `withRateLimit` wrapper and the
  token estimate it prices on live one layer up (`promptop` / `llm`).
- **Metering** (`@declarative-ai/exec` + `promptop`) — the `BudgetMeter`/reservation interfaces, and
  the `withBudget` wrapper that reserves before a call and settles after. Implementations
  (Stripe/ledger, local budgets) stay app-side.
- **Permissions** (`@declarative-ai/permissions`) — profile × mode resolution, the scope chain, and
  the `withPermission` tool wrapper. It augments `ExecServices` with `policy`/`approve`, so `exec`
  does not know that permissions exist. The model is §5.1.

### 5.1 Tools, sessions, and permissions

One primitive underlies all three: **name → binding, resolved through a scope chain**. The same shape
appears at every layer, which is why they are described together rather than as three subsystems.

#### Functions and tools

- A **function** is named host code, `inputs → output`, sync or async. It can be anything, and it is
  graph-invokable as a `FunctionOp`.
- A **tool** is a function *plus* the call-metadata a model needs to decide to call it: a `description`,
  an `inputSchema`, and a `readOnly` declaration. So **`Tool ⊂ Function`**, and one impl can be surfaced
  either way — as a graph op or as an agent tool — from one schema, with no drift.

Because a tool *is* a function, a tool's body may itself invoke another operation or a sub-workflow;
tools are not restricted to leaf host code. `@declarative-ai/tools` ships the Claude-Code-parity set
(`read_file`, `write_file`, `edit_file`, `list_dir`, `grep`, `glob`, `run_command`) — these are the
impls that turn a composed prompt operation into a coding agent, and they are **where the workspace
lives**: handing an agent "a workspace" is really handing it these tools, closed over `ctx.workspace`.

One asymmetry is deliberate: a tool's `run` **may throw**, because a tool failure travels back to the
*model* as a result it reads and reacts to. That is not the classified-failure channel a `FunctionOp`
impl uses (§3.3), and conflating them would surface a model-visible tool error as an execution failure.

#### The scope chain: static registry, run-scoped overlay

Two containers of the same shape but different lifetime and mutability:

- **Static base — the `CapabilityRegistry`**: `{ functions, skills, tools }`, three plain maps.
  Declaration-time, host-provided, shared across many runs, effectively immutable during a run.
- **Run overlay — the environment**: mutable, run-scoped state keyed by `sessionId`.

Name resolution walks **overlay → base** (local shadows global). That is what makes a rebind safe: it
writes to the overlay, so it is automatically run-scoped and can never leak into another run or mutate
shared host config. This lines up exactly with the declaration/environment split of §1.2 — the registry
is *declaration*, the overlay is *environment*.

#### Sessions: the run-scoped resource bundle

The run-scoped identity is a **resource bundle** owning
`{ conversation, workspace, permission bindings, tool renames }`. Operations sharing it share the whole
thing — the same lever as sharing a conversation, generalized from "transcript" to
"transcript + workspace + permissions + tools".

**One `session` declaration, two keys.** The bundle and the conversation used to share `sessionId`, and
they cannot once a session ref is a POSITION (§1.6) — a position moves on every call, so a
`"session"`-scoped approval keyed on it would cover exactly one operation and every fork would silently ask
for its own worktree. So the conversation follows the *resolved* ref, while the bundle keys on **what was
DECLARED** — which since scoped names is the `(name, scope)` PAIR and never the bare word, so two
subtrees that each wrote `"main"` meaning different things do not share a worktree — inherited from
the enclosing instance when an operation declares nothing. A fork, compaction,
resync, retry or loop iteration never changes what was declared, so the worktree and the permission ledger
survive all of them. It is also the answer to "states get replayed and looped — how do you tell iterations
apart?": you don't have to, since the key was never derived from the iteration.

- A session is strictly more than a transcript: the conversation is one facet of it.
- **Sharing is explicit, isolation is the default**: an operation's `session` names a `(name, scope)`
  pair; the same pair means a shared bundle, and absent means it inherits its parent's bundle while
  getting its OWN conversation. There is no implicit run-wide default conversation. Two siblings each
  writing one word are two writers and therefore two pairs — sharing is asked for with
  `{name, in: "parent"}`, which is the same explicitness rule applied to the name itself.
- **The workspace is session-owned, not runtime-owned**, and not always shared. It is default-shared
  within a subtree — a review agent reading what a coding agent wrote is the point — and overridable to
  isolate (a parallel fan-out into worktrees). Two different runtimes sharing one workspace is common
  and correct.
- **A conversation fork does NOT isolate the workspace.** Forking branches the conversation, not the
  filesystem — the same constraint Anthropic documents for `forkSession`. Two branches of one
  conversation share a worktree and a permission ledger, because both follow the declared name and a
  fork never changed what was declared. Isolating a workspace is a *separate*, explicit act. Worth
  stating outright: the isolation hook above sits right next to forking, and wiring the two together
  by accident would turn every retry into a new checkout.

#### Tool renames are just overlay bindings

The **logical tool name is the vocabulary**: an operation says it may use `read_file` and `run_command`,
and the same name means the same thing everywhere. Per-runtime differences are handled by binding that
logical name in the session-scoped overlay, so a rename is not a separate map type — it is one more
name → binding, whose value is `Tool | NativeToolRef`:

- Composed: `read_file → our impl`, run in the bounded loop.
- Delegated, native tool: `read_file → { native: "Read" }` — a redirect the adapter translates into the
  agent's alias/allow-list, because we cannot execute the agent's built-in ourselves.
- Delegated, our behavior: `read_file → our impl`, MCP-injected, so `run_command` on a delegated agent
  runs the same code as on a composed one.

`native` vs `mcp` is therefore a delegated-only concern; MCP is purely the transport for pushing our
tools into a black box.

#### Permissions: two orthogonal axes

- **Profile** — *which effects are in scope*: `read-only`, `plan`, `full`. Out-of-profile tools are
  denied outright, before mode is even consulted. Any other name is a **custom** profile resolved
  through a host-supplied `ProfilePredicate` (e.g. a `search` profile admitting only `grep`/`glob`); an
  unknown custom name admits nothing, which is the safe default.
- **Mode** — *how an in-scope call is authorized*: `allow`, `deny`, `ask`, `smart`.

This generalizes Claude Code's flat mode list rather than copying it: `default` = full × ask,
`acceptEdits` = full × smart, `plan` = read-only × ask + an exit gate, `bypassPermissions` = full ×
allow. **Plan mode is not a special case**: it is the read-only profile plus a human-gated transition
that rebinds the session's profile `read-only → full`, using the same approval-rebind mechanism as
everything else. A delegated runtime in `plan` sets its agent's native plan mode where it has one, and
routes that agent's exit gate back through our approval seam.

#### Enforcement

A wrapper around tool execution decides each call:

```text
tool call → resolve the mode for (tool, session) through the scope chain →
  allow → run the tool
  deny  → return a "denied" tool-result to the MODEL (it keeps going; not terminal)
  ask   → invoke the approver (renders UI, awaits the human)
  smart → a bound arg-inspecting policy decides, or returns `ask` to escalate
```

Three properties make this sound rather than merely convenient:

- The approval request is **wrapper-internal and never exposed to the model** — a model must never be
  able to self-authorize. It reuses the name→function machinery only as the resolution mechanism.
- The approver **returns a decision as data** (`{ decision, scope }`) and the *engine* applies the
  rebind. The approver stays a pure input-collector and the mode change becomes an observable event
  rather than a hidden side-effect.
- An operation whose tools are in `ask` mode is **not soundly memoizable** — its behavior depends on live
  human input, exactly as an interactive function is impure. This is an authoring rule the entry's
  `memoizable` capability records; nothing derives it from the resolved mode automatically.

The gate is only active when the host supplies an approver; otherwise tools run unguarded.

#### Persistence granularity — a scope chain, all in memory

When a human authorizes, they choose how long it sticks. **Every one of these is ephemeral**; nothing
here crosses the durability boundary:

| Granularity | Written to | Lifetime |
| --- | --- | --- |
| `once` | nowhere | this call |
| `session` | the session overlay | this session |
| `workflow-run` | the run overlay | this run, across all its sessions |
| `always` | the process overlay | the host process, across runs — gone on restart |

Resolution walks most-specific → least, so a narrower decision shadows a broader one:

```text
session → workflow-run → process → definition-authored baseline → hard default (ask)
```

The process overlay lives in the *host*, above any single run's engine, and is threaded into each run.

Beneath the ephemeral overlays sits the one durable layer: the **definition-authored baseline** —
a profile plus per-tool modes, authored at two levels (a workflow default with a per-state override).
This is the only permission state that is *declaration* rather than *environment*, and it is deliberately
the only place a cross-run decision can live. "Remember this forever" means editing the definition, not
clicking a permission dialog; there is no durable cross-run policy store in the decision path.

#### Delegated approval fidelity

A delegated agent routes its own loop's tool calls back through **our** approver via the SDK's
permission hook (a `canUseTool`-style callback) or, for the CLI transport, over an MCP bridge — so the
ask-UX is uniform regardless of which runtime executes. The engine hands such an entry (one declaring
`policyEnforcement: "callback"`) **raw** tools, with no engine-side wrapper, so authorization flows
through exactly one gate and injected tools are never double-gated. Where an agent offers no hook, the
fallback is to translate the policy into its native permission config — that is what
`policyEnforcement: "config"` honestly records, and it is a weaker guarantee, not an equivalent one.

## 6. Extraction Map (from findmyprompt `src/engine/`)

**Moved here** (mostly as-is; adapted imports only):

| From (findmyprompt) | To | Notes |
| --- | --- | --- |
| `providers/generate.ts` | llm | the one LLM call site |
| `providers/router.ts`, `dispatcher.ts` | llm | `ModelRouter`, lazy clients, undici dispatcher |
| `providers/structured.ts`, `reasoning.ts`, `providers/schema/*` | llm | provider divergence adapters + capability profiles |
| `providers/model-catalog.ts`, `model-catalog-source.ts`, `registry/providerConfig.ts` | llm | catalog; refresh-from-network part node-only |
| `execution/llmStep.ts` | llm | becomes `executeLlmCall` (`call.ts`) |
| `execution/retry.ts`, `providers/retry-policy.ts` | exec | |
| `execution/concurrency.ts` | exec | |
| `execution/deadline.ts` | exec | |
| `execution/errors.ts` | json | `EncodedError` + classification |
| `execution/costEstimate.ts` | llm | it prices a PROMPT's footprint |
| `schema/ajv.ts` | validate | store-backed `$ref` resolution stays injectable |
| `artifacts/hash.ts`, `artifacts/canonicalize.ts` | json | canonical serialization is definitionally a json concern; memo keying stays in exec |
| `config/llm.ts` | llm | `LlmConfiguration` hierarchy, `ReasoningSpec` — its only consumer |
| meter/scope/classification types from `execution/context.ts` | exec / json | interfaces only; the error + telemetry vocabulary lands at the bottom in json |
| `model/index.ts` | **ops** | the op MODEL, made generic over a ref family (§3.1); findmyprompt re-imports it at `IdFamily` |
| `execution/functionRegistry.ts` | **ops** | the registry, made generic in `Ctx`, entries now a discriminated union (§3.3) |
| `schema/subtype.ts` (+ its test suite) | **validate** | ported verbatim, then re-homed out of ops — a checker is not part of the op model |
| `schema/template.ts`, `infer.ts`, `selectType.ts` | **json** | pure schema/data transforms with no model dependency |
| `schema/signatureSchema.ts` | **ops** | the `Signature` ⇄ schema bridge |
| `schema/checker.ts` | **validate** | unified with hw's hand-rolled twin into ONE generic binding checker |

**Stays in findmyprompt** (the optimizer's domain): `runOperation.ts` and the rest of the EXECUTION
machinery, `evaluator.ts`, `aggregation.ts`, `stores.ts`, `searchResolvers.ts`, `yield.ts`,
`critique.ts`, all of `search/**`, `strategies/**`, `judge/**`, `meta/**`, the remaining `schema/*`
and `artifacts/*`, plus `src/server/**`, `db/**`. Note the split within `model/` and
`functionRegistry.ts`: the **vocabulary** moved to `ops`, the **execution** stayed — findmyprompt
imports the types and registry from `@declarative-ai/ops` and keeps running them itself.

## 7. The Hierarchical-Workflow Package (`@declarative-ai/hw`)

One package containing both the **engine** — state-file loader/validator,
expression language, evaluator, snapshot hashing per [SPEC.md](SPEC.md) — and
the **executor** exposing a workflow run as an `Executor`. The engine
keeps an injected-seams architecture (`Persistence` / `CapabilityRegistry` / the prompt `Executor`);
those injections are exactly the executor's constructor
arguments, and exactly what JaiRA's app supplies in its richer form.

- **Definition**: a bundle of state files (the SPEC format) + root state id, held at
  CONSTRUCTION rather than re-supplied per run — a workflow's identity is its snapshot, not a payload.
  Its snapshot hash (SPEC §12), folded with the run op's own hash, is the
  identity `withMemoize` keys on via `workflowIdentify(definition)` (§3.4). In findmyprompt the bundle
  is stored as `json_artifacts` rows; in JaiRA it comes from `.jaira/snapshots/<hash>/`.
- **Execution**: instantiate the engine with the bundled in-memory
  persistence (durable SQLite persistence is a JaiRA-side implementation of
  the `Persistence` port), a `CapabilityRegistry` of the named things states reference
  (`functions` / `skills` / `tools`), and the prompt `Executor` a `PromptOp` dispatches to. A run is
  started by a `FunctionOp` whose bound inputs are the workflow's declared inputs; terminal outputs
  become the `ExecResult`'s `value`. hw takes the prompt executor as a **plain `Executor`**, so it never learns
  that a prompt op has an llm lowering and the AI SDK stays out of its dependency graph.
- **Metrics rollup**: every child execution emits `child_result`; the
  executor folds child metrics (call counts, and spend where the metrics carry
  it) into its own so budget gates and wallet reconciliation see through the nest.
- **Cancellation/deadline**: `ctx.abortSignal` → engine cancel (cancels
  descendant operations per SPEC §10.4); a deadline hit yields a well-formed
  `ExecResult` with `classification: "deadline"` and partial metrics — never a
  hang.
- **Capabilities**: `interactive: true` (UI states supported when an interactive entry is
  registered); `mutatesWorkspace: false` today, to become true per-definition once process units
  exist. `memoizable: true` under §3.4 keying. `sessionResume: false` in v1.
- **Validation is a function of *(document, registry)*.** `validateBundle(bundle, env)` reads the
  registry it will run against, so "a `functionRef` naming nothing registered" and "an interactive
  function in a search-only workflow" are authoring errors caught before anything spends money. That
  is the deliberate consequence of capabilities being required and total on every entry (§3.3).

- **States declare their call through the same declarative pipeline.** A state whose operation is a
  `PromptOp` is dispatched to the injected prompt `Executor` — `@declarative-ai/promptop` — which runs
  the §1.5 `resolveConfig` pipeline per operation:
  `defaults ← configs.get(config.configRef) ← the state's inline config`, merged
  family-aware and strict-parsed. Each layer may carry signature fields (a shared `system` prompt, a
  per-state `timeoutMs`) alongside the config knobs; the rendered template becomes the operation prompt (a
  config-layer `prompt` is an error — there's nothing to do with two). So a workflow state's call is an
  `LlmConfiguration` declaration like any other, not a parallel config surface.

- **Sessions coordinate by declared name — but only the resources do.** An operation's `session` is the
  sharing key for its owned resources (workspace, permissions, tool renames — §5.1), and absent means it
  inherits the enclosing instance's bundle. The **conversation** is the one facet that does NOT key on
  the declared name: it keys on the *resolved* ref, a branch at a position (§1.6), and an operation that
  declares no session gets its OWN conversation rather than joining a run-wide default. The engine keys
  the built-in `conversationMode` preamble per conversation, so it lines up with the run-scoped
  `SessionStore` (§3.6, exposed as `ctx.sessions` for the llm `withSession` path).

- **Tools and permissions.** An operation may be given **tools** (`registry.tools`, referenced by
  logical name in `operation.tools`) it calls mid-loop — a composed prompt operation runs them in its
  bounded tool loop; a delegated agent gets the allow-list. Each call is gated by a **profile × mode**
  permission system (`read-only`/`plan`/`full` × `allow`/`deny`/`ask`) whose human decisions persist across
  an in-memory scope chain (session → workflow-run → process) over the workflow-authored baseline. The full
  model — composed-vs-delegated runtimes, the `Tool` seam, the session-keyed environment overlay, and
  the permission granularities — is specified in §5.1.

- **Every value is a binding; structure is not.** SPEC §5.3 lets any value position of a state file carry
  a binding — a computed `title`, a `config.model` chosen from an input, a `function` taken from a
  callable-typed input — and keeps `id`, `children`, `sequence`, `transitions` and every `schema`
  authored, because those are what the values are checked against. The loader takes the bindings out
  (`fields.ts`: `extractTopLevelFields`, `extractOperationFields`) and leaves each position empty; the
  engine evaluates them ONCE at instance entry, in dependency order with declaration order as the
  scheduling priority, writes each back at its path into a per-instance definition
  (`materializeFields`), and journals each as `value.settled`. Dependency order is the semantic and
  declaration order only a hint, since JSON promises no key order. A field's world is the inputs and the
  other fields — reading a child, an output or the operation's result is refused at load. The
  `operation` cache is keyed on the operation OBJECT rather than the state id for exactly this reason:
  a bound callee gives each instance its own.

- **Callable types are signatures.** A `prompt`/`function`-kind slot's `schema` is a `CallableSchema`
  (`ops/callable.ts`) — the callee's `input`/`output` contract, self-describing through `kind`. An
  uncalled reference infers to the operation's own contract; a call THROUGH a value (`.inputs.fn(x)`,
  the `call` node and the `op.apply` resolver) is checked against the slot's declared signature and
  dispatched demand-driven, since nothing static can name the callee. Subtyping is `isSubcallable`
  (`validate/callable.ts`): contravariant parameters, covariant output. A callable typed by kind alone is
  the §7.5.2 degradation — usable, unchecked, warned about — which is what let signature-carrying
  types land before expression-valued fields without a compatibility layer.

### 7.1 User-defined functions

[SPEC.md](SPEC.md) §7.5 specifies the authoring surface — three body forms, a signature read from
TypeScript, and a hash-and-freeze integrity model. This is where each piece lands.

**It is a third document kind, not a new subsystem.** `resolveDocument` already dispatches a
resolved name three ways: a binding form is a binding, an operation document is an operation,
anything else is data. A js/ts module joins that dispatch. Everything downstream of the loader —
`bindPositionally`, `positionalNames`, fan-out, the checker, the hasher, the engine — is unchanged,
because a module lowers to the same `FunctionOp` a registered function does. The feature is a
resolver, an extractor, and a compile cache; the call path already existed.

**One resolver, two consumers.** The require path of SPEC §7.5.4 is built once and handed to both
`ts.CompilerHost.resolveModuleNames` and the CommonJS require hook. This is the single most
load-bearing implementation constraint in the section: two resolvers would type-check a signature
against one `helper.ts` and execute another, and nothing anywhere would report it. The function is
pure path arithmetic over the search `path` plus an existence test, so it is testable without either
consumer.

**The registry is a contributor, not a fallback.** ✅ *Implemented — `reference.ts`, `loader.ts`,
`registryPath.test.ts`.*

`locate()` answers within one directory. The path is walked by `searchBare`, and that is where the
registry belongs: an entry in the list, matched by a `$REGISTRY` sentinel, answered by a predicate
rather than by a listing. The alternative — consulting the registry once the path has failed — is
what `LoadBundleOptions.documents` was, and it has one fatal property: a fallback can only ever be
last, so a project could not override a host function no matter what it wrote.

Where the path does not name `$REGISTRY`, it is APPENDED. The asymmetry is deliberate and worth
recording, because "the path is exactly what the author wrote" is the tidier rule and it is wrong
here: a path lists the places an author knows about, and the registry is not one of those. A workflow
writing `"path": ["./ops"]` is saying where its own documents live, not renouncing `claude-code`.

Two smaller consequences. `effectiveSearchPath` is kept apart from `searchPath` so `identityOf` never
sees the sentinel — folding a resolved FILE back against a root that is not a directory can only
produce nonsense. And `resolveDocument` collapses the path to the registry alone when there is no
`vfs`, because `splitAtFile` matches anything with nothing to list against: right for the "name a
state" verb it serves, and here it would let the first root swallow every callee name before the
registry was ever asked.

`registryOperation` is where the two routes converge: an entry's declared `signature` IS the slot map
`operationOf` reads off a TypeScript parameter list, so a document, a module symbol and a registry
entry produce the same `Operation` and nothing downstream branches. An entry with NO signature still
resolves, to an operation with no slots — every host function written before signatures existed is
that case, and refusing it would have made putting the registry on the path a breaking change for all
of them. What it costs is what it should: nothing said what the positions are, so there are none.

**Symbol resolution is a second route, not a change to the first.** ✅ *Implemented —
`reference.ts`, `symbolResolution.test.ts`.*

The instinct is to extend `splitAtFile`: it already walks a dotted reference from the longest file
prefix down, already collects every (file, property) split naming a file that exists, and already
keeps the runners-up. Adding `.ts` to its extensions and turning a missing property into a
fall-through looks like the whole job.

It is not, and the reason is worth recording because the wrong version passes a plausible test suite.
`splitAtFile` finds files by NAME. That is exactly right for a document, whose name IS the one symbol
it contributes — and structurally unable to find `text.slug` in `strings.ts`, because nothing in the
reference names `strings`. A name-driven resolver answers only the coincidental case where the symbol
happens to share its file's name, which is the case the feature does not need.

So `locate()` tries two routes in one directory:

1. `splitAtFile` — the document split, untouched. A document always wins, so nothing that predates
   modules can be captured by one, and every existing caller resolves exactly as it did.
2. `ReferenceOptions.symbols` — a `SymbolIndex`, asked for the whole dotted symbol. Reached only
   where step 1 throws.

`searchBare` and `searchRoots` then fall through entry by entry as they always have, accumulating
`PartialMatch`es from any `SymbolMissError` so the final failure can say what *was* found. That
accumulation is the only new state the algorithm carries and it exists entirely for the message.

**`splitAtFile` also filters by whether the document PROVIDES the property**, under a strict flag —
so the prefix rule is one rule rather than a module special case. This is the only place resolution
reads a file instead of listing a directory, and `ReferenceOptions.documents` caches the parse so it
happens once per file rather than once per candidate.

**`resolveReference` runs two passes.** The strict one applies the rule; a `SymbolMissError` from it
re-runs relaxed, which is precisely the pre-module algorithm — first name match wins, and
`selectProperty` reports the missing property against the file lacking it, where the value is read.
If the relaxed pass also finds nothing, the STRICT error is thrown, because that is the one carrying
the near misses. The alternative was choosing between the new rule and the old diagnostic; re-running
is cheap enough (documents are cached) that neither has to be given up.

A pleasant side effect: the within-directory "also matches" warning got sharper for free. Two
candidates are ambiguous only when both genuinely provide the symbol, so a `user.json` lacking
`address` no longer warns about competing with `user.address.json`.

Resolution stays first-match-wins with its early exit: nothing is merged, no namespace is assembled,
and the first module contributing the whole symbol ends the search. One symbol resolves to one file,
which is what keeps §7.5.5's one-file-one-hash property intact — a file that was searched and missed
is not a contributor and does not enter the snapshot.

**The index.** ✅ *Implemented — `moduleExports.ts`, `moduleIndex.ts`, and their tests.*

`moduleSymbols` reads one module into a table of *fully-qualified symbol* → *property path in the
export namespace*. The two coordinates differ and conflating them is the bug worth naming:
`export default { text: { slug } }` contributes the symbol `text.slug` at property
`["default", "text", "slug"]`. That namespace shape — `default` plus the named exports — is what a
transpiled CJS `module.exports` already looks like, so a value is read out with the same
`selectProperty` a JSON document's property goes through.

Extraction is a **parse**, not a `Program`. Contributed symbols are syntactic — the keys an author
wrote, not the type of anything — so this needs no module resolution, no tsconfig, and none of the
transitively imported files. Only the *signature* of a symbol actually called needs the checker, and
that happens later, for the one symbol that was reached rather than for every symbol on the path.
`typescript` is therefore a dependency of this package but is imported on FIRST USE, so a consumer
that never sees a `.ts` file never loads the compiler.

`createSymbolIndex` hands back a **synchronous** lookup that reads each directory on FIRST ASK, and
the reason is not performance. A state's search `path` is discovered *while the tree is being loaded*
— `resolutionEnvironment` walks the environment chain, and a state may declare its own — so the set
of directories to index cannot be enumerated in advance. An eager index would either silently miss
whatever a per-state `path` names or force a two-pass load.

The single `await` is the compiler import; `createSourceFile` and everything after it are ordinary
synchronous functions, which is why `moduleSymbols` is split into an async wrapper over a sync core
(`moduleSymbolsWith`). One await at startup, then a sync seam called from a sync resolver called from
a sync `loadBundle`. `buildModuleIndex` keeps the eager form for the freeze, which has to read
everything anyway.

Entries are read in sorted order, so which of two files contributing one symbol wins is a property of
their names rather than of directory-listing order; a collision inside one directory warns, since
there is no path order to appeal to there.

Parsed tables cache under the same content hash §7.5.5 computes for approval — one hash per file
serving integrity, this index, and (later) the transpile cache.

It indexes **approved files only**. Otherwise indexing an unapproved module is how a workflow
discovers it exists, and a file could shadow a symbol before anyone agreed to run it — so "an unknown
file is an unapproved file" holds for symbols as well as for loads. `ModuleIndexOptions.approved`
is the seam; absent, every module contributes, which is what an in-memory bundle wants.

Note the ordering constraint this creates. The index makes bare-name resolution depend on module
*contents*, and contents are what the approval gate governs — so indexing an unapproved module must
not be how a workflow discovers it is there. The index is built over approved files, and an
unapproved module contributes nothing until it is approved, which keeps "an unknown file is an
unapproved file" true of names as well as of loads.

**Embedded bodies compile to the same artifact a module is.** ✅ *Implemented — `functionBody.ts`.*

`synthesizeBody` wraps an authored body in `export default function (…) { … }` and stops there. It
does not run anything, and that is the point: an embedded body and a module form become the same kind
of input to the same compiler, so exactly ONE execution path exists downstream rather than a second
one that has to be kept in step.

`classifyBody` decides statement-list versus single-expression by parsing and asking whether the
result is exactly one `ExpressionStatement`. Two ordering details are load-bearing:

- **The leading-`{` check runs before the parser is consulted.** `{ score: s }` parses as a labelled
  statement and `{ score: s, reasons: r }` is a syntax error at the comma — so the parser's answer
  for an ordinary returned record is "Expression expected at offset 12", which sends the author
  looking anywhere but at the brace. The brace is the one thing they need to change, so it is checked
  first and reported as itself.
- **Syntax errors are reported against the AUTHORED text**, before a wrapper exists. Transpiling to
  find out would report offsets into generated code the author never wrote.

`returnsSomewhere` asks "is there a return at all", not "does every path return" — an `if` with no
`else` is ordinary, and definite-assignment analysis is not this checker's job. It descends through
blocks, conditionals, loops, `try` and `switch`, and stops at function-like nodes, since a return
inside a callback returns from the callback.

The parameter order comes from `positionalOrder`, lifted out of `lowerExpr` into `format.ts` so a
call and its callee cannot disagree about argument order — a bug that would otherwise type-check. A
module form gets that ordering free from its parameter list; an embedded body has none, so the
document's `index` (or key order) supplies it.

**Transpile and execution split async from sync, and the artifact between them is the frozen one.**
✅ *Implemented — `moduleLoader.ts`.*

`prepareModules` resolves the import closure and transpiles it (async — the compiler is imported on
demand); `LoadedModules.execute` runs a module (sync — `require` is, and the engine calling a
function is no place to await a compiler). The split is not just a signature convenience: what
`prepare` hands back, the emitted JavaScript for every file in the closure, is exactly what §7.5.5's
freeze copies into the snapshot. Preparing and running are separate because *approving* and running
are, and a design where discovering a module's imports required running it would have no moment at
which to ask. A test pins that gap directly.

The closure is walked from the SOURCE's AST rather than by scanning the emit, so a `require(` inside
a string literal is not an import — also pinned, because a regex over emitted code is the obvious
shortcut and it is wrong.

Resolution is `resolveSpecifier`: the reference grammar's four spellings (`$VAR`, relative,
absolute, bare) over a require path from `requirePathFor`. One subtlety the first implementation got
wrong and the tests caught: **`./helper.js` must resolve to `helper.ts`.** Under TypeScript's own ESM
rules an import names the EMITTED file — this package's sources are written that way throughout — so
without the rewrite a module's imports are unwritable in the dialect the module is written in. The
exact spelling is still tried first, so a real `.js` beside a `.ts` wins when it is the one named.

Execution is the CommonJS wrapper via `new Function`, not `node:vm`. `vm` is not a security boundary
and this is not a sandbox (§7.5.4 says so outright), so the honest primitive is the cheap one; a
`//# sourceURL=` trailer is what puts the module's own path in a stack trace instead of
`<anonymous>`. The module cache is populated with the empty exports object BEFORE the body runs,
which is what makes an import cycle terminate with a partial namespace — ordinary CJS semantics, done
on purpose rather than discovered.

Builtins are refused with a message naming them rather than silently resolving to nothing. Supplying
them is a host decision, and pretending otherwise would read as containment this layer does not
provide.

**Signature extraction needs a `Program`, not a parse.** ✅ *Implemented — `signature.ts`,
`wireType.ts`, `marshal.ts`.*

Resolving an imported interface, flattening a conditional type, or instantiating a generic all
require the `TypeChecker`; the parser alone yields only names and syntactic annotations. That is why
it runs HERE, for the one symbol actually called, rather than for every symbol on the path — and why
it is worth caching. The measured cost bears that out: a first `createProgram` is ~600ms against
single-digit milliseconds for the whole symbol index.

`createProgram` runs over a `CompilerHost` backed by the workflow's `Vfs`, with
`resolveModuleNames` overridden to call **`resolveSpecifier`** — literally the function the require
hook uses. This is the constraint the whole feature turns on: two resolvers would type-check a
signature against one `helper.ts` and execute another, and nothing anywhere would report it. Only lib
files fall through to the real disk, because `Date` and `Array` live inside the `typescript` package
and a checker without them cannot type the very type the marshalling table exists for.

`DEFAULT_COMPILER_OPTIONS` sets `strict` and `noImplicitAny`, and that is load-bearing rather than
taste: §7.5.2's rule is "`any` → untyped", so under a lax configuration every unannotated parameter
is implicitly `any` and the feature turns itself off with no error anywhere.

**The conversion fails closed, in two distinct ways.** Keeping them apart is the point, because
§6.2's checker is deliberately conservative and feeding it machine-translated schemas is exactly how
that turns into false confidence:

- **Unrepresentable → error.** `bigint`, `symbol`, a function type, `Map`/`Set`. A signature that does
  not describe the call is worse than one that will not compile, because the lie survives.
- **Unconstrained → untyped, with a warning.** `any`, `unknown`, an uninstantiated generic. The
  universal schema is what §6.2 already defines; the warning names the parameter, because silence is
  precisely what §6.2 argues against for undeclared outputs.

Marshalled types are not an exception to that rule but an instance of it: `Date` is representable
*because a marshaller exists*, so the table is the whole of what makes a non-JSON type legal and
adding one means adding a marshaller rather than loosening a check.

**Marshalling is schema-driven, so the traversal composes.** The wire schema carries the marker
(`format: "date-time"`), and `marshal.ts` walks value and schema together — so `Date` needs one table
entry and `Date[]`, `{ when: Date }` and a `Date` nested three levels down need none. `needsMarshalling`
answers "is there anything to do" once per schema and caches it on a `WeakMap`, so an ordinary call
does not deep-walk its own arguments to discover there was nothing to convert; the fast path returns
the very same object. One traversal serves both directions, because the document being walked is the
same and only which half of the marshaller runs at a leaf differs.

Two smaller decisions worth recording. `T | undefined` becomes `optional`, not a union with `null` —
JSON Schema spells absence as `required`, and conflating them makes every optional member a different
claim. And the trailing `AbortSignal` of §7.5.6 is dropped from the wire signature entirely rather
than becoming a slot nobody could fill.

**Emit is per-file `transpileModule`, checking is whole-program.** The two are separate calls with
separate lifetimes: checking answers "what is the signature and is the body sound", emit answers
"what runs". `isolatedModules` is set in the default configuration so the constructs per-file emit
cannot express are refused at check time rather than at run time.

**Three caches, all keyed on the same content hash.** The hash computed for approval also keys the
extracted signature and the transpiled output, so a file is hashed once and the result serves
integrity, typing, and emit. The live caches additionally key on the compiler configuration and the
TypeScript version — emit is not stable across versions (helper emission, downleveling, the CJS
interop wrapper have all changed), and a cache that ignores the compiler silently serves stale
semantics after an upgrade. The *frozen* copies need no such key: they hold emitted JavaScript, so
replay never invokes the compiler at all.

**The snapshot fold.** ✅ *Implemented — `integrity.ts`, `WorkflowBundle.moduleDigest`.*

`snapshotHash` hashes resolved states on the stated grounds that "what was referenced is inlined, and
a change to what anything lowers to is a different hash by construction". A module reached by name
breaks that premise — it is not inlined — so `FrozenModules.digest` is spliced into the hashed
document alongside the states. Without it a task pinned to a snapshot would run edited code under an
unchanged version, the exact failure resolved-form hashing exists to prevent; with it,
`workflowIdentify(definition)` (§3.4) continues to mean what it says.

The key is OMITTED entirely when there is no digest, rather than hashed as `undefined` or as an empty
string. That is what keeps every snapshot taken before modules existed byte-identical —
`{ rootId, states }` still hashes to what it always did — and it is pinned by a test rather than left
to inspection.

`moduleDigest` is over `(basename, hash)` pairs, and both halves of that choice are deliberate. Not
full paths, because those are machine-specific (`/home/…` against `C:/Users/…`) and a snapshot that
differs between two machines running the same workflow is not an identity. Not content alone, because
within one directory the winner of a symbol collision is decided by filename order (`moduleIndex`) —
so a rename can change which code runs while every content hash stays the same. The basename is the
machine-independent part that captures it.

**Approval and the freeze.** `pendingApprovals` runs the closure walk with no gate, which is the only
way to discover what a workflow reaches, and is safe precisely because preparing does not execute
(§7.5.4). It reports the current source alongside the hash — a hash alone is nothing a person can act
on — and reports `previousHash` only for a re-approval, because "should this run at all" and "here is
what changed" are different questions and only the second can be answered by looking at a diff.

`freezeModules` then verifies and returns the EMITTED code, which is what makes a frozen run actually
frozen: a stored hash can only detect drift and refuse, never execute the version that was approved.
Storing the emit also removes the compiler from replay, so a toolchain upgrade cannot change what a
pinned run does. Failures name every offending file at once rather than the first, split into "never
approved" and "changed since approval" — a person about to be asked for approvals wants the list.

`isVendored` keys the `node_modules` exemption on the RESOLVED path. A rule spelled "bare imports are
exempt" would leave open exactly the hole approval closes, since the require path lets a bare
specifier reach a plain file in a search entry.

**`operation.function` resolves along the path, and the last separate namespace goes with it.** ✅
*Implemented — `loader.ts`, `registryPath.test.ts`.*

It meant "a name in `registry.functions`" and did not search, which had two consequences worth
stating together because only one of them is obvious. A state's own call was the one call in the
system that could not reach a document or a module. And the registry was a namespace only that field
could address — so there was no way to override a host function, and a host wanting one callable from
an expression had to ship a document restating the parameters its implementation already had.

`desugarOperation` resolves it through `resolveOperation`, the same seam an expression's callee goes
through, and binds the state's `input` and `args` into the callee's declared slots. One rule at the
call site: the callee's slot carries the TYPE, the caller's carries the VALUE. A state that restates
a slot overrides only what it restated, so a caller cannot quietly re-type a parameter it does not
own; the state's `outputs` win where it wrote any and the callee's stand where it did not, so a
module's return type reaches a state that declared nothing.

A name resolving NOWHERE keeps its older meaning — a bare ref the engine looks up at dispatch. Not a
compatibility shim: an unregistered `functionRef` is a validator WARNING by design, because a state
the run never enters never needs its function and leaving one unregistered is how a search context
refuses a human gate. Turning it into a load failure would take that away.

`resolving` is the one piece of state this adds, and it exists for a shape that reads as a cycle and
is not one. `functions/shout.json` declaring `{"function": "shout"}` is the ordinary way a document
types a registered implementation — but `function` searches the path now, so desugaring it asks for
`shout` again and finds the same file. Suppressing the inner resolution is what makes the document
mean what it reads as: THESE slots, dispatched to the registered `shout`.

**Checking a call needed the required-slot check rescued, not extended.** It asked "does the
operation declare a slot of this name", which stopped meaning anything the moment the callee's slots
were copied onto the operation: every declared parameter is present whether or not anybody supplied
it, and the check could never have fired again. It asks what it always meant — will anything FILL
this slot — and that is two predicates rather than one approximation, because the answer genuinely
differs. A state's operation is dispatched with `{ …instance.inputs, …resolved.values }`, so a state
whose declared input shares the slot's name fills it with nothing wired; an embedded call has no
enclosing instance to spread in, since `resolveEmbedded` binds the producer edge's `parameters` and
nothing else. The other direction — an argument past the last slot — was a silent DROP in
`bindPositionally`, tolerable while slots came from a hand-written document beside the call and not
once a signature can change under a call site that still type-checks.

**Validation becomes a function of *(document, registry, approvals)*.** It was already a function of
document and registry (§3.3) so that "a `functionRef` naming nothing registered" is an authoring
error rather than a runtime one. LOADING is one too now, for the same kind of reason: a callee's
declared slots are what a call binds against, and for a host function those slots live on the entry. Approval status is the same kind of fact, known at the same moment,
and it produces the same kind of error — with one difference in severity: an unapproved module is a
*blocking* condition at freeze time, never a warning, because a run is not the moment to decide what
code to trust.

**Persistence.** hw owns the compiler, the resolver, and the evaluator. The durable approval record
rides the existing `Persistence` port rather than a new one — it is per-machine state about a file,
which is what that port is for, and JaiRA's SQLite implementation is where it actually lands. Frozen
emit is written beside the state files in `.jaira/snapshots/<hash>/`, which already holds the bundle.

**Capabilities.** ✅ *Implemented — `userFunctions.ts`, `USER_FUNCTION_CAPABILITIES`.*

A user function declares into the existing `pure | host | runtime` union (§3.3) rather than sitting
outside it, so permission gating and search refusal keep reading a definite value instead of falling
through an `undefined`. `memoizable: false` per SPEC §7.5.6 — freezing pins *which code runs*, and
says nothing about whether that code returns the same answer twice. `readOnly: false` is the same
honesty on a different axis: §7.5.4 says this is not a sandbox, so a function can write a file, and
declaring otherwise would let one run under a profile that meant to forbid it. `host` rather than
`pure` because a `pure` impl is synchronous.

That record has to live on an ENTRY, which is why `UserFunctions` hands back `RegisteredFunction`s
rather than callables. Bare impls left the capabilities, the signature and the error contract to
whoever merged them — so the claim this module opens with held by convention, and `memoizable` was
something a host restated from memory rather than something the spec decided. The ctx type is
`unknown`, which is not a widening but the fact: nothing reaches a user function but its parameters
(§7.5.6), and an `unknown` parameter is assignable from any registry's `Ctx`, so the merge needs no
cast. `liftThrowing` supplies the error contract with the function's ref as context — `runFunction`
would classify a throw by the same rules, but as the fallback for impls nobody lifted, and without
the prefix naming which function raised.

**Deadlines are weaker here than at a provider call, and the type should not pretend otherwise.**
§3.5's `timeoutMs` is applied as an `AbortSignal` the provider honors. User code honors nothing: the
signal is offered as an optional trailing parameter (SPEC §7.5.6) and a function is free to ignore
it. So the enforcement is a race, and a race abandons rather than terminates — and against
synchronous code that never yields, the timer does not fire at all. `withDeadline`'s in-flight
cancellation has the same shape and the same limit; this is the existing mechanism applied to a
callee that cannot be compelled, not a new one. Genuine termination would mean `worker_threads` and
`terminate()`, which buys a structured-clone boundary (better for `Date`/`Map` than JSON) at the cost
of per-worker module loading. Not in v1; noted because the marshalling design should know it is a
plausible destination.

**Dependency consequence.** `typescript` becomes a runtime dependency of hw and brings a Node-only
path (`require`, fs). It is reached through a dynamic import for the same reason `loadBundleFromDir`
is — so the cost is paid by callers that define functions in TypeScript and by no one else, and the
package stays edge-safe when the feature is unused.

## 8. Consumer Migration Plans

### 8.1 findmyprompt

1. Re-point the `RunCtx.executeCall` seam at the shared call: the default inline path and the WDK
   step both call `executeLlmCall(definition, environment)` (or, for the contract path, an injected
   `Executor.start(op, ctx)`) instead of findmyprompt's own `executeStructuredCall`. Pure refactor,
   gated on the existing test suite.
2. Replace the moved modules (§6) with `@declarative-ai/*` imports; delete the
   originals.
3. Replace `model/index.ts` and `functionRegistry.ts` with `@declarative-ai/ops` imports at
   `IdFamily` (+ `Ctx = RunCtx`). The property renames (`textId` → `text`, …)
   change the canonical serialized content and therefore the content ids: findmyprompt RESETS its
   storage and re-seeds. No compatibility layer, no dual canonical form (decision #7).
   `runOperation`, stores, search, and judges stay put — only the vocabulary is shared.
4. **No third op kind is needed.** What was sketched here as a composite `ExecOp` leaf is subsumed
   by a plain `FunctionOp` (§3.1): a sub-workflow, a composite unit, and a
   delegated agent runtime are all registered async functions, distinguished by the resolved
   registry entry's capabilities rather than by the op shape. A hierarchical-workflow candidate is
   a `FunctionOp` whose search space ranges over its definition bundle.
5. WDK note: such a step's replay-safety comes from the memo (§3.4), the same property `PromptOp`
   steps rely on today.

### 8.2 JaiRA

1. The engine is developed here as `@declarative-ai/hw`; JaiRA's repo keeps the app:
   Electron shell + renderer, durable SQLite `Persistence`, task/board model,
   policy authoring + approvals UI, Git worktree management, WSL exec layer.
2. JaiRA `DESIGN.md` §8's `RunnerAdapter`/`RunSpec`/`RunHandle` are this
   library's `Executor`/`Operation`/`ExecHandle`. The `llm_api` adapter
   is `@declarative-ai/promptop` over `@declarative-ai/llm`; delegated agents are
   `@declarative-ai/agents-api` / `@declarative-ai/agents-cli`.
3. The engine's `RunnerRegistry` port *is* the `CapabilityRegistry`'s `functions` facet; its `UiBridge`
   port is an interactive `host` entry registered there (JaiRA's renderer-backed implementation
   preserves the SPEC §11.4 approval-gate guarantee).
4. JaiRA design phases 1–3 (expression language, loader/validator, engine
   core) execute in this repo; JaiRA phases 4+ consume it.

## 9. Phasing

1. **Extract** — this repo; moved files with tests; findmyprompt's suite is
   the acceptance gate for the eventual swap (no behavior change intended). **Done.**
2. **Execution seam** — findmyprompt re-points its call site at the shared `Executor`; `@declarative-ai/hw`
   engine work proceeds here against the same op vocabulary.
3. **Hierarchical workflows** — the `@declarative-ai/hw` executor once the engine
   core is headless-runnable; findmyprompt registers it; first end-to-end:
   optimize a small prompt-only workflow's prompts against a dataset. **The executor is done**;
   findmyprompt's adoption is not.
4. **Delegated agents** — `@declarative-ai/agents-api` / `agents-cli`, built as JaiRA phases 4–7 need
   them; findmyprompt adoption waits on an execution host. **The adapters are done.**

## 10. Risks and Open Points

- **Contract churn across three repos.** Mitigated by sequencing: extracted
  from working findmyprompt code; JaiRA consumes types before writing
  executors. File-linked workspaces until the contract survives phase 3;
  publish then.
- **Content ids move when the op vocabulary does.** The ref property renames (`textId` → `text`, …)
  change the canonical serialized content and therefore every content id: findmyprompt resets its
  storage and re-seeds rather than carrying a compatibility layer. Needs focused review of
  findmyprompt `artifacts/factories.ts` at the swap.
- **Engine embedding assumptions.** `@declarative-ai/hw` must never acquire
  Electron/SQLite hard dependencies — better-sqlite3 stays behind
  `Persistence`: hw ships JSON-lines files and memory (`durable.ts`), a host with a database writes
  its own and folds it with the same `foldRun` (JaiRA keeps SQLite).
- **Repair vs findmyprompt eval semantics.** Repair is opt-in per composition
  (`withRetry({ validation: { feedback: true } })`, default off) to avoid perturbing its statistical
  discipline; JaiRA turns it on.
- **`interactive` fixtures under search.** Scripted interactive-function
  responses become part of the dataset item's identity; they must be included
  in the item's hashed content or scores aren't reproducible.
- **Spec/implementation co-location.** [SPEC.md](SPEC.md) here is the
  canonical formalism spec (see its preamble for which sections are normative
  for this library vs. JaiRA-product context).

### 10.1 Known limits and deferred follow-ups (none blocking)

The design above is implemented; these are the places where it is knowingly incomplete. Each is
non-blocking, and each lands green on `npm run typecheck` + `npx vitest run`.

- **Stream materialization is not implemented.** A blob leaf may hold a `ByteStream`, but nothing
  converts one to `Uint8Array` on demand. Three paths genuinely need bytes — hashing an op for a memo
  key, fanning one blob producer out to two consumers, and storing a result inline — and today they
  raise with the remedy rather than draining the stream. The intended semantics when it lands: an
  idempotent, in-place upgrade of the *runtime* value (never the definition), with the in-flight promise
  cached on the leaf so two consumers never both drain it, `abortSignal` tied to `reader.cancel()` so
  the source cannot leak, and a consumption failure failing the op immediately and non-retriably with
  the underlying message under a context prefix. Note fan-out is *statically* known — the validator
  already sees two consumers of one producer — so it is a bind-time decision, not a runtime discovery.
- **Shrink `ExecServices`** toward only what the bare core needs (the wrappers take their deps at
  construction now; the ctx bundle can lose the fields no core reads). The `ExecServices` augmentation
  mechanism (§3.2) is the first half of this — `exec` no longer *names* the optional capabilities.
- **Key `withMemoize` off `plan`'s resolved content hash** — unify the memo-key identity with the plan
  identity (§1.5, §3.4).
- **Fold tool-call / file outputs into the `withSession` transcript** (today it folds text + structured
  value only).
- **Forward `outputModalities` per-provider** (declarative + `plan` surfaces exist; the per-provider request
  wiring, like reasoning adaptation, does not).
- **The provider-side session path (`providerSessionId`) is unimplemented** — `withSession` refuses it,
  loudly, rather than silently starting a fresh conversation.
- **Register codecs for a real rich type** — the `x-type` / `Codec` machinery
  is in place with an empty `TypeRegistry`; no type has claimed a name yet.
- **Consumer-side `anyOf` in the subtype checker** — still the documented next addition, still unforced
  by any real workflow.
- **Verify provider tools + schema-with-tools against a live provider** (wired structurally, unverified).
- **The delegated-agent boundary mappings are unverified against the live SDKs.** `agents-api`'s message
  and `canUseTool` field names, and `agents-cli`'s subprocess/MCP mapping, are documented and tested
  against fakes but not build-checked against an installed `@anthropic-ai/claude-agent-sdk`. An
  `opencode` adapter is not built.
- **Whether `x-type` constraint checking wants variance.** A `DateTime` slot rejecting a bare-number
  producer is clearly right; whether a *wider* named type should accept a narrower one needs a real case
  before it is modeled.
- **hw's loader does not use `kindFor`.** `loader.ts`'s local `kindOf` defaults a string-typed schema to
  `text` without consulting `contentEncoding`/`contentMediaType`, so an artifact slot must currently
  declare `kind: "blob"` explicitly even though `ops`' `kindFor` would derive it. Routing the loader
  through `kindFor` is the fix.
