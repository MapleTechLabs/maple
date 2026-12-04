// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The detection editor's sections (Effect UI): start from, name, matches, fires on, severity, notify, enabled. */
import { AuditTrailCategory, AuditTrailProvider } from "@maple/domain/audit-trail"
import type { AlertDestinationRow } from "@maple/web-data/collections/alerts"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { Input } from "@maple/views/kit/Input"
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupText } from "@maple/views/kit/InputGroup"
import { Label } from "@maple/views/kit/Label"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { SelectControl, selectControlId, selectOption } from "@maple/views/kit/SelectControl"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { SwitchControl } from "@maple/views/kit/Switch"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr, Option } from "effect"
import { ALERT_SEVERITY_LABEL } from "../../../model/alerts/shared/badges"
import { CATEGORY_LABEL, labelIn, OUTCOME_FILTERS, OUTCOME_LABEL, PROVIDER_LABEL } from "../kit/audit-labels"
import { conditionText, EVERY_EVENT, matchText } from "../kit/detection-format"
import { DETECTION_TEMPLATES } from "../kit/detection-templates"
import { FormSection } from "../../../kit/FormSection"
import { ProviderMark } from "../AuditBrands"
import { DestinationPicker } from "../../../kit/PickList"
import { filtersOf, thresholdOf, windowOf } from "./derive"
import type { Form, SelectField, TextField } from "./form"
import { DetectionFormMessage as Msg } from "./messages"

export type H = Html.H<Msg>

export const FORM_WIDTH = "max-w-3xl"
const DESTINATION_MENU_ID = "security-detection-destinations"

const fieldId = (field: TextField | SelectField | "template") => `detection-${field}`

/** A select's label points at its trigger. */
const labelFor = (field: TextField | SelectField | "template", isSelect: boolean) =>
	isSelect ? selectControlId(fieldId(field)) : fieldId(field)

const SmallLabel = (h: H, field: TextField | SelectField | "template", text: string, isSelect = false) =>
	Label(h, { className: typographyClass({ size: "xs", tone: "muted" }) })
		.attr("for", labelFor(field, isSelect))
		.children(text)

const HiddenLabel = (h: H, field: TextField | SelectField | "template", text: string, isSelect = false) =>
	Label(h, { className: "sr-only" }).attr("for", labelFor(field, isSelect)).children(text)

const Hint = (h: H) => Typography(h, { size: "xs", tone: "muted", as: "p" })

/** The ready-made detections, in the editor too: a pick fills the form and saves nothing. */
export const TemplateSection = (h: H, templateId: string) =>
	FormSection(h, { title: "Start from", hint: "A ready-made one", isCompact: true }, [
		HiddenLabel(h, "template", "Start from", true),
		SelectControl(h, {
			id: fieldId("template"),
			value: templateId,
			className: "w-full max-w-sm",
			entries: [
				selectOption("", "A blank detection"),
				...Arr.map(DETECTION_TEMPLATES, (template) => selectOption(template.id, template.title)),
			],
			onChange: (value) => Msg.PickedTemplate({ id: value }),
		}),
	])

export const NameSection = (h: H, form: Form) =>
	FormSection(h, { title: "Name", hint: "Members see it" }, [
		HiddenLabel(h, "name", "Name"),
		Input(h, { id: fieldId("name") })
			.value(form.name)
			.attr("placeholder", "Role changes on Vercel")
			.on("input", ({ value }) => Msg.ChangedText({ field: "name", value })),
	])

/** One filter as a select whose first option counts everything. A stored value off the list stays listed. */
const FilterSelect = (
	h: H,
	field: SelectField,
	name: string,
	value: string,
	labels: Readonly<Record<string, string>>,
	values: ReadonlyArray<string>,
	optionIcon?: (value: string) => View.Content<Msg> | undefined,
) => {
	const listed = value === "" || values.includes(value) ? values : [...values, value]
	return VStack(h, { gap: "1.5", className: "min-w-36 flex-1" }).children(
		SmallLabel(h, field, name, true),
		SelectControl(h, {
			id: fieldId(field),
			value,
			className: "w-full",
			entries: [
				selectOption("", "Any"),
				...Arr.map(listed, (option) => selectOption(option, labelIn(labels, option))),
			],
			optionIcon,
			onChange: (next) => Msg.ChangedSelect({ field, value: next }),
		}),
	)
}

const Code = (h: H, text: string, tone?: "foreground") =>
	(tone === undefined
		? InlineCode(h, { variant: "plain" })
		: InlineCode(h, { variant: "plain", tone })
	).children(text)

