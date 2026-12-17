// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The engineers' Overview on fixture data, for its tests and lab entry: no API, no writes. */
import type { V2AnomalyServiceCount } from "@maple/domain/http/v2"
import { Component } from "effect/ui"
import type { FixedMetricRow } from "@maple/views/charts/chart-spec"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import type { SignalPresences } from "@maple/views/data/signal-presence"
import { Number as Num, Array as Arr, Effect, Layer, Result, Stream, String as Str } from "effect"
import { incidentRow, ruleRow } from "../../kit/alert-test-rows"
import { TEST_TRACE_SERVICE } from "../../kit/own-services"
import type { HealthIncident } from "../../kit/service-health"
import { DEFAULT_QUICK_START_STATE, type QuickStartState } from "../onboarding/model/quick-start-state"
import {
	AgentMessage,
	LoadAgentRun,
	MintHandoff,
	ResolveArm,
	TrackAgentEvent,
} from "../onboarding/quick-start/agent-messages"

import { ReadHome, RecentAgentSessions } from "../../queries/overview-home"
import { ListCostSources, GetCostTimeseries, GetCostTotals } from "../../queries/cost-page"
import { ListCostBudgets } from "../../queries/cost"
import { GithubStatus } from "../../queries/integrations"
import { GetCodeReviewAnalytics, ListCodeReviewReviews, GetPrReviewSettings } from "../../queries/code-review"
import { ReadInfraSource } from "../../queries/infra-overview"
import { ListDeployments } from "../../queries/deployments"
import { ListTopErrors } from "../../queries/analyst-home"
import { GetAnalyticsSummary } from "../../queries/analytics"
import { AUTO, type HomeState } from "../../data/overview-layout"
import { NO_INTEGRATIONS_CONNECTED } from "../../data/infra-surfaces"
import { buildRows } from "../../lab/agent-sessions-rows"
import { deploymentsList } from "../../lab/deployments-fixture"
import { SUMMARY } from "../analytics/fixture-data"
import { EMPTY_SETTINGS } from "../code-review/settings/states"
import { TOP_ERRORS } from "./analyst-fixture-data"
import { LAB_SOURCES, labTimeseries, labTotals } from "../../lab/cost-fixture"
import { GITHUB, GITHUB_NOT_CONNECTED, ANALYTICS } from "../code-review/fixture-data"
import { REVIEWS } from "../code-review/pull-requests/states"
import { READINGS, PRESENT as INFRA_PRESENT } from "../infra/overview/fixture-data"
import type { SourceId, SourceReading } from "../infra/overview/sources"
import {
	appRequestsLayer,
	Navigate,
	ShowToast,
	ReadInfraSurfaces,
	RefreshInfraSurfaces,
} from "../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../context"
import { Inbox, Outbox } from "../../outbox"
import {
	AlertIncidentRows,
	AlertRuleRows,
	AlertRuleStateRows,
	GetHealthSnapshot,
	GetLogVolume,
	GetOverviewFacets,
	GetOverviewSeries,
	GetOverviewUsage,
	GetSetupServices,
	GetThroughputRefinement,
	ListOpenAnomalies,
	ReadOverviewEntry,
	ReadOverviewPresence,
	ReadQuickStart,
	ReadSetupKeys,
	ResolveOverviewClock,
} from "../../queries/overview"
import {
	DEFAULT_HINT,
	type HealthSnapshot,
	type OverviewFacets,
	type OverviewPoint,
	type RefinementPoint,
	type Usage,
} from "./data"
import {
	ABSENT,
	ANOMALIES,
	ANOMALY_ONLY,
	FACETS,
	FIRING,
	LOG_SERIES,
	MANY_FIRING,
	OVERVIEW_NOW,
	OVERVIEW_TIME_ZONE,
	PRESENT,
	REFINEMENT,
	RULE_IDS,
	SAMPLED_SERIES,
	SERIES,
	SETUP_KEYS,
	SNAPSHOT,
	USAGE,
} from "./fixture-data"
import {
	SaveLayout,
	TrackOverview,
	SendOverviewTestTrace,
	OverviewMessage,
	RefreshOverview,
	RetryOverviewReads,
	SaveSetupState,
} from "./messages"
import { OperatorOverviewNoDeps } from "./OperatorOverview"
import type { Search } from "./derive"

/** A read's answer; `null` never answers (the page still loading it). */
export type Answer<A> = Result.Result<A, LoadFailure> | null
const ok = <A>(value: A): Answer<A> => Result.succeed(value)
const fail = (failure: LoadFailure): Answer<never> => Result.fail(failure)

