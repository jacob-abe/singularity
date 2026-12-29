/**
 * Tiny in-process notifier: the Rules-page IPC handlers signal here when a
 * correction rule's status changes (proposed→active→muted), and the inference
 * manager subscribes so it can re-push the active rule set to the worker. This
 * decouples the DB IPC layer from the manager without a global singleton.
 */

type Listener = () => void;

const listeners = new Set<Listener>();

/** Subscribe to correction-rule status changes. Returns an unsubscribe fn. */
export function onCorrectionRulesChanged(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Notify subscribers that a correction rule's status changed. */
export function notifyCorrectionRulesChanged(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      /* a slow/erroring subscriber must not break the IPC call */
    }
  }
}
