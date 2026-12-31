/**
 * A forge, as data: the providers, a git remote read as a host and a project, merge requests, their
 * threads and notes, pipelines and jobs, and the {@link ForgeProvider} interface every provider
 * implements. Lifted from JaiRA's `shared/src/forge.ts` (decision 0004 §1); topodiff reads the same.
 *
 * Browser-safe: no Node imports, so a page can name these. The word is **merge request** throughout;
 * on GitHub it is a pull request, and that difference is the provider's business.
 */
/** The providers that exist. A provider is CODE — the only place that knows an endpoint. */
export const FORGE_PROVIDERS = ["gitlab", "github"] as const;
export type ForgeProviderKind = (typeof FORGE_PROVIDERS)[number];

/** How each provider is written in a sentence, and what it calls a merge request. */
export const FORGE_LABELS: Record<ForgeProviderKind, { name: string; request: string; sigil: string }> = {
  gitlab: { name: "GitLab", request: "merge request", sigil: "!" },
  github: { name: "GitHub", request: "pull request", sigil: "#" },
};

/** The command line that speaks for each provider — what a connection with no token goes through (decision 0004, amended 2026-11-20). */
export const FORGE_CLIS: Record<ForgeProviderKind, "gh" | "glab"> = { github: "gh", gitlab: "glab" };

/** A host as config holds one: lower-cased, no scheme, no path, no user. */
export function normalizeHost(host: string): string {
  return host
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
    .replace(/^[^@/]*@/, "")
    .replace(/\/.*$/, "");
}

/** Where a git remote points: the host that picks the connection, and the project's path there. */
export interface RemoteLocation {
  host: string;
  /** `group/sub/project` on GitLab, `owner/repo` on GitHub — no leading slash, no `.git`. */
  project: string;
}

/**
 * Read a git remote URL — the three spellings git accepts for a network remote.
 *
 * ```text
 *   git@gitlab.com:mistlabs/jaira.git            scp-like, what `git clone` over SSH writes
 *   ssh://git@gitlab.com:2222/mistlabs/jaira.git  the same with a scheme — the port is SSH's, not the API's
 *   https://github.com/ofersadgat/JaiRA.git       https, possibly with a user before the host
 * ```
 *
 * `undefined` for a local path or a file URL: a bare repository on disk is a remote git can push to
 * and no forge, which is exactly what the tests rely on.
 */
export function parseRemoteUrl(url: string): RemoteLocation | undefined {
  const text = url.trim();
  const clean = (path: string): string => path.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/i, "");
  const schemed = /^(ssh|https?|git):\/\/(?:[^@/]+@)?([^/:]+)(?::(\d+))?\/(.+)$/i.exec(text);
  if (schemed !== null) {
    const scheme = schemed[1]!.toLowerCase();
    // An https remote on a port IS the forge on that port; an ssh port says nothing about the API.
    const port = schemed[3] !== undefined && scheme.startsWith("http") ? `:${schemed[3]}` : "";
    const project = clean(schemed[4]!);
    return project.length > 0 ? { host: `${schemed[2]!.toLowerCase()}${port}`, project } : undefined;
  }
  // scp-like. A Windows drive (`C:\repo`, `C:/repo`) has the same colon and is a path — a host is
  // longer than one letter, and a drive never is.
  const scp = /^(?:[^@/\s]+@)?([^/:\s]{2,}):(?!\/\/)(.+)$/.exec(text);
  if (scp !== null && !/^[\\/]/.test(scp[2]!)) {
    const project = clean(scp[2]!);
    return project.length > 0 ? { host: scp[1]!.toLowerCase(), project } : undefined;
  }
  return undefined;
}

// --- the provider's vocabulary ---------------------------------------------------------------------

/**
 * One merge request, as data (decision 0004, "The result").
 *
 * Everything a later state needs to push to the same branch, reply on the same request, or draw a
 * link — and nothing that has to be looked up to be understood. It is an ordinary JSON value on
 * purpose: it rides a function's result and crosses a task boundary by value.
 */
