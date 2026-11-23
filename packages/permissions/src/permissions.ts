/**
 * Tool-call permissions (DESIGN §5.1, "Permissions: two orthogonal axes"). An agent's tool call is authorized by a MODE —
 * `allow` / `deny` / `ask` — resolved through a scope chain of in-memory overlays plus the workflow-authored
 * baseline. On `ask`, an interactive approval collects a human {@link PermissionDecision}; its `scope`
 * decides how long the choice persists, which is applied by writing the resolved mode into the matching
 * overlay layer. Everything here is in-memory: durable, cross-run policy belongs in the workflow definition
 * (the authored baseline), never in this decision path.
 *
 * This module is the MODE mechanism + scope chain. The orthogonal PROFILE axis (`read-only`/`plan`/`full`)
 * and the engine wiring layer on top of it.
 */
import type { FunctionInputs, JsonValue } from "@declarative-ai/ops";
import type { ExecServices, Tool } from "@declarative-ai/exec";

/**
 * How an in-scope tool call is authorized. `smart` defers to a bound {@link SmartApprover} that inspects the
 * tool + args and returns `allow`/`deny` directly, or `ask` to escalate to the human gate — so arg-pattern
 * policies (allow `git status`, ask `git push`) need no special primitive.
 */
export type PermissionMode = "allow" | "deny" | "ask" | "smart";

/** A smart approver's verdict for one call: authorize directly, or escalate to the human (`ask`). */
export type SmartVerdict = "allow" | "deny" | "ask";

/** A per-tool `smart`-mode policy: inspect the call and decide (or escalate). No human interaction itself. */
export type SmartApprover = (req: PermissionRequest) => SmartVerdict | Promise<SmartVerdict>;

/**
 * Which effects are in scope for a runtime operation (the orthogonal axis to {@link PermissionMode}):
 * `full` — every tool; `read-only` — only tools declaring `readOnly`; `plan` — read-only until
 * a human-gated exit rebinds the session's profile to `full` (see {@link planExitTool}). Any OTHER string is
 * a CUSTOM profile, resolved through a host-supplied {@link ProfilePredicate} map (the `(string & {})` keeps
 * the built-in literals as autocomplete hints while admitting custom names).
 */
export type PermissionProfile = "read-only" | "plan" | "full" | (string & {});

/** A custom profile: given a tool, is it in scope? Registered by name (e.g. a `search` profile). */
export type ProfilePredicate = (tool: { name: string; readOnly: boolean }) => boolean;

/**
 * A profile as a MAP over named tools, rather than a predicate over `readOnly`.
 *
 * The predicate form answers for the tools the host registered and has nothing to say about the ones
 * it did not — which is the whole of a real failure: a delegated agent arrives with a dozen built-ins
 * nobody modelled, the scope check can only report `unknown`, and every such call is escalated to a
 * human, including the ones the profile plainly permits. Twenty ungoverned reads under `read-only`,
 * with no fault anywhere in the mechanism.
 *
 * A table says something about every tool it names, and {@link ProfileTable.other} says something
 * about every tool it does not. Between them nothing is left unclassifiable, so nothing has to be
 * escalated for want of an opinion.
 *
 * Modes rather than booleans, deliberately: "out of scope" was always a `deny` in disguise, and
 * expressing it as one lets a profile say `ask` — "this profile permits reading, but tell me" —
 * which the boolean form could not.
 */
export interface ProfileTable {
  /** Per-tool, by name. */
  tools?: Record<string, PermissionMode>;
  /** What a tool this table does not name resolves to. */
  default?: PermissionMode;
  /**
   * What a tool the HOST does not register resolves to — see {@link ToolGateOptions.tools}.
   *
   * Distinct from {@link ProfileTable.default}, and the distinction is the point: "I have not decided
   * about `write_file`" and "I have never heard of this tool" are different questions, and only one
   * of them deserves `deny`. With one field they had one answer.
   */
  other?: PermissionMode;
}

/**
 * One authored scope: a PLACE, and what may happen there.
 *
 * The DATA shape lives here so a workflow can author it and the loader can carry it; the RESOLUTION
 * — glob matching, specificity, inheritance, what an unmatched path means — deliberately does not.
 * That belongs to the host, which is why the decision path takes a callback
 * ({@link ToolDecisionOptions.scopeOf}) rather than this array: a glob grammar in this package would
 * be a second place for "is this path inside the sandbox" to be answered differently.
 */
export interface ScopeDecl {
  /** A path glob. Absolute, or relative to whatever the host resolves against. */
  path?: string;
  /** A URL glob, for tools that reach the network. */
  url?: string;
  /** Modes for the tools this scope names. */
  tools?: Record<string, PermissionMode>;
  /** What a tool this scope does not name resolves to here. */
  default?: PermissionMode;
}

/**
 * One operation's RESOLVED permission block — its `environment.permissions` after the environment
 * chain has merged and every binding in it has been written in — as the engine hands it to an
 * executor (`ExecServices.authored`) and to a host's narrowing ({@link ScopeNarrowing}).
 *
 * The five keys this package reads are typed. Every OTHER key is the host's: a host that lowers its
 * own vocabulary into the block (command subjects, which toolset a block came from, whose code
 * serves a tool) gets those keys back verbatim, because the decisions a host makes about a call and
 * a delegated executor makes about its agent's built-ins need them, and nothing in this package can
 * interpret them. A key's value is whatever the nearest layer of the chain wrote: `permissions`
 * merges per key, and only `tools` merges one level deeper.
 */
