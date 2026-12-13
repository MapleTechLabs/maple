// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The services list on fixture data, for its tests and lab entries: no API, no writes. */
import { ReadTopology } from "../../queries/deployments"
import { fleetDeployment } from "../../lab/deployments-fixture"
import { setupPromptFixture } from "../../kit/setup-prompt-fixtures"
import type { V2AnomalyServiceCount } from "@maple/domain/http/v2"
import type { LoadFailure } from "@maple/views/data/load-failure"
import type { SignalPresences } from "@maple/views/data/signal-presence"
import { DateTime, Number as Num, Array as Arr, Effect, Layer, Stream, String as Str } from "effect"
import { incidentRow } from "../../kit/alert-test-rows"
import type { CommitDetail, CommitFailure } from "../../kit/commit-card"
import type { HealthIncident } from "../../kit/service-health"
import type { ServicesSearch } from "../../route/search"
import { appRequestsLayer } from "../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../context"
import { GetCommitDetail } from "../../kit/CommitCard"
import { LoadChartRuntime, ReadThemeColors } from "../../queries/chart-env"
import { AlertIncidentRows } from "../../queries/overview"
import {
	GetCommitSummaries,
	GetLatencyBaseline,
	GetServicesFacets,
	GetServicesOverview,
	GetServicesSparklines,
	ListServicesAnomalies,
	type OverviewArgs,
	ResolveServicesWindow,
} from "../../queries/services"
import { ReadSignalPresence } from "../../queries/users"
import { silentRequests } from "../metrics/fixtures"
import type { CommitSummary, LatencyBaseline, ServiceRow, ServicesFacets, Sparklines } from "./list-data"
import { SERVICES_NOW, SERVICES_WINDOW } from "./list-fixture-data"
import { RefreshServices, RefreshServicesAnomalies, RetryServicesFacets } from "./list-messages"

/** One read's answer for its args; `Effect.never` is a read still out. */
type Answer<Args, A, E = LoadFailure> = (args: Args) => Effect.Effect<A, E>

export type ServicesListAnswers = Readonly<{
	overview: Answer<OverviewArgs, ReadonlyArray<ServiceRow>>
	sparklines: Answer<OverviewArgs, Sparklines>
	facets: Answer<{ readonly orgId: string }, ServicesFacets>
	baseline: Answer<{ readonly orgId: string }, ReadonlyArray<LatencyBaseline>>
	anomalies: Answer<{ readonly orgId: string }, ReadonlyArray<V2AnomalyServiceCount>>
	/** The live incidents; `"failed"` is a sync that failed or stalled, `null` one still out. */
	incidents: ReadonlyArray<HealthIncident> | "failed" | null
	commits: Answer<{ readonly shas: string }, Readonly<Record<string, CommitSummary>>>
	commit?: Answer<{ readonly sha: string }, CommitDetail, CommitFailure> | undefined
	presence: Answer<{ readonly orgId: string }, SignalPresences>
}>

/** The URL's own range when it names one, the fixture window otherwise. */
const fixtureWindow = ResolveServicesWindow.toLayer(({ startTime, endTime }) =>
	Effect.succeed({
		window: startTime !== undefined && endTime !== undefined ? { startTime, endTime } : SERVICES_WINDOW,
		nowMs: SERVICES_NOW,
	}),
)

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

const liveIncidents = (incidents: ServicesListAnswers["incidents"]) =>
	incidents === null
		? Stream.never
		: incidents === "failed"
			? Stream.make({ _tag: "Unavailable" } as const)
			: Stream.make({ _tag: "Rows", rows: incidentRows(incidents) } as const)

/** The list's reads answered as given, the chart environment ready, Reload's refreshes dropped. */
const listData = (answers: ServicesListAnswers) =>
	Layer.mergeAll(
		fixtureWindow,
		GetServicesOverview.toLayer(answers.overview),
		ReadTopology.toLayer(() => {
			const fleet = fleetDeployment()
			if (!fleet.snapshot) return Effect.succeed([])
			const resources = [
				{
					type: "Cloudflare.Worker",
					service: "checkout-api",
					fqn: "checkout",
					status: "updated",
					ids: { workerName: "checkout-prod" },
				},
				{
					type: "AWS.ECS.Service",
					service: "cart-api",
					fqn: "cart",
					status: "updated",
					ids: { serviceName: "cart-prod" },
				},
				{
					type: "AWS.Lambda.Function",
					service: "billing-worker",
					fqn: "billing",
					status: "updated",
					ids: {},
				},
			]
			const finished = DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(SERVICES_NOW, 600000)))
			return Effect.succeed([
				{
					...fleet,
					started_at: DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(SERVICES_NOW, 660000))),
					finished_at: finished,
					created_at: finished,
					resource_count: resources.length,
					edge_count: 0,
					diff: null,
					stack: "shop",
					services: Arr.map(resources, (r) => r.service),
					snapshot: { ...fleet.snapshot, resources, edges: [] },
				},
			])
		}),
		GetServicesSparklines.toLayer(answers.sparklines),
		GetServicesFacets.toLayer((args) =>
			Effect.map(answers.facets(args), (facets) => ({ data: { ...facets, services: [] } })),
		),
		GetLatencyBaseline.toLayer(answers.baseline),
		ListServicesAnomalies.toLayer(answers.anomalies),
		AlertIncidentRows.toLayer(() => liveIncidents(answers.incidents)),
		GetCommitSummaries.toLayer(answers.commits),
		GetCommitDetail.toLayer(answers.commit ?? (() => Effect.never)),
		ReadSignalPresence.toLayer(answers.presence),
		LoadChartRuntime.toLayer(() => Effect.succeed({})),
		ReadThemeColors.toLayer(() => Stream.make({})),
		RefreshServices.toLayer(() => Effect.void),
		RefreshServicesAnomalies.toLayer(() => Effect.void),
		RetryServicesFacets.toLayer(() => Effect.void),
		setupPromptFixture(),
	)

/** Every service the list needs, app requests dropped. */
export const servicesListFixtureLayer = (answers: ServicesListAnswers) =>
	Layer.mergeAll(listData(answers), silentRequests)

/** The list's reads with the real app requests, for the shell lab's island. */
export const servicesListIslandLayers = (answers: ServicesListAnswers) =>
	[listData(answers), ...appRequestsLayer] as const

/** The list's props on `search`, in `orgId` at UTC, on a desktop viewport; `pinnedNamespace` pins the org. */
export const servicesListFixtureProps = (
	orgId: string,
	search: typeof ServicesSearch.Type,
	pinnedNamespace: string | null = null,
) => ({
	search,
	context: { ...fixtureNativeContext({ orgId, timeZone: "UTC" }), pinnedNamespace },
	media: DESKTOP_MEDIA,
})
