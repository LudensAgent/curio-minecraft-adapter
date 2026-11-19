/**
 * Boundary helpers shared by the knowledge declaration and manual validators.
 * `DeclarationError` is re-exported from the public knowledge entry because
 * sibling package entries reuse its coded error shape; the shape helpers stay
 * internal to the knowledge and Base modules.
 */

/** Shared shape for a declaration failure with a stable code and field. */
export class DeclarationError<Code extends string = string> extends Error {
  readonly code: Code;
  readonly field: string;
  readonly assetId?: string;

  constructor(
    name: string,
    code: Code,
    field: string,
    message: string,
    assetId?: string
  ) {
    super(`${field}: ${message}`);
    this.name = name;
    this.code = code;
    this.field = field;
    if (assetId !== undefined) this.assetId = assetId;
  }
}

export function asRecord(
  value: unknown,
  label: string
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

export function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}
