// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The budget editor's sections, drawn from the form, the options and the synced destinations. */
import { COST_BUDGET_FORECAST_MIN_DAYS, CostBudgetPeriod } from "@maple/domain/cost-budget"
import type { AlertSeverity } from "@maple/domain/http"
import type { AlertDestinationRow } from "@maple/web-data/collections/alerts"
import type { Html } from "@effect/ui/html"
import { Icon } from "@maple/views/kit/Icon"
import { Input } from "@maple/views/kit/Input"
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupText } from "@maple/views/kit/InputGroup"
import { Label } from "@maple/views/kit/Label"
import type { MenuEntry } from "@maple/views/kit/MenuView"
import { NativeSelect, nativeOption } from "@maple/views/kit/NativeSelect"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { SwitchControl } from "@maple/views/kit/Switch"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option } from "effect"
import { ALERT_SEVERITY_LABEL } from "../../../../page/alerts/shared/badges"
import {
	amountOf,
	currencyChoices,
	filtersOf,
	percentOf,
	scopeItemValue,
} from "../../../../page/cost/budget-form/derive"
import { type AlertForm, type Form, SCOPE_DIMENSIONS } from "../../../../page/cost/budget-form/form"
import { DIMENSIONS, formatMoney, keyLabel } from "../../../../page/cost/derive"
import { ALL_SPEND, PERIODS, scopeEntries } from "../../../../page/cost/kit/budget-format"
import { FormSection } from "../../../kit/FormSection"
import { DestinationPicker, PickList } from "../../../kit/PickList"
import type { BudgetFormOptions } from "../../../queries/cost"
import { BudgetFormMessage as Msg } from "./messages"

export type H = Html.H<Msg>

export const FORM_WIDTH = "max-w-3xl"
export const SCOPE_MENU_ID = "cost-budget-scope"
export const DESTINATION_MENU_IDS = {
	warning: "cost-budget-destinations-warning",
	critical: "cost-budget-destinations-critical",
} as const satisfies Record<AlertSeverity, string>

/** What the sections read. Every control waits for a save that is out: its answer replaces the form. */
export type FormView = Readonly<{
	form: Form
	options: BudgetFormOptions | null
	destinations: ReadonlyArray<AlertDestinationRow> | null
	isSaving: boolean
}>

const HiddenLabel = (h: H, id: string, text: string) =>
	Label(h, { className: "sr-only" }).attr("for", id).children(text)

const Hint = (h: H, text: string) => Typography(h, { size: "xs", tone: "muted", as: "p" }).children(text)

export const NameSection = (h: H, v: FormView) =>
	FormSection(h, { title: "Name", hint: "Its incidents carry it" }, [
		HiddenLabel(h, "budget-name", "Name"),
		Input(h, { id: "budget-name", isDisabled: v.isSaving })
			.value(v.form.name)
			.attr("placeholder", "AWS production")
			.on("input", ({ value }) => Msg.ChangedText({ field: "name", value })),
	])

/** The values the form can still add: each dimension's largest by cost, minus the ones picked. */
const scopeMenuEntries = (v: FormView): ReadonlyArray<MenuEntry<Msg>> => {
	const { options } = v
	return options === null
		? []
		: Arr.flatMap(SCOPE_DIMENSIONS, (dimension): ReadonlyArray<MenuEntry<Msg>> => {
				const picked = v.form.scope[dimension]
				const rows = Arr.filter(
					options.facets[dimension],
					(row) => row.key !== "" && !Arr.contains(picked, row.key),
				)
				return rows.length === 0
					? []
					: [
							{
								_tag: "Group",
								label: DIMENSIONS[dimension].label,
								entries: Arr.map(rows, (row) => ({
									_tag: "Item" as const,
									value: scopeItemValue(dimension, row.key),
									label: keyLabel(dimension, row.key, options.sources),
								})),
							},
						]
			})
}

export const ScopeSection = (h: H, v: FormView) =>
	FormSection(h, { title: "Covers", hint: "The spend it measures" }, [
		PickList(h, {
			menuId: SCOPE_MENU_ID,
			entries: Arr.map(scopeEntries(filtersOf(v.form), v.options?.sources), (entry) => ({
				key: `${entry.dimension}:${entry.value}`,
				label: entry.label,
				media: Icon(h, "FilterIcon", { className: "text-muted-foreground" }),
				removeLabel: `Remove ${entry.label}`,
				onRemove: Msg.RemovedScope({ dimension: entry.dimension, value: entry.value }),
			})),
			emptyText: `${ALL_SPEND} in the budget's currency`,
			addEntries: scopeMenuEntries(v),
			addLabel: "Add filter",
			onPick: (value) => Msg.PickedScope({ value }),
			isDisabled: v.isSaving,
		}),
		Hint(
			h,
			"Values of one kind add up (two providers cover both). Different kinds narrow each other (a provider and a region cover that provider in that region). The menu lists the largest of the last 30 days.",
		),
	])

const amountHint = (form: Form): string =>
	Option.match(amountOf(form), {
		onNone: () => "An amount above zero.",
		onSome: (amount) =>
			`${formatMoney(amount, form.currency)} per calendar ${PERIODS[form.period].noun}, in UTC. Each ${PERIODS[form.period].noun} starts at zero.`,
	})