export interface RemoteHandle {
  /** `<host>/<project><sigil><number>` — stable for the life of the request, unique across hosts. */
  id: string;
  provider: ForgeProviderKind;
  host: string;
  project: string;
  /** The request's source branch. */
  branch: string;
  /** The branch the request asks to merge into. */
  target: string;
  number: number;
  url: string;
  /** The source branch's head as the forge last reported it; the merge commit once merged. */
  head: string;
}

export function remoteHandleId(provider: ForgeProviderKind, host: string, project: string, number: number): string {
  return `${host}/${project}${FORGE_LABELS[provider].sigil}${number}`;
}

/** What `open` is asked for. `open` FINDS the request already open for the branch before it creates one. */
export interface OpenRequest {
  host: string;
  project: string;
  branch: string;
  target: string;
  title: string;
  description: string;
  draft: boolean;
}

/** Whose token this is — what validating a connection learns. */
export interface ForgeIdentity {
  login: string;
  name?: string;
  /** The token's scopes, where the forge says (GitHub's `X-OAuth-Scopes`; a fine-grained PAT says none). */
  scopes?: string[];
}

/** Where a comment sits in a diff. The side is `before` (the base) or `after` (the head). */
export interface ForgeAnchor {
  path: string;
  line: number;
  side: "before" | "after";
}

/** One thing somebody wrote. `canWrite` and `own` (the app's own marker, `isOwn`) are the two facts "who counts" is decided from. */
export interface ForgeComment {
  id: string;
  who: string;
  body: string;
  at: string;
  /** Its own page on the forge — a link a person can open to land on this comment. */
  url?: string;
  /** Write access to the project — GitHub OWNER / MEMBER / COLLABORATOR, GitLab Developer and up. */
  canWrite: boolean;
  /**
   * The app's own words: its `isOwn` said so of the body — shown, and never an event.
   * Not "written by the token's account": that account is the person's, and so are the comments they
   * write with it on the forge (the rulings of 2026-09-25).
   */
  own: boolean;
}

/** A comment just posted: its id and link, as far as the forge answered with them. */
export interface ForgePosted {
  id?: string;
  url?: string;
}

export interface ForgeThread {
  id: string;
  /** Absent for a thread on the request as a whole that the forge still threads (GitLab does). */
  anchor?: ForgeAnchor;
  resolved: boolean;
  /** In order; the first is the thread's opening comment and the rest are its replies. */
  comments: ForgeComment[];
}

/** A review somebody SUBMITTED, or an approval somebody gave — an explicit act, never a comment. */
export interface ForgeReview {
  id: string;
  who: string;
  at: string;
  verdict: "approved" | "changes_requested";
  body?: string;
  canWrite: boolean;
  /** Its body carries the app's marker (`isOwn`). */
  own: boolean;
}

/** Everything a settlement is decided from: truth, as one `read()` found it. */
export interface RemoteState {
  state: "open" | "merged" | "closed";
  draft: boolean;
  /** The source branch's head on the forge. */
  head: string;
  /** Once merged: `merge_commit_sha` / `squash_commit_sha`, or GitHub's `mergeCommit`. */
  mergeCommit?: string;
  /** Who merged or closed it, where the forge says. */
  closedBy?: string;
  updatedAt: string;
  reviews: ForgeReview[];
  threads: ForgeThread[];
  /** General comments on the request — about the set, not about a line. */
  comments: ForgeComment[];
}

// --- what the Git tools and the repository watcher read (decision 0010) ------------------------------

/**
 * One merge request as a LIST shows it — any request on the project, not only one this app opened.
 *
 * The fields a person scans a list by, and the ones a later call needs to reach the request again
 * (`number`) or to tell that it moved (`head`, `updatedAt`). Threads and reviews are a `read()`.
 */
export interface MergeRequestSummary {
  number: number;
  title: string;
  state: "open" | "merged" | "closed";
  draft: boolean;
  /** Who opened it — the forge's login. */
  author: string;
  sourceBranch: string;
  targetBranch: string;
  /** The source branch's head as the forge last reported it. */
  head: string;
  updatedAt: string;
  url: string;
  /** The request's description, when the forge sent one. */
  description?: string;
}

