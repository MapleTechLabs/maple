// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** "Alert when": the thresholds, and how the rule is checked. */
import type { AlertQueryTiming, AlertSeverity } from "@maple/domain/http"
import { alertIntervalsFitting } from "@maple/query-engine/datetime"
import { cn } from "@maple/ui/lib/utils"
import {
	comparatorSupportsTiers,
	isRangeComparator,
	thresholdUnitLabel,
} from "@maple/web-data/alerts/form-utils"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { Radio, type RadioGroupConfig } from "@maple/views/kit/RadioGroup"
import { HStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option, String as Str } from "effect"
import { COMPARATOR_WORDS, comparatorWords, recoveryLabel } from "../../../../page/alerts/editor/derive"
import type { RuleForm } from "../../../../page/alerts/editor/form"
import { BREACH_MODE_SELECT_ID } from "../../../../page/alerts/editor/form-steps"
import {
	AUTO_INTERVAL,
	autoIntervalMinutes,
	formIntervalMinutes,
	INTERVAL_SELECT_ID,
	type IntervalOption,
	intervalOptions,
	intervalSelectValue,
} from "../../../../page/alerts/editor/interval"
import type { TextField } from "../../../../page/alerts/editor/message"
import { ALERT_SEVERITY_LABEL } from "../../../../page/alerts/shared/badges"
import { everyMinutes } from "../../../../page/kit/alert-time"
import { SentenceClause, SentencePhrase, SentenceRow, SentenceSection } from "../../../kit/SentenceCard"
import { FormSelect, type FormSelectOptions } from "./form-select"
import { RuleEditorMessage as Msg } from "./messages"
import { InlineNumber, WasLine } from "./view-fields"
import { type EditorView, type H, slowedMinutesOf } from "./view-state"

export const COMPARATOR_SELECT_ID = "rule-comparator"

const COMPARATOR_ITEMS = Arr.map([...COMPARATOR_WORDS], ([value, label]) => ({ value, label }))

const SEVERITY_OPTIONS: ReadonlyArray<{
	value: AlertSeverity
	label: string
	selected: string
	dot: string
}> = [
	{
		value: "warning",
		label: ALERT_SEVERITY_LABEL.warning,
		selected: "border-severity-warn/60 bg-severity-warn-a2 text-severity-warn",
		dot: "bg-severity-warn",
	},
	{
		value: "critical",
		label: ALERT_SEVERITY_LABEL.critical,
		selected: "border-severity-error-a4 bg-severity-error-a2 text-severity-error",
		dot: "bg-severity-error",
	},
]

// One chip for a tier's severity, picked or fixed: 32px, 36px on a phone.
const SEVERITY_CHIP =
	"inline-flex h-9 shrink-0 select-none items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium sm:h-8"

const SeverityPicker = (h: H, value: AlertSeverity) => {
	const config: RadioGroupConfig<Msg> = {
		value: Option.some(value),
		items: Arr.map(SEVERITY_OPTIONS, (option) => ({
			value: option.value,
			id: `rule-severity-${option.value}`,
			inputId: `rule-severity-${option.value}-input`,
		})),
		onSelect: (picked) => Msg.PickedSeverity({ value: picked }),
		onMove: (item) => Msg.PickedSeverity({ value: item.value }),
	}
	return HStack(h, { gap: "1" })
		.attrs({ "aria-label": "Severity", "data-filled": "", role: "radiogroup" })
		.children(
			...Arr.flatMap(SEVERITY_OPTIONS, (option) => {
				const isSelected = value === option.value
				return Radio(
					h,
					config,
					option.value,
					cn(
						SEVERITY_CHIP,
						"cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
						isSelected
							? option.selected
							: "border-border text-muted-foreground hover:border-border-strong active:border-border-strong hover:text-foreground active:text-foreground",
					),
					{
						children: [
							StatusDot(h, {
								tone: "custom",
								className: isSelected ? option.dot : "bg-foreground-faint",
							}),
							option.label,
						],
					},
				)
			}),
		)
}

/** The fixed severity of a row once a rule has two tiers, the same chip as the picker's. */
const TierLabel = (h: H, severity: AlertSeverity) => {
	const option = Option.getOrElse(
		Arr.findFirst(SEVERITY_OPTIONS, (candidate) => candidate.value === severity),
		() => SEVERITY_OPTIONS[0],
	)
	return h.span
		.class(cn(SEVERITY_CHIP, option?.selected))
		.children(StatusDot(h, { tone: "custom", className: option?.dot ?? "" }), option?.label ?? "")
}

