/**
 * E2 composition check: the real Minecraft Host and module assembly feed the
 * real Ludens Session runtime. A controlled transport replaces the server.
 *
 * This covers the production composition seams: the adapter-reported observed
 * dimension resolves the P7 spatial provider, visibility scanning writes
 * through the real B08 owner, fresh entities/sounds reach the actual
 * ModelRequest once per Run, and a P5 event wakeup receives the same bounded
 * dynamic evidence.
 */

import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { L3SpatialEnvironmentIdentity } from "@ludensagent/core/extensions";
import type { ContractDefinition } from "@ludensagent/capabilities/validation/contracts";
import {
  buildReasoningProfiles,
  DEFAULT_DELIBERATE_REASONING_TEMPLATE,
  DEFAULT_FAST_REASONING_TEMPLATE,
} from "@ludensagent/core/reasoning";
import type { ModelProvider } from "@ludensagent/core/providers";
import type { ModelRequest, ModelResponse } from "@ludensagent/core/protocol";
import { createLeaseManager } from "@ludensagent/composition/lease";
import { createCompositionPrompts } from "@ludensagent/composition/prompts";
import { deriveEnvironmentBindingId } from "@ludensagent/composition/events";
import { createSessionRuntime } from "@ludensagent/composition/session-runtime";
import { createDeploymentStores } from "@ludensagent/composition/stores";

import {
  createMinecraftAdapterModule,
  MINECRAFT_ADAPTER_ID,
  type MinecraftAdapterHost,
} from "../src/module.ts";
import { readSpatialVisionCell } from "../src/spatial/memory.ts";
import type { MinecraftSpatialMemory } from "../src/spatial/index.ts";
import {
  createActionTransport,
  type ActionTransport,
} from "./fixtures/action-owner.ts";
import {
  MODULE_CONNECTION,
  MODULE_IMPLEMENTATIONS,
  MODULE_WORLD,
} from "./fixtures/module-catalog.ts";

const WORLD = { ...MODULE_WORLD };
const PACKAGE_ID = "ludens.minecraft.java";
const NAMESPACE = "minecraft.java";
const BINDING = { portId: "minecraft-port", scopeId: WORLD.worldKey };

const AIR = (x: number, y: number, z: number) => ({
  name: "air",
  position: { x, y, z },
  stateId: 0,
  diggable: false,
  boundingBox: "empty" as const,
  props: {},
  shapes: [] as const,
});
const WALL = (x: number, y: number, z: number) => ({
  name: "stone",
  position: { x, y, z },
  stateId: 1,
  diggable: true,
  boundingBox: "block" as const,
  props: {},
  shapes: [[0, 0, 0, 1, 1, 1]] as const,
});

function transport(): ActionTransport {
  // A small loaded air volume keeps both rays deterministic: the visibility
  // ray hits the single wall, while the entity ray passes beside it.
  const blocks: (ReturnType<typeof AIR> | ReturnType<typeof WALL>)[] = [];
  for (let x = -1; x <= 7; x += 1) {
    for (let y = 62; y <= 66; y += 1) {
      for (let z = -7; z <= 7; z += 1) {
        blocks.push(AIR(x, y, z));
      }
    }
  }
  blocks.push(WALL(0, 64, -1));
  return createActionTransport({
    position: { x: 0.5, y: 63, z: 0.5 },
    minY: -64,
    height: 384,
    dimension: "overworld",
    blocks,
    entities: [
      {
        id: 2,
        name: "cow",
        type: "animal",
        isValid: true,
        // Beside the single wall block, so the wall does not occlude it.
        position: { x: 5.5, y: 64, z: -5 },
        width: 0.9,
        height: 1.4,
      },
    ],
  });
}

async function waitFor(
  predicate: () => boolean,
  label: string,
  attempts = 800
): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function textOf(request: ModelRequest): string {
  return JSON.stringify(request.messages);
}

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

