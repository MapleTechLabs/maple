/** The report of a finished migration: what went well, what did not, and what the agent ran into. */
import type { View } from "effect/ui"
import type { V2Migration, V2MigrationHistory } from "@maple/domain/http/v2"
import { countLabel } from "@maple/ui/lib/format"
import type { IconName } from "@maple/views/kit/Icon"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { VStack } from "@maple/views/kit/Stack"
import {
	NumericTableCell,
	Table,
	TableBody,
	TableHead,
	TableHeader,
	TableRow,
	WrappingTableCell,
} from "@maple/views/kit/Table"
import { TextLink, TextLinkButton } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Number as Num, Record as Rec, String as Str } from "effect"
import { AppRoute, hrefOf } from "../../route"
import {
	byTool,
	cannotMoveTotal,
	historyName,
	itemTotals,
	liveServices,
	notMoved,
	presentKinds,
	selectedHistory,
	signalNames,
	staysByTool,
	STEP_LABEL,
} from "./derive"
import { kindCount, listOf, SIGNAL_LABEL, toolNameOf, unavailableLabel } from "./format"
import { MigrationMessage } from "./messages"
import { cannotMoveKinds } from "./view-check"
import { FIRST_CELL, LAST_CELL, WIDE_CELL } from "./name-cell"
import { ExplainedRow, type H, openItems, RowList } from "./view-parts"
import { servicesLiveLabel } from "./words"

type Point = Readonly<{
	icon: IconName
	iconClass: string
	title: string
	detail: string
	/** What to look at for it. */
	open?: Readonly<{ label: string; message: MigrationMessage }> | undefined
}>

const GOOD = { icon: "CircleCheckIcon", iconClass: "text-severity-info" } as const
const LEFT = { icon: "AlertWarningIcon", iconClass: "text-severity-warn" } as const
const FACT = { icon: "CircleInfoIcon", iconClass: "text-muted-foreground" } as const

/** "30 days of logs and 90 days of metrics" of one tool. */
const daysOf = (rows: ReadonlyArray<V2MigrationHistory>): string =>
	listOf(
		Arr.map(
			Rec.values(Arr.groupBy(rows, (row) => String(row.uploaded_days))),
			(group) => `${countLabel(group[0].uploaded_days, "day")} of ${signalNames(group)}`,
		),
	)

const goodPoints = (migration: V2Migration): ReadonlyArray<Point> => {
	const live = liveServices(migration)
	const rows = Arr.filter(selectedHistory(migration), (row) => row.imported_records > 0)
	return [
		...(live.length === 0
			? []
			: [
					{
						...GOOD,
						title: servicesLiveLabel(migration),
						detail: "They send their telemetry to Maple.",
					},
				]),
		...(migration.import_finished_at === null || rows.length === 0
			? []
			: [
					{
						...GOOD,
						title: "The history is in Maple",
						detail: `${listOf(Arr.map(byTool(migration, rows), ({ tool, rows }) => `${daysOf(rows)} from ${tool.name}`))}.`,
					},
				]),
		...Arr.flatMap(presentKinds(migration), (kind): ReadonlyArray<Point> => {
			const totals = itemTotals(migration, kind)
			if (totals.created === 0) return []
			const matches = `${totals.matches.toLocaleString("en-US")} ${totals.matches === 1 ? "matches its" : "match their"} original`
			const detail =
				totals.matches === 0 && totals.accepted === 0
					? "Created in Maple."
					: totals.accepted === 0
						? `${matches}.`
						: `${totals.matches === 0 ? "" : `${matches}, `}${totals.accepted} accepted with a difference.`
			return [{ ...GOOD, title: kindCount(totals.created, kind), detail }]
		}),
	]
}

