import type {
  CloudBoxList,
  CloudCredentialSummary,
  CloudOpenaiLoginMethod,
  CloudProviderKeyName,
  CloudTokenScope,
  EnvironmentId,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { PlusIcon } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { T, useGT } from "gt-react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import {
  boxAgeText,
  boxCapText,
  cloudBoxRowStatus,
  cloudBoxStopMentionsLogin,
  endingText,
  TOKEN_SCOPE_KINDS,
  tokenFormProblem,
  tokenScopeFromForm,
  type TokenFormProblem,
  type TokenScopeKind,
} from "./CloudBoxSettings.logic";
import { SecretInput } from "./SecretInput";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";

// Values are secrets: failures stay inline and are not reported with the request.
const QUIET = { reportFailure: false, reportDefect: false } as const;

const PROVIDERS: ReadonlyArray<CloudProviderKeyName> = ["anthropic", "openai"];

export function CloudBoxSettingsPanel() {
  const setting = useSearchableSetting();
  const { environment } = useSettingsScope();
  const connected = environment?.connection.phase === "connected";
  return (
    <SettingsPageContainer>
      {connected ? (
        <CloudBoxKeys key={environment.environmentId} environmentId={environment.environmentId} />
      ) : (
        <SettingsSection {...setting("cloud-box-keys")}>
          <p className="px-4 py-3 text-sm text-muted-foreground">
            <T>Connect an environment to manage the keys its cloud boxes use.</T>
          </p>
        </SettingsSection>
      )}
    </SettingsPageContainer>
  );
}

