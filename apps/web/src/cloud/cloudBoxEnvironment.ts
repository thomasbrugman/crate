/**
 * T25b (docs/crate/design/T25b-web-cloud-box.md, point 4): after the Host started a cloud Box,
 * its crate server sits behind the Host's gateway at /box/<sessionId>/. Fetch its descriptor
 * through the gateway and register it as an environment. The client holds no Box secret: the
 * browser's session cookie authenticates to the gateway, which adds the Box credential.
 */
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

import type { EnvironmentId, ExecutionEnvironmentDescriptor } from "@t3tools/contracts";
import {
  EnvironmentRegistry,
  GatewayConnectionRegistration,
  GatewayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { fetchRemoteEnvironmentDescriptor } from "@t3tools/client-runtime/environment";
import { createRuntimeCommand } from "@t3tools/client-runtime/state/runtime";

import { connectionAtomRuntime } from "../connection/runtime";
import { m } from "../i18n/messages";

export class CloudBoxEnvironmentError extends Schema.TaggedError<CloudBoxEnvironmentError>()(
  "CloudBoxEnvironmentError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface RegisterCloudBoxEnvironmentInput {
  readonly sessionId: string;
  readonly label: string;
  readonly primaryHttpBaseUrl: string;
  readonly primaryWsBaseUrl: string;
}

type FetchDescriptor = (
  httpBaseUrl: string,
) => Effect.Effect<ExecutionEnvironmentDescriptor, CloudBoxEnvironmentError>;

const defaultFetchDescriptor: FetchDescriptor = (httpBaseUrl) =>
  fetchRemoteEnvironmentDescriptor({ httpBaseUrl }).pipe(
    Effect.mapError(
      (cause) =>
        new CloudBoxEnvironmentError({
          message: m(msg("The cloud box did not answer.")),
          cause,
        }),
    ),
    Effect.provide(FetchHttpClient.layer),
  );

/** Injectable descriptor fetch, so the registration is tested against the registry without HTTP. */
export const makeRegisterCloudBoxEnvironment = (fetchDescriptor: FetchDescriptor) =>
  Effect.fn("web.cloud.registerCloudBoxEnvironment")(function* (
    input: RegisterCloudBoxEnvironmentInput,
  ) {
    const httpBaseUrl = `${input.primaryHttpBaseUrl}/box/${input.sessionId}`;
    const wsBaseUrl = `${input.primaryWsBaseUrl}/box/${input.sessionId}`;
    const descriptor = yield* fetchDescriptor(httpBaseUrl);
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    yield* registry
      .register(
        new GatewayConnectionRegistration({
          target: new GatewayConnectionTarget({
            environmentId: descriptor.environmentId,
            label: input.label,
            httpBaseUrl,
            wsBaseUrl,
          }),
        }),
      )
      .pipe(
        Effect.mapError(
          (cause) =>
            new CloudBoxEnvironmentError({
              message: m(msg("crate could not connect to the cloud box.")),
              cause,
            }),
        ),
      );
    return { environmentId: descriptor.environmentId as EnvironmentId };
  });

const registerCloudBoxEnvironmentEffect = makeRegisterCloudBoxEnvironment(defaultFetchDescriptor);

export const registerCloudBoxEnvironment = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:cloud:register-cloud-box-environment",
  execute: (input: RegisterCloudBoxEnvironmentInput) => registerCloudBoxEnvironmentEffect(input),
});
