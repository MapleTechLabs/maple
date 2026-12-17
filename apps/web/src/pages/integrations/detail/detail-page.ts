// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The detail view's part of the integrations page: a step's effects as Commands, the popup,
 * callback and relay subscriptions, and the view under the integration's header.
 */
import { Command, Subscription } from "effect/ui"
import type { Html } from "effect/ui/html"
import type * as Policy from "@maple/domain/policy"
import { Array as Arr, Effect, Option, Schema, Stream } from "effect"
import type { CatalogEntry } from "../model/catalog"
import { type ConnectAttempt, ConnectProvider } from "../model/connect"
import type { Statuses } from "../model/model"
import { Navigate, ShowToast } from "../../../app-requests"
import { type IntegrationsHubMessage, IntegrationsHubMessage as Msg, RetryStatuses } from "../hub-messages"
import type { DetailEffect, DetailState } from "./connect-flow"
import { ConnectWindow, type PopupEvent } from "./connect-window"
import {
	CompleteOAuthReturn,
	DisconnectIntegration,
	SelectGithubInstallation,
	TrackIntegration,
} from "./detail-commands"
import { ConnectButton, IntegrationHeader } from "./IntegrationHeader"
import { ProviderCardEvents, type ProviderCardEvent } from "./provider-card"
import { headerActionsOf, mountProviderCard, providerHeaderSlots } from "./provider-cards"

type PageMsg = IntegrationsHubMessage
const connectWindow = Effect.service(ConnectWindow)

/** One effect as the Command that runs it. */
const commandOf = (effect: DetailEffect) => {
	switch (effect._tag) {
		case "Refresh":
			return RetryStatuses.make({ names: effect.names })
		case "Toast":
			return ShowToast.make({ type: effect.type, title: effect.title, description: effect.description })
		case "Track":
			return TrackIntegration.make({ event: effect.event, provider: effect.provider })
		case "Navigate":
			return Navigate.make({ url: effect.url, isReplace: effect.isReplace })
		case "Disconnect":
			return DisconnectIntegration.make({ integration: effect.integration }).pipe(
				Command.match({
					onSuccess: (reported) =>
						Msg.CompletedDisconnect({ integration: reported, failure: null }),
					onFailure: (failure) =>
						Msg.CompletedDisconnect({ integration: effect.integration, failure }),
				}),
			)
		case "SelectInstallation": {
			const { state, installationId } = effect
			return SelectGithubInstallation.make({ state, installationId }).pipe(
				Command.match({
					onSuccess: () =>
						Msg.CompletedSelectInstallation({ state, installationId, failure: null }),
					onFailure: (failure) =>
						Msg.CompletedSelectInstallation({ state, installationId, failure }),
				}),
			)
		}
	}
}

export const commandsOf = (effects: ReadonlyArray<DetailEffect>) => Arr.map(effects, commandOf)

/** Finishes the provider return this load carries, if any. */
export const completeOAuthReturn = CompleteOAuthReturn.make({}).pipe(
	Command.map((outcome) => Msg.CompletedOAuthReturn({ outcome })),
)

const popupMessage =
	(attempt: number) =>
	(event: PopupEvent): PageMsg => {
		switch (event._tag) {
			case "Started":
				return Msg.SucceededStartConnect({ attempt })
			case "Failed":
				return Msg.FailedStartConnect({ attempt, title: event.title, description: event.description })
			case "Blocked":
				return Msg.BlockedConnectPopup({ attempt })
			case "Polled":
				return Msg.PolledConnect({ attempt })
			case "Closed":
				return Msg.ClosedConnectPopup({ attempt })
			case "GraceEnded":
				return Msg.EndedConnectGrace({ attempt })
		}
	}

const isProvider = Schema.is(ConnectProvider)

/**
 * The attempt's popup while it is out, then its grace; the callback of the provider the page shows;
 * and every relayed return (every provider's status lives on this page).
 */
export const connectSubscriptionsWith = <M>(
	state: DetailState,
	listening: string | null,
	wrap: (message: PageMsg) => M,
	relays = true,
) => {
	const active = state.connect.active
	const phase = active === null ? "idle" : state.connect.isClosed ? "grace" : "popup"
	return [
		Subscription.make(
			"connect-popup",
			[active?.provider ?? "", active?.attempt ?? 0, active?.githubMode ?? "", phase],
			([provider, attempt, githubMode, current]): Stream.Stream<M, never, ConnectWindow> =>
				!isProvider(provider) || current === "idle"
					? Stream.empty
					: Stream.unwrap(
							Effect.map(connectWindow, (window) => {
								const value: ConnectAttempt =
									githubMode === "install"
										? { provider, attempt, githubMode }
										: { provider, attempt }
								return Stream.map(
									current === "popup" ? window.popup(value) : window.grace(value),
									(event) => wrap(popupMessage(attempt)(event)),
								)
							}),
						),
		),
		Subscription.make(
			"connect-callback",
			listening ?? "",
			(provider): Stream.Stream<M, never, ConnectWindow> =>
				!isProvider(provider)
					? Stream.empty
					: Stream.unwrap(
							Effect.map(connectWindow, (window) =>
								Stream.map(window.returns(provider), (callback) =>
									wrap(
										Msg.ReceivedConnectMessage({
											provider: callback.provider,
											status: callback.status,
											message: callback.message,
											...Option.match(Option.fromUndefinedOr(callback.github), {
												onNone: () => undefined,
												onSome: (github) => ({ github }),
											}),
										}),
									),
								),
							),
						),
		),
		Subscription.make<M, ConnectWindow>(
			"connect-relay",
			!relays
				? Stream.empty
				: Stream.unwrap(
						Effect.map(connectWindow, (window) =>
							Stream.map(window.relays, (relay) =>
								wrap(
									Msg.ReceivedConnectRelay({
										provider: relay.provider,
										status: relay.status,
										message: relay.message ?? "",
										...Option.match(Option.fromUndefinedOr(relay.github), {
											onNone: () => undefined,
											onSome: (github) => ({ github }),
										}),
									}),
								),
							),
						),
					),
		),
	]
}

