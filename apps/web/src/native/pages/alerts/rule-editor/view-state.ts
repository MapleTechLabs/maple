// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** What the rule editor's views read: the Model, the draft, and the reads, gathered once per render. */
import type { AlertDestinationDocument, AlertQueryTiming } from "@maple/domain/http"
import type { V2ChatConnector, V2EscalationChain } from "@maple/domain/http/v2"
import type * as Policy from "@maple/domain/policy"
import type { Html } from "@effect/ui/html"
import { normalizeTimestampInput } from "@maple/ui/lib/timezone-format"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { type AlertRuleRow, rowsToAlertDestinationDocuments } from "@maple/web-data/collections/alerts"
import { Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { TimeWindow } from "../../../../data/time-range"
import { isFlowRouted, isProtectedDefault, saveIssues } from "./derive"
import type { RoutingFlows } from "../../../model/alerts/flows/routed-by"
import type { RuleForm } from "./form"
import { revealedInvalidFields } from "./summary"
import { previewIssue, previewPayload, type PreviewState } from "../../../model/alerts/shared/preview"
import type { AutocompleteSlots } from "../../../queries/rule-editor"
import { previewResultState } from "../shared-preview"
import {
	grantsOf,
	inputsOf,
	type RuleEditorProps,
	type RuleEditorQueries,
	routingFlowsOf,
	timingOf,
} from "./def"
import type { RuleEditorMessage } from "./messages"
import type { RuleEditorModel } from "./model"
import { previewWindowOf } from "./state"

export type H = Html.H<RuleEditorMessage>

export type EditorView = Readonly<{
	model: RuleEditorModel
	props: RuleEditorProps
	queries: RuleEditorQueries
	/** The live draft. */
	form: RuleForm
	grants: ReadonlyArray<Policy.Permission>
	timing: AlertQueryTiming | null
	isDefault: boolean
	/** The org's alert flows; `null` until read. */
	routingFlows: RoutingFlows | null
	/** A live alert flow reads the rule: the flow decides who hears about it. */
	isFlowRouted: boolean
	rules: ReadonlyArray<AlertRuleRow> | null
	/** The synced destinations, `null` until they arrive. */
	destinationRows: ReadonlyArray<AlertDestinationDocument> | null
	destinations: ReadonlyArray<AlertDestinationDocument>
	/** The org's chains; `null` until they answer, or after a failed read (`isChainsFailed`). */
	chains: ReadonlyArray<V2EscalationChain> | null
	isChainsFailed: boolean
	connectors: ReadonlyArray<V2ChatConnector>
	slots: AutocompleteSlots | null
	previewWindow: TimeWindow | null
	/** The preview window in epoch ms: the chart's domain. */
	windowMs: Readonly<{ min: number; max: number }>
	/** The fields that show their error, by element id. */
	invalid: ReadonlySet<string>
}>

const valueOf = <A, E>(result: AsyncResult.AsyncResult<A, E>): A | null =>
	AsyncResult.isSuccess(result) ? result.value : null

export const viewOf = (
	source: Readonly<{ props: RuleEditorProps; queries: RuleEditorQueries }>,
	model: RuleEditorModel,
	form: RuleForm,
): EditorView => {
	const { props, queries } = source
	const inputs = inputsOf(source)
	const timing = timingOf(queries)
	const isDefault = isProtectedDefault(model)
	const routingFlows = routingFlowsOf(source)
	const isRouted = isFlowRouted({ routingFlows, editingRuleId: model.editingRuleId })
	const destinationRows =
		inputs.destinations === null ? null : rowsToAlertDestinationDocuments(inputs.destinations)
	const previewWindow = previewWindowOf(model, props.context.timeZone)
	return {
		model,
		props,
		queries,
		form,
		grants: grantsOf(source),
		timing,
		isDefault,
		routingFlows,
		isFlowRouted: isRouted,
		rules: inputs.rules,
		destinationRows,
		destinations: destinationRows ?? [],
		chains: valueOf(queries.chains),
		isChainsFailed: AsyncResult.isFailure(queries.chains),
		connectors: valueOf(queries.connectors) ?? [],
		slots: valueOf(queries.lookups),
		previewWindow,
		windowMs:
			previewWindow === null
				? { min: 0, max: 0 }
				: {
						min: toEpochMs(normalizeTimestampInput(previewWindow.startTime)),
						max: toEpochMs(normalizeTimestampInput(previewWindow.endTime)),
					},
		invalid: new Set(
			revealedInvalidFields(
				saveIssues(form, timing, isDefault, isRouted),
				model.touchedFields,
				model.hasAttemptedSave,
			),
		),
	}
}

/** Whether the draft can be previewed at all: a window, and a query the preview can run. */
export const hasPreviewPayload = (v: EditorView, form: RuleForm): boolean =>
	v.previewWindow !== null && Option.isSome(previewPayload(form, v.previewWindow))

/** The draft's preview state. */
export const draftPreviewOf = (v: EditorView, form: RuleForm): PreviewState =>
	previewResultState(v.queries.preview, hasPreviewPayload(v, form), previewIssue(form))

/** The saved rule's replay: its own read once the draft evaluates differently. */
export const savedPreviewOf = (v: EditorView, saved: RuleForm): PreviewState =>
	previewResultState(v.queries.savedPreview, hasPreviewPayload(v, saved), previewIssue(saved))

/** The trace facets the scope pickers offer. */
export const facetsOf = (v: EditorView, field: string): ReadonlyArray<string> =>
	v.slots?.tracesFacets?.[field] ?? []

/** The edited rule's slowdown after query timeouts, which saving clears. */
export const slowedMinutesOf = (v: EditorView): number | null =>
	v.model.editingRuleId === null
		? null
		: Option.getOrNull(
				Option.flatMapNullishOr(
					Arr.findFirst(v.rules ?? [], (rule) => rule.id === v.model.editingRuleId),
					(rule) => rule.slowed_interval_minutes,
				),
			)
