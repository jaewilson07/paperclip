import { beforeEach, describe, expect, it, vi } from "vitest";

const { runAdapterExecutionTargetProcess } = vi.hoisted(() => ({
  runAdapterExecutionTargetProcess: vi.fn(),
}));

vi.mock("./acp.js", () => ({
  createClaudeAcpExecutor: () => vi.fn(),
  resolveClaudeExecutionEngineForRun: async () => ({ engine: "cli", explicit: true }),
}));

vi.mock("@paperclipai/adapter-utils/execution-target", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/execution-target")>(
    "@paperclipai/adapter-utils/execution-target",
  );
  return {
    ...actual,
    ensureAdapterExecutionTargetCommandResolvable: vi.fn(async () => undefined),
    ensureAdapterExecutionTargetRuntimeCommandInstalled: vi.fn(async () => undefined),
    resolveAdapterExecutionTargetCommandForLogs: vi.fn(async () => "claude"),
    runAdapterExecutionTargetProcess,
  };
});

import { runChildProcess, type TerminalResultCleanupOptions } from "@paperclipai/adapter-utils/server-utils";
import { execute } from "./execute.js";

type Step = [delayMs: number, event: Record<string, unknown>];

const init = { type: "system", subtype: "init", session_id: "claude-session-1", model: "claude-sonnet" };
const success = {
  type: "result",
  subtype: "success",
  is_error: false,
  num_turns: 3,
  result: "All done.",
  session_id: "claude-session-1",
};
const emptyResult = { ...success, num_turns: 0, result: "" };
const failure = { ...success, subtype: "error_during_execution", is_error: true, result: "boom" };
const work = { type: "assistant", message: { content: [{ type: "text", text: "Reading the test." }] } };
const backgroundTasks = (...ids: string[]) => ({
  type: "system",
  subtype: "background_tasks_changed",
  tasks: ids.map((id) => ({ task_id: id, task_type: "local_bash", description: "Run the tests" })),
});
const unauthorizedToolOutput = {
  type: "user",
  message: { content: [{ type: "tool_result", content: "HTTP 401 unauthorized" }] },
};

// Drives the real runChildProcess with the cleanup options that execute() passes,
// with a Node script standing in for the Claude CLI.
function fakeClaude(steps: Step[], options: { exitCode?: number; stderr?: string } = {}) {
  const script = [
    `process.stderr.write(${JSON.stringify(options.stderr ?? "")});`,
    // Claude Code exits 143 on SIGTERM. Windows cannot deliver the signal.
    "process.on('SIGTERM', () => process.exit(143));",
    `const steps = ${JSON.stringify(steps)};`,
    "(async () => {",
    "  for (const [delay, event] of steps) {",
    "    await new Promise((r) => setTimeout(r, delay));",
    "    process.stdout.write(JSON.stringify(event) + '\\n');",
    "  }",
    options.exitCode === undefined ? "  setInterval(() => {}, 1000);" : `  process.exitCode = ${options.exitCode};`,
    "})();",
  ].join("\n");
  runAdapterExecutionTargetProcess.mockImplementation(
    async (
      runId: string,
      _target: unknown,
      _command: string,
      args: string[],
      opts: {
        timeoutSec: number;
        onLog: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
        terminalResultCleanup?: TerminalResultCleanupOptions;
      },
    ) => {
      if (args.includes("--version")) {
        return { exitCode: 0, signal: null, timedOut: false, stdout: "2.1.284 (Claude Code)", stderr: "" };
      }
      return runChildProcess(runId, process.execPath, ["-e", script], {
        cwd: process.cwd(),
        env: {},
        timeoutSec: opts.timeoutSec,
        graceSec: 1,
        onLog: opts.onLog,
        terminalResultCleanup: opts.terminalResultCleanup,
      });
    },
  );
}

