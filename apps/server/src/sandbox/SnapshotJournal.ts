// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalConsole:off
/**
 * Ticket T6: the snapshot journal (design/T6-refresh-lifetime.md). Every snapshot id crate
 * creates is journaled THE MOMENT it is created, with its state, so a crash anywhere leaves
 * the id recorded and no snapshot ever becomes an unrecorded orphan. The sweeper only ever
 * deletes ids from this journal — crate-created, crate-recorded — never a list-and-delete
 * over the provider account.
 *
 * Same discipline as the snapshot registry: atomic writes (unique temp file, fsync, rename),
 * serialized per journal path, and a corrupt file is moved aside (<path>.corrupt-<timestamp>)
 * while GC continues empty. Ids are validated on read: provider snapshot ids are UUIDs, and
 * anything else is dropped from the journal, never passed to the delete API.
 */
import { mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname } from "node:path";

export type JournalState = "building" | "ready" | "replaced" | "delete-pending";

export interface JournalRecord {
  readonly id: string;
  readonly state: JournalState;
  readonly createdAt: number;
  /** For delete-pending: delete only at or after this timestamp (grace period). */
  readonly deleteAfter?: number;
  /** Failed delete attempts; the sweeper caps retries and warns when the cap is reached. */
  readonly attempts?: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Provider snapshot ids are UUIDs; the sweeper must never hand anything else to the API. */
export function isSnapshotId(id: string): boolean {
  return UUID.test(id);
}

interface JournalData {
  version: 1;
  records: Record<string, JournalRecord>;
}

function emptyData(): JournalData {
  return { version: 1, records: Object.create(null) as Record<string, JournalRecord> };
}

function parse(raw: string): JournalData {
  const data = JSON.parse(raw) as JournalData;
  if (typeof data !== "object" || data === null || data.version !== 1) {
    throw new Error("unknown journal shape");
  }
  if (typeof data.records !== "object" || data.records === null) {
    throw new Error("records missing");
  }
  const records = Object.create(null) as Record<string, JournalRecord>;
  for (const [key, record] of Object.entries(data.records)) {
    if (
      typeof record !== "object" ||
      record === null ||
      typeof record.id !== "string" ||
      record.id !== key ||
      !isSnapshotId(record.id) ||
      (record.state !== "building" &&
        record.state !== "ready" &&
        record.state !== "replaced" &&
        record.state !== "delete-pending") ||
      typeof record.createdAt !== "number" ||
      (record.deleteAfter !== undefined && typeof record.deleteAfter !== "number") ||
      (record.attempts !== undefined &&
        (typeof record.attempts !== "number" || record.attempts < 0))
    ) {
      // Anything unrecognized is dropped, never passed to the delete API.
      continue;
    }
    records[key] = {
      id: record.id,
      state: record.state,
      createdAt: record.createdAt,
      ...(record.deleteAfter !== undefined ? { deleteAfter: record.deleteAfter } : {}),
      ...(record.attempts !== undefined ? { attempts: record.attempts } : {}),
    };
  }
  return { version: 1, records };
}

/** In-process serialization per journal path. */
const locks = new Map<string, Promise<void>>();
let tempCounter = 0;

export class SnapshotJournal {
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  /** Record an id the moment it is created. Never call with a blank or non-UUID id. */
  async record(
    id: string,
    state: JournalState,
    createdAt: number,
    deleteAfter?: number,
  ): Promise<void> {
    if (!isSnapshotId(id)) {
      throw new Error(`refusing to journal a non-snapshot id: ${JSON.stringify(id)}`);
    }
    return this.withLock(async () => {
      const data = await this.load();
      data.records[id] = { id, state, createdAt, ...(deleteAfter !== undefined ? { deleteAfter } : {}) };
      await this.save(data);
    });
  }

