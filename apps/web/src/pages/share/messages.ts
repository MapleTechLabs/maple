/** The share page's Commands and mounts: the clock and frame reads, the batched tile fetch, the sign-in hop. */
import { Command, type Component, Mount } from "effect/ui"
import {
	Number as Num,
	Array as Arr,
	Clock,
	Effect,
	Option,
	Queue,
	Record as Rec,
	Schema,
	Stream,
} from "effect"
import { dataSourceTransform, toReadyData } from "../dashboards/model/kit/widget-data"
import { MapleApiV2Client } from "../../platform/api-clients"
import { decodeErrorMessage, ResolveShareLink } from "../../queries/share"
import { BatchRequest, ShareMessage, type WidgetState } from "./def"
import { DATA_UNAVAILABLE_MESSAGE } from "./logic"

/** The clock on entry: a relative window resolves at it. */
export const ReadShareClock = Command.make("share/ReadShareClock", {}, () =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => ShareMessage.CompletedReadShareClock({ nowMs })),
)

/** A Reload or an auto-refresh tick re-resolves a relative window at the current time. */
export const ReadReloadClock = Command.make("share/ReadReloadClock", {}, () =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => ShareMessage.CompletedReadReloadClock({ nowMs })),
)

/** Reading a cross-origin `top` throws, and that means framed by someone unseen. */
export const ReadFrame = Command.make("share/ReadFrame", {}, () =>
	Effect.sync(() => {
		const top = Option.liftThrowable(() => window.top)()
		return ShareMessage.CompletedReadFrame({
			isFramed: Option.match(top, { onNone: () => true, onSome: (frame) => window.self !== frame }),
		})
	}),
)

/** One frame after the tiles reported, so their batched options flush together. */
export const WaitFlushFrame = Command.make("share/WaitFlushFrame", {}, () =>
	Effect.callback<ShareMessage>((resume) => {
		const handle = requestAnimationFrame(() =>
			resume(Effect.succeed(ShareMessage.CompletedWaitFlushFrame())),
		)
		return Effect.sync(() => cancelAnimationFrame(handle))
	}),
)

/** One `/v2/share/widget-data` call for up to four widgets; a failure settles all of them. */
export class FetchBatch extends Command.Service<FetchBatch>()("share/FetchBatch", {
	args: {
		token: Schema.String,
		batchId: Schema.Number,
		startTime: Schema.String,
		endTime: Schema.String,
		variableValues: Schema.Record(Schema.String, Schema.String),
		requests: Schema.Array(BatchRequest),
	},
	success: ShareMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ token, batchId, startTime, endTime, variableValues, requests }) => {
					const keys = Rec.fromEntries(
						Arr.map(requests, (request) => [request.widgetId, request.key]),
					)
					const failAll = (message: string) =>
						Rec.fromEntries(
							Arr.map(requests, (request): [string, WidgetState] => [
								request.widgetId,
								{ _tag: "Error", message, kind: null },
							]),
						)
					const transforms = new Map(
						Arr.map(requests, (request) => [request.widgetId, request.transform]),
					)
					return client.sharePublic
						.widgetData({
							payload: {
								token,
								requests: Arr.map(requests, (request) =>
									request.maxDataPoints === undefined
										? { widgetId: request.widgetId }
										: {
												widgetId: request.widgetId,
												maxDataPoints: request.maxDataPoints,
											},
								),
								timeRange: { startTime, endTime },
								variableValues,
							},
						})
						.pipe(
							Effect.match({
								onSuccess: (response) =>
									ShareMessage.CompletedFetchBatch({
										batchId,
										keys,
										variables: response.variables,
										states: Rec.fromEntries(
											Arr.map(response.results, (result): [string, WidgetState] => [
												result.widgetId,
												result.ok === true
													? {
															_tag: "Ready",
															data: toReadyData(
																result.data,
																dataSourceTransform({
																	transform: transforms.get(
																		result.widgetId,
																	),
																}),
															),
														}
													: {
															_tag: "Error",
															message: result.message,
															kind:
																result.reason === "unsupported"
																	? "range"
																	: "runtime",
														},
											]),
										),
									}),
								onFailure: (error) =>
									ShareMessage.CompletedFetchBatch({
										batchId,
										keys,
										states: failAll(
											Option.getOrElse(
												Option.map(
													decodeErrorMessage(error),
													(envelope) => envelope.error.message,
												),
												() => DATA_UNAVAILABLE_MESSAGE,
											),
										),
									}),
							}),
						)
				},
		),
	)
}

