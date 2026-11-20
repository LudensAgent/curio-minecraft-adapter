/**
 * Compatibility re-export of the adapter-owned L5 observation intake.
 *
 * The mapping now lives in `src/observations/intake.ts` so the Host can expose
 * `subscribeObservations` without depending on an example file. This module
 * stays only for existing consumers that imported the example path.
 */

export * from "../../src/observations/intake.ts";
