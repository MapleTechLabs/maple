/** The Paths tab: what people did in the steps after (or before) one event or page. */
import {
	FUNNEL_POPULATION_FILTER_FIELDS,
	PATHS_MAX_BRANCHES,
	PATHS_MAX_DEPTH,
	PATHS_OTHER,
	type PathsAnchor,
	type PathsDirection,
} from "@maple/query-model"
import { formatNumber, formatPercent } from "@maple/ui/lib/format"
import { Button } from "@maple/views/kit/Button"
import { PathsChart } from "@maple/views/kit/charts/PathsChart"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Grid } from "@maple/views/kit/Grid"
import { Icon } from "@maple/views/kit/Icon"
import { Panel, PanelChartBody, PanelHeader } from "@maple/views/kit/Panel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import {
	NumericTableCell,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@maple/views/kit/Table"
import { TableSkeleton } from "@maple/views/kit/TableSkeleton"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, HashSet, Option, Order, Record as Rec, String as Str } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { StepBuilder } from "../../kit/FunnelSteps"
import { anchorNameOf, pathsOf, pathsParamsOf, type Search } from "./definition"
import { ProductAnalyticsMessage } from "./messages"
import {
	ControlsBar,
	countNoun,
	EmptyPanel,
	eventSuggestions,
	type H,
	LabelledSegment,
	pageSuggestions,
	type ViewState,
} from "./Parts"
import { EVENTS_LIMIT } from "./reads"
import type { PathsRow } from "./rows"

const DIRECTIONS: ReadonlyArray<{ value: PathsDirection; label: string }> = [
	{ value: "after", label: "After" },
	{ value: "before", label: "Before" },
]
const DEPTHS = Arr.makeBy(PATHS_MAX_DEPTH, (index) => ({
	value: String(Num.increment(index)),
	label: String(Num.increment(index)),
}))
const BRANCHES = Arr.map([3, 4, 6, PATHS_MAX_BRANCHES], (value) => ({
	value: String(value),
	label: String(value),
}))

const Editor = (h: H, state: ViewState) => {
	const paths = pathsOf(state.search)
	return Panel(h, { className: "shrink-0" }).children(
		VStack(h, { gap: "2", className: "p-3" }).children(
			LabelledSegment(
				h,
				{
					label: "Direction",
					value: paths.direction,
					options: DIRECTIONS,
					onChange: (direction) => ProductAnalyticsMessage.PickedDirection({ direction }),
				},
				Typography(h, { size: "2xs", tone: "muted" }).children(
					paths.direction === "after"
						? "what people did next, from the first time they reached this"
						: "how people got here, back from the last time they reached this",
				),
			),
			StepBuilder(h, {
				scope: "paths",
				steps: [state.anchor],
				eventNames: eventSuggestions(state),
				pagePaths: pageSuggestions(state),
				maxSteps: 1,
				resetKey: String(state.draftsVersion),
				onEdit: (edit, isTyping) =>
					ProductAnalyticsMessage.ChangedStep({ scope: "paths", edit, isTyping }),
			}),
		),
		ControlsBar(h).children(
			LabelledSegment(h, {
				label: "Steps",
				value: String(paths.depth),
				options: DEPTHS,
				onChange: (depth) => ProductAnalyticsMessage.PickedDepth({ depth: Number(depth) }),
			}),
			LabelledSegment(
				h,
				{
					label: "Branches",
					value: String(paths.branches),
					options: BRANCHES,
					onChange: (branches) =>
						ProductAnalyticsMessage.PickedBranches({ branches: Number(branches) }),
				},
				Typography(h, { size: "2xs", tone: "muted" }).children(
					"named per step, the rest fold into Other",
				),
			),
		),
	)
}

/** A path node's name as people read it. */
const nodeLabel = (name: string): string => (name === PATHS_OTHER ? "Other" : name === "" ? "(ended)" : name)

