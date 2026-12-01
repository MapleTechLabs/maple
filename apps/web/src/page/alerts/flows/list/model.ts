import { V2AlertFlow } from "@maple/domain/http/v2"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Schema } from "effect"
import { defineMessageUnion } from "foldkit/message"
import { LoadOutcome } from "../../../kit/load-schemas"

// `/alerts/flows`: every alert flow in one table, or the templates to start one from.

export const Model = Schema.Struct({
	/** `null` until the list answers. */
	flows: Schema.NullOr(Schema.Array(V2AlertFlow)),
	failure: Schema.NullOr(LoadFailure),
})
export type Model = typeof Model.Type

export const Message = defineMessageUnion({
	CompletedFetchFlows: { result: LoadOutcome(Schema.Array(V2AlertFlow)) },
	ClickedRetry: {},
})
export type Message = typeof Message.Type
