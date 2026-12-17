// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `/sources/new?integration=`'s current step (Effect UI): the integrations page's connect flow (the
 * popup, its callback and relays, the shared disconnect) around the provider's flow, mounted from
 * `PROVIDER_CARDS` with `flow` props. A provider whose card draws no flow of its own is the generic
 * one: its card to connect, then its overview as Go live. The page hears where the flow stands.
 */
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as Policy from "@maple/domain/policy"
import { Array as Arr, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { DataIntegration } from "../../../route/data-integrations"
import { overviewOf } from "../../integrations/model/derive"
import { ShowToast } from "../../../app-requests"
import { LiveChecklist } from "../../../kit/LiveChecklist"
import { RelativeTime } from "../../../kit/RelativeTime"
import { FlowColumns } from "../../../kit/ConnectFlow"
import { IntegrationsHubMessage as HubMsg, RetryStatuses } from "../../integrations/hub-messages"
import * as Detail from "../../integrations/detail/connect-flow"
import {
	cardMessage,
	commandsOf,
	completeOAuthReturn,
	connectSubscriptionsWith,
} from "../../integrations/detail/detail-page"
import { ProviderCardEvents, type ProviderCardEvent } from "../../integrations/detail/provider-card"
import { mountProviderCard } from "../../integrations/detail/provider-cards"
import { statusesOf } from "../../integrations/statuses"
import { FlowSpec, FlowStage, reportFlow } from "./flow"
import { flowQueries, genericFlowOf, hasOwnFlow } from "./generic-flow"

export const ConnectFlowHostProps = Schema.Struct({
	integration: DataIntegration,
	orgId: Schema.String,
	timeZone: Schema.String,
	nowMs: Schema.Number,
	grants: Schema.Array(Policy.PermissionName),
	stage: FlowStage,
	hasAddedTarget: Schema.Boolean,
})
export type ConnectFlowHostProps = typeof ConnectFlowHostProps.Type

export const ConnectFlowHostEvents = UiSchema.TaggedEnum({
	/** Where the flow stands, each time it changes. */
	Reported: { spec: FlowSpec },
	/** A write that changes the sources (`added`: a new target, WarpStream's step): the page reads them again. */
	Wrote: { added: Schema.Boolean },
})

const Msg = UiSchema.TaggedEnum({
	Hub: { message: HubMsg },
	Card: { event: ProviderCardEvents },
	ReportedGeneric: { spec: FlowSpec },
})
type Msg = typeof Msg.Type

export const ConnectFlowHostDef = Html.component({
	name: "ConnectFlowHost",
	props: ConnectFlowHostProps,
	model: Detail.DetailState,
	message: Msg,
	events: ConnectFlowHostEvents,
	queries: flowQueries,
})

type Impl = Parameters<typeof ConnectFlowHostDef.make>[0]
type Step = Parameters<Extract<Impl["update"], { readonly Hub: unknown }>["Hub"]>[0]
type Queries = Parameters<Parameters<typeof ConnectFlowHostDef.view>[0]>[0]["queries"]

const hub = (message: HubMsg) => Msg.Hub({ message })

const applied = ($: Step, step: Detail.DetailStep) =>
	$.evolve(step.state).run(
		...Arr.map(commandsOf(step.effects), (command) =>
			Command.map(command, (message) => (Component.isNoop(message) ? message : hub(message))),
		),
	)

const canManage = ($: Step) => Policy.can($.props.grants, "integrations:manage")

const nowOf = (queries: Queries, fallback: number) =>
	AsyncResult.isSuccess(queries.clock) ? queries.clock.value : fallback

/** The flow the generic path reports: answered from the integration's overview. */
const genericSpecOf = (props: ConnectFlowHostProps, queries: Queries) =>
	hasOwnFlow(props.integration)
		? null
		: genericFlowOf(overviewOf(statusesOf(queries), nowOf(queries, props.nowMs), props.integration))

export const connectFlowHostImpl = {
	// The provider return this load carries (a callback that landed on this page), finished here.
	init: ($) =>
		$.set(Detail.initDetail()).run(
			Command.map(completeOAuthReturn, (message) =>
				Component.isNoop(message) ? message : hub(message),
			),
		),
	update: {
		Hub: ($, { message }) =>
			HubMsg.match(message, {
				ClickedConnect: () =>
					applied($, Detail.clickedConnect($.model, $.props.integration, canManage($))),
				ClickedOpenGithubInstallPage: () =>
					applied($, Detail.clickedConnect($.model, $.props.integration, canManage($), "install")),
				ClickedSelectInstallation: ({ installationId }) =>
					applied($, Detail.clickedInstallation($.model, installationId)),
				CompletedSelectInstallation: ({ state, installationId, failure }) =>
					applied($, Detail.completedInstallation($.model, state, installationId, failure)),
				SucceededStartConnect: ({ attempt }) => applied($, Detail.succeededStart($.model, attempt)),
				FailedStartConnect: ({ attempt, title, description }) =>
					applied($, Detail.failedStart($.model, attempt, title, description)),
				BlockedConnectPopup: ({ attempt }) => applied($, Detail.blockedPopup($.model, attempt)),
				PolledConnect: ({ attempt }) => applied($, Detail.polled($.model, attempt)),
				ClosedConnectPopup: ({ attempt }) => applied($, Detail.closedPopup($.model, attempt)),
				EndedConnectGrace: ({ attempt }) => applied($, Detail.endedGrace($.model, attempt)),
				ReceivedConnectMessage: ({ provider, status, message: text, github }) =>
					applied($, Detail.receivedCallback($.model, provider, status, text, github)),
				ReceivedConnectRelay: ({ provider, status, message: text, github }) =>
					applied($, Detail.receivedRelay($.model, provider, status, text, github)),
				CompletedOAuthReturn: ({ outcome }) =>
					applied($, Detail.completedOAuthReturn($.model, outcome)),
				ClickedDisconnect: () => $.evolve(Detail.clickedDisconnect($.model).state),
				ClosedDisconnect: () => $.evolve(Detail.closedDisconnect($.model).state),
				ConfirmedDisconnect: () =>
					applied($, Detail.confirmedDisconnect($.model, $.props.integration)),
				CompletedDisconnect: ({ integration, failure }) =>
					applied($, Detail.completedDisconnect($.model, integration, failure)),
				ClickedRetryStatus: ({ name }) => $.run(RetryStatuses.make({ names: [name] })),
				RequestedToast: (toast) => $.run(ShowToast.make(toast)),
				// The hub's own navigation and filters never reach the connect flow.
				SelectedFilter: () => $,
				ClickedIntegration: () => $,
				ClickedConnectedSources: () => $,
				ClickedDataSource: () => $,
				ClickedSettingsTab: () => $,
				ClickedRetryFailedStatuses: () => $,
				ClosedRailSheet: () => $,
				ReadChatCallback: () => $,
			}),
		Card: ($, { event }) =>
			event._tag === "ReportedFlow"
				? $.emit(ConnectFlowHostEvents.Reported({ spec: event.spec }))
				: event._tag === "WroteSource" || event._tag === "AddedTarget"
					? $.emit(ConnectFlowHostEvents.Wrote({ added: event._tag === "AddedTarget" }))
					: $,
		ReportedGeneric: ($, { spec }) => $.emit(ConnectFlowHostEvents.Reported({ spec })),
	},
	subscriptions: ($) => [
		...connectSubscriptionsWith($.model, $.props.integration, hub),
		reportFlow(genericSpecOf($.props, $.queries), (spec) => Msg.ReportedGeneric({ spec })),
	],
	view: (h, model) => {
		const props = h.props
		const nowMs = nowOf(h.queries, props.nowMs)
		const card = Card(h, { ...props, nowMs }, model)
		if (hasOwnFlow(props.integration)) return card
		if (props.stage !== "live") return FlowColumns(h, [card], null)
		return GenericLive(h, { ...props, nowMs }, h.queries)
	},
} satisfies Impl

/** A card event: the flow's report is the host's, the rest the hub's messages. */
const onCardEvent = (event: ProviderCardEvent): Msg | undefined => {
	if (event._tag === "ReportedFlow" || event._tag === "WroteSource" || event._tag === "AddedTarget")
		return Msg.Card({ event })
	const message = cardMessage(event)
	return Option.getOrUndefined(Option.map(Option.fromUndefinedOr(message), hub))
}

const Card = (h: Html.H<Msg>, props: ConnectFlowHostProps, model: Detail.DetailState) => {
	const isOwn = model.connect.active?.provider === props.integration
	return Option.getOrElse(
		mountProviderCard(
			h,
			props.integration,
			{
				integration: props.integration,
				orgId: props.orgId,
				timeZone: props.timeZone,
				nowMs: props.nowMs,
				grants: props.grants,
				isStarting: model.connect.isStarting,
				isAttemptOut: isOwn,
				disconnect: model.disconnect,
				connectedVersion: model.connected[props.integration] ?? 0,
				picker: model.picker,
				connectAttempt: isOwn && model.connect.active !== null ? model.connect.active.attempt : 0,
				closedAttempt:
					isOwn && model.connect.active !== null && model.connect.isClosed
						? model.connect.active.attempt
						: 0,
				...(hasOwnFlow(props.integration) && {
					flow: { stage: props.stage, hasAddedTarget: props.hasAddedTarget },
				}),
			},
			onCardEvent,
		),
		() => h.text(""),
	)
}

/** Go live for a provider not yet on the shared steps: its overview as a checklist. */
const GenericLive = (h: Html.H<Msg>, props: ConnectFlowHostProps, queries: Queries) => {
	const overview = overviewOf(statusesOf(queries), props.nowMs, props.integration)
	const connected = overview?.kind === "connected" ? overview : null
	return FlowColumns(
		h,
		[
			LiveChecklist(h, {
				saved: "Saved as a source. Safe to leave; collection keeps running.",
				rows: [
					{ state: "done", title: "Connected", detail: connected?.context ?? null },
					connected === null || connected.health === "pending"
						? {
								state: "working",
								title: "Waiting for the first data",
								detail: connected?.stat ?? null,
							}
						: connected.health === "attention"
							? { state: "failed", title: connected.stateLabel, detail: connected.issue ?? "" }
							: {
									state: "done",
									title: "Receiving data",
									meta:
										connected.lastSync === null
											? null
											: RelativeTime(h, {
													value: connected.lastSync.at,
													nowMs: props.nowMs,
													timeZone: props.timeZone,
													prefix: connected.lastSync.verb,
												}),
								},
				],
			}),
		],
		null,
	)
}

export const ConnectFlowHost = ConnectFlowHostDef.make(connectFlowHostImpl)
