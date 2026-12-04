import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthAdministrativeClientScopes } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import {
  BOX_CREDENTIAL_ENV,
  BOX_CREDENTIAL_HEADER,
  resolveBoxCredentialAuth,
} from "./BoxCredentialAuth.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";

const CREDENTIAL = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

const layerConfig = Layer.effect(
  ServerConfig.ServerConfig,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    return { ...config, port: 13_774 } satisfies ServerConfig.ServerConfig["Service"];
  }),
).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-box-credential-" })));

const layerAuth = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provide(layerConfig),
);

type HttpRequest = Parameters<
  EnvironmentAuth.EnvironmentAuth["Service"]["authenticateHttpRequest"]
>[0];
const request = (headers: Record<string, string>, url = "/"): HttpRequest =>
  ({ cookies: {}, headers: { host: "box.local", ...headers }, url }) as unknown as HttpRequest;

/** The server reads its environment when its layer is built, as a Box's server does at start. */
const withBoxEnv = <A, E, R>(value: string | undefined, body: Effect.Effect<A, E, R>) =>
  body.pipe(
    Effect.provide(
      layerAuth.pipe(
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: value === undefined ? {} : { [BOX_CREDENTIAL_ENV]: value },
            }),
          ),
        ),
      ),
    ),
  );

it.layer(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer))("box credential", (it) => {
  it.effect("is off without a credential, or with one that is too short", () =>
    Effect.sync(() => {
      expect(resolveBoxCredentialAuth(undefined)).toBeUndefined();
      expect(resolveBoxCredentialAuth("")).toBeUndefined();
      expect(resolveBoxCredentialAuth("short")).toBeUndefined();
      const auth = resolveBoxCredentialAuth(CREDENTIAL);
      expect(auth?.matches(CREDENTIAL)).toBe(true);
      expect(auth?.matches(`${CREDENTIAL}x`)).toBe(false);
      expect(auth?.matches("")).toBe(false);
    }),
  );

  it.effect("accepts the header as an owner session and issues WebSocket tickets for it", () =>
    withBoxEnv(
      CREDENTIAL,
      Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const session = yield* auth.authenticateHttpRequest(
          request({ [BOX_CREDENTIAL_HEADER]: CREDENTIAL }),
        );
        expect(session.scopes).toEqual(AuthAdministrativeClientScopes);
        expect(session.sessionId).toMatch(/^box-credential-/);
        const ticket = yield* auth.issueWebSocketTicket(session, { use: "rpc" });
        const upgraded = yield* auth.authenticateWebSocketUpgrade(
          request({}, `/ws?wsTicket=${Redacted.value(ticket.ticket)}`),
          "rpc",
        );
        expect(upgraded.sessionId).toBe(session.sessionId);
      }),
    ),
  );

  it.effect("refuses a wrong or missing header", () =>
    withBoxEnv(
      CREDENTIAL,
      Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const wrong = yield* Effect.flip(
          auth.authenticateHttpRequest(request({ [BOX_CREDENTIAL_HEADER]: `${CREDENTIAL}0` })),
        );
        expect(wrong._tag).toBe("ServerAuthMissingCredentialError");
        const missing = yield* Effect.flip(auth.authenticateHttpRequest(request({})));
        expect(missing._tag).toBe("ServerAuthMissingCredentialError");
      }),
    ),
  );

  it.effect("ignores the header on a normal server that has no credential set", () =>
    withBoxEnv(
      undefined,
      Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const failure = yield* Effect.flip(
          auth.authenticateHttpRequest(request({ [BOX_CREDENTIAL_HEADER]: CREDENTIAL })),
        );
        expect(failure._tag).toBe("ServerAuthMissingCredentialError");
      }),
    ),
  );
});
