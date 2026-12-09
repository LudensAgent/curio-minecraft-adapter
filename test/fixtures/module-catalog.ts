/**
 * Shared F6 module fixture: world identity, connection input and the trusted
 * L6 catalog identities the module binds to its builtin templates.
 */

import { readFileSync } from "node:fs";

import type { AdapterHostInput } from "@ludensagent/composition/adapter-module";
import type { BaseSkillImplementation } from "@ludensagent/execution/contracts";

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

interface BaseSkillEntry {
  readonly skillId: string;
  readonly bindingKey: string;
  readonly implementationId: string;
  readonly implementationVersion: string;
}

const manifest = JSON.parse(
  readFileSync(new URL("../../assets/ludens.game.json", import.meta.url), "utf8")
) as { assets: { skills: { base: BaseSkillEntry[] } } };

function identityOf(entry: BaseSkillEntry) {
  return {
    registrationId: `registration:${entry.skillId}`,
    providerRegistrationRevision: "revision-1",
    bindingKey: entry.bindingKey,
    implementationId: entry.implementationId,
    implementationVersion: entry.implementationVersion,
  };
}

const allIdentities = Object.fromEntries(
  manifest.assets.skills.base.map((entry) => [entry.skillId, identityOf(entry)])
) as Record<string, ReturnType<typeof identityOf>>;

export const MODULE_IDENTITIES = {
  dig: allIdentities["block.mine"]!,
  place: allIdentities["block.place"]!,
  step: allIdentities["move.step"]!,
  ...allIdentities,
};

export const MODULE_IMPLEMENTATIONS: readonly BaseSkillImplementation[] =
  Object.values(allIdentities).map((identity) => ({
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