export interface AuthoredPermissions {
  profile?: PermissionProfile;
  default?: PermissionMode;
  other?: PermissionMode;
  tools?: Record<string, PermissionMode>;
  scopes?: ScopeDecl[];
  /** A host's own key, passed through untouched. */
  readonly [host: string]: unknown;
}

/** Either form. A predicate is the older, narrower statement; a table is the complete one. */
export type ProfileRule = ProfilePredicate | ProfileTable;

const isTable = (rule: ProfileRule | undefined): rule is ProfileTable => typeof rule === "object" && rule !== null;

/**
 * The mode a table gives one tool — its own entry, then `default`, then `other` for a name the host
 * does not register. `undefined` when the table declines to say anything at all.
 */
export function profileTableMode(
  table: ProfileTable,
  tool: string,
  registered: boolean,
): PermissionMode | undefined {
  const own = table.tools !== undefined && Object.hasOwn(table.tools, tool) ? table.tools[tool] : undefined;
  if (own !== undefined) return own;
  return registered ? table.default : (table.other ?? table.default);
}

/**
 * Whether a tool is in scope under a profile: `full` admits all; `read-only`/`plan` admit only read-only
 * tools; any other name resolves through `custom` (an unknown custom profile admits nothing — safe default).
 *
 * A table-form profile is in scope for anything it does not resolve to `deny`, which is what makes the
 * two forms interchangeable to a caller that only asks this question.
 */
export function inProfile(
  profile: PermissionProfile,
  tool: { name: string; readOnly: boolean },
  custom?: Record<string, ProfileRule>,
): boolean {
  if (profile === "full") return true;
  if (profile === "read-only" || profile === "plan") return tool.readOnly;
  const rule = custom?.[profile];
  if (isTable(rule)) return profileTableMode(rule, tool.name, true) !== "deny";
  return rule ? rule(tool) : false;
}

/**
 * How long a human's authorization persists — all IN-MEMORY, widening by containment (a call ⊂ session ⊂
 * workflow run ⊂ host process). `once` is not stored. Narrower shadows broader at resolve time.
 */
export type PermissionScope = "once" | "session" | "workflow-run" | "always";

/** A human's answer to an `ask`. `scope` selects which overlay layer the resolved mode is written to. */
export interface PermissionDecision {
  decision: "allow" | "deny";
  scope: PermissionScope;
}

/** The request handed to an approver when a tool call resolves to `ask`. */
export interface PermissionRequest {
  tool: string;
  /** The tool input as the model produced it. `FunctionInputs`, not `JsonValue`: a `blob` slot carries
   *  bytes (DESIGN §3.7), and an approver must be able to see what it is authorizing. */
  input: FunctionInputs;
  sessionId: string;
  /**
   * The workflow INSTANCE whose operation is asking, by durable id — stamped by the engine on the
   * approver it hands each operation, so a host holding one approver for a whole run can still say
   * whose a parked request is (and withdraw exactly the ones a skip interrupted). Absent for a call
   * no workflow instance made.
   */
  instanceId?: string;
}

/** Collects a human decision for an `ask` — backed by an interactive `HostFunction` in the real system,
 *  a plain callback in tests. */
export type Approver = (req: PermissionRequest) => PermissionDecision | Promise<PermissionDecision>;

// --- Mid-run user questions -----------------------------------------------------

/** One choice a {@link UserQuestion} offers. */
export interface UserQuestionOption {
  label: string;
  /** What choosing this means — trade-offs, implications. */
  description?: string;
}

/**
 * One question a running agent asks the person driving it.
 *
 * NOT a permission. An approval asks "may this call run?"; this asks "which way do you want it?" —
 * the call itself IS the question, and putting it through the approval gate produces the absurdity
 * of a human approving the act of being asked. Its own vocabulary keeps the two channels apart.
 */
export interface UserQuestion {
  /** The complete question, e.g. "Which library should we use for date formatting?" */
  question: string;
  /** Short chip/tag label (e.g. "Library"). */
  header?: string;
  options: UserQuestionOption[];
  /** True ⇒ several options may be chosen; the answer is then a list of labels. */
  multiSelect?: boolean;
}

/** A batch of questions asked together, with the approval-scope key they arrived under. */
export interface UserQuestionRequest {
  questions: UserQuestion[];
  sessionId: string;
  /** The workflow instance whose operation is asking — see {@link PermissionRequest.instanceId}. */
  instanceId?: string;
  /**
   * The id of the agent's own tool call that asked (`AskUserQuestion`'s `tool_use` id), when the
   * transport reports it — what joins a parked question to the call in the agent's transcript.
   */
  toolCallId?: string;
}

/**
 * The chosen answers, keyed by the QUESTION TEXT — a single label, a free-text answer, or (for a
 * multi-select) a list of labels. The question text is the key because it is the one field both
 * ends hold verbatim; an index would silently misalign the moment anything filtered the list.
 */
export type UserAnswers = Record<string, string | readonly string[]>;

/**
 * Put a running agent's questions to the person driving it.
 *
 * Resolves to the answers, or to `undefined` when nobody will answer — the question was dismissed,
 * or the run has no interactive surface at all. `undefined` is a real answer ("decide yourself"),
 * not an error: an agent that asks and hears nothing should proceed on its own judgment, which is
 * exactly what the adapters tell it.
 */
export type AskUser = (req: UserQuestionRequest) => Promise<UserAnswers | undefined>;

