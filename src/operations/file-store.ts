/**
 * Minimal file-backed operation ledger store.
 *
 * Every committed operation state is an immutable version file. A state
 * transition is a new file created exclusively (write a temp file, then
 * hard-link it into place); an existing version therefore can never be
 * overwritten by a late or stale writer. That gives conditional updates
 * without trusting a lock that may have been reclaimed from a paused holder.
 *
 * The namespace lock is only used to serialize budget read-check-write
 * transitions. Its owner file makes release ownership-safe and its
 * verification lets a caller that lost the lock undo its own uncommitted
 * reservation instead of consuming budget it no longer owns.
 *
 * Layout:
 *   <root>/ns-<sha256(namespace)>/op-<sha256(operationId)>/v<version>.json
 *
 * A B06 record (one `<sha256(operationId)>.json` directly under the namespace)
 * is still readable and is upgraded lazily on the next committed version.
 */

import { randomUUID } from "node:crypto";
import {
  access,
  link,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

import { sha256Hex } from "./identity.ts";
import {
  MAX_ACCEPTED_PROGRESS_EVENTS,
  MAX_ACCEPTED_PROGRESS_STAGE_BYTES,
  MAX_ACCEPTED_PROGRESS_SUMMARY_BYTES,
  MinecraftOperationStoreError,
  OPERATION_LEDGER_FORMAT,
  OPERATION_LEDGER_SCHEMA_VERSION,
  type MinecraftOperationLockGuard,
  type MinecraftOperationRecord,
  type MinecraftOperationStore,
} from "./types.ts";

export interface FileOperationStoreOptions {
  readonly directory: string;
  /** Bound on waiting for another process's conditional-update lock. */
  readonly lockTimeoutMs?: number;
  /** A lock older than this is treated as abandoned. */
  readonly staleLockMs?: number;
}

const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_STALE_LOCK_MS = 10_000;
const VERSION_FILE = /^v(\d+)\.json$/;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === code
  );
}

function namespaceDirectory(root: string, namespace: string): string {
  return join(root, `ns-${sha256Hex(namespace)}`);
}

function operationDirectory(
  root: string,
  namespace: string,
  operationId: string
): string {
  return join(namespaceDirectory(root, namespace), `op-${sha256Hex(operationId)}`);
}

function legacyRecordPath(
  root: string,
  namespace: string,
  operationId: string
): string {
  return join(namespaceDirectory(root, namespace), `${sha256Hex(operationId)}.json`);
}

function validateRecord(
  value: unknown,
  path: string,
  namespace: string,
  operationId: string
): MinecraftOperationRecord {
  if (typeof value !== "object" || value === null) {
    throw new MinecraftOperationStoreError("operation record is not an object", path);
  }
  const record = value as Partial<MinecraftOperationRecord>;
  if (
    record.format !== OPERATION_LEDGER_FORMAT ||
    record.schemaVersion !== OPERATION_LEDGER_SCHEMA_VERSION
  ) {
    throw new MinecraftOperationStoreError(
      "operation record format or schema version is unsupported",
      path
    );
  }
  if (record.namespace !== namespace || record.operationId !== operationId) {
    throw new MinecraftOperationStoreError(
      "operation record does not match its path identity",
      path
    );
  }
  if (typeof record.version !== "number" || !Number.isInteger(record.version)) {
    throw new MinecraftOperationStoreError("operation record version is invalid", path);
  }
  if (record.progress !== undefined) {
    validateProgressHistory(record.progress, path);
  }
  return value as MinecraftOperationRecord;
}

function isByteBounded(value: string, maxBytes: number): boolean {
  return Buffer.byteLength(value, "utf8") <= maxBytes;
}

