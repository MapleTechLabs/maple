// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { PresenceState, TelemetrySignalKind } from "../data/signal-presence"
import { SIGNAL_COPY } from "./signal-empty-state.helpers"
import { Button } from "./Button"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "./Empty"
import { Icon, type IconName } from "./Icon"
import { Skeleton } from "./Skeleton"
import { Timestamp } from "./Timestamp"

// A signal page's empty states (Effect UI): no data yet, or nothing matching the filters, as
// `../ui/signal-empty-state` draws them. What the never-sent state offers is the app's.

type Content<M> = View.Content<M>

/** An empty state's row of buttons and links; the caller adds them as children. */
export const EmptyActions = <M>(h: Html.H<M>) =>
	h.div.class("flex flex-wrap items-center justify-center gap-x-4 gap-y-2")

const IconMedia = <M>(h: Html.H<M>, name: IconName) =>
	EmptyMedia(h, { variant: "icon" }).children(Icon(h, name))

const detailOf = <M>(detail: Content<M> | null | undefined): ReadonlyArray<Content<M>> =>
	detail === undefined || detail === null ? [] : [detail]

export type FilteredEmptyOptions<M> = Readonly<{
	noun: string
	title?: string | undefined
	/** `""` drops the description line. */
	description?: string | undefined
	onClear?: M | undefined
	clearLabel?: string | undefined
	icon?: Content<M> | undefined
	/** Page detail above the clear button; `null` renders nothing. */
	detail?: Content<M> | null | undefined
	/** More ways out beside the clear button (a ghost "widen the range"). */
	actions?: ReadonlyArray<Content<M>> | undefined
	className?: string | undefined
}>

/** The list is empty because the user's own filters excluded everything. */
export const FilteredEmpty = <M>(h: Html.H<M>, options: FilteredEmptyOptions<M>) => {
	const clear: ReadonlyArray<Content<M>> =
		options.onClear === undefined
			? []
			: [
					Button(h, { variant: "outline", size: "sm" }, [options.clearLabel ?? "Clear filters"]).on(
						"click",
						options.onClear,
					),
				]
	const actions = options.actions ?? []
	const ways: ReadonlyArray<Content<M>> =
		actions.length === 0
			? clear
			: [h.div.class("flex flex-wrap items-center justify-center gap-2").children(clear, actions)]
	return Empty(h, options.className).children(
		EmptyHeader(h).children(
			options.icon === undefined
				? IconMedia(h, "SlidersIcon")
				: EmptyMedia(h, { variant: "icon" }).children(options.icon),
			EmptyTitle(h).children(options.title ?? `No ${options.noun} match these filters`),
			options.description !== "" &&
				EmptyDescription(h).children(
					options.description ?? "Everything in this window was excluded by the current filters.",
				),
		),
		(ways.length > 0 || options.detail !== undefined) &&
			EmptyContent(h).children(detailOf(options.detail), ways),
	)
}

/** Presence still loading: the empty state's frame in skeleton, so no copy paints and then flips. */
export const PresenceLoading = <M>(h: Html.H<M>, className?: string) =>
	h.div
		.attrs({
			role: "status",
			"aria-busy": "true",
			"aria-label": "Loading",
			"data-slot": "presence-loading",
		})
		.children(
			Empty(h, className).children(
				EmptyHeader(h).children(
					Skeleton(h, { className: "mb-6 size-9 rounded-md" }),
					Skeleton(h, { className: "h-7 w-40" }),
					Skeleton(h, { className: "mt-1 h-5 w-64" }),
				),
			),
		)

/** What the never-sent state says and offers: where the signal comes from, and the way to send it. */
export type SignalOnramp<M, R = never> = Readonly<{
	source: ReadonlyArray<Content<M> | string>
	/** May hold a component that reads for itself (`R`): the app's setup prompt. */
	content: ReadonlyArray<View.Content<M, R>>
	contentClassName?: string | undefined
}>

