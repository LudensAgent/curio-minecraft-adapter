/**
 * E1: the real L6 Registry, real contract resolver and real SkillValidator
 * drive Base registration, evidence recording and explicit publication.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  RegistryError,
  createSkillRegistry,
  type RegistryContext,
  type SkillRegistry,
  type ValidationRecord,
} from "@ludensagent/capabilities/registry";
import { createMemoryRegistryStore } from "@ludensagent/capabilities/storage/memory-store";

import {
  applyMinecraftBaseRegistrations,
  createMinecraftBaseContractResolver,
  minecraftBaseDefinitionIdentity,
  planMinecraftBaseRegistrations,
  recordMinecraftBaseValidation,
  type MinecraftBaseRegistrationPlanItem,
  type ParsedMinecraftBaseDeclaration,
} from "../src/base/index.ts";
import { readBaseAssets } from "./fixtures/base-assets.ts";

interface Fixture {
  readonly registry: SkillRegistry;
  readonly declarations: readonly ParsedMinecraftBaseDeclaration[];
  readonly contractValues: readonly unknown[];
  readonly installer: RegistryContext;
  readonly publisher: RegistryContext;
  readonly lifecycle: RegistryContext;
}

async function fixture(): Promise<Fixture> {
  const { declarations, contractValues } = await readBaseAssets();
  let id = 0;
  const registry = createSkillRegistry({
    store: createMemoryRegistryStore(),
    clock: () => "2026-11-19T00:00:00.000Z",
    idFactory: () => `id-${(id += 1)}`,
  });
  await registry.open();
  return {
    registry,
    declarations,
    contractValues,
    installer: {
      actorId: "installer",
      source: "test",
      permissions: [
        "registry.read",
        "registry.base.register",
        "registry.evidence.validation",
      ],
      providerId: "provider.minecraft",
    },
    publisher: {
      actorId: "publisher",
      source: "test",
      permissions: ["registry.read", "registry.publish"],
    },
    lifecycle: {
      actorId: "operator",
      source: "test",
      permissions: ["registry.read", "registry.lifecycle"],
      providerId: "provider.minecraft",
    },
  };
}

function mutationIdFor(declaration: ParsedMinecraftBaseDeclaration): string {
  return `register:${declaration.definition.skillId}@${declaration.definition.version}`;
}

async function registerAll(
  value: Fixture
): Promise<readonly MinecraftBaseRegistrationPlanItem[]> {
  const plan = await planMinecraftBaseRegistrations({
    registry: value.registry,
    context: value.installer,
    declarations: value.declarations,
  });
  await applyMinecraftBaseRegistrations({
    registry: value.registry,
    context: value.installer,
    plan,
    mutationIdFor,
  });
  return plan;
}

test("a fresh package registers exact Base refs and installs are idempotent", async () => {
  const value = await fixture();
  const plan = await registerAll(value);
  assert.equal(plan.length, 54);
  for (const item of plan) {
    assert.equal(item.decision.kind, "register");
    if (item.decision.kind === "register") {
      assert.equal(item.decision.expectedRevision, 0);
    }
  }
  for (const declaration of value.declarations) {
    const identity = minecraftBaseDefinitionIdentity(declaration);
    const view = await value.registry.getExact(identity.ref, value.installer);
    assert.equal(view.baseRegistration?.providerId, "provider.minecraft");
    assert.equal(view.baseRegistration?.status, "registered");
    assert.equal(
      view.baseRegistration?.implementation.bindingKey,
      declaration.implementation.bindingKey
    );
    assert.equal(view.releases.length, 0, "registration does not publish");
  }

  const secondPlan = await planMinecraftBaseRegistrations({
    registry: value.registry,
    context: value.installer,
    declarations: value.declarations,
  });
  assert.deepEqual(
    secondPlan.map((item) => item.decision.kind),
    value.declarations.map(() => "satisfied")
  );
  const replay = await applyMinecraftBaseRegistrations({
    registry: value.registry,
    context: value.installer,
    plan: secondPlan,
    mutationIdFor: () => assert.fail("satisfied registrations must not mutate"),
  });
  assert.equal(replay.registered.length, 0);
  assert.equal(replay.satisfied.length, 54);
  await value.registry.close();
});

test("validation records the real validator result and publish stays explicit", async () => {
  const value = await fixture();
  await registerAll(value);
  const resolver = createMinecraftBaseContractResolver(value.contractValues);
  const declaration = value.declarations[0]!;
  const identity = minecraftBaseDefinitionIdentity(declaration);

  const before = await value.registry.getExact(identity.ref, value.installer);
  await assert.rejects(
    value.registry.publish(
      {
        target: { type: "base", ref: identity.ref },
        mutationId: "publish-before-validation",
        expectedRevision: before.aggregateRevision,
      },
      value.publisher
    ),
    (error: unknown) =>
      error instanceof RegistryError && error.code === "evidence_missing"
  );

  const validation = await recordMinecraftBaseValidation({
    registry: value.registry,
    context: value.installer,
    declaration,
    contractResolver: resolver,
    mutationId: "validate:block.mine@1.0.0",
    evidenceRefs: ["preflight:test"],
  });
  assert.equal(validation.validation.status, "valid");
  assert.equal(validation.contentHash, identity.contentHash);
  const record = (await value.registry.getEvidenceRecord(
    validation.record.recordIds[0]!,
    value.installer
  )) as ValidationRecord | null;
  assert.ok(record);
  assert.equal(record.status, "passed");
  assert.equal(record.contentHash, identity.contentHash);
  assert.equal(record.validatorId, validation.validation.validatorId);
  assert.deepEqual(record.evidenceRefs, ["preflight:test"]);

  const current = await value.registry.getExact(identity.ref, value.installer);
  await value.registry.publish(
    {
      target: { type: "base", ref: identity.ref },
      mutationId: "publish-after-validation",
      expectedRevision: current.aggregateRevision,
    },
    value.publisher
  );
  const released = await value.registry.getExact(identity.ref, value.installer);
  assert.equal(released.releases.length, 1);
  assert.equal(released.releases[0]?.status, "active");
  await value.registry.close();
});

test("a failed validator is recorded as failed, never as passed", async () => {
  const value = await fixture();
  await registerAll(value);
  const declaration = value.declarations[0]!;
  const missingContractId = declaration.definition.outputContract.id;
  const resolver = createMinecraftBaseContractResolver(
    value.contractValues.filter(
      (entry) =>
        (entry as { ref?: { id?: string } }).ref?.id !== missingContractId
    )
  );
  const validation = await recordMinecraftBaseValidation({
    registry: value.registry,
    context: value.installer,
    declaration,
    contractResolver: resolver,
    mutationId: "validate:missing-contract",
  });
  assert.notEqual(validation.validation.status, "valid");
  const record = (await value.registry.getEvidenceRecord(
    validation.record.recordIds[0]!,
    value.installer
  )) as ValidationRecord | null;
  assert.ok(record);
  assert.equal(record.status, "failed");
  assert.ok(record.diagnostics.length > 0);
  await value.registry.close();
});

test("a differing binding or definition content fails closed without rebinding", async () => {
  const value = await fixture();
  await registerAll(value);
  const declaration = value.declarations[0]!;

  const rebound = {
    ...declaration,
    implementation: { ...declaration.implementation, bindingKey: "other/binding" },
  };
  const reboundPlan = await planMinecraftBaseRegistrations({
    registry: value.registry,
    context: value.installer,
    declarations: [rebound],
  });
  assert.equal(reboundPlan[0]!.decision.kind, "conflict");
  await assert.rejects(
    applyMinecraftBaseRegistrations({
      registry: value.registry,
      context: value.installer,
      plan: reboundPlan,
      mutationIdFor: () => "rebind",
    }),
    (error: unknown) => (error as { code?: string }).code === "registration_conflict"
  );

  const changedContent = {
    ...declaration,
    definition: {
      ...declaration.definition,
      description: `${declaration.definition.description} Changed.`,
    },
  };
  const contentPlan = await planMinecraftBaseRegistrations({
    registry: value.registry,
    context: value.installer,
    declarations: [changedContent],
  });
  assert.equal(contentPlan[0]!.decision.kind, "conflict");
  assert.match(
    (contentPlan[0]!.decision as { reason: string }).reason,
    /new Skill version|different content/
  );
  await assert.rejects(
    applyMinecraftBaseRegistrations({
      registry: value.registry,
      context: value.installer,
      plan: contentPlan,
      mutationIdFor: () => "changed-content",
    }),
    (error: unknown) => (error as { code?: string }).code === "registration_conflict"
  );
  await value.registry.close();
});

test("a new Skill version registers beside the old one with a current revision", async () => {
  const value = await fixture();
  await registerAll(value);
  const declaration = value.declarations[0]!;
  const nextVersion = {
    ...declaration,
    definition: { ...declaration.definition, version: "1.1.0" },
  };
  const plan = await planMinecraftBaseRegistrations({
    registry: value.registry,
    context: value.installer,
    declarations: [nextVersion],
  });
  assert.equal(plan[0]!.decision.kind, "register");
  assert.ok(
    plan[0]!.decision.kind === "register" &&
      plan[0]!.decision.expectedRevision > 0,
    "expectedRevision must come from the existing logical Skill"
  );
  const report = await applyMinecraftBaseRegistrations({
    registry: value.registry,
    context: value.installer,
    plan,
    mutationIdFor: () => "register:1.1.0",
  });
  assert.equal(report.registered.length, 1);

  const oldView = await value.registry.getExact(
    minecraftBaseDefinitionIdentity(declaration).ref,
    value.installer
  );
  const newView = await value.registry.getExact(
    minecraftBaseDefinitionIdentity(nextVersion).ref,
    value.installer
  );
  assert.equal(oldView.baseRegistration?.status, "registered");
  assert.equal(newView.baseRegistration?.status, "registered");
  assert.notEqual(
    oldView.baseRegistration?.registrationId,
    newView.baseRegistration?.registrationId
  );
  await value.registry.close();
});

test("disable and revoke are not bypassed by reinstalling the package", async () => {
  const value = await fixture();
  await registerAll(value);
  const declaration = value.declarations[0]!;
  const identity = minecraftBaseDefinitionIdentity(declaration);
  const view = await value.registry.getExact(identity.ref, value.installer);
  await value.registry.revokeRegistration(
    {
      ref: identity.ref,
      reason: "operator revoke",
      mutationId: "revoke:1",
      expectedRevision: view.aggregateRevision,
    },
    value.lifecycle
  );

  const plan = await planMinecraftBaseRegistrations({
    registry: value.registry,
    context: value.installer,
    declarations: [declaration],
  });
  assert.equal(plan[0]!.decision.kind, "inactive");
  await assert.rejects(
    applyMinecraftBaseRegistrations({
      registry: value.registry,
      context: value.installer,
      plan,
      mutationIdFor: () => "reinstall",
    }),
    (error: unknown) => (error as { code?: string }).code === "registration_inactive"
  );
  const after = await value.registry.getExact(identity.ref, value.installer);
  assert.equal(after.baseRegistration?.status, "revoked");
  await value.registry.close();
});

test("the registration plan is frozen and apply revalidates a tampered copy", async () => {
  const value = await fixture();
  const declaration = value.declarations[0]!;
  const identity = minecraftBaseDefinitionIdentity(declaration);
  const plan = await planMinecraftBaseRegistrations({
    registry: value.registry,
    context: value.installer,
    declarations: [declaration],
  });
  assert.equal(Object.isFrozen(plan), true);
  assert.equal(Object.isFrozen(plan[0]), true);
  assert.equal(Object.isFrozen(plan[0]!.decision), true);

  const wrongRevision = [
    {
      ...plan[0]!,
      providerRegistrationRevision: `sha256:${"a".repeat(64)}`,
    },
  ];
  await assert.rejects(
    applyMinecraftBaseRegistrations({
      registry: value.registry,
      context: value.installer,
      plan: wrongRevision,
      mutationIdFor: () => "tampered-revision",
    }),
    (error: unknown) => (error as { code?: string }).code === "plan_mismatch"
  );
  await assert.rejects(
    value.registry.getExact(identity.ref, value.installer),
    (error: unknown) =>
      error instanceof RegistryError && error.code === "not_found"
  );

  const wrongRef = [
    {
      ...plan[0]!,
      ref: { ...plan[0]!.ref, contentHash: `sha256:${"b".repeat(64)}` },
    },
  ];
  await assert.rejects(
    applyMinecraftBaseRegistrations({
      registry: value.registry,
      context: value.installer,
      plan: wrongRef,
      mutationIdFor: () => "tampered-ref",
    }),
    (error: unknown) => (error as { code?: string }).code === "plan_mismatch"
  );

  const wrongContent = [
    { ...plan[0]!, contentHash: `sha256:${"c".repeat(64)}` },
  ];
  await assert.rejects(
    applyMinecraftBaseRegistrations({
      registry: value.registry,
      context: value.installer,
      plan: wrongContent,
      mutationIdFor: () => "tampered-content",
    }),
    (error: unknown) => (error as { code?: string }).code === "plan_mismatch"
  );
  await value.registry.close();
});

test("apply rejects a plan whose satisfied registration provenance was replaced", async () => {
  const value = await fixture();
  const declaration = value.declarations[0]!;
  await registerAll(value);
  const plan = await planMinecraftBaseRegistrations({
    registry: value.registry,
    context: value.installer,
    declarations: [declaration],
  });
  assert.equal(plan[0]!.decision.kind, "satisfied");
  if (plan[0]!.decision.kind !== "satisfied") return;
  const decision = plan[0]!.decision;
  const tampered = [
    {
      ...plan[0]!,
      decision: {
        ...decision,
        registration: {
          ...decision.registration,
          providerId: "provider.other",
        },
      },
    },
  ];
  let mutationIds = 0;
  await assert.rejects(
    applyMinecraftBaseRegistrations({
      registry: value.registry,
      context: value.installer,
      plan: tampered,
      mutationIdFor: () => {
        mutationIds += 1;
        return "satisfied-noop";
      },
    }),
    (error: unknown) => (error as { code?: string }).code === "plan_mismatch"
  );
  assert.equal(mutationIds, 0, "a rejected plan must not request a mutation id");
  await value.registry.close();
});

test("apply fails closed when the registry changed after planning", async () => {
  const value = await fixture();
  const declaration = value.declarations[0]!;
  const identity = minecraftBaseDefinitionIdentity(declaration);
  await registerAll(value);
  const plan = await planMinecraftBaseRegistrations({
    registry: value.registry,
    context: value.installer,
    declarations: [declaration],
  });
  assert.equal(plan[0]!.decision.kind, "satisfied");
  const view = await value.registry.getExact(identity.ref, value.installer);
  await value.registry.revokeRegistration(
    {
      ref: identity.ref,
      reason: "revoke after planning",
      mutationId: "revoke-after-planning",
      expectedRevision: view.aggregateRevision,
    },
    value.lifecycle
  );
  let mutationIds = 0;
  await assert.rejects(
    applyMinecraftBaseRegistrations({
      registry: value.registry,
      context: value.installer,
      plan,
      mutationIdFor: () => {
        mutationIds += 1;
        return "stale-plan";
      },
    }),
    (error: unknown) => (error as { code?: string }).code === "plan_mismatch"
  );
  assert.equal(mutationIds, 0);
  await value.registry.close();
});

test("apply rejects malformed plan decisions with coded errors", async () => {
  const value = await fixture();
  const declaration = value.declarations[0]!;
  const plan = await planMinecraftBaseRegistrations({
    registry: value.registry,
    context: value.installer,
    declarations: [declaration],
  });
  const base = plan[0]!;
  const cases: unknown[] = [
    null,
    { ...base, decision: null },
    { ...base, declaration: { definition: {}, implementation: {} } },
    { ...base, decision: { kind: "unknown" } },
    { ...base, decision: { kind: "register" } },
    { ...base, decision: { kind: "satisfied" } },
    { ...base, decision: { kind: "satisfied", registration: null } },
    { ...base, decision: { kind: "satisfied", registration: {} } },
    { ...base, decision: { kind: "conflict", reason: 1 } },
  ];
  for (const item of cases) {
    await assert.rejects(
      applyMinecraftBaseRegistrations({
        registry: value.registry,
        context: value.installer,
        plan: [item as never],
        mutationIdFor: () => "malformed",
      }),
      (error: unknown) => (error as { code?: string }).code === "plan_mismatch"
    );
  }
  await value.registry.close();
});

test("apply rejects a plan whose satisfied status disagrees with the registration", async () => {
  const value = await fixture();
  const declaration = value.declarations[0]!;
  await registerAll(value);
  const plan = await planMinecraftBaseRegistrations({
    registry: value.registry,
    context: value.installer,
    declarations: [declaration],
  });
  assert.equal(plan[0]!.decision.kind, "satisfied");
  if (plan[0]!.decision.kind !== "satisfied") return;
  const decision = plan[0]!.decision;
  const tampered = [
    {
      ...plan[0]!,
      decision: {
        ...decision,
        registration: { ...decision.registration, status: "disabled" as const },
      },
    },
  ];
  await assert.rejects(
    applyMinecraftBaseRegistrations({
      registry: value.registry,
      context: value.installer,
      plan: tampered,
      mutationIdFor: () => assert.fail("a rejected plan must not mutate"),
    }),
    (error: unknown) => (error as { code?: string }).code === "plan_mismatch"
  );
  await value.registry.close();
});

test("apply fails closed when the live registration cannot be re-read", async () => {
  const value = await fixture();
  const declaration = value.declarations[0]!;
  await registerAll(value);
  const plan = await planMinecraftBaseRegistrations({
    registry: value.registry,
    context: value.installer,
    declarations: [declaration],
  });
  assert.equal(plan[0]!.decision.kind, "satisfied");

  const failing = proxyRegistry(value.registry, {
    getExact: async () => {
      throw new Error("live read boom");
    },
  });
  await assert.rejects(
    applyMinecraftBaseRegistrations({
      registry: failing,
      context: value.installer,
      plan,
      mutationIdFor: () => "live-read-failure",
    }),
    (error: unknown) => (error as { code?: string }).code === "plan_mismatch"
  );

  const absent = proxyRegistry(value.registry, {
    getExact: async () => {
      throw new RegistryError("not_found", "gone");
    },
  });
  await assert.rejects(
    applyMinecraftBaseRegistrations({
      registry: absent,
      context: value.installer,
      plan,
      mutationIdFor: () => "live-read-absent",
    }),
    (error: unknown) => (error as { code?: string }).code === "plan_mismatch"
  );
  await value.registry.close();
});

test("disable is not bypassed by reinstalling the package either", async () => {
  const value = await fixture();
  await registerAll(value);
  const declaration = value.declarations[1]!;
  const identity = minecraftBaseDefinitionIdentity(declaration);
  const view = await value.registry.getExact(identity.ref, value.installer);
  await value.registry.disable(
    {
      ref: identity.ref,
      reason: "operator disable",
      mutationId: "disable:1",
      expectedRevision: view.aggregateRevision,
    },
    value.lifecycle
  );

  const plan = await planMinecraftBaseRegistrations({
    registry: value.registry,
    context: value.installer,
    declarations: [declaration],
  });
  assert.equal(plan[0]!.decision.kind, "inactive");
  await assert.rejects(
    applyMinecraftBaseRegistrations({
      registry: value.registry,
      context: value.installer,
      plan,
      mutationIdFor: () => "reinstall-disabled",
    }),
    (error: unknown) => (error as { code?: string }).code === "registration_inactive"
  );
  const after = await value.registry.getExact(identity.ref, value.installer);
  assert.equal(after.baseRegistration?.status, "disabled");
  await value.registry.close();
});

test("trusted inputs and stable mutation ids are required before any write", async () => {
  const value = await fixture();
  const noProvider = { ...value.installer, providerId: undefined };
  await assert.rejects(
    planMinecraftBaseRegistrations({
      registry: value.registry,
      context: noProvider,
      declarations: [value.declarations[0]!],
    }),
    (error: unknown) => (error as { code?: string }).code === "provider_identity_missing"
  );

  const plan = await planMinecraftBaseRegistrations({
    registry: value.registry,
    context: value.installer,
    declarations: value.declarations,
  });
  await assert.rejects(
    applyMinecraftBaseRegistrations({
      registry: value.registry,
      context: value.installer,
      plan,
      mutationIdFor: () => "",
    }),
    (error: unknown) => (error as { code?: string }).code === "mutation_id_missing"
  );
  await assert.rejects(
    applyMinecraftBaseRegistrations({
      registry: value.registry,
      context: value.installer,
      plan,
      mutationIdFor: () => "same-id",
    }),
    (error: unknown) => (error as { code?: string }).code === "duplicate_mutation_id"
  );
  for (const declaration of value.declarations) {
    await assert.rejects(
      value.registry.getExact(
        minecraftBaseDefinitionIdentity(declaration).ref,
        value.installer
      ),
      (error: unknown) =>
        error instanceof RegistryError && error.code === "not_found"
    );
  }

  const noPermission: RegistryContext = {
    ...value.installer,
    permissions: ["registry.read"],
  };
  await assert.rejects(
    applyMinecraftBaseRegistrations({
      registry: value.registry,
      context: noPermission,
      plan,
      mutationIdFor,
    }),
    (error: unknown) => (error as { code?: string }).code === "registration_failed"
  );
  await value.registry.close();
});

function proxyRegistry(
  base: SkillRegistry,
  overrides: Partial<Record<keyof SkillRegistry, unknown>>
): SkillRegistry {
  return new Proxy(base, {
    get(target, property, receiver) {
      if (Object.hasOwn(overrides, property)) {
        return (overrides as Record<PropertyKey, unknown>)[property];
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as SkillRegistry;
}

test("registry read failures fail closed instead of guessing identity", async () => {
  const value = await fixture();
  const declaration = value.declarations[0]!;

  await assert.rejects(
    planMinecraftBaseRegistrations({
      registry: proxyRegistry(value.registry, {
        getExact: async () => {
          throw new Error("getExact boom");
        },
      }),
      context: value.installer,
      declarations: [declaration],
    }),
    /getExact boom/
  );

  await assert.rejects(
    planMinecraftBaseRegistrations({
      registry: proxyRegistry(value.registry, {
        listAuthorized: async () => {
          throw new Error("catalog boom");
        },
      }),
      context: value.installer,
      declarations: [declaration],
    }),
    (error: unknown) =>
      (error as { code?: string }).code === "revision_unavailable"
  );

  const fakeView = {
    definition: declaration.definition,
    baseRegistration: null,
    releases: [],
    lifecycle: [],
    defaultReleaseId: null,
    aggregateRevision: 0,
  };
  const noRegistration = await planMinecraftBaseRegistrations({
    registry: proxyRegistry(value.registry, {
      getExact: async () => fakeView,
    }),
    context: value.installer,
    declarations: [declaration],
  });
  assert.equal(noRegistration[0]!.decision.kind, "conflict");
  await assert.rejects(
    applyMinecraftBaseRegistrations({
      registry: value.registry,
      context: value.installer,
      plan: noRegistration,
      mutationIdFor: () => "no-registration",
    }),
    (error: unknown) => (error as { code?: string }).code === "registration_conflict"
  );

  const identity = minecraftBaseDefinitionIdentity(declaration);
  const visibleWithoutRegistration = await planMinecraftBaseRegistrations({
    registry: proxyRegistry(value.registry, {
      getExact: async () => {
        throw new RegistryError("not_found", "absent");
      },
      listAuthorized: async () => [
        {
          kind: "base",
          namespace: declaration.definition.namespace,
          skillId: declaration.definition.skillId,
          version: declaration.definition.version,
          contentHash: identity.contentHash,
        },
      ],
    }),
    context: value.installer,
    declarations: [declaration],
  });
  assert.equal(visibleWithoutRegistration[0]!.decision.kind, "conflict");
  await value.registry.close();
});

test("apply wraps post-plan revision and registration failures", async () => {
  const value = await fixture();
  const declaration = value.declarations[0]!;
  const plan = await planMinecraftBaseRegistrations({
    registry: value.registry,
    context: value.installer,
    declarations: [declaration],
  });

  await assert.rejects(
    applyMinecraftBaseRegistrations({
      registry: proxyRegistry(value.registry, {
        listAuthorized: async () => {
          throw new Error("revision boom");
        },
      }),
      context: value.installer,
      plan,
      mutationIdFor: () => "revision-boom",
    }),
    (error: unknown) => (error as { code?: string }).code === "registration_failed"
  );

  await registerAll(value);
  const nextVersion = {
    ...declaration,
    definition: { ...declaration.definition, version: "1.2.0" },
  };
  const nextPlan = await planMinecraftBaseRegistrations({
    registry: proxyRegistry(value.registry, {
      getExact: async (ref: { version?: string }) => {
        if (ref.version === "1.2.0") {
          throw new RegistryError("not_found", "absent");
        }
        throw new Error("aggregate boom");
      },
    }),
    context: value.installer,
    declarations: [nextVersion],
  });
  assert.equal(nextPlan[0]!.decision.kind, "conflict");
  assert.match(
    (nextPlan[0]!.decision as { reason: string }).reason,
    /aggregate boom/
  );
  await value.registry.close();
});

test("validation rejects a visible definition with no base registration", async () => {
  const value = await fixture();
  await registerAll(value);
  const resolver = createMinecraftBaseContractResolver(value.contractValues);
  const declaration = value.declarations[0]!;
  const view = {
    definition: declaration.definition,
    baseRegistration: null,
    releases: [],
    lifecycle: [],
    defaultReleaseId: null,
    aggregateRevision: 1,
  };
  await assert.rejects(
    recordMinecraftBaseValidation({
      registry: proxyRegistry(value.registry, {
        getExact: async () => view,
      }),
      context: value.installer,
      declaration,
      contractResolver: resolver,
      mutationId: "validation-no-registration",
    }),
    (error: unknown) =>
      (error as { code?: string }).code === "base_registration_missing"
  );
  await value.registry.close();
});

test("validation surfaces exact-read failures other than not_found", async () => {
  const value = await fixture();
  await registerAll(value);
  const resolver = createMinecraftBaseContractResolver(value.contractValues);
  await assert.rejects(
    recordMinecraftBaseValidation({
      registry: proxyRegistry(value.registry, {
        getExact: async () => {
          throw new Error("validation read boom");
        },
      }),
      context: value.installer,
      declaration: value.declarations[0]!,
      contractResolver: resolver,
      mutationId: "validation-read-boom",
    }),
    /validation read boom/
  );
  await value.registry.close();
});

test("validation requires an exact registration and a stable mutation id", async () => {
  const value = await fixture();
  const resolver = createMinecraftBaseContractResolver(value.contractValues);
  await assert.rejects(
    recordMinecraftBaseValidation({
      registry: value.registry,
      context: value.installer,
      declaration: value.declarations[0]!,
      contractResolver: resolver,
      mutationId: "",
    }),
    (error: unknown) => (error as { code?: string }).code === "mutation_id_missing"
  );
  await assert.rejects(
    recordMinecraftBaseValidation({
      registry: value.registry,
      context: value.installer,
      declaration: value.declarations[0]!,
      contractResolver: resolver,
      mutationId: "validate:unregistered",
    }),
    (error: unknown) => (error as { code?: string }).code === "base_registration_missing"
  );
  await value.registry.close();
});