  /** markDeletePending for an id that may predate the journal: record it if needed. */
  async ensureDeletePending(id: string, deleteAfter: number, createdAt: number): Promise<void> {
    if (!isSnapshotId(id)) {
      // Pre-T6 registry entries can hold anything; a non-UUID can never go to the API.
      return;
    }
    return this.withLock(async () => {
      const data = await this.load();
      data.records[id] = { id, state: "delete-pending", createdAt, deleteAfter };
      await this.save(data);
    });
  }

  /** Mark a journaled id ready (after the registry swap made it reachable). */
  markReady(id: string): Promise<void> {
    return this.transition(id, (record) => ({ ...record, state: "ready" as const }));
  }

  /** Mark a journaled id replaced by a newer snapshot; the grace period applies separately. */
  markReplaced(id: string): Promise<void> {
    return this.transition(id, (record) => ({ ...record, state: "replaced" as const }));
  }

  /** Queue a journaled id for deletion at or after `deleteAfter` (the grace period). */
  markDeletePending(id: string, deleteAfter: number): Promise<void> {
    return this.transition(id, (record) => ({
      ...record,
      state: "delete-pending" as const,
      deleteAfter,
    }));
  }

  /** Forget an id: after a successful delete, or when a snapshot never became reachable. */
  remove(id: string): Promise<void> {
    return this.withLock(async () => {
      const data = await this.load();
      if (id in data.records) {
        delete data.records[id];
        await this.save(data);
      }
    });
  }

  /** Every record still in `building`: created but never swapped into the registry. */
  async building(): Promise<JournalRecord[]> {
    const records = await this.all();
    return records.filter((record) => record.state === "building");
  }

  /**
   * A delete failed: count the attempt and make the id due again immediately, so the next
   * sweep retries. Returns the new attempt count.
   */
  recordDeleteFailure(id: string, now: number): Promise<number> {
    return this.withLock(async () => {
      const data = await this.load();
      const record = data.records[id];
      if (!record) {
        throw new Error(`snapshot id ${id} is not journaled; refusing to count a failure`);
      }
      const attempts = (record.attempts ?? 0) + 1;
      data.records[id] = { ...record, state: "delete-pending", deleteAfter: now, attempts };
      await this.save(data);
      return attempts;
    });
  }

  /** Every journaled record, validated on read. */
  all(): Promise<JournalRecord[]> {
    return this.withLock(async () => Object.values((await this.load()).records));
  }

  /** Ids whose grace period has elapsed: the sweeper deletes exactly these, one by one. */
  async due(now: number): Promise<JournalRecord[]> {
    const records = await this.all();
    return records.filter(
      (record) =>
        record.state === "delete-pending" &&
        record.deleteAfter !== undefined &&
        record.deleteAfter <= now,
    );
  }

  private transition(
    id: string,
    update: (record: JournalRecord) => JournalRecord,
  ): Promise<void> {
    return this.withLock(async () => {
      const data = await this.load();
      const record = data.records[id];
      if (!record) {
        throw new Error(`snapshot id ${id} is not journaled; refusing to transition it`);
      }
      data.records[id] = update(record);
      await this.save(data);
    });
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = locks.get(this.path) ?? Promise.resolve();
    const result = prev.then(fn, fn);
    locks.set(
      this.path,
      result.then(
        () => undefined,
        () => undefined,
      ),
    );
    return result;
  }

  private async load(): Promise<JournalData> {
    let raw: string;
    try {
      raw = await readFile(this.path, "utf8");
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") {
        return emptyData();
      }
      throw new Error(`snapshot journal at ${this.path} is unreadable`, { cause });
    }
    try {
      return parse(raw);
    } catch {
      // GC continues empty: a bad write can never wedge the sweeper.
      const aside = `${this.path}.corrupt-${Date.now()}`;
      await rename(this.path, aside).catch(() => undefined);
      console.warn(`crate: snapshot journal at ${this.path} was corrupt; moved aside to ${aside}`);
      return emptyData();
    }
  }

  private async save(data: JournalData): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp-${process.pid}-${Date.now()}-${tempCounter++}`;
    const handle = await open(tmp, "w", 0o600);
    try {
      await handle.writeFile(JSON.stringify(data));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, this.path);
  }
}
