import { V2AlertFlow, V2AlertFlowRun } from "@maple/domain/http/v2"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Schema } from "effect"
import { defineMessageUnion } from "foldkit/message"
import { LoadOutcome } from "../../../kit/load-schemas"

// `/alerts/flows`: every alert flow in one table, or the templates to start one from.

export const LastRuns = Schema.Record(Schema.String, Schema.NullOr(V2AlertFlowRun))

export const Model = Schema.Struct({
	/** `null` until the list answers. */
	flows: Schema.NullOr(Schema.Array(V2AlertFlow)),
	failure: Schema.NullOr(LoadFailure),
	/** Each flow's latest run by flow id, once read; `null` for a flow that never ran. */
	lastRuns: LastRuns,
})
export type Model = typeof Model.Type

export const Message = defineMessageUnion({
	CompletedFetchFlows: { result: LoadOutcome(Schema.Array(V2AlertFlow)) },
	CompletedFetchLastRuns: { runs: LastRuns },
	ClickedRetry: {},
})
export type Message = typeof Message.Type
