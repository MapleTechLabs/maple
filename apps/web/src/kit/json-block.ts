import { Schema } from "effect"

/** A value as indented JSON text, for `jsonBlock`. */
export const prettyJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown, { space: 2 }))
