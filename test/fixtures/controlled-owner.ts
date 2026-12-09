/**
 * Test-only controlled owner exposing both public Adapter views.
 *
 * The Core view and the L4 view close over the same state object. This is a
 * fixture for contract wiring, not the production Minecraft owner: it never
 * opens a connection, performs game I/O, or invokes a Skill operation.
 */

import type { GameAdapterManifest, GameAdapterPort } from "@ludensagent/core/extensions";
import type {
  AdapterEnvironmentSnapshot,
  BaseImplementationIdentity,
  BaseSkillImplementation,
  SkillAdapterPort,
} from "@ludensagent/execution/contracts";

export const FIXTURE_MANIFEST: GameAdapterManifest = Object.freeze({
  adapterId: "minecraft-fixture",
  gameId: "minecraft",
  extensionVersion: "0.1.0",
  capabilities: [],
  eventTypes: [],
});

export const FIXTURE_IDENTITY: BaseImplementationIdentity = Object.freeze({
  registrationId: "base:minecraft.fixture/fixture.echo@1.0.0",
  providerRegistrationRevision: "sha256:fixture-registration-revision",
  bindingKey: "minecraft-fixture/base/echo",
  implementationId: "minecraft.base.echo",
  implementationVersion: "1.0.0",
});

export interface ControlledOwnerSnapshot {
  readonly phase: "idle" | "online" | "offline";
  readonly environmentRevision: string;
  readonly initializeCalls: number;
  readonly shutdownCalls: number;
  readonly connectionAttempts: number;
  readonly invokeCalls: number;
}

export interface ControlledOwner {
  readonly coreView: GameAdapterPort;
  readonly l4View: SkillAdapterPort;
  snapshot(): ControlledOwnerSnapshot;
}

export function createControlledOwner(): ControlledOwner {
  let phase: ControlledOwnerSnapshot["phase"] = "idle";
  let revision = 0;
  let initializeCalls = 0;
  let shutdownCalls = 0;
  let invokeCalls = 0;

  const environmentRevision = (): string => `fixture-env-${revision}-${phase}`;

  const implementation: BaseSkillImplementation = {
    identity: FIXTURE_IDENTITY,
    invoke: async (request) => {
      invokeCalls += 1;
      return {
        operationId: request.operationId,
        status: "completed",
        summary: "fixture echo completed without game I/O",
        observedAt: 0,
        evidence: [],
        consumedEffects: [],
        effectsKnown: true,
        output: request.inputs,
      };
    },
  };

  const coreView: GameAdapterPort = {
    manifest: FIXTURE_MANIFEST,
    initialize: async () => {
      initializeCalls += 1;
      phase = "online";
      revision += 1;
    },
    shutdown: async () => {
      shutdownCalls += 1;
      phase = "offline";
      revision += 1;
    },
  };

  const l4View: SkillAdapterPort = {
    binding: Object.freeze({ portId: "l4-fixture", scopeId: "scope-fixture" }),
    getEnvironment: async (signal?: AbortSignal): Promise<AdapterEnvironmentSnapshot> => {
      signal?.throwIfAborted();
      return {
        adapterId: FIXTURE_MANIFEST.adapterId,
        gameId: FIXTURE_MANIFEST.gameId,
        gameVersion: { scheme: "minecraft-java", value: "1.20.1" },
        environmentRevision: environmentRevision(),
        capabilities: [],
      };
    },
    getBaseImplementation: async (
      requested: BaseImplementationIdentity
    ): Promise<BaseSkillImplementation | null> => {
      const fields: readonly (keyof BaseImplementationIdentity)[] = [
        "registrationId",
        "providerRegistrationRevision",
        "bindingKey",
        "implementationId",
        "implementationVersion",
      ];
      const matches = fields.every((field) => requested[field] === FIXTURE_IDENTITY[field]);
      return matches ? implementation : null;
    },
  };

  return {
    coreView,
    l4View,
    snapshot: () => Object.freeze({
      phase,
      environmentRevision: environmentRevision(),
      initializeCalls,
      shutdownCalls,
      connectionAttempts: 0,
      invokeCalls,
    }),
  };
}
