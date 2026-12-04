// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The rule editor's steps as plain functions over its Model and the reads that answered: the
 * update runs them, and the tests and lab fold them to seed a state.
 */
import type { AlertQueryTiming, AlertRuleDocument, DashboardDocument } from "@maple/domain/http"
import { pickDefaultDestination, ruleToFormState } from "@maple/web-data/alerts/form-utils"
import { switchSignalKind } from "@maple/web-data/alerts/rule-modes"
import {
	type AlertDestinationRow,
	type AlertRuleRow,
	type AlertRuleStateRow,
	buildRuleStatesByRuleId,
	rowsToAlertDestinationDocuments,
	rowsToAlertRuleDocuments,
	rowToAlertRuleDocument,
} from "@maple/web-data/collections/alerts"
import { Array as Arr, Option, String as Str } from "effect"
import { resolveWindow, type TimeWindow } from "../../../../data/time-range"
import { isFlowRouted, isProtectedDefault, previewIdentityKey } from "./derive"
import type { RoutingFlows } from "../../../model/alerts/flows/routed-by"
import { baseForm, decodeChartParam } from "./form"
import { fromFormState, type RuleForm } from "./form"
import * as F from "./form-steps"
import type { SignalKind } from "./form"
import type { Notice } from "./form"
import { missingCards, RULE_CARDS } from "./summary"
import {
	createWidgetAlertPrefill,
	resolveWidgetAlertPrefill,
} from "../../../model/alerts/shared/widget-prefill"
import { ALERT_TEMPLATES } from "../../../model/alerts/shared/templates"
import type { AlertsCreateSearch } from "../../../../route/search"
import type { RuleEditorModel as Model } from "./model"

/** What the draft is built from: the route and the lists that answered (`null` until then). */
export type EditorInputs = Readonly<{
	search: typeof AlertsCreateSearch.Type
	rules: ReadonlyArray<AlertRuleRow> | null
	/** The rules sync failed, or stalled before delivering any. */
	isRulesLoadFailed: boolean
	states: ReadonlyArray<AlertRuleStateRow> | null
	destinations: ReadonlyArray<AlertDestinationRow> | null
	/** The widget's dashboard for the id lookup, `null` until it answers. */
	dashboards: ReadonlyArray<DashboardDocument> | null
	isDashboardsLoadFailed: boolean
	/** The org's alert flows; `null` until read. */
	routingFlows: RoutingFlows | null
}>

type Initialization =
	| Readonly<{ _tag: "Loading" }>
	| Readonly<{ _tag: "Failed" }>
	| Readonly<{ _tag: "Unreadable" }>
	| Readonly<{
			_tag: "Ready"
			key: string
			form: RuleForm
			notices: ReadonlyArray<Notice>
			editingRule: AlertRuleDocument | null
			isShowingTemplates: boolean
	  }>

const ready = (
	key: string,
	form: RuleForm,
	notices: ReadonlyArray<Notice> = [],
	editingRule: AlertRuleDocument | null = null,
	isShowingTemplates = false,
): Initialization => ({ _tag: "Ready", key, form, notices, editingRule, isShowingTemplates })

const withDraftId = (form: RuleForm, id: string): RuleForm => ({
	...form,
	queryBuilderDraft: { ...form.queryBuilderDraft, id },
})

/** The rule being edited, from the live rows: `None` when no row has its id. */
export const editingRuleOf = (
	inputs: EditorInputs,
	ruleId: string,
): Option.Option<Option.Option<AlertRuleDocument>> =>
	Option.map(
		Arr.findFirst(inputs.rules ?? [], (candidate) => candidate.id === ruleId),
		(row) => rowToAlertRuleDocument(row, buildRuleStatesByRuleId(inputs.states ?? [])),
	)

