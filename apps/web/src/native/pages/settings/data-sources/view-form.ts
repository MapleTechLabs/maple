// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { type DataSourceKind, MARKS_PERSONAL_DATA_BY_KIND } from "@maple/domain/data-sources"
import { Option } from "effect"
import { SettingsSection } from "../../../kit/SettingsSection"
import { SwitchRow } from "../../../kit/SwitchRow"
import { draftErrors } from "./draft"
import { type DraftField, type DsCtx, DataSourcesTabMessage as Msg, sourceById } from "./model"
import { connectionFields } from "./view-form-connection"
import { describedByOf, ids, stateOf, textField } from "./view-field"
import { AGENTS_READ_EVERY_COLUMN, ENVIRONMENT_LABEL, kindLabel } from "./view-parts"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { Field, FieldDescription, FieldError, FieldLabel } from "@maple/views/kit/Field"
import { Grid } from "@maple/views/kit/Grid"
import { Icon } from "@maple/views/kit/Icon"
import { SelectControl, selectControlId, selectOption } from "@maple/views/kit/SelectControl"
import { Panel } from "@maple/views/kit/Panel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Textarea } from "@maple/views/kit/Textarea"
import { Typography } from "@maple/views/kit/Typography"

type H = Html.H<Msg>

/** The field errors shown: the form's own rules once submitted, then what the API named. */
export const visibleErrors = (ctx: DsCtx, kind: DataSourceKind, isEditing: boolean) => {
	const local = ctx.model.isSubmitted ? draftErrors(ctx.model.draft, kind, isEditing) : {}
	const param = ctx.model.saveError?.param
	const fromApi: Partial<Record<DraftField, string>> =
		ctx.model.saveError !== null && (param === "name" || param === "description" || param === "tags")
			? { [param]: ctx.model.saveError.message }
			: {}
	return { ...fromApi, ...local }
}

const descriptionField = (h: H, ctx: DsCtx, error: string | undefined) => {
	const state = stateOf(ctx.model.draft.description, error)
	const fieldIds = ids("description")
	return Field(h, { state }).children(
		FieldLabel(h, { ids: fieldIds, state }).children("Description"),
		Textarea(h, { id: fieldIds.control, size: "sm", isDisabled: ctx.model.isSaving })
			.attrs({
				placeholder: "Production storefront database: orders, payments and refunds",
				"aria-labelledby": fieldIds.label,
				"aria-describedby": describedByOf(fieldIds, error !== undefined),
				"aria-invalid": !(error === undefined) ? "true" : undefined,
			})
			.value(ctx.model.draft.description)
			.on("input", ({ value }) => Msg.ChangedField({ field: "description", value })),
		FieldDescription(h, { ids: fieldIds, state }).children(
			"Required. Assistants read it to pick the right source, so say what the data is.",
		),
		error === undefined ? [] : [FieldError(h, { ids: fieldIds, state }).children(error)],
	)
}

const environmentField = (h: H, ctx: DsCtx) => {
	const state = stateOf(ctx.model.draft.environment, undefined)
	const fieldIds = ids("environment")
	return Field(h, { state }).children(
		FieldLabel(h, {
			ids: { ...fieldIds, control: selectControlId(fieldIds.control) },
			state,
		}).children("Environment"),
		SelectControl(h, {
			id: fieldIds.control,
			value: ctx.model.draft.environment,
			isDisabled: ctx.model.isSaving,
			labelledBy: fieldIds.label,
			entries: [
				selectOption("production", ENVIRONMENT_LABEL.production),
				selectOption("staging", ENVIRONMENT_LABEL.staging),
				selectOption("development", ENVIRONMENT_LABEL.development),
				selectOption("other", ENVIRONMENT_LABEL.other),
			],
			onChange: (value) => Msg.ChangedEnvironment({ value }),
		}),
	)
}

const saveErrorAlert = (h: H, ctx: DsCtx): ReadonlyArray<View.Content<Msg>> => {
	const error = ctx.model.saveError
	if (error === null || error.param === "name" || error.param === "description" || error.param === "tags")
		return []
	return [
		Alert(h, { variant: "crit" }).children(
			Icon(h, "CircleWarningIcon"),
			AlertTitle(h).children(error.param === "connection" ? "Maple could not connect" : error.title),
			AlertDescription(h).children(error.message),
		),
	]
}

export const formView = (h: H, ctx: DsCtx, kind: DataSourceKind, editing: string | null) => {
	const isEditing = editing !== null
	const errors = visibleErrors(ctx, kind, isEditing)
	// The kind's own answer: a form for a first source has no saved source to read it from.
	const redactsPii = MARKS_PERSONAL_DATA_BY_KIND[kind]
	// The saved name, not the draft's: the heading does not follow typing, or go blank with the field.
	const title = isEditing
		? Option.match(sourceById(ctx.queries, editing), {
				onNone: () => "Edit data source",
				onSome: (source) => `Edit ${source.name}`,
			})
		: `Connect ${kindLabel(kind)}`
	return SettingsSection(h, { id: "data-source-form", title, framed: false }, [
		Panel(h, { padded: true }).children(
			VStack(h, { gap: "5" }).children(
				saveErrorAlert(h, ctx),
				Grid(h, { sm: 2, gap: "3" }).children(
					textField(h, {
						name: "name",
						label: "Name",
						value: ctx.model.draft.name,
						error: errors.name,
						placeholder: kind === "clickhouse" ? "shop-prod" : "clerk-prod",
						description:
							"The slug tools and assistants use. Lowercase letters, digits and dashes.",
						isDisabled: ctx.model.isSaving,
					}),
					environmentField(h, ctx),
				),
				descriptionField(h, ctx, errors.description),
				textField(h, {
					name: "tags",
					label: "Tags",
					value: ctx.model.draft.tags,
					error: errors.tags,
					placeholder: "billing, customers",
					description: "Optional, comma separated.",
					isDisabled: ctx.model.isSaving,
				}),
				connectionFields(h, ctx, kind, isEditing, errors),
				VStack(h, { gap: "4" }).children(
					SwitchRow(h, {
						id: "data-source-agent-access",
						label: "Assistants and agents may query this source",
						description: !redactsPii
							? AGENTS_READ_EVERY_COLUMN
							: "Off hides it from the MCP tools and investigations. People in Maple still see it.",
						isChecked: ctx.model.draft.agentAccess,
						isDisabled: ctx.model.isSaving,
						onToggle: Msg.ToggledAgentAccess(),
					}),
					redactsPii
						? [
								SwitchRow(h, {
									id: "data-source-agent-pii",
									label: "Agents may read personal data",
									description:
										"Off drops fields marked as personal data (emails, names) from what agents get back.",
									isChecked: ctx.model.draft.agentPii,
									isDisabled: ctx.model.isSaving || !ctx.model.draft.agentAccess,
									onToggle: Msg.ToggledAgentPii(),
								}),
							]
						: [],
				),
			),
		),
		HStack(h, { gap: "2", justify: "end" }).children(
			Button(h, { variant: "ghost", size: "sm", isDisabled: ctx.model.isSaving }, ["Cancel"]).on(
				"click",
				Msg.ClickedBack(),
			),
			Button(h, { size: "sm", isLoading: ctx.model.isSaving }, [
				isEditing ? "Test and save" : "Test and connect",
			]).on("click", Msg.ClickedSubmit()),
		),
		Typography(h, { size: "xs", tone: "muted", as: "p", className: "text-right font-prose" }).children(
			"Maple tests the connection before saving. Nothing is saved when the test fails.",
		),
	])
}
