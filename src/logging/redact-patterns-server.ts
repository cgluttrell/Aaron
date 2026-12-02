import { MISSION_CONTROL_REDACT_PATTERNS } from "./mission-control-transcript-redact-patterns.js";
import type { RedactPattern } from "./redact-pattern-runtime.js";
import { DEFAULT_REDACT_PATTERNS as BASE_REDACT_PATTERNS } from "./redact-patterns.js";

// T5774: append MC rules after the entire existing shared table. Browser callers
// keep the unchanged base table; gateway logs use this server default.
export const DEFAULT_SERVER_REDACT_PATTERNS: readonly RedactPattern[] = [
  ...BASE_REDACT_PATTERNS,
  ...MISSION_CONTROL_REDACT_PATTERNS,
];
