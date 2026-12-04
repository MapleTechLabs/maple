// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/alerts/flows/new` and `/alerts/flows/:flowId`: the alert flow canvas editor. */
import { Component } from "@effect/ui"
import { appRequestsLayer } from "../../../../app-requests"
import { onIslandEvents, reportBlocking, reportBreadcrumbs, reportRails } from "../../../../chrome"
import { CONTEXT_RAIL, NO_RAILS } from "../../../../outbox"
import { AlertDestinationRows } from "../../../../queries/alerts"
import { ListAlertFlowRuns, ListStatusPageTargets, RetrieveAlertFlow } from "../../../../queries/alert-flows"
import { AlertRuleRows } from "../../../../queries/overview"
import { ListEscalationChains } from "../../../../queries/rule-editor"
import { ReadSessionGrants } from "../../../../queries/session-grants"
import { FLOW_BREADCRUMBS, FlowEditorDef } from "./def"
import { flowEditorWriteLayers, FlowEditorMessage as Msg } from "./messages"
import type { FlowEditorModel } from "./model"
import { flowEditorInit, flowEditorUpdate } from "./update"
import { flowTitle, FlowEditorView, hasEditor, isBlocking } from "./view"

/** The page's reads and writes, without the app requests (the island and the lab add theirs). */
export const flowEditorDataLayers = [
	RetrieveAlertFlow.layer,
	ListAlertFlowRuns.layer,
	AlertRuleRows.layer,
	AlertDestinationRows.layer,
	ListEscalationChains.layer,
	ListStatusPageTargets.layer,
	ReadSessionGrants.layer,
	...flowEditorWriteLayers,
] as const

/** The page's init, update, subscriptions and view; tests and the lab make it again over a seeded Model. */
export const flowEditorImpl: Parameters<typeof FlowEditorDef.make>[0] = {
	init: flowEditorInit,
	update: flowEditorUpdate,
	subscriptions: ($) => [
		reportBreadcrumbs([...FLOW_BREADCRUMBS, { label: flowTitle($.model) }]),
		reportBlocking(isBlocking($)),
		reportRails(hasEditor($) ? CONTEXT_RAIL : NO_RAILS),
		onIslandEvents<Msg>({ blockedNavigation: (url) => Msg.BlockedNavigation({ url }) }),
	],
	view: (h, model) => FlowEditorView(h, { model, props: h.props, queries: h.queries }),
}

export const FlowEditorPageNoDeps = FlowEditorDef.make(flowEditorImpl)

/** The page entered with `seed` as its Model (a lab or test state); it runs no entry Commands. */
export const seededFlowEditorPage = (seed: FlowEditorModel) =>
	FlowEditorDef.make({ ...flowEditorImpl, init: ($) => $.set(seed) })

export const FlowEditorPage = FlowEditorPageNoDeps.pipe(
	Component.provide([...flowEditorDataLayers, ...appRequestsLayer]),
)
