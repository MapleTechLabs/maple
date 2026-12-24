/** The sources list's body: three groups in one table, the toolbar over it and the empty states. */
import type { V2Source } from "@maple/domain/http/v2"
import type * as Policy from "@maple/domain/policy"
import type { SourceId } from "@maple/primitives"
import { cn } from "@maple/ui/lib/utils"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { SearchInput } from "@maple/views/kit/SearchInput"
import { FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TableSkeleton } from "@maple/views/kit/TableSkeleton"
import {
	ROW_LINK_LIFT,
	RowNameLink,
	Table,
	TableBody,
	TableCell,
	TableGroupRow,
	TableHead,
	TableHeader,
	TableRow,
} from "@maple/views/kit/Table"
import { Typography } from "@maple/views/kit/Typography"
import { EmptyValue } from "@maple/views/kit/Values"
import { Number as Num, Array as Arr } from "effect"
import { platformMeta } from "./model/kit/platforms"
import { sourceHref } from "./model/kit/shared"
import { rollupLabel } from "./model/kit/status"
import { signalCounts, type VolumeTotals, volumeSize } from "./model/kit/volume"
import { denialReason } from "../../kit/session-grants"
import { GatedControl } from "../../kit/GatedControl"
import { ListToolbar, ToolbarStat } from "../../kit/ListToolbar"
import { PlatformTile, SourceStatusBadge } from "../../kit/SourceParts"
import { groupSources, matchesSearch, sourceKindLine } from "./groups"
import { SourcesListMessage as Msg } from "./list-messages"

type H = Html.H<Msg>
type Content = View.Content<Msg>

/** Volume by source id: `null` while the summary loads, empty when it failed. */
export type UsageBySource = ReadonlyMap<SourceId, VolumeTotals> | null

export type ListInputs = Readonly<{
	rows: ReadonlyArray<V2Source>
	usage: UsageBySource
	/** The volumes failed: each row's size is a dash and the org total is left out. */
	isUsageUnavailable: boolean
	grants: ReadonlyArray<Policy.Permission>
	canManage: boolean
	search: string
	resuming: SourceId | null
	nowMs: number
	timeZone: string
}>

/** Locked for a viewer who may not connect. */
export const ConnectButton = (h: H, grants: ReadonlyArray<Policy.Permission>): Content =>
	GatedControl(h, { grants }, "sources:manage", (isDisabled) => {
		const children = [Icon(h, "PlusIcon").attr("data-icon", "inline-start"), "Connect source"]
		return isDisabled
			? Button(h, { size: "sm", isDisabled }, children)
			: LinkButton(h, { size: "sm", href: "/sources/new" }, children)
	})

export const hasNoAddedSources = (rows: ReadonlyArray<V2Source>): boolean =>
	Arr.every(rows, (source) => source.is_default)

const NO_VOLUME: VolumeTotals = { spans: 0, logs: 0, metrics: 0, bytes: 0 }

const COLUMN_COUNT = 3
const STATUS_LANE = "w-32 @lg/page:w-56 @3xl/page:w-80"
const SIZE_LANE = "w-10 text-right @2xl/page:w-36 @2xl/page:pr-10"

/** The table while the sources load, in its own columns. */
export const SourcesLoading = (h: H) =>
	TableSkeleton(h, {
		variant: "card",
		tableClassName: "table-fixed",
		columns: [
			{ header: "Source", skeleton: "h-8 w-40 max-w-full" },
			{ header: "Status", headClassName: STATUS_LANE, skeleton: "w-24 max-w-full" },
			{ headClassName: SIZE_LANE, skeleton: null },
		],
	})

/** The row's first cell: the source's mark, its name as the row's link (stretched over the row), and what it is. */
const SourceCell = (h: H, source: V2Source) =>
	TableCell(h).children(
		HStack(h, { gap: "3", shrink: true }).children(
			PlatformTile(h, platformMeta(source.platform), "sm"),
			VStack(h, { gap: "0.5", shrink: true }).children(
				RowNameLink(h, { href: sourceHref(source), name: source.name }),
				Typography(h, { size: "xs", tone: "muted", truncate: true }).children(sourceKindLine(source)),
			),
		),
	)