/** The saved value of a field when the draft changed it (`was`). */
const wasOf = (saved: RuleForm | null, form: RuleForm, pick: (form: RuleForm) => string): string | null =>
	saved !== null && Str.trim(pick(saved)) !== Str.trim(pick(form)) ? pick(saved) : null

type FieldValues = Readonly<{ value: string; mounted: string | undefined; previous: string | null }>

const valuesOf =
	(v: EditorView, form: RuleForm) =>
	(pick: (form: RuleForm) => string): FieldValues => ({
		value: pick(form),
		mounted: v.model.mountedForm === null ? undefined : pick(v.model.mountedForm),
		previous: wasOf(v.model.savedForm, form, pick),
	})

const changed = (field: TextField) => (value: string) => Msg.ChangedField({ field, value })

const Help = (h: H, text: string) => Typography(h, { size: "xs", tone: "muted", as: "p" }).children(text)

const bareComparator = (form: RuleForm): string => Str.replace(/^is /, "")(comparatorWords(form.comparator))

const inSentence =
	(h: H): FormSelectOptions["toView"] =>
	(parts) =>
		h.span.class("contents").children(...parts)

const Thresholds = (h: H, v: EditorView, form: RuleForm) => {
	const saved = v.model.savedForm
	const invalid = v.invalid
	const isRange = isRangeComparator(form.comparator)
	const isTiered = comparatorSupportsTiers(form.comparator)
	const escalation = isTiered ? form.escalation : null
	const unit = thresholdUnitLabel(form)
	const values = valuesOf(v, form)
	const recovery = Str.toLowerCase(recoveryLabel(form.comparator))
	const escalationOf = (pick: (tier: NonNullable<RuleForm["escalation"]>) => string) =>
		values((f) => (f.escalation === null ? "" : pick(f.escalation)))
	const comparatorWas = wasOf(saved, form, (f) => f.comparator)
	const threshold = values((f) => f.threshold)
	const upper = values((f) => f.thresholdUpper)
	const recoveryValue = values((f) => f.recoveryValue)
	const criticalThreshold = escalationOf((tier) => tier.threshold)
	const criticalRecovery = escalationOf((tier) => tier.recoveryValue)
	// An empty recovery clears at the threshold itself, so that is what the empty field shows.
	const recoveryPlaceholder = (value: string) => (Str.trim(value).length > 0 ? Str.trim(value) : "same")
	return SentenceSection(h, { title: "Thresholds" })(
		SentenceClause(
			h,
			SentenceRow(h).children(
				escalation === null ? SeverityPicker(h, form.severity) : TierLabel(h, "warning"),
				"when the value",
				FormSelect(h, COMPARATOR_SELECT_ID, form.comparator, COMPARATOR_ITEMS, {
					className: cn("w-auto", comparatorWas !== null && "border-severity-warn/60"),
					ariaLabel: "Condition",
					toView: inSentence(h),
				}),
				InlineNumber(h, {
					id: "rule-threshold",
					ariaLabel: isRange ? "From" : "Threshold",
					unit,
					isInvalid: invalid.has("rule-threshold"),
					onInput: changed("threshold"),
					...threshold,
				}),
				isRange &&
					SentencePhrase(h).children(
						"and",
						InlineNumber(h, {
							id: "rule-threshold-upper",
							ariaLabel: "To",
							unit,
							isInvalid: invalid.has("rule-threshold-upper"),
							onInput: changed("thresholdUpper"),
							...upper,
						}),
					),
				isTiered &&
					SentencePhrase(h).children(
						`and ${recovery}`,
						InlineNumber(h, {
							id: "rule-recovery",
							ariaLabel: recoveryLabel(form.comparator),
							placeholder: recoveryPlaceholder(form.threshold),
							unit,
							isInvalid: invalid.has("rule-recovery"),
							onInput: changed("recoveryValue"),
							...recoveryValue,
						}),
					),
			),
			[
				...WasLine(h, [
					{
						label: "Condition",
						previous:
							comparatorWas === null
								? null
								: comparatorWords(saved?.comparator ?? form.comparator),
					},
					{ label: isRange ? "From" : "Threshold", previous: threshold.previous, unit },
					{ label: "To", previous: isRange ? upper.previous : null, unit },
					{
						label: recoveryLabel(form.comparator),
						previous: isTiered ? recoveryValue.previous : null,
						unit,
					},
				]),
				...(isTiered
					? [
							Help(
								h,
								"Recovery is optional. Left empty, it clears once it's back past the threshold.",
							),
						]
					: []),
				...(!isTiered && form.escalation !== null
					? [Help(h, "This condition has one tier, so the critical tier is dropped on save.")]
					: []),
			],
		),
		escalation !== null &&
			SentenceClause(
				h,
				SentenceRow(h).children(
					TierLabel(h, "critical"),
					bareComparator(form),
					InlineNumber(h, {
						id: "rule-critical-threshold",
						ariaLabel: "Critical threshold",
						unit,
						isInvalid: invalid.has("rule-critical-threshold"),
						onInput: (value) => Msg.ChangedEscalationField({ field: "threshold", value }),
						...criticalThreshold,
					}),
					SentencePhrase(h).children(
						`and ${recovery}`,
						InlineNumber(h, {
							id: "rule-critical-recovery",
							ariaLabel: `Critical ${recovery}`,
							placeholder: recoveryPlaceholder(escalation.threshold),
							unit,
							isInvalid: invalid.has("rule-critical-recovery"),
							onInput: (value) => Msg.ChangedEscalationField({ field: "recoveryValue", value }),
							...criticalRecovery,
						}),
					),
					Button(h, { variant: "ghost" }, ["Remove"]).on("click", Msg.ClickedRemoveCriticalTier()),
				),
				[
					...WasLine(h, [
						{ label: "Critical threshold", previous: criticalThreshold.previous, unit },
						{ label: `Critical ${recovery}`, previous: criticalRecovery.previous, unit },
					]),
					Help(h, "A critical that recovers drops back to warning."),
				],
			),
		isTiered &&
			escalation === null &&
			form.severity === "warning" &&
			HStack(h).children(
				Button(h, { variant: "ghost", className: "-ml-2" }, [
					Icon(h, "PlusIcon", { size: 12 }),
					"Add critical tier",
				]).on("click", Msg.ClickedAddCriticalTier()),
			),
	)
}

