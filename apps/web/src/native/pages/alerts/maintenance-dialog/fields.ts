// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The maintenance window dialog's fields: what it covers, its schedule, and its options. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type { AlertRuleId } from "@maple/domain/http"
import { Checkbox, labelId } from "@maple/views/kit/Checkbox"
import { Combobox } from "@maple/views/kit/Combobox"
import { ComboboxView } from "@maple/views/kit/ComboboxView"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { FieldErrorText } from "@maple/views/kit/Field"
import { Icon } from "@maple/views/kit/Icon"
import { Label } from "@maple/views/kit/Label"
import { Panel } from "@maple/views/kit/Panel"
import { MultiSegmentedSelect, SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option } from "effect"
import { formatDurationMinutes, WEEKDAYS } from "../../../../page/alerts/shared/maintenance-windows"
import { DialogTextField, type DialogTextFieldOptions, MatcherFields } from "../../../kit/DialogFields"
import { PickList } from "../../../kit/PickList"
import {
	daysError,
	durationError,
	durationOf,
	endsAtError,
	type Form,
	isScheduleChanged,
	matchersError,
	ruleMenuIdOf,
	type ScheduleKind,
	startsAtError,
	startTimeError,
	zoneError,
	zoneItems,
	zonePickerIdOf,
} from "./form"
import { MaintenanceDialogMessage as Msg } from "./messages"

type H = Html.H<Msg>

/** What the fields read beside the form. */
export type FieldsState = Readonly<{
	id: string
	form: Form
	isSaving: boolean
	isShowingErrors: boolean
	zones: ReadonlyArray<string>
	rules: ReadonlyArray<{ readonly id: string; readonly name: string }> | null
}>

export const ID_PREFIX = "maintenance"

const KINDS: ReadonlyArray<{ value: ScheduleKind; label: string }> = [
	{ value: "weekly", label: "Weekly" },
	{ value: "once", label: "Once" },
]

export const shown = (s: FieldsState, error: Option.Option<string>): Option.Option<string> =>
	s.isShowingErrors ? error : Option.none()

export const textField = (h: H, s: FieldsState, options: Omit<DialogTextFieldOptions<Msg>, "idPrefix">) =>
	DialogTextField(h, { ...options, idPrefix: ID_PREFIX, isDisabled: s.isSaving })

/** An error that belongs to a group of controls rather than one input. */
const groupError = (h: H, id: string, error: Option.Option<string>): ReadonlyArray<View.Content<Msg>> =>
	Option.toArray(
		Option.map(error, (message) => FieldErrorText(h).id(id).attr("role", "alert").children(message)),
	)

const ruleName = (s: FieldsState, id: AlertRuleId): string =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(s.rules ?? [], (rule) => rule.id === id),
			(rule) => rule.name,
		),
		() => (s.rules === null ? "Rule" : "Deleted rule"),
	)

const rulesField = (h: H, s: FieldsState) =>
	VStack(h, { gap: "1.5" }).children(
		Typography(h, { size: "xs", weight: "medium" }).children("Rules"),
		PickList(h, {
			menuId: ruleMenuIdOf(s.id),
			entries: Arr.map(s.form.ruleIds, (id) => ({
				key: id,
				label: ruleName(s, id),
				media: Icon(h, "BellIcon", { className: "text-muted-foreground" }),
				removeLabel: `Remove ${ruleName(s, id)}`,
				onRemove: Msg.ClickedRemoveRule({ ruleId: id }),
			})),
			emptyText: "Any rule the fields below match",
			addEntries: Arr.map(
				Arr.filter(s.rules ?? [], (rule) => !Arr.some(s.form.ruleIds, (id) => id === rule.id)),
				(rule) => ({ _tag: "Item" as const, value: rule.id, label: rule.name }),
			),
			addLabel: "Add rule",
			onPick: (value) => Msg.PickedRule({ value }),
			isDisabled: s.isSaving,
		}),
	)

export const CoversSection = (h: H, s: FieldsState) =>
	VStack(h, { gap: "2" }).children(
		Eyebrow(h, { variant: "label", as: "div" }, ["Covers"]),
		Panel(h, { padded: true, className: "gap-3" }).children(
			rulesField(h, s),
			...MatcherFields(h, {
				idPrefix: ID_PREFIX,
				typed: s.form.typed,
				onInput: (field, value) => Msg.ChangedMatcher({ field, value }),
				isDisabled: s.isSaving,
			}),
			...groupError(h, `${ID_PREFIX}-matchers-error`, shown(s, matchersError(s.form))),
		),
	)

