// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The add / edit dialog of attribute mappings, with its two key lists. Mounted afresh on each
 * opening, so the form starts from the mapping (or empty).
 */
import { Command, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { IngestMappingOperation, IngestMappingSourceContext } from "@maple/domain/http"
import { V2AttributeMapping } from "@maple/domain/http/v2"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { AutocompleteView } from "@maple/views/kit/Autocomplete"
import { Combobox } from "@maple/views/kit/Combobox"
import { Badge } from "@maple/views/kit/Display"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import {
	blurredControl,
	changedValue,
	Field,
	FieldDescription,
	type FieldIds,
	FieldInput,
	FieldLabel,
	type FieldState,
	focusedControl,
	init as initField,
	Model as FieldModel,
	stateOf,
} from "@maple/views/kit/Field"
import { FormDialog } from "@maple/views/kit/FormDialog"
import { Icon } from "@maple/views/kit/Icon"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { Panel } from "@maple/views/kit/Panel"
import { type SelectEntry, Select, type SelectOption, SelectView } from "@maple/views/kit/Select"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Effect, Option, Schema, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { MapleApiV2Client } from "../../../../platform/api-clients"
import { ShowToast } from "../../../app-requests"
import { ReadMappingAttributeKeys } from "../../../queries/settings-ingestion"

export const MappingDialogProps = Schema.Struct({
	orgId: Schema.String,
	editing: Schema.NullOr(V2AttributeMapping),
	open: Schema.Boolean,
})
export type MappingDialogProps = typeof MappingDialogProps.Type

export const KeyField = Schema.Literals(["sourceKey", "targetKey"])
export type KeyField = typeof KeyField.Type

export const MappingDialogModel = Schema.Struct({
	name: FieldModel,
	sourceContext: IngestMappingSourceContext,
	sourceKey: Schema.String,
	targetKey: Schema.String,
	operation: IngestMappingOperation,
	isSaving: Schema.Boolean,
})
export type MappingDialogModel = typeof MappingDialogModel.Type

export const MappingDialogMessage = UiSchema.TaggedEnum({
	ClosedDialog: {},
	ChangedName: { value: Schema.String },
	FocusedName: {},
	BlurredName: {},
	PickedSourceContext: { value: Schema.String },
	PickedOperation: { value: Schema.String },
	ChangedKey: { field: KeyField, value: Schema.String },
	ClickedSave: {},
	SavedMapping: { isCreate: Schema.Boolean },
	FailedSave: { isCreate: Schema.Boolean, error: Schema.String },
})
export type MappingDialogMessage = typeof MappingDialogMessage.Type
const Msg = MappingDialogMessage

export const MappingDialogEvents = UiSchema.TaggedEnum({
	Saved: { isCreate: Schema.Boolean },
	Closed: {},
})

const MappingPayload = Schema.Struct({
	name: Schema.String,
	source_context: IngestMappingSourceContext,
	source_key: Schema.String,
	target_key: Schema.String,
	operation: IngestMappingOperation,
})

export class SaveAttributeMapping extends Command.Service<SaveAttributeMapping>()("ingestion/SaveMapping", {
	args: { editingId: Schema.NullOr(V2AttributeMapping.fields.id), payload: MappingPayload },
	success: Msg,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ editingId, payload }) =>
					(editingId === null
						? client.attributeMappings.create({ payload })
						: client.attributeMappings.update({ params: { id: editingId }, payload })
					).pipe(
						Effect.match({
							onSuccess: () => Msg.SavedMapping({ isCreate: editingId === null }),
							onFailure: (error) =>
								Msg.FailedSave({
									isCreate: editingId === null,
									error: toLoadFailure(error).message,
								}),
						}),
					),
		),
	)
}

/** The form as an opening starts it: the mapping's fields, or empty. */
export const formFrom = (editing: V2AttributeMapping | null): MappingDialogModel => ({
	name: initField(editing?.name ?? ""),
	sourceContext: editing?.source_context ?? "span",
	sourceKey: editing?.source_key ?? "",
	targetKey: editing?.target_key ?? "",
	operation: editing?.operation ?? "copy",
	isSaving: false,
})

