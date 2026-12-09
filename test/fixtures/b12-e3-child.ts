/**
 * B12 E3 child process.
 *
 * `prepare` registers a Base Skill in a file-backed L6 registry, runs one
 * bounded B05 operation through the durable adapter ledger and writes the
 * exact identity/operation artifact. `restore` opens the same files in a new
 * process, reads the exact registration and operation result and never invokes
 * the game again.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  createSkillRegistry,
  type RegistryContext,
  type SkillRegistry,
} from "@ludensagent/capabilities/registry";
import { createFileRegistryStore } from "@ludensagent/capabilities/storage/file-store";

import {
  applyMinecraftBaseRegistrations,
  createMinecraftBaseImplementations,
  createMinecraftBaseTemplates,
  minecraftBaseDefinitionIdentity,
  planMinecraftBaseBindings,
  planMinecraftBaseRegistrations,
  type MinecraftBaseBinding,
  type MinecraftBaseTemplate,
  type MinecraftBaseTemplateBody,
  type ParsedMinecraftBaseDeclaration,
} from "../../src/base/index.ts";
import type { MinecraftActionPort } from "../../src/actions/types.ts";
import {
  block,
  createActionAdapter,
  createActionTransport,
  startActionAdapter,
} from "./action-owner.ts";
import { readBaseAssets } from "./base-assets.ts";

const WORLD = {
  worldIdentity: "world.b12-e3",
  worldGeneration: "gen-b12-e3",
} as const;
const BINDING = { portId: "port.b12.e3", scopeId: "scope.b12.e3" } as const;
const EXPLICIT_OPERATION_ID = "op-b12-e3-mine";

const context: RegistryContext = {
  actorId: "installer",
  source: "b12-e3",
  permissions: [
    "registry.read",
    "registry.base.register",
    "registry.evidence.validation",
  ],
  providerId: "provider.minecraft",
};

interface Artifact {
  readonly operationId: string;
  readonly identity: {
    readonly registrationId: string;
    readonly providerRegistrationRevision: string;
    readonly bindingKey: string;
    readonly implementationId: string;
    readonly implementationVersion: string;
  };
  readonly ref: {
    readonly namespace: string;
    readonly skillId: string;
    readonly version: string;
    readonly contentHash: string;
  };
  readonly resultStatus: string;
  readonly consumed: readonly { readonly effectKey: string; readonly amount: number }[];
}

function argument(name: string): string {
  const index = process.argv.indexOf(name);
  const value = index === -1 ? undefined : process.argv[index + 1];
  if (value === undefined || value.length === 0) {
    throw new Error(`${name} is required`);
  }
  return value;
}

async function openRegistry(
  filePath: string
): Promise<{ registry: SkillRegistry; declarations: readonly ParsedMinecraftBaseDeclaration[] }> {
  const { declarations } = await readBaseAssets();
  let id = 0;
  const registry = createSkillRegistry({
    store: createFileRegistryStore({ filePath }),
    clock: () => "2026-11-19T00:00:00.000Z",
    idFactory: () => `id-${(id += 1)}`,
  });
  await registry.open();
  return { registry, declarations };
}

async function bindingsFrom(
  registry: SkillRegistry,
  declarations: readonly ParsedMinecraftBaseDeclaration[],
  templates: readonly MinecraftBaseTemplate[],
  skillId: string
): Promise<readonly MinecraftBaseBinding[]> {
  const declaration = declarations.find(
    (entry) => entry.definition.skillId === skillId
  );
  if (declaration === undefined) throw new Error(`missing declaration ${skillId}`);
  const identity = minecraftBaseDefinitionIdentity(declaration);
  const view = await registry.getExact(identity.ref, context);
  if (view.baseRegistration === null) {
    throw new Error(`no base registration for ${skillId}`);
  }
  return planMinecraftBaseBindings({
    providerId: context.providerId!,
    declarations: [declaration],
    registrations: [view.baseRegistration],
    templates,
  });
}

async function prepare(root: string): Promise<void> {
  await mkdir(root, { recursive: true });
  const { registry, declarations } = await openRegistry(
    join(root, "registry.json")
  );
  try {
    const plan = await planMinecraftBaseRegistrations({
      registry,
      context,
      declarations,
    });
    await applyMinecraftBaseRegistrations({
      registry,
      context,
      plan,
      mutationIdFor: (declaration) =>
        `register:${declaration.definition.skillId}@${declaration.definition.version}`,
    });

    let actions: MinecraftActionPort | null = null;
    const forward: MinecraftBaseTemplateBody = {
      actions: {
        mineCell: (request) => actions!.mineCell(request),
        placeCell: (request) => actions!.placeCell(request),
        moveStep: (request) => actions!.moveStep(request),
      },
    };
    const templates = createMinecraftBaseTemplates(forward);
    const bindings = await bindingsFrom(
      registry,
      declarations,
      templates,
      "block.mine"
    );
    const transport = createActionTransport({
      blocks: [block("dirt", { x: 2, y: 64, z: 0 })],
    });
    const adapter = createActionAdapter(transport, {
      worldIdentity: WORLD.worldIdentity,
      worldGeneration: WORLD.worldGeneration,
      operationLedger: {
        directory: join(root, "operations"),
        effectLimits: [{ effectKey: "block:edit", amount: 4 }],
      },
      baseImplementations: createMinecraftBaseImplementations(bindings),
    });
    await startActionAdapter(adapter, transport);
    actions = adapter.actions;
    try {
      const port = adapter.getSkillAdapterPort(BINDING);
      const implementation = await port.getBaseImplementation(
        bindings[0]!.identity
      );
      if (implementation === null) throw new Error("implementation unavailable");
      const result = await implementation.invoke({
        operationId: EXPLICIT_OPERATION_ID,
        implementation: bindings[0]!.identity,
        inputs: { position: { x: 2, y: 64, z: 0 }, expectedBlock: "dirt" },
        reservedEffects: [{ effectKey: "block:edit", amount: 1 }],
      });
      const artifact: Artifact = {
        operationId: result.operationId,
        identity: bindings[0]!.identity,
        ref: bindings[0]!.registration.ref,
        resultStatus: result.status,
        consumed: result.consumedEffects,
      };
      await writeFile(
        join(root, "artifact.json"),
        `${JSON.stringify(artifact, null, 2)}\n`
      );
    } finally {
      await adapter.shutdown();
    }
  } finally {
    await registry.close();
  }
  console.log("prepared");
}

async function restore(root: string): Promise<void> {
  const artifact = JSON.parse(
    await readFile(join(root, "artifact.json"), "utf8")
  ) as Artifact;
  const { registry, declarations } = await openRegistry(
    join(root, "registry.json")
  );
  try {
    const identity = minecraftBaseDefinitionIdentity(
      declarations.find(
        (declaration) => declaration.definition.skillId === "block.mine"
      )!
    );
    const view = await registry.getExact(identity.ref, context);

    let actions: MinecraftActionPort | null = null;
    const forward: MinecraftBaseTemplateBody = {
      actions: {
        mineCell: (request) => actions!.mineCell(request),
        placeCell: (request) => actions!.placeCell(request),
        moveStep: (request) => actions!.moveStep(request),
      },
    };
    const templates = createMinecraftBaseTemplates(forward);
    const bindings = await bindingsFrom(
      registry,
      declarations,
      templates,
      "block.mine"
    );
    const transport = createActionTransport();
    const adapter = createActionAdapter(transport, {
      worldIdentity: WORLD.worldIdentity,
      worldGeneration: WORLD.worldGeneration,
      operationLedger: { directory: join(root, "operations") },
      baseImplementations: createMinecraftBaseImplementations(bindings),
    });
    const bot = await startActionAdapter(adapter, transport);
    actions = adapter.actions;
    try {
      const port = adapter.getSkillAdapterPort(BINDING);
      const lookup = await port.getOperationStatus?.(artifact.operationId);
      const implementation = await port.getBaseImplementation(
        artifact.identity
      );
      console.log(
        JSON.stringify({
          registrationStatus: view.baseRegistration?.status ?? null,
          registrationMatches:
            view.baseRegistration?.registrationId ===
              artifact.identity.registrationId &&
            view.baseRegistration?.providerRegistrationRevision ===
              artifact.identity.providerRegistrationRevision &&
            view.baseRegistration?.ref.contentHash === artifact.ref.contentHash,
          lookupStatus: lookup?.status ?? null,
          resultStatus: lookup?.result?.status ?? null,
          consumed: lookup?.result?.consumedEffects ?? [],
          implementationAvailable: implementation !== null,
          digCalls: bot.calls.filter((call) => call.method === "dig").length,
        })
      );
    } finally {
      await adapter.shutdown();
    }
  } finally {
    await registry.close();
  }
}

async function main(): Promise<void> {
  const mode = argument("--mode");
  const root = argument("--root");
  if (mode === "prepare") return prepare(root);
  if (mode === "restore") return restore(root);
  throw new Error(`unknown mode ${mode}`);
}

await main();
