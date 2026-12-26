import type { LastTurn } from "../../src/shared/conversation";

/** A Turn that went well, but for `fields`. */
export const endedTurn = (fields: Partial<LastTurn>): LastTurn => ({
  endedAt: "2026-11-07T10:00:00.000Z",
  status: "completed",
  error: null,
  checkErrors: 0,
  buildErrors: 0,
  testFailures: 0,
  retries: 0,
  outOfSteps: false,
  ...fields,
});
