/**
 * Exact-equality helpers shared by the binding plan and the registration plan.
 *
 * Both seams must compare the same L6 records in exactly the same way; keeping
 * one implementation prevents a binding from being accepted by one path and
 * rejected by the other.
 */

import type { ContractRef } from "@ludensagent/capabilities/registry";
import type { ImplementationBinding } from "@ludensagent/capabilities/registry/types";

export function sameImplementationBinding(
  left: ImplementationBinding,
  right: ImplementationBinding
): boolean {
  return (
    left.bindingKey === right.bindingKey &&
    left.implementationId === right.implementationId &&
    left.implementationVersion === right.implementationVersion
  );
}

export function sameContractRef(left: ContractRef, right: ContractRef): boolean {
  return left.id === right.id && left.version === right.version;
}
