// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** "Branches": each branch's value of one measure, the top eight and the rest folded into "Other". */
import type { Html } from "effect/ui/html"
import { countLabel, EMPTY_VALUE, formatNumber } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { formatLag, formatStoragePercent } from "@maple/views/charts/planetscale-metric-series"
import { columnClass } from "@maple/views/kit/Column"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { Pressable } from "@maple/views/kit/Pressable"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { Skeleton, SkeletonList } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { styleText } from "@maple/views/kit/style-text"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr, String as Str } from "effect"
import { formatWholePercent } from "../../infra/kit/format"
import type { BranchCandidate } from "../model/planetscale/branch-selection"
import { BRANCH_STATE_LABEL, type BranchState, branchStateOf } from "../model/planetscale/filters"
import { lagClass, MISSING, utilizationClass } from "../model/planetscale/metrics"
import { type Sort, sortRowsByField } from "../../../kit/table-sort"
import { ColumnHead, DataTable, DataTableEmpty } from "../../../kit/DataTable"
import type { BreakdownSortKey, Measure } from "./model"

interface MeasureSpec {
	readonly label: string
	readonly of: (candidate: BranchCandidate) => number
	readonly format: (value: number) => string
	readonly className?: (value: number) => string | undefined
	readonly additive: boolean
}

const MEASURES = {
	connections: {
		label: "Connections",
		of: (c) => c.stat?.connectionsAvg ?? MISSING,
		format: formatNumber,
		additive: true,
	},
	cpu: {
		label: "CPU (max)",
		of: (c) => c.stat?.cpuMaxPercent ?? MISSING,
		format: (v) => formatWholePercent(Num.divideUnsafe(v, 100)),
		className: utilizationClass,
		additive: false,
	},
	memory: {
		label: "Memory (max)",
		of: (c) => c.stat?.memMaxPercent ?? MISSING,
		format: (v) => formatWholePercent(Num.divideUnsafe(v, 100)),
		className: utilizationClass,
		additive: false,
	},
	storage: {
		label: "Storage",
		of: (c) => c.stat?.storageUsedPercent ?? MISSING,
		format: formatStoragePercent,
		className: utilizationClass,
		additive: false,
	},
	lag: {
		label: "Replica lag (max)",
		of: (c) => c.stat?.replicaLagMaxSeconds ?? MISSING,
		format: formatLag,
		className: lagClass,
		additive: false,
	},
} as const satisfies Record<Measure, MeasureSpec>

const MEASURE_ORDER: ReadonlyArray<Measure> = ["connections", "cpu", "memory", "storage", "lag"]
const TOP_N = 8

interface Row {
	readonly branch: string
	readonly production: boolean
	readonly state: BranchState
	readonly value: number
	readonly hasValue: boolean
	readonly ratio: number
	readonly isOther: boolean
}

const relativeRatio = (value: number, max: number): number =>
	max > 0 && Number.isFinite(value) ? Num.divideUnsafe(Num.ReducerMax.combine(0, value), max) : 0

/** The row's background filled to its share. */
const shareBarStyle = (share: number): string | undefined => {
	const pct = Num.ReducerMin.combine(100, Num.multiply(share, 100))
	if (!Number.isFinite(pct) || pct < 0.5) return undefined
	const fill = "color-mix(in oklab, var(--primary) 14%, transparent)"
	return styleText({
		"background-image": `linear-gradient(to right, ${fill} 0%, ${fill} ${pct}%, transparent ${pct}%)`,
	})
}

const rowsOf = (candidates: ReadonlyArray<BranchCandidate>, spec: MeasureSpec) => {
	const scored = Arr.map(candidates, (candidate) => ({
		candidate,
		value: spec.of(candidate),
		hasValue: spec.of(candidate) !== MISSING,
	}))
	type Scored = (typeof scored)[number]
	const ordered = Arr.sort(scored, (a: Scored, b: Scored) => {
		if (a.hasValue !== b.hasValue) return a.hasValue ? -1 : 1
		const diff = Num.subtract(b.value, a.value)
		return diff > 0 ? 1 : diff < 0 ? -1 : Str.localeCompare(b.candidate.name)(a.candidate.name)
	})
	const withValues = Arr.filter(ordered, (entry) => entry.hasValue)
	const total = Arr.reduce(withValues, 0, (acc, entry) => Num.sum(acc, entry.value))
	const max = Arr.reduce(withValues, 0, (acc, entry) => Num.ReducerMax.combine(acc, entry.value))
	const basis = spec.additive ? total : max
	const tail = ordered.slice(TOP_N)
	const tailValues = Arr.filter(tail, (entry) => entry.hasValue)
	const otherValue = spec.additive
		? Arr.reduce(tailValues, 0, (acc, entry) => Num.sum(acc, entry.value))
		: MISSING
	const rows: ReadonlyArray<Row> = [
		...Arr.map(ordered.slice(0, TOP_N), (entry) => ({
			branch: entry.candidate.name,
			production: entry.candidate.production,
			state: branchStateOf(entry.candidate),
			value: entry.value,
			hasValue: entry.hasValue,
			ratio: entry.hasValue ? relativeRatio(entry.value, basis) : 0,
			isOther: false,
		})),
		...(tail.length === 0
			? []
			: [
					{
						branch: `Other (${tail.length} branch${tail.length === 1 ? "" : "es"})`,
						production: false,
						state: "ready" as const,
						value: otherValue,
						hasValue: spec.additive && tailValues.length > 0,
						ratio: spec.additive ? relativeRatio(otherValue, basis) : 0,
						isOther: true,
					},
				]),
	]
	return { rows, total, max }
}

