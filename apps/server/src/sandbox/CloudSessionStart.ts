// @effect-diagnostics nodeBuiltinImport:off globalConsole:off extendsNativeError:off
/**
 * Ticket T25a: start a cloud session (design/T25-cloud-thread.md).
 *
 * The step between "the owner picked Cloud box" and a running Box: check the harness, pick the
 * provider key and repo token, find the environment snapshot, start the session Box from it with
 * the secrets injected, record the Box id, and make it reachable through the host gateway.
 *
 * Nothing here talks to a network on its own. The provider, registry, lifecycle, secrets lookup
 * and key-part resolver come from the caller, so tests run it with the in-memory provider. It
 * never builds a snapshot: a repo with none answers `noSnapshot` so the UI can offer the setup
 * prompt (SPEC addendum 7). It never lists or deletes anything it did not create.
 *
 * Every failure after the Box exists destroys the Box, by the handle it just created.
 */
import { createHmac, randomBytes } from "node:crypto";

import type { GatewayBox } from "./BoxGateway.ts";
import { BOX_SERVER_PORT } from "./BoxEnvironment.ts";
import { beginCodexDeviceLogin, DeviceLoginError, type DeviceLoginBegin } from "./BoxDeviceLogin.ts";
import type { BoxLifecycle, BoxServerSpec } from "./BoxLifecycle.ts";
import {
  isValidRepo,
  PROVIDER_ENV,
  type OpenaiLoginMethod,
  type ProviderKeyName,
  type RepoVisibility,
} from "./CredentialStore.ts";
import type { CrateBox, CrateSandboxProvider } from "./SandboxProvider.ts";
import { BOX_CREDENTIAL_ENV, startSession, type SessionStartResult } from "./SessionStart.ts";
import type { SnapshotJournal } from "./SnapshotJournal.ts";
import type { SnapshotKeyParts, SnapshotRegistry } from "./SnapshotRegistry.ts";

/** Header the gateway adds so the Box's crate server can tell the host from anyone else. */
export const BOX_CREDENTIAL_HEADER = "X-Crate-Box-Credential";

/**
 * T26c (design/T26-running-boxes.md): the per-Box credential is derived, never stored. The host
 * key lives in the host's secret store; after a Host restart the same credential is recomputed,
 * so a recorded Box can be reopened without the Box changing anything.
 */
export const deriveBoxCredential = (hostKey: Uint8Array, sessionId: string): string =>
  createHmac("sha256", hostKey).update(`crate-box-credential:${sessionId}`).digest("hex");

/** Harnesses that run in a Box today, and the provider key each one needs (SPEC addendum 5). */
export const CLOUD_HARNESS_KEYS = {
  claudeAgent: "anthropic",
  codex: "openai",
} as const satisfies Record<string, ProviderKeyName>;
export type CloudHarness = keyof typeof CLOUD_HARNESS_KEYS;

export const isCloudHarness = (value: string): value is CloudHarness =>
  Object.hasOwn(CLOUD_HARNESS_KEYS, value);

export interface CloudStartRequest {
  /** owner/name */
  readonly repo: string;
  readonly branch: string;
  /** Provider driver of the thread, e.g. "claudeAgent", "codex" or anything else. */
  readonly harness: string;
  /** Needed for private-only and public-only token scopes. */
  readonly repoVisibility?: RepoVisibility;
}

export type CloudStartResult =
  | {
      readonly kind: "started";
      /** Gateway id and lifecycle session id. The Box is reached at /box/<sessionId>/. */
      readonly sessionId: string;
      readonly boxId: string;
      readonly startedAt: number;
      /** Absolute path of the branch checkout in the Box; the client opens it as the project. */
      readonly workdir: string;
    }
  /** The harness cannot run in a Box yet (SPEC addendum 5). */
  | { readonly kind: "harnessUnavailable"; readonly harness: string }
  /** The provider key for this harness is not saved. The UI links to Settings. */
  | { readonly kind: "missingKey"; readonly provider: ProviderKeyName }
  /** The repo has no ready Environment snapshot. The UI offers the setup prompt. */
  | { readonly kind: "noSnapshot" }
  /** The server has nothing to start the crate server with in a Box (T25 design, "Build"). */
  | { readonly kind: "notConfigured"; readonly reason: "server-command" }
  /**
   * T29: the device login could not begin. `device-code-disabled`: the owner must enable
   * device-code sign-in in his ChatGPT security settings first. The Box was destroyed.
   */
  | { readonly kind: "loginUnavailable"; readonly reason: "device-code-disabled" | "failed" };

/**
 * T29, internal: the Box is up with the checkout done and the device login is waiting for the
 * owner. CloudSessions stores the pending entry and answers `loginRequired`; this variant never
 * reaches the wire.
 */
