// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { floor } from "@maple/math"
import { Number as Num, Array as Arr, Schema } from "effect"
import { makeStaticIsland } from "../../effect-island/island"
import { formatMoney } from "./live-cost-data"
import type { Html } from "effect/ui/html"
import { Badge } from "@maple/views/kit/Display"
import { Meter } from "@maple/views/kit/Meter"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@maple/views/kit/Table"
import { Typography } from "@maple/views/kit/Typography"

// The Cost page's Budgets list over invented budgets, from the kit's table, meter and badges. The
// amounts agree with LiveCostExplorer's bill, sixteen days into the month.

type Severity = "warning" | "critical"

interface Budget {
	readonly name: string
	/** "Monthly · All spend": the period, then the slice of spend the budget covers. */
	readonly scope: string
	readonly spent: number
	readonly amount: number
	readonly forecast: number
	readonly forecastBy: string
	readonly alerts: ReadonlyArray<string>
	/** The alert the budget stands at now; null while none is reached. */
	readonly reached: Severity | null
}

const BUDGETS: ReadonlyArray<Budget> = [
	{
		name: "All cloud spend",
		scope: "Monthly · All spend",
		spent: 5612.4,
		amount: 10000,
		forecast: 10523.25,
		forecastBy: "Nov 30",
		alerts: ["Warning at 100% forecast", "Critical at 100% spend"],
		reached: "warning",
	},
	{
		name: "AI models",
		scope: "Monthly · Provider: Anthropic, OpenAI",
		spent: 848.12,
		amount: 800,
		forecast: 1590.22,
		forecastBy: "Nov 30",
		alerts: ["Warning at 80% spend", "Critical at 100% spend"],
		reached: "critical",
	},
	{
		name: "Frankfurt region",
		scope: "Quarterly · Provider: AWS · Region: eu-central-1",
		spent: 1948.6,
		amount: 6000,
		forecast: 3814.28,
		forecastBy: "Dec 31",
		alerts: ["Warning at 90% forecast"],
		reached: null,
	},
	{
		name: "CI minutes",
		scope: "Monthly · Service: Actions",
		spent: 148.2,
		amount: 400,
		forecast: 277.88,
		forecastBy: "Nov 30",
		alerts: ["Warning at 100% forecast"],
		reached: null,
	},
]

type H = Html.H<never>

/** A share of a budget, rounded down: 99.6% must not read as reached. */
const percentText = (budget: Budget): string =>
	`${floor(Num.multiply(Num.divideUnsafe(budget.spent, budget.amount), 100))}%`

/** The fill takes the tone of what is reached, so a bar over budget reads at a glance. */
const spentCell = (h: H, budget: Budget) =>
	VStack(h, { gap: "1.5", shrink: true }).children(
		Typography(h, { size: "sm", numeric: true }).children(
			`${formatMoney(budget.spent)} of ${formatMoney(budget.amount)}`,
		),
		HStack(h, { gap: "2", align: "center" }).children(
			Meter(h, {
				value: Num.ReducerMin.combine(budget.spent, budget.amount),
				max: budget.amount,
				label: `${budget.name}: ${percentText(budget)} of the budget spent`,
				...(budget.reached === null
					? undefined
					: { tone: budget.reached === "critical" ? "crit" : "warn" }),
				className: "min-w-0 flex-1",
			}),
			Typography(h, {
				size: "xs",
				tone: "muted",
				numeric: true,
				className: "w-10 text-right",
			}).children(percentText(budget)),
		),
	)

/** The period's projected total; over the amount it reads as a warning. */
const forecast = (h: H, budget: Budget) =>
	Typography(h, {
		size: "xs",
		numeric: true,
		tone: budget.forecast > budget.amount ? "warning" : "muted",
	}).children(`${formatMoney(budget.forecast)} by ${budget.forecastBy}`)

const alerts = (h: H, budget: Budget) =>
	VStack(h, { gap: "0.5", shrink: true }).children(
		Arr.map(budget.alerts, (alert) =>
			Typography(h, { size: "xs", tone: "muted" }).key(alert).children(alert),
		),
	)

const stateBadge = (h: H, budget: Budget) =>
	budget.reached === null
		? Badge(h, { variant: "ok" }).children("On track")
		: Badge(h, { variant: budget.reached === "critical" ? "crit" : "warn" }).children(
				budget.reached === "critical" ? "Critical" : "Warning",
			)

// The frame is a column of the section, never a laptop wide: the forecast and the alerts ride
// under the name, as they do on the product's page below a laptop's width.
const ROOMY = "hidden sm:table-cell"
const ON_PHONE = "sm:hidden"

const budgetRow = (h: H, budget: Budget) =>
	TableRow(h)
		.key(budget.name)
		.children(
			TableCell(h, "whitespace-normal").children(
				VStack(h, { gap: "0.5", shrink: true }).children(
					Typography(h, { size: "sm", weight: "medium", className: "break-words" }).children(
						budget.name,
					),
					Typography(h, { size: "xs", tone: "muted", className: "break-words" }).children(
						budget.scope,
					),
					VStack(h, { gap: "1.5", className: `py-1 ${ON_PHONE}` }).children(
						spentCell(h, budget),
						HStack(h).children(stateBadge(h, budget)),
					),
					VStack(h, { gap: "0.5", className: "pt-1" }).children(
						forecast(h, budget),
						alerts(h, budget),
					),
				),
			),
			TableCell(h, `align-top ${ROOMY}`).children(spentCell(h, budget)),
			TableCell(h, `align-top ${ROOMY}`).children(stateBadge(h, budget)),
		)

const view = (_props: Readonly<{}>, h: H) =>
	h.div
		.class("live-frame")
		.children(
			h.div
				.class("live-frame__head")
				.children(
					h.span(`/cost/budgets · ${BUDGETS.length} budgets · USD`),
					h.span.class("live-frame__live").children(h.span.class("live-frame__live-dot"), "DEMO"),
				),
			h.div
				.class("bg-background font-sans text-foreground")
				.children(
					Table(h, { ariaLabel: "Budgets" }).children(
						TableHeader(h).children(
							TableRow(h).children(
								TableHead(h, ["Budget"]),
								TableHead(h, ["Spent this period"], `w-56 ${ROOMY}`),
								TableHead(h, ["State"], `w-24 ${ROOMY}`),
							),
						),
						TableBody(h).children(Arr.map(BUDGETS, (budget) => budgetRow(h, budget))),
					),
				),
		)

export const LiveCostBudgets = makeStaticIsland({
	name: "LiveCostBudgets",
	Props: Schema.Struct({}),
	view,
})