const leftPoints = (migration: V2Migration): ReadonlyArray<Point> => {
	const cannot = cannotMoveTotal(migration)
	const skippedTools = Arr.filter(migration.tools, (tool) => tool.state === "skipped")
	const skippedServices = Arr.filter(migration.services, (service) => service.skipped)
	return [
		...(cannot === 0
			? []
			: [
					{
						...LEFT,
						title: `${countLabel(cannot, "item")} can't move`,
						detail: `${listOf(Arr.map(cannotMoveKinds(migration), ({ kind, count }) => kindCount(count, kind)))}.`,
					},
				]),
		...Arr.flatMap(presentKinds(migration), (kind): ReadonlyArray<Point> => {
			const open = notMoved(itemTotals(migration, kind))
			return open === 0
				? []
				: [
						{
							...LEFT,
							title: `${kindCount(open, kind)} did not move`,
							detail: "Still only in the old tool.",
						},
					]
		}),
		...Arr.flatMap(presentKinds(migration), (kind): ReadonlyArray<Point> => {
			const { differs } = itemTotals(migration, kind)
			return differs === 0
				? []
				: [
						{
							...LEFT,
							title: `${kindCount(differs, kind)} still ${differs === 1 ? "differs" : "differ"}`,
							detail: "Compared with the original over the same time.",
						},
					]
		}),
		...Arr.flatMap(selectedHistory(migration), (row): ReadonlyArray<Point> => {
			const name = historyName(migration, row)
			const unsent = Num.subtract(row.days, row.uploaded_days)
			const open = {
				label: "See the days",
				message: MigrationMessage.OpenedDays({ tool: row.tool, signal: row.signal }),
			}
			return [
				...(unsent <= 0
					? []
					: [
							{
								...LEFT,
								title: `${countLabel(unsent, "day")} of ${name} ${unsent === 1 ? "was" : "were"} not sent`,
								detail: "Still only in the old tool.",
								open,
							},
						]),
				...(row.refused_records === 0
					? []
					: [
							{
								...LEFT,
								title: `${countLabel(row.refused_records, "record")} of ${name} could not be read`,
								detail: "Maple left them out, and they add no usage.",
								open,
							},
						]),
			]
		}),
		...Arr.flatMap(migration.history, (row): ReadonlyArray<Point> =>
			row.unavailable === null
				? []
				: [
						{
							...FACT,
							title: `No older ${Str.toLowerCase(SIGNAL_LABEL[row.signal])} from ${toolNameOf(migration, row.tool)}`,
							detail: unavailableLabel(row.unavailable),
						},
					],
		),
		...Arr.map(staysByTool(migration), ({ tool, count }): Point => ({
			...FACT,
			title: `${countLabel(count, "item")} ${count === 1 ? "stays" : "stay"} in ${tool.name}`,
			detail: "Maple does not have these products.",
			open: { label: "See which", message: openItems({ state: "stays" }) },
		})),
		...Arr.flatMap(presentKinds(migration), (kind): ReadonlyArray<Point> => {
			const { skipped } = itemTotals(migration, kind)
			return skipped === 0
				? []
				: [
						{
							...FACT,
							title: `${kindCount(skipped, kind)} left out`,
							detail: "Still only in the old tool.",
							open: {
								label: "See which",
								message: openItems({ kind, state: "skipped" }),
							},
						},
					]
		}),
		...(skippedTools.length === 0
			? []
			: [
					{
						...FACT,
						title: `${listOf(Arr.map(skippedTools, (tool) => tool.name))} ${skippedTools.length === 1 ? "was" : "were"} left out`,
						detail: `You can move ${skippedTools.length === 1 ? "it" : "them"} with another migration.`,
					},
				]),
		...(skippedServices.length === 0
			? []
			: [
					{
						...FACT,
						title: `${countLabel(skippedServices.length, "service")} left out`,
						detail: `${listOf(Arr.map(skippedServices, (service) => service.name))}.`,
					},
				]),
	]
}

const Points = (h: H, title: string, points: ReadonlyArray<Point>, action?: View.Input<MigrationMessage>) =>
	points.length > 0 &&
	Panel(h).children(
		PanelHeader(h, { title, action }),
		RowList(
			h,
			Arr.map(points, (point) =>
				ExplainedRow(h, {
					...point,
					trailing:
						point.open === undefined
							? undefined
							: TextLinkButton(h, { tone: "muted", size: "xs" })
									.attr("aria-label", `${point.open.label}: ${point.title}`)
									.on("click", point.open.message)
									.children(point.open.label),
				}),
			),
		),
	)

