// Types shared by the server and the dashboard.

export type DashboardIdentity = { viewer: false } | { viewer: true; email: string };

export type Provider = 'claude' | 'codex';
export type ReviewMode = 'draft' | 'publish';
export type ReviewProfile = 'standard' | 'strict' | 'deadline';
// The kinds of review a job can run. Each is its own model run ("main" is the code review).
export type ReviewType = 'code' | 'security' | 'consistency';
export const REVIEW_TYPES: ReviewType[] = ['code', 'security', 'consistency'];
// fixcheck: a follow-up after new commits that checks the earlier findings were fixed.
export type Pass = 'main' | 'security' | 'consistency' | 'adversarial' | 'fixcheck';
export const PASS_OF: Record<ReviewType, Pass> = { code: 'main', security: 'security', consistency: 'consistency' };

// Which reviews a job runs. Jobs from before the choice existed ran code and security.
export const reviewsOf = (job: { reviews: string | null }): ReviewType[] => {
  const picked = (job.reviews ?? 'code,security').split(',').filter((r): r is ReviewType => (REVIEW_TYPES as string[]).includes(r));
  return picked.length ? picked : ['code', 'security'];
};

// One piece of a repo's context given to a review: a section of a markdown document.
// "matched" sections were found by searching for the PR's words; "linked" ones are a step
// away from a match in the context graph.
export interface ContextHit {
  source: string; // the context repository, or "uploaded"
  path: string;
  heading: string;
  how: 'matched' | 'linked';
  via: string | null; // for a linked section, the match it is connected to
  text: string;
}

export interface ContextResult {
  setId: string;
  builtAt: string | null;
  sources: { name: string; sha: string }[];
  docs: number;
  terms: string[];
  map: string; // the most-referenced documents
  hits: ContextHit[];
}

// Where a repo's context baseline stands.
export interface ContextStatus {
  builtAt: string | null;
  sources: { name: string; sha: string }[];
  docs: number;
  uploads: number;
  sections: number;
  links: number;
  error: string | null;
}

// Another open PR that touches the same code. Shown as an alert only: it never counts as
// a finding, lowers confidence or stops an approval.
export interface RelatedPr {
  number: number;
  title: string;
  url: string;
  author: string;
  relation: 'overlap' | 'conflict' | 'duplicate';
  note: string;
  confidence: Confidence;
  staleDays: number | null; // set when the PR has had no activity for longer than the stale limit
  files: string[]; // files both PRs change
}

export type JobState =
  | 'queued'
  | 'running'
  | 'waiting' // blocked on something outside us: usage limits, an unsubmitted draft
  | 'done'
  | 'failed'
  | 'cancelled'
  | 'skipped';

export const ACTIVE_STATES: JobState[] = ['queued', 'running', 'waiting'];

// review: reads the code (all of it, or the commits since the last review).
// recheck: the review was requested again with no new commits, so it re-checks the
// findings still open from earlier reviews instead of reviewing the code again.
export type JobKind = 'review' | 'recheck' | 'audit';

export type Severity = 'blocker' | 'major' | 'minor' | 'nit';
export const SEVERITIES: Severity[] = ['blocker', 'major', 'minor', 'nit'];

export type Category = 'bug' | 'security' | 'requirement' | 'docs' | 'design' | 'test' | 'performance';
export type Confidence = 'high' | 'medium' | 'low';
export type SpecStatus = 'aligned' | 'partial' | 'misaligned' | 'no_spec' | 'not_checked';
export type Verification = 'confirmed' | 'refuted' | 'uncertain' | 'skipped' | 'not_needed';

// Where a finding ended up.
export type FindingStatus = 'inline' | 'summary' | 'dropped';

// What you did with it on GitHub. Only tracked for draft reviews.
export type Outcome = 'pending' | 'kept' | 'edited' | 'deleted' | 'published' | 'unknown';

export interface Job {
  id: number;
  repo: string;
  pr_number: number;
  pr_title: string;
  pr_url: string;
  author: string;
  head_sha: string;
  base_sha: string;
  since_sha: string | null;
  kind: JobKind;
  // The reviews it runs, comma-separated ("code,security,consistency"); see reviewsOf().
  reviews: string | null;
  // Other open PRs touching the same code, as JSON (RelatedPr[]); set by the consistency review.
  related_prs: string | null;
  mode: ReviewMode;
  source: 'request' | 'manual';
  dry_run: number;
  state: JobState;
  step: string | null;
  progress: number;
  attempts: number;
  next_attempt_at: string | null;
  error: string | null;
  skip_reason: string | null;
  review_id: number | null;
  review_url: string | null;
  review_state: string | null;
  review_body: string | null;
  spec_status: SpecStatus | null;
  // How sure the review is that nothing blocks the PR, and what lowered it (one per line).
  confidence: Confidence | null;
  confidence_notes: string | null;
  // Why the review didn't approve the PR; null when it did, or when it could have.
  approve_note: string | null;
  // What the review took the PR to be for, and what it left out as outside that, as JSON
  // (string[]). Neither is posted.
  scope_job?: string | null;
  left_out?: string | null;
  additions: number;
  deletions: number;
  changed_files: number;
  label_ok: number | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  updated_at: string;
  // Filled in by list queries.
  counts?: Record<Severity, number>;
  review_policy?: string | null;
  review_report?: string | null;
}

