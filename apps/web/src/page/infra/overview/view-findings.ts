import { cn } from "@maple/ui/lib/utils"
import type { Html, HtmlBuilder } from "foldkit/html"
import { isSameFailure, type LoadFailure } from "@maple/views/data/load-failure"
import { errorState } from "@maple/views/ui/error-state"
import { icon } from "@maple/views/ui/icon"
import { emptyMessage } from "@maple/views/ui/empty"
import { skeleton } from "@maple/views/ui/skeleton"
import { statusDot } from "@maple/views/ui/status-dot"
import { sectionHeading } from "../../kit/section-heading"
import type { TimeSearch } from "../../kit/view-tabs"
import { findingHref } from "../../../native/pages/infra/overview/links"
import type { Finding, SourceId } from "./model"
import { sourceMark, SOURCE_TITLE } from "./source-mark"
import type { SourceState } from "./state"
import { typography } from "@maple/views/ui/typography"
import { hstack, hstackClass, vstack } from "@maple/views/ui/stack"
import { Array as Arr, String as Str, Order } from "effect"

/** The muted caption beside an overview section's title, set in the sans prose face. */
export const sectionCaption = <M>(h: HtmlBuilder<M>, text: string): Html =>
	typography(h, { size: "xs", tone: "muted", className: "font-prose" }, [text])

// A stale source is an outline, not a status fill.
const STALE_DOT = "border-[1.5px] border-muted-foreground bg-transparent"

export const ROW_CLASS =
	"group flex items-center gap-4 px-4 py-3 hover:bg-surface-sunken active:bg-surface-sunken focus-visible:bg-surface-sunken focus-visible:outline-none"

export const FINDINGS_LIST_CLASS = "flex flex-col overflow-hidden rounded-md border"
const FINDINGS_ROW_CLASS = "-mt-px border-t"

/** Errors sit after warnings: a source we couldn't check outranks one that went quiet. */
const RANK = { crit: 0, warn: 1, error: 2, stale: 3 } as const

/** Loading rows while any source is still reading; the list then lands once, sorted. */
const LOADING_ROWS = 2

// On a phone the source shrinks to its mark, so the finding keeps the row's width.
const sourceLabel = <M>(h: HtmlBuilder<M>, id: SourceId): Html =>
	hstack(
		h,
		{
			gap: "2",
			align: "center",
			as: "span",
			className: "shrink-0 text-xs text-muted-foreground @min-[480px]/page:w-32",
			attributes: [h.Title(SOURCE_TITLE[id])],
		},
		[
			sourceMark(h, id, 14),
			typography(h, { className: "hidden @min-[480px]/page:inline" }, [SOURCE_TITLE[id]]),
		],
	)

/** The name truncates; the metric after it ("at 97% CPU") always stays visible. */
const findingTitle = <M>(h: HtmlBuilder<M>, { subject, title }: Finding): Html =>
	subject === undefined || subject === "" || !Str.startsWith(subject)(title)
		? h.span(
				[h.Class("truncate text-sm text-foreground group-hover:text-primary"), h.Title(title)],
				[title],
			)
		: hstack(
				h,
				{
					align: "stretch",
					shrink: true,
					as: "span",
					className: "text-sm text-foreground group-hover:text-primary",
					attributes: [h.Title(title)],
				},
				[
					typography(h, { truncate: true }, [subject]),
					typography(
						h,
						{ numeric: true, truncate: true, className: "shrink-[0.1] whitespace-pre" },
						[Str.slice(subject.length)(title)],
					),
				],
			)

export const findingRow = <M>(h: HtmlBuilder<M>, finding: Finding, time: TimeSearch): Html =>
	h.a(
		[h.Class(cn(ROW_CLASS, FINDINGS_ROW_CLASS)), h.Href(findingHref(finding.target, time))],
		[
			finding.tone === "stale"
				? statusDot(h, { tone: "custom", size: "lg", className: STALE_DOT })
				: statusDot(h, { tone: finding.tone, size: "lg" }),
			sourceLabel(h, finding.source),
			vstack(h, { gap: "0.5", shrink: true, grow: true, as: "span" }, [
				findingTitle(h, finding),
				typography(h, { size: "xs", tone: "muted", truncate: true }, [finding.detail]),
			]),
			icon(h, "ChevronRightIcon", { size: 14, className: "shrink-0 text-muted-foreground" }),
		],
	)

