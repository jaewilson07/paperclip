import type { RunLivenessState } from "@paperclipai/shared";

/**
 * PAP-13775: throttle no-information issue re-wakes.
 *
 * After a process death (or any stall), external drivers — assignment pollers,
 * stranded-issue reconcilers, on-demand invokes — can re-wake the same agent
 * for the same issue every few seconds for as long as the issue stays
 * `in_progress`. When each of those runs ends without changing any
 * issue-visible state, every wake pays a full adapter session for zero new
 * information (the Phase 4 interruption-recovery smoke paid 25 sessions and
 * 2.4x cost for one recovery this way).
 *
 * This module decides when such a wake should be skipped: once an issue has
 * accumulated a streak of consecutive succeeded-but-no-issue-progress runs by
 * the same agent, further event-free wakes are held back for an escalating
 * cooldown anchored to the last run's finish time. Fresh issue activity, an
 * explicit resume, forceFreshSession, and event-carrying wake reasons bypass
 * the throttle. Human comment wakes also bypass it. Agent-authored comment
 * wakes deliberately stay in the normal throttle class so a cross-issue write
 * cannot smuggle human wake privileges.
 *
 * Runs that liveness classification found did no work (for example an agent
 * that reports it is still waiting for an answer) back off further, on
 * ISSUE_REWAKE_IDLE_COOLDOWNS_MS. Paperclip posts every run's closing message
 * as a comment, so for those runs that comment is neither progress nor new
 * input; otherwise each "nothing changed" run would clear its own streak.
 * That longer back-off is only for automated wakes: see usesIdleRunBackoff.
 *
 * Server-side recovery retries (process-loss retries, missing-comment
 * follow-ups) insert their runs directly and never pass through this gate, so
 * crash recovery stays immediate; only repeated no-op re-invocations slow
 * down.
 */

/** Consecutive no-progress runs required before the cooldown engages. */
export const ISSUE_REWAKE_NO_PROGRESS_THRESHOLD = 2;

/** Cooldown after the threshold streak; doubles per additional no-progress run. */
export const ISSUE_REWAKE_BASE_COOLDOWN_MS = 120_000;

/** Upper bound for the escalating cooldown. */
export const ISSUE_REWAKE_MAX_COOLDOWN_MS = 30 * 60_000;

/**
 * Cooldown after 1, 2, 3 and then 4 or more consecutive idle runs:
 * 5 minutes, 15 minutes, 1 hour, 1 day.
 */
export const ISSUE_REWAKE_IDLE_COOLDOWNS_MS: readonly number[] = [
  5 * 60_000,
  15 * 60_000,
  60 * 60_000,
  24 * 60 * 60_000,
];

/**
 * Only runs newer than this feed the streak; older history is ignored. It must
 * span enough daily wakes to keep a streak on the last idle step.
 */
export const ISSUE_REWAKE_LOOKBACK_MS = 7 * 24 * 60 * 60_000;

/** How many recent terminal runs to sample when computing the streak. */
export const ISSUE_REWAKE_RUN_SAMPLE_LIMIT = 8;

/**
 * Wake reasons that assert issue state rather than deliver a new event.
 * These (plus reason-less on-demand invokes) are the only wakes the throttle
 * applies to; every event-shaped reason (comments, mentions, blockers
 * resolved, interactions, approvals, monitors, reviews, …) passes through.
 */
export const THROTTLED_ISSUE_REWAKE_REASONS: ReadonlySet<string> = new Set([
  "issue_assigned",
  "issue_continuation_needed",
  "issue_assignment_recovery",
  "issue_graph_liveness_backstop",
]);

/**
 * Activity actions that count as issue-visible progress when attributed to a
 * run. Deliberately narrower than run-liveness "concrete action evidence":
 * tool calls inside the workspace do not move the issue, so they do not reset
 * the streak — a run must leave a comment, mutation, document, work product,
 * interaction, or scheduled continuation behind.
 */
