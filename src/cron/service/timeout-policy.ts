/** Resolves cron job wall-clock timeout policy. */
import { finiteSecondsToTimerSafeMilliseconds } from "@openclaw/normalization-core/number-coercion";
import type { CronJob } from "../types.js";

/**
 * Maximum wall-clock time for a single job execution. Acts as a safety net
 * on top of per-provider/per-agent timeouts to prevent one stuck job from
 * wedging the entire cron lane.
 */
const DEFAULT_JOB_TIMEOUT_MS = 10 * 60_000; // 10 minutes

/**
 * Agent turns can legitimately run much longer than generic cron jobs.
 * Use a larger safety ceiling when no explicit timeout is set.
 */
const AGENT_TURN_SAFETY_TIMEOUT_MS = 60 * 60_000; // 60 minutes

/** The queued/retrying heartbeat wake must not own a cron slot indefinitely. */
// Keep the existing 15-minute heartbeat attempt deadline available even for
// frequent schedules; the independent queue/retry ceiling remains finite.
const MIN_HEARTBEAT_WAIT_TIMEOUT_MS = 30 * 60_000;
const NON_INTERVAL_HEARTBEAT_WAIT_TIMEOUT_MS = 30 * 60_000;
const MAX_TIMER_TIMEOUT_MS = 2_147_483_647;

/** Total cron-to-heartbeat wait, independent of per-attempt watchdog resets. */
export function resolveCronHeartbeatWaitTimeoutMs(job: CronJob): number {
  const timeoutMs =
    job.schedule.kind === "every"
      ? Math.max(MIN_HEARTBEAT_WAIT_TIMEOUT_MS, job.schedule.everyMs * 2)
      : NON_INTERVAL_HEARTBEAT_WAIT_TIMEOUT_MS;
  return Math.min(timeoutMs, MAX_TIMER_TIMEOUT_MS);
}

/** Resolves the wall-clock timeout for a cron job, including explicit detached-run overrides. */
export function resolveCronJobTimeoutMs(job: CronJob): number | undefined {
  const configuredTimeoutMs =
    (job.payload.kind === "agentTurn" ||
      job.payload.kind === "command" ||
      job.payload.kind === "script") &&
    typeof job.payload.timeoutSeconds === "number"
      ? (finiteSecondsToTimerSafeMilliseconds(job.payload.timeoutSeconds) ?? 0)
      : undefined;
  if (configuredTimeoutMs === undefined) {
    return job.payload.kind === "agentTurn" ? AGENT_TURN_SAFETY_TIMEOUT_MS : DEFAULT_JOB_TIMEOUT_MS;
  }
  return configuredTimeoutMs <= 0 ? undefined : configuredTimeoutMs;
}
