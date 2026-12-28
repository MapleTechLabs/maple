/**
 * One dashboard's tags, added by typing or from the org's other tags, removed by chip; Save reports
 * them. The parent owns `open` and keys the editor by dashboard, so each opening starts on its tags.
 */
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import {
	Field,
	FieldDescription,
	FieldGroupLabel,
	type FieldIds,
	FieldLabel,
	type FieldState,
} from "@maple/views/kit/Field"
import { FormDialog } from "@maple/views/kit/FormDialog"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { Input } from "@maple/views/kit/Input"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, Schema, String as Str } from "effect"

const MAX_TAG_LENGTH = 32

/** What was typed as tags: split at commas and newlines, trimmed, lower-cased, capped. */
export const typedTags = (value: string): ReadonlyArray<string> =>
	Arr.filter(
		Arr.map(Str.split(/[,\n]/)(value), (raw) =>
			Str.slice(0, MAX_TAG_LENGTH)(Str.toLowerCase(Str.trim(raw))),
		),
		(tag) => tag !== "",
	)

/** Each tag up to its limit, spaces before it aside, then the rest of it. */
const TAG_WITH_EXCESS = new RegExp(`([^\\S\\n]*[^,\\n]{1,${MAX_TAG_LENGTH}})[^,\\n]*`, "g")

/** The box stops each tag at its limit, so what it shows is what gets added. */
export const cappedInput = (value: string): string => Str.replace(TAG_WITH_EXCESS, "$1")(value)

const isSameTag = (a: string, b: string) => Str.toLowerCase(a) === Str.toLowerCase(b)

/** `added` joins the tags already there, which keep their spelling: an import or the API may use capitals. */
export const withTags = (tags: ReadonlyArray<string>, added: ReadonlyArray<string>): ReadonlyArray<string> =>
	Arr.sort(Arr.dedupeWith([...tags, ...added], isSameTag), Str.Order)

export const TagEditorProps = Schema.Struct({
	id: Schema.String,
	open: Schema.Boolean,
	/** The dashboard's name, for the description. */
	name: Schema.String,
	/** The dashboard's tags when the editor opened. */
	tags: Schema.Array(Schema.String),
	/** Every tag in the org; those not on this dashboard are offered. */
	allTags: Schema.Array(Schema.String),
})
export type TagEditorProps = typeof TagEditorProps.Type

export const TagEditorModel = Schema.Struct({
	drafts: Schema.Array(Schema.String),
	input: Schema.String,
})
export type TagEditorModel = typeof TagEditorModel.Type

export const TagEditorMessage = UiSchema.TaggedEnum({
	ClosedDialog: {},
	ChangedTagInput: { value: Schema.String },
	PressedTagInputKey: { key: Schema.String },
	ClickedAddTag: {},
	ClickedRemoveTag: { tag: Schema.String },
	ClickedSuggestedTag: { tag: Schema.String },
	ClickedSaveTags: {},
})
export type TagEditorMessage = typeof TagEditorMessage.Type
const Msg = TagEditorMessage

export const TagEditorEvents = UiSchema.TaggedEnum({
	Saved: { tags: Schema.Array(Schema.String) },
	Closed: {},
})

const commitInput = (model: TagEditorModel): TagEditorModel => ({
	drafts: withTags(model.drafts, typedTags(model.input)),
	input: "",
})

const TagEditorDef = Html.component({
	name: "DashboardTagEditor",
	props: TagEditorProps,
	model: TagEditorModel,
	message: TagEditorMessage,
	events: TagEditorEvents,
})

type Impl = Parameters<typeof TagEditorDef.make>[0]
type H = Html.H<TagEditorMessage>

const update: Impl["update"] = {
	ClosedDialog: ($) => $.emit(TagEditorEvents.Closed()),
	ChangedTagInput: ($, { value }) => $.evolve({ input: cappedInput(value) }),
	PressedTagInputKey: ($, { key }) => {
		if (key === "Enter" || key === ",") return $.set(commitInput($.model))
		const last = $.model.drafts[Num.decrement($.model.drafts.length)]
		return key === "Backspace" && $.model.input === "" && last !== undefined
			? $.evolve({ drafts: Arr.filter($.model.drafts, (tag) => tag !== last) })
			: $.model
	},
	ClickedAddTag: ($) => $.set(commitInput($.model)),
	ClickedRemoveTag: ($, { tag }) =>
		$.evolve({ drafts: Arr.filter($.model.drafts, (draft) => draft !== tag) }),
	ClickedSuggestedTag: ($, { tag }) => $.evolve({ drafts: withTags($.model.drafts, [tag]) }),
	ClickedSaveTags: ($) =>
		$.emit(
			TagEditorEvents.Saved({
				tags: withTags($.model.drafts, typedTags($.model.input)),
			}),
		),
}

