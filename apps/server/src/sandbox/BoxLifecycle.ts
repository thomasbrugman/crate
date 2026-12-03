// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalConsole:off
/**
 * Ticket T6 PR4: the host-side registry of live session Boxes (design/T6-refresh-lifetime.md,
 * "BoxLifecycle service"). Persisted to disk with the same atomic-write discipline as the
 * snapshot registry. It owns: reconcile at server start by RECORDED ids (reconnect by id,
 * never the hasSnapshot probe), resume-restart of the crate server through a caller callback,
 * idle DESTROY (never pause: a paused secret-carrying Box can leave a key-bearing
 * auto-snapshot), a hard age cap, explicit stop, and the sweep of auto-snapshots a platform
 * auto-pause left behind (journaled from a before/after diff, deleted one id at a time by the
 * existing journal sweeper, never a bulk call).
 *
 * Single-process assumption: locks are in-process only (one crate server per crate home).
 */
import { mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname } from "node:path";

import type { CrateBox, CrateSandboxProvider } from "./SandboxProvider.ts";
import { isSnapshotId, type SnapshotJournal } from "./SnapshotJournal.ts";

export type BoxState = "running" | "paused";

export interface BoxRecord {
  readonly sessionId: string;
  readonly boxId: string;
  readonly repo: string;
  readonly branch: string;
  readonly createdAt: number;
  readonly lastActivity: number;
  readonly state: BoxState;
}

interface LifecycleData {
  version: 1;
  boxes: Record<string, BoxRecord>;
  /** Snapshot ids on the account when crate first started a Box: never touched by the sweep. */
  baselineSnapshots?: string[];
}

export interface BoxLifecycleOptions {
  readonly provider: CrateSandboxProvider;
  readonly path: string;
  readonly journal?: SnapshotJournal;
  /** Destroy a Box with no tab and no busy signal for this long. 0 = off (default). */
  readonly idleStopMs?: number;
  /** Destroy any Box older than this, busy or not (default 6 h). */
  readonly maxAgeMs?: number;
  /** Is a turn or terminal running in the session server? Polled before an idle destroy. */
  readonly isBusy?: (record: BoxRecord, box: CrateBox) => Promise<boolean>;
  /** Is the crate server in the Box answering? */
  readonly isHealthy?: (record: BoxRecord, box: CrateBox) => Promise<boolean>;
  /** Start the crate server again (same command, secrets re-injected by the caller). */
  readonly restartServer?: (record: BoxRecord, box: CrateBox) => Promise<void>;
  /** Grace before an auto-snapshot found by the sweep is deleted (default 1 h). */
  readonly autoSnapshotGraceMs?: number;
  readonly now?: () => number;
}

const SAFE_ID = /^[A-Za-z0-9._-]{1,200}$/;
const locks = new Map<string, Promise<void>>();
let tempCounter = 0;

export class BoxLifecycle {
  private readonly o: BoxLifecycleOptions;
  private readonly tabs = new Map<string, number>();