async function loadContracts(): Promise<ContractDefinition[]> {
  const directory = new URL(
    "../assets/contracts/minecraft-java-1.20.1/",
    import.meta.url
  );
  const files = (await readdir(directory)).filter((name) =>
    name.endsWith(".contract.json")
  );
  return Promise.all(
    files.map(
      async (name) =>
        JSON.parse(
          await readFile(new URL(name, directory), "utf8")
        ) as ContractDefinition
    )
  );
}

function responses(): ModelResponse[] {
  return [
    {
      finishReason: "tool_calls",
      toolCalls: [
        {
          id: "call-spatial",
          name: "resource__query",
          arguments: { source: "spatial", query: "overview", limit: 8 },
        },
      ],
      metadata: { providerId: "fake", model: "fast-model" },
    },
    {
      finishReason: "stop",
      content: "described",
      metadata: { providerId: "fake", model: "fast-model" },
    },
    {
      finishReason: "stop",
      content: "woke",
      metadata: { providerId: "fake", model: "fast-model" },
    },
  ];
}

function modelProvider(requests: ModelRequest[]): ModelProvider {
  const queue = responses();
  return {
    id: "fake",
    async generate(request) {
      requests.push(request);
      const next = queue.shift();
      if (next === undefined) {
        throw new Error("unexpected model call");
      }
      return next;
    },
  };
}

