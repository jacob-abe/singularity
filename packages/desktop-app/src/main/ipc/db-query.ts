/**
 * Shared DB query helper - wraps a callback with error handling
 */

export function dbQuery<T>(fn: () => T): T | { error: string } {
  try {
    return fn();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[IPC] DB query error:', msg);
    return { error: msg };
  }
}