export type SetupAnswers = Readonly<{
	state: QuickStartState
	keys: "pending" | "failed" | "member" | "engineer"
	services: Answer<ReadonlyArray<string>>
}>

/** Each read's answer; a read left out never answers. */
export type OverviewAnswers = Readonly<{
	home?: HomeState
	/** No billing source and no GitHub connection: the sections to set up. */
	isUnconnected?: boolean
	/** The billing sources and GitHub never answer, so the suggested cards cannot be ranked. */
	isProbing?: boolean
	/** The billing sources, when neither the synced set nor none. */
	costSources?: typeof LAB_SOURCES.synced
	/** The infrastructure sources that answer; one left out could not be checked. */
	infraReadings?: Partial<Record<SourceId, SourceReading>>
	/** The infrastructure surfaces reporting; left out, hosts, containers and pods. */
	infraPresence?: typeof INFRA_PRESENT
	facets?: Answer<OverviewFacets>
	snapshot?: Answer<ReadonlyArray<HealthSnapshot>>
	anomalies?: Answer<ReadonlyArray<V2AnomalyServiceCount>>
	usage?: Answer<Usage>
	series?: Answer<ReadonlyArray<OverviewPoint>>
	logs?: Answer<ReadonlyArray<FixedMetricRow>>
	refinement?: Answer<ReadonlyArray<RefinementPoint>>
	/** `"failed"`: the live sync failed or stalled. */
	incidents?: ReadonlyArray<HealthIncident> | "failed" | null
	rules?: ReadonlyArray<string> | "failed" | null
	/** `"failed"`: the presence read failed. */
	presence?: SignalPresences | "failed" | null
	/** The setup card's reads; set, the page runs in Clerk mode. */
	setup?: SetupAnswers | null
}>

const answered = <A>(answer: Answer<A> | undefined): Effect.Effect<A, LoadFailure> =>
	answer === null || answer === undefined ? Effect.never : Effect.fromResult(answer)

const facetsResponse = (facets: OverviewFacets) => ({
	data: {
		environments: Arr.map(facets.environments, (name) => ({ name, count: 1 })),
		namespaces: [],
		commitShas: [],
		services: Arr.map(facets.services, (name) => ({ name, count: 1 })),
	},
})

/** The live incidents as the collection holds them, one row per incident. */
const incidentRows = (incidents: ReadonlyArray<HealthIncident>) =>
	Arr.map(incidents, (incident, index) =>
		incidentRow({
			id: `0199a003-0000-7000-8000-0000000001${Str.padStart(2, "0")(String(index))}`,
			rule_id: incident.ruleId,
			rule_name: incident.ruleName,
			incident_key: `${incident.ruleId}:${incident.groupKey ?? "all"}`,
			dedupe_key: `${incident.ruleId}:${incident.groupKey ?? "all"}`,
			group_key: incident.groupKey ?? "",
			status: incident.status,
			severity: incident.severity,
			signal_type: incident.signalType,
		}),
	)

const live = <A>(rows: ReadonlyArray<A> | "failed" | null | undefined) =>
	rows === null || rows === undefined
		? Stream.never
		: rows === "failed"
			? Stream.make({ _tag: "Unavailable" } as const)
			: Stream.make({ _tag: "Rows", rows } as const)

const SETUP_KEY_ANSWERS = {
	pending: Effect.never,
	failed: Effect.succeed({ _tag: "Failed" } as const),
	member: Effect.succeed({ _tag: "Ready", publicKey: SETUP_KEYS.publicKey, privateKey: null } as const),
	engineer: Effect.succeed({ _tag: "Ready", ...SETUP_KEYS } as const),
} as const