function validateProgressHistory(value: unknown, path: string): void {
  if (typeof value !== "object" || value === null) {
    throw new MinecraftOperationStoreError(
      "operation progress history is not an object",
      path
    );
  }
  const history = value as {
    lastSequence?: unknown;
    events?: unknown;
    truncated?: unknown;
  };
  if (
    typeof history.lastSequence !== "number" ||
    !Number.isInteger(history.lastSequence) ||
    history.lastSequence < 0 ||
    !Array.isArray(history.events) ||
    history.events.length > MAX_ACCEPTED_PROGRESS_EVENTS ||
    typeof history.truncated !== "boolean"
  ) {
    throw new MinecraftOperationStoreError(
      "operation progress history fields are invalid",
      path
    );
  }
  let previous = 0;
  const eventIds = new Set<string>();
  for (const raw of history.events) {
    if (typeof raw !== "object" || raw === null) {
      throw new MinecraftOperationStoreError(
        "operation progress event is not an object",
        path
      );
    }
    const event = raw as {
      eventId?: unknown;
      sequence?: unknown;
      occurredAt?: unknown;
      environmentRevision?: unknown;
      stage?: unknown;
      fraction?: unknown;
      summary?: unknown;
    };
    if (
      typeof event.eventId !== "string" ||
      event.eventId.length === 0 ||
      eventIds.has(event.eventId) ||
      typeof event.sequence !== "number" ||
      !Number.isInteger(event.sequence) ||
      event.sequence <= previous ||
      typeof event.occurredAt !== "number" ||
      !Number.isFinite(event.occurredAt) ||
      event.occurredAt < 0 ||
      typeof event.environmentRevision !== "string" ||
      event.environmentRevision.length === 0 ||
      (event.stage !== undefined &&
        (typeof event.stage !== "string" ||
          event.stage.length === 0 ||
          !isByteBounded(event.stage, MAX_ACCEPTED_PROGRESS_STAGE_BYTES))) ||
      typeof event.summary !== "string" ||
      event.summary.length === 0 ||
      !isByteBounded(event.summary, MAX_ACCEPTED_PROGRESS_SUMMARY_BYTES) ||
      (event.fraction !== undefined &&
        (typeof event.fraction !== "number" ||
          !Number.isFinite(event.fraction) ||
          event.fraction < 0 ||
          event.fraction > 1))
    ) {
      throw new MinecraftOperationStoreError(
        "operation progress event fields are invalid",
        path
      );
    }
    eventIds.add(event.eventId);
    previous = event.sequence;
  }
  if (
    (history.events.length > 0 && previous !== history.lastSequence) ||
    (history.events.length === 0 && history.lastSequence !== 0)
  ) {
    throw new MinecraftOperationStoreError(
      "operation progress lastSequence does not match the events",
      path
    );
  }
}

async function readJson(path: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (isErrno(error, "ENOENT")) throw error;
    throw new MinecraftOperationStoreError("operation record could not be read", path, {
      cause: error,
    });
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new MinecraftOperationStoreError("operation record is not valid JSON", path, {
      cause: error,
    });
  }
}

interface LockHandle {
  readonly token: string;
  release(): Promise<void>;
  held(): Promise<boolean>;
}

async function lockIsStale(lockPath: string, staleLockMs: number): Promise<boolean> {
  let entries: string[];
  try {
    entries = await readdir(lockPath);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return false;
    throw error;
  }
  const owners = entries.filter((entry) => entry.startsWith("owner-"));
  const target =
    owners.length === 1 ? join(lockPath, owners[0] as string) : lockPath;
  try {
    const info = await stat(target);
    return Date.now() - info.mtimeMs > staleLockMs;
  } catch {
    return false;
  }
}

/**
 * Moves a stale lock directory aside atomically. Only one contender can win
 * the rename; the loser retries the acquisition loop and observes the new
 * owner instead of deleting it.
 */
async function stealStaleLock(lockPath: string): Promise<void> {
  const graveyard = `${lockPath}.stale-${randomUUID()}`;
  try {
    await rename(lockPath, graveyard);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return;
    throw error;
  }
  await rm(graveyard, { recursive: true, force: true });
}

async function acquireLock(
  lockPath: string,
  lockTimeoutMs: number,
  staleLockMs: number
): Promise<LockHandle> {
  const startedAt = Date.now();
  const token = randomUUID();
  const ownerPath = join(lockPath, `owner-${token}`);
  for (;;) {
    try {
      await mkdir(lockPath);
      try {
        await writeFile(ownerPath, `${process.pid}:${token}`, "utf8");
      } catch (error) {
        await rm(lockPath, { recursive: true, force: true });
        throw error;
      }
      return {
        token,
        async release() {
          // Removing only our owner file is safe even when the directory now
          // belongs to another holder; rmdir then leaves their lock intact.
          await rm(ownerPath, { force: true });
          try {
            await rmdir(lockPath);
          } catch (error) {
            if (
              !isErrno(error, "ENOENT") &&
              !isErrno(error, "ENOTEMPTY") &&
              !isErrno(error, "EEXIST")
            ) {
              throw error;
            }
          }
        },
        async held() {
          try {
            await access(ownerPath);
            return true;
          } catch {
            return false;
          }
        },
      };
    } catch (error) {
      if (!isErrno(error, "EEXIST")) throw error;
      if (await lockIsStale(lockPath, staleLockMs)) {
        await stealStaleLock(lockPath);
        continue;
      }
      if (Date.now() - startedAt > lockTimeoutMs) {
        throw new MinecraftOperationStoreError(
          `timed out waiting for the ledger lock ${lockPath}`,
          lockPath
        );
      }
      await sleep(5 + Math.floor(Math.random() * 10));
    }
  }
}

