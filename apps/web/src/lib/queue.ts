import { openDB, type IDBPDatabase } from "idb";
import type { Observation, SessionInfo } from "@coredrive/protocol";

export interface QueueItem {
  id: string;
  /** Account that recorded the observation. Nobody else may upload it. */
  username: string;
  sessionId: string;
  session?: SessionInfo;
  obs: Observation;
  quarantine?: string;
  attempts: number;
  nextAttemptAt: number;
}

const DB_NAME = "coredrive";
const STORE = "observations";
const DB_VERSION = 4;
const CLOSE = "closing";
export type Drive = SessionInfo & { id: string };
type CloseJob = { username: string; session: Drive & { endedAt: string } };

export async function closeDrive(job: CloseJob) {
  await (await db()).put(CLOSE, job);
}
export async function closing(username: string): Promise<CloseJob[]> {
  return (await (await db()).getAll(CLOSE)).filter(job => job.username === username);
}
export async function closed(id: string) {
  await (await db()).delete(CLOSE, id);
}

let dbPromise: Promise<IDBPDatabase> | null = null;

function db(): Promise<IDBPDatabase> {
  dbPromise ??= openDB(DB_NAME, DB_VERSION, {
    upgrade: async (database, oldVersion, _newVersion, transaction) => {
      if (oldVersion < 4) database.createObjectStore(CLOSE, { keyPath: "session.id" });
      if (oldVersion < 1) database.createObjectStore(STORE, { keyPath: "id" });
      if (oldVersion < 2) {
        // Rows written before the queue carried an owner cannot be attributed to
        // an account, so they can never be uploaded safely. Drop them.
        await transaction.objectStore(STORE).clear();
      }
      if (oldVersion < 3) {
        // Strip packet payload bytes captured before the metadata-only policy.
        const store = transaction.objectStore(STORE);
        const rows = (await store.getAll()) as QueueItem[];
        for (const row of rows) {
          if (row.obs && "rawFrame" in row.obs) {
            delete (row.obs as Observation & { rawFrame?: string }).rawFrame;
            await store.put(row);
          }
        }
      }
    },
  });
  return dbPromise;
}

export async function enqueue(item: QueueItem): Promise<void> {
  await (await db()).put(STORE, item);
}

export async function pending(username: string, limit = 100): Promise<QueueItem[]> {
  const all = (await (await db()).getAll(STORE)) as QueueItem[];
  const now = Date.now();
  return all
    .filter((item) => item.username === username && !item.quarantine && item.nextAttemptAt <= now)
    .sort((a, b) => a.obs.time - b.obs.time || a.attempts - b.attempts)
    .slice(0, limit);
}

export async function settle(ids: string[], errors: Array<{ index: number; message: string }>): Promise<void> {
  const database = await db();
  const tx = database.transaction(STORE, "readwrite");
  const reasons = new Map(errors.map(e => [e.index, e.message]));
  for (const [index, id] of ids.entries()) {
    const reason = reasons.get(index);
    if (!reason) await tx.store.delete(id);
    else {
      const row = await tx.store.get(id);
      if (row) await tx.store.put({ ...row, quarantine: reason });
    }
  }
  await tx.done;
}

export async function retryLater(ids: string[], baseDelayMs: number): Promise<void> {
  const database = await db();
  const tx = database.transaction(STORE, "readwrite");
  for (const id of ids) {
    const item = (await tx.store.get(id)) as QueueItem | undefined;
    if (!item) continue;
    const exponential = Math.min(baseDelayMs * 2 ** Math.min(item.attempts, 5), 5 * 60_000);
    const jitter = exponential * (0.8 + Math.random() * 0.4);
    await tx.store.put({
      ...item,
      attempts: item.attempts + 1,
      nextAttemptAt: Date.now() + Math.round(jitter),
    });
  }
  await tx.done;
}

export async function count(username: string): Promise<number> {
  const all = (await (await db()).getAll(STORE)) as QueueItem[];
  return all.filter((item) => item.username === username && !item.quarantine).length;
}