/** Re-resolves the share token after a transient failure or rate limit. */
export class RetryShareLink extends Command.Service<RetryShareLink>()("share/RetryResolve", {
	invalidates: () => [ResolveShareLink],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** A full navigation, carrying this share back as the redirect. */
export const GoToSignIn = Command.make("share/GoToSignIn", {}, () =>
	Effect.sync(() => {
		const redirect = encodeURIComponent(`${window.location.pathname}${window.location.search}`)
		window.location.href = `/sign-in?redirect_url=${redirect}`
	}),
)

/** The grid's width, now and on every resize: it picks the layout tier. */
export const MeasureGrid = Mount.makeStream("share/MeasureGrid", {}, (element: HTMLElement) =>
	Stream.callback<ShareMessage>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				Queue.offerUnsafe(
					queue,
					ShareMessage.MeasuredGrid({ width: Num.round(element.getBoundingClientRect().width, 0) }),
				)
				const observer = new ResizeObserver((entries) => {
					const entry = entries.at(-1)
					if (entry !== undefined)
						Queue.offerUnsafe(
							queue,
							ShareMessage.MeasuredGrid({ width: Num.round(entry.contentRect.width, 0) }),
						)
				})
				observer.observe(element)
				return observer
			}),
			(observer) => Effect.sync(() => observer.disconnect()),
		).pipe(Effect.flatMap(() => Effect.never)),
	),
)

type Appearance = Readonly<{ theme: string | null; background: string; colorScheme: string }>

/** The page's appearance now, to put back on the way out. */
const currentAppearance = (): Appearance => {
	const root = document.documentElement
	return {
		theme: root.classList.contains("dark") ? "dark" : root.classList.contains("light") ? "light" : null,
		background: document.body.style.background,
		colorScheme: root.style.colorScheme,
	}
}

const applyThemeClass = (theme: string) => {
	const root = document.documentElement
	root.classList.remove("light", "dark")
	root.classList.add(theme)
	root.style.colorScheme = theme
}

const isThemeOverride = (theme: string | null) => theme === "light" || theme === "dark"

/**
 * `?theme=` applies without persisting, and an embed clears the backdrop (`body` and
 * `color-scheme`) so the host page shows around the card. Restored on leave.
 */
export const ApplyShareAppearance = Mount.makeStream(
	"share/ApplyShareAppearance",
	{ args: { theme: Schema.NullOr(Schema.String), isEmbed: Schema.Boolean } },
	(_element: HTMLElement, { theme, isEmbed }) =>
		Stream.callback<typeof Component.noop>(() =>
			Effect.acquireRelease(
				Effect.sync(() => {
					const previous = currentAppearance()
					if (theme !== null && isThemeOverride(theme)) applyThemeClass(theme)
					if (isEmbed) {
						document.body.style.background = "transparent"
						document.documentElement.style.colorScheme = "normal"
					}
					return previous
				}),
				(previous) =>
					Effect.sync(() => {
						document.body.style.background = previous.background
						if (previous.theme !== null && isThemeOverride(theme)) applyThemeClass(previous.theme)
						document.documentElement.style.colorScheme = previous.colorScheme
					}),
			).pipe(Effect.flatMap(() => Effect.never)),
		),
)
