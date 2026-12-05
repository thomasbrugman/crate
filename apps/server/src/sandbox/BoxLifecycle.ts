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

export type BoxState = "running" | "paused";

/**
 * T26c: what an in-place server restart needs after a Host restart (design/T26-running-boxes.md).
 * Recorded at start; `env` holds only non-secret process env (the T22 git config), never a key.
 */
export interface BoxServerSpec {
  readonly command: string;
  readonly cwd: string;
  readonly env?: Record<string, string>;
}

export interface BoxRecord {
  readonly sessionId: string;
  readonly boxId: string;
  readonly repo: string;
  readonly branch: string;
  readonly createdAt: number;
  readonly lastActivity: number;
  readonly state: BoxState;
  /** How the crate server was started in this Box. Absent on records from before T26c. */
  readonly server?: BoxServerSpec;
  /**
   * T29: the Box holds a ChatGPT (Codex) login written by the official CLI. It is never
   * snapshotted and never paused, and its stop text reminds the owner to disconnect the
   * session in ChatGPT settings. Absent on records from before T29.
   */
  readonly holdsLogin?: boolean;
  /**
   * T29: the Box was created for a device login the owner has not completed yet. Its crate
   * server is not started until the login completes, and the sweep destroys it once the
   * login's time limit passes. Absent on records from before T29.
   */
  readonly loginPending?: boolean;
}

interface LifecycleData {
  version: 1;
  boxes: Record<string, BoxRecord>;
}

export interface BoxLifecycleOptions {
  readonly provider: CrateSandboxProvider;
  readonly path: string;
  /** Destroy a Box with no tab and no busy signal for this long. 0 = off (default). */
  readonly idleStopMs?: number;
  /** Destroy any Box older than this, busy or not (default 6 h). */
  readonly maxAgeMs?: number;
  /**
   * T29: destroy a `loginPending` Box older than this (default 15 min). A device login the
   * owner never finished must not keep a Box running: it holds at most a half-written login,
   * and nothing has run in it yet, so no checkpoint.
   */
  readonly loginPendingTtlMs?: number;
  /** Is a turn or terminal running in the session server? Polled before an idle destroy. */
  readonly isBusy?: (record: BoxRecord, box: CrateBox) => Promise<boolean>;
  /** Is the crate server in the Box answering? */
  readonly isHealthy?: (record: BoxRecord, box: CrateBox) => Promise<boolean>;
  /** Start the crate server again (same command, secrets re-injected by the caller). */
  readonly restartServer?: (record: BoxRecord, box: CrateBox) => Promise<void>;
  /**
   * Save the Box's work before it is destroyed (checkpoint commit and push). A throw aborts an
   * idle destroy (the Box stays, nothing is lost); the hard age cap destroys anyway.
   */
  readonly beforeDestroy?: (record: BoxRecord, box: CrateBox) => Promise<void>;
  readonly now?: () => number;
}

export const isNotFound = (cause: unknown): boolean =>
  /not[ -]?found|404|does not exist/i.test(cause instanceof Error ? cause.message : String(cause));
const SAFE_ID = /^[A-Za-z0-9._-]{1,200}$/;
const locks = new Map<string, Promise<void>>();
let tempCounter = 0;

export class BoxLifecycle {
  private readonly o: BoxLifecycleOptions;
  private readonly tabs = new Map<string, number>();

  private readonly pendingTouch = new Map<string, number>();