export const isFormValid = (model: MappingDialogModel): boolean =>
	Str.trim(model.name.value).length > 0 &&
	Str.trim(model.sourceKey).length > 0 &&
	Str.trim(model.targetKey).length > 0

export const MappingDialogDef = Html.component({
	name: "MappingDialog",
	props: MappingDialogProps,
	model: MappingDialogModel,
	message: MappingDialogMessage,
	events: MappingDialogEvents,
	queries: {
		spanKeys: {
			query: ReadMappingAttributeKeys,
			args: ({ props }) => ({ orgId: props.orgId, scope: "span" as const }),
		},
		resourceKeys: {
			query: ReadMappingAttributeKeys,
			args: ({ props }) => ({ orgId: props.orgId, scope: "resource" as const }),
		},
	},
})

type Impl = Parameters<typeof MappingDialogDef.make>[0]

const update: Impl["update"] = {
	ClosedDialog: ($) => ($.model.isSaving ? $.model : $.emit(MappingDialogEvents.Closed())),
	ChangedName: ($, { value }) => $.evolve({ name: changedValue($.model.name, value) }),
	FocusedName: ($) => $.evolve({ name: focusedControl($.model.name) }),
	BlurredName: ($) => $.evolve({ name: blurredControl($.model.name) }),
	PickedSourceContext: ($, { value }) =>
		$.evolve({ sourceContext: value === "resource" ? "resource" : "span" }),
	PickedOperation: ($, { value }) => $.evolve({ operation: value === "move" ? "move" : "copy" }),
	ChangedKey: ($, { field, value }) => $.evolve({ [field]: value }),
	ClickedSave: ($) => {
		const model = $.model
		if (model.isSaving || !isFormValid(model)) return model
		return $.evolve({ isSaving: true }).run(
			SaveAttributeMapping.make({
				editingId: $.props.editing?.id ?? null,
				payload: {
					name: Str.trim(model.name.value),
					source_context: model.sourceContext,
					source_key: Str.trim(model.sourceKey),
					target_key: Str.trim(model.targetKey),
					operation: model.operation,
				},
			}),
		)
	},
	SavedMapping: ($, { isCreate }) =>
		$.evolve({ isSaving: false }).emit(MappingDialogEvents.Saved({ isCreate })),
	FailedSave: ($, { isCreate, error }) =>
		$.evolve({ isSaving: false }).run(
			ShowToast.make({
				type: "error",
				title: isCreate ? "Couldn't create attribute mapping" : "Couldn't update attribute mapping",
				description: error,
			}),
		),
}

type H = Html.H<MappingDialogMessage>

const IDLE: FieldState = {
	isInvalid: false,
	isDirty: false,
	isFilled: false,
	isFocused: false,
	isTouched: false,
}
const FILLED: FieldState = { ...IDLE, isFilled: true }

const ids = (name: string, hasDescription = false): FieldIds => {
	const base = {
		control: `mapping-${name}`,
		label: `mapping-${name}-label`,
		error: `mapping-${name}-error`,
	}
	return hasDescription ? { ...base, description: `mapping-${name}-description` } : base
}

const CONTEXT_OPTIONS = [
	{ value: "span", label: "Span attribute", icon: "BracketsCurlyIcon" },
	{ value: "resource", label: "Resource attribute", icon: "CubeIcon" },
] as const
const OPERATION_OPTIONS = [
	{
		value: "copy",
		label: "Copy",
		lead: ["Copy "],
		note: "(keep source key)",
		icon: "CopyIcon",
		tone: TONE_TEXT.info,
	},
	{
		value: "move",
		label: "Move",
		lead: ["Move", " "],
		note: "(remove source key)",
		icon: "ArrowRightFromLineIcon",
		tone: TONE_TEXT.warn,
	},
] as const