/** What `listMergeRequests` narrows by. Every field is optional; nothing means the open ones. */
export interface MergeRequestQuery {
  /** `open` when absent. */
  state?: "open" | "closed" | "merged" | "all";
  /** The login of who opened it. */
  author?: string;
  sourceBranch?: string;
  targetBranch?: string;
  /** An ISO time: only requests updated after it. */
  updatedSince?: string;
  /** At most this many, newest update first. 20 when absent; at most 100. */
  limit?: number;
}

// --- pipelines, jobs, artifacts (decision 0016) ------------------------------------------------------

/**
 * Where a pipeline or a job has got, in one vocabulary for both forges. `manual` is GitLab's: a job,
 * or a pipeline stopped at one, that runs only when somebody starts it. A GitHub job that timed out
 * or failed to start is `failed`.
 */
export type PipelineStatus = "pending" | "running" | "success" | "failed" | "canceled" | "skipped" | "manual";

export const PIPELINE_STATUSES: readonly PipelineStatus[] = ["pending", "running", "success", "failed", "canceled", "skipped", "manual"];

/**
 * Why a pipeline ran. GitLab's `source`, GitHub's run `event` — `merge_request` is GitLab's
 * `merge_request_event` and GitHub's `pull_request` — and `external` for a GitHub suite that no
 * workflow run owns (another app's checks) or a GitLab pipeline of external statuses.
 */
export type PipelineSource = "push" | "merge_request" | "schedule" | "trigger" | "api" | "web" | "external" | "other";

export const PIPELINE_SOURCES: readonly PipelineSource[] = ["push", "merge_request", "schedule", "trigger", "api", "web", "external", "other"];

/**
 * One pipeline: a GitLab pipeline, or a GitHub check suite — for Actions, the suite of one workflow
 * run. On GitHub `id` is the SUITE's id, the one id every GitHub CI result has; the workflow run's
 * id is `runId`, which is the number in its web link.
 */
export interface ForgePipeline {
  id: number;
  sha: string;
  /** The ref it ran for: a branch, a tag, or GitLab's `refs/merge-requests/<iid>/{head,merge,train}`. */
  ref: string;
  source: PipelineSource;
  /** The forge's own word for `source` — GitLab's `merge_request_event`, a GitHub app's slug. */
  sourceName: string;
  status: PipelineStatus;
  /** GitHub: the workflow's name, or the app's. GitLab: the pipeline's name, when it has one. */
  name?: string;
  /** GitHub Actions: the workflow run's id and attempt. */
  runId?: number;
  attempt?: number;
  createdAt: string;
  finishedAt?: string;
  url: string;
}

/**
 * A GitHub commit status: another CI's word on a commit, with nothing more to read than this. GitLab
 * folds these into a pipeline of source `external`; GitHub keeps them loose, so they are listed
 * beside the pipelines.
 */
export interface ForgeCommitStatus {
  sha: string;
  context: string;
  status: PipelineStatus;
  description?: string;
  url?: string;
  createdAt: string;
}

/** What `pipelines` narrows by — exactly one of `mergeRequest`, `ref`, `sha`. */
export interface PipelineQuery {
  mergeRequest?: number;
  ref?: string;
  sha?: string;
  status?: PipelineStatus;
  source?: PipelineSource;
  /** At most this many, newest first. 20 when absent; at most 100. */
  limit?: number;
}

export interface PipelineList {
  pipelines: ForgePipeline[];
  /** GitHub only: the commit statuses of the commits asked about. */
  statuses: ForgeCommitStatus[];
}

