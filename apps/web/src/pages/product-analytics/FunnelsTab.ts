/** The Funnels tab: the step editor, then how many reached each step and where the rest went. */
import {
	FUNNEL_BREAKDOWN_MAX_LIMIT,
	FUNNEL_EMPTY_GROUP_LABEL,
	FUNNEL_MAX_STEPS,
	FUNNEL_SESSION_DIMENSION_LABEL,
	type FunnelBreakdownBy,
	type FunnelKeyBy,
	type FunnelVariant,
} from "@maple/query-model"
import { formatNumber, formatPercent } from "@maple/ui/lib/format"
import type * as Chart from "@maple/views/charts/chart"
import { fmtSpan } from "@maple/views/charts/funnel-dropoff-steps"
import { Button } from "@maple/views/kit/Button"
import { FunnelChart } from "@maple/views/kit/charts/FunnelChart"
import { FunnelDropoffChart } from "@maple/views/kit/charts/FunnelDropoffChart"
import { Delta } from "@maple/views/kit/Delta"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { FilterChip } from "@maple/views/kit/FilterChip"
import { Meter } from "@maple/views/kit/Meter"
import { Panel, PanelChartBody, PanelHeader } from "@maple/views/kit/Panel"
import { Select, type SelectEntry, SelectView } from "@maple/views/kit/Select"
import { SkeletonList } from "@maple/views/kit/Skeleton"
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
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { countryLabel } from "../analytics/model/labels"
import {
	FUNNEL_KEY_BY_OPTIONS,
	FUNNEL_SESSION_DIMENSIONS,
	FUNNEL_WINDOW_OPTIONS,
} from "../dashboards/model/kit/funnel-definition"
import { parseFunnelStepFilter } from "../dashboards/widget/funnel-filters"
import { type StepDraft, StepBuilder, StepEdit, StepFilterLine } from "../../kit/FunnelSteps"
import { StatRail, StatRailItem } from "../../kit/StatRail"
import { funnelOf, funnelParamsOf, hasStepFilter } from "./definition"
import { StatRailLoading } from "./EventsTab"
import { ProductAnalyticsMessage } from "./messages"
import {
	ControlsBar,
	countHeader,
	countNoun,
	EmptyPanel,
	eventSuggestions,
	type H,
	LabelledSegment,
	mostPeopleFirst,
	pageSuggestions,
	type ViewState,
} from "./Parts"
import { type FunnelGroupRow, type FunnelRow, isCustomEvent } from "./rows"

const VARIANTS: ReadonlyArray<{ value: FunnelVariant; label: string }> = [
	{ value: "bars", label: "Bars" },
	{ value: "dropoff", label: "Drop-off" },
]

const WINDOWS = Arr.map(FUNNEL_WINDOW_OPTIONS, (option) => ({
	value: String(option.value),
	label: option.label,
}))

/** The breakdown select's id. */
export const BREAKDOWN_SELECT_ID = "funnel-breakdown"

/** The breakdowns that name a key, with the group the select lists them under. */
const KEYED_BREAKDOWNS = [
	{ prefix: "attribute:", label: "Event property", slot: "attributeKeys" },
	{ prefix: "user:", label: "User property", slot: "userPropertyKeys" },
	{ prefix: "group:", label: "Account property", slot: "groupPropertyKeys" },
] as const

/** What a breakdown splits by, as its panel title reads: "UTM source", or the property's key. */
const breakdownLabel = (breakdownBy: FunnelBreakdownBy): string =>
	Option.match(
		Arr.findFirst(FUNNEL_SESSION_DIMENSIONS, (dimension) => dimension === breakdownBy),
		{
			onNone: () =>
				Option.match(
					Arr.findFirst(KEYED_BREAKDOWNS, (keyed) => Str.startsWith(keyed.prefix)(breakdownBy)),
					{
						onNone: () => breakdownBy,
						onSome: (keyed) => Str.slice(keyed.prefix.length)(breakdownBy),
					},
				),
			onSome: (dimension) => FUNNEL_SESSION_DIMENSION_LABEL[dimension],
		},
	)

