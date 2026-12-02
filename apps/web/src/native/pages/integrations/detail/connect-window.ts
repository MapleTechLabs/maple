// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The OAuth connect popup and the ways its outcome comes back, as a service the page subscribes
 * to: the popup opened, started and watched (`page/integrations/subscription.ts`), the callback
 * page's `postMessage` and the cross-tab relay (`connect-returns.ts`). Tests provide a scripted one.
 */
import { Context, Effect, Layer, Queue, Stream } from "effect"
import {
	type ConnectAttempt,
	type ConnectProvider,
	currentReturnPath,
	PROVIDERS,
	startConnect,
} from "../../../../page/integrations/connect"
import {
	type ConnectReturn,
	openerReturns,
	relayedReturns,
} from "../../../../page/integrations/connect-returns"
import { openPopup } from "../../../../page/integrations/subscription"
import { MapleApiV2Client, MapleInternalApiClient } from "../../../../platform/api-clients"

/** What one attempt's popup reports, in order. */
export type PopupEvent =
	| Readonly<{ _tag: "Started" }>
	| Readonly<{ _tag: "Failed"; title: string; description: string }>
	| Readonly<{ _tag: "Blocked" }>
	| Readonly<{ _tag: "Polled" }>
	| Readonly<{ _tag: "Closed" }>
	| Readonly<{ _tag: "GraceEnded" }>

export type { ConnectReturn }

const one = (event: PopupEvent): Stream.Stream<PopupEvent> => Stream.succeed(event)

export class ConnectWindow extends Context.Service<
	ConnectWindow,
	{
		/** Opens the popup, starts the provider's connect, sends the popup there and watches it. */
		readonly popup: (attempt: ConnectAttempt) => Stream.Stream<PopupEvent>
		/** After the popup closed: a provider with a grace keeps polling until the grace ends. */
		readonly grace: (attempt: ConnectAttempt) => Stream.Stream<PopupEvent>
		/** The popup's own report to this tab, its opener. */
		readonly returns: (provider: ConnectProvider) => Stream.Stream<ConnectReturn>
		/** Every provider's return another tab finished, its popup having lost the opener. */
		readonly relays: Stream.Stream<ConnectReturn>
	}
>()("@maple/web/native/integrations/ConnectWindow") {
	static readonly layer = Layer.effect(
		ConnectWindow,
		Effect.gen(function* () {
			const context = yield* Effect.context<MapleInternalApiClient | MapleApiV2Client>()
			return {
				popup: (attempt) => Stream.provideContext(popupFlow(attempt), context),
				grace,
				returns: openerReturns,
				relays: relayedReturns,
			}
		}),
	)

	/** Nothing ever opens or answers: tests and labs that drive the page by its messages. */
	static readonly inert = Layer.succeed(ConnectWindow, {
		popup: () => Stream.never,
		grace: () => Stream.never,
		returns: () => Stream.never,
		relays: Stream.never,
	})
}

const POPUP_TICK_MS = 500
/** Ticks between polls: 3 s. */
const POLL_EVERY_TICKS = 6

/**
 * The flow's 500 ms interval: every sixth tick polls (polling providers); `isClosed` ends it with
 * `Closed` once the popup is gone. With a grace, the ticks run until `GraceEnded` instead.
 */
const ticker = (polls: boolean, isClosed: () => boolean, graceMs: number | null) =>
	Stream.callback<PopupEvent>((queue) =>
		Effect.gen(function* () {
			const tick = (ticks: number) =>
				Effect.sync(() => {
					if (polls && ticks % POLL_EVERY_TICKS === 0) Queue.offerUnsafe(queue, { _tag: "Polled" })
					if (graceMs === null && isClosed()) {
						Queue.offerUnsafe(queue, { _tag: "Closed" })
						return false
					}
					return true
				})
			const ticking = (ticks: number): Effect.Effect<void> =>
				Effect.flatMap(Effect.delay(tick(ticks), POPUP_TICK_MS), (isOpen) =>
					isOpen ? ticking(ticks + 1) : Effect.void,
				)
			yield* Effect.forkScoped(ticking(1))
			if (graceMs !== null)
				yield* Effect.forkScoped(
					Effect.delay(
						Effect.sync(() => Queue.offerUnsafe(queue, { _tag: "GraceEnded" })),
						graceMs,
					),
				)
			return yield* Effect.never
		}),
	)

/** After the popup closed: a provider with a grace polls until it ends. */
export const grace = ({ provider }: ConnectAttempt) => {
	const spec = PROVIDERS[provider]
	return ticker(spec.polls, () => true, spec.closeGraceMs)
}

/** Opens the popup in the click, starts, then sends the popup to the provider. */
const popupFlow = ({ provider, githubMode }: ConnectAttempt) =>
	Stream.unwrap(
		Effect.gen(function* () {
			const spec = PROVIDERS[provider]
			const popup = yield* openPopup(spec.windowName, spec.windowFeatures, spec.label)
			const returnTo = yield* currentReturnPath
			const started = yield* Effect.result(startConnect(provider, returnTo, githubMode))
			if (started._tag === "Failure") {
				yield* Effect.sync(() => popup?.close())
				return one({
					_tag: "Failed",
					title: spec.startErrorTitle,
					description: started.failure.message,
				})
			}
			const url = started.success.redirectUrl
			const target = yield* Effect.sync(() => {
				if (popup !== null && !popup.closed) {
					popup.location.href = url
					return popup
				}
				return window.open(url, spec.windowName, spec.windowFeatures)
			})
			return target === null
				? one({ _tag: "Blocked" })
				: Stream.concat(
						one({ _tag: "Started" }),
						ticker(spec.polls, () => target.closed, null),
					)
		}),
	)
