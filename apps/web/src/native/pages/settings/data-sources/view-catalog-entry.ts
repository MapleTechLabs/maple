// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { V2CatalogEntry, V2CatalogField } from "@maple/domain/http/v2"
import { Array as Arr, String as Str } from "effect"
import { type DsCtx, type EntryDraft, isSavingEntry, DataSourcesTabMessage as Msg } from "./model"
import { describedByOf, stateOf } from "./view-field"
import type { Inputs } from "./view-parts"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { Field, FieldDescription, FieldLabel } from "@maple/views/kit/Field"
import { Icon } from "@maple/views/kit/Icon"
import { SelectControl, selectControlId, selectOption } from "@maple/views/kit/SelectControl"
import { DividedList } from "@maple/views/kit/Rule"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Textarea } from "@maple/views/kit/Textarea"
import { Typography } from "@maple/views/kit/Typography"

// One catalog entry opened: its fields, and for admins the note, time field and field notes.

type H = Html.H<Msg>

const entryIds = (entry: string, name: string) => ({
	control: `catalog-${entry}-${name}`,
	label: `catalog-${entry}-${name}-label`,
	error: `catalog-${entry}-${name}-error`,
	description: `catalog-${entry}-${name}-description`,
})

/** Enum-like sample values, e.g. "paid, refunded, failed"; empty for PII the audience cannot read. */
export const sampleLine = (catalogField: V2CatalogField): string | null =>
	catalogField.sample_values.length === 0 ? null : Arr.join(catalogField.sample_values, ", ")

const fieldRow = (
	h: H,
	entry: V2CatalogEntry,
	catalogField: V2CatalogField,
	draft: EntryDraft,
	canManage: boolean,
	isSaving: boolean,
) => {
	const note = draft.fieldNotes[catalogField.name] ?? ""
	const fieldIds = entryIds(entry.name, `field-${catalogField.name}`)
	const samples = sampleLine(catalogField)
	return HStack(h, {
		gap: "3",
		wrap: true,
		justify: "between",
		align: "start",
		className: "py-2",
	}).children(
		VStack(h, { gap: "1", align: "start", className: "min-w-0 flex-1" }).children(
			HStack(h, { gap: "2", wrap: true, className: "min-w-0" }).children(
				Typography(h, { mono: true, size: "xs", className: "break-all" }).children(catalogField.name),
				Typography(h, { mono: true, size: "xs", tone: "muted" }).children(
					catalogField.native_type ?? catalogField.type,
				),
				catalogField.pii ? [Badge(h, { variant: "meta", size: "sm" }).children("Personal data")] : [],
			),
			samples === null
				? []
				: [
						Typography(h, {
							mono: true,
							size: "xs",
							tone: "muted",
							className: "break-words",
						}).children(`e.g. ${samples}`),
					],
		),
		canManage
			? Textarea(h, {
					id: fieldIds.control,
					size: "sm",
					className: "w-full sm:w-72",
					controlClassName: "min-h-8 max-sm:min-h-9",
					isDisabled: isSaving,
				})
					.attrs({
						rows: "1",
						placeholder: "Note for assistants",
						"aria-label": `Note for ${catalogField.name}`,
					})
					.value(note)
					.on("input", ({ value }) => Msg.ChangedFieldNote({ field: catalogField.name, value }))
			: Typography(h, { size: "xs", tone: "muted", className: "break-words sm:max-w-72" }).children(
					catalogField.note ?? "",
				),
	)
}

// The picker's values; a field is prefixed so no field name collides with the two choices.
const DETECTED = "detected"
const NONE = "none"
const FIELD_PREFIX = "field:"

const choiceValue = (timeField: string | null): string => {
	if (timeField === null) return DETECTED
	return timeField === "" ? NONE : `${FIELD_PREFIX}${timeField}`
}