/** None, where the session came from, then the event, user and account properties this org sends. */
const breakdownEntries = (
	state: ViewState,
	current: FunnelBreakdownBy | undefined,
): ReadonlyArray<SelectEntry> => {
	const keyedGroups = Arr.flatMap(KEYED_BREAKDOWNS, (keyed) => {
		const keys = Arr.map(
			Option.getOrElse(AsyncData.getData(state.data[keyed.slot]), () => []),
			(row) => `${keyed.prefix}${row.attributeKey}`,
		)
		// A property from a shared link stays listed even when this window no longer sends it.
		const values =
			current !== undefined && Str.startsWith(keyed.prefix)(current) && !Arr.contains(keys, current)
				? [current, ...keys]
				: keys
		return values.length === 0
			? []
			: [
					{
						_tag: "Group" as const,
						label: keyed.label,
						items: Arr.map(values, (value) => ({
							value,
							label: Str.slice(keyed.prefix.length)(value),
						})),
					},
				]
	})
	return [
		{ _tag: "Item", item: { value: "", label: "None" } },
		{
			_tag: "Group",
			label: "Session",
			items: Arr.map(FUNNEL_SESSION_DIMENSIONS, (dimension) => ({
				value: dimension,
				label: FUNNEL_SESSION_DIMENSION_LABEL[dimension],
			})),
		},
		...keyedGroups,
	]
}

const BreakdownSelect = (h: H, state: ViewState, current: FunnelBreakdownBy | undefined) => {
	const entries = breakdownEntries(state, current)
	return HStack(h, { gap: "2" }).children(
		Typography(h, { size: "xs", tone: "muted", className: "shrink-0" }).children("Break down by"),
		Select(h, {
			key: BREAKDOWN_SELECT_ID,
			props: { id: BREAKDOWN_SELECT_ID, value: current ?? "", entries },
			onEmit: { ChangedValue: ({ value }) => ProductAnalyticsMessage.PickedBreakdown({ value }) },
			view: (select) =>
				h.div.class("contents").children(
					SelectView(h, select, {
						entries,
						size: "sm",
						className: "w-40 min-w-0",
						ariaLabel: "Break down by",
					}),
				),
		}),
	)
}

/** An event step's property filter: `plan = "pro"`, run on Enter or once typing pauses. */
const FilterLine = (h: H, step: StepDraft & { kind: "event" }, index: number) => {
	const clause = step.filterClause ?? ""
	const parsed = parseFunnelStepFilter(clause)
	return StepFilterLine(h, {
		id: `product-analytics-step-filter-${index}`,
		index,
		value: clause,
		error: parsed.ok ? undefined : parsed.error,
		onInput: (value) =>
			ProductAnalyticsMessage.ChangedStep({
				scope: "funnel",
				edit: StepEdit.ChangedText({ index, field: "filterClause", value }),
				isTyping: true,
			}),
		onEnter: ProductAnalyticsMessage.SubmittedStepFilter(),
	})
}

const Editor = (h: H, state: ViewState) => {
	const funnel = funnelOf(state.search)
	const showsFilters = state.showsStepFilters || hasStepFilter(state.steps)
	return Panel(h, { className: "shrink-0" }).children(
		PanelHeader(h, {
			title: "Steps",
			scope: Typography(h, { size: "2xs", tone: "muted" }).children(
				"in order, each within the window of step 1",
			),
			action: FilterChip(
				h,
				{
					size: "xs",
					isPressed: showsFilters,
					onClick: ProductAnalyticsMessage.ToggledStepFilters(),
				},
				["Filter by property"],
			),
		}),
		VStack(h, { className: "p-3" }).children(
			StepBuilder(h, {
				scope: "funnel",
				steps: state.steps,
				eventNames: eventSuggestions(state),
				pagePaths: pageSuggestions(state),
				maxSteps: FUNNEL_MAX_STEPS,
				resetKey: String(state.draftsVersion),
				onEdit: (edit, isTyping) =>
					ProductAnalyticsMessage.ChangedStep({ scope: "funnel", edit, isTyping }),
				eventStepExtra: showsFilters ? (step, index) => FilterLine(h, step, index) : undefined,
			}),
		),
		ControlsBar(h).children(
			LabelledSegment<FunnelKeyBy>(h, {
				label: "Count by",
				value: funnel.keyBy,
				options: FUNNEL_KEY_BY_OPTIONS,
				onChange: (keyBy) => ProductAnalyticsMessage.PickedKeyBy({ keyBy }),
			}),
			LabelledSegment(h, {
				label: "Within",
				value: String(funnel.windowSeconds),
				options: WINDOWS,
				onChange: (seconds) => ProductAnalyticsMessage.PickedWindow({ seconds: Number(seconds) }),
			}),
			BreakdownSelect(h, state, funnel.breakdownBy),
			HStack(h, { className: "ml-auto" }).children(
				LabelledSegment(h, {
					label: "View",
					value: funnel.variant,
					options: VARIANTS,
					onChange: (variant) => ProductAnalyticsMessage.PickedVariant({ variant }),
				}),
			),
		),
	)
}

