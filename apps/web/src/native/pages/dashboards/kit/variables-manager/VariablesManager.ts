// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The dashboard's variables dialog: list, reorder, add, edit and delete the board's variables as
 * drafts, saved as one write. The owner holds `open` and remounts it (a new key) per opening.
 */
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { Button } from "@maple/views/kit/Button"
import { FormDialog } from "@maple/views/kit/FormDialog"
import { Icon, type IconName } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { Item, ItemActions, ItemContent, ItemDescription, ItemTitle } from "@maple/views/kit/Item"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import {
	draftError,
	sourceSummary,
	TYPE_LABELS,
} from "../../../../../page/dashboards/kit/variables-manager/derive"
import {
	type H,
	type Variable,
	VariablesManagerDef,
	VariablesManagerEvents,
	VariablesManagerMessage as Msg,
	type VariablesManagerModel,
} from "./def"
import {
	added,
	changedField,
	formFor,
	hasErrors,
	moved,
	opened,
	pickedSelect,
	removed,
	toggledIncludeAll,
	touchedField,
} from "./steps"
import { VariableForm } from "./view-form"

type Model = VariablesManagerModel

const Intro = (h: H) =>
	h.div
		.class(
			"rounded-md border border-dashed border-border px-3 py-3 text-2xs leading-relaxed text-muted-foreground",
		)
		.children(
			h.p.children(
				"A variable adds a selector to the toolbar; widgets that reference it re-query when the selection changes.",
			),
			VStack(h, { gap: "0.5", as: "ul", className: "mt-1.5" }).children(
				h.li.children(
					Typography(h, { tone: "foreground" }).children("Query"),
					": values from your telemetry (services, environments, attribute values).",
				),
				h.li.children(
					Typography(h, { tone: "foreground" }).children("Custom"),
					": a fixed list you define.",
				),
				h.li.children(
					Typography(h, { tone: "foreground" }).children("Textbox"),
					": free text, e.g. a search needle.",
				),
			),
		)

const Action = (h: H, label: string, iconName: IconName, onClick: Msg, isDisabled = false) => {
	const button = IconButton(h, { label, size: "icon-xs", isDisabled }, [Icon(h, iconName)])
	return isDisabled ? button : button.on("click", onClick)
}

const Row = (h: H, id: string, model: Model, draft: Variable, index: number) => {
	const error = draftError(draft, index, model.drafts)
	const isEditing = model.editingIndex === index
	return h.div
		.class("rounded-md border border-border")
		.children(
			Item(h, { size: "xs", variant: "flush", className: "px-3" }).children(
				ItemContent(h).children(
					ItemTitle(h, "block truncate font-mono text-foreground").children(
						"$",
						draft.name === "" ? "…" : draft.name,
						h.span
							.class("ml-2 font-sans font-normal text-muted-foreground")
							.children(TYPE_LABELS[draft.type]),
					),
					ItemDescription(h, "block truncate text-2xs").children(
						error !== null && !isEditing
							? h.span.class(TONE_TEXT.crit).children(error)
							: sourceSummary(draft),
					),
				),
				ItemActions(h).children(
					Action(h, "Move up", "ArrowUpIcon", Msg.ClickedMove({ index, delta: -1 }), index === 0),
					Action(
						h,
						"Move down",
						"ArrowDownIcon",
						Msg.ClickedMove({ index, delta: 1 }),
						index === model.drafts.length - 1,
					),
					Action(h, "Edit variable", "PencilIcon", Msg.ClickedEdit({ index })),
					Action(h, "Delete variable", "TrashIcon", Msg.ClickedDelete({ index })),
				),
			),
			isEditing &&
				h.div
					.class("border-t border-border px-3 py-3")
					.children(VariableForm(h, id, model, draft, error)),
		)
}

type Impl = Parameters<typeof VariablesManagerDef.make>[0]

const impl = {
	update: {
		ChangedField: ($, { field, value }) => changedField($.model, field, value),
		FocusedField: ($, { field }) => touchedField($.model, field, true),
		BlurredField: ($, { field }) => touchedField($.model, field, false),
		PickedSelect: ($, { key, value }) => pickedSelect($.model, key, value),
		ToggledIncludeAll: ($) => toggledIncludeAll($.model),
		ClickedMove: ($, { index, delta }) => moved($.model, index, delta),
		ClickedEdit: ($, { index }) =>
			formFor($.model, $.model.drafts, $.model.editingIndex === index ? null : index),
		ClickedDelete: ($, { index }) => removed($.model, index),
		ClickedAdd: ($) => added($.model),
		SubmittedForm: ($) =>
			hasErrors($.model)
				? $.model
				: $.emit(VariablesManagerEvents.SavedVariables({ variables: $.model.drafts })),
		RequestedClose: ($) => $.emit(VariablesManagerEvents.RequestedClose()),
	},
	view: (h, model) => {
		const id = h.props.id
		return FormDialog(h, {
			id,
			open: h.props.open,
			onClose: Msg.RequestedClose(),
			className: "sm:max-w-xl",
			panelClassName: "flex flex-col gap-3 space-y-0",
			title: "Dashboard variables",
			description: [
				"Reference variables as ",
				InlineCode(h).children("$name"),
				" in widget filters and raw SQL. Selectors appear in the dashboard toolbar.",
			],
			submitLabel: "Save variables",
			isSubmitDisabled: hasErrors(model),
			onSubmit: Msg.SubmittedForm(),
			fields: [
				model.startedEmpty && Intro(h),
				...Arr.map(model.drafts, (draft, index) => Row(h, id, model, draft, index)),
				Button(h, { variant: "outline", size: "sm", className: "self-start" }, [
					Icon(h, "PlusIcon").attr("data-icon", "inline-start"),
					"Add variable",
				]).on("click", Msg.ClickedAdd()),
			],
		})
	},
} satisfies Omit<Impl, "init">

export const VariablesManager = VariablesManagerDef.make({ ...impl, init: ($) => opened($.props.variables) })

/** Opened with one draft's form expanded, for parity tests and the lab. */
export const seededVariablesManager = (editing: number) =>
	VariablesManagerDef.make({
		...impl,
		init: ($) => {
			const model = opened($.props.variables)
			return formFor(model, model.drafts, editing)
		},
	})