export interface StrictCoverage {
  section_id: string;
  status: 'examined' | 'unverified';
  dependencies: string[];
  tests: string[];
  configuration: string[];
  notes: string;
}

export interface StrictStage {
  key: string;
  purpose: string;
  provider: Provider | null;
  model: string | null;
  state: 'done' | 'incomplete';
  error: string | null;
  coverage: StrictCoverage[];
  continuations?: number;
}

export interface StrictReport {
  version: number;
  sections: { id: string; file: string }[];
  excluded: string[];
  stages: StrictStage[];
  gaps: string[];
  approvalBlocks: string[];
  complete: boolean;
  inheritedFrom?: number;
  requirements?: { stage: string; ref: string; status: string; reason: string; criterion?: string; scopeEvidence?: string; promised?: boolean }[];
  recovery?: string;
  workload?: { plannedDiscoveryRuns: number; synthesisRuns: number; verificationReserve: number; maxRuns: number };
  sources?: { id: string; title: string; kind: string; chars: number; digest: string; sections: number }[];
}

export interface Finding {
  id: number;
  job_id: number;
  pass: Pass;
  model: Provider;
  model_id: string | null; // e.g. claude-opus-5-5
  category: Category;
  severity: Severity;
  original_severity: Severity;
  confidence: Confidence;
  file: string;
  line: number | null;
  title: string;
  evidence: string;
  problem: string;
  suggestion: string;
  verification: Verification;
  verified_by: Provider | null;
  verify_reason: string | null;
  status: FindingStatus;
  drop_reason: string | null;
  late?: number;
  comment_id: number | null;
  outcome: Outcome | null;
  resolved_by_job: number | null;
  // Why a later job closed it: fixed (null, as before this existed), outside the PR's job, or
  // accepted from a person's reply that it's out of scope or not blocking.
  resolved_as?: 'out_of_scope' | 'accepted' | null;
  // The inline comment exactly as posted, to tell later whether you edited it.
  posted_body: string | null;
  created_at: string;
}

export interface JobEvent {
  id: number;
  job_id: number;
  level: 'info' | 'warn' | 'error';
  message: string;
  created_at: string;
}

// What a review gathered before any model ran: the diff, linked issues and PRs, guidelines
// and history. One per job; a re-check has no diff of its own, but reads the discussion.
export interface Evidence {
  diff: {
    baseSha: string;
    headSha: string;
    sinceSha: string | null; // set for a follow-up of only the new commits
    prFiles: number; // every file in the PR, even when only some are reviewed
    files: EvidenceFile[];
    changedLines: number;
    diffChars: number;
    maxDiffChars: number;
    large: boolean;
  } | null;
  issues: { ref: string; title: string; url: string; comments: number; linkedBy: 'closes' | 'mentioned' }[];
  prs: { ref: string; title: string; url: string }[]; // other PRs the description mentions
  guidelines: string[];
  history: { file: string; commits: number }[];
  previousFindings: number;
  discussion: { threadReplies: number; conversation: number } | null; // re-checks only
  decisions?: string[]; // decision records the model can search in its checkout
  // Consistency reviews only: where the docs were read from, and the other open PRs that
  // change the same files.
  docs?: { paths: string[]; repo: string | null };
  // The repo's context graph, when it has one: what was looked up and what came back.
  context?: {
    builtAt: string | null;
    sources: { name: string; sha: string }[];
    docs: number;
    terms: string[];
    hits: { source: string; path: string; heading: string; how: 'matched' | 'linked'; chars: number }[];
  };
  otherPrs?: { number: number; title: string; url: string; files: number; staleDays: number | null }[];
  promptChars: number;
  contextGaps?: string[];
}

// reviewed: its diff is in the prompt. too_long: the diff didn't fit, the model was told
// to read the file. excluded: a lock or generated file. merged: unchanged from a merged commit.
export interface EvidenceFile {
  name: string;
  status: string;
  additions: number;
  deletions: number;
  state: 'reviewed' | 'too_long' | 'excluded' | 'merged';
}

export type StepKind = 'start' | 'command' | 'tool' | 'reasoning' | 'message' | 'output' | 'error';
export type StepStatus = 'running' | 'ok' | 'failed';

