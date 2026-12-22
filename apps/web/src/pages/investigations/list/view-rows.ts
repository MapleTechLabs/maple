/** The investigations list's toolbar, rows and loading rows. */
import type { V2Investigation } from "@maple/domain/http/v2"
import { Html } from "effect/ui/html"
import { EMPTY_VALUE, formatNumber, pluralize } from "@maple/ui/lib/format"
import {
	investigationFinding,
	investigationHeadline,
	investigationScope,
	investigationSeverity,
} from "@maple/web-data/investigations/display"
import { SearchInput } from "@maple/views/kit/SearchInput"
import { Select, type SelectEntry, SelectView } from "@maple/views/kit/Select"
import { Skeleton, SkeletonList } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TabsView } from "@maple/views/kit/Tabs"
import { TextLink } from "@maple/views/kit/TextLink"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { ListRowItem } from "@maple/views/kit/ListRow"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr, Option } from "effect"
import { AppRoute, hrefOf } from "../../../route"
import { ConfidenceMeter, InvestigationStatusBadge, KindMarker } from "../../../kit/InvestigationMarks"
import { SeverityBadge } from "../../../kit/IssueSeverity"
import { ListToolbar, ToolbarCount, ToolbarStat } from "../../../kit/ListToolbar"
import { ListRelativeTime } from "../../../kit/RelativeTime"
import { ROW_ATTRIBUTE } from "../clicks"
import {
	HUB_VIEWS,
	isActive,
	KIND_FILTER_LABEL,
	KIND_FILTER_VALUES,
	type Search,
	SORT_OPTIONS,
	sortValueOf,
	triageStatsOf,
	viewOf,
} from "./derive"
import { ListMessage } from "./messages"

type H = Html.H<ListMessage>

const KIND_ENTRIES: ReadonlyArray<SelectEntry> = Arr.map(KIND_FILTER_VALUES, (value) => ({
	_tag: "Item" as const,
	item: { value, label: KIND_FILTER_LABEL[value] },
}))
const SORT_ENTRIES: ReadonlyArray<SelectEntry> = Arr.map(SORT_OPTIONS, (option) => ({
	_tag: "Item" as const,
	item: { value: option.value, label: option.label },
}))

const kindLabel = (value: string): string =>
	KIND_FILTER_LABEL[
		Option.getOrElse(
			Arr.findFirst(KIND_FILTER_VALUES, (kind) => kind === value),
			(): "all" => "all",
		)
	]
const sortLabel = (value: string): string =>
	Option.match(
		Arr.findFirst(SORT_OPTIONS, (option) => option.value === value),
		{ onNone: () => SORT_OPTIONS[0].label, onSome: (found) => found.label },
	)

const ToolbarSelect = (
	h: H,
	options: Readonly<{
		id: string
		value: string
		entries: ReadonlyArray<SelectEntry>
		className: string
		label: (value: string) => string
		/** What the select changes, for a screen reader: the trigger only shows its value. */
		name: string
		onPick: (value: string) => ListMessage
	}>,
) =>
	Select(h, {
		key: options.id,
		props: { id: options.id, value: options.value, entries: options.entries },
		onEmit: { ChangedValue: ({ value }) => options.onPick(value) },
		view: (select) =>
			h.div.class("contents").children(
				SelectView(h, select, {
					entries: options.entries,
					ariaLabel: options.name,
					size: "sm",
					className: options.className,
					renderValue: (value) => [options.label(value)],
				}),
			),
	})

export type ToolbarOptions = Readonly<{
	search: Search
	draft: string
	nowMs: number
	all: ReadonlyArray<V2Investigation>
	visible: ReadonlyArray<V2Investigation>
	hasMore: boolean
	/** The first page has answered: unknown counts are left out, never a false 0. */
	isKnown: boolean
}>

export const Toolbar = (h: H, options: ToolbarOptions) => {
	const { all, visible, isKnown } = options
	const activeCount = Arr.filter(all, isActive).length
	const countOf = (value: string) =>
		value === "active" ? activeCount : Num.subtract(all.length, activeCount)
	const stats = triageStatsOf(all, options.nowMs)
	return h.div.class("grid min-w-0 gap-3 pb-3").children(
		ListToolbar(h, {
			className: "pb-0",
			leading: TabsView(h, {
				key: "investigations-view-tabs",
				idBase: 0,
				values: HUB_VIEWS,
				selected: viewOf(options.search),
				labels: ["Active", "History"],
				ariaLabel: "Filter investigations",
				size: "sm",
				count: (value) => (isKnown ? String(countOf(value)) : undefined),
				panel: () => undefined,
				onSelect: (value) => ListMessage.SelectedView({ value }),
			}),
			trailing: isKnown
				? [
						h.div.class("hidden items-center gap-3 sm:flex").children(
							ToolbarStat(h, {
								value: formatNumber(stats.running),
								label: "investigating",
								dot: stats.running > 0 ? "info" : undefined,
							}),
							ToolbarStat(h, {
								value: formatNumber(stats.review),
								label:
									stats.critical > 0
										? `to review (${stats.critical} critical)`
										: "to review",
								dot: stats.review > 0 ? "warn" : undefined,
							}),
							ToolbarStat(h, {
								value: formatNumber(stats.resolved),
								label: "resolved in 24h",
							}),
						),
					]
				: [],
		}),
		HStack(h, { gap: "2", align: "center", wrap: true }).children(
			SearchInput(h, {
				id: "investigations-search",
				size: "sm",
				className: "w-full sm:w-auto sm:min-w-64 sm:max-w-sm sm:flex-1 sm:me-auto",
				ariaLabel: "Search subjects and findings",
				placeholder: "Search subjects and findings…",
				shortcutFocus: "search",
				value: options.draft,
				onInput: (value) => ListMessage.ChangedSearchDraft({ value }),
				onClear: ListMessage.ChangedSearchDraft({ value: "" }),
			}),
			ToolbarSelect(h, {
				id: "investigations-kind",
				value: options.search.kind ?? "all",
				entries: KIND_ENTRIES,
				className: "max-sm:flex-1 w-36",
				label: kindLabel,
				name: "Kind",
				onPick: (value) => ListMessage.PickedKind({ value }),
			}),
			ToolbarSelect(h, {
				id: "investigations-sort",
				value: sortValueOf(options.search),
				entries: SORT_ENTRIES,
				className: "max-sm:flex-1 w-44",
				label: sortLabel,
				name: "Sort by",
				onPick: (value) => ListMessage.PickedSort({ value }),
			}),
			ToolbarCount(h).children(
				!isKnown
					? []
					: options.hasMore
						? [`Showing ${visible.length} of the ${all.length} most recent`]
						: [String(visible.length), " ", pluralize(visible.length, "investigation")],
			),
		),
	)
}

