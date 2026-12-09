#!/usr/bin/env node
/**
 * Builds the publishable ESM entry and declarations.
 *
 * Ludens contract packages are not published yet. Build them first with
 * `node scripts/build-contract-artifacts.mjs`, then point this script at the
 * generated directory:
 *
 *   LUDENS_CONTRACTS_DIR=../_b02-contracts-build npm run build
 *
 * The L5.4 spatial contracts were merged into `cognitive-resources`, so the
 * former B08 overlay is no longer needed: one artifact set from one fixed
 * Ludens commit supplies every package, including composition. No Ludens
 * source path or workspace alias is used for the build.
 */

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const contractsRoot = resolve(
  process.env.LUDENS_CONTRACTS_DIR ??
    join(scriptRoot, "..", "_ludens-contracts-build")
);
const manifestPath = join(contractsRoot, "contract-artifacts.json");

if (!existsSync(manifestPath)) {
  throw new Error(
    `contract artifacts not found at ${contractsRoot}. Run scripts/build-contract-artifacts.mjs and set LUDENS_CONTRACTS_DIR.`
  );
}

const artifacts = JSON.parse(readFileSync(manifestPath, "utf8"));
const packages = new Map(artifacts.packages.map((entry) => [entry.name, entry]));

function packageDir(name) {
  if (!packages.has(name)) throw new Error(`contract artifact ${name} is missing from ${manifestPath}`);
  return join(contractsRoot, "packages", name.replace("@ludensagent/", ""));
}

// Install the fixed artifacts into node_modules so module resolution is the
// same as a consumer's: package exports point at compiled declarations and no
// TypeScript path alias, sibling source path, or workspace link is involved.
for (const name of packages.keys()) {
  const source = packageDir(name);
  const dist = join(source, "dist");
  if (!existsSync(dist)) throw new Error(`contract artifact ${name} has no dist directory at ${dist}`);
  const target = join(scriptRoot, "node_modules", "@ludensagent", name.replace("@ludensagent/", ""));
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  cpSync(join(source, "package.json"), join(target, "package.json"));
  cpSync(dist, join(target, "dist"), { recursive: true });
}

const config = {
  compilerOptions: {
    target: "ES2022",
    lib: ["ES2022"],
    module: "NodeNext",
    moduleResolution: "NodeNext",
    strict: true,
    skipLibCheck: true,
    verbatimModuleSyntax: true,
    erasableSyntaxOnly: true,
    allowImportingTsExtensions: true,
    rewriteRelativeImportExtensions: true,
    declaration: true,
    declarationMap: false,
    sourceMap: false,
    noEmit: false,
    outDir: "dist",
    rootDir: "src",
    types: ["node"],
  },
  include: ["src"],
};

const configPath = join(scriptRoot, "tsconfig.build.generated.json");
rmSync(join(scriptRoot, "dist"), { recursive: true, force: true });
mkdirSync(join(scriptRoot, "dist"), { recursive: true });
writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);

const tsc = join(scriptRoot, "node_modules", "typescript", "bin", "tsc");
if (!existsSync(tsc)) throw new Error(`TypeScript compiler not found at ${tsc}`);

const result = spawnSync(process.execPath, [tsc, "-p", configPath], {
  cwd: scriptRoot,
  encoding: "utf8",
  stdio: "inherit",
});
if (result.status !== 0) {
  throw new Error(`build failed with exit code ${result.status}`);
}

// TypeScript's declaration emit keeps relative `.ts` specifiers even with
// `rewriteRelativeImportExtensions`; consumers need `.js` specifiers that
// resolve to the emitted declarations.
function rewriteDeclarationExtensions(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const target = join(directory, entry.name);
    if (entry.isDirectory()) {
      rewriteDeclarationExtensions(target);
      continue;
    }
    if (!entry.name.endsWith(".d.ts")) continue;
    const source = readFileSync(target, "utf8");
    const rewritten = source.replace(
      /(from\s+["'][^"']+)\.ts(["'])/g,
      "$1.js$2"
    );
    if (rewritten !== source) writeFileSync(target, rewritten);
  }
}

rewriteDeclarationExtensions(join(scriptRoot, "dist"));

for (const file of [
  "index.js",
  "index.d.ts",
  "module.js",
  "module.d.ts",
  "observer.js",
  "observer.d.ts",
  "spatial/index.js",
  "spatial/index.d.ts",
  "navigation/index.js",
  "navigation/index.d.ts",
  "capabilities/index.js",
  "capabilities/index.d.ts",
  "knowledge/index.js",
  "knowledge/index.d.ts",
  "base/index.js",
  "base/index.d.ts",
]) {
  if (!existsSync(join(scriptRoot, "dist", file))) {
    throw new Error(`build did not produce dist/${file}`);
  }
}
console.log(
  "built core, module, spatial, navigation, capabilities, knowledge and base entries"
);
