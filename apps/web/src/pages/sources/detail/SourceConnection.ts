// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * An integration source's integration (Effect UI), as `page/integrations/embed` drew it: `card` is
 * the Connection tab (the provider's card, focused on what the source stands for), `actions` the
 * header's Docs link, Connect while available and Cloudflare's Reconnect. Each part hosts the
 * integrations page's connect flow; only the card listens to relayed returns, so one return answers once.
 */
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as Policy from "@maple/domain/policy"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { hstackClass } from "@maple/views/kit/stack.helpers"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { HStack } from "@maple/views/kit/Stack"
import { Array as Arr, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { AppRoute, hrefOf } from "../../../route"
import { DataIntegration } from "../../../route/data-integrations"
import { catalogEntry } from "../../integrations/model/catalog"
import { overviewOf } from "../../integrations/model/derive"
import { ShowToast } from "../../../app-requests"
import { IntegrationsHubMessage as HubMsg, RetryStatuses } from "../../integrations/hub-messages"
import * as Flow from "../../integrations/detail/connect-flow"
import { cardMessage, commandsOf, connectSubscriptionsWith } from "../../integrations/detail/detail-page"
import { ConnectButton } from "../../integrations/detail/IntegrationHeader"
import {
	ProviderCardEvents,
	type ProviderCardEvent,
	type ProviderCardProps,
} from "../../integrations/detail/provider-card"
import { mountProviderCard } from "../../integrations/detail/provider-cards"
import { mountScrapeTargetCard } from "../../integrations/providers/prometheus"
import { cloudflareDisconnectKey } from "../../integrations/providers/cloudflare-header"
import { keyedOf, statusesOf } from "../../integrations/statuses"
import { connectionQueries } from "./connection-queries"
import { ConnectionEvent } from "./connection-events"

export const SourceConnectionProps = Schema.Struct({
	integration: DataIntegration,
	part: Schema.Literals(["card", "actions"]),
	orgId: Schema.String,
	timeZone: Schema.String,
	nowMs: Schema.Number,
	grants: Schema.Array(Policy.PermissionName),
	/** The record the source stands for (`integration_id`): its scrape target, connector or connection. */
	focusId: Schema.NullOr(Schema.String),
	/** The source's Delete asked the card for its own removal (Google Cloud, AWS). */
	requestsRemoval: Schema.Boolean,
})
export type SourceConnectionProps = typeof SourceConnectionProps.Type

const Msg = UiSchema.TaggedEnum({
	Hub: { message: HubMsg },
	Card: { event: ProviderCardEvents },
})
type Msg = typeof Msg.Type

export const SourceConnectionDef = Html.component({
	name: "SourceConnection",
	props: SourceConnectionProps,
	model: Flow.DetailState,
	message: Msg,
	events: ConnectionEvent,
	queries: connectionQueries,
})

type Impl = Parameters<typeof SourceConnectionDef.make>[0]
type Step = Parameters<Extract<Impl["update"], { readonly Hub: unknown }>["Hub"]>[0]

const hub = (message: HubMsg) => Msg.Hub({ message })
const SOURCES_HREF = hrefOf(AppRoute.Sources({ search: {} }))

/** Where a removed record leaves for: Google Cloud's and AWS's pages keep its cleanup script. */
const goneUrl = (integration: DataIntegration) =>
	integration === "gcp" || integration === "aws"
		? hrefOf(AppRoute.SourcesNew({ search: { integration } }))
		: SOURCES_HREF

/** A flow step: its state, and its effects as Commands answering as `Hub`. */
const applied = ($: Step, step: Flow.DetailStep) =>
	$.evolve(step.state).run(
		...Arr.map(commandsOf(step.effects), (command) =>
			Command.map(command, (message) => (Component.isNoop(message) ? message : hub(message))),
		),
	)

/** The shared disconnect settled: the whole integration gone leaves; anything else re-reads the source. */
const disconnected = ($: Step, integration: string, failure: LoadFailure | null) => {
	const step = applied($, Flow.completedDisconnect($.model, integration, failure))
	if (failure !== null) return step
	const own = $.props.integration
	const isGone = integration === own || (own === "cloudflare" && integration === "cloudflare-multi")
	return step.emit(
		isGone ? ConnectionEvent.Gone({ url: SOURCES_HREF, toast: null }) : ConnectionEvent.Wrote(),
	)
}

const canManage = ($: Step) => Policy.can($.props.grants, "integrations:manage")

export const sourceConnectionImpl: Impl = {
	init: ($) => $.set(Flow.initDetail()),
	update: {
		Hub: ($, { message }) =>
			HubMsg.match(message, {
				ClickedConnect: () =>
					applied($, Flow.clickedConnect($.model, $.props.integration, canManage($))),
				ClickedOpenGithubInstallPage: () =>
					applied($, Flow.clickedConnect($.model, $.props.integration, canManage($), "install")),
				ClickedSelectInstallation: ({ installationId }) =>
					applied($, Flow.clickedInstallation($.model, installationId)),
				CompletedSelectInstallation: ({ state, installationId, failure }) =>
					applied($, Flow.completedInstallation($.model, state, installationId, failure)),
				SucceededStartConnect: ({ attempt }) => applied($, Flow.succeededStart($.model, attempt)),
				FailedStartConnect: ({ attempt, title, description }) =>
					applied($, Flow.failedStart($.model, attempt, title, description)),
				BlockedConnectPopup: ({ attempt }) => applied($, Flow.blockedPopup($.model, attempt)),
				PolledConnect: ({ attempt }) => applied($, Flow.polled($.model, attempt)),
				ClosedConnectPopup: ({ attempt }) => applied($, Flow.closedPopup($.model, attempt)),
				EndedConnectGrace: ({ attempt }) => applied($, Flow.endedGrace($.model, attempt)),
				ReceivedConnectMessage: ({ provider, status, message: text, github }) =>
					applied($, Flow.receivedCallback($.model, provider, status, text, github)),
				ReceivedConnectRelay: ({ provider, status, message: text, github }) =>
					applied($, Flow.receivedRelay($.model, provider, status, text, github)),
				CompletedOAuthReturn: ({ outcome }) =>
					applied($, Flow.completedOAuthReturn($.model, outcome)),
				ClickedDisconnect: () => $.evolve(Flow.clickedDisconnect($.model).state),
				ClosedDisconnect: () => $.evolve(Flow.closedDisconnect($.model).state),
				ConfirmedDisconnect: () => {
					const key =
						$.props.integration === "cloudflare"
							? cloudflareDisconnectKey(keyedOf($.queries.cloudflare))
							: $.props.integration
					return applied($, Flow.confirmedDisconnect($.model, key))
				},
				CompletedDisconnect: ({ integration, failure }) => disconnected($, integration, failure),
				ClickedRetryStatus: ({ name }) => $.run(RetryStatuses.make({ names: [name] })),
				RequestedToast: (toast) => $.run(ShowToast.make(toast)),
				// The hub's own navigation and filters never reach a source page.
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
			ProviderCardEvents.match(event, {
				WroteSource: () => $.emit(ConnectionEvent.Wrote()),
				AddedTarget: () => $.emit(ConnectionEvent.Wrote()),
				RemovedFocus: () =>
					$.emit(
						ConnectionEvent.Gone({
							url: goneUrl($.props.integration),
							// Google Cloud's card says nothing of its own; the others toasted already.
							toast: $.props.integration === "gcp" ? "Source deleted" : null,
						}),
					),
				OpenedRemoval: () => $.emit(ConnectionEvent.OpenedRemoval()),
				ClickedConnect: () => $,
				ClickedInstallApp: () => $,
				ClickedSelectInstallation: () => $,
				ClickedDisconnect: () => $,
				ClosedDisconnect: () => $,
				ConfirmedDisconnect: () => $,
				ClickedRetryStatus: () => $,
				RequestedToast: () => $,
				ReportedFlow: () => $,
			}),
	},
	subscriptions: ($) =>
		connectSubscriptionsWith(
			$.model,
			// The header part listens only while its own attempt is out; the card always, and to relays.
			$.props.part === "card" || $.model.connect.active !== null ? $.props.integration : null,
			hub,
			$.props.part === "card",
		),
	view: (h, model) => {
		const props = h.props
		const queries = h.queries
		const nowMs = AsyncResult.isSuccess(queries.clock) ? queries.clock.value : props.nowMs
		const clocked = { ...props, nowMs }
		return props.part === "card" ? Card(h, clocked, model) : Actions(h, clocked, model, queries)
	},
}

/** A card event: the source's own asks are handled here, the rest as the hub's messages. */
const onCardEvent = (event: ProviderCardEvent): Msg | undefined => {
	const handled =
		event._tag === "WroteSource" ||
		event._tag === "AddedTarget" ||
		event._tag === "RemovedFocus" ||
		event._tag === "OpenedRemoval"
	if (handled) return Msg.Card({ event })
	const message = cardMessage(event)
	return Option.getOrUndefined(Option.map(Option.fromUndefinedOr(message), hub))
}

const Card = (h: Html.H<Msg>, props: SourceConnectionProps, model: Flow.DetailState) => {
	const cardProps: ProviderCardProps = {
		integration: props.integration,
		orgId: props.orgId,
		timeZone: props.timeZone,
		nowMs: props.nowMs,
		grants: props.grants,
		isStarting: model.connect.isStarting,
		isAttemptOut: model.connect.active?.provider === props.integration,
		disconnect: model.disconnect,
		connectedVersion: model.connected[props.integration] ?? 0,
		picker: model.picker,
		connectAttempt:
			model.connect.active?.provider === props.integration ? model.connect.active.attempt : 0,
		closedAttempt:
			model.connect.active?.provider === props.integration && model.connect.isClosed
				? model.connect.active.attempt
				: 0,
		focusId: props.focusId,
		requestsRemoval: props.requestsRemoval,
	}
	return props.integration === "prometheus" && props.focusId !== null
		? mountScrapeTargetCard(h, { ...cardProps, focusId: props.focusId, opensFocus: true }, onCardEvent)
		: Option.getOrElse(mountProviderCard(h, props.integration, cardProps, onCardEvent), () => h.text(""))
}

type Queries = Parameters<Parameters<typeof SourceConnectionDef.view>[0]>[0]["queries"]

const Actions = (h: Html.H<Msg>, props: SourceConnectionProps, model: Flow.DetailState, queries: Queries) => {
	const entry = catalogEntry(props.integration)
	const overview = overviewOf(statusesOf(queries), props.nowMs, props.integration)
	const connect = Msg.Hub({ message: HubMsg.ClickedConnect() })
	return HStack(h, { gap: "3", align: "center", className: "shrink-0" }).children(
		entry.docsUrl === undefined
			? null
			: h.a
					.attrs({
						href: entry.docsUrl,
						target: "_blank",
						rel: "noreferrer",
						class: hstackClass({
							gap: "1",
							inline: true,
							className: typographyClass({
								size: "xs",
								tone: "muted",
								hoverTone: "foreground",
							}),
						}),
					})
					.children("Docs", Icon(h, "ExternalLinkIcon", { size: 12 })),
		overview?.kind === "connected" && props.integration === "cloudflare"
			? Button(
					h,
					{
						size: "sm",
						variant: "outline",
						isDisabled: model.connect.isStarting || model.disconnect.isPending,
						isLoading: model.connect.isStarting,
					},
					["Reconnect"],
				).on("click", connect)
			: null,
		overview?.kind === "available"
			? (ConnectButton(h, {
					integration: props.integration,
					grants: props.grants,
					isStarting: model.connect.isStarting,
					onConnect: connect,
				}) ?? null)
			: null,
	)
}

export const SourceConnection = SourceConnectionDef.make(sourceConnectionImpl)
