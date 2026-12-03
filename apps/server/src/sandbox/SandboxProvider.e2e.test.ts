// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalTimers:off
import { createHash } from "node:crypto";
import { describe, expect, it } from "vite-plus/test";

import { makeUpstashProvider } from "./SandboxProvider.ts";
import { isSnapshotId } from "./SnapshotJournal.ts";

/**
 * Gated real-Box e2e (CRATE_UPSTASH_E2E=1). This file deliberately does NOT mock
 * @upstash/box: provider.deleteSnapshot must hit the real API here, or the boxes and
 * snapshots it creates would leak (a module-level mock turns deletion into a no-op,
 * which is exactly how an earlier version of this test left snapshots behind).
 */
describe("real Upstash Box pause/resume end to end (manual, costs three small Boxes)", () => {
  const listSnapshotIds = async (): Promise<string[]> => {
    const response = await fetch("https://us-east-1.box.upstash.com/v2/box/snapshots", {
      headers: { Authorization: `Bearer ${process.env.UPSTASH_BOX_API_KEY ?? ""}` },
    });
    const data = (await response.json()) as { snapshots?: Array<{ id: string }> };
    return (data.snapshots ?? []).map((entry) => entry.id);
  };

  it.runIf(process.env.CRATE_UPSTASH_E2E === "1")(
    "pause kills processes, env and preview survive, and any pause auto-snapshot carries the secrets",
    async () => {
      const provider = makeUpstashProvider();
      const journaledSnapshots: string[] = [];
      const accountSnapshotsAtStart = await listSnapshotIds();
      // Box 1 takes a snapshot WITHOUT any secrets in its creation environment, so the
      // snapshot is clean to keep briefly and safe to delete.
      const box1 = await provider.create(undefined);
      // Box 2 carries a session-style secret, like a real session box.
      const secret = "pause-probe-value-7f3c";
      const secretMd5 = createHash("md5").update(secret).digest("hex");
      const box2 = await provider.create({ secrets: { PAUSE_PROBE: secret } });
      let box3: Awaited<ReturnType<typeof provider.create>> | undefined;
      // Every auto-snapshot the pause leaves behind gets this treatment: journal, prove
      // the leak by restoring from it, delete by its recorded id. Never a bulk call.
      const handleAutoSnapshot = async (id: string) => {
        journaledSnapshots.push(id);
        box3 = await provider.fromSnapshot(id);
        const leaked = await box3.run('printf %s "$PAUSE_PROBE" | md5sum | cut -d" " -f1');
        expect(leaked.stdout.trim()).toBe(secretMd5);
        await box3.destroy();
        box3 = undefined;
        await provider.deleteSnapshot(id);
      };
      try {
        // Snapshot independence: deleting box1's snapshot must not touch box1 itself.
        // NOTE: the sdk names every snapshot `sdk-v1-<size>-<uuid>` itself; the seam's
        // name only lives in the host-side registry.
        const snapshotId = await box1.snapshot("crate-e2e-pause");
        // The journal records only UUID-shaped ids; if real Upstash ids ever differ, the
        // first real build would fail AT record (and leak the snapshot). Fail loudly here.
        expect(
          isSnapshotId(snapshotId),
          `real Upstash snapshot id ${JSON.stringify(snapshotId)} is not a UUID; isSnapshotId and the journal would refuse it`,
        ).toBe(true);
        journaledSnapshots.push(snapshotId);
        await provider.deleteSnapshot(snapshotId);
        const stillAlive = await box1.run("echo alive");
        expect(stillAlive.ok).toBe(true);
        expect(stillAlive.stdout.trim()).toBe("alive");

        // A real server behind the preview URL before the pause.
        await box2.start(
          "node -e \"require('http').createServer((req,res)=>res.end('ok')).listen(8080)\"",
          { name: "web", readyPort: 8080, readyTimeoutMs: 60_000 },
        );
        const previewBefore = await box2.preview(8080);
        const served = await fetch(previewBefore.url, { headers: previewBefore.headers });
        expect(served.status).toBe(200);
        expect(await served.text()).toBe("ok");

        await box2.start("sleep 300", { name: "probe-sleep" });
        // pgrep -x matches the process NAME only: `pgrep -f` would also match the shell
        // running the probe itself (its own command line contains the pattern).
        const running = await box2.run("pgrep -x sleep | head -1");
        expect(running.stdout.trim()).not.toBe("");

        // Pause. The platform MAY snapshot a box as part of pausing it: the observed
        // behavior is inconsistent (seen once in four dedicated runs, with ~15-25s of
        // lag), so poll generously and reconcile again at the end.
        const snapshotsBeforePause = await listSnapshotIds();
        await box2.pause();
        let autoSnapshotId: string | undefined;
        for (let attempt = 0; attempt < 45 && !autoSnapshotId; attempt++) {
          const now = await listSnapshotIds();
          autoSnapshotId = now.find((id) => !snapshotsBeforePause.includes(id));
          if (!autoSnapshotId) await new Promise((resolve) => setTimeout(resolve, 2000));
        }
        if (autoSnapshotId) {
          expect(
            isSnapshotId(autoSnapshotId),
            `pause auto-snapshot id ${JSON.stringify(autoSnapshotId)} is not a UUID`,
          ).toBe(true);
          // The auto-snapshot exists: it must contain the secrets (that is why the T6
          // idle policy destroys session boxes instead of pausing them).
          await handleAutoSnapshot(autoSnapshotId);
        }

        await box2.resume();

        // The processes did not survive the pause.
        const afterResume = await box2.run("pgrep -x sleep | head -1");
        expect(afterResume.stdout.trim()).toBe("");
        // The creation-time environment did. The sdk redacts secret values in command
        // output, so compare a hash instead of the value itself.
        const env = await box2.run('printf %s "$PAUSE_PROBE" | md5sum | cut -d" " -f1');
        expect(env.stdout.trim()).toBe(secretMd5);
        // The preview URL is stable across the pause/resume cycle, but the server behind
        // it is dead: requests no longer succeed.
        const previewAfter = await box2.preview(8080);
        expect(previewAfter.url).toBe(previewBefore.url);
        const deadServer = await fetch(previewAfter.url, { headers: previewAfter.headers })
          .then((response) => (response.ok ? "still-serving" : "gone"))
          .catch(() => "gone");
        expect(deadServer).toBe("gone");

        // Final reconciliation: a slow auto-snapshot must still be caught, leak-checked
        // and deleted by id. After this, the account holds nothing the test created.
        for (const id of await listSnapshotIds()) {
          if (!snapshotsBeforePause.includes(id) && !journaledSnapshots.includes(id)) {
            await handleAutoSnapshot(id);
          }
        }
      } finally {
        await box1.destroy().catch(() => undefined);
        await box2.destroy().catch(() => undefined);
        await box3?.destroy().catch(() => undefined);
        for (const id of journaledSnapshots) {
          await provider.deleteSnapshot(id).catch(() => undefined);
        }
      }
      // Nothing the test created may remain.
      expect(await listSnapshotIds()).toEqual(accountSnapshotsAtStart);
    },
    480_000,
  );

  it.runIf(process.env.CRATE_UPSTASH_E2E === "1")(
    "a box restored from a snapshot keeps working after that snapshot is deleted",
    async () => {
      // T6's retention window and the 24 h delete grace delete snapshots while a box
      // restored from them may still be running. This proves the restore is independent
      // of the snapshot's continued existence. Costs two small Boxes.
      const provider = makeUpstashProvider();
      let snapshotId: string | undefined;
      const box1 = await provider.create(undefined);
      let box2: Awaited<ReturnType<typeof provider.create>> | undefined;
      try {
        await box1.run("printf marker-7f3c > /tmp/crate-restore-marker");
        snapshotId = await box1.snapshot("crate-e2e-restore");
        expect(
          isSnapshotId(snapshotId),
          `real Upstash snapshot id ${JSON.stringify(snapshotId)} is not a UUID`,
        ).toBe(true);
        box2 = await provider.fromSnapshot(snapshotId);
        await provider.deleteSnapshot(snapshotId);
        snapshotId = undefined; // deleted above; the finally must not delete it again
        // The restored box still runs and still holds its files.
        const alive = await box2.run("cat /tmp/crate-restore-marker");
        expect(alive.ok).toBe(true);
        expect(alive.stdout.trim()).toBe("marker-7f3c");
        const again = await box2.run("echo still-alive");
        expect(again.stdout.trim()).toBe("still-alive");
      } finally {
        await box1.destroy().catch(() => undefined);
        await box2?.destroy().catch(() => undefined);
        if (snapshotId) {
          await provider.deleteSnapshot(snapshotId).catch(() => undefined);
        }
      }
    },
    240_000,
  );
});
