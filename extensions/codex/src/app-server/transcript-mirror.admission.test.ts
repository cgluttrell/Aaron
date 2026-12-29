import path from "node:path";
import { embeddedAgentLog } from "openclaw/plugin-sdk/agent-harness-runtime";
import { SessionManager } from "openclaw/plugin-sdk/agent-sessions";
import {
  createAdmittedHostCapabilityTestFixture,
  loadUserTurnTranscriptRecorderFactoryForTest,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { readSessionTranscriptEvents } from "openclaw/plugin-sdk/session-transcript-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CodexAppServerEventProjector } from "./event-projector.js";
import {
  buildEmptyToolTelemetry,
  createParams,
  registerCodexEventProjectorTestLifecycle,
} from "./event-projector.test-harness.js";
import {
  captureCodexSettledTurnFinalizationContext,
  CodexSettledTurnContext,
} from "./settled-turn-context.js";
import {
  codexTranscriptMirrorRuntime,
  createCodexAppServerUserMessagePersistenceNotifier,
  mirrorPromptAtTurnStartBestEffort,
} from "./transcript-mirror.js";

registerCodexEventProjectorTestLifecycle();

beforeEach(() => setRuntimeConfigSnapshot({}));
afterEach(() => clearRuntimeConfigSnapshot());

it.each([
  "Review Authorization: Bearer $SYNTHETIC_TEST_TOKEN",
  "Review Authorization: Bearer sk-abcdef1234567890abcdef1234567890",
])(
  "attests an admitted prompt after transcript storage redacts its content: %s",
  async (prompt) => {
    const createRecorder = await loadUserTurnTranscriptRecorderFactoryForTest();
    const base = await createParams();
    const target = {
      agentId: "main",
      sessionId: base.sessionId,
      sessionKey: "agent:main:redacted-prompt",
      storePath: path.join(base.workspaceDir, "openclaw-agent.sqlite"),
    };
    await upsertSessionEntry({ ...target, entry: { sessionId: target.sessionId, updatedAt: 1 } });
    const recorder = createRecorder({
      input: { text: prompt, provenance: { kind: "internal_system", sourceTool: "test" } },
      target: { ...target, sessionEntry: undefined },
      beforeMessageWrite: ({ message }) => message,
    });
    await recorder.persistApproved();
    const storedContent = recorder.getPersistedMessage?.()?.content;
    expect(storedContent).not.toBe(prompt);
    const attempt = {
      ...base,
      ...target,
      prompt,
      sessionTarget: target,
      userTurnTranscriptRecorder: recorder,
    };
    const host = await createAdmittedHostCapabilityTestFixture(attempt);
    const params = { ...attempt, hostCapabilities: host.hostCapabilities };
    const warn = vi.spyOn(embeddedAgentLog, "warn").mockImplementation(() => undefined);
    try {
      await mirrorPromptAtTurnStartBestEffort({
        params,
        agentId: target.agentId,
        sessionKey: target.sessionKey,
        cwd: base.workspaceDir,
        threadId: "thread-1",
        turnId: "turn-1",
        upstreamUserText: prompt,
        notifyUserMessagePersisted: createCodexAppServerUserMessagePersistenceNotifier(params),
      });
      const prompts = (await readSessionTranscriptEvents(target)).filter(
        (event) => asOptionalRecord(asOptionalRecord(event)?.message)?.role === "user",
      );
      expect(warn).not.toHaveBeenCalledWith(
        "failed to mirror codex app-server prompt at turn start",
        expect.anything(),
      );
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toMatchObject({
        message: {
          content: storedContent,
          __openclaw: {
            mirrorIdentity: "turn-1:prompt",
            mirrorOrigin: "codex-app-server",
            mirrorSourceFingerprint: expect.any(String),
            upstreamUserText: "",
          },
        },
      });
      expect(JSON.stringify(prompts[0])).not.toContain(prompt.split(" ").at(-1));

      // The end of the turn still recognizes the stored prompt as its own.
      const projector = new CodexAppServerEventProjector(params, "thread-1", "turn-1", {
        upstreamUserText: prompt,
      });
      const tool = { callId: "result", tool: "heartbeat_respond" };
      projector.recordDynamicToolCall({ ...tool, arguments: {} });
      projector.recordDynamicToolResult({
        ...tool,
        success: true,
        terminalType: "completed",
        contentItems: [{ type: "inputText", text: "Review completed." }],
      });
      const result = projector.buildResult(buildEmptyToolTelemetry());
      const { mirroredMessages } = await codexTranscriptMirrorRuntime.mirrorBestEffort({
        params,
        agentId: target.agentId,
        sessionKey: target.sessionKey,
        cwd: base.workspaceDir,
        threadId: "thread-1",
        turnId: "turn-1",
        notifyUserMessagePersisted: createCodexAppServerUserMessagePersistenceNotifier(params),
        result,
      });
      expect(
        await captureCodexSettledTurnFinalizationContext({
          ...target,
          sessionTarget: target,
          sessionFile: base.sessionFile,
          model: "gpt-5.6-luna",
          turnId: "turn-1",
          settledMessages: result.messagesSnapshot,
          mirroredMessages,
        }),
      ).toBeInstanceOf(CodexSettledTurnContext);
    } finally {
      warn.mockRestore();
      host.closeHost();
      host.closeAdmission();
    }
  },
);

it.each([
  ["monitor without source key", undefined, false, "available"],
  ["hidden subagent announcement", "announce:child:user", true, "available"],
  ["replayed settle wake", "announce:requester-settle:replay:user", true, "replayed"],
  ["removed admitted prompt", "removed:user", false, "removed"],
  ["closed consultation", "closed-consult:user", true, "closed"],
] as const)(
  "preserves host prompt ownership for an admitted %s",
  async (_label, idempotencyKey, hidden, recovery) => {
    const admittedContent = "Check the admitted monitor.";
    const upstreamUserText =
      recovery === "replayed" ? "Restarted: check the monitor." : "Check the monitor.";
    const turnId = recovery === "replayed" ? "turn-2" : "turn-1";
    const promptMetadata = {
      content: admittedContent,
      ...(idempotencyKey ? { idempotencyKey } : {}),
      __openclaw: {
        mirrorIdentity: `${turnId}:prompt`,
        mirrorOrigin: "codex-app-server",
        upstreamUserText,
      },
    };
    const createUserTurnTranscriptRecorder = await loadUserTurnTranscriptRecorderFactoryForTest();
    const base = await createParams();
    const target = {
      agentId: "main",
      sessionId: base.sessionId,
      sessionKey: "agent:main:monitor",
      storePath: path.join(base.workspaceDir, "openclaw-agent.sqlite"),
    };
    await upsertSessionEntry({ ...target, entry: { sessionId: target.sessionId, updatedAt: 1 } });
    const recorder = createUserTurnTranscriptRecorder({
      input: {
        text: upstreamUserText,
        provenance: hidden
          ? {
              kind: "inter_session",
              sourceChannel: "internal",
              sourceTool: recovery === "replayed" ? "subagent_settle" : "agent_harness_task",
              ...(recovery === "replayed" ? { sourceSessionKey: "agent:main:child" } : {}),
            }
          : { kind: "internal_system", sourceTool: "heartbeat" },
        ...(hidden ? { display: false } : {}),
        ...(recovery === "closed" ? { excludeFromContext: true } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}),
      },
      target: { ...target, sessionEntry: undefined },
      beforeMessageWrite: ({ message }) => ({ ...message, content: admittedContent }),
    });
    await recorder.persistApproved();
    const admitted = structuredClone(recorder.getPersistedMessage?.());
    const runtimeAcknowledgement = vi.spyOn(recorder, "markRuntimePersisted");
    const onUserMessagePersisted = vi.fn();
    const params = {
      ...base,
      ...target,
      sessionTarget: target,
      userTurnTranscriptRecorder: recorder,
      onUserMessagePersisted,
    };
    const host = await createAdmittedHostCapabilityTestFixture(params);
    params.hostCapabilities =
      recovery === "removed"
        ? { ...host.hostCapabilities, annotateCurrentUserTurn: undefined }
        : host.hostCapabilities;
    try {
      if (recovery === "removed") {
        const manager = SessionManager.open(target, base.workspaceDir);
        expect(manager.removeTrailingEntries((entry) => entry.type === "message")).toBe(1);
      }
      const mirror = {
        params,
        agentId: target.agentId,
        sessionKey: target.sessionKey,
        cwd: base.workspaceDir,
        threadId: "thread-1",
        turnId,
        notifyUserMessagePersisted: createCodexAppServerUserMessagePersistenceNotifier(params),
      };
      if (recovery === "replayed") {
        await mirrorPromptAtTurnStartBestEffort({
          ...mirror,
          turnId: "turn-1",
          upstreamUserText: "Check the monitor.",
        });
        expect(recorder.getPersistedMessage?.()).toMatchObject({
          __openclaw: { mirrorIdentity: "turn-1:prompt", upstreamUserText: "Check the monitor." },
        });
        mirror.notifyUserMessagePersisted =
          createCodexAppServerUserMessagePersistenceNotifier(params);
        onUserMessagePersisted.mockClear();
      }
      const beforeMirror =
        recovery === "closed" ? await readSessionTranscriptEvents(target) : undefined;
      const promptMirror = mirrorPromptAtTurnStartBestEffort({ ...mirror, upstreamUserText });
      if (recovery === "closed") {
        host.closeHost();
      }
      await promptMirror;
      if (recovery === "closed") {
        expect(onUserMessagePersisted).not.toHaveBeenCalled();
        expect(runtimeAcknowledgement).not.toHaveBeenCalled();
        expect(await readSessionTranscriptEvents(target)).toEqual(beforeMirror);
        return;
      }
      const projector = new CodexAppServerEventProjector(params, "thread-1", turnId, {
        upstreamUserText,
      });
      const tool = { callId: "result", tool: "heartbeat_respond" };
      projector.recordDynamicToolCall({ ...tool, arguments: {} });
      projector.recordDynamicToolResult({
        ...tool,
        success: true,
        terminalType: "completed",
        contentItems: [{ type: "inputText", text: "Monitor completed." }],
      });
      const result = projector.buildResult(buildEmptyToolTelemetry());
      const mirrored = await codexTranscriptMirrorRuntime.mirrorBestEffort({ ...mirror, result });
      await codexTranscriptMirrorRuntime.mirrorBestEffort({ ...mirror, result });
      const captured = await captureCodexSettledTurnFinalizationContext({
        ...target,
        sessionTarget: target,
        sessionFile: base.sessionFile,
        model: "gpt-5.6-luna",
        turnId,
        settledMessages: result.messagesSnapshot,
        mirroredMessages: mirrored.mirroredMessages,
      });
      if (recovery === "available" || recovery === "replayed") {
        expect(captured).toBeInstanceOf(CodexSettledTurnContext);
        expect(onUserMessagePersisted).toHaveBeenCalledExactlyOnceWith(
          recorder.getPersistedMessage?.(),
        );
      } else {
        expect(captured).toBeUndefined();
        expect(recorder.getPersistedMessage?.()).toEqual(admitted);
      }
      const events = await readSessionTranscriptEvents(target);
      const prompts = events.filter(
        (event) => asOptionalRecord(asOptionalRecord(event)?.message)?.role === "user",
      );
      expect(prompts).toHaveLength(recovery === "removed" ? 0 : 1);
      if (recovery === "available" || recovery === "replayed") {
        expect(prompts[0]).toMatchObject({
          message: {
            ...promptMetadata,
            ...(hidden ? { display: false } : {}),
          },
        });
        expect(recorder.getPersistedMessage?.()).toMatchObject(promptMetadata);
      }
      if (idempotencyKey) {
        expect(recorder.getPersistedMessage?.()?.idempotencyKey).toBe(idempotencyKey);
      }
      if (recovery === "replayed") {
        expect(prompts[0]).toMatchObject({
          message: {
            provenance: {
              kind: "inter_session",
              sourceChannel: "internal",
              sourceTool: "subagent_settle",
              sourceSessionKey: "agent:main:child",
            },
          },
        });
      }
    } finally {
      host.closeHost();
      host.closeAdmission();
    }
  },
);
