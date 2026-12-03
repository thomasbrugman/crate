// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { isSnapshotId, SnapshotJournal } from "./SnapshotJournal.ts";

const ID_A = "11111111-2222-4333-8444-555555555555";
const ID_B = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const ID_C = "01234567-89ab-4cde-8f01-23456789abcd";

describe("SnapshotJournal", () => {
  let dir: string;
  let journal: SnapshotJournal;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "crate-journal-"));
    journal = new SnapshotJournal(join(dir, "snapshots.journal.json"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("records an id at creation and transitions it through its states", async () => {
    await journal.record(ID_A, "building", 1000);
    await journal.markReady(ID_A);
    await journal.markReplaced(ID_A);
    await journal.markDeletePending(ID_A, 2000);
    expect(await journal.all()).toEqual([
      { id: ID_A, state: "delete-pending", createdAt: 1000, deleteAfter: 2000 },
    ]);
  });

  it("due() returns only delete-pending ids whose grace period has elapsed", async () => {
    await journal.record(ID_A, "building", 1000);
    await journal.markDeletePending(ID_A, 5000);
    await journal.record(ID_B, "building", 1000);
    await journal.markDeletePending(ID_B, 9000);
    await journal.record(ID_C, "ready", 1000);
    expect((await journal.due(4999)).map((r) => r.id)).toEqual([]);
    expect((await journal.due(5000)).map((r) => r.id)).toEqual([ID_A]);
    expect((await journal.due(9000)).map((r) => r.id).sort()).toEqual([ID_A, ID_B]);
  });

  it("refuses to journal a blank or non-UUID id, so the sweeper can never see one", async () => {
    await expect(journal.record("", "building", 1)).rejects.toThrow(/non-snapshot id/);
    await expect(journal.record("   ", "building", 1)).rejects.toThrow(/non-snapshot id/);
    await expect(journal.record("not-a-uuid", "building", 1)).rejects.toThrow(
      /non-snapshot id/,
    );
    expect(await journal.all()).toEqual([]);
  });

  it("refuses to transition an id that was never journaled", async () => {
    await expect(journal.markReady(ID_A)).rejects.toThrow(/not journaled/);
    await expect(journal.markDeletePending(ID_A, 1)).rejects.toThrow(/not journaled/);
  });

  it("drops invalid records on read and keeps the valid ones", async () => {
    await journal.record(ID_A, "ready", 1000);
    const path = join(dir, "snapshots.journal.json");
    const raw = JSON.parse(await readFile(path, "utf8")) as { records: Record<string, unknown> };
    raw.records["garbage-id"] = { id: "garbage-id", state: "delete-pending", createdAt: 1 };
    raw.records[ID_B] = { id: ID_B, state: "exploded", createdAt: 2 };
    await writeFile(path, JSON.stringify(raw));
    expect((await journal.all()).map((r) => r.id)).toEqual([ID_A]);
  });

  it("moves a corrupt journal aside and continues empty", async () => {
    const path = join(dir, "snapshots.journal.json");
    await writeFile(path, "{ not json");
    expect(await journal.all()).toEqual([]);
    await journal.record(ID_A, "building", 1000);
    expect((await journal.all()).map((r) => r.id)).toEqual([ID_A]);
  });

  it("remove() forgets an id after a successful delete", async () => {
    await journal.record(ID_A, "building", 1000);
    await journal.remove(ID_A);
    expect(await journal.all()).toEqual([]);
    await journal.remove(ID_A);
  });

  it("building() returns only records that never reached the registry", async () => {
    await journal.record(ID_A, "building", 1000);
    await journal.record(ID_B, "building", 1000);
    await journal.markReady(ID_B);
    await journal.record(ID_C, "delete-pending", 1000, 2000);
    expect((await journal.building()).map((record) => record.id)).toEqual([ID_A]);
  });

  it("recordDeleteFailure counts attempts and makes the id due again immediately", async () => {
    await journal.record(ID_A, "delete-pending", 1000, Date.now() + 3_600_000);
    const before = Date.now();
    const first = await journal.recordDeleteFailure(ID_A, before);
    expect(first).toBe(1);
    const second = await journal.recordDeleteFailure(ID_A, before);
    expect(second).toBe(2);
    const record = (await journal.all()).find((entry) => entry.id === ID_A);
    expect(record).toMatchObject({
      state: "delete-pending",
      attempts: 2,
      deleteAfter: before,
    });
    // Due again right away: the original future grace timestamp is gone.
    expect((await journal.due(Date.now())).map((entry) => entry.id)).toEqual([ID_A]);
    // Transitions preserve the attempt count.
    await journal.markDeletePending(ID_A, Date.now() + 3_600_000);
    expect((await journal.all()).find((entry) => entry.id === ID_A)?.attempts).toBe(2);
  });

  it("drops a record with a bad attempts field on read", async () => {
    await journal.record(ID_A, "delete-pending", 1000, 2000);
    const raw = JSON.parse(await readFile(join(dir, "snapshots.journal.json"), "utf8")) as {
      records: Record<string, { attempts?: unknown }>;
    };
    raw.records[ID_A]!.attempts = "many";
    await writeFile(join(dir, "snapshots.journal.json"), JSON.stringify(raw));
    expect(await journal.all()).toEqual([]);
  });

  it("isSnapshotId accepts UUIDs and rejects everything else", () => {
    expect(isSnapshotId(ID_A)).toBe(true);
    expect(isSnapshotId(ID_A.toUpperCase())).toBe(true);
    expect(isSnapshotId("")).toBe(false);
    expect(isSnapshotId(`${ID_A} `)).toBe(false);
    expect(isSnapshotId("sdk-v1-small-whatever")).toBe(false);
  });
});