/**
 * The workflow-authored, durable baseline (the one non-ephemeral layer): a per-tool mode and a `default`
 * for unlisted tools. Authored as a workflow default merged with a per-state override; unset ⇒ `ask`.
 */
export interface PermissionBaseline {
  default?: PermissionMode;
  tools?: Record<string, PermissionMode>;
  /** The starting profile for a session (unset ⇒ `full`). A `plan` baseline is what makes a state plan-mode. */
  profile?: PermissionProfile;
}

/**
 * The COMPILED safety policy carried on `ctx.policy` (API.md, "ExecPolicy — the compiled policy on ctx.policy"): a real type, not an
 * opaque blob. It is the authored baseline plus the host-supplied resolution machinery an executor needs
 * to enforce it, and how it is enforced follows the executor's `policyEnforcement` capability:
 *   `"callback"` — a composed runtime wraps each tool with {@link withPermission} and gates per call;
 *   `"config"`   — a delegated adapter translates the policy into its agent's own permission config
 *                  (mode + allowed/denied tool names) and routes its native prompt back through `approve`;
 *   `"none"`     — the unit takes no tool calls, so nothing to enforce.
 */
export interface ExecPolicy {
  /** The authored, durable baseline: per-tool modes, the `default` for unlisted tools, starting profile. */
  baseline?: PermissionBaseline;
  /**
   * Profiles by name — a predicate, or a {@link ProfileTable}.
   *
   * A name here SHADOWS the built-in of the same name, which is how a host replaces `read-only` with
   * a table that has an opinion about the agent's own built-ins rather than escalating them.
   */
  profiles?: Record<string, ProfileRule>;
  /** Per-tool `smart`-mode policies: inspect the call and decide, or escalate to the human gate. */
  smart?: Record<string, SmartApprover>;
  /**
   * The host's own per-CALL narrowing — see {@link ToolDecisionOptions.scopeOf}.
   *
   * On the policy rather than passed at each gate because it is a property of the project's posture,
   * not of one operation: a sandbox bounds everything running under it. A host tool may read it off
   * `ctx.policy` too, which is what lets a tool that ENUMERATES (a glob, a grep) drop results it
   * would not have been allowed to open — a refusal at the call is not enough when the call's own
   * answer is the listing.
   */
  scopeOf?: ScopeNarrowing;
  /**
   * The words an agent reads for a call this policy refuses — see {@link RefusalWords}. On the policy
   * beside {@link scopeOf} for the same reason: every gate and every wrapped tool under it should tell
   * the agent the same thing about the same refusal.
   */
  refusal?: RefusalWords;
  /**
   * The permissions block a call is decided under, asked at EACH decision — the host's current word on
   * that call's operation, or `stated`, the block the operation declared, to leave it as it is.
   *
   * What lets the permissions of an operation that is already running change: a person who switches
   * a conversation to another permission set in the middle of its answer wants the next call decided
   * under the new one, not the rest of the answer under the old. Asked for every gate and every wrapped
   * tool the engine builds, with the operation's session and the instance it belongs to, so a host can
   * change one state's calls and leave the rest of the run alone. Absent ⇒ every call is decided under
   * the block its operation declared.
   */
  permissionsOf?: (call: { sessionId: string; instanceId: string }, stated: AuthoredPermissions | undefined) => AuthoredPermissions | undefined;
  /** DELEGATED adapters only: the black-box agent's OWN tools this operation may use, by native name
   *  (a `Tool | NativeToolRef` rename binding's `native` side) — an allow-list, not an impl set. */
  nativeTools?: string[];
}

/** The result an agent's tool loop sees when a call is refused — the model reads it and continues.
 *  A type alias, not an interface, so it is structurally a `JsonValue` (it travels back to the model
 *  as the tool's JSON result). */
export type PermissionDenied = {
  denied: true;
  tool: string;
  reason: string;
};

export function isPermissionDenied(v: JsonValue): v is PermissionDenied & JsonValue {
  return typeof v === "object" && v !== null && !Array.isArray(v) && (v as { denied?: unknown }).denied === true;
}

/**
 * The in-memory permission overlays for ONE workflow run, plus the authored baseline. Owns the `run` layer
 * (all sessions in this run) and per-session layers; the `process` layer (spanning multiple runs, gone on
 * restart) is injected by the host so it can outlive any single run. Resolution walks
 * session → workflow-run → process → baseline → default(`ask`); a decision is applied at its `scope`'s layer.
 */
export class PermissionLedger {
  private readonly baseline: PermissionBaseline;
  private readonly process: Map<string, PermissionMode>;
  private readonly run = new Map<string, PermissionMode>();
  private readonly sessions = new Map<string, Map<string, PermissionMode>>();
  /** Per-session profile overrides — a `plan`→`full` exit writes here (profile is per-agent = per-session). */
  private readonly sessionProfiles = new Map<string, PermissionProfile>();

  constructor(opts: { baseline?: PermissionBaseline; process?: Map<string, PermissionMode> } = {}) {
    this.baseline = opts.baseline ?? {};
    // Host-owned so an `always` decision survives across runs in the same process (DESIGN §5.1, "Persistence granularity — a scope chain").
    this.process = opts.process ?? new Map();
  }

  /** Effective mode for `tool` in `sessionId`, most-specific layer first: session → run → process →
   *  `fallback` (the per-STATE authored mode, shadowing the workflow-wide baseline) → baseline → `ask`. */
  resolve(tool: string, sessionId: string, fallback?: PermissionMode): PermissionMode {
    return (
      this.sessions.get(sessionId)?.get(tool) ??
      this.run.get(tool) ??
      this.process.get(tool) ??
      fallback ??
      this.baseline.tools?.[tool] ??
      this.baseline.default ??
      "ask"
    );
  }

