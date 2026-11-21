/**
 * E1: long delegations report one bounded near-end fact without changing the
 * delegation. The fact is an important progress milestone; a late or rejected
 * report never fails the operation.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftBaseTemplates } from "../src/base/templates.ts";
import type { MinecraftOperationReportProgressInput } from "../src/operations/ledger.ts";
import type { MinecraftOperationProgressEvent } from "../src/operations/types.ts";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const TRAVEL_RESULT = {
  lastPosition: null,
  segments: [],
  progress: { travelledDistance: 0, remainingDistance: 4 },
};

const EXPLORE_RESULT = {
  lastPosition: null,
  progress: {
    along: 0,
    lateral: 0,
    changedCells: 0,
    frontierProbes: 0,
  },
};

const DRIVE_RESULT = {
  position: null,
  waypointsReached: 0,
  waypointsTotal: 1,
  distanceTravelled: null,
};

interface Harness {
  readonly reports: MinecraftOperationReportProgressInput[];
  readonly invoke: (
    binding: string,
    inputs: Record<string, unknown>,
    reportProgress?: (
      input: MinecraftOperationReportProgressInput
    ) => Promise<MinecraftOperationProgressEvent>
  ) => Promise<unknown>;
}

function createHarness(waitMs: number): Harness {
  const reports: MinecraftOperationReportProgressInput[] = [];
  const navigation = {
    travelTo: async () => {
      await delay(waitMs);
      return TRAVEL_RESULT;
    },
    exploreToward: async () => {
      await delay(waitMs);
      return EXPLORE_RESULT;
    },
  };
  const capabilities = {
    driveVehicle: async () => {
      await delay(waitMs);
      return DRIVE_RESULT;
    },
  };
  const templates = createMinecraftBaseTemplates({
    actions: {} as never,
    navigation: () => navigation as never,
    capabilities: () => capabilities as never,
    environment: () => ({
      worldIdentity: "world",
      worldGeneration: "gen-1",
      dimension: "overworld",
      sourceEpoch: 3,
      environmentRevision: "env-1",
      ownerId: "owner-1",
    }),
  });
  return {
    reports,
    async invoke(binding, inputs, reportProgress) {
      const template = templates.find((entry) => entry.bindingKey === binding);
      assert.ok(template, binding);
      return template.invoke({
        operationId: `op-${binding}`,
        inputs,
        reservedEffects: [],
        ...(reportProgress === undefined ? {} : { reportProgress }),
      });
    },
  };
}

function reporterFor(
  reports: MinecraftOperationReportProgressInput[]
): (
  input: MinecraftOperationReportProgressInput
) => Promise<MinecraftOperationProgressEvent> {
  return async (input) => {
    reports.push(input);
    return {
      eventId: `event-${reports.length}`,
      sequence: reports.length,
      occurredAt: 1,
      environmentRevision: "env-1",
      summary: input.summary,
      ...(input.important === true ? { important: true } : {}),
    };
  };
}

test("long delegations report one near-end important fact", async () => {
  const cases = [
    {
      binding: "minecraft-mineflayer/base/travel_to",
      inputs: {
        target: { kind: "cell", position: { x: 0, y: 64, z: 0 } },
        budget: { maxWallTimeMs: 20 },
      },
      name: "travel_to delegation",
    },
    {
      binding: "minecraft-mineflayer/base/explore_toward",
      inputs: {
        direction: "E",
        distance: 8,
        maxLateral: 2,
        budget: { maxWallTimeMs: 20 },
      },
      name: "explore_toward delegation",
    },
    {
      binding: "minecraft-mineflayer/base/drive_vehicle",
      inputs: {
        route: [{ x: 0.5, y: 64, z: 0.25 }],
        maxDurationMs: 1_000,
      },
      name: "drive_vehicle delegation",
    },
  ];
  for (const entry of cases) {
    const waitMs = entry.binding.endsWith("drive_vehicle") ? 800 : 200;
    const caseHarness = createHarness(waitMs);
    const caseReport = reporterFor(caseHarness.reports);
    await caseHarness.invoke(entry.binding, entry.inputs, caseReport);
    assert.equal(caseHarness.reports.length, 1, `${entry.name}: one fact`);
    const [event] = caseHarness.reports;
    assert.equal(event?.important, true, `${entry.name}: important`);
    assert.equal(event?.stage, "near_end", `${entry.name}: stage`);
    assert.equal(
      event?.fraction,
      undefined,
      `${entry.name}: elapsed time is not route progress`
    );
    assert.match(
      event?.summary ?? "",
      new RegExp(`^${entry.name} is still running after 60% of its`),
      `${entry.name}: summary`
    );
  }
});

test("a delegation that settles before the threshold reports nothing", async () => {
  const harness = createHarness(0);
  await harness.invoke(
    "minecraft-mineflayer/base/travel_to",
    {
      target: { kind: "cell", position: { x: 0, y: 64, z: 0 } },
      budget: { maxWallTimeMs: 20 },
    },
    reporterFor(harness.reports)
  );
  await delay(40);
  assert.equal(harness.reports.length, 0);
});

test("a rejected near-end report never fails the delegation", async () => {
  const harness = createHarness(40);
  const outcome = await harness.invoke(
    "minecraft-mineflayer/base/travel_to",
    {
      target: { kind: "cell", position: { x: 0, y: 64, z: 0 } },
      budget: { maxWallTimeMs: 20 },
    },
    async (input) => {
      harness.reports.push(input);
      throw new Error("the operation ended before the fact was persisted");
    }
  );
  assert.equal(harness.reports.length, 1);
  assert.ok(
    typeof outcome === "object" && outcome !== null && "receipt" in outcome,
    "the delegation still returns its receipt"
  );
});

test("a delegation without a progress channel still completes", async () => {
  const harness = createHarness(40);
  const outcome = await harness.invoke("minecraft-mineflayer/base/travel_to", {
    target: { kind: "cell", position: { x: 0, y: 64, z: 0 } },
    budget: { maxWallTimeMs: 20 },
  });
  assert.equal(harness.reports.length, 0);
  assert.ok(typeof outcome === "object" && outcome !== null);
});
