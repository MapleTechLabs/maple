import { Schema } from "effect"

// Copy status for targets in the span detail panel.

export const CopyStatus = Schema.Literals(["idle", "copied", "error"])
export type CopyStatus = typeof CopyStatus.Type

/** `useCopy` per copy target: the status and the generation a reset must match. */
export const CopyState = Schema.Struct({ status: CopyStatus, generation: Schema.Number })
export type CopyState = typeof CopyState.Type