/** Starting points from the events this org sends: the most reached custom events, two at a time. */
const Suggestions = (h: H, state: ViewState) => {
	const custom = Arr.sort(
		Arr.filter(
			Option.getOrElse(AsyncData.getData(state.data.events), () => []),
			isCustomEvent,
		),
		mostPeopleFirst,
	).slice(0, 4)
	const pairs = Arr.map(
		custom.slice(1),
		(row, index) => [custom[index]?.eventName ?? "", row.eventName] as const,
	)
	return EmptyPanel(h, "Pick the steps people take, in order", [
		"Each step is an event, a page view or, first step only, where a session came from.",
		pairs.length > 0 && " Or start from one of these:",
		pairs.length > 0 &&
			HStack(h, { gap: "2", wrap: true, justify: "center", className: "mt-3" }).children(
				Arr.map(pairs, ([first, second]) =>
					Button(h, { variant: "outline", size: "sm" }, [
						Typography(h, { size: "xs", mono: true }).children(`${first} → ${second}`),
					])
						.key(`${first}>${second}`)
						.on(
							"click",
							ProductAnalyticsMessage.ClickedSuggestedFunnel({
								steps: [
									{ kind: "event", eventName: first },
									{ kind: "event", eventName: second },
								],
							}),
						),
				),
			),
	])
}

/** The step that loses the largest share of those who reached the one before it. */
const biggestDrop = (rows: ReadonlyArray<FunnelRow>): Readonly<{ name: string; share: number }> | null =>
	Arr.reduce<FunnelRow, Readonly<{ name: string; share: number }> | null>(
		rows.slice(1),
		null,
		(worst, row, index) => {
			const before = rows[index]?.value ?? 0
			const share = before === 0 ? 0 : Num.subtract(1, Num.divideUnsafe(row.value, before))
			return worst === null || share > worst.share ? { name: row.name, share } : worst
		},
	)

const conversionOf = (rows: ReadonlyArray<{ readonly value: number }>): number | null => {
	const entered = rows[0]?.value ?? 0
	return entered === 0 ? null : Num.divideUnsafe(rows.at(-1)?.value ?? 0, entered)
}

const points = (magnitude: number): string => `${Num.multiply(magnitude, 100).toFixed(1)} pts`

/** The same funnel over the window before, once it answered with people in it. */
const previousOf = (state: ViewState): ReadonlyArray<FunnelRow> | undefined => {
	// A refetch still holds the last definition's rows: people must not be compared with sessions.
	if (AsyncData.isRefreshing(state.data.previousFunnel)) return undefined
	const rows = Option.getOrUndefined(AsyncData.getData(state.data.previousFunnel))
	return rows === undefined || (rows[0]?.value ?? 0) === 0 ? undefined : rows
}

/** A span people actually took; the query answers 0 both for "instant" and for "nobody". */
const span = (ms: number): string => (ms < 1_000 ? "under 1s" : fmtSpan(ms))

const Stats = (h: H, state: ViewState, rows: ReadonlyArray<FunnelRow>, keyBy: FunnelKeyBy) => {
	const entered = rows[0]?.value ?? 0
	const last = rows.at(-1)
	const converted = last?.value ?? 0
	const conversion = conversionOf(rows) ?? 0
	const drop = biggestDrop(rows)
	const previous = previousOf(state)
	const previousConversion = previous === undefined ? null : conversionOf(previous)
	const hasSteps = rows.length > 1
	return StatRail(h, { columns: 4 }).children(
		StatRailItem(h, {
			eyebrow: "Entered",
			value: formatNumber(entered),
			delta: Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(previous), (previous) =>
					Delta(h, { current: entered, previous: previous[0]?.value ?? 0 }),
				),
			),
			subline: `${countNoun(keyBy, entered)} reached step 1`,
		}),
		StatRailItem(h, {
			eyebrow: "Conversion",
			eyebrowTooltip: "The share of those who entered that reached the last step inside the window.",
			value: formatPercent(conversion),
			delta:
				previousConversion === null || !hasSteps
					? undefined
					: Delta(h, { ratio: Num.subtract(conversion, previousConversion), format: points }),
			subline: Option.getOrUndefined(
				Option.map(
					Option.fromUndefinedOr(last),
					(last) => `${formatNumber(converted)} reached ${last.name}`,
				),
			),
		}),
		StatRailItem(h, {
			eyebrow: "Time to convert",
			eyebrowTooltip: "From the first step to the last, for those who reached the last step.",
			value: converted === 0 || last?.sinceStartP50Ms === undefined ? "–" : span(last.sinceStartP50Ms),
			subline: !hasSteps
				? "one step"
				: converted === 0 || last?.sinceStartP90Ms === undefined
					? "nobody converted"
					: `median · 90% within ${span(last.sinceStartP90Ms)}`,
		}),
		StatRailItem(h, {
			eyebrow: "Biggest drop",
			value: drop === null ? "–" : formatPercent(drop.share),
			subline: drop === null ? "one step" : `before ${drop.name}`,
		}),
	)
}