export const MatchesSection = (h: H, form: Form) => {
	const filters = filtersOf(form)
	const labels = matchText(filters)
	return FormSection(h, { title: "Matches", hint: "Events it counts" }, [
		HStack(h, { gap: "3", wrap: true, align: "start" }).children(
			FilterSelect(
				h,
				"provider",
				"Platform",
				form.provider,
				PROVIDER_LABEL,
				AuditTrailProvider.literals,
				(value) => (value === "" ? undefined : ProviderMark(h, value)),
			),
			FilterSelect(
				h,
				"category",
				"Category",
				form.category,
				CATEGORY_LABEL,
				AuditTrailCategory.literals,
			),
			FilterSelect(h, "outcome", "Outcome", form.outcome, OUTCOME_LABEL, OUTCOME_FILTERS),
		),
		VStack(h, { gap: "1.5" }).children(
			SmallLabel(h, "action", "Action (optional)"),
			Input(h, { id: fieldId("action"), className: "font-mono" })
				.value(form.action)
				.attrs({
					placeholder: "team.member.role.updated",
					autocapitalize: "off",
					spellcheck: "false",
				})
				.on("input", ({ value }) => Msg.ChangedText({ field: "action", value })),
			Hint(h).children(
				"The platform's own action name, for example ",
				Code(h, "team.member.role.updated"),
				". It also counts the action's sub-actions: ",
				Code(h, "push.forced"),
				" counts ",
				Code(h, "push.forced.default_branch"),
				". Empty counts every action.",
			),
		),
		Hint(h).children(
			"Counts: ",
			Typography(h, { tone: "foreground" }).children(
				labels === "" && filters.action === undefined ? EVERY_EVENT : labels,
			),
			...(filters.action === undefined
				? []
				: [labels === "" ? "" : " · ", Code(h, filters.action, "foreground")]),
		),
	])
}

/** A whole number with its unit after it, so the pair reads as a clause. */
const NumberField = (h: H, field: "threshold" | "windowMinutes", name: string, value: string, unit: string) =>
	VStack(h, { gap: "1.5", className: "w-44" }).children(
		HiddenLabel(h, field, name),
		InputGroup(h).children(
			InputGroupInput(h, { id: fieldId(field) })
				.value(value)
				.attr("inputmode", "numeric")
				.on("input", ({ value: next }) => Msg.ChangedText({ field, value: next })),
			InputGroupAddon(h, { align: "inline-end" }).children(InputGroupText(h).children(unit)),
		),
	)

const conditionHint = (form: Form): string =>
	Option.match(Option.all([thresholdOf(form), windowOf(form)]), {
		onNone: () => "A count from 1 to 100,000, over a window from 5 minutes to 24 hours.",
		onSome: ([threshold, windowMinutes]) =>
			`Fires on ${conditionText(threshold, windowMinutes)}. Checked every minute.`,
	})

export const ConditionSection = (h: H, form: Form) =>
	FormSection(h, { title: "Fires on", hint: "Count and window" }, [
		HStack(h, { gap: "2", align: "center", wrap: true }).children(
			NumberField(h, "threshold", "Count", form.threshold, "or more"),
			Typography(h, { size: "sm", tone: "muted" }).children("in"),
			NumberField(h, "windowMinutes", "Window in minutes", form.windowMinutes, "minutes"),
		),
		Hint(h).children(conditionHint(form)),
	])

export const SeveritySection = (h: H, form: Form) =>
	FormSection(h, { title: "Severity", hint: "Of its incidents", isCompact: true }, [
		SegmentedSelect(h, {
			ariaLabel: "Severity",
			size: "sm",
			className: "w-fit",
			value: form.severity,
			onChange: (severity) => Msg.PickedSeverity({ severity }),
			options: [
				{ value: "warning", label: ALERT_SEVERITY_LABEL.warning },
				{ value: "critical", label: ALERT_SEVERITY_LABEL.critical },
			],
		}),
	])

export const NotifySection = (
	h: H,
	form: Form,
	destinations: ReadonlyArray<AlertDestinationRow> | null,
	isSaving: boolean,
) =>
	FormSection(h, { title: "Notify", hint: "When it fires" }, [
		DestinationPicker(h, {
			menuId: DESTINATION_MENU_ID,
			rows: destinations,
			selectedIds: form.destinationIds,
			onPick: (id) => Msg.PickedDestination({ id }),
			onRemove: (id) => Msg.RemovedDestination({ id }),
			emptyText: "Nobody yet. The incident still opens, and no one is told.",
			isDisabled: isSaving,
		}),
		Hint(h).children("A notification carries the count, never an event or who caused it."),
	])

export const EnabledSection = (h: H, form: Form) =>
	FormSection(h, { title: "Enabled", isCompact: true }, [
		HStack(h, { gap: "2" }).children(
			SwitchControl(h, {
				id: "detection-enabled",
				inputId: "detection-enabled-input",
				isChecked: form.enabled,
				labelledBy: "detection-enabled-label",
				onToggle: Msg.ToggledEnabled(),
			}),
			Typography(h, { size: "sm" })
				.attr("id", "detection-enabled-label")
				.children("Count events and open incidents"),
		),
	])