  /** The session's effective profile (its override ?? the authored baseline ?? `full`). */
  resolveProfile(sessionId: string): PermissionProfile {
    return this.sessionProfiles.get(sessionId) ?? this.baseline.profile ?? "full";
  }

  /** Set the session's profile — e.g. a plan-mode exit rebinding `plan` → `full` (see {@link planExitTool}). */
  setProfile(sessionId: string, profile: PermissionProfile): void {
    this.sessionProfiles.set(sessionId, profile);
  }

  /** Seed the authored profile ONCE — set only if the session has no override yet, so a later
   *  {@link setProfile} (e.g. a plan exit) is never clobbered by re-entering the state. */
  seedProfile(sessionId: string, profile: PermissionProfile): void {
    if (!this.sessionProfiles.has(sessionId)) this.sessionProfiles.set(sessionId, profile);
  }

  /** Record a decision at the layer its `scope` names (`once` writes nothing — it governs this call only). */
  apply(tool: string, decision: PermissionDecision, sessionId: string): void {
    const mode: PermissionMode = decision.decision === "allow" ? "allow" : "deny";
    switch (decision.scope) {
      case "once":
        return;
      case "session": {
        let m = this.sessions.get(sessionId);
        if (!m) this.sessions.set(sessionId, (m = new Map()));
        m.set(tool, mode);
        return;
      }
      case "workflow-run":
        this.run.set(tool, mode);
        return;
      case "always":
        this.process.set(tool, mode);
        return;
    }
  }
}

/** Everything the one decision needs. Shared by {@link withPermission} and {@link createToolGate}. */
export interface ToolDecisionOptions {
  ledger: PermissionLedger;
  sessionId: string;
  approve: Approver;
  /** The per-STATE authored mode for this tool, shadowing the workflow-wide baseline. */
  authoredMode?: PermissionMode;
  /** The `smart`-mode policy for this tool. When `smart` resolves and none is supplied, it escalates to `ask`. */
  smart?: SmartApprover;
  /** Custom profiles by name — a predicate, or a {@link ProfileTable}. See {@link ProfileRule}. */
  profiles?: Record<string, ProfileRule>;
  /** True when the HOST registered this tool — what tells `default` from `other` in a profile table. */
  registered?: boolean;
  /** The operation's own permission block, passed through to {@link ToolDecisionOptions.scopeOf}. */
  authored?: { scopes?: ScopeDecl[] } | undefined;
  /**
   * What a caller's own narrowing says about THIS call, given its input.
   *
   * The seam for a permission that depends on more than the tool's name — a path, a URL, whatever the
   * caller models. It is a callback rather than a table because this package should not learn what a
   * tool's arguments mean: which argument of `bash` is a path, and whether it falls inside somebody's
   * sandbox, is a question only the host can answer, and a glob grammar in here would be a second
   * place for it to be answered differently.
   *
   * The verdict NARROWS. It is folded in with {@link strictestMode}, so a caller's `deny` refuses a
   * call the profile would have allowed and a caller's `allow` never rescues one the profile refused.
   * `undefined` ⇒ the caller has nothing to say about this call.
   */
  scopeOf?: ScopeNarrowing;
  /** The words for a refused call — see {@link RefusalWords}. Absent ⇒ this package's own sentence. */
  refusal?: RefusalWords;
}

/**
 * A host's per-call narrowing.
 *
 * `authored` is the operation's own permission block, so a host that layers a project-wide FLOOR
 * under a per-state table can see both at the moment of decision — the engine builds a gate per
 * state and passes that state's block through. Without it a narrowing could only ever be global,
 * and "this state may write under app/" would have nowhere to live.
 */
export type ScopeNarrowing = ((
  tool: { name: string; readOnly?: boolean },
  input: FunctionInputs,
  authored?: { scopes?: ScopeDecl[] } | undefined,
) => PermissionMode | undefined) & {
  /**
   * Whether this narrowing may bring SOME call of `tool` below the mode it resolves to — asked with no
   * input, by {@link ToolGate.modeOf}, before an `allow` is reported as safe to pre-approve.
   *
   * A pre-approved tool is never put to the gate, so a narrowing on it never runs: a host whose
   * `read_file` is `allow` in the project and `ask` outside it had every read pre-approved, and the
   * `ask` was never reached. `false` is the host's word that nothing it says about the tool can tighten
   * it. Absent ⇒ it may, and the tool is not pre-approved.
   */
  narrows?: (tool: { name: string; readOnly?: boolean }, authored?: { scopes?: ScopeDecl[] } | undefined) => boolean;
  /**
   * Readies what the narrowing will read about THIS call, before it is asked — awaited by
   * {@link decideToolCall}, which is asynchronous where the narrowing is not.
   *
   * For a fact only the machine knows and only slowly: which program a process is, by its pid, is a
   * second of `tasklist` on Windows, and a narrowing that waited for it in line would stop every other
   * conversation for that second. The host looks it up here, keeps it, and the narrowing reads what was
   * kept. What it readies is the host's; a `prepare` that fails is ignored, and the narrowing judges
   * with what it has. Absent ⇒ nothing to ready.
   */
  prepare?: (tool: { name: string; readOnly?: boolean }, input: FunctionInputs, authored?: { scopes?: ScopeDecl[] } | undefined) => Promise<void> | void;
};

