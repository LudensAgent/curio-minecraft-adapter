#!/usr/bin/env node

import { readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

function* findSpatialDatabases(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name.toLowerCase().includes(".bak")) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* findSpatialDatabases(path);
    else if (entry.isFile() && entry.name === "spatial.sqlite") yield path;
  }
}

try {
  const { values } = parseArgs({
    options: {
      "data-dir": { type: "string" },
      db: { type: "string", multiple: true },
      "dry-run": { type: "boolean" },
      apply: { type: "boolean" },
      "no-backup": { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (values.help) {
    console.log(`Usage: node scripts/compact-spatial-resource-patches.mjs
       [--data-dir <dir>] [--db <file> ...] [--dry-run | --apply] [--no-backup] [--json]

The default is --dry-run. With no paths, scan the current directory.
Stop live sessions before --apply. Apply backs up each database unless --no-backup is given.`);
  } else {
    if (values.apply && values["dry-run"]) throw new Error("Choose either --apply or --dry-run.");
    const paths = values.db ?? [];
    const directory = values["data-dir"] ?? (paths.length === 0 ? process.cwd() : undefined);
    const databasePaths = new Set([
      ...paths,
      ...(directory === undefined ? [] : findSpatialDatabases(directory)),
    ].map((path) => realpathSync(path)));

    const { compactSpatialDatabase } = await import("../src/spatial/compact-patches.ts");
    const reports = [];
    for (const databasePath of databasePaths) {
      const report = await compactSpatialDatabase({
        databasePath, apply: values.apply, backup: !values["no-backup"],
      });
      reports.push(report);
      if (values.json) continue;

      console.log(`${report.mode} ${report.databasePath}`);
      if (report.backupPath !== undefined) console.log(`  Backup ${report.backupPath}`);
      if (report.worlds.length === 0) console.log("  No spatial worlds found.");
      for (const world of report.worlds) {
        console.log(`  ${world.worldId}  ${world.activeBefore} -> ${world.activeAfter} active anchors`);
        console.log(`    ${world.invalidRevoked} invalid, ${world.siblingsFolded} folded, ${world.patchesUpdated} patches to write, ${world.alreadyCompactedPatches} already compacted, ${world.exactKept} exact`);
        const invalid = Object.entries(world.invalidRevokedByLabel);
        if (invalid.length > 0) console.log(`    Invalid labels  ${invalid.map(([label, count]) => `${label} ${count}`).join(", ")}`);
        const dimensions = Object.entries(world.byDimension);
        if (dimensions.length > 0) console.log(`    Dimensions  ${dimensions.map(([dim, counts]) =>
          `${dim} ${counts.activeBefore} -> ${counts.activeAfter}`).join(", ")}`);
        if (world.byLabel.length > 0) console.log(`    Top labels  ${world.byLabel.map(({ label, activeBefore, activeAfter }) =>
          `${label} ${activeBefore} -> ${activeAfter}`).join(", ")}`);
      }
    }
    if (values.json) console.log(JSON.stringify(reports, null, 2));
    else if (reports.length === 0) console.log("No spatial.sqlite files found.");
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
