/**
 * Minimal file-backed operation ledger store.
 *
 * One JSON file per operation, exclusive creation through a hard link, and
 * conditional updates under a directory lock. The store makes no decision
 * about dispatch; it only persists records atomically enough that a second
 * process cannot claim the same operation.
 */

import { randomUUID } from "node:crypto";
import {
  link,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

import { sha256Hex } from "./identity.ts";
import {
  MinecraftOperationStoreError,
  OPERATION_LEDGER_FORMAT,
  OPERATION_LEDGER_SCHEMA_VERSION,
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

function recordPath(root: string, namespace: string, operationId: string): string {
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
  return value as MinecraftOperationRecord;
}

async function acquireLock(
  lockPath: string,
  lockTimeoutMs: number,
  staleLockMs: number
): Promise<() => Promise<void>> {
  const startedAt = Date.now();
  for (;;) {
    try {
      await mkdir(lockPath);
      return async () => {
        await rm(lockPath, { recursive: true, force: true });
      };
    } catch (error) {
      if (!isErrno(error, "EEXIST")) throw error;
      try {
        const info = await stat(lockPath);
        if (Date.now() - info.mtimeMs > staleLockMs) {
          await rm(lockPath, { recursive: true, force: true });
          continue;
        }
      } catch {
        // The lock disappeared between attempts; retry immediately.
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

  async function readRecord(
    namespace: string,
    operationId: string
  ): Promise<MinecraftOperationRecord | null> {
    const path = recordPath(root, namespace, operationId);
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if (isErrno(error, "ENOENT")) return null;
      throw new MinecraftOperationStoreError("operation record could not be read", path, {
        cause: error,
      });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new MinecraftOperationStoreError(
        "operation record is not valid JSON",
        path,
        { cause: error }
      );
    }
    return validateRecord(parsed, path, namespace, operationId);
  }

  async function create(
    record: MinecraftOperationRecord
  ): Promise<
    | { readonly kind: "created" }
    | { readonly kind: "existing"; readonly record: MinecraftOperationRecord }
  > {
    const directory = namespaceDirectory(root, record.namespace);
    await mkdir(directory, { recursive: true });
    const path = recordPath(root, record.namespace, record.operationId);
    const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify(record), "utf8");
    try {
      // Hard-link creation is atomic and refuses an existing destination, so
      // a concurrent creator can never observe a partially written record.
      await link(temp, path);
      return { kind: "created" };
    } catch (error) {
      if (!isErrno(error, "EEXIST")) {
        throw new MinecraftOperationStoreError(
          "operation record could not be created",
          path,
          { cause: error }
        );
      }
      const existing = await readRecord(record.namespace, record.operationId);
      if (existing === null) {
        throw new MinecraftOperationStoreError(
          "operation record disappeared during creation",
          path
        );
      }
      return { kind: "existing", record: existing };
    } finally {
      await rm(temp, { force: true });
    }
  }

  async function update(
    record: MinecraftOperationRecord,
    expectedVersion: number
  ): Promise<
    | { readonly kind: "updated"; readonly record: MinecraftOperationRecord }
    | { readonly kind: "conflict" }
    | { readonly kind: "missing" }
  > {
    const path = recordPath(root, record.namespace, record.operationId);
    const release = await acquireLock(`${path}.lock`, lockTimeoutMs, staleLockMs);
    try {
      const current = await readRecord(record.namespace, record.operationId);
      if (current === null) return { kind: "missing" };
      if (current.version !== expectedVersion) return { kind: "conflict" };
      const next: MinecraftOperationRecord = {
        ...record,
        version: current.version + 1,
      };
      const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
      await writeFile(temp, JSON.stringify(next), "utf8");
      await rename(temp, path);
      return { kind: "updated", record: next };
    } finally {
      await release();
    }
  }

  async function list(namespace: string): Promise<readonly MinecraftOperationRecord[]> {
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
    const records: MinecraftOperationRecord[] = [];
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      const path = join(directory, entry);
      let text: string;
      try {
        text = await readFile(path, "utf8");
      } catch (error) {
        throw new MinecraftOperationStoreError(
          "operation record could not be read while listing",
          path,
          { cause: error }
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (error) {
        throw new MinecraftOperationStoreError(
          "operation record is not valid JSON while listing",
          path,
          { cause: error }
        );
      }
      if (typeof parsed !== "object" || parsed === null) {
        throw new MinecraftOperationStoreError("operation record is not an object", path);
      }
      const record = parsed as Partial<MinecraftOperationRecord>;
      if (
        record.format !== OPERATION_LEDGER_FORMAT ||
        record.schemaVersion !== OPERATION_LEDGER_SCHEMA_VERSION ||
        typeof record.namespace !== "string"
      ) {
        throw new MinecraftOperationStoreError(
          "operation record format or schema version is unsupported",
          path
        );
      }
      if (record.namespace !== namespace) continue;
      records.push(validateRecord(parsed, path, namespace, String(record.operationId)));
    }
    return records;
  }

  async function withNamespaceLock<T>(
    namespace: string,
    task: () => Promise<T>
  ): Promise<T> {
    const directory = namespaceDirectory(root, namespace);
    await mkdir(directory, { recursive: true });
    const release = await acquireLock(
      join(directory, ".reserve.lock"),
      lockTimeoutMs,
      staleLockMs
    );
    try {
      return await task();
    } finally {
      await release();
    }
  }

  return {
    create,
    read: readRecord,
    update,
    list,
    withNamespaceLock,
  };
}