/** How restrictive each mode is — `deny` ▸ `ask` ▸ `smart` ▸ `allow`. */
const MODE_RANK: Record<PermissionMode, number> = { allow: 0, smart: 1, ask: 2, deny: 3 };

/**
 * The more restrictive of two modes — how two independent narrowings compose.
 *
 * `smart` sits under `ask` because it MAY decide without a human and is not guaranteed to, so it
 * cannot dominate an explicit `ask`.
 */
export function strictestMode(a: PermissionMode, b: PermissionMode): PermissionMode {
  return MODE_RANK[a] >= MODE_RANK[b] ? a : b;
}

/** Why a call was refused, or that it may proceed. */
export type ToolDecision = { allow: true } | { allow: false; reason: string };

/**
 * Which step of the one decision ({@link decideToolCall}) refused a call:
 *
 *  - `profile`: the session's profile leaves the tool out;
 *  - `mode`: the tool's resolved mode is `deny` — authored, or an answer remembered in the ledger;
 *  - `narrowed`: the caller's own narrowing ({@link ToolDecisionOptions.scopeOf}) said `deny` about this call;
 *  - `smart`: the tool's `smart` policy said `deny`;
 *  - `approver`: it was put to the approver, which said `deny` — a person, or whatever the host answers with.
 */
export type RefusalCause = "profile" | "mode" | "narrowed" | "smart" | "approver";

/** One refused call, as {@link RefusalWords} is told it. */
export interface RefusedCall {
  tool: string;
  input: FunctionInputs;
  cause: RefusalCause;
  /** The ledger session the decision was made in — whose remembered answers a `mode` refusal may be. */
  sessionId: string;
  /** The session's profile, when it is what refused. */
  profile?: PermissionProfile;
}

/**
 * The words the agent reads for a refused call, in the host's terms — or `undefined` to keep this
 * package's own sentence.
 *
 * The refusal is the AGENT's answer: it reads it in place of the tool's result, and what it does next
 * depends on being told whether anybody can change the answer and who. This package knows only which
 * step said no; who stands behind that step — a person, a permission set, a function, a stop — is the
 * host's, which is why the words are a callback beside {@link ToolDecisionOptions.scopeOf}.
 */
export type RefusalWords = (refused: RefusedCall) => string | undefined;

/** The sentence for a refused call: the host's, else this package's own. */
function refusal(opts: ToolDecisionOptions, tool: { name: string }, input: FunctionInputs, cause: RefusalCause, fallback: string, profile?: PermissionProfile): ToolDecision {
  const words = opts.refusal?.({ tool: tool.name, input, cause, sessionId: opts.sessionId, ...(profile !== undefined ? { profile } : {}) });
  return { allow: false, reason: words ?? fallback };
}

/**
 * Decide ONE tool call — profile, then mode, then `smart`, then the human.
 *
 * THE single implementation, and it is single on purpose. The two `policyEnforcement` styles reach it
 * by different routes — a composed runtime through {@link withPermission} wrapping each tool, a
 * delegated one through {@link createToolGate} answering its native permission callback — and before
 * this existed only the first route had one. The delegated side called `approve` directly, which made
 * `smart` unreachable (its policy was never consulted) and `allow` indistinguishable from `ask` (the
 * human was asked either way). Both were silent: the modes were configured, displayed, and ignored.
 *
 * `readOnly` is optional because the delegated caller does not always know it — an agent's own
 * built-in is not a tool we registered. See {@link ToolGate.modeOf} for what an unknown one resolves
 * to and why that is `ask` rather than a guess in either direction.
 */
export async function decideToolCall(
  tool: { name: string; readOnly?: boolean },
  input: FunctionInputs,
  opts: ToolDecisionOptions,
): Promise<ToolDecision> {
  const { ledger, sessionId, approve, authoredMode, smart, profiles, registered } = opts;
  const profile = ledger.resolveProfile(sessionId);

  /**
   * What the profile says, as a MODE.
   *
   * A table answers for every tool including the ones the host never registered, which is what
   * retires the `unknown ⇒ ask` escalation below for callers that supply one. A predicate — or a
   * built-in profile — still answers in/out, and `unknown` still escalates, because a predicate
   * genuinely cannot classify a tool whose `readOnly` nobody knows.
   */
  const rule = profiles?.[profile];
  const table = isTable(rule) ? profileTableMode(rule, tool.name, registered ?? tool.readOnly !== undefined) : undefined;
  if (table === undefined) {
    // Profile gate first: an out-of-scope tool is refused regardless of mode (a mutating tool under
    // `read-only`/`plan`, or one a custom profile's predicate excludes).
    const scoped = profileScopeOf(profile, tool, profiles);
    if (scoped === "out") return refusal(opts, tool, input, "profile", `tool '${tool.name}' is out of the '${profile}' profile`, profile);
    if (scoped === "unknown") {
      // An UNCLASSIFIABLE tool under a narrowing profile is escalated rather than resolved either
      // way. It must not slip through on an `allow` the profile would have refused — and a profile
      // TABLE is how a caller stops having to pay this, by having an opinion about the name.
      const resolved = ledger.resolve(tool.name, sessionId, authoredMode);
      if (resolved !== "deny") return finish("ask", tool, input, opts);
    }
  } else if (table === "deny") {
    return refusal(opts, tool, input, "profile", `tool '${tool.name}' is denied by the '${profile}' profile`, profile);
  }

  // The caller's own narrowing — a path scope, a URL allow-list, whatever it models. Composed as a
  // narrowing rather than an override: it may refuse what the profile allowed, never the reverse.
  // What it reads that only the machine knows is readied first, here, where waiting stops nobody else.
  if (opts.scopeOf?.prepare !== undefined) {
    try {
      await opts.scopeOf.prepare(tool, input, opts.authored);
    } catch {
      // The narrowing judges with what it has.
    }
  }
  const narrowed = opts.scopeOf?.(tool, input, opts.authored);
  let mode = ledger.resolve(tool.name, sessionId, authoredMode);
  if (table !== undefined) mode = strictestMode(mode, table);
  if (narrowed !== undefined) mode = strictestMode(mode, narrowed);
  if (mode === "deny") {
    // The caller's narrowing, or the mode itself — a profile table's `deny` was answered above.
    return refusal(opts, tool, input, narrowed === "deny" ? "narrowed" : "mode", `tool '${tool.name}' denied by permission policy`);
  }
  return finish(mode, tool, input, opts);
}