  constructor(options: BoxLifecycleOptions) {
    this.o = options;
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  /** Record a new session Box (call right after create). */
  register(sessionId: string, box: CrateBox, meta: { repo: string; branch: string }): Promise<void> {
    if (!box.id || !SAFE_ID.test(box.id)) {
      throw new Error("this box has no usable provider id; it cannot be tracked");
    }
    const boxId = box.id;
    return this.mutate((data) => {
      const now = this.now();
      data.boxes[sessionId] = {
        sessionId,
        boxId,
        repo: meta.repo,
        branch: meta.branch,
        createdAt: now,
        lastActivity: now,
        state: "running",
      };
    });
  }

  /** Activity: a proxied request or a tab attach. */
  touch(sessionId: string): Promise<void> {
    return this.mutate((data) => {
      const record = data.boxes[sessionId];
      if (record) data.boxes[sessionId] = { ...record, lastActivity: this.now() };
    });
  }

  tabAttached(sessionId: string): void {
    this.tabs.set(sessionId, (this.tabs.get(sessionId) ?? 0) + 1);
  }

  tabDetached(sessionId: string): void {
    const next = (this.tabs.get(sessionId) ?? 0) - 1;
    if (next <= 0) this.tabs.delete(sessionId);
    else this.tabs.set(sessionId, next);
    void this.touch(sessionId).catch(() => undefined);
  }

  async list(): Promise<BoxRecord[]> {
    return this.withLock(async () => Object.values((await this.load()).boxes));
  }

  /** Destroy the session's Box (the UI stop button, and session delete). */
  async stop(sessionId: string): Promise<boolean> {
    const record = (await this.list()).find((r) => r.sessionId === sessionId);
    if (!record) return false;
    await this.destroyRecorded(record);
    return true;
  }

  /**
   * Server start: reconnect each RECORDED box by id. A box the provider no longer has is
   * dropped (its session starts a fresh one). Returns what happened, by session id.
   */
  async reconcile(): Promise<{ kept: string[]; dropped: string[] }> {
    const kept: string[] = [];
    const dropped: string[] = [];
    const connect = this.o.provider.connect;
    for (const record of await this.list()) {
      if (!connect) {
        dropped.push(record.sessionId);
        continue;
      }
      try {
        await connect.call(this.o.provider, record.boxId);
        kept.push(record.sessionId);
      } catch {
        dropped.push(record.sessionId);
      }
    }
    if (dropped.length > 0) {
      await this.mutate((data) => {
        for (const id of dropped) delete data.boxes[id];
      });
    }
    return { kept, dropped };
  }

  /** On session open: make sure the recorded box answers; restart the server if not. */
  async ensureRunning(sessionId: string): Promise<"healthy" | "restarted" | "missing"> {
    const record = (await this.list()).find((r) => r.sessionId === sessionId);
    if (!record || !this.o.provider.connect) return "missing";
    let box: CrateBox;
    try {
      box = await this.o.provider.connect(record.boxId);
    } catch {
      await this.mutate((data) => void delete data.boxes[sessionId]);
      return "missing";
    }
    if (this.o.isHealthy && (await this.o.isHealthy(record, box).catch(() => false))) {
      await this.touch(sessionId);
      return "healthy";
    }
    if (!this.o.restartServer) return "healthy";
    await this.o.restartServer(record, box);
    await this.mutate((data) => {
      const current = data.boxes[sessionId];
      if (current) data.boxes[sessionId] = { ...current, state: "running", lastActivity: this.now() };
    });
    return "restarted";
  }

  /**
   * Idle policy. Destroys (never pauses). A Box goes when it is older than the hard cap, or
   * when idleStopMs > 0 and it has no tab, no busy signal and no recent activity. A failed
   * destroy keeps the record so the next sweep retries.
   */
  async idleSweep(): Promise<string[]> {
    const now = this.now();
    const idleMs = this.o.idleStopMs ?? 0;
    const maxAge = this.o.maxAgeMs ?? 6 * 60 * 60 * 1000;
    const destroyed: string[] = [];
    for (const record of await this.list()) {
      let reason = false;
      if (now - record.createdAt >= maxAge) {
        reason = true; // Hard cap: even a Box with a stuck turn must not live forever.
      } else if (
        idleMs > 0 &&
        (this.tabs.get(record.sessionId) ?? 0) === 0 &&
        now - record.lastActivity >= idleMs
      ) {
        let busy = true; // Unknown means busy: never destroy on a failed probe.
        if (!this.o.isBusy) {
          busy = false;
        } else {
          try {
            const box = await this.o.provider.connect!(record.boxId);
            busy = await this.o.isBusy(record, box);
          } catch {
            busy = true;
          }
        }
        reason = !busy;
      }
      if (reason) {
        try {
          await this.destroyRecorded(record);
          destroyed.push(record.sessionId);
        } catch (cause) {
          console.warn(`crate: could not destroy box ${record.boxId}; will retry`, cause);
        }
      }
    }
    return destroyed;
  }

  /**
   * After a platform auto-pause: list the account's snapshots ONCE (read-only) and journal any
   * id that is neither in the baseline taken before crate's first Box nor already journaled,
   * as delete-pending after a grace period. Runs only while a recorded box is paused. The
   * journal sweeper then deletes those recorded ids one by one. Returns the journaled ids.
   * Caveat: a snapshot the user creates on the same account during a pause window would look
   * the same; the grace period and the warning log are the mitigation.
   */
  async sweepAutoSnapshots(): Promise<string[]> {
    const { provider, journal } = this.o;
    if (!provider.listSnapshotIds || !journal) return [];
    const records = await this.list();
    if (!records.some((r) => r.state === "paused")) return [];
    const current = (await provider.listSnapshotIds()).filter(isSnapshotId);
    const data = await this.withLock(() => this.load());
    const baseline = new Set(data.baselineSnapshots ?? []);
    const journaled = new Set((await journal.all()).map((r) => r.id));
    const now = this.now();
    const found: string[] = [];
    for (const id of current) {
      if (baseline.has(id) || journaled.has(id)) continue;
      await journal.ensureDeletePending(id, now + (this.o.autoSnapshotGraceMs ?? 3_600_000), now);
      found.push(id);
    }
    if (found.length > 0) {
      console.warn(`crate: journaled ${found.length} auto-pause snapshot(s) for deletion: ${found.join(", ")}`);
    }
    return found;
  }

  /** Record the account's current snapshot ids as the baseline, once, before the first Box. */
  async captureBaseline(): Promise<void> {
    const list = this.o.provider.listSnapshotIds;
    if (!list) return;
    const existing = await this.withLock(() => this.load());
    if (existing.baselineSnapshots) return;
    const ids = (await list.call(this.o.provider)).filter(isSnapshotId);
    await this.mutate((data) => {
      data.baselineSnapshots ??= ids;
    });
  }

  /** Refresh paused/running by asking the box seam; the platform pauses on its own timer. */
  async markState(sessionId: string, state: BoxState): Promise<void> {
    await this.mutate((data) => {
      const record = data.boxes[sessionId];
      if (record) data.boxes[sessionId] = { ...record, state };
    });
  }

  private async destroyRecorded(record: BoxRecord): Promise<void> {
    const connect = this.o.provider.connect;
    if (connect) {
      try {
        const box = await connect.call(this.o.provider, record.boxId);
        await box.destroy();
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        // Already gone counts as destroyed; anything else keeps the record for a retry.
        if (!/not[ -]?found|404|does not exist/i.test(message)) throw cause;
      }
    }
    await this.mutate((data) => void delete data.boxes[record.sessionId]);
    this.tabs.delete(record.sessionId);
  }

  private mutate(fn: (data: LifecycleData) => void): Promise<void> {
    return this.withLock(async () => {
      const data = await this.load();
      fn(data);
      await this.save(data);
    });
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = locks.get(this.o.path) ?? Promise.resolve();
    const result = prev.then(fn, fn);
    locks.set(
      this.o.path,
      result.then(
        () => undefined,
        () => undefined,
      ),
    );
    return result;
  }

  private async load(): Promise<LifecycleData> {
    let raw: string;
    try {
      raw = await readFile(this.o.path, "utf8");
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") return emptyData();
      throw new Error(`box registry at ${this.o.path} is unreadable`, { cause });
    }
    try {
      return parse(raw);
    } catch {
      const aside = `${this.o.path}.corrupt-${Date.now()}`;
      await rename(this.o.path, aside).catch(() => undefined);
      console.warn(`crate: box registry at ${this.o.path} was corrupt; moved aside to ${aside}`);
      return emptyData();
    }
  }

  private async save(data: LifecycleData): Promise<void> {
    await mkdir(dirname(this.o.path), { recursive: true });
    const tmp = `${this.o.path}.tmp-${process.pid}-${Date.now()}-${tempCounter++}`;
    const handle = await open(tmp, "w", 0o600);
    try {
      await handle.writeFile(JSON.stringify(data));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, this.o.path);
  }
}

function emptyData(): LifecycleData {
  return { version: 1, boxes: Object.create(null) as Record<string, BoxRecord> };
}

function parse(raw: string): LifecycleData {
  const data = JSON.parse(raw) as LifecycleData;
  if (typeof data !== "object" || data === null || data.version !== 1 || typeof data.boxes !== "object" || data.boxes === null) {
    throw new Error("unknown box registry shape");
  }
  const boxes = Object.create(null) as Record<string, BoxRecord>;
  for (const [key, r] of Object.entries(data.boxes)) {
    if (
      typeof r === "object" && r !== null && r.sessionId === key &&
      typeof r.boxId === "string" && SAFE_ID.test(r.boxId) &&
      typeof r.repo === "string" && typeof r.branch === "string" &&
      typeof r.createdAt === "number" && typeof r.lastActivity === "number" &&
      (r.state === "running" || r.state === "paused")
    ) {
      boxes[key] = { ...r };
    }
  }
  const baseline = Array.isArray(data.baselineSnapshots)
    ? data.baselineSnapshots.filter((id): id is string => typeof id === "string")
    : undefined;
  return { version: 1, boxes, ...(baseline ? { baselineSnapshots: baseline } : {}) };
}
