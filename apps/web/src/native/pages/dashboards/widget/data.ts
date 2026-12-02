// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** What the editor reads from its Model and the stored widget: dirtiness, Apply's gate, the preview widget. */
import type { DashboardDocument } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { codeUnitAt } from "@maple/strings"
import { encodeJson } from "@maple/views/data/request-key"
import { dataSourcePromql, dataSourceRawSql } from "@maple/widgets/dashboard"
import { Array as Arr, Option, Schema, Struct } from "effect"
import { toPanelType } from "../../../../page/dashboards/kit/chart-registry"
import type { EditorState } from "../../../../page/dashboards/widget/editor-state"
import {
	buildDisplay,
	buildSqlDisplay,
	builderDataSourceOf,
	toInitialState,
	validationErrorOf,
	type Widget,
} from "../../../../page/dashboards/widget/lowering"
import {
	initPromql,
	isRunnablePromql,
	type PromqlDraft,
	promqlDataSourceOf,
} from "../../../../page/dashboards/widget/promql"
import {
	initRawSql,
	isRunnableSql,
	type RawSqlDraft,
	rawSqlDataSourceOf,
} from "../../../../page/dashboards/widget/raw-sql"
import { pickDashboardControlParams } from "../../../../route/dashboard-controls"
import { AppRoute, hrefOf } from "../../../../route"
import type { SourceMode, WidgetEditorModel, WidgetEditorProps } from "./def"

type Model = WidgetEditorModel

/** `JSON.stringify` equality: an absent value reads as `null`, never as a thrown encode. */
const encodeJsonOption = Schema.encodeOption(Schema.fromJsonString(Schema.Unknown))
const jsonKeyOf = (value: unknown): string | null => Option.getOrNull(encodeJsonOption(value))

/** The source the widget was saved with. */
export const openedSourceOf = (widget: Widget): SourceMode =>
	dataSourcePromql(widget.dataSource) !== null
		? "promql"
		: dataSourceRawSql(widget.dataSource) === null
			? "builder"
			: "rawSql"

/** The first answer seeds the editor once; later answers keep the edits (and the board keeps updating). */
export const seededFrom = (model: Model, document: DashboardDocument, widget: Widget): Model => {
	if (model.state !== null) return model
	const seeded = toInitialState(widget)
	const mode = openedSourceOf(widget)
	return {
		...model,
		state: seeded,
		initial: seeded,
		staged: seeded,
		sourceMode: mode,
		initialSourceMode: mode,
		rawSql: initRawSql(widget),
		promql: initPromql(widget),
		timeRange: model.timeRange ?? document.timeRange,
	}
}

/** Lists, notes and paths have no SQL rendering. */
export const showsSourceToggle = (state: EditorState): boolean => {
	const panel = toPanelType(state.visualization, state.chartId)
	return panel !== "list" && panel !== "markdown" && panel !== "paths"
}

export const isSqlSource = (model: Model): boolean =>
	model.sourceMode === "rawSql" && model.state !== null && showsSourceToggle(model.state)

export const isPromqlSource = (model: Model): boolean =>
	model.sourceMode === "promql" && model.state !== null && showsSourceToggle(model.state)

/** The source tab moved, or the state (or, in Raw SQL or PromQL, the draft) differs from what was opened. */
export const isDirty = (model: Model): boolean =>
	model.sourceMode !== model.initialSourceMode ||
	encodeJson(model.state) !== encodeJson(model.initial) ||
	(model.sourceMode === "rawSql" && jsonKeyOf(model.rawSql?.draft) !== jsonKeyOf(model.rawSql?.initial)) ||
	(model.sourceMode === "promql" && jsonKeyOf(model.promql?.draft) !== jsonKeyOf(model.promql?.initial))

export const isBlockingNavigation = (model: Model): boolean => !model.isSaving && isDirty(model)

/** Apply's gate: a valid query set, or SQL (or PromQL) that will run. */
export const canApply = (model: Model): boolean => {
	if (model.state === null) return false
	if (isPromqlSource(model) && model.promql !== null) return isRunnablePromql(model.promql)
	const rawSql = isSqlSource(model) ? model.rawSql : null
	return rawSql === null ? validationErrorOf(model.state) === null : isRunnableSql(rawSql)
}

/** `dashboards:edit`, and `query:sql` once the Raw SQL differs from what the widget was opened with. */
export const applyPermission = (model: Model, grants: ReadonlyArray<Policy.Permission>): Policy.Permission =>
	isSqlSource(model) &&
	model.rawSql !== null &&
	model.rawSql.draft.sql !== model.rawSql.initial.sql &&
	Policy.can(grants, "dashboards:edit")
		? "query:sql"
		: "dashboards:edit"

