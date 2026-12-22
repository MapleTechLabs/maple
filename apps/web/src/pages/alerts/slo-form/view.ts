/** The SLO form's sections, drawn from the form and the org's services and destinations. */
import { SLO_BURN_TIERS, SLO_MIN_TIER_EVENTS, windowLabel } from "@maple/domain/slo"
import type { AlertDestinationRow } from "@maple/web-data/collections/alerts"
import type { Html } from "effect/ui/html"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Input } from "@maple/views/kit/Input"
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupText } from "@maple/views/kit/InputGroup"
import { Label } from "@maple/views/kit/Label"
import { SelectControl, selectControlId, selectOption } from "@maple/views/kit/SelectControl"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { SwitchControl } from "@maple/views/kit/Switch"
import { Textarea } from "@maple/views/kit/Textarea"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { ALERT_SEVERITY_LABEL } from "../model/shared/badges"
import {
	factorOf,
	formatFactor,
	formatPercent,
	formatThreshold,
	formatWindow,
	isCapped,
	maxBurnLine,
} from "../model/shared/slo-derive"
import { budgetDowntime, MAX_TARGET, targetOf } from "./derive"
import { type Form, TARGET_PRESETS, type TextField, THRESHOLDS, type Tier, WINDOW_DAYS } from "./form"
import { FormSection } from "../../../kit/FormSection"
import { DestinationPicker } from "../../../kit/PickList"
import { SloFormMessage as Msg } from "./messages"

type H = Html.H<Msg>

export const CRITICAL_MENU_ID = "slo-form-critical-destinations"
export const WARNING_MENU_ID = "slo-form-warning-destinations"

const fieldId = (field: TextField) => `slo-${field}`

const SrLabel = (h: H, field: TextField, text: string) =>
	Label(h, { className: "sr-only" }).attr("for", fieldId(field)).children(text)

const Hint = (h: H, text: string) => Typography(h, { size: "xs", tone: "muted", as: "p" }).children(text)

/** A text input bound to one form field; the section names it, so its label is for screen readers. */
const TextInput = (
	h: H,
	options: Readonly<{
		field: TextField
		label: string
		value: string
		placeholder?: string
		hint?: string
	}>,
) =>
	VStack(h, { gap: "1.5" }).children(
		SrLabel(h, options.field, options.label),
		Input(h, { id: fieldId(options.field) })
			.attr("placeholder", options.placeholder)
			.value(options.value)
			.on("input", ({ value }) => Msg.ChangedText({ field: options.field, value })),
		options.hint !== undefined && Hint(h, options.hint),
	)

export const NameSection = (h: H, form: Form) =>
	FormSection(h, { title: "Name" }, [
		TextInput(h, { field: "name", label: "Name", value: form.name, placeholder: "Checkout API" }),
		VStack(h, { gap: "1.5" }).children(
			Label(h, { className: typographyClass({ size: "xs", tone: "muted" }) })
				.attr("for", fieldId("description"))
				.children("Description (optional)"),
			Textarea(h, { id: fieldId("description") })
				.attr("placeholder", "What the objective promises, for the people reading it")
				.value(form.description)
				.on("input", ({ value }) => Msg.ChangedText({ field: "description", value })),
		),
	])

/** The service from the ones traced in the last day; a saved one no longer traced stays listed. */
export const ServiceSection = (
	h: H,
	form: Form,
	read: AsyncResult.AsyncResult<ReadonlyArray<string>, LoadFailure>,
) => {
	const current = form.serviceName
	const services = AsyncResult.isSuccess(read) ? read.value : []
	const failed = (failure: LoadFailure) => ({ placeholder: "Services didn't load", failure })
	const { placeholder, failure } = AsyncResult.matchWithError(read, {
		onInitial: () => ({ placeholder: "Loading services…", failure: null }),
		onError: failed,
		onDefect: (defect) => failed(toLoadFailure(defect)),
		onSuccess: () => ({
			placeholder: services.length === 0 ? "No services traced in the last day" : "Pick a service",
			failure: null,
		}),
	})
	const names = current === "" || Arr.contains(services, current) ? services : [current, ...services]
	return FormSection(h, { title: "Service", hint: "Counts requests entering this service" }, [
		VStack(h, { gap: "1.5" }).children(
			Label(h, { className: "sr-only" })
				.attr("for", selectControlId(fieldId("serviceName")))
				.children("Service"),
			SelectControl(h, {
				id: fieldId("serviceName"),
				value: current,
				className: "w-full max-w-xs",
				placeholder,
				entries: Arr.map(names, (name) => selectOption(name, name)),
				onChange: (value) => Msg.ChangedText({ field: "serviceName", value }),
			}),
			failure !== null &&
				ErrorState(h, {
					failure,
					title: "Couldn't load services",
					variant: "inline",
					onRetry: Msg.ClickedRetryServices(),
				}),
		),
		TextInput(h, {
			field: "environments",
			label: "Environments",
			value: form.environments,
			placeholder: "production, staging",
			hint: "Comma-separated. Empty counts every environment.",
		}),
	])
}