const StepsChart = (h: H, state: ViewState, rows: ReadonlyArray<FunnelRow>, isDropoff: boolean) => {
	// The bars need a row per step; the drop-off columns want the height.
	const height = isDropoff ? "h-80" : rows.length <= 3 ? "h-44" : rows.length <= 6 ? "h-60" : "h-80"
	const options = {
		model: state.chart,
		onMessage: (message: Chart.Message) => ProductAnalyticsMessage.GotChartMessage({ message }),
		data: rows,
		className: height,
		isSingleHue: true,
	}
	return isDropoff ? FunnelDropoffChart(h, options) : FunnelChart(h, options)
}

const LEAVERS_SHOWN = 3

/** Where those who dropped before this step went, as shares of everyone who dropped. */
const LeaversCell = (h: H, row: FunnelRow, dropped: number) => {
	const leavers = (row.leavers ?? []).slice(0, LEAVERS_SHOWN)
	if (leavers.length === 0 || dropped <= 0) return Typography(h, { tone: "muted" }).children("–")
	return HStack(h, { wrap: true, className: "gap-x-3 gap-y-0.5" }).children(
		Arr.map(leavers, (leaver) =>
			HStack(h, { gap: "1.5", align: "baseline", shrink: true })
				.key(leaver.name)
				.children(
					leaver.name === ""
						? Typography(h, { size: "xs", tone: "muted", truncate: true }).children(
								"nothing after",
							)
						: Typography(h, { size: "xs", mono: true, truncate: true }).children(leaver.name),
					Typography(h, {
						size: "2xs",
						tone: "muted",
						numeric: true,
						className: "shrink-0",
					}).children(
						formatPercent(Num.ReducerMin.combine(1, Num.divideUnsafe(leaver.count, dropped))),
					),
				),
		),
	)
}

const StepsTable = (h: H, rows: ReadonlyArray<FunnelRow>, keyBy: FunnelKeyBy) => {
	const entered = rows[0]?.value ?? 0
	return Table(h, { variant: "bare", size: "sm", ariaLabel: "Funnel steps" }).children(
		TableHeader(h).children(
			TableRow(h).children(
				TableHead(h, ["Step"]),
				TableHead(h, [countHeader(keyBy)], "text-right"),
				TableHead(h, ["Of entered"], "text-right"),
				TableHead(h, ["From previous"], "text-right"),
				TableHead(h, ["Dropped"], "text-right"),
				TableHead(h, ["Time from previous"], "text-right"),
				TableHead(h, ["Leavers did next"]),
			),
		),
		TableBody(h).children(
			Arr.map(rows, (row, index) => {
				const before = index === 0 ? 0 : (rows[Num.decrement(index)]?.value ?? 0)
				const dropped = Num.ReducerMax.combine(0, Num.subtract(before, row.value))
				return TableRow(h)
					.key(`${index}:${row.name}`)
					.children(
						TableCell(h).children(
							HStack(h, { gap: "2" }).children(
								Typography(h, {
									size: "2xs",
									tone: "muted",
									numeric: true,
									className: "w-4",
								}).children(String(Num.increment(index))),
								Typography(h, { size: "xs", mono: true, truncate: true }).children(row.name),
							),
						),
						NumericTableCell(h).children(formatNumber(row.value)),
						NumericTableCell(h).children(
							entered === 0 ? "–" : formatPercent(Num.divideUnsafe(row.value, entered)),
						),
						NumericTableCell(h).children(
							before === 0 ? "–" : formatPercent(Num.divideUnsafe(row.value, before)),
						),
						NumericTableCell(h).children(index === 0 ? "–" : formatNumber(dropped)),
						// Nobody reached the step: the query's zeros are not a time.
						NumericTableCell(h).children(
							row.p50Ms === undefined || row.value === 0
								? "–"
								: [
										span(row.p50Ms),
										row.p90Ms !== undefined &&
											Typography(h, {
												size: "2xs",
												tone: "muted",
												className: "ml-1.5",
											}).children(`p90 ${span(row.p90Ms)}`),
									],
						),
						TableCell(h).children(
							index === 0
								? Typography(h, { tone: "muted" }).children("–")
								: LeaversCell(h, row, dropped),
						),
					)
			}),
		),
	)
}

