import { Schema } from "effect"

/**
 * Encodes plain data (non-cyclic, JSON-compatible values) to compact JSON text.
 * Synchronous because encoding known plain data cannot fail with a recoverable domain error.
 */
export const encodePlainJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