/** The page's own subscriptions: its messages as they are. */
export const connectSubscriptions = (state: DetailState, listening: string | null) =>
	connectSubscriptionsWith(state, listening, (message: PageMsg) => message)

/** A card's event as the page's message; the source page's own asks mean nothing here. */
export const cardMessage = (event: ProviderCardEvent): PageMsg | undefined =>
	ProviderCardEvents.match(event, {
		ClickedConnect: () => Msg.ClickedConnect(),
		ClickedInstallApp: () => Msg.ClickedOpenGithubInstallPage(),
		ClickedSelectInstallation: ({ installationId }) => Msg.ClickedSelectInstallation({ installationId }),
		ClickedDisconnect: () => Msg.ClickedDisconnect(),
		ClosedDisconnect: () => Msg.ClosedDisconnect(),
		ConfirmedDisconnect: () => Msg.ConfirmedDisconnect(),
		ClickedRetryStatus: ({ name }) => Msg.ClickedRetryStatus({ name }),
		RequestedToast: ({ type, title, description }) => Msg.RequestedToast({ type, title, description }),
		WroteSource: () => undefined,
		AddedTarget: () => undefined,
		RemovedFocus: () => undefined,
		OpenedRemoval: () => undefined,
		ReportedFlow: () => undefined,
	})

export type DetailInputs = Readonly<{
	entry: CatalogEntry
	state: DetailState
	statuses: Statuses
	nowMs: number
	orgId: string
	timeZone: string
	grants: ReadonlyArray<Policy.Permission>
}>

/** The integration's header, its Connect button among the header's controls. */
export const DetailHeader = (h: Html.H<Msg>, inputs: DetailInputs) => {
	const slots = providerHeaderSlots(h, inputs.entry.id, inputs)
	return IntegrationHeader(
		h,
		{ entry: inputs.entry, statuses: inputs.statuses, nowMs: inputs.nowMs, timeZone: inputs.timeZone },
		{
			...slots,
			connect: ConnectButton(h, {
				integration: inputs.entry.id,
				grants: inputs.grants,
				isStarting: inputs.state.connect.isStarting,
				onConnect: Msg.ClickedConnect(),
			}),
			actions: Option.match(
				headerActionsOf(h, inputs.entry.id, {
					statuses: inputs.statuses,
					isStarting: inputs.state.connect.isStarting,
					onConnect: Msg.ClickedConnect(),
					onDisconnect: Msg.ClickedDisconnect(),
					disconnect: {
						...inputs.state.disconnect,
						onClose: Msg.ClosedDisconnect(),
						onConfirm: Msg.ConfirmedDisconnect(),
					},
				}),
				// A provider with its own header slots (Vercel's Sync now) keeps its actions.
				{ onNone: () => slots.actions, onSome: (actions) => [actions] },
			),
		},
	)
}

/** The page's popup attempt for `integration`, and the attempt whose popup closed. */
export const attemptOf = (state: DetailState, integration: string) => {
	const active = state.connect.active
	const isOwn = active !== null && active.provider === integration
	return {
		connectAttempt: isOwn ? active.attempt : 0,
		closedAttempt: isOwn && state.connect.isClosed ? active.attempt : 0,
	}
}

/** The integration's own card under the header; nothing while its provider is not ported. */
export const DetailCard = (h: Html.H<Msg>, inputs: DetailInputs) =>
	Option.getOrNull(
		mountProviderCard(
			h,
			inputs.entry.id,
			{
				integration: inputs.entry.id,
				orgId: inputs.orgId,
				timeZone: inputs.timeZone,
				nowMs: inputs.nowMs,
				grants: inputs.grants,
				isStarting: inputs.state.connect.isStarting,
				isAttemptOut: inputs.state.connect.active?.provider === inputs.entry.id,
				disconnect: inputs.state.disconnect,
				connectedVersion: inputs.state.connected[inputs.entry.id] ?? 0,
				picker: inputs.state.picker,
				...attemptOf(inputs.state, inputs.entry.id),
			},
			cardMessage,
		),
	)