/** A group as the filter rail names it: a country by name, a missing referrer as Direct, else Not set. */
const groupLabel = (breakdownBy: FunnelBreakdownBy, name: string): string => {
	if (name === FUNNEL_EMPTY_GROUP_LABEL) return breakdownBy === "referrerHost" ? "Direct" : "Not set"
	return breakdownBy === "country" ? countryLabel(name) : name
}

/** One muted line inside a panel, where a table would have nothing to list. */
const PanelNote = (h: H, text: string) =>
	Typography(h, { size: "xs", tone: "muted", as: "p", className: "px-4 py-3" }).children(text)

type Group = Readonly<{ name: string; entered: number; converted: number }>

/**
 * The grouped rows as one line per group: who entered and who reached the last step. A group
 * nobody entered (its people did a later step only) has no conversion to show and is left out.
 */
const groupsOf = (rows: ReadonlyArray<FunnelGroupRow>): ReadonlyArray<Group> =>
	Arr.filter(
		Arr.map(Arr.dedupe(Arr.map(rows, (row) => row.group)), (name) => {
			const steps = Arr.filter(rows, (row) => row.group === name)
			return { name, entered: steps[0]?.value ?? 0, converted: steps.at(-1)?.value ?? 0 }
		}),
		(group) => group.entered > 0,
	)

const BreakdownTable = (
	h: H,
	groups: ReadonlyArray<Group>,
	inputs: Readonly<{ label: string; breakdownBy: FunnelBreakdownBy; overall: number }>,
) => {
	const best = Arr.reduce(groups, 0, (max, group) =>
		Num.ReducerMax.combine(
			max,
			group.entered === 0 ? 0 : Num.divideUnsafe(group.converted, group.entered),
		),
	)
	return Table(h, { variant: "bare", size: "sm", ariaLabel: `Conversion by ${inputs.label}` }).children(
		TableHeader(h).children(
			TableRow(h).children(
				TableHead(h, [inputs.label]),
				TableHead(h, ["Entered"], "text-right"),
				TableHead(h, ["Converted"], "text-right"),
				TableHead(h, ["Conversion"], "w-2/5"),
				TableHead(h, ["Vs everyone"], "text-right"),
			),
		),
		TableBody(h).children(
			Arr.map(groups, (group) => {
				const conversion = group.entered === 0 ? 0 : Num.divideUnsafe(group.converted, group.entered)
				return TableRow(h)
					.key(group.name)
					.children(
						TableCell(h).children(
							Typography(h, { size: "xs", truncate: true }).children(
								groupLabel(inputs.breakdownBy, group.name),
							),
						),
						NumericTableCell(h).children(formatNumber(group.entered)),
						NumericTableCell(h).children(formatNumber(group.converted)),
						TableCell(h).children(
							HStack(h, { gap: "2.5" }).children(
								Typography(h, {
									size: "xs",
									numeric: true,
									className: "w-12 shrink-0 text-right",
								}).children(formatPercent(conversion)),
								Meter(h, {
									value: conversion,
									max: best === 0 ? 1 : best,
									// Too narrow to read on a phone: the percentage beside it carries the value.
									className: "flex-1 max-sm:hidden",
								}),
							),
						),
						NumericTableCell(h).children(
							Delta(h, {
								ratio: Num.subtract(conversion, inputs.overall),
								format: points,
								comparedWith: "everyone in this window",
							}),
						),
					)
			}),
		),
	)
}