export const AmountSection = (h: H, v: FormView) => {
	const { form } = v
	const choices = currencyChoices(form, v.options)
	const hasCurrencyChoice = choices.length > 1
	return FormSection(h, { title: "Amount", hint: "Per period" }, [
		HStack(h, { gap: "2", align: "center", wrap: true }).children(
			VStack(h, { gap: "1.5", className: "w-48" }).children(
				HiddenLabel(h, "budget-amount", "Amount"),
				InputGroup(h).children(
					InputGroupInput(h, { id: "budget-amount", isDisabled: v.isSaving })
						.value(form.amount)
						.attrs({ placeholder: "1000", inputmode: "decimal" })
						.on("input", ({ value }) => Msg.ChangedText({ field: "amount", value })),
					// With one currency the amount's own unit says it; with more, the select beside it does.
					!hasCurrencyChoice &&
						InputGroupAddon(h, { align: "inline-end" }).children(
							InputGroupText(h).children(form.currency),
						),
				),
			),
			hasCurrencyChoice && HiddenLabel(h, "budget-currency", "Currency"),
			hasCurrencyChoice &&
				NativeSelect(
					h,
					{ value: form.currency, className: "w-24", isDisabled: v.isSaving },
					Arr.map(choices, (currency) => nativeOption(currency, currency)),
				)
					.attr("id", "budget-currency")
					.on("change", ({ value }) => Msg.PickedCurrency({ currency: value })),
			SegmentedSelect(h, {
				ariaLabel: "Period",
				size: "sm",
				className: "w-fit",
				isDisabled: v.isSaving,
				value: form.period,
				onChange: (period) => Msg.PickedPeriod({ period }),
				options: Arr.map(CostBudgetPeriod.literals, (period) => ({
					value: period,
					label: PERIODS[period].label,
				})),
			}),
		),
		Hint(h, amountHint(form)),
	])
}

const ALERT_HINT = {
	warning: "An early heads-up",
	critical: "When it needs action",
} as const satisfies Record<AlertSeverity, string>

/** When the alert opens, in money once the amount is known, else in percent. */
const alertSentence = (form: Form, alert: AlertForm): string =>
	Option.match(percentOf(alert), {
		onNone: () => "A percent of the amount, from 1 to 1,000.",
		onSome: (percent) => {
			const at = Option.match(amountOf(form), {
				onNone: () => `${percent}% of the amount`,
				onSome: (amount) => formatMoney((amount * percent) / 100, form.currency),
			})
			return alert.basis === "forecast"
				? `Opens when the ${PERIODS[form.period].noun}'s forecast reaches ${at}. The forecast is the spend so far at its daily rate, after ${COST_BUDGET_FORECAST_MIN_DAYS} days of the period.`
				: `Opens when the spend reaches ${at}.`
		},
	})

export const AlertSection = (h: H, v: FormView, severity: AlertSeverity) => {
	const alert = v.form.alerts[severity]
	const name = ALERT_SEVERITY_LABEL[severity]
	const percentId = `budget-${severity}-percent`
	return FormSection(h, { title: `${name} alert`, hint: ALERT_HINT[severity] }, [
		HStack(h, { gap: "2" }).children(
			SwitchControl(h, {
				id: `budget-${severity}-on`,
				inputId: `budget-${severity}-on-input`,
				isChecked: alert.isOn,
				isDisabled: v.isSaving,
				labelledBy: `budget-${severity}-on-label`,
				onToggle: Msg.ToggledAlert({ severity }),
			}),
			Typography(h, { size: "sm" })
				.attr("id", `budget-${severity}-on-label`)
				.children(`Open a ${severity} incident`),
		),
		alert.isOn &&
			HStack(h, { gap: "2", align: "center", wrap: true }).children(
				Typography(h, { size: "sm", tone: "muted" }).children("at"),
				VStack(h, { gap: "1.5", className: "w-28" }).children(
					HiddenLabel(h, percentId, `${name} alert percent`),
					InputGroup(h).children(
						InputGroupInput(h, { id: percentId, isDisabled: v.isSaving })
							.value(alert.percent)
							.attr("inputmode", "decimal")
							.on("input", ({ value }) => Msg.ChangedPercent({ severity, value })),
						InputGroupAddon(h, { align: "inline-end" }).children(InputGroupText(h).children("%")),
					),
				),
				Typography(h, { size: "sm", tone: "muted" }).children("of the amount, on the"),
				SegmentedSelect(h, {
					ariaLabel: `${name} alert watches`,
					size: "sm",
					className: "w-fit",
					isDisabled: v.isSaving,
					value: alert.basis,
					onChange: (basis) => Msg.PickedBasis({ severity, basis }),
					options: [
						{ value: "actual", label: "Spend so far" },
						{ value: "forecast", label: "Forecast" },
					],
				}),
			),
		alert.isOn && Hint(h, alertSentence(v.form, alert)),
		alert.isOn &&
			DestinationPicker(h, {
				menuId: DESTINATION_MENU_IDS[severity],
				rows: v.destinations,
				selectedIds: alert.destinationIds,
				onPick: (id) => Msg.PickedDestination({ severity, id }),
				onRemove: (id) => Msg.RemovedDestination({ severity, id }),
				emptyText: "Nobody yet. The incident still opens, and no one is told.",
				isDisabled: v.isSaving,
				context: `the ${severity} alert`,
			}),
	])
}

export const EnabledSection = (h: H, v: FormView) =>
	FormSection(h, { title: "Enabled", isCompact: true }, [
		HStack(h, { gap: "2" }).children(
			SwitchControl(h, {
				id: "budget-enabled",
				inputId: "budget-enabled-input",
				isChecked: v.form.enabled,
				isDisabled: v.isSaving,
				labelledBy: "budget-enabled-label",
				onToggle: Msg.ToggledEnabled(),
			}),
			Typography(h, { size: "sm" })
				.attr("id", "budget-enabled-label")
				.children("Check the spend every hour and open incidents"),
		),
	])
