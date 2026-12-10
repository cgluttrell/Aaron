// T5557/B20: a stalled global-slot holder must not strand queued dispatch.
// Adapted from the fork's T3790 deadlock test to the 2026.11.6 operation
// watchdog and global-capacity admission. The production lane controller,
// command queue, operation, and diagnostic recovery path are real.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestAdmittedRunContext } from "../agents/admitted-run-context.test-support.js";
import { GLOBAL_LANE_START_DEADLINE_MS } from "../agents/embedded-agent-runner/run/lane-controller.constants.js";
import { createLaneControllerFixture } from "../agents/embedded-agent-runner/run/lane-controller.test-support.js";
import type { RunEmbeddedAgentParams } from "../agents/embedded-agent-runner/run/params.js";
import { installSessionPlacementAdmissionProvider } from "../agents/session-placement-admission.js";
import { resetAgentEventsForTest } from "../infra/agent-events.js";
import {
  enqueueCommandInLane,
  getCommandLaneSnapshot,
  setCommandLaneConcurrency,
} from "../process/command-queue.js";
import { resetCommandQueueStateForTest } from "../process/command-queue.test-support.js";
import { testing } from "../sessions/session-controller.test-support.js";
import { recoverStuckDiagnosticSession } from "./diagnostic-stuck-session-recovery.runtime.js";

// Writer custody is not the subject of this queue/recovery regression.
// mock-isolation: writer custody is outside this real queue and recovery regression.
vi.mock("../agents/embedded-agent-runner/run/session-bootstrap.js", () => ({
  claimAgentSessionWriter: vi.fn(async () => undefined),
}));

const GLOBAL_LANE = "t5557-global-deadlock";
const STALE_AGE_MS = 2_100_000;
const sessionKey = "agent:builder:mission-control-forge-wedged";
const sessionId = "wedged-429-session";
const runId = "wedged-run";

beforeEach(() => {
  // The watchdog captures Date.now when the operation is constructed.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(0);
  resetAgentEventsForTest();
  resetCommandQueueStateForTest();
  setCommandLaneConcurrency(GLOBAL_LANE, 1);
});