/** The tail of {@link decideToolCall}: `smart`, then the human, then the verdict. */
async function finish(
  start: PermissionMode,
  tool: { name: string; readOnly?: boolean },
  input: FunctionInputs,
  opts: ToolDecisionOptions,
): Promise<ToolDecision> {
  const { ledger, sessionId, approve, smart } = opts;
  let mode = start;
  let cause: RefusalCause = "mode";
  if (mode === "smart") {
    // The smart policy decides directly, or returns `ask` to escalate to the human gate below.
    mode = smart ? await smart({ tool: tool.name, input, sessionId }) : "ask";
    cause = "smart";
  }
  if (mode === "ask") {
    const decision = await approve({ tool: tool.name, input, sessionId });
    ledger.apply(tool.name, decision, sessionId);
    mode = decision.decision === "allow" ? "allow" : "deny";
    cause = "approver";
  }
  return mode === "deny" ? refusal(opts, tool, input, cause, `tool '${tool.name}' denied by permission policy`) : { allow: true };
}

/**
 * Whether a profile admits a tool — `unknown` when the tool cannot be classified at all.
 *
 * The third answer exists for the delegated case only. `full` excludes nothing, so an unclassifiable
 * tool is fine there; under any NARROWING profile the predicate needs a `readOnly` we may not have.
 */
function profileScopeOf(
  profile: PermissionProfile,
  tool: { name: string; readOnly?: boolean },
  profiles?: Record<string, ProfileRule>,
): "in" | "out" | "unknown" {
  if (profile === "full") return "in";
  if (tool.readOnly === undefined) return "unknown";
  return inProfile(profile, { name: tool.name, readOnly: tool.readOnly }, profiles) ? "in" : "out";
}

/**
 * Wrap a {@link Tool} so every call is gated by the permission ledger for `(sessionId, toolName)`:
 * `allow` runs it, `deny` returns a {@link PermissionDenied} result, `ask` invokes the approver and applies
 * the returned decision before allowing or denying. The wrapped tool is itself a `Tool` (same
 * `description`/`inputSchema`), so it drops into a runtime's tool set unchanged.
 *
 * `opts` may be a FUNCTION, called at each call — see {@link Live}.
 */
export function withPermission(tool: Tool, opts: Live<WithPermissionOptions>): Tool {
  const wrapped: Tool = {
    description: tool.description,
    inputSchema: tool.inputSchema,
    readOnly: tool.readOnly,
    async run(input: FunctionInputs, ctx: ExecServices): Promise<JsonValue> {
      const { toolName, ...decision } = now(opts);
      const verdict = await decideToolCall({ name: toolName, readOnly: tool.readOnly }, input, decision);
      if (!verdict.allow) return { denied: true, tool: toolName, reason: verdict.reason } satisfies PermissionDenied;
      return tool.run(input, ctx);
    },
  };
  PERMISSION_WRAPPED.add(wrapped);
  return wrapped;
}

/**
 * `tool`, with `before` run on each call's input before the tool sees it — and still
 * {@link isPermissionWrapped} where `tool` was, since every call still passes the same wrapper.
 *
 * For a host that notes something about a call against its input (who made it, which shell it is in)
 * where the decision will find it, once the tool has already been wrapped: a plain copy would read as
 * unwrapped, and a transport with no callback would gate the call a second time.
 */
export function beforeEachCall(tool: Tool, before: (input: FunctionInputs) => void): Tool {
  const out: Tool = {
    ...tool,
    async run(input: FunctionInputs, ctx: ExecServices): Promise<JsonValue> {
      before(input);
      return tool.run(input, ctx);
    },
  };
  if (PERMISSION_WRAPPED.has(tool)) PERMISSION_WRAPPED.add(out);
  return out;
}

/** What {@link withPermission} decides a call with: {@link ToolDecisionOptions}, and the name the call is decided as. */
export type WithPermissionOptions = Omit<ToolDecisionOptions, "authoredMode"> & { toolName: string; authoredMode?: PermissionMode };

/**
 * Options given as they are, or as a function that returns them — called at EACH decision, never
 * once and kept.
 *
 * The function form is how a host changes the permissions of an operation that is already running and
 * has the very next call decided under the new ones: a person switching a conversation to another
 * permission set in the middle of its turn. With values only, the wrapper and the gate held what they
 * were built with until the operation ended, and every call after the switch was decided as before it.
 */
export type Live<T> = T | (() => T);

/** The options as they stand right now. */
function now<T extends object>(opts: Live<T>): T {
  return typeof opts === "function" ? opts() : opts;
}

