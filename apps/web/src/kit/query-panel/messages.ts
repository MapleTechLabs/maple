// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** One query's builder panel (Effect UI): its props, Model, messages and events. */
import { UiSchema } from "effect/ui"
import { Operator } from "@maple/domain/where-clause"
import { Predicate, Schema } from "effect"
import { AddOnKey, QueryChange, QueryTextField } from "../query-builder/change"
import { FieldDrill } from "../query-builder/condition-fields"
import { ConditionRow } from "../query-builder/condition-rows"
import { QueryDraft } from "../query-builder/draft"
import { MetricKeysSchema } from "../query-builder/metrics-body"
import type { WhereClauseAutocompleteValues } from "../query-builder/where-clause-autocomplete"

/** How a query's where clause is edited: condition rows, or the text editor. */
export const WhereMode = Schema.Literals(["builder", "text"])
export type WhereMode = typeof WhereMode.Type

/** The where editor's vocabulary, as the host holds it. */
const AutocompleteValues = Schema.declare((input: unknown): input is WhereClauseAutocompleteValues =>
	Predicate.isObject(input),
)

const MetricOption = Schema.Struct({
	value: Schema.String,
	label: Schema.String,
	isMonotonic: Schema.Boolean,
	/** What the metric reported with, when the host read it: marks `sum` on a cumulative counter. */
	temporalities: Schema.optional(Schema.Array(Schema.Literals(["delta", "cumulative"]))),
})

export const QueryPanelProps = Schema.Struct({
	query: QueryDraft,
	index: Schema.Number,
	canRemove: Schema.Boolean,
	/** `Auto (2m)` in the interval placeholder, or `Auto`. */
	intervalPlaceholder: Schema.String,
	/** Clone / Remove in the header. */
	hasHeaderActions: Schema.Boolean,
	/** The "include in the chart" checkbox. */
	hasVisibilityToggle: Schema.Boolean,
	/** The metric list page for a metrics query; none until fetched. */
	metricOptions: Schema.Array(MetricOption),
	/** What the metric picker last searched for. */
	metricSearch: Schema.String,
	/** The picked metric's keys, offered as `attr.<key>` and `resource.<key>` group-bys. */
	breakdownKeys: MetricKeysSchema,
	/** `autocompleteValues[query.dataSource]`: what the where editor completes from. */
	values: AutocompleteValues,
	/** The provider's window once it is active; span and resource values are not read before. */
	window: Schema.NullOr(Schema.Struct({ startTime: Schema.String, endTime: Schema.String })),
})
export type QueryPanelProps = typeof QueryPanelProps.Type

export const QueryPanelModel = Schema.Struct({
	isCollapsed: Schema.Boolean,
	/** Draft UI state, never saved: `null` is the builder. */
	whereMode: Schema.NullOr(WhereMode),
	/** The builder's rows, kept while they still print to the draft's where clause. */
	conditions: Schema.NullOr(Schema.Array(ConditionRow)),
	/** Which group a row's field picker has drilled into, by row id. */
	fieldDrills: Schema.Record(Schema.String, FieldDrill),
	/** What each row's field picker searches for, by row id. */
	fieldSearches: Schema.Record(Schema.String, Schema.String),
	/** What each row's value picker holds typed, by row id. */
	valueSearches: Schema.Record(Schema.String, Schema.String),
	/** The row whose field picker opens as it is added. */
	openFieldRow: Schema.NullOr(Schema.String),
})
export type QueryPanelModel = typeof QueryPanelModel.Type

/** The panel's selects, by what they change. */
export const PanelSelect = Schema.Literals([
	"source",
	"spans",
	"aggregation",
	"aggregation-across",
	"orderDirection",
])
export type PanelSelect = typeof PanelSelect.Type

export const QueryPanelMessage = UiSchema.TaggedEnum({
	ToggledCollapsed: {},
	ToggledVisible: {},
	ChangedSelect: { select: PanelSelect, value: Schema.String },
	ChangedGroupBy: { selected: Schema.Array(Schema.String) },
	PickedMetric: { value: Schema.String },
	TypedMetric: { search: Schema.String },
	ChangedText: { field: QueryTextField, value: Schema.String },
	ToggledAddOn: { key: AddOnKey },
	ClickedClone: {},
	ClickedRemove: {},
	/** The text editor's clause: typed, or a suggestion applied. */
	RequestedWhere: { expression: Schema.String },
	ChangedWhereMode: { mode: WhereMode },
	ClickedAddCondition: {},
	ClickedRemoveCondition: { rowId: Schema.String },
	PickedField: { rowId: Schema.String, value: Schema.String },
	TypedField: { rowId: Schema.String, value: Schema.String },
	ChangedOperator: { rowId: Schema.String, operator: Operator },
	ChangedValues: { rowId: Schema.String, values: Schema.Array(Schema.String) },
	TypedValue: { rowId: Schema.String, value: Schema.String },
})
export type QueryPanelMessage = typeof QueryPanelMessage.Type

export const QueryPanelEvents = UiSchema.TaggedEnum({
	ChangedQuery: { change: QueryChange },
	/** A metric picked: the host knows whether it is monotonic from the list it fetched. */
	PickedMetric: { value: Schema.String },
	/** The host re-reads the metric list for what is typed. */
	ChangedMetricSearch: { search: Schema.String },
	ClickedClone: {},
	ClickedRemove: {},
})
export type QueryPanelEvents = typeof QueryPanelEvents.Type

export const ENTRY_MODEL: QueryPanelModel = {
	isCollapsed: false,
	whereMode: null,
	conditions: null,
	fieldDrills: {},
	fieldSearches: {},
	valueSearches: {},
	openFieldRow: null,
}
