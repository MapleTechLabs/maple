// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Railway's card on `/integrations?integration=railway`, as `page/infra-integrations/railway/integration`:
 * the connection with its environments, Sync now, Update credential (a token form, shown anyway
 * once Railway rejects the saved token), and a 15 s re-read while environments wait for a first sync.
 */
import { Command, Subscription } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { RailwayConnectRequest, type RailwayIntegrationStatus } from "@maple/domain/http"
import { displayError, isUnexpectedError } from "@maple/web-data/lib/error-messages"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import * as Field from "@maple/views/kit/Field"
import { Effect, Option, Schema, Stream, String as Str } from "effect"
import {
	connectedToastOf,
	unsyncedEnvironments,
} from "../../../../page/infra-integrations/railway/integration/railway"
import { successOf } from "../../../../page/infra-integrations/kit/success-of"
import { MapleInternalApiClient } from "../../../../platform/api-clients"
import { ShowToast } from "../../../app-requests"
import { RailwayStatus } from "../../../queries/integrations"
import { type ProviderCardEvent, ProviderCardEvents, ProviderCardProps } from "../detail/provider-card"
import { RetryStatuses } from "../hub-messages"
import { keyedOf } from "../statuses"
import { RailwayCardMessage as Msg, RailwayCardModel, initRailwayCard } from "./railway-model"
import { railwayCardView } from "./railway-view"
import { RailwayFlowView, railwayFlowSpec } from "./railway-flow"
import { reportFlow } from "../../sources/connect/flow"

export { RailwayCardMessage } from "./railway-model"

const decodeConnectRequest = Schema.decodeUnknownOption(RailwayConnectRequest)

const AnsweredConnected = Schema.TaggedStruct("Connected", {
	title: Schema.String,
	description: Schema.String,
})
const AnsweredRefused = Schema.TaggedStruct("Refused", { error: Schema.String })

/** Saves the token once Railway accepted it; answers the toast, or why Railway refused it. */
export class ConnectRailway extends Command.Service<ConnectRailway>()("integrations/ConnectRailway", {
	args: { token: Schema.String, mode: Schema.Literals(["connect", "rotate"]) },
	success: Schema.Union([AnsweredConnected, AnsweredRefused]),
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleInternalApiClient
			return ({ token, mode }) =>
				client.integrations.railwayConnect({ payload: new RailwayConnectRequest({ token }) }).pipe(
					Effect.map((status) => AnsweredConnected.make(connectedToastOf(status, mode))),
					Effect.catch((error) => {
						const presentation = displayError(error)
						return Effect.succeed(
							AnsweredRefused.make({
								error: isUnexpectedError(presentation)
									? "Couldn't connect Railway."
									: presentation.message,
							}),
						)
					}),
				)
		}),
	)
}

/** Polls every environment now. */
export class SyncRailway extends Command.Service<SyncRailway>()("integrations/SyncRailway", {
	args: {},
	error: LoadFailure,
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleInternalApiClient
			return () => client.integrations.railwaySync().pipe(Effect.asVoid, Effect.mapError(toLoadFailure))
		}),
	)
}

export const RailwayCardDef = Html.component({
	name: "RailwayCard",
	props: ProviderCardProps,
	model: RailwayCardModel,
	message: Msg,
	events: ProviderCardEvents,
	queries: {
		status: { query: RailwayStatus, args: ({ props }) => ({ orgId: props.orgId }) },
	},
})

type Impl = Parameters<typeof RailwayCardDef.make>[0]
type Queries = Parameters<Parameters<typeof RailwayCardDef.view>[0]>[0]["queries"]

const statusOf = (queries: Queries): RailwayIntegrationStatus | null =>
	successOf(keyedOf(queries.status).data)

const reread = RetryStatuses.make({ names: ["railway"] })

