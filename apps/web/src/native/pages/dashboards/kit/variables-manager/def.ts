// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The variables manager's props, Model and messages: a session of drafts started from the saved
 * variables each time it mounts (the owner remounts it per opening), one draft's form open at a time.
 */
import { DashboardVariableSchema } from "@maple/domain/http"
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as Field from "@maple/views/kit/Field"
import { Schema } from "effect"

export type Variable = typeof DashboardVariableSchema.Type

export const VariablesManagerProps = Schema.Struct({
	/** The dialog's id: every control's id derives from it. */
	id: Schema.String,
	open: Schema.Boolean,
	/** The saved variables the session starts from. */
	variables: Schema.Array(DashboardVariableSchema),
})
export type VariablesManagerProps = typeof VariablesManagerProps.Type

export const FormField = Schema.Literals([
	"name",
	"label",
	"defaultValue",
	"options",
	"attributeKey",
	"metricNames",
])
export type FormField = typeof FormField.Type

export const SelectKey = Schema.Literals(["typeSelect", "sourceSelect", "metricTypeSelect"])
export type SelectKey = typeof SelectKey.Type

export const VariablesManagerModel = Schema.Struct({
	drafts: Schema.Array(DashboardVariableSchema),
	editingIndex: Schema.NullOr(Schema.Number),
	/** Opened on a board with no variables: one blank draft, its form open, and the intro panel. */
	startedEmpty: Schema.Boolean,
	/** The open form's text fields. */
	fields: Schema.Struct({
		name: Field.Model,
		label: Field.Model,
		defaultValue: Field.Model,
		options: Field.Model,
		attributeKey: Field.Model,
		metricNames: Field.Model,
	}),
	/** The open form's selects, read from its draft. */
	selects: Schema.Struct({
		typeSelect: Schema.String,
		sourceSelect: Schema.String,
		metricTypeSelect: Schema.String,
	}),
})
export type VariablesManagerModel = typeof VariablesManagerModel.Type

export const VariablesManagerMessage = UiSchema.TaggedEnum({
	ChangedField: { field: FormField, value: Schema.String },
	FocusedField: { field: FormField },
	BlurredField: { field: FormField },
	PickedSelect: { key: SelectKey, value: Schema.String },
	ToggledIncludeAll: {},
	ClickedMove: { index: Schema.Number, delta: Schema.Literals([-1, 1]) },
	ClickedEdit: { index: Schema.Number },
	ClickedDelete: { index: Schema.Number },
	ClickedAdd: {},
	SubmittedForm: {},
	RequestedClose: {},
})
export type VariablesManagerMessage = typeof VariablesManagerMessage.Type

/** What the owner hears: the drafts saved as one write, or the dialog dismissed. */
export const VariablesManagerEvents = UiSchema.TaggedEnum({
	SavedVariables: { variables: Schema.Array(DashboardVariableSchema) },
	RequestedClose: {},
})
export type VariablesManagerEvents = typeof VariablesManagerEvents.Type

export const VariablesManagerDef = Html.component({
	name: "DashboardVariablesManager",
	props: VariablesManagerProps,
	model: VariablesManagerModel,
	message: VariablesManagerMessage,
	events: VariablesManagerEvents,
})

type Impl = Parameters<typeof VariablesManagerDef.make>[0]
export type H = Parameters<Impl["view"]>[0]