/** The draft's time field for a picker value: detected is `null`, none is `""`. */
export const timeFieldOfChoice = (value: string): string | null => {
	if (value === DETECTED) return null
	return Str.startsWith(FIELD_PREFIX)(value) ? Str.slice(FIELD_PREFIX.length)(value) : ""
}

// Locked while a save is in flight: an edit made then would not be in the request, and would be lost.
const curation = (
	h: H,
	entry: V2CatalogEntry,
	draft: EntryDraft,
	isSaving: boolean,
): ReadonlyArray<View.Content<Msg>> => {
	const noteIds = entryIds(entry.name, "note")
	const timeIds = entryIds(entry.name, "time")
	const timestamps = Arr.filter(entry.fields, (catalogField) => catalogField.type === "timestamp")
	return [
		Field(h, { state: stateOf(draft.note, undefined) }).children(
			FieldLabel(h, { ids: noteIds, state: stateOf(draft.note, undefined) }).children("Note"),
			Textarea(h, { id: noteIds.control, size: "sm", isDisabled: isSaving })
				.attrs({
					"aria-labelledby": noteIds.label,
					placeholder: "Amounts are in cents; one row per payment attempt",
				})
				.value(draft.note)
				.on("input", ({ value }) => Msg.ChangedEntryNote({ value })),
		),
		Field(h, { state: stateOf(choiceValue(draft.timeField), undefined) }).children(
			FieldLabel(h, {
				ids: { ...timeIds, control: selectControlId(timeIds.control) },
				state: stateOf(choiceValue(draft.timeField), undefined),
			}).children("Time field"),
			SelectControl(h, {
				id: timeIds.control,
				value: choiceValue(draft.timeField),
				isDisabled: isSaving,
				labelledBy: timeIds.label,
				describedBy: describedByOf(timeIds, false),
				entries: [
					selectOption(
						DETECTED,
						entry.detected_time_field === null
							? "Detected (the source reports none)"
							: `Detected (${entry.detected_time_field})`,
					),
					selectOption(NONE, "None"),
					...Arr.map(timestamps, (catalogField) =>
						selectOption(`${FIELD_PREFIX}${catalogField.name}`, catalogField.name),
					),
				],
				onChange: (value) => Msg.ChangedEntryTimeField({ value: timeFieldOfChoice(value) }),
			}),
			FieldDescription(h, {
				ids: timeIds,
				state: stateOf(choiceValue(draft.timeField), undefined),
			}).children("Dashboards and alerts filter this field to their time range."),
		),
	]
}

export const entryEditor = (h: H, ctx: DsCtx, entry: V2CatalogEntry, draft: EntryDraft, inputs: Inputs) => {
	const isSaving = isSavingEntry(ctx, entry.name)
	return VStack(h, { gap: "3", className: "bg-surface-sunken rounded-md p-3" }).children(
		inputs.canManage ? curation(h, entry, draft, isSaving) : [],
		VStack(h, { gap: "1" }).children(
			Typography(h, { size: "xs", weight: "medium" }).children("Fields"),
			DividedList(h, { as: "div" }).children(
				Arr.map(entry.fields, (catalogField) =>
					fieldRow(h, entry, catalogField, draft, inputs.canManage, isSaving),
				),
			),
		),
		inputs.canManage && ctx.model.entryError !== null
			? [
					Alert(h, { variant: "crit", role: "status" }).children(
						Icon(h, "CircleWarningIcon"),
						AlertTitle(h).children("Could not save the notes"),
						AlertDescription(h).children(ctx.model.entryError.message),
					),
				]
			: [],
		inputs.canManage
			? [
					HStack(h, { gap: "2", justify: "end" }).children(
						Button(h, { variant: "ghost", size: "sm", isDisabled: isSaving }, ["Cancel"]).on(
							"click",
							Msg.ClickedCancelEntry(),
						),
						Button(h, { size: "sm", isLoading: isSaving }, ["Save notes"]).on(
							"click",
							Msg.ClickedSaveEntry(),
						),
					),
				]
			: [],
	)
}