/** One job of a pipeline: a GitLab job or trigger job, a GitHub check run (for Actions, the job). */
export interface ForgeJob {
  /** GitHub: the check run's id, which for Actions IS the job's id (measured). */
  id: number;
  name: string;
  /** GitLab's stage; absent on GitHub. */
  stage?: string;
  status: PipelineStatus;
  /** GitLab's `failure_reason` — `script_failure`, `runner_system_failure`, … */
  failureReason?: string;
  /** GitLab: a failure that does not fail the pipeline. */
  allowFailure?: boolean;
  startedAt?: string;
  finishedAt?: string;
  url: string;
  /** A GitLab trigger job: the pipeline it started. */
  downstreamPipelineId?: number;
  /** Present when retried jobs were asked for: this attempt was superseded. */
  retried?: boolean;
}

/**
 * Something a job or a pipeline left, to be downloaded. The log is one: GitLab lists it as the job's
 * artifact of `fileType` `trace`, and GitHub's job log is called that here too.
 *
 * Which fields are set says how to fetch it: `jobId` + `fileType` (GitLab: every kind; GitHub: the
 * log), or `artifactId` (GitHub's uploaded artifacts, which belong to the run, not a job).
 */
export interface ForgeArtifact {
  jobId?: number;
  artifactId?: number;
  /** GitLab's `file_type` — `trace`, `archive`, `junit`, `codequality`, … — or `archive` for a GitHub upload. */
  fileType: string;
  /** The file's name, or a GitHub artifact's. */
  name: string;
  size?: number;
  expiresAt?: string;
  /** Its page on the forge, when it has one. */
  url?: string;
}

/** The counts of a GitLab pipeline's test report, per suite — each suite with the jobs that ran it. */
export interface PipelineTests {
  total: number;
  failed: number;
  skipped: number;
  errored: number;
  suites: Array<{ name: string; total: number; failed: number; skipped: number; errored: number; jobIds: number[] }>;
}

export interface PipelineDetail extends ForgePipeline {
  jobs: ForgeJob[];
  /** Artifacts that belong to the pipeline itself — GitHub's uploads. GitLab's belong to jobs. */
  artifacts: ForgeArtifact[];
  tests?: PipelineTests;
}

/** The machine a job ran on, as the forge tells it. */
export interface ForgeRunner {
  /** GitHub's runner name; GitLab's runner description. */
  name?: string;
  /** GitLab `runner_manager.platform`. */
  platform?: string;
  /** GitLab `runner_manager.architecture`. */
  architecture?: string;
  /** GitLab `runner_manager.version`. */
  version?: string;
  /** GitLab's `tag_list`; GitHub's `labels` — what the job ASKED for, `ubuntu-latest`. */
  tags: string[];
}

export interface ForgeJobStep {
  number: number;
  name: string;
  status: PipelineStatus;
  startedAt?: string;
  finishedAt?: string;
}

/** A GitHub check run annotation. */
export interface ForgeAnnotation {
  path: string;
  startLine?: number;
  endLine?: number;
  level: "notice" | "warning" | "failure";
  title?: string;
  message: string;
}

export interface JobDetail extends ForgeJob {
  pipelineId?: number;
  sha?: string;
  runner?: ForgeRunner;
  /** GitHub: the job's steps. GitLab has none in its API; its log's sections are the nearest thing. */
  steps: ForgeJobStep[];
  /** GitHub Actions: from the failure annotation "Process completed with exit code N." */
  exitCode?: number;
  annotations: ForgeAnnotation[];
  artifacts: ForgeArtifact[];
}

/**
 * With retried jobs asked for, every attempt is in the list and none says which it is: an attempt is
 * retried when a later job of the same name (and stage) exists.
 */
export function markRetried(jobs: ForgeJob[]): ForgeJob[] {
  const latest = new Map<string, number>();
  for (const job of jobs) {
    const key = `${job.stage ?? ""}\u0000${job.name}`;
    latest.set(key, Math.max(latest.get(key) ?? 0, job.id));
  }
  return jobs.map((job) => (latest.get(`${job.stage ?? ""}\u0000${job.name}`) !== job.id ? { ...job, retried: true } : job));
}

/** Which artifact to fetch — the fields a {@link ForgeArtifact} carries. */
export type ArtifactRef = { jobId: number; fileType: string; path?: string } | { artifactId: number };

/** A downloaded artifact, as bytes: a log is text, an archive a zip. */
export interface ArtifactBytes {
  bytes: Uint8Array;
  contentType?: string;
}

