/**
 * Read-only DB handle for the main process.
 * The monitor thread has its own write handle; this serves renderer queries.
 */

import { SingularityDB } from '@singularity/db';

let dbInstance: SingularityDB | null = null;

export function getDbHandle(): SingularityDB {
  if (!dbInstance) {
    dbInstance = new SingularityDB();
  }
  return dbInstance;
}

export function closeDbHandle(): void {
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
  }
}
