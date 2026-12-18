import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

interface PackageJson {
  name: string;
  private?: boolean;
  publishConfig?: { access?: string; registry?: string };
  main: string;
  types: string;
  exports: Record<string, unknown>;
  files: string[];
  scripts: Record<string, string>;
  dependencies: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

const packageJson = JSON.parse(
  await readFile(new URL("../package.json", import.meta.url), "utf8")
) as PackageJson;

// This test checks declarations only. The built dist entry and module resolution
// are verified by the clean-consumer E1 run recorded in the migration ledger.
test("the package manifest declares compiled runtime, declarations, and assets", () => {
  assert.equal(packageJson.name, "@ludensagent/minecraft-adapter");
  assert.equal(packageJson.private, undefined);
  assert.equal(packageJson.publishConfig?.access, "public");
  assert.equal(packageJson.main, "./dist/index.js");
  assert.equal(packageJson.types, "./dist/index.d.ts");
  assert.deepEqual(packageJson.exports["."], {
    types: "./dist/index.d.ts",
    import: "./dist/index.js",
  });
  assert.deepEqual(packageJson.exports["./module"], {
    types: "./dist/module.d.ts",
    import: "./dist/module.js",
  });
  assert.deepEqual(packageJson.exports["./spatial"], {
    types: "./dist/spatial/index.d.ts",
    import: "./dist/spatial/index.js",
  });
  assert.deepEqual(packageJson.exports["./navigation"], {
    types: "./dist/navigation/index.d.ts",
    import: "./dist/navigation/index.js",
  });
  assert.deepEqual(packageJson.exports["./capabilities"], {
    types: "./dist/capabilities/index.d.ts",
    import: "./dist/capabilities/index.js",
  });
  assert.deepEqual(packageJson.exports["./knowledge"], {
    types: "./dist/knowledge/index.d.ts",
    import: "./dist/knowledge/index.js",
  });
  assert.deepEqual(packageJson.exports["./base"], {
    types: "./dist/base/index.d.ts",
    import: "./dist/base/index.js",
  });
  assert.equal(packageJson.exports["./assets/ludens.game.json"], "./assets/ludens.game.json");
  assert.equal(packageJson.exports["./assets/knowledge/*"], "./assets/knowledge/*");
  assert.equal(packageJson.exports["./assets/contracts/*"], "./assets/contracts/*");
  assert.equal(packageJson.exports["./assets/skills/*"], "./assets/skills/*");
  assert.equal(
    packageJson.exports["./schema/ludens-game-manifest.schema.json"],
    "./schema/ludens-game-manifest.schema.json"
  );
  assert.deepEqual(packageJson.files, [
    "dist",
    "assets/ludens.game.json",
    "assets/knowledge",
    "assets/contracts",
    "assets/skills",
    "schema/ludens-game-manifest.schema.json",
    "README.md",
    "README.zh-CN.md",
    "LICENSE",
    "NOTICE",
  ]);
});

test("only the locked SDK, its vector type and block-state data are runtime dependencies", () => {
  assert.deepEqual(packageJson.dependencies, {
    mineflayer: "4.39.0",
    "prismarine-block": "1.23.0",
    vec3: "0.1.10",
  });
  assert.deepEqual(packageJson.peerDependencies, {
    "@ludensagent/capabilities": "^0.1.0",
    "@ludensagent/core": "^0.1.0",
    "@ludensagent/execution": "^0.1.0",
    "@ludensagent/cognitive-resources": "^0.1.0",
    "@ludensagent/composition": "^0.1.0",
    "@ludensagent/minecraft-3d-memory": "0.12.5",
    "better-sqlite3": "^12.0.0",
  });
  for (const name of [
    "@ludensagent/capabilities",
    "@ludensagent/core",
    "@ludensagent/execution",
    "@ludensagent/cognitive-resources",
    "@ludensagent/minecraft-3d-memory",
    "better-sqlite3",
  ]) {
    assert.equal(packageJson.peerDependenciesMeta?.[name]?.optional, true, name);
  }
  assert.equal(packageJson.files.some((entry) => entry.includes("test")), false);
  assert.equal(packageJson.files.some((entry) => entry.includes("fixtures")), false);
  assert.equal(packageJson.scripts.build, "node scripts/build-package.mjs");
});