/** One branch on the forge. */
export interface ForgeBranch {
  name: string;
  head: string;
}

/** A repository the signed-in account can clone, as Open lists it. */
export interface ForgeRepository {
  /** `owner/name` on GitHub, `group/sub/name` on GitLab — what the provider's other calls take. */
  project: string;
  name: string;
  description?: string;
  defaultBranch: string;
  /** The HTTPS URL `git clone` takes. */
  cloneUrl: string;
  private: boolean;
  /** When it last changed, as the forge says (ISO). */
  updatedAt: string;
  webUrl: string;
}

/**
 * One comment on a merge request, FLAT — what arrived, where it sits, and who wrote it.
 *
 * The flat shape of what `read()` returns threaded: a watcher asking "what was said since" wants a
 * list, and a reply wants the thread's id, which is here.
 */
export interface ForgeNote {
  id: string;
  /** The thread it is in — what `reply` takes. Absent for a general comment the forge does not thread. */
  threadId?: string;
  who: string;
  body: string;
  at: string;
  /** Where in the diff, for an inline comment. */
  anchor?: ForgeAnchor;
  /** The app wrote it: its `isOwn` said so of the body. Never an event. */
  own: boolean;
}

/**
 * What a probe remembers between ticks — persisted on the `remote_handles` row, so a weekend with
 * the app closed costs one probe and loses nothing.
 */
export interface ProbeCursor {
  /** GitLab: the `updated_after` of the next list call. */
  since?: string;
  /** GitHub: the ETag of each watched request, by handle id. */
  etags?: Record<string, string>;
  /** GitHub, classic tokens: the `Last-Modified` of the last `/notifications` answer — sent back as `If-Modified-Since`. */
  notifiedAt?: string;
}

export interface Probe {
  /** The handles that MAY have moved. Truth is a `read()`; a false positive costs one. */
  moved: string[];
  cursor: ProbeCursor;
  /** The forge's own floor on the next probe (`X-Poll-Interval`, `Retry-After`), which always wins. */
  pollAfterSeconds?: number;
}

/**
 * The one interface a forge is reached through (decision 0004 §1), plus `whoami` — how a connection
 * is validated: by asking the host who the token is.
 */
export interface ForgeProvider {
  readonly kind: ForgeProviderKind;
  readonly host: string;
  whoami(): Promise<ForgeIdentity>;
  /** Create the merge request for a branch, or find the one already open for it. */
  open(request: OpenRequest): Promise<RemoteHandle>;
  /** Cheap: which of these moved? One call per host (GitLab) or one free conditional per request (GitHub). */
  probe(handles: RemoteHandle[], cursor: ProbeCursor): Promise<Probe>;
  /** Full: threads, reviews, approvals, state, head. */
  read(handle: RemoteHandle): Promise<RemoteState>;
  /** Post a comment; answers where it landed, when the forge said. */
  comment(handle: RemoteHandle, body: string, anchor?: ForgeAnchor): Promise<ForgePosted | void>;
  reply(handle: RemoteHandle, threadId: string, body: string, resolve?: boolean): Promise<ForgePosted | void>;
  merge(handle: RemoteHandle): Promise<void>;
  close(handle: RemoteHandle): Promise<void>;

  // What the Git tools and the repository watcher read (decision 0010). Every request on the
  // project, not only the ones this app opened — so these take the project, where the calls above take
  // a handle the app already holds.

