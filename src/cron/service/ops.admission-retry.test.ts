import { deserialize } from "node:v8";
import { MessagePort } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import {
  createCronRegressionState,
  noopLogger,
} from "../../../test/helpers/cron/service-regression-fixtures.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import { SqliteWorkerAdmissionTimeoutError } from "../../infra/sqlite-worker-contract.js";
import * as workerAdmission from "../../infra/sqlite-worker-operation-admission.js";
import * as workerCpu from "../../infra/worker-cpu.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { loadCronStore, saveCronStore } from "../store.js";
import type { CronRuntimeMutationType } from "../store/runtime-worker.types.js";
import { add } from "./ops-mutations.js";
import * as cronStoreModule from "./store.js";

function delayCronAdmission(
  type: CronRuntimeMutationType,
  stage: "transaction" | "commit",
  count = 1,
) {
  const held = createDeferred();
  const delayed: Array<() => void> = [];
  const nonces = new Set<string>();
  const restores: Array<() => void> = [];
  const create = workerCpu.createCpuTrackedWorker;
  const created = vi.spyOn(workerCpu, "createCpuTrackedWorker").mockImplementation((...args) => {
    const worker = create(...args);
    const post = worker.postMessage.bind(worker);
    const posted = vi.spyOn(worker, "postMessage").mockImplementation((message, transferList) => {
      const request: unknown = message;
      if (isRecord(request) && request.type === "execute" && request.input instanceof Uint8Array) {
        const command: unknown = deserialize(request.input);
        if (
          isRecord(command) &&
          command.type === type &&
          isRecord(command.input) &&
          typeof command.input.nonce === "string"
        ) {
          nonces.add(command.input.nonce);
        }
      }
      return post(message, transferList);
    });
    restores.push(() => posted.mockRestore());
    return worker;
  });
  const createAdmission = workerAdmission.createSqliteWorkerOperationAdmission;
  const admissions = vi
    .spyOn(workerAdmission, "createSqliteWorkerOperationAdmission")
    .mockImplementation((admit, attachment) => {
      const listening = vi.spyOn(MessagePort.prototype, "on").mockImplementation(function (
        this: MessagePort,
        event,
        listener,
      ) {
        if (event !== "message") {
          return this.addListener(event, listener);
        }
        return this.addListener("message", function (this: MessagePort, message: unknown) {
          if (
            delayed.length < count &&
            isRecord(message) &&
            message.stage === stage &&
            isRecord(message.facts) &&
            typeof message.facts.nonce === "string" &&
            nonces.has(message.facts.nonce)
          ) {
            // Delay the receiver, preserving the worker's real shared decision and rollback.
            delayed.push(() => listener.call(this, message));
            held.resolve();
            return;
          }
          listener.call(this, message);
        });
      });
      try {
        return createAdmission(admit, attachment);
      } finally {
        listening.mockRestore();
      }
    });
  return {
    held: held.promise,
    get attempts() {
      return nonces.size;
    },
    get count() {
      return delayed.length;
    },
    release() {
      for (const deliver of delayed.splice(0)) {
        deliver();
      }
    },
    restore() {
      admissions.mockRestore();
      created.mockRestore();
      for (const restore of restores.toReversed()) {
        restore();
      }
    },
  };
}

it("cron.add does not retry an ordinary real-worker write failure", async () => {
  await withOpenClawTestState({ label: "cron-add-other-error" }, async (fixture) => {
    const storePath = fixture.statePath("cron", "jobs.json");
    const fault = delayCronAdmission("cron.mutateJobs", "transaction", 0);
    await saveCronStore(storePath, { version: 1, jobs: [] });
    const warn = vi.fn();
    const state = createCronRegressionState({
      storePath,
      cronEnabled: false,
      defaultAgentId: "main",
      nowMs: Date.now,
      log: { ...noopLogger, warn },
      runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
    });
    const database = openOpenClawStateDatabase().db;
    database.exec(
      "CREATE TRIGGER cron_add_other_error BEFORE INSERT ON cron_jobs BEGIN SELECT RAISE(ABORT, 'ordinary write failure'); END",
    );
    try {
      await expect(add(state, input)).rejects.toThrow("ordinary write failure");
      expect(fault.attempts).toBe(1);
      expect((await loadCronStore(storePath)).jobs).toHaveLength(0);
      expect(
        warn.mock.calls.filter(
          ([, message]) =>
            typeof message === "string" && message.includes("cron.add admission delayed"),
        ),
      ).toHaveLength(0);
    } finally {
      database.exec("DROP TRIGGER cron_add_other_error");
      fault.release();
      fault.restore();
    }
  });
});

