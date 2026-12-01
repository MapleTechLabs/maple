import { AlertFlowRunId } from "@maple/domain/http"
import { V2AlertFlow, V2AlertFlowRun } from "@maple/domain/http/v2"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Schema } from "effect"
import { defineMessageUnion } from "foldkit/message"
import { LoadOutcome } from "../../../kit/load-schemas"

// `/alerts/flows/runs/:runId`: one run's steps, in order, and the context its branches read.

export const Model = Schema.Struct({
	runId: Schema.NullOr(AlertFlowRunId),
	load: Schema.Literals(["Loading", "Ready", "Failed", "Missing"]),
	failure: Schema.NullOr(LoadFailure),
	run: Schema.NullOr(V2AlertFlowRun),
	/** The flow, for its name and each step's kind; `null` until read, or if it was deleted. */
	flow: Schema.NullOr(V2AlertFlow),
	/** The flow could not be read (not deleted): steps show without their kinds until a retry. */
	isFlowFailed: Schema.Boolean,
})
export type Model = typeof Model.Type

export const Message = defineMessageUnion({
	CompletedFetchRun: { result: LoadOutcome(V2AlertFlowRun) },
	CompletedFetchFlow: { result: LoadOutcome(V2AlertFlow) },
	ClickedRetry: {},
	ClickedRetryFlow: {},
})
export type Message = typeof Message.Type