const initialization = (inputs: EditorInputs, draftId: string): Initialization => {
	const search = inputs.search
	const base = baseForm(search.serviceName, draftId)
	if (search.ruleId !== undefined) {
		// Terminal: an edit must not silently turn into a create, so the page stops here.
		if (inputs.rules === null) return inputs.isRulesLoadFailed ? { _tag: "Failed" } : { _tag: "Loading" }
		const found = editingRuleOf(inputs, search.ruleId)
		// Terminal too: a rule a newer build saved must not open as a blank create that duplicates it.
		if (Option.exists(found, Option.isNone)) return { _tag: "Unreadable" }
		const rule = Option.getOrNull(Option.flatten(found))
		if (rule !== null) {
			const form = fromFormState(ruleToFormState(rule))
			return ready(
				`rule:${rule.id}`,
				rule.queryBuilderDraft === null ? withDraftId(form, draftId) : form,
				[],
				rule,
			)
		}
		return ready(`missing-rule:${search.ruleId}`, base, [
			{
				severity: "warning",
				message: "The alert rule could not be found. Starting from a blank alert.",
			},
		])
	}
	const chart = search.chart === undefined ? Option.none() : decodeChartParam(search.chart)
	if (Option.isSome(chart)) {
		const result = createWidgetAlertPrefill(chart.value.widget, base)
		return ready(
			`chart:${chart.value.dashboardId}:${chart.value.widget.id}`,
			fromFormState(result.form),
			result.notices,
		)
	}
	if (search.dashboardId !== undefined || search.widgetId !== undefined) {
		if (search.dashboardId === undefined || search.widgetId === undefined) {
			const result = resolveWidgetAlertPrefill({
				dashboards: [],
				dashboardId: search.dashboardId,
				widgetId: search.widgetId,
				base,
			})
			return ready(
				`missing-chart-source:${search.dashboardId ?? "dashboard"}:${search.widgetId ?? "widget"}`,
				fromFormState(result.form),
				result.notices,
			)
		}
		// No snapshot (an oversized one is dropped): the id lookup over the dashboards list.
		if (inputs.dashboards !== null) {
			const result = resolveWidgetAlertPrefill({
				dashboards: inputs.dashboards,
				dashboardId: search.dashboardId,
				widgetId: search.widgetId,
				base,
			})
			return ready(
				`dashboard:${search.dashboardId}:widget:${search.widgetId}`,
				fromFormState(result.form),
				result.notices,
			)
		}
		if (!inputs.isDashboardsLoadFailed) return { _tag: "Loading" }
		return ready(`dashboard-load-failed:${search.dashboardId}:${search.widgetId}`, base, [
			{ severity: "warning", message: "Couldn't load dashboards. Starting from a blank alert." },
		])
	}
	// "New rule → Anomaly rule" in the hub: the editor opens on the anomaly kind.
	if (search.template === "anomaly")
		return ready("new:anomaly", fromFormState(switchSignalKind(base, "anomaly").form))
	const template = Arr.findFirst(ALERT_TEMPLATES, (candidate) => candidate.id === search.template)
	if (Option.isSome(template))
		return ready(`new:template:${template.value.id}`, fromFormState(template.value.apply(base)))
	return ready(`new:${search.serviceName ?? "blank"}`, base, [], null, search.serviceName === undefined)
}

/** A widget link without its snapshot reads the dashboard it names. */
export const lookupDashboardId = (search: typeof AlertsCreateSearch.Type): string | null => {
	const { ruleId, dashboardId, widgetId, chart } = search
	if (ruleId !== undefined || dashboardId === undefined || widgetId === undefined) return null
	return chart !== undefined && Option.isSome(decodeChartParam(chart)) ? null : dashboardId
}

/** A new rule starts on the destination the org's rules use most, once both lists answered. */
export const applyDefaultDestination = (model: Model, inputs: EditorInputs): Model => {
	const destinations = rowsToAlertDestinationDocuments(inputs.destinations ?? [])
	if (
		model.isDefaultDestinationApplied ||
		model.form === null ||
		// Anomaly paging is opt-in: a new anomaly rule pages nobody until someone is picked.
		model.form.signalType === "anomaly" ||
		destinations.length === 0 ||
		inputs.rules === null
	)
		return model
	const states = buildRuleStatesByRuleId(inputs.states ?? [])
	const fallback = pickDefaultDestination(destinations, rowsToAlertRuleDocuments(inputs.rules, states))
	const form = model.form
	// A tier with a chain is routed already; it gets no default destination on top.
	const isApplied = fallback !== null && form.destinationIds.length === 0 && form.escalationChainId === null
	return {
		...model,
		isDefaultDestinationApplied: true,
		autoDestinationId: isApplied ? fallback : null,
		form: isApplied ? { ...form, destinationIds: [fallback] } : form,
	}
}

/** The draft, once its inputs answered: the form surface mounts with it. */
export const initialize = (model: Model, inputs: EditorInputs): Model => {
	if (model.form !== null || model.draftId === null) return model
	const draft = initialization(inputs, model.draftId)
	if (draft._tag === "Loading") return model
	if (draft._tag === "Failed" || draft._tag === "Unreadable") return { ...model, status: draft._tag }
	const form = draft.form
	const isEditing = draft.editingRule !== null
	const opened: Model = {
		...model,
		status: "Ready",
		draftKey: draft.key,
		form,
		savedForm: isEditing ? form : null,
		editingRuleId: draft.editingRule?.id ?? null,
		mountedForm: form,
		notices: draft.notices,
		isDefaultDestinationApplied: isEditing,
		isNotesOpen: Str.trim(form.notes).length > 0,
		isMessageTemplateOpen: form.notificationTitle.length > 0 || form.notificationBody.length > 0,
		isTemplatesOpen: draft.isShowingTemplates,
		isFlowRouted: isFlowRouted({
			routingFlows: inputs.routingFlows,
			editingRuleId: draft.editingRule?.id ?? null,
		}),
	}
	// A new rule opens every card; a saved one opens on its summaries, with any gap left open.
	const withCards: Model = {
		...opened,
		expandedCards: isEditing
			? missingCards(form, null, isProtectedDefault(opened), opened.isFlowRouted)
			: RULE_CARDS,
	}
	return applyDefaultDestination(withCards, inputs)
}

