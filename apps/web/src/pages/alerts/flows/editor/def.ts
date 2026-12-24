/** The alert flow editor's component: props, Model, reads, and the editor state built from them. */
import type { AlertFlowId } from "@maple/domain/http"
import type { V2AlertFlowRun } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { Html } from "effect/ui/html"
import { Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { AlertFlowNewSearch } from "../../../../route/search"
import { flowIdFromUrl, flowsHref } from "../../model/flows/data"
import { type EditorState, sameGraph } from "../../model/flows/editor-derive"
import type { BreadcrumbEntry } from "../../../../breadcrumb"
import { nativePageProps } from "../../../../context"
import { AlertDestinationLiveRows } from "../../../../queries/alerts"
import { ListAlertFlowRuns, ListStatusPageTargets, RetrieveAlertFlow } from "../../../../queries/alert-flows"
import { AlertRuleRows } from "../../../../queries/overview"
import type { LiveRows } from "../../../../queries/live"
import { ListEscalationChains } from "../../../../queries/rule-editor"
import { ReadSessionGrants } from "../../../../queries/session-grants"
import { FlowEditorMessage as Msg } from "./messages"
import { type Draft, type FailedList, FlowEditorModel } from "./model"
import { successValueOf as valueOf } from "../../../../queries/result"

/** `flowId` is the URL's raw id (`null` creates a flow); `search` seeds a new one. */
export const FlowEditorProps = nativePageProps({
	flowId: Schema.NullOr(Schema.String),
	search: AlertFlowNewSearch,
})
export type FlowEditorProps = typeof FlowEditorProps.Type

export const FLOW_BREADCRUMBS: ReadonlyArray<BreadcrumbEntry> = [
	{ label: "Alerts", href: "/alerts" },
	{ label: "Flows", href: flowsHref() },
]

/** The flow the route edits; `null` creates one, or names an id that does not decode (`isBadId`). */
export const editingIdOf = (props: FlowEditorProps): AlertFlowId | null =>
	props.flowId === null ? null : Option.getOrNull(flowIdFromUrl(props.flowId))

export const isBadIdOf = (props: FlowEditorProps): boolean =>
	props.flowId !== null && editingIdOf(props) === null

const ROWS_LOAD_TIMEOUT_MS = 10_000

export const FlowEditorDef = Html.component({
	name: "AlertFlowEditorPage",
	props: FlowEditorProps,
	model: FlowEditorModel,
	message: Msg,
	queries: {
		existing: {
			query: RetrieveAlertFlow,
			args: ({ props }) => {
				const flowId = editingIdOf(props)
				return flowId === null ? undefined : { orgId: props.context.orgId, flowId }
			},
			// The draft opens from the first settled read: a cached flow shown while it refetches may be stale.
			onChange: (result) =>
				AsyncResult.isSuccess(result) && !result.waiting
					? Msg.LoadedFlow({ flow: result.value })
					: undefined,
		},
		lastRun: {
			query: ListAlertFlowRuns,
			args: ({ props }) => {
				const flowId = editingIdOf(props)
				return flowId === null ? undefined : { orgId: props.context.orgId, flowId, limit: 1 }
			},
		},
		// Signal steps pick from these; a `fromRule` seed waits for them.
		rules: {
			query: AlertRuleRows,
			args: ({ props }) => ({ orgId: props.context.orgId, loadTimeoutMs: ROWS_LOAD_TIMEOUT_MS }),
			onChange: (result) => (AsyncResult.isSuccess(result) ? Msg.AnsweredRules() : undefined),
		},
		destinations: {
			query: AlertDestinationLiveRows,
			args: ({ props }) => ({ orgId: props.context.orgId, loadTimeoutMs: ROWS_LOAD_TIMEOUT_MS }),
		},
		chains: { query: ListEscalationChains, args: ({ props }) => ({ orgId: props.context.orgId }) },
		statusPages: { query: ListStatusPageTargets, args: ({ props }) => ({ orgId: props.context.orgId }) },
		// Self-hosted mode has no session and holds every permission.
		grants: {
			query: ReadSessionGrants,
			args: ({ props }) => (props.context.requiresSession ? { orgId: props.context.orgId } : undefined),
		},
	},
})

export type Queries = Parameters<Parameters<typeof FlowEditorDef.view>[0]>[0]["queries"]

export type Context = Readonly<{ model: FlowEditorModel; props: FlowEditorProps; queries: Queries }>

export { valueOf }

/** The synced rows, `null` until they arrive or when sync is unavailable. */
export const rowsOf = <A, E>(live: AsyncResult.AsyncResult<LiveRows<A>, E>): ReadonlyArray<A> | null => {
	const value = valueOf(live)
	return value !== null && value._tag === "Rows" ? value.rows : null
}

/** Sync gave up (it timed out or the collection failed): nothing waits for these rows any longer. */
export const isUnavailable = <A, E>(live: AsyncResult.AsyncResult<LiveRows<A>, E>): boolean => {
	const value = valueOf(live)
	return value !== null && value._tag === "Unavailable"
}

/** The newest run, `null` before it loads or when the flow has not run. */
export const lastRunOf = (lastRun: Queries["lastRun"]): V2AlertFlowRun | null => {
	const runs = valueOf(lastRun)
	return runs === null ? null : (runs[0] ?? null)
}

/** The picker lists that failed to load: they read as a failure with a retry, not as empty. */
export const failedListsOf = (queries: Queries): ReadonlyArray<FailedList> => [
	...(AsyncResult.isFailure(queries.chains) ? (["chains"] as const) : []),
	...(AsyncResult.isFailure(queries.statusPages) ? (["statusPages"] as const) : []),
	...(AsyncResult.isFailure(queries.lastRun) ? (["lastRun"] as const) : []),
]

/** The session answered; until then nothing says whether the viewer may edit. */
export const isSessionLoaded = (props: FlowEditorProps, grants: Queries["grants"]) =>
	!props.context.requiresSession || AsyncResult.isSuccess(grants)

export const grantsOf = (props: FlowEditorProps, grants: Queries["grants"]) =>
	!props.context.requiresSession ? Policy.allPermissions : (valueOf(grants) ?? [])

export const canManage = (props: FlowEditorProps, grants: Queries["grants"]) =>
	Policy.can(grantsOf(props, grants), "alerts:manage")

/** A new flow's create is out: the draft is locked, since the page it opens reads the saved flow. */
export const isCreatingOf = (model: FlowEditorModel, props: FlowEditorProps): boolean =>
	model.isSaving && editingIdOf(props) === null

/** The viewer may change flows and no create is out; every edit is refused otherwise. */
export const mayEditOf = ({ model, props, queries }: Context): boolean =>
	canManage(props, queries.grants) && !isCreatingOf(model, props)

/** The draft is still what the Save in flight sent. */
export const sameDraft = (model: FlowEditorModel, sent: Draft | null): boolean =>
	sent !== null &&
	model.name === sent.name &&
	model.mode === sent.mode &&
	model.enabled === sent.enabled &&
	sameGraph(model.graph, sent.graph)

/** The draft is open: an edited flow has been read, and no seed waits for its reads. */
export const isReadyOf = (model: FlowEditorModel): boolean => model.isOpened && !model.isSeedPending

/** The editor's draft and reads as the pure derivations take them. */
export const stateOf = ({ model, props, queries }: Context): EditorState => ({
	editingId: editingIdOf(props),
	saved: model.saved,
	name: model.name,
	mode: model.mode,
	enabled: model.enabled,
	graph: model.graph,
	layout: model.layout,
	isReady: isReadyOf(model),
	isSaving: model.isSaving,
	remote: model.remote,
	validationSeq: model.validationSeq,
	fieldErrors: model.fieldErrors,
	selectedId: model.selectedId,
	lastRun: lastRunOf(queries.lastRun),
	rules: rowsOf(queries.rules),
	destinations: rowsOf(queries.destinations),
	chains: valueOf(queries.chains),
})