export type SignalEmptyStateOptions<M, R = never> = Readonly<{
	signal: TelemetrySignalKind
	presence: PresenceState
	nowMs: number
	/** The page's zone, for the last-seen time's card. */
	timeZone: string
	noun?: string | undefined
	/** The page's own sentence in place of the signal's. */
	purpose?: string | undefined
	isFiltered?: boolean | undefined
	/** The message the "Clear filters" button sends. */
	onClearFilters?: M | undefined
	/** The filtered state's sentence (naming the window) and actions beside "Clear filters". */
	filteredDescription?: string | undefined
	filteredActions?: ReadonlyArray<Content<M>> | undefined
	onWidenRange?: M | undefined
	/** Page detail under the description (Traces' excluded-values hint); `null` renders nothing. */
	detail?: Content<M> | null | undefined
	className?: string | undefined
	onramp: SignalOnramp<M, R>
	/** The guide link under the quiet-window and unknown states. */
	guide?: Content<M> | undefined
}>

const ContentOf = <M>(h: Html.H<M>, detail: ReadonlyArray<Content<M>>, actions: ReadonlyArray<Content<M>>) =>
	detail.length === 0 && actions.length === 0 ? false : EmptyContent(h).children(detail, actions)

/** Filtered, loading, absent (the on-ramp), present (quiet window), else unknown. */
export const SignalEmptyState = <M, R = never>(h: Html.H<M>, options: SignalEmptyStateOptions<M, R>) => {
	const copy = SIGNAL_COPY[options.signal]
	const subject = options.noun ?? copy.noun
	const purpose = options.purpose ?? copy.purpose
	const detail = detailOf(options.detail)
	const guide = options.guide === undefined ? [] : [options.guide]
	if (options.isFiltered === true)
		return FilteredEmpty(h, {
			noun: subject,
			onClear: options.onClearFilters,
			className: options.className,
			detail: options.detail,
			description: options.filteredDescription,
			actions: options.filteredActions,
		})
	const { presence } = options
	if (presence.status === "loading") return PresenceLoading(h, options.className)
	if (presence.status === "absent")
		return Empty(h, options.className).children(
			EmptyHeader(h).children(
				IconMedia(h, copy.icon),
				// Split where the JSX interpolates, so text runs shape the same.
				EmptyTitle(h).children("No ", subject, " yet"),
				EmptyDescription(h).children(purpose, " ", options.onramp.source),
			),
			EmptyContent(h, options.onramp.contentClassName).children(detail, options.onramp.content),
		)
	if (presence.status === "present") {
		const widen: ReadonlyArray<Content<M>> =
			options.onWidenRange === undefined
				? []
				: [
						Button(h, { variant: "outline", size: "sm" }, ["Widen time range"]).on(
							"click",
							options.onWidenRange,
						),
					]
		const actions = [...widen, ...guide]
		return Empty(h, options.className).children(
			EmptyHeader(h).children(
				IconMedia(h, "ClockIcon"),
				EmptyTitle(h).children("No ", subject, " in this window"),
				presence.lastSeenMs === null
					? EmptyDescription(h).children(
							`Maple is receiving ${copy.noun}, just none in this window.`,
						)
					: EmptyDescription(h).children(
							`Maple last received ${copy.noun} `,
							Timestamp(h, {
								value: presence.lastSeenMs,
								format: "relative",
								nowMs: options.nowMs,
								timeZone: options.timeZone,
							}),
							options.onWidenRange === undefined ? "." : ". Widen the range to see them.",
						),
			),
			ContentOf(h, detail, actions.length === 0 ? [] : [EmptyActions(h).children(actions)]),
		)
	}
	return Empty(h, options.className).children(
		EmptyHeader(h).children(
			EmptyTitle(h).children("No ", subject, " found"),
			EmptyDescription(h).children(purpose),
		),
		ContentOf(h, detail, guide),
	)
}