export const ISSUE_PROGRESS_ACTIVITY_ACTIONS: string[] = [
  "issue.updated",
  "issue.comment_added",
  "issue.created",
  "issue.child_created",
  "issue.assigned",
  "issue.released",
  "issue.blockers_updated",
  "issue.document_upserted",
  "issue.document_updated",
  "issue.document_deleted",
  "issue.document_restored",
  "issue.document_annotation_comment_added",
  "issue.document_annotation_thread_created",
  "issue.document_annotation_thread_resolved",
  "issue.work_product_created",
  "issue.work_product_updated",
  "issue.work_product_deleted",
  "issue.attachment_added",
  "issue.attachment_removed",
  "issue.thread_interaction_created",
  "issue.monitor_scheduled",
  "issue.approval_linked",
];

/**
 * Activity on the issue that counts as new external input since the last run
 * finished — anything a waiting agent should be woken for, including board
 * responses to interactions.
 */
export const ISSUE_NEW_INPUT_ACTIVITY_ACTIONS: string[] = [
  ...ISSUE_PROGRESS_ACTIVITY_ACTIONS,
  "issue.thread_interaction_accepted",
  "issue.thread_interaction_answered",
  "issue.thread_interaction_item_verdicts_submitted",
  "issue.blockers_resolved_wake_emitted",
];

export interface IssueRewakeCandidateInput {
  reason: string | null;
  wakeCommentId: string | null;
  requestedByActorType?: "user" | "agent" | "system" | null;
  forceFreshSession: boolean;
  hasExplicitResume: boolean;
  declaredContinuationKind?: string | null;
}

/** `details.source` of the comment Paperclip posts from a run's closing message. */
export const RUN_CLOSING_COMMENT_SOURCE = "run_presentation_resolver";

/** Liveness states of a succeeded run that did no work on its task. */
const IDLE_RUN_LIVENESS_STATES: ReadonlySet<string> = new Set<RunLivenessState>([
  "blocked",
  "empty_response",
  "plan_only",
  "needs_followup",
]);

/** An unclassified run is not idle, so missing data never delays a wake. */
export function isIdleIssueRun(run: Pick<RecentIssueRunSample, "status" | "livenessState">): boolean {
  return run.status === "succeeded" && Boolean(run.livenessState && IDLE_RUN_LIVENESS_STATES.has(run.livenessState));
}

/**
 * The runs whose activity counts as issue progress. An idle run's own closing
 * comment does not; anything else it changed on the issue does.
 */
export function collectRunIdsWithIssueProgress(
  runs: RecentIssueRunSample[],
  activity: Array<{ runId: string | null; action: string; source: string | null }>,
): Set<string> {
  const idleRunIds = new Set(runs.filter(isIdleIssueRun).map((run) => run.id));
  const progressed = new Set<string>();
  for (const row of activity) {
    if (!row.runId) continue;
    const closingComment = row.action === "issue.comment_added" && row.source === RUN_CLOSING_COMMENT_SOURCE;
    if (closingComment && idleRunIds.has(row.runId)) continue;
    progressed.add(row.runId);
  }
  return progressed;
}

export const NATIVE_STATUS_COMMITTER_ACTOR_ID = "native-status-committer";

/**
 * Whether a wake is even a candidate for throttling. Wakes that carry new
 * information or an explicit operator escalation always pass.
 */
export function isThrottleCandidateIssueRewake(input: IssueRewakeCandidateInput): boolean {
  if (input.forceFreshSession) return false;
  // Explicit resume is an operator privilege, not an actor-class escape hatch.
  // Agent-authored resume comments remain subject to the normal rewake throttle.
  if (input.hasExplicitResume && input.requestedByActorType !== "agent") return false;
  if (input.wakeCommentId) return input.requestedByActorType === "agent";
  if (input.reason === null) return true;
  if (input.reason === "issue_status_changed" && input.declaredContinuationKind) return true;
  return THROTTLED_ISSUE_REWAKE_REASONS.has(input.reason);
}

