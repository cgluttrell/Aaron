import { sanitizeTranscriptMessage } from "../agents/transcript-sanitize.js";
import { sha256HexPrefixCore } from "../infra/crypto-digest.js";
import type {
  PersistedUserTurnMessage,
  UserTurnTranscriptAnnotation,
} from "./user-turn-transcript.types.js";

function fingerprintUserTurn(message: PersistedUserTurnMessage, upstreamUserText: string): string {
  return sha256HexPrefixCore(
    JSON.stringify({
      role: "user",
      content: message.content,
      upstreamUserText: upstreamUserText || undefined,
    }),
    32,
  );
}

/** Native annotation extends the admitted message without replacing any source facts. */
export function prepareUserTurnTranscriptAnnotation(
  message: PersistedUserTurnMessage,
  annotation: UserTurnTranscriptAnnotation,
  runId: string,
): PersistedUserTurnMessage {
  const fields = {
    mirrorIdentity: annotation.mirrorIdentity,
    upstreamUserText: annotation.upstreamUserText,
    mirrorOrigin: annotation.mirrorOrigin,
    mirrorSourceFingerprint: annotation.mirrorSourceFingerprint,
    runId,
  };
  if (
    Object.values(fields).some((value) => typeof value !== "string") ||
    !fields.mirrorIdentity ||
    !fields.mirrorOrigin ||
    !fields.mirrorSourceFingerprint
  ) {
    throw new Error("native prompt annotation requires complete provenance");
  }
  if (fingerprintUserTurn(message, fields.upstreamUserText) !== fields.mirrorSourceFingerprint) {
    throw new Error("native prompt annotation does not match admitted content");
  }
  const metadata = message["__openclaw"] ?? {};
  const previous = readUserTurnTranscriptAnnotation(message, runId);
  // A replay starts a new native turn while retaining the exact admitted input.
  const replacesOwnAttempt = Boolean(
    previous?.mirrorIdentity &&
    previous.mirrorOrigin === fields.mirrorOrigin &&
    fingerprintUserTurn(message, previous.upstreamUserText) === previous.mirrorSourceFingerprint,
  );
  if (
    metadata.runTerminal !== undefined ||
    (!replacesOwnAttempt &&
      Object.entries(fields).some(
        ([key, value]) => metadata[key] !== undefined && metadata[key] !== value,
      ))
  ) {
    throw new Error("native prompt annotation conflicts with recorded provenance");
  }
  return { ...message, __openclaw: { ...metadata, ...fields } };
}

/** Keeps the saved annotation within the transcript's own storage rules for text. */
export function prepareStoredUserTurnTranscriptAnnotation(
  message: PersistedUserTurnMessage,
  annotation: UserTurnTranscriptAnnotation,
  runId: string,
): PersistedUserTurnMessage {
  // Check the harness evidence first, exactly as it was submitted.
  const annotated = prepareUserTurnTranscriptAnnotation(message, annotation, runId);
  const probe = { role: "user" as const, content: annotation.upstreamUserText, timestamp: 0 };
  if (sanitizeTranscriptMessage(probe) === probe) {
    return annotated;
  }
  // An empty text makes every reader use the stored content; the stamp stays valid for it.
  return prepareUserTurnTranscriptAnnotation(
    message,
    {
      ...annotation,
      upstreamUserText: "",
      mirrorSourceFingerprint: fingerprintUserTurn(message, ""),
    },
    runId,
  );
}

/** A saved annotation belongs only to its exact admitted run; its bytes still need validation. */
export function readUserTurnTranscriptAnnotation(
  message: PersistedUserTurnMessage,
  runId: string,
): UserTurnTranscriptAnnotation | undefined {
  const metadata = message["__openclaw"];
  if (!metadata || metadata.runId !== runId) {
    return undefined;
  }
  const { mirrorIdentity, upstreamUserText, mirrorOrigin, mirrorSourceFingerprint } = metadata;
  if (
    typeof mirrorIdentity !== "string" ||
    typeof upstreamUserText !== "string" ||
    typeof mirrorOrigin !== "string" ||
    typeof mirrorSourceFingerprint !== "string"
  ) {
    return undefined;
  }
  return { mirrorIdentity, upstreamUserText, mirrorOrigin, mirrorSourceFingerprint };
}
