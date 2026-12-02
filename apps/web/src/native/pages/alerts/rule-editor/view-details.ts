// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** "Name": the name with a one-click suggestion, tags, and notes behind a button. */
import { cn } from "@maple/ui/lib/utils"
import { BareInput } from "@maple/views/kit/BareInput"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { Field, FieldDescription, FieldError, FieldInput, FieldLabel } from "@maple/views/kit/Field"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { HStack } from "@maple/views/kit/Stack"
import { Textarea } from "@maple/views/kit/Textarea"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, String as Str } from "effect"
import { suggestedName } from "../../../../page/alerts/editor/derive"
import { RuleEditorMessage as Msg } from "./messages"
import { tagSuggestionsOf } from "./state"
import { fieldStateOf, idsOf } from "./view-fields"
import type { EditorView, H } from "./view-state"

const TAG_LIST_ID = "rule-tags-suggestions"

/** Chips, a free-text input committing on Enter or comma, and the org's tags as a datalist. */
const TagInput = (h: H, v: EditorView) => {
	const form = v.form
	const draft = v.model.tagDraft
	const available = Arr.filter(tagSuggestionsOf(v.rules), (tag) => !form.tags.includes(tag))
	return h.div
		.class(
			cn(
				"flex min-h-8.5 w-full flex-wrap items-center gap-1.5 rounded-lg border border-input bg-background px-2 py-1.5 text-sm",
				"ring-ring/24 transition-shadow focus-within:border-ring focus-within:ring-[3px] dark:bg-input/32",
			),
		)
		.children(
			...Arr.map(form.tags, (tag) =>
				Badge(h, { variant: "secondary", size: "sm", className: "gap-1 pr-1" }).children(
					tag,
					IconButton(
						h,
						{
							size: "icon-2xs",
							label: `Remove ${tag}`,
							hasTooltip: false,
							variant: "ghost-muted",
							className: "-mr-0.5",
						},
						[Icon(h, "XmarkIcon")],
					).on("click", Msg.ClickedRemoveTag({ tag })),
				),
			),
			BareInput(h, { id: "rule-tags", className: "min-w-[80px] flex-1 leading-6" })
				.attrs({
					list: available.length > 0 ? TAG_LIST_ID : undefined,
					placeholder: form.tags.length === 0 ? "prod, payments, team-checkout…" : undefined,
				})
				.value(draft)
				.on("input", ({ value }) => Msg.ChangedTagDraft({ value }))
				// Backspace on an empty draft removes the last chip; otherwise it edits the draft.
				.on(
					"keydown",
					({ key }) =>
						key === "Enter" || key === "," || (key === "Backspace" && draft.length === 0)
							? Msg.PressedTagKey({ key })
							: undefined,
					{ preventDefault: true },
				)
				.on("blur", () => Msg.BlurredTagInput()),
			available.length > 0 &&
				h.datalist
					.attr("id", TAG_LIST_ID)
					.children(...Arr.map(available, (tag) => h.option.attr("value", tag))),
		)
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
	const tagIds = idsOf("rule-tags", true)
	const tagState = fieldStateOf("", undefined)
	return h.div
		.class("space-y-3")
		.children(
			NameField(h, v, isNameInvalid),
			Field(h, { className: "items-stretch gap-1.5", state: tagState }).children(
				FieldLabel(h, { ids: tagIds, state: tagState }).children("Tags"),
				TagInput(h, v),
				FieldDescription(h, { ids: tagIds, state: tagState }).children(
					"Group and filter rules in the alerts list. Press Enter to add.",
				),
			),
			Notes(h, v),
		)
}