export function createFileOperationStore(
  options: FileOperationStoreOptions
): MinecraftOperationStore {
  const root = options.directory;
  const lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const staleLockMs = options.staleLockMs ?? DEFAULT_STALE_LOCK_MS;

  async function versionsOf(
    directory: string
  ): Promise<{ readonly version: number; readonly path: string }[]> {
    let entries: string[];
    try {
      entries = await readdir(directory);
    } catch (error) {
      if (isErrno(error, "ENOENT")) return [];
      throw new MinecraftOperationStoreError(
        "operation record directory could not be listed",
        directory,
        { cause: error }
      );
    }
    const versions: { version: number; path: string }[] = [];
    for (const entry of entries) {
      const match = VERSION_FILE.exec(entry);
      if (match === null) continue;
      versions.push({ version: Number(match[1]), path: join(directory, entry) });
    }
    versions.sort((left, right) => right.version - left.version);
    return versions;
  }

  async function readVersionFile(
    path: string,
    namespace: string,
    operationId: string,
    expectedVersion: number
  ): Promise<MinecraftOperationRecord> {
    const record = validateRecord(
      await readJson(path),
      path,
      namespace,
      operationId
    );
    if (record.version !== expectedVersion) {
      throw new MinecraftOperationStoreError(
        "operation record version does not match its file name",
        path
      );
    }
    return record;
  }

  async function readLegacyRecord(
    namespace: string,
    operationId: string
  ): Promise<MinecraftOperationRecord | null> {
    const path = legacyRecordPath(root, namespace, operationId);
    let parsed: unknown;
    try {
      parsed = await readJson(path);
    } catch (error) {
      if (isErrno(error, "ENOENT")) return null;
      throw error;
    }
    return validateRecord(parsed, path, namespace, operationId);
  }

  async function readRecord(
    namespace: string,
    operationId: string
  ): Promise<MinecraftOperationRecord | null> {
    const directory = operationDirectory(root, namespace, operationId);
    const versions = await versionsOf(directory);
    if (versions.length > 0) {
      const latest = versions[0] as { version: number; path: string };
      return readVersionFile(latest.path, namespace, operationId, latest.version);
    }
    return readLegacyRecord(namespace, operationId);
  }

  async function writeVersion(
    directory: string,
    record: MinecraftOperationRecord
  ): Promise<boolean> {
    const path = join(directory, `v${record.version}.json`);
    const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify(record), "utf8");
    try {
      await link(temp, path);
      return true;
    } catch (error) {
      if (isErrno(error, "EEXIST")) return false;
      throw new MinecraftOperationStoreError(
        "operation record could not be created",
        path,
        { cause: error }
      );
    } finally {
      await rm(temp, { force: true });
    }
  }

  async function create(
    record: MinecraftOperationRecord
  ): Promise<
    | { readonly kind: "created" }
    | { readonly kind: "existing"; readonly record: MinecraftOperationRecord }
  > {
    const directory = operationDirectory(root, record.namespace, record.operationId);
    await mkdir(directory, { recursive: true });
    // A historical layout record must win over a fresh creation. Without this
    // check an upgraded process could dispatch an id that already exists.
    const legacy = await readLegacyRecord(record.namespace, record.operationId);
    if (legacy !== null) return { kind: "existing", record: legacy };
    const versions = await versionsOf(directory);
    const latest = versions[0];
    if (latest !== undefined && latest.version >= record.version) {
      return {
        kind: "existing",
        record: await readVersionFile(
          latest.path,
          record.namespace,
          record.operationId,
          latest.version
        ),
      };
    }
    const created = await writeVersion(directory, record);
    if (created) return { kind: "created" };
    const existing = await readRecord(record.namespace, record.operationId);
    if (existing === null) {
      throw new MinecraftOperationStoreError(
        "operation record disappeared during creation",
        directory
      );
    }
    return { kind: "existing", record: existing };
  }

  async function update(
    record: MinecraftOperationRecord,
    expectedVersion: number
  ): Promise<
    | { readonly kind: "updated"; readonly record: MinecraftOperationRecord }
    | { readonly kind: "conflict" }
    | { readonly kind: "missing" }
  > {
    const directory = operationDirectory(root, record.namespace, record.operationId);
    const current = await readRecord(record.namespace, record.operationId);
    if (current === null) return { kind: "missing" };
    if (current.version !== expectedVersion) return { kind: "conflict" };
    const next: MinecraftOperationRecord = {
      ...record,
      version: current.version + 1,
    };
    await mkdir(directory, { recursive: true });
    // Exclusive creation is the compare-and-set. A stale writer whose lock was
    // reclaimed cannot overwrite a newer state because that version file
    // already exists.
    const written = await writeVersion(directory, next);
    if (!written) return { kind: "conflict" };
    return { kind: "updated", record: next };
  }

  async function remove(
    namespace: string,
    operationId: string,
    version: number
  ): Promise<void> {
    const directory = operationDirectory(root, namespace, operationId);
    const path = join(directory, `v${version}.json`);
    await rm(path, { force: true });
    try {
      await rmdir(directory);
    } catch {
      // Another committed version still exists; keep the directory.
    }
  }

  async function list(
    namespace: string
  ): Promise<readonly MinecraftOperationRecord[]> {
    const directory = namespaceDirectory(root, namespace);
    let entries: string[];
    try {
      entries = await readdir(directory);
    } catch (error) {
      if (isErrno(error, "ENOENT")) return [];
      throw new MinecraftOperationStoreError(
        "operation namespace could not be listed",
        directory,
        { cause: error }
      );
    }
    const records = new Map<string, MinecraftOperationRecord>();
    for (const entry of entries) {
      if (entry.startsWith("op-")) {
        const versions = await versionsOf(join(directory, entry));
        const latest = versions[0];
        if (latest === undefined) continue;
        const parsed = await readJson(latest.path);
        const operationId =
          typeof (parsed as { operationId?: unknown }).operationId === "string"
            ? (parsed as { operationId: string }).operationId
            : "";
        const record = validateRecord(parsed, latest.path, namespace, operationId);
        records.set(record.operationId, record);
        continue;
      }
      if (!entry.endsWith(".json")) continue;
      const path = join(directory, entry);
      const parsed = await readJson(path);
      if (typeof parsed !== "object" || parsed === null) {
        throw new MinecraftOperationStoreError("operation record is not an object", path);
      }
      const candidate = parsed as Partial<MinecraftOperationRecord>;
      if (
        candidate.format !== OPERATION_LEDGER_FORMAT ||
        candidate.schemaVersion !== OPERATION_LEDGER_SCHEMA_VERSION ||
        typeof candidate.namespace !== "string" ||
        typeof candidate.operationId !== "string"
      ) {
        throw new MinecraftOperationStoreError(
          "operation record format or schema version is unsupported",
          path
        );
      }
      if (candidate.namespace !== namespace) continue;
      const record = validateRecord(parsed, path, namespace, candidate.operationId);
      // A migrated record in the immutable layout is newer and wins.
      if (!records.has(record.operationId)) records.set(record.operationId, record);
    }
    return [...records.values()];
  }

  async function withNamespaceLock<T>(
    namespace: string,
    task: (guard: MinecraftOperationLockGuard) => Promise<T>
  ): Promise<T> {
    const directory = namespaceDirectory(root, namespace);
    await mkdir(directory, { recursive: true });
    const lock = await acquireLock(
      join(directory, ".reserve.lock"),
      lockTimeoutMs,
      staleLockMs
    );
    const guard: MinecraftOperationLockGuard = Object.freeze({
      held: () => lock.held(),
    });
    try {
      return await task(guard);
    } finally {
      await lock.release();
    }
  }

  return {
    create,
    read: readRecord,
    update,
    remove,
    list,
    withNamespaceLock,
  };
}
