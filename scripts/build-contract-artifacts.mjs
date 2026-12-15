#!/usr/bin/env node
/**
 * Builds installable type/runtime contract artifacts from a fixed Ludens
 * commit without writing into the Ludens working tree.
 *
 * The Ludens packages currently export TypeScript source. This script exports
 * a `git archive` of the five public contract packages, compiles them in
 * dependency order into ESM JavaScript plus declarations, rewrites package
 * exports to the compiled files, and packs each result with `npm pack`.
 * Adapter-owned skill contracts (such as entity.engage and entity.shoot) are
 * declared in assets/contracts and indexed separately by build-base-assets.mjs.
 *
 * Usage:
 *   node scripts/build-contract-artifacts.mjs [--out <dir>] [--ludens <dir>]
 *     [--sha <commit>] [--packages <csv>]
 *
 * `--sha` and `--packages` are diagnostic seams for reproducing one package
 * from another fixed commit; the default invocation emits the complete set
 * from the pinned commit.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

function rawArgValue(name, fallback) {
  const index = process.argv.indexOf(name);
  return index === -1 ? fallback : process.argv[index + 1];
}

const LUDENS_SHA = rawArgValue("--sha", "f819b48cb282fc053640e20d95d8deb5688e3aac");
const DEFAULT_PACKAGES = ["capabilities", "cognitive-resources", "execution", "core", "composition"];
const requestedPackages = (() => {
  const raw = process.argv.indexOf("--packages");
  if (raw === -1) return DEFAULT_PACKAGES;
  const names = process.argv[raw + 1]?.split(",").map((name) => name.trim()).filter(Boolean) ?? [];
  if (names.length === 0) throw new Error("--packages requires a non-empty comma-separated list");
  for (const name of names) {
    if (!DEFAULT_PACKAGES.includes(name)) throw new Error(`unknown package ${name}`);
  }
  return names;
})();
const PACKAGES = DEFAULT_PACKAGES.filter((name) => requestedPackages.includes(name));
const scriptRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function argValue(name, fallback) {
  const index = process.argv.indexOf(name);
  return index === -1 ? fallback : resolve(process.argv[index + 1]);
}

const ludensRoot = argValue("--ludens", resolve(scriptRoot, "..", "Ludens"));
const outRoot = argValue("--out", resolve(scriptRoot, "..", "_ludens-contracts-build"));

function isInside(parent, child) {
  const rel = relative(resolve(parent), resolve(child));
  return rel === "" || (!rel.startsWith("..") && !rel.includes(`..${sep}`));
}

if (
  isInside(ludensRoot, outRoot) ||
  isInside(scriptRoot, outRoot) ||
  isInside(outRoot, ludensRoot) ||
  isInside(outRoot, scriptRoot)
) {
  throw new Error(`refusing to build over or inside a source repository: ${outRoot}`);
}

function run(command, args, cwd) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
    shell: process.platform === "win32" && command.endsWith(".cmd"),
  });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed in ${cwd}:\n${result.stdout}\n${result.stderr}`);
  }
  return result.stdout;
}

const head = run("git", ["-C", ludensRoot, "rev-parse", LUDENS_SHA]).trim();
if (head !== LUDENS_SHA) throw new Error(`unexpected Ludens commit ${head}`);

rmSync(outRoot, { recursive: true, force: true });
mkdirSync(outRoot, { recursive: true });

const archive = join(outRoot, "contracts.tar");
run("git", ["-C", ludensRoot, "archive", "--format=tar", "-o", archive, LUDENS_SHA, ...PACKAGES.map((p) => `packages/${p}`)]);
run("tar", ["-xf", "contracts.tar"], outRoot);
rmSync(archive);

const tsc = join(scriptRoot, "node_modules", "typescript", "bin", "tsc");
if (!existsSync(tsc)) throw new Error(`TypeScript compiler not found at ${tsc}`);
const typeRoots = [join(scriptRoot, "node_modules", "@types")];

function stripSourceTsSpecifiers(packageDir) {
  const src = join(packageDir, "src");
  const stack = [src];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(path);
        continue;
      }
      if (!entry.name.endsWith(".ts")) continue;
      const text = readFileSync(path, "utf8");
      const rewritten = text.replace(/(["'])@ludensagent\/([a-z-]+)\/([^"']+)\.ts\1/g, "$1@ludensagent/$2/$3$1");
      if (rewritten !== text) writeFileSync(path, rewritten);
    }
  }
}

function makeSelfExportsResolvable(packageDir, packageJson) {
  // Some packages map wildcard exports to extensionless source targets. NodeNext
  // does not append `.ts` to a package-export target, so add it for the
  // isolated compile only. The final package.json is rewritten to `dist`.
  const compiling = structuredClone(packageJson);
  for (const [key, target] of Object.entries(compiling.exports)) {
    if (typeof target !== "string" || !target.startsWith("./src/")) continue;
    if (target.endsWith("*")) compiling.exports[key] = `${target}.ts`;
  }
  writeFileSync(join(packageDir, "package.json"), `${JSON.stringify(compiling, null, 2)}\n`);
}

function writeBuildConfig(packageDir) {
  const config = {
    compilerOptions: {
      target: "ES2022",
      lib: ["ES2022"],
      module: "NodeNext",
      moduleResolution: "NodeNext",
      strict: true,
      skipLibCheck: true,
      verbatimModuleSyntax: true,
      allowImportingTsExtensions: true,
      rewriteRelativeImportExtensions: true,
      declaration: true,
      declarationMap: false,
      sourceMap: false,
      noEmit: false,
      outDir: "dist",
      rootDir: "src",
      types: ["node"],
      typeRoots,
    },
    include: ["src"],
  };
  writeFileSync(join(packageDir, "tsconfig.build.json"), `${JSON.stringify(config, null, 2)}\n`);
}

function copyRuntimeMjsAssets(packageDir) {
  const src = join(packageDir, "src");
  const dist = join(packageDir, "dist");
  const stack = [src];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(path);
        continue;
      }
      if (!entry.name.endsWith(".mjs")) continue;
      const target = join(dist, relative(src, path));
      mkdirSync(dirname(target), { recursive: true });
      cpSync(path, target);
    }
  }
}

function rewriteSpecifiers(packageDir) {
  const dist = join(packageDir, "dist");
  const stack = [dist];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(path);
        continue;
      }
      if (!entry.name.endsWith(".js") && !entry.name.endsWith(".d.ts")) continue;
      const text = readFileSync(path, "utf8");
      let rewritten = text.replace(/(["'])@ludensagent\/([a-z-]+)\/([^"']+)\.ts\1/g, "$1@ludensagent/$2/$3$1");
      if (entry.name.endsWith(".d.ts")) {
        rewritten = rewritten.replace(/(from\s+["']\.\.?\/[^"']+)\.ts(["'])/g, "$1.js$2");
      } else if (entry.name.endsWith(".js")) {
        rewritten = rewritten.replace(/(new\s+URL\(\s*["']\.\.?\/[^"']+)\.ts(["'])/g, "$1.js$2");
      }
      if (rewritten !== text) writeFileSync(path, rewritten);
    }
  }
}

function rewriteExports(packageJson) {
  const exports = {};
  for (const [key, target] of Object.entries(packageJson.exports)) {
    if (typeof target !== "string") throw new Error(`unexpected export target for ${key}`);
    const source = target.replace(/^\.\/src\//, "");
    if (key.endsWith("/*")) {
      const wildcard = source.endsWith("*.ts") ? source.slice(0, -".ts".length) : source;
      if (!wildcard.endsWith("*")) throw new Error(`unexpected wildcard export ${key} -> ${target}`);
      const base = wildcard.slice(0, -1);
      exports[key] = {
        types: `./dist/${base}*.d.ts`,
        import: `./dist/${base}*.js`,
      };
    } else {
      const base = source.replace(/\.ts$/, "");
      exports[key] = {
        types: `./dist/${base}.d.ts`,
        import: `./dist/${base}.js`,
      };
    }
  }
  return { ...packageJson, exports };
}

function installDependency(packageDir, dependencyDir, name) {
  const target = join(packageDir, "node_modules", "@ludensagent", name);
  mkdirSync(dirname(target), { recursive: true });
  rmSync(target, { recursive: true, force: true });
  cpSync(dependencyDir, target, {
    recursive: true,
    filter: (path) => !path.includes(`${sep}node_modules${sep}`) && !path.endsWith(`${sep}node_modules`),
  });
}

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

const built = [];
for (const name of PACKAGES) {
  const packageDir = join(outRoot, "packages", name);
  const packageJsonPath = join(packageDir, "package.json");
  const original = JSON.parse(readFileSync(packageJsonPath, "utf8"));

  for (const dependency of Object.keys(original.dependencies ?? {})) {
    if (!dependency.startsWith("@ludensagent/")) {
      const extSource = [
        join(scriptRoot, "node_modules", dependency),
        join(ludensRoot, "node_modules", dependency),
      ].find((candidate) => existsSync(candidate));
      if (!extSource) {
        throw new Error(`${name} depends on missing external package ${dependency}`);
      }
      const extTarget = join(packageDir, "node_modules", dependency);
      mkdirSync(dirname(extTarget), { recursive: true });
      rmSync(extTarget, { recursive: true, force: true });
      cpSync(extSource, extTarget, { recursive: true });
      continue;
    }
    const builtPackage = built.find((entry) => entry.name === dependency);
    if (!builtPackage) throw new Error(`${name} depends on unbuilt ${dependency}`);
    installDependency(packageDir, builtPackage.dir, dependency.replace("@ludensagent/", ""));
  }

  mkdirSync(join(packageDir, "node_modules", "@ludensagent"), { recursive: true });
  stripSourceTsSpecifiers(packageDir);
  makeSelfExportsResolvable(packageDir, original);
  writeBuildConfig(packageDir);
  run(process.execPath, [tsc, "-p", "tsconfig.build.json"], packageDir);
  copyRuntimeMjsAssets(packageDir);
  rewriteSpecifiers(packageDir);

  const rewritten = rewriteExports(original);
  delete rewritten.private;
  writeFileSync(packageJsonPath, `${JSON.stringify(rewritten, null, 2)}\n`);

  const packOutput = run(
    process.platform === "win32" ? "npm.cmd" : "npm",
    ["pack", "--json", "--pack-destination", outRoot],
    packageDir
  );
  const packed = JSON.parse(packOutput);
  const filename = packed[0].filename;
  const tarball = join(outRoot, filename);
  built.push({
    name: original.name,
    version: original.version,
    dir: packageDir,
    tarball,
    sha256: sha256(tarball),
  });
}

const manifest = {
  ludensCommit: LUDENS_SHA,
  packages: built.map(({ name, version, tarball, sha256 }) => ({
    name,
    version,
    tarball: relative(outRoot, tarball).replaceAll("\\", "/"),
    sha256,
  })),
};
writeFileSync(join(outRoot, "contract-artifacts.json"), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(JSON.stringify(manifest, null, 2));
