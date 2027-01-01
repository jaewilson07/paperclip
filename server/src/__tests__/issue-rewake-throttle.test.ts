import { describe, expect, it } from "vitest";
import {
  ISSUE_REWAKE_BASE_COOLDOWN_MS,
  ISSUE_REWAKE_LOOKBACK_MS,
  ISSUE_REWAKE_MAX_COOLDOWN_MS,
  ISSUE_REWAKE_NO_PROGRESS_THRESHOLD,
  RUN_CLOSING_COMMENT_SOURCE,
  collectRunIdsWithIssueProgress,
  computeIssueRewakeCooldownMs,
  evaluateIssueRewakeThrottle,
  isThrottleCandidateIssueRewake,
  usesIdleRunBackoff,
} from "../services/issue-rewake-throttle.ts";

const NOW = new Date("2026-07-12T18:14:00.000Z");

function runSample(input: {
  id: string;
  status?: string;
  finishedSecondsAgo: number;
  livenessState?: string | null;
}) {
  return {
    id: input.id,
    status: input.status ?? "succeeded",
    finishedAt: new Date(NOW.getTime() - input.finishedSecondsAgo * 1000),
    livenessState: input.livenessState ?? null,
  };
}

describe("isThrottleCandidateIssueRewake", () => {
  const base = {
    reason: "issue_assigned",
    wakeCommentId: null,
    requestedByActorType: "system" as const,
    forceFreshSession: false,
    hasExplicitResume: false,
  };

  it("throttles state-poll reasons and reason-less invokes", () => {
    expect(isThrottleCandidateIssueRewake(base)).toBe(true);
    expect(isThrottleCandidateIssueRewake({ ...base, reason: null })).toBe(true);
    expect(isThrottleCandidateIssueRewake({ ...base, reason: "issue_continuation_needed" })).toBe(true);
    expect(isThrottleCandidateIssueRewake({ ...base, reason: "issue_assignment_recovery" })).toBe(true);
    expect(isThrottleCandidateIssueRewake({ ...base, reason: "issue_graph_liveness_backstop" })).toBe(true);
  });

  it("keeps agent comments throttle-eligible without granting human comment privileges", () => {
    expect(isThrottleCandidateIssueRewake({
      ...base,
      reason: "issue_commented",
      wakeCommentId: "comment-1",
      requestedByActorType: "agent",
    })).toBe(true);
    expect(isThrottleCandidateIssueRewake({
      ...base,
      reason: "issue_commented",
      wakeCommentId: "comment-1",
      requestedByActorType: "user",
    })).toBe(false);
  });

  it("never throttles trusted explicit escalation wakes", () => {
    expect(isThrottleCandidateIssueRewake({ ...base, forceFreshSession: true })).toBe(false);
    expect(isThrottleCandidateIssueRewake({ ...base, hasExplicitResume: true })).toBe(false);
  });

  it("keeps agent-authored explicit resume comments throttle-eligible", () => {
    expect(isThrottleCandidateIssueRewake({
      ...base,
      reason: "issue_reopened_via_comment",
      wakeCommentId: "comment-1",
      requestedByActorType: "agent",
      hasExplicitResume: true,
    })).toBe(true);
  });

  it("passes event-shaped wake reasons through", () => {
    for (const reason of [
      "issue_commented",
      "issue_comment_mentioned",
      "issue_blockers_resolved",
      "issue_children_completed",
      "issue_monitor_due",
      "process_lost_retry",
      "run_liveness_continuation",
    ]) {
      expect(isThrottleCandidateIssueRewake({ ...base, reason })).toBe(false);
    }
  });
});

describe("computeIssueRewakeCooldownMs", () => {
  it("starts at the base cooldown and doubles per extra no-progress run, capped", () => {
    expect(computeIssueRewakeCooldownMs(ISSUE_REWAKE_NO_PROGRESS_THRESHOLD)).toBe(ISSUE_REWAKE_BASE_COOLDOWN_MS);
    expect(computeIssueRewakeCooldownMs(ISSUE_REWAKE_NO_PROGRESS_THRESHOLD + 1)).toBe(ISSUE_REWAKE_BASE_COOLDOWN_MS * 2);
    expect(computeIssueRewakeCooldownMs(ISSUE_REWAKE_NO_PROGRESS_THRESHOLD + 3)).toBe(ISSUE_REWAKE_BASE_COOLDOWN_MS * 8);
    expect(computeIssueRewakeCooldownMs(100)).toBe(ISSUE_REWAKE_MAX_COOLDOWN_MS);
  });
});