/** Every tool {@link withPermission} built — see {@link isPermissionWrapped}. Weak, so a finished run's
 *  wrappers are not kept alive by the question. */
const PERMISSION_WRAPPED = new WeakSet<Tool>();

/**
 * Was this tool built by {@link withPermission} — does every call already pass the permission ledger?
 *
 * The question a transport with no permission callback asks before gating an injected tool itself, at
 * the point the agent calls it: the engine wraps a composed runtime's tools when it holds an
 * engine-level approver, and a tool gated there and again at the bridge would put one `ask` to a person
 * twice.
 */
export function isPermissionWrapped(tool: Tool): boolean {
  return PERMISSION_WRAPPED.has(tool);
}

/**
 * The permission gate a DELEGATED agent drives its own loop through.
 *
 * A delegated adapter cannot be given wrapped tools — it runs its own loop and calls its own
 * built-ins, which we never registered and cannot wrap. What it has instead is a native permission
 * callback and an up-front configuration step, and this is what both of those consult so that they
 * consult the same thing {@link withPermission} does.
 */
export interface ToolGate {
  /**
   * The session's effective profile.
   *
   * Published because one transport can act on the profile and on nothing else: `codex exec` has no
   * per-tool gate at all, so its whole enforcement is the up-front `--sandbox`, and a `plan` profile
   * is the one thing that maps onto it exactly — a planning turn must not write. Without this the
   * sandbox came from a statically-configured option and a state that authored `plan` ran with
   * whatever the adapter had been constructed with.
   */
  readonly profile: PermissionProfile;
  /** Decide one call, input in hand. Everything resolves here: profile, mode, `smart`, the human. */
  check(tool: { name: string; readOnly?: boolean }, input: FunctionInputs): Promise<ToolDecision>;
  /**
   * The mode a tool resolves to WITHOUT its input — what up-front configuration is allowed to assume.
   *
   * Three callers care, and the distinctions are the whole reason this is separate from `check`:
   *
   *  - `deny` ⇒ never offer the tool at all. A floor needs no input to apply.
   *  - `allow` ⇒ safe to PRE-APPROVE, so the agent is not interrupted for it. This is what
   *    `allowedTools` should carry, and carrying every tool regardless of mode is what made an
   *    authored `ask` never ask.
   *  - anything else (`ask`, `smart`) ⇒ must go through {@link check}. `smart` in particular INSPECTS
   *    the input, so pre-approving it would decide the call before the thing that decides it ran.
   *
   * A tool the gate cannot classify — an agent's own built-in, with no `readOnly` we know — resolves
   * to `ask` under any narrowing profile rather than to `allow` or `deny`. Denying would refuse an
   * agent its own `Read` under `read-only`, which is the one thing that profile plainly permits;
   * allowing would let it write under a profile that forbids writing. Escalating puts the one
   * question we cannot answer to somebody who can.
   */
  modeOf(tool: { name: string; readOnly?: boolean }): PermissionMode;
}

/** What a gate governs: the tools we registered, plus the authored block that shadows the baseline. */
export interface ToolGateOptions {
  ledger: PermissionLedger;
  sessionId: string;
  approve: Approver;
  /** The tools we REGISTERED, by name — this is where a `readOnly` is known. */
  tools?: Record<string, { readOnly: boolean }>;
  /**
   * The operation's own `environment.permissions`, which shadows the workflow-wide baseline.
   *
   * `other` is what a tool the host does NOT register resolves to — an agent's own built-in, a tool
   * from somebody else's MCP server. Separate from `default` for the reason {@link ProfileTable.other}
   * gives: with one field, "I have not decided about this tool" and "I have never heard of it" had
   * one answer, and only one of them deserves `deny`.
   */
  authored?: {
    default?: PermissionMode;
    other?: PermissionMode;
    tools?: Record<string, PermissionMode>;
    /** WHERE each tool may act — carried to {@link ToolDecisionOptions.scopeOf}, never resolved here. */
    scopes?: ScopeDecl[];
  };
  smart?: Record<string, SmartApprover>;
  profiles?: Record<string, ProfileRule>;
  /** Passed to every decision — see {@link ToolDecisionOptions.scopeOf}. */
  scopeOf?: ToolDecisionOptions["scopeOf"];
  /** Passed to every decision — see {@link ToolDecisionOptions.refusal}. */
  refusal?: ToolDecisionOptions["refusal"];
  /**
   * Tools ALREADY wrapped with {@link withPermission}, which this gate must therefore not gate again.
   *
   * For a host that cannot know, at wiring time, whether the executor it is handing tools to will
   * enforce by callback or by wrapping. The safe move is to wrap — an unwrapped tool reaching a
   * `policyEnforcement: "none"` executor is ungated — and the cost is that a delegated adapter then
   * asks about the same call the wrapper is about to ask about again. One `ask`, two prompts.
   *
   * Naming them here resolves it at the right end: they report `allow` to CONFIGURATION, so the
   * adapter pre-approves them and its callback never fires, and the wrapper underneath makes the real
   * decision when the tool actually runs. Nothing is loosened — the gate that matters is the one
   * closest to the call.
   */
  preGated?: readonly string[];
}

/**
 * Build the {@link ToolGate} for one delegated call.
 *
 * `opts` may be a FUNCTION, called at each `check`, `modeOf` and `profile` read — see {@link Live}.
 */