const weeklyFields = (h: H, s: FieldsState): ReadonlyArray<View.Content<Msg>> => [
	VStack(h, { gap: "1.5" }).children(
		Typography(h, { size: "xs", weight: "medium" }).children("Days"),
		MultiSegmentedSelect(h, {
			ariaLabel: "Days",
			options: Arr.map(WEEKDAYS, (day) => ({
				value: day.value,
				label: day.label,
				ariaLabel: day.label,
			})),
			value: s.form.days,
			onToggle: (day) => Msg.ToggledDay({ day }),
			size: "sm",
			isDisabled: s.isSaving,
			className: "max-w-full flex-wrap",
		}),
		...groupError(h, `${ID_PREFIX}-days-error`, shown(s, daysError(s.form.days))),
	),
	HStack(h, { gap: "3", align: "start", className: "*:flex-1" }).children(
		textField(h, s, {
			name: "start-time",
			label: "Starts at",
			value: s.form.startTime,
			placeholder: "02:00",
			type: "time",
			onInput: (value) => Msg.ChangedStartTime({ value }),
			error: shown(s, startTimeError(s.form.startTime)),
		}),
		textField(h, s, {
			name: "duration",
			label: "Duration (minutes)",
			value: s.form.durationMinutes,
			placeholder: "120",
			onInput: (value) => Msg.ChangedDuration({ value }),
			description: Option.match(
				Option.filter(durationOf(s.form.durationMinutes), (n) => n > 0),
				{
					onNone: () => "5 minutes to 7 days",
					onSome: (minutes) => `${formatDurationMinutes(minutes)} each time`,
				},
			),
			error: shown(s, durationError(s.form.durationMinutes)),
		}),
	),
]

const onceFields = (h: H, s: FieldsState): ReadonlyArray<View.Content<Msg>> => {
	const endsError = endsAtError(s.form, isScheduleChanged(s.form))
	return [
		HStack(h, { gap: "3", align: "start", wrap: true, className: "*:min-w-48 *:flex-1" }).children(
			textField(h, s, {
				name: "starts-at",
				label: "Starts",
				value: s.form.startsAt,
				placeholder: "",
				type: "datetime-local",
				onInput: (value) => Msg.ChangedStartsAt({ value }),
				error: shown(s, startsAtError(s.form)),
			}),
			textField(h, s, {
				name: "ends-at",
				label: "Ends",
				value: s.form.endsAt,
				placeholder: "",
				type: "datetime-local",
				onInput: (value) => Msg.ChangedEndsAt({ value }),
				// A wrong order shows as soon as both are typed; a missing one waits for a save.
				error: s.isShowingErrors
					? endsError
					: Option.filter(endsError, () => s.form.startsAt !== "" && s.form.endsAt !== ""),
			}),
		),
	]
}

const zoneField = (h: H, s: FieldsState) => {
	const pickerId = zonePickerIdOf(s.id)
	const items = zoneItems(s.zones, s.form.timeZone)
	return VStack(h, { gap: "1.5" }).children(
		Label(h, { className: "text-xs" }).attr("for", `${pickerId}-input`).children("Time zone"),
		Combobox(h, {
			key: pickerId,
			props: {
				id: pickerId,
				mode: "single",
				items,
				selected: [s.form.timeZone],
				highlightsSelected: true,
			},
			onEmit: (event) =>
				event._tag === "ChangedValue" ? Msg.PickedZone({ value: event.value }) : undefined,
			view: (combobox) => {
				const parts = ComboboxView(h, combobox, {
					items,
					ariaLabel: "Time zone",
					placeholder: "Search time zones…",
					emptyText: "No time zones match",
					startAddon: Icon(h, "GlobeIcon"),
					className: "w-full",
				})
				return h.div.class("contents").children(parts.field, parts.rest)
			},
		}),
		...groupError(h, `${ID_PREFIX}-zone-error`, shown(s, zoneError(s.form.timeZone))),
	)
}

export const ScheduleSection = (h: H, s: FieldsState) =>
	VStack(h, { gap: "2" }).children(
		Eyebrow(h, { variant: "label", as: "div" }, ["Schedule"]),
		Panel(h, { padded: true, className: "gap-3" }).children(
			SegmentedSelect(h, {
				ariaLabel: "Repeats",
				options: KINDS,
				value: s.form.kind,
				onChange: (kind) => Msg.ChangedKind({ kind }),
				size: "sm",
			}),
			...(s.form.kind === "weekly" ? weeklyFields(h, s) : onceFields(h, s)),
			zoneField(h, s),
		),
	)

const checkboxOption = (
	h: H,
	s: FieldsState,
	options: Readonly<{ name: string; label: string; hint: string; isChecked: boolean; onToggle: Msg }>,
) => {
	const inputId = `${ID_PREFIX}-${options.name}`
	return VStack(h, { gap: "1" }).children(
		Label(h, { className: "text-sm font-normal" })
			.id(labelId(inputId))
			.children(
				Checkbox(h, {
					id: `${inputId}-root`,
					inputId,
					isChecked: options.isChecked,
					onToggle: options.onToggle,
					isDisabled: s.isSaving,
				}),
				options.label,
			),
		Typography(h, { size: "xs", tone: "muted", as: "p", className: "pl-6" }).children(options.hint),
	)
}

export const OptionsSection = (h: H, s: FieldsState) =>
	VStack(h, { gap: "3" }).children(
		checkboxOption(h, s, {
			name: "exclude-baselines",
			label: "Exclude from anomaly baselines",
			hint: "Only applies when the window names a service or an environment.",
			isChecked: s.form.excludeFromBaselines,
			onToggle: Msg.ToggledExcludeFromBaselines(),
		}),
		checkboxOption(h, s, {
			name: "enabled",
			label: "Enabled",
			hint: "A disabled window silences nothing until you turn it back on.",
			isChecked: s.form.enabled,
			onToggle: Msg.ToggledEnabled(),
		}),
	)
