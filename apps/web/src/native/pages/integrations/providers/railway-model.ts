// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Railway's card Model and messages. */
import { UiSchema } from "@effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import * as Field from "@maple/views/kit/Field"
import { Schema } from "effect"
import { FlowSpec } from "../../sources/connect/flow"

export const RailwayCardModel = Schema.Struct({
	/** The token form, for a first connect or Update credential. */
	connect: Schema.Struct({
		token: Field.Model,
		isSubmitting: Schema.Boolean,
		error: Schema.NullOr(Schema.String),
	}),
	isRotating: Schema.Boolean,
	isSyncing: Schema.Boolean,
})
export type RailwayCardModel = typeof RailwayCardModel.Type

export const initRailwayCard = (): RailwayCardModel => ({
	connect: { token: Field.init(), isSubmitting: false, error: null },
	isRotating: false,
	isSyncing: false,
})

export const RailwayCardMessage = UiSchema.TaggedEnum({
	ChangedToken: { value: Schema.String },
	FocusedToken: {},
	BlurredToken: {},
	SubmittedToken: {},
	SucceededConnect: { title: Schema.String, description: Schema.String },
	FailedConnect: { error: Schema.String },
	ClickedSync: {},
	CompletedSync: { failure: Schema.NullOr(LoadFailure) },
	ClickedRotate: {},
	ClickedRotateCancel: {},
	/** Every 15 s while environments wait for their first sync. */
	TickedSettle: {},
	ClickedDisconnect: {},
	ClosedDisconnect: {},
	ConfirmedDisconnect: {},
	ClickedRetry: {},
	/** `/sources/new`: where the flow stands, reported each time it changes. */
	ReportedFlow: { spec: FlowSpec },
})
export type RailwayCardMessage = typeof RailwayCardMessage.Type
