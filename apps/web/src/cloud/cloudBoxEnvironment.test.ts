/**
 * T25b design (docs/crate/design/T25b-web-cloud-box.md): the registration of the gateway target
 * gets a test against the registry with a fake descriptor fetch.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts";
import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import type { ConnectionRegistration } from "@t3tools/client-runtime/connection";

import {
  CloudBoxEnvironmentError,
  makeRegisterCloudBoxEnvironment,
} from "./cloudBoxEnvironment";

const DESCRIPTOR: ExecutionEnvironmentDescriptor = {
  environmentId: "env-box-1" as ExecutionEnvironmentDescriptor["environmentId"],
  label: "box",
  platform: {
    os: "linux",
    arch: "x64",
  } as ExecutionEnvironmentDescriptor["platform"],
  serverVersion: "2026.6.0",
  capabilities: {} as ExecutionEnvironmentDescriptor["capabilities"],
};

const INPUT = {
  sessionId: "cs_abc123",
  label: "acme/app / main",
  primaryHttpBaseUrl: "http://127.0.0.1:3000",
  primaryWsBaseUrl: "ws://127.0.0.1:3000",
};

function makeFakeRegistry(
  registerImpl?: (
    registration: ConnectionRegistration,
  ) => Effect.Effect<boolean, CloudBoxEnvironmentError>,
) {
  const registrations: ConnectionRegistration[] = [];
  const layer = Layer.effect(
    EnvironmentRegistry.EnvironmentRegistry,
    Effect.succeed(
      EnvironmentRegistry.EnvironmentRegistry.of({
        register: (registration: ConnectionRegistration) =>
          registerImpl !== undefined
            ? registerImpl(registration)
            : Effect.sync(() => {
                registrations.push(registration);
                return true;
              }),
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
    ),
  );
  return { layer, registrations };
}

describe("makeRegisterCloudBoxEnvironment", () => {
  it.effect("registers a gateway target for the Box behind the Host's gateway", () =>
    Effect.gen(function* () {
      const { layer, registrations } = makeFakeRegistry();
      yield* Effect.gen(function* () {
        const result = yield* makeRegisterCloudBoxEnvironment(() =>
          Effect.succeed(DESCRIPTOR),
        )(INPUT);
        expect(result.environmentId).toBe("env-box-1");
        expect(registrations).toHaveLength(1);
        const registration = registrations[0];
        expect(registration?._tag).toBe("GatewayConnectionRegistration");
        if (registration?._tag !== "GatewayConnectionRegistration") return;
        expect(registration.target).toEqual({
          _tag: "GatewayConnectionTarget",
          environmentId: "env-box-1",
          label: "acme/app / main",
          httpBaseUrl: "http://127.0.0.1:3000/box/cs_abc123",
          wsBaseUrl: "ws://127.0.0.1:3000/box/cs_abc123",
        });
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("maps a failed descriptor fetch to the not-answering message", () =>
    Effect.gen(function* () {
      const { layer, registrations } = makeFakeRegistry();
      yield* Effect.gen(function* () {
        const error = yield* makeRegisterCloudBoxEnvironment(() =>
          Effect.fail(new CloudBoxEnvironmentError({ message: "The cloud box did not answer." })),
        )(INPUT).pipe(Effect.flip);
        expect(error).toBeInstanceOf(CloudBoxEnvironmentError);
        expect(error.message).toBe("The cloud box did not answer.");
        expect(registrations).toHaveLength(0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("maps a failed register to the could-not-connect message", () =>
    Effect.gen(function* () {
      const { layer } = makeFakeRegistry(() =>
        Effect.fail(new CloudBoxEnvironmentError({ message: "registry down" })),
      );
      yield* Effect.gen(function* () {
        const error = yield* makeRegisterCloudBoxEnvironment(() =>
          Effect.succeed(DESCRIPTOR),
        )(INPUT).pipe(Effect.flip);
        expect(error).toBeInstanceOf(CloudBoxEnvironmentError);
        expect(error.message).toBe("crate could not connect to the cloud box.");
      }).pipe(Effect.provide(layer));
    }),
  );
});