export function createToolGate(opts: Live<ToolGateOptions>): ToolGate {
  // OWN entries only, throughout. These maps are keyed by TOOL NAME, so a tool called `constructor`
  // would otherwise resolve its mode — and its smart rule — to a prototype member.
  const own = <T>(map: Record<string, T> | undefined, name: string): T | undefined =>
    map !== undefined && Object.hasOwn(map, name) ? map[name] : undefined;
  // `other` for a name the host never registered; `default` for one it did. Two questions, and the
  // gap between them is where an agent's built-ins used to fall.
  const authoredMode = (o: ToolGateOptions, name: string): PermissionMode | undefined =>
    own(o.authored?.tools, name) ??
    (own(o.tools, name) !== undefined ? o.authored?.default : (o.authored?.other ?? o.authored?.default));
  /** The registered tool's `readOnly` when we have it; the caller's claim otherwise. */
  const known = (o: ToolGateOptions, tool: { name: string; readOnly?: boolean }): { name: string; readOnly?: boolean } => {
    const registered = own(o.tools, tool.name);
    return registered !== undefined ? { name: tool.name, readOnly: registered.readOnly } : tool;
  };
  /** The mode a tool resolves to with no input: the ledger over the authored block, then the profile. */
  const resolvedMode = (o: ToolGateOptions, it: { name: string; readOnly?: boolean }): PermissionMode => {
    const profile = o.ledger.resolveProfile(o.sessionId);
    const mode = o.ledger.resolve(it.name, o.sessionId, authoredMode(o, it.name));
    const rule = o.profiles?.[profile];
    if (isTable(rule)) {
      // A table has an opinion about every name, so there is nothing to escalate for want of one.
      const said = profileTableMode(rule, it.name, own(o.tools, it.name) !== undefined);
      return said === undefined ? mode : strictestMode(mode, said);
    }
    const scoped = profileScopeOf(profile, it, o.profiles);
    if (scoped === "out") return "deny";
    // Same escalation as `decideToolCall`, and it has to be here too: this is the answer that
    // decides whether the tool is PRE-APPROVED, so resolving it to `allow` would skip the gate
    // entirely for exactly the tool we could not classify. A profile TABLE is how a caller stops
    // paying this — see above.
    return scoped === "unknown" && mode !== "deny" ? "ask" : mode;
  };
  /**
   * An `allow` the host's narrowing may tighten is `smart`: the call's input decides it, which is what
   * `smart` says, and what keeps it from being pre-approved past the narrowing (see
   * {@link ScopeNarrowing.narrows}).
   */
  const unlessNarrowed = (o: ToolGateOptions, it: { name: string; readOnly?: boolean }, mode: PermissionMode): PermissionMode =>
    mode === "allow" && o.scopeOf !== undefined && (o.scopeOf.narrows?.(it, o.authored) ?? true) ? "smart" : mode;
  const decisionFor = (o: ToolGateOptions, name: string): ToolDecisionOptions => ({
    ledger: o.ledger,
    sessionId: o.sessionId,
    approve: o.approve,
    ...(authoredMode(o, name) !== undefined ? { authoredMode: authoredMode(o, name) } : {}),
    ...(own(o.smart, name) !== undefined ? { smart: own(o.smart, name) } : {}),
    ...(o.profiles !== undefined ? { profiles: o.profiles } : {}),
    registered: own(o.tools, name) !== undefined,
    ...(o.authored !== undefined ? { authored: o.authored } : {}),
    ...(o.scopeOf !== undefined ? { scopeOf: o.scopeOf } : {}),
    ...(o.refusal !== undefined ? { refusal: o.refusal } : {}),
  });
  return {
    // A GETTER: a plan-mode exit rebinds the session's profile mid-run, and a snapshot taken when the
    // gate was built would go on reporting `plan` after the door had been opened.
    get profile(): PermissionProfile {
      const o = now(opts);
      return o.ledger.resolveProfile(o.sessionId);
    },
    // NOT short-circuited for a pre-gated tool. `preGated` is a statement about where the decision is
    // made, not that there is none — an adapter that asks anyway must still get the true answer.
    check: (tool, input) => {
      const o = now(opts);
      return decideToolCall(known(o, tool), input, decisionFor(o, tool.name));
    },
    modeOf: (tool) => {
      const o = now(opts);
      const it = known(o, tool);
      // Pre-approved AT CONFIGURATION so the adapter's callback does not fire — see `preGated`. The
      // wrapper underneath decides the call for real when the tool runs.
      if (o.preGated?.includes(it.name) === true) return "allow";
      return unlessNarrowed(o, it, resolvedMode(o, it));
    },
  };
}

/**
 * The plan-mode exit gate (Claude Code's `ExitPlanMode`): a read-only tool the agent calls with its plan;
 * on human approval it rebinds the session's profile `plan` → `full`, so subsequent tool calls may mutate.
 * It carries its own approval (distinct from per-tool-call permission), so it is registered directly — NOT
 * wrapped by {@link withPermission} — and is `readOnly` so it stays callable while the profile is `plan`.
 */
export function planExitTool(opts: { ledger: PermissionLedger; sessionId: string; approve: Approver }): Tool {
  const { ledger, sessionId, approve } = opts;
  return {
    description: "Present the plan and request approval to leave plan mode and begin execution.",
    inputSchema: { type: "object", properties: { plan: { type: "string" } }, required: ["plan"] },
    readOnly: true,
    async run(input: FunctionInputs): Promise<JsonValue> {
      const decision = await approve({ tool: "exit_plan", input, sessionId });
      if (decision.decision === "allow") {
        ledger.setProfile(sessionId, "full");
        return { approved: true };
      }
      return { approved: false };
    },
  };
}