afterEach(() => {
  testing.resetSessionControllerForTest();
  resetCommandQueueStateForTest();
  resetAgentEventsForTest();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("stuck session recovery: global lane deadlock (T5557/B20)", () => {
  const makeParams = (suffix: string): RunEmbeddedAgentParams & { sessionFile: string } => ({
    admittedRunContext: createTestAdmittedRunContext(`run-${suffix}`),
    prompt: "global lane admission",
    runId: `run-${suffix}`,
    sessionFile: `/tmp/t5654-${suffix}.jsonl`,
    sessionId: `session-${suffix}`,
    sessionKey: `agent:builder:t5654-${suffix}`,
    timeoutMs: 86_400_000,
    workspaceDir: "/tmp",
  });

  it("releases a slot held by a stalled turn so queued dispatch runs", async () => {
    const params: RunEmbeddedAgentParams & { sessionFile: string } = {
      admittedRunContext: createTestAdmittedRunContext(runId),
      prompt: "global lane deadlock turn",
      runId,
      sessionFile: "/tmp/t5557-global-lane-deadlock.jsonl",
      sessionId,
      sessionKey,
      timeoutMs: 86_400_000,
      workspaceDir: "/tmp",
    };
    const { controller, getParams } = createLaneControllerFixture(params, {
      globalLane: GLOBAL_LANE,
    });
    const providerAbort = new AbortController();
    let calls = 0;
    const providerCall = async () => {
      calls++;
      if (calls === 1) {
        throw Object.assign(new Error("429 rate limit"), { status: 429 });
      }
      await new Promise<never>((_resolve, reject) => {
        if (providerAbort.signal.aborted) {
          reject(new Error("placement aborted", { cause: providerAbort.signal.reason }));
          return;
        }
        providerAbort.signal.addEventListener(
          "abort",
          () => reject(new Error("placement aborted", { cause: providerAbort.signal.reason })),
          {
            once: true,
          },
        );
      });
    };
    const uninstallPlacement = installSessionPlacementAdmissionProvider({
      assertCompactionSuccessorAllowed: () => {
        throw new Error("unexpected compaction successor");
      },
      executeLocalTurn: async (_claim, runLocal) => await runLocal(),
      executeTurn: async (_claim, _params, runLocal) => {
        try {
          await providerCall();
        } catch (error) {
          if ((error as { status?: number }).status !== 429) {
            throw error;
          }
        }
        await providerCall();
        return await runLocal();
      },
    });
    const run = controller.enqueueSession(() =>
      controller.enqueueGlobal(async () => ({ meta: { durationMs: 1 } })),
    );
    // The provider is synthetic; cancellation follows the real operation's
    // backend and lane-abort signals, as it would for a transport.
    let next: Promise<string> | undefined;
    try {
      await vi.waitFor(() => expect(calls).toBe(2));
      const operation = getParams().replyOperation;
      if (!operation) {
        throw new Error("lane turn did not bind a reply operation");
      }
      const cancel = vi.fn(() => {
        providerAbort.abort(new Error("stuck session recovery abort"));
        controller.laneTaskAbortController.abort(providerAbort.signal.reason);
        queueMicrotask(() => operation.complete());
      });
      operation.attachBackend({ kind: "embedded", runId, cancel });
      expect(operation.phase).toBe("waiting_for_global_lane");
      const heldWaits = operation.watchdog.snapshot().waits;
      expect(getCommandLaneSnapshot(GLOBAL_LANE).activeCount).toBe(1);
      next = enqueueCommandInLane(GLOBAL_LANE, async () => "next-dispatch", {
        warnAfterMs: Number.MAX_SAFE_INTEGER,
      });
      expect(getCommandLaneSnapshot(GLOBAL_LANE)).toMatchObject({
        activeCount: 1,
        queuedCount: 1,
      });

      vi.setSystemTime(Date.now() + STALE_AGE_MS);
      const outcome = await recoverStuckDiagnosticSession({
        sessionId,
        sessionKey,
        operation,
        ageMs: STALE_AGE_MS,
        queueDepth: 0,
        allowActiveAbort: true,
      });
      console.log("T5557 incident outcome", JSON.stringify(outcome));

      expect(outcome).not.toMatchObject({ reason: "global_lane_wait" });
      expect(cancel).toHaveBeenCalledOnce();
      expect(heldWaits).toContainEqual({
        kind: "global_capacity_held",
        deadlineAtMs: expect.any(Number),
      });
      await expect(next).resolves.toBe("next-dispatch");
      expect(operation.result).toMatchObject({ kind: "failed", code: "run_stalled" });
    } finally {
      uninstallPlacement();
      providerAbort.abort(new Error("test cleanup"));
      controller.laneTaskAbortController.abort(new Error("test cleanup"));
      await Promise.allSettled([run, ...(next ? [next] : [])]);
    }
  });

  it("does not cancel a genuinely queued session with no global slot", async () => {
    let releaseSlot!: () => void;
    const occupied = new Promise<void>((resolve) => {
      releaseSlot = resolve;
    });
    const blocker = enqueueCommandInLane(GLOBAL_LANE, async () => await occupied);
    await vi.waitFor(() => expect(getCommandLaneSnapshot(GLOBAL_LANE).activeCount).toBe(1));
    const { controller, getParams } = createLaneControllerFixture(makeParams("queued"), {
      globalLane: GLOBAL_LANE,
    });
    const run = controller.enqueueSession(() =>
      controller.enqueueGlobal(async () => ({ meta: { durationMs: 1 } })),
    );
    try {
      await vi.waitFor(() => expect(getCommandLaneSnapshot(GLOBAL_LANE).queuedCount).toBe(1));
      const operation = getParams().replyOperation!;
      const cancel = vi.fn(() => operation.complete());
      operation.attachBackend({ kind: "embedded", runId: "run-queued", cancel });
      expect(operation.watchdog.snapshot().waits).toContainEqual({
        kind: "global_capacity",
        deadlineAtMs: undefined,
      });
      expect(operation.watchdog.snapshot().executionDeadlineAtMs).toBeUndefined();
      vi.setSystemTime(GLOBAL_LANE_START_DEADLINE_MS + 1);
      await operation.watchdog.tick();
      expect(cancel).not.toHaveBeenCalled();
      expect(operation.watchdog.snapshot().recovery).toBeUndefined();
    } finally {
      releaseSlot();
      await blocker;
      await run;
    }
  });

  it("leaves a healthy pre-admission start alone under the slot deadline", async () => {
    let admit!: () => void;
    const admission = new Promise<void>((resolve) => {
      admit = resolve;
    });
    let entered!: () => void;
    const placementEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const uninstallPlacement = installSessionPlacementAdmissionProvider({
      assertCompactionSuccessorAllowed: () => {
        throw new Error("unexpected compaction successor");
      },
      executeLocalTurn: async (_claim, runLocal) => await runLocal(),
      executeTurn: async (_claim, _params, runLocal) => {
        entered();
        await admission;
        return await runLocal();
      },
    });
    const { controller, getParams } = createLaneControllerFixture(makeParams("slow"), {
      globalLane: GLOBAL_LANE,
    });
    const run = controller.enqueueSession(() =>
      controller.enqueueGlobal(async () => ({ meta: { durationMs: 1 } })),
    );
    try {
      await placementEntered;
      const operation = getParams().replyOperation!;
      const cancel = vi.fn(() => operation.complete());
      operation.attachBackend({ kind: "embedded", runId: "run-slow", cancel });
      const deadlineAtMs = operation.watchdog.snapshot().executionDeadlineAtMs!;
      expect(deadlineAtMs).toBeGreaterThan(0);
      expect(operation.watchdog.snapshot().waits).toContainEqual({
        kind: "global_capacity_held",
        deadlineAtMs,
      });
      vi.setSystemTime(deadlineAtMs - 1);
      await operation.watchdog.tick();
      expect(cancel).not.toHaveBeenCalled();
      expect(operation.watchdog.snapshot().recovery).toBeUndefined();
      admit();
      await expect(run).resolves.toEqual({ meta: { durationMs: 1 } });
    } finally {
      admit();
      uninstallPlacement();
      controller.laneTaskAbortController.abort(new Error("test cleanup"));
      await Promise.allSettled([run]);
    }
  });
});