  /** The project's merge requests, newest update first. */
  listMergeRequests(project: string, query?: MergeRequestQuery): Promise<MergeRequestSummary[]>;
  /** One merge request by its number — what a handle is made from when only the number is known. */
  mergeRequest(project: string, number: number): Promise<MergeRequestSummary>;
  /** Every branch and its head. */
  branches(project: string): Promise<ForgeBranch[]>;
  /** The branches the forge protects, by name — or by pattern (`release-*`), where it keeps them so. */
  protectedBranches?(project: string): Promise<string[]>;
  /** The repositories the signed-in account can reach, most recently changed first (Open's project list). */
  repositories?(query?: { search?: string; limit?: number }): Promise<ForgeRepository[]>;
  /** One file's text at a ref, or undefined when it is not there (a setup file read before cloning). */
  fileText?(project: string, path: string, ref?: string): Promise<string | undefined>;
  /**
   * Add an SSH public key (`ssh-ed25519 AAAA… comment`) to the signed-in account, so a machine that
   * made one can clone and push over ssh as that account.
   */
  addSshKey?(title: string, publicKey: string): Promise<void>;
  /** The host keys the forge publishes for its ssh endpoint, as `type blob` (GitHub's `/meta`). */
  sshHostKeys?(): Promise<string[]>;
  /** The SSH keys on the signed-in account, as `type blob`. */
  sshKeys?(): Promise<string[]>;
  /** The comments on one merge request, flat and in order — only those written after `since`, when given. */
  comments(handle: RemoteHandle, options?: { since?: string }): Promise<ForgeNote[]>;
  /**
   * The commits in `base..head`, oldest first — what a push brought (the forges' compare). With no
   * `base` (a branch new to the watcher), the head commit alone. Optional: a push read from a
   * provider without it carries no commits.
   */
  compare?(project: string, base: string | undefined, head: string): Promise<ForgeCommit[]>;

  // CI (decision 0016): pipelines, their jobs, and what the jobs left.

  /** The pipelines of a merge request, a ref or a commit, newest first. */
  pipelines(project: string, query: PipelineQuery): Promise<PipelineList>;
  /** One pipeline and its jobs. */
  pipeline(project: string, id: number, options?: { jobStatus?: readonly PipelineStatus[]; includeRetried?: boolean }): Promise<PipelineDetail>;
  /** One job: its machine, steps, failure and artifacts. */
  job(project: string, id: number): Promise<JobDetail>;
  /** Download one artifact. */
  artifact(project: string, which: ArtifactRef): Promise<ArtifactBytes>;
}

/** One commit, as a push event carries it. */
export interface ForgeCommit {
  sha: string;
  /** The whole message. */
  message: string;
  /** The forge's login for the author when it knows one, else the commit's author name. */
  author: string;
}

/** A request's handle, from its summary on the project — what the calls that take a handle need. */
export function handleOfSummary(provider: ForgeProviderKind, host: string, project: string, summary: MergeRequestSummary): RemoteHandle {
  return {
    id: remoteHandleId(provider, host, project, summary.number),
    provider,
    host,
    project,
    branch: summary.sourceBranch,
    target: summary.targetBranch,
    number: summary.number,
    url: summary.url,
    head: summary.head,
  };
}

// --- a request as a review reads it (topodiff) ---------------------------------------------------

/** A request, with what a reviewer weighs: labels, who is asked to review, the pipeline, the diff's commits. */
export interface RequestDetail {
  number: number;
  url: string;
  title: string;
  description: string;
  /** As the forge says it: `opened`, `merged`, `closed` on GitLab; `open`, `closed`, `merged` on GitHub. */
  state: string;
  draft: boolean;
  author: string;
  source: string;
  target: string;
  labels: string[];
  reviewers: string[];
  updatedAt: string;
  pipeline?: { status: string; url: string };
  /** The commits the request's diff is drawn between, as GitLab keeps them. GitHub keeps only the head. */
  refs?: { base: string; start: string; head: string };
}

/** Where a discussion sits in a diff: the commits it was drawn between, and its line on each side. */
export interface DiffPosition {
  base: string;
  head: string;
  oldPath: string;
  newPath: string;
  oldLine?: number;
  newLine?: number;
}

export interface DiscussionNote {
  id: string;
  author: string;
  body: string;
  at: string;
}

/**
 * One discussion on a request: a thread on a line, or a comment on the request as a whole. Its id is
 * what a reply or a resolve names: GitLab's discussion id; on GitHub the thread's first comment's id,
 * or `issue:<id>` for a comment on the request.
 */