/** A list answered: the draft may now be known, and the default destination picked. */
export const followRows = (model: Model, inputs: EditorInputs): Model => {
	if (model.form === null) return initialize(model, inputs)
	// A newer build rewrote the open rule into something this one cannot read: saving the stale
	// form would write the old values back over it, so the editor stops as on open.
	if (
		model.editingRuleId !== null &&
		Option.exists(editingRuleOf(inputs, model.editingRuleId), Option.isNone)
	)
		return { ...model, form: null, status: "Unreadable" }
	return applyDefaultDestination(model, inputs)
}

/**
 * The flows read answered. A rule that turns out flow-routed before any edit closes Notify, which
 * opened only as missing; once edited, the cards stay as the viewer left them.
 */
export const followRouting = (model: Model, routingFlows: RoutingFlows | null): Model => {
	const routed = isFlowRouted({ routingFlows, editingRuleId: model.editingRuleId })
	if (routed === model.isFlowRouted) return model
	const isUnedited = model.form !== null && model.form === model.savedForm
	return {
		...model,
		isFlowRouted: routed,
		expandedCards:
			routed && isUnedited
				? Arr.filter(model.expandedCards, (card) => card !== "notify")
				: model.expandedCards,
	}
}

/** Marks a control as left (by element id), so it shows its error from now on. */
export const touched = (model: Model, id: string): Model =>
	model.touchedFields.includes(id) ? model : { ...model, touchedFields: [...model.touchedFields, id] }

/** Opens every card with a save blocker; it stays open once fixed, so it never closes under the cursor. */
export const withMissingCardsOpen = (model: Model, timing: AlertQueryTiming | null): Model =>
	model.form === null
		? model
		: {
				...model,
				expandedCards: Arr.union(
					model.expandedCards,
					missingCards(model.form, timing, isProtectedDefault(model), model.isFlowRouted),
				),
			}

/**
 * An edit to the draft. The current preview's timing still holds while the edit leaves what is
 * evaluated alone; a new evaluation has none until its own preview answers.
 */
export const editForm = (
	model: Model,
	timing: AlertQueryTiming | null,
	edit: (form: RuleForm) => RuleForm,
): Model => {
	if (model.form === null) return model
	const form = edit(model.form)
	const kept = previewIdentityKey(form) === previewIdentityKey(model.form) ? timing : null
	return withMissingCardsOpen({ ...model, form }, kept)
}

/** The mode switch: the filters carry over, and a destination the editor chose leaves an anomaly rule. */
export const switchKind = (model: Model, timing: AlertQueryTiming | null, kind: SignalKind): Model => {
	if (model.form === null || isProtectedDefault(model)) return model
	const moved = F.switchKind(model.form, kind)
	// Anomaly paging is opt-in: a destination the editor chose, not the user, does not carry over.
	const auto = model.autoDestinationId
	const form =
		kind === "anomaly" && auto !== null
			? F.updateTierIds(
					F.updateTierIds(moved.form, "warning", F.removeId(auto)),
					"critical",
					F.removeId(auto),
				)
			: moved.form
	return editForm(
		{ ...model, kindNotice: moved.notice, autoDestinationId: kind === "anomaly" ? null : auto },
		timing,
		() => form,
	)
}

/** Tags already in use across the org's rules, sorted. */
export const tagSuggestionsOf = (rows: ReadonlyArray<AlertRuleRow> | null): ReadonlyArray<string> =>
	[
		...new Set(
			Arr.flatMap(
				rowsToAlertRuleDocuments(rows ?? [], buildRuleStatesByRuleId([])),
				(rule) => rule.tags,
			),
		),
	].sort()

const AUTOCOMPLETE_PRESET = "24h"

const windowOf = (preset: string, nowMs: number, timeZone: string): TimeWindow | null =>
	nowMs === 0 ? null : resolveWindow({ preset, snap: true, timeZone }, nowMs)

/** The preview's lookback, once the clock is read. */
export const previewWindowOf = (model: Model, timeZone: string): TimeWindow | null =>
	windowOf(model.previewPreset, model.nowMs, timeZone)

/** The 24 hours the scope pickers and the where editor suggest from. */
export const lookupWindowOf = (model: Model, timeZone: string): TimeWindow | null =>
	windowOf(AUTOCOMPLETE_PRESET, model.nowMs, timeZone)

/** Whether the saved rule evaluates differently from the draft. */
export const isEvaluationChanged = (model: Pick<Model, "savedForm" | "form">): boolean =>
	model.savedForm !== null &&
	model.form !== null &&
	previewIdentityKey(model.savedForm) !== previewIdentityKey(model.form)