export const OutcomePanels = (h: H, migration: V2Migration) =>
	h.div.class("grid grid-cols-1 items-start gap-6 @3xl/page:grid-cols-2").children(
		Points(h, "Went well", goodPoints(migration)),
		Points(
			h,
			"Did not",
			leftPoints(migration),
			cannotMoveTotal(migration) > 0 &&
				TextLinkButton(h, { tone: "muted", size: "xs" })
					.on("click", openItems({ state: "cannot_move" }))
					.children("See why"),
		),
	)

/** What the agent ran into and what helped, as it reported it. */
export const ProblemsPanel = (h: H, migration: V2Migration) =>
	migration.problems.length > 0 &&
	Panel(h).children(
		PanelHeader(h, {
			title: "What your agent ran into",
			description: "It reported these to Maple, so the next migration goes faster.",
		}),
		Table(h, { ariaLabel: "What your agent ran into" }).children(
			TableHeader(h).children(
				TableRow(h).children(
					TableHead(h, ["Step"], `${FIRST_CELL} ${WIDE_CELL}`),
					TableHead(h, ["Problem"], "@max-2xl/page:ps-4"),
					TableHead(h, ["What helped"], WIDE_CELL),
					TableHead(h, ["Took"], `text-right ${LAST_CELL}`),
				),
			),
			TableBody(h).children(
				Arr.map(migration.problems, (entry, index) =>
					TableRow(h)
						.key(String(index))
						.children(
							WrappingTableCell(h, `${FIRST_CELL} ${WIDE_CELL}`).children(
								Typography(h, { size: "ui", tone: "muted" }).children(STEP_LABEL[entry.step]),
							),
							WrappingTableCell(h, "@max-2xl/page:ps-4").children(
								VStack(h, { gap: "0.5" }).children(
									Typography(h, {
										size: "xs",
										tone: "muted",
										className: "@2xl/page:hidden",
									}).children(STEP_LABEL[entry.step]),
									Typography(h, { size: "ui", className: "break-words" }).children(
										entry.problem,
									),
									Typography(h, {
										size: "xs",
										tone: "muted",
										className: "@2xl/page:hidden",
									}).children(entry.helped ?? "Not solved"),
								),
							),
							WrappingTableCell(h, WIDE_CELL).children(
								Typography(h, {
									size: "ui",
									tone: "muted",
									className: "break-words",
								}).children(entry.helped ?? "Not solved"),
							),
							NumericTableCell(h, LAST_CELL).children(
								Typography(h, { size: "ui" }).children(
									entry.minutes === null ? "–" : `${Num.round(entry.minutes, 0)} min`,
								),
							),
						),
				),
			),
		),
	)

const nextLinks = (migration: V2Migration) => [
	...(itemTotals(migration, "dashboard").created === 0
		? []
		: [
				{
					icon: "GridSquareCirclePlusIcon" as const,
					title: "Your dashboards",
					detail: "The ones that moved are among them.",
					href: hrefOf(AppRoute.Dashboards({ search: {} })),
				},
			]),
	...(itemTotals(migration, "alert").created === 0
		? []
		: [
				{
					icon: "BellIcon" as const,
					title: "Your alerts",
					detail: "Turn on the ones that are still off.",
					href: hrefOf(AppRoute.AlertsSection({ section: "rules", search: {} })),
				},
			]),
	{
		icon: "GearIcon" as const,
		title: "This report stays in Settings",
		detail: "Data, Migrations. This page leaves the sidebar after 7 days.",
		href: hrefOf(AppRoute.Settings({ search: { tab: "migrations" } })),
	},
]

export const KeepGoingPanel = (h: H, migration: V2Migration) =>
	Panel(h).children(
		PanelHeader(h, { title: "Keep going" }),
		RowList(
			h,
			Arr.map(nextLinks(migration), (link) =>
				ExplainedRow(h, {
					...link,
					trailing: TextLink(h, { href: link.href, tone: "muted", size: "xs" })
						.attr("aria-label", `Open ${link.title}`)
						.children("Open"),
				}),
			),
		),
	)