  constructor(options: BoxLifecycleOptions) {
    if ((options.idleStopMs ?? 0) > 0 && !options.isBusy) {
      throw new Error("idleStopMs needs an isBusy probe: never destroy a Box blind");
    }
    this.o = options;
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  /** Record a new session Box (call right after create). */
  async register(
    sessionId: string,
    box: CrateBox,
    meta: {
      repo: string;
      branch: string;
      server?: BoxServerSpec;
      holdsLogin?: boolean;
      loginPending?: boolean;
    },
  ): Promise<void> {
    if (!box.id || !SAFE_ID.test(box.id)) {
      // The Box exists and may hold secrets: an untrackable Box must not keep running.
      await box.destroy().catch((cause) => {
        console.warn("crate: could not destroy an untrackable box", cause);
      });
      throw new Error(
        "this box has no usable provider id; it was destroyed because it cannot be tracked",
      );
    }
    const boxId = box.id;
    await this.mutate((data) => {
      const now = this.now();
      data.boxes[sessionId] = {
        sessionId,
        boxId,
        repo: meta.repo,
        branch: meta.branch,
        createdAt: now,
        lastActivity: now,
        state: "running",
        ...(meta.server ? { server: meta.server } : {}),
        ...(meta.holdsLogin ? { holdsLogin: true } : {}),
        ...(meta.loginPending ? { loginPending: true } : {}),
      };
    });
  }

  /**
   * T29: the device login for this Box completed, so its crate server can start. Clears
   * `loginPending` and records how the server was started (the same spec a T26c reopen uses).
   * False when no such Box is recorded.
   */
  async completeLogin(sessionId: string, server: BoxServerSpec): Promise<boolean> {
    const record = (await this.list()).find((r) => r.sessionId === sessionId);
    // Pending only: a Box whose login already completed (or never had one) is not re-marked.
    if (!record || record.loginPending !== true) return false;
    await this.mutate((data) => {
      const current = data.boxes[sessionId];
      if (!current) return;
      const { loginPending: _loginPending, ...rest } = current;
      data.boxes[sessionId] = { ...rest, server, lastActivity: this.now() };
    });
    return true;
  }

  /**
   * Drop the record WITHOUT contacting the provider: the caller already learned the Box is
   * gone (a not-found answer). Never the way to stop a live Box; that is `stop`.
   */
  async drop(sessionId: string): Promise<boolean> {
    const record = (await this.list()).find((r) => r.sessionId === sessionId);
    if (!record) return false;
    await this.mutate((data) => void delete data.boxes[sessionId]);
    this.tabs.delete(sessionId);
    return true;
  }

  /**
   * Activity: a proxied request or a tab attach. Held in memory and written with the next
   * registry change or idle sweep, so a busy proxy does not fsync the registry per request.
   */
  async touch(sessionId: string): Promise<void> {
    this.pendingTouch.set(sessionId, this.now());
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
    return this.withLock(async () => {
      const data = await this.load();
      return Object.values(data.boxes).map((r) => {
        const at = this.pendingTouch.get(r.sessionId);
        return at !== undefined && at > r.lastActivity ? { ...r, lastActivity: at } : r;
      });
    });
  }

  private applyTouches(data: LifecycleData): void {
    for (const [id, at] of this.pendingTouch) {
      const record = data.boxes[id];
      if (record && at > record.lastActivity) data.boxes[id] = { ...record, lastActivity: at };
    }
    this.pendingTouch.clear();
  }

  /**
   * Destroy the session's Box (the UI stop button, and session delete). No checkpoint: the stop
   * text already says a running turn is lost, and a failed checkpoint must not keep a Box the
   * owner explicitly stopped. The sweep's destroys checkpoint (T26g).
   */
  async stop(sessionId: string): Promise<boolean> {
    const record = (await this.list()).find((r) => r.sessionId === sessionId);
    if (!record) return false;
    await this.destroyRecorded(record, false, { skipCheckpoint: true });
    return true;
  }

  /**
   * Server start: reconnect each RECORDED box by id. A box the provider no longer has is
   * dropped (its session starts a fresh one). Returns what happened, by session id.
   */
  async reconcile(): Promise<{
    kept: string[];
    dropped: string[];
    errors: Array<{ sessionId: string; error: string }>;
  }> {
    const kept: string[] = [];
    const dropped: string[] = [];
    const errors: Array<{ sessionId: string; error: string }> = [];
    const connect = this.o.provider.connect;
    for (const record of await this.list()) {
      if (!connect) {
        // No way to ask the provider: keep the record rather than lose track of a live Box.
        errors.push({ sessionId: record.sessionId, error: "provider cannot reconnect by id" });
        continue;
      }
      try {
        await connect.call(this.o.provider, record.boxId);
        kept.push(record.sessionId);
      } catch (cause) {
        if (isNotFound(cause)) {
          dropped.push(record.sessionId);
        } else {
          // Not "gone": the Box may be running with secrets. Keep it tracked, surface it.
          errors.push({
            sessionId: record.sessionId,
            error: cause instanceof Error ? cause.message : String(cause),
          });
        }
      }
    }
    if (dropped.length > 0) {
      await this.mutate((data) => {
        for (const id of dropped) delete data.boxes[id];
      });
    }
    return { kept, dropped, errors };
  }

  /** On session open: make sure the recorded box answers; restart the server if not. */
  async ensureRunning(
    sessionId: string,
  ): Promise<"healthy" | "restarted" | "missing" | "unhealthy" | "unreachable"> {
    const record = (await this.list()).find((r) => r.sessionId === sessionId);
    if (!record || !this.o.provider.connect) return "missing";
    let box: CrateBox;
    try {
      box = await this.o.provider.connect(record.boxId);
    } catch (cause) {
      if (isNotFound(cause)) {
        await this.mutate((data) => void delete data.boxes[sessionId]);
        return "missing";
      }
      console.warn(`crate: could not reach box ${record.boxId}; keeping it tracked`, cause);
      return "unreachable";
    }
    if (this.o.isHealthy && (await this.o.isHealthy(record, box).catch(() => false))) {
      await this.touch(sessionId);
      return "healthy";
    }
    if (!this.o.restartServer) return this.o.isHealthy ? "unhealthy" : "healthy";
    await this.o.restartServer(record, box);
    await this.mutate((data) => {
      const current = data.boxes[sessionId];
      if (current)
        data.boxes[sessionId] = { ...current, state: "running", lastActivity: this.now() };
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
    const loginPendingTtl = this.o.loginPendingTtlMs ?? 15 * 60 * 1000;
    const destroyed: string[] = [];
    await this.mutate(() => undefined); // flush debounced activity before judging idleness
    for (const record of await this.list()) {
      let reason = false;
      let hardCap = false;
      if (now - record.createdAt >= maxAge) {
        reason = true;
        hardCap = true; // Hard cap: even a Box with a stuck turn must not live forever.
      } else if (record.loginPending && now - record.createdAt >= loginPendingTtl) {
        // T29: an unfinished device login outlived its code. Nothing ran in the Box yet.
        // Re-read under the write lock: a completeLogin that landed after this sweep's list
        // already cleared the flag, and its just-completed Box must not be destroyed.
        reason = await this.withLock(async () => {
          const data = await this.load();
          return data.boxes[record.sessionId]?.loginPending === true;
        });
      } else if (
        idleMs > 0 &&
        (this.tabs.get(record.sessionId) ?? 0) === 0 &&
        now - record.lastActivity >= idleMs
      ) {
        let busy = true; // Unknown means busy: never destroy on a failed probe.
        {
          try {
            const box = await this.o.provider.connect!(record.boxId);
            busy = await this.o.isBusy!(record, box);
          } catch {
            busy = true;
          }
        }
        reason = !busy;
      }
      if (reason) {
        try {
          // A loginPending Box has no work to checkpoint: the login never completed.
          await this.destroyRecorded(record, hardCap, {
            skipCheckpoint: record.loginPending === true,
          });
          destroyed.push(record.sessionId);
        } catch (cause) {
          console.warn(`crate: could not destroy box ${record.boxId}; will retry`, cause);
        }
      }
    }
    return destroyed;
  }

  /** Refresh paused/running by asking the box seam; the platform pauses on its own timer. */
  async markState(sessionId: string, state: BoxState): Promise<void> {
    await this.mutate((data) => {
      const record = data.boxes[sessionId];
      if (record) data.boxes[sessionId] = { ...record, state };
    });
  }

  private async destroyRecorded(
    record: BoxRecord,
    force: boolean,
    options?: { readonly skipCheckpoint?: boolean },
  ): Promise<void> {
    const connect = this.o.provider.connect;
    if (connect) {
      try {
        const box = await connect.call(this.o.provider, record.boxId);
        if (this.o.beforeDestroy && !options?.skipCheckpoint) {
          try {
            await this.o.beforeDestroy(record, box);
          } catch (cause) {
            // A failed checkpoint keeps the Box (work is not lost); only the hard cap overrides.
            if (!force) throw cause;
            console.warn(
              `crate: checkpoint failed before the hard-cap destroy of ${record.boxId}`,
              cause,
            );
          }
        }
        await box.destroy();
      } catch (cause) {
        // Already gone counts as destroyed; anything else keeps the record for a retry.
        if (!isNotFound(cause)) throw cause;
      }
    }
    await this.mutate((data) => void delete data.boxes[record.sessionId]);
    this.tabs.delete(record.sessionId);
  }

  private mutate(fn: (data: LifecycleData) => void): Promise<void> {
    return this.withLock(async () => {
      const data = await this.load();
      this.applyTouches(data);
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
  if (
    typeof data !== "object" ||
    data === null ||
    data.version !== 1 ||
    typeof data.boxes !== "object" ||
    data.boxes === null
  ) {
    throw new Error("unknown box registry shape");
  }
  const boxes = Object.create(null) as Record<string, BoxRecord>;
  for (const [key, r] of Object.entries(data.boxes)) {
    if (
      typeof r === "object" &&
      r !== null &&
      r.sessionId === key &&
      typeof r.boxId === "string" &&
      SAFE_ID.test(r.boxId) &&
      typeof r.repo === "string" &&
      typeof r.branch === "string" &&
      typeof r.createdAt === "number" &&
      typeof r.lastActivity === "number" &&
      (r.state === "running" || r.state === "paused")
    ) {
      const { server: rawServer, ...rest } = r;
      const server = parseServerSpec(rawServer);
      boxes[key] = server ? { ...rest, server } : rest;
    }
  }
  return { version: 1, boxes };
}

/** Keeps a recorded restart spec only when it has the exact shape; never rejects the record. */
function parseServerSpec(value: unknown): BoxServerSpec | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { command, cwd, env } = value as { command?: unknown; cwd?: unknown; env?: unknown };
  if (typeof command !== "string" || command === "" || typeof cwd !== "string" || cwd === "") {
    return undefined;
  }
  if (env === undefined) return { command, cwd };
  if (typeof env !== "object" || env === null) return undefined;
  const clean: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [name, item] of Object.entries(env)) {
    if (typeof item !== "string") return undefined;
    clean[name] = item;
  }
  return { command, cwd, env: clean };
}