function CloudBoxKeys({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const setting = useSearchableSetting();
  const gt = useGT();
  const canWrite = useAtomValue(
    serverEnvironment.cloudCredentialsSetProviderKey.permissionAtom(environmentId),
  );
  const loadSummary = useAtomCommand(serverEnvironment.cloudCredentialsSummary, QUIET);
  const [summary, setSummary] = useState<CloudCredentialSummary | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);

  const refresh = useCallback(async () => {
    const response = await loadSummary({ environmentId, input: {} });
    if (response._tag === "Success") {
      setSummary(response.value);
      setLoadFailed(false);
    } else {
      setLoadFailed(true);
    }
  }, [environmentId, loadSummary]);

  useEffect(() => {
    void refresh();
    // Load once per environment; later changes refresh after each save or remove.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [environmentId]);

  if (summary === null) {
    return (
      <SettingsSection {...setting("cloud-box-keys")}>
        <p className="px-4 py-3 text-sm text-muted-foreground">
          {loadFailed ? (
            <T>Could not load the saved keys from this environment.</T>
          ) : (
            <T>Loading saved keys.</T>
          )}
        </p>
        {loadFailed ? (
          <div className="px-4 pb-3">
            <Button size="xs" variant="outline" onClick={() => void refresh()}>
              <T>Try again</T>
            </Button>
          </div>
        ) : null}
      </SettingsSection>
    );
  }
  return (
    <>
      <SettingsSection {...setting("cloud-box-keys")}>
        {!canWrite ? (
          <p className="px-4 pt-3 text-xs text-muted-foreground">
            <T>You do not have permission to change these keys on this environment.</T>
          </p>
        ) : null}
        {PROVIDERS.map((provider) => (
          <ProviderKeyRow
            key={provider}
            environmentId={environmentId}
            provider={provider}
            saved={summary.providers.find((entry) => entry.name === provider)}
            canWrite={canWrite}
            onChanged={refresh}
          />
        ))}
        <OpenaiLoginRow
          environmentId={environmentId}
          method={summary.openaiLogin}
          canWrite={canWrite}
          onChanged={refresh}
        />
        <p className="px-4 py-3 text-xs text-muted-foreground">
          {gt("A saved key is never shown again. You can replace or remove it.")}
        </p>
      </SettingsSection>
      <TokensSection
        environmentId={environmentId}
        tokens={summary.tokens}
        canWrite={canWrite}
        onChanged={refresh}
      />
      <RunningBoxesSection environmentId={environmentId} canWrite={canWrite} />
    </>
  );
}

function providerLabel(provider: CloudProviderKeyName, gt: ReturnType<typeof useGT>): string {
  return provider === "anthropic" ? gt("Anthropic API key") : gt("OpenAI API key");
}

function loginMethodLabel(method: CloudOpenaiLoginMethod, gt: ReturnType<typeof useGT>): string {
  return method === "chatgpt" ? gt("ChatGPT account") : gt("API key");
}

/**
 * T29 (docs/crate/design/T29-subscription-login.md): how Codex gets its credentials. ChatGPT
 * asks for a device sign-in when a box starts; a saved OpenAI API key still wins while one is
 * saved (the server decides that).
 */
function OpenaiLoginRow(props: {
  readonly environmentId: EnvironmentId;
  readonly method: CloudOpenaiLoginMethod;
  readonly canWrite: boolean;
  readonly onChanged: () => Promise<void>;
}) {
  const gt = useGT();
  const setOpenaiLogin = useAtomCommand(serverEnvironment.cloudCredentialsSetOpenaiLogin, QUIET);
  const [failed, setFailed] = useState(false);
  return (
    <SettingsRow
      title={gt("Codex sign-in")}
      description={
        props.method === "chatgpt"
          ? gt(
              "Sign in with your ChatGPT account when a box starts. A saved OpenAI API key is used first while one is saved.",
            )
          : gt("Use a saved OpenAI API key.")
      }
      control={
        props.canWrite ? (
          <Select
            value={props.method}
            onValueChange={(next) => {
              void setOpenaiLogin({
                environmentId: props.environmentId,
                input: { method: next as CloudOpenaiLoginMethod },
              }).then(async (response) => {
                if (response._tag === "Success") {
                  setFailed(false);
                  await props.onChanged();
                } else {
                  setFailed(true);
                }
              });
            }}
          >
            <SelectTrigger size="sm" aria-label={gt("Codex sign-in")}>
              <SelectValue>{loginMethodLabel(props.method, gt)}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="start" alignItemWithTrigger={false}>
              <SelectItem value="apiKey">{gt("API key")}</SelectItem>
              <SelectItem value="chatgpt">{gt("ChatGPT account")}</SelectItem>
            </SelectPopup>
          </Select>
        ) : null
      }
    >
      {failed ? (
        <p className="pt-2 text-xs text-destructive" role="alert">
          <T>Could not change the sign-in method. Nothing was saved.</T>
        </p>
      ) : null}
    </SettingsRow>
  );
}

function ProviderKeyRow(props: {
  readonly environmentId: EnvironmentId;
  readonly provider: CloudProviderKeyName;
  readonly saved: CloudCredentialSummary["providers"][number] | undefined;
  readonly canWrite: boolean;
  readonly onChanged: () => Promise<void>;
}) {
  const gt = useGT();
  const setKey = useAtomCommand(serverEnvironment.cloudCredentialsSetProviderKey, QUIET);
  const removeKey = useAtomCommand(serverEnvironment.cloudCredentialsRemoveProviderKey, QUIET);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const ending = endingText(props.saved?.last4);

  const save = async () => {
    setBusy(true);
    setFailed(false);
    const response = await setKey({
      environmentId: props.environmentId,
      input: { provider: props.provider, value: draft },
    });
    // The value leaves the page whether or not the save worked.
    setDraft("");
    if (response._tag === "Success") {
      setEditing(false);
      await props.onChanged();
    } else {
      setFailed(true);
    }
    setBusy(false);
  };
  const remove = async () => {
    setBusy(true);
    setFailed(false);
    const response = await removeKey({
      environmentId: props.environmentId,
      input: { provider: props.provider },
    });
    if (response._tag === "Success") await props.onChanged();
    else setFailed(true);
    setBusy(false);
  };

  return (
    <SettingsRow
      title={providerLabel(props.provider, gt)}
      description={
        props.saved === undefined
          ? gt("Not set")
          : ending === null
            ? gt("Saved")
            : gt("Saved, ending {ending}", { ending })
      }
      control={
        props.canWrite ? (
          editing ? (
            <div className="flex items-center gap-2">
              <SecretInput
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                aria-label={providerLabel(props.provider, gt)}
                placeholder={gt("Paste the key")}
                className="w-56"
              />
              <Button size="xs" disabled={busy || draft.trim() === ""} onClick={() => void save()}>
                <T>Save</T>
              </Button>
              <Button
                size="xs"
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  setDraft("");
                  setEditing(false);
                  setFailed(false);
                }}
              >
                <T>Cancel</T>
              </Button>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <Button size="xs" variant="outline" onClick={() => setEditing(true)}>
                {props.saved === undefined ? <T>Set</T> : <T>Replace</T>}
              </Button>
              {props.saved !== undefined ? (
                <Button size="xs" variant="ghost" disabled={busy} onClick={() => void remove()}>
                  <T>Remove</T>
                </Button>
              ) : null}
            </div>
          )
        ) : null
      }
    >
      {failed ? (
        <p className="pt-2 text-xs text-destructive" role="alert">
          <T>Could not change this key. Nothing was saved.</T>
        </p>
      ) : null}
    </SettingsRow>
  );
}

