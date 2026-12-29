/**
 * Canonical session-status derivation — the ONE place activity recency maps to
 * a session status. Derived from real turn timestamps (MAX(turns.timestamp)),
 * never from ingestion wall-clock alone.
 *
 * Rules (product decision, dogfood round 2):
 *   active — last turn ≤ 5 minutes ago
 *   idle   — last turn ≤ 60 minutes ago
 *   ended  — anything older (persisted as 'completed', the existing terminal
 *            status vocabulary in the DB/UI)
 */

/** A session is "active" if its last turn is within this window. */
export const SESSION_ACTIVE_WINDOW_MS = 5 * 60_000;

/** A session is "idle" if its last turn is within this window (but not active). */
export const SESSION_IDLE_WINDOW_MS = 60 * 60_000;

export type DerivedSessionStatus = 'active' | 'idle' | 'ended';

/** Stored status value for each derived status ('ended' persists as 'completed'). */
export const DERIVED_TO_STORED_STATUS: Record<DerivedSessionStatus, 'active' | 'idle' | 'completed'> = {
  active: 'active',
  idle: 'idle',
  ended: 'completed',
};

/**
 * Derive a session's status from its last turn timestamp.
 * Unknown/unparseable timestamps derive to 'ended' — a session we cannot date
 * must never render as live.
 */
export function deriveSessionStatus(
  lastTurnAt: string | null | undefined,
  nowMs: number = Date.now(),
): DerivedSessionStatus {
  if (!lastTurnAt) return 'ended';
  const ts = new Date(lastTurnAt).getTime();
  if (!Number.isFinite(ts)) return 'ended';
  const age = nowMs - ts;
  if (age <= SESSION_ACTIVE_WINDOW_MS) return 'active';
  if (age <= SESSION_IDLE_WINDOW_MS) return 'idle';
  return 'ended';
}

/** Convenience: derived status persisted in the sessions.status column. */
export function deriveStoredSessionStatus(
  lastTurnAt: string | null | undefined,
  nowMs: number = Date.now(),
): 'active' | 'idle' | 'completed' {
  return DERIVED_TO_STORED_STATUS[deriveSessionStatus(lastTurnAt, nowMs)];
}
