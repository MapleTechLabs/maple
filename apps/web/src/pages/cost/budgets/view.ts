// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Budgets page's rows, list body and delete dialog. */
import { COST_BUDGET_FORECAST_MIN_DAYS } from "@maple/domain/cost-budget"
import type { CostBudgetStatus, CostSourceSummary } from "@maple/domain/http"
import type { Html } from "effect/ui/html"
import { IconButton } from "@maple/views/kit/IconButton"
import { Icon } from "@maple/views/kit/Icon"
import { Meter } from "@maple/views/kit/Meter"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { SwitchControl } from "@maple/views/kit/Switch"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@maple/views/kit/Table"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr } from "effect"
import { ALERT_SEVERITY_LABEL } from "../../alerts/model/shared/badges"
import {
	alertText,
	budgetFormHref,
	forecastText,
	PERIODS,
	percentText,
	reachedSeverity,
	scopeText,
	spentText,
} from "../shared/budget-format"
import { BELOW_LAPTOP, LAPTOP_COLUMN } from "../../../kit/laptop-column"
import { canManageSlos, type Grants } from "../../../kit/session-grants"
import { AlertSeverityBadge, AlertStatusBadge } from "../../../kit/AlertMarks"
import { RowWarning } from "../../../kit/ChainConnector"
import { GatedControl, GatedLinkButton, GatedSwitch } from "../../../kit/GatedControl"
import { BudgetsMessage as Msg } from "./messages"
import { notifiesSomeone } from "./def"

export type H = Html.H<Msg>

/** What every row reads: the grants, the busy budgets and the sources that name an account. */
export type BudgetsView = Grants &
	Readonly<{
		isGrantsRead: boolean
		togglingIds: ReadonlyArray<string>
		deletingId: string | null
		sources: ReadonlyArray<CostSourceSummary>
	}>

// Below a laptop's width the Forecast and Alerts columns ride under the name; on a phone the spend
// and the state do too, so nothing sits past the panel's edge.
const WIDE_COLUMN = LAPTOP_COLUMN
const BELOW_WIDE = BELOW_LAPTOP
const ROOMY_COLUMN = "hidden sm:table-cell"
const ON_PHONE = "sm:hidden"

/** Budget actions show once the grants are read: enabled for who manages budgets, else locked. */
export const showsActions = (v: BudgetsView): boolean => v.isGrantsRead || canManageSlos(v)

/** Where the budget stands: an alert's severity once one is reached, else on track; off when disabled. */
const StateBadge = (h: H, budget: CostBudgetStatus) => {
	if (!budget.enabled) return AlertStatusBadge(h, "disabled", { label: "Off" })
	const severity = reachedSeverity(budget, budget.progress)
	return severity === null
		? AlertStatusBadge(h, "ok", { label: "On track" })
		: AlertSeverityBadge(h, severity)
}

/** The fill takes the tone of what is reached, so a bar over budget reads at a glance. */
const SpendMeter = (h: H, budget: CostBudgetStatus) => {
	const severity = budget.enabled ? reachedSeverity(budget, budget.progress) : null
	return Meter(h, {
		// Capped at the amount: a meter's value never passes its max, and the label says the percent.
		value: Num.ReducerMin.combine(Num.ReducerMax.combine(0, budget.progress.spent), budget.amount),
		max: budget.amount,
		label: `${budget.name}: ${percentText(budget.progress.percent)} of the budget spent`,
		...(severity === null ? undefined : { tone: severity === "critical" ? "crit" : "warn" }),
		className: "min-w-0 flex-1",
	})
}

const SpentCell = (h: H, budget: CostBudgetStatus) =>
	VStack(h, { gap: "1.5", shrink: true }).children(
		Typography(h, { size: "sm", numeric: true }).children(spentText(budget, budget.progress.spent)),
		HStack(h, { gap: "2", align: "center" }).children(
			SpendMeter(h, budget),
			Typography(h, {
				size: "xs",
				tone: "muted",
				numeric: true,
				className: "w-10 text-right",
			}).children(percentText(budget.progress.percent)),
		),
	)

/** The period's projected total; over the amount it reads as a warning. */
const Forecast = (h: H, budget: CostBudgetStatus) => {
	const text = forecastText(budget, budget.progress)
	if (text === null)
		return Typography(h, { size: "xs", tone: "muted" }).children(
			`After ${COST_BUDGET_FORECAST_MIN_DAYS} days of the period`,
		)
	const isOver = budget.progress.forecast !== null && budget.progress.forecast > budget.amount
	return Typography(h, { size: "xs", numeric: true, tone: isOver ? "warning" : "muted" }).children(text)
}