/**
 * Whether idle runs hold this wake back on the longer idle schedule. A person's
 * on-demand wake and a wake that carries a comment may bring an answer, so they
 * keep only the normal throttle.
 */
export function usesIdleRunBackoff(
  input: Pick<IssueRewakeCandidateInput, "wakeCommentId" | "requestedByActorType">,
): boolean {
  return !input.wakeCommentId && input.requestedByActorType !== "user";
}

export interface RecentIssueRunSample {
  id: string;
  status: string;
  finishedAt: Date | null;
  livenessState?: string | null;
}

export interface IssueRewakeThrottleInput {
  now: Date;
  /** Terminal runs for the same (agent, issue), newest finish first. */
  recentTerminalRuns: RecentIssueRunSample[];
  /** Runs among the sample that produced issue-visible progress. */
  runIdsWithIssueProgress: ReadonlySet<string>;
  /** New issue input landed after the newest run finished. */
  hasNewIssueInputSinceLastRun: boolean;
}

export type IssueRewakeThrottleDecision =
  | { blocked: false; noProgressStreak: number }
  | {
      blocked: true;
      noProgressStreak: number;
      cooldownMs: number;
      lastRunFinishedAt: Date;
      nextAllowedAt: Date;
    };

export function computeIssueRewakeCooldownMs(noProgressStreak: number): number {
  const doublings = Math.max(0, noProgressStreak - ISSUE_REWAKE_NO_PROGRESS_THRESHOLD);
  // Guard the exponent so an absurd streak can't overflow into Infinity.
  const factor = 2 ** Math.min(doublings, 16);
  return Math.min(ISSUE_REWAKE_BASE_COOLDOWN_MS * factor, ISSUE_REWAKE_MAX_COOLDOWN_MS);
}

/** Cooldown for a streak of idle runs; 0 when the newest run was not idle. */
export function computeIdleIssueRewakeCooldownMs(idleStreak: number): number {
  if (idleStreak < 1) return 0;
  return ISSUE_REWAKE_IDLE_COOLDOWNS_MS[Math.min(idleStreak, ISSUE_REWAKE_IDLE_COOLDOWNS_MS.length) - 1]!;
}

export function evaluateIssueRewakeThrottle(input: IssueRewakeThrottleInput): IssueRewakeThrottleDecision {
  const runs = input.recentTerminalRuns;
  if (runs.length === 0) return { blocked: false, noProgressStreak: 0 };
  if (input.hasNewIssueInputSinceLastRun) return { blocked: false, noProgressStreak: 0 };

  let noProgressStreak = 0;
  let idleStreak = 0;
  for (const run of runs) {
    // A failed/cancelled/interrupted run breaks the streak: its follow-up is
    // recovery, not a redundant re-poll, and must not be delayed.
    if (run.status !== "succeeded" || !run.finishedAt) break;
    if (input.runIdsWithIssueProgress.has(run.id)) break;
    if (idleStreak === noProgressStreak && isIdleIssueRun(run)) idleStreak += 1;
    noProgressStreak += 1;
  }

  const cooldownMs = Math.max(
    noProgressStreak < ISSUE_REWAKE_NO_PROGRESS_THRESHOLD ? 0 : computeIssueRewakeCooldownMs(noProgressStreak),
    computeIdleIssueRewakeCooldownMs(idleStreak),
  );
  if (cooldownMs === 0) return { blocked: false, noProgressStreak };

  const lastRunFinishedAt = runs[0]?.finishedAt;
  if (!lastRunFinishedAt) return { blocked: false, noProgressStreak };

  const nextAllowedAt = new Date(lastRunFinishedAt.getTime() + cooldownMs);
  if (input.now.getTime() < nextAllowedAt.getTime()) {
    return { blocked: true, noProgressStreak, cooldownMs, lastRunFinishedAt, nextAllowedAt };
  }
  return { blocked: false, noProgressStreak };
}