const windowDescription = (form: RuleForm): string => {
	const minutes = Number(Str.trim(form.windowMinutes))
	if (!Number.isFinite(minutes) || minutes <= 0) return "Each check looks at this much data."
	return `Each check looks at this much data, checked every ${everyMinutes(formIntervalMinutes(form))}.`
}

const intervalItemLabel = (option: IntervalOption, isRaw: boolean): string =>
	Arr.join(
		[
			option.label,
			...(isRaw ? [`${option.limitSeconds} s limit`] : []),
			...(option.isLongerThanWindow
				? ["longer than the window"]
				: option.isTooSlow
					? ["too slow for this query"]
					: []),
		],
		" · ",
	)

const IntervalSelect = (h: H, form: RuleForm, options: ReadonlyArray<IntervalOption>) => {
	const isRaw = form.signalType === "raw_query"
	const selected = intervalSelectValue(form.evaluationIntervalMinutes)
	const current = Arr.findFirst(options, (option) => option.value === selected)
	const isBlocked = Option.exists(current, (option) => option.isLongerThanWindow || option.isTooSlow)
	return FormSelect(
		h,
		INTERVAL_SELECT_ID,
		selected,
		Arr.map(options, (option) => ({ value: option.value, label: intervalItemLabel(option, isRaw) })),
		{
			className: cn("w-auto", isBlocked && "border-severity-warn/60"),
			ariaLabel: "Check every",
			// The trigger keeps the short name; the list says each option's limit and why it is blocked.
			renderValue: (value) => [
				Option.match(
					Arr.findFirst(options, (option) => option.value === value),
					{ onNone: () => value, onSome: (option) => option.label },
				),
			],
			toView: inSentence(h),
		},
	)
}

/** Saving resets a slowdown, so say so while the picked interval is shorter than it. */
const SlowdownNotice = (h: H, slowedMinutes: number | null, form: RuleForm) =>
	slowedMinutes !== null &&
	formIntervalMinutes(form) < slowedMinutes &&
	HStack(h, {
		gap: "2",
		align: "center",
		justify: "between",
		wrap: true,
		className: "rounded-md border border-severity-warn-a4 bg-severity-warn-a2 px-3 py-2 text-xs",
	}).children(
		h.span.children(
			`Checked every ${slowedMinutes} min because its query kept hitting its limit. Saving resets this unless you keep it.`,
		),
		Button(h, { variant: "outline", size: "xs" }, [`Keep ${slowedMinutes} min`]).on(
			"click",
			Msg.ClickedUseInterval({ minutes: String(slowedMinutes) }),
		),
	)

