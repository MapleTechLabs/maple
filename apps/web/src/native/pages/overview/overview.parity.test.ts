// Baselines: the Foldkit overview pages' HTML per state, written while they still render.
import { OrgId } from "@maple/domain"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import { Array as Arr, Effect, Result, Schema } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import type { PageContext } from "../../../page/contract"
import { DEFAULT_QUICK_START_STATE, type QuickStartState } from "../../../page/onboarding/quick-start-state"
import { Message } from "../../../page/overview/message"
import type { Model } from "../../../page/overview/model"
import { Message as SetupMessage } from "../../../page/overview/setup-checklist"
import { initWith, update } from "../../../page/overview/update"
import { view } from "../../../page/overview/view"
import { view as analystView } from "../../../page/overview/analyst/view"
import type { Message as AnalystMessage } from "../../../page/overview/analyst/message"
import { metricsGrid } from "../../../page/overview/view-metrics"
import { environmentFilter } from "../../../page/overview/derive"
import { ANALYST_CONTEXT, analystHomeModel, STATES } from "../../../lab/analyst-home-fixture"
import type { HomeSearch as HomeSearchSchema } from "../../../route/search"
import type { HealthSnapshot, OverviewFacets, OverviewPoint, RefinementPoint, Usage } from "./data"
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
import type { V2AnomalyServiceCount } from "@maple/domain/http/v2"
import type { FixedMetricRow } from "@maple/views/charts/chart-spec"
import type { SignalPresences } from "@maple/views/data/signal-presence"
import type { HealthIncident } from "../../../page/kit/service-health"
import { TEST_TRACE_SERVICE } from "../../../page/kit/own-services"

type HomeSearch = typeof HomeSearchSchema.Type

const context: PageContext = {
	orgId: Schema.decodeSync(OrgId)("org_parity"),
	pinnedNamespace: null,
	timeZone: OVERVIEW_TIME_ZONE,
}

const outage: LoadFailure = toLoadFailure(new Error("The warehouse is down"))
const slow: LoadFailure = toLoadFailure("The request timed out")

type Answer<A> = Result.Result<A, LoadFailure> | null
const ok = <A>(value: A): Answer<A> => Result.succeed(value)
const fail = (failure: LoadFailure): Answer<never> => Result.fail(failure)

/** Each read's answer; `null` (or left out) never answers. */
export type OverviewAnswers = Readonly<{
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
	presence?: SignalPresences | null
	setup?: SetupAnswers | null
}>

type SetupAnswers = Readonly<{
	state: QuickStartState
	keys: "pending" | "failed" | "member" | "engineer"
	services: Answer<ReadonlyArray<string>>
}>

const step = (model: Model, message: Message) => update(model, message, context).model

const keyedAnswer = <A>(
	model: Model,
	slot: (model: Model) => { readonly key: string | null },
	answer: Answer<A> | undefined,
	message: (key: string, result: Result.Result<A, LoadFailure>) => Message,
): Model => {
	const { key } = slot(model)
	return answer === null || answer === undefined || key === null ? model : step(model, message(key, answer))
}

const setupMessages = (model: Model, setup: SetupAnswers): Model => {
	const read = step(
		model,
		Message.GotSetupMessage({ message: SetupMessage.ReadState({ state: setup.state }) }),
	)
	const keyed =
		setup.keys === "pending"
			? read
			: step(
					read,
					Message.GotSetupMessage({
						message:
							setup.keys === "failed"
								? SetupMessage.FailedLoadKeys()
								: SetupMessage.SucceededLoadKeys({
										publicKey: SETUP_KEYS.publicKey,
										privateKey: setup.keys === "member" ? null : SETUP_KEYS.privateKey,
									}),
					}),
				)
	const window = keyed.setup?.window ?? null
	if (setup.services === null || window === null) return keyed
	return step(
		keyed,
		Message.GotSetupMessage({
			message: Result.match(setup.services, {
				onSuccess: (names) =>
					SetupMessage.SucceededLoadOverview({
						window,
						services: Arr.map(names, (serviceName) => ({ serviceName, spanCount: 10 })),
					}),
				onFailure: (failure) => SetupMessage.FailedLoadOverview({ window, failure }),
			}),
		}),
	)
}

/** The operator page entered on `search`, with each read answered as given, the facets first. */
export const overviewModel = (search: HomeSearch, answers: OverviewAnswers): Model => {
	const setup = answers.setup ?? null
	const isClerk = setup !== null
	const entered = step(
		initWith(isClerk)({ search }, context).model,
		Message.CompletedReadEntry({
			nowMs: OVERVIEW_NOW,
			hint: { environment: null, preset: "24h", seen: false },
		}),
	)
	const withSetup = setup === null ? entered : setupMessages(entered, setup)
	const faceted = keyedAnswer(
		withSetup,
		(m) => m.facets,
		answers.facets,
		(key, result) => Message.CompletedFetchFacets({ key, result }),
	)
	const steps: ReadonlyArray<(model: Model) => Model> = [
		(m) =>
			keyedAnswer(
				m,
				(x) => x.snapshot,
				answers.snapshot,
				(key, result) => Message.CompletedFetchSnapshot({ key, result }),
			),
		(m) =>
			keyedAnswer(
				m,
				(x) => x.anomalies,
				answers.anomalies,
				(key, result) => Message.CompletedFetchAnomalies({ key, result }),
			),
		(m) =>
			keyedAnswer(
				m,
				(x) => x.usage,
				answers.usage,
				(key, result) => Message.CompletedFetchUsage({ key, result }),
			),
		(m) =>
			keyedAnswer(
				m,
				(x) => x.overviewSeries,
				answers.series,
				(key, result) => Message.CompletedFetchOverviewSeries({ key, result }),
			),
		(m) =>
			keyedAnswer(
				m,
				(x) => x.logSeries,
				answers.logs,
				(key, result) => Message.CompletedFetchLogSeries({ key, result }),
			),
		(m) =>
			keyedAnswer(
				m,
				(x) => x.refinement,
				answers.refinement,
				(key, result) => Message.CompletedFetchRefinement({ key, result }),
			),
		(m) =>
			answers.incidents === null || answers.incidents === undefined
				? m
				: answers.incidents === "failed"
					? step(m, Message.FailedLoadIncidents({ orgId: context.orgId }))
					: step(
							m,
							Message.UpdatedIncidents({ orgId: context.orgId, incidents: answers.incidents }),
						),
		(m) =>
			answers.rules === null || answers.rules === undefined
				? m
				: answers.rules === "failed"
					? step(m, Message.FailedLoadRules({ orgId: context.orgId }))
					: step(m, Message.UpdatedRules({ orgId: context.orgId, enabledRuleIds: answers.rules })),
		(m) =>
			answers.presence === null || answers.presence === undefined
				? m
				: step(m, Message.CompletedLoadSignalPresence({ result: Result.succeed(answers.presence) })),
	]
	return Arr.reduce(steps, faceted, (model, next) => next(model))
}