export const IndicatorSection = (h: H, form: Form) =>
	FormSection(h, { title: "Indicator", hint: "What counts as good", isCompact: true }, [
		SegmentedSelect(h, {
			ariaLabel: "Indicator",
			size: "sm",
			className: "w-fit",
			value: form.sliType,
			onChange: (sliType) => Msg.PickedSliType({ sliType }),
			options: [
				{ value: "availability", label: "Availability" },
				{ value: "latency", label: "Latency" },
			],
		}),
		form.sliType === "latency" &&
			SegmentedSelect(h, {
				ariaLabel: "Latency threshold",
				size: "sm",
				className: "w-fit flex-wrap",
				value: String(form.thresholdMs),
				onChange: (value) =>
					Msg.PickedThreshold({
						thresholdMs: Option.getOrElse(
							Arr.findFirst(THRESHOLDS, (ms) => String(ms) === value),
							() => form.thresholdMs,
						),
					}),
				options: Arr.map(THRESHOLDS, (ms) => ({ value: String(ms), label: formatThreshold(ms) })),
			}),
		Hint(
			h,
			form.sliType === "availability"
				? "Good events are entry-point spans whose status is not Error."
				: `Good events are entry-point spans faster than ${formatThreshold(form.thresholdMs)}.`,
		),
	])

const targetHint = (form: Form): string =>
	Option.match(targetOf(form), {
		onNone: () => "Between 50% and 99.999%.",
		onSome: (target) =>
			`An error budget of ${formatPercent(Num.subtract(100, target))} of events, about ${budgetDowntime(target, form.windowDays)} of full outage over ${formatWindow(form.windowDays)}.`,
	})

export const TargetSection = (h: H, form: Form) =>
	FormSection(h, { title: "Target", isCompact: true }, [
		SegmentedSelect(h, {
			ariaLabel: "Target",
			size: "sm",
			className: "w-fit flex-wrap",
			value: form.target,
			onChange: (target) => Msg.PickedTarget({ target }),
			options: [
				...Arr.map(TARGET_PRESETS, (preset) => ({ value: preset, label: `${preset}%` })),
				{ value: "custom" as const, label: "Custom" },
			],
		}),
		form.target === "custom" &&
			VStack(h, { gap: "1.5", className: "w-40" }).children(
				SrLabel(h, "customTarget", "Custom target"),
				InputGroup(h).children(
					InputGroupInput(h, { id: fieldId("customTarget") })
						.attrs({ inputmode: "decimal", placeholder: "99.8" })
						.value(form.customTarget)
						.on("input", ({ value }) => Msg.ChangedText({ field: "customTarget", value })),
					InputGroupAddon(h, { align: "inline-end" }).children(InputGroupText(h).children("%")),
				),
			),
		Hint(h, targetHint(form)),
	])

export const WindowSection = (h: H, form: Form) =>
	FormSection(h, { title: "Window", hint: "Rolling", isCompact: true }, [
		SegmentedSelect(h, {
			ariaLabel: "Window",
			size: "sm",
			className: "w-fit",
			value: String(form.windowDays),
			onChange: (value) =>
				Msg.PickedWindow({
					windowDays: Option.getOrElse(
						Arr.findFirst(WINDOW_DAYS, (days) => String(days) === value),
						() => form.windowDays,
					),
				}),
			options: Arr.map(WINDOW_DAYS, (days) => ({ value: String(days), label: formatWindow(days) })),
		}),
	])

const SEVERITY_COPY = {
	critical: { role: "Pages", note: "" },
	warning: { role: "Opens a ticket", note: " A critical incident notifies these too." },
} as const satisfies Record<Tier, Readonly<{ role: string; note: string }>>

