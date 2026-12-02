// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Supabase's card Model and messages. */
import { FlowSpec } from "../../sources/connect/flow"
import { UiSchema } from "@effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import { SupabaseProjectRef } from "@maple/primitives"
import { Schema } from "effect"
import {
	PendingSupabaseSwitch,
	SupabaseSwitchKind,
} from "../../../../page/infra-integrations/supabase/integration/supabase"

export const SupabaseCardModel = Schema.Struct({
	isSyncing: Schema.Boolean,
	/** At most one per project: a project's switches lock while its write and status re-read are out. */
	pending: Schema.Array(PendingSupabaseSwitch),
	/** The card's clock once its minute tick has read one; null follows the page's. */
	clockMs: Schema.NullOr(Schema.Number),
	/** The page's connect count already answered with a sync. */
	seenConnects: Schema.Number,
})
export type SupabaseCardModel = typeof SupabaseCardModel.Type

export const initSupabaseCard = (seenConnects = 0): SupabaseCardModel => ({
	isSyncing: false,
	pending: [],
	clockMs: null,
	seenConnects,
})

export const SupabaseCardMessage = UiSchema.TaggedEnum({
	ClickedSync: {},
	CompletedSync: { failure: Schema.NullOr(LoadFailure) },
	/** Every minute while the connected card is shown, so its window and ages advance. */
	TickedClock: { nowMs: Schema.Number },
	/** The page saw a new connect: list the organization's projects now. */
	Connected: { version: Schema.Number },
	/** A project row's Metrics, Logs or Drain switch (a drain is created or deleted at Supabase). */
	ToggledSwitch: { ref: SupabaseProjectRef, kind: SupabaseSwitchKind, enabled: Schema.Boolean },
	/** A Features row: sets that switch on every project that can take the change. */
	ToggledFeature: { kind: SupabaseSwitchKind },
	/** A switch's write ended; a success has its status re-read landed already. */
	CompletedSwitch: {
		ref: SupabaseProjectRef,
		kind: SupabaseSwitchKind,
		enabled: Schema.Boolean,
		failure: Schema.NullOr(LoadFailure),
	},
	ClickedConnect: {},
	ClickedDisconnect: {},
	ClosedDisconnect: {},
	ConfirmedDisconnect: {},
	ClickedRetry: {},
	/** `/sources/new`: where the flow stands, reported each time it changes. */
	ReportedFlow: { spec: FlowSpec },
})
export type SupabaseCardMessage = typeof SupabaseCardMessage.Type
