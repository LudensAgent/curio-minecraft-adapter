/**
 * Shared manifest integrity helpers.
 *
 * Each asset build script owns exactly one subtree of `integrity.files` and
 * preserves entries written by the other scripts. Sorting by path keeps the
 * committed manifest stable regardless of which script ran last.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export function digestFile(root, relativePath) {
  const buffer = readFileSync(join(root, relativePath));
  return {
    path: relativePath,
    sha256: `sha256:${createHash("sha256").update(buffer).digest("hex")}`,
    bytes: buffer.length,
  };
}

export function replaceIntegrityOwnedBy(files, prefixes, entries) {
  const owned = Array.isArray(prefixes) ? prefixes : [prefixes];
  const kept = files.filter(
    (entry) => !owned.some((prefix) => entry.path.startsWith(prefix))
  );
  return [...kept, ...entries].sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0
  );
}