const operatorHtml = (search: HomeSearch, answers: OverviewAnswers) =>
	foldkitHtml<Message>((h) => view(overviewModel(search, answers), { context }, h))

const LOADED: OverviewAnswers = {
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

const waitingState: QuickStartState = DEFAULT_QUICK_START_STATE

/** Each operator state: its search and its answers. */
export const OPERATOR_STATES: ReadonlyArray<readonly [string, HomeSearch, OverviewAnswers]> = [
	["loading", {}, {}],
	["facets-loaded", {}, { facets: ok(FACETS) }],
	["loaded", {}, LOADED],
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
			setup: { state: waitingState, keys: "engineer", services: ok([]) },
		},
	],
	[
		"setup-collapsed",
		{},
		{
			...LOADED,
			presence: ABSENT,
			setup: {
				state: { ...waitingState, checklistExpanded: false },
				keys: "engineer",
				services: ok([]),
			},
		},
	],
	[
		"setup-python",
		{},
		{
			...LOADED,
			presence: ABSENT,
			setup: {
				state: { ...waitingState, selectedFramework: "python" },
				keys: "member",
				services: ok([TEST_TRACE_SERVICE]),
			},
		},
	],
	[
		"setup-keys-pending",
		{},
		{ ...LOADED, presence: ABSENT, setup: { state: waitingState, keys: "pending", services: ok([]) } },
	],
	[
		"setup-keys-failed",
		{},
		{ ...LOADED, presence: ABSENT, setup: { state: waitingState, keys: "failed", services: ok([]) } },
	],
	[
		"setup-celebration",
		{},
		{
			...LOADED,
			presence: ABSENT,
			setup: { state: waitingState, keys: "engineer", services: ok(["demo-frontend", "checkout-api"]) },
		},
	],
	[
		"setup-checking",
		{},
		{ ...LOADED, presence: null, setup: { state: waitingState, keys: "engineer", services: null } },
	],
	[
		"setup-failed",
		{},
		{
			...LOADED,
			presence: ABSENT,
			setup: { state: waitingState, keys: "engineer", services: fail(slow) },
		},
	],
	[
		"setup-and-facets-failed",
		{},
		{
			...LOADED,
			facets: fail(outage),
			presence: ABSENT,
			setup: { state: waitingState, keys: "engineer", services: fail(outage) },
		},
	],
	[
		"setup-dismissed",
		{},
		{
			...LOADED,
			setup: { state: { ...waitingState, checklistDismissed: true }, keys: "pending", services: null },
		},
	],
]

// The setup card colours its snippets once the highlighter loads; every state waits for it.
beforeAll(() => Effect.runPromise(awaitHighlighter))

const GRID_STATES = [
	"loaded",
	"sampled",
	"sampled-refinement-failed",
	"empty-present",
	"empty-never",
	"cards-failed",
]

describe("overview page parity", () => {
	it.each(OPERATOR_STATES)("draws %s", async (name, search, answers) => {
		await expect(await operatorHtml(search, answers)).toMatchFileSnapshot(`__parity__/${name}.html`)
	})

	// The page states draw their cards before the theme and chart runtime are in; these draw the charts.
	it.each(GRID_STATES)("draws the metrics grid %s with the charts ready", async (name) => {
		const found = Arr.findFirst(OPERATOR_STATES, ([state]) => state === name)
		if (found._tag === "None") throw new Error(name)
		const [, search, answers] = found.value
		const model = overviewModel(search, answers)
		await expect(
			await foldkitHtml<Message>((h) =>
				metricsGrid(h, model, {
					colors: {},
					isChartReady: true,
					timeZone: OVERVIEW_TIME_ZONE,
					nowMs: OVERVIEW_NOW,
					useRefinement: environmentFilter(model) === undefined,
					pageFailureKeys: "",
				}),
			),
		).toMatchFileSnapshot(`__parity__/grid-${name}.html`)
	})

	it.each(STATES)("draws the analyst page %s", async (state) => {
		await expect(
			await foldkitHtml<AnalystMessage>((h) =>
				analystView(analystHomeModel(state), { context: ANALYST_CONTEXT }, h),
			),
		).toMatchFileSnapshot(`__parity__/analyst-${state}.html`)
	})
})