describe("evaluateIssueRewakeThrottle", () => {
  it("allows when there is no run history", () => {
    expect(
      evaluateIssueRewakeThrottle({
        now: NOW,
        recentTerminalRuns: [],
        runIdsWithIssueProgress: new Set(),
        hasNewIssueInputSinceLastRun: false,
      }),
    ).toEqual({ blocked: false, noProgressStreak: 0 });
  });

  it("allows below the no-progress threshold", () => {
    const decision = evaluateIssueRewakeThrottle({
      now: NOW,
      recentTerminalRuns: [runSample({ id: "r1", finishedSecondsAgo: 10 })],
      runIdsWithIssueProgress: new Set(),
      hasNewIssueInputSinceLastRun: false,
    });
    expect(decision).toEqual({ blocked: false, noProgressStreak: 1 });
  });

  it("blocks inside the cooldown once the streak reaches the threshold", () => {
    const decision = evaluateIssueRewakeThrottle({
      now: NOW,
      recentTerminalRuns: [
        runSample({ id: "r2", finishedSecondsAgo: 10 }),
        runSample({ id: "r1", finishedSecondsAgo: 40 }),
      ],
      runIdsWithIssueProgress: new Set(),
      hasNewIssueInputSinceLastRun: false,
    });
    expect(decision.blocked).toBe(true);
    if (decision.blocked) {
      expect(decision.noProgressStreak).toBe(2);
      expect(decision.cooldownMs).toBe(ISSUE_REWAKE_BASE_COOLDOWN_MS);
      expect(decision.nextAllowedAt.getTime()).toBe(
        NOW.getTime() - 10_000 + ISSUE_REWAKE_BASE_COOLDOWN_MS,
      );
    }
  });

  it("allows again after the cooldown elapses", () => {
    const decision = evaluateIssueRewakeThrottle({
      now: NOW,
      recentTerminalRuns: [
        runSample({ id: "r2", finishedSecondsAgo: ISSUE_REWAKE_BASE_COOLDOWN_MS / 1000 + 1 }),
        runSample({ id: "r1", finishedSecondsAgo: ISSUE_REWAKE_BASE_COOLDOWN_MS / 1000 + 30 }),
      ],
      runIdsWithIssueProgress: new Set(),
      hasNewIssueInputSinceLastRun: false,
    });
    expect(decision).toEqual({ blocked: false, noProgressStreak: 2 });
  });

  it("escalates the cooldown as the streak grows", () => {
    const decision = evaluateIssueRewakeThrottle({
      now: NOW,
      recentTerminalRuns: [
        runSample({ id: "r4", finishedSecondsAgo: 10 }),
        runSample({ id: "r3", finishedSecondsAgo: 30 }),
        runSample({ id: "r2", finishedSecondsAgo: 60 }),
        runSample({ id: "r1", finishedSecondsAgo: 90 }),
      ],
      runIdsWithIssueProgress: new Set(),
      hasNewIssueInputSinceLastRun: false,
    });
    expect(decision.blocked).toBe(true);
    if (decision.blocked) {
      expect(decision.noProgressStreak).toBe(4);
      expect(decision.cooldownMs).toBe(ISSUE_REWAKE_BASE_COOLDOWN_MS * 4);
    }
  });

  it("resets at the most recent run with issue-visible progress", () => {
    const decision = evaluateIssueRewakeThrottle({
      now: NOW,
      recentTerminalRuns: [
        runSample({ id: "r3", finishedSecondsAgo: 10 }),
        runSample({ id: "r2", finishedSecondsAgo: 40 }),
        runSample({ id: "r1", finishedSecondsAgo: 70 }),
      ],
      runIdsWithIssueProgress: new Set(["r2"]),
      hasNewIssueInputSinceLastRun: false,
    });
    expect(decision).toEqual({ blocked: false, noProgressStreak: 1 });
  });

  it("does not delay recovery after a failed run", () => {
    const decision = evaluateIssueRewakeThrottle({
      now: NOW,
      recentTerminalRuns: [
        runSample({ id: "r2", status: "failed", finishedSecondsAgo: 10 }),
        runSample({ id: "r1", finishedSecondsAgo: 40 }),
      ],
      runIdsWithIssueProgress: new Set(),
      hasNewIssueInputSinceLastRun: false,
    });
    expect(decision).toEqual({ blocked: false, noProgressStreak: 0 });
  });

  it("allows when new issue input landed after the last run", () => {
    const decision = evaluateIssueRewakeThrottle({
      now: NOW,
      recentTerminalRuns: [
        runSample({ id: "r2", finishedSecondsAgo: 10 }),
        runSample({ id: "r1", finishedSecondsAgo: 40 }),
      ],
      runIdsWithIssueProgress: new Set(),
      hasNewIssueInputSinceLastRun: true,
    });
    expect(decision).toEqual({ blocked: false, noProgressStreak: 0 });
  });
});