/**
 * Resume acts in place. It sits above the row's link, so a click on it (even while it is disabled
 * mid-request) never opens the source.
 */
const Resume = (h: H, inputs: ListInputs, source: V2Source): Content | null =>
	source.status === "paused" && !source.is_default && inputs.canManage
		? h.span.class(cn("shrink-0 @max-lg/page:self-start", ROW_LINK_LIFT)).children(
				Button(
					h,
					{
						size: "xs",
						variant: "ghost",
						isLoading: inputs.resuming === source.id,
						// One resume at a time: the others wait for the list to come back.
						isDisabled: inputs.resuming !== null,
					},
					["Resume"],
				)
					.attr("aria-label", `Resume: ${source.name}`)
					.on("click", Msg.ClickedResume({ id: source.id })),
			)
		: null

/** The state as the source page's header says it; under it, the reason or how many of its parts are unhealthy. */
const StatusCell = (h: H, inputs: ListInputs, source: V2Source) => {
	const parts = Arr.filter([rollupLabel(source), source.health.problem], (part) => part !== null)
	const detail = parts.length === 0 ? null : Arr.join(parts, " · ")
	return TableCell(h).children(
		HStack(h, {
			gap: "3",
			justify: "between",
			shrink: true,
			// The narrow lane has no room for Resume beside the status: it goes under it.
			className: "@max-lg/page:flex-col @max-lg/page:items-stretch @max-lg/page:gap-1",
		}).children(
			VStack(h, { gap: "0.5", shrink: true }).children(
				SourceStatusBadge(h, source, {
					nowMs: inputs.nowMs,
					timeZone: inputs.timeZone,
					hideRollup: true,
				}),
				detail !== null &&
					Typography(h, { size: "xs", tone: "muted", truncate: true })
						.attr("title", detail)
						.children(detail),
			),
			Resume(h, inputs, source),
		),
	)
}

/** The size is dropped on a narrow page, inside the cell: hiding a whole column would leave the label rows a column too wide. */
const SIZE_TEXT = "hidden @2xl/page:inline"

/** What the source stored. Its per-signal counts are its name and tooltip; the source page shows them in full. */
const Size = (h: H, source: V2Source, inputs: ListInputs): Content => {
	if (inputs.isUsageUnavailable) return EmptyValue(h, SIZE_TEXT)
	if (inputs.usage === null) return Skeleton(h, { className: "hidden h-4 w-14 @2xl/page:block" })
	const totals = inputs.usage.get(source.id) ?? NO_VOLUME
	return Typography(h, { tone: "foreground", numeric: true, className: SIZE_TEXT })
		.attrs({
			title: signalCounts(totals),
			"aria-label": `${volumeSize(totals)} stored in the last 24 hours: ${signalCounts(totals)}`,
		})
		.children(volumeSize(totals))
}

/** The row's end: what it stored, then the chevron that says the row opens. */
const TrailingCell = (h: H, source: V2Source, inputs: ListInputs) =>
	TableCell(h).children(
		HStack(h, { gap: "4", justify: "end" }).children(
			Size(h, source, inputs),
			Icon(h, "ChevronRightIcon", { size: 14, className: "shrink-0 text-muted-foreground" }),
		),
	)

const SourceRow = (h: H, inputs: ListInputs, source: V2Source) =>
	TableRow(h)
		.key(source.id)
		.children(SourceCell(h, source), StatusCell(h, inputs, source), TrailingCell(h, source, inputs))

/** A thin label row over its sources; nothing at all while the group has none. */
const Group = (h: H, title: string, rows: ReadonlyArray<Content>): ReadonlyArray<Content> =>
	rows.length === 0
		? []
		: [
				TableGroupRow(h, { colSpan: COLUMN_COUNT, key: `group-${title}` }, [
					Typography(h, { size: "xs", tone: "muted" }).children(
						Typography(h, { tone: "foreground", weight: "medium" }).children(title),
						` · ${rows.length}`,
					),
				]),
				...rows,
			]