function scopeLabel(scope: CloudTokenScope, gt: ReturnType<typeof useGT>): string {
  switch (scope.kind) {
    case "private":
      return gt("Private repositories");
    case "public":
      return gt("Public repositories");
    case "all":
      return gt("All repositories");
    case "repos":
      return gt("Only {repos}", { repos: scope.repos.join(", ") });
  }
}

function scopeKindLabel(kind: TokenScopeKind, gt: ReturnType<typeof useGT>): string {
  switch (kind) {
    case "private":
      return gt("Private repositories");
    case "public":
      return gt("Public repositories");
    case "all":
      return gt("All repositories");
    case "repos":
      return gt("Specific repositories");
  }
}

function problemText(problem: TokenFormProblem, gt: ReturnType<typeof useGT>): string {
  switch (problem) {
    case "label":
      return gt("Give the token a name.");
    case "value":
      return gt("Paste the token.");
    case "repos":
      return gt("List at least one repository.");
    case "repo-format":
      return gt("Write each repository as owner/name.");
  }
}

function TokensSection(props: {
  readonly environmentId: EnvironmentId;
  readonly tokens: CloudCredentialSummary["tokens"];
  readonly canWrite: boolean;
  readonly onChanged: () => Promise<void>;
}) {
  const setting = useSearchableSetting();
  const gt = useGT();
  const removeToken = useAtomCommand(serverEnvironment.cloudCredentialsRemoveToken, QUIET);
  const [adding, setAdding] = useState(false);
  const [removeFailed, setRemoveFailed] = useState(false);
  return (
    <SettingsSection
      {...setting("cloud-box-tokens")}
      headerAction={
        props.canWrite && !adding ? (
          <Button size="xs" variant="outline" onClick={() => setAdding(true)}>
            <PlusIcon className="size-3" aria-hidden />
            <T>Add token</T>
          </Button>
        ) : null
      }
    >
      {props.tokens.length === 0 && !adding ? (
        <SettingsRow
          title={gt("No GitHub tokens saved.")}
          description={gt(
            "A cloud box uses the token whose scope fits the repository, the most specific first.",
          )}
        />
      ) : null}
      {props.tokens.map((token) => {
        const ending = endingText(token.last4);
        return (
          <SettingsRow
            key={token.id}
            title={<span className="min-w-0 wrap-anywhere">{token.label}</span>}
            description={
              ending === null
                ? scopeLabel(token.scope, gt)
                : gt("{scope}, ending {ending}", { scope: scopeLabel(token.scope, gt), ending })
            }
            control={
              props.canWrite ? (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    setRemoveFailed(false);
                    void removeToken({
                      environmentId: props.environmentId,
                      input: { id: token.id },
                    }).then(async (response) => {
                      if (response._tag === "Success") await props.onChanged();
                      else setRemoveFailed(true);
                    });
                  }}
                >
                  <T>Remove</T>
                </Button>
              ) : null
            }
          />
        );
      })}
      {removeFailed ? (
        <p className="px-4 py-2 text-xs text-destructive" role="alert">
          <T>Could not remove that token.</T>
        </p>
      ) : null}
      {adding ? (
        <AddTokenForm
          environmentId={props.environmentId}
          onDone={async (saved) => {
            setAdding(false);
            if (saved) await props.onChanged();
          }}
        />
      ) : null}
    </SettingsSection>
  );
}

