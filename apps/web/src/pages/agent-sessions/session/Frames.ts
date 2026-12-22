/** The session page's quiet states: loading, failed, not found, and a large session's load indicator. */
import * as Num from "effect/Number"
import type { Html } from "effect/ui/html"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { Meter } from "@maple/views/kit/Meter"
import { Skeleton, SkeletonList } from "@maple/views/kit/Skeleton"
import { Spinner } from "@maple/views/kit/Spinner"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { makeClientErrorBody } from "@maple/web-data/lib/error-messages"
import { ResourceNotFound } from "../../../kit/ResourceNotFound"
import { SESSION_TOO_LARGE_TAG, type SessionTotals } from "../../../queries/agent-session"
import type { LoadProgress } from "./data"
import { Option } from "effect"

/** A later page of a large session failed; what already loaded stays on screen. */
export const REST_LOAD_FAILURE = makeClientErrorBody({
	_tag: "@maple/web/errors/SessionRestLoadFailed",
	code: "session_rest_unavailable",
	title: "Couldn't load the rest of this session",
	message: "The spans loaded so far are still shown.",
	retryable: false,
	recovery: "retry",
})

export const LoadingBody = <M>(h: Html.H<M>) =>
	h.div
		.class("space-y-6 p-4")
		.children(
			Skeleton(h, { className: "h-8 w-72" }),
			HStack(h, { gap: "8", align: "start", justify: "between", wrap: true }).children(
				h.div
					.class("space-y-3")
					.children(
						Skeleton(h, { className: "h-9 w-[26rem] max-w-full" }),
						Skeleton(h, { className: "h-4 w-80 max-w-full" }),
					),
				HStack(h, { gap: "6", align: "stretch" }).children(
					Skeleton(h, { className: "h-16 w-32" }),
					Skeleton(h, { className: "h-16 w-32" }),
					Skeleton(h, { className: "h-16 w-32" }),
				),
			),
			Skeleton(h, { className: "h-4 w-full rounded-sm" }),
			SkeletonList(h, { rows: 8, rowClassName: "h-12", gap: "2" }),
		)

export const FailureBody = <M>(h: Html.H<M>, failure: LoadFailure, onRetry: M) =>
	ErrorState(h, {
		failure,
		title: failure._tag === SESSION_TOO_LARGE_TAG ? undefined : "Couldn't load this agent session",
		// The same request over the size limit fails again.
		onRetry: failure._tag === SESSION_TOO_LARGE_TAG ? undefined : onRetry,
	})

export const NotFoundBody = <M>(h: Html.H<M>, sessionId: string, isWindowed: boolean) =>
	ResourceNotFound(h, {
		icon: Icon(h, "SquareSparkleIcon"),
		title: "No spans for this session",
		description: [
			"Nothing was found for ",
			Typography(h, { mono: true }).children(sessionId),
			isWindowed
				? " around the time this link points at. Open it from the agent sessions list to search again."
				: " in any retained trace. The session may be older than the trace retention.",
		],
		back: { href: "/agent-sessions", label: "Back to agent sessions" },
	})

export type LoadIndicatorOptions<M> = Readonly<{
	progress: LoadProgress
	totals: SessionTotals | undefined
	onRetry: M
	className?: string | undefined
}>

/** How far a large session has loaded, or the quiet failure of its rest with Try again. */
export const LoadIndicator = <M>(h: Html.H<M>, options: LoadIndicatorOptions<M>) => {
	const { progress, totals } = options
	if (progress.phase === "failed")
		return HStack(h, { align: "stretch", className: options.className })
			.attrs({ "data-testid": "session-load-indicator" })
			.children(
				ErrorState(h, { failure: REST_LOAD_FAILURE, variant: "quiet", onRetry: options.onRetry }),
			)
	const isAgent = progress.phase === "agent"
	const loaded = isAgent ? progress.loadedAgentSpans : progress.loadedSpans
	const total = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(totals), (totals) =>
			isAgent ? totals.aiSpanCount : totals.spanCount,
		),
	)
	const fraction =
		total === undefined || total <= 0
			? undefined
			: Num.ReducerMin.combine(1, Num.divideUnsafe(loaded, total))
	return VStack(h, {
		gap: "1",
		shrink: true,
		className: typographyClass({ size: "xs", tone: "muted", className: options.className }),
	})
		.attrs({ "data-testid": "session-load-indicator", "aria-live": "polite" })
		.children(
			HStack(h, { gap: "2" }).children(
				Spinner(h, "shrink-0", 12),
				Typography(h, { numeric: true }).children(
					`Loading ${loaded.toLocaleString("en-US")}`,
					total === undefined ? "" : ` of ${total.toLocaleString("en-US")}`,
					` ${isAgent ? "agent spans" : "spans"}`,
				),
			),
			Meter(h, {
				value: fraction ?? Num.divideUnsafe(1, 3),
				fillClassName: "bg-primary/70",
				track: "muted",
				className: "h-0.5 w-40",
			}),
		)
}