/** The page's reads answered as given, its writes dropped. */
const fixtureData = (answers: OverviewAnswers) => {
	const setup = answers.setup ?? null
	const readings: Partial<Record<SourceId, SourceReading>> = answers.infraReadings ?? READINGS
	const period = { days: 14, filters: undefined }
	return Layer.mergeAll(
		ReadHome.toLayer(({ key }) =>
			Effect.succeed({ key, state: answers.home ?? { layout: AUTO, visits: [] } }),
		),
		RecentAgentSessions.toLayer(() => Effect.succeed(Arr.take(buildRows(OVERVIEW_NOW), 4))),
		ListCostSources.toLayer(() =>
			answers.isProbing
				? Effect.never
				: Effect.succeed(
						answers.costSources ??
							(answers.isUnconnected ? LAB_SOURCES.none : LAB_SOURCES.synced),
					),
		),
		GetCostTimeseries.toLayer(() =>
			Effect.succeed({
				key: "0:provider",
				value: labTimeseries({ ...period, limit: 3, groupBy: "provider" }),
			}),
		),
		GetCostTotals.toLayer(() => Effect.succeed({ key: "0:", value: labTotals(period) })),
		ListCostBudgets.toLayer(() => Effect.succeed({ budgets: [] })),
		GithubStatus.toLayer(() =>
			answers.isProbing
				? Effect.never
				: Effect.succeed(answers.isUnconnected ? GITHUB_NOT_CONNECTED : GITHUB),
		),
		GetCodeReviewAnalytics.toLayer(() => Effect.succeed(ANALYTICS)),
		ListCodeReviewReviews.toLayer(() =>
			Effect.succeed({ ...REVIEWS, reviews: Arr.take(REVIEWS.reviews, 3) }),
		),
		GetPrReviewSettings.toLayer(() => Effect.succeed(EMPTY_SETTINGS)),
		ReadInfraSource.toLayer(({ source }) => Effect.succeed(readings[source] ?? { summary: null })),
		ListDeployments.toLayer(() => Effect.succeed(deploymentsList)),
		ListTopErrors.toLayer(() => Effect.succeed(TOP_ERRORS)),
		GetAnalyticsSummary.toLayer(() => Effect.succeed(SUMMARY)),
		SaveLayout.toLayer(() => Effect.succeed(OverviewMessage.StoredLayout({ ok: true }))),
		TrackOverview.toLayer(() => Effect.void),
		ReadOverviewEntry.toLayer(() => Effect.succeed({ nowMs: OVERVIEW_NOW, hint: DEFAULT_HINT })),
		ResolveOverviewClock.toLayer(() => Effect.succeed(OVERVIEW_NOW)),
		GetOverviewFacets.toLayer(() => Effect.map(answered(answers.facets), facetsResponse)),
		ListOpenAnomalies.toLayer(() => answered(answers.anomalies)),
		GetOverviewUsage.toLayer(() => answered(answers.usage)),
		GetHealthSnapshot.toLayer(() => answered(answers.snapshot)),
		GetOverviewSeries.toLayer(() => answered(answers.series)),
		GetLogVolume.toLayer(() => answered(answers.logs)),
		GetThroughputRefinement.toLayer(() => answered(answers.refinement)),
		AlertIncidentRows.toLayer(() =>
			live(
				answers.incidents === "failed" || answers.incidents == null
					? answers.incidents
					: incidentRows(answers.incidents),
			),
		),
		AlertRuleRows.toLayer(() =>
			live(
				answers.rules === "failed" || answers.rules == null
					? answers.rules
					: Arr.map(answers.rules, (id, index) =>
							ruleRow(Num.increment(index), { id, enabled: true }),
						),
			),
		),
		AlertRuleStateRows.toLayer(() => Stream.never),
		ReadOverviewPresence.toLayer(() =>
			answers.presence === null || answers.presence === undefined
				? Effect.never
				: answers.presence === "failed"
					? Effect.fail(toLoadFailure("boom"))
					: Effect.succeed(answers.presence),
		),
		ReadQuickStart.toLayer(() => (setup === null ? Effect.never : Effect.succeed(setup.state))),
		ReadSetupKeys.toLayer(() => (setup === null ? Effect.never : SETUP_KEY_ANSWERS[setup.keys])),
		GetSetupServices.toLayer(() =>
			setup === null
				? Effect.never
				: Effect.map(answered(setup.services), (names) =>
						Arr.map(names, (serviceName) => ({ serviceName, spanCount: 10 })),
					),
		),
		RefreshOverview.toLayer(() => Effect.void),
		RetryOverviewReads.toLayer(() => Effect.void),
		SaveSetupState.toLayer(() => Effect.succeed(OverviewMessage.CompletedSaveSetupState())),
		SendOverviewTestTrace.toLayer(() => Effect.never),
		ResolveArm.toLayer(() => Effect.succeed(AgentMessage.ResolvedArm({ arm: "handoff" }))),
		MintHandoff.toLayer(() => Effect.never),
		LoadAgentRun.toLayer(() => Effect.succeed(AgentMessage.SucceededLoadRun({ run: null }))),
		TrackAgentEvent.toLayer(() => Effect.succeed(AgentMessage.CompletedTrack())),
	)
}