describe("idle run back-off", () => {
  const MINUTE = 60;
  const HOUR = 60 * MINUTE;
  const DAY = 24 * HOUR;

  function idleRuns(count: number, newestFinishedSecondsAgo: number, spacingSeconds = MINUTE) {
    return Array.from({ length: count }, (_, index) =>
      runSample({
        id: `idle-${index}`,
        livenessState: "blocked",
        finishedSecondsAgo: newestFinishedSecondsAgo + index * spacingSeconds,
      }));
  }

  /** Every run posted its closing message as a comment, as Paperclip does. */
  function evaluateWithClosingComments(runs: ReturnType<typeof idleRuns>, hasNewIssueInputSinceLastRun = false) {
    return evaluateIssueRewakeThrottle({
      now: NOW,
      recentTerminalRuns: runs,
      runIdsWithIssueProgress: collectRunIdsWithIssueProgress(
        runs,
        runs.map((run) => ({ runId: run.id, action: "issue.comment_added", source: RUN_CLOSING_COMMENT_SOURCE })),
      ),
      hasNewIssueInputSinceLastRun,
    });
  }

  it.each([
    [1, 5 * MINUTE],
    [2, 15 * MINUTE],
    [3, HOUR],
    [4, DAY],
    [8, DAY],
  ])("after %i idle run(s) waits %i seconds", (count, waitSeconds) => {
    expect(evaluateWithClosingComments(idleRuns(count, waitSeconds - 1))).toMatchObject({
      blocked: true,
      cooldownMs: waitSeconds * 1000,
    });
    expect(evaluateWithClosingComments(idleRuns(count, waitSeconds)).blocked).toBe(false);
  });

  it("stays on the daily step when the only runs left in the lookback are a day apart", () => {
    const runs = idleRuns(8, HOUR, DAY).filter(
      (run) => NOW.getTime() - run.finishedAt.getTime() <= ISSUE_REWAKE_LOOKBACK_MS,
    );
    expect(evaluateWithClosingComments(runs)).toMatchObject({ blocked: true, cooldownMs: DAY * 1000 });
  });

  it("wakes at once for new input during the one-day wait", () => {
    expect(evaluateWithClosingComments(idleRuns(5, MINUTE), true).blocked).toBe(false);
  });

  it("does not delay recovery when the newest run failed", () => {
    const failed = { ...runSample({ id: "failed", status: "failed", finishedSecondsAgo: 1 }), livenessState: "failed" };
    expect(evaluateWithClosingComments([failed, ...idleRuns(4, MINUTE)]).blocked).toBe(false);
  });

  it("restarts the schedule after a run that advanced the task", () => {
    const advanced = runSample({ id: "advanced", livenessState: "advanced", finishedSecondsAgo: 2 * MINUTE });
    expect(evaluateWithClosingComments([advanced, ...idleRuns(4, 3 * MINUTE)]).blocked).toBe(false);
    expect(evaluateWithClosingComments([...idleRuns(1, MINUTE), advanced, ...idleRuns(4, 3 * MINUTE)]))
      .toMatchObject({ blocked: true, cooldownMs: 5 * MINUTE * 1000 });
  });

  it("ignores only an idle run's closing comment when looking for progress", () => {
    const idle = runSample({ id: "idle", livenessState: "blocked", finishedSecondsAgo: 10 });
    const unclassified = runSample({ id: "unclassified", finishedSecondsAgo: 20 });
    const closing = { action: "issue.comment_added", source: RUN_CLOSING_COMMENT_SOURCE };
    expect(collectRunIdsWithIssueProgress([idle, unclassified], [
      { runId: "idle", ...closing },
      { runId: "unclassified", ...closing },
      { runId: null, ...closing },
    ])).toEqual(new Set(["unclassified"]));
    expect(collectRunIdsWithIssueProgress([idle], [{ runId: "idle", action: "issue.comment_added", source: null }]))
      .toEqual(new Set(["idle"]));
    expect(collectRunIdsWithIssueProgress([idle], [{ runId: "idle", action: "issue.updated", source: null }]))
      .toEqual(new Set(["idle"]));
  });
});

describe("usesIdleRunBackoff", () => {
  it.each([
    ["system", null, true],
    ["agent", null, true],
    [null, null, true],
    ["user", null, false],
    ["agent", "comment-1", false],
  ] as const)("requested by %s with comment %s: %s", (requestedByActorType, wakeCommentId, expected) => {
    expect(usesIdleRunBackoff({ requestedByActorType, wakeCommentId })).toBe(expected);
  });
});