const findingRowLoading = <M>(h: HtmlBuilder<M>): Html =>
	h.div(
		[h.Class(cn(hstackClass({ gap: "4", className: "px-4 py-3" }), FINDINGS_ROW_CLASS))],
		[
			skeleton(h, "size-2 shrink-0 rounded-full"),
			hstack(h, { align: "center", as: "span", className: "shrink-0 @min-[480px]/page:w-32" }, [
				skeleton(h, "h-3 w-3.5 @min-[480px]/page:w-20"),
			]),
			vstack(h, { gap: "0.5", shrink: true, grow: true, as: "span" }, [
				skeleton(h, "my-0.5 h-4 w-64 max-w-full"),
				skeleton(h, "my-0.5 h-3 w-40 max-w-full"),
			]),
		],
	)

/** A source we couldn't read is not an all-clear, so it gets a row of its own. */
const findingRowError = <M>(h: HtmlBuilder<M>, id: SourceId): Html =>
	h.div(
		[h.Class(cn(hstackClass({ gap: "4", className: "px-4 py-3" }), FINDINGS_ROW_CLASS))],
		[
			statusDot(h, { tone: "neutral", size: "lg" }),
			sourceLabel(h, id),
			typography(h, { size: "sm", tone: "muted" }, [
				"Couldn't check this source. Its page shows the error.",
			]),
		],
	)

type Entry = Readonly<{ rank: number; row: Html }>

const entriesOf = <M>(
	h: HtmlBuilder<M>,
	id: SourceId,
	state: SourceState,
	time: TimeSearch,
): ReadonlyArray<Entry> =>
	state.status === "ready"
		? Arr.map(state.summary.findings, (finding) => ({
				rank: RANK[finding.tone],
				row: findingRow(h, finding, time),
			}))
		: state.status === "error"
			? [{ rank: RANK.error, row: findingRowError(h, id) }]
			: []

/** Every source failed for one reason: that reason once, instead of a row per source. */
export const sharedFailure = (
	sources: ReadonlyArray<Readonly<{ id: SourceId; state: SourceState }>>,
): LoadFailure | undefined => {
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

const findingsList = <M>(h: HtmlBuilder<M>, rows: ReadonlyArray<Html>): Html =>
	h.div([h.Class(FINDINGS_LIST_CLASS)], rows)

/** The loading block, also shown while which sources the org has is still pending. */
const needsAttentionLoading = <M>(h: HtmlBuilder<M>): Html =>
	findingsList(
		h,
		Array.from({ length: LOADING_ROWS }, () => findingRowLoading(h)),
	)

/**
 * Every present source's findings in one list, worst first. It waits for every source, so it
 * lays out once instead of growing and reordering as each answers.
 */
export const needsAttention = <M>(
	h: HtmlBuilder<M>,
	sources: ReadonlyArray<Readonly<{ id: SourceId; state: SourceState }>> | null,
	time: TimeSearch,
	onRetry: M,
): Html => {
	const isSettled = sources !== null && Arr.every(sources, ({ state }) => state.status !== "loading")
	const rows = isSettled
		? Arr.map(
				Arr.sort(
					Arr.flatMap(sources, ({ id, state }) => entriesOf(h, id, state, time)),
					Order.mapInput(Order.Number, (entry: { readonly rank: number }) => entry.rank),
				),
				({ row }) => row,
			)
		: []
	const shared = isSettled ? sharedFailure(sources) : undefined
	return h.section(
		[h.Class("space-y-3")],
		[
			sectionHeading(h, {
				title: "Needs attention",
				badge: sectionCaption(h, "across every source, worst first"),
			}),
			!isSettled
				? needsAttentionLoading(h)
				: shared !== undefined
					? errorState(h, {
							failure: shared,
							title: "Couldn't check your sources",
							variant: "row",
							onRetry,
						})
					: rows.length > 0
						? findingsList(h, rows)
						: emptyMessage(h, { dashed: true }, [
								"Nothing is over its thresholds in this window",
							]),
		],
	)
}
