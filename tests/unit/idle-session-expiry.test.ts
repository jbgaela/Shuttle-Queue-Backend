import assert from "node:assert/strict";
import test from "node:test";
import {
  IDLE_QUEUE_SWEEP_INTERVAL_MS,
  IDLE_QUEUE_TIMEOUT_MS,
  idleQueueCutoff,
  isQueueIdle,
} from "../../src/lib/idle-session-expiry.js";

test("idle queue cutoff is exactly two hours and sweep cadence is five minutes", () => {
  const now = new Date("2026-12-07T04:00:00.000Z");
  const cutoff = idleQueueCutoff(now);

  assert.equal(IDLE_QUEUE_TIMEOUT_MS, 2 * 60 * 60_000);
  assert.equal(IDLE_QUEUE_SWEEP_INTERVAL_MS, 5 * 60_000);
  assert.equal(cutoff.toISOString(), "2026-12-07T02:00:00.000Z");
  assert.equal(isQueueIdle(new Date(cutoff.getTime() - 1), now), true);
  assert.equal(isQueueIdle(cutoff, now), true);
  assert.equal(isQueueIdle(new Date(cutoff.getTime() + 1), now), false);
  assert.equal(isQueueIdle(null, now), false);
});