/** The operation option for a value, the first one for an unknown value. */
const operationOption = (value: string) =>
	Option.getOrElse(
		Arr.findFirst(OPERATION_OPTIONS, (entry) => entry.value === value),
		() => OPERATION_OPTIONS[0],
	)

const contextRow = (h: H, value: string) => {
	const option = Option.getOrElse(
		Arr.findFirst(CONTEXT_OPTIONS, (entry) => entry.value === value),
		() => CONTEXT_OPTIONS[0],
	)
	return [
		HStack(h, { gap: "2", as: "span" }).children(
			Icon(h, option.icon, { className: "text-muted-foreground" }),
			option.label,
		),
	]
}

const operationRow = (h: H, value: string) => {
	const option = operationOption(value)
	return [
		HStack(h, { gap: "2", as: "span" }).children(
			Icon(h, option.icon, { className: option.tone }),
			option.label,
		),
	]
}

const operationItem = (h: H, item: SelectOption) => {
	const option = operationOption(item.value)
	return [
		HStack(h, { gap: "2", as: "span" }).children(
			Icon(h, option.icon, { className: option.tone }),
			h.span.children(...option.lead, Typography(h, { tone: "muted" }).children(option.note)),
		),
	]
}

const entriesOf = (options: ReadonlyArray<SelectOption>): ReadonlyArray<SelectEntry> =>
	Arr.map(options, (item) => ({ _tag: "Item", item: { value: item.value, label: item.label } }))

type SelectFieldOptions = Readonly<{
	field: "sourceContext" | "operation"
	label: string
	value: string
	entries: ReadonlyArray<SelectEntry>
	onPick: (value: string) => MappingDialogMessage
	renderValue: (value: string) => ReturnType<typeof contextRow>
	renderItem: (option: SelectOption) => ReturnType<typeof contextRow>
	after?: ReturnType<typeof FieldDescription<MappingDialogMessage>> | false
}>

const SelectField = (h: H, options: SelectFieldOptions) =>
	Select(h, {
		key: `mapping-dialog-${options.field}`,
		props: {
			id: `mapping-dialog-${options.field === "sourceContext" ? "context" : "operation"}`,
			value: options.value,
			entries: options.entries,
		},
		onEmit: { ChangedValue: ({ value }) => options.onPick(value) },
		view: (select) =>
			Field(h, { state: FILLED }).children(
				FieldLabel(h, { ids: ids(options.field), state: FILLED }).children(options.label),
				SelectView(h, select, {
					entries: options.entries,
					className: "w-full",
					ariaLabel: options.label,
					renderValue: options.renderValue,
					renderItem: options.renderItem,
				}),
				options.after,
			),
	})

const KeyFieldView = (
	h: H,
	options: Readonly<{
		field: KeyField
		label: string
		placeholder: string
		value: string
		keys: ReadonlyArray<string>
	}>,
) =>
	Combobox(h, {
		key: `mapping-dialog-${options.field}`,
		props: {
			id: `mapping-dialog-${options.field === "sourceKey" ? "source-key" : "target-key"}`,
			mode: "autocomplete",
			items: options.keys,
			selected: [],
			initialInput: options.value,
		},
		onEmit: (event) =>
			event._tag === "ChangedInput" || event._tag === "ChangedValue"
				? Msg.ChangedKey({ field: options.field, value: event.value })
				: undefined,
		view: (autocomplete) => {
			const { field, rest } = AutocompleteView(h, autocomplete, {
				items: options.keys,
				ariaLabel: options.label,
				placeholder: options.placeholder,
				emptyText: "No attributes match. Press Enter to use as typed",
				hasStartAddon: false,
				hasClear: true,
			})
			return Field(h, { state: IDLE }).children(
				FieldLabel(h, { ids: ids(options.field), state: IDLE }).children(options.label),
				field,
				rest,
			)
		},
	})

