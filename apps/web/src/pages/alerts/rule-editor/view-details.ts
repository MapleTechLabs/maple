/** "Name": the name with a one-click suggestion, tags, and notes behind a button. */
import { Button } from "@maple/views/kit/Button"
import { Combobox, inputId } from "@maple/views/kit/Combobox"
import { ComboboxChipsView } from "@maple/views/kit/ComboboxView"
import { Field, FieldDescription, FieldError, FieldInput, FieldLabel } from "@maple/views/kit/Field"
import { Icon } from "@maple/views/kit/Icon"
import { HStack } from "@maple/views/kit/Stack"
import { Textarea } from "@maple/views/kit/Textarea"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, String as Str } from "effect"
import { suggestedName } from "./derive"
import { RuleEditorMessage as Msg } from "./messages"
import { tagSuggestionsOf } from "./state"
import { fieldStateOf, idsOf } from "./view-fields"
import type { EditorView, H } from "./view-state"

const TAGS_ID = "rule-tags"
const TAG_FIELD_IDS = {
	control: inputId(TAGS_ID),
	label: `${TAGS_ID}-label`,
	error: `${TAGS_ID}-error`,
	description: `${TAGS_ID}-description`,
}

/** The rule's tags as chips: any text is a tag, and the org's other tags are suggested. */
const TagInput = (h: H, v: EditorView) => {
	const { tags } = v.form
	const items = Arr.filter(tagSuggestionsOf(v.rules), (tag) => !tags.includes(tag))
	return Combobox(h, {
		key: TAGS_ID,
		props: { id: TAGS_ID, mode: "multiple", items, selected: tags, acceptsTyped: true },
		onEmit: (event) =>
			event._tag === "ChangedSelection" ? Msg.ChangedTags({ selected: event.selected }) : undefined,
		view: (combobox) =>
			h.div.children(
				ComboboxChipsView(h, combobox, {
					items,
					ariaLabelledBy: TAG_FIELD_IDS.label,
					ariaDescribedBy: TAG_FIELD_IDS.description,
					placeholder: tags.length === 0 ? "prod, payments, team-checkout…" : "",
				}),
			),
	})
}

const NameField = (h: H, v: EditorView, isNameInvalid: boolean) => {
	const form = v.form
	const suggestion = suggestedName(form)
	const isSuggesting = Str.trim(form.name).length === 0 && suggestion !== null && suggestion.length > 0
	const state = { ...fieldStateOf(form.name, v.model.mountedForm?.name), isInvalid: isNameInvalid }
	const ids = idsOf("rule-name", false)
	return Field(h, { className: "items-stretch gap-1.5", state }).children(
		HStack(h, { gap: "2", justify: "between", className: "min-w-0" }).children(
			FieldLabel(h, { ids, state, className: "shrink-0" }).children("Rule name"),
			isSuggesting &&
				// A long suggestion truncates instead of widening the card past a phone's width.
				Button(h, { variant: "ghost", size: "2xs", className: "min-w-0 shrink px-1.5" }, [
					Typography(h, { truncate: true }).children("Suggest: ", suggestion ?? ""),
				])
					.attr("title", suggestion ?? "")
					.on("click", Msg.ClickedSuggestName()),
		),
		FieldInput(h, { ids, state })
			.attr(
				"placeholder",
				form.signalType === "anomaly" ? "Checkout anomalies" : "Error rate on payments",
			)
			.value(form.name)
			.on("input", ({ value }) => Msg.ChangedField({ field: "name", value }))
			.on("blur", () => Msg.BlurredField({ id: ids.control })),
		// The invalid input names this id in `aria-describedby`: the two render together.
		isNameInvalid && FieldError(h, { ids, state }).children("Give the rule a name."),
	)
}

const Notes = (h: H, v: EditorView) => {
	const form = v.form
	const mounted = v.model.mountedForm
	if (!v.model.isNotesOpen)
		return Button(h, { variant: "dashed", size: "xs", className: "w-full justify-start" }, [
			Icon(h, "PlusIcon", { size: 12 }),
			"Add notes",
		]).on("click", Msg.ClickedAddNotes())
	const state = fieldStateOf(form.notes, mounted?.notes)
	const ids = idsOf("rule-notes", false)
	return Field(h, { className: "items-stretch gap-1.5", state }).children(
		FieldLabel(h, { ids, state }).children("Notes"),
		Textarea(h, { id: "rule-notes" })
			.attrs({
				"aria-labelledby": ids.label,
				placeholder: "Runbook links, ownership, or why this rule exists…",
				rows: "2",
				// Opened from the button, an empty notes field takes focus.
				autofocus: mounted !== null && Str.trim(mounted.notes).length === 0 ? "" : undefined,
			})
			.value(form.notes)
			.on("input", ({ value }) => Msg.ChangedField({ field: "notes", value })),
	)
}

export const DetailsSection = (h: H, v: EditorView) => {
	const isNameInvalid =
		Str.trim(v.form.name).length === 0 &&
		(v.model.hasAttemptedSave || v.model.touchedFields.includes("rule-name"))
	const tagState = fieldStateOf("", undefined)
	return h.div
		.class("space-y-3")
		.children(
			NameField(h, v, isNameInvalid),
			Field(h, { className: "items-stretch gap-1.5", state: tagState }).children(
				FieldLabel(h, { ids: TAG_FIELD_IDS, state: tagState }).children("Tags"),
				TagInput(h, v),
				FieldDescription(h, { ids: TAG_FIELD_IDS, state: tagState }).children(
					"Group and filter rules in the alerts list. Press Enter to add.",
				),
			),
			Notes(h, v),
		)
}