/** The dashboard in edit mode, with the controls the editor carried. */
export const backHref = (props: WidgetEditorProps): string =>
	hrefOf(
		AppRoute.Dashboard({
			dashboardId: props.dashboardId,
			search: { ...pickDashboardControlParams(props.search), mode: "edit" },
		}),
	)

/** A Raw SQL or PromQL draft the editor writes instead of the builder's query set. */
export type EditedSource =
	| Readonly<{ kind: "rawSql"; draft: RawSqlDraft }>
	| Readonly<{ kind: "promql"; draft: PromqlDraft }>

const sourceDataSourceOf = (widget: Widget, source: EditedSource, state: EditorState): Widget["dataSource"] =>
	source.kind === "rawSql"
		? rawSqlDataSourceOf(widget, source.draft, state)
		: promqlDataSourceOf(widget, source.draft, state)

/** The picked tab's draft (or its staged copy), or null on the query builder. */
export const editedSourceOf = (model: Model, copy: "draft" | "staged"): EditedSource | null => {
	if (isPromqlSource(model) && model.promql !== null) return { kind: "promql", draft: model.promql[copy] }
	if (isSqlSource(model) && model.rawSql !== null) return { kind: "rawSql", draft: model.rawSql[copy] }
	return null
}

/** The widget Apply writes; with a `source`, the Raw SQL or PromQL source built for the picked type. */
export const editedWidget = (widget: Widget, state: EditorState, source: EditedSource | null): Widget => {
	const edited: Widget = {
		...widget,
		visualization: state.visualization,
		dataSource:
			source === null ? builderDataSourceOf(widget, state) : sourceDataSourceOf(widget, source, state),
		display: source === null ? buildDisplay(widget, state) : buildSqlDisplay(widget, state),
	}
	if (state.timeRange !== null) return { ...edited, timeRange: state.timeRange }
	// No override: the key goes, so the widget follows the dashboard again.
	const { timeRange: _dropped, ...followsDashboard } = edited
	return followsDashboard
}

/** The fields that shape the preview's request: they wait for Run preview. Every other field is live. */
const stagedFieldsOf = (staged: EditorState) => ({
	queries: staged.queries,
	keepsStoredSource: staged.keepsStoredSource,
	formulas: staged.formulas,
	comparisonMode: staged.comparisonMode,
	includePercentChange: staged.includePercentChange,
	statAggregate: staged.statAggregate,
	statValueField: staged.statValueField,
	tableLimit: staged.tableLimit,
	listDataSource: staged.listDataSource,
	listWhereClause: staged.listWhereClause,
	listLimit: staged.listLimit,
	listColumns: staged.listColumns,
	listRootOnly: staged.listRootOnly,
	paths: staged.paths,
})

/** FNV-1a over a string: a short, pure revision tag. */
const revisionOf = (text: string): string =>
	Arr.reduce(
		Array.from(text),
		2166136261,
		(hash, char) => Math.imul(hash ^ codeUnitAt(char, 0), 16777619) >>> 0,
	).toString(36)

/** The list builds its engine query fresh on each recompute, so each recompute is a new request. */
const listPreviewQueries = (
	queries: EditorState["queries"],
	state: EditorState,
	staged: EditorState,
	widget: Widget,
): EditorState["queries"] => {
	const [first, ...rest] = queries
	if (state.visualization !== "list" || first === undefined) return queries
	return [{ ...first, id: `${first.id}:${revisionOf(encodeJson([state, staged, widget]))}` }, ...rest]
}

/** The staged query fields under the live display, so presentation edits apply without Run preview. */
export const previewWidgetOf = (model: Model, widget: Widget | null): Widget | null => {
	if (widget === null || model.state === null || model.staged === null) return null
	const state = model.state
	const preview: EditorState = {
		...state,
		...stagedFieldsOf(model.staged),
		// The funnel's view and step labels are presentation; its steps stay staged.
		funnel: {
			...model.staged.funnel,
			variant: state.funnel.variant,
			showStepPercent: state.funnel.showStepPercent,
		},
		queries: listPreviewQueries(model.staged.queries, state, model.staged, widget),
		// A type switch releases the stored route, an edit undone restores it; a fixed query keeps it.
		keepsStoredSource: state.queryFixed || state.keepsStoredSource,
	}
	const source = editedSourceOf(model, "staged")
	return {
		...Struct.omit(widget, ["timeRange"]),
		...(state.timeRange != null && { timeRange: state.timeRange }),
		visualization: state.visualization,
		dataSource:
			source === null
				? builderDataSourceOf(widget, preview)
				: sourceDataSourceOf(widget, source, state),
		display: source === null ? buildDisplay(widget, preview) : buildSqlDisplay(widget, state),
	}
}