/** The breakdown's panel: a line per group, most entered first, compared with the whole funnel. */
const Breakdown = (
	h: H,
	state: ViewState,
	breakdownBy: FunnelBreakdownBy,
	inputs: Readonly<{ keyBy: FunnelKeyBy; overall: number }>,
) => {
	const label = breakdownLabel(breakdownBy)
	const loading = () => SkeletonList(h, { rows: 4, className: "p-3" })
	return Panel(h).children(
		PanelHeader(h, {
			title: `By ${label}`,
			scope: Typography(h, { size: "2xs", tone: "muted" }).children(
				Str.startsWith("attribute:")(breakdownBy)
					? `each ${countNoun(inputs.keyBy, 1)} counts under the first value their step events carry; without one they are Not set`
					: Str.startsWith("user:")(breakdownBy) || Str.startsWith("group:")(breakdownBy)
						? `each ${countNoun(inputs.keyBy, 1)} counts under the property's current value; without one they are Not set`
						: `each ${countNoun(inputs.keyBy, 1)} counts under the first value seen, most entered first`,
			),
		}),
		AsyncData.isRefreshing(state.data.funnelBreakdown)
			? loading()
			: AsyncData.matchData(state.data.funnelBreakdown, {
					onEmpty: loading,
					onFailure: (failure) =>
						ErrorState(h, {
							failure,
							title: "Couldn't split the funnel",
							onRetry: ProductAnalyticsMessage.ClickedRetry({ slot: "funnelBreakdown" }),
						}),
					onData: (rows) => {
						const groups = groupsOf(rows)
						return groups.length === 0
							? PanelNote(h, `Nobody who entered has a ${label} in this window.`)
							: [
									BreakdownTable(h, groups, {
										label,
										breakdownBy,
										overall: inputs.overall,
									}),
									groups.length >= FUNNEL_BREAKDOWN_MAX_LIMIT &&
										PanelNote(
											h,
											`Only the ${FUNNEL_BREAKDOWN_MAX_LIMIT} most entered are listed.`,
										),
								]
					},
				}),
	)
}

const NOBODY_HINT = {
	user: "Count by User only counts identified users. Try Person, or check the first step's name.",
	group: "Count by Group only counts events that carry a group. Try Person, or check the first step's name.",
	session: "Count by Session leaves out server-side events. Try Person, or check the first step's name.",
	person: "Check the first step's name, widen the time range, or clear the filters.",
	visitor: "Check the first step's name, widen the time range, or clear the filters.",
} as const satisfies Record<FunnelKeyBy, string>

const Results = (h: H, state: ViewState) =>
	// A refetch after a Count by or view change would draw the old counts under the new labels.
	AsyncData.isRefreshing(state.data.funnel)
		? StatRailLoading(h, 4, 4)
		: AsyncData.matchData(state.data.funnel, {
				onEmpty: () => StatRailLoading(h, 4, 4),
				onFailure: (failure) =>
					ErrorState(h, {
						failure,
						title: "Couldn't run the funnel",
						onRetry: ProductAnalyticsMessage.ClickedRetry({ slot: "funnel" }),
					}),
				onData: (rows) => {
					const { keyBy, variant, breakdownBy } = funnelOf(state.search)
					const isDropoff = variant === "dropoff"
					const entered = rows[0]?.value ?? 0
					if (entered === 0)
						return EmptyPanel(h, "Nobody reached step 1 in this window", [NOBODY_HINT[keyBy]])
					return VStack(h, { gap: "4" }).children(
						Stats(h, state, rows, keyBy),
						Panel(h).children(
							PanelHeader(h, {
								title: isDropoff ? "Drop-off" : "Conversion",
								scope: Typography(h, { size: "2xs", tone: "muted" }).children(
									`${formatNumber(entered)} ${countNoun(keyBy, entered)} entered`,
								),
							}),
							PanelChartBody(h).children(StepsChart(h, state, rows, isDropoff)),
						),
						breakdownBy !== undefined &&
							(rows.length < 2
								? Panel(h).children(
										PanelHeader(h, { title: `By ${breakdownLabel(breakdownBy)}` }),
										PanelNote(h, "Add a second step to compare how each group converts."),
									)
								: Breakdown(h, state, breakdownBy, {
										keyBy,
										overall: conversionOf(rows) ?? 0,
									})),
						Panel(h).children(PanelHeader(h, { title: "Steps" }), StepsTable(h, rows, keyBy)),
					)
				},
			})

export const FunnelsTab = (h: H, state: ViewState) =>
	VStack(h, { gap: "4" }).children(
		Editor(h, state),
		funnelParamsOf(state.search) === null ? Suggestions(h, state) : Results(h, state),
	)
