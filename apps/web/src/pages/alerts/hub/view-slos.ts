import { ListToolbar, ToolbarStat } from "../../../kit/ListToolbar"
import { GatedLinkButton } from "../../../kit/GatedControl"
import { ListEmpty } from "../../../kit/ListEmpty"
import { cn } from "@maple/ui/lib/utils"
import { SLO_BURN_WINDOWS_MINUTES, windowLabel } from "@maple/domain/slo"
import { pluralize } from "@maple/ui/lib/format"
import { Array as Arr } from "effect"
import { ROW_LINK_LIFT } from "@maple/views/kit/table.helpers"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { newSloHref, sloHref } from "../model/shared/slo-commands"
import {
	budgetLeft,
	budgetToneOf,
	burnTone,
	fastestBurn,
	formatBurn,
	formatSli,
	formatTarget,
	formatWindow,
	hasNoData,
	isBurning,
	isSpent,
	NO_DATA_HINT,
	scopeLine,
	sliLabel,
	sliTone,
} from "../model/shared/slo-derive"
import { BudgetBar, SloAlertingState, toneText } from "../../../kit/AlertMarks"
import { HubMessage as Message } from "./messages"
import type { SloListRow } from "../../../queries/alerts-hub"
import type { HubState as Model } from "./state"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { BorderedBox } from "@maple/views/kit/BorderedBox"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { VStack } from "@maple/views/kit/Stack"
import { TableSkeleton } from "@maple/views/kit/TableSkeleton"
import {
	NumericTableCell,
	RowLink,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@maple/views/kit/Table"
import { Typography } from "@maple/views/kit/Typography"

type H = Html.H<Message>

const slosEmptyState = (h: H, model: Model, serviceName: string | undefined) =>
	ListEmpty(h, {
		icon: "GaugeIcon",
		title: "No SLOs yet",
		description: [
			"An SLO sets the share of a service's requests that must succeed or stay fast, and alerts when the error budget burns too fast.",
		],
		actions: [
			GatedLinkButton(h, model, "slos:manage", { size: "sm", href: newSloHref({ serviceName }) }, [
				Icon(h, "PlusIcon"),
				"New SLO",
			]),
		],
		docs: "slos",
	})

const readout = (
	h: H,
	model: Model,
	rows: ReadonlyArray<SloListRow>,
): ReadonlyArray<View.Content<Message>> => {
	// Every SLO's status arrives in one read; none at all means that read failed, not that nothing burns.
	if (rows.length > 0 && Arr.every(rows, (row) => row.status === null)) {
		return [
			ToolbarStat(h, { value: String(rows.length), label: pluralize(rows.length, "SLO") }),
			ToolbarStat(h, {
				value: "–",
				label: "figures unavailable",
				dot: "warn",
			}).attr("title", "Couldn't read the SLOs' current figures. Reload to try again."),
		]
	}
	const burning = Arr.filter(rows, (row) => isBurning(row, model.incidents ?? []))
	const spent = Arr.filter(rows, (row) => row.status !== null && isSpent(row.slo, row.status))
	const silent = Arr.filter(rows, (row) => row.status !== null && hasNoData(row.status))
	return [
		ToolbarStat(h, { value: String(rows.length), label: pluralize(rows.length, "SLO") }),
		ToolbarStat(h, {
			value: String(burning.length),
			label: "burning",
			dot: burning.length > 0 ? "crit" : undefined,
		}).attr(
			"title",
			burning.length === 0
				? undefined
				: Arr.join(
						Arr.map(burning, (row) => row.slo.name),
						", ",
					),
		),
		ToolbarStat(h, {
			value: String(spent.length),
			label: "out of budget",
			dot: spent.length > 0 ? "warn" : undefined,
		}),
		// Only when there is one: an SLO that counts nothing is a filter to fix, not a state to watch.
		...(silent.length === 0
			? []
			: [
					ToolbarStat(h, {
						value: String(silent.length),
						label: "without data",
					}).attr("title", NO_DATA_HINT),
				]),
	]
}

/** "5m, 30m, 1h, 2h, 6h, 24h": every window a tier reads. */
const BURN_WINDOWS = Arr.join(Arr.map(SLO_BURN_WINDOWS_MINUTES, windowLabel), ", ")

// Below 720px of list a phone keeps the SLO, its SLI and its budget; the indicator moves under the
// name and the burn and alerting columns drop, so the table fits without scrolling sideways.
const WIDE_ONLY = "hidden @min-[720px]/slos:table-cell"

const dash = (h: H) => Typography(h, { size: "xs", tone: "faint" }).children("–")

const sloRow = (h: H, model: Model, row: SloListRow) => {
	const { slo, status } = row
	// A window that counted nothing has no SLI, no budget and no burn to read.
	const figures = status === null || hasNoData(status) ? null : status
	const burn = figures === null ? null : fastestBurn(figures)
	return TableRow(h)
		.key(slo.id)
		.children(
			TableCell(h).children(
				VStack(h, { gap: "0.5", shrink: true }).children(
					RowLink(h, {
						href: sloHref(slo.id),
						className: typographyClass({ size: "sm", weight: "medium", truncate: true }),
					}).children(slo.name),
					Typography(h, { size: "xs", tone: "muted", mono: true, truncate: true }).children(
						scopeLine(slo),
					),
					Typography(h, {
						size: "xs",
						tone: "muted",
						truncate: true,
						className: "@min-[720px]/slos:hidden",
					}).children(
						`${sliLabel(slo.sli)} · ${formatTarget(slo)} over ${formatWindow(slo.window_days)}`,
					),
				),
			),
			TableCell(h, WIDE_ONLY).children(
				VStack(h, { gap: "0.5" }).children(
					Typography(h, { size: "sm" }).children(sliLabel(slo.sli)),
					Typography(h, { size: "xs", tone: "muted" }).children(
						`${formatTarget(slo)} over ${formatWindow(slo.window_days)}`,
					),
				),
			),
			NumericTableCell(h).children(
				figures === null
					? dash(h)
					: Typography(h, {
							size: "xs",
							numeric: true,
							tone: toneText(sliTone(slo, figures.sli)),
						}).children(formatSli(figures.sli)),
			),
			TableCell(h).children(
				status === null
					? dash(h)
					: BudgetBar(h, budgetLeft(status), {
							className: ROW_LINK_LIFT,
							tone: budgetToneOf(slo, status),
						}),
			),
			NumericTableCell(h, WIDE_ONLY).children(
				burn === null
					? dash(h)
					: Typography(h, {
							size: "xs",
							numeric: true,
							tone: toneText(burnTone(slo, burn)),
						}).children(formatBurn(burn)),
			),
			TableCell(h, WIDE_ONLY).children(SloAlertingState(h, slo, model.incidents ?? [])),
		)
}

// Columnar, so a table; framed in the bordered box the Inbox and Rules lists use.
const slosTable = (h: H, model: Model, rows: ReadonlyArray<SloListRow>) =>
	BorderedBox(h, { overflow: "hidden" }).children(
		Table(h, { ariaLabel: "SLOs", className: "@min-[720px]/slos:min-w-[760px]" }).children(
			TableHeader(h).children(
				TableRow(h).children(
					TableHead(h, ["SLO"]),
					TableHead(h, ["Indicator"], WIDE_ONLY),
					TableHead(h, ["Current SLI"], "text-right"),
					TableHead(h, ["Budget left"]),
					TableHead(h, ["Fastest burn"], cn("text-right", WIDE_ONLY)).attr(
						"title",
						`The fastest burn rate of the ${BURN_WINDOWS} windows`,
					),
					TableHead(h, ["Alerting"], WIDE_ONLY),
				),
			),
			TableBody(h).children(Arr.map(rows, (row) => sloRow(h, model, row))),
		),
	)

const SKELETON_COLUMNS = [
	{ header: "SLO", skeleton: "h-8 w-48" },
	{ header: "Indicator", headClassName: WIDE_ONLY, cellClassName: WIDE_ONLY },
	{ header: "Current SLI", headClassName: "text-right" },
	{ header: "Budget left" },
	{ header: "Fastest burn", headClassName: cn("text-right", WIDE_ONLY), cellClassName: WIDE_ONLY },
	{ header: "Alerting", headClassName: WIDE_ONLY, cellClassName: WIDE_ONLY },
]

export const slosTab = (h: H, model: Model) => {
	const read = model.slos
	if (read._tag === "Failed")
		return ErrorState(h, {
			failure: read.failure,
			title: "Couldn't load SLOs",
			onRetry: Message.ClickedRetrySlos(),
			className: "py-12",
		})
	if (read._tag === "Loading")
		return VStack(h, { gap: "4", className: "@container/slos" }).children(
			Skeleton(h, { className: "h-7 w-64" }),
			BorderedBox(h, { overflow: "hidden" }).children(
				TableSkeleton(h, { columns: SKELETON_COLUMNS, rows: 6 }),
			),
		)
	const rows = read.value
	return rows.length === 0
		? slosEmptyState(h, model, model.props.search.serviceName)
		: VStack(h, { gap: "4", className: "@container/slos" }).children(
				ListToolbar(h, { className: "pb-0", trailing: readout(h, model, rows) }),
				slosTable(h, model, rows),
			)
}