/**
 * Whether the event list names every event in the window: it answers this search, was not cut at its
 * limit, and no population filter narrowed it to some sessions. A name can take a row per kind.
 */
export const isCompleteEventList = (events: ViewState["data"]["events"], search: Search): boolean =>
	// While it is read again, the rows shown answer the search before this one.
	!AsyncData.isRefreshing(events) &&
	Option.exists(AsyncData.getData(events), (rows) => rows.length > 0 && rows.length <= EVENTS_LIMIT) &&
	!Arr.some(FUNNEL_POPULATION_FILTER_FIELDS, (field) => search[field] !== undefined)

/**
 * A node as the anchor of a new paths view. The query names page views by path and events by name,
 * so a known event name is an event. A mobile screen's path has no leading `/`: under a complete
 * event list, any name that is not on it is a page.
 */
export const anchorOf = (
	name: string,
	eventNames: HashSet.HashSet<string>,
	isComplete: boolean,
): PathsAnchor => {
	const isPage = !HashSet.has(eventNames, name) && (Str.startsWith("/")(name) || isComplete)
	return isPage ? { kind: "page", pagePath: name } : { kind: "event", eventName: name }
}

type Tally = Readonly<{ name: string; count: number }>

const tally = (rows: ReadonlyArray<PathsRow>, pick: (row: PathsRow) => string): ReadonlyArray<Tally> => {
	const counts = Arr.reduce(rows, Rec.empty<string, number>(), (totals, row) =>
		Rec.set(totals, pick(row), Num.sum(totals[pick(row)] ?? 0, row.count)),
	)
	// The first time a name was seen orders ties, as the Foldkit page's Map did.
	const names = Arr.dedupe(Arr.map(rows, pick))
	return Arr.sort(
		Arr.map(names, (name) => ({ name, count: counts[name] ?? 0 })),
		Order.flip(Order.mapInput(Order.Number, (entry: Tally) => entry.count)),
	)
}

/** The first hop's nodes: what people did right after (or before) the anchor. */
const nextSteps = (rows: ReadonlyArray<PathsRow>): ReadonlyArray<Tally> =>
	tally(
		Arr.filter(rows, (row) => row.hop === 1 && row.toNode !== ""),
		(row) => row.toNode,
	)

/** Where a sequence stopped: the node a hop into `''` left from. At most depth × (branches + 1) rows. */
const endings = (rows: ReadonlyArray<PathsRow>): ReadonlyArray<Tally> =>
	tally(
		Arr.filter(rows, (row) => row.toNode === ""),
		(row) => row.fromNode,
	)

/** Everyone who reached the anchor: each of them has exactly one first hop. */
const anchorTotal = (rows: ReadonlyArray<PathsRow>): number =>
	Arr.reduce(
		Arr.filter(rows, (row) => row.hop === 1),
		0,
		(total, row) => Num.sum(total, row.count),
	)

const TallyTable = (
	h: H,
	state: ViewState,
	options: Readonly<{ label: string; rows: ReadonlyArray<Tally>; total: number; empty: string }>,
) => {
	if (options.rows.length === 0) return EmptyMessage(h, { className: "py-6" }).children(options.empty)
	const events = Option.getOrElse(AsyncData.getData(state.data.events), () => [])
	const eventNames = HashSet.fromIterable(Arr.map(events, (row) => row.eventName))
	const isComplete = isCompleteEventList(state.data.events, state.search)
	return Table(h, { variant: "bare", size: "sm", ariaLabel: options.label }).children(
		TableHeader(h).children(
			TableRow(h).children(
				TableHead(h, [options.label]),
				TableHead(h, ["People"], "text-right"),
				TableHead(h, ["Share"], "text-right"),
				TableHead(h, [Typography(h, { className: "sr-only" }).children("Actions")]),
			),
		),
		TableBody(h).children(
			Arr.map(options.rows, (row) =>
				TableRow(h)
					.key(row.name)
					.children(
						TableCell(h, "max-w-60").children(
							Typography(h, { size: "xs", mono: true, truncate: true }).children(
								nodeLabel(row.name),
							),
						),
						NumericTableCell(h).children(formatNumber(row.count)),
						NumericTableCell(h).children(
							options.total === 0
								? "–"
								: formatPercent(Num.divideUnsafe(row.count, options.total)),
						),
						TableCell(h, "w-px").children(
							row.name !== PATHS_OTHER &&
								Button(h, { variant: "ghost", size: "xs" }, [
									Icon(h, "BranchForkIcon"),
									"Paths from here",
								])
									.attrs({ "aria-label": `Paths from ${row.name}` })
									.on(
										"click",
										ProductAnalyticsMessage.ClickedStartPaths({
											anchor: anchorOf(row.name, eventNames, isComplete),
										}),
									),
						),
					),
			),
		),
	)
}