const MetaChip = <M>(h: Html.H<M>, text: string) =>
	Typography(h, { size: "3xs", tone: "subtle", mono: true }).children(text)

const Cells = <M>(h: Html.H<M>, row: Row, spec: MeasureSpec, isSelected: boolean) => [
	HStack(h, { gap: "2", align: "center", grow: true, className: "w-0 min-w-52 overflow-hidden" }).children(
		h.span
			.class(
				cn(
					typographyClass({ size: "sm", truncate: true }),
					row.isOther ? "text-muted-foreground" : "font-mono text-foreground-soft",
					isSelected && "text-primary",
				),
			)
			.children(row.branch),
		row.production && MetaChip(h, "production"),
		!row.isOther && row.state !== "ready" && MetaChip(h, Str.toLowerCase(BRANCH_STATE_LABEL[row.state])),
	),
	h.div
		.class(
			cn(
				"w-32 text-right text-xs tabular-nums text-foreground-soft",
				row.hasValue && spec.className?.(row.value),
			),
		)
		.children(row.hasValue ? spec.format(row.value) : EMPTY_VALUE),
]

export type BreakdownInputs<M> = Readonly<{
	candidates: ReadonlyArray<BranchCandidate>
	selectedBranches: ReadonlyArray<string>
	measure: Measure
	sort: Sort<BreakdownSortKey>
	isWaiting: boolean
	emptyMessage: string
	onMeasure: (measure: Measure) => M
	onSort: (key: BreakdownSortKey) => M
	onToggleBranch: (branch: string) => M
}>

export const BreakdownPanel = <M>(h: Html.H<M>, inputs: BreakdownInputs<M>) => {
	const spec: MeasureSpec = MEASURES[inputs.measure]
	const { rows, total, max } = rowsOf(inputs.candidates, spec)
	const sorted = sortRowsByField(rows, inputs.sort, (row) => !row.isOther && row.production)
	return Panel(h, { edge: "subtle" }).children(
		PanelHeader(h, {
			title: "Branches",
			className: "border-border-subtle px-3 py-2",
			action: SegmentedSelect(h, {
				size: "xs",
				ariaLabel: "Measure",
				options: Arr.map(MEASURE_ORDER, (key) => ({ value: key, label: MEASURES[key].label })),
				value: inputs.measure,
				onChange: inputs.onMeasure,
			}),
		}),
		DataTable(
			h,
			{ ariaLabel: "PlanetScale branch breakdown", isWaiting: inputs.isWaiting },
			[
				ColumnHead(h, {
					label: "Branch",
					width: columnClass({ min: "52" }),
					sort: {
						onSort: inputs.onSort("branch"),
						isActive: inputs.sort.key === "branch",
						dir: inputs.sort.dir,
					},
				}),
				ColumnHead(h, {
					label: spec.label,
					width: "w-32",
					align: "right",
					sort: {
						onSort: inputs.onSort("value"),
						isActive: inputs.sort.key === "value",
						dir: inputs.sort.dir,
					},
				}),
			],
			sorted.length === 0
				? [DataTableEmpty(h, [inputs.emptyMessage])]
				: Arr.map(sorted, (row) => {
						const style = shareBarStyle(row.ratio)
						if (row.isOther)
							return HStack(h, { gap: "3", align: "center", className: "px-3 py-1.5" })
								.key(row.branch)
								.attr("style", style)
								.children(...Cells(h, row, spec, false))
						const isSelected = inputs.selectedBranches.includes(row.branch)
						return Pressable(h, {
							isSelected,
							className: cn(
								"flex w-full items-center gap-3 px-3 py-1.5 text-left hover:bg-surface-sunken active:bg-surface-sunken",
								isSelected && "bg-surface-strong",
							),
						})
							.key(row.branch)
							.attrs({ style, title: `Filter to ${row.branch}` })
							.on("click", inputs.onToggleBranch(row.branch))
							.children(...Cells(h, row, spec, isSelected))
					}),
		),
		h.div
			.class("border-t border-border-subtle px-3 py-1.5 text-2xs text-muted-foreground")
			.children(
				spec.additive
					? `Bars show share of ${formatNumber(total)} total across ${countLabel(inputs.candidates.length, "branch", "branches")}.`
					: `Bars are relative to the worst branch (${spec.format(max)}). Peaks don't sum, so there is no database total.`,
			),
	)
}

export const BreakdownLoading = <M>(h: Html.H<M>) =>
	Panel(h, { edge: "subtle" }).children(
		PanelHeader(h, {
			className: "border-border-subtle px-3 py-2",
			content: Skeleton(h, { className: "h-4 w-56" }),
		}),
		SkeletonList(h, { rows: 5, rowClassName: "h-4", gap: "2", className: "p-3" }),
	)
