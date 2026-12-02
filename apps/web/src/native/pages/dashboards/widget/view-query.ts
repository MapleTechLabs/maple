// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The query editor under the preview: the source tabs, then the query panels, SQL, PromQL or a note's body. */
import type { View } from "@effect/ui"
import * as Policy from "@maple/domain/policy"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { Checkbox } from "@maple/views/kit/Checkbox"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { FieldErrorText } from "@maple/views/kit/Field"
import { Input } from "@maple/views/kit/Input"
import { HStack } from "@maple/views/kit/Stack"
import { TabsView } from "@maple/views/kit/Tabs"
import { Textarea } from "@maple/views/kit/Textarea"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import { toPanelType } from "../../../../page/dashboards/kit/chart-registry"
import type { EditorState, FormulaDraft, QueryDraft } from "../../../../page/dashboards/widget/editor-state"
import {
	isNote,
	isProductEventsFunnel,
	queryCapabilitiesOf,
	validationErrorOf,
} from "../../../../page/dashboards/widget/lowering"
import { metricKeysOf } from "../../../../page/kit/query-builder/where-values"
import { denialTooltip } from "../../../../page/kit/session-grants"
import { FormulaBadge } from "../../../kit/FormulaBadge"
import { QueryPanel } from "../../../kit/query-panel/QueryPanel"
import {
	autoIntervalLabel,
	autocompleteWindowOf,
	isPromqlSource,
	isSqlSource,
	showsSourceToggle,
} from "./data"
import type { EditorH, EditorR, EditorView } from "./editor"
import { WidgetEditorMessage as Msg } from "./messages"
import { productPanel } from "./view-product"
import { sourceEditor } from "./view-source"
import { baseValuesOf } from "./where-inputs"

type Content = View.Content<Msg, EditorR>

const queryPanel = (h: EditorH, v: EditorView, query: QueryDraft, index: number, canRemove: boolean) =>
	QueryPanel(h, {
		key: `widget-editor-query-${query.id}`,
		props: {
			query,
			index,
			canRemove,
			intervalPlaceholder: autoIntervalLabel(v.model, v.timeZone),
			hasHeaderActions: true,
			hasVisibilityToggle: true,
			metricOptions: v.metricOptions,
			metricSearch: v.model.metricSearch,
			breakdownKeys: metricKeysOf(v.metricKeys, query) ?? { attributes: [], resources: [] },
			values: baseValuesOf(v, query),
			window: autocompleteWindowOf(v.model, v.timeZone),
		},
		onEmit: (event) =>
			event._tag === "ChangedQuery"
				? Msg.ChangedQuery({ queryId: query.id, change: event.change })
				: event._tag === "PickedMetric"
					? Msg.PickedMetric({ queryId: query.id, value: event.value })
					: event._tag === "ChangedMetricSearch"
						? Msg.ChangedMetricSearch({ search: event.search })
						: event._tag === "ClickedClone"
							? Msg.ClickedCloneQuery({ queryId: query.id })
							: Msg.ClickedRemoveQuery({ queryId: query.id }),
	})

const formulaInput = (h: EditorH, formula: FormulaDraft, field: "expression" | "legend") =>
	Input(h, {
		id: `formula-${field}-${formula.id}`,
		className: field === "expression" ? "font-mono flex-1" : "w-48",
	})
		.attrs({
			value: field === "expression" ? formula.expression : formula.legend,
			placeholder: field === "expression" ? "A / B, (A + B) / 2" : "Legend",
		})
		.on("input", ({ value }) => Msg.ChangedFormulaText({ formulaId: formula.id, field, value }))

const formulaPanel = (h: EditorH, formula: FormulaDraft) =>
	h.div.class("border border-dashed border-l-2 border-l-chart-3 p-3 space-y-2").children(
		HStack(h, { gap: "2", justify: "between" }).children(
			HStack(h, { gap: "2" }).children(
				Checkbox(h, {
					id: `formula-visible-${formula.id}-root`,
					inputId: `formula-visible-${formula.id}`,
					isChecked: !formula.hidden,
					onToggle: Msg.ToggledFormulaVisible({ formulaId: formula.id }),
				}),
				FormulaBadge(h, formula.name),
			),
			Button(h, { variant: "ghost", size: "xs" }, ["Remove"]).on(
				"click",
				Msg.ClickedRemoveFormula({ formulaId: formula.id }),
			),
		),
		HStack(h, { gap: "2" }).children(
			formulaInput(h, formula, "expression"),
			formulaInput(h, formula, "legend"),
		),
	)

const SOURCE_MODES = ["builder", "rawSql", "promql"]

/** Raw SQL runs as the org on every read of the board, so writing it needs `query:sql`. */
const lockedSourceReason = (v: EditorView, value: string): string | undefined =>
	value === "rawSql" && !Policy.can(v.grants, "query:sql") ? denialTooltip("query:sql") : undefined