/** Destinations are picked per severity; a severity fires when any of its tiers does. */
const SEVERITIES = ["critical", "warning"] as const satisfies ReadonlyArray<Tier>

type SeverityEntry = Readonly<{ tier: Tier; title: string; rule: string }>

/** The target the tiers are read for: an unusable one caps nothing, as the highest target does. */
const tierTarget = (form: Form) => ({ target_percent: Option.getOrElse(targetOf(form), () => MAX_TARGET) })

/** Each severity's line: every tier of it, at the burn it fires at for the target typed. */
const severityEntries = (form: Form): ReadonlyArray<SeverityEntry> => {
	const target = tierTarget(form)
	return Arr.map(SEVERITIES, (severity) => {
		const copy = SEVERITY_COPY[severity]
		const tiers = Arr.map(
			Arr.filter(SLO_BURN_TIERS, (tier) => tier.severity === severity),
			(tier) =>
				`at ${formatFactor(factorOf(target, tier))} over ${windowLabel(tier.longWindowMinutes)} and ${windowLabel(tier.shortWindowMinutes)}`,
		)
		return {
			tier: severity,
			title: ALERT_SEVERITY_LABEL[severity],
			rule: `${copy.role} when the budget burns ${Arr.join(tiers, ", or ")}.${copy.note}`,
		}
	})
}

/** Why a low target's tiers fire under their own factors, or nothing when none is capped. */
const capNote = (form: Form): ReadonlyArray<string> => {
	const target = tierTarget(form)
	const capped = Arr.filter(SLO_BURN_TIERS, (tier) => isCapped(target, tier))
	const [first, ...rest] = capped
	if (first === undefined) return []
	const lead = maxBurnLine(target)
	const factor = formatFactor(factorOf(target, first))
	return rest.length === 0
		? [`${lead}, so the ${first.severity} tier fires at ${factor}, not ${formatFactor(first.factor)}.`]
		: [`${lead}, so no tier fires above ${factor}.`]
}

/** What holds for every tier, said once under the pickers. */
const alertingNotes = (form: Form): string =>
	Arr.join(
		[
			...capNote(form),
			`A tier needs at least ${SLO_MIN_TIER_EVENTS} events to fire.`,
			"A spent error budget opens a warning of its own.",
		],
		" ",
	)

const TierPicker = (
	h: H,
	form: Form,
	destinations: ReadonlyArray<AlertDestinationRow> | null,
	entry: SeverityEntry,
) =>
	VStack(h, { gap: "1.5" })
		.key(entry.tier)
		.children(
			HStack(h, { gap: "2", align: "baseline", wrap: true }).children(
				Typography(h, { size: "sm", weight: "medium" }).children(entry.title),
				Typography(h, { size: "xs", tone: "muted" }).children(entry.rule),
			),
			DestinationPicker(h, {
				menuId: entry.tier === "critical" ? CRITICAL_MENU_ID : WARNING_MENU_ID,
				rows: destinations,
				selectedIds:
					entry.tier === "critical" ? form.criticalDestinationIds : form.warningDestinationIds,
				onPick: (id) => Msg.PickedDestination({ tier: entry.tier, id }),
				onRemove: (id) => Msg.RemovedDestination({ tier: entry.tier, id }),
				emptyText: "Nobody yet. The incident still opens in the inbox.",
			}),
		)

export const AlertingSection = (h: H, form: Form, destinations: ReadonlyArray<AlertDestinationRow> | null) =>
	FormSection(h, { title: "Alerting", hint: "Multiwindow burn rate", isCompact: true }, [
		HStack(h, { gap: "2" }).children(
			SwitchControl(h, {
				id: "slo-form-alerting",
				inputId: "slo-form-alerting-input",
				isChecked: form.alertingEnabled,
				labelledBy: "slo-form-alerting-label",
				onToggle: Msg.ToggledAlerting(),
			}),
			Typography(h, { size: "sm" })
				.attr("id", "slo-form-alerting-label")
				.children("Open incidents when the error budget burns too fast"),
		),
		...(form.alertingEnabled
			? [
					...Arr.map(severityEntries(form), (entry) => TierPicker(h, form, destinations, entry)),
					Hint(h, alertingNotes(form)),
				]
			: []),
	])