const EmptyState = (h: H, inputs: ListInputs) =>
	Empty(h, "py-8").children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "ConnectionIcon", { size: 16 })),
			EmptyTitle(h).children(inputs.canManage ? "Connect your first source" : "No sources added yet"),
			EmptyDescription(h).children(
				inputs.canManage
					? "Give each SDK, cluster or host its own source to see what it sends, cap its rate, or pause it on its own."
					: denialReason("sources:manage"),
			),
		),
		ConnectButton(h, inputs.grants),
	)

/** "1.2 GB stored in the last 24h": listed sources only, so a deleted one stops counting. */
const OrgTotal = (h: H, inputs: ListInputs): Content | null => {
	const usage = inputs.usage
	if (usage === null || inputs.isUsageUnavailable) return null
	const totals = Arr.reduce(inputs.rows, NO_VOLUME, (sum, source) => {
		const entry = usage.get(source.id) ?? NO_VOLUME
		return {
			spans: Num.sum(sum.spans, entry.spans),
			logs: Num.sum(sum.logs, entry.logs),
			metrics: Num.sum(sum.metrics, entry.metrics),
			bytes: Num.sum(sum.bytes, entry.bytes),
		}
	})
	return ToolbarStat(h, { value: volumeSize(totals), label: "stored in the last 24h" }).attr(
		"title",
		signalCounts(totals),
	)
}

const SEARCH_ID = "sources-search"

const Toolbar = (h: H, inputs: ListInputs) => {
	const total = OrgTotal(h, inputs)
	return ListToolbar(h, {
		className: "pb-0",
		leading: SearchInput(h, {
			id: SEARCH_ID,
			value: inputs.search,
			placeholder: "Search sources…",
			ariaLabel: "Search sources",
			shortcutFocus: "search",
			className: "w-64",
			onInput: (value) => Msg.ChangedSearch({ value }),
			onClear: Msg.ChangedSearch({ value: "" }),
		}),
		trailing: total === null ? [] : [total],
	})
}

/** One table: what to fix, what is sending and what is not, each under its label row. */
export const SourceGroups = (h: H, inputs: ListInputs) => {
	const hasAdded = !hasNoAddedSources(inputs.rows)
	const all = groupSources(inputs.rows, inputs.usage)
	const rowsOf = (sources: ReadonlyArray<V2Source>) =>
		Arr.map(
			Arr.filter(sources, (source) => matchesSearch(source, inputs.search)),
			(source) => SourceRow(h, inputs, source),
		)
	const groups = [
		...Group(h, "Needs attention", rowsOf(all.attention)),
		...Group(h, "Receiving", rowsOf(all.receiving)),
		...Group(h, "Not sending", rowsOf(all.idle)),
	]
	return VStack(h, { gap: "4" }).children(
		// One source needs no search and has no total worth a line of its own.
		hasAdded && Toolbar(h, inputs),
		groups.length > 0 &&
			Table(h, { variant: "card", className: "table-fixed", ariaLabel: "Sources" }).children(
				TableHeader(h).children(
					TableRow(h).children(
						TableHead(h, ["Source"]),
						TableHead(h, ["Status"], STATUS_LANE),
						TableHead(
							h,
							[Typography(h, { className: SIZE_TEXT }).children("Last 24h")],
							SIZE_LANE,
						),
					),
				),
				TableBody(h).children(groups),
			),
		groups.length === 0 &&
			inputs.rows.length > 0 &&
			FilteredEmpty(h, {
				noun: "sources",
				title: "No sources match",
				description: "",
				onClear: Msg.ChangedSearch({ value: "" }),
				clearLabel: "Clear search",
				className: "py-10 md:py-12",
			}),
		!hasAdded && EmptyState(h, inputs),
	)
}
