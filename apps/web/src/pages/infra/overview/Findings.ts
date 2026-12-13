// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** "Needs attention" (Effect UI), as `page/infra/overview/view-findings`: every source's findings, worst first. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { isSameFailure, type LoadFailure } from "@maple/views/data/load-failure"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { LaneLink } from "@maple/views/kit/LaneLink"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Typography } from "@maple/views/kit/Typography"
import { hstackClass } from "@maple/views/kit/stack.helpers"
import { Array as Arr, Order, String as Str } from "effect"
import type { TimeSearch } from "../../../kit/view-tabs"
import { SectionHeading } from "../../../kit/SectionHeading"
import { findingHref } from "./links"
import { SourceMark } from "./SourceMark"
import { SOURCE_TITLE } from "./source-names"
import type { Finding, SourceId, SourceSummary } from "./sources"

export type SourceState =
	| { readonly status: "loading" }
	/** `failure` is the read's error; a reading with nothing usable has none. */
	| { readonly status: "error"; readonly failure?: LoadFailure | undefined }
	| { readonly status: "ready"; readonly summary: SourceSummary }

export type SourceEntry = Readonly<{ id: SourceId; state: SourceState }>

/** The muted caption beside an overview section's title, set in the sans prose face. */
export const SectionCaption = <M>(h: Html.H<M>, text: string) =>
	Typography(h, { size: "xs", tone: "muted", className: "font-prose" }).children(text)

// A stale source is an outline, not a status fill.
const STALE_DOT = "border-[1.5px] border-muted-foreground bg-transparent"

export const ROW_CLASS =
	"group flex items-center gap-4 px-4 py-3 hover:bg-surface-sunken active:bg-surface-sunken focus-visible:bg-surface-sunken focus-visible:outline-none"

const FINDINGS_LIST_CLASS = "overflow-hidden rounded-md border"
const FINDINGS_ROW_CLASS = "-mt-px border-t"

/** Errors sit after warnings: a source we couldn't check outranks one that went quiet. */
const RANK = { crit: 0, warn: 1, error: 2, stale: 3 } as const

/** Loading rows while any source is still reading; the list then lands once, sorted. */
const LOADING_ROWS = 2

// On a phone the source shrinks to its mark, so the finding keeps the row's width.
const SourceLabel = <M>(h: Html.H<M>, id: SourceId) =>
	HStack(h, {
		gap: "2",
		align: "center",
		as: "span",
		className: "shrink-0 text-xs text-muted-foreground @min-[480px]/page:w-32",
	})
		.attr("title", SOURCE_TITLE[id])
		.children(
			SourceMark(h, id, 14),
			Typography(h, { className: "hidden @min-[480px]/page:inline" }).children(SOURCE_TITLE[id]),
		)

/** The name truncates; the metric after it ("at 97% CPU") always stays visible. */
const FindingTitle = <M>(h: Html.H<M>, { subject, title }: Finding) =>
	subject === undefined || subject === "" || !Str.startsWith(subject)(title)
		? h.span
				.attrs({ class: "truncate text-sm text-foreground group-hover:text-primary", title })
				.children(title)
		: HStack(h, {
				align: "stretch",
				shrink: true,
				as: "span",
				className: "text-sm text-foreground group-hover:text-primary",
			})
				.attr("title", title)
				.children(
					Typography(h, { truncate: true }).children(subject),
					Typography(h, {
						numeric: true,
						truncate: true,
						className: "shrink-[0.1] whitespace-pre",
					}).children(Str.slice(subject.length)(title)),
				)

/** One finding: its tone, its source, what is wrong, and the page that shows it. */
export const FindingRow = <M>(h: Html.H<M>, finding: Finding, time: TimeSearch) =>
	LaneLink(h, {
		isSelected: false,
		className: cn(ROW_CLASS, FINDINGS_ROW_CLASS),
		href: findingHref(finding.target, time),
	}).children(
		finding.tone === "stale"
			? StatusDot(h, { tone: "custom", size: "lg", className: STALE_DOT })
			: StatusDot(h, { tone: finding.tone, size: "lg" }),
		SourceLabel(h, finding.source),
		VStack(h, { gap: "0.5", shrink: true, grow: true, as: "span" }).children(
			FindingTitle(h, finding),
			Typography(h, { size: "xs", tone: "muted", truncate: true }).children(finding.detail),
		),
		Icon(h, "ChevronRightIcon", { size: 14, className: "shrink-0 text-muted-foreground" }),
	)

