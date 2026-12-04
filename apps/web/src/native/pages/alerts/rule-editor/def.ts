// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The rule editor's component: props, Model and reads, and what the steps read off them. */
import type { AlertQueryTiming } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Html } from "@effect/ui/html"
import { Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { isEvaluationChanged } from "./state"
import { previewPayload } from "../../../model/alerts/shared/preview"
import { AlertsCreateSearch } from "../../../../route/search"
import { nativePageProps } from "../../../context"
import { ListChatConnectors } from "../../../kit/destination-dialog/data"
import { RULE_CHART_TOKENS } from "../../../kit/RuleChart"
import { RulePreview } from "../../../queries/alerts-core"
import { AlertDestinationRows } from "../../../queries/alerts"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { AlertIncidentRows, AlertRuleRows, AlertRuleStateRows } from "../../../queries/overview"
import {
	dashboardsOf,
	ListEscalationChains,
	ListMetricOptions,
	ReadAutocompleteLookups,
	ReadMetricKeys,
	SourceDashboard,
} from "../../../queries/rule-editor"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { ListAlertFlows } from "../../../queries/alert-flows"
import { type RoutingFlows, routingFlowsOfRead } from "../../../model/alerts/flows/routed-by"
import { RuleEditorMessage as Msg } from "./messages"
import { RuleEditorModel } from "./model"
import { type EditorInputs, lookupDashboardId, lookupWindowOf, previewWindowOf } from "./state"

export const RuleEditorProps = nativePageProps({ search: AlertsCreateSearch })
export type RuleEditorProps = typeof RuleEditorProps.Type

export const RULES_LOAD_TIMEOUT_MS = 10_000

const answered = () => Msg.AnsweredReads()

export const RuleEditorDef = Html.component({
	name: "AlertRuleEditorPage",
	props: RuleEditorProps,
	model: RuleEditorModel,
	message: Msg,
	queries: {
		rules: {
			query: AlertRuleRows,
			args: ({ props }) => ({ orgId: props.context.orgId, loadTimeoutMs: RULES_LOAD_TIMEOUT_MS }),
			onChange: answered,
		},
		states: { query: AlertRuleStateRows, args: ({ props }) => ({ orgId: props.context.orgId }) },
		incidents: {
			query: AlertIncidentRows,
			args: ({ props }) => ({ orgId: props.context.orgId, loadTimeoutMs: RULES_LOAD_TIMEOUT_MS }),
		},
		destinations: {
			query: AlertDestinationRows,
			args: ({ props }) => ({ orgId: props.context.orgId }),
			onChange: answered,
		},
		dashboard: {
			query: SourceDashboard,
			args: ({ props }) => {
				const dashboardId = lookupDashboardId(props.search)
				return dashboardId === null ? undefined : { orgId: props.context.orgId, dashboardId }
			},
			onChange: answered,
		},
		// Self-hosted mode has no session and holds every permission.
		grants: {
			query: ReadSessionGrants,
			args: ({ props }) => (props.context.requiresSession ? { orgId: props.context.orgId } : undefined),
		},
		connectors: {
			query: ListChatConnectors,
			args: ({ props }) => ({ orgId: props.context.orgId }),
			onChange: (result) =>
				AsyncResult.isSuccess(result) && !result.waiting
					? Msg.AnsweredConnectors({ connectors: result.value })
					: undefined,
		},
		chains: { query: ListEscalationChains, args: ({ props }) => ({ orgId: props.context.orgId }) },
		// In the alertFlows rollout: a live flow that reads the rule notifies in its place.
		flows: {
			query: ListAlertFlows,
			args: ({ props }) => (props.context.hasAlertFlows ? { orgId: props.context.orgId } : undefined),
			onChange: () => Msg.AnsweredRoutingFlows(),
		},
		lookups: {
			query: ReadAutocompleteLookups,
			args: ({ props, model }) => {
				const window = lookupWindowOf(model, props.context.timeZone)
				return window === null ? undefined : { orgId: props.context.orgId, window }
			},
		},
		metricOptions: {
			query: ListMetricOptions,
			args: ({ props, model }) =>
				model.form?.queryBuilderDraft.dataSource === "metrics"
					? { orgId: props.context.orgId, search: model.metricSearch }
					: undefined,
		},
		metricKeys: {
			query: ReadMetricKeys,
			args: ({ props, model }) => {
				const draft = model.form?.queryBuilderDraft
				return draft === undefined || draft.dataSource !== "metrics" || draft.metricName === ""
					? undefined
					: {
							orgId: props.context.orgId,
							metricName: draft.metricName,
							metricType: draft.metricType,
						}
			},
		},
		preview: {
			query: RulePreview,
			args: ({ props, model }) => {
				const window = previewWindowOf(model, props.context.timeZone)
				if (window === null || model.form === null) return undefined
				return Option.getOrUndefined(
					Option.map(previewPayload(model.form, window), (payload) => ({
						orgId: props.context.orgId,
						payload,
					})),
				)
			},
			onChange: (result) => (AsyncResult.isSuccess(result) ? Msg.AnsweredPreview() : undefined),
		},
		// The saved rule's replay, once the draft evaluates differently; until then it is the draft's.
		savedPreview: {
			query: RulePreview,
			args: ({ props, model }) => {
				const window = previewWindowOf(model, props.context.timeZone)
				if (window === null || model.savedForm === null || !isEvaluationChanged(model))
					return undefined
				return Option.getOrUndefined(
					Option.map(previewPayload(model.savedForm, window), (payload) => ({
						orgId: props.context.orgId,
						payload,
					})),
				)
			},
		},
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: RULE_CHART_TOKENS }) },
	},
})

export type RuleEditorQueries = Parameters<Parameters<typeof RuleEditorDef.view>[0]>[0]["queries"]

type InputsSource = Readonly<{ props: RuleEditorProps; queries: RuleEditorQueries }>

const valueOf = <A, E>(result: AsyncResult.AsyncResult<A, E>): A | null =>
	AsyncResult.isSuccess(result) ? result.value : null

/** What the draft is built from, off the reads. */
export const inputsOf = ({ props, queries }: InputsSource): EditorInputs => {
	const rules = valueOf(queries.rules)
	const dashboard = valueOf(queries.dashboard)
	return {
		search: props.search,
		rules: rules !== null && rules._tag === "Rows" ? rules.rows : null,
		isRulesLoadFailed: rules !== null && rules._tag === "Unavailable",
		states: valueOf(queries.states),
		destinations: valueOf(queries.destinations),
		dashboards: dashboard !== null && dashboard._tag === "Found" ? dashboardsOf(dashboard) : null,
		isDashboardsLoadFailed: dashboard !== null && dashboard._tag === "Failed",
		routingFlows: routingFlowsOf({ props, queries }),
	}
}

/** The viewer's grants: all of them without a session, none before it answers. */
export const grantsOf = ({ props, queries }: InputsSource): ReadonlyArray<Policy.Permission> =>
	props.context.requiresSession ? (valueOf(queries.grants) ?? []) : Policy.allPermissions

/** The org's alert flows as read; none route a rule outside the `alertFlows` rollout. */
export const routingFlowsOf = ({ props, queries }: InputsSource): RoutingFlows | null =>
	routingFlowsOfRead(props.context.hasAlertFlows, queries.flows)

/** The timing of the draft's own preview: none while one loads, so nothing gates on an older query. */
export const timingOf = (queries: Pick<RuleEditorQueries, "preview">): AlertQueryTiming | null =>
	AsyncResult.isSuccess(queries.preview) && !queries.preview.waiting
		? (queries.preview.value.queryTiming ?? null)
		: null
