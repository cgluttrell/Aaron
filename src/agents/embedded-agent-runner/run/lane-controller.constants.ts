import { AGENT_RUN_CONTEXT_TTL_MS } from "../../../infra/agent-run-registry.js";

// A granted slot may still be blocked on writer claim or placement admission.
// This is separate from the unbounded wait for capacity that has not been granted.
const GLOBAL_LANE_START_DEADLINE_MARGIN_MS = 60_000;
export const GLOBAL_LANE_START_DEADLINE_MS =
  AGENT_RUN_CONTEXT_TTL_MS + GLOBAL_LANE_START_DEADLINE_MARGIN_MS;