// One thing a model did during a run, recorded as it happens. `detail` (command output, a
// tool's result, the full message) is loaded separately, when a step is opened.
export interface Step {
  id: number;
  job_id: number;
  run_key: string; // one model run; matches Run.run_key once the run has finished
  purpose: string;
  provider: Provider;
  model: string | null;
  ref: string | null; // the CLI's own id for the item, to pair a start with its result
  kind: StepKind;
  title: string;
  status: StepStatus;
  detail_chars: number;
  created_at: string;
  updated_at: string;
}

export interface Run {
  id: number;
  job_id: number;
  run_key: string | null; // null for runs made before steps were recorded
  prompt_chars: number | null;
  output: string | null; // the structured answer, as JSON
  purpose: string; // main | security | verify | recheck
  provider: Provider;
  model: string | null;
  ok: number;
  fell_back: number;
  duration_ms: number;
  error: string | null;
  turns: number | null;
  tool_calls: number | null;
  input_tokens: number | null;
  cached_input_tokens: number | null;
  output_tokens: number | null;
  cost_usd: number | null;
  created_at: string;
}

export interface ModelStatus {
  model: string | null; // null = the CLI's default model
  blocked_until: string | null;
  last_error: string | null;
}

export interface ProviderStatus {
  provider: Provider;
  // Set when none of the provider's models can take work: the earliest time one can.
  blocked_until: string | null;
  last_error: string | null;
  // The model the next run will use, if any is available.
  active_model: string | null;
  models: ModelStatus[]; // the fallback chain, in order
}

export interface RepoSummary {
  repo: string;
  enabled: boolean;
  dryRun: boolean;
  mode: ReviewMode;
  profile: ReviewProfile;
  reviews: ReviewType[];
}

export interface ReviewerSettings {
  provider: Provider;
  fallbackToOther: boolean;
  doubleCheck: boolean;
}

export interface GitHubStatus {
  limits: { resource: string; limit: number; remaining: number; reset: string }[];
  watching: { repo: string; ok: boolean; error: string | null; openPrs: number; requestingYou: number; checkedAt: string | null }[];
  paused_until: string | null;
  pause_reason: string | null;
  // The last check: requests sent, and how many came back "not modified" (free).
  last_cycle: { requests: number; notModified: number } | null;
}

export interface Overview {
  me: string | null;
  github_auth: string;
  settings: ReviewerSettings;
  // The repos in Settings and how each is reviewed. `repo` may be a pattern.
  repos: RepoSummary[];
  // No repo is switched on yet: nothing is reviewed until you add one in Settings.
  needs_setup: boolean;
  counts: Record<JobState, number>;
  last_poll_at: string | null;
  next_poll_at: string | null;
  last_poll_error: string | null;
  providers: ProviderStatus[];
  paused_reason: string | null;
  github: GitHubStatus;
}

export interface ViewerOverview extends Pick<Overview, 'me' | 'needs_setup' | 'counts' | 'last_poll_at' | 'last_poll_error' | 'paused_reason'> {
  repos: Pick<RepoSummary, 'repo' | 'enabled' | 'dryRun'>[];
  github: Pick<GitHubStatus, 'paused_until'>;
}

export interface JobDetail {
  job: Job;
  findings: Finding[];
  events: JobEvent[];
  runs: Run[];
  evidence: Evidence | null; // null for reviews made before evidence was recorded
  steps: Step[];
}

// One page of finished jobs for the Queue's history.
export interface HistoryPage {
  jobs: Job[];
  total: number;
  page: number; // 1-based, clamped to the last page
  size: number;
}

export type LeaderboardKind = 'models' | 'repos' | 'authors';

export interface LeaderboardRow {
  key: string;
  [metric: string]: string | number | null;
}

export interface Leaderboard {
  kind: LeaderboardKind;
  columns: { key: string; label: string; hint?: string; format?: 'pct' | 'num' | 'ms' | 'tokens' }[];
  rows: LeaderboardRow[];
}

// Your review of a PR as it stands on GitHub. "draft" is a pending review only you can see;
// "dry_run" and "not_posted" never reached GitHub.
export type MyReview = 'approved' | 'changes_requested' | 'commented' | 'draft' | 'dry_run' | 'not_posted';

// What auto-merge is doing with a PR. "waiting" merges by itself once its time comes or
// GitHub allows it; "blocked" needs someone to act.
export type MergeStatus = 'off' | 'waiting' | 'blocked' | 'held' | 'merged' | 'failed' | 'none';

