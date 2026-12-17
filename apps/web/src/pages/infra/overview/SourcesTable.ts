// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Sources table (Effect UI), as `page/infra/overview/view-sources`: one row per reporting source. */
import { LaneLink } from "@maple/views/kit/LaneLink"
import type { Html } from "effect/ui/html"
import { formatNumber } from "@maple/ui/lib/format"
import { TONE_FILL } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Icon } from "@maple/views/kit/Icon"
import { SegmentedBar } from "@maple/views/kit/Meter"
import { Panel } from "@maple/views/kit/Panel"
import { Skeleton, SkeletonMeter } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import { VALUE_TONE } from "../../../kit/severity-tokens"
import type { TimeSearch } from "../../../kit/view-tabs"
import { SectionHeading } from "../../../kit/SectionHeading"
import { ROW_CLASS, SectionCaption, type SourceEntry, type SourceState } from "./Findings"
import { sourceHref } from "./links"
import { SourceMark } from "./SourceMark"
import { SOURCE_TITLE } from "./source-names"
import type { HealthSegment, SourceId } from "./sources"

const SEGMENT_CLASS = {
	ok: TONE_FILL.ok,
	elevated: TONE_FILL.warn,
	saturated: TONE_FILL.crit,
	// Hatched, not a fill: there is no limit to measure against.
	unbounded:
		"bg-[repeating-linear-gradient(135deg,var(--muted-foreground)_0_1.5px,transparent_1.5px_4px)] opacity-60",
	// Healthy but barely used: muted, not a warning.
	idle: "bg-foreground-faint",
} satisfies Record<HealthSegment["key"], string>

const SEGMENT_LABEL = {
	ok: "ok",
	elevated: "elevated",
	saturated: "saturated",
	unbounded: "no limit",
	idle: "idle",
} satisfies Record<HealthSegment["key"], string>

export const HealthBar = <M>(h: Html.H<M>, segments: ReadonlyArray<HealthSegment>) => {
	const drawn = Arr.filter(segments, (segment) => segment.count > 0)
	return VStack(h, { gap: "1.5" }).children(
		SegmentedBar(h, {
			className: "w-full gap-px bg-muted",
			minVisible: 2,
			segments: Arr.map(drawn, (segment) => ({
				key: segment.key,
				value: segment.count,
				className: SEGMENT_CLASS[segment.key],
			})),
		}),
		HStack(h, {
			gap: "3",
			align: "stretch",
			as: "span",
			className: "text-2xs text-muted-foreground tabular-nums",
		}).children(
			...Arr.map(drawn, (segment) =>
				h.span.children(formatNumber(segment.count), " ", SEGMENT_LABEL[segment.key]),
			),
		),
	)
}

/** `HealthBar` for a source we couldn't check: an empty track, so the row is not blank. */
const HealthBarUnavailable = <M>(h: Html.H<M>) =>
	VStack(h, { gap: "1.5" }).children(
		h.span.class("h-1.5 w-full rounded-full border border-dashed"),
		Typography(h, { size: "2xs" }).children(" "),
	)

/** `HealthBar`'s shape while loading: the bar and an empty legend line, so the row keeps its height. */
const HealthBarLoading = <M>(h: Html.H<M>) =>
	VStack(h, { gap: "1.5" }).children(SkeletonMeter(h), Typography(h, { size: "2xs" }).children(" "))

/** `isFailureExplained`: the page already shows the one failure every source shares. */
export const SourceRow = <M>(
	h: Html.H<M>,
	id: SourceId,
	state: SourceState,
	time: TimeSearch,
	isFailureExplained = false,
) => {
	const isQuietFailure = isFailureExplained && state.status === "error"
	return LaneLink(h, {
		href: sourceHref(id, time),
		isSelected: false,
		className: cn(ROW_CLASS, "py-3.5"),
	}).children(
		HStack(h, { gap: "3", align: "center", as: "span", className: "w-52 shrink-0" }).children(
			SourceMark(h, id, 18),
			VStack(h, { gap: "0.5", shrink: true, as: "span" }).children(
				h.span.class("text-sm text-foreground group-hover:text-primary").children(SOURCE_TITLE[id]),
				isQuietFailure
					? null
					: state.status === "loading"
						? Skeleton(h, { className: "my-0.5 h-3 w-16" })
						: Typography(h, { size: "xs", tone: "muted" }).children(
								state.status === "ready" ? state.summary.resources : "Couldn't load",
							),
			),
		),
		h.span
			.class("hidden min-w-0 flex-1 pr-6 md:block")
			.children(
				state.status === "ready"
					? HealthBar(h, state.summary.segments)
					: state.status === "loading"
						? HealthBarLoading(h)
						: HealthBarUnavailable(h),
			),
		state.status === "loading"
			? HStack(h, {
					align: "stretch",
					shrink: true,
					grow: true,
					as: "span",
					className: "md:w-64 md:flex-none",
				}).children(Skeleton(h, { className: "my-0.5 h-3 w-40 max-w-full" }))
			: h.span
					.class(
						cn(
							"min-w-0 flex-1 truncate text-xs md:w-64 md:flex-none",
							state.status === "ready"
								? VALUE_TONE[state.summary.headlineTone]
								: "text-muted-foreground",
						),
					)
					// The page banner explains a shared failure; the row still says its status is unknown.
					.children(state.status === "ready" ? state.summary.headline : "Status unavailable"),
		Icon(h, "ChevronRightIcon", { size: 14, className: "shrink-0 text-muted-foreground" }),
	)
}

/** A source row before the org's sources are known: same height, no name yet. */
const SourceRowPending = <M>(h: Html.H<M>) =>
	HStack(h, { gap: "4", align: "center", className: "px-4 py-3.5" }).children(
		HStack(h, { gap: "3", align: "center", as: "span", className: "w-52 shrink-0" }).children(
			Skeleton(h, { className: "size-[18px] shrink-0 rounded-sm" }),
			VStack(h, { gap: "0.5", shrink: true, as: "span" }).children(
				Skeleton(h, { className: "my-0.5 h-4 w-24" }),
				Skeleton(h, { className: "my-0.5 h-3 w-16" }),
			),
		),
		h.span.class("hidden min-w-0 flex-1 pr-6 md:block").children(HealthBarLoading(h)),
		HStack(h, {
			align: "stretch",
			shrink: true,
			grow: true,
			as: "span",
			className: "md:w-64 md:flex-none",
		}).children(Skeleton(h, { className: "my-0.5 h-3 w-40 max-w-full" })),
	)

/** Rows the pending table holds: a typical org's count, so the real table mostly lands in place. */
const PENDING_ROWS = 3

export const SourcesTable = <M>(
	h: Html.H<M>,
	sources: ReadonlyArray<SourceEntry> | null,
	time: TimeSearch,
	isFailureExplained = false,
) =>
	h.section.class("space-y-3").children(
		SectionHeading(h, {
			title: "Sources",
			badge: SectionCaption(h, "one row per source reporting to this org"),
		}),
		Panel(h, { tone: "background", className: "divide-y" }).children(
			...(sources === null
				? Arr.makeBy(PENDING_ROWS, () => SourceRowPending(h))
				: Arr.map(sources, ({ id, state }) =>
						SourceRow(h, id, state, time, isFailureExplained).key(id),
					)),
		),
	)