/** Every service the page needs, app requests dropped: no root to answer them. */
export const overviewFixtureLayer = (answers: OverviewAnswers) =>
	Layer.mergeAll(
		fixtureData(answers),
		ReadInfraSurfaces.toLayer(() => Effect.void),
		RefreshInfraSurfaces.toLayer(() => Effect.void),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		Outbox.silent,
		Inbox.empty,
	)

/** The page's props in `orgId` at UTC on a desktop viewport; Clerk mode when the setup card has answers. */
export const overviewFixtureProps = (orgId: string, search: Search, answers: OverviewAnswers) => ({
	search,
	context: {
		...fixtureNativeContext({
			orgId,
			timeZone: OVERVIEW_TIME_ZONE,
			requiresSession: answers.setup !== undefined && answers.setup !== null,
		}),
		...(answers.home
			? {
					overviewViewer: {
						userId: "user_fixture",
						deployments: true,
						telemetry: true,
						budgets: true,
						reviews: true,
					},
					infra: {
						presence: answers.infraPresence ?? INFRA_PRESENT,
						integrations: NO_INTEGRATIONS_CONNECTED,
						remembered: null,
						isPresenceFailed: false,
						isConfirmed: true,
					},
				}
			: undefined),
	},
	media: DESKTOP_MEDIA,
})

/** The page on fixture data with the real app requests, for the shell lab's island. */
export const overviewIslandFixturePage = (answers: OverviewAnswers) =>
	OperatorOverviewNoDeps.pipe(Component.provide([fixtureData(answers), ...appRequestsLayer]))

// --- the states the baselines, Story tests and lab draw ------------------------------------------

const outage: LoadFailure = toLoadFailure(new Error("The warehouse is down"))
const slow: LoadFailure = toLoadFailure("The request timed out")

export const LOADED: OverviewAnswers = {
	facets: ok(FACETS),
	snapshot: ok(SNAPSHOT),
	anomalies: ok(ANOMALIES),
	usage: ok(USAGE),
	series: ok(SERIES),
	logs: ok(LOG_SERIES),
	incidents: FIRING,
	rules: RULE_IDS,
	presence: PRESENT,
}

const EMPTY_FACETS: OverviewFacets = { environments: [], services: [] }
const NO_PRODUCTION: OverviewFacets = { environments: ["staging", "dev"], services: FACETS.services }
const waiting: QuickStartState = DEFAULT_QUICK_START_STATE

const DAY_MS = 86_400_000
/** A workspace that sent telemetry nine days ago and nothing since, with nothing else connected. */
const QUIET: OverviewAnswers = {
	home: { layout: AUTO, visits: [] },
	isUnconnected: true,
	infraPresence: [],
	facets: ok(EMPTY_FACETS),
	snapshot: ok([]),
	anomalies: ok([]),
	usage: ok({ totals: { logs: 0, traces: 0, metrics: 0 }, previous: { logs: 0, traces: 0, metrics: 0 } }),
	series: ok([]),
	logs: ok([]),
	incidents: [],
	rules: [],
	presence: {
		traces: { status: "present", lastSeenMs: Num.subtract(OVERVIEW_NOW, Num.multiply(9, DAY_MS)) },
		logs: {
			status: "present",
			lastSeenMs: Num.subtract(OVERVIEW_NOW, Num.sum(Num.multiply(9, DAY_MS), 3_600_000)),
		},
	},
}

