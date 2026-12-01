#!/usr/bin/env node
/**
 * Safe offline migration of spatial.sqlite `spatial_sections` rows from v1/v2 to compact v3.
 *
 * Usage:
 *   node scripts/compact-spatial-v3.mjs --db <path-to-spatial.sqlite> [--backup] [--dry-run]
 *
 * Safety invariants:
 * - Only run when no live server holds the database open (refuses if WAL has uncheckpointed frames unless --force).
 * - Creates a pre-migration `.pre-v3.bak` copy when `--backup` is passed.
 * - Verifies lossless round-trip (`decodeVoxelSectionPayload(v3)` vs original decoded snapshot) for EVERY migrated row before committing.
 * - Runs `VACUUM` after committing to reclaim disk space.
 */

import { copyFileSync, existsSync, statSync } from "node:fs";
import { deepStrictEqual } from "node:assert";
import { createRequire } from "node:module";
import {
  decodeVoxelSectionPayload,
  encodeVoxelSectionPayload,
  VOXEL_SECTION_PAYLOAD_VERSION,
} from "curio-minecraft-3d-memory";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");

function parseArgs(argv) {
  let dbPath = null;
  let backup = false;
  let dryRun = false;
  let force = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--db" && i + 1 < argv.length) {
      dbPath = argv[++i];
    } else if (arg === "--backup") {
      backup = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--force") {
      force = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!dbPath) {
    throw new Error("Usage: node scripts/compact-spatial-v3.mjs --db <spatial.sqlite> [--backup] [--dry-run] [--force]");
  }
  return { dbPath, backup, dryRun, force };
}

const { dbPath, backup, dryRun, force } = parseArgs(process.argv.slice(2));
const walPath = `${dbPath}-wal`;
if (!dryRun && !force && existsSync(walPath) && statSync(walPath).size > 0) {
  throw new Error(
    `Refusing to compact ${dbPath}: non-empty WAL file present (${walPath}). Stop the live server / checkpoint first, or pass --force.`
  );
}
const beforeFileBytes = statSync(dbPath).size;

if (backup && !dryRun) {
  const backupPath = `${dbPath}.pre-v3-${Date.now()}.bak`;
  copyFileSync(dbPath, backupPath);
  console.log(`Backup written: ${backupPath}`);
}

const db = new Database(dbPath, { readonly: dryRun });
try {
  const rows = db
    .prepare("SELECT rowid, payload, game_version FROM spatial_sections ORDER BY rowid")
    .all();

  let alreadyV3 = 0;
  let migrated = 0;
  let beforePayloadBytes = 0;
  let afterPayloadBytes = 0;
  const updates = [];

  const t0 = Date.now();
  for (const row of rows) {
    const raw = JSON.parse(row.payload);
    const oldBytes = Buffer.byteLength(row.payload, "utf8");
    beforePayloadBytes += oldBytes;

    if (raw && raw.v === VOXEL_SECTION_PAYLOAD_VERSION) {
      alreadyV3 += 1;
      afterPayloadBytes += oldBytes;
      continue;
    }

    const decoded = decodeVoxelSectionPayload(raw);
    const gv = typeof raw?.gv === "string" && raw.gv.length > 0 ? raw.gv : (row.game_version || undefined);
    const encodedObj = encodeVoxelSectionPayload(decoded, gv);
    const encodedJson = JSON.stringify(encodedObj);

    // Lossless round-trip verification for every row
    const roundTripped = decodeVoxelSectionPayload(JSON.parse(encodedJson));
    deepStrictEqual(roundTripped, decoded);

    const newBytes = Buffer.byteLength(encodedJson, "utf8");
    afterPayloadBytes += newBytes;
    migrated += 1;
    updates.push({ rowid: row.rowid, payload: encodedJson });
  }
  const encodeMs = Date.now() - t0;

  if (!dryRun && updates.length > 0) {
    const updateStmt = db.prepare("UPDATE spatial_sections SET payload = ? WHERE rowid = ?");
    const applyAll = db.transaction((batch) => {
      for (const item of batch) {
        updateStmt.run(item.payload, item.rowid);
      }
    });
    applyAll(updates);
    db.exec("VACUUM");
  }

  db.close();
  const afterFileBytes = dryRun ? beforeFileBytes : statSync(dbPath).size;
  const pct = beforePayloadBytes > 0
    ? (((beforePayloadBytes - afterPayloadBytes) / beforePayloadBytes) * 100).toFixed(2)
    : "0.00";

  console.log(JSON.stringify({
    dbPath,
    dryRun,
    totalSections: rows.length,
    alreadyV3,
    migrated,
    beforePayloadBytes,
    afterPayloadBytes,
    payloadReductionPct: Number(pct),
    beforeFileBytes,
    afterFileBytes,
    encodeAndVerifyMs: encodeMs,
  }, null, 2));
} finally {
  if (db.open) db.close();
}
