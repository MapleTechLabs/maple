// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/alerts/rules/$ruleId`: one alert rule, its diagnosis, signal, checks and incident history. */
import { AlertRuleId } from "@maple/domain/http"
import { Component } from "@effect/ui"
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
import { ListAlertFlows, RefreshAlertFlows } from "../../../queries/alert-flows"
import { appRequestsLayer } from "../../../app-requests"
import { SaveSilence } from "../silence-dialog/messages"
import { ENTRY_MODEL, RuleModel } from "./model"
import { ruleInit, ruleSubscriptions, ruleUpdate } from "./update"
import { RulePageView } from "./view"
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
	ruleOfReads,
	windowFrom,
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
		// In the alertFlows rollout: a live flow that reads this rule notifies in its place.
		flows: {
			query: ListAlertFlows,
			args: ({ props }) => (props.context.hasAlertFlows ? { orgId: props.context.orgId } : undefined),
		},
		checks: {
			query: ListRuleChecks,
			args: ({ props, queries }) => {
				const window = windowFrom(queries.window)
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
				const rule = ruleOfReads(props.ruleId, queries.rules, queries.states)
				return Option.getOrUndefined(
					Option.map(payloadOf(rule, windowFrom(queries.window)), (payload) => ({
						orgId: props.context.orgId,
						payload,
					})),
				)
			},
		},
	},
})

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
	ListAlertFlows.layer,
	RefreshAlertFlows.layer,
] as const

/** The page's init, update, subscriptions and view; tests make it again over a seeded Model. */
export const rulePageImpl: Parameters<typeof RuleDef.make>[0] = {
	init: ruleInit,
	update: ruleUpdate,
	subscriptions: ruleSubscriptions,
	view: (h, model) => RulePageView(h, model),
}

export const RulePageNoDeps = RuleDef.make(rulePageImpl)

/** The page entered with `seed` over its entry Model (a lab, parity or test state). */
export const seededRulePage = (seed: Partial<RuleModel>) =>
	RuleDef.make({ ...rulePageImpl, init: ($) => $.set({ ...ENTRY_MODEL, ...seed }) })

export const RulePage = RulePageNoDeps.pipe(Component.provide([...ruleDataLayers, ...appRequestsLayer]))