export interface DeviceLoginPendingStart {
  readonly kind: "deviceLogin";
  readonly sessionId: string;
  readonly boxId: string;
  readonly workdir: string;
  readonly startedAt: number;
  /** How the crate server will be started once the login completes (T26c spec). */
  readonly server: BoxServerSpec;
  readonly box: CrateBox;
  readonly login: DeviceLoginBegin;
}

/** Thrown by the `buildSnapshot` hook: a session start never builds a snapshot. */
class SnapshotGoneError extends Error {
  constructor() {
    super("the environment snapshot is gone");
    this.name = "SnapshotGoneError";
  }
}

/** The host-side registry of started Boxes the gateway resolves ids against. */
export interface GatewayBoxRegistry {
  readonly add: (sessionId: string, box: GatewayBox) => void;
  readonly remove: (sessionId: string) => void;
}

export interface CloudSessionStartDeps {
  readonly provider: CrateSandboxProvider;
  readonly registry: SnapshotRegistry;
  readonly journal?: SnapshotJournal;
  readonly lifecycle: BoxLifecycle;
  readonly gateway: GatewayBoxRegistry;
  /**
   * Env var name to value for this session: the provider key, plus a repo token when one matches.
   * Rejects with a `missing` reason when the provider key is not saved (CredentialStore.sessionSecrets).
   */
  readonly sessionSecrets: (input: {
    readonly provider: ProviderKeyName;
    readonly repo: string;
    readonly repoVisibility?: RepoVisibility;
    /** T29: a ChatGPT device login starts with no OpenAI key; the Box gets the repo token only. */
    readonly providerOptional?: boolean;
  }) => Promise<Record<string, string>>;
  /**
   * T29: the owner's OpenAI login choice (CredentialStore.openaiLoginMethod). Absent means
   * `apiKey`, the shipped path.
   */
  readonly loginMethod?: () => Promise<OpenaiLoginMethod>;
  /** T29: tests replace the device-login begin so no CLI runs. */
  readonly beginLogin?: (box: CrateBox) => Promise<DeviceLoginBegin>;
  /**
   * Key parts for the branch's current head, plus the project's setup script string when it has
   * one (the registry key is derived from both). Throws when the head cannot be resolved.
   */
  readonly resolveKeyParts: (
    repo: string,
    branch: string,
  ) => Promise<{ readonly keyParts: SnapshotKeyParts; readonly setupScript?: string }>;
  /** Command that starts the crate server in the Box. Undefined means not configured. */
  readonly serverCommand: string | undefined;
  /**
   * T26c: the credential for one session, derived from the host key (never random per start, so
   * the host can recompute it after a restart). Called once the session id is chosen, before the
   * Box is created.
   */
  readonly credentialFor: (sessionId: string) => Promise<string>;
  /** Called when the checkout no longer matches the snapshot (T6 refresh). */
  readonly onStale?: (repo: string, branch: string) => void;
  readonly readyTimeoutMs?: number;
  readonly now?: () => number;
  /** Random id source, for tests. */
  readonly newId?: () => string;
}

const NOT_FOUND = /not[ -]?found|404|does not exist/i;
const errorName = (cause: unknown): string => (cause instanceof Error ? cause.name : "error");

/**
 * Undo a failed start: destroy the Box by the handle just created, drop its record and its
 * gateway entry. A cleanup step that fails is logged with the Box id (so the owner can delete it
 * by id) and never hides the original failure. Logs carry the Box id and an error name, never
 * an error message, which could echo command output.
 */
async function discardBox(
  deps: CloudSessionStartDeps,
  box: CrateBox,
  sessionId: string,
  registered: boolean,
): Promise<void> {
  const id = box.id ?? "(no id)";
  deps.gateway.remove(sessionId);
  try {
    await box.destroy();
  } catch (cause) {
    if (!(cause instanceof Error && NOT_FOUND.test(cause.message))) {
      console.warn(
        `crate: could not destroy cloud box ${id} after a failed start (${errorName(cause)}); delete it by this id`,
      );
    }
  }
  if (registered) {
    try {
      await deps.lifecycle.stop(sessionId);
    } catch (cause) {
      console.warn(
        `crate: could not remove the record for cloud box ${id} after a failed start (${errorName(cause)})`,
      );
    }
  }
}

const isMissingKey = (cause: unknown): boolean =>
  typeof cause === "object" &&
  cause !== null &&
  (cause as { _tag?: unknown })._tag === "CredentialError" &&
  (cause as { reason?: unknown }).reason === "missing";

/**
 * Start one cloud session. Resolves to a `CloudStartResult` for every answer the owner can act
 * on, and rejects only for real failures (provider down, git fetch failed). A rejection never
 * carries a secret: SessionStart already withholds command output, and this module adds none.
 */