const Loading = (h: H) => Panel(h).children(TableSkeleton(h, { columns: 4, rows: 6 }))

const Results = (h: H, state: ViewState) => {
	const paths = pathsOf(state.search)
	// A refetch after a direction or anchor change would draw the old hops under the new heading.
	if (AsyncData.isRefreshing(state.data.paths)) return Loading(h)
	return AsyncData.matchData(state.data.paths, {
		onEmpty: () => Loading(h),
		onFailure: (failure) =>
			ErrorState(h, {
				failure,
				title: "Couldn't load the paths",
				onRetry: ProductAnalyticsMessage.ClickedRetry({ slot: "paths" }),
			}),
		onData: (rows) => {
			const total = anchorTotal(rows)
			if (rows.length === 0)
				return EmptyPanel(h, "Nobody reached this in this window", [
					"Check the name, widen the time range, or clear the filters.",
				])
			return VStack(h, { gap: "4" }).children(
				Panel(h).children(
					PanelHeader(h, {
						title: HStack(h, { gap: "1.5", as: "span" }).children(
							paths.direction === "after" ? "What people did after" : "How people got to",
							Typography(h, { size: "sm", mono: true, as: "span" }).children(
								anchorNameOf(paths.anchor),
							),
						),
						scope: Typography(h, { size: "2xs", tone: "muted" }).children(
							`${formatNumber(total)} ${countNoun("person", total)} · repeats collapsed`,
						),
					}),
					PanelChartBody(h).children(
						PathsChart(h, {
							model: state.chart,
							onMessage: (message) => ProductAnalyticsMessage.GotChartMessage({ message }),
							data: rows,
							className: "h-96",
							direction: paths.direction,
						}),
					),
				),
				Grid(h, { lg: 2, gap: "4" }).children(
					Panel(h).children(
						PanelHeader(h, {
							title:
								paths.direction === "after"
									? "Most common next step"
									: "Most common step before",
						}),
						TallyTable(h, state, {
							label: "Event or page",
							rows: nextSteps(rows),
							total,
							empty: paths.direction === "after" ? "Nothing followed" : "Nothing came before",
						}),
					),
					Panel(h).children(
						// Walking back from the anchor, a sequence that runs out is where it began.
						PanelHeader(h, {
							title:
								paths.direction === "after"
									? "Where sequences ended"
									: "Where sequences started",
						}),
						TallyTable(h, state, {
							label: paths.direction === "after" ? "Last event or page" : "First event or page",
							rows: endings(rows),
							total,
							empty: "Every sequence ran the full number of steps",
						}),
					),
				),
			)
		},
	})
}

export const PathsTab = (h: H, state: ViewState) =>
	VStack(h, { gap: "4" }).children(
		Editor(h, state),
		pathsParamsOf(state.search) === null
			? EmptyPanel(h, "Pick an event or a page", [
					"Paths shows the most common sequences after it (or before it), a few steps deep.",
				])
			: Results(h, state),
	)