const intervalNote = (
	form: RuleForm,
	found: Option.Option<IntervalOption>,
	timing: AlertQueryTiming | null,
): string => {
	if (Option.isNone(found)) return ""
	const option = found.value
	if (option.isLongerThanWindow) return "Longer than the window, so data between checks would go unread."
	if (form.signalType === "raw_query" && timing?.failure === "query_too_much_memory")
		return "It ran out of memory with the most any interval allows, so checking less often will not help."
	const fitsNoInterval =
		timing?.failure === "query_too_slow" ||
		(timing?.elapsedMs != null && alertIntervalsFitting(timing.elapsedMs).length === 0)
	if (form.signalType === "raw_query" && fitsNoInterval)
		return "It needs longer than the longest limit any interval allows, so checking less often will not help."
	if (option.isTooSlow)
		return `Over or too close to the ${option.limitSeconds} s this interval allows. Checking less often allows a slower query.`
	if (form.signalType !== "raw_query") {
		const auto = autoIntervalMinutes(form)
		return option.value === AUTO_INTERVAL || option.minutes === auto
			? "Auto checks every fifth of the window, from every minute to every 5."
			: option.minutes > auto
				? "Fewer checks than Auto over the same window."
				: "More checks than Auto over the same window."
	}
	return `Each check may run ${option.limitSeconds} s. Checking less often allows a slower query.`
}

const BREACH_MODE_ITEMS = [
	{ value: "row", label: "in a row" },
	{ value: "window", label: "out of the last" },
]

const Checks = (h: H, v: EditorView, form: RuleForm) => {
	const invalid = v.invalid
	const values = valuesOf(v, form)
	const isRaw = form.signalType === "raw_query"
	const options = intervalOptions(form, isRaw ? v.timing : null)
	const current = Arr.findFirst(
		options,
		(option) => option.value === intervalSelectValue(form.evaluationIntervalMinutes),
	)
	const hasBreachWindow = v.model.isBreachWindowOpen || Str.trim(form.breachesOutOf).length > 0
	const windowMinutes = values((f) => f.windowMinutes)
	const breaches = values((f) => f.consecutiveBreachesRequired)
	const outOf = values((f) => f.breachesOutOf)
	const samples = values((f) => f.minimumSampleCount)
	return SentenceSection(h, { title: "How it is checked" })(
		SentenceClause(
			h,
			SentenceRow(h).children(
				"Look at the last",
				InlineNumber(h, {
					id: "rule-window-minutes",
					ariaLabel: "Window",
					isInvalid: invalid.has("rule-window-minutes"),
					onInput: changed("windowMinutes"),
					...windowMinutes,
				}),
				SentencePhrase(h).children("min, every", IntervalSelect(h, form, options)),
			),
			[
				SlowdownNotice(h, slowedMinutesOf(v), form),
				...WasLine(h, [{ label: "Window", previous: windowMinutes.previous, unit: "min" }]),
				Help(h, windowDescription(form)),
				Help(h, intervalNote(form, current, v.timing)),
			],
		),
		SentenceClause(
			h,
			SentenceRow(h).children(
				"Fire after",
				InlineNumber(h, {
					id: "rule-consecutive-breaches",
					ariaLabel: "Breaches to fire",
					isInvalid: invalid.has("rule-consecutive-breaches"),
					onInput: changed("consecutiveBreachesRequired"),
					...breaches,
				}),
				"breaches",
				FormSelect(h, BREACH_MODE_SELECT_ID, hasBreachWindow ? "window" : "row", BREACH_MODE_ITEMS, {
					className: "w-auto",
					ariaLabel: "How breaches are counted",
					toView: inSentence(h),
				}),
				...(hasBreachWindow
					? [
							InlineNumber(h, {
								id: "rule-breaches-out-of",
								ariaLabel: "Out of the last",
								inputMode: "numeric",
								isInvalid: invalid.has("rule-breaches-out-of"),
								onInput: changed("breachesOutOf"),
								...outOf,
							}),
							"checks.",
						]
					: []),
			),
			[
				...WasLine(h, [
					{ label: "Breaches to fire", previous: breaches.previous },
					{ label: "Out of the last", previous: outOf.previous },
				]),
				Help(h, "1 fires on the first breach."),
			],
		),
		SentenceClause(
			h,
			SentenceRow(h).children(
				"Skip windows with fewer than",
				InlineNumber(h, {
					id: "rule-minimum-samples",
					ariaLabel: "Minimum samples",
					isInvalid: invalid.has("rule-minimum-samples"),
					onInput: changed("minimumSampleCount"),
					...samples,
				}),
				"samples.",
			),
			[
				...WasLine(h, [{ label: "Minimum samples", previous: samples.previous }]),
				Help(h, "A skipped window can't fire."),
			],
		),
	)
}

/** The thresholds and the checks; `form` is the evaluated draft. */
export const ConditionFields = (h: H, v: EditorView, form: RuleForm) =>
	h.div.class("contents").children(Thresholds(h, v, form), Checks(h, v, form))
