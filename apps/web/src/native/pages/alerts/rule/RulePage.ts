// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/alerts/rules/$ruleId`: one alert rule, its diagnosis, signal, checks and incident history. */
import { AlertRuleId } from "@maple/domain/http"
import { Html } from "@effect/ui/html"
import { Option } from "effect"
import { AlertRuleSearch } from "../../../../route/search"
import { RULE_CHART_TOKENS } from "../../../kit/RuleChart"
import { nativePageProps } from "../../../context"
import { ListRecentDeliveries, ListRuleChecks, ResolveRuleWindow } from "../../../queries/alert-rule"
import { ListActiveSilences, RulePreview } from "../../../queries/alerts-core"
import { AlertDestinationRows } from "../../../queries/alerts"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { AlertIncidentRows, AlertRuleRows, AlertRuleStateRows } from "../../../queries/overview"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { SaveSilence } from "../silence-dialog/messages"
import { RuleModel } from "./model"
import {
	FetchBucketChecks,
	LoadMoreChecks,
	OpenRuleInvestigation,
	RefreshRule,
	RuleMessage as Msg,
	ToggleRuleEnabled,
} from "./messages"
import {
	DEFAULT_PRESET,
	INCIDENTS_LOAD_TIMEOUT_MS,
	isoOf,
	payloadOf,
	RULES_LOAD_TIMEOUT_MS,
	stateOf,
} from "./state"

export const RuleProps = nativePageProps({ ruleId: AlertRuleId, search: AlertRuleSearch })
export type RuleProps = typeof RuleProps.Type

export const RuleDef = Html.component({
	name: "AlertRulePage",
	props: RuleProps,
	model: RuleModel,
	message: Msg,
	queries: {
		window: {
			query: ResolveRuleWindow,
			args: ({ props, model }) => ({
				startTime: props.search.startTime,
				endTime: props.search.endTime,
				preset: props.search.timePreset ?? DEFAULT_PRESET,
				timeZone: props.context.timeZone,
				refreshVersion: model.refreshVersion,
			}),
			onChange: () => Msg.ChangedWindow(),
		},
		rules: {
			query: AlertRuleRows,
			args: ({ props }) => ({ orgId: props.context.orgId, loadTimeoutMs: RULES_LOAD_TIMEOUT_MS }),
		},
		incidents: {
			query: AlertIncidentRows,
			args: ({ props }) => ({ orgId: props.context.orgId, loadTimeoutMs: INCIDENTS_LOAD_TIMEOUT_MS }),
		},
		states: { query: AlertRuleStateRows, args: ({ props }) => ({ orgId: props.context.orgId }) },
		destinations: { query: AlertDestinationRows, args: ({ props }) => ({ orgId: props.context.orgId }) },
		// Self-hosted mode has no session and holds every permission.
		grants: {
			query: ReadSessionGrants,
			args: ({ props }) => (props.context.requiresSession ? { orgId: props.context.orgId } : undefined),
		},
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: RULE_CHART_TOKENS }) },
		silences: { query: ListActiveSilences, args: ({ props }) => ({ orgId: props.context.orgId }) },
		deliveries: { query: ListRecentDeliveries, args: ({ props }) => ({ orgId: props.context.orgId }) },
		checks: {
			query: ListRuleChecks,
			args: ({ props, queries }) => {
				const window = stateOf({ props, queries }).window
				return window === null
					? undefined
					: {
							orgId: props.context.orgId,
							ruleId: props.ruleId,
							since: isoOf(window.startTime),
							until: isoOf(window.endTime),
						}
			},
		},
		preview: {
			query: RulePreview,
			args: ({ props, queries }) => {
				const state = stateOf({ props, queries })
				return Option.getOrUndefined(
					Option.map(payloadOf(state.rule, state.window), (payload) => ({
						orgId: props.context.orgId,
						payload,
					})),
				)
			},
		},
	},
})

export type RuleQueries = Parameters<Parameters<typeof RuleDef.view>[0]>[0]["queries"]

/** The page's reads and writes, without the app requests (the island and the lab add theirs). */
export const ruleDataLayers = [
	ResolveRuleWindow.layer,
	AlertRuleRows.layer,
	AlertIncidentRows.layer,
	AlertRuleStateRows.layer,
	AlertDestinationRows.layer,
	ReadSessionGrants.layer,
	LoadChartRuntime.layer,
	ReadThemeColors.layer,
	ListActiveSilences.layer,
	ListRecentDeliveries.layer,
	ListRuleChecks.layer,
	RulePreview.layer,
	RefreshRule.layer,
	FetchBucketChecks.layer,
	LoadMoreChecks.layer,
	ToggleRuleEnabled.layer,
	OpenRuleInvestigation.layer,
	SaveSilence.layer,
] as const