const RowFinding = (h: H, investigation: V2Investigation) => {
	const finding = investigationFinding(investigation)
	if (finding.kind === "pending")
		return HStack(h, {
			gap: "1.5",
			shrink: true,
			as: "span",
			className: typographyClass({ size: "xs", tone: "muted" }),
		}).children(StatusDot(h, { tone: "live" }), TruncatedText(h, { text: finding.text }))
	if (finding.kind === "none") return Typography(h, { size: "xs", tone: "subtle" }).children(EMPTY_VALUE)
	return HStack(h, {
		gap: "1.5",
		align: "center",
		shrink: true,
		as: "span",
		className: typographyClass({
			size: "xs",
			tone: finding.kind === "failure" ? "error" : finding.kind === "partial" ? "warning" : "muted",
		}),
	}).children(TruncatedText(h, { text: finding.text }))
}

/** The keyboard-focused row, which the list keys scroll into view. */
export const InvestigationsFocusedRow = Html.ref("InvestigationsFocusedRow", "li")

export const Row = (
	h: H,
	investigation: V2Investigation,
	options: Readonly<{ nowMs: number; timeZone: string; isFocused: boolean }>,
) => {
	const headline = investigationHeadline(investigation)
	const scope = investigationScope(investigation)
	return ListRowItem(h, {
		isFocused: options.isFocused,
		ref: options.isFocused ? InvestigationsFocusedRow : undefined,
		className: "cursor-pointer gap-3.5 py-3.5",
		leading: HStack(h, { align: "center", justify: "center", as: "span", className: "w-5" }).children(
			KindMarker(h, investigation.subject, investigation.seeded_by),
		),
		title: HStack(h, { gap: "2", align: "baseline", shrink: true, as: "span" }).children(
			TextLink(h, {
				href: hrefOf(AppRoute.Investigation({ id: investigation.id, search: {} })),
				tone: "foreground",
				weight: "medium",
				size: "sm",
				className: "block min-w-0 truncate",
			})
				.attr("title", headline)
				.children(headline),
			scope
				? TruncatedText(h, {
						text: scope,
						className: "max-w-[40%] shrink font-normal text-xs text-muted-foreground",
					})
				: null,
		),
		meta: RowFinding(h, investigation),
		trailing: HStack(h, { align: "center", as: "span", className: "gap-3.5" }).children(
			h.span
				.class("w-20 shrink-0 max-md:hidden")
				.children(ConfidenceMeter(h, investigation.confidence)),
			h.span
				.class("w-18 shrink-0 max-sm:hidden")
				.children(SeverityBadge(h, investigationSeverity(investigation))),
			h.span
				.class("w-24 shrink-0 max-lg:hidden")
				.children(InvestigationStatusBadge(h, investigation.status)),
			ListRelativeTime(h, {
				value: investigation.updated_at,
				nowMs: options.nowMs,
				timeZone: options.timeZone,
				className: "w-13 shrink-0 text-right text-xs text-muted-foreground",
			}),
		),
	})
		.key(investigation.id)
		.attr(ROW_ATTRIBUTE, investigation.id)
}

/** Ghosts the row rhythm. */
export const TableSkeleton = (h: H) =>
	SkeletonList(h, {
		rows: 5,
		gap: "0",
		label: "Loading investigations",
		renderRow: (index) =>
			HStack(h, { align: "center", className: "gap-3.5 border-b px-4 py-3.5 last:border-b-0" })
				.key(String(index))
				.children(
					Skeleton(h, { className: "size-3.5 shrink-0 rounded-full" }),
					VStack(h, { gap: "2", shrink: true, grow: true }).children(
						Skeleton(h, { className: "h-3.5 w-[45%]" }),
						Skeleton(h, { className: "h-3 w-[70%]" }),
					),
					Skeleton(h, { className: "h-3 w-20 shrink-0 max-md:hidden" }),
					Skeleton(h, { className: "h-4 w-14 shrink-0 max-sm:hidden" }),
					Skeleton(h, { className: "h-4 w-20 shrink-0 max-lg:hidden" }),
					Skeleton(h, { className: "h-3 w-10 shrink-0" }),
				),
	})
