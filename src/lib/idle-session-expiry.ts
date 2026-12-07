export const IDLE_QUEUE_TIMEOUT_MS = 2 * 60 * 60_000;
export const IDLE_QUEUE_SWEEP_INTERVAL_MS = 5 * 60_000;

export function idleQueueCutoff(now: Date) {
  return new Date(now.getTime() - IDLE_QUEUE_TIMEOUT_MS);
}

export function isQueueIdle(lastQueueActivityAt: Date | null | undefined, now: Date) {
  return Boolean(
    lastQueueActivityAt && lastQueueActivityAt.getTime() <= idleQueueCutoff(now).getTime(),
  );
}