const Preview = (h: H, model: MappingDialogModel) => {
	const source = Str.trim(model.sourceKey)
	const target = Str.trim(model.targetKey)
	if (source.length === 0 || target.length === 0) return null
	const operation = operationOption(model.operation)
	return Panel(h, { tone: "muted", className: "px-3 py-2.5" }).children(
		Eyebrow(h, { as: "div", className: "mb-1.5" }, ["Preview"]),
		HStack(h, { gap: "1.5", align: "center", wrap: true, className: "text-sm" }).children(
			InlineCode(h, { variant: "plain" }).children(source),
			Icon(h, "ArrowRightIcon", { size: 12, className: "text-muted-foreground shrink-0" }),
			InlineCode(h, { tone: "foreground", variant: "plain" }).children(target),
			Badge(h, {
				variant: operation.value === "copy" ? "info" : "warn",
				className: "ml-1 gap-1",
			}).children(Icon(h, operation.icon, { size: 12 }), operation.label),
		),
	)
}

const keysOf = (result: AsyncResult.AsyncResult<ReadonlyArray<string>, unknown>): ReadonlyArray<string> =>
	Option.getOrElse(AsyncResult.value(result), (): ReadonlyArray<string> => [])

const view: Impl["view"] = (h, model) => {
	const editing = h.props.editing
	const scope = model.sourceContext
	const sourceKeys = keysOf(scope === "span" ? h.queries.spanKeys : h.queries.resourceKeys)
	const nameState = stateOf(model.name, false)
	return FormDialog(h, {
		id: "mapping-dialog",
		open: h.props.open,
		onClose: Msg.ClosedDialog(),
		title: editing === null ? "Add attribute mapping" : "Edit attribute mapping",
		description:
			"The value at the source key is written to the target span attribute. An existing target key is never overwritten.",
		onSubmit: Msg.ClickedSave(),
		submitLabel: editing === null ? "Add mapping" : "Save changes",
		isPending: model.isSaving,
		isSubmitDisabled: !isFormValid(model),
		fields: [
			Field(h, { state: nameState }).children(
				FieldLabel(h, { ids: ids("name"), state: nameState }).children("Name"),
				FieldInput(h, { ids: ids("name"), state: nameState })
					.attrs({ placeholder: "e.g. Normalize HTTP status code" })
					.value(model.name.value)
					.on("input", ({ value }) => Msg.ChangedName({ value }))
					.on("focus", Msg.FocusedName())
					.on("blur", Msg.BlurredName()),
			),
			SelectField(h, {
				field: "sourceContext",
				label: "Source context",
				value: model.sourceContext,
				entries: entriesOf(CONTEXT_OPTIONS),
				onPick: (value) => Msg.PickedSourceContext({ value }),
				renderValue: (value) => contextRow(h, value),
				renderItem: (option) => contextRow(h, option.value),
			}),
			KeyFieldView(h, {
				field: "sourceKey",
				label: "Source key",
				placeholder: "e.g. http.status_code",
				value: model.sourceKey,
				keys: sourceKeys,
			}),
			KeyFieldView(h, {
				field: "targetKey",
				label: "Target span attribute key",
				placeholder: "e.g. http.response.status_code",
				value: model.targetKey,
				keys: keysOf(h.queries.spanKeys),
			}),
			SelectField(h, {
				field: "operation",
				label: "Operation",
				value: model.operation,
				entries: entriesOf(OPERATION_OPTIONS),
				onPick: (value) => Msg.PickedOperation({ value }),
				renderValue: (value) => operationRow(h, value),
				renderItem: (item) => operationItem(h, item),
				after:
					scope === "resource" &&
					model.operation === "move" &&
					FieldDescription(h, { ids: ids("operation", true), state: FILLED }).children(
						"Move behaves as Copy for resource attributes: a resource attribute is shared across every span in a batch and is never deleted.",
					),
			}),
			Preview(h, model),
		],
	})
}

/** The dialog entered with `seed` over the form an opening starts from, for tests and labs. */
export const makeMappingDialog = (seed: Partial<MappingDialogModel> = {}) =>
	MappingDialogDef.make({ init: ($) => $.set({ ...formFrom($.props.editing), ...seed }), update, view })

export const MappingDialog = makeMappingDialog()

export const mappingDialogLayers = [SaveAttributeMapping.layer] as const
