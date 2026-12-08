// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Google Cloud workload page on fixture data, for its tests and lab entries: no API, no writes. */
import { Effect, Layer, Stream } from "effect"
import { appRequestsLayer } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { ReadGcpFleet, ReadGcpResources } from "../../../queries/gcp-infra"
import {
	ReadGcpOverview,
	ReadGcpStatementSpans,
	ReadGcpTimeseries,
	ReadGcpTopQueries,
	ReadGcpTraceSide,
	RetryGcpStatementSpans,
} from "../../../queries/gcp-workload"
import { fixtureInfraWindow, silentRequests } from "../../infra/hosts-list/fixtures"
import { answerEffect } from "../aws-list/fixtures"
import { gcpRefreshes } from "../gcp-list/fixtures"
import { nameOf, NOW, searchOf, type WorkloadAnswers, workloadOf } from "./fixture-data"

const SQL_INSTANCE = "sqladmin.googleapis.com/Instance"

const workloadData = (answers: WorkloadAnswers, isLab: boolean) =>
	Layer.mergeAll(
		fixtureInfraWindow(NOW),
		ReadGcpTimeseries.toLayer(({ source }) =>
			source === "gkeNodes" ? Effect.never : answerEffect(answers.timeseries),
		),
		// The inventory by name is the workload's own resource; by type alone, the Cloud SQL inventory.
		ReadGcpResources.toLayer(({ assetType, name }) =>
			answerEffect(
				assetType === SQL_INSTANCE && name === undefined ? answers.sqlInventory : answers.resource,
			),
		),
		ReadGcpOverview.toLayer(() => answerEffect(answers.overview)),
		ReadGcpFleet.toLayer(() => answerEffect(answers.fleet)),
		ReadGcpTopQueries.toLayer(() => answerEffect(answers.topQueries)),
		ReadGcpTraceSide.toLayer(() => answerEffect(answers.traceSide)),
		ReadGcpStatementSpans.toLayer(() => answerEffect(answers.statementSpans)),
		answers.charts === false
			? Layer.mergeAll(
					LoadChartRuntime.toLayer(() => Effect.never),
					ReadThemeColors.toLayer(() => Stream.never),
				)
			: isLab
				? Layer.mergeAll(LoadChartRuntime.layer, ReadThemeColors.layer)
				: Layer.mergeAll(
						LoadChartRuntime.toLayer(() => Effect.succeed({})),
						ReadThemeColors.toLayer(() => Stream.make({})),
					),
		gcpRefreshes,
		RetryGcpStatementSpans.toLayer(() => Effect.void),
	)

/** Every service the workload page needs, app requests dropped. */
export const workloadFixtureLayer = (answers: WorkloadAnswers) =>
	Layer.mergeAll(workloadData(answers, false), silentRequests)

/** The reads with the real chart env and app requests, for the shell lab's island. */
export const workloadIslandLayers = (answers: WorkloadAnswers) =>
	[workloadData(answers, true), ...appRequestsLayer] as const

/** The page's props for the answers' workload, in UTC, on a desktop viewport. */
export const workloadFixtureProps = (orgId: string, answers: WorkloadAnswers) => ({
	service: workloadOf(answers).service,
	name: nameOf(answers),
	search: searchOf(answers),
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})
