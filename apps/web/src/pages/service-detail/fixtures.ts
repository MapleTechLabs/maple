// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { floor } from "@maple/math"
import { ListDeployments, ReadDeployment } from "../../queries/deployments"
import { fleetDeployment, deploymentsList, deploymentDetail } from "../../lab/deployments-fixture"
/** The service page on fixture data, for its tests and lab entries: no API, no writes. */
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { formatWarehouseDateTime } from "@maple/query-client"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { Number as Num, Array as Arr, Effect, Layer, Stream } from "effect"
import { resolveWindow } from "../../data/time-range"
import type { ServiceSearch } from "../../route/search"
import { appRequestsLayer } from "../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../context"
import { GetCommitDetail } from "../../kit/CommitCard"
import { LoadChartRuntime, ReadThemeColors } from "../../queries/chart-env"
import {
	GetDeployOperations,
	GetEndpointPeekSeries,
	GetServiceApiOverview,
	GetServiceDependencies,
	GetServiceDeploys,
	GetServiceDetailOverview,
	GetServiceDetailRefinement,
	GetServiceEndpointDetail,
	GetServiceEndpoints,
	GetServiceEndpointSeries,
	GetServiceOperations,
	GetServiceProfile,
	GetServiceRuntimes,
	GetServiceStatusBreakdown,
	GetServiceUsage,
	GetServiceWorkloads,
	GetShippedDeploys,
	ListServiceOpenIssues,
	ListServiceSourceMaps,
	ListServiceUptimeMonitors,
	ResolveServiceDetailWindow,
} from "../../queries/service-detail"
import { silentRequests } from "../metrics/fixtures"
import type { Answer, DetailAnswers, DetailState } from "./detail-fixture-states"
import { RefreshServiceDetail, RetryServiceDetail } from "./messages"

const FAILURE: LoadFailure = toLoadFailure(new Error("The warehouse is unreachable"))

/** A read's answer: `undefined` is a read still out, `"failed"` the warehouse failure. */
const answer = <A>(value: Answer<A>): Effect.Effect<A, LoadFailure> =>
	value === undefined ? Effect.never : value === "failed" ? Effect.fail(FAILURE) : Effect.succeed(value)

const MINUTE_MS = 60_000

/** The before side of a deploy ends at the minute a deploy row was first seen in. */
const isBeforeSide = (answers: DetailAnswers, endTime: string) =>
	answers.deploys !== undefined &&
	answers.deploys !== "failed" &&
	Arr.some(
		answers.deploys.deploys,
		(row) =>
			formatWarehouseDateTime(
				Num.multiply(floor(Num.divideUnsafe(toEpochMs(row.firstSeen), MINUTE_MS)), MINUTE_MS),
			) === endTime,
	)

/** The page's reads answered as given at `nowMs`, the chart environment ready, Reload's refreshes dropped. */
const detailData = (answers: DetailAnswers, nowMs: number) =>
	Layer.mergeAll(
		ResolveServiceDetailWindow.toLayer(({ startTime, endTime, preset, timeZone, refreshVersion }) =>
			Effect.succeed({
				window: resolveWindow(
					{ startTime, endTime, preset, snap: refreshVersion === 0, timeZone },
					nowMs,
				),
				nowMs,
			}),
		),
		GetServiceDetailOverview.toLayer(() => answer(answers.overview)),
		GetServiceDetailRefinement.toLayer(() => Effect.succeed([])),
		GetServiceOperations.toLayer(() => answer(answers.operations)),
		GetDeployOperations.toLayer(({ input }) =>
			answer(isBeforeSide(answers, input.endTime) ? answers.deployBefore : answers.deployAfter),
		),
		ReadDeployment.toLayer(({ id }) => {
			const fleet = fleetDeployment(nowMs)
			const detail = id === fleet.id ? fleet : deploymentDetail(id)
			return detail ? Effect.succeed(detail) : Effect.fail(FAILURE)
		}),
		ListDeployments.toLayer(() => Effect.succeed([fleetDeployment(nowMs), ...deploymentsList])),
		GetServiceDeploys.toLayer(() => answer(answers.deploys)),
		GetShippedDeploys.toLayer(() => answer(answers.shipped)),
		GetServiceUsage.toLayer(() => answer(answers.usage)),
		GetServiceWorkloads.toLayer(() => answer(answers.workloads)),
		GetServiceRuntimes.toLayer(() => answer(answers.runtimes)),
		GetServiceDependencies.toLayer(() => answer(answers.dependencies)),
		GetServiceProfile.toLayer(() => answer(answers.profile)),
		ListServiceOpenIssues.toLayer(() => answer(answers.issues)),
		ListServiceUptimeMonitors.toLayer(() => answer(answers.uptime)),
		ListServiceSourceMaps.toLayer(() => answer(answers.sourceMaps)),
		GetServiceEndpoints.toLayer(() => answer(answers.endpoints)),
		GetServiceApiOverview.toLayer(() => answer(answers.apiOverview)),
		GetServiceEndpointSeries.toLayer(() => answer(answers.endpointSeries)),
		GetServiceStatusBreakdown.toLayer(() => answer(answers.statusBreakdown)),
		GetServiceEndpointDetail.toLayer(({ input }) => answer(answers.endpointDetails?.get(input.spanName))),
		GetEndpointPeekSeries.toLayer(() => Effect.never),
		GetCommitDetail.toLayer(({ sha }) => {
			const commit = answers.commits?.get(sha)
			return commit === undefined
				? Effect.never
				: "failedWith" in commit
					? Effect.fail({ tag: commit.failedWith })
					: Effect.succeed({ ...commit, provider: "github" })
		}),
		LoadChartRuntime.toLayer(() => Effect.succeed({})),
		ReadThemeColors.toLayer(() => Stream.make({})),
		RefreshServiceDetail.toLayer(() => Effect.void),
		RetryServiceDetail.toLayer(() => Effect.void),
	)

/** Every service the page needs, app requests dropped. */
export const serviceDetailFixtureLayer = (answers: DetailAnswers, nowMs: number) =>
	Layer.mergeAll(detailData(answers, nowMs), silentRequests)

/** The page's reads with the real app requests, for the shell lab's island. */
export const serviceDetailIslandLayers = (answers: DetailAnswers, nowMs: number) =>
	[detailData(answers, nowMs), ...appRequestsLayer] as const

/** The page's props for a state, in `orgId` at UTC, on a desktop viewport. */
export const serviceDetailFixtureProps = (
	orgId: string,
	state: Pick<DetailState, "serviceName" | "search" | "audience">,
) => ({
	serviceName: state.serviceName,
	search: state.search satisfies typeof ServiceSearch.Type,
	context: {
		...fixtureNativeContext({ orgId, timeZone: "UTC" }),
		...(state.audience !== undefined && { audience: state.audience }),
	},
	media: DESKTOP_MEDIA,
})