/** Each alert as "Warning at 100% forecast"; a budget that tells no one says so. */
const Alerts = (h: H, budget: CostBudgetStatus) =>
	VStack(h, { gap: "0.5", shrink: true }).children(
		Arr.map(budget.alerts, (alert) =>
			Typography(h, { size: "xs", tone: "muted" })
				.key(alert.severity)
				.children(`${ALERT_SEVERITY_LABEL[alert.severity]} at ${alertText(alert)}`),
		),
		!notifiesSomeone(budget) && RowWarning(h, { icon: "BellSlashIcon", text: "Notifies no one" }),
	)

const RowActions = (h: H, v: BudgetsView, budget: CostBudgetStatus) => {
	const isBusy = Arr.contains(v.togglingIds, budget.id) || v.deletingId === budget.id
	const isLocked = !canManageSlos(v)
	return HStack(h, { gap: "1", align: "center", justify: "end" }).children(
		GatedSwitch(
			h,
			v,
			"slos:manage",
			SwitchControl(h, {
				id: `budget-switch-${budget.id}`,
				inputId: `budget-switch-input-${budget.id}`,
				isChecked: budget.enabled,
				isDisabled: isLocked || isBusy,
				ariaLabel: `${budget.enabled ? "Turn off" : "Turn on"} ${budget.name}`,
				className: "mr-2",
				onToggle: Msg.ToggledBudget({ id: budget.id }),
			}),
		),
		GatedControl(h, v, "slos:manage", (isDisabled) =>
			IconButton(
				h,
				// Leaving the page would drop the answer of a write still out.
				{ label: `Edit ${budget.name}`, isDisabled: isDisabled || isBusy },
				[Icon(h, "PencilIcon")],
			).on("click", Msg.ClickedEdit({ id: budget.id })),
		),
		GatedControl(h, v, "slos:manage", (isDisabled) =>
			IconButton(h, { label: `Delete ${budget.name}`, isDisabled: isDisabled || isBusy }, [
				Icon(h, "TrashIcon"),
			]).on("click", Msg.ClickedDelete({ id: budget.id })),
		),
	)
}

const BudgetRow = (h: H, v: BudgetsView, budget: CostBudgetStatus) =>
	TableRow(h)
		.key(budget.id)
		.children(
			TableCell(h, "whitespace-normal").children(
				VStack(h, { gap: "0.5", shrink: true }).children(
					// The editor is the manager's; anyone else reads the name.
					canManageSlos(v)
						? TextLink(h, {
								tone: "inherit",
								href: budgetFormHref({ budgetId: budget.id }),
								className: typographyClass({
									size: "sm",
									weight: "medium",
									className: "block break-words",
								}),
							}).children(budget.name)
						: Typography(h, { size: "sm", weight: "medium", className: "break-words" }).children(
								budget.name,
							),
					Typography(h, { size: "xs", tone: "muted", className: "break-words" }).children(
						`${PERIODS[budget.period].label} · ${scopeText(budget.filters, v.sources)}`,
					),
					VStack(h, { gap: "1.5", className: `py-1 ${ON_PHONE}` }).children(
						SpentCell(h, budget),
						// Its own row, so the badge keeps its width and does not stretch to the column's.
						HStack(h).children(StateBadge(h, budget)),
					),
					VStack(h, { gap: "0.5", className: BELOW_WIDE }).children(
						Forecast(h, budget),
						Alerts(h, budget),
					),
				),
			),
			TableCell(h, ROOMY_COLUMN).children(SpentCell(h, budget)),
			TableCell(h, WIDE_COLUMN).children(Forecast(h, budget)),
			TableCell(h, WIDE_COLUMN).children(Alerts(h, budget)),
			TableCell(h, ROOMY_COLUMN).children(StateBadge(h, budget)),
			showsActions(v) && TableCell(h).children(RowActions(h, v, budget)),
		)

export const BudgetsTable = (h: H, v: BudgetsView, budgets: ReadonlyArray<CostBudgetStatus>) =>
	Table(h, { ariaLabel: "Budgets" }).children(
		TableHeader(h).children(
			TableRow(h).children(
				TableHead(h, ["Budget"]),
				TableHead(h, ["Spent this period"], `w-64 ${ROOMY_COLUMN}`),
				TableHead(h, ["Forecast"], `w-44 ${WIDE_COLUMN}`),
				TableHead(h, ["Alerts"], `w-52 ${WIDE_COLUMN}`),
				TableHead(h, ["State"], `w-28 ${ROOMY_COLUMN}`),
				showsActions(v) &&
					TableHead(
						h,
						[Typography(h, { className: "sr-only" }).children("Enabled and actions")],
						"w-36",
					),
			),
		),
		TableBody(h).children(Arr.map(budgets, (budget) => BudgetRow(h, v, budget))),
	)

export const NewBudgetButton = (h: H, v: BudgetsView) =>
	GatedLinkButton(h, v, "slos:manage", { size: "sm", href: budgetFormHref() }, [
		Icon(h, "PlusIcon"),
		"New budget",
	])