const IDLE: FieldState = {
	isDirty: false,
	isFilled: false,
	isFocused: false,
	isTouched: false,
	isInvalid: false,
}

const TAG_INPUT_ID = "tag-editor-input"
const TAG_IDS: FieldIds = {
	control: TAG_INPUT_ID,
	label: `${TAG_INPUT_ID}-label`,
	error: `${TAG_INPUT_ID}-error`,
}

/** A field label with no control of its own (a chip list follows it). */
const PlainFieldLabel = (h: H, text: string) => FieldGroupLabel(h, { className: "text-xs" }).children(text)

const DraftChips = (h: H, drafts: ReadonlyArray<string>) =>
	drafts.length === 0
		? FieldDescription(h, { ids: TAG_IDS, className: "text-2xs", state: IDLE }).children(
				"No tags yet, so this dashboard won't appear under any Tags filter.",
			)
		: HStack(h, { gap: "1", align: "stretch", wrap: true }).children(
				Arr.map(drafts, (tag) =>
					Badge(h, {
						variant: "secondary",
						mono: true,
						size: "dense",
						className: "gap-1 pr-1",
					}).children(
						tag,
						IconButton(
							h,
							{
								size: "icon-xs",
								label: `Remove tag ${tag}`,
								hasTooltip: false,
								variant: "ghost-muted",
								className: "size-4",
							},
							[Icon(h, "XmarkIcon")],
						).on("click", Msg.ClickedRemoveTag({ tag })),
					),
				),
			)

const Suggestions = (h: H, unused: ReadonlyArray<string>) =>
	unused.length > 0 &&
	Field(h, { className: "items-stretch gap-1.5", state: IDLE }).children(
		PlainFieldLabel(h, "Used elsewhere"),
		HStack(h, { gap: "1", align: "stretch", wrap: true }).children(
			Arr.map(unused, (tag) =>
				Button(
					h,
					{
						variant: "outline",
						size: "xs",
						textSize: "2xs",
						mono: true,
					},
					[Icon(h, "PlusIcon").attr("data-icon", "inline-start"), tag],
				).on("click", Msg.ClickedSuggestedTag({ tag })),
			),
		),
	)

const TagInput = (h: H, value: string) =>
	Field(h, { className: "items-stretch gap-1.5", state: IDLE }).children(
		FieldLabel(h, { ids: TAG_IDS, className: "text-xs", state: IDLE }).children("Add a tag"),
		HStack(h, { gap: "1.5" }).children(
			Input(h, { id: TAG_INPUT_ID, size: "sm" })
				.attrs({ placeholder: "slo, api, team-platform" })
				.value(value)
				.on("input", ({ value: next }) => Msg.ChangedTagInput({ value: next }))
				.on(
					"keydown",
					({ key, composing }) =>
						!composing &&
						(key === "Enter" || key === "," || (key === "Backspace" && value === ""))
							? Msg.PressedTagInputKey({ key })
							: undefined,
					{ preventDefault: true },
				)
				.on("blur", Msg.ClickedAddTag()),
			IconButton(
				h,
				{
					variant: "outline",
					label: "Add tag",
					isDisabled: typedTags(value).length === 0,
				},
				[Icon(h, "PlusIcon")],
			).on("click", Msg.ClickedAddTag()),
		),
	)

const view: Impl["view"] = (h, model) => {
	const props = h.props
	const unused = Arr.filter(
		withTags(props.allTags, []),
		(tag) => !Arr.some(model.drafts, (draft) => isSameTag(draft, tag)),
	)
	return FormDialog(h, {
		id: props.id,
		open: props.open,
		onClose: Msg.ClosedDialog(),
		className: "sm:max-w-md",
		title: "Tags",
		description: [
			"Group ",
			Typography(h, { tone: "foreground" }).children(props.name),
			" with related dashboards. Tags drive the Tags filter on the dashboards list.",
		],
		onSubmit: Msg.ClickedSaveTags(),
		submitLabel: "Save tags",
		panelLayout: "stack",
		fields: [
			TagInput(h, model.input),
			Field(h, { className: "items-stretch gap-1.5", state: IDLE }).children(
				PlainFieldLabel(h, "On this dashboard"),
				DraftChips(h, model.drafts),
			),
			Suggestions(h, unused),
		],
	})
}

/** Starts on the dashboard's tags, the input empty. */
export const TagEditor = TagEditorDef.make({
	init: ($) => $.set({ drafts: $.props.tags, input: "" }),
	update,
	view,
})
