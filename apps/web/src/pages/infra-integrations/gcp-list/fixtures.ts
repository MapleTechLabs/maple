// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Google Cloud list on fixture data, for its tests and lab entries: no API, no writes. */
import { Effect, Layer, Stream } from "effect"
import { appRequestsLayer } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import {
	ReadGcpFleet,
	ReadGcpResources,
	ReadGcpSparks,
	RefreshGcpFleet,
	RefreshGcpInfra,
	RefreshGcpResources,
	RefreshGcpStatus,
} from "../../../queries/gcp-infra"
import { GcpStatus } from "../../../queries/integrations"
import { fixtureInfraWindow, silentRequests } from "../../infra/hosts-list/fixtures"
import { answerEffect } from "../aws-list/fixtures"
import { type GcpListAnswers, NOW, searchOf } from "./fixture-data"

/** The writes that only invalidate, answered at once. */
export const gcpRefreshes = Layer.mergeAll(
	RefreshGcpInfra.toLayer(() => Effect.void),
	RefreshGcpStatus.toLayer(() => Effect.void),
	RefreshGcpFleet.toLayer(() => Effect.void),
	RefreshGcpResources.toLayer(() => Effect.void),
)

const listData = (answers: GcpListAnswers, isLab: boolean) =>
	Layer.mergeAll(
		fixtureInfraWindow(NOW),
		GcpStatus.toLayer(() => answerEffect(answers.status)),
		ReadGcpFleet.toLayer(() => answerEffect(answers.fleet)),
		ReadGcpSparks.toLayer(() => answerEffect(answers.sparks)),
		ReadGcpResources.toLayer(({ assetType }) =>
			answerEffect(
				assetType === "sqladmin.googleapis.com/Instance"
					? answers.cloudSqlInventory
					: answers.resources,
			),
		),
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
	)

/** Every service the list needs, app requests dropped. */
export const gcpListFixtureLayer = (answers: GcpListAnswers) =>
	Layer.mergeAll(listData(answers, false), silentRequests)

/** The reads with the real chart env and app requests, for the shell lab's island. */
export const gcpListIslandLayers = (answers: GcpListAnswers) =>
	[listData(answers, true), ...appRequestsLayer] as const

/** The page's props for the answers, in UTC, on a desktop viewport. */
export const gcpListFixtureProps = (orgId: string, answers: GcpListAnswers) => ({
	search: searchOf(answers),
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})