const update: Impl["update"] = {
	ChangedToken: ($, { value }) =>
		$.evolve({ connect: (connect) => ({ ...connect, token: Field.changedValue(connect.token, value) }) }),
	FocusedToken: ($) =>
		$.evolve({ connect: (connect) => ({ ...connect, token: Field.focusedControl(connect.token) }) }),
	BlurredToken: ($) =>
		$.evolve({ connect: (connect) => ({ ...connect, token: Field.blurredControl(connect.token) }) }),
	SubmittedToken: ($) => {
		const connect = $.model.connect
		if (connect.isSubmitting) return $
		const mode = $.model.isRotating || statusOf($.queries)?.authFailed === true ? "rotate" : "connect"
		return Option.match(decodeConnectRequest({ token: Str.trim(connect.token.value) }), {
			onNone: () => $,
			onSome: (request) =>
				$.evolve({ connect: { ...connect, isSubmitting: true, error: null } }).run(
					ConnectRailway.make({ token: request.token, mode }).pipe(
						Command.map((answer) =>
							answer._tag === "Refused"
								? Msg.FailedConnect({ error: answer.error })
								: Msg.SucceededConnect({
										title: answer.title,
										description: answer.description,
									}),
						),
					),
				),
		})
	},
	// The toast, a cleared form, the form closed, and the status re-read.
	SucceededConnect: ($, { title, description }) =>
		$.evolve({ connect: initRailwayCard().connect, isRotating: false }).run(
			ShowToast.make({ type: "success", title, description }),
			reread,
		),
	FailedConnect: ($, { error }) =>
		$.evolve({ connect: (connect) => ({ ...connect, isSubmitting: false, error }) }),
	ClickedSync: ($) =>
		$.model.isSyncing
			? $
			: $.evolve({ isSyncing: true }).run(
					SyncRailway.make({}).pipe(
						Command.match({
							onSuccess: () => Msg.CompletedSync({ failure: null }),
							onFailure: (failure) => Msg.CompletedSync({ failure }),
						}),
					),
				),
	CompletedSync: ($, { failure }) =>
		$.evolve({ isSyncing: false }).run(
			failure === null
				? reread
				: ShowToast.make({
						type: "error",
						title: "Couldn't sync Railway",
						description: failure.message,
					}),
		),
	ClickedRotate: ($) => $.evolve({ isRotating: true }),
	ClickedRotateCancel: ($) => $.evolve({ isRotating: false }),
	TickedSettle: ($) => $.run(reread),
	ClickedDisconnect: ($) => $.emit(ProviderCardEvents.ClickedDisconnect()),
	ClosedDisconnect: ($) => $.emit(ProviderCardEvents.ClosedDisconnect()),
	ConfirmedDisconnect: ($) => $.emit(ProviderCardEvents.ConfirmedDisconnect()),
	ClickedRetry: ($) => $.emit(ProviderCardEvents.ClickedRetryStatus({ name: "railway" })),
	ReportedFlow: ($, { spec }) => $.emit(ProviderCardEvents.ReportedFlow({ spec })),
}

/** Environments wait for a first sync on a healthy connection: re-read every 15 s until none do. */
export const isSettling = (status: RailwayIntegrationStatus | null): boolean =>
	status !== null && status.connected && !status.authFailed && unsyncedEnvironments(status) > 0

export const railwayCardImpl: Impl = {
	init: ($) => $.set(initRailwayCard()),
	update,
	subscriptions: ($) => [
		reportFlow(
			$.props.flow === undefined ? null : railwayFlowSpec(statusOf($.queries), $.model),
			(spec) => Msg.ReportedFlow({ spec }),
		),
		Subscription.make("railway-settle", isSettling(statusOf($.queries)), (active) =>
			active
				? Stream.tick("15 seconds").pipe(
						Stream.drop(1),
						Stream.map(() => Msg.TickedSettle()),
					)
				: Stream.empty,
		),
	],
	view: (h, model) =>
		h.props.flow === undefined
			? railwayCardView(h, h.props, model, keyedOf(h.queries.status))
			: RailwayFlowView(h, {
					stage: h.props.flow.stage,
					model,
					status: statusOf(h.queries),
					nowMs: h.props.nowMs,
					timeZone: h.props.timeZone,
				}),
}

export const RailwayCard = RailwayCardDef.make(railwayCardImpl)

export const mountRailwayCard = <M>(
	h: Html.H<M>,
	props: ProviderCardProps,
	onEvent: (event: ProviderCardEvent) => M | undefined,
) => RailwayCard(h, { key: "railway-card", props, onEmit: onEvent })

/** Every layer Railway's writes need. */
export const railwayCardLayers = [ConnectRailway.layer, SyncRailway.layer] as const