function run(
  config: Record<string, unknown> = {},
  sessionId: string | null = null,
  onUsage?: (receipt: { complete?: boolean }) => Promise<void>,
) {
  return execute({
    runId: `run-${Math.random()}`,
    agent: { id: "agent-1", companyId: "company-1", name: "Claude Coder", adapterType: "claude_local", adapterConfig: {} },
    runtime: { sessionId, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: { engine: "cli", terminalResultCleanupGraceMs: 500, ...config },
    context: {},
    onLog: vi.fn(async () => {}),
    onUsage,
  });
}

const succeeded = { exitCode: 0, signal: null, timedOut: false, errorMessage: null, errorCode: null };

describe("claude_local terminal result cleanup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reports a finished run that was cleaned up as succeeded and keeps the evidence", async () => {
    fakeClaude([[0, init], [0, success]]);

    const result = await run();

    expect(result).toMatchObject(succeeded);
    expect(result.resultJson?.unmanagedBackgroundTask).toMatchObject({
      stopped: true,
      stopReason: "unmanaged_background_task_stopped",
    });
  });

  it("does not cut off the turn that follows a background task notification", async () => {
    fakeClaude([
      [0, init],
      [0, success],
      [50, { type: "system", subtype: "task_notification" }],
      [0, init],
      [900, work],
      [900, { ...success, result: "Fixed the failing test." }],
    ]);

    const result = await run();

    expect(result).toMatchObject(succeeded);
    expect(result.resultJson?.result).toBe("Fixed the failing test.");
  });

  it("does not arm on the stale empty result of a resumed session", async () => {
    fakeClaude([[0, init], [0, emptyResult], [900, init], [0, work], [0, success]]);

    const result = await run();

    expect(result).toMatchObject(succeeded);
    expect(result.summary).toBe("All done.");
  });

  it("does not report claude_auth_required for tool output of a successful run", async () => {
    fakeClaude([[0, init], [0, unauthorizedToolOutput], [0, success]]);

    expect(await run()).toMatchObject(succeeded);
  });

  it("still reports claude_auth_required for a real login failure", async () => {
    fakeClaude([[0, init], [0, { ...failure, result: "Invalid API key · Please run /login" }]], { exitCode: 1 });

    expect(await run()).toMatchObject({ exitCode: 1, errorCode: "claude_auth_required" });
  });

  it("keeps an error result failed after a cleanup kill", async () => {
    fakeClaude([[0, init], [0, failure]]);

    const result = await run();

    expect(result.errorMessage).toContain("boom");
    expect(result.exitCode === 0 && result.signal === null).toBe(false);
  });

  it("keeps a real timeout timed out", async () => {
    fakeClaude([[0, init], [0, success], [50, work]]);

    expect(await run({ timeoutSec: 2 })).toMatchObject({ timedOut: true, errorCode: "timeout" });
  });

  it("does not report plain success when the hard cap stops an active turn", async () => {
    const busy: Step[] = Array.from({ length: 80 }, () => [100, work]);
    fakeClaude([[0, init], [0, success], ...busy]);

    const result = await run({ terminalResultCleanupMaxWaitMs: 1_500 });

    expect(result.errorCode).toBe("claude_post_result_max_wait");
    expect(result.errorMessage).toContain("stopped in the middle of a turn");
    expect(result.exitCode === 0 && result.signal === null).toBe(false);
    expect(result.sessionId).toBe("claude-session-1");
    expect(result.resultJson?.unmanagedBackgroundTask).toMatchObject({ trigger: "max_wait" });
  });

  it("waits for silent background work and reports the follow-up turn", async () => {
    fakeClaude([
      [0, init],
      [0, backgroundTasks("tests")],
      [0, { ...success, result: "I will resume when the monitor reports." }],
      [900, backgroundTasks()],
      [50, init],
      [0, work],
      [900, { ...success, result: "Tests passed." }],
    ]);

    const result = await run();

    expect(result).toMatchObject(succeeded);
    expect(result.resultJson?.result).toBe("Tests passed.");
  });

  it("does not report plain success when background work is still outstanding at the hard cap", async () => {
    fakeClaude([[0, init], [0, backgroundTasks("dev-server")], [0, success]]);

    const result = await run({ terminalResultCleanupMaxWaitMs: 1_500 });

    expect(result.errorCode).toBe("claude_post_result_max_wait");
    expect(result.errorMessage).toContain("background work was still running");
    expect(result.exitCode === 0 && result.signal === null).toBe(false);
    expect(result.sessionId).toBe("claude-session-1");
    expect(result.resultJson?.unmanagedBackgroundTask).toMatchObject({
      stopped: true,
      trigger: "max_wait",
      backgroundWorkOutstanding: true,
    });
  });

  it("does not report plain success when the hard cap stops a turn before its first output", async () => {
    fakeClaude([[0, init], [0, success], [50, init]]);

    const result = await run({ terminalResultCleanupMaxWaitMs: 1_500 });

    expect(result.errorCode).toBe("claude_post_result_max_wait");
    expect(result.exitCode === 0 && result.signal === null).toBe(false);
  });

  it("does not report claude_auth_required for a successful result that lists an error", async () => {
    fakeClaude([[0, init], [0, { ...success, errors: ["unauthorized"] }]]);

    expect(await run()).toMatchObject(succeeded);
  });

  it("does not retry a stopped successful resume whose answer quotes a session error", async () => {
    const quoted = { ...success, result: "Fixed the handling of: session abc not found." };
    runAdapterExecutionTargetProcess.mockImplementation(
      async (_runId: string, _target: unknown, _command: string, args: string[]) => ({
        exitCode: args.includes("--version") ? 0 : 143,
        signal: null,
        timedOut: false,
        stdout: args.includes("--version") ? "2.1.284 (Claude Code)" : `${JSON.stringify(quoted)}\n`,
        stderr: "",
        terminalResultCleanup: { stopped: true, childRunning: true, interruptedTurn: false },
      }),
    );

    const result = await run({}, "0f6b1c52-7a3e-4d8a-9f21-5c4e2b9a7d10");

    const attempts = runAdapterExecutionTargetProcess.mock.calls.filter((call) => !call[3].includes("--version"));
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.[3]).toContain("--resume");
    expect(result).toMatchObject(succeeded);
  });

  it("fails a run that hangs after only an empty result, without a timeout", async () => {
    fakeClaude([[0, init], [0, emptyResult]]);

    const result = await run({ terminalResultCleanupEmptyResultWaitMs: 800 });

    expect(result.errorCode).toBe("claude_empty_result_hang");
    expect(result.errorMessage).toContain("empty result");
    expect(result.exitCode === 0 && result.signal === null).toBe(false);
  });

  it("fails a run that exited 0 after only an empty result and needed cleanup", async () => {
    runAdapterExecutionTargetProcess.mockImplementation(
      async (_runId: string, _target: unknown, _command: string, args: string[]) => ({
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: args.includes("--version") ? "2.1.284 (Claude Code)" : `${JSON.stringify(emptyResult)}\n`,
        stderr: "",
        terminalResultCleanup: { stopped: true, trigger: "empty_result", childRunning: false, interruptedTurn: false },
      }),
    );

    const result = await run();

    expect(result.errorCode).toBe("claude_empty_result_hang");
    expect(result.errorMessage).toContain("empty result");
  });

  it("lets the first turn after an empty result run longer than the empty-result wait", async () => {
    fakeClaude([[0, init], [0, emptyResult], [100, init], [1_600, work], [0, success]]);

    const result = await run({ terminalResultCleanupEmptyResultWaitMs: 800 });

    expect(result).toMatchObject(succeeded);
    expect(result.summary).toBe("All done.");
  });

  it.each([
    ["a stderr prompt after the init event", [[0, init]] as Step[], { stderr: "Please run claude login\n" }],
    ["an assistant authentication error", [[0, init], [0, { ...work, error: "authentication_failed" }]] as Step[], {}],
    ["a result without is_error or subtype", [[0, { type: "result", result: "Please run /login" }]] as Step[], {}],
  ])("reports claude_auth_required for %s", async (_name, steps, options) => {
    for (const exitCode of [1, 0]) {
      fakeClaude(steps, { ...options, exitCode });

      expect((await run()).errorCode).toBe("claude_auth_required");
    }
  });

  it.each([
    ["an empty result", emptyResult, false],
    ["a real result", success, true],
  ])("marks the usage checkpoint of %s as complete: %s", async (_name, event, complete) => {
    fakeClaude([[0, init], [0, { ...event, total_cost_usd: 0.01 }]], { exitCode: 0 });
    const receipts: Array<{ complete?: boolean }> = [];

    await run({}, null, async (receipt) => {
      receipts.push(receipt);
    });

    expect(receipts.at(-1)?.complete).toBe(complete);
  });

  it("keeps a non-zero exit without a result failed", async () => {
    fakeClaude([[0, init], [0, work]], { exitCode: 1 });

    const result = await run();

    expect(result.exitCode).toBe(1);
    expect(result.errorMessage).toBeTruthy();
  });

  it("keeps the exit code when the CLI had already exited before the cleanup", async () => {
    runAdapterExecutionTargetProcess.mockImplementation(
      async (_runId: string, _target: unknown, _command: string, args: string[]) => ({
        exitCode: args.includes("--version") ? 0 : 143,
        signal: null,
        timedOut: false,
        stdout: args.includes("--version") ? "2.1.284 (Claude Code)" : `${JSON.stringify(success)}\n`,
        stderr: "",
        terminalResultCleanup: { stopped: true, childRunning: false, interruptedTurn: false },
      }),
    );

    expect((await run()).exitCode).toBe(143);
  });
});
