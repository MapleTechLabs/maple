// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/alerts/create`: a new rule, a template, a chart's prefill, or `?ruleId=` to edit one. */
import { Component } from "@effect/ui"
import { appRequestsLayer } from "../../../app-requests"
import { ListChatConnectors, RefreshChatConnectors } from "../../../kit/destination-dialog/data"
import { RulePreview } from "../../../queries/alerts-core"
import { AlertDestinationRows } from "../../../queries/alerts"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { AlertIncidentRows, AlertRuleRows, AlertRuleStateRows } from "../../../queries/overview"
import {
	ListEscalationChains,
	ListMetricOptions,
	ReadAutocompleteLookups,
	ReadMetricKeys,
	SourceDashboard,
} from "../../../queries/rule-editor"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { RuleEditorDef } from "./def"
import { ruleEditorWriteLayers } from "./messages"
import { ListAlertFlows, RefreshAlertFlows } from "../../../queries/alert-flows"
import { ENTRY_MODEL, type RuleEditorModel } from "./model"
import { ruleEditorInit, ruleEditorSubscriptions, ruleEditorUpdate } from "./update"
import { RuleEditorView } from "./view"

/** The page's reads and writes, without the app requests (the island and the lab add theirs). */
export const ruleEditorDataLayers = [
	AlertRuleRows.layer,
	AlertRuleStateRows.layer,
	AlertIncidentRows.layer,
	AlertDestinationRows.layer,
	SourceDashboard.layer,
	ReadSessionGrants.layer,
	ListChatConnectors.layer,
	RefreshChatConnectors.layer,
	ListEscalationChains.layer,
	ReadAutocompleteLookups.layer,
	ListMetricOptions.layer,
	ReadMetricKeys.layer,
	RulePreview.layer,
	LoadChartRuntime.layer,
	ReadThemeColors.layer,
	ListAlertFlows.layer,
	RefreshAlertFlows.layer,
	...ruleEditorWriteLayers,
] as const

/** The page's init, update, subscriptions and view; tests make it again over a seeded Model. */
export const ruleEditorImpl: Parameters<typeof RuleEditorDef.make>[0] = {
	init: ruleEditorInit,
	update: ruleEditorUpdate,
	subscriptions: ruleEditorSubscriptions,
	view: (h, model) => RuleEditorView(h, model),
}

export const RuleEditorPageNoDeps = RuleEditorDef.make(ruleEditorImpl)

/** The page entered with `seed` over its entry Model (a lab, parity or test state). */
export const seededRuleEditorPage = (seed: Partial<RuleEditorModel>) =>
	RuleEditorDef.make({ ...ruleEditorImpl, init: ($) => $.set({ ...ENTRY_MODEL, ...seed }) })

export const RuleEditorPage = RuleEditorPageNoDeps.pipe(
	Component.provide([...ruleEditorDataLayers, ...appRequestsLayer]),
)