// One reviewed PR, for the Pull requests page.
export interface PrRow {
  repo: string;
  number: number;
  title: string;
  url: string;
  author: string;
  // unknown: not checked on GitHub yet.
  state: 'open' | 'merged' | 'closed' | 'unknown';
  draft: boolean;
  review: MyReview;
  // When your current approval was submitted. Null unless the review is an approval.
  approvedAt: string | null;
  // Your approval or change request is on an older commit than the PR's latest.
  reviewOutdated: boolean;
  // You also have a draft review waiting to be submitted.
  pendingDraft: boolean;
  changesBy: string[];
  approvedBy: string[];
  // GitHub's mergeable_state: clean, blocked, behind, dirty, unstable, has_hooks, unknown, draft.
  mergeable: string | null;
  merge: { status: MergeStatus; note: string; at: string | null };
  hold: boolean;
  mergedAt: string | null;
  mergedBy: string | null;
  checkedAt: string | null;
  // The PR's latest finished review.
  job: { id: number; kind: JobKind; finishedAt: string | null; counts: Record<Severity, number> };
  activeJobId: number | null;
}

// Model usage at API prices, for the Leaderboard page. An estimate: reviews run on
// subscriptions, which bill differently.
export interface UsageSummary {
  days: number; // 0: everything
  total: number; // USD
  reviews: number;
  runs: number;
  cacheHitRate: number | null;
  providers: { provider: Provider; cost: number; share: number; tokens: number; runs: number }[];
  daily: { date: string; claude: number; codex: number }[];
  // Runs that reported no tokens (most failed early), and runs whose model has no known price.
  noTokens: number;
  unpriced: { runs: number; models: string[] };
}

// One open (or recently merged) PR for the Auto-merge page, whoever reviewed it.
export interface MergeAllRow {
  repo: string;
  number: number;
  title: string;
  url: string;
  author: string;
  baseRef: string;
  draft: boolean;
  state: 'open' | 'merged' | 'closed';
  // More than half of the reviewers approved.
  approved: boolean;
  approvals: string[];
  objections: string[];
  // Reviewers who haven't approved yet; teams as "team:<slug>".
  pending: string[];
  mergeable: string | null;
  merge: { status: MergeStatus; note: string; at: string | null };
  hold: boolean;
  mergedAt: string | null;
  mergedBy: string | null;
  mergedByApp: boolean;
  checkedAt: string;
}

export interface MergeAllRepo {
  repo: string;
  enabled: boolean;
  watched: boolean;
  dryRun: boolean;
  excludeBranches: string[];
  delayMin: number;
}

export interface MergeAllPage {
  repos: MergeAllRepo[];
  prs: MergeAllRow[];
}

export const AUTO_MERGE_PAUSED_NOTE = 'Auto-merge is paused';

export type AutoMergeState =
  | { paused: true; by: string; at: string }
  | { paused: false; by: null; at: null };

export interface MergeFirstRequest {
  number: number;
  title: string | null;
  url: string;
  requestedBy: string;
  requestedAt: string;
  expiresAt: string;
  canCancel: boolean;
  position: number;
}

export interface MergeFirstQueue {
  repo: string;
  base: string;
  orderChangedBy: string | null;
  orderChangedAt: string | null;
  items: MergeFirstRequest[];
}

export interface MergeFirstPage {
  hours: number;
  branches: string[];
  queues: MergeFirstQueue[];
  statusError: string | null;
}

export function ordinal(number: number): string {
  const suffix = number % 100 >= 11 && number % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][number % 10] ?? 'th';
  return `${number}${suffix}`;
}

export type PrRereviewStatus ='queued' | 'already_queued' | 'already_reviewed' | 'not_outdated';

export interface PrRereviewResult {
  repo: string;
  number: number;
  status: PrRereviewStatus | 'error';
  jobId: number | null;
  message: string;
}

export type QuestionState = 'detected';

export interface Question {
  id: number;
  repo: string;
  number: number;
  is_pr: number;
  source: 'comment' | 'issue';
  comment_id: number | null;
  author: string;
  url: string;
  title: string;
  body: string;
  asked_at: string;
  detected_at: string;
  state: QuestionState;
}

export type StreamMessage =
  | { type: 'prs' } // a reviewed PR's status changed
  | { type: 'questions' }
  | { type: 'job'; job: Job }
  | { type: 'steps'; jobId: number } // a model run of this job did something
  | { type: 'overview'; overview: Overview | ViewerOverview };

// What posting a dry-run review would do, checked against the PR as it is now.
export interface PostPreview {
  inline: number;
  inSummary: number;
  reviewedSha: string;
  currentSha: string;
  defaultMode: ReviewMode;
  // Publishing approves the PR when approveNote is null, and requests changes when
  // requestChanges is set (a re-check with blockers or majors still open).
  approveNote: string | null;
  requestChanges: boolean;
  partial?: boolean;
  labels: Record<ReviewMode, string>;
}
