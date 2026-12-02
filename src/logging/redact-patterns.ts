import { MISSION_CONTROL_REDACT_PATTERNS } from "./mission-control-transcript-redact-patterns.js";
import type { RedactPattern } from "./redact-pattern-runtime.js";
import { BASE_REDACT_PATTERNS } from "./redact-patterns-base.js";

export * from "./redact-patterns-base.js";

// T5774: the shared default appends MC log rules after every original rule.
// Browser callers import the base module to keep MC code outside their bundle.
export const DEFAULT_REDACT_PATTERNS: readonly RedactPattern[] = [
  ...BASE_REDACT_PATTERNS,
  ...MISSION_CONTROL_REDACT_PATTERNS,
];