for (const settlement of ["committed", "unknown"] as const) {
  it(`cron.add does not retry a lost reply after a real commit reported ${settlement}`, async () => {
    await withOpenClawTestState({ label: `cron-add-lost-reply-${settlement}` }, async (fixture) => {
      const storePath = fixture.statePath("cron", "jobs.json");
      const fault = delayCronAdmission("cron.mutateJobs", "transaction", 0);
      await saveCronStore(storePath, { version: 1, jobs: [] });
      const warn = vi.fn();
      const state = createCronRegressionState({
        storePath,
        cronEnabled: false,
        defaultAgentId: "main",
        nowMs: Date.now,
        log: { ...noopLogger, warn },
        runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
      });
      const original = cronStoreModule.persistCronJobMutation;
      const lostReply = vi
        .spyOn(cronStoreModule, "persistCronJobMutation")
        .mockImplementation(async (params) => {
          await original({
            ...params,
            onSettled: (outcome) =>
              params.onSettled?.(settlement === "unknown" ? "unknown" : outcome),
          });
          throw new SqliteWorkerAdmissionTimeoutError();
        });
      try {
        const error = await add(state, input).catch((failure: unknown) => failure);
        expect(error).toBeInstanceOf(SqliteWorkerAdmissionTimeoutError);
        expect(fault.attempts).toBe(1);
        expect(lostReply).toHaveBeenCalledTimes(1);
        expect(
          (await loadCronStore(storePath)).jobs.filter((job) => job.id === input.id),
        ).toHaveLength(1);
        expect(
          warn.mock.calls.filter(
            ([, message]) =>
              typeof message === "string" && message.includes("cron.add admission delayed"),
          ),
        ).toHaveLength(0);
      } finally {
        lostReply.mockRestore();
        fault.release();
        fault.restore();
      }
    });
  });
}

const input = {
  id: "admission-retry-job",
  name: "admission retry job",
  agentId: "main",
  enabled: true,
  schedule: { kind: "every", everyMs: 60_000 },
  sessionTarget: "isolated",
  wakeMode: "next-heartbeat",
  payload: { kind: "agentTurn", message: "real worker mutation" },
} as const;

for (const stage of ["transaction", "commit"] as const) {
  it(`cron.add retries one confirmed ${stage} admission timeout and stores one job`, async () => {
    await withOpenClawTestState({ label: `cron-add-retry-${stage}` }, async (fixture) => {
      const storePath = fixture.statePath("cron", "jobs.json");
      const fault = delayCronAdmission("cron.mutateJobs", stage, 1);
      await saveCronStore(storePath, { version: 1, jobs: [] });
      const warn = vi.fn();
      const state = createCronRegressionState({
        storePath,
        cronEnabled: false,
        defaultAgentId: "main",
        nowMs: Date.now,
        log: { ...noopLogger, warn },
        runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
      });
      try {
        const job = await add(state, input);
        const jobs = (await loadCronStore(storePath)).jobs;
        expect(jobs.filter((item) => item.id === job.id)).toHaveLength(1);
        expect(jobs.filter((item) => item.name === input.name)).toHaveLength(1);
        expect(fault.count).toBe(1);
        const retryWarnings = warn.mock.calls.filter(
          ([, message]) =>
            typeof message === "string" && message.includes("cron.add admission delayed"),
        );
        expect(retryWarnings).toHaveLength(1);
        expect(retryWarnings[0]).toEqual([
          expect.objectContaining({ operation: "cron.add", waitedMs: expect.any(Number) }),
          expect.stringContaining("cron.add admission delayed"),
        ]);
      } finally {
        fault.release();
        fault.restore();
      }
    });
  });

  it(`cron.add rejects after two ${stage} admission timeouts without creating a job`, async () => {
    await withOpenClawTestState({ label: `cron-add-double-timeout-${stage}` }, async (fixture) => {
      const storePath = fixture.statePath("cron", "jobs.json");
      const fault = delayCronAdmission("cron.mutateJobs", stage, 2);
      await saveCronStore(storePath, { version: 1, jobs: [] });
      const state = createCronRegressionState({
        storePath,
        cronEnabled: false,
        defaultAgentId: "main",
        nowMs: Date.now,
        log: { ...noopLogger, warn: vi.fn() },
        runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
      });
      try {
        const error = await add(state, input).catch((failure: unknown) => failure);
        expect(error).toBeInstanceOf(SqliteWorkerAdmissionTimeoutError);
        expect(error).toMatchObject({ code: "admission-timeout" });
        expect(fault.count).toBe(2);
        expect(fault.attempts).toBe(2);
        expect(
          (await loadCronStore(storePath)).jobs.filter((item) => item.id === input.id),
        ).toHaveLength(0);
      } finally {
        fault.release();
        fault.restore();
      }
    });
  });
}
