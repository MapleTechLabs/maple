/** `/sources/new`'s Model, messages, its create and its first-data read. */
import { Command, Query, UiSchema } from "effect/ui"
import { V2Source, V2SourceUpdateParams } from "@maple/domain/http/v2"
import { PushSourcePlatform, SourceId, SourceSignal } from "@maple/primitives"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Clock, Effect, Schema } from "effect"
import * as Rules from "../model/kit/rules"
import { AttributeField, ExpiryChoice, expiresAtOf } from "../model/kit/rules"
import { MapleApiV2Client } from "../../../platform/api-clients"
import { DataIntegration } from "../../../route/data-integrations"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { SourcesListTag } from "../../../queries/sources"
import { FlowSpec, FlowStage } from "./flow"

/** The create's answer: the source and its one-time token, held in memory only. */
export const Created = Schema.Struct({ source: V2Source, secret: Schema.String })
export type Created = typeof Created.Type

export const ConnectModel = Schema.Struct({
	/** The picker's search: narrows every group by label and description. */
	search: Schema.String,
	name: Schema.String,
	isAdvancedOpen: Schema.Boolean,
	rules: Rules.Model,
	isSaving: Schema.Boolean,
	created: Schema.NullOr(Created),
	/** Where the chosen integration's flow stands, as it last reported. */
	spec: Schema.NullOr(FlowSpec),
	/** The integration's current step: Connect, Choose data or Go live. */
	stage: FlowStage,
	/** A target was added in this visit: WarpStream's step is done (its targets read as Prometheus ones). */
	hasAddedTarget: Schema.Boolean,
})
export type ConnectModel = typeof ConnectModel.Type

export const ConnectMessage = UiSchema.TaggedEnum({
	ChangedSearch: { value: Schema.String },
	ClickedPushPlatform: { platform: PushSourcePlatform },
	ClickedIntegration: { integration: DataIntegration },
	ChangedName: { value: Schema.String },
	ToggledAdvanced: {},
	ToggledSignal: { signal: SourceSignal },
	ChangedRateLimit: { value: Schema.String },
	ChangedAttribute: { rowId: Schema.String, field: AttributeField, value: Schema.String },
	PickedMode: { rowId: Schema.String, value: Schema.String },
	ClickedRemoveAttribute: { rowId: Schema.String },
	ClickedAddAttribute: {},
	PickedExpiry: { value: Schema.String },
	/** An arrow key in a toggle group: focus moves, nothing is picked. */
	ArrowedToggle: { label: Schema.String, index: Schema.Number },
	Noop: {},
	SubmittedForm: {},
	CompletedCreate: { created: Schema.NullOr(Created), failure: Schema.NullOr(LoadFailure) },
	/** The push form's Back: leaves for the picker. */
	ClickedBack: {},
	/** The footer: the integration's next step, or the one before it. */
	ClickedContinue: {},
	ClickedStepBack: {},
	/** The drawer's way out on the last step, where the page links to the source instead. */
	ClickedDone: {},
	ReportedFlow: { spec: FlowSpec },
	/** The flow changed the sources; `added`: a new target (WarpStream's step). */
	WroteSource: { added: Schema.Boolean },
	/** The first-data poll's tick. */
	TickedPoll: {},
	ClickedRetryGrants: {},
})
export type ConnectMessage = typeof ConnectMessage.Type
const Msg = ConnectMessage

/** `sources.create` with the rules payload; the expiry resolves against the clock at submit. */
export class CreateSource extends Command.Service<CreateSource>()("sources/Create", {
	args: {
		name: Schema.String,
		platform: PushSourcePlatform,
		rules: V2SourceUpdateParams,
		expiry: ExpiryChoice,
	},
	success: Msg,
	invalidates: () => [SourcesListTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ name, platform, rules, expiry }) =>
					Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
						client.sources.create({
							payload: {
								name,
								platform,
								...rules,
								expires_at: expiresAtOf(expiry, nowMs) ?? null,
							},
						}),
					).pipe(
						Effect.match({
							onSuccess: ({ secret, ...source }) =>
								Msg.CompletedCreate({ created: { source, secret }, failure: null }),
							onFailure: (error) =>
								Msg.CompletedCreate({ created: null, failure: toLoadFailure(error) }),
						}),
					),
		),
	)
}

/** The created source, re-read every 5 s until its first data arrives. */
export class ReadCreatedSource extends Query.Service<ReadCreatedSource>()("sources/ReadCreated", {
	args: { id: SourceId },
	success: V2Source,
	error: LoadFailure,
	staleTime: "0 seconds",
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ id }: { readonly id: SourceId }) =>
					client.sources.retrieve({ params: { id } }).pipe(Effect.mapError(toLoadFailure)),
		),
	)
}

export const POLL_SECONDS = 5

/** One poll: the created source read again. */
export class PollCreatedSource extends Command.Service<PollCreatedSource>()("sources/PollCreated", {
	args: {},
	invalidates: () => [ReadCreatedSource],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Re-reads the viewer's session grants after a failure. */
export class RetryConnectGrants extends Command.Service<RetryConnectGrants>()("sources/RetryConnectGrants", {
	invalidates: () => [ReadSessionGrants],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** A new step or source starts at the top; the scroll area otherwise keeps the old offset. */
export const ScrollFlowToTop = Command.make("sources/ScrollFlowToTop", {}, () =>
	Effect.sync(() => {
		document.querySelector('[data-slot="page-scroll-area"]')?.scrollTo({ top: 0 })
		// Onboarding's drawer: the sheet panel's viewport around the flow.
		document
			.querySelector("[data-connect-flow-scroll]")
			?.closest('[data-slot="scroll-area-viewport"]')
			?.scrollTo({ top: 0 })
		return Msg.Noop()
	}),
)
