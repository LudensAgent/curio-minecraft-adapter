/**
 * Shared F6 module fixture: world identity, connection input and the trusted
 * L6 catalog identities the module binds to its builtin templates.
 */

import type { AdapterHostInput } from "@ludens/composition/adapter-module";
import type { BaseSkillImplementation } from "@ludens/execution/contracts";

import type { ActionTransport } from "./action-owner.ts";

export const MODULE_WORLD = {
  worldKey: "minecraft-main",
  worldId: "minecraft-main",
  generation: "generation-1",
};

export const MODULE_CONNECTION = {
  host: "127.0.0.1",
  port: 25565,
  username: "Ludens",
  version: "1.20.1",
};

export const MODULE_IDENTITIES = {
  dig: {
    registrationId: "registration:block.mine",
    providerRegistrationRevision: "revision-1",
    bindingKey: "minecraft-mineflayer/base/dig_block",
    implementationId: "minecraft.base.dig_block",
    implementationVersion: "1.0.0",
  },
  place: {
    registrationId: "registration:block.place",
    providerRegistrationRevision: "revision-1",
    bindingKey: "minecraft-mineflayer/base/place_block",
    implementationId: "minecraft.base.place_block",
    implementationVersion: "1.0.0",
  },
  step: {
    registrationId: "registration:move.step",
    providerRegistrationRevision: "revision-1",
    bindingKey: "minecraft-mineflayer/base/step",
    implementationId: "minecraft.base.step",
    implementationVersion: "1.0.0",
  },
} as const;

export const MODULE_IMPLEMENTATIONS: readonly BaseSkillImplementation[] =
  Object.values(MODULE_IDENTITIES).map((identity) => ({
    identity,
    async invoke() {
      throw new Error(
        "the host binds behavior; the catalog placeholder never runs"
      );
    },
  }));

export async function moduleHostInput(
  directory: string,
  transport: ActionTransport
): Promise<AdapterHostInput> {
  return {
    connection: MODULE_CONNECTION,
    dataDir: directory,
    worldIdentity: MODULE_WORLD,
    baseImplementations: { entries: MODULE_IMPLEMENTATIONS },
    clock: () => 1_700_000_000_000 + transport.bots.length,
  };
}