function AddTokenForm(props: {
  readonly environmentId: EnvironmentId;
  readonly onDone: (saved: boolean) => Promise<void>;
}) {
  const gt = useGT();
  const saveToken = useAtomCommand(serverEnvironment.cloudCredentialsSaveToken, QUIET);
  const [label, setLabel] = useState("");
  const [value, setValue] = useState("");
  const [scopeKind, setScopeKind] = useState<TokenScopeKind>("private");
  const [repoText, setRepoText] = useState("");
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const problem = tokenFormProblem({ label, value, scopeKind, repoText });

  const submit = async () => {
    setTouched(true);
    if (problem !== null) return;
    setBusy(true);
    setFailed(false);
    const response = await saveToken({
      environmentId: props.environmentId,
      input: {
        label: label.trim(),
        scope: tokenScopeFromForm(scopeKind, repoText),
        value,
      },
    });
    // The value leaves the page whether or not the save worked.
    setValue("");
    setBusy(false);
    if (response._tag === "Success") await props.onDone(true);
    else setFailed(true);
  };

  return (
    <div className="flex flex-col gap-3 px-4 py-3">
      <label className="flex flex-col gap-1 text-sm">
        <span>{gt("Name")}</span>
        <Input
          value={label}
          onChange={(event) => setLabel(event.target.value)}
          placeholder={gt("For example, work repos")}
        />
      </label>
      <label className="flex flex-col gap-1 text-sm">
        <span>{gt("GitHub token")}</span>
        <SecretInput
          value={value}
          onChange={(event) => setValue(event.target.value)}
          placeholder={gt("Paste the token")}
        />
      </label>
      <div className="flex flex-col gap-1 text-sm">
        <span>{gt("Use it for")}</span>
        <Select value={scopeKind} onValueChange={(next) => setScopeKind(next as TokenScopeKind)}>
          <SelectTrigger size="sm" aria-label={gt("Use it for")}>
            <SelectValue>{scopeKindLabel(scopeKind, gt)}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="start" alignItemWithTrigger={false}>
            {TOKEN_SCOPE_KINDS.map((kind) => (
              <SelectItem key={kind} value={kind}>
                {scopeKindLabel(kind, gt)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
      {scopeKind === "repos" ? (
        <label className="flex flex-col gap-1 text-sm">
          <span>{gt("Repositories, one per line")}</span>
          <Textarea
            value={repoText}
            onChange={(event) => setRepoText(event.target.value)}
            placeholder="owner/name"
            rows={3}
          />
        </label>
      ) : null}
      {touched && problem !== null ? (
        <p className="text-xs text-destructive" role="alert">
          {problemText(problem, gt)}
        </p>
      ) : null}
      {failed ? (
        <p className="text-xs text-destructive" role="alert">
          <T>Could not save the token. Nothing was saved.</T>
        </p>
      ) : null}
      <div className="flex gap-2">
        <Button size="xs" disabled={busy} onClick={() => void submit()}>
          <T>Save token</T>
        </Button>
        <Button
          size="xs"
          variant="ghost"
          disabled={busy}
          onClick={() => {
            setValue("");
            void props.onDone(false);
          }}
        >
          <T>Cancel</T>
        </Button>
      </div>
    </div>
  );
}

function RunningBoxesSection(props: {
  readonly environmentId: EnvironmentId;
  readonly canWrite: boolean;
}) {
  const setting = useSearchableSetting();
  const gt = useGT();
  const loadList = useAtomCommand(serverEnvironment.cloudSessionsList, QUIET);
  const stopBox = useAtomCommand(serverEnvironment.cloudSessionsStop, QUIET);
  const [list, setList] = useState<CloudBoxList | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [stopping, setStopping] = useState<string | null>(null);
  const [stopFailed, setStopFailed] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const response = await loadList({ environmentId: props.environmentId, input: {} });
    if (response._tag === "Success") {
      setList(response.value);
      setLoadFailed(false);
    } else {
      setLoadFailed(true);
    }
  }, [props.environmentId, loadList]);

  useEffect(() => {
    void refresh();
    // Load once per environment; the list refreshes after a stop and on request.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [props.environmentId]);

  const stop = async (sessionId: string) => {
    setStopping(sessionId);
    setStopFailed(null);
    const response = await stopBox({ environmentId: props.environmentId, input: { sessionId } });
    if (response._tag !== "Success") setStopFailed(sessionId);
    setConfirming(null);
    setStopping(null);
    // A failed stop leaves the Box listed; read the list again either way.
    await refresh();
  };

  const statusLabel = (box: CloudBoxList["boxes"][number]) => {
    switch (cloudBoxRowStatus(box)) {
      case "running":
        return gt("Running");
      case "running-signed-in":
        return gt("Running, signed in with ChatGPT");
      case "paused":
        return gt("Paused");
      case "waiting-for-login":
        return gt("Waiting for sign-in");
      case "unknown":
        return gt("Status unknown");
    }
  };

  const cap = list === null ? null : boxCapText(list);
  return (
    <SettingsSection {...setting("cloud-box-running")}>
      {list === null ? (
        <p className="px-4 py-3 text-sm text-muted-foreground">
          {loadFailed ? (
            <T>Could not load the running boxes from this environment.</T>
          ) : (
            <T>Loading running boxes.</T>
          )}
        </p>
      ) : list.boxes.length === 0 ? (
        <p className="px-4 py-3 text-sm text-muted-foreground">
          <T>No cloud boxes are running.</T>
        </p>
      ) : (
        list.boxes.map((box) => (
          <SettingsRow
            key={box.sessionId}
            title={`${box.repo} (${box.branch})`}
            description={gt("{status}, up {age}", {
              status: statusLabel(box),
              age: boxAgeText(box.startedAt, Date.now()),
            })}
            control={
              props.canWrite ? (
                confirming === box.sessionId ? (
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-muted-foreground">
                      {cloudBoxStopMentionsLogin(box) ? (
                        <T>
                          Delete this box? Anything running in it is lost. Afterwards, disconnect
                          this session in ChatGPT settings, Security.
                        </T>
                      ) : (
                        <T>Delete this box? Anything running in it is lost.</T>
                      )}
                    </span>
                    <Button
                      size="xs"
                      variant="destructive"
                      disabled={stopping !== null}
                      onClick={() => void stop(box.sessionId)}
                    >
                      <T>Yes, stop it</T>
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={stopping !== null}
                      onClick={() => setConfirming(null)}
                    >
                      <T>Cancel</T>
                    </Button>
                  </div>
                ) : (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={stopping !== null}
                    onClick={() => {
                      setStopFailed(null);
                      setConfirming(box.sessionId);
                    }}
                  >
                    <T>Stop</T>
                  </Button>
                )
              ) : null
            }
          >
            {stopFailed === box.sessionId ? (
              <p className="pt-2 text-xs text-destructive" role="alert">
                <T>Could not stop this box. It is still listed, so you can try again.</T>
              </p>
            ) : null}
          </SettingsRow>
        ))
      )}
      {cap !== null ? (
        <p className="px-4 py-3 text-xs text-muted-foreground">
          {cap.atCap
            ? gt(
                "{running} of {cap} boxes are running. New cloud boxes are refused until one stops.",
                {
                  running: cap.running,
                  cap: cap.cap,
                },
              )
            : gt("{running} of {cap} boxes are running. Paused boxes are not counted.", {
                running: cap.running,
                cap: cap.cap,
              })}
        </p>
      ) : null}
      <div className="px-4 pb-3">
        <Button size="xs" variant="outline" onClick={() => void refresh()}>
          <T>Refresh</T>
        </Button>
      </div>
    </SettingsSection>
  );
}