test("the production composition receives fresh Minecraft evidence and P7 voxels", async () => {
  const directory = await mkdtemp(join(tmpdir(), "minecraft-ludens-e2-"));
  const stores = await createDeploymentStores({ dataDir: directory });
  const run = transport();
  const module = createMinecraftAdapterModule({
    createBot: run.createBot,
    spatial: true,
    visibility: {
      scan: {
        gridColumns: 1,
        gridRows: 1,
        maxPlannedRays: 1,
        maxDistance: 8,
        sliceBudgetMs: 50,
        softDeadlineMs: 1_000,
      },
      schedule: {
        coalesceWindowMs: 10,
        minScanIntervalMs: 20,
        idleRescanMs: 5_000,
        translationThreshold: 1,
        angleThresholdDegrees: 12,
      },
      writeBatchSize: 8,
      maxAirUpdates: 4,
    },
    entities: {
      scan: {
        maxDistance: 80,
        maxRays: 8,
        maxCandidates: 4,
        maxDdaSteps: 1_024,
        softDeadlineMs: 200,
      },
      schedule: {
        coalesceWindowMs: 10,
        minScanIntervalMs: 20,
        idleRescanMs: 50,
      },
      validityMs: 10_000,
    },
    sound: {
      buffer: { capacity: 8, validForMs: 10_000, dedupeWindowMs: 100 },
    },
    // The bounded window covers the measured wall cell and nothing outside
    // the trusted test area.
    spatialReadWindow: { min: [-4, 60, -4], max: [4, 70, 4] },
  });
  const host = (await module.createHost({
    connection: MODULE_CONNECTION,
    dataDir: join(directory, "adapter"),
    worldIdentity: WORLD,
    baseImplementations: { entries: MODULE_IMPLEMENTATIONS },
    clock: () => Date.now(),
  })) as MinecraftAdapterHost;
  const environment: L3SpatialEnvironmentIdentity = {
    packageId: PACKAGE_ID,
    adapterId: MINECRAFT_ADAPTER_ID,
    gameId: "minecraft",
    worldKey: WORLD.worldKey,
    worldId: WORLD.worldId,
    generation: WORLD.generation,
    environmentBindingId: deriveEnvironmentBindingId({
      packageId: PACKAGE_ID,
      adapterId: MINECRAFT_ADAPTER_ID,
      gameId: "minecraft",
      world: WORLD,
    }),
    sourceId: MINECRAFT_ADAPTER_ID,
    sourceEpoch: "0",
  };
  const requests: ModelRequest[] = [];
  let handle: Awaited<ReturnType<typeof createSessionRuntime>> | undefined;
  try {
    const contracts = await loadContracts();
    // createSessionRuntime initializes a spatially capable host to learn the
    // observed dimension; the fake transport only becomes ready after spawn.
    const creating = createSessionRuntime({
      module,
      manifest: {
        packageId: PACKAGE_ID,
        packageVersion: "0.1.0",
        adapter: {
          adapterId: MINECRAFT_ADAPTER_ID,
          runtimeVersion: module.descriptor.runtimeVersion,
          runtime: { moduleId: module.descriptor.moduleId },
        },
        game: { gameId: "minecraft" },
      },
      host,
      leaseManager: createLeaseManager(host),
      stores,
      world: WORLD,
      environment,
      binding: BINDING,
      baseImplementations: { entries: MODULE_IMPLEMENTATIONS },
      contracts,
      resourceScope: { type: "agent", agentId: "agent-1" },
      memoryScope: { kind: "shared", profileId: "profile-1" },
      profileId: "profile-1",
      partition: "shared",
      allowedNamespaces: [NAMESPACE],
      grants: [
        {
          sessionId: "session-1",
          grantRef: "grant-1",
          allowedNamespaces: [NAMESPACE],
        },
      ],
      primaryGrantRef: "grant-1",
      model: modelProvider(requests),
      prompts: createCompositionPrompts(),
      profiles: buildReasoningProfiles({
        provider: "fake",
        models: { fast: "fast-model", deliberate: "deliberate-model" },
        fast: { ...DEFAULT_FAST_REASONING_TEMPLATE, maxModelCalls: 2 },
        deliberate: {
          ...DEFAULT_DELIBERATE_REASONING_TEMPLATE,
          maxModelCalls: 2,
        },
      }),
      session: { worldSessionId: "world-1" },
      clock: () => Date.now(),
    });
    await waitFor(() => run.bots.length === 1, "the controlled bot");
    run.bots[0]!.emit("spawn");
    handle = await creating;

    // The early initialize exposes the observed dimension and binds the
    // spatial scope the P7 provider will read.
    const facts = await host.readEnvironmentIdentity();
    assert.equal(facts.dimension, "overworld");
    assert.equal(facts.spatialSourceEpoch, "1");

    await waitFor(
      () => host.readPerceptionSummary().entityStatus === "fresh",
      "the entity scan"
    );
    await waitFor(
      () => host.readVisibilityDiagnostics().lastIngest?.ok === true,
      "the initial visibility ingest"
    );
    const before =
      host.readVisibilityDiagnostics().scheduler?.starts ?? 0;
    const bot = run.bots[0]!;
    bot.setPosition(0.5, 63, 5.5);
    bot.emit("move", { x: 0.5, y: 63, z: 0.5 });
    await waitFor(
      () =>
        (host.readVisibilityDiagnostics().scheduler?.starts ?? 0) > before &&
        host.readVisibilityDiagnostics().lastIngest?.ok === true,
      "the pose-triggered visibility scan"
    );
    assert.equal(
      host.readVisibilityDiagnostics().scheduler?.lastTrigger,
      "pose"
    );
    // The body move invalidated the previous entity scan; the next bounded
    // scan re-observes it before the Run reads the summary.
    await waitFor(
      () => host.readPerceptionSummary().entityStatus === "fresh",
      "the post-move entity scan"
    );
    const memory = host.spatialFacts as MinecraftSpatialMemory;
    const cell = readSpatialVisionCell(memory, "overworld", {
      x: 0,
      y: 64,
      z: -1,
    });
    assert.equal(cell.observed, true);
    if (cell.observed) {
      assert.equal(cell.source, "vision");
      assert.equal(cell.state.name, "stone");
    }
    // The public B08 read window, not only the package-internal readback,
    // returns the same cell through the adapter-owned scope.
    const spatialIdentity = host.readSpatialIdentity?.("overworld");
    assert.ok(spatialIdentity);
    const spatialScope = spatialIdentity.scope;
    const readWindow = await host.spatialFacts!.readWindow(
      {
        scope: spatialScope,
        target: {
          kind: "metric-window",
          bounds: {
            kind: "bounds-3d",
            frameRef: spatialScope.frameRef,
            min: [-4, 60, -4],
            max: [4, 70, 4],
          },
        },
        fields: ["occupancy", "material"],
        limits: {
          maxElements: 4_096,
          maxPartitions: 32,
          maxSnapshotBytes: 1_048_576,
          maxResultBytes: 1_048_576,
          timeoutMs: 2_000,
        },
      },
      {
        scope: { type: "agent", agentId: "agent-1" },
        spatialScope,
      }
    );
    const wall = readWindow.snapshot.elements.find(
      (element) =>
        element.coordinates[0] === 0 &&
        element.coordinates[1] === 64 &&
        element.coordinates[2] === -1
    );
    assert.ok(wall, "the wall cell is in the bounded read window");
    assert.equal(wall.state, "occupied");
    assert.equal(wall.material, "stone");

    bot.emit(
      "soundEffectHeard",
      "minecraft:entity.ghast.scream",
      { x: 10, y: 64, z: -10 },
      1,
      1
    );
    await waitFor(
      () => host.readPerceptionSummary().soundStatus === "fresh",
      "the protocol sound"
    );
    const beforeRun = host.readPerceptionSummary();
    assert.equal(
      beforeRun.entities.length,
      1,
      JSON.stringify({
        summary: beforeRun,
        diagnostics: host.readPerceptionDiagnostics(),
      })
    );

    const result = await handle.runtime.run({
      trigger: { type: "user_input", content: "observe" },
    });
    assert.equal(result.status, "completed", result.endReason);
    assert.equal(requests.length, 2);
    const first = textOf(requests[0]!);
    assert.equal(
      occurrences(first, "Seen entities"),
      1,
      first.slice(0, 4_000)
    );
    assert.equal(occurrences(first, "Heard protocol sounds"), 1);
    assert.match(first, /cow/);
    assert.match(first, /minecraft:entity\.ghast\.scream/);
    // The P7 spatial resource answered the model's explicit query.
    const second = textOf(requests[1]!);
    // The overview may be projected to an artifact when it exceeds the inline
    // threshold; the preview still proves the P7 provider answered.
    assert.match(second, /Spatial overview: overworld/);
    assert.match(second, /representation=voxel-3d/);

    const newSound = "minecraft:entity.skeleton.shoot";
    bot.emit("soundEffectHeard", newSound, { x: 4, y: 64, z: -1 }, 1, 1);
    await waitFor(
      () => host.readPerceptionSummary().sounds.some((sound) => sound.label === newSound),
      "the new sound before the wakeup"
    );
    const signalEpoch = (await host.readEnvironmentIdentity()).sourceEpoch;
    const published = await handle.runtime.publishEvent({
      signal: {
        id: "evt_perception_e2",
        sessionId: handle.sessionId,
        gameId: "minecraft",
        source: MINECRAFT_ADAPTER_ID,
        category: "world",
        type: "entity_spotted",
        urgency: "high",
        summary: "A cow is nearby.",
        timestamp: Date.now(),
        payload: {},
        sourceEpoch: signalEpoch,
        environmentBindingId: environment.environmentBindingId,
        evidence: { source: "direct_observation" },
      },
    });
    assert.equal(published.wakeup?.started, true);
    await waitFor(() => requests.length >= 3, "the wakeup model request");
    const wakeup = requests[2]!;
    const eventIndex = wakeup.messages.findIndex((message) => message.content?.includes("A cow is nearby."));
    assert.ok(eventIndex >= 0, "the wakeup includes its event");
    assert.match(textOf(wakeup), /Seen entities[^"]*cow/);
    const freshContext = JSON.stringify(wakeup.messages.slice(eventIndex + 1));
    assert.equal(occurrences(freshContext, "Heard protocol sounds"), 1);
    assert.equal(occurrences(freshContext, newSound), 1);

    await handle.close();
    handle = undefined;
    const closed = host.readVisibilityDiagnostics();
    assert.ok(closed.lastCheckpoint);
    assert.equal(closed.lastClose?.completed, true);
  } finally {
    if (handle !== undefined) {
      await handle.close().catch(() => undefined);
    }
    await stores.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});