export async function startCloudSession(
  deps: CloudSessionStartDeps,
  request: CloudStartRequest,
): Promise<CloudStartResult | DeviceLoginPendingStart> {
  if (!isCloudHarness(request.harness)) {
    return { kind: "harnessUnavailable", harness: request.harness };
  }
  if (!isValidRepo(request.repo)) {
    throw new Error("repo must be owner/name");
  }
  const provider = CLOUD_HARNESS_KEYS[request.harness];
  // T29: the login choice is the owner's setting, not a per-start input (design rule 7). It
  // applies to Codex only; Claude stays on API keys until Anthropic answers in writing.
  const method: OpenaiLoginMethod =
    provider === "openai" ? ((await deps.loginMethod?.()) ?? "apiKey") : "apiKey";

  let secrets: Record<string, string>;
  try {
    secrets = await deps.sessionSecrets({
      provider,
      repo: request.repo,
      ...(request.repoVisibility ? { repoVisibility: request.repoVisibility } : {}),
      providerOptional: method === "chatgpt",
    });
  } catch (cause) {
    if (isMissingKey(cause)) return { kind: "missingKey", provider };
    throw cause;
  }
  // T29 design rule 7: the device login runs only with ChatGPT selected AND no API key saved.
  // A saved key wins, so an owner with both never leaves the shipped path by accident.
  const useDeviceLogin = method === "chatgpt" && secrets[PROVIDER_ENV.openai] === undefined;

  if (deps.serverCommand === undefined) {
    return { kind: "notConfigured", reason: "server-command" };
  }

  // A snapshot must exist before any Box does. A pointer the provider no longer holds counts as none.
  const repo = request.repo.toLowerCase();
  const entry = await deps.registry.resolveBranch(repo, request.branch);
  if (!entry || !(await deps.provider.hasSnapshot(entry.snapshotId))) {
    return { kind: "noSnapshot" };
  }

  const { keyParts, setupScript } = await deps.resolveKeyParts(request.repo, request.branch);
  // The session id is chosen before the Box exists: the credential is derived from it and must
  // be in the Box's creation-time environment.
  const sessionId = `cs_${(deps.newId ?? (() => randomBytes(12).toString("hex")))()}`;
  const credential = await deps.credentialFor(sessionId);

  let started: SessionStartResult;
  try {
    started = await startSession({
      provider: deps.provider,
      registry: deps.registry,
      keyParts,
      ...(setupScript !== undefined ? { setupScript } : {}),
      buildSnapshot: () => Promise.reject(new SnapshotGoneError()),
      secrets: { ...secrets, [BOX_CREDENTIAL_ENV]: credential },
      branch: request.branch,
      serverCommand: deps.serverCommand,
      ...(useDeviceLogin ? { deferServerStart: true } : {}),
      ...(deps.journal ? { journal: deps.journal } : {}),
      ...(deps.readyTimeoutMs ? { readyTimeoutMs: deps.readyTimeoutMs } : {}),
      ...(deps.onStale ? { onStale: () => deps.onStale?.(request.repo, request.branch) } : {}),
    });
  } catch (cause) {
    if (cause instanceof SnapshotGoneError) return { kind: "noSnapshot" };
    throw cause;
  }

  // From here the Box exists and holds the owner's keys: any failure destroys it.
  const box: CrateBox = started.box;
  let registered = false;
  try {
    if (useDeviceLogin) {
      // T29: the Box is recorded before the login begins, so the cap counts it and the sweep
      // reaps an abandoned one. Its crate server starts only when the login completes.
      await deps.lifecycle.register(sessionId, box, {
        repo,
        branch: request.branch,
        holdsLogin: true,
        loginPending: true,
      });
      registered = true;
      const login = await (deps.beginLogin ?? beginCodexDeviceLogin)(box);
      return {
        kind: "deviceLogin",
        sessionId,
        boxId: box.id ?? "",
        workdir: keyParts.workdir,
        startedAt: (deps.now ?? Date.now)(),
        server: started.server,
        box,
        login,
      };
    }
    await deps.lifecycle.register(sessionId, box, {
      repo,
      branch: request.branch,
      server: started.server,
    });
    registered = true;
    deps.gateway.add(sessionId, {
      preview: () => box.preview(BOX_SERVER_PORT),
      headers: { [BOX_CREDENTIAL_HEADER]: credential },
    });
  } catch (cause) {
    await discardBox(deps, box, sessionId, registered);
    if (cause instanceof DeviceLoginError) {
      return { kind: "loginUnavailable", reason: cause.reason };
    }
    throw cause;
  }
  return {
    kind: "started",
    sessionId,
    workdir: keyParts.workdir,
    // register() throws for a Box without an id, so this is always set here.
    boxId: box.id ?? "",
    startedAt: (deps.now ?? Date.now)(),
  };
}