/** Each state: its name, its search and its answers. */
export const OPERATOR_STATES: ReadonlyArray<readonly [string, Search, OverviewAnswers]> = [
	["loading", {}, {}],
	["facets-loaded", {}, { facets: ok(FACETS) }],
	["loaded", {}, LOADED],
	["personalized", {}, { ...LOADED, home: { layout: AUTO, visits: [] } }],
	// The suggested layout while the probes that rank its cards have not answered.
	[
		"personalized-ranking",
		{},
		{ ...LOADED, home: { layout: AUTO, visits: [] }, presence: null, isProbing: true },
	],
	[
		"customized",
		{},
		{
			...LOADED,
			home: {
				layout: {
					...AUTO,
					order: ["cost", "infra", "reviews", "services", "telemetry"],
					cards: [
						{ id: "cost", size: "s", view: "provider" },
						{ id: "infra", size: "s", view: "findings" },
						{ id: "reviews", size: "s", view: null },
						{ id: "services", size: "l", view: "slowest" },
					],
				},
				visits: [],
			},
		},
	],
	["not-set-up", {}, { ...LOADED, isUnconnected: true, home: { layout: AUTO, visits: [] } }],
	["staging", { environment: "staging" }, LOADED],
	["custom-range", { startTime: "2026-09-30 00:00:00", endTime: "2026-09-30 12:00:00" }, LOADED],
	["preset", { timePreset: "1h" }, LOADED],
	["all-clear", {}, { ...LOADED, incidents: [], anomalies: ok([]) }],
	["many-firing", {}, { ...LOADED, incidents: MANY_FIRING }],
	["anomalies-only", {}, { ...LOADED, incidents: ANOMALY_ONLY }],
	["alerts-unavailable", {}, { ...LOADED, incidents: "failed", rules: "failed" }],
	["anomalies-failed", {}, { ...LOADED, anomalies: fail(slow) }],
	["facets-failed", {}, { ...LOADED, facets: fail(outage) }],
	[
		"all-failed",
		{},
		{
			...LOADED,
			facets: fail(outage),
			snapshot: fail(outage),
			usage: fail(outage),
			series: fail(outage),
			logs: fail(outage),
		},
	],
	[
		"cards-failed",
		{},
		{ ...LOADED, snapshot: fail(slow), usage: fail(slow), series: fail(slow), logs: fail(outage) },
	],
	["usage-loading", {}, { ...LOADED, usage: null }],
	["usage-no-previous", {}, { ...LOADED, usage: ok({ totals: USAGE.totals, previous: null }) }],
	[
		"sampled",
		{},
		{ ...LOADED, facets: ok(NO_PRODUCTION), series: ok(SAMPLED_SERIES), refinement: ok(REFINEMENT) },
	],
	[
		"sampled-refinement-failed",
		{},
		{ ...LOADED, facets: ok(NO_PRODUCTION), series: ok(SAMPLED_SERIES), refinement: fail(slow) },
	],
	[
		"empty-never",
		{},
		{
			...LOADED,
			facets: ok(EMPTY_FACETS),
			snapshot: ok([]),
			series: ok([]),
			logs: ok([]),
			incidents: [],
			anomalies: ok([]),
			presence: ABSENT,
		},
	],
	["quiet", {}, QUIET],
	["never-sent", {}, { ...QUIET, presence: ABSENT }],
	["empty-never-waiting", {}, { facets: ok(EMPTY_FACETS), presence: ABSENT }],
	[
		"empty-present",
		{},
		{ ...LOADED, snapshot: ok([]), series: ok([]), logs: ok([]), incidents: [], anomalies: ok([]) },
	],
	[
		"empty-presence-loading",
		{},
		{ ...LOADED, snapshot: ok([]), series: ok([]), logs: ok([]), presence: null },
	],
	[
		"setup-waiting",
		{},
		{
			...LOADED,
			facets: ok(EMPTY_FACETS),
			snapshot: ok([]),
			presence: ABSENT,
			setup: { state: waiting, keys: "engineer", services: ok([]) },
		},
	],
	[
		"setup-collapsed",
		{},
		{
			...LOADED,
			presence: ABSENT,
			setup: { state: { ...waiting, checklistExpanded: false }, keys: "engineer", services: ok([]) },
		},
	],
	[
		"setup-python",
		{},
		{
			...LOADED,
			presence: ABSENT,
			setup: {
				state: { ...waiting, selectedFramework: "python" },
				keys: "member",
				services: ok([TEST_TRACE_SERVICE]),
			},
		},
	],
	[
		"setup-keys-pending",
		{},
		{ ...LOADED, presence: ABSENT, setup: { state: waiting, keys: "pending", services: ok([]) } },
	],
	[
		"setup-keys-failed",
		{},
		{ ...LOADED, presence: ABSENT, setup: { state: waiting, keys: "failed", services: ok([]) } },
	],
	[
		"setup-celebration",
		{},
		{
			...LOADED,
			presence: ABSENT,
			setup: { state: waiting, keys: "engineer", services: ok(["demo-frontend", "checkout-api"]) },
		},
	],
	[
		"setup-checking",
		{},
		{ ...LOADED, presence: null, setup: { state: waiting, keys: "engineer", services: null } },
	],
	[
		"setup-failed",
		{},
		{ ...LOADED, presence: ABSENT, setup: { state: waiting, keys: "engineer", services: fail(slow) } },
	],
	[
		"setup-and-facets-failed",
		{},
		{
			...LOADED,
			facets: fail(outage),
			presence: ABSENT,
			setup: { state: waiting, keys: "engineer", services: fail(outage) },
		},
	],
	[
		"setup-dismissed",
		{},
		{
			...LOADED,
			setup: { state: { ...waiting, checklistDismissed: true }, keys: "pending", services: null },
		},
	],
]