export interface RequestDiscussion {
  id: string;
  notes: DiscussionNote[];
  position?: DiffPosition;
  /** Absent when the forge says nothing about it (a comment on the request as a whole). */
  resolved?: boolean;
  resolvedBy?: string;
}

/** A request open on a project, as a list of them shows it. */
export interface OpenRequestRow {
  number: number;
  url: string;
  title: string;
  author: string;
  source: string;
  target: string;
  draft: boolean;
  updatedAt: string;
  /** Its source branch is in another project (a fork). */
  fork: boolean;
  /** What people have said on it, where the forge's list says so (GitLab's user notes; GitHub's list does not). */
  comments?: number;
}

/** A line of a request's diff to comment on. A line both sides have is named on both. */
export interface DiffLine {
  path: string;
  oldPath?: string;
  line: number;
  oldLine?: number;
  side: "old" | "new";
}

export interface PostedDiscussion {
  discussionId: string;
  noteId: string;
}

/** Who the provider speaks as, with the email a commit would carry when the forge shows one. */
export interface ForgeAccountFacts {
  login: string;
  name?: string;
  email?: string;
}

/**
 * A request as a review reads and answers it: what both providers do besides {@link ForgeProvider}.
 * A post the forge refuses throws, so the caller can say it another way.
 */
export interface ForgeReviews {
  /** The request whose source is `branch`: the open one, else the latest. */
  findRequest(project: string, branch: string): Promise<number | undefined>;
  /** Open requests, latest update first. */
  openRequests(project: string, limit?: number): Promise<OpenRequestRow[]>;
  requestDetail(project: string, number: number): Promise<RequestDetail>;
  /** Every discussion, with whether each is resolved where the forge says. */
  discussions(project: string, number: number): Promise<RequestDiscussion[]>;
  /** A thread on a line of the diff. */
  commentOnLine(project: string, number: number, refs: NonNullable<RequestDetail["refs"]>, line: DiffLine, body: string): Promise<PostedDiscussion>;
  /** A thread on a file the request changes, not on a line (GitHub only: GitLab has none). */
  commentOnFile?(project: string, number: number, refs: NonNullable<RequestDetail["refs"]>, path: string, body: string): Promise<PostedDiscussion>;
  /** A comment on the request as a whole (on GitLab, a discussion that can still be resolved). */
  commentOnRequest(project: string, number: number, body: string): Promise<PostedDiscussion>;
  replyTo(project: string, number: number, discussionId: string, body: string): Promise<{ noteId: string }>;
  setResolved(project: string, number: number, discussionId: string, resolved: boolean): Promise<void>;
  account(): Promise<ForgeAccountFacts>;
}

/** A request a person named: its link, or only its number (`#12`, `!12`, `12`). */
export interface RequestLink {
  provider?: ForgeProviderKind;
  host?: string;
  project?: string;
  number: number;
}

/** Read a merge request's link as a person pasted it, or its bare number. Undefined when it is neither. */
export function parseRequestLink(link: string): RequestLink | undefined {
  const text = link.trim().replace(/^[#!]/, "");
  if (/^\d+$/.test(text)) return { number: Number(text) };
  const gitlab = /^https?:\/\/([^/]+)\/(.+?)\/-\/merge_requests\/(\d+)/.exec(text);
  if (gitlab !== null) return { provider: "gitlab", host: gitlab[1]!.toLowerCase(), project: gitlab[2]!, number: Number(gitlab[3]) };
  const github = /^https?:\/\/([^/]+)\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(text);
  if (github !== null) return { provider: "github", host: github[1]!.toLowerCase(), project: github[2]!, number: Number(github[3]) };
  return undefined;
}

/**
 * The provider a host's name says, for a remote no connection names: `gitlab` or `github` in it.
 * A self-hosted forge under another name says nothing, and is undefined.
 */
export function providerOfHost(host: string): ForgeProviderKind | undefined {
  const name = normalizeHost(host);
  return name.includes("gitlab") ? "gitlab" : name.includes("github") ? "github" : undefined;
}

// A connection and its check: configuration, the credential port, and what checking found.
export * from "./connections.js";