const FindingRowLoading = <M>(h: Html.H<M>) =>
	h.div
		.class(cn(hstackClass({ gap: "4", className: "px-4 py-3" }), FINDINGS_ROW_CLASS))
		.children(
			Skeleton(h, { className: "size-2 shrink-0 rounded-full" }),
			HStack(h, { align: "center", as: "span", className: "shrink-0 @min-[480px]/page:w-32" }).children(
				Skeleton(h, { className: "h-3 w-3.5 @min-[480px]/page:w-20" }),
			),
			VStack(h, { gap: "0.5", shrink: true, grow: true, as: "span" }).children(
				Skeleton(h, { className: "my-0.5 h-4 w-64 max-w-full" }),
				Skeleton(h, { className: "my-0.5 h-3 w-40 max-w-full" }),
			),
		)

/** A source we couldn't read is not an all-clear, so it gets a row of its own. */
const FindingRowError = <M>(h: Html.H<M>, id: SourceId) =>
	h.div
		.class(cn(hstackClass({ gap: "4", className: "px-4 py-3" }), FINDINGS_ROW_CLASS))
		.children(
			StatusDot(h, { tone: "neutral", size: "lg" }),
			SourceLabel(h, id),
			Typography(h, { size: "sm", tone: "muted" }).children(
				"Couldn't check this source. Its page shows the error.",
			),
		)

type Entry<M> = Readonly<{ rank: number; row: View.Content<M> }>

const entriesOf = <M>(h: Html.H<M>, { id, state }: SourceEntry, time: TimeSearch): ReadonlyArray<Entry<M>> =>
	state.status === "ready"
		? Arr.map(state.summary.findings, (finding) => ({
				rank: RANK[finding.tone],
				row: FindingRow(h, finding, time),
			}))
		: state.status === "error"
			? [{ rank: RANK.error, row: FindingRowError(h, id) }]
			: []

/** Every source failed for one reason: that reason once, instead of a row per source. */
export const sharedFailure = (sources: ReadonlyArray<SourceEntry>): LoadFailure | undefined => {
	const failures = Arr.flatMap(sources, ({ state }) =>
		state.status === "error" && state.failure !== undefined ? [state.failure] : [],
	)
	const [first] = failures
	return first !== undefined &&
		sources.length > 1 &&
		failures.length === sources.length &&
		Arr.every(failures, (failure) => isSameFailure(failure, first))
		? first
		: undefined
}

/**
 * Every present source's findings in one list, worst first. It waits for every source, so it lays out
 * once instead of growing and reordering as each answers.
 */
export const NeedsAttention = <M>(
	h: Html.H<M>,
	sources: ReadonlyArray<SourceEntry> | null,
	time: TimeSearch,
	onRetry: M,
) => {
	const settled =
		sources !== null && Arr.every(sources, ({ state }) => state.status !== "loading") ? sources : null
	const rows =
		settled === null
			? []
			: Arr.map(
					Arr.sort(
						Arr.flatMap(settled, (entry) => entriesOf(h, entry, time)),
						Order.mapInput(Order.Number, (entry: { readonly rank: number }) => entry.rank),
					),
					({ row }) => row,
				)
	const shared = settled === null ? undefined : sharedFailure(settled)
	return h.section.class("space-y-3").children(
		SectionHeading(h, {
			title: "Needs attention",
			badge: SectionCaption(h, "across every source, worst first"),
		}),
		settled === null
			? VStack(h, { className: FINDINGS_LIST_CLASS }).children(
					...Arr.makeBy(LOADING_ROWS, () => FindingRowLoading(h)),
				)
			: shared !== undefined
				? ErrorState(h, {
						failure: shared,
						title: "Couldn't check your sources",
						variant: "row",
						onRetry,
					})
				: rows.length > 0
					? VStack(h, { className: FINDINGS_LIST_CLASS }).children(...rows)
					: EmptyMessage(h, { dashed: true }).children(
							"Nothing is over its thresholds in this window",
						),
	)
}