const sourceToggle = (h: EditorH, v: EditorView) =>
	HStack(h, { gap: "3" }).children(
		Eyebrow(h, {}, ["Source"]),
		TabsView(h, {
			key: "widget-editor-source",
			idBase: 0,
			values: SOURCE_MODES,
			selected: v.model.sourceMode,
			labels: ["Query builder", "Raw SQL", "PromQL"],
			panel: () => undefined,
			lockedReason: (value) => lockedSourceReason(v, value),
			onSelect: (mode) => Msg.ChangedSourceMode({ mode }),
		}),
	)

const MARKDOWN_PLACEHOLDER = "## Runbook\n\n- Check the error rate panel first\n- Escalate to #oncall"

/** The note's body; the preview follows as you type. */
const markdownEditor = (h: EditorH, content: string) =>
	h.div.class("space-y-2").children(
		HStack(h, { align: "baseline", justify: "between" }).children(
			Eyebrow(h, { as: "p" }, ["Content"]),
			Typography(h, { size: "2xs", tone: "muted", as: "p" }).children(
				"Markdown: ",
				h.code.children("# heading"),
				", ",
				h.code.children("**bold**"),
				", ",
				h.code.children("- list"),
				",",
				" ",
				h.code.children("[link](url)"),
			),
		),
		Textarea(h, {
			id: "widget-editor-markdown",
			className: "min-h-56 font-mono text-xs leading-relaxed",
		})
			.value(content)
			.attrs({ placeholder: MARKDOWN_PLACEHOLDER, spellcheck: "true" })
			.on("input", ({ value }) => Msg.ChangedMarkdown({ value })),
	)

/** Applies the staged query and display edits (row limit, aggregate) to the preview. */
export const runPreviewButton = (h: EditorH, isDisabled: boolean) =>
	Button(h, { size: "sm", isDisabled }, ["Run preview"]).on("click", Msg.ClickedRunPreview())

/** A preset whose query has no builder equivalent: it stays as stored, only its display edits. */
const fixedQueryNote = (h: EditorH) =>
	Alert(h, { variant: "info", size: "sm", role: "status" }).children(
		AlertTitle(h).children("This preset's query can't be edited"),
		AlertDescription(h).children(
			"Change its display options here, or recreate it from the query builder or Raw SQL.",
		),
	)

const joinedNames = (state: EditorState): string =>
	Arr.join(
		[
			...Arr.map(state.queries, (query) => query.name),
			...Arr.map(state.formulas, (formula) => formula.name),
		],
		", ",
	)

/** The query panels, formula panels and the toolbar under them. */
const queryPanels = (h: EditorH, v: EditorView, state: EditorState): ReadonlyArray<Content> => [
	h.div
		.class("space-y-3")
		.children(
			Arr.map(state.queries, (query, index) =>
				queryPanel(h, v, query, index, state.queries.length > 1),
			),
		),
	...(state.formulas.length === 0
		? []
		: [
				h.div
					.class("space-y-3")
					.children(Arr.map(state.formulas, (formula) => formulaPanel(h, formula))),
			]),
	HStack(h, { gap: "3", wrap: true }).children(
		Button(h, { variant: "outline", size: "sm" }, ["+ Query"]).on("click", Msg.ClickedAddQuery()),
		queryCapabilitiesOf(state).formulas &&
			Button(h, { variant: "outline", size: "sm" }, ["+ Formula"]).on("click", Msg.ClickedAddFormula()),
		runPreviewButton(h, validationErrorOf(state) !== null),
		Typography(h, { size: "2xs", tone: "muted", className: "ml-auto" }).children(joinedNames(state)),
	),
]

const builderEditor = (h: EditorH, v: EditorView, state: EditorState): ReadonlyArray<Content> => {
	const error = validationErrorOf(state)
	const panel = toPanelType(state.visualization, state.chartId)
	const product = panel === "list" || panel === "paths" || isProductEventsFunnel(state)
	return [
		...(error === null ? [] : [FieldErrorText(h, { className: "font-medium" }).children(error)]),
		...(product
			? productPanel(h, v, state)
			: state.queryFixed
				? [fixedQueryNote(h), runPreviewButton(h, false)]
				: queryPanels(h, v, state)),
	]
}

export const queryEditor = (h: EditorH, v: EditorView) => {
	const state = v.state
	const model = v.model
	// A note has neither a query nor SQL: its body editor replaces both.
	const body: ReadonlyArray<Content> = isNote(state)
		? [markdownEditor(h, state.markdownContent)]
		: isPromqlSource(model) || isSqlSource(model)
			? sourceEditor(h, v)
			: builderEditor(h, v, state)
	return h.div
		.class("p-6 space-y-6")
		.on("focusin", () => Msg.FocusedQueryEditor())
		.children(...(showsSourceToggle(state) ? [sourceToggle(h, v)] : []), ...body)
}